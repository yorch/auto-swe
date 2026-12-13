import {
  type EvalLessonInput,
  evalCorpusLockKey,
  LESSONS_NOT_IN_DATASET_TEAM,
} from '@auto-swe/shared';
import { prisma } from '@auto-swe/shared/db';
import { runUnscoped } from '@auto-swe/shared/lib/tenantGuard';
import { ApplicationFailure } from '@temporalio/activity';
import { generateEmbeddingWithSpec } from '../lib/embeddings.js';
import { ownerOfDataset, withSpendOwner } from '../lib/spendOwner.js';

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Refuses a corpus that a TEAM dataset may not hold: a lesson imported from repository memory must
 * come from a repository of the dataset's team. The gateway checks this before it starts the
 * replacement, but the dataset's team (or the source repository's) can change between that check
 * and this write, so it is decided again here, under the corpus lock and against the rows as they
 * are now. A change of the dataset's team takes the same lock (`PATCH /platform/evals/:id`), so it
 * cannot land between this check and the write. Reads the current rows only, so an in-flight
 * workflow started before this check existed is held to it too, with no change to its input.
 */
async function assertLessonsBelongToDatasetTeam(
  tx: Tx,
  datasetId: string,
  lessons: EvalLessonInput[]
): Promise<void> {
  const imported = lessons.filter((lesson) => lesson.source === 'IMPORTED');
  if (imported.length === 0) {
    return;
  }
  const dataset = await tx.evalDataset.findUnique({
    select: { scope: true, teamId: true },
    where: { id: datasetId },
  });
  if (dataset?.scope !== 'TEAM') {
    return;
  }
  const ids = imported.map((lesson) => lesson.sourceMemoryItemId);
  const everySourced = ids.every((id) => typeof id === 'string' && id.length > 0);
  const wanted = [...new Set(ids.filter((id): id is string => typeof id === 'string'))];
  const sources =
    dataset.teamId !== null && everySourced
      ? await runUnscoped(
          "re-checks an import's source repositories against the dataset's team",
          ['MemoryItem'],
          () =>
            tx.memoryItem.findMany({
              select: { id: true, repository: { select: { teamId: true } } },
              where: { id: { in: wanted } },
            })
        )
      : null;
  // A lesson with no source, or whose memory item or repository is gone, cannot be placed.
  const allFromTeam =
    sources !== null &&
    sources.length === wanted.length &&
    sources.every((m) => m.repository !== null && m.repository.teamId === dataset.teamId);
  if (!allFromTeam) {
    throw ApplicationFailure.nonRetryable(
      "A team dataset can only import lessons from a repository of the dataset's team",
      LESSONS_NOT_IN_DATASET_TEAM
    );
  }
}

export async function replaceEvalLessons(input: {
  datasetId: string;
  lessons: EvalLessonInput[];
}): Promise<number> {
  if (
    input.lessons.length > 50 ||
    input.lessons.some((lesson) => !lesson.content.trim() || lesson.content.length > 5000)
  ) {
    throw new Error('Eval corpus allows at most 50 lessons of 1–5000 characters');
  }
  return withSpendOwner(ownerOfDataset(input.datasetId), async () => {
    const rows: (EvalLessonInput & {
      vector: Awaited<ReturnType<typeof generateEmbeddingWithSpec>>;
    })[] = [];
    for (const lesson of input.lessons) {
      const vector = await generateEmbeddingWithSpec(lesson.content);
      rows.push({ ...lesson, vector });
    }
    await prisma.$transaction(async (tx) => {
      // CLAUDE.md §7 exception: serialize the corpus write with a change of the dataset's team.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${evalCorpusLockKey(input.datasetId)}, 0))`;
      await assertLessonsBelongToDatasetTeam(tx, input.datasetId, input.lessons);
      await tx.evalLesson.deleteMany({ where: { datasetId: input.datasetId } });
      for (const row of rows) {
        await tx.$executeRaw`
          INSERT INTO eval_lessons (dataset_id, content, failure_type, tags, embedding, embedding_model, source, source_memory_item_id)
          VALUES (${input.datasetId}::uuid, ${row.content}, ${row.failureType ?? null}, ${row.tags ?? []}::text[],
            ${JSON.stringify(row.vector.embedding)}::vector, ${row.vector.spec},
            ${row.source ?? 'AUTHORED'}::"EvalLessonSource", ${row.sourceMemoryItemId ?? null}::uuid)
        `;
      }
    });
    return rows.length;
  });
}
