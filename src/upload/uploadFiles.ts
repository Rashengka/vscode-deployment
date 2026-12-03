/**
 * Uploads files one after another over one connection, without the VS Code API: the part of
 * an upload that talks to the server. Choosing the files, the confirmation, progress and the
 * result message are up to the caller.
 */
import { posix } from 'node:path';
import { ConnectionError } from '../ssh/connectionError';
import {
  RemoteWriteCancelledError,
  type DeploymentTarget,
  type RemoteStat,
} from '../transport/deploymentTarget';

export interface UploadItem {
  /** Absolute path of the file on the server, below the root given to {@link uploadFiles}. */
  readonly remotePath: string;
  /**
   * The content to upload, read when the file's turn comes, so that only one file is held in
   * memory at a time. A rejection fails this file only (for example a file that changed on
   * disk since it was confirmed).
   */
  readonly content: () => Promise<Buffer>;
}

export type UploadOutcome =
  | { readonly kind: 'uploaded'; readonly remotePath: string; readonly stat: RemoteStat }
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
  /** Stops the run: between files, and within a file between pieces (rolled back). */
  readonly signal?: AbortSignal;
  /** Called after each uploaded or failed file. */
  readonly onFile?: (outcome: UploadOutcome) => void;
}

/**
 * Uploads `items` in order with {@link DeploymentTarget.writeFileAtomic}, creating the missing
 * folders below `root` first (each folder is checked once per run). A file that fails is
 * reported and the run goes on; a cancel or a connection that ended stops the run, and the
 * remaining files are reported as not uploaded.
 */
export async function uploadFiles(
  target: Pick<DeploymentTarget, 'mkdirp' | 'writeFileAtomic'>,
  root: string,
  items: readonly UploadItem[],
  options: UploadOptions = {},
): Promise<UploadRun> {
  const { signal } = options;
  const outcomes: UploadOutcome[] = [];
  const readyFolders = new Set<string>();
  const stop = (index: number, stoppedBy: 'cancelled' | 'connection'): UploadRun => ({
    outcomes,
    notUploaded: items.slice(index).map((item) => item.remotePath),
    stoppedBy,
  });

  for (const [index, item] of items.entries()) {
    if (signal?.aborted === true) {
      return stop(index, 'cancelled');
    }
    let outcome: UploadOutcome;
    try {
      const folder = posix.dirname(item.remotePath);
      if (!readyFolders.has(folder)) {
        await target.mkdirp(folder, root);
        readyFolders.add(folder);
      }
      const stat = await target.writeFileAtomic(item.remotePath, await item.content(), {
        ...(signal === undefined ? {} : { signal }),
      });
      outcome = { kind: 'uploaded', remotePath: item.remotePath, stat };
    } catch (error) {
      if (error instanceof RemoteWriteCancelledError) {
        return stop(index, 'cancelled');
      }
      outcome = { kind: 'failed', remotePath: item.remotePath, error };
      if (error instanceof ConnectionError) {
        outcomes.push(outcome);
        options.onFile?.(outcome);
        return stop(index + 1, 'connection');
      }
    }
    outcomes.push(outcome);
    options.onFile?.(outcome);
  }
  return { outcomes, notUploaded: [] };
}
