import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import { ConnectionError } from '../../../src/ssh/connectionError';
import {
  RemoteChangedError,
  RemoteOverwriteUnsupportedError,
  RemoteWriteCancelledError,
  RemoteWriteError,
  UnsafeRemotePathError,
  type RemoteStat,
  type WriteOptions,
} from '../../../src/transport/deploymentTarget';
import { SftpTarget, WRITE_CHUNK, temporaryPathFor } from '../../../src/transport/sftpTarget';
import { FAILURE, MemorySftp, NO_SUCH_FILE, type MemorySftpOptions } from './memorySftp';

const APP = '/var/www/app';
const FILE = `${APP}/index.php`;
const TEMP = /^\/var\/www\/app\/\.index\.php\.vscode-deployment-[0-9a-f]{16}\.tmp$/;

function setup(
  options: MemorySftpOptions = {},
  targetOptions: { cleanupTimeoutMs?: number } = {},
): {
  fake: MemorySftp;
  target: SftpTarget;
  write: (
    data: Buffer | string,
    options?: WriteOptions,
    path?: string,
  ) => ReturnType<SftpTarget['writeFileAtomic']>;
} {
  const fake = new MemorySftp(options);
  fake.addDir('/var');
  fake.addDir('/var/www');
  fake.addDir(APP);
  const target = new SftpTarget(fake.session(), 'Prod', targetOptions);
  return {
    fake,
    target,
    write: (data, writeOptions, path = FILE) =>
      target.writeFileAtomic(
        path,
        APP,
        typeof data === 'string' ? Buffer.from(data) : data,
        writeOptions,
      ),
  };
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

function opens(fake: MemorySftp): unknown[][] {
  return fake.calls.filter(([method]) => method === 'open').map((call) => call.slice(1));
}

describe('SftpTarget.writeFileAtomic', () => {
  it('replaces an existing file through a 0600 temporary file and keeps its mode', async () => {
    const { fake, write } = setup({ fsync: true });
    fake.addFile(FILE, 'old', 0o640);

    const result = await write('new content');

    expect(fake.content(FILE)).toBe('new content');
    expect(fake.mode(FILE)).toBe(0o640);
    const node = fake.nodes.get(FILE);
    expect(result.stat).toEqual({
      type: 'file',
      size: 11,
      mtime: node?.kind === 'file' ? node.mtime : -1,
      mode: 0o640,
      uid: 1000,
      gid: 1000,
    });
    expect(result.ownership).toBe('kept');
    expect(fake.temporaryFiles()).toEqual([]);
    expect(opens(fake)).toEqual([[expect.stringMatching(TEMP), 'wx', 0o600]]);
    // The result comes from the handle before the rename: nothing is asked after it.
    expect(fake.methods()).toEqual([
      'lstat',
      'open',
      'fstat',
      'write',
      'fsync',
      'fchmod',
      'fstat',
      'close',
      'posixRename',
    ]);
    expect(fake.calls.find(([method]) => method === 'fchmod')?.[2]).toBe(0o640);
  });

  it('learns the mode of new files in a folder with an empty probe, once per folder', async () => {
    const { fake, write } = setup({ umaskMode: 0o664 });

    const result = await write('hello');

    expect(fake.content(FILE)).toBe('hello');
    expect(fake.mode(FILE)).toBe(0o664);
    expect(result.stat.mode).toBe(0o664);
    expect(result.ownership).toBe('new');
    const [probe, temporary] = opens(fake);
    expect(probe).toEqual([expect.stringMatching(TEMP), 'wx', undefined]);
    expect(temporary).toEqual([expect.stringMatching(TEMP), 'wx', 0o600]);
    expect(probe?.[0]).not.toBe(temporary?.[0]);
    expect(fake.methods()).toEqual([
      'lstat',
      'open',
      'fstat',
      'close',
      'unlink',
      'open',
      'fstat',
      'write',
      'fchmod',
      'fstat',
      'close',
      'rename',
    ]);
    expect(fake.temporaryFiles()).toEqual([]);

    fake.calls.length = 0;
    await write('second', {}, `${APP}/second.php`);
    expect(fake.mode(`${APP}/second.php`)).toBe(0o664);
    expect(opens(fake)).toHaveLength(1);
  });

  it('never writes data into a temporary file that the server did not create with 0600', async () => {
    const { fake, write } = setup({ ignoreOpenMode: true, umaskMode: 0o644 });
    fake.addFile(FILE, 'old');

    const error = await failure(write('secret'));

    expect(error).toBeInstanceOf(RemoteWriteError);
    expect((error as Error).message).toContain('0600');
    expect((error as Error).message).toContain('enforces its own file permissions');
    expect((error as Error).message).toContain('a safe write is not possible');
    // Nothing the server reported (the mode it chose) is quoted.
    expect((error as Error).message).not.toContain('644');
    expect(fake.methods()).not.toContain('write');
    expect(fake.temporaryFiles()).toEqual([]);
    expect(fake.content(FILE)).toBe('old');
  });

  it('drops the set-user-ID and set-group-ID bits of the replaced file, keeps the sticky bit', async () => {
    const { fake, write } = setup();
    fake.addFile(FILE, 'old', 0o6755);
    fake.addFile(`${APP}/sticky.php`, 'old', 0o1644);

    await write('new');
    await write('new', {}, `${APP}/sticky.php`);

    expect(fake.mode(FILE)).toBe(0o755);
    expect(fake.mode(`${APP}/sticky.php`)).toBe(0o1644);
  });

  it('says when the replaced file had another owner or group', async () => {
    const { fake, write } = setup({ owner: { uid: 1000, gid: 1000 } });
    fake.addFile(FILE, 'old', 0o644, { uid: 33, gid: 33 });
    fake.addFile(`${APP}/group.php`, 'old', 0o644, { uid: 1000, gid: 33 });

    expect((await write('new')).ownership).toBe('changed');
    expect((await write('new', {}, `${APP}/group.php`)).ownership).toBe('changed');
  });

  it('writes a large file in pieces and an empty file without writes', async () => {
    const { fake, write } = setup();
    const data = Buffer.alloc(WRITE_CHUNK * 2 + 5, 7);

    await write(data);

    expect(fake.calls.filter(([method]) => method === 'write').map((call) => call[2])).toEqual([
      0,
      WRITE_CHUNK,
      WRITE_CHUNK * 2,
    ]);
    const node = fake.nodes.get(FILE);
    expect(node?.kind === 'file' && node.data.equals(data)).toBe(true);

    fake.calls.length = 0;
    const empty = await write(Buffer.alloc(0), {}, `${APP}/empty.txt`);
    expect(fake.content(`${APP}/empty.txt`)).toBe('');
    expect(empty.stat.size).toBe(0);
    expect(fake.methods()).not.toContain('write');
  });

  it('refuses a symbolic link as the target and touches nothing', async () => {
    const { fake, write } = setup();
    fake.addFile('/etc/passwd', 'root');
    fake.addSymlink(FILE, '/etc/passwd');

    expect(reason(await failure(write('x')))).toBe('symlinkTarget');
    expect(fake.methods()).toEqual(['lstat']);
    expect(fake.nodes.get(FILE)).toEqual({ kind: 'symlink', to: '/etc/passwd' });
    expect(fake.content('/etc/passwd')).toBe('root');
  });

  it('refuses a folder as the target', async () => {
    const { fake, write } = setup();
    fake.addDir(FILE);
    expect(reason(await failure(write('x')))).toBe('notAFile');
    expect(fake.methods()).toEqual(['lstat']);
  });

  it('refuses paths that are not plain, normalized and strictly below the root, before any request', async () => {
    const { fake, target } = setup();
    const data = Buffer.from('x');
    const cases: [string, string, string][] = [
      [`${APP}/link/../x.php`, APP, 'invalidPath'],
      [`${APP}/./x.php`, APP, 'invalidPath'],
      [`${APP}//x.php`, APP, 'invalidPath'],
      [`${APP}/x.php/`, APP, 'invalidPath'],
      [`${APP}/a\u0000b.php`, APP, 'invalidPath'],
      [`${APP}/a\nb.php`, APP, 'invalidPath'],
      [`${APP}/a\u009bb.php`, APP, 'invalidPath'],
      ['x.php', APP, 'invalidPath'],
      [`${APP}/x.php`, `${APP}/`, 'invalidPath'],
      [`${APP}/x.php`, `/var/www/../www/app`, 'invalidPath'],
      [APP, APP, 'outsideRoot'],
      ['/var/www/other.php', APP, 'outsideRoot'],
      ['/var/www/app2/x.php', APP, 'outsideRoot'],
    ];
    for (const [path, root, expected] of cases) {
      expect([path, reason(await failure(target.writeFileAtomic(path, root, data)))]).toEqual([
        path,
        expected,
      ]);
    }
    expect(fake.calls).toEqual([]);
  });

  it('removes the temporary file and keeps the target when a write fails in the middle', async () => {
    const full = Object.assign(new Error('Disk full'), { code: FAILURE });
    let writes = 0;
    const { fake, write } = setup({
      fail: (method) => (method === 'write' && ++writes === 2 ? full : undefined),
    });
    fake.addFile(FILE, 'old', 0o640);

    expect(await failure(write(Buffer.alloc(WRITE_CHUNK * 3, 1)))).toBe(full);
    expect(fake.content(FILE)).toBe('old');
    expect(fake.mode(FILE)).toBe(0o640);
    expect(fake.temporaryFiles()).toEqual([]);
    expect(fake.methods().slice(-2)).toEqual(['close', 'unlink']);
  });

  it('reports a failed rename as a failure, with the temporary file removed', async () => {
    const refused = Object.assign(new Error('Permission denied'), { code: 3 });
    const { fake, write } = setup({
      fail: (method) => (method === 'posixRename' ? refused : undefined),
    });
    fake.addFile(FILE, 'old');

    expect(await failure(write('new'))).toBe(refused);
    expect(fake.content(FILE)).toBe('old');
    expect(fake.temporaryFiles()).toEqual([]);
  });

  it('reports a temporary file that could not be removed, with the original failure as cause', async () => {
    const full = Object.assign(new Error('Disk full'), { code: FAILURE });
    const denied = Object.assign(new Error('Permission denied'), { code: 3 });
    const { fake, write } = setup({
      fail: (method) => (method === 'write' ? full : method === 'unlink' ? denied : undefined),
    });
    fake.addFile(FILE, 'old');

    const error = await failure(write('new'));

    expect(error).toBeInstanceOf(RemoteWriteError);
    expect((error as Error).cause).toBe(full);
    expect((error as Error).message).toContain('could not be removed');
    expect(fake.temporaryFiles()).toHaveLength(1);
  });

  it('stops when the signal is aborted between pieces, removes the temporary file and keeps the target', async () => {
    const controller = new AbortController();
    let writes = 0;
    const { fake, write } = setup({
      before: (method) => {
        if (method === 'write' && ++writes === 1) {
          controller.abort();
        }
      },
    });
    fake.addFile(FILE, 'old');

    const error = await failure(
      write(Buffer.alloc(WRITE_CHUNK * 3, 1), { signal: controller.signal }),
    );

    expect(error).toBeInstanceOf(RemoteWriteCancelledError);
    expect(writes).toBe(1);
    expect(fake.content(FILE)).toBe('old');
    expect(fake.temporaryFiles()).toEqual([]);
    expect(fake.methods()).not.toContain('posixRename');
  });

  it('stops while a request is still waiting for the server', async () => {
    const controller = new AbortController();
    const { fake, write } = setup({ stall: (method) => method === 'write' });
    fake.addFile(FILE, 'old');

    const pending = failure(write('new', { signal: controller.signal }));
    setTimeout(() => {
      controller.abort();
    }, 10);

    expect(await pending).toBeInstanceOf(RemoteWriteCancelledError);
    expect(fake.temporaryFiles()).toEqual([]);
    expect(fake.content(FILE)).toBe('old');
  });

  it('checks for a cancel once more after the file is closed, before the rename', async () => {
    const controller = new AbortController();
    const { fake, write } = setup({
      before: (method) => {
        if (method === 'close') {
          controller.abort();
        }
      },
    });
    fake.addFile(FILE, 'old');

    expect(await failure(write('new', { signal: controller.signal }))).toBeInstanceOf(
      RemoteWriteCancelledError,
    );
    expect(fake.methods()).not.toContain('posixRename');
    expect(fake.content(FILE)).toBe('old');
    expect(fake.temporaryFiles()).toEqual([]);
  });

  it('stays a cancel when the temporary file cannot be removed afterwards, and says so', async () => {
    const controller = new AbortController();
    const denied = Object.assign(new Error('Permission denied'), { code: 3 });
    const { fake, write } = setup({
      before: (method) => {
        if (method === 'write') {
          controller.abort();
        }
      },
      fail: (method) => (method === 'unlink' ? denied : undefined),
    });
    fake.addFile(FILE, 'old');

    const error = await failure(
      write(Buffer.alloc(WRITE_CHUNK * 2, 1), { signal: controller.signal }),
    );

    expect(error).toBeInstanceOf(RemoteWriteCancelledError);
    expect((error as Error).cause).toBeInstanceOf(RemoteWriteError);
    expect(((error as Error).cause as Error).cause).toBe(denied);
    expect(fake.temporaryFiles()).toHaveLength(1);
  });

  it('does not start when the signal is already aborted', async () => {
    const { fake, write } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(write('x', { signal: controller.signal })).rejects.toBeInstanceOf(
      RemoteWriteCancelledError,
    );
    expect(fake.calls).toEqual([]);
  });

  it('refuses the write when the target is not what was confirmed', async () => {
    const { fake, write, target } = setup();
    fake.addFile(FILE, 'old');
    const confirmed = await target.lstat(FILE);
    if (confirmed === null) {
      throw new Error('missing');
    }
    fake.calls.length = 0;

    await expect(write('new', { expected: confirmed })).resolves.toMatchObject({
      stat: { size: 3 },
    });

    const changed: RemoteStat = { ...confirmed, mtime: confirmed.mtime + 1 };
    for (const expected of [changed, { ...confirmed, size: 99 }, null]) {
      fake.calls.length = 0;
      const error = await failure(write('newer', { expected }));
      expect(error).toBeInstanceOf(RemoteChangedError);
      expect(fake.methods()).toEqual(['lstat']);
    }
    const appeared = await failure(write('x', { expected: confirmed }, `${APP}/missing.php`));
    expect(appeared).toBeInstanceOf(RemoteChangedError);
    expect(fake.content(FILE)).toBe('new');
  });

  it('never replaces an existing file without posix-rename, and says why before writing', async () => {
    const { fake, write, target } = setup({ posixRename: false });
    fake.addFile(FILE, 'old', 0o640);

    expect(target.canReplaceFiles()).toBe(false);
    const error = await failure(write('new'));

    expect(error).toBeInstanceOf(RemoteOverwriteUnsupportedError);
    expect((error as Error).message).toContain('posix-rename');
    expect(fake.methods()).toEqual(['lstat']);
    expect(fake.content(FILE)).toBe('old');
  });

  it('knows whether the server can replace files in one step', () => {
    expect(setup().target.canReplaceFiles()).toBe(true);
    expect(setup({ posixRename: false }).target.canReplaceFiles()).toBe(false);
  });

  it('creates a new file with a plain rename also when the server has no posix-rename', async () => {
    const { fake, write } = setup({ posixRename: false });
    await write('new');
    expect(fake.content(FILE)).toBe('new');
    expect(fake.methods()).toContain('rename');
    expect(fake.temporaryFiles()).toEqual([]);
  });

  it('does not replace a file that appeared since the check', async () => {
    const { fake, write } = setup({
      before: (method) => {
        if (method === 'close' && fake.content(FILE) === undefined) {
          fake.addFile(FILE, 'theirs');
        }
      },
    });

    const error = await failure(write('mine'));

    // The plain rename failed because the name is taken: a conflict, said as one.
    expect(error).toBeInstanceOf(RemoteChangedError);
    expect(fake.content(FILE)).toBe('theirs');
    expect(fake.temporaryFiles()).toEqual([]);
  });

  it('reports the rename error when the check for a taken name fails as well', async () => {
    const renameFailed = Object.assign(new Error('Failure'), { code: FAILURE });
    const denied = Object.assign(new Error('Permission denied'), { code: 3 });
    let renamed = false;
    const { fake, write } = setup({
      fail: (method) => {
        if (method === 'rename') {
          renamed = true;
          return renameFailed;
        }
        return renamed && method === 'lstat' ? denied : undefined;
      },
    });

    expect(await failure(write('new'))).toBe(renameFailed);
    expect(fake.temporaryFiles()).toEqual([]);
  });

  it('passes on a missing folder as the server status error', async () => {
    const { write } = setup();
    const error = await failure(write('x', {}, `${APP}/src/index.php`));
    expect((error as Error & { code?: unknown }).code).toBe(NO_SUCH_FILE);
  });
});

describe('SftpTarget when the channel ends', () => {
  it('fails a write with a connection error instead of waiting for an answer that never comes', async () => {
    const { fake, write } = setup({
      before: (method) => {
        if (method === 'write') {
          fake.endChannel();
        }
      },
    });
    fake.addFile(FILE, 'old');

    await expect(write('new')).rejects.toBeInstanceOf(ConnectionError);
  });

  it('does not wait for the clean-up on a channel that ended', async () => {
    const full = Object.assign(new Error('Disk full'), { code: FAILURE });
    const { fake, write } = setup({
      fail: (method) => (method === 'write' ? full : undefined),
      before: (method) => {
        if (method === 'write') {
          fake.endChannel();
        }
      },
    });
    fake.addFile(FILE, 'old');

    await expect(write('new')).rejects.toBeInstanceOf(ConnectionError);
  });

  it('refuses every request after the end at once', async () => {
    const { fake, write, target } = setup();
    fake.endChannel();
    fake.calls.length = 0;

    await expect(write('new')).rejects.toBeInstanceOf(ConnectionError);
    await expect(target.lstat(FILE)).rejects.toBeInstanceOf(ConnectionError);
    await expect(target.mkdirp(`${APP}/x`, APP)).rejects.toBeInstanceOf(ConnectionError);
    expect(fake.calls).toEqual([]);
  });
});

describe('temporaryPathFor', () => {
  it('keeps at most 100 bytes of the name and never splits a character', () => {
    for (const name of [
      '漢'.repeat(80) + '😀'.repeat(10),
      'a' + '😀'.repeat(40),
      'é'.repeat(200),
    ]) {
      const temporary = temporaryPathFor(`${APP}/${name}`);
      const match = /^\/var\/www\/app\/\.(.*)\.vscode-deployment-[0-9a-f]{16}\.tmp$/su.exec(
        temporary,
      );
      const prefix = match?.[1] ?? '';
      expect(Buffer.byteLength(prefix)).toBeLessThanOrEqual(100);
      expect(Buffer.byteLength(prefix)).toBeGreaterThan(95);
      expect(name.startsWith(prefix)).toBe(true);
      expect(Buffer.from(prefix, 'utf8').toString('utf8')).toBe(prefix);
      expect(prefix).not.toMatch(/[\uD800-\uDFFF](?![\uDC00-\uDFFF])/u);
    }
    expect(temporaryPathFor(FILE)).toMatch(TEMP);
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

  it('refuses unusual paths, paths outside the root and a root that is not a folder', async () => {
    const { fake, target } = setup();
    expect(reason(await failure(target.mkdirp(`${APP}/link/../x`, APP)))).toBe('invalidPath');
    expect(reason(await failure(target.mkdirp(`${APP}/a\u0000`, APP)))).toBe('invalidPath');
    expect(reason(await failure(target.mkdirp('/var/www/other', APP)))).toBe('outsideRoot');
    expect(reason(await failure(target.mkdirp('/var/www/app2/x', APP)))).toBe('outsideRoot');
    expect(fake.calls).toEqual([]);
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

describe('SftpTarget after a failure or a cancel', () => {
  it('gives up the clean-up after a time limit when the server stops answering, and says the temporary file may remain', async () => {
    const controller = new AbortController();
    const { fake, write } = setup(
      { stall: (method) => method === 'write' || method === 'close' },
      { cleanupTimeoutMs: 50 },
    );
    fake.addFile(FILE, 'old');

    const pending = failure(write('new', { signal: controller.signal }));
    setTimeout(() => {
      controller.abort();
    }, 10);
    const error = await pending;

    expect(error).toBeInstanceOf(RemoteWriteCancelledError);
    const cause = (error as Error).cause;
    expect(cause).toBeInstanceOf(RemoteWriteError);
    expect((cause as Error).message).toMatch(/\.index\.php\.vscode-deployment-[0-9a-f]{16}\.tmp/);
    expect((cause as Error).message).toContain('may remain');
  });

  it('keeps a failure a failure when the clean-up runs out of time, naming the temporary file', async () => {
    const full = Object.assign(new Error('Disk full'), { code: FAILURE });
    const { fake, write } = setup(
      { fail: (method) => (method === 'write' ? full : undefined), stall: (m) => m === 'close' },
      { cleanupTimeoutMs: 50 },
    );
    fake.addFile(FILE, 'old');

    const error = await failure(write('new'));

    expect(error).toBeInstanceOf(RemoteWriteError);
    expect((error as Error).cause).toBe(full);
    expect((error as Error).message).toContain('may remain');
  });

  it('refuses a target whose size changed while its modification time stayed', async () => {
    const { fake, write, target } = setup();
    fake.addFile(FILE, 'old');
    const confirmed = await target.lstat(FILE);
    if (confirmed === null) {
      throw new Error('missing');
    }
    fake.addFile(FILE, 'old but longer');
    const now = await target.lstat(FILE);
    expect(now?.mtime).toBe(confirmed.mtime);

    await expect(write('new', { expected: confirmed })).rejects.toBeInstanceOf(RemoteChangedError);
    expect(fake.content(FILE)).toBe('old but longer');
  });

  it('leaves no probe file behind when the probe is cancelled after it was opened', async () => {
    const controller = new AbortController();
    const { fake, write } = setup({
      before: (method) => {
        if (method === 'fstat') {
          controller.abort();
        }
      },
    });

    await expect(write('new', { signal: controller.signal })).rejects.toBeInstanceOf(
      RemoteWriteCancelledError,
    );
    expect(fake.methods()).toContain('open');
    expect(fake.temporaryFiles()).toEqual([]);
  });

  it('leaves no probe file behind when closing the probe fails', async () => {
    const failed = Object.assign(new Error('Failure'), { code: FAILURE });
    let closes = 0;
    const { fake, write } = setup({
      fail: (method) => (method === 'close' && ++closes === 1 ? failed : undefined),
    });

    expect(await failure(write('new'))).toBe(failed);
    expect(fake.temporaryFiles()).toEqual([]);
  });

  it('leaves no abort listener on the signal after a write, a refusal or a cancel', async () => {
    const { fake, write } = setup();
    fake.addFile(FILE, 'old');
    const controller = new AbortController();

    await write('new', { signal: controller.signal });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

    fake.addSymlink(`${APP}/link.php`, '/etc/passwd');
    await failure(write('x', { signal: controller.signal }, `${APP}/link.php`));
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

    const stalled = setup({ stall: (method) => method === 'write' });
    stalled.fake.addFile(FILE, 'old');
    const cancelling = new AbortController();
    const pending = failure(stalled.write('new', { signal: cancelling.signal }));
    setTimeout(() => {
      cancelling.abort();
    }, 10);
    await pending;
    expect(getEventListeners(cancelling.signal, 'abort')).toHaveLength(0);
  });

  it('reports an ended connection when the channel ends during the clean-up after a failure', async () => {
    const full = Object.assign(new Error('Disk full'), { code: FAILURE });
    const { fake, write } = setup({
      fail: (method) => (method === 'write' ? full : undefined),
      before: (method) => {
        if (method === 'close') {
          fake.endChannel();
        }
      },
    });
    fake.addFile(FILE, 'old');

    // The temporary file could not be removed because the connection ended: the run must stop.
    await expect(write('new')).rejects.toBeInstanceOf(ConnectionError);
  });
});
