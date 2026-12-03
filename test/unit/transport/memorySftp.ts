/**
 * An in-memory SFTP session with the methods {@link SftpTarget} uses to write files, answering
 * like ssh2 and an OpenSSH server: status errors carry numeric codes, `rename` does not replace
 * an existing file, `posix-rename` does, an unsupported extension throws synchronously, and the
 * extensions the server announced are listed in `_extensions`.
 */
import { EventEmitter } from 'node:events';
import { posix } from 'node:path';
import type { SFTPWrapper } from 'ssh2';

interface Owner {
  uid: number;
  gid: number;
}

export type MemoryNode =
  | ({ kind: 'file'; data: Buffer; mode: number; mtime: number } & Owner)
  | ({ kind: 'dir'; mode: number } & Owner)
  | { kind: 'symlink'; to: string };

/** One recorded call: the method and its path or handle arguments. */
export type Call = readonly [string, ...unknown[]];

export interface MemorySftpOptions {
  readonly posixRename?: boolean;
  readonly fsync?: boolean;
  /** The mode a file created without a mode gets (0666 with the server's umask). */
  readonly umaskMode?: number;
  /** A server that ignores the mode asked for in `open` and always applies its umask. */
  readonly ignoreOpenMode?: boolean;
  /** Owner of the files the SSH user creates. */
  readonly owner?: Owner;
  /** Fails a call with the returned error before it does anything. */
  readonly fail?: (method: string, args: readonly unknown[]) => Error | undefined;
  /** Calls that are never answered, like a server that hangs. */
  readonly stall?: (method: string, args: readonly unknown[]) => boolean;
  /** Runs before a call answers, for example to abort a signal in the middle. */
  readonly before?: (method: string, args: readonly unknown[]) => void;
}

export const NO_SUCH_FILE = 2;
export const FAILURE = 4;

function status(code: number, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const TYPE_BITS = { file: 0o100000, dir: 0o040000, symlink: 0o120000 } as const;
const POSIX_RENAME = 'posix-rename' + '@' + 'openssh.com';

export class MemorySftp {
  readonly nodes = new Map<string, MemoryNode>([
    ['/', { kind: 'dir', mode: 0o755, uid: 0, gid: 0 }],
  ]);
  readonly calls: Call[] = [];
  private readonly handles = new Map<string, string>();
  private readonly events = new EventEmitter();
  private nextHandle = 0;
  private clock = 1_700_000_000;
  private dead = false;
  private readonly options: MemorySftpOptions;
  private readonly owner: Owner;

  constructor(options: MemorySftpOptions = {}) {
    this.options = options;
    this.owner = options.owner ?? { uid: 1000, gid: 1000 };
  }

  addDir(path: string, mode = 0o755): void {
    this.nodes.set(path, { kind: 'dir', mode, ...this.owner });
  }

  addFile(path: string, content: string, mode = 0o644, owner: Owner = this.owner): void {
    this.nodes.set(path, { kind: 'file', data: Buffer.from(content), mode, mtime: 1, ...owner });
  }

  addSymlink(path: string, to: string): void {
    this.nodes.set(path, { kind: 'symlink', to });
  }

  content(path: string): string | undefined {
    const node = this.nodes.get(path);
    return node?.kind === 'file' ? node.data.toString() : undefined;
  }

  mode(path: string): number | undefined {
    const node = this.nodes.get(path);
    return node === undefined || node.kind === 'symlink' ? undefined : node.mode;
  }

  /** Paths of the files whose name looks like one of our temporary files. */
  temporaryFiles(): string[] {
    return [...this.nodes.keys()].filter((path) => path.endsWith('.tmp'));
  }

  methods(): string[] {
    return this.calls.map(([method]) => method);
  }

  /**
   * The channel ends: `end` and `close` are emitted, and from now on no request is answered,
   * not even the ones already waiting (ssh2 answers those with an error; never answering is
   * the worse case).
   */
  endChannel(): void {
    this.dead = true;
    this.events.emit('end');
    this.events.emit('close');
  }

  /** Follows symbolic links of the last component (enough for these tests). */
  private resolve(path: string): MemoryNode | undefined {
    let node = this.nodes.get(path);
    for (let hops = 0; node?.kind === 'symlink' && hops < 8; hops += 1) {
      node = this.nodes.get(node.to);
    }
    return node;
  }

  private stats(node: MemoryNode): unknown {
    const mode = node.kind === 'symlink' ? 0o777 : node.mode;
    return {
      isFile: () => node.kind === 'file',
      isDirectory: () => node.kind === 'dir',
      isSymbolicLink: () => node.kind === 'symlink',
      size: node.kind === 'file' ? node.data.length : 0,
      mtime: node.kind === 'file' ? node.mtime : 0,
      mode: TYPE_BITS[node.kind] | mode,
      uid: node.kind === 'symlink' ? 0 : node.uid,
      gid: node.kind === 'symlink' ? 0 : node.gid,
    };
  }

  private parentIsDir(path: string): boolean {
    return this.resolve(posix.dirname(path))?.kind === 'dir';
  }

  private file(handle: Buffer): { path: string; node: MemoryNode & { kind: 'file' } } {
    const path = this.handles.get(handle.toString());
    const node = path === undefined ? undefined : this.nodes.get(path);
    if (path === undefined || node?.kind !== 'file') {
      throw new Error(`Unknown handle ${handle.toString()}`);
    }
    return { path, node };
  }

  /** Records the call, applies the injected failure, and answers asynchronously. */
  private call(
    method: string,
    args: readonly unknown[],
    callback: (error: Error | undefined, value?: unknown) => void,
    work: () => unknown,
  ): void {
    this.calls.push([method, ...args]);
    if (this.dead || this.options.stall?.(method, args) === true) {
      return;
    }
    const injected = this.options.fail?.(method, args);
    setImmediate(() => {
      this.options.before?.(method, args);
      if (this.dead) {
        return;
      }
      if (injected !== undefined) {
        callback(injected);
        return;
      }
      let value: unknown;
      try {
        value = work();
      } catch (error) {
        callback(error as Error);
        return;
      }
      callback(undefined, value);
    });
  }

  session(): SFTPWrapper {
    const statOf =
      (follow: boolean) => (path: string, callback: (e?: Error, v?: unknown) => void) => {
        this.call(follow ? 'stat' : 'lstat', [path], callback, () => {
          const node = follow ? this.resolve(path) : this.nodes.get(path);
          if (node === undefined) {
            throw status(NO_SUCH_FILE, 'No such file');
          }
          return this.stats(node);
        });
      };
    const extensions: Record<string, string> = {};
    if (this.options.posixRename !== false) {
      extensions[POSIX_RENAME] = '1';
    }
    const session = {
      _extensions: extensions,
      on: (event: string, listener: () => void) => {
        this.events.on(event, listener);
        return session;
      },
      stat: statOf(true),
      lstat: statOf(false),
      open: (
        path: string,
        flags: string,
        attrs: { mode?: number } | ((e?: Error, v?: unknown) => void),
        maybe?: (e?: Error, v?: unknown) => void,
      ) => {
        const callback = typeof attrs === 'function' ? attrs : maybe;
        const mode = typeof attrs === 'function' ? undefined : attrs.mode;
        if (callback === undefined) {
          throw new Error('open without a callback');
        }
        this.call('open', [path, flags, mode], callback, () => {
          if (flags !== 'wx') {
            throw new Error(`Unexpected flags ${flags}`);
          }
          if (this.nodes.has(path)) {
            throw status(FAILURE, 'Failure');
          }
          if (!this.parentIsDir(path)) {
            throw status(NO_SUCH_FILE, 'No such file');
          }
          const umask = this.options.umaskMode ?? 0o644;
          this.nodes.set(path, {
            kind: 'file',
            data: Buffer.alloc(0),
            mode: mode === undefined || this.options.ignoreOpenMode === true ? umask : mode,
            mtime: this.clock,
            ...this.owner,
          });
          this.nextHandle += 1;
          const handle = `h${this.nextHandle}`;
          this.handles.set(handle, path);
          return Buffer.from(handle);
        });
      },
      fstat: (handle: Buffer, callback: (e?: Error, v?: unknown) => void) => {
        this.call('fstat', [handle.toString()], callback, () => this.stats(this.file(handle).node));
      },
      fchmod: (handle: Buffer, mode: number, callback: (e?: Error) => void) => {
        this.call('fchmod', [handle.toString(), mode], callback, () => {
          this.file(handle).node.mode = mode;
        });
      },
      write: (
        handle: Buffer,
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
        callback: (e?: Error, v?: unknown) => void,
      ) => {
        this.call('write', [handle.toString(), position, length], callback, () => {
          const { node } = this.file(handle);
          const end = position + length;
          const grown = Buffer.alloc(Math.max(node.data.length, end));
          node.data.copy(grown);
          buffer.copy(grown, position, offset, offset + length);
          node.data = grown;
          this.clock += 1;
          node.mtime = this.clock;
          return length;
        });
      },
      ext_openssh_fsync: (handle: Buffer, callback: (e?: Error) => void) => {
        if (this.options.fsync !== true) {
          throw new Error('Server does not support this extended request');
        }
        this.call('fsync', [handle.toString()], callback, () => undefined);
      },
      close: (handle: Buffer, callback: (e?: Error) => void) => {
        this.call('close', [handle.toString()], callback, () => {
          this.handles.delete(handle.toString());
        });
      },
      rename: (from: string, to: string, callback: (e?: Error) => void) => {
        this.call('rename', [from, to], callback, () => {
          this.move(from, to, false);
        });
      },
      ext_openssh_rename: (from: string, to: string, callback: (e?: Error) => void) => {
        if (this.options.posixRename === false) {
          throw new Error('Server does not support this extended request');
        }
        this.call('posixRename', [from, to], callback, () => {
          this.move(from, to, true);
        });
      },
      unlink: (path: string, callback: (e?: Error) => void) => {
        this.call('unlink', [path], callback, () => {
          if (this.nodes.get(path)?.kind !== 'file') {
            throw status(NO_SUCH_FILE, 'No such file');
          }
          this.nodes.delete(path);
        });
      },
      mkdir: (path: string, callback: (e?: Error) => void) => {
        this.call('mkdir', [path], callback, () => {
          if (this.nodes.has(path)) {
            throw status(FAILURE, 'Failure');
          }
          if (!this.parentIsDir(path)) {
            throw status(NO_SUCH_FILE, 'No such file');
          }
          this.nodes.set(path, { kind: 'dir', mode: 0o755, ...this.owner });
        });
      },
    };
    return session as unknown as SFTPWrapper;
  }

  private move(from: string, to: string, replace: boolean): void {
    const node = this.nodes.get(from);
    if (node === undefined) {
      throw status(NO_SUCH_FILE, 'No such file');
    }
    const existing = this.nodes.get(to);
    if (existing !== undefined && (!replace || existing.kind === 'dir')) {
      throw status(FAILURE, 'Failure');
    }
    this.nodes.delete(from);
    this.nodes.set(to, node);
  }
}
