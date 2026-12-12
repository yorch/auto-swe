import { isDeclinedWriteResult } from '@auto-swe/shared/types/api';

/** A run that ended at a rejected approval with nothing written (see `isDeclinedWriteResult`). */
export const isDeclinedWrite = isDeclinedWriteResult;

export const DECLINED_WRITE_TEXT =
  'The write was rejected at approval, so nothing was written. The approval above has the reason.';

/**
 * The status a list shows for a run: a succeeded run that ended at a rejected approval reads
 * `NOT_WRITTEN` (a warning tone), because "Success" says the work landed. Any other status passes
 * through. `declinedWrite` is the gateway's list projection of `isDeclinedWrite` over the result.
 */
export function displayRunStatus(status: string, declinedWrite: boolean | undefined): string {
  return status === 'SUCCESS' && declinedWrite === true ? 'NOT_WRITTEN' : status;
}
