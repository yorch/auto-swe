import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  findUnique: vi.fn(),
  runId: 'exec-1',
  updateMany: vi.fn(),
  warn: vi.fn(),
  workflowId: 'agent-wf' as string | undefined,
}));
vi.mock('@temporalio/activity', () => ({
  activityInfo: () => ({ workflowExecution: { runId: m.runId, workflowId: m.workflowId } }),
  asyncLocalStorage: { getStore: () => (m.workflowId ? {} : undefined) },
}));
vi.mock('../activityLog.js', () => ({ logWarn: m.warn }));
vi.mock('@auto-swe/shared/db', () => ({
  prisma: { workflowRun: { findUnique: m.findUnique, updateMany: m.updateMany } },
}));
vi.mock('@auto-swe/shared', () => ({ Prisma: { AnyNull: 'AnyNull', DbNull: 'DbNull' } }));

import {
  recordAgentResolution,
  resetRecordedAgentResolutions,
  resolutionsForExecution,
  resolutionsOf,
} from './agentResolutions.js';

/** An in-memory run row whose `updateMany` is a real compare-and-set on `agentResolutions`. */
function runRow(initial: unknown) {
  const row = { agentResolutions: initial, id: 'run-1' };
  m.findUnique.mockImplementation(async () => ({
    agentResolutions: row.agentResolutions === null ? null : structuredClone(row.agentResolutions),
    id: row.id,
  }));
  m.updateMany.mockImplementation(
    async (args: {
      data: { agentResolutions: Record<string, unknown> };
      where: { agentResolutions: { equals: unknown } };
    }) => {
      const expected = args.where.agentResolutions.equals;
      const matches =
        expected === 'AnyNull'
          ? row.agentResolutions === null
          : JSON.stringify(expected) === JSON.stringify(row.agentResolutions);
      if (!matches) {
        return { count: 0 };
      }
      row.agentResolutions = args.data.agentResolutions;
      return { count: 1 };
    }
  );
  return row;
}

const org = {
  id: '0b1c2d3e-0000-4000-8000-000000000001',
  scope: 'ORGANIZATION' as const,
  version: 2,
};
const global = { id: '0b1c2d3e-0000-4000-8000-000000000002', scope: 'GLOBAL' as const, version: 5 };
/** The column holding only the record of `exec-1`, the current execution. */
const mine = (entries: Record<string, unknown>) => ({
  executions: { 'exec-1': entries },
  order: ['exec-1'],
});

beforeEach(() => {
  vi.resetAllMocks();
  resetRecordedAgentResolutions();
  m.workflowId = 'agent-wf';
  m.runId = 'exec-1';
});

describe('recordAgentResolution', () => {
  it('records the first resolution of a key, and the first one wins', async () => {
    const row = runRow(null);
    await recordAgentResolution('contentWriter', org);
    resetRecordedAgentResolutions(); // as if another worker process resolved it next
    await recordAgentResolution('contentWriter', global);
    expect(row.agentResolutions).toEqual(mine({ contentWriter: org }));
    expect(m.updateMany).toHaveBeenCalledTimes(1);
  });

  it('keeps every key when several first uses race on one run', async () => {
    const row = runRow(null);
    await Promise.all([
      recordAgentResolution('contentWriter', org),
      recordAgentResolution('adversarialReviewer', global),
      recordAgentResolution('contentWriter', global),
    ]);
    expect(row.agentResolutions).toEqual(mine({ adversarialReviewer: global, contentWriter: org }));
  });

  it('converges on the concurrent first use when the CAS loses the race', async () => {
    const row = runRow(null);
    // Another activity records the same key between this one's read and its write.
    m.updateMany.mockImplementationOnce(async () => {
      row.agentResolutions = mine({ contentWriter: global });
      return { count: 0 };
    });
    await recordAgentResolution('contentWriter', org);
    expect(row.agentResolutions).toEqual(mine({ contentWriter: global }));
  });

  it('reads the row only once per run and key in a process', async () => {
    runRow(null);
    await recordAgentResolution('contentWriter', org);
    await recordAgentResolution('contentWriter', org);
    expect(m.findUnique).toHaveBeenCalledTimes(1);
  });

  it('records nothing outside an activity, or in a workflow with no run row', async () => {
    m.workflowId = undefined;
    await recordAgentResolution('contentWriter', org);
    expect(m.findUnique).not.toHaveBeenCalled();

    m.workflowId = 'eval-wf';
    m.findUnique.mockResolvedValue(null);
    await recordAgentResolution('contentWriter', org);
    expect(m.updateMany).not.toHaveBeenCalled();
    // Not memoized: a run row created later is still recorded on.
    const row = runRow(null);
    await recordAgentResolution('contentWriter', org);
    expect(row.agentResolutions).toEqual(mine({ contentWriter: org }));
  });

  it('starts its own record for a later execution and keeps the earlier one', async () => {
    const row = runRow({ __execution: 'exec-0', contentWriter: global, other: global });
    await recordAgentResolution('contentWriter', org);
    expect(row.agentResolutions).toEqual({
      executions: {
        'exec-0': { contentWriter: global, other: global },
        'exec-1': { contentWriter: org },
      },
      order: ['exec-0', 'exec-1'],
    });
    // The same execution keeps its first use.
    resetRecordedAgentResolutions();
    await recordAgentResolution('contentWriter', global);
    expect(row.agentResolutions).toMatchObject({
      executions: { 'exec-1': { contentWriter: org } },
    });
  });

  it('keeps the last eight executions and evicts the oldest', async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `old-${i}`);
    const row = runRow({
      executions: Object.fromEntries(ids.map((id) => [id, { contentWriter: global }])),
      order: ids,
    });
    await recordAgentResolution('contentWriter', org);
    const stored = row.agentResolutions as { executions: Record<string, unknown>; order: string[] };
    expect(stored.order).toEqual([...ids.slice(1), 'exec-1']);
    expect(Object.keys(stored.executions).sort()).toEqual([...ids.slice(1), 'exec-1'].sort());
    expect(resolutionsForExecution(stored, 'old-0')).toEqual({ mismatch: true, resolutions: {} });
    expect(resolutionsForExecution(stored, 'old-1').resolutions).toEqual({ contentWriter: global });
  });

  it('reads the old single-map format and rewrites it keyed', async () => {
    const row = runRow({ __execution: 'exec-1', contentWriter: org });
    await recordAgentResolution('other', global);
    expect(row.agentResolutions).toEqual(mine({ contentWriter: org, other: global }));
  });

  it('records every key when many first uses contend, one winner per round', async () => {
    const row = {
      agentResolutions: null as { executions?: Record<string, Record<string, unknown>> } | null,
      id: 'run-1',
    };
    const keys = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    // Each round, every contender reads the map as of the last commit, then all try to write;
    // only the first write of a round matches the map it read.
    const pendingReads: Array<() => void> = [];
    const pendingWrites: Array<() => void> = [];
    const live = new Set(keys);
    const flushWhenAll = (queue: Array<() => void>) => {
      if (queue.length >= live.size) {
        const run = queue.splice(0);
        for (const go of run) {
          go();
        }
      }
    };
    m.findUnique.mockImplementation(
      () =>
        new Promise((resolve) => {
          pendingReads.push(() =>
            resolve({ agentResolutions: structuredClone(row.agentResolutions), id: row.id })
          );
          flushWhenAll(pendingReads);
        })
    );
    m.updateMany.mockImplementation(
      (args: {
        data: { agentResolutions: Record<string, unknown> };
        where: { agentResolutions: { equals: unknown } };
      }) =>
        new Promise((resolve) => {
          pendingWrites.push(() => {
            const expected = args.where.agentResolutions.equals;
            const ok =
              expected === 'AnyNull'
                ? row.agentResolutions === null
                : JSON.stringify(expected) === JSON.stringify(row.agentResolutions);
            if (ok) {
              row.agentResolutions = args.data.agentResolutions;
            }
            resolve({ count: ok ? 1 : 0 });
          });
          flushWhenAll(pendingWrites);
        })
    );
    await Promise.all(
      keys.map(async (key) => {
        await recordAgentResolution(key, org);
        live.delete(key);
        flushWhenAll(pendingReads);
        flushWhenAll(pendingWrites);
      })
    );
    expect(Object.keys(row.agentResolutions?.executions?.['exec-1'] ?? {}).sort()).toEqual(keys);
    expect(m.warn).not.toHaveBeenCalled();
  });

  it('never throws: a failed write is logged and the run carries on', async () => {
    m.findUnique.mockRejectedValue(new Error('db down'));
    await expect(recordAgentResolution('contentWriter', org)).resolves.toBeUndefined();
    expect(m.warn).toHaveBeenCalledWith(
      expect.stringContaining('could not record'),
      expect.objectContaining({ agentKey: 'contentWriter', error: 'db down' })
    );
    // Not memoized: the next resolution tries again.
    runRow(null);
    await recordAgentResolution('contentWriter', org);
    expect(m.updateMany).toHaveBeenCalledTimes(1);
  });

  it('gives up after ten lost races without throwing', async () => {
    runRow(null);
    m.updateMany.mockResolvedValue({ count: 0 });
    await expect(recordAgentResolution('contentWriter', org)).resolves.toBeUndefined();
    expect(m.updateMany).toHaveBeenCalledTimes(10);
    expect(m.warn).toHaveBeenCalledWith(
      expect.stringContaining('kept changing'),
      expect.objectContaining({ agentKey: 'contentWriter' })
    );
  });
});

describe('resolutionsOf', () => {
  it('keeps only well-formed entries, and not the execution stamp', () => {
    expect(
      resolutionsOf({
        __execution: 'exec-1',
        a: org,
        b: { id: org.id, scope: 'GLOBAL', version: 0 },
        c: { id: org.id, scope: 'SOMEWHERE', version: 1 },
        d: 'nope',
        e: { scope: 'GLOBAL', version: 1 },
        notUuid: { id: 'org-row', scope: 'GLOBAL', version: 1 },
      })
    ).toEqual({ a: org });
    expect(resolutionsOf(null)).toEqual({});
    expect(resolutionsOf([org])).toEqual({});
  });

  it('reads a legacy flat map with an agent keyed `executions` as the flat map it is', () => {
    expect(
      resolutionsOf({ __execution: 'exec-1', contentWriter: global, executions: org })
    ).toEqual({ contentWriter: global, executions: org });
    // An `order` that is not an array of strings is not the keyed form either.
    expect(resolutionsOf({ executions: { a: { x: org } }, order: [1] })).toEqual({});
    expect(resolutionsForExecution({ executions: org }, null).resolutions).toEqual({
      executions: org,
    });
  });

  it('reads the keyed form: the most recent execution', () => {
    expect(
      resolutionsOf({
        executions: { a: { x: global }, b: { x: org } },
        order: ['a', 'b'],
      })
    ).toEqual({ x: org });
  });
});

describe('recordAgentResolution over a column of another shape', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRecordedAgentResolutions();
    m.workflowId = 'agent-wf';
    m.runId = 'exec-1';
  });

  it('overwrites a JSON array or scalar with the keyed form instead of giving up', async () => {
    for (const initial of [[org], 'nope', 7]) {
      resetRecordedAgentResolutions();
      const row = runRow(initial);
      await recordAgentResolution('contentWriter', org);
      expect(row.agentResolutions).toEqual({
        executions: { 'exec-1': { contentWriter: org } },
        order: ['exec-1'],
      });
    }
    expect(m.warn).not.toHaveBeenCalled();
  });

  it('matches a null read with a predicate that covers both a database NULL and a JSON null', async () => {
    runRow(null);
    await recordAgentResolution('contentWriter', org);
    expect(m.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { agentResolutions: { equals: 'AnyNull' } },
    });
  });
});

describe('resolutionsForExecution', () => {
  const record = { __execution: 'exec-1', contentWriter: org };

  it('uses the record of the execution the follow-up continues', () => {
    expect(resolutionsForExecution(record, 'exec-1')).toEqual({
      mismatch: false,
      resolutions: { contentWriter: org },
    });
  });

  it('reads each execution of the keyed form from its own record', () => {
    const keyed = {
      executions: { 'exec-1': { contentWriter: org }, 'exec-2': { contentWriter: global } },
      order: ['exec-1', 'exec-2'],
    };
    expect(resolutionsForExecution(keyed, 'exec-1').resolutions).toEqual({ contentWriter: org });
    expect(resolutionsForExecution(keyed, 'exec-2').resolutions).toEqual({
      contentWriter: global,
    });
    expect(resolutionsForExecution(keyed, 'exec-3')).toEqual({ mismatch: true, resolutions: {} });
    expect(resolutionsForExecution(keyed, null).resolutions).toEqual({ contentWriter: global });
  });

  it('drops a record of another execution, or one that names none, and says so', () => {
    expect(resolutionsForExecution(record, 'exec-2')).toEqual({ mismatch: true, resolutions: {} });
    expect(resolutionsForExecution({ contentWriter: org }, 'exec-1')).toEqual({
      mismatch: true,
      resolutions: {},
    });
  });

  it('reports no mismatch when there is nothing recorded to drop', () => {
    expect(resolutionsForExecution(null, 'exec-1')).toEqual({ mismatch: false, resolutions: {} });
    expect(resolutionsForExecution({ __execution: 'exec-2' }, 'exec-1')).toEqual({
      mismatch: false,
      resolutions: {},
    });
  });

  it('uses any record for a source that names no execution, as before', () => {
    for (const source of [undefined, null, '']) {
      expect(resolutionsForExecution(record, source)).toEqual({
        mismatch: false,
        resolutions: { contentWriter: org },
      });
    }
  });
});
