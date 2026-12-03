/** {@link DeploymentTarget} over an SFTP session of an SSH connection. */
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import type { SFTPWrapper, Stats } from 'ssh2';
import { ConnectionError } from '../ssh/connectionError';
import {
  RemoteFileTooLargeError,
  RemoteOverwriteUnsupportedError,
  RemoteReadCancelledError,
  RemoteReadError,
  RemoteWriteCancelledError,
  RemoteWriteError,
  UnsafeRemotePathError,
  type DeploymentTarget,
  type RemoteEntry,
  type RemoteEntryType,
  type RemoteListing,
  type RemoteStat,
  type WriteOptions,
} from './deploymentTarget';

/**
 * SFTP status codes (draft-ietf-secsh-filexfer): SSH_FX_EOF, SSH_FX_NO_SUCH_FILE and
 * SSH_FX_FAILURE (OpenSSH answers with it, among others, when a folder already exists).
 */
const END_OF_FILE = 1;
const NO_SUCH_FILE = 2;
const FAILURE = 4;

/** Bytes sent in one write request of {@link SftpTarget.writeFileAtomic}; a cancel waits for one. */
export const WRITE_CHUNK = 64 * 1024;

/** How ssh2 says, synchronously and before sending anything, that the server lacks an extension. */
const UNSUPPORTED_EXTENSION = 'Server does not support this extended request';

/** Mode of a temporary file while it holds data: readable by the owner only. */
const TEMPORARY_MODE = 0o600;

/** Characters of the target's name kept in the temporary name, so that it stays short enough. */
const TEMPORARY_NAME_PREFIX = 100;

/** `.<name>.vscode-deployment-<random>.tmp` in the target's folder. */
export function temporaryPathFor(path: string): string {
  const name = posix.basename(path).slice(0, TEMPORARY_NAME_PREFIX);
  const random = randomBytes(8).toString('hex');
  return posix.join(posix.dirname(path), `.${name}.vscode-deployment-${random}.tmp`);
}

/** Bytes asked for in one read request; ssh2 splits larger requests itself. */
const READ_CHUNK = 64 * 1024;

/**
 * Read requests allowed per file: one per {@link MIN_PIECE} bytes of the limit and a reserve.
 * A server that answers every request with a byte or two would otherwise make millions of
 * round trips before the size limit is reached.
 */
const MIN_PIECE = 512;
const READ_RESERVE = 16;

export function maxReadRequests(maxBytes: number): number {
  return Math.ceil((maxBytes + 1) / MIN_PIECE) + READ_RESERVE;
}

/**
 * SFTP status errors carry the server's numeric status code and are returned as they are.
 * Anything else means the SFTP channel itself failed (closed, no response from the server);
 * that becomes a {@link ConnectionError}, so that callers can tell it from a bug.
 */
function channelError(error: Error, description: string): Error {
  if (typeof (error as Error & { code?: unknown }).code === 'number') {
    return error;
  }
  return new ConnectionError(`The SFTP session to ${description} ended: ${error.message}`);
}

function statusCode(error: Error): unknown {
  return (error as Error & { code?: unknown }).code;
}

function entryType(
  stats: Pick<Stats, 'isFile' | 'isDirectory' | 'isSymbolicLink'>,
): RemoteEntryType {
  if (stats.isFile()) {
    return 'file';
  }
  if (stats.isDirectory()) {
    return 'directory';
  }
  return stats.isSymbolicLink() ? 'symlink' : 'other';
}

/** The first `length` bytes of `buffer`, copied when they use less than half of it. */
function compact(buffer: Buffer, length: number): Buffer {
  if (length * 2 >= buffer.length) {
    return buffer.subarray(0, length);
  }
  const copy = Buffer.alloc(length);
  buffer.copy(copy, 0, 0, length);
  return copy;
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new RemoteWriteCancelledError();
  }
}

/** The mode without the file type bits. */
function permissions(stats: Pick<Stats, 'mode'>): number {
  return stats.mode & 0o7777;
}

export class SftpTarget implements DeploymentTarget {
  private readonly sftp: SFTPWrapper;
  private readonly description: string;
  /**
   * Whether the server replaces files in one step (`posix-rename`); `undefined` until the first
   * rename. A server announces its extensions once per session, so the answer holds for the
   * lifetime of this target.
   */
  private posixRename: boolean | undefined;

  constructor(sftp: SFTPWrapper, description: string) {
    this.sftp = sftp;
    this.description = description;
  }

  describe(): string {
    return this.description;
  }

  realpath(path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      this.sftp.realpath(path, (error, absolute) => {
        if (error instanceof Error) {
          reject(channelError(error, this.description));
        } else {
          resolve(absolute);
        }
      });
    });
  }

  stat(path: string): Promise<RemoteStat | null> {
    return this.statWith('stat', path);
  }

  lstat(path: string): Promise<RemoteStat | null> {
    return this.statWith('lstat', path);
  }

  private statWith(method: 'stat' | 'lstat', path: string): Promise<RemoteStat | null> {
    return new Promise((resolve, reject) => {
      this.sftp[method](path, (error, stats) => {
        if (!(error instanceof Error)) {
          resolve({
            type: entryType(stats),
            size: stats.size,
            mtime: stats.mtime,
            mode: stats.mode & 0o7777,
          });
        } else if ((error as Error & { code?: unknown }).code === NO_SUCH_FILE) {
          resolve(null);
        } else {
          reject(channelError(error, this.description));
        }
      });
    });
  }

  /**
   * Reads the file through its handle, request by request, into one buffer that grows by
   * doubling up to `maxBytes + 1` bytes: the limit holds whatever size the server reports, one
   * byte more than the limit tells a file of exactly `maxBytes` from a larger one, and the
   * memory used stays within twice the data read (and one read request), also when the server
   * answers every request with a single byte. The number of requests is limited as well
   * ({@link maxReadRequests}). Like {@link readdir}, the answer never waits for the handle to
   * close.
   */
  readFile(path: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
    const capacityLimit = maxBytes + 1;
    const maxRequests = maxReadRequests(maxBytes);
    return new Promise((resolve, reject) => {
      this.sftp.open(path, 'r', (openError, handle) => {
        if (openError instanceof Error) {
          reject(channelError(openError, this.description));
          return;
        }
        const finish = (outcome: () => void): void => {
          outcome();
          // Closing a handle after reading cannot change what was read.
          this.sftp.close(handle, () => undefined);
        };
        let buffer = Buffer.alloc(Math.min(READ_CHUNK, capacityLimit));
        let length = 0;
        let requests = 0;
        const next = (): void => {
          if (signal?.aborted === true) {
            finish(() => {
              reject(new RemoteReadCancelledError());
            });
            return;
          }
          if (requests >= maxRequests) {
            finish(() => {
              reject(
                new RemoteReadError(
                  `The server sent the file in too many small pieces (more than ${maxRequests} ` +
                    'read requests), so reading was stopped.',
                ),
              );
            });
            return;
          }
          if (length === buffer.length) {
            const grown = Buffer.alloc(Math.min(buffer.length * 2, capacityLimit));
            buffer.copy(grown, 0, 0, length);
            buffer = grown;
          }
          requests += 1;
          const wanted = Math.min(READ_CHUNK, buffer.length - length);
          this.sftp.read(handle, buffer, length, wanted, length, (readError, bytesRead) => {
            if (readError instanceof Error) {
              finish(() => {
                reject(channelError(readError, this.description));
              });
              return;
            }
            if (bytesRead === 0) {
              finish(() => {
                resolve(compact(buffer, length));
              });
              return;
            }
            length += bytesRead;
            if (length > maxBytes) {
              finish(() => {
                reject(new RemoteFileTooLargeError(maxBytes));
              });
            } else {
              next();
            }
          });
        };
        next();
      });
    });
  }

  /**
   * Reads the directory batch by batch through its handle, so that a directory with a huge
   * number of entries is not read beyond `maxEntries` (the server decides how large a batch
   * is), and a server that keeps sending empty batches is not read beyond a bounded number of
   * them. The answer never waits for the handle to close: on a channel that is gone, `close`
   * never calls back.
   */
  readdir(path: string, maxEntries: number): Promise<RemoteListing> {
    const maxBatches = maxEntries + 2;
    return new Promise((resolve, reject) => {
      this.sftp.opendir(path, (openError, handle) => {
        if (openError instanceof Error) {
          reject(channelError(openError, this.description));
          return;
        }
        const entries: RemoteEntry[] = [];
        let batches = 0;
        const finish = (outcome: () => void): void => {
          outcome();
          // Closing a handle after reading cannot change the listing; its answer is not awaited.
          this.sftp.close(handle, () => undefined);
        };
        const next = (): void => {
          this.sftp.readdir(handle, (readError, list) => {
            if (readError instanceof Error) {
              if (statusCode(readError) === END_OF_FILE) {
                finish(() => {
                  resolve({ entries, truncated: false });
                });
              } else {
                finish(() => {
                  reject(channelError(readError, this.description));
                });
              }
              return;
            }
            batches += 1;
            for (const item of list) {
              if (item.filename !== '.' && item.filename !== '..') {
                entries.push({ name: item.filename, type: entryType(item.attrs) });
              }
            }
            if (entries.length > maxEntries || batches >= maxBatches) {
              finish(() => {
                resolve({ entries: entries.slice(0, maxEntries), truncated: true });
              });
            } else {
              next();
            }
          });
        };
        next();
      });
    });
  }

  /**
   * Walks down from `root` with `lstat` and refuses a symbolic link below it instead of
   * following it: a link planted in the deployed tree (for example `uploads -> /etc`) would
   * otherwise let an upload create folders and write files anywhere the SSH user may write.
   * The root itself is followed, because the user chose it and deployment roots are often
   * links (`current -> releases/42`). Once one folder had to be created, the ones below it
   * cannot exist yet, so they are created without looking first. A folder that somebody else
   * creates at the same moment is accepted when it is a real folder.
   *
   * The check and the use are separate requests, so a folder replaced by a link right after
   * the check is not noticed; preventing that would need `openat`-like requests that SFTP v3
   * does not have.
   */
  async mkdirp(path: string, root: string): Promise<void> {
    const base = posix.normalize(root);
    const target = posix.normalize(path);
    const relative = posix.relative(base, target);
    if (
      !posix.isAbsolute(base) ||
      !posix.isAbsolute(target) ||
      relative === '..' ||
      relative.startsWith('../')
    ) {
      throw new UnsafeRemotePathError(path, 'outsideRoot');
    }
    const rootStat = await this.stat(base);
    if (rootStat?.type !== 'directory') {
      throw new UnsafeRemotePathError(base, 'rootNotAFolder');
    }
    let current = base;
    let creating = false;
    for (const segment of relative === '' ? [] : relative.split('/')) {
      current = posix.join(current, segment);
      if (!creating) {
        const found = await this.lstat(current);
        if (found !== null) {
          checkFolder(current, found);
          continue;
        }
        creating = true;
      }
      await this.makeFolder(current);
    }
  }

  private async makeFolder(path: string): Promise<void> {
    try {
      await this.request<undefined>((done) => {
        this.sftp.mkdir(path, done);
      });
    } catch (error) {
      // OpenSSH reports an existing folder as a plain failure; what is there now decides.
      if (statusCode(error as Error) !== FAILURE) {
        throw error;
      }
      const found = await this.lstat(path);
      if (found === null) {
        throw error;
      }
      checkFolder(path, found);
    }
  }

  /**
   * The safe write:
   *
   * 1. `lstat` of the target: a symbolic link or anything but a regular file is refused, so
   *    the write can never go through a link to another file.
   * 2. A temporary file next to the target, opened with `'wx'` (fails when the name exists).
   *    For an existing target it is created with `0600`. For a new file it is created without
   *    a mode, so that the server gives it the mode its umask gives every new file, which is
   *    read back with `fstat`; it is then restricted to `0600` before the first byte, so the
   *    data is never readable by others before the rename either.
   * 3. The data, piece by piece (the signal is checked between pieces), `fsync` when the
   *    server offers it, and `fchmod` to the final mode: the mode of the existing target, or
   *    the umask mode read in step 2.
   * 4. An existing target is replaced with `posix-rename`, in one step. Without that extension
   *    it is not touched ({@link RemoteOverwriteUnsupportedError}): removing it first would
   *    leave a moment without the file. A new file is moved with the plain SFTP rename, which
   *    never replaces a file that appeared meanwhile.
   * 5. `lstat` of the target, whose size and modification time go to `state.json`.
   *
   * On any failure and on cancellation the temporary file is removed before the error is
   * passed on. When the connection itself ended, nothing more can be sent, so the temporary
   * file (`0600`, named after the target) may stay on the server.
   */
  async writeFileAtomic(
    path: string,
    data: Buffer,
    options: WriteOptions = {},
  ): Promise<RemoteStat> {
    const { signal } = options;
    throwIfCancelled(signal);
    const existing = await this.lstat(path);
    if (existing !== null) {
      if (existing.type === 'symlink') {
        throw new UnsafeRemotePathError(path, 'symlinkTarget');
      }
      if (existing.type !== 'file') {
        throw new UnsafeRemotePathError(path, 'notAFile');
      }
      if (this.posixRename === false) {
        throw new RemoteOverwriteUnsupportedError(path);
      }
    }
    const temporary = temporaryPathFor(path);
    const handle = await this.request<Buffer>((done) => {
      if (existing === null) {
        this.sftp.open(temporary, 'wx', done);
      } else {
        this.sftp.open(temporary, 'wx', { mode: TEMPORARY_MODE }, done);
      }
    });
    let open = true;
    try {
      let mode: number;
      if (existing === null) {
        const created = await this.request<Stats>((done) => {
          this.sftp.fstat(handle, done);
        });
        mode = permissions(created);
        await this.request<undefined>((done) => {
          this.sftp.fchmod(handle, TEMPORARY_MODE, done);
        });
      } else {
        mode = existing.mode;
      }
      for (let offset = 0; offset < data.length; offset += WRITE_CHUNK) {
        throwIfCancelled(signal);
        const length = Math.min(WRITE_CHUNK, data.length - offset);
        await this.request<number>((done) => {
          this.sftp.write(handle, data, offset, length, offset, done);
        });
      }
      await this.fsyncIfOffered(handle);
      await this.request<undefined>((done) => {
        this.sftp.fchmod(handle, mode, done);
      });
      open = false;
      await this.request<undefined>((done) => {
        this.sftp.close(handle, done);
      });
      throwIfCancelled(signal);
      await this.moveIntoPlace(temporary, path, existing !== null);
    } catch (error) {
      await this.discard(temporary, open ? handle : undefined, error);
      throw error;
    }
    const written = await this.lstat(path);
    if (written?.type !== 'file') {
      throw new RemoteWriteError(
        `${path} was written, but the server no longer reports it as a file.`,
      );
    }
    return written;
  }

  /** One SFTP request as a promise; errors as in {@link channelError}. */
  private request<T>(send: (done: (error?: Error | null, value?: T) => void) => void): Promise<T> {
    return new Promise((resolve, reject) => {
      send((error, value) => {
        if (error instanceof Error) {
          reject(channelError(error, this.description));
        } else {
          resolve(value as T);
        }
      });
    });
  }

  private async fsyncIfOffered(handle: Buffer): Promise<void> {
    await this.request<undefined>((done) => {
      try {
        this.sftp.ext_openssh_fsync(handle, (error) => {
          done(error);
        });
      } catch (error) {
        if (!(error instanceof Error) || error.message !== UNSUPPORTED_EXTENSION) {
          throw error;
        }
        // The server does not offer fsync; the data is as durable as its file system makes it.
        done();
      }
    });
  }

  /**
   * A new file is moved with the plain SFTP rename, which fails when the target exists (OpenSSH
   * links, then unlinks): a file that somebody else created since the `lstat` is kept, not
   * replaced. An existing file is replaced with `posix-rename` only.
   */
  private moveIntoPlace(temporary: string, path: string, replacing: boolean): Promise<void> {
    return this.request<undefined>((done) => {
      if (!replacing) {
        this.sftp.rename(temporary, path, done);
        return;
      }
      if (this.posixRename !== false) {
        try {
          this.sftp.ext_openssh_rename(temporary, path, done);
          this.posixRename = true;
          return;
        } catch (error) {
          if (!(error instanceof Error) || error.message !== UNSUPPORTED_EXTENSION) {
            throw error;
          }
          this.posixRename = false;
        }
      }
      throw new RemoteOverwriteUnsupportedError(path);
    });
  }

  /**
   * Closes and removes the temporary file after `cause`. When the channel ended, requests are
   * sent without waiting: ssh2 never answers a request made after that.
   */
  private async discard(
    temporary: string,
    handle: Buffer | undefined,
    cause: unknown,
  ): Promise<void> {
    if (cause instanceof ConnectionError) {
      if (handle !== undefined) {
        this.sftp.close(handle, () => undefined);
      }
      this.sftp.unlink(temporary, () => undefined);
      return;
    }
    if (handle !== undefined) {
      // A failed close changes nothing here: the file is removed next either way.
      await new Promise<void>((resolve) => {
        this.sftp.close(handle, () => {
          resolve();
        });
      });
    }
    const removal = await new Promise<Error | undefined>((resolve) => {
      this.sftp.unlink(temporary, (error) => {
        resolve(error instanceof Error ? error : undefined);
      });
    });
    if (removal !== undefined && statusCode(removal) !== NO_SUCH_FILE) {
      throw new RemoteWriteError(
        `The write failed and its temporary file ${temporary} could not be removed: ` +
          removal.message,
        { cause },
      );
    }
  }
}

function checkFolder(path: string, found: RemoteStat): void {
  if (found.type === 'symlink') {
    throw new UnsafeRemotePathError(path, 'symlinkFolder');
  }
  if (found.type !== 'directory') {
    throw new UnsafeRemotePathError(path, 'notAFolder');
  }
}
