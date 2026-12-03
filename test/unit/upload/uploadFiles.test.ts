import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyConfig } from '../../../src/config/model';
import {
  canonicalProjectPath,
  loadState,
  saveConfig,
  type StoreOptions,
} from '../../../src/config/store';
import type { UnsafeRemotePathError } from '../../../src/transport/deploymentTarget';
import { SftpTarget } from '../../../src/transport/sftpTarget';
import { recordUploads, uploadRecordOf } from '../../../src/upload/record';
import { uploadFiles, type UploadItem } from '../../../src/upload/uploadFiles';
import { sftpServer } from '../config/fixtures';
import { MemorySftp, type MemorySftpOptions } from '../transport/memorySftp';

const ROOT = '/home/deploy';

function setup(options: MemorySftpOptions = {}): { fake: MemorySftp; target: SftpTarget } {
  const fake = new MemorySftp(options);
  fake.addDir('/home');
  fake.addDir(ROOT);
  return { fake, target: new SftpTarget(fake.session(), 'Prod') };
}

function item(remotePath: string, content: string, reads?: string[]): UploadItem {
  return {
    remotePath,
    content: () => {
      reads?.push(remotePath);
      return Promise.resolve(Buffer.from(content));
    },
  };
}

describe('uploadFiles', () => {
  it('uploads one file after another, creating each folder once', async () => {
    const { fake, target } = setup();
    const reads: string[] = [];
    const items = [
      item(`${ROOT}/www/a.php`, 'a', reads),
      item(`${ROOT}/www/src/b.php`, 'bb', reads),
      item(`${ROOT}/www/src/c.php`, 'ccc', reads),
    ];

    const run = await uploadFiles(target, ROOT, items);

    expect(run.outcomes.map((o) => [o.kind, o.remotePath])).toEqual([
      ['uploaded', `${ROOT}/www/a.php`],
      ['uploaded', `${ROOT}/www/src/b.php`],
      ['uploaded', `${ROOT}/www/src/c.php`],
    ]);
    expect(run.notUploaded).toEqual([]);
    expect(run.stoppedBy).toBeUndefined();
    expect(fake.content(`${ROOT}/www/src/c.php`)).toBe('ccc');
    expect(fake.calls.filter(([method]) => method === 'mkdir').map((call) => call[1])).toEqual([
      `${ROOT}/www`,
      `${ROOT}/www/src`,
    ]);
    // `mkdirp` runs once per folder, not once per file.
    expect(fake.calls.filter(([method, path]) => method === 'stat' && path === ROOT)).toHaveLength(
      2,
    );
    expect(reads).toEqual(items.map((i) => i.remotePath));
    const first = run.outcomes[0];
    expect(first?.kind === 'uploaded' && first.stat.size).toBe(1);
  });

  it('reads the content of each file only when its turn comes', async () => {
    const { target } = setup();
    const events: string[] = [];
    const lazy = (name: string): UploadItem => ({
      remotePath: `${ROOT}/${name}`,
      content: () => {
        events.push(`read ${name}`);
        return Promise.resolve(Buffer.from(name));
      },
    });
    await uploadFiles(target, ROOT, [lazy('a'), lazy('b')], {
      onFile: (outcome) => events.push(`done ${outcome.remotePath.slice(ROOT.length + 1)}`),
    });
    expect(events).toEqual(['read a', 'done a', 'read b', 'done b']);
  });

  it('goes on after a file fails and reports each failure with its error', async () => {
    const refused = Object.assign(new Error('Permission denied'), { code: 3 });
    const { fake, target } = setup({
      fail: (method, args) =>
        method === 'open' && String(args[0]).includes('.b.php.') ? refused : undefined,
    });
    fake.addSymlink(`${ROOT}/c.php`, '/etc/passwd');
    const unreadable = new Error('changed on disk');

    const run = await uploadFiles(target, ROOT, [
      item(`${ROOT}/a.php`, 'a'),
      item(`${ROOT}/b.php`, 'b'),
      item(`${ROOT}/c.php`, 'c'),
      { remotePath: `${ROOT}/d.php`, content: () => Promise.reject(unreadable) },
      item(`${ROOT}/e.php`, 'e'),
    ]);

    expect(run.outcomes.map((o) => o.kind)).toEqual([
      'uploaded',
      'failed',
      'failed',
      'failed',
      'uploaded',
    ]);
    const failed = run.outcomes.filter((o) => o.kind === 'failed');
    expect(failed[0]?.error).toBe(refused);
    expect(failed[2]?.error).toBe(unreadable);
    expect(fake.temporaryFiles()).toEqual([]);
  });

  it('stops between files when cancelled, and rolls back the file in progress', async () => {
    const controller = new AbortController();
    let opens = 0;
    const { fake, target } = setup({
      before: (method, args) => {
        // Third temporary file (opened with 0600; the probe of the folder is opened without).
        if (method === 'open' && args[2] === 0o600 && ++opens === 3) {
          controller.abort();
        }
      },
    });
    const items = Array.from({ length: 6 }, (_, i) => item(`${ROOT}/f${i}.txt`, `${i}`));

    const run = await uploadFiles(target, ROOT, items, { signal: controller.signal });

    expect(run.stoppedBy).toBe('cancelled');
    expect(run.outcomes.map((o) => o.kind)).toEqual(['uploaded', 'uploaded']);
    expect(run.notUploaded).toEqual(items.slice(2).map((i) => i.remotePath));
    expect(run.outcomes.length + run.notUploaded.length).toBe(items.length);
    expect(fake.temporaryFiles()).toEqual([]);
    expect(fake.content(`${ROOT}/f2.txt`)).toBeUndefined();
  });

  it('stops at once when the connection ends', async () => {
    let writes = 0;
    const { target } = setup({
      fail: (method) =>
        method === 'write' && ++writes === 2 ? new Error('No response from server') : undefined,
    });
    const items = Array.from({ length: 4 }, (_, i) => item(`${ROOT}/f${i}.txt`, `${i}`));

    const run = await uploadFiles(target, ROOT, items);

    expect(run.stoppedBy).toBe('connection');
    expect(run.outcomes.map((o) => o.kind)).toEqual(['uploaded', 'failed']);
    expect(run.notUploaded).toEqual([`${ROOT}/f2.txt`, `${ROOT}/f3.txt`]);
  });

  it('does not mistake a status error for an ended connection', async () => {
    const { target } = setup({
      fail: (method, args) =>
        method === 'mkdir' && args[0] === `${ROOT}/x`
          ? Object.assign(new Error('Permission denied'), { code: 3 })
          : undefined,
    });
    const run = await uploadFiles(target, ROOT, [
      item(`${ROOT}/x/a.txt`, 'a'),
      item(`${ROOT}/b.txt`, 'b'),
    ]);
    expect(run.outcomes.map((o) => o.kind)).toEqual(['failed', 'uploaded']);
    expect(run.stoppedBy).toBeUndefined();
  });

  it('refuses a path that is not plain and below the root without asking the server', async () => {
    const { fake, target } = setup();
    const run = await uploadFiles(target, ROOT, [
      item(`${ROOT}/www/../etc/x`, 'a'),
      item('/etc/passwd', 'b'),
      item(`${ROOT}/a\u0000.txt`, 'c'),
    ]);
    expect(
      run.outcomes.map((o) =>
        o.kind === 'failed' ? (o.error as UnsafeRemotePathError).reason : o.kind,
      ),
    ).toEqual(['invalidPath', 'outsideRoot', 'invalidPath']);
    expect(fake.calls).toEqual([]);
  });

  it('checks before every file that no folder above it became a symbolic link', async () => {
    const { fake, target } = setup();
    fake.addDir('/tmp');
    fake.addDir('/tmp/src');
    const run = await uploadFiles(
      target,
      ROOT,
      [item(`${ROOT}/www/src/a.php`, 'a'), item(`${ROOT}/www/src/b.php`, 'b')],
      {
        onFile: () => {
          // Somebody swaps an ancestor (not the file's own folder) for a link.
          fake.nodes.set(`${ROOT}/www`, { kind: 'symlink', to: '/tmp' });
        },
      },
    );
    expect(run.outcomes.map((o) => o.kind)).toEqual(['uploaded', 'failed']);
    const second = run.outcomes[1];
    expect(second?.kind === 'failed' && (second.error as UnsafeRemotePathError).path).toBe(
      `${ROOT}/www`,
    );
    expect(fake.content('/tmp/src/b.php')).toBeUndefined();
  });

  it('creates a folder again when it disappeared during the run', async () => {
    const { fake, target } = setup();
    const run = await uploadFiles(
      target,
      ROOT,
      [item(`${ROOT}/www/a.php`, 'a'), item(`${ROOT}/www/b.php`, 'b')],
      {
        onFile: () => {
          fake.nodes.delete(`${ROOT}/www/a.php`);
          fake.nodes.delete(`${ROOT}/www`);
        },
      },
    );
    expect(run.outcomes.map((o) => o.kind)).toEqual(['uploaded', 'uploaded']);
    expect(fake.content(`${ROOT}/www/b.php`)).toBe('b');
    expect(fake.calls.filter(([method]) => method === 'mkdir')).toHaveLength(2);
  });

  it('checks before every file that its folder did not become a symbolic link', async () => {
    const { fake, target } = setup();
    fake.addDir('/tmp');
    const run = await uploadFiles(
      target,
      ROOT,
      [item(`${ROOT}/www/a.php`, 'a'), item(`${ROOT}/www/b.php`, 'b')],
      {
        onFile: () => {
          // Somebody swaps the folder for a link after the first file.
          fake.nodes.set(`${ROOT}/www`, { kind: 'symlink', to: '/tmp' });
        },
      },
    );
    expect(run.outcomes.map((o) => o.kind)).toEqual(['uploaded', 'failed']);
    const second = run.outcomes[1];
    expect(second?.kind === 'failed' && (second.error as UnsafeRemotePathError).reason).toBe(
      'symlinkFolder',
    );
    expect(fake.content('/tmp/b.php')).toBeUndefined();
    // The folder is created once, but looked at before each file.
    expect(fake.calls.filter(([method]) => method === 'mkdir')).toHaveLength(1);
  });

  it('passes the confirmed state of each file on to the write', async () => {
    const { fake, target } = setup();
    fake.addFile(`${ROOT}/a.txt`, 'theirs');
    const run = await uploadFiles(target, ROOT, [
      { ...item(`${ROOT}/a.txt`, 'mine'), expected: null },
      { ...item(`${ROOT}/b.txt`, 'mine'), expected: null },
    ]);
    expect(
      run.outcomes.map((o) => (o.kind === 'failed' ? (o.error as Error).name : o.kind)),
    ).toEqual(['RemoteChangedError', 'uploaded']);
    expect(fake.content(`${ROOT}/a.txt`)).toBe('theirs');
    const uploaded = run.outcomes[1];
    expect(uploaded?.kind === 'uploaded' && uploaded.ownership).toBe('new');
  });
});

describe('recording uploads in state.json', () => {
  let sandbox: string;
  let options: StoreOptions;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'vscode-deployment-unit-'));
    options = { root: join(sandbox, 'config', 'vscode-deployment') };
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('builds the record from the stat after the rename and the time of the upload', () => {
    expect(
      uploadRecordOf(
        { type: 'file', size: 5, mtime: 1_700_000_000, mode: 0o644 },
        1_700_000_000_999,
      ),
    ).toEqual({ mtime: 1_700_000_000, size: 5, uploadedAt: 1_700_000_000_999 });
  });

  it('records the uploaded files only, keyed by their remote path', async () => {
    const folder = join(sandbox, 'projects', 'app');
    mkdirSync(folder, { recursive: true });
    const projectPath = await canonicalProjectPath(folder);
    await saveConfig(
      projectPath,
      { ...emptyConfig(projectPath), servers: [sftpServer()] },
      options,
    );

    const stat = { type: 'file' as const, size: 3, mtime: 1_700_000_100, mode: 0o640 };
    await recordUploads(
      projectPath,
      'a',
      [
        { kind: 'uploaded', remotePath: `${ROOT}/one.php`, stat, ownership: 'kept' },
        { kind: 'failed', remotePath: `${ROOT}/two.php`, error: new Error('x') },
      ],
      options,
      1_700_000_200_000,
    );

    const state = await loadState(projectPath, options);
    expect(JSON.parse(JSON.stringify(state.servers))).toEqual({
      a: { [`${ROOT}/one.php`]: { mtime: 1_700_000_100, size: 3, uploadedAt: 1_700_000_200_000 } },
    });
  });

  it('writes nothing when nothing was uploaded', async () => {
    // No configuration: a write would fail, so this passes only when nothing is written.
    await expect(
      recordUploads(join(sandbox, 'none'), 'a', [], options, 1),
    ).resolves.toBeUndefined();
  });
});
