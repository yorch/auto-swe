import { evalCorpusHash } from '@auto-swe/shared';
import { prisma } from '@auto-swe/shared/db';
import { ApplicationFailure } from '@temporalio/activity';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mocks for the runCaseDefault path — its collaborators are the Docker + LLM
// boundary. The runEvalHarness tests below inject their own deps and never
// exercise these, so mocking them here is inert for those tests.
const generate = vi.fn(async () => ({}));
const execCapture = vi.fn(async () => ({ exitCode: 1, stderr: 'fail', stdout: '' }));
const destroy = vi.fn(async () => {});

vi.mock('./workspace.js', () => ({
  createWorkspace: vi.fn(async () => ({ destroy, execCapture })),
}));
const closeMcp = vi.fn(async () => {});
const buildImplementerForActivity = vi.fn(async (..._args: unknown[]) => ({
  agent: { generate },
  closeMcp,
  maxSteps: 64,
  promptSuffix: '',
  skills: [],
  toolKeys: null,
}));
vi.mock('../agents/implementer.js', () => ({
  buildImplementerForActivity: (...args: unknown[]) => buildImplementerForActivity(...args),
}));
const resolveAgent = vi.fn(async (..._args: unknown[]) => ({
  model: { apiBase: undefined, apiKey: 'k', spec: 'anthropic/x', systemPrompt: undefined },
  skills: [],
  toolKeys: null,
}));
vi.mock('../lib/config/agentResolver.js', () => ({
  resolveAgent: (...args: unknown[]) => resolveAgent(...args),
}));
// The real resolver, unless a test makes it disobey a pin (`runtimeChoice.forced`).
const runtimeChoice: { forced?: { runtime: string; source: string } } = {};
vi.mock('../lib/config/agentRuntime.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/config/agentRuntime.js')>();
  return {
    ...actual,
    resolveAgentRuntime: (...args: Parameters<typeof actual.resolveAgentRuntime>) =>
      runtimeChoice.forced
        ? Promise.resolve(runtimeChoice.forced)
        : actual.resolveAgentRuntime(...args),
  };
});
// The approved-profile lookup reads the Agent row; these tests bind no profile.
vi.mock('../lib/config/harnessProfile.js', () => ({
  resolveProfileForRuntime: vi.fn(async () => undefined),
}));
const persistActivityTrace = vi.fn(async () => {});
vi.mock('../lib/activityContext.js', () => ({
  currentWorkflowId: vi.fn(() => 'eval-wf-1'),
  persistActivityTrace: (...args: unknown[]) => persistActivityTrace(...(args as [])),
  withEvalRunTraces: (evalRunId: string, fn: () => Promise<unknown>) => {
    tracedEvalRunIds.push(evalRunId);
    return fn();
  },
}));
const tracedEvalRunIds: string[] = [];
const assertBudgetAvailable = vi.fn(async () => {});
const recordLlmUsage = vi.fn(async () => ({
  costUsd: 0.01,
  inputTokens: 10,
  modelSpec: 'anthropic/x',
  outputTokens: 5,
}));
vi.mock('../lib/costTracking.js', () => ({
  assertBudgetAvailable: (...args: unknown[]) => assertBudgetAvailable(...(args as [])),
  recordLlmUsage: (...args: unknown[]) => recordLlmUsage(...(args as [])),
}));
vi.mock('../lib/llmOutputScan.js', () => ({ recordSuspiciousLlmOutput: vi.fn(async () => {}) }));
const evalRunUpdateMany = vi.fn();
const evalCaseFindMany = vi.fn(async () => [] as unknown[]);
const evalDatasetFindUnique = vi.fn(async () => null as unknown);
vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    $queryRaw: vi.fn(async () => []),
    evalCase: { findMany: (...a: unknown[]) => evalCaseFindMany(...(a as [])) },
    evalDataset: { findUnique: (...a: unknown[]) => evalDatasetFindUnique(...(a as [])) },
    evalRun: {
      findUniqueOrThrow: vi.fn(async () => ({
        baselineMemoryMode: 'OFF',
        candidateMemoryMode: 'OFF',
        corpusHash: null,
        datasetId: 'd1',
      })),
      updateMany: (...a: unknown[]) => evalRunUpdateMany(...(a as [])),
    },
  },
}));
vi.mock('../lib/evalCapture.js', () => ({ recordEvalResult: vi.fn(async () => {}) }));
const startDatasetScreen = vi.fn(async (_datasetId: string) => {});
vi.mock('../lib/evalScreenStart.js', () => ({
  startDatasetScreen: (datasetId: string) => startDatasetScreen(datasetId),
}));
const recordRunFinalized = vi.fn();
vi.mock('../lib/metrics.js', () => ({
  recordRunFinalized: (...a: unknown[]) => recordRunFinalized(...(a as [])),
}));
vi.mock('@auto-swe/shared/lib/systemConfig', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@auto-swe/shared/lib/systemConfig')>()),
  resolveWorkflowDefaults: vi.fn(async () => ({
    lessonRetrievalLimit: 5,
    lessonRetrievalThreshold: 0.7,
    maxEvalIterations: 3,
  })),
}));
vi.mock('../lib/embeddings.js', () => ({
  generateEmbeddingWithSpec: vi.fn(async () => ({ embedding: [1, 0], spec: 'test' })),
}));
vi.mock('@auto-swe/shared/lib/skillScanner', () => ({
  scanSkillContent: vi.fn(async () => ({ incomplete: false, safe: true, warnings: [] })),
}));
// The harness resolves the implementer's tool-output budget the same way it
// resolves the model; without this the registry resolver reaches for Prisma.
const resolveSetting = vi.fn(async (..._args: unknown[]) => 'mastra');
vi.mock('@auto-swe/shared/config', () => ({
  resolveSetting: (...args: unknown[]) => resolveSetting(...args),
  resolveSettings: vi.fn(async () => ({
    'workspace.agentMaxSteps': 64,
    'workspace.maxToolOutputChars': 20_000,
  })),
}));

import { resolveWorkflowDefaults } from '@auto-swe/shared/lib/systemConfig';
import {
  _defaults,
  attributeEvalRun,
  type EvalCaseRow,
  type HarnessCaseRow,
  type HarnessDeps,
  runCaseDefault,
  runEvalHarness,
  runEvalHarnessActivity,
} from './evalHarness.js';

const cases: HarnessCaseRow[] = [
  {
    baselineSha: 's1',
    flakeRuns: 3,
    flakeScreened: true,
    goldenTest: 'yarn test',
    id: 'c1',
    input: { description: 'x' },
    repoUrl: 'r1',
    tags: ['repo:a'],
  },
  {
    baselineSha: 's2',
    flakeRuns: 3,
    flakeScreened: true,
    goldenTest: 'yarn test',
    id: 'c2',
    input: { description: 'x' },
    repoUrl: 'r2',
    tags: ['repo:a'],
  },
  {
    baselineSha: 's3',
    flakeRuns: 3,
    flakeScreened: true,
    goldenTest: 'yarn test',
    id: 'c3',
    input: { description: 'x' },
    repoUrl: 'r3',
    tags: ['repo:b'],
  },
];

function deps(over: Partial<HarnessDeps> = {}): HarnessDeps & {
  records: unknown[];
  finals: { status: string; summary: unknown }[];
} {
  const records: unknown[] = [];
  const finals: { status: string; summary: unknown }[] = [];
  return {
    finalize: async (_id, status, summary) => {
      finals.push({ status, summary });
    },
    finals,
    loadCases: async () => cases,
    record: (async (r: unknown) => {
      records.push(r);
    }) as HarnessDeps['record'],
    records,
    runCase: async () => ({ runtime: 'mastra', score: 1 }),
    ...over,
  };
}

const outcome = (score: 0 | 1, runtime: 'mastra' | 'claude-code' = 'mastra') => ({
  runtime,
  score,
});

const input = {
  baselineRef: 'main',
  candidateRef: 'cand',
  datasetId: 'd1',
  evalRunId: 'run-1',
};

describe('defaultFinalize', () => {
  beforeEach(() => {
    evalRunUpdateMany.mockReset();
    recordRunFinalized.mockReset();
  });

  it('finalizes only a run that has not ended, and counts the verdict once', async () => {
    evalRunUpdateMany.mockResolvedValue({ count: 1 });

    await _defaults.defaultFinalize('run-1', 'REGRESSION', { overall: 1 });

    expect(evalRunUpdateMany).toHaveBeenCalledWith({
      data: { endedAt: expect.any(Date), status: 'REGRESSION', summary: { overall: 1 } },
      where: { endedAt: null, id: 'run-1' },
    });
    expect(recordRunFinalized).toHaveBeenCalledExactlyOnceWith('REGRESSION', 'eval');
  });

  it('counts nothing when the run had already ended or the write failed', async () => {
    evalRunUpdateMany.mockResolvedValueOnce({ count: 0 });
    await _defaults.defaultFinalize('run-1', 'FAILED', {});
    evalRunUpdateMany.mockRejectedValueOnce(new Error('db down'));
    await _defaults.defaultFinalize('run-1', 'FAILED', {});

    expect(recordRunFinalized).not.toHaveBeenCalled();
  });
});

describe('runEvalHarness', () => {
  it('passes independent modes even for identical refs and records exposure counts', async () => {
    const d = deps({
      runCase: vi.fn(async (_c, _ref, _runtime, mode) => ({
        ...outcome(1),
        lessonExposureCount: mode === 'SHADOW' ? 1 : 0,
      })),
    });
    await runEvalHarness(
      {
        ...input,
        baselineMemoryMode: 'SHADOW',
        baselineRef: 'same',
        candidateMemoryMode: 'OFF',
        candidateRef: 'same',
        corpusHash: 'hash',
      },
      d
    );
    expect(
      vi
        .mocked(d.runCase)
        .mock.calls.slice(0, 2)
        .map((args) => args[3])
    ).toEqual(['SHADOW', 'OFF']);
    expect(d.finals[0].summary).toMatchObject({
      memory: {
        baselineMode: 'SHADOW',
        candidateMode: 'OFF',
        corpusHash: 'hash',
        exposureCounts: { baseline: 3, candidate: 0 },
      },
    });
  });
  it('records one gate row per case (candidate arm) and finalizes', async () => {
    const d = deps();
    await runEvalHarness(input, d);
    expect(d.records).toHaveLength(3);
    expect(d.finals).toHaveLength(1);
    expect(d.finals[0].status).toBe('SUCCESS');
  });

  it('scores only flake-screened cases and reports the rest', async () => {
    const d = deps({
      loadCases: async () => [
        cases[0],
        { ...cases[1], flakeRuns: 0, flakeScreened: false },
        { ...cases[2], flakeRuns: 3, flakeScreened: false },
      ],
      runCase: vi.fn(async () => outcome(1)) as HarnessDeps['runCase'],
    });
    const verdict = await runEvalHarness(input, d);
    expect(vi.mocked(d.runCase).mock.calls.map(([c]) => c.id)).toEqual(['c1', 'c1']);
    expect(verdict.overall.n).toBe(1);
    expect(d.records).toHaveLength(1);
    expect(d.finals[0].summary).toMatchObject({
      unscreened: {
        neverScreened: 1,
        neverScreenedCaseIds: ['c2'],
        screenFailed: 1,
        screenFailedCaseIds: ['c3'],
      },
    });
  });

  it('starts the dataset screen when it finds never-screened cases', async () => {
    const startScreen = vi.fn(async () => {});
    const d = deps({
      loadCases: async () => [cases[0], { ...cases[1], flakeRuns: 0, flakeScreened: false }],
      startScreen,
    });
    await runEvalHarness(input, d);
    expect(startScreen).toHaveBeenCalledExactlyOnceWith('d1');
  });

  it('finishes INCONCLUSIVE, scoring nothing, when no case is screened yet', async () => {
    const runCase = vi.fn(async () => outcome(1)) as HarnessDeps['runCase'];
    const d = deps({
      loadCases: async () => [
        { ...cases[0], flakeRuns: 0, flakeScreened: false },
        { ...cases[1], flakeRuns: 0, flakeScreened: false },
        { ...cases[2], flakeRuns: 3, flakeScreened: false },
      ],
      runCase,
    });
    await runEvalHarness(input, d);
    expect(runCase).not.toHaveBeenCalled();
    expect(d.records).toHaveLength(0);
    expect(d.finals).toHaveLength(1);
    expect(d.finals[0].status).toBe('INCONCLUSIVE');
    expect(d.finals[0].summary).toMatchObject({
      inconclusive: { awaitingScreen: 2, reason: 'unscreened', screenFailed: 1 },
      summary: expect.stringContaining('2 await screening'),
      unscreened: { neverScreened: 2, screenFailed: 1 },
    });
  });

  it('starts no screen when every unscored case already failed its screen', async () => {
    const startScreen = vi.fn(async () => {});
    const d = deps({
      loadCases: async () => [cases[0], { ...cases[1], flakeRuns: 3, flakeScreened: false }],
      startScreen,
    });
    await runEvalHarness(input, d);
    expect(startScreen).not.toHaveBeenCalled();
  });

  it('still scores the run when the screen cannot start', async () => {
    const d = deps({
      loadCases: async () => [cases[0], { ...cases[1], flakeRuns: 0, flakeScreened: false }],
      startScreen: vi.fn(async () => {
        throw new Error('temporal unreachable');
      }),
    });
    await runEvalHarness(input, d);
    expect(d.records).toHaveLength(1);
    expect(d.finals[0].status).toBe('SUCCESS');
  });

  it('reports no unscreened cases when every case is screened', async () => {
    const d = deps();
    await runEvalHarness(input, d);
    expect(d.finals[0].summary).toMatchObject({
      unscreened: {
        neverScreened: 0,
        neverScreenedCaseIds: [],
        screenFailed: 0,
        screenFailedCaseIds: [],
      },
    });
  });

  it('marks REGRESSION when the candidate is consistently worse', async () => {
    // baseline passes everything, candidate fails everything
    const d = deps({
      runCase: vi.fn(async (_c, ref) => outcome(ref === 'main' ? 1 : 0)) as HarnessDeps['runCase'],
    });
    const verdict = await runEvalHarness(input, d);
    expect(verdict.regression).toBe(true);
    expect(d.finals[0].status).toBe('REGRESSION');
  });

  it('does not flag REGRESSION when arms are equal', async () => {
    const d = deps({ runCase: async () => outcome(1) });
    const verdict = await runEvalHarness(input, d);
    expect(verdict.regression).toBe(false);
    expect(verdict.overall.delta).toBe(0);
  });

  it('persists the candidate floor outcome (value 0 on failure)', async () => {
    const d = deps({
      runCase: async (_c, ref) => outcome(ref === 'cand' ? 0 : 1),
    });
    await runEvalHarness(input, d);
    expect((d.records[0] as { value: number }).value).toBe(0);
    expect((d.records[0] as { passed: boolean }).passed).toBe(false);
  });

  const budgetStop = () =>
    ApplicationFailure.nonRetryable('Runless workflow budget exceeded', 'BUDGET_EXCEEDED');

  it('finishes over the completed cases, marked partial, when the budget stops it part-way', async () => {
    const d = deps({
      // c1 completes; the candidate arm of c2 runs out of budget.
      runCase: vi.fn(async (c: EvalCaseRow, ref: string) => {
        if (c.id !== 'c1' && ref === 'cand') {
          throw budgetStop();
        }
        return outcome(1);
      }) as HarnessDeps['runCase'],
    });

    const verdict = await runEvalHarness(input, d);

    expect(verdict.overall.n).toBe(1);
    expect(d.records).toHaveLength(1);
    expect(d.finals).toHaveLength(1);
    expect(d.finals[0].status).toBe('SUCCESS');
    expect(d.finals[0].summary).toMatchObject({
      overall: { n: 1 },
      partial: {
        completedCases: 1,
        error: 'Runless workflow budget exceeded',
        notRunCaseIds: ['c2', 'c3'],
        reason: 'budget',
        totalCases: 3,
      },
    });
    // Stops at the breach: nothing runs after c2.
    expect(vi.mocked(d.runCase).mock.calls.map(([c]) => c.id)).toEqual(['c1', 'c1', 'c2', 'c2']);
  });

  it('marks the partial org_budget when the organization cap, not the runless cap, stopped it', async () => {
    const d = deps({
      runCase: vi.fn(async (c: EvalCaseRow, ref: string) => {
        if (c.id !== 'c1' && ref === 'cand') {
          throw ApplicationFailure.nonRetryable(
            'Organization monthly budget exhausted',
            'BUDGET_EXCEEDED',
            {
              cap: 'organization',
            }
          );
        }
        return outcome(1);
      }) as HarnessDeps['runCase'],
    });
    await runEvalHarness(input, d);
    expect(d.finals[0].summary).toMatchObject({
      partial: { completedCases: 1, reason: 'org_budget' },
    });
  });

  it("marks the partial team_budget when the dataset's team cap stopped it", async () => {
    const d = deps({
      runCase: vi.fn(async (c: EvalCaseRow, ref: string) => {
        if (c.id !== 'c1' && ref === 'cand') {
          throw ApplicationFailure.nonRetryable(
            "The team's monthly budget is already exhausted before agent.implementer",
            'BUDGET_EXCEEDED',
            { cap: 'team', teamId: 'team-ds' }
          );
        }
        return outcome(1);
      }) as HarnessDeps['runCase'],
    });
    await runEvalHarness(input, d);
    expect(d.finals[0].summary).toMatchObject({
      partial: { completedCases: 1, reason: 'team_budget' },
    });
  });

  it('fails when the budget stops it before any case completed', async () => {
    const d = deps({
      runCase: async () => {
        throw budgetStop();
      },
    });
    await expect(runEvalHarness(input, d)).rejects.toMatchObject({ type: 'BUDGET_EXCEEDED' });
    expect(d.finals).toHaveLength(0);
  });

  it('still fails on an infrastructure error, even beside a budget stop', async () => {
    const d = deps({
      runCase: vi.fn(async (c: EvalCaseRow, ref: string) => {
        if (c.id === 'c2') {
          throw ref === 'cand' ? budgetStop() : new Error('docker down');
        }
        return outcome(1);
      }) as HarnessDeps['runCase'],
    });
    await expect(runEvalHarness(input, d)).rejects.toThrow('docker down');
    expect(d.finals).toHaveLength(0);
  });

  it('runs each side on its runtime override and records the runtime each arm used', async () => {
    const d = deps({
      runCase: vi.fn(async (_c: EvalCaseRow, _ref: string, runtime?: string) =>
        outcome(1, runtime === 'claude-code' ? 'claude-code' : 'mastra')
      ) as HarnessDeps['runCase'],
    });
    await runEvalHarness(
      { ...input, baselineRuntime: 'mastra', candidateRuntime: 'claude-code' },
      d
    );

    const calls = vi.mocked(d.runCase).mock.calls;
    expect(calls.slice(0, 2).map(([, ref, runtime]) => [ref, runtime])).toEqual([
      ['main', 'mastra'],
      ['cand', 'claude-code'],
    ]);
    expect(d.records[0]).toMatchObject({
      metadata: { baselineRuntime: 'mastra', tags: ['repo:a'] },
      runtime: 'claude-code',
    });
    expect(d.finals[0].summary).toMatchObject({
      runtimes: { baseline: ['mastra'], candidate: ['claude-code'] },
    });
  });

  it('passes no override when the run names none, and still records what ran', async () => {
    const d = deps({
      runCase: vi.fn(async () => outcome(1, 'claude-code')) as HarnessDeps['runCase'],
    });
    await runEvalHarness({ ...input, baselineRuntime: null }, d);
    for (const [, , runtime] of vi.mocked(d.runCase).mock.calls) {
      expect(runtime).toBeUndefined();
    }
    expect(d.records[0]).toMatchObject({ runtime: 'claude-code' });
    expect(d.finals[0].summary).toMatchObject({
      runtimes: { baseline: ['claude-code'], candidate: ['claude-code'] },
    });
  });

  it('carries no partial marker on a run that completed every case', async () => {
    const d = deps();
    await runEvalHarness(input, d);
    expect(d.finals[0].summary).not.toHaveProperty('partial');
  });
});

describe('runCaseDefault iteration cap', () => {
  it.each(['ON', 'SHADOW', 'OFF'] as const)(
    '%s wires only the intended prompt and tools into the real runner',
    async (mode) => {
      buildImplementerForActivity.mockClear();
      generate.mockClear();
      const corpus = [
        {
          content: 'Use transactions.',
          embedding: [1, 0],
          embeddingModel: 'test',
          failureType: 'TEST',
          id: '11111111-1111-4111-8111-111111111111',
        },
      ];
      await runCaseDefault(cases[0], 'implementer', undefined, undefined, { corpus, mode });
      const tools = buildImplementerForActivity.mock.calls[0][6] as { name: string }[] | undefined;
      expect(tools?.map((t) => t.name) ?? []).toEqual(
        mode === 'ON' ? ['searchLessons', 'explainLesson'] : []
      );
      expect(JSON.stringify(generate.mock.calls)).toContain(
        mode === 'ON' ? 'Use transactions.' : 'description'
      );
      if (mode !== 'ON') {
        expect(JSON.stringify(generate.mock.calls)).not.toContain('Use transactions.');
      }
    }
  );
  it('fails an activity clearly before cases execute when the pinned corpus hash changes', async () => {
    evalRunUpdateMany.mockResolvedValue({ count: 1 });
    vi.mocked(prisma.evalRun.findUniqueOrThrow).mockResolvedValueOnce({
      baselineMemoryMode: 'OFF',
      candidateMemoryMode: 'ON',
      corpusHash: evalCorpusHash([{ content: 'old' }]),
      datasetId: 'd1',
    } as never);
    await expect(runEvalHarnessActivity(input)).rejects.toThrow('changed since launch');
    expect(evalRunUpdateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FAILED',
          summary: { error: expect.stringContaining('changed since launch') },
        }),
      })
    );
  });
  beforeEach(() => {
    generate.mockClear();
    execCapture.mockClear();
    execCapture.mockResolvedValue({ exitCode: 1, stderr: 'fail', stdout: '' });
    persistActivityTrace.mockClear();
    assertBudgetAvailable.mockClear();
    recordLlmUsage.mockClear();
  });

  it("reads setup secrets from the dataset's linked repository", async () => {
    vi.mocked(resolveWorkflowDefaults).mockResolvedValueOnce({ maxEvalIterations: 1 } as never);
    const { createWorkspace } = await import('./workspace.js');
    vi.mocked(createWorkspace).mockClear();
    await runCaseDefault({ ...cases[0], setupSecretsConnectionId: 'repo-1' }, 'implementer');
    await runCaseDefault(cases[0], 'implementer');
    const setups = vi
      .mocked(createWorkspace)
      .mock.calls.map((call) => (call[6] as { repoSetup?: unknown }).repoSetup);
    expect(setups).toEqual([
      { allowTeamSecrets: false, connectionId: 'repo-1', field: null },
      { allowTeamSecrets: false, connectionId: null, field: null },
    ]);
  });

  it('traces and bills every implementer call and persists the trace', async () => {
    generate.mockResolvedValue({ text: 'done', usage: { inputTokens: 10, outputTokens: 5 } });
    vi.mocked(resolveWorkflowDefaults).mockResolvedValueOnce({ maxEvalIterations: 2 } as never);

    await runCaseDefault(cases[0], 'implementer@3');

    expect(assertBudgetAvailable).toHaveBeenCalledTimes(2);
    expect(recordLlmUsage).toHaveBeenCalledTimes(2);
    expect(recordLlmUsage).toHaveBeenCalledWith(
      'eval-wf-1',
      'implementer',
      { inputTokens: 10, outputTokens: 5 },
      'llm.eval.implementer.iteration_0',
      'anthropic/x'
    );
    expect(persistActivityTrace).toHaveBeenCalledWith(expect.anything(), 'implementer');
  });

  it('passes the resolved step budget to every generate call', async () => {
    generate.mockResolvedValue({ text: 'done', usage: { inputTokens: 10, outputTokens: 5 } });
    vi.mocked(resolveWorkflowDefaults).mockResolvedValueOnce({ maxEvalIterations: 1 } as never);

    await runCaseDefault(cases[0], 'implementer');

    expect((generate.mock.calls[0] as unknown[])[1]).toMatchObject({ maxSteps: 64 });
  });

  it('builds the implementer once per case, in the dataset’s tenant, as production does', async () => {
    vi.mocked(resolveWorkflowDefaults).mockResolvedValueOnce({ maxEvalIterations: 2 } as never);
    buildImplementerForActivity.mockClear();
    closeMcp.mockClear();
    resolveSetting.mockClear();

    await runCaseDefault(cases[0], 'ciFixer@4', { orgId: 'org-1', teamId: 'team-1' });

    const ctx = { agentVersions: { ciFixer: 4 }, orgId: 'org-1', teamId: 'team-1' };
    // The runtime choice reads the dataset's TEAM/ORGANIZATION overrides, not GLOBAL only.
    expect(resolveSetting).toHaveBeenCalledWith('workspace.implementerRuntime', ctx);
    // The production builder: persona tool narrowing, MCP headers and private-network
    // opt-in all come with it. Built once, not per iteration.
    expect(buildImplementerForActivity).toHaveBeenCalledTimes(1);
    expect(buildImplementerForActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      ctx,
      'ciFixer',
      undefined,
      expect.anything(),
      // No eval lesson tools in this case, and no context file in this workspace.
      undefined,
      null
    );
    expect(resolveAgent).toHaveBeenCalledWith('ciFixer', ctx);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(closeMcp).toHaveBeenCalledTimes(1);
  });

  it('resolves at GLOBAL scope (plus the version pin) when the dataset has no tenant', async () => {
    vi.mocked(resolveWorkflowDefaults).mockResolvedValueOnce({ maxEvalIterations: 1 } as never);
    resolveSetting.mockClear();
    await runCaseDefault(cases[0], 'implementer@2');
    expect(resolveSetting).toHaveBeenCalledWith('workspace.implementerRuntime', {
      agentVersions: { implementer: 2 },
    });
  });

  it('applies a runtime override as pins, not around the resolution', async () => {
    vi.mocked(resolveWorkflowDefaults).mockResolvedValueOnce({ maxEvalIterations: 1 } as never);
    resolveSetting.mockClear();
    buildImplementerForActivity.mockClear();
    const result = await runCaseDefault(cases[0], 'implementer@2', { teamId: 'team-1' }, 'mastra');
    expect(result.runtime).toBe('mastra');
    // The per-agent pin decides; the setting pin rides along for anything that reads it.
    expect(buildImplementerForActivity.mock.calls[0]?.[2]).toEqual({
      agentRuntimes: { implementer: 'mastra' },
      agentVersions: { implementer: 2 },
      pinnedSettings: { 'workspace.implementerRuntime': 'mastra' },
      teamId: 'team-1',
    });
    expect(resolveSetting).not.toHaveBeenCalledWith(
      'workspace.implementerRuntime',
      expect.anything()
    );
  });

  it('runs an override over the Agent’s own runtime, so a side can still be compared', async () => {
    vi.mocked(resolveWorkflowDefaults).mockResolvedValueOnce({ maxEvalIterations: 1 } as never);
    resolveAgent.mockResolvedValue({
      model: { apiBase: undefined, apiKey: 'k', spec: 'anthropic/x', systemPrompt: undefined },
      runtime: 'claude-code',
      skills: [],
      toolKeys: null,
    } as never);
    try {
      const result = await runCaseDefault(cases[0], 'implementer', {}, 'mastra');
      expect(result.runtime).toBe('mastra');
    } finally {
      resolveAgent.mockResolvedValue({
        model: { apiBase: undefined, apiKey: 'k', spec: 'anthropic/x', systemPrompt: undefined },
        skills: [],
        toolKeys: null,
      });
    }
  });

  it('refuses to score an arm whose override the runner did not honour', async () => {
    vi.mocked(resolveWorkflowDefaults).mockResolvedValueOnce({ maxEvalIterations: 1 } as never);
    generate.mockClear();
    // A resolver that ignored the pin.
    runtimeChoice.forced = { runtime: 'mastra', source: 'default' };
    try {
      await expect(
        runCaseDefault(cases[0], 'implementer', {}, 'claude-code')
      ).rejects.toMatchObject({ type: 'EVAL_RUNTIME_MISMATCH' });
    } finally {
      runtimeChoice.forced = undefined;
    }
    expect(generate).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalled();
  });

  it('persists the trace even when the agent throws', async () => {
    generate.mockRejectedValueOnce(new Error('LLM exploded'));
    await expect(runCaseDefault(cases[0], 'implementer')).rejects.toThrow('LLM exploded');
    expect(persistActivityTrace).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalled();
  });

  it('runs at most maxEvalIterations refine attempts before scoring 0', async () => {
    vi.mocked(resolveWorkflowDefaults).mockResolvedValueOnce({ maxEvalIterations: 2 } as never);

    const result = await runCaseDefault(cases[0], 'implementer');

    // Golden test never passes → loop is bounded by the resolved cap, not 3.
    expect(result).toEqual({ runtime: 'mastra', score: 0 });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(execCapture).toHaveBeenCalledTimes(2);
  });

  it('returns 1 as soon as the golden test passes, short-circuiting the cap', async () => {
    vi.mocked(resolveWorkflowDefaults).mockResolvedValueOnce({ maxEvalIterations: 3 } as never);
    execCapture.mockResolvedValueOnce({ exitCode: 0, stderr: '', stdout: 'ok' });

    const result = await runCaseDefault(cases[0], 'implementer');

    expect(result).toEqual({ runtime: 'mastra', score: 1 });
    expect(generate).toHaveBeenCalledTimes(1);
  });
});

describe('runEvalHarnessActivity', () => {
  it('runs every case in the dataset’s tenant', async () => {
    evalCaseFindMany.mockResolvedValueOnce([cases[0]]);
    evalDatasetFindUnique.mockResolvedValueOnce({ orgId: 'org-x', teamId: null });
    evalRunUpdateMany.mockResolvedValue({ count: 1 });
    vi.mocked(resolveWorkflowDefaults).mockResolvedValue({ maxEvalIterations: 1 } as never);
    resolveSetting.mockClear();

    await runEvalHarnessActivity({
      baselineRef: 'implementer@1',
      candidateRef: 'implementer@2',
      datasetId: 'd1',
      evalRunId: 'run-1',
    });

    const scopes = resolveSetting.mock.calls
      .filter((c) => c[0] === 'workspace.implementerRuntime')
      .map((c) => c[1]);
    expect(scopes).toHaveLength(2);
    for (const scope of scopes) {
      expect(scope).toMatchObject({ orgId: 'org-x' });
      expect(scope).not.toHaveProperty('teamId');
    }
  });

  it('starts the screen of a dataset whose cases were never screened', async () => {
    startDatasetScreen.mockClear();
    evalCaseFindMany.mockResolvedValueOnce([
      cases[0],
      { ...cases[1], flakeRuns: 0, flakeScreened: false },
    ]);
    evalDatasetFindUnique.mockResolvedValueOnce({ orgId: null, teamId: null });
    evalRunUpdateMany.mockResolvedValue({ count: 1 });
    vi.mocked(resolveWorkflowDefaults).mockResolvedValue({ maxEvalIterations: 1 } as never);

    await runEvalHarnessActivity({
      baselineRef: 'implementer@1',
      candidateRef: 'implementer@2',
      datasetId: 'd1',
      evalRunId: 'run-1',
    });

    expect(startDatasetScreen).toHaveBeenCalledExactlyOnceWith('d1');
  });

  it('pins only the side that names a runtime override', async () => {
    buildImplementerForActivity.mockClear();
    evalCaseFindMany.mockResolvedValueOnce([cases[0]]);
    evalDatasetFindUnique.mockResolvedValueOnce({ orgId: null, teamId: null });
    evalRunUpdateMany.mockResolvedValue({ count: 1 });
    vi.mocked(resolveWorkflowDefaults).mockResolvedValue({ maxEvalIterations: 1 } as never);
    resolveSetting.mockClear();

    await runEvalHarnessActivity({
      baselineRef: 'implementer@1',
      baselineRuntime: null,
      candidateRef: 'implementer@2',
      candidateRuntime: 'mastra',
      datasetId: 'd1',
      evalRunId: 'run-1',
    });

    // Only the candidate's ctx carries pins; the two sides may run in either order.
    const pins = buildImplementerForActivity.mock.calls.map((c) => {
      const ctx = c[2] as {
        agentRuntimes?: unknown;
        agentVersions?: unknown;
        pinnedSettings?: unknown;
      };
      return [ctx.agentVersions, ctx.agentRuntimes, ctx.pinnedSettings];
    });
    expect(pins).toHaveLength(2);
    expect(pins).toContainEqual([{ implementer: 1 }, undefined, undefined]);
    expect(pins).toContainEqual([
      { implementer: 2 },
      { implementer: 'mastra' },
      { 'workspace.implementerRuntime': 'mastra' },
    ]);
  });
});

describe('attributeEvalRun', () => {
  beforeEach(() => {
    evalRunUpdateMany.mockReset();
    evalDatasetFindUnique.mockReset();
  });

  it("gives the run its dataset's team", async () => {
    evalDatasetFindUnique.mockResolvedValueOnce({
      setupSecretsConnection: { teamId: 'team-repo' },
      teamId: 'team-ds',
    });
    await attributeEvalRun({ attributedTeamId: null, datasetId: 'd1', id: 'run-1' });
    expect(evalRunUpdateMany).toHaveBeenCalledExactlyOnceWith({
      data: { attributedTeamId: 'team-ds' },
      where: { attributedTeamId: null, id: 'run-1' },
    });
  });

  it("falls back to the team owning the dataset's setup-secrets repository", async () => {
    evalDatasetFindUnique.mockResolvedValueOnce({
      setupSecretsConnection: { teamId: 'team-repo' },
      teamId: null,
    });
    await attributeEvalRun({ attributedTeamId: null, datasetId: 'd1', id: 'run-1' });
    expect(evalRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { attributedTeamId: 'team-repo' } })
    );
  });

  it('leaves a run whose dataset names no team, or that is already attributed, alone', async () => {
    evalDatasetFindUnique.mockResolvedValueOnce({ setupSecretsConnection: null, teamId: null });
    await attributeEvalRun({ attributedTeamId: null, datasetId: 'd1', id: 'run-1' });
    await attributeEvalRun({ attributedTeamId: 'team-x', datasetId: 'd1', id: 'run-2' });
    expect(evalRunUpdateMany).not.toHaveBeenCalled();
  });

  it('never fails the run when the lookup fails', async () => {
    evalDatasetFindUnique.mockRejectedValueOnce(new Error('db down'));
    await expect(
      attributeEvalRun({ attributedTeamId: null, datasetId: 'd1', id: 'run-1' })
    ).resolves.toBeUndefined();
  });
});

describe('runEvalHarnessActivity trace tagging', () => {
  it('tags every trace the harness writes with its eval run', async () => {
    tracedEvalRunIds.length = 0;
    evalCaseFindMany.mockResolvedValueOnce([]);
    evalRunUpdateMany.mockResolvedValue({ count: 1 });
    await runEvalHarnessActivity({
      baselineRef: 'implementer@1',
      candidateRef: 'implementer@2',
      datasetId: 'd1',
      evalRunId: 'run-9',
    });
    expect(tracedEvalRunIds).toEqual(['run-9']);
  });
});
