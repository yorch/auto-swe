/**
 * Per-fire setup for the scheduled eval-regression workflow (evals P1).
 *
 * A Temporal Schedule has static args, so the scheduled workflow can't carry a
 * fresh `EvalRun` id per fire — it resolves the benchmark dataset by slug and
 * creates the run row here, on each fire, returning the input the harness needs.
 * Returns `null` when the configured dataset slug doesn't exist (e.g. the
 * benchmark hasn't been seeded yet) so the workflow can no-op instead of failing.
 */

import { evalCorpusHash } from '@auto-swe/shared';
import { prisma } from '@auto-swe/shared/db';
import type { ScheduledEvalInput } from '@auto-swe/shared/types/workflow';
import type { HarnessInput } from './evalHarness.js';

export async function prepareScheduledEvalRun(
  input: ScheduledEvalInput
): Promise<HarnessInput | null> {
  // Slugs are not unique. The schedule is a platform setting, so it runs only a platform-wide
  // dataset: a team's dataset sharing the slug would otherwise be charged to that team and stop
  // on its cap. Oldest first, so the same dataset is picked on every fire. A GLOBAL dataset is
  // charged to no team or organization, which is why this launch has no budget check: the one
  // `POST /api/v1/platform/evals/runs` takes for a team's dataset would never refuse it. A change
  // that lets the schedule pick an owned dataset must add that check here.
  const dataset = await prisma.evalDataset.findFirst({
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
    where: { scope: 'GLOBAL', slug: input.datasetSlug, teamId: null },
  });
  if (!dataset) {
    return null;
  }

  const corpus = await prisma.evalLesson.findMany({
    select: { content: true, failureType: true },
    where: { datasetId: dataset.id },
  });
  const run = await prisma.evalRun.create({
    data: {
      baselineMemoryMode: 'OFF',
      baselineRef: input.baselineRef,
      candidateMemoryMode: 'OFF',
      candidateRef: input.candidateRef,
      corpusHash: evalCorpusHash(corpus),
      datasetId: dataset.id,
      status: 'RUNNING',
    },
    select: { id: true },
  });

  return {
    baselineRef: input.baselineRef,
    candidateRef: input.candidateRef,
    datasetId: dataset.id,
    evalRunId: run.id,
  };
}
