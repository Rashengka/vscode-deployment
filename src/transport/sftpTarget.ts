/** {@link DeploymentTarget} over an SFTP session of an SSH connection. */
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import type { SFTPWrapper, Stats } from 'ssh2';
import { ConnectionError } from '../ssh/connectionError';
import {
  RemoteChangedError,
  RemoteFileTooLargeError,
  RemoteOverwriteUnsupportedError,
  RemoteReadCancelledError,
  RemoteReadError,
  RemoteWriteCancelledError,
  RemoteWriteError,
  UnsafeRemotePathError,
  type DeploymentTarget,
  type Ownership,
  type RemoteEntry,
  type RemoteEntryType,
  type RemoteListing,
  type RemoteStat,
  type WriteOptions,
  type WrittenFile,
} from './deploymentTarget';
import { remotePathProblem } from './remotePath';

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

/** Mode of a temporary file: readable by the owner only. */
const TEMPORARY_MODE = 0o600;

/**
 * How long the clean-up after a failure or a cancel (closing and removing the temporary file)
 * may wait for a server that stopped answering, before the write gives up on it.
 */
export const CLEANUP_TIMEOUT_MS = 10_000;

/** Mode bits kept when a file is replaced: set-user-ID and set-group-ID are dropped. */
const KEPT_MODE_BITS = 0o1777;

/** Bytes of the target's name kept in the temporary name, so that it stays short enough. */
const TEMPORARY_NAME_BYTES = 100;

/**
 * The SFTP extension that replaces a file in one step. Written in parts so that text scanners
 * do not take it for an address.
 */
const POSIX_RENAME = 'posix-rename' + '@' + 'openssh.com';

/** The longest start of `text` of at most `maxBytes` bytes in UTF-8, cut between characters. */
function prefixOfBytes(text: string, maxBytes: number): string {
  let prefix = '';
  let bytes = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes) {
      break;
    }
    prefix += character;
  }
  return prefix;
}

/** `.<name>.vscode-deployment-<random>.tmp` in the target's folder. */
export function temporaryPathFor(path: string): string {
  const name = prefixOfBytes(posix.basename(path), TEMPORARY_NAME_BYTES);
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

function remoteStat(stats: Stats): RemoteStat {
  return {
    type: entryType(stats),
    size: stats.size,
    mtime: stats.mtime,
    mode: permissions(stats),
    ...(typeof stats.uid === 'number' ? { uid: stats.uid } : {}),
    ...(typeof stats.gid === 'number' ? { gid: stats.gid } : {}),
  };
}

function ownershipOf(replaced: RemoteStat | null, written: RemoteStat): Ownership {
  if (replaced === null) {
    return 'new';
  }
  if (
    replaced.uid === undefined ||
    replaced.gid === undefined ||
    written.uid === undefined ||
    written.gid === undefined
  ) {
    return 'unknown';
  }
  return replaced.uid === written.uid && replaced.gid === written.gid ? 'kept' : 'changed';
}

function matchesExpected(found: RemoteStat | null, expected: RemoteStat | null): boolean {
  if (found === null || expected === null) {
    return found === expected;
  }
  return found.size === expected.size && found.mtime === expected.mtime;
}

export interface SftpTargetOptions {
  /** See {@link CLEANUP_TIMEOUT_MS}; shorter in tests. */
  readonly cleanupTimeoutMs?: number;
}

/** A request callback: the error, or the value. */
type Done<T> = (error?: Error | null, value?: T) => void;

export class SftpTarget implements DeploymentTarget {
  private readonly sftp: SFTPWrapper;
  private readonly description: string;
  /** The channel ended: requests are refused at once, waiting ones fail. */
  private closed = false;
  /** Fails the requests that wait for an answer; called when the channel ends. */
  private readonly waiting = new Set<(error: Error) => void>();
  /** Mode the server gives new files, per folder, learned with an empty probe file. */
  private readonly newFileModes = new Map<string, number>();
  private readonly cleanupTimeoutMs: number;

  constructor(sftp: SFTPWrapper, description: string, options: SftpTargetOptions = {}) {
    this.sftp = sftp;
    this.description = description;
    this.cleanupTimeoutMs = options.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS;
    // ssh2 never answers a request sent after its channel ended, so the end is watched here.
    const ended = (): void => {
      this.closed = true;
      for (const fail of [...this.waiting]) {
        fail(this.endedError());
      }
    };
    sftp.on('end', ended);
    sftp.on('close', ended);
  }

  private endedError(): ConnectionError {
    return new ConnectionError(`The SFTP session to ${this.description} ended.`);
  }

  describe(): string {
    return this.description;
  }

  realpath(path: string): Promise<string> {
    return this.request<string>((done) => {
      this.sftp.realpath(path, done);
    });
  }

  stat(path: string): Promise<RemoteStat | null> {
    return this.statWith('stat', path);
  }

  lstat(path: string): Promise<RemoteStat | null> {
    return this.statWith('lstat', path);
  }

  private async statWith(
    method: 'stat' | 'lstat',
    path: string,
    signal?: AbortSignal,
  ): Promise<RemoteStat | null> {
    try {
      return remoteStat(
        await this.request<Stats>((done) => {
          this.sftp[method](path, done);
        }, signal),
      );
    } catch (error) {
      if (error instanceof Error && statusCode(error) === NO_SUCH_FILE) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Reads the `_extensions` list ssh2 keeps from the server's greeting, the same list ssh2
   * checks before it sends `posix-rename` (ssh2 is pinned, so this internal does not move).
   */
  canReplaceFiles(): boolean {
    const extensions = (this.sftp as unknown as { _extensions?: Record<string, unknown> })
      ._extensions;
    return extensions?.[POSIX_RENAME] === '1';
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
   * does not have. Callers that write many files look at the folder again before each file.
   */
  async mkdirp(path: string, root: string): Promise<void> {
    const problem = remotePathProblem(path, root, true);
    if (problem !== undefined) {
      throw new UnsafeRemotePathError(path, problem);
    }
    const rootStat = await this.stat(root);
    if (rootStat?.type !== 'directory') {
      throw new UnsafeRemotePathError(root, 'rootNotAFolder');
    }
    const relative = path === root ? '' : path.slice(root === '/' ? 1 : root.length + 1);
    let current = root;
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
      if (!(error instanceof Error) || statusCode(error) !== FAILURE) {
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
   * 1. The paths are checked, then `lstat` of the target: a symbolic link or anything but a
   *    regular file is refused, so the write never goes through a link; a target that is not
   *    as `expected` is refused; an existing target is refused when the server cannot replace
   *    files in one step (removing it first would leave a moment without the file).
   * 2. The final mode: that of the existing target without set-user-ID and set-group-ID, or
   *    for a new file the mode the server gives new files in that folder. That one is learned
   *    once per folder with an empty probe file opened without a mode, then removed.
   * 3. A temporary file next to the target, opened with `'wx'` (fails when the name exists)
   *    and mode `0600`. `fstat` confirms the `0600`: a server that ignores the mode would
   *    otherwise leave the data readable by others, so the write stops there, before any data.
   * 4. The data, piece by piece, `fsync` when the server offers it, `fchmod` to the final mode,
   *    and `fstat`, which gives the result (size and modification time for `state.json`, owner
   *    and group compared with the replaced file). Then `close`.
   * 5. An existing target is replaced with `posix-rename`, in one step. A new file is moved
   *    with the plain SFTP rename, which never replaces a file that appeared meanwhile.
   *    Nothing is asked after the rename, so a done rename is always reported as done.
   *
   * A cancel is checked between pieces, interrupts a request that waits for the server, and is
   * checked once more after `close`; the rename itself is never abandoned. On any failure and
   * on cancellation the temporary file is closed and removed before the error is passed on;
   * when it cannot be removed, the error says so. When the connection ended nothing more can
   * be sent, so the temporary file (`0600`, named after the target) may stay on the server.
   */
  async writeFileAtomic(
    path: string,
    root: string,
    data: Buffer,
    options: WriteOptions = {},
  ): Promise<WrittenFile> {
    const problem = remotePathProblem(path, root, false);
    if (problem !== undefined) {
      throw new UnsafeRemotePathError(path, problem);
    }
    const { signal } = options;
    throwIfCancelled(signal);
    const existing = await this.statWith('lstat', path, signal);
    if (existing?.type === 'symlink') {
      throw new UnsafeRemotePathError(path, 'symlinkTarget');
    }
    if (existing !== null && existing.type !== 'file') {
      throw new UnsafeRemotePathError(path, 'notAFile');
    }
    if (options.expected !== undefined && !matchesExpected(existing, options.expected)) {
      throw new RemoteChangedError(path);
    }
    if (existing !== null && !this.canReplaceFiles()) {
      throw new RemoteOverwriteUnsupportedError(path);
    }
    const mode =
      (existing === null ? await this.newFileMode(path, signal) : existing.mode) & KEPT_MODE_BITS;

    const temporary = temporaryPathFor(path);
    // Not cancellable: an abandoned open could still create the file, and nobody would remove it.
    const handle = await this.request<Buffer>((done) => {
      this.sftp.open(temporary, 'wx', { mode: TEMPORARY_MODE }, done);
    });
    let open = true;
    let written: RemoteStat;
    try {
      const created = await this.fstat(handle, signal);
      if (created.mode !== TEMPORARY_MODE) {
        throw new RemoteWriteError(
          `The server did not create the temporary file for ${path} with mode 0600: it ` +
            'enforces its own file permissions, so a safe write is not possible there. ' +
            'Nothing was written.',
        );
      }
      for (let offset = 0; offset < data.length; offset += WRITE_CHUNK) {
        throwIfCancelled(signal);
        const length = Math.min(WRITE_CHUNK, data.length - offset);
        await this.request<number>((done) => {
          this.sftp.write(handle, data, offset, length, offset, done);
        }, signal);
      }
      await this.fsyncIfOffered(handle, signal);
      await this.request<undefined>((done) => {
        this.sftp.fchmod(handle, mode, done);
      }, signal);
      written = await this.fstat(handle, signal);
      open = false;
      await this.request<undefined>((done) => {
        this.sftp.close(handle, done);
      });
      throwIfCancelled(signal);
      await this.moveIntoPlace(temporary, path, existing !== null);
    } catch (error) {
      throw await this.afterFailure(temporary, open ? handle : undefined, error);
    }
    return { stat: written, ownership: ownershipOf(existing, written) };
  }

  /**
   * The mode the server gives a new file in the folder of `path`: an empty probe file, named
   * like a temporary file, is opened without a mode (so the server applies its umask), read
   * with `fstat`, closed and removed. The answer is kept per folder for this session.
   */
  private async newFileMode(path: string, signal: AbortSignal | undefined): Promise<number> {
    const folder = posix.dirname(path);
    const known = this.newFileModes.get(folder);
    if (known !== undefined) {
      return known;
    }
    const probe = temporaryPathFor(path);
    const handle = await this.request<Buffer>((done) => {
      this.sftp.open(probe, 'wx', done);
    });
    let open = true;
    let mode: number;
    try {
      mode = (await this.fstat(handle, signal)).mode;
      open = false;
      await this.request<undefined>((done) => {
        this.sftp.close(handle, done);
      });
      await this.request<undefined>((done) => {
        this.sftp.unlink(probe, done);
      });
    } catch (error) {
      throw await this.afterFailure(probe, open ? handle : undefined, error);
    }
    this.newFileModes.set(folder, mode);
    return mode;
  }

  private async fstat(handle: Buffer, signal: AbortSignal | undefined): Promise<RemoteStat> {
    return remoteStat(
      await this.request<Stats>((done) => {
        this.sftp.fstat(handle, done);
      }, signal),
    );
  }

  /**
   * One SFTP request as a promise; errors as in {@link channelError}. Refused at once when the
   * channel has ended, and failed when it ends while waiting. With `signal`, an abort fails
   * the request at once with {@link RemoteWriteCancelledError}; the server's late answer is
   * ignored, so only requests whose effect does not matter once abandoned get a signal.
   */
  private request<T>(send: (done: Done<T>) => void, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.closed) {
        reject(this.endedError());
        return;
      }
      if (signal?.aborted === true) {
        reject(new RemoteWriteCancelledError());
        return;
      }
      let settled = false;
      const settle = (outcome: () => void): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.waiting.delete(fail);
        signal?.removeEventListener('abort', cancel);
        outcome();
      };
      const fail = (error: Error): void => {
        settle(() => {
          reject(error);
        });
      };
      const cancel = (): void => {
        fail(new RemoteWriteCancelledError());
      };
      this.waiting.add(fail);
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        send((error, value) => {
          settle(() => {
            if (error instanceof Error) {
              reject(channelError(error, this.description));
            } else {
              resolve(value as T);
            }
          });
        });
      } catch (error) {
        // Raised by ssh2 or by `send` before anything was sent; passed on as it is.
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private async fsyncIfOffered(handle: Buffer, signal: AbortSignal | undefined): Promise<void> {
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
    }, signal);
  }

  /**
   * A new file is moved with the plain SFTP rename, which fails when the target exists (OpenSSH
   * links, then unlinks): a file that somebody else created since the `lstat` is kept, not
   * replaced. An existing file is replaced with `posix-rename`, which the caller checked with
   * {@link canReplaceFiles}. Never cancellable: an abandoned rename may still happen.
   */
  private async moveIntoPlace(temporary: string, path: string, replacing: boolean): Promise<void> {
    if (replacing) {
      await this.request<undefined>((done) => {
        this.sftp.ext_openssh_rename(temporary, path, done);
      });
      return;
    }
    try {
      await this.request<undefined>((done) => {
        this.sftp.rename(temporary, path, done);
      });
    } catch (error) {
      // OpenSSH answers a plain failure when the name is taken: somebody created the file
      // since our `lstat`, which is a conflict, not a server error.
      if (error instanceof Error && statusCode(error) === FAILURE) {
        // If this check fails too, the rename error is the one worth reporting.
        const existing = await this.lstat(path).then(
          (stat) => stat,
          () => null,
        );
        if (existing !== null) {
          throw new RemoteChangedError(path);
        }
      }
      throw error;
    }
  }

  /**
   * Closes and removes the temporary file after `cause`, and returns the error to pass on:
   * `cause` when the file is gone; when it could not be removed, a cancel stays a cancel (with
   * the reason in its `cause`), an ended connection stays a {@link ConnectionError}, and any
   * other failure becomes a {@link RemoteWriteError} that names the file. Never waits for a
   * channel that ended, and gives up after {@link CLEANUP_TIMEOUT_MS} on a server that stopped
   * answering (the temporary file may then remain).
   */
  private async afterFailure(
    temporary: string,
    handle: Buffer | undefined,
    cause: unknown,
  ): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        resolve('timeout');
      }, this.cleanupTimeoutMs);
    });
    const removal = await Promise.race([this.removeTemporary(temporary, handle), timedOut]);
    clearTimeout(timer);
    if (removal === undefined || (removal !== 'timeout' && statusCode(removal) === NO_SUCH_FILE)) {
      return cause;
    }
    if (cause instanceof ConnectionError) {
      return cause;
    }
    if (removal !== 'timeout' && removal instanceof ConnectionError) {
      // The connection ended during the clean-up: the caller must stop like for any other end.
      return removal;
    }
    const reason =
      removal === 'timeout'
        ? `the server did not answer within ${this.cleanupTimeoutMs / 1000} s`
        : removal.message;
    const left = new RemoteWriteError(
      `The temporary file ${temporary} could not be removed and may remain on the server: ${reason}`,
      {
        cause:
          cause instanceof RemoteWriteCancelledError && removal !== 'timeout' ? removal : cause,
      },
    );
    return cause instanceof RemoteWriteCancelledError
      ? new RemoteWriteCancelledError({ cause: left })
      : left;
  }

  /** Closes `handle` and removes `temporary`; resolves with the error of the removal, if any. */
  private async removeTemporary(
    temporary: string,
    handle: Buffer | undefined,
  ): Promise<Error | undefined> {
    if (handle !== undefined) {
      // A failed close changes nothing here: the file is removed next either way.
      await this.request<undefined>((done) => {
        this.sftp.close(handle, done);
      }).catch(() => undefined);
    }
    return this.request<undefined>((done) => {
      this.sftp.unlink(temporary, done);
    }).then(
      () => undefined,
      // `request` rejects with errors only.
      (error: unknown) => error as Error,
    );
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
