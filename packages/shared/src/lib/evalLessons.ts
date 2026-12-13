import { createHash } from 'node:crypto';

export interface EvalLessonInput {
  content: string;
  failureType?: string | null;
  tags?: string[];
  source?: 'AUTHORED' | 'IMPORTED';
  sourceMemoryItemId?: string;
}

export type EvalMemoryMode = 'ON' | 'SHADOW' | 'OFF';

/**
 * The transaction-scoped advisory lock key that serialises everything which decides what a
 * dataset's lesson corpus may hold: the corpus replacement in the worker and a change of the
 * dataset's team in the gateway. Each re-checks provenance against the team it reads under the lock.
 */
export function evalCorpusLockKey(datasetId: string): string {
  return `eval-corpus:${datasetId}`;
}

/** The ApplicationFailure type, and the HTTP error code, of a corpus refused for its provenance. */
export const LESSONS_NOT_IN_DATASET_TEAM = 'LESSONS_NOT_IN_DATASET_TEAM';

export function evalCorpusHash(
  lessons: readonly { content: string; failureType?: string | null }[]
): string {
  const ordered = lessons
    .map((lesson) => JSON.stringify([lesson.content, lesson.failureType ?? null]))
    .sort();
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}
