/**
 * Safe writes and sequential uploads through a real connection manager and SftpTarget, against
 * a local OpenSSH server in Docker: modes, owners, folders, replacing a file, a server that
 * runs out of space in the middle of a file, thousands of files in one session, cancelling in
 * the middle of a file, and the conflict check after a change on the server.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { SFTPWrapper } from 'ssh2';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { ConnectionManager, type Ssh2Module } from '../../src/ssh/connectionManager';
import { nodeFileWatcher } from '../../src/ssh/fileWatcher';
import { workerKeyDerivation } from '../../src/ssh/keyDerivation';
import {
  RemoteChangedError,
  RemoteWriteCancelledError,
} from '../../src/transport/deploymentTarget';
import { WRITE_CHUNK } from '../../src/transport/sftpTarget';
import { conflictOf } from '../../src/upload/conflicts';
import { uploadRecordOf } from '../../src/upload/record';
import { uploadFiles, type UploadItem } from '../../src/upload/uploadFiles';
import { ScriptedPrompt, TestHome, knownHostsLine, sftpServer } from '../support/connectionFixture';
import { startSshd, type SshdContainer } from '../support/sshd';

const ROOT = '/home/deploy';
const APP = `${ROOT}/www/app`;
/** A 1 MiB file system, to make the server fail in the middle of a write. */
const SMALL = `${ROOT}/small`;
const MANY = 2000;

type Callback = (error: Error | undefined, value?: unknown) => void;

/**
 * Watches the requests of one SFTP session: when the third piece of a temporary file whose
 * path contains `marker` is about to be sent, runs `onThirdPiece` with the temporary path
 * (and waits for it) before the piece goes out.
 */
function midFileHook(
  marker: string,
  onThirdPiece: (temporary: string) => Promise<void>,
): (sftp: SFTPWrapper) => SFTPWrapper {
  return (sftp) => {
    const paths = new Map<string, string>();
    return new Proxy(sftp, {
      get(target, property) {
        if (property === 'open') {
          return (path: string, flags: string, ...rest: unknown[]) => {
            const callback = rest.pop() as Callback;
            const record: Callback = (error, handle) => {
              if (error === undefined && path.includes(marker)) {
                paths.set((handle as Buffer).toString('hex'), path);
              }
              callback(error, handle);
            };
            (target.open as (...args: unknown[]) => void)(path, flags, ...rest, record);
          };
        }
        if (property === 'write') {
          return (handle: Buffer, ...rest: unknown[]) => {
            const temporary = paths.get(handle.toString('hex'));
            const send = (): void => {
              (target.write as (...args: unknown[]) => void)(handle, ...rest);
            };
            if (temporary !== undefined && rest[3] === WRITE_CHUNK * 2) {
              void onThirdPiece(temporary).then(send, send);
            } else {
              send();
            }
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
  };
}

describe('Uploading files to a local OpenSSH server', () => {
  let sshd: SshdContainer | undefined;
  let ssh2: Ssh2Module;
  let workerFile: string;
  const homes: TestHome[] = [];
  const managers: ConnectionManager[] = [];

  beforeAll(async () => {
    const dist = join(inject('unpackedExtension'), 'dist');
    ssh2 = createRequire(join(dist, 'ssh2.js'))(join(dist, 'ssh2.js')) as Ssh2Module;
    workerFile = join(dist, 'kdfWorker.js');
    sshd = await startSshd({ tmpfs: [`${SMALL}:size=1m,mode=1777`] });
    await sshd.exec(
      [
        'set -eu',
        `mkdir -p ${APP}`,
        `printf 'old' > ${APP}/kept-mode.php`,
        `printf 'old' > ${APP}/replaced.php`,
        `printf 'old' > ${APP}/setuid.php`,
        `printf 'old' > ${APP}/foreign.php`,
        `printf 'old content' > ${SMALL}/target.bin`,
        `chown -R deploy:deploy ${ROOT}/www ${SMALL}/target.bin`,
        `chown root:root ${APP}/foreign.php`,
        // `docker exec` may run with another umask than the server's SFTP process.
        `chmod 0644 ${APP}/replaced.php ${APP}/foreign.php ${SMALL}/target.bin`,
        `chmod 0640 ${APP}/kept-mode.php`,
        `chmod 6755 ${APP}/setuid.php`,
      ].join('\n'),
    );
  }, 180_000);

  afterEach(() => {
    for (const manager of managers.splice(0)) {
      manager.dispose();
    }
    for (const home of homes.splice(0)) {
      home.cleanup();
    }
  });

  afterAll(async () => {
    await sshd?.stop();
  });

  function server(): SshdContainer {
    if (sshd === undefined) {
      throw new Error('The test SSH server did not start.');
    }
    return sshd;
  }

  /** A connection manager; `hook` wraps the SFTP session of its connections. */
  function manager(hook?: (sftp: SFTPWrapper) => SFTPWrapper): ConnectionManager {
    const home = new TestHome();
    homes.push(home);
    const key = home.writeKey('id_ed25519', Buffer.from(server().clientConfig.privateKey));
    home.writeConfig([{ alias: 'test', port: server().clientConfig.port, identityFiles: [key] }]);
    home.writeKnownHosts(
      knownHostsLine(server().clientConfig.port, server().hostKeyLines['ssh-ed25519']),
    );
    let module = ssh2;
    if (hook !== undefined) {
      const wrap = hook;
      class HookedClient extends ssh2.Client {
        override sftp(callback: (error: Error | undefined, sftp: SFTPWrapper) => void): this {
          return super.sftp((error, sftp) => {
            callback(error, error === undefined ? wrap(sftp) : sftp);
          });
        }
      }
      module = { ...ssh2, Client: HookedClient };
    }
    const connections = new ConnectionManager({
      ssh2: () => module,
      environment: () => home.environment(),
      prompt: new ScriptedPrompt([]).prompt,
      deriveKey: workerKeyDerivation(workerFile),
      watcher: nodeFileWatcher,
    });
    managers.push(connections);
    return connections;
  }

  const reference = {
    server: sftpServer('a', 'test', {
      name: 'Test Server',
      mappings: [{ localPath: '.', deploymentPath: 'www/app' }],
    }),
    configFile: undefined,
  };

  /** `<octal mode> <size> <content>` of a file on the server, as the server's shell sees it. */
  async function describeFile(path: string): Promise<string> {
    return (await server().exec('printf "%s %s " $(stat -c "%a %s" "$1"); cat "$1"', path)).trim();
  }

  /**
   * Temporary files left in `folder` (and below it, unless `flat`). Each test looks only at
   * its own folder, so a file left by a test that timed out cannot fail the next one.
   */
  async function temporaryFiles(folder: string, flat = false): Promise<string> {
    const depth = flat ? '-maxdepth 1' : '';
    return (
      await server().exec(`find "$1" ${depth} -name '*.vscode-deployment-*.tmp'`, folder)
    ).trim();
  }

  async function exists(path: string): Promise<boolean> {
    return (await server().exec('test -f "$1" && echo yes || echo no', path)).trim() === 'yes';
  }

  it('creates the missing folders and a new file with the mode new files get on the server', async () => {
    const connections = manager();
    const written = await connections.run(reference, async (target) => {
      expect(target.canReplaceFiles()).toBe(true);
      await target.mkdirp(`${APP}/src/deep/er`, ROOT);
      return target.writeFileAtomic(`${APP}/src/deep/er/new.php`, ROOT, Buffer.from('<?php new'));
    });

    // The umask of the server's SFTP process decides; for this server it is 022.
    expect(await describeFile(`${APP}/src/deep/er/new.php`)).toBe('644 9 <?php new');
    expect(written.stat).toMatchObject({ type: 'file', size: 9, mode: 0o644 });
    expect(written.ownership).toBe('new');
    // Folders get 0777 with the umask too; a set-group-ID bit is inherited from the parent.
    const created = await server().exec('stat -c "%F %U %a" "$1"', `${APP}/src/deep/er`);
    expect(created.trim()).toMatch(/^directory deploy 2?755$/);
    expect(await temporaryFiles(`${APP}/src`)).toBe('');
  });

  it('keeps 0640 of an existing file and replaces it in place', async () => {
    const before = (await server().exec('stat -c %i "$1"', `${APP}/kept-mode.php`)).trim();
    const written = await manager().run(reference, (target) =>
      target.writeFileAtomic(`${APP}/kept-mode.php`, ROOT, Buffer.from('new content')),
    );

    expect(await describeFile(`${APP}/kept-mode.php`)).toBe('640 11 new content');
    expect(written.stat).toMatchObject({ type: 'file', size: 11, mode: 0o640 });
    expect(written.ownership).toBe('kept');
    // A new file took the old one's place (a rename), the old one was not written into.
    const after = (await server().exec('stat -c %i "$1"', `${APP}/kept-mode.php`)).trim();
    expect(after).not.toBe(before);
    // The result matches what the server reports after the rename.
    const stat = (await server().exec('stat -c "%Y %s" "$1"', `${APP}/kept-mode.php`)).trim();
    expect(stat).toBe(`${written.stat.mtime} ${written.stat.size}`);
    expect(await temporaryFiles(APP, true)).toBe('');
  });

  it('replaces an existing file with a rename over it', async () => {
    await manager().run(reference, (target) =>
      target.writeFileAtomic(`${APP}/replaced.php`, ROOT, Buffer.from('replaced')),
    );
    expect(await describeFile(`${APP}/replaced.php`)).toBe('644 8 replaced');
  });

  it('drops set-user-ID and set-group-ID and reports another owner of the replaced file', async () => {
    const connections = manager();
    await connections.run(reference, (target) =>
      target.writeFileAtomic(`${APP}/setuid.php`, ROOT, Buffer.from('new')),
    );
    expect(await describeFile(`${APP}/setuid.php`)).toBe('755 3 new');

    const foreign = await connections.run(reference, (target) =>
      target.writeFileAtomic(`${APP}/foreign.php`, ROOT, Buffer.from('new')),
    );
    expect(foreign.ownership).toBe('changed');
    expect((await server().exec('stat -c %U "$1"', `${APP}/foreign.php`)).trim()).toBe('deploy');
  });

  it('removes the temporary file and keeps the target when the server runs out of space in the middle', async () => {
    // The temporary file can be created and the first pieces fit in the 1 MiB file system;
    // the server fails a later write, so the failure comes in the middle of the data.
    const connections = manager();
    const tooBig = Buffer.alloc(2 * 1024 * 1024, 0x61);

    const failure = await connections
      .run(reference, (target) => target.writeFileAtomic(`${SMALL}/target.bin`, ROOT, tooBig))
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect((failure as Error & { code?: unknown }).code).toBe(4);
    expect(await describeFile(`${SMALL}/target.bin`)).toBe('644 11 old content');
    expect(await temporaryFiles(SMALL)).toBe('');
    // The connection is still usable.
    await expect(
      connections.run(reference, (target) =>
        target.writeFileAtomic(`${SMALL}/target.bin`, ROOT, Buffer.from('fits')),
      ),
    ).resolves.toMatchObject({ stat: { size: 4 } });
  });

  it(`uploads ${MANY} files in one session, one after another`, async () => {
    const items: UploadItem[] = Array.from({ length: MANY }, (_, i) => ({
      remotePath: `${APP}/many/d${i % 20}/f${i}.txt`,
      content: () => Promise.resolve(Buffer.from(`file ${i}\n`)),
    }));

    const run = await manager().run(reference, (target) => uploadFiles(target, ROOT, items));

    expect(run.stoppedBy).toBeUndefined();
    expect(run.notUploaded).toEqual([]);
    expect(run.outcomes.filter((o) => o.kind === 'uploaded')).toHaveLength(MANY);
    const count = await server().exec(`find ${APP}/many -type f | wc -l`);
    expect(Number(count.trim())).toBe(MANY);
    expect(await describeFile(`${APP}/many/d7/f1987.txt`)).toBe('644 10 file 1987');
    expect(await temporaryFiles(`${APP}/many`)).toBe('');
  }, 300_000);

  it('stops a long run when cancelled in the middle of a file, leaves no temporary file, and the counts add up', async () => {
    const controller = new AbortController();
    const stopAt = 700;
    const seen: { temporary?: string; existed?: boolean } = {};
    // Cancel when the third piece of file 700 is about to go out, after making sure that its
    // temporary file, with two pieces in it, is there on the server.
    const hook = midFileHook(`.f${stopAt}.txt.`, async (temporary) => {
      seen.temporary = temporary;
      seen.existed = await exists(temporary);
      controller.abort();
    });
    const items: UploadItem[] = Array.from({ length: MANY }, (_, i) => ({
      remotePath: `${APP}/cancel/d${i % 10}/f${i}.txt`,
      content: () =>
        Promise.resolve(
          i === stopAt ? Buffer.alloc(WRITE_CHUNK * 4, 0x62) : Buffer.from(`file ${i}\n`),
        ),
    }));

    const run = await manager(hook).run(reference, (target) =>
      uploadFiles(target, ROOT, items, { signal: controller.signal }),
    );

    expect(seen.existed).toBe(true);
    expect(await exists(seen.temporary ?? '')).toBe(false);
    expect(run.stoppedBy).toBe('cancelled');
    expect(run.outcomes).toHaveLength(stopAt);
    expect(run.outcomes.every((o) => o.kind === 'uploaded')).toBe(true);
    expect(run.notUploaded).toHaveLength(MANY - stopAt);
    expect(run.notUploaded[0]).toBe(`${APP}/cancel/d0/f${stopAt}.txt`);
    const count = await server().exec(`find ${APP}/cancel -type f | wc -l`);
    expect(Number(count.trim())).toBe(stopAt);
    expect(await temporaryFiles(`${APP}/cancel`)).toBe('');
  }, 300_000);

  it('rolls back a single file cancelled in the middle of its data', async () => {
    const controller = new AbortController();
    const seen: { existed?: boolean } = {};
    const hook = midFileHook('.replaced.php.', async (temporary) => {
      seen.existed = await exists(temporary);
      controller.abort();
    });
    const failure = await manager(hook)
      .run(reference, (target) =>
        target.writeFileAtomic(`${APP}/replaced.php`, ROOT, Buffer.alloc(WRITE_CHUNK * 4, 0x63), {
          signal: controller.signal,
        }),
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(seen.existed).toBe(true);
    expect(failure).toBeInstanceOf(RemoteWriteCancelledError);
    expect(await describeFile(`${APP}/replaced.php`)).toBe('644 8 replaced');
    expect(await temporaryFiles(APP, true)).toBe('');
  });

  it('notices a change on the server since the upload by size and by modification time', async () => {
    const connections = manager();
    const path = `${APP}/conflict.php`;
    const { stat } = await connections.run(reference, (target) =>
      target.writeFileAtomic(path, ROOT, Buffer.from('ours')),
    );
    const record = uploadRecordOf(stat, Date.now());
    const status = (): Promise<string> =>
      connections.run(reference, async (target) => conflictOf(record, await target.lstat(path)));

    expect(await status()).toBe('unchanged');

    // Same size, another modification time (set explicitly: mtime has whole seconds only).
    await server().exec('printf "them" > "$1" && touch -d "2001-02-03 04:05:06" "$1"', path);
    expect(await status()).toBe('changedOnServer');
    // A write bound to the state after our upload is refused now.
    await expect(
      connections.run(reference, (target) =>
        target.writeFileAtomic(path, ROOT, Buffer.from('again'), { expected: stat }),
      ),
    ).rejects.toBeInstanceOf(RemoteChangedError);
    expect(await describeFile(path)).toBe('644 4 them');

    // Another size, modification time put back to ours.
    await server().exec('printf "theirs" > "$1" && touch -d "@$2" "$1"', path, String(stat.mtime));
    expect(await status()).toBe('changedOnServer');

    await server().exec('rm "$1"', path);
    expect(await status()).toBe('new');
    expect(
      await connections.run(reference, async (target) =>
        conflictOf(undefined, await target.lstat(`${APP}/replaced.php`)),
      ),
    ).toBe('unknown');
  });

  it('refuses a symbolic link as the target and a symbolic link to a folder on the way', async () => {
    await server().exec(
      [
        'set -eu',
        `ln -s /etc/passwd ${APP}/link.php`,
        `mkdir -p ${ROOT}/elsewhere`,
        `ln -s ${ROOT}/elsewhere ${APP}/linked`,
        `chown -h deploy:deploy ${APP}/link.php ${APP}/linked ${ROOT}/elsewhere`,
      ].join('\n'),
    );
    const connections = manager();
    const run = await connections.run(reference, (target) =>
      uploadFiles(target, ROOT, [
        { remotePath: `${APP}/link.php`, content: () => Promise.resolve(Buffer.from('x')) },
        { remotePath: `${APP}/linked/a.php`, content: () => Promise.resolve(Buffer.from('x')) },
        { remotePath: `${APP}/linked/../b.php`, content: () => Promise.resolve(Buffer.from('x')) },
      ]),
    );
    expect(
      run.outcomes.map((o) => (o.kind === 'failed' ? (o.error as Error).name : o.kind)),
    ).toEqual(['UnsafeRemotePathError', 'UnsafeRemotePathError', 'UnsafeRemotePathError']);
    expect((await server().exec(`readlink ${APP}/link.php; ls -A ${ROOT}/elsewhere`)).trim()).toBe(
      '/etc/passwd',
    );
    expect(await exists(`${APP}/b.php`)).toBe(false);
  });
});
