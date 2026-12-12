import { isRecord } from '@/lib/utils';

/**
 * A run that ended at a rejected approval with nothing written: the `approved: false` result every
 * policy-gated write template returns from its rejection path. The run itself succeeded (the
 * rejection path is a normal ending), so its status alone reads as if the work landed.
 */
export function isDeclinedWrite(result: unknown): boolean {
  return isRecord(result) && result.approved === false && result.written !== true;
}

export const DECLINED_WRITE_TEXT =
  'The write was rejected at approval, so nothing was written. The approval above has the reason.';
