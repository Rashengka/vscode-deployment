import { describe, expect, it } from 'vitest';
import { ConnectionError } from '../../../src/ssh/connectionError';
import {
  RemoteOverwriteUnsupportedError,
  RemoteWriteCancelledError,
  UnsafeRemotePathError,
} from '../../../src/transport/deploymentTarget';
import { SftpTarget, WRITE_CHUNK } from '../../../src/transport/sftpTarget';
import { FAILURE, MemorySftp, NO_SUCH_FILE, type MemorySftpOptions } from './memorySftp';

const APP = '/var/www/app';
const TEMP = /^\/var\/www\/app\/\.index\.php\.vscode-deployment-[0-9a-f]{16}\.tmp$/;

function setup(options: MemorySftpOptions = {}): { fake: MemorySftp; target: SftpTarget } {
  const fake = new MemorySftp(options);
  fake.addDir('/var');
  fake.addDir('/var/www');
  fake.addDir(APP);
  return { fake, target: new SftpTarget(fake.session(), 'Prod') };
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a failure');
    },
    (error: unknown) => error,
  );
}

function reason(error: unknown): string {
  expect(error).toBeInstanceOf(UnsafeRemotePathError);
  return (error as UnsafeRemotePathError).reason;
}

describe('SftpTarget.writeFileAtomic', () => {
  it('replaces an existing file through a 0600 temporary file and keeps its mode', async () => {
    const { fake, target } = setup({ fsync: true });
    fake.addFile(`${APP}/index.php`, 'old', 0o640);

    const stat = await target.writeFileAtomic(`${APP}/index.php`, Buffer.from('new content'));

    expect(fake.content(`${APP}/index.php`)).toBe('new content');
    expect(fake.mode(`${APP}/index.php`)).toBe(0o640);
    const node = fake.nodes.get(`${APP}/index.php`);
    expect(stat).toEqual({
      type: 'file',
      size: 11,
      mtime: node?.kind === 'file' ? node.mtime : -1,
      mode: 0o640,
    });
    expect(fake.temporaryFiles()).toEqual([]);

    const open = fake.calls.find(([method]) => method === 'open');
    expect(open?.[1]).toMatch(TEMP);
    expect(open?.slice(2)).toEqual(['wx', 0o600]);
    expect(fake.methods()).toEqual([
      'lstat',
      'open',
      'write',
      'fsync',
      'fchmod',
      'close',
      'posixRename',
      'lstat',
    ]);
    expect(fake.calls.find(([method]) => method === 'fchmod')?.[2]).toBe(0o640);
  });

  it('gives a new file the mode the server chooses with its umask, but writes data only at 0600', async () => {
    const { fake, target } = setup({ umaskMode: 0o664 });

    const stat = await target.writeFileAtomic(`${APP}/index.php`, Buffer.from('hello'));

    expect(fake.content(`${APP}/index.php`)).toBe('hello');
    expect(fake.mode(`${APP}/index.php`)).toBe(0o664);
    expect(stat.mode).toBe(0o664);
    // Opened without a mode, so the server applies its umask; restricted before any data.
    expect(fake.calls.find(([method]) => method === 'open')?.slice(2)).toEqual(['wx', undefined]);
    expect(fake.methods()).toEqual([
      'lstat',
      'open',
      'fstat',
      'fchmod',
      'write',
      'fchmod',
      'close',
      'rename',
      'lstat',
    ]);
    const modes = fake.calls.filter(([method]) => method === 'fchmod').map((call) => call[2]);
    expect(modes).toEqual([0o600, 0o664]);
  });

  it('writes a large file in pieces', async () => {
    const { fake, target } = setup();
    const data = Buffer.alloc(WRITE_CHUNK * 2 + 5, 7);

    await target.writeFileAtomic(`${APP}/index.php`, data);

    expect(fake.calls.filter(([method]) => method === 'write').map((call) => call[2])).toEqual([
      0,
      WRITE_CHUNK,
      WRITE_CHUNK * 2,
    ]);
    const node = fake.nodes.get(`${APP}/index.php`);
    expect(node?.kind === 'file' && node.data.equals(data)).toBe(true);
  });

  it('writes an empty file', async () => {
    const { fake, target } = setup();
    const stat = await target.writeFileAtomic(`${APP}/index.php`, Buffer.alloc(0));
    expect(fake.content(`${APP}/index.php`)).toBe('');
    expect(stat.size).toBe(0);
    expect(fake.methods()).not.toContain('write');
  });

  it('refuses a symbolic link as the target and touches nothing', async () => {
    const { fake, target } = setup();
    fake.addFile('/etc/passwd', 'root');
    fake.addSymlink(`${APP}/index.php`, '/etc/passwd');

    const error = await failure(target.writeFileAtomic(`${APP}/index.php`, Buffer.from('x')));

    expect(reason(error)).toBe('symlinkTarget');
    expect(fake.methods()).toEqual(['lstat']);
    expect(fake.nodes.get(`${APP}/index.php`)).toEqual({ kind: 'symlink', to: '/etc/passwd' });
    expect(fake.content('/etc/passwd')).toBe('root');
  });

  it('refuses a folder as the target', async () => {
    const { fake, target } = setup();
    fake.addDir(`${APP}/index.php`);
    const error = await failure(target.writeFileAtomic(`${APP}/index.php`, Buffer.from('x')));
    expect(reason(error)).toBe('notAFile');
    expect(fake.methods()).toEqual(['lstat']);
  });

  it('removes the temporary file and keeps the target when a write fails in the middle', async () => {
    const full = Object.assign(new Error('Disk full'), { code: FAILURE });
    let writes = 0;
    const { fake, target } = setup({
      fail: (method) => (method === 'write' && ++writes === 2 ? full : undefined),
    });
    fake.addFile(`${APP}/index.php`, 'old', 0o640);

    const error = await failure(
      target.writeFileAtomic(`${APP}/index.php`, Buffer.alloc(WRITE_CHUNK * 3, 1)),
    );

    expect(error).toBe(full);
    expect(fake.content(`${APP}/index.php`)).toBe('old');
    expect(fake.mode(`${APP}/index.php`)).toBe(0o640);
    expect(fake.temporaryFiles()).toEqual([]);
    expect(fake.methods().slice(-2)).toEqual(['close', 'unlink']);
  });

  it('removes the temporary file and keeps the target when the rename fails', async () => {
    const refused = Object.assign(new Error('Permission denied'), { code: 3 });
    const { fake, target } = setup({
      fail: (method) => (method === 'posixRename' ? refused : undefined),
    });
    fake.addFile(`${APP}/index.php`, 'old');

    const error = await failure(target.writeFileAtomic(`${APP}/index.php`, Buffer.from('new')));

    expect(error).toBe(refused);
    expect(fake.content(`${APP}/index.php`)).toBe('old');
    expect(fake.temporaryFiles()).toEqual([]);
  });

  it('stops when the signal is aborted in the middle, removes the temporary file and keeps the target', async () => {
    const controller = new AbortController();
    let writes = 0;
    const { fake, target } = setup({
      before: (method) => {
        if (method === 'write' && ++writes === 1) {
          controller.abort();
        }
      },
    });
    fake.addFile(`${APP}/index.php`, 'old');

    const error = await failure(
      target.writeFileAtomic(`${APP}/index.php`, Buffer.alloc(WRITE_CHUNK * 3, 1), {
        signal: controller.signal,
      }),
    );

    expect(error).toBeInstanceOf(RemoteWriteCancelledError);
    expect(writes).toBe(1);
    expect(fake.content(`${APP}/index.php`)).toBe('old');
    expect(fake.temporaryFiles()).toEqual([]);
    expect(fake.methods()).not.toContain('posixRename');
  });

  it('does not start when the signal is already aborted', async () => {
    const { fake, target } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(
      target.writeFileAtomic(`${APP}/index.php`, Buffer.from('x'), { signal: controller.signal }),
    ).rejects.toBeInstanceOf(RemoteWriteCancelledError);
    expect(fake.calls).toEqual([]);
  });

  it('never replaces an existing file without posix-rename, and says why', async () => {
    const { fake, target } = setup({ posixRename: false });
    fake.addFile(`${APP}/index.php`, 'old', 0o640);
    fake.addFile(`${APP}/other.php`, 'other');

    const error = await failure(target.writeFileAtomic(`${APP}/index.php`, Buffer.from('new')));

    expect(error).toBeInstanceOf(RemoteOverwriteUnsupportedError);
    expect((error as Error).message).toContain('posix-rename');
    expect(fake.content(`${APP}/index.php`)).toBe('old');
    expect(fake.temporaryFiles()).toEqual([]);
    expect(fake.methods()).not.toContain('rename');

    // Once known, the next existing file is refused before anything is written.
    fake.calls.length = 0;
    await expect(
      target.writeFileAtomic(`${APP}/other.php`, Buffer.from('new')),
    ).rejects.toBeInstanceOf(RemoteOverwriteUnsupportedError);
    expect(fake.methods()).toEqual(['lstat']);
    expect(fake.content(`${APP}/other.php`)).toBe('other');
  });

  it('creates a new file with a plain rename also when the server has no posix-rename', async () => {
    const { fake, target } = setup({ posixRename: false });

    await target.writeFileAtomic(`${APP}/index.php`, Buffer.from('new'));

    expect(fake.content(`${APP}/index.php`)).toBe('new');
    expect(fake.methods()).toContain('rename');
    expect(fake.temporaryFiles()).toEqual([]);
  });

  it('does not replace a file that appeared since the check', async () => {
    const { fake, target } = setup({
      before: (method) => {
        if (method === 'close') {
          fake.addFile(`${APP}/index.php`, 'theirs');
        }
      },
    });

    const error = await failure(target.writeFileAtomic(`${APP}/index.php`, Buffer.from('mine')));

    expect((error as Error & { code?: unknown }).code).toBe(FAILURE);
    expect(fake.content(`${APP}/index.php`)).toBe('theirs');
    expect(fake.temporaryFiles()).toEqual([]);
  });

  it('reports a channel that ended as a connection error', async () => {
    const { target } = setup({
      fail: (method) => (method === 'write' ? new Error('No response from server') : undefined),
    });
    await expect(
      target.writeFileAtomic(`${APP}/index.php`, Buffer.from('x')),
    ).rejects.toBeInstanceOf(ConnectionError);
  });

  it('passes on a missing folder as the server status error', async () => {
    const { target } = setup();
    const error = await failure(target.writeFileAtomic(`${APP}/src/index.php`, Buffer.from('x')));
    expect((error as Error & { code?: unknown }).code).toBe(NO_SUCH_FILE);
  });
});

describe('SftpTarget.mkdirp', () => {
  it('creates the missing folders below the root, one by one', async () => {
    const { fake, target } = setup();
    fake.addDir(`${APP}/src`);

    await target.mkdirp(`${APP}/src/a/b`, APP);

    expect(fake.nodes.get(`${APP}/src/a/b`)?.kind).toBe('dir');
    expect(fake.calls).toEqual([
      ['stat', APP],
      ['lstat', `${APP}/src`],
      ['lstat', `${APP}/src/a`],
      ['mkdir', `${APP}/src/a`],
      ['mkdir', `${APP}/src/a/b`],
    ]);
  });

  it('accepts the root itself, also when it is a symbolic link to a folder', async () => {
    const { fake, target } = setup();
    fake.addDir('/var/www/releases');
    fake.addSymlink('/var/www/current', '/var/www/releases');

    await target.mkdirp('/var/www/current', '/var/www/current');
    await target.mkdirp('/var/www/current/src', '/var/www/current');

    expect(fake.nodes.get('/var/www/current/src')?.kind).toBe('dir');
  });

  it('refuses a symbolic link to a folder below the root and creates nothing beneath it', async () => {
    const { fake, target } = setup();
    fake.addDir('/tmp');
    fake.addSymlink(`${APP}/uploads`, '/tmp');

    const error = await failure(target.mkdirp(`${APP}/uploads/a`, APP));

    expect(reason(error)).toBe('symlinkFolder');
    expect((error as UnsafeRemotePathError).path).toBe(`${APP}/uploads`);
    expect(fake.methods()).not.toContain('mkdir');
  });

  it('refuses a file where a folder should be', async () => {
    const { fake, target } = setup();
    fake.addFile(`${APP}/src`, 'x');
    expect(reason(await failure(target.mkdirp(`${APP}/src/a`, APP)))).toBe('notAFolder');
  });

  it('refuses a path outside the root and a root that is not a folder', async () => {
    const { fake, target } = setup();
    expect(reason(await failure(target.mkdirp('/var/www/other', APP)))).toBe('outsideRoot');
    expect(reason(await failure(target.mkdirp('/var/www/app2/x', APP)))).toBe('outsideRoot');
    expect(reason(await failure(target.mkdirp(`${APP}/../x`, APP)))).toBe('outsideRoot');
    expect(reason(await failure(target.mkdirp('/home/deploy/x', '/home/deploy')))).toBe(
      'rootNotAFolder',
    );
    expect(fake.methods()).not.toContain('mkdir');
  });

  it('accepts a folder created by somebody else at the same moment', async () => {
    const { fake, target } = setup({
      fail: (method, args) => {
        if (method === 'mkdir' && args[0] === `${APP}/src`) {
          fake.addDir(`${APP}/src`);
          return Object.assign(new Error('Failure'), { code: FAILURE });
        }
        return undefined;
      },
    });

    await target.mkdirp(`${APP}/src/a`, APP);

    expect(fake.nodes.get(`${APP}/src/a`)?.kind).toBe('dir');
  });

  it('refuses a symbolic link created by somebody else at the same moment', async () => {
    const { fake, target } = setup({
      fail: (method, args) => {
        if (method === 'mkdir' && args[0] === `${APP}/src`) {
          fake.addSymlink(`${APP}/src`, '/tmp');
          return Object.assign(new Error('Failure'), { code: FAILURE });
        }
        return undefined;
      },
    });
    expect(reason(await failure(target.mkdirp(`${APP}/src/a`, APP)))).toBe('symlinkFolder');
  });
});
