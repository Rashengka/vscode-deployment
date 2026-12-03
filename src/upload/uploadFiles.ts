/**
 * Uploads files one after another over one connection, without the VS Code API: the part of
 * an upload that talks to the server. Choosing the files, the confirmation, progress and the
 * result message are up to the caller.
 */
import { posix } from 'node:path';
import { ConnectionError } from '../ssh/connectionError';
import {
  RemoteWriteCancelledError,
  UnsafeRemotePathError,
  type DeploymentTarget,
  type Ownership,
  type RemoteStat,
} from '../transport/deploymentTarget';
import { remotePathProblem } from '../transport/remotePath';

export interface UploadItem {
  /** Absolute, normalized path of the file on the server, strictly below the root. */
  readonly remotePath: string;
  /**
   * The content to upload, read when the file's turn comes, so that only one file is held in
   * memory at a time. A rejection fails this file only (for example a file that changed on
   * disk since it was confirmed).
   */
  readonly content: () => Promise<Buffer>;
  /** The file on the server as the user confirmed it (see `WriteOptions.expected`). */
  readonly expected?: RemoteStat | null;
}

export type UploadOutcome =
  | {
      readonly kind: 'uploaded';
      readonly remotePath: string;
      readonly stat: RemoteStat;
      readonly ownership: Ownership;
    }
  /**
   * The file was not uploaded, and the target is as it was. Except for a `ConnectionError`:
   * then the state of the target is unknown (the server may have renamed the file before the
   * connection ended), and it should be checked before the file is written again.
   */
  | { readonly kind: 'failed'; readonly remotePath: string; readonly error: unknown };

export interface UploadRun {
  /** One entry per file that was uploaded or failed, in the order of the items. */
  readonly outcomes: readonly UploadOutcome[];
  /**
   * Files not uploaded because the run stopped, including a file whose write was cancelled
   * and rolled back. With `outcomes`, every item is accounted for exactly once.
   */
  readonly notUploaded: readonly string[];
  /** Why the run stopped before the last file, if it did. */
  readonly stoppedBy?: 'cancelled' | 'connection';
}

export interface UploadOptions {
  /** Stops the run: between files, and within a file (rolled back). */
  readonly signal?: AbortSignal;
  /** Called after each uploaded or failed file. */
  readonly onFile?: (outcome: UploadOutcome) => void;
}

type UploadTarget = Pick<DeploymentTarget, 'lstat' | 'mkdirp' | 'writeFileAtomic'>;

/**
 * Uploads `items` in order with {@link DeploymentTarget.writeFileAtomic}. A file whose path is
 * not plain and strictly below `root` fails without a request. The missing folders below `root`
 * are created once per folder and run; before every later file in a folder, each folder below
 * `root` on its way is looked at again with `lstat`, so a folder replaced by a symbolic link
 * during the run is refused, not followed, and a folder that disappeared is created again.
 * A file that fails is reported and the run goes on; a cancel or a connection that ended stops
 * the run, and the remaining files are reported as not uploaded.
 */
export async function uploadFiles(
  target: UploadTarget,
  root: string,
  items: readonly UploadItem[],
  options: UploadOptions = {},
): Promise<UploadRun> {
  const { signal } = options;
  const outcomes: UploadOutcome[] = [];
  const createdFolders = new Set<string>();
  const stop = (index: number, stoppedBy: 'cancelled' | 'connection'): UploadRun => ({
    outcomes,
    notUploaded: items.slice(index).map((item) => item.remotePath),
    stoppedBy,
  });
  const report = (outcome: UploadOutcome): void => {
    outcomes.push(outcome);
    options.onFile?.(outcome);
  };

  for (const [index, item] of items.entries()) {
    if (signal?.aborted === true) {
      return stop(index, 'cancelled');
    }
    try {
      const written = await uploadOne(target, root, item, createdFolders, signal);
      report({ kind: 'uploaded', remotePath: item.remotePath, ...written });
    } catch (error) {
      // Every failure belongs to this file's outcome; only a cancel or an ended connection
      // also ends the run.
      if (error instanceof RemoteWriteCancelledError) {
        return stop(index, 'cancelled');
      }
      report({ kind: 'failed', remotePath: item.remotePath, error });
      if (error instanceof ConnectionError) {
        return stop(index + 1, 'connection');
      }
    }
  }
  return { outcomes, notUploaded: [] };
}

async function uploadOne(
  target: UploadTarget,
  root: string,
  item: UploadItem,
  createdFolders: Set<string>,
  signal: AbortSignal | undefined,
): Promise<{ stat: RemoteStat; ownership: Ownership }> {
  const problem = remotePathProblem(item.remotePath, root, false);
  if (problem !== undefined) {
    throw new UnsafeRemotePathError(item.remotePath, problem);
  }
  const folder = posix.dirname(item.remotePath);
  if (!createdFolders.has(folder) || !(await foldersStillThere(target, root, folder))) {
    await target.mkdirp(folder, root);
    createdFolders.add(folder);
  }
  const content = await item.content();
  return target.writeFileAtomic(item.remotePath, root, content, {
    ...(signal === undefined ? {} : { signal }),
    ...(item.expected === undefined ? {} : { expected: item.expected }),
  });
}

/**
 * Looks at every folder between `root` (exclusive) and `folder` again with `lstat`, for a
 * folder that was created or checked earlier in the run: a symbolic link or anything but a
 * folder is refused, and `false` means that one of them is gone (to be created again).
 */
async function foldersStillThere(
  target: UploadTarget,
  root: string,
  folder: string,
): Promise<boolean> {
  if (folder === root) {
    return true;
  }
  const below = folder.slice(root === '/' ? 1 : root.length + 1).split('/');
  let current = root;
  for (const segment of below) {
    current = posix.join(current, segment);
    const found = await target.lstat(current);
    if (found === null) {
      return false;
    }
    if (found.type === 'symlink') {
      throw new UnsafeRemotePathError(current, 'symlinkFolder');
    }
    if (found.type !== 'directory') {
      throw new UnsafeRemotePathError(current, 'notAFolder');
    }
  }
  return true;
}
