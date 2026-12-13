import { beforeEach, describe, expect, it, vi } from 'vitest';

const createMany = vi.fn();
const updateMany = vi.fn();
const findMany = vi.fn();
vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    adversaryFinding: {
      createMany: (...a: unknown[]) => createMany(...a),
      findMany: (...a: unknown[]) => findMany(...a),
      updateMany: (...a: unknown[]) => updateMany(...a),
    },
  },
}));

const context = vi.hoisted(() => ({
  runId: 'run-row' as string | undefined,
  temporalRunId: 'exec-1' as string | null,
}));
vi.mock('./activityContext.js', () => ({
  currentRunningWorkflowRunId: async () => context.runId,
  currentTemporalRunId: () => context.temporalRunId,
}));
const logWarn = vi.fn();
vi.mock('./activityLog.js', () => ({ logWarn: (...a: unknown[]) => logWarn(...a) }));

const { markDeliveredFindings, markHumanActedOnFindings, recordAdversaryFindings } = await import(
  './adversaryFindings.js'
);

const base = {
  adversaryModelSpec: 'openai/gpt-6.1-sol',
  agentKey: 'implementer',
  agentVersion: 3,
  round: 1,
  workerModelSpec: 'anthropic/claude-opus-5-5',
};

beforeEach(() => {
  vi.clearAllMocks();
  context.runId = 'run-row';
  context.temporalRunId = 'exec-1';
});

describe('recordAdversaryFindings', () => {
  it('writes the round from the activity context and rules on earlier findings', async () => {
    await recordAdversaryFindings({
      ...base,
      findings: [
        {
          findingId: 'f1-1',
          isNew: true,
          line: 7,
          path: 'src/a.ts',
          severity: 'HIGH',
          title: 'Bad',
        },
      ],
      rulings: [{ findingId: 'f0-1', reason: 'done', ruling: 'fixed' }],
    });
    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          adversaryModelSpec: 'openai/gpt-6.1-sol',
          agentVersion: 3,
          findingId: 'f1-1',
          line: 7,
          round: 1,
          runId: 'run-row',
          temporalRunId: 'exec-1',
          verified: null,
        }),
      ],
      skipDuplicates: true,
    });
    expect(updateMany).toHaveBeenCalledWith({
      data: { ruling: 'fixed', rulingReason: 'done' },
      where: { findingId: 'f0-1', runId: 'run-row', temporalRunId: 'exec-1' },
    });
  });

  it('prefers the ids it is given', async () => {
    await recordAdversaryFindings({
      ...base,
      findings: [{ findingId: 'f1-1', isNew: true, path: 'a', severity: 'LOW', title: 't' }],
      runId: 'given-run',
      temporalRunId: 'given-exec',
    });
    expect(createMany.mock.calls[0]?.[0].data[0]).toMatchObject({
      runId: 'given-run',
      temporalRunId: 'given-exec',
    });
  });

  it('masks credential-shaped text and ignores an unknown ruling', async () => {
    await recordAdversaryFindings({
      ...base,
      findings: [
        {
          findingId: 'f1-1',
          isNew: true,
          path: 'a',
          severity: 'LOW',
          title: 'leaks ghp_abcdefghijklmnopqrstuvwxyz0123456789',
        },
      ],
      rulings: [{ findingId: 'f0-1', ruling: 'bogus' as never }],
    });
    expect(createMany.mock.calls[0]?.[0].data[0].title).not.toContain('ghp_abcdef');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('records nothing when the run cannot be resolved', async () => {
    context.runId = undefined;
    await recordAdversaryFindings({
      ...base,
      findings: [{ findingId: 'f1-1', isNew: true, path: 'a', severity: 'LOW', title: 't' }],
    });
    expect(createMany).not.toHaveBeenCalled();
  });

  it('never throws on a write failure', async () => {
    createMany.mockRejectedValueOnce(new Error('db down'));
    await expect(
      recordAdversaryFindings({
        ...base,
        findings: [{ findingId: 'f1-1', isNew: true, path: 'a', severity: 'LOW', title: 't' }],
      })
    ).resolves.toBeUndefined();
    expect(logWarn).toHaveBeenCalled();
  });
});

describe('markDeliveredFindings', () => {
  it('marks the delivered round and clears the others of the same execution', async () => {
    await markDeliveredFindings({ deliveredRound: 2 });
    expect(updateMany).toHaveBeenNthCalledWith(1, {
      data: { delivered: false },
      where: { delivered: true, round: { not: 2 }, runId: 'run-row', temporalRunId: 'exec-1' },
    });
    expect(updateMany).toHaveBeenNthCalledWith(2, {
      data: { delivered: true },
      where: { round: 2, runId: 'run-row', temporalRunId: 'exec-1' },
    });
  });

  it('also marks findings carried into the delivered round still open', async () => {
    await markDeliveredFindings({ carriedFindingIds: ['f1-2'], deliveredRound: 2 });
    expect(updateMany).toHaveBeenNthCalledWith(1, {
      data: { delivered: false },
      where: {
        delivered: true,
        findingId: { notIn: ['f1-2'] },
        round: { not: 2 },
        runId: 'run-row',
        temporalRunId: 'exec-1',
      },
    });
    expect(updateMany).toHaveBeenNthCalledWith(2, {
      data: { delivered: true },
      where: {
        OR: [{ round: 2 }, { findingId: { in: ['f1-2'] } }],
        runId: 'run-row',
        temporalRunId: 'exec-1',
      },
    });
  });

  it('never throws', async () => {
    updateMany.mockRejectedValueOnce(new Error('db down'));
    await expect(markDeliveredFindings({ deliveredRound: 1 })).resolves.toBeUndefined();
    expect(logWarn).toHaveBeenCalled();
  });
});

describe('markHumanActedOnFindings', () => {
  it('sets the line mark within five lines and the file mark when a line is missing', async () => {
    findMany.mockResolvedValue([
      { humanActedOnFile: false, id: 'a', line: 12, path: 'src/a.ts' },
      { humanActedOnFile: false, id: 'b', line: 99, path: 'src/a.ts' },
      { humanActedOnFile: false, id: 'c', line: null, path: 'src/a.ts' },
      { humanActedOnFile: false, id: 'edge', line: 15, path: 'src/a.ts' },
      { humanActedOnFile: false, id: 'far', line: 16, path: 'src/a.ts' },
    ]);
    await markHumanActedOnFindings({
      runId: 'run-row',
      threads: [{ line: 10, path: 'src/a.ts' }],
    });
    expect(updateMany).toHaveBeenCalledWith({
      data: { humanActedOn: true, humanActedOnFile: false },
      where: { id: { in: ['a', 'edge'] } },
    });
    expect(updateMany).toHaveBeenCalledWith({
      data: { humanActedOnFile: true },
      where: { id: { in: ['c'] } },
    });
  });

  it('moves a finding with a file mark to the line mark, clearing the file mark', async () => {
    findMany.mockResolvedValue([{ humanActedOnFile: true, id: 'a', line: 12, path: 'src/a.ts' }]);
    await markHumanActedOnFindings({
      runId: 'run-row',
      threads: [{ line: 11, path: 'src/a.ts' }],
    });
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      data: { humanActedOn: true, humanActedOnFile: false },
      where: { id: { in: ['a'] } },
    });
  });

  it('sets only the file mark when the thread has no line', async () => {
    findMany.mockResolvedValue([{ humanActedOnFile: false, id: 'b', line: 99, path: 'src/a.ts' }]);
    await markHumanActedOnFindings({
      runId: 'run-row',
      threads: [{ line: null, path: 'src/a.ts' }],
    });
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      data: { humanActedOnFile: true },
      where: { id: { in: ['b'] } },
    });
  });

  it('restricts to open findings of one execution when given its id', async () => {
    findMany.mockResolvedValue([]);
    await markHumanActedOnFindings({
      runId: 'run-row',
      temporalRunId: 'exec-1',
      threads: [{ path: 'src/a.ts' }],
    });
    const where = findMany.mock.calls.at(-1)?.[0].where;
    expect(where.temporalRunId).toBe('exec-1');
    expect(where.OR).toEqual([{ ruling: null }, { ruling: 'not_fixed' }]);
    await markHumanActedOnFindings({
      runId: 'run-row',
      temporalRunId: null,
      threads: [{ path: 'src/a.ts' }],
    });
    expect(findMany.mock.calls.at(-1)?.[0].where).not.toHaveProperty('temporalRunId');
  });

  it('does nothing without threads and never throws', async () => {
    await markHumanActedOnFindings({ runId: 'run-row', threads: [] });
    expect(findMany).not.toHaveBeenCalled();
    findMany.mockRejectedValueOnce(new Error('db down'));
    await expect(
      markHumanActedOnFindings({ runId: 'run-row', threads: [{ path: 'a' }] })
    ).resolves.toBeUndefined();
  });
});
