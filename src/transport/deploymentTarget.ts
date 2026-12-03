/**
 * What deployment commands need from a server. Upload, download and compare work only with
 * this interface, so that they do not depend on how the server is reached.
 *
 * Besides the read-only operations used to connect, to check a server and to compare a file,
 * it writes files safely for upload: through a temporary file and a rename, never through a
 * symbolic link, and never with a moment in which the file is missing on the server.
 *
 * Who answers for what in the writing operations:
 * - The caller passes absolute, normalized paths (no `.`, `..`, empty segments, trailing
 *   slash, NUL or control characters) below `root`, the server's root path chosen by the user.
 *   Implementations check this again and refuse anything else before sending a request.
 * - The caller passes the content of one file at a time, and, to bind the write to what the
 *   user confirmed, the target as it was then (`expected`).
 * - Implementations never write to a target that is a symbolic link, and `mkdirp` never
 *   creates or follows a symbolic link below `root`; checking the folders on the path again
 *   before each later file of a batch is up to the caller. Implementations never let data sit
 *   in a temporary file readable by others, never leave the target missing or half written, and
 *   remove their temporary files on failure and on cancellation while the connection lasts.
 */

/**
 * The file is larger than the limit given to {@link DeploymentTarget.readFile}. Raised while
 * reading, after `maxBytes + 1` bytes at most, whatever size the server reports.
 */
export class RemoteFileTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`The file on the server is larger than ${maxBytes} bytes.`);
    this.name = 'RemoteFileTooLargeError';
    this.maxBytes = maxBytes;
  }
}

/**
 * The server did not send a file the way a server should, for example in more pieces than
 * {@link DeploymentTarget.readFile} accepts, so reading was stopped.
 */
export class RemoteReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteReadError';
  }
}

/** {@link DeploymentTarget.readFile} stopped because its signal was aborted. */
export class RemoteReadCancelledError extends Error {
  constructor() {
    super('Reading the file was cancelled.');
    this.name = 'RemoteReadCancelledError';
  }
}

/**
 * {@link DeploymentTarget.writeFileAtomic} stopped because its signal was aborted. When the
 * temporary file could not be removed afterwards, `cause` is the {@link RemoteWriteError} that
 * names it.
 */
export class RemoteWriteCancelledError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(
      options?.cause === undefined
        ? 'Writing the file was cancelled.'
        : 'Writing the file was cancelled, but its temporary file could not be removed.',
      options,
    );
    this.name = 'RemoteWriteCancelledError';
  }
}

/**
 * Why a write or a folder was refused:
 * - `invalidPath`: the path or the root is not absolute and normalized, or holds NUL or
 *   control characters,
 * - `outsideRoot`: the path is not below the root (a file must be strictly below it),
 * - `rootNotAFolder`: the root does not exist or is not a folder,
 * - `symlinkTarget`: the file to write is a symbolic link on the server,
 * - `notAFile`: the file to write is a folder or something else that is not a regular file,
 * - `symlinkFolder`: a folder on the way below the root is a symbolic link,
 * - `notAFolder`: something on the way below the root is not a folder.
 */
export type UnsafeRemotePathReason =
  | 'invalidPath'
  | 'outsideRoot'
  | 'rootNotAFolder'
  | 'symlinkTarget'
  | 'notAFile'
  | 'symlinkFolder'
  | 'notAFolder';

const UNSAFE_PATH_MESSAGES: Readonly<Record<UnsafeRemotePathReason, string>> = {
  invalidPath: 'is not a plain absolute path on the server',
  outsideRoot: 'is not below the root path of the server',
  rootNotAFolder: 'does not exist on the server or is not a folder',
  symlinkTarget: 'is a symbolic link on the server; it is not replaced or written through',
  notAFile: 'is not a regular file on the server',
  symlinkFolder: 'is a symbolic link on the server; files are not uploaded through it',
  notAFolder: 'is not a folder on the server',
};

/** A write or a folder was refused because of its path or of what is on the server. */
export class UnsafeRemotePathError extends Error {
  /** The path that was refused (one of ours, not a name sent by the server; may hold control characters for `invalidPath`). */
  readonly path: string;
  readonly reason: UnsafeRemotePathReason;

  constructor(path: string, reason: UnsafeRemotePathReason) {
    super(`${JSON.stringify(path)} ${UNSAFE_PATH_MESSAGES[reason]}.`);
    this.name = 'UnsafeRemotePathError';
    this.path = path;
    this.reason = reason;
  }
}

/**
 * The server cannot replace a file in one step (it has no `posix-rename` extension), so an
 * existing file is not overwritten: removing it first would leave a moment without the file.
 */
export class RemoteOverwriteUnsupportedError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(
      `${path} already exists and the server cannot replace a file in one step ` +
        '(no posix-rename SFTP extension), so it was not overwritten.',
    );
    this.name = 'RemoteOverwriteUnsupportedError';
    this.path = path;
  }
}

/**
 * The target on the server is not what the write was bound to (`WriteOptions.expected`):
 * it was changed, created or removed since the user confirmed the upload.
 */
export class RemoteChangedError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`${path} changed on the server since the upload was confirmed, so it was not written.`);
    this.name = 'RemoteChangedError';
    this.path = path;
  }
}

/**
 * A write could not be completed or cleaned up, for example the server did not restrict the
 * temporary file to its owner, or the temporary file could not be removed after a failure
 * (`cause` holds that failure).
 */
export class RemoteWriteError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RemoteWriteError';
  }
}

export interface WriteOptions {
  /**
   * Stops the write, also while a request waits for the server; the temporary file is removed
   * and the target kept. A cancel is not taken once the rename was sent.
   */
  readonly signal?: AbortSignal;
  /**
   * The target as the user confirmed it: `null` when it did not exist, otherwise its size and
   * modification time must still be the same. A difference fails with
   * {@link RemoteChangedError} before anything is written. Leave out to write without a check.
   */
  readonly expected?: RemoteStat | null;
}

/**
 * Owner and group of the written file compared with the file it replaced: `new` (nothing was
 * replaced), `kept`, `changed` (the replacement belongs to the SSH user, the old file did not),
 * or `unknown` when the server does not report owners.
 */
export type Ownership = 'new' | 'kept' | 'changed' | 'unknown';

export interface WrittenFile {
  /** The file as the server reported it after the last write, before the rename. */
  readonly stat: RemoteStat;
  readonly ownership: Ownership;
}

export type RemoteEntryType = 'file' | 'directory' | 'symlink' | 'other';

export interface RemoteStat {
  readonly type: RemoteEntryType;
  readonly size: number;
  /** Modification time in seconds since the epoch, as reported by the server. */
  readonly mtime: number;
  /** Permission bits (without the file type bits). */
  readonly mode: number;
  /** Numeric owner and group, when the server reports them. */
  readonly uid?: number;
  readonly gid?: number;
}

export interface RemoteEntry {
  /** The name as the server sent it; untrusted (sanitize before showing it). */
  readonly name: string;
  /** The entry itself: a symbolic link is reported as `symlink`, not followed. */
  readonly type: RemoteEntryType;
}

export interface RemoteListing {
  readonly entries: readonly RemoteEntry[];
  /** The directory has more entries than were read. */
  readonly truncated: boolean;
}

export interface DeploymentTarget {
  /** A short description for messages, for example `deploy@example.com:22`. */
  describe(): string;
  /** The canonical absolute form of `path` on the server. */
  realpath(path: string): Promise<string>;
  /** Information about `path` (following symlinks), or `null` when it does not exist. */
  stat(path: string): Promise<RemoteStat | null>;
  /** Information about `path` itself: a symbolic link is reported as `symlink`, not followed. */
  lstat(path: string): Promise<RemoteStat | null>;
  /**
   * The content of the file `path`. Stops reading and fails with
   * {@link RemoteFileTooLargeError} as soon as it has more than `maxBytes`, with
   * {@link RemoteReadCancelledError} when `signal` is aborted, and with {@link RemoteReadError}
   * when the server sends the file in too many small pieces.
   */
  readFile(path: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer>;
  /** The entries of the directory `path` (without `.` and `..`), at most `maxEntries`. */
  readdir(path: string, maxEntries: number): Promise<RemoteListing>;
  /**
   * Whether the server can replace an existing file in one step. Without that,
   * {@link writeFileAtomic} creates new files but refuses to overwrite existing ones, so the
   * confirmation can say so before anything is sent.
   */
  canReplaceFiles(): boolean;
  /**
   * Makes sure that the folder `path` exists at or below `root`, creating the missing folders
   * one by one.
   *
   * The caller answers for `root` (the user's configured root path) and passes plain paths
   * (see the module comment). The implementation follows `root` when it is a symbolic link and
   * never creates it; every folder below it must be a real folder, so a symbolic link on the
   * way fails with {@link UnsafeRemotePathError} and nothing is created beneath it.
   */
  mkdirp(path: string, root: string): Promise<void>;
  /**
   * Replaces or creates the file `path`, strictly below `root`, with `data`, without a moment
   * in which the file is missing or half written and without data readable by others before
   * the rename.
   *
   * The caller answers for the plain paths, the content and, optionally, `expected`. The
   * implementation answers for the rest:
   * - refuses invalid paths, a symbolic link or anything but a regular file as the target
   *   ({@link UnsafeRemotePathError}), a target that differs from `expected`
   *   ({@link RemoteChangedError}), and an existing target on a server that cannot replace
   *   files in one step ({@link RemoteOverwriteUnsupportedError}), all before writing;
   * - gives a replaced file its mode without set-user-ID and set-group-ID, a new file the mode
   *   the server gives new files in that folder, and reports a change of owner or group;
   * - on any failure and on cancellation ({@link RemoteWriteCancelledError}) leaves the target
   *   as it was and removes the temporary file; only when the connection ended
   *   (`ConnectionError`) the temporary file may stay;
   * - once the rename succeeded the write is reported as done, whatever happens next;
   * - a `ConnectionError` means the state of the target is unknown: the connection may have
   *   ended after the server had already renamed the file, so check before writing again.
   */
  writeFileAtomic(
    path: string,
    root: string,
    data: Buffer,
    options?: WriteOptions,
  ): Promise<WrittenFile>;
}
