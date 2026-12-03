/**
 * Safe writes and sequential uploads through a real connection manager and SftpTarget, against
 * a local OpenSSH server in Docker: modes, folders, replacing a file, a server that runs out of
 * space in the middle of a file, thousands of files in one session, cancelling, and the
 * conflict check after a change on the server.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { ConnectionManager, type Ssh2Module } from '../../src/ssh/connectionManager';
import { nodeFileWatcher } from '../../src/ssh/fileWatcher';
import { workerKeyDerivation } from '../../src/ssh/keyDerivation';
import { RemoteWriteCancelledError } from '../../src/transport/deploymentTarget';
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
        `printf 'old content' > ${SMALL}/target.bin`,
        `chown -R deploy:deploy ${ROOT}/www ${SMALL}/target.bin`,
        // `docker exec` may run with another umask than the server's SFTP process.
        `chmod 0644 ${APP}/replaced.php ${SMALL}/target.bin`,
        `chmod 0640 ${APP}/kept-mode.php`,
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

  function manager(): ConnectionManager {
    const home = new TestHome();
    homes.push(home);
    const key = home.writeKey('id_ed25519', Buffer.from(server().clientConfig.privateKey));
    home.writeConfig([{ alias: 'test', port: server().clientConfig.port, identityFiles: [key] }]);
    home.writeKnownHosts(
      knownHostsLine(server().clientConfig.port, server().hostKeyLines['ssh-ed25519']),
    );
    const connections = new ConnectionManager({
      ssh2: () => ssh2,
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

  async function temporaryFiles(): Promise<string> {
    return (await server().exec(`find ${ROOT} -name '*.vscode-deployment-*.tmp'`)).trim();
  }

  it('creates the missing folders and a new file with the mode new files get on the server', async () => {
    const connections = manager();
    const stat = await connections.run(reference, async (target) => {
      await target.mkdirp(`${APP}/src/deep/er`, ROOT);
      return target.writeFileAtomic(`${APP}/src/deep/er/new.php`, Buffer.from('<?php new'));
    });

    // The umask of the server's SFTP process decides; for this server it is 022.
    expect(await describeFile(`${APP}/src/deep/er/new.php`)).toBe('644 9 <?php new');
    expect(stat).toMatchObject({ type: 'file', size: 9, mode: 0o644 });
    // Folders get 0777 with the umask too; a set-group-ID bit is inherited from the parent.
    const created = await server().exec('stat -c "%F %U %a" "$1"', `${APP}/src/deep/er`);
    expect(created.trim()).toMatch(/^directory deploy 2?755$/);
    expect(await temporaryFiles()).toBe('');
  });

  it('keeps 0640 of an existing file and replaces it in place', async () => {
    const before = (await server().exec('stat -c %i "$1"', `${APP}/kept-mode.php`)).trim();
    const stat = await manager().run(reference, (target) =>
      target.writeFileAtomic(`${APP}/kept-mode.php`, Buffer.from('new content')),
    );

    expect(await describeFile(`${APP}/kept-mode.php`)).toBe('640 11 new content');
    expect(stat).toMatchObject({ type: 'file', size: 11, mode: 0o640 });
    // A new file took the old one's place (a rename), the old one was not written into.
    const after = (await server().exec('stat -c %i "$1"', `${APP}/kept-mode.php`)).trim();
    expect(after).not.toBe(before);
    expect(await temporaryFiles()).toBe('');
  });

  it('replaces an existing file with a rename over it', async () => {
    await manager().run(reference, (target) =>
      target.writeFileAtomic(`${APP}/replaced.php`, Buffer.from('replaced')),
    );
    expect(await describeFile(`${APP}/replaced.php`)).toBe('644 8 replaced');
  });

  it('removes the temporary file and keeps the target when the server runs out of space in the middle', async () => {
    // The temporary file can be created and the first pieces fit in the 1 MiB file system;
    // the server fails a later write, so the failure comes in the middle of the data.
    const connections = manager();
    const tooBig = Buffer.alloc(2 * 1024 * 1024, 0x61);

    const failure = await connections
      .run(reference, (target) => target.writeFileAtomic(`${SMALL}/target.bin`, tooBig))
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect((failure as Error & { code?: unknown }).code).toBe(4);
    expect(await describeFile(`${SMALL}/target.bin`)).toBe('644 11 old content');
    expect(await temporaryFiles()).toBe('');
    // The connection is still usable.
    await expect(
      connections.run(reference, (target) =>
        target.writeFileAtomic(`${SMALL}/target.bin`, Buffer.from('fits')),
      ),
    ).resolves.toMatchObject({ size: 4 });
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
    expect(await temporaryFiles()).toBe('');
  }, 300_000);

  it('stops a long run when cancelled in the middle of a file, leaves no temporary file, and the counts add up', async () => {
    const controller = new AbortController();
    const stopAt = 700;
    const big = Buffer.alloc(1024 * 1024, 0x62);
    const items: UploadItem[] = Array.from({ length: MANY }, (_, i) => ({
      remotePath: `${APP}/cancel/d${i % 10}/f${i}.txt`,
      content: () => {
        if (i !== stopAt) {
          return Promise.resolve(Buffer.from(`file ${i}\n`));
        }
        // Cancel once this file's write has started: the abort comes before the server answers
        // the first request, so the write stops after its temporary file was created.
        setImmediate(() => {
          controller.abort();
        });
        return Promise.resolve(big);
      },
    }));

    const run = await manager().run(reference, (target) =>
      uploadFiles(target, ROOT, items, { signal: controller.signal }),
    );

    expect(run.stoppedBy).toBe('cancelled');
    expect(run.outcomes).toHaveLength(stopAt);
    expect(run.outcomes.every((o) => o.kind === 'uploaded')).toBe(true);
    expect(run.notUploaded).toHaveLength(MANY - stopAt);
    expect(run.notUploaded[0]).toBe(`${APP}/cancel/d0/f${stopAt}.txt`);
    const count = await server().exec(`find ${APP}/cancel -type f | wc -l`);
    expect(Number(count.trim())).toBe(stopAt);
    expect(await temporaryFiles()).toBe('');
  }, 300_000);

  it('rolls back a single file cancelled while it is written', async () => {
    const controller = new AbortController();
    const failure = await manager()
      .run(reference, (target) => {
        const write = target.writeFileAtomic(
          `${APP}/replaced.php`,
          Buffer.alloc(8 * 1024 * 1024, 0x63),
          { signal: controller.signal },
        );
        setImmediate(() => {
          controller.abort();
        });
        return write;
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(RemoteWriteCancelledError);
    expect(await describeFile(`${APP}/replaced.php`)).toBe('644 8 replaced');
    expect(await temporaryFiles()).toBe('');
  });

  it('notices a change on the server since the upload by size and by modification time', async () => {
    const connections = manager();
    const path = `${APP}/conflict.php`;
    const stat = await connections.run(reference, (target) =>
      target.writeFileAtomic(path, Buffer.from('ours')),
    );
    const record = uploadRecordOf(stat, Date.now());
    const status = (): Promise<string> =>
      connections.run(reference, async (target) => conflictOf(record, await target.lstat(path)));

    expect(await status()).toBe('unchanged');

    // Same size, another modification time (set explicitly: mtime has whole seconds only).
    await server().exec('printf "them" > "$1" && touch -d "2001-02-03 04:05:06" "$1"', path);
    expect(await status()).toBe('changedOnServer');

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
      ]),
    );
    expect(
      run.outcomes.map((o) => (o.kind === 'failed' ? (o.error as Error).name : o.kind)),
    ).toEqual(['UnsafeRemotePathError', 'UnsafeRemotePathError']);
    expect((await server().exec(`readlink ${APP}/link.php; ls -A ${ROOT}/elsewhere`)).trim()).toBe(
      '/etc/passwd',
    );
  });
});
