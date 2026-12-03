/**
 * Whether a file on the server changed since our last upload, from the record in `state.json`
 * and what the server reports now. Without the VS Code API.
 *
 * The comparison uses the size and the modification time. SFTP v3 reports the modification
 * time in whole seconds, so a change within the same second that keeps the size is not
 * noticed.
 */
import type { UploadRecord } from '../config/model';
import type { RemoteStat } from '../transport/deploymentTarget';

/**
 * - `unchanged`: the file is as we left it after our last upload.
 * - `changedOnServer`: it was changed on the server since our last upload.
 * - `new`: there is no such file on the server.
 * - `unknown`: there is a file, but it was never uploaded from here (or the record is gone).
 * - `notAFile`: there is a symbolic link, a folder or something else; the upload refuses it.
 */
export type ConflictStatus = 'unchanged' | 'changedOnServer' | 'new' | 'unknown' | 'notAFile';

/**
 * `remote` is the server's answer to `lstat` of the target (`null` when it does not exist), so
 * that a symbolic link is reported as such and not as the file it points to.
 */
export function conflictOf(
  record: UploadRecord | undefined,
  remote: RemoteStat | null,
): ConflictStatus {
  if (remote === null) {
    return 'new';
  }
  if (remote.type !== 'file') {
    return 'notAFile';
  }
  if (record === undefined) {
    return 'unknown';
  }
  return record.mtime === remote.mtime && record.size === remote.size
    ? 'unchanged'
    : 'changedOnServer';
}

/**
 * Whether the confirmation should warn about the file: always when it changed on the server,
 * and for a file we never uploaded only with the `warnOnUnknownRemote` setting (off by default:
 * the first upload to an existing deployment would otherwise warn about every file).
 */
export function isConflictWarning(status: ConflictStatus, warnOnUnknownRemote: boolean): boolean {
  return status === 'changedOnServer' || (status === 'unknown' && warnOnUnknownRemote);
}
