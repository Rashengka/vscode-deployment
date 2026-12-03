/**
 * What an upload leaves in `state.json`: the size and modification time the server reports
 * right after the rename, so that the next upload can tell whether somebody changed the file
 * since (see `conflicts.ts`). Records are keyed by the server id and the absolute remote path.
 */
import type { UploadRecord } from '../config/model';
import type { StateUpdate } from '../config/state';
import { updateState, type StoreOptions } from '../config/store';
import type { RemoteStat } from '../transport/deploymentTarget';
import type { UploadOutcome } from './uploadFiles';

export function uploadRecordOf(stat: RemoteStat, uploadedAt: number): UploadRecord {
  return { mtime: stat.mtime, size: stat.size, uploadedAt };
}

/** The state entries for the files of `outcomes` that were uploaded. */
export function stateUpdatesOf(
  serverId: string,
  outcomes: readonly UploadOutcome[],
  uploadedAt: number,
): StateUpdate[] {
  return outcomes.flatMap((outcome) =>
    outcome.kind === 'uploaded'
      ? [
          {
            serverId,
            remotePath: outcome.remotePath,
            record: uploadRecordOf(outcome.stat, uploadedAt),
          },
        ]
      : [],
  );
}

/**
 * Records the uploaded files of `outcomes` in the `state.json` of the project `folder`, in one
 * write (also after a cancelled or partly failed run, for the files that did arrive). Writes
 * nothing when no file was uploaded.
 */
export async function recordUploads(
  folder: string,
  serverId: string,
  outcomes: readonly UploadOutcome[],
  options: StoreOptions,
  uploadedAt: number = Date.now(),
): Promise<void> {
  const updates = stateUpdatesOf(serverId, outcomes, uploadedAt);
  if (updates.length > 0) {
    await updateState(folder, updates, options);
  }
}
