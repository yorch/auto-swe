import type { RepoWorkRequest } from '@auto-swe/shared/types/workflow';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  core: vi.fn(async () => ({
    baseSha: 'a'.repeat(40),
    diff: 'diff',
    filesChanged: [],
    headSha: 'c'.repeat(40),
    text: 'did it',
  })),
  findFire: vi.fn(async () => null as unknown),
  findPr: vi.fn(async () => null as unknown),
  findRepo: vi.fn(async () => null as unknown),
  findRun: vi.fn(async () => null as unknown),
  findRunWf: vi.fn(async () => null as unknown),
  logUsable: vi.fn(async () => true),
  prompts: [] as string[],
  settings: {
    'workspace.agentRunMaxConcurrentGlobal': 4,
    'workspace.agentRunMaxConcurrentPerTeam': 2,
    'workspace.agentRunMaxSteps': 10,
    'workspace.agentRunMaxWallClockSeconds': 7200,
  } as Record<string, unknown>,
  workflowId: 'prfb-wf-1' as string | undefined,
}));

vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    automationFire: { findFirst: m.findFire },
    connection: { findUniqueOrThrow: m.findRepo },
    pullRequest: { findFirst: m.findPr },
    workflowRun: { findFirst: m.findRun, findUnique: m.findRunWf },
  },
}));
vi.mock('@auto-swe/shared/config', () => ({
  resolveSettings: vi.fn(async (keys: string[]) =>
    Object.fromEntries(keys.map((k) => [k, m.settings[k]]))
  ),
}));
vi.mock('@temporalio/activity', async (orig) => ({
  ...(await orig<typeof import('@temporalio/activity')>()),
  activityInfo: () => {
    if (m.workflowId === undefined) {
      throw new Error('Activity context is not available');
    }
    return { workflowExecution: { workflowId: m.workflowId } };
  },
}));
vi.mock('../lib/activityContext.js', () => ({ persistActivityTrace: vi.fn(async () => true) }));
vi.mock('../lib/execUtils.js', () => ({
  withHeartbeat: (_l: string, p: Promise<unknown>) => p,
}));
vi.mock('../lib/config/contextLookup.js', () => ({
  currentRequestContext: vi.fn(async () => ({ orgId: 'org-1', teamId: 'team-1' })),
}));
vi.mock('../lib/ciLogGuard.js', async (orig) => {
  const real = await orig<typeof import('../lib/ciLogGuard.js')>();
  return { ...real, ciLogIsUsable: m.logUsable };
});
vi.mock('./runAgentTask.js', () => ({
  runAgentTaskCore: vi.fn(async (args: { prompt: string }) => {
    m.prompts.push(args.prompt);
    return m.core();
  }),
}));
vi.mock('../lib/scm/index.js', () => ({
  getScmProvider: () => ({}),
  toRepoRef: () => ({ organizationName: 'acme', repoName: 'api' }),
}));

import { type GatherResult, runAgentPrFeedbackTask } from './prFeedback.js';
import { runAgentTaskCore } from './runAgentTask.js';

const CONN = '11111111-1111-4111-8111-111111111111';
const WID = 'prfb-wf-1';

const request = (): RepoWorkRequest =>
  ({
    description: 'WEBHOOK TEXT THAT MUST NOT REACH THE PROMPT',
    externalTicketId: 'prfb-9-777',
    payload: {
      baseBranch: 'feature/work',
      connectionId: CONN,
      feedbackEventId: '777',
      feedbackEventKind: 'issue_comment',
      feedbackOrigin: 'agent_run',
      feedbackTrigger: 'command',
      pullRequestNumber: 9,
    },
    repoId: CONN,
    workRequestId: 'wr-1',
  }) as unknown as RepoWorkRequest;

const gather = (over: Record<string, unknown> = {}): GatherResult =>
  ({
    agentRef: 'impl',
    brief: '<review-feedback>T1 fix</review-feedback>',
    headRef: 'feature/work',
    headSha: 'a'.repeat(40),
    origin: 'agent_run',
    originalTask: 'the original task',
    workBranch: 'auto/prfb-9-777',
    ...over,
  }) as unknown as GatherResult;

function base() {
  m.findRunWf.mockResolvedValue({
    template: { name: 'address-pr-feedback', teamId: null },
    templateId: 't1',
  });
  m.findFire.mockResolvedValue({
    source: 'github.pull_request.feedback',
    temporalWorkflowId: WID,
  });
  m.findPr.mockResolvedValue({ workflow: { temporalWorkflowId: 'wf-original' } });
  m.findRun.mockResolvedValue({
    template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
    workRequest: { description: 'the original task', payload: { agentRef: 'impl' } },
  });
  m.findRepo.mockResolvedValue({ id: CONN });
}

beforeEach(() => {
  for (const f of Object.values(m)) {
    if (typeof f === 'function' && 'mockReset' in f) {
      f.mockReset();
    }
  }
  m.prompts.length = 0;
  m.settings = {
    'workspace.agentRunMaxConcurrentGlobal': 4,
    'workspace.agentRunMaxConcurrentPerTeam': 2,
    'workspace.agentRunMaxSteps': 10,
    'workspace.agentRunMaxWallClockSeconds': 7200,
  };
  m.logUsable.mockResolvedValue(true);
  m.workflowId = WID;
  m.core.mockResolvedValue({
    baseSha: 'a'.repeat(40),
    diff: 'diff',
    filesChanged: [],
    headSha: 'c'.repeat(40),
    text: 'did it',
  });
});

describe('runAgentPrFeedbackTask — checks', () => {
  it('runs only under the GLOBAL built-in template', async () => {
    base();
    m.findRunWf.mockResolvedValue({ template: { name: 'other', teamId: null } });
    await expect(
      runAgentPrFeedbackTask({ gather: gather(), request: request() })
    ).rejects.toMatchObject({ type: 'PR_FEEDBACK_NOT_FEEDBACK_TEMPLATE' });
    m.findRunWf.mockResolvedValue({ template: { name: 'address-pr-feedback', teamId: 't' } });
    await expect(
      runAgentPrFeedbackTask({ gather: gather(), request: request() })
    ).rejects.toMatchObject({ type: 'PR_FEEDBACK_NOT_FEEDBACK_TEMPLATE' });
  });
  it('runs only in the automation’s run', async () => {
    base();
    m.findFire.mockResolvedValue(null);
    await expect(
      runAgentPrFeedbackTask({ gather: gather(), request: request() })
    ).rejects.toMatchObject({ type: 'PR_FEEDBACK_NOT_AUTOMATION_RUN' });
  });
  it('refuses an agentRef the original run did not use, and a non-agent PR', async () => {
    base();
    m.findRun.mockResolvedValue({
      template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
      workRequest: { description: 't', payload: { agentRef: 'different' } },
    });
    await expect(
      runAgentPrFeedbackTask({ gather: gather(), request: request() })
    ).rejects.toMatchObject({ type: 'PR_FEEDBACK_NOT_AGENT_RUN' });
    await expect(
      runAgentPrFeedbackTask({ gather: gather({ origin: 'workflow' }), request: request() })
    ).rejects.toMatchObject({ type: 'PR_FEEDBACK_NOT_AGENT_RUN' });
  });
  it('refuses a non-launchable key and a zero ceiling', async () => {
    base();
    m.findRun.mockResolvedValue({
      template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
      workRequest: { description: 't', payload: { agentRef: 'ciTriager' } },
    });
    await expect(
      runAgentPrFeedbackTask({ gather: gather({ agentRef: 'ciTriager' }), request: request() })
    ).rejects.toMatchObject({ type: 'AGENT_NOT_LAUNCHABLE' });
    m.findRun.mockResolvedValue({
      template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
      workRequest: { description: 't', payload: { agentRef: 'impl' } },
    });
    m.settings['workspace.agentRunMaxConcurrentPerTeam'] = 0;
    await expect(
      runAgentPrFeedbackTask({ gather: gather(), request: request() })
    ).rejects.toMatchObject({ type: 'AGENT_RUNS_DISABLED' });
  });
});

describe('runAgentPrFeedbackTask — a scoped writer’s follow-up', () => {
  const originalWith = (payload: Record<string, unknown>) =>
    m.findRun.mockResolvedValue({
      template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
      workRequest: { description: 'the original task', payload: { agentRef: 'impl', ...payload } },
    });

  it('copies the original run’s path scopes, and never its orchestration id', async () => {
    base();
    originalWith({
      orchestrationId: '0b1c2d3e-0000-4000-8000-000000000001',
      pathScopes: ['docs/**'],
    });
    await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    const args = vi.mocked(runAgentTaskCore).mock.calls.at(-1)?.[0] as unknown as Record<
      string,
      unknown
    >;
    expect(args.pathScopes).toEqual(['docs/**']);
    expect(args).not.toHaveProperty('orchestrationId');
    expect(args).not.toHaveProperty('orchestrated');
    expect(args).not.toHaveProperty('steeringRunId');
    // Without the guard an orchestration child's run had, its follow-up binds no MCP at all.
    expect(args.withholdMcp).toBe(true);
  });

  it('acts for the person the original run acted for, and for nobody when it had none', async () => {
    base();
    m.findRun.mockResolvedValue({
      launchedById: 'user-original',
      template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
      workRequest: { description: 'the original task', payload: { agentRef: 'impl' } },
    });
    await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    expect(vi.mocked(runAgentTaskCore).mock.calls.at(-1)?.[0]).toMatchObject({
      launcher: { kind: 'user', userId: 'user-original' },
    });
    base();
    await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    expect(vi.mocked(runAgentTaskCore).mock.calls.at(-1)?.[0]).toMatchObject({
      launcher: { kind: 'none' },
    });
  });

  it('does not withhold MCP from a plain agent run’s follow-up', async () => {
    base();
    originalWith({ pathScopes: ['docs/**'] });
    await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    const args = vi.mocked(runAgentTaskCore).mock.calls.at(-1)?.[0] as unknown as Record<
      string,
      unknown
    >;
    expect(args).not.toHaveProperty('withholdMcp');
  });

  it('leaves a direct agent run’s follow-up unscoped', async () => {
    base();
    await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    const args = vi.mocked(runAgentTaskCore).mock.calls.at(-1)?.[0] as unknown as Record<
      string,
      unknown
    >;
    expect(args).not.toHaveProperty('pathScopes');
  });

  it.each([['docs/**'], [{ glob: 'x' }], [[1, 2]]])(
    'fails closed on unreadable scopes %j instead of running unscoped',
    async (bad) => {
      base();
      originalWith({ pathScopes: bad });
      await expect(
        runAgentPrFeedbackTask({ gather: gather(), request: request() })
      ).rejects.toMatchObject({ nonRetryable: true, type: 'PR_FEEDBACK_SCOPES_UNREADABLE' });
      expect(runAgentTaskCore).not.toHaveBeenCalled();
    }
  );
});

describe('runAgentPrFeedbackTask — prompt and CI logs', () => {
  it('prompts with the original task + fenced brief; never request.description', async () => {
    base();
    const r = await runAgentPrFeedbackTask({
      gather: gather(),
      knowledgeBases: false,
      request: request(),
    });
    expect(runAgentTaskCore).toHaveBeenLastCalledWith(
      expect.objectContaining({ knowledgeBases: false })
    );
    expect(r.codeResult.branch).toBe('auto/prfb-9-777');
    const prompt = m.prompts[0];
    expect(prompt).toContain('the original task');
    expect(prompt).toContain('<review-feedback>');
    expect(prompt).not.toContain('WEBHOOK TEXT THAT MUST NOT REACH THE PROMPT');
  });
  it('refuses unusable CI logs and fences usable ones', async () => {
    base();
    m.logUsable.mockResolvedValue(false);
    await expect(
      runAgentPrFeedbackTask({ ciLogs: 'some log', gather: gather(), request: request() })
    ).rejects.toMatchObject({ type: 'CI_LOGS_REFUSED' });
    m.logUsable.mockResolvedValue(true);
    await runAgentPrFeedbackTask({ ciLogs: 'some log', gather: gather(), request: request() });
    expect(m.prompts[0]).toContain('<ci-logs>');
  });
});

describe('runAgentPrFeedbackTask — the original run’s models and adversary', () => {
  const originalWith = (payload: Record<string, unknown>) =>
    m.findRun.mockResolvedValue({
      template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
      workRequest: { description: 'the original task', payload: { agentRef: 'impl', ...payload } },
    });
  const coreArgs = () =>
    vi.mocked(runAgentTaskCore).mock.calls.at(-1)?.[0] as unknown as Record<string, unknown>;

  it('keeps the original worker model and adversary request while they are allowed', async () => {
    base();
    m.settings['models.selectableAllowlist'] = ['openai/gpt-cheap', 'anthropic/opus-adv'];
    originalWith({
      adversary: { model: 'anthropic/opus-adv', rounds: 1 },
      model: 'openai/gpt-cheap',
    });
    await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    expect(coreArgs()).toMatchObject({
      adversary: {
        followUp: { adversaryModelFellBack: false },
        request: { model: 'anthropic/opus-adv', rounds: 1 },
      },
      modelOverride: 'openai/gpt-cheap',
    });
    expect(coreArgs()).not.toHaveProperty('modelFallbacks');
  });

  it('falls back to the agent’s defaults for models no longer allowed', async () => {
    base();
    m.settings['models.selectableAllowlist'] = [];
    originalWith({ adversary: { model: 'anthropic/opus-adv' }, model: 'openai/gpt-cheap' });
    await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    expect(coreArgs()).not.toHaveProperty('modelOverride');
    expect(coreArgs()).toMatchObject({
      adversary: { followUp: { adversaryModelFellBack: true }, request: {} },
      modelFallbacks: [
        { requested: 'openai/gpt-cheap', side: 'worker' },
        { requested: 'anthropic/opus-adv', side: 'adversary' },
      ],
    });
  });

  it('asks for the version’s own pairing when the original named no adversary', async () => {
    base();
    await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    expect(coreArgs().adversary).toEqual({ followUp: { adversaryModelFellBack: false } });
  });

  it('returns the follow-up’s adversary outcome', async () => {
    base();
    const adversary = {
      agentKey: 'adversarialReviewer',
      findings: [],
      modelSpec: 'anthropic/adv',
      roundsAllowed: 2,
      roundsRun: 1,
      status: 'approved',
      workerModelSpec: 'anthropic/x',
    };
    m.core.mockResolvedValue({
      adversary,
      baseSha: 'a'.repeat(40),
      diff: 'diff',
      filesChanged: [],
      headSha: 'c'.repeat(40),
      text: 'did it',
    } as never);
    const r = await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    expect(r.adversary).toEqual(adversary);
  });
});

describe('runAgentPrFeedbackTask — the original run’s agent version', () => {
  it('passes the original run’s run-start pin for the agent', async () => {
    base();
    m.findRun.mockResolvedValue({
      agentVersions: { impl: 4, other: 9 },
      template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
      workRequest: { description: 'the original task', payload: { agentRef: 'impl' } },
    });
    await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    const args = vi.mocked(runAgentTaskCore).mock.calls.at(-1)?.[0] as unknown as Record<
      string,
      unknown
    >;
    expect(args.originalVersion).toBe(4);
    // The adversary resolves at the original run's pin for its own key.
    expect(args.originalPins).toEqual({ impl: 4, other: 9 });
  });

  it('passes the Agent rows the original run recorded, so an ORGANIZATION override is reproduced', async () => {
    base();
    m.findRun.mockResolvedValue({
      agentResolutions: {
        adversarialReviewer: {
          id: '0b1c2d3e-0000-4000-8000-0000000000a3',
          scope: 'GLOBAL',
          version: 1,
        },
        impl: { id: '0b1c2d3e-0000-4000-8000-0000000000a1', scope: 'ORGANIZATION', version: 2 },
        junk: 'not a record',
      },
      agentVersions: { impl: 4 },
      template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
      workRequest: { description: 'the original task', payload: { agentRef: 'impl' } },
    });
    await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    const args = vi.mocked(runAgentTaskCore).mock.calls.at(-1)?.[0] as unknown as Record<
      string,
      unknown
    >;
    expect(args.originalResolutions).toEqual({
      adversarialReviewer: {
        id: '0b1c2d3e-0000-4000-8000-0000000000a3',
        scope: 'GLOBAL',
        version: 1,
      },
      impl: { id: '0b1c2d3e-0000-4000-8000-0000000000a1', scope: 'ORGANIZATION', version: 2 },
    });
  });

  it('passes no original version when the original run pinned none', async () => {
    base();
    await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    const args = vi.mocked(runAgentTaskCore).mock.calls.at(-1)?.[0] as unknown as Record<
      string,
      unknown
    >;
    expect(args).not.toHaveProperty('originalVersion');
    // A run from before the record existed: no rows, so the pins decide.
    expect(args.originalResolutions).toEqual({});
  });
  it('reproduces the record, runtimes and plugins of the execution that opened the pull request', async () => {
    base();
    m.findPr.mockResolvedValue({
      temporalRunId: 'exec-1',
      workflow: { temporalWorkflowId: 'wf-original' },
    });
    m.findRun.mockResolvedValue({
      agentResolutions: {
        __execution: 'exec-1',
        impl: { id: '0b1c2d3e-0000-4000-8000-0000000000a1', scope: 'ORGANIZATION', version: 2 },
      },
      agentRuntimes: { impl: 'claude-code' },
      harnessProfileVersions: { __execution: 'exec-1' },
      template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
      temporalRunId: 'exec-1',
      workRequest: { description: 'the original task', payload: { agentRef: 'impl' } },
    });
    await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    const args = vi.mocked(runAgentTaskCore).mock.calls.at(-1)?.[0] as unknown as Record<
      string,
      unknown
    >;
    expect(args.originalResolutions).toEqual({
      impl: { id: '0b1c2d3e-0000-4000-8000-0000000000a1', scope: 'ORGANIZATION', version: 2 },
    });
    expect(args.originalRunPins).toMatchObject({
      agentRuntimes: { impl: 'claude-code' },
      pinFallbacks: [],
      resolutionsMismatch: false,
    });
  });

  it('falls back to the pins when the record belongs to a later execution, and says so', async () => {
    base();
    m.findPr.mockResolvedValue({
      temporalRunId: 'exec-1',
      workflow: { temporalWorkflowId: 'wf-original' },
    });
    m.findRun.mockResolvedValue({
      agentResolutions: {
        __execution: 'exec-2',
        impl: { id: '0b1c2d3e-0000-4000-8000-0000000000a1', scope: 'ORGANIZATION', version: 2 },
      },
      agentRuntimes: { impl: 'claude-code' },
      template: { name: 'Agent Run', origin: 'system:agent-run', teamId: null },
      temporalRunId: 'exec-0',
      workRequest: { description: 'the original task', payload: { agentRef: 'impl' } },
    });
    await runAgentPrFeedbackTask({ gather: gather(), request: request() });
    const args = vi.mocked(runAgentTaskCore).mock.calls.at(-1)?.[0] as unknown as Record<
      string,
      unknown
    >;
    expect(args.originalResolutions).toEqual({});
    expect(args.originalRunPins).toMatchObject({
      pinFallbacks: [{ pins: 'agentRuntimes', reason: 'execution_mismatch' }],
      resolutionsMismatch: true,
    });
    expect(args.originalRunPins).not.toHaveProperty('agentRuntimes');
  });
});
