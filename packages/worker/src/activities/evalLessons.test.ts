import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  dataset: vi.fn(),
  embed: vi.fn(),
  execute: vi.fn(),
  memory: vi.fn(),
  remove: vi.fn(),
  transaction: vi.fn(),
}));
vi.mock('@auto-swe/shared/db', () => ({ prisma: { $transaction: h.transaction } }));
vi.mock('../lib/embeddings.js', () => ({ generateEmbeddingWithSpec: h.embed }));
vi.mock('../lib/spendOwner.js', () => ({
  ownerOfDataset: () => ({}),
  withSpendOwner: async (_owner: unknown, fn: () => unknown) => fn(),
}));

import { ApplicationFailure } from '@temporalio/activity';
import { replaceEvalLessons } from './evalLessons.js';

beforeEach(() => {
  vi.clearAllMocks();
  h.embed.mockResolvedValue({ embedding: [1, 0], spec: 'test' });
  h.transaction.mockImplementation(async (fn) =>
    fn({
      $executeRaw: h.execute,
      evalDataset: { findUnique: h.dataset },
      evalLesson: { deleteMany: h.remove },
      memoryItem: { findMany: h.memory },
    })
  );
});
describe('eval corpus authoring', () => {
  it('embeds all rows before atomically replacing the dataset corpus', async () => {
    expect(
      await replaceEvalLessons({ datasetId: 'dataset', lessons: [{ content: 'Use transactions' }] })
    ).toBe(1);
    expect(h.embed).toHaveBeenCalledWith('Use transactions');
    expect(h.remove).toHaveBeenCalledWith({ where: { datasetId: 'dataset' } });
    expect(h.execute.mock.calls[1][0].join('')).toContain('INSERT INTO eval_lessons');
  });
  it('clears an empty corpus without embedding', async () => {
    expect(await replaceEvalLessons({ datasetId: 'dataset', lessons: [] })).toBe(0);
    expect(h.embed).not.toHaveBeenCalled();
    expect(h.remove).toHaveBeenCalledOnce();
  });
  it('leaves existing rows intact when embedding fails', async () => {
    h.embed.mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(
      replaceEvalLessons({ datasetId: 'dataset', lessons: [{ content: 'one' }] })
    ).rejects.toThrow('provider unavailable');
    expect(h.transaction).not.toHaveBeenCalled();
  });
  it('enforces caps before spending', async () => {
    await expect(
      replaceEvalLessons({
        datasetId: 'dataset',
        lessons: Array.from({ length: 51 }, () => ({ content: 'one' })),
      })
    ).rejects.toThrow('50 lessons');
    expect(h.embed).not.toHaveBeenCalled();
  });
});

describe('importing into a team dataset', () => {
  const TEAM = 'team-a';
  const imported = (sourceMemoryItemId?: string) => ({
    content: 'Use transactions',
    source: 'IMPORTED' as const,
    ...(sourceMemoryItemId ? { sourceMemoryItemId } : {}),
  });
  const run = (lessons: Parameters<typeof replaceEvalLessons>[0]['lessons']) =>
    replaceEvalLessons({ datasetId: 'dataset', lessons });
  const refused = async (lessons: Parameters<typeof run>[0]) => {
    const err = await run(lessons).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect(err).toMatchObject({ nonRetryable: true, type: 'LESSONS_NOT_IN_DATASET_TEAM' });
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.execute).toHaveBeenCalledTimes(1);
  };

  it("re-checks the sources against the dataset's current team, under the corpus lock", async () => {
    h.dataset.mockResolvedValue({ scope: 'TEAM', teamId: TEAM });
    h.memory.mockResolvedValue([{ id: 'm1', repository: { teamId: TEAM } }]);
    expect(await run([imported('m1'), imported('m1')])).toBe(2);
    // The lock comes first, then the check, then the write.
    expect(h.execute.mock.calls[0][0].join('')).toContain('pg_advisory_xact_lock');
    expect(h.execute.mock.calls[0][1]).toBe('eval-corpus:dataset');
    expect(h.memory).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['m1'] } } })
    );
    expect(h.dataset.mock.invocationCallOrder[0]).toBeGreaterThan(
      h.execute.mock.invocationCallOrder[0] as number
    );
    expect(h.remove).toHaveBeenCalledOnce();
  });

  it('refuses when the dataset moved to another team after the gateway checked', async () => {
    h.dataset.mockResolvedValue({ scope: 'TEAM', teamId: 'team-b' });
    h.memory.mockResolvedValue([{ id: 'm1', repository: { teamId: TEAM } }]);
    await refused([imported('m1')]);
  });

  it('refuses when the source repository moved, or the source is gone or missing', async () => {
    h.dataset.mockResolvedValue({ scope: 'TEAM', teamId: TEAM });
    h.memory.mockResolvedValue([{ id: 'm1', repository: { teamId: 'team-b' } }]);
    await refused([imported('m1')]);
    vi.clearAllMocks();
    h.memory.mockResolvedValue([{ id: 'm1', repository: null }]);
    await refused([imported('m1')]);
    vi.clearAllMocks();
    h.memory.mockResolvedValue([]);
    await refused([imported('m1')]);
    vi.clearAllMocks();
    await refused([imported()]);
  });

  it('refuses a TEAM dataset that has no team', async () => {
    h.dataset.mockResolvedValue({ scope: 'TEAM', teamId: null });
    await refused([imported('m1')]);
    expect(h.memory).not.toHaveBeenCalled();
  });

  it('checks nothing for a platform-wide dataset or an authored corpus', async () => {
    h.dataset.mockResolvedValue({ scope: 'GLOBAL', teamId: null });
    expect(await run([imported('m1')])).toBe(1);
    expect(h.memory).not.toHaveBeenCalled();
    h.dataset.mockClear();
    expect(await run([{ content: 'authored' }])).toBe(1);
    expect(h.dataset).not.toHaveBeenCalled();
  });
});
