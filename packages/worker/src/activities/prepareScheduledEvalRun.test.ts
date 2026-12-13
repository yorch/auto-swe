import { beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  evalDataset: { findFirst: vi.fn() },
  evalLesson: { findMany: vi.fn(async () => []) },
  evalRun: { create: vi.fn() },
}));
vi.mock('@auto-swe/shared/db', () => ({ prisma: prismaMock }));

import { prepareScheduledEvalRun } from './prepareScheduledEvalRun.js';

const INPUT = { baselineRef: 'last-release', candidateRef: 'main', datasetSlug: 'golden' };

beforeEach(() => vi.clearAllMocks());

describe('prepareScheduledEvalRun', () => {
  it('resolves the dataset by slug and creates a fresh EvalRun row', async () => {
    prismaMock.evalDataset.findFirst.mockResolvedValue({ id: 'ds-1' });
    prismaMock.evalRun.create.mockResolvedValue({ id: 'run-1' });

    const out = await prepareScheduledEvalRun(INPUT);

    // Only a platform-wide dataset, and the same one every fire: a team's dataset sharing the
    // slug is never picked, so the nightly run never charges a team — and so needs no launch-time
    // budget check, unlike a team dataset's run started from the API.
    expect(prismaMock.evalDataset.findFirst).toHaveBeenCalledWith({
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
      where: { scope: 'GLOBAL', slug: 'golden', teamId: null },
    });
    expect(prismaMock.evalRun.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ datasetId: 'ds-1', status: 'RUNNING' }),
      })
    );
    expect(out).toEqual({
      baselineRef: 'last-release',
      candidateRef: 'main',
      datasetId: 'ds-1',
      evalRunId: 'run-1',
    });
  });

  it('returns null (no-op) when the dataset slug does not exist', async () => {
    prismaMock.evalDataset.findFirst.mockResolvedValue(null);

    const out = await prepareScheduledEvalRun(INPUT);

    expect(out).toBeNull();
    expect(prismaMock.evalRun.create).not.toHaveBeenCalled();
  });
});
