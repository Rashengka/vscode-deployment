import { describe, expect, it } from 'vitest';
import type { RemoteStat } from '../../../src/transport/deploymentTarget';
import { conflictOf, isConflictWarning } from '../../../src/upload/conflicts';

const RECORD = { mtime: 1_700_000_000, size: 42, uploadedAt: 1_700_000_000_500 };

function remote(overrides: Partial<RemoteStat> = {}): RemoteStat {
  return { type: 'file', size: 42, mtime: 1_700_000_000, mode: 0o644, ...overrides };
}

describe('conflictOf', () => {
  it('is unchanged when size and modification time match the last upload', () => {
    expect(conflictOf(RECORD, remote())).toBe('unchanged');
  });

  it('is changed on the server when the modification time differs', () => {
    expect(conflictOf(RECORD, remote({ mtime: RECORD.mtime + 1 }))).toBe('changedOnServer');
    expect(conflictOf(RECORD, remote({ mtime: RECORD.mtime - 1 }))).toBe('changedOnServer');
  });

  it('is changed on the server when the size differs', () => {
    expect(conflictOf(RECORD, remote({ size: 43 }))).toBe('changedOnServer');
  });

  it('ignores the mode: chmod on the server is not a content change', () => {
    expect(conflictOf(RECORD, remote({ mode: 0o600 }))).toBe('unchanged');
  });

  it('is new when the file is not on the server, with or without a record', () => {
    expect(conflictOf(undefined, null)).toBe('new');
    expect(conflictOf(RECORD, null)).toBe('new');
  });

  it('is unknown when the file is on the server but was never uploaded from here', () => {
    expect(conflictOf(undefined, remote())).toBe('unknown');
  });

  it('is not a file for a symbolic link, a folder or anything else on the server', () => {
    for (const type of ['symlink', 'directory', 'other'] as const) {
      expect(conflictOf(RECORD, remote({ type }))).toBe('notAFile');
      expect(conflictOf(undefined, remote({ type }))).toBe('notAFile');
    }
  });
});

describe('isConflictWarning', () => {
  it('warns about a change on the server, and about an unknown file only when asked to', () => {
    expect(isConflictWarning('changedOnServer', false)).toBe(true);
    expect(isConflictWarning('unknown', false)).toBe(false);
    expect(isConflictWarning('unknown', true)).toBe(true);
    for (const status of ['unchanged', 'new', 'notAFile'] as const) {
      expect(isConflictWarning(status, true)).toBe(false);
    }
  });
});
