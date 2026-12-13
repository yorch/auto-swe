import { ApplicationFailure } from '@temporalio/activity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadRunKnowledgeBases } from '../lib/runKnowledgeBases.js';

vi.mock('../lib/runKnowledgeBases.js', () => ({
  loadRunKnowledgeBases: vi.fn(async () => ({ checkouts: [], snapshotIds: [] })),
}));

const m = vi.hoisted(() => ({
  agentWs: {
    containerId: 'agent-ws',
    destroy: vi.fn(async () => {}),
    exec: vi.fn(async () => 'base-sha\n'),
    execCapture: vi.fn(async () => ({
      exitCode: 0,
      stderr: '',
      stdout: 'diff --git a/x b/x\n+x\n',
    })),
    gitAuthed: vi.fn(async () => ''),
  },
  applyStored: vi.fn(async () => ''),
  /** What the MCP approval guard finds for the run (`orchestrationId: null` = not an orchestration). */
  approvalRows: [] as Array<Record<string, unknown>>,
  assertBudget: vi.fn(async (_label?: string) => {}),
  billed: { billingOrgId: 'org-9', billingTeamId: 'team-9' } as unknown,
  childConfirmed: true,
  claudeCodeRuntime: vi.fn(),
  closeRows: vi.fn(async (_args: unknown) => ({ count: 1 })),
  commit: vi.fn(),
  createPr: vi.fn(),
  gate: vi.fn(),
  harnessTurn: vi.fn(),
  importTree: vi.fn(async () => 10),
  ledger: { id: 'ledger-1', repoId: 'repo-1', temporalWorkflowId: 'agent-wf' } as unknown,
  mcpConnectionId: null as string | null,
  modelSpec: 'anthropic/x',
  persist: vi.fn(async (_tracer: unknown, _key: string) => {}),
  prCreate: vi.fn(async (_args: unknown) => ({})),
  previewConfig: null as unknown,
  profileFor: vi.fn(async (_args: unknown): Promise<unknown> => undefined),
  prUpdate: vi.fn(async (_args: unknown) => ({})),
  push: vi.fn(),
  recordUsage: vi.fn(),
  resolveAgentSpec: vi.fn(),
  resolvePrTitle: vi.fn(async (input: { legacyTitle?: string }) => input.legacyTitle ?? ''),
  run: {
    id: 'run-1',
    template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
    templateId: 'tpl-1',
  } as unknown,
  runAgent: vi.fn(),
  runLink: { orchestrationId: null } as { orchestrationId: string | null },
  runtime: null as string | null,
  /** `workspace.agentRunRuntime` per owning team (undefined team: the default). */
  runtimeSetting: {} as Record<string, string>,
  settings: {
    'workspace.agentRunAllowWorkflowChanges': false,
    'workspace.agentRunMaxConcurrentGlobal': 4,
    'workspace.agentRunMaxConcurrentPerTeam': 2,
    'workspace.agentRunMaxSteps': 50,
    'workspace.agentRunMaxWallClockSeconds': 1800,
    'workspace.maxToolOutputChars': 20000,
  } as Record<string, unknown>,
  slots: [] as Array<{ workflowId: string; teamId: string | null; launchedAt: Date }>,
  storedInput: vi.fn(),
  /** Per workflow id: `finished` or `down`; anything else is running. */
  temporal: {} as Record<string, 'finished' | 'down'>,
  toolKeys: null as string[] | null,
  trustedWs: {
    containerId: 'trusted-ws',
    destroy: vi.fn(async () => {}),
    gitAuthed: vi.fn(async () => ''),
  },
  waiting: vi.fn(async (_args: unknown) => [] as Array<{ run: { workflowId: string } }>),
}));

vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        orchestrationApproval: {
          create: async ({ data }: { data: Record<string, unknown> }) => {
            const row = { ...data, id: 'ap-1', outcome: null, status: 'PENDING' };
            m.approvalRows.push(row);
            return row;
          },
        },
        orchestrationMessage: { create: async () => ({}) },
      })
    ),
    activeWorkflow: { findFirst: vi.fn(async () => m.ledger), updateMany: m.closeRows },
    connection: {
      findUnique: vi.fn(async () => ({ previewConfig: m.previewConfig })),
      findUniqueOrThrow: vi.fn(async () => ({
        defaultBranch: 'main',
        executorImage: null,
        id: 'repo-1',
        installation: null,
      })),
    },
    orchestration: {
      findUnique: vi.fn(async () => ({
        connectionIds: ['conn-1'],
        launchedById: 'user-1',
        teamId: 'team-9',
      })),
    },
    orchestrationApproval: {
      findUnique: vi.fn(async () => m.approvalRows[0] ?? null),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    orchestrationChild: {
      findFirst: vi.fn(async () => (m.childConfirmed ? { id: 'child-1' } : null)),
    },
    orchestrationMessage: { create: vi.fn(async () => ({})) },
    pullRequest: { create: m.prCreate, update: m.prUpdate },
    runInput: { findUnique: vi.fn(async () => m.billed) },
    workflowHumanStep: { findMany: m.waiting },
    workflowRun: {
      findFirst: vi.fn(async () => ({
        id: 'run-1',
        templateId: 'template-1',
        templateVersion: 2,
      })),
      findUnique: vi.fn(async (args: { select: Record<string, unknown> }) =>
        'template' in args.select
          ? m.run
          : 'orchestrationId' in args.select
            ? m.runLink
            : { id: 'run-1', templateId: 'template-1', templateVersion: 2 }
      ),
    },
  },
}));
vi.mock('../lib/temporalClient.js', () => ({
  getTemporalClient: () => ({
    workflow: {
      getHandle: (id: string) => ({
        describe: async () => {
          if (m.temporal[id] === 'down') {
            throw new Error('temporal unreachable');
          }
          return { status: { name: m.temporal[id] === 'finished' ? 'TERMINATED' : 'RUNNING' } };
        },
      }),
    },
  }),
}));
vi.mock('@auto-swe/shared/config', () => ({
  // Like the real resolver: a run-pinned value wins over the live cascade.
  resolveSetting: vi.fn(
    async (key: string, ctx?: { teamId?: string; pinnedSettings?: Record<string, unknown> }) =>
      key === 'orchestration.approvalTimeoutSeconds'
        ? 600
        : ctx?.pinnedSettings && key in ctx.pinnedSettings
          ? ctx.pinnedSettings[key]
          : ctx?.teamId
            ? (m.runtimeSetting[ctx.teamId] ?? 'mastra')
            : 'mastra'
  ),
  resolveSettings: vi.fn(async () => m.settings),
}));
// The title policy is covered by prTitle.test.ts; here the resolver keeps the agent run's own title.
vi.mock('./prTitle.js', () => ({
  resolvePrTitle: m.resolvePrTitle,
}));
vi.mock('@auto-swe/shared/lib/agentRunAdmission', async (orig) => ({
  ...(await orig<typeof import('@auto-swe/shared/lib/agentRunAdmission')>()),
  loadAgentRunSlots: vi.fn(async () => m.slots),
}));
vi.mock('@auto-swe/shared/lib/systemConfig', () => ({
  resolveWorkflowDefaults: vi.fn(async () => ({ branchPrefix: 'auto' })),
}));
const egressPolicy = vi.hoisted(() => ({ value: 'open' as 'open' | 'restricted' | 'blocked' }));
vi.mock('../lib/egressWiring.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/egressWiring.js')>()),
  resolveRunEgressPolicy: vi.fn(async () => egressPolicy.value),
}));
vi.mock('../lib/activityContext.js', () => ({
  currentTemporalRunId: vi.fn(() => 'temporal-run-1'),
  currentWorkflowId: vi.fn(() => 'wf-1'),
  currentWorkflowRunId: vi.fn(async () => 'run-1'),
  persistActivityTrace: m.persist,
  startTraceFlushing: vi.fn(() => () => {}),
  traceWorkspacePreparation: vi.fn(async (_tracer, _key, prepare: () => Promise<unknown>) =>
    prepare()
  ),
}));
vi.mock('../lib/config/contextLookup.js', () => ({
  currentRequestContext: vi.fn(async () => ({
    agentVersions: { contentWriter: 3 },
    orgId: 'org-1',
    skillRevisions: { 'skill-1': 4 },
    teamId: 'team-1',
    workflowTemplateId: 'tpl-1',
  })),
}));
const { defaultResolveAgent } = vi.hoisted(() => ({
  defaultResolveAgent: async (key: string) => ({
    id: 'row-3',
    key,
    mcpConnectionId: m.mcpConnectionId,
    model: { apiBase: undefined, apiKey: 'k', spec: m.modelSpec, systemPrompt: null },
    runtime: m.runtime,
    skills: [],
    toolKeys: m.toolKeys,
    version: 3,
  }),
}));
vi.mock('../lib/config/harnessProfile.js', () => ({ resolveProfileForRuntime: m.profileFor }));
vi.mock('../lib/config/agentResolver.js', () => ({
  resolveAgent: vi.fn(defaultResolveAgent),
}));
vi.mock('../agents/claudeCode/runtime.js', () => ({ claudeCodeRuntime: m.claudeCodeRuntime }));
vi.mock('../lib/costTracking.js', () => ({
  assertBudgetAvailable: m.assertBudget,
  recordLlmUsage: m.recordUsage,
}));
vi.mock('../lib/storedAgentChange.js', () => ({ storedFixInput: m.storedInput }));
vi.mock('../lib/storedPatch.js', () => ({ applyStoredPatch: m.applyStored }));
vi.mock('../lib/llmOutputScan.js', () => ({ recordSuspiciousLlmOutput: vi.fn(async () => {}) }));
// The REAL resolveAgentSpec runs (it intersects the offered tools with the
// agent's toolKeys again), so the tool tests see what the agent is really given.
vi.mock('../lib/config/agentSpec.js', async (orig) => {
  const actual = await orig<typeof import('../lib/config/agentSpec.js')>();
  m.resolveAgentSpec.mockImplementation(actual.resolveAgentSpec);
  return { composeAgentPrompt: actual.composeAgentPrompt, resolveAgentSpec: m.resolveAgentSpec };
});
vi.mock('../lib/models.js', () => ({ resolveModel: vi.fn(() => 'model') }));
vi.mock('../lib/config/mcpConnection.js', () => ({ resolveAgentMcpUrl: vi.fn(async () => null) }));
const guards = vi.hoisted(() => ({
  launcherOf: vi.fn(async () => ({ kind: 'user', userId: 'user-1' })),
  mayPush: vi.fn(async (_args: { stage: string }) => {}),
  // The plan resolves the agent's connection once (through the mocked resolver); the loops bind
  // only what it returns.
  planMcp: vi.fn(
    async (args: {
      agentCtx: unknown;
      egressPolicy: string;
      key: string;
      tenant: unknown;
      tracer: unknown;
      withhold: boolean;
    }) => {
      const { resolveAgentMcpUrl } = await import('../lib/config/mcpConnection.js');
      const target = args.withhold
        ? null
        : await resolveAgentMcpUrl(args.key, args.agentCtx as never, {
            tenant: args.tenant as never,
            tracer: args.tracer as never,
          });
      return {
        egressPolicy: args.egressPolicy,
        egressRestrictedForMcp: false,
        mcp: target ? 'bound' : 'none',
        target,
      };
    }
  ),
}));
// The launcher's push permission and MCP reach are unit-tested in agentRunLauncherGuards.test.ts.
vi.mock('../lib/agentRunLauncherGuards.js', () => ({
  agentRunLauncherOf: guards.launcherOf,
  assertAgentRunMayPush: guards.mayPush,
  planAgentRunMcp: guards.planMcp,
}));
vi.mock('../agents/mcpTools.js', async (orig) => ({
  isMcpToolEnabled: (await orig<typeof import('../agents/mcpTools.js')>()).isMcpToolEnabled,
  loadMcpTools: vi.fn(),
}));
vi.mock('../agents/workspaceTools.js', () => ({
  buildWorkspaceTools: vi.fn(() => ({
    bash: 'B',
    listDirectory: 'L',
    readFile: 'R',
    writeFile: 'W',
  })),
}));
vi.mock('../lib/execUtils.js', () => ({
  throwIfActivityCancelled: vi.fn(),
  withHeartbeat: (_l: string, p: Promise<unknown>) => p,
}));
vi.mock('../lib/scm/index.js', () => ({
  getScmProvider: vi.fn(() => ({
    cloneCredentials: async () => ({ authedCloneUrl: 'https://x-access-token:T@h/o/r.git' }),
    createOrUpdatePullRequest: m.createPr,
    fetchFileContent: async () => null,
    resolveRef: async () => 'base-sha',
  })),
  toRepoRef: vi.fn(() => ({ organizationName: 'o', repoName: 'r' })),
}));
vi.mock('./workspace.js', () => ({
  createWorkspace: vi.fn(),
  shellQuote: (s: string) => `'${s}'`,
}));
vi.mock('./runAgent.js', () => ({ runAgent: m.runAgent }));
const { assertPricedMock } = vi.hoisted(() => ({ assertPricedMock: vi.fn(async () => {}) }));
vi.mock('../lib/usdCapGuard.js', () => ({ assertModelPricedForUsdCap: assertPricedMock }));
vi.mock('./agentRunFinalize.js', () => ({
  commitTrustedTree: m.commit,
  gateTrustedCommit: m.gate,
  importAgentTree: m.importTree,
  pushGatedCommit: m.push,
}));

vi.mock('../lib/pauseSnapshot.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/pauseSnapshot.js')>()),
  restoreWorkingTree: vi.fn(async () => {}),
  snapshotWorkingTree: vi.fn(async () => ({
    snapshot: {
      artifactId: 'art-9',
      baseSha: 'a'.repeat(40),
      bytes: 321,
      sha256: 'c'.repeat(64),
    },
  })),
}));

import { prisma } from '@auto-swe/shared/db';
import { __resetReconcileCacheForTests } from '@auto-swe/shared/lib/agentRunAdmission';
import { loadMcpTools } from '../agents/mcpTools.js';
import { AgentTracer } from '../lib/agentTracer.js';
import { resolveAgent } from '../lib/config/agentResolver.js';
import { currentRequestContext } from '../lib/config/contextLookup.js';
import { resolveAgentMcpUrl } from '../lib/config/mcpConnection.js';
import { QUESTIONS, resumeInputFor } from '../lib/pauseResumeFixtures.js';
import { restoreWorkingTree, snapshotWorkingTree } from '../lib/pauseSnapshot.js';
import { DraftPullRequestUnsupportedError } from '../lib/scm/types.js';
import { runAgentTask, runAgentTaskCore } from './runAgentTask.js';
import { createWorkspace } from './workspace.js';

const request = (over: Record<string, unknown> = {}) =>
  ({
    description: 'fix the typo',
    externalTicketId: 'agent-0a1b2c3d111122223333444455556666',
    payload: { agentRef: 'contentWriter', deliver: 'none' },
    repoId: 'repo-1',
    requestPayload: '{}',
    ...over,
  }) as never;

const GATED = {
  baseSha: 'base-sha',
  codeSecurityFindings: [],
  diff: 'diff --git a/x b/x\n+x\n',
  filesChanged: [
    { language: 'ts', linesAdded: 1, linesRemoved: 0, operation: 'CREATE', path: 'x' },
  ],
  sha: 'f'.repeat(40),
  workspaceId: 'trusted-ws',
};

/** The activity events the run's tracer held when it was persisted. */
function traceEvents(): Array<{ error?: string; toolName: string }> {
  const tracer = m.persist.mock.calls[0]?.[0] as
    | { records: Array<{ error?: string; toolName: string }> }
    | undefined;
  return tracer ? tracer.records : [];
}

async function failureOf(p: Promise<unknown>): Promise<ApplicationFailure> {
  try {
    await p;
  } catch (e) {
    return e as ApplicationFailure;
  }
  throw new Error('expected a failure');
}

beforeEach(() => {
  __resetReconcileCacheForTests();
  vi.clearAllMocks();
  egressPolicy.value = 'open';
  m.run = {
    id: 'run-1',
    template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
    templateId: 'tpl-1',
  };
  m.runLink = { orchestrationId: null };
  m.approvalRows = [];
  m.ledger = { id: 'ledger-1', repoId: 'repo-1' };
  m.billed = { billingOrgId: 'org-9', billingTeamId: 'team-9' };
  m.childConfirmed = true;
  m.prCreate.mockResolvedValue({});
  m.slots = [{ launchedAt: new Date(1), teamId: 'team-1', workflowId: 'wf-1' }];
  m.temporal = {};
  m.waiting.mockResolvedValue([]);
  m.toolKeys = null;
  m.previewConfig = null;
  m.storedInput.mockResolvedValue({ baseSha: 'a'.repeat(40), diff: 'stored diff' });
  // A test may replace the implementation; clearAllMocks does not restore it.
  vi.mocked(resolveAgent).mockImplementation(defaultResolveAgent as never);
  m.runtime = null;
  m.runtimeSetting = {};
  m.mcpConnectionId = null;
  m.modelSpec = 'anthropic/x';
  m.claudeCodeRuntime.mockImplementation(() => ({ runTurn: m.harnessTurn }));
  m.profileFor.mockResolvedValue(undefined);
  m.harnessTurn.mockResolvedValue({
    steps: 6,
    text: 'harness done',
    toolCallCount: 3,
    usageByModel: [{ modelSpec: 'anthropic/x', usage: { inputTokens: 10, outputTokens: 5 } }],
  });
  m.recordUsage.mockResolvedValue({
    costUsd: 0.25,
    inputTokens: 10,
    modelSpec: 'anthropic/x',
    outputTokens: 5,
  });
  m.settings['workspace.agentRunMaxConcurrentGlobal'] = 4;
  m.settings['workspace.agentRunMaxConcurrentPerTeam'] = 2;
  m.settings['workspace.agentRunMaxSteps'] = 50;
  m.settings['workspace.agentRunMaxWallClockSeconds'] = 1800;
  vi.mocked(createWorkspace)
    .mockReset()
    .mockResolvedValueOnce(m.agentWs as never)
    .mockResolvedValueOnce(m.trustedWs as never);
  m.agentWs.exec.mockResolvedValue('base-sha\n');
  m.runAgent.mockResolvedValue({ costUsd: 0.5, stepCount: 4, text: 'done' });
  m.commit.mockResolvedValue({ empty: false, sha: GATED.sha });
  m.gate.mockResolvedValue(GATED);
  m.push.mockResolvedValue(undefined);
  m.createPr.mockResolvedValue({ prNumber: 7, prUrl: 'https://x/pull/7' });
});

describe('authority checks (the worker does not trust the gateway)', () => {
  it('tightens setup networking before the agent can execute', async () => {
    const ws = m.agentWs as typeof m.agentWs & { finishSetup?: () => Promise<void> };
    const finish = vi.fn(async () => {});
    ws.finishSetup = finish;
    try {
      await runAgentTask({ request: request() });
      expect(finish).toHaveBeenCalledOnce();
      expect(finish.mock.invocationCallOrder[0]).toBeLessThan(
        m.runAgent.mock.invocationCallOrder[0] ?? 0
      );
    } finally {
      delete ws.finishSetup;
    }
  });

  it('never runs the agent after a failed setup transition', async () => {
    const ws = m.agentWs as typeof m.agentWs & { finishSetup?: () => Promise<void> };
    ws.finishSetup = vi.fn(async () => {
      throw new Error('setup transition failed');
    });
    try {
      await expect(runAgentTask({ request: request() })).rejects.toThrow('setup transition failed');
      expect(m.runAgent).not.toHaveBeenCalled();
      expect(ws.destroy).toHaveBeenCalled();
    } finally {
      delete ws.finishSetup;
    }
  });
  it('refuses to run for any template that is not the system template', async () => {
    for (const run of [
      { template: { name: 'Agent Run', origin: null, teamId: null }, templateId: 't' },
      { template: { name: 'Agent Run', origin: 'swe-starter', teamId: null }, templateId: 't' },
      { template: { name: 'My Run', origin: 'system:agent-run', teamId: null }, templateId: 't' },
      {
        template: { name: 'Agent Run', origin: 'system:agent-run', teamId: 'team' },
        templateId: 't',
      },
      null,
    ]) {
      m.run = run;
      const f = await failureOf(runAgentTask({ request: request() }));
      expect(f.type).toBe('AGENT_RUN_NOT_SYSTEM_TEMPLATE');
      expect(f.nonRetryable).toBe(true);
    }
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(m.runAgent).not.toHaveBeenCalled();
  });

  it('refuses a request whose repo is not the one the ledger row names', async () => {
    m.ledger = { repoId: 'someone-elses-repo' };
    expect((await failureOf(runAgentTask({ request: request() }))).type).toBe(
      'AGENT_RUN_REPO_MISMATCH'
    );
  });
  it('reapplies the verified change before a same-agent deliver:none session on the recorded base', async () => {
    await runAgentTask({
      request: request({
        payload: {
          agentRef: 'contentWriter',
          deliver: 'none',
          reviewFixOfRunId: '11111111-1111-4111-8111-111111111111',
        },
      }),
    });
    expect(m.storedInput).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111',
      'repo-1',
      'contentWriter'
    );
    expect(vi.mocked(createWorkspace).mock.calls[0]?.[4]).toBe('a'.repeat(40));
    expect(m.applyStored).toHaveBeenCalledWith(m.agentWs, {
      baseSha: 'a'.repeat(40),
      diff: 'stored diff',
    });
    expect(m.applyStored.mock.invocationCallOrder[0]).toBeLessThan(
      m.runAgent.mock.invocationCallOrder[0] ?? 0
    );
    expect(m.push).not.toHaveBeenCalled();
  });
  it('refuses stored follow-ups that request delivery', async () => {
    const failure = await failureOf(
      runAgentTask({
        request: request({
          payload: {
            agentRef: 'contentWriter',
            deliver: 'draft_pr',
            reviewFixOfRunId: '11111111-1111-4111-8111-111111111111',
          },
        }),
      })
    );
    expect(failure.type).toBe('REVIEW_FIX_INVALID');
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it.each([
    [{ agentRef: '' }],
    [{ agentRef: 'a', deliver: 'push' }],
    [undefined],
    [{ agentRef: 'a', maxSteps: 100000 }],
  ])('re-validates the payload: %j', async (payload) => {
    const f = await failureOf(runAgentTask({ request: request({ payload }) }));
    expect(f.type).toBe('AGENT_RUN_INVALID_PAYLOAD');
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it.each(['securityReview', 'evalJudge', 'workflowAuthor'])(
    'refuses the platform agent %s',
    async (key) => {
      const f = await failureOf(
        runAgentTask({ request: request({ payload: { agentRef: key, deliver: 'none' } }) })
      );
      expect(f.type).toBe('AGENT_NOT_LAUNCHABLE');
      expect(m.runAgent).not.toHaveBeenCalled();
    }
  );

  const ORCH = '0b1c2d3e-0000-4000-8000-000000000001';
  it.each([[{ deliver: 'branch' }], [{ deliver: 'draft_pr', pathScopes: [] }]])(
    'fails closed for an orchestration child that delivers without path scopes: %j',
    async (extra) => {
      const f = await failureOf(
        runAgentTask({
          request: request({
            payload: { agentRef: 'contentWriter', orchestrationId: ORCH, ...extra },
          }),
        })
      );
      // The payload schema itself refuses it, so the run fails before any container exists.
      expect(f.type).toBe('AGENT_RUN_INVALID_PAYLOAD');
      expect(createWorkspace).not.toHaveBeenCalled();
    }
  );

  it('steers only a run an orchestration started, through the loop prepareStep hook', async () => {
    await runAgentTask({
      request: request({
        payload: { agentRef: 'contentWriter', deliver: 'none', orchestrationId: ORCH },
      }),
    });
    const hook = (i: number) => (m.runAgent.mock.calls[i]?.[2] ?? {}) as { prepareStep?: unknown };
    expect(typeof hook(0).prepareStep).toBe('function');
    m.runAgent.mockClear();
    vi.mocked(createWorkspace)
      .mockReset()
      .mockResolvedValue(m.agentWs as never);
    await runAgentTask({ request: request() });
    expect(hook(0).prepareStep).toBeUndefined();
  });

  it('fails a repository-bound orchestration child closed when its run id is unknown', async () => {
    m.run = {
      template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
      templateId: 'tpl-1',
    };
    const f = await failureOf(
      runAgentTask({
        request: request({
          payload: { agentRef: 'contentWriter', deliver: 'none', orchestrationId: ORCH },
        }),
      })
    );
    expect(f.type).toBe('ORCHESTRATION_RUN_UNKNOWN');
    expect(f.nonRetryable).toBe(true);
    expect(loadMcpTools).not.toHaveBeenCalled();
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it('only publishes under its own agent-<id> branch names', async () => {
    const f = await failureOf(runAgentTask({ request: request({ externalTicketId: 'JIRA-1' }) }));
    expect(f.type).toBe('AGENT_RUN_INVALID_PAYLOAD');
  });
});

describe('a run with no repository (a read-only orchestration child)', () => {
  const ORCH = '0b1c2d3e-0000-4000-8000-000000000001';
  const repoless = (over: Record<string, unknown> = {}) =>
    request({
      payload: { agentRef: 'contentWriter', deliver: 'none', orchestrationId: ORCH },
      repoId: null,
      workRequestId: 'wr-1',
      ...over,
    });
  beforeEach(() => {
    m.ledger = { id: 'ledger-1', repoId: null };
    m.slots = [{ launchedAt: new Date(1), teamId: 'team-9', workflowId: 'wf-1' }];
  });

  it('runs the agent with no workspace, clone, gate or delivery, and returns a delivery-none result', async () => {
    m.runAgent.mockResolvedValue({
      costUsd: 0.5,
      stepCount: 4,
      stoppedReason: 'max_steps',
      text: 'findings',
    });
    const r = await runAgentTask({ request: repoless() });
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(m.commit).not.toHaveBeenCalled();
    expect(m.gate).not.toHaveBeenCalled();
    expect(m.push).not.toHaveBeenCalled();
    expect(m.createPr).not.toHaveBeenCalled();
    expect(r).toMatchObject({
      agent: 'contentWriter',
      costUsd: 0.5,
      deliver: 'none',
      diff: '',
      diffVerified: false,
      filesChanged: [],
      gate: 'not_applicable',
      steps: 4,
      stoppedReason: 'max_steps',
      text: 'findings',
    });
    // Per-step accounting, as on the repository path; the trace is persisted.
    expect(m.runAgent.mock.calls[0]?.[2]).toMatchObject({
      ctx: { orgId: 'org-9', teamId: 'team-9' },
      maxSteps: 50,
      perStepAccounting: true,
      spanName: 'llm.agent_run',
    });
    const options = (m.runAgent.mock.calls[0]?.[2] ?? {}) as { prepareStep?: unknown };
    expect(typeof options.prepareStep).toBe('function');
    expect(m.persist).toHaveBeenCalled();
  });

  it('binds no workspace tool even when the agent grants them all', async () => {
    m.toolKeys = ['readFile', 'writeFile', 'bash', 'listDirectory'];
    await runAgentTask({ request: repoless() });
    const spec = m.runAgent.mock.calls[0]?.[0] as { tools?: Record<string, unknown> };
    expect(Object.keys(spec.tools ?? {})).toEqual([]);
  });

  /** The target `loadMcpTools` was handed, as the run left it. */
  const boundTarget = () =>
    vi.mocked(loadMcpTools).mock.calls[0]?.[0] as unknown as {
      approval?: {
        run: (
          call: { toolName: string; args: unknown; annotations: unknown },
          exec: () => Promise<unknown>
        ) => Promise<{ ran: boolean; message?: string }>;
      };
      scanResults?: boolean;
    };
  const bindMcp = (target: Record<string, unknown> = { url: 'https://mcp.example/x' }) => {
    m.toolKeys = ['mcp'];
    m.runLink = { orchestrationId: ORCH };
    vi.mocked(resolveAgentMcpUrl).mockResolvedValueOnce(
      Object.defineProperty({ ...target }, 'connectionId', {
        enumerable: false,
        value: 'conn-1',
      }) as never
    );
    vi.mocked(loadMcpTools).mockResolvedValueOnce({
      close: vi.fn(async () => {}),
      tools: { srv__read: { id: 'srv__read' } },
    } as never);
  };

  it('binds the agent MCP connection checked against the billed team, behind the approval guard', async () => {
    bindMcp();
    await runAgentTask({ request: repoless() });
    expect(vi.mocked(resolveAgentMcpUrl).mock.calls[0]?.[2]).toMatchObject({
      tenant: { orgId: 'org-9', teamId: 'team-9' },
    });
    const spec = m.runAgent.mock.calls[0]?.[0] as { tools?: Record<string, unknown> };
    expect(spec.tools).toHaveProperty('srv__read');
    // The guard is attached, and result screening is forced on although the connection did not ask.
    expect(boundTarget().approval).toBeDefined();
    expect(boundTarget().scanResults).toBe(true);
  });

  it('makes a repo-less child write wait for the launcher before it runs', async () => {
    vi.useFakeTimers();
    try {
      bindMcp();
      await runAgentTask({ request: repoless() });
      const exec = vi.fn(async () => 'wrote');
      const pending = boundTarget().approval?.run(
        { annotations: undefined, args: { path: 'x' }, toolName: 'wipe' },
        exec
      );
      await vi.advanceTimersByTimeAsync(10);
      // Not run, and an approval row is waiting for the launcher.
      expect(exec).not.toHaveBeenCalled();
      expect(m.approvalRows).toHaveLength(1);
      expect(m.approvalRows[0]).toMatchObject({ orchestrationId: ORCH, status: 'PENDING' });
      m.approvalRows[0] = { ...m.approvalRows[0], status: 'DENIED' };
      await vi.advanceTimersByTimeAsync(2_500);
      await expect(pending).resolves.toMatchObject({ ran: false });
      expect(exec).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a call on a connection outside the orchestration set without running it', async () => {
    bindMcp();
    vi.mocked(resolveAgentMcpUrl).mockReset();
    vi.mocked(resolveAgentMcpUrl).mockResolvedValueOnce(
      Object.defineProperty({ url: 'https://mcp.example/x' }, 'connectionId', {
        enumerable: false,
        value: 'conn-OTHER',
      }) as never
    );
    await runAgentTask({ request: repoless() });
    const exec = vi.fn(async () => 'read');
    const out = await boundTarget().approval?.run(
      { annotations: { readOnlyHint: true }, args: {}, toolName: 'lookup' },
      exec
    );
    expect(out).toMatchObject({ ran: false });
    expect(exec).not.toHaveBeenCalled();
  });

  it('fails closed when the run row cannot be identified: no MCP tool is bound', async () => {
    bindMcp();
    m.run = {
      template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
      templateId: 'tpl-1',
    };
    const f = await failureOf(runAgentTask({ request: repoless() }));
    expect(f.type).toBe('ORCHESTRATION_RUN_UNKNOWN');
    expect(f.nonRetryable).toBe(true);
    expect(loadMcpTools).not.toHaveBeenCalled();
    expect(m.runAgent).not.toHaveBeenCalled();
  });

  it('denies every call when the orchestration lookup fails (no raw target)', async () => {
    bindMcp();
    vi.mocked(prisma.orchestration.findUnique).mockRejectedValueOnce(new Error('db down'));
    await runAgentTask({ request: repoless() });
    const exec = vi.fn(async () => 'read');
    const out = await boundTarget().approval?.run(
      { annotations: { readOnlyHint: true }, args: {}, toolName: 'lookup' },
      exec
    );
    expect(out).toMatchObject({ ran: false });
    expect(exec).not.toHaveBeenCalled();
  });

  it('fails a harness-runtime agent before any work, non-retryably', async () => {
    m.runtimeSetting['team-9'] = 'claude-code';
    const f = await failureOf(runAgentTask({ request: repoless() }));
    expect(f.type).toBe('AGENT_RUN_NEEDS_WORKSPACE');
    expect(f.nonRetryable).toBe(true);
    expect(m.runAgent).not.toHaveBeenCalled();
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it.each([
    ['not a confirmed orchestration child', () => ({ childConfirmed: false })],
    [
      'delivering',
      () => ({
        payload: {
          agentRef: 'contentWriter',
          deliver: 'branch',
          orchestrationId: ORCH,
          pathScopes: ['docs/**'],
        },
      }),
    ],
    [
      'a plain agent run payload',
      () => ({ payload: { agentRef: 'contentWriter', deliver: 'none' } }),
    ],
  ])('refuses a repo-less run that is %s', async (_n, mutate) => {
    const over = mutate() as Record<string, unknown>;
    if ('childConfirmed' in over) {
      m.childConfirmed = false;
    }
    const f = await failureOf(
      runAgentTask({ request: repoless('childConfirmed' in over ? {} : over) })
    );
    expect(f.type).toBe('NO_CONNECTION');
    expect(m.runAgent).not.toHaveBeenCalled();
  });

  it('refuses a repo-less request whose ledger row names a repository', async () => {
    m.ledger = { id: 'ledger-1', repoId: 'repo-1' };
    const f = await failureOf(runAgentTask({ request: repoless() }));
    expect(f.type).toBe('AGENT_RUN_REPO_MISMATCH');
  });

  it('refuses a work request that bills no team', async () => {
    m.billed = { billingOrgId: null, billingTeamId: null };
    const f = await failureOf(runAgentTask({ request: repoless() }));
    expect(f.type).toBe('NO_CONNECTION');
  });

  it('is admitted against the billed team limit', async () => {
    m.settings['workspace.agentRunMaxConcurrentPerTeam'] = 1;
    m.slots = [
      { launchedAt: new Date(0), teamId: 'team-9', workflowId: 'older' },
      { launchedAt: new Date(1), teamId: 'team-9', workflowId: 'wf-1' },
    ];
    const f = await failureOf(runAgentTask({ request: repoless() }));
    expect(f.type).toBe('AGENT_RUN_CONCURRENCY_EXCEEDED');
  });
});

describe('concurrency and kill switch', () => {
  it('refuses when agent runs are disabled for the team (0)', async () => {
    m.settings['workspace.agentRunMaxConcurrentPerTeam'] = 0;
    expect((await failureOf(runAgentTask({ request: request() }))).type).toBe(
      'AGENT_RUNS_DISABLED'
    );
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it('is admitted once a row whose workflow Temporal reports finished is closed', async () => {
    // A crashed older run holds the only per-team slot in the ledger.
    m.settings['workspace.agentRunMaxConcurrentPerTeam'] = 1;
    m.slots = [
      { launchedAt: new Date(1), teamId: 'team-1', workflowId: 'crashed' },
      { launchedAt: new Date(2), teamId: 'team-1', workflowId: 'wf-1' },
    ];
    m.temporal = { crashed: 'finished' };
    await runAgentTask({ request: request() });
    expect(m.closeRows).toHaveBeenCalledTimes(1);
    expect(m.closeRows.mock.calls[0]?.[0]).toMatchObject({
      data: { currentStatus: 'FAILED' },
      where: { temporalWorkflowId: { in: ['crashed'] } },
    });
  });

  it('keeps counting a row whose workflow is still running', async () => {
    m.settings['workspace.agentRunMaxConcurrentPerTeam'] = 1;
    m.slots = [
      { launchedAt: new Date(1), teamId: 'team-1', workflowId: 'running' },
      { launchedAt: new Date(2), teamId: 'team-1', workflowId: 'wf-1' },
    ];
    const f = await failureOf(runAgentTask({ request: request() }));
    expect(f.type).toBe('AGENT_RUN_CONCURRENCY_EXCEEDED');
    expect(m.closeRows).not.toHaveBeenCalled();
  });

  it('does not free the slot when Temporal cannot be reached', async () => {
    m.settings['workspace.agentRunMaxConcurrentPerTeam'] = 1;
    m.slots = [
      { launchedAt: new Date(1), teamId: 'team-1', workflowId: 'unknown' },
      { launchedAt: new Date(2), teamId: 'team-1', workflowId: 'wf-1' },
    ];
    m.temporal = { unknown: 'down' };
    const f = await failureOf(runAgentTask({ request: request() }));
    expect(f.type).toBe('AGENT_RUN_CONCURRENCY_EXCEEDED');
    expect(m.closeRows).not.toHaveBeenCalled();
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it('counts a run that is paused for input like any other: it keeps its slot while it waits', async () => {
    m.settings['workspace.agentRunMaxConcurrentPerTeam'] = 1;
    m.slots = [
      { launchedAt: new Date(1), teamId: 'team-1', workflowId: 'paused' },
      { launchedAt: new Date(2), teamId: 'team-1', workflowId: 'wf-1' },
    ];
    expect((await failureOf(runAgentTask({ request: request() }))).type).toBe(
      'AGENT_RUN_CONCURRENCY_EXCEEDED'
    );
    // No lookup of waiting runs is made.
    expect(m.waiting).not.toHaveBeenCalled();
  });

  it('refuses a run that is not among the oldest N in flight', async () => {
    m.settings['workspace.agentRunMaxConcurrentPerTeam'] = 1;
    m.slots = [
      { launchedAt: new Date(1), teamId: 'team-1', workflowId: 'older' },
      { launchedAt: new Date(2), teamId: 'team-1', workflowId: 'wf-1' },
    ];
    const f = await failureOf(runAgentTask({ request: request() }));
    expect(f.type).toBe('AGENT_RUN_CONCURRENCY_EXCEEDED');
    expect(createWorkspace).not.toHaveBeenCalled();
  });
});

describe('bounds', () => {
  it('clamps a launch cap above the ceiling down to the ceiling, never up', async () => {
    m.settings['workspace.agentRunMaxSteps'] = 30;
    m.settings['workspace.agentRunMaxWallClockSeconds'] = 600;
    const r = await runAgentTask({
      request: request({
        payload: {
          agentRef: 'contentWriter',
          deliver: 'none',
          maxSteps: 400,
          maxWallClockSeconds: 9000,
        },
      }),
    });
    expect(r.effective).toEqual({ maxSteps: 30, maxWallClockSeconds: 600 });
    expect(m.runAgent.mock.calls[0]?.[2]).toMatchObject({ maxSteps: 30, perStepAccounting: true });
  });

  it('lets a launch lower the ceiling', async () => {
    const r = await runAgentTask({
      request: request({
        payload: {
          agentRef: 'contentWriter',
          deliver: 'none',
          maxSteps: 5,
          maxWallClockSeconds: 120,
        },
      }),
    });
    expect(r.effective).toEqual({ maxSteps: 5, maxWallClockSeconds: 120 });
  });

  it('runs the agent loop with per-step accounting and a deadline', async () => {
    await runAgentTask({ request: request() });
    const opts = m.runAgent.mock.calls[0]?.[2] as {
      abortSignal: AbortSignal;
      perStepAccounting: boolean;
    };
    expect(opts.perStepAccounting).toBe(true);
    expect(opts.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('names the workspace tools it hands the loop as self-recording, so they are not recorded twice', async () => {
    await runAgentTask({ request: request() });
    const spec = m.runAgent.mock.calls[0]?.[0] as { tools: Record<string, unknown> };
    const opts = m.runAgent.mock.calls[0]?.[2] as { selfRecordingTools: Set<string> };
    expect([...opts.selfRecordingTools].sort()).toEqual(Object.keys(spec.tools).sort());
    expect(opts.selfRecordingTools.size).toBeGreaterThan(0);
  });
});

describe('tool grants and agent scope', () => {
  /** The tools the agent loop is actually handed, after the real resolution. */
  const granted = () => {
    const spec = m.runAgent.mock.calls[0]?.[0] as { tools: Record<string, unknown> };
    return Object.keys(spec.tools).sort();
  };

  it('hands the Mastra loop the whole connection target, allowlist included', async () => {
    const target = { allowedTools: ['rules-search'], url: 'https://mcp.example/mcp' };
    vi.mocked(resolveAgentMcpUrl).mockResolvedValueOnce(target as never);
    vi.mocked(loadMcpTools).mockResolvedValueOnce({ close: async () => {}, tools: {} });

    await runAgentTask({ request: request() });

    expect(vi.mocked(loadMcpTools).mock.calls[0]?.[0]).toBe(target);
  });

  it('toolKeys null grants the read tools only', async () => {
    m.toolKeys = null;
    await runAgentTask({ request: request() });
    expect(granted()).toEqual(['listDirectory', 'readFile']);
  });

  it('passes preview services only with an explicit browser grant', async () => {
    m.toolKeys = ['browser'];
    m.previewConfig = {
      readyUrl: 'http://localhost:3000',
      services: [{ image: 'mirror.gcr.io/library/redis:7', name: 'redis' }],
      start: 'npm run dev',
    };

    await runAgentTask({ request: request() });

    expect(vi.mocked(prisma.connection.findUnique)).toHaveBeenCalledWith({
      select: { previewConfig: true },
      where: { id: 'repo-1' },
    });
    expect(vi.mocked(createWorkspace).mock.calls[0]?.[6]).toMatchObject({
      services: [{ image: 'mirror.gcr.io/library/redis:7', name: 'redis' }],
    });
  });

  it('does not load preview services when toolKeys is null', async () => {
    m.toolKeys = null;

    await runAgentTask({ request: request() });

    expect(vi.mocked(prisma.connection.findUnique)).not.toHaveBeenCalled();
    expect(vi.mocked(createWorkspace).mock.calls[0]?.[6]).toMatchObject({
      services: undefined,
    });
  });

  it('records the base sha before the repository setup command runs its own code', async () => {
    const order: string[] = [];
    (m.agentWs.exec as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: string) => {
      order.push(cmd);
      return 'base-sha\n';
    });
    (m.agentWs as unknown as { runSetup: unknown }).runSetup = vi.fn(async () => {
      order.push('runSetup');
      return null;
    });
    try {
      await runAgentTask({ request: request() });
    } finally {
      delete (m.agentWs as unknown as { runSetup?: unknown }).runSetup;
    }
    expect(vi.mocked(createWorkspace).mock.calls[0]?.[6]).toMatchObject({
      repoSetup: { defer: true },
    });
    expect(order.indexOf('git rev-parse HEAD')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('git rev-parse HEAD')).toBeLessThan(order.indexOf('runSetup'));
  });

  it('grants the browser tools when the Agent names the browser key', async () => {
    m.toolKeys = ['browser', 'readFile'];

    await runAgentTask({ request: request() });

    expect(granted()).toEqual(
      expect.arrayContaining(['browser_navigate', 'browser_screenshot', 'readFile'])
    );
    const opts = m.runAgent.mock.calls[0]?.[2] as { selfRecordingTools: Set<string> };
    expect(opts.selfRecordingTools.has('browser_screenshot')).toBe(true);
  });

  it('granting mcp alone does not grant the browser tools', async () => {
    m.toolKeys = ['mcp'];
    await runAgentTask({ request: request() });
    expect(granted().some((name) => name.startsWith('browser_'))).toBe(false);
  });

  it.each([[null], [['readFile']], [['mcp', 'bash']]])(
    'does not bind provisionTool unless the Agent names it: %j',
    async (toolKeys) => {
      m.toolKeys = toolKeys;
      await runAgentTask({ request: request() });
      expect(granted()).not.toContain('provisionTool');
    }
  );

  it('binds provisionTool when the Agent names it', async () => {
    m.toolKeys = ['provisionTool', 'readFile'];
    await runAgentTask({ request: request() });
    expect(granted()).toEqual(expect.arrayContaining(['provisionTool', 'readFile']));
  });

  it('toolKeys [] grants no tools at all', async () => {
    m.toolKeys = [];
    await runAgentTask({ request: request() });
    expect(granted()).toEqual([]);
  });

  it('toolKeys ["mcp"] grants no workspace tool (MCP only)', async () => {
    m.toolKeys = ['mcp'];
    await runAgentTask({ request: request() });
    expect(granted()).toEqual([]);
  });

  it('grants a write tool only when it is named, and only the ones named', async () => {
    m.toolKeys = ['writeFile', 'bash'];
    await runAgentTask({ request: request() });
    expect(granted()).toEqual(['bash', 'writeFile']);
  });

  it('naming a read tool alone does not add a write tool', async () => {
    m.toolKeys = ['readFile'];
    await runAgentTask({ request: request() });
    expect(granted()).toEqual(['readFile']);
  });

  it('hands runAgent the org/pinned model, so every step is priced at it and not at a team override', async () => {
    // The owning team (team-1, on the ambient context) overrides the model; the run
    // resolves without a team, so it gets the org-scope model. runAgent prices each
    // step at spec.modelSpec, which is therefore the org model.
    vi.mocked(resolveAgent).mockImplementation((async (key: string, ctx: { teamId?: string }) => ({
      key,
      model: {
        apiBase: undefined,
        apiKey: 'k',
        spec: ctx.teamId ? 'anthropic/team-override' : 'anthropic/org-model',
        systemPrompt: null,
      },
      skills: [],
      toolKeys: m.toolKeys,
      version: 3,
    })) as never);

    await runAgentTask({ request: request() });

    const spec = m.runAgent.mock.calls[0]?.[0] as { modelSpec: string };
    expect(spec.modelSpec).toBe('anthropic/org-model');
  });

  it('resolves the agent with no team, template or channel scope (shared-team launch safe)', async () => {
    await runAgentTask({
      request: request({ payload: { agentRef: 'contentWriter@2', deliver: 'none' } }),
    });
    const ctx = m.resolveAgentSpec.mock.calls[0]?.[1];
    // The run's skill pins travel with its agent pins into the agent-run context.
    expect(ctx).toEqual({
      agentVersions: { contentWriter: 2 },
      orgId: 'org-1',
      skillRevisions: { 'skill-1': 4 },
    });
    expect(ctx).not.toHaveProperty('teamId');
    expect(ctx).not.toHaveProperty('workflowTemplateId');
  });
});

describe('deliver none', () => {
  it('never creates a trusted container, pushes or opens a PR', async () => {
    const r = await runAgentTask({ request: request() });
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    expect(m.push).not.toHaveBeenCalled();
    expect(m.gate).not.toHaveBeenCalled();
    expect(m.createPr).not.toHaveBeenCalled();
    expect(r.gate).toBe('not_applicable');
    expect(r.diffVerified).toBe(false);
    expect(r.text).toBe('done');
  });
});

describe('delivery: trust boundary and gate-before-push', () => {
  it('forwards resolved checkouts to the agent workspace only', async () => {
    const checkout = {
      authedCloneUrl: 'https://x:secret@h/o/reference.git',
      flaggedFiles: [],
      knowledgeBaseId: 'kb',
      mountName: 'reference',
      owner: 'owner',
      path: 'docs',
      repo: 'reference',
      sha: 'a'.repeat(40),
      snapshotId: 'snapshot',
    };
    vi.mocked(loadRunKnowledgeBases).mockResolvedValueOnce({
      checkouts: [checkout],
      snapshotIds: ['snapshot'],
    });
    await runAgentTask({ request: deliver('branch') });
    expect(vi.mocked(createWorkspace).mock.calls[0][6]).toHaveProperty('knowledgeBases', [
      checkout,
    ]);
    expect(vi.mocked(createWorkspace).mock.calls[1][6]).not.toHaveProperty('knowledgeBases');
    expect(vi.mocked(createWorkspace).mock.calls[0][6]).not.toHaveProperty('trusted');
    expect(vi.mocked(createWorkspace).mock.calls[1][6]).toHaveProperty('trusted', true);
    expect(vi.mocked(createWorkspace).mock.calls[0][6]).toHaveProperty('knowledgeBaseSnapshotIds', [
      'snapshot',
    ]);
    expect(vi.mocked(createWorkspace).mock.calls[1][6]).not.toHaveProperty(
      'knowledgeBaseSnapshotIds'
    );
    expect(loadRunKnowledgeBases).toHaveBeenCalledTimes(1);
  });
  it('keeps KBs out of the trusted delivery workspace and forwards the opt-out to resolution', async () => {
    await runAgentTask({ knowledgeBases: false, request: deliver('branch') });
    expect(loadRunKnowledgeBases).toHaveBeenLastCalledWith(
      expect.objectContaining({ knowledgeBases: false })
    );
    expect(vi.mocked(createWorkspace).mock.calls[0][6]).toHaveProperty('knowledgeBases', []);
    expect(vi.mocked(createWorkspace).mock.calls[1][6]).not.toHaveProperty('knowledgeBases');
  });
  const deliver = (d: 'branch' | 'draft_pr') =>
    request({ payload: { agentRef: 'contentWriter', deliver: d } });

  it.each([
    ['open', 'open', 'open'],
    ['restricted', 'restricted', 'blocked'],
    ['blocked', 'blocked', 'blocked'],
  ] as const)(
    'under egress policy %s the agent container gets %s and the trusted one %s (git host only)',
    async (policy, agentPolicy, trustedPolicy) => {
      egressPolicy.value = policy;
      await runAgentTask({ request: deliver('branch') });
      const calls = vi.mocked(createWorkspace).mock.calls;
      expect(calls[0]?.[6]).toMatchObject({ egressPolicy: agentPolicy });
      expect(calls[1]?.[6]).toMatchObject({ egressPolicy: trustedPolicy });
    }
  );

  it('judges and pushes from a FRESH container pinned to the base SHA, never the agent container', async () => {
    const r = await runAgentTask({ request: deliver('branch') });
    expect(createWorkspace).toHaveBeenCalledTimes(2);
    // Second workspace: the base SHA pins the trusted checkout.
    expect(vi.mocked(createWorkspace).mock.calls[1]?.[4]).toBe('base-sha');
    expect(m.importTree).toHaveBeenCalledWith(m.agentWs, m.trustedWs);
    expect(m.gate.mock.calls[0]?.[0]).toBe(m.trustedWs);
    expect(m.push.mock.calls[0]?.[0]).toBe(m.trustedWs);
    // The agent's container is never asked to use the credential.
    expect(m.agentWs.gitAuthed).not.toHaveBeenCalled();
    expect(r).toMatchObject({
      branch: 'auto/agent-0a1b2c3d111122223333444455556666',
      gate: 'passed',
      headSha: GATED.sha,
    });
    expect(r.prUrl).toBeUndefined();
  });

  describe('path scopes (an orchestration writer child)', () => {
    const ORCH = '0b1c2d3e-0000-4000-8000-000000000001';
    const change = (path: string) => ({
      newMode: '100644',
      newSha: 'b'.repeat(40),
      oldMode: '100644',
      path,
      status: 'M',
    });
    // The real rule, fed the paths the "trusted container" says changed.
    const gateWithChanges = (paths: string[]) =>
      m.gate.mockImplementation(async (_ws: unknown, args: unknown) => {
        const { enforcePathScopes } =
          await vi.importActual<typeof import('./agentRunFinalize.js')>('./agentRunFinalize.js');
        const a = args as { orchestrated?: boolean; pathScopes?: unknown };
        enforcePathScopes(paths.map(change), a.pathScopes, a.orchestrated === true);
        return GATED;
      });
    const child = (pathScopes?: string[]) =>
      request({
        payload: {
          agentRef: 'contentWriter',
          deliver: 'draft_pr',
          orchestrationId: ORCH,
          ...(pathScopes ? { pathScopes } : {}),
        },
      });

    it('hands the payload scopes and the orchestrated flag to the gate', async () => {
      gateWithChanges(['docs/a.md']);
      await runAgentTask({ request: child(['docs/**']) });
      expect(m.gate.mock.calls[0]?.[1]).toMatchObject({
        orchestrated: true,
        pathScopes: ['docs/**'],
      });
    });

    it('fails a child that changes a path outside its scopes, and pushes nothing', async () => {
      gateWithChanges(['docs/a.md', 'src/secret.ts']);
      const f = await failureOf(runAgentTask({ request: child(['docs/**']) }));
      expect(f.type).toBe('AGENT_RUN_PATH_OUT_OF_SCOPE');
      expect(m.push).not.toHaveBeenCalled();
      expect(m.createPr).not.toHaveBeenCalled();
      expect(m.trustedWs.destroy).toHaveBeenCalled();
    });

    it('leaves a direct agent run, which has no scopes, unrestricted', async () => {
      gateWithChanges(['anything/at/all.ts']);
      const r = await runAgentTask({ request: deliver('branch') });
      expect(r.gate).toBe('passed');
      expect(m.gate.mock.calls[0]?.[1]).toMatchObject({ orchestrated: false });
      expect(m.gate.mock.calls[0]?.[1].pathScopes).toBeUndefined();
      expect(m.push).toHaveBeenCalledTimes(1);
    });
  });

  it('gates strictly before pushing', async () => {
    const order: string[] = [];
    m.gate.mockImplementation(async () => {
      order.push('gate');
      return GATED;
    });
    m.push.mockImplementation(async () => {
      order.push('push');
    });
    await runAgentTask({ request: deliver('branch') });
    expect(order).toEqual(['gate', 'push']);
  });

  it('a failing gate means no push, no PR, and both containers are destroyed', async () => {
    m.gate.mockRejectedValue(
      ApplicationFailure.nonRetryable(
        'Security scan failed with critical findings:\nx',
        'SECURITY_GATE_FAILURE'
      )
    );
    const f = await failureOf(runAgentTask({ request: deliver('draft_pr') }));
    expect(f.type).toBe('SECURITY_GATE_FAILURE');
    expect(m.push).not.toHaveBeenCalled();
    expect(m.createPr).not.toHaveBeenCalled();
    expect(m.agentWs.destroy).toHaveBeenCalled();
    expect(m.trustedWs.destroy).toHaveBeenCalled();
    expect(m.persist).toHaveBeenCalled();
  });

  it('an empty change publishes nothing', async () => {
    m.commit.mockResolvedValue({ empty: true });
    const r = await runAgentTask({ request: deliver('draft_pr') });
    expect(r.gate).toBe('no_changes');
    expect(m.gate).not.toHaveBeenCalled();
    expect(m.push).not.toHaveBeenCalled();
    expect(m.createPr).not.toHaveBeenCalled();
  });

  it('opens a DRAFT pull request for draft_pr, with the agent text defused of mentions', async () => {
    m.runAgent.mockResolvedValue({ stepCount: 2, text: 'ping @octocat and @org/team' });
    const r = await runAgentTask({ request: deliver('draft_pr') });
    expect(m.createPr).toHaveBeenCalledTimes(1);
    const arg = m.createPr.mock.calls[0]?.[0];
    expect(arg).toMatchObject({
      baseBranch: 'main',
      draft: true,
      headBranch: 'auto/agent-0a1b2c3d111122223333444455556666',
    });
    expect(arg.body).not.toMatch(/@octocat/);
    expect(r).toMatchObject({ prNumber: 7, prUrl: 'https://x/pull/7' });
  });

  it("tracks the draft PR on the run's own ledger row", async () => {
    await runAgentTask({ request: deliver('draft_pr') });
    expect(m.prCreate).toHaveBeenCalledTimes(1);
    expect(m.prCreate.mock.calls[0]?.[0]).toEqual({
      data: {
        ciStatus: 'PENDING',
        headSha: GATED.sha,
        isDraft: true,
        prNumber: 7,
        repoId: 'repo-1',
        runId: 'run-1',
        status: 'OPEN',
        templateId: 'template-1',
        templateVersion: 2,
        temporalRunId: 'temporal-run-1',
        title: '[auto-swe] agent run: fix the typo',
        workflowId: 'ledger-1',
      },
    });
  });

  it('names the execution that produced it in the result, for a stored fix to match', async () => {
    const r = await runAgentTask({ request: deliver('draft_pr') });
    expect(r).toMatchObject({ executionRunId: 'temporal-run-1' });
  });

  it("resolves the PR title at the repository's scope but the titler at global and organization", async () => {
    await runAgentTask({ request: deliver('draft_pr') });
    expect(m.resolvePrTitle).toHaveBeenCalledWith(
      expect.objectContaining({
        agentCtx: { orgId: 'org-1' },
        ctx: { orgId: 'org-1', teamId: 'team-1' },
        legacyTitle: '[auto-swe] agent run: fix the typo',
        ticketId: expect.any(String),
      })
    );
  });

  it('never updates a row that already holds the same repository and number', async () => {
    // The host just opened a new PR, so a row with this number is a different one.
    // The unique index refuses the insert; the other row is left as it is.
    m.prCreate.mockRejectedValue(
      new Error('Unique constraint failed on pull_requests_repo_id_pr_number_uidx')
    );
    const r = await runAgentTask({ request: deliver('draft_pr') });
    expect(m.prUpdate).not.toHaveBeenCalled();
    expect(r).toMatchObject({ gate: 'passed', prNumber: 7 });
    expect(traceEvents()).toContainEqual(
      expect.objectContaining({
        error: expect.stringContaining('Unique constraint'),
        toolName: 'pr.record_failed',
      })
    );
  });

  it('does not track a PR for deliver=branch', async () => {
    await runAgentTask({ request: deliver('branch') });
    expect(m.prCreate).not.toHaveBeenCalled();
  });

  it('still returns the opened PR when the tracking row cannot be written', async () => {
    m.prCreate.mockRejectedValue(new Error('db down'));
    const r = await runAgentTask({ request: deliver('draft_pr') });
    expect(r).toMatchObject({ gate: 'passed', prNumber: 7 });
    expect(traceEvents().map((e) => e.toolName)).toContain('pr.record_failed');
  });

  it('records no failure event when the row is written', async () => {
    await runAgentTask({ request: deliver('draft_pr') });
    expect(traceEvents().map((e) => e.toolName)).not.toContain('pr.record_failed');
  });

  it('puts agent-controlled file paths in a fence they cannot close, with mentions defused', async () => {
    m.gate.mockResolvedValue({
      ...GATED,
      filesChanged: [
        {
          language: 'md',
          linesAdded: 1,
          linesRemoved: 0,
          operation: 'CREATE',
          path: 'a`` ![x](http://evil/p.png) @octocat\n`b',
        },
      ],
    });
    await runAgentTask({ request: deliver('draft_pr') });
    const body = m.createPr.mock.calls[0]?.[0].body as string;
    // Longest backtick run in the path is 2, so the fence is at least 3 and the
    // path sits wholly inside it, on one line, with no live mention.
    expect(body).toContain(
      '```\na`` ![x](http://evil/p.png) @\u200boctocat?`b (CREATE, +1/-0)\n```'
    );
    expect(body).not.toMatch(/@octocat/);
  });

  it('uses a fence longer than any backtick run in a path', async () => {
    m.gate.mockResolvedValue({
      ...GATED,
      filesChanged: [
        { language: '', linesAdded: 0, linesRemoved: 0, operation: 'CREATE', path: 'a```b' },
      ],
    });
    await runAgentTask({ request: deliver('draft_pr') });
    const body = m.createPr.mock.calls[0]?.[0].body as string;
    expect(body).toContain('````\na```b (CREATE, +0/-0)\n````');
  });

  it('bounds filesChanged in count and path length', async () => {
    m.gate.mockResolvedValue({
      ...GATED,
      filesChanged: Array.from({ length: 500 }, (_, i) => ({
        language: '',
        linesAdded: 0,
        linesRemoved: 0,
        operation: 'CREATE' as const,
        path: `${'p'.repeat(4000)}${i}`,
      })),
    });
    const r = await runAgentTask({ request: deliver('branch') });
    expect(r.filesChanged).toHaveLength(200);
    expect(Math.max(...r.filesChanged.map((f) => f.path.length))).toBeLessThanOrEqual(303);
  });

  it('keeps the pushed branch and fails clearly when the repo cannot hold drafts', async () => {
    m.createPr.mockRejectedValue(new DraftPullRequestUnsupportedError('no drafts'));
    const f = await failureOf(runAgentTask({ request: deliver('draft_pr') }));
    expect(f.type).toBe('DRAFT_PR_UNSUPPORTED');
    expect(f.nonRetryable).toBe(true);
    expect(f.message).toContain('auto/agent-0a1b2c3d111122223333444455556666');
    expect(m.push).toHaveBeenCalledTimes(1);
    // Never a ready-for-review fallback.
    expect(m.createPr).toHaveBeenCalledTimes(1);
  });

  it('a wall-clocked run is still gated and published', async () => {
    m.runAgent.mockResolvedValue({ stepCount: 9, stoppedReason: 'wall_clock', text: 'partial' });
    const r = await runAgentTask({ request: deliver('branch') });
    expect(r.stoppedReason).toBe('wall_clock');
    expect(m.gate).toHaveBeenCalledTimes(1);
    expect(m.push).toHaveBeenCalledTimes(1);
  });

  it('refuses before any container exists when the model is unpriced under a USD cap', async () => {
    assertPricedMock.mockRejectedValueOnce(
      ApplicationFailure.nonRetryable('no price for the model', 'MODEL_UNPRICED')
    );
    const f = await failureOf(runAgentTask({ request: request() }));
    expect(f.type).toBe('MODEL_UNPRICED');
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(m.runAgent).not.toHaveBeenCalled();
  });

  it('checks the price of the model it will actually run (org/pinned scope)', async () => {
    await runAgentTask({ request: request() });
    expect(assertPricedMock).toHaveBeenCalledWith(expect.stringContaining('/'));
  });

  it('an agent failure (e.g. budget) publishes nothing and still cleans up', async () => {
    m.runAgent.mockRejectedValue(ApplicationFailure.nonRetryable('over budget', 'BUDGET_EXCEEDED'));
    const f = await failureOf(runAgentTask({ request: deliver('branch') }));
    expect(f.type).toBe('BUDGET_EXCEEDED');
    expect(m.push).not.toHaveBeenCalled();
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    expect(m.agentWs.destroy).toHaveBeenCalled();
  });
});

describe('the Claude Code harness, for an agent that asks for it', () => {
  beforeEach(() => {
    m.runtime = 'claude-code';
  });

  it('stays on Mastra for an agent with no opinion, and says why on the trace', async () => {
    m.runtime = null;
    await runAgentTask({ request: request() });
    expect(m.runAgent).toHaveBeenCalledTimes(1);
    expect(m.claudeCodeRuntime).not.toHaveBeenCalled();
    const tracer = m.persist.mock.calls[0]?.[0] as {
      records: Array<{ toolName: string; outputJson?: unknown }>;
    };
    expect(tracer.records).toContainEqual(
      expect.objectContaining({
        outputJson: { agentKey: 'contentWriter', runtime: 'mastra', source: 'default' },
        toolName: 'agent.runtime',
      })
    );
  });

  it('follows the owning team’s workspace.agentRunRuntime for an agent with no runtime of its own', async () => {
    m.runtime = null;
    m.runtimeSetting = { 'team-1': 'claude-code' };
    await runAgentTask({ request: request() });
    expect(m.claudeCodeRuntime).toHaveBeenCalledTimes(1);
    // The setting is read with the owning team; the Agent never is (shared-team launch safe).
    for (const call of vi.mocked(resolveAgent).mock.calls) {
      expect((call[1] as { teamId?: string } | undefined)?.teamId).toBeUndefined();
    }
  });

  it('reads the run-pinned workspace.agentRunRuntime over a later edit of the live setting', async () => {
    m.runtime = null;
    m.runtimeSetting = { 'team-1': 'mastra' };
    vi.mocked(currentRequestContext).mockResolvedValueOnce({
      agentVersions: { contentWriter: 3 },
      orgId: 'org-1',
      pinnedSettings: { 'workspace.agentRunRuntime': 'claude-code' },
      skillRevisions: { 'skill-1': 4 },
      teamId: 'team-1',
      workflowTemplateId: 'tpl-1',
    });
    await runAgentTask({ request: request() });
    expect(m.claudeCodeRuntime).toHaveBeenCalledTimes(1);
  });

  it('lets the Agent’s own runtime win over the setting', async () => {
    m.runtime = 'claude-code';
    m.runtimeSetting = { 'team-1': 'pi' };
    await runAgentTask({ request: request() });
    expect(m.claudeCodeRuntime).toHaveBeenCalledTimes(1);
  });

  it('refuses, non-retryably and before a container, a harness whose model it cannot drive', async () => {
    m.runtime = null;
    m.runtimeSetting = { 'team-1': 'claude-code' };
    m.modelSpec = 'openai/gpt-x';
    await expect(runAgentTask({ request: request() })).rejects.toMatchObject({
      type: 'HARNESS_UNSUPPORTED_MODEL',
    });
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it('gives the harness the approved profile the agent is bound to', async () => {
    const profiles = [{ contentHash: 'a'.repeat(64), name: 'demo', version: 2 }];
    m.profileFor.mockResolvedValue(profiles);
    await runAgentTask({ request: request() });
    expect(m.profileFor).toHaveBeenCalledWith(
      expect.objectContaining({ agentKey: 'contentWriter', runtime: 'claude-code' })
    );
    expect(m.claudeCodeRuntime.mock.calls[0]?.[0].profiles).toBe(profiles);
  });

  it('fails closed, before any container, when the profile cannot be resolved', async () => {
    m.profileFor.mockRejectedValue(
      ApplicationFailure.nonRetryable('profile gone', 'PROFILE_UNAVAILABLE')
    );
    await expect(runAgentTask({ request: request() })).rejects.toMatchObject({
      type: 'PROFILE_UNAVAILABLE',
    });
    expect(vi.mocked(createWorkspace)).not.toHaveBeenCalled();
    expect(m.claudeCodeRuntime).not.toHaveBeenCalled();
  });

  it('gives a run no orchestration owns no steering run id', async () => {
    await runAgentTask({ request: request() });
    expect(m.claudeCodeRuntime.mock.calls[0]?.[0]).not.toHaveProperty('steeringRunId');
  });

  it('hands an orchestration child’s run id to the harness for steering', async () => {
    m.runLink = { orchestrationId: '0b1c2d3e-0000-4000-8000-000000000001' };
    await runAgentTask({
      request: request({
        payload: {
          agentRef: 'contentWriter',
          deliver: 'none',
          orchestrationId: '0b1c2d3e-0000-4000-8000-000000000001',
        },
      }),
    });
    expect(m.claudeCodeRuntime.mock.calls[0]?.[0]).toMatchObject({ steeringRunId: 'run-1' });
  });

  it('runs one bounded harness turn in the agent container instead of the Mastra loop', async () => {
    const result = await runAgentTask({ request: request() });

    expect(m.runAgent).not.toHaveBeenCalled();
    expect(m.claudeCodeRuntime).toHaveBeenCalledTimes(1);
    const options = m.claudeCodeRuntime.mock.calls[0]?.[0];
    expect(options).toMatchObject({
      access: { apiBase: undefined, apiKey: 'k', modelId: 'x' },
      loadProjectSettings: true,
      maxTurns: 50,
      workspace: m.agentWs,
    });
    expect(options.deadline).toBeInstanceOf(AbortSignal);
    expect(m.harnessTurn).toHaveBeenCalledTimes(1);
    const turn = m.harnessTurn.mock.calls[0]?.[0];
    expect(turn.user).toBe('fix the typo');
    expect(turn.system).toContain('Do not run `git commit` or `git push`');
    expect(m.recordUsage).toHaveBeenCalledWith(
      'wf-1',
      'contentWriter',
      { inputTokens: 10, outputTokens: 5 },
      'llm.agent_run',
      'anthropic/x'
    );
    expect(result).toMatchObject({ costUsd: 0.25, steps: 6, text: 'harness done' });
  });

  it('stamps the Agent row the harness was bound to, not a later resolution', async () => {
    const addLlmResponse = vi.spyOn(AgentTracer.prototype, 'addLlmResponse');
    // The first resolution binds the harness; the spec's prompt is resolved again afterwards.
    vi.mocked(resolveAgent).mockImplementationOnce(defaultResolveAgent as never);
    vi.mocked(resolveAgent).mockImplementation((async (key: string) => ({
      ...(await defaultResolveAgent(key)),
      id: 'row-4',
      model: {
        apiBase: undefined,
        apiKey: 'k',
        spec: 'anthropic/newer',
        systemPrompt: 'STALE V4 PROMPT',
      },
      version: 4,
    })) as never);
    await runAgentTask({ request: request() });
    expect(addLlmResponse).toHaveBeenCalledWith(
      expect.objectContaining({ agent: { id: 'row-3', version: 3 }, model: 'anthropic/x' })
    );
    // The prompt the turn ran is the first resolution's too.
    expect(m.harnessTurn.mock.calls[0]?.[0].system).not.toContain('STALE V4 PROMPT');
    expect(m.recordUsage).toHaveBeenCalledWith(
      'wf-1',
      'contentWriter',
      expect.anything(),
      'llm.agent_run',
      'anthropic/x'
    );
  });

  it('checks the budget before the turn', async () => {
    m.assertBudget.mockImplementationOnce(async () => {
      expect(m.harnessTurn).not.toHaveBeenCalled();
    });
    await runAgentTask({ request: request() });
    expect(m.assertBudget).toHaveBeenCalledWith('agent.contentWriter');
  });

  it.each([
    [null, ['Read', 'Glob', 'Grep']],
    [[], []],
    [['mcp'], []],
    [['bash'], ['Bash']],
    [
      ['readFile', 'writeFile'],
      ['Read', 'Write', 'Edit', 'Glob', 'Grep'],
    ],
  ])(
    'grants the harness exactly what the agent-run rule grants for toolKeys %j',
    async (keys, tools) => {
      m.toolKeys = keys as string[] | null;
      await runAgentTask({ request: request() });
      expect(m.claudeCodeRuntime.mock.calls[0]?.[0].tools).toEqual(tools);
    }
  );

  it('refuses a model the harness cannot drive before any container exists', async () => {
    m.modelSpec = 'openai/gpt-6.1-sol';
    const f = await failureOf(runAgentTask({ request: request() }));
    expect(f.type).toBe('HARNESS_UNSUPPORTED_MODEL');
    expect(f.nonRetryable).toBe(true);
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it('relays the agent’s MCP connection to the harness, and closes the runtime after the turn', async () => {
    const target = { url: 'https://mcp.example/mcp' };
    vi.mocked(resolveAgentMcpUrl).mockResolvedValueOnce(target as never);
    const close = vi.fn(async () => {});
    m.claudeCodeRuntime.mockImplementation(() => ({
      close,
      runTurn: async () => ({ text: 'done', toolCallCount: 0 }),
    }));

    await runAgentTask({ request: request() });

    // The agent resolves with no team; its connection is checked against the repository's.
    expect(resolveAgentMcpUrl).toHaveBeenCalledWith(
      'contentWriter',
      expect.not.objectContaining({ teamId: expect.anything() }),
      expect.objectContaining({ tenant: expect.objectContaining({ teamId: 'team-1' }) })
    );
    expect(m.claudeCodeRuntime.mock.calls[0]?.[0]).toMatchObject({ mcp: target });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('debits each call the harness finishes, and reports the whole turn’s cost', async () => {
    m.claudeCodeRuntime.mockImplementation(() => ({
      runTurn: async (input: { onCallSpent: (s: unknown) => Promise<void> }) => {
        // The runtime hands each completed call to the turn's per-call accounting.
        await input.onCallSpent([
          { modelSpec: 'anthropic/x', usage: { inputTokens: 100, outputTokens: 20 } },
        ]);
        return { steps: 2, text: 'harness done', toolCallCount: 1, usageByModel: [] };
      },
    }));

    const result = await runAgentTask({ request: request() });

    expect(m.recordUsage).toHaveBeenCalledWith(
      'wf-1',
      'contentWriter',
      { inputTokens: 100, outputTokens: 20 },
      'llm.agent_run',
      'anthropic/x'
    );
    // Once before the turn, once after the call.
    expect(m.assertBudget).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ costUsd: 0.25, text: 'harness done' });
  });

  it('stops with the budget failure a call’s debit raised, publishing nothing', async () => {
    const budget = Object.assign(new Error('Budget already exhausted'), {
      type: 'BUDGET_EXCEEDED',
    });
    m.claudeCodeRuntime.mockImplementation(() => ({
      runTurn: (input: { onCallSpent: (s: unknown) => Promise<void> }) =>
        input.onCallSpent([
          { modelSpec: 'anthropic/x', usage: { inputTokens: 1, outputTokens: 1 } },
        ]),
    }));
    m.assertBudget.mockResolvedValueOnce(undefined).mockRejectedValueOnce(budget);
    await expect(
      runAgentTask({
        request: request({ payload: { agentRef: 'contentWriter', deliver: 'branch' } }),
      })
    ).rejects.toBe(budget);
    expect(m.push).not.toHaveBeenCalled();
    expect(m.agentWs.destroy).toHaveBeenCalled();
  });

  it('a wall-clocked harness run is still gated and published', async () => {
    m.harnessTurn.mockResolvedValue({ stoppedReason: 'wall_clock', toolCallCount: 1 });
    const result = await runAgentTask({
      request: request({ payload: { agentRef: 'contentWriter', deliver: 'branch' } }),
    });
    expect(result).toMatchObject({ gate: 'passed', stoppedReason: 'wall_clock' });
    expect(m.push).toHaveBeenCalledTimes(1);
  });

  it('a harness failure publishes nothing and still cleans up', async () => {
    m.harnessTurn.mockRejectedValue(new Error('Claude Code ended with error_during_execution'));
    await expect(
      runAgentTask({
        request: request({ payload: { agentRef: 'contentWriter', deliver: 'branch' } }),
      })
    ).rejects.toThrow('error_during_execution');
    expect(m.push).not.toHaveBeenCalled();
    expect(m.agentWs.destroy).toHaveBeenCalled();
    expect(m.persist).toHaveBeenCalledTimes(1);
  });
});

// A failing assertion must not leak a spy on AgentTracer into the next test.
afterEach(() => {
  vi.restoreAllMocks();
});

describe('ask and resume', () => {
  const BRANCH = 'auto/agent-0a1b2c3d111122223333444455556666';
  const deliver = request({ payload: { agentRef: 'contentWriter', deliver: 'draft_pr' } });
  const surface = (extra: Record<string, unknown> = {}) => ({
    agentKey: 'contentWriter',
    branch: BRANCH,
    kind: 'runAgentTask',
    ...extra,
  });

  beforeEach(() => {
    m.runtime = 'claude-code';
  });

  it('does not offer the question tool unless the input allows pausing', async () => {
    await runAgentTask({ request: request() });
    expect(m.claudeCodeRuntime.mock.calls[0]?.[0]).not.toHaveProperty('allowPause');
  });

  it('offers it to a Claude Code run that may pause, and not to the Mastra loop', async () => {
    await runAgentTask({ allowPause: true, request: request() });
    expect(m.claudeCodeRuntime.mock.calls[0]?.[0]).toMatchObject({ allowPause: true });

    // Other runtimes cannot ask: the run goes on unattended and returns a result.
    m.runtime = null;
    vi.mocked(createWorkspace)
      .mockReset()
      .mockResolvedValueOnce(m.agentWs as never);
    const result = await runAgentTask({ allowPause: true, request: request() });
    expect(m.runAgent).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ text: 'done' });
  });

  it('stops at a question: nothing is delivered, and both containers follow their lifecycle', async () => {
    m.harnessTurn.mockResolvedValueOnce({
      needsInput: QUESTIONS,
      steps: 2,
      text: 'which db?',
      toolCallCount: 1,
      usageByModel: [{ modelSpec: 'anthropic/x', usage: { inputTokens: 10, outputTokens: 5 } }],
    });

    const result = await runAgentTask({ allowPause: true, request: deliver });

    expect(result).toMatchObject({
      needsInput: {
        questions: QUESTIONS,
        resume: {
          snapshot: { artifactId: 'art-9' },
          surface: { agentKey: 'contentWriter', branch: BRANCH, kind: 'runAgentTask' },
        },
      },
    });
    expect(snapshotWorkingTree).toHaveBeenCalledWith(m.agentWs, {
      runId: 'run-1',
      startSha: 'base-sha',
    });
    // No trusted container, no import, gate, push or pull request.
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    expect(m.importTree).not.toHaveBeenCalled();
    expect(m.gate).not.toHaveBeenCalled();
    expect(m.push).not.toHaveBeenCalled();
    expect(m.createPr).not.toHaveBeenCalled();
    // Usage already recorded stays recorded; the trace persists; the agent container goes.
    expect(m.recordUsage).toHaveBeenCalledTimes(1);
    expect(m.persist).toHaveBeenCalledTimes(1);
    expect(m.agentWs.destroy).toHaveBeenCalledTimes(1);
    expect(traceEvents().map((e) => e.toolName)).toContain('agent.paused');
  });

  it('restores the tree before the first turn, puts the answers in its prompt, then delivers as usual', async () => {
    const result = await runAgentTask({
      allowPause: true,
      request: deliver,
      resumeInput: resumeInputFor(surface()),
    });

    expect(restoreWorkingTree).toHaveBeenCalledWith(
      m.agentWs,
      expect.objectContaining({ artifactId: 'art-1' })
    );
    // The agent's container is cut from the commit the tree was saved against, not the
    // branch tip; delivery's fresh container is cut from the run's base as for any run.
    expect(vi.mocked(createWorkspace).mock.calls[0]?.[4]).toBe('a'.repeat(40));
    expect(vi.mocked(restoreWorkingTree).mock.invocationCallOrder[0]).toBeLessThan(
      m.harnessTurn.mock.invocationCallOrder[0] ?? 0
    );
    const user = m.harnessTurn.mock.calls[0]?.[0].user as string;
    expect(user).toContain('fix the typo');
    expect(user).toContain('[answers: begin]');
    expect(user).toContain('| Postgres');
    // The restored work is judged from a fresh container like any other run's.
    expect(m.importTree).toHaveBeenCalledWith(m.agentWs, m.trustedWs);
    expect(m.gate).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ gate: 'passed' });
    expect(traceEvents().map((e) => e.toolName)).toContain('agent.resumed');
  });

  it('does not re-run admission on a resumed activity, so a cap lowered meanwhile cannot refuse it', async () => {
    m.settings['workspace.agentRunMaxConcurrentPerTeam'] = 1;
    m.slots = [
      { launchedAt: new Date(1), teamId: 'team-1', workflowId: 'older' },
      { launchedAt: new Date(2), teamId: 'team-1', workflowId: 'wf-1' },
    ];
    const result = await runAgentTask({ request: deliver, resumeInput: resumeInputFor(surface()) });
    expect(result).toMatchObject({ gate: 'passed' });
  });

  it('still honours the kill switch on a resumed activity', async () => {
    m.settings['workspace.agentRunMaxConcurrentPerTeam'] = 0;
    const f = await failureOf(
      runAgentTask({ request: deliver, resumeInput: resumeInputFor(surface()) })
    );
    expect(f.type).toBe('AGENT_RUNS_DISABLED');
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it('carries steps and elapsed time out of a pause', async () => {
    m.harnessTurn.mockResolvedValueOnce({
      needsInput: QUESTIONS,
      steps: 4,
      text: 'which db?',
      toolCallCount: 1,
      usageByModel: [],
    });
    const result = (await runAgentTask({ allowPause: true, request: deliver })) as unknown as {
      needsInput: { resume: { surface: Record<string, unknown> } };
    };
    expect(result.needsInput.resume.surface).toMatchObject({ usedSteps: 4 });
    expect(result.needsInput.resume.surface.usedElapsedMs).toEqual(expect.any(Number));
  });

  it('enforces the step and wall-clock caps across rounds, and reports cumulative steps', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const result = await runAgentTask({
      request: deliver,
      resumeInput: resumeInputFor(surface({ usedElapsedMs: 600_000, usedSteps: 7 })),
    });
    expect(m.claudeCodeRuntime.mock.calls[0]?.[0]).toMatchObject({ maxTurns: 50 - 7 });
    expect(timeout).toHaveBeenCalledWith(1_800_000 - 600_000);
    // The harness took 6 steps this round, after 7 in the first.
    expect(result).toMatchObject({ steps: 13 });
    timeout.mockRestore();
  });

  it('starts a state without usage at zero, and never hands the loop less than one step and one second', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await runAgentTask({ request: deliver, resumeInput: resumeInputFor(surface()) });
    expect(m.claudeCodeRuntime.mock.calls[0]?.[0]).toMatchObject({ maxTurns: 50 });
    expect(timeout).toHaveBeenCalledWith(1_800_000);

    m.claudeCodeRuntime.mockClear();
    vi.mocked(createWorkspace)
      .mockReset()
      .mockResolvedValueOnce(m.agentWs as never)
      .mockResolvedValueOnce(m.trustedWs as never);
    await runAgentTask({
      request: deliver,
      resumeInput: resumeInputFor(surface({ usedElapsedMs: 9_999_999, usedSteps: 500 })),
    });
    expect(m.claudeCodeRuntime.mock.calls[0]?.[0]).toMatchObject({ maxTurns: 1 });
    expect(timeout).toHaveBeenLastCalledWith(1000);
    timeout.mockRestore();
  });

  it.each([
    ['another surface', surface({ kind: 'runAgentNode' })],
    ['another agent', surface({ agentKey: 'planner' })],
    ['another branch', surface({ branch: 'auto/agent-other' })],
  ])('refuses a state from %s before cloning, without retrying', async (_name, state) => {
    const f = await failureOf(
      runAgentTask({ request: deliver, resumeInput: resumeInputFor(state) })
    );
    expect(f).toMatchObject({ nonRetryable: true, type: 'NEEDS_INPUT_RESTORE_FAILED' });
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(m.harnessTurn).not.toHaveBeenCalled();
  });
});

describe('withholdMcp (the follow-up of an orchestration child)', () => {
  const MCP = { url: 'https://mcp.example/mcp' };
  const core = (over: Record<string, unknown> = {}) =>
    runAgentTaskCore({
      allowWorkflowChanges: false,
      baseBranch: 'main',
      baseCtx: { orgId: 'org-1', teamId: 'team-1' },
      branch: 'auto/prfb-9-777',
      commitMessage: 'auto: follow-up',
      deliver: 'push',
      effective: { maxSteps: 10, maxWallClockSeconds: 600 },
      key: 'contentWriter',
      prompt: 'fix it',
      repo: { id: 'repo-1', teamId: 'team-1' },
      ...over,
    } as never);
  const withheld = () =>
    traceEvents().filter((e) => e.toolName === 'agent.mcp_withheld') as unknown as Array<{
      outputJson: unknown;
    }>;

  describe.each([['mastra'], ['claude-code']])('on the %s loop', (runtime) => {
    beforeEach(() => {
      m.runtime = runtime;
      m.toolKeys = ['mcp'];
      vi.mocked(resolveAgentMcpUrl).mockResolvedValue(MCP as never);
      vi.mocked(loadMcpTools).mockResolvedValue({
        close: vi.fn(async () => {}),
        tools: { srv__write: { id: 'srv__write' } },
      } as never);
    });

    it('binds no MCP tool and records the withholding once', async () => {
      await core({ withholdMcp: true });
      expect(loadMcpTools).not.toHaveBeenCalled();
      expect(resolveAgentMcpUrl).not.toHaveBeenCalled();
      if (runtime === 'mastra') {
        const spec = m.runAgent.mock.calls[0]?.[0] as { tools?: Record<string, unknown> };
        expect(spec.tools ?? {}).not.toHaveProperty('srv__write');
      } else {
        expect(m.claudeCodeRuntime.mock.calls[0]?.[0].mcp ?? null).toBeNull();
      }
      expect(withheld()).toHaveLength(1);
      expect(withheld()[0]?.outputJson).toEqual({ reason: 'orchestration_followup' });
    });

    it('still binds the agent’s MCP connection without the flag', async () => {
      await core();
      expect(withheld()).toHaveLength(0);
      if (runtime === 'mastra') {
        expect(loadMcpTools).toHaveBeenCalledTimes(1);
        const spec = m.runAgent.mock.calls[0]?.[0] as { tools?: Record<string, unknown> };
        expect(spec.tools).toHaveProperty('srv__write');
      } else {
        expect(m.claudeCodeRuntime.mock.calls[0]?.[0]).toMatchObject({ mcp: MCP });
      }
    });
  });
});

describe("the launcher's push permission and MCP reach", () => {
  const deliver = (d: 'none' | 'branch') =>
    request({ payload: { agentRef: 'contentWriter', deliver: d } });

  it('asks before the clone and again before the push, for the run’s own launcher', async () => {
    guards.launcherOf.mockResolvedValueOnce({ kind: 'user', userId: 'launcher-9' });
    const order: string[] = [];
    guards.mayPush.mockImplementation(async (args: { stage: string }) => {
      order.push(`check:${args.stage}`);
    });
    m.push.mockImplementationOnce(async () => {
      order.push('push');
    });
    await runAgentTask({ request: deliver('branch') });
    expect(order).toEqual(['check:start', 'check:push', 'push']);
    // The first check runs before any container exists, the second after both.
    const workspaces = vi.mocked(createWorkspace).mock.invocationCallOrder;
    expect(guards.mayPush.mock.invocationCallOrder[0]).toBeLessThan(workspaces[0] as number);
    expect(guards.mayPush.mock.invocationCallOrder[1]).toBeGreaterThan(workspaces[1] as number);
    expect(guards.mayPush.mock.calls[0]?.[0]).toMatchObject({
      launcher: { kind: 'user', userId: 'launcher-9' },
      repo: expect.objectContaining({ id: expect.any(String) }),
    });
    guards.mayPush.mockImplementation(async () => {});
  });

  it('refuses PUSH_PERMISSION_REQUIRED before any container exists, and never pushes', async () => {
    guards.mayPush.mockRejectedValueOnce(
      ApplicationFailure.nonRetryable('no push', 'PUSH_PERMISSION_REQUIRED')
    );
    await expect(runAgentTask({ request: deliver('branch') })).rejects.toMatchObject({
      type: 'PUSH_PERMISSION_REQUIRED',
    });
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(m.push).not.toHaveBeenCalled();
  });

  it('does not ask for deliver: none', async () => {
    await runAgentTask({ request: deliver('none') });
    expect(guards.mayPush).not.toHaveBeenCalled();
  });

  it('drops MCP on both loops and says so when the launcher cannot reach it', async () => {
    m.toolKeys = ['mcp'];
    vi.mocked(resolveAgentMcpUrl).mockResolvedValue({ url: 'https://mcp.example/mcp' } as never);
    guards.planMcp.mockResolvedValueOnce({
      egressPolicy: 'open',
      egressRestrictedForMcp: false,
      mcp: 'dropped_unreachable',
      target: null,
    });
    const r = await runAgentTask({ request: deliver('none') });
    expect(resolveAgentMcpUrl).not.toHaveBeenCalled();
    expect(loadMcpTools).not.toHaveBeenCalled();
    expect(r).toMatchObject({ mcp: 'dropped_unreachable' });
    expect(r).not.toHaveProperty('mcpEgress');
  });

  it.each([['mastra'], ['claude-code']])(
    'binds only the planned connection on the %s loop, never one resolved later',
    async (runtime) => {
      m.runtime = runtime;
      m.toolKeys = ['mcp'];
      // The plan bound nothing (its check failed, say), so egress stayed open; a later resolution
      // that would now return a target must not bind it into that workspace.
      guards.planMcp.mockResolvedValueOnce({
        egressPolicy: 'open',
        egressRestrictedForMcp: false,
        mcp: 'none',
        target: null,
      });
      vi.mocked(resolveAgentMcpUrl).mockResolvedValue({ url: 'https://mcp.example/mcp' } as never);
      await runAgentTask({ request: deliver('none') });
      expect(resolveAgentMcpUrl).not.toHaveBeenCalled();
      expect(loadMcpTools).not.toHaveBeenCalled();
      if (runtime === 'claude-code') {
        expect(m.claudeCodeRuntime.mock.calls[0]?.[0]).toMatchObject({ mcp: null });
      }
    }
  );

  it('runs the workspace under the narrowed egress and notes it when MCP binds', async () => {
    egressPolicy.value = 'open';
    guards.planMcp.mockResolvedValueOnce({
      egressPolicy: 'restricted',
      egressRestrictedForMcp: true,
      mcp: 'bound',
      target: null,
    });
    const r = await runAgentTask({ request: deliver('branch') });
    expect(guards.planMcp.mock.calls.at(-1)?.[0]).toMatchObject({
      egressPolicy: 'open',
      tenant: expect.objectContaining({ launcher: { kind: 'user', userId: 'user-1' } }),
    });
    const calls = vi.mocked(createWorkspace).mock.calls;
    expect(calls[0]?.[6]).toMatchObject({ egressPolicy: 'restricted' });
    // The trusted container follows the narrowed policy: blocked, the git host only.
    expect(calls[1]?.[6]).toMatchObject({ egressPolicy: 'blocked' });
    expect(r).toMatchObject({ mcp: 'bound', mcpEgress: 'restricted' });
  });
});
