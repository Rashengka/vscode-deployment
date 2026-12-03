/**
 * What deployment commands need from a server. Upload, download and compare work only with
 * this interface, so that they do not depend on how the server is reached.
 *
 * Besides the read-only operations used to connect, to check a server and to compare a file,
 * it writes files safely for upload: through a temporary file and a rename, never through a
 * symbolic link, and never with a moment in which the file is missing on the server.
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

/** {@link DeploymentTarget.writeFileAtomic} stopped because its signal was aborted. */
export class RemoteWriteCancelledError extends Error {
  constructor() {
    super('Writing the file was cancelled.');
    this.name = 'RemoteWriteCancelledError';
  }
}

/**
 * Why a write or a folder was refused:
 * - `symlinkTarget`: the file to write is a symbolic link on the server,
 * - `notAFile`: the file to write is a folder or something else that is not a regular file,
 * - `symlinkFolder`: a folder on the way below the root is a symbolic link,
 * - `notAFolder`: something on the way below the root is not a folder,
 * - `outsideRoot`: the folder is not below the root it was asked for,
 * - `rootNotAFolder`: the root does not exist or is not a folder.
 */
export type UnsafeRemotePathReason =
  'symlinkTarget' | 'notAFile' | 'symlinkFolder' | 'notAFolder' | 'outsideRoot' | 'rootNotAFolder';

const UNSAFE_PATH_MESSAGES: Readonly<Record<UnsafeRemotePathReason, string>> = {
  symlinkTarget: 'is a symbolic link on the server; it is not replaced or written through',
  notAFile: 'is not a regular file on the server',
  symlinkFolder: 'is a symbolic link on the server; files are not uploaded through it',
  notAFolder: 'is not a folder on the server',
  outsideRoot: 'is not below the root path of the server',
  rootNotAFolder: 'does not exist on the server or is not a folder',
};

/** A write or a folder was refused because of what is on the server. */
export class UnsafeRemotePathError extends Error {
  /** The path on the server that was refused (one of ours, not a name sent by the server). */
  readonly path: string;
  readonly reason: UnsafeRemotePathReason;

  constructor(path: string, reason: UnsafeRemotePathReason) {
    super(`${path} ${UNSAFE_PATH_MESSAGES[reason]}.`);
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

export interface WriteOptions {
  /** Stops the write between pieces; the temporary file is removed and the target kept. */
  readonly signal?: AbortSignal;
}

/**
 * A write could not be completed or cleaned up, for example the temporary file could not be
 * removed after a failure (`cause` holds that failure).
 */
export class RemoteWriteError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RemoteWriteError';
  }
}

export type RemoteEntryType = 'file' | 'directory' | 'symlink' | 'other';

export interface RemoteStat {
  readonly type: RemoteEntryType;
  readonly size: number;
  /** Modification time in seconds since the epoch, as reported by the server. */
  readonly mtime: number;
  /** Permission bits (without the file type bits). */
  readonly mode: number;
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
   * Makes sure that the folder `path` exists below `root`, creating the missing folders one by
   * one. `root` (the server's root path, which the user configured) is followed when it is a
   * symbolic link and is never created; every folder below it must be a real folder, so a
   * symbolic link on the way fails with {@link UnsafeRemotePathError}.
   */
  mkdirp(path: string, root: string): Promise<void>;
  /**
   * Replaces or creates the file `path` with `data` without a moment in which the file is
   * missing or half written: the data goes to a temporary file next to it, which then takes its
   * place in one step. Refuses a target that is a symbolic link or not a regular file
   * ({@link UnsafeRemotePathError}) and an existing target on a server that cannot replace a
   * file in one step ({@link RemoteOverwriteUnsupportedError}). On any failure and on
   * cancellation ({@link RemoteWriteCancelledError}) the temporary file is removed and the
   * target is left as it was. Returns the target as the server reports it afterwards.
   */
  writeFileAtomic(path: string, data: Buffer, options?: WriteOptions): Promise<RemoteStat>;
}
