import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Org spend comes from the mock's `orgMonthlyUsage` row (see test/billingMock.ts).
vi.mock('@auto-swe/shared/lib/billing', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...(await import('../test/billingMock.js')),
}));

const cfg = vi.hoisted(() => ({
  egressCeiling: 'open' as 'open' | 'restricted' | 'blocked',
  /** The platform PAT the launch preflight finds; null is "none configured". */
  githubToken: 'ghp_platform' as string | null,
  hostsOk: true,
  /**
   * The push-permission decision a delivering launch gets. Permitted unless a test is about the
   * refusal; the decision itself is unit-tested in `repoAccessGate.test.ts`.
   */
  push: { allowed: true, reason: 'permitted' } as
    | { allowed: true; reason: 'permitted' | 'waived' }
    | { allowed: false; refusal: string; message: string },
  pushCalls: [] as unknown[],
  /** The repository's owner and name; `your-org/your-repo` is the seeded placeholder. */
  repoIdentity: { organizationName: 'acme', repoName: 'api' },
  settings: {
    'mcp.agentRunAllowedDeliverModes': ['none', 'draft_pr'],
    'mcp.maxConcurrentRuns': 2,
    'mcp.writeCallsPerMinute': 100,
    'mcp.writeToolsEnabled': true,
    // The request's repo-access gate is resolved from the same registry.
    'repoAccess.mode': 'off',
    'repoAccess.staleAfterHours': 24,
    'workspace.agentRunMaxConcurrentGlobal': 4,
    'workspace.agentRunMaxConcurrentPerTeam': 2,
    'workspace.agentRunMaxSteps': 50,
    'workspace.agentRunMaxWallClockSeconds': 1800,
    'workspace.setupEgressPolicy': 'inherit',
  } as Record<string, number | string | boolean | string[]>,
}));
vi.mock('@auto-swe/shared/config', () => ({
  resolveSetting: vi.fn(async () => cfg.egressCeiling),
  resolveSettings: vi.fn(async () => ({
    ...cfg.settings,
    'workspace.egressPolicy': cfg.egressCeiling,
  })),
}));
vi.mock('@auto-swe/shared/lib/connectionCredential', async (orig) => ({
  ...(await orig<typeof import('@auto-swe/shared/lib/connectionCredential')>()),
  repositoryHostsAllowed: vi.fn(async () =>
    cfg.hostsOk ? { ok: true } : { ok: false, url: 'https://evil.example' }
  ),
  resolveUserCredentialPolicy: vi.fn(async () => ({ enabled: false, hosts: [] })),
}));
vi.mock('@auto-swe/shared/lib/repoAccessGate', async (orig) => ({
  ...(await orig<typeof import('@auto-swe/shared/lib/repoAccessGate')>()),
  decidePushPermission: vi.fn(async (_prisma: unknown, input: unknown) => {
    cfg.pushCalls.push(input);
    return cfg.push;
  }),
}));
vi.mock('@auto-swe/shared/lib/systemConfig', () => ({
  resolveGitHubConfig: vi.fn(async () => ({
    apiUrl: 'https://api.github.com',
    appId: null,
    appInstallationId: null,
    appPrivateKey: null,
    authMode: null,
    baseUrl: 'https://github.com',
    token: cfg.githubToken,
  })),
  resolveWorkflowDefaults: vi.fn(async () => ({ branchPrefix: 'auto' })),
}));

import { __resetReconcileCacheForTests } from '@auto-swe/shared/lib/agentRunAdmission';
import {
  agentRunWorkflowId,
  createAgentRunLauncher,
  type OrchestrationChildSeam,
} from '../lib/agentRunLaunch.js';
import { resetMcpWriteRateLimit } from '../lib/mcpWriteGuard.js';
import { requireAuth, requireCaller } from '../plugins/auth.js';
import { agentRunRoutes } from './agentRuns.js';

// The model settings are per test; nothing carries over between them.
afterEach(() => {
  cfg.push = { allowed: true, reason: 'permitted' };
  cfg.pushCalls.length = 0;
  delete cfg.settings['models.selectableAllowlist'];
  delete cfg.settings['workspace.agentRunRuntime'];
});

const USER = 'user-1';
const REPO = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const TEMPLATE = 'tttttttt-1111-4111-8111-tttttttttttt';
const PREV_RUN = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const PREV_WORKFLOW_RUN = 'dddddddd-1111-4111-8111-dddddddddddd';

interface State {
  /** Who is a member of the owning team / a shared team. */
  ownerMembers: string[];
  sharedMembers: string[];
  role: string;
  installationActive: boolean;
  agents: Array<Record<string, unknown> & { scope: string; version: number }>;
  /** Rows answered for a named key instead of `agents` (the adversary, a model parent). */
  agentsByKey: Record<string, Array<Record<string, unknown>>>;
  templateInstalled: boolean;
  inFlight: Array<{ teamId: string; workflowId: string }>;
  /** Per workflow id: `finished` or `down`; anything else is running. */
  temporal: Record<string, 'finished' | 'down'>;
  closed: string[][];
  startFails: boolean;
  type: string;
  prevRun: unknown;
  prevTemplateOk: boolean;
  orgOverBudget: boolean;
  mcpInFlight: number;
  replayWorkRequestId: string | null;
  /** Runs inside the fake `startRunnableWorkflow`, to interleave with the start. */
  onStart: (() => void) | null;
}

describe('POST /api/v1/agent-runs', () => {
  let app: FastifyInstance;
  let s: State;
  let events: string[];
  let runInputs: Array<Record<string, unknown>>;
  let ledgers: Array<Record<string, unknown>>;
  let started: Array<{ id: string; input: Record<string, unknown> }>;
  let titled: Array<{ workRequestId: string }>;
  let titleFails: boolean;
  let agentQueries: Array<Record<string, unknown>>;

  beforeEach(async () => {
    __resetReconcileCacheForTests();
    cfg.hostsOk = true;
    cfg.egressCeiling = 'open';
    cfg.githubToken = 'ghp_platform';
    cfg.repoIdentity = { organizationName: 'acme', repoName: 'api' };
    resetMcpWriteRateLimit();
    cfg.settings['workspace.agentRunMaxConcurrentGlobal'] = 4;
    cfg.settings['workspace.agentRunMaxConcurrentPerTeam'] = 2;
    cfg.settings['workspace.agentRunMaxSteps'] = 50;
    cfg.settings['workspace.agentRunMaxWallClockSeconds'] = 1800;
    s = {
      agents: [{ scope: 'GLOBAL', version: 3 }],
      agentsByKey: {},
      closed: [],
      inFlight: [],
      installationActive: true,
      mcpInFlight: 0,
      onStart: null,
      orgOverBudget: false,
      ownerMembers: [USER],
      prevRun: null,
      prevTemplateOk: true,
      replayWorkRequestId: null,
      role: 'ENGINEER',
      sharedMembers: [],
      startFails: false,
      templateInstalled: true,
      temporal: {},
      type: 'git_repo',
    };
    events = [];
    runInputs = [];
    ledgers = [];
    started = [];
    titled = [];
    titleFails = false;
    agentQueries = [];

    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.addHook('onRequest', async (request) => {
      if (request.headers['x-test-mcp']) {
        request.mcpBridge = { clientId: 'test', consentId: 'test', scopes: ['mcp:write'] };
      }
    });
    app.decorate('auth', {
      verifyAccessToken: () => ({ exp: 9999999999, iat: 0, role: s.role, sub: USER }),
    } as unknown as never);

    const prisma = {
      $executeRaw: async () => 1,
      $queryRaw: async () => [{ id: REPO }],
      $transaction: async (arg: unknown) =>
        typeof arg === 'function' ? arg(prisma) : Promise.all(arg as Promise<unknown>[]),
      activeWorkflow: {
        count: async () => {
          events.push('mcp-cap');
          return s.mcpInFlight;
        },
        create: async ({ data }: { data: Record<string, unknown> }) => {
          events.push('ledger');
          ledgers.push(data);
          return { id: 'aw-1', ...data };
        },
        delete: async () => {
          events.push('ledger-deleted');
          return {};
        },
        findMany: async () =>
          s.inFlight.map((r) => ({
            currentStatus: 'IMPLEMENTING',
            repository: { teamId: r.teamId },
            temporalWorkflowId: r.workflowId,
            workRequest: { createdAt: new Date(1) },
          })),
        findUnique: async () =>
          s.replayWorkRequestId
            ? {
                workRequest: { requestedById: USER, requestPayload: runInputs[0]?.requestPayload },
                workRequestId: s.replayWorkRequestId,
              }
            : null,
        updateMany: async (args: { where: { temporalWorkflowId: { in: string[] } } }) => {
          s.closed.push(args.where.temporalWorkflowId.in);
          return { count: args.where.temporalWorkflowId.in.length };
        },
      },
      agent: {
        findMany: async (args: { where: { key?: unknown } }) => {
          agentQueries.push(args);
          const key = args.where.key;
          return typeof key === 'string' && s.agentsByKey[key] ? s.agentsByKey[key] : s.agents;
        },
      },
      auditLog: { create: async () => ({}) },
      connection: {
        findUnique: async () => ({
          githubApiUrl: null,
          githubUrl: null,
          id: REPO,
          installation: s.installationActive
            ? { host: '', installationId: 1, isActive: true }
            : { host: '', installationId: 1, isActive: false },
          isActive: true,
          ...cfg.repoIdentity,
          scmProvider: 'github',
          shares: s.sharedMembers.length
            ? [{ team: { memberships: s.sharedMembers.map((userId) => ({ userId })) } }]
            : [],
          team: {
            memberships: s.ownerMembers.map((userId) => ({ userId })),
            organization: { id: 'org-1', monthlyBudgetUsdCents: s.orgOverBudget ? 100 : null },
            orgId: 'org-1',
          },
          teamId: 'team-1',
          type: s.type,
        }),
      },
      knowledgeBase: { findMany: async () => [{ id: '11111111-1111-4111-8111-111111111111' }] },
      knowledgeBaseLink: { findMany: async () => [] },
      oauthClient: { findUnique: async () => null },
      organizationMembership: { findUnique: async () => ({ role: 'ORG_MEMBER' }) },
      orgMonthlyUsage: {
        findUnique: async () => (s.orgOverBudget ? { costUsdAccrued: 100 } : null),
      },
      runInput: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          events.push('runInput');
          runInputs.push(data);
          return { id: data.id, ...data };
        },
        findUnique: async () => s.prevRun,
      },
      user: { findUnique: async () => ({ id: USER, isActive: true, role: s.role }) },
      // No running worker reports an environment GitHub credential.
      workerEgressCapability: { findMany: async () => [] },
      workflowTemplate: {
        findFirst: async ({ where }: { where: Record<string, unknown> }) => {
          if (where.id !== undefined) {
            return s.prevTemplateOk ? { id: TEMPLATE } : null;
          }
          return s.templateInstalled ? { activeVersion: 2, id: TEMPLATE } : null;
        },
      },
    };
    app.decorate(
      'prisma',
      new Proxy(prisma, {
        get: (t, prop) => {
          if (
            !(prop in t) &&
            typeof prop === 'string' &&
            !['getter', 'setter', 'then'].includes(prop)
          ) {
            throw new Error(`test prisma mock has no ${prop}`);
          }
          return (t as Record<string | symbol, unknown>)[prop];
        },
      }) as unknown as never
    );
    app.decorate('temporal', {
      isWorkflowGone: async (id: string) => {
        if (s.temporal[id] === 'down') {
          throw new Error('temporal unreachable');
        }
        return s.temporal[id] === 'finished';
      },
      nameAgentRun: async (input: { workRequestId: string }) => {
        titled.push(input);
        if (titleFails) {
          throw new Error('temporal down');
        }
      },
      startRunnableWorkflow: async (id: string, input: Record<string, unknown>) => {
        events.push('start');
        s.onStart?.();
        if (s.startFails) {
          throw new Error('temporal down');
        }
        started.push({ id, input });
      },
    } as unknown as never);
    app.register(agentRunRoutes, { prefix: '/api/v1/agent-runs' });
    // A stand-in for the orchestration child route: the REAL launcher, driven with the
    // orchestration seam the route would pass.
    app.post('/__orchestration-child', { onRequest: requireAuth() }, async (request, reply) =>
      createAgentRunLauncher(app)(request, reply, {
        agent: 'contentWriter',
        budgetTier: 'STANDARD',
        caller: requireCaller(request),
        deliver: 'none',
        idempotencyKey: 'orch:turn-1',
        ...((request.body as { maxSteps?: number }).maxSteps
          ? { maxSteps: (request.body as { maxSteps: number }).maxSteps }
          : {}),
        orchestration: seam,
        prompt: 'look around',
        repoId: REPO,
      })
    );
    // The same, with a model and an adversary on the input: the seam must not pass them through.
    app.post(
      '/__orchestration-child-with-models',
      { onRequest: requireAuth() },
      async (request, reply) =>
        createAgentRunLauncher(app)(request, reply, {
          adversary: { model: 'openai/gpt-6-luna', rounds: 9 },
          agent: 'contentWriter',
          budgetTier: 'STANDARD',
          caller: requireCaller(request),
          deliver: 'none',
          idempotencyKey: 'orch:turn-2',
          model: 'not-allowed/model',
          orchestration: seam,
          prompt: 'look around',
          repoId: REPO,
        })
    );
    await app.ready();
  });

  afterEach(() => app.close());

  const seam: OrchestrationChildSeam = {
    afterStart: async () => seamRefusal,
    existing: async () => null,
    inTransaction: async () => {},
    onStartFailed: async () => {},
    orchestrationId: '00000000-0000-4000-8000-0000000000f1',
    parentWorkflowId: 'orch-00000000-0000-4000-8000-0000000000f1',
    pathScopes: [],
    respond: (launched) => ({ data: launched }),
  };
  let seamRefusal: { code: string; message: string; status?: number } | null = null;

  const post = (payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
    app.inject({
      headers: { authorization: 'Bearer t', ...headers },
      method: 'POST',
      payload: { agent: 'contentWriter', prompt: 'fix the typo', repoId: REPO, ...payload },
      url: '/api/v1/agent-runs',
    });

  it('passes normalized knowledge base overrides through an agent launch', async () => {
    const response = await post({
      knowledgeBases: { add: [{ id: '11111111-1111-4111-8111-111111111111' }] },
    });
    expect(response.statusCode).toBe(201);
    expect(started.at(-1)?.input).toMatchObject({
      request: {
        knowledgeBaseOverrides: {
          add: [{ knowledgeBaseId: '11111111-1111-4111-8111-111111111111' }],
          exclude: [],
        },
      },
    });
  });

  it('launches: ledger and run input are written BEFORE the workflow starts', async () => {
    const res = await post({});
    expect(res.statusCode).toBe(201);
    expect(events).toEqual(['runInput', 'ledger', 'start']);
    const body = res.json().data;
    expect(body.effective).toEqual({
      adversary: null,
      deliver: 'none',
      egressPolicy: 'open',
      maxSteps: 50,
      maxWallClockSeconds: 1800,
      setupEgressPolicy: 'inherit',
    });
    expect(started[0]?.id).toMatch(/^agent-aaaaaaaa-[0-9a-f]{32}$/);
    const req = started[0]?.input.request as Record<string, unknown>;
    expect(req).toMatchObject({
      description: 'fix the typo',
      // Provenance: the person who launched it, through the agent-run door; not a re-run.
      initiatedById: USER,
      launchedById: USER,
      payload: { agentRef: 'contentWriter', deliver: 'none' },
      repoId: REPO,
      trigger: 'agent-run',
    });
    expect(req).not.toHaveProperty('initiatedByServiceId');
    expect(req).not.toHaveProperty('rerunOfRunId');
    expect(req.externalTicketId).toMatch(/^agent-[0-9a-f]{32}$/);
    // The ledger row carries the repo: the worker derives team and org from it.
    expect(ledgers[0]).toMatchObject({ currentStatus: 'IMPLEMENTING', repoId: REPO });
    expect(runInputs[0]).toMatchObject({
      requestedById: USER,
      templateId: TEMPLATE,
      ticketIsSynthetic: true,
    });
  });

  it('asks for a model title for the new request once the workflow has started', async () => {
    const res = await post({});
    expect(res.statusCode).toBe(201);
    await vi.waitFor(() => expect(titled).toHaveLength(1));
    expect(titled[0]?.workRequestId).toBe(runInputs[0]?.id);
    expect(res.json().data.workRequestId).toBe(runInputs[0]?.id);
  });

  it('launches anyway when the title workflow cannot be started', async () => {
    titleFails = true;
    const res = await post({});
    expect(res.statusCode).toBe(201);
    await vi.waitFor(() => expect(titled).toHaveLength(1));
  });

  it('does not ask for a title when the workflow fails to start', async () => {
    s.startFails = true;
    const res = await post({});
    expect(res.statusCode).not.toBe(201);
    expect(titled).toEqual([]);
  });

  it('applies the MCP cap inside the launch transaction before ledger writes', async () => {
    s.mcpInFlight = 2;
    const res = await post({}, { 'idempotency-key': 'agent-key-0001', 'x-test-mcp': '1' });
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('MCP_RUN_CAP_REACHED');
    expect(events).toEqual(['mcp-cap']);
    expect(started).toEqual([]);
    expect(runInputs).toEqual([]);
    expect(ledgers).toEqual([]);
  });

  it('launches bridged calls under the cap and replays before testing the cap', async () => {
    const headers = { 'idempotency-key': 'agent-key-0001', 'x-test-mcp': '1' };
    const first = await post({}, headers);
    expect(first.statusCode).toBe(201);
    expect(events).toEqual(['mcp-cap', 'runInput', 'ledger', 'start']);
    s.mcpInFlight = 2;
    s.replayWorkRequestId = first.json().data.workRequestId;
    events.length = 0;
    const replay = await post({}, headers);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data).toEqual({
      deduplicated: true,
      workRequestId: s.replayWorkRequestId,
    });
    expect(events).toEqual([]);
    expect(started).toHaveLength(1);
  });

  it.each([
    { prompt: 'different task' },
    { agent: 'contentWriter@3' },
    { deliver: 'draft_pr' },
    { baseBranch: 'release/1' },
    { maxSteps: 20 },
    { maxWallClockSeconds: 600 },
    { repoId: 'cccccccc-1111-4111-8111-cccccccccccc' },
    { model: 'openai/gpt-6-luna' },
    { adversary: { model: 'openai/gpt-6-luna' } },
    { adversary: { rounds: 1 } },
  ])('refuses a bridged key reused with different inputs: %j', async (changed) => {
    const headers = { 'idempotency-key': 'agent-key-0001', 'x-test-mcp': '1' };
    cfg.settings['models.selectableAllowlist'] = ['openai/gpt-6-luna'];
    s.agents = [{ adversaryKey: 'adversarialReviewer', scope: 'GLOBAL', version: 3 }];
    const first = await post({}, headers);
    s.replayWorkRequestId = first.json().data.workRequestId;
    events.length = 0;
    const mismatch = await post(changed, headers);
    expect(mismatch.statusCode).toBe(422);
    expect(mismatch.json().error.code).toBe('IDEMPOTENCY_KEY_MISMATCH');
    expect(events).toEqual([]);
    expect(started).toHaveLength(1);
  });

  it('refuses a replay with an unreadable stored request', async () => {
    const headers = { 'idempotency-key': 'agent-key-0001', 'x-test-mcp': '1' };
    const first = await post({}, headers);
    s.replayWorkRequestId = first.json().data.workRequestId;
    const stored = runInputs[0];
    if (!stored) {
      throw new Error('Missing stored request');
    }
    stored.requestPayload = 'not JSON';
    const mismatch = await post({}, headers);
    expect(mismatch.statusCode).toBe(422);
    expect(mismatch.json().error.code).toBe('IDEMPOTENCY_KEY_MISMATCH');
    expect(started).toHaveLength(1);
  });

  describe('push permission', () => {
    it('asks for the launcher before a delivering run, and not for deliver: none', async () => {
      await post({});
      expect(cfg.pushCalls).toHaveLength(0);
      const res = await post({ deliver: 'branch' });
      expect(res.statusCode).toBe(201);
      expect(cfg.pushCalls).toEqual([
        expect.objectContaining({
          actor: { kind: 'user', userId: USER },
          repo: expect.objectContaining({ id: REPO }),
        }),
      ]);
    });

    it('refuses PUSH_PERMISSION_REQUIRED, starting nothing, when the launcher may not push', async () => {
      cfg.push = {
        allowed: false,
        message: 'GitHub reports that the launcher does not have it',
        refusal: 'insufficient-permission',
      };
      for (const deliver of ['branch', 'draft_pr']) {
        const res = await post({ deliver });
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe('PUSH_PERMISSION_REQUIRED');
        expect(res.json().error.message).toContain('does not have it');
      }
      expect(started).toHaveLength(0);
      expect(ledgers).toHaveLength(0);
      // deliver: none still launches.
      expect((await post({})).statusCode).toBe(201);
    });
  });

  it('assigns a branch only when the run delivers', async () => {
    await post({ deliver: 'branch' });
    expect(ledgers[0]?.assignedBranch).toMatch(/^auto\/agent-[0-9a-f]{32}$/);
    ledgers.length = 0;
    await post({});
    expect(ledgers[0]?.assignedBranch).toBeNull();
  });

  describe('baseBranch', () => {
    it('carries the base in the payload, where the worker and a re-run read it', async () => {
      const res = await post({ baseBranch: 'release/1.4', deliver: 'draft_pr' });
      expect(res.statusCode).toBe(201);
      const req = started[0]?.input.request as Record<string, unknown>;
      expect(req.payload).toMatchObject({ baseBranch: 'release/1.4' });
      expect(JSON.parse(String(runInputs[0]?.requestPayload))).toMatchObject({
        baseBranch: 'release/1.4',
      });
    });

    it('rejects an invalid branch name', async () => {
      const res = await post({ baseBranch: '-upload-pack=x' });
      expect(res.statusCode).toBe(400);
      expect(started).toHaveLength(0);
    });

    it('refuses a platform work branch: it belongs to another run', async () => {
      const res = await post({ baseBranch: 'auto/JIRA-1' });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('INVALID_BASE_BRANCH');
      expect(started).toHaveLength(0);
    });
  });

  describe('egressPolicy', () => {
    it('carries a narrowing request to the workflow input and the stored request', async () => {
      cfg.egressCeiling = 'restricted';
      const res = await post({ egressPolicy: 'blocked' });
      expect(res.statusCode).toBe(201);
      expect(started[0]?.input.request).toMatchObject({ egressPolicy: 'blocked' });
      expect(JSON.parse(String(runInputs[0]?.requestPayload))).toMatchObject({
        egressPolicy: 'blocked',
      });
      expect(res.json().data.effective.egressPolicy).toBe('blocked');
      expect(res.json().data.effective.setupEgressPolicy).toBe('inherit');
    });

    it('leaves the field off the workflow input when none is requested', async () => {
      const res = await post({});
      expect(res.statusCode).toBe(201);
      expect(started[0]?.input.request).not.toHaveProperty('egressPolicy');
      expect(res.json().data.effective).toMatchObject({
        egressPolicy: 'open',
        setupEgressPolicy: 'inherit',
      });
    });

    it('refuses a request looser than the configured policy', async () => {
      cfg.egressCeiling = 'restricted';
      const res = await post({ egressPolicy: 'open' });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('EGRESS_POLICY_WIDENS');
      expect(started).toHaveLength(0);
    });

    it('rejects an unknown level', async () => {
      const res = await post({ egressPolicy: 'closed' });
      expect(res.statusCode).toBe(400);
      expect(started).toHaveLength(0);
    });
  });

  describe('trust: who may launch', () => {
    it('refuses a user who is not a member of the owning or a shared team', async () => {
      s.ownerMembers = ['someone-else'];
      const res = await post({});
      expect(res.statusCode).toBe(403);
      expect(events).toEqual([]);
    });

    it('accepts a member of a team the repository is SHARED with', async () => {
      s.ownerMembers = [];
      s.sharedMembers = [USER];
      expect((await post({})).statusCode).toBe(201);
    });

    it('resolves the agent at GLOBAL and the repo ORGANIZATION scope only (never the owning team)', async () => {
      s.ownerMembers = [];
      s.sharedMembers = [USER];
      await post({});
      const where = agentQueries[0]?.where as { OR: Array<Record<string, unknown>> };
      expect(where.OR).toEqual([
        { channelId: null, scope: 'GLOBAL', teamId: null, workflowTemplateId: null },
        { orgId: 'org-1', scope: 'ORGANIZATION' },
      ]);
      expect(JSON.stringify(where)).not.toContain('TEAM');
    });

    it('refuses a retired installation', async () => {
      s.installationActive = false;
      expect((await post({})).statusCode).toBe(409);
    });

    it('refuses a disallowed repository host', async () => {
      cfg.hostsOk = false;
      const res = await post({});
      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('REPO_HOST_NOT_ALLOWED');
    });

    it('refuses a non-git connection', async () => {
      s.type = 'notion';
      expect((await post({})).statusCode).toBe(400);
    });

    it('refuses the seeded placeholder repository before anything is written', async () => {
      cfg.repoIdentity = { organizationName: 'your-org', repoName: 'your-repo' };
      const res = await post({});
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toMatchObject({
        code: 'PREFLIGHT_FAILED',
        details: { issues: [{ code: 'PLACEHOLDER_REPOSITORY' }] },
      });
      expect(events).toEqual([]);
    });

    it('refuses a repository no GitHub credential can reach', async () => {
      cfg.githubToken = null;
      const res = await post({});
      expect(res.statusCode).toBe(422);
      expect(res.json().error.details.issues[0].code).toBe('NO_GIT_CREDENTIAL');
      expect(events).toEqual([]);
    });

    it('refuses when the org is over budget', async () => {
      s.orgOverBudget = true;
      expect((await post({})).statusCode).toBe(402);
      expect(events).toEqual([]);
    });
  });

  describe('agent selection', () => {
    it.each(['securityReview', 'evalJudge', 'workflowAuthor', 'commitToMemory'])(
      'refuses the platform agent %s',
      async (agent) => {
        const res = await post({ agent });
        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe('AGENT_NOT_LAUNCHABLE');
        expect(events).toEqual([]);
      }
    );

    it('404s an agent with no active row at an eligible scope', async () => {
      s.agents = [];
      const res = await post({});
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('AGENT_NOT_FOUND');
    });

    it('a pin must name an existing GLOBAL version', async () => {
      expect((await post({ agent: 'contentWriter@3' })).statusCode).toBe(201);
      expect((await post({ agent: 'contentWriter@9' })).statusCode).toBe(404);
      // An ORGANIZATION row cannot satisfy a pin: the pin applies to the GLOBAL lineage.
      s.agents = [{ scope: 'ORGANIZATION', version: 9 }];
      expect((await post({ agent: 'contentWriter@9' })).statusCode).toBe(404);
    });

    it('refuses a pin when an active ORGANIZATION override would shadow it', async () => {
      s.agents = [
        { scope: 'GLOBAL', version: 3 },
        { scope: 'ORGANIZATION', version: 9 },
      ];
      const pinned = await post({ agent: 'contentWriter@3' });
      expect(pinned.statusCode).toBe(400);
      expect(pinned.json().error.code).toBe('AGENT_PIN_SHADOWED');
      // Unpinned, the override is what runs, and that is fine.
      expect((await post({ agent: 'contentWriter' })).statusCode).toBe(201);
    });

    it('rejects a malformed agent reference', async () => {
      expect((await post({ agent: 'a b' })).statusCode).toBe(400);
      expect((await post({ agent: 'a@0' })).statusCode).toBe(400);
    });
  });

  describe('worker and adversary models', () => {
    const LUNA = 'openai/gpt-6-luna';
    const FLASH = 'deepseek/flash';
    const payloadOf = () =>
      (started.at(-1)?.input.request as { payload?: Record<string, unknown> } | undefined)
        ?.payload ?? {};

    beforeEach(() => {
      cfg.settings['models.selectableAllowlist'] = [LUNA, FLASH];
    });

    it('carries a listed worker model into the payload and echoes it as effective', async () => {
      const res = await post({ model: FLASH });
      expect(res.statusCode).toBe(201);
      expect(payloadOf()).toMatchObject({ model: FLASH });
      expect(res.json().data.effective).toMatchObject({ adversary: null, model: FLASH });
    });

    it('omits the effective model when no override is asked for', async () => {
      const res = await post({});
      expect(res.json().data.effective).not.toHaveProperty('model');
      expect(payloadOf()).not.toHaveProperty('model');
      expect(payloadOf()).not.toHaveProperty('adversary');
    });

    it('refuses a worker model that is not on the allowlist, naming the spec and the setting', async () => {
      const res = await post({ model: 'anthropic/claude-opus-5-5' });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('MODEL_NOT_ALLOWED');
      expect(res.json().error.message).toContain('anthropic/claude-opus-5-5');
      expect(res.json().error.message).toContain('models.selectableAllowlist');
      expect(events).toEqual([]);
    });

    it('refuses any override when the allowlist is empty (the default)', async () => {
      cfg.settings['models.selectableAllowlist'] = [];
      expect((await post({ model: LUNA })).json().error.code).toBe('MODEL_NOT_ALLOWED');
      expect((await post({ adversary: { model: LUNA } })).json().error.code).toBe(
        'MODEL_NOT_ALLOWED'
      );
      expect(started).toEqual([]);
    });

    it('reads the allowlist with the repository owning team and organization', async () => {
      const { resolveSettings } = await import('@auto-swe/shared/config');
      await post({ model: LUNA });
      expect(resolveSettings).toHaveBeenCalledWith(
        expect.arrayContaining(['models.selectableAllowlist']),
        expect.objectContaining({ orgId: 'org-1', teamId: 'team-1' })
      );
    });

    it('rejects a malformed spec at the schema', async () => {
      expect((await post({ model: 'no-slash' })).statusCode).toBe(400);
      expect((await post({ adversary: { rounds: 9 } })).statusCode).toBe(400);
      expect((await post({ adversary: { other: 1 } })).statusCode).toBe(400);
    });

    it("uses the version's pairing when the launch says nothing", async () => {
      s.agents = [
        { adversaryKey: 'adversarialReviewer', adversaryRounds: 3, scope: 'GLOBAL', version: 3 },
      ];
      const res = await post({});
      expect(res.statusCode).toBe(201);
      expect(res.json().data.effective.adversary).toEqual({
        key: 'adversarialReviewer',
        rounds: 3,
      });
      expect(payloadOf()).not.toHaveProperty('adversary');
    });

    it("resolves the version the run executes: an organization override's pairing wins", async () => {
      s.agents = [
        { adversaryKey: 'reviewer', adversaryRounds: 1, scope: 'GLOBAL', version: 3 },
        {
          adversaryKey: 'adversarialReviewer',
          adversaryRounds: 4,
          scope: 'ORGANIZATION',
          version: 1,
        },
      ];
      const res = await post({});
      expect(res.json().data.effective.adversary).toEqual({
        key: 'adversarialReviewer',
        rounds: 4,
      });
    });

    it('a pinned GLOBAL version uses that version and its pairing', async () => {
      s.agents = [
        { adversaryKey: null, scope: 'GLOBAL', version: 3 },
        { adversaryKey: 'reviewer', adversaryRounds: 2, scope: 'GLOBAL', version: 2 },
      ];
      const pinned = await post({ agent: 'contentWriter@2' });
      expect(pinned.json().data.effective.adversary).toEqual({ key: 'reviewer', rounds: 2 });
      const latest = await post({ agent: 'contentWriter' });
      expect(latest.json().data.effective.adversary).toBeNull();
    });

    it('an adversary model on an agent with no pairing adds adversarialReviewer at the default rounds', async () => {
      const res = await post({ adversary: { model: LUNA } });
      expect(res.statusCode).toBe(201);
      expect(res.json().data.effective.adversary).toEqual({
        key: 'adversarialReviewer',
        model: LUNA,
        rounds: 2,
      });
      expect(payloadOf()).toMatchObject({ adversary: { model: LUNA } });
      // The adversary's key was looked up where the run resolves it.
      expect(agentQueries.map((q) => (q.where as { key: string }).key)).toContain(
        'adversarialReviewer'
      );
    });

    it('refuses an adversary request on an agent with no pairing and no adversary model', async () => {
      const res = await post({ adversary: { rounds: 1 } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('ADVERSARY_NOT_LAUNCHABLE');
      expect(res.json().error.message).toMatch(/no adversary; name an adversary model/i);
      expect(started).toEqual([]);
    });

    it('refuses when adversarialReviewer is not active at global or organization scope', async () => {
      s.agentsByKey.adversarialReviewer = [];
      const res = await post({ adversary: { model: LUNA } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('ADVERSARY_NOT_LAUNCHABLE');
    });

    it("refuses when the version's paired key is not launchable", async () => {
      s.agents = [{ adversaryKey: 'securityReview', scope: 'GLOBAL', version: 3 }];
      const res = await post({});
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('ADVERSARY_NOT_LAUNCHABLE');
    });

    it('lets a launch lower the rounds, never raise them', async () => {
      s.agents = [
        { adversaryKey: 'adversarialReviewer', adversaryRounds: 3, scope: 'GLOBAL', version: 3 },
      ];
      const lower = await post({ adversary: { rounds: 1 } });
      expect(lower.statusCode).toBe(201);
      expect(lower.json().data.effective.adversary).toEqual({
        key: 'adversarialReviewer',
        rounds: 1,
      });
      expect(payloadOf()).toMatchObject({ adversary: { rounds: 1 } });
      const higher = await post({ adversary: { rounds: 4 } });
      expect(higher.statusCode).toBe(400);
      expect(higher.json().error.code).toBe('ROUNDS_EXCEED_DEFAULT');
    });

    it('holds a launch-supplied adversary to the default of 2 rounds', async () => {
      expect((await post({ adversary: { model: LUNA, rounds: 2 } })).statusCode).toBe(201);
      const res = await post({ adversary: { model: LUNA, rounds: 3 } });
      expect(res.json().error.code).toBe('ROUNDS_EXCEED_DEFAULT');
    });

    it('overrides the adversary model of a paired version', async () => {
      s.agents = [{ adversaryKey: 'reviewer', adversaryRounds: 2, scope: 'GLOBAL', version: 3 }];
      const res = await post({ adversary: { model: LUNA } });
      expect(res.json().data.effective.adversary).toEqual({
        key: 'reviewer',
        model: LUNA,
        rounds: 2,
      });
    });

    describe('runtime fit', () => {
      it('refuses a non-Anthropic worker under the claude-code runtime setting', async () => {
        cfg.settings['workspace.agentRunRuntime'] = 'claude-code';
        const res = await post({ model: FLASH });
        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe('MODEL_RUNTIME_UNSUPPORTED');
        expect(res.json().error.message).toContain(FLASH);
        expect(started).toEqual([]);
      });

      it("refuses under the version's own claude-code runtime, whatever the setting", async () => {
        s.agents = [{ runtime: 'claude-code', scope: 'GLOBAL', version: 3 }];
        expect((await post({ model: FLASH })).json().error.code).toBe('MODEL_RUNTIME_UNSUPPORTED');
      });

      it("checks the agent's own model when there is no override, along inheritsModelFrom", async () => {
        cfg.settings['workspace.agentRunRuntime'] = 'claude-code';
        s.agents = [{ inheritsModelFrom: 'writerBase', scope: 'GLOBAL', version: 3 }];
        s.agentsByKey.writerBase = [{ modelSpec: 'openai/gpt-6-sol', scope: 'GLOBAL', version: 1 }];
        expect((await post({})).json().error.code).toBe('MODEL_RUNTIME_UNSUPPORTED');
        s.agentsByKey.writerBase = [
          { modelSpec: 'anthropic/claude-opus-5-5', scope: 'GLOBAL', version: 1 },
        ];
        expect((await post({})).statusCode).toBe(201);
      });

      it('lets a version with its own mastra runtime run a non-Anthropic model under a claude-code setting', async () => {
        cfg.settings['workspace.agentRunRuntime'] = 'claude-code';
        s.agents = [{ runtime: 'mastra', scope: 'GLOBAL', version: 3 }];
        expect((await post({ model: FLASH })).statusCode).toBe(201);
      });

      it('accepts an Anthropic worker on claude-code, and anything on mastra', async () => {
        cfg.settings['models.selectableAllowlist'] = ['anthropic/claude-sonnet-5-5', FLASH];
        cfg.settings['workspace.agentRunRuntime'] = 'claude-code';
        expect((await post({ model: 'anthropic/claude-sonnet-5-5' })).statusCode).toBe(201);
        cfg.settings['workspace.agentRunRuntime'] = 'mastra';
        expect((await post({ model: FLASH })).statusCode).toBe(201);
      });

      it('does not hold the adversary model to the loop (it runs no harness)', async () => {
        cfg.settings['models.selectableAllowlist'] = ['anthropic/claude-sonnet-5-5', FLASH];
        cfg.settings['workspace.agentRunRuntime'] = 'claude-code';
        s.agents = [{ modelSpec: 'anthropic/claude-opus-5-5', scope: 'GLOBAL', version: 3 }];
        expect((await post({ adversary: { model: FLASH } })).statusCode).toBe(201);
      });
    });
  });

  describe('bounds', () => {
    it('rejects a cap above the platform ceiling, and echoes the ceiling', async () => {
      cfg.settings['workspace.agentRunMaxSteps'] = 30;
      const res = await post({ maxSteps: 31 });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('CAP_EXCEEDS_CEILING');
      expect(res.json().error.message).toContain('30');
      cfg.settings['workspace.agentRunMaxWallClockSeconds'] = 600;
      expect((await post({ maxWallClockSeconds: 601 })).json().error.code).toBe(
        'CAP_EXCEEDS_CEILING'
      );
      expect(events).toEqual([]);
    });

    it('lets a launch lower a ceiling and reports the effective values', async () => {
      const res = await post({ maxSteps: 5, maxWallClockSeconds: 120 });
      expect(res.statusCode).toBe(201);
      expect(res.json().data.effective).toMatchObject({ maxSteps: 5, maxWallClockSeconds: 120 });
      expect(started[0]?.input.request).toMatchObject({
        payload: { maxSteps: 5, maxWallClockSeconds: 120 },
      });
    });
  });

  describe('concurrency', () => {
    it('429s a launch past the per-team limit', async () => {
      s.inFlight = [
        { teamId: 'team-1', workflowId: 'w1' },
        { teamId: 'team-1', workflowId: 'w2' },
      ];
      const res = await post({});
      expect(res.statusCode).toBe(429);
      expect(res.json().error.code).toBe('AGENT_RUN_CONCURRENCY_EXCEEDED');
      expect(events).toEqual([]);
    });

    it('admits a launch once the runs holding the slots are gone from Temporal, and closes them', async () => {
      s.inFlight = [
        { teamId: 'team-1', workflowId: 'w1' },
        { teamId: 'team-1', workflowId: 'w2' },
      ];
      s.temporal = { w1: 'finished', w2: 'finished' };
      const res = await post({});
      expect(res.statusCode).toBe(201);
      expect(s.closed).toEqual([['w1', 'w2']]);
    });

    it('keeps counting runs that are still running in Temporal', async () => {
      s.inFlight = [
        { teamId: 'team-1', workflowId: 'w1' },
        { teamId: 'team-1', workflowId: 'w2' },
      ];
      expect((await post({})).statusCode).toBe(429);
      expect(s.closed).toEqual([]);
    });

    it('does not free a slot when Temporal cannot be reached', async () => {
      s.inFlight = [
        { teamId: 'team-1', workflowId: 'w1' },
        { teamId: 'team-1', workflowId: 'w2' },
      ];
      s.temporal = { w1: 'down', w2: 'down' };
      expect((await post({})).statusCode).toBe(429);
      expect(s.closed).toEqual([]);
    });

    it('429s a launch past the platform limit even when the team has room', async () => {
      cfg.settings['workspace.agentRunMaxConcurrentGlobal'] = 2;
      s.inFlight = [
        { teamId: 'other-1', workflowId: 'w1' },
        { teamId: 'other-2', workflowId: 'w2' },
      ];
      expect((await post({})).statusCode).toBe(429);
    });

    it('403s when agent runs are disabled (0)', async () => {
      cfg.settings['workspace.agentRunMaxConcurrentPerTeam'] = 0;
      const res = await post({});
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('AGENT_RUNS_DISABLED');
    });
  });

  it('503s with a clear message when the system template is not installed', async () => {
    s.templateInstalled = false;
    const res = await post({});
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('AGENT_RUN_TEMPLATE_MISSING');
  });

  it('rolls the ledger back when the workflow fails to start', async () => {
    s.startFails = true;
    const res = await post({});
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(events).toContain('ledger-deleted');
  });

  describe('Idempotency-Key', () => {
    it('derives the workflow id from the key, scoped to repo AND caller', async () => {
      await post({}, { 'idempotency-key': 'k1' });
      await post({}, { 'idempotency-key': 'k1' });
      await post({}, { 'idempotency-key': 'k2' });
      const [a, b, c] = started.map((x) => x.id);
      expect(a).toBe(b);
      expect(a).not.toBe(c);
      // `agent-<repo8>-<user8>-<digest>`: the caller is part of the scope.
      expect(a).toMatch(/^agent-aaaaaaaa-user1-?/);
    });
  });

  describe('as an orchestration child (the seam)', () => {
    const child = (payload: Record<string, unknown> = {}) =>
      app.inject({
        headers: { authorization: 'Bearer t' },
        method: 'POST',
        payload,
        url: '/__orchestration-child',
      });

    beforeEach(() => {
      seamRefusal = null;
    });

    it('lowers an over-ceiling maxSteps to the ceiling and says so, where a direct launch refuses', async () => {
      const res = await child({ maxSteps: 500 });
      expect(res.statusCode).toBe(201);
      expect(res.json().data.clamped).toEqual({ maxSteps: 50 });
      const req = started[0]?.input.request as { payload: { maxSteps: number } };
      expect(req.payload.maxSteps).toBe(50);
      const direct = await post({ maxSteps: 500 });
      expect(direct.statusCode).toBe(400);
      expect(direct.json().error.code).toBe('CAP_EXCEEDS_CEILING');
    });

    it('does not report a clamp for a value within the ceiling', async () => {
      const res = await child({ maxSteps: 20 });
      expect(res.json().data.clamped).toBeUndefined();
      const req = started[0]?.input.request as { payload: { maxSteps: number } } | undefined;
      expect(req?.payload.maxSteps).toBe(20);
    });

    it('derives the child workflow id the spawn route looks up', async () => {
      await child({});
      expect(started[0]?.id).toBe(
        agentRunWorkflowId(REPO, { kind: 'user', user: { sub: USER } } as never, 'orch:turn-1')
      );
    });

    it('refuses a child as 409 AGENT_RUN_CONCURRENCY_EXCEEDED when the seam guard refuses, before the workflow starts', async () => {
      seam.guard = async () => 'MCP_RUN_CAP_REACHED';
      try {
        const res = await child({});
        expect(res.statusCode).toBe(409);
        expect(res.json().error.code).toBe('AGENT_RUN_CONCURRENCY_EXCEEDED');
        expect(events).not.toContain('start');
      } finally {
        seam.guard = undefined;
      }
    });

    it('never carries a model or adversary into a child: it takes the Agent pairing', async () => {
      cfg.settings['models.selectableAllowlist'] = ['openai/gpt-6-luna'];
      s.agents = [
        { adversaryKey: 'adversarialReviewer', adversaryRounds: 3, scope: 'GLOBAL', version: 3 },
      ];
      // Even a caller of the launcher that puts the fields on the seam input gets them dropped.
      const res = await app.inject({
        headers: { authorization: 'Bearer t' },
        method: 'POST',
        payload: {},
        url: '/__orchestration-child-with-models',
      });
      expect(res.statusCode).toBe(201);
      const req = started[0]?.input.request as {
        payload: Record<string, unknown>;
        requestPayload: string;
      };
      expect(req.payload).not.toHaveProperty('model');
      expect(req.payload).not.toHaveProperty('adversary');
      expect(JSON.parse(req.requestPayload)).not.toHaveProperty('model');
      expect(JSON.parse(req.requestPayload)).not.toHaveProperty('adversary');
    });

    it('refuses with the late refusal once the workflow has started, instead of a success', async () => {
      seamRefusal = {
        code: 'ORCHESTRATION_NOT_ACTIVE',
        message: 'This orchestration ended while the agent was starting; it was cancelled',
        status: 409,
      };
      const res = await child({});
      expect(events).toContain('start');
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'ORCHESTRATION_NOT_ACTIVE',
        error: { code: 'ORCHESTRATION_NOT_ACTIVE' },
      });
    });
  });
});

describe('POST /api/v1/agent-runs/:id/rerun', () => {
  // The shared pipeline is covered above; these pin what is specific to a re-run.
  const runLookups: unknown[] = [];

  async function build(prev: unknown, templateOk = true) {
    const started: Array<{ id: string; input: Record<string, unknown> }> = [];
    const app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('auth', {
      verifyAccessToken: () => ({ exp: 9999999999, iat: 0, role: 'ENGINEER', sub: 'user-2' }),
    } as unknown as never);
    const prisma = {
      $queryRaw: async () => [{ id: REPO }],
      $transaction: async (arg: unknown) =>
        typeof arg === 'function' ? arg(prisma) : Promise.all(arg as Promise<unknown>[]),
      activeWorkflow: {
        create: async ({ data }: { data: Record<string, unknown> }) => ({ id: 'aw-2', ...data }),
        delete: async () => ({}),
        findMany: async () => [],
      },
      agent: { findMany: async () => [{ scope: 'GLOBAL', version: 1 }] },
      connection: {
        findUnique: async () => ({
          githubApiUrl: null,
          githubUrl: null,
          id: REPO,
          installation: null,
          isActive: true,
          organizationName: 'acme',
          repoName: 'api',
          shares: [],
          team: {
            id: 'team-1',
            isActive: true,
            memberships: [{ userId: 'user-2' }],
            organization: { id: 'org-1', isActive: true, monthlyBudgetUsdCents: null },
            orgId: 'org-1',
          },
          teamId: 'team-1',
          type: 'git_repo',
        }),
      },
      organizationMembership: { findUnique: async () => ({ role: 'ORG_MEMBER' }) },
      orgMonthlyUsage: { findUnique: async () => null },
      runInput: {
        create: async ({ data }: { data: Record<string, unknown> }) => ({ id: data.id, ...data }),
        findUnique: async () => prev,
      },
      teamMembership: { findUnique: async () => ({ role: 'LEAD' }) },
      user: { findUnique: async () => ({ id: 'user-2', isActive: true, role: 'ENGINEER' }) },
      // No running worker reports an environment GitHub credential.
      workerEgressCapability: { findMany: async () => [] },
      workflowRun: {
        findFirst: async ({ where }: { where: unknown }) => {
          runLookups.push(where);
          return { id: PREV_WORKFLOW_RUN };
        },
      },
      workflowTemplate: {
        findFirst: async ({ where }: { where: Record<string, unknown> }) =>
          where.id !== undefined
            ? templateOk
              ? { id: TEMPLATE }
              : null
            : { activeVersion: 2, id: TEMPLATE },
      },
    };
    app.decorate('prisma', prisma as unknown as never);
    const titled: Array<{ workRequestId: string }> = [];
    app.decorate('temporal', {
      nameAgentRun: async (input: { workRequestId: string }) => {
        titled.push(input);
      },
      startRunnableWorkflow: async (id: string, input: Record<string, unknown>) => {
        started.push({ id, input });
      },
    } as unknown as never);
    app.register(agentRunRoutes, { prefix: '/api/v1/agent-runs' });
    await app.ready();
    return { app, started, titled };
  }

  const prevRun = {
    connectionId: REPO,
    description: 'original prompt',
    payload: { agentRef: 'contentWriter', deliver: 'branch', maxSteps: 7 },
    templateId: TEMPLATE,
  };

  it('starts a NEW run (new ticket id and branch) as the re-runner, with the stored parameters', async () => {
    const { app, started, titled } = await build(prevRun);
    const res = await app.inject({
      headers: { authorization: 'Bearer t' },
      method: 'POST',
      url: `/api/v1/agent-runs/${PREV_RUN}/rerun`,
    });
    expect(res.statusCode).toBe(201);
    // The re-run reuses the request, which has its title already.
    expect(titled).toEqual([]);
    const req = started[0]?.input.request as Record<string, unknown>;
    expect(req.workRequestId).toBe(PREV_RUN);
    expect(req.externalTicketId).toMatch(/^agent-[0-9a-f]{32}$/);
    expect(req).toMatchObject({
      description: 'original prompt',
      initiatedById: 'user-2',
      launchedById: 'user-2',
      payload: { agentRef: 'contentWriter', deliver: 'branch', maxSteps: 7 },
      rerunOfRunId: PREV_WORKFLOW_RUN,
      trigger: 'agent-run',
    });
    // The repeated run is looked up on the re-run's own work request.
    expect(runLookups).toContainEqual({ workRequestId: PREV_RUN });
    await app.close();
  });

  describe('stored models', () => {
    const rerun = (app: Awaited<ReturnType<typeof build>>['app']) =>
      app.inject({
        headers: { authorization: 'Bearer t' },
        method: 'POST',
        url: `/api/v1/agent-runs/${PREV_RUN}/rerun`,
      });
    const withModels = {
      ...prevRun,
      payload: {
        ...prevRun.payload,
        adversary: { model: 'openai/gpt-6-luna', rounds: 1 },
        model: 'deepseek/flash',
      },
    };

    it('keeps the stored model and adversary when they are still allowed', async () => {
      cfg.settings['models.selectableAllowlist'] = ['deepseek/flash', 'openai/gpt-6-luna'];
      const { app, started } = await build(withModels);
      const res = await rerun(app);
      expect(res.statusCode).toBe(201);
      expect(started[0]?.input.request).toMatchObject({
        payload: { adversary: { model: 'openai/gpt-6-luna', rounds: 1 }, model: 'deepseek/flash' },
      });
      expect(res.json().data.effective).toMatchObject({
        adversary: { key: 'adversarialReviewer', model: 'openai/gpt-6-luna', rounds: 1 },
        model: 'deepseek/flash',
      });
      await app.close();
    });

    it('refuses MODEL_NOT_ALLOWED when a stored spec is no longer listed', async () => {
      cfg.settings['models.selectableAllowlist'] = ['openai/gpt-6-luna'];
      const { app, started } = await build(withModels);
      const res = await rerun(app);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('MODEL_NOT_ALLOWED');
      expect(res.json().error.message).toContain('deepseek/flash');
      expect(started).toHaveLength(0);
      await app.close();
    });

    it('refuses a stored adversary model that is no longer listed', async () => {
      cfg.settings['models.selectableAllowlist'] = ['deepseek/flash'];
      const { app, started } = await build(withModels);
      expect((await rerun(app)).json().error.code).toBe('MODEL_NOT_ALLOWED');
      expect(started).toHaveLength(0);
      await app.close();
    });
  });

  it('asks the re-runner for push permission, refusing a delivering re-run without it', async () => {
    cfg.push = { allowed: false, message: 'no', refusal: 'no-github-identity' };
    const { app, started } = await build(prevRun);
    const res = await app.inject({
      headers: { authorization: 'Bearer t' },
      method: 'POST',
      url: `/api/v1/agent-runs/${PREV_RUN}/rerun`,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('PUSH_PERMISSION_REQUIRED');
    expect(cfg.pushCalls).toEqual([
      expect.objectContaining({ actor: { kind: 'user', userId: 'user-2' } }),
    ]);
    expect(started).toHaveLength(0);
    await app.close();
  });

  it('re-runs a child of an orchestration as a standalone run with its own request', async () => {
    const orchestrationId = 'cccccccc-1111-4111-8111-cccccccccccc';
    const { app, started } = await build({
      ...prevRun,
      payload: { ...prevRun.payload, deliver: 'none', orchestrationId, pathScopes: ['src/**'] },
    });
    const res = await app.inject({
      headers: { authorization: 'Bearer t' },
      method: 'POST',
      url: `/api/v1/agent-runs/${PREV_RUN}/rerun`,
    });
    expect(res.statusCode).toBe(201);
    const req = started[0]?.input.request as Record<string, unknown>;
    // Its own request, launched by the person re-running it, attached to no orchestration.
    expect(res.json().data.workRequestId).not.toBe(PREV_RUN);
    expect(req.workRequestId).not.toBe(PREV_RUN);
    expect(req.launchedById).toBe('user-2');
    expect(req).not.toHaveProperty('parentWorkflowId');
    expect(req.payload).toMatchObject({ rerunOfOrchestrationId: orchestrationId });
    expect(req.payload).not.toHaveProperty('orchestrationId');
    expect(req.payload).not.toHaveProperty('pathScopes');
    expect(req).toMatchObject({ rerunOfRunId: PREV_WORKFLOW_RUN });
    await app.close();
  });

  it('keeps the original run budget tier when its launcher re-runs it', async () => {
    const { app, started } = await build({
      ...prevRun,
      payload: { ...prevRun.payload, deliver: 'none' },
      requestedById: 'user-2',
      requestPayload: JSON.stringify({ agent: 'contentWriter', budgetTier: 'EPIC' }),
    });
    const res = await app.inject({
      headers: { authorization: 'Bearer t' },
      method: 'POST',
      url: `/api/v1/agent-runs/${PREV_RUN}/rerun`,
    });
    expect(res.statusCode).toBe(201);
    expect(started[0]?.input.request).toMatchObject({ budgetTier: 'EPIC' });
    await app.close();
  });

  it('re-runs at STANDARD when someone other than the original launcher re-runs it', async () => {
    const { app, started } = await build({
      ...prevRun,
      payload: { ...prevRun.payload, deliver: 'none' },
      requestedById: 'user-1',
      requestPayload: JSON.stringify({ agent: 'contentWriter', budgetTier: 'EPIC' }),
    });
    const res = await app.inject({
      headers: { authorization: 'Bearer t' },
      method: 'POST',
      url: `/api/v1/agent-runs/${PREV_RUN}/rerun`,
    });
    expect(res.statusCode).toBe(201);
    expect(started[0]?.input.request).toMatchObject({ budgetTier: 'STANDARD' });
    await app.close();
  });

  it('gives a re-run of a run started from Slack its own request, without the Slack binding', async () => {
    const { app, started } = await build({
      ...prevRun,
      payload: { ...prevRun.payload, deliver: 'none' },
      slackChannelId: 'C1',
      slackStatusTs: '1700.0001',
    });
    const res = await app.inject({
      headers: { authorization: 'Bearer t' },
      method: 'POST',
      url: `/api/v1/agent-runs/${PREV_RUN}/rerun`,
    });
    expect(res.statusCode).toBe(201);
    const req = started[0]?.input.request as Record<string, unknown>;
    // A new request, so the original's status message and thread stay the original's.
    expect(req.workRequestId).not.toBe(PREV_RUN);
    expect(res.json().data.workRequestId).not.toBe(PREV_RUN);
    expect(req).toMatchObject({ rerunOfRunId: PREV_WORKFLOW_RUN });
    expect(runLookups).toContainEqual({ workRequestId: PREV_RUN });
    await app.close();
  });

  it('keeps the request identity while allocating a fresh branch for each retry', async () => {
    const { app, started } = await build(prevRun);
    for (let i = 0; i < 2; i++) {
      const response = await app.inject({
        headers: { authorization: 'Bearer fake' },
        method: 'POST',
        payload: { instructions: 'Use the older dependency' },
        url: `/api/v1/agent-runs/${PREV_RUN}/rerun`,
      });
      expect(response.statusCode).toBe(201);
      expect(response.json().data.workRequestId).toBe(PREV_RUN);
    }
    const first = started[0].input.request as Record<string, unknown>;
    const second = started[1].input.request as Record<string, unknown>;
    expect(first.workRequestId).toBe(second.workRequestId);
    expect(first.externalTicketId).not.toBe(second.externalTicketId);
    expect(first.description).toContain('Use the older dependency');
    expect(prevRun.description).toBe('original prompt');
    await app.close();
  });

  describe('egressPolicy', () => {
    const rerun = (app: Awaited<ReturnType<typeof build>>['app']) =>
      app.inject({
        headers: { authorization: 'Bearer t' },
        method: 'POST',
        url: `/api/v1/agent-runs/${PREV_RUN}/rerun`,
      });

    it('keeps the stored policy when it is at least as strict as the cascade now', async () => {
      cfg.egressCeiling = 'restricted';
      const { app, started } = await build({
        ...prevRun,
        payload: { ...prevRun.payload, egressPolicy: 'blocked' },
      });
      const res = await rerun(app);
      expect(res.statusCode).toBe(201);
      expect(started[0]?.input.request).toMatchObject({ egressPolicy: 'blocked' });
      expect(res.json().data.effective.egressPolicy).toBe('blocked');
      await app.close();
    });

    it('runs at the tightened cascade value instead of refusing when the cascade tightened since', async () => {
      cfg.egressCeiling = 'blocked';
      const { app, started } = await build({
        ...prevRun,
        payload: { ...prevRun.payload, egressPolicy: 'open' },
      });
      const res = await rerun(app);
      expect(res.statusCode).toBe(201);
      expect(started[0]?.input.request).toMatchObject({ egressPolicy: 'blocked' });
      await app.close();
    });
  });

  it('404s a work request that is not an agent run, or has no usable payload', async () => {
    for (const [prev, templateOk] of [
      [null, true],
      [prevRun, false],
      [{ ...prevRun, payload: { nope: true } }, true],
      [{ ...prevRun, connectionId: null }, true],
    ] as const) {
      const { app } = await build(prev, templateOk);
      const res = await app.inject({
        headers: { authorization: 'Bearer t' },
        method: 'POST',
        url: `/api/v1/agent-runs/${PREV_RUN}/rerun`,
      });
      expect(res.statusCode).toBe(404);
      await app.close();
    }
  });
});
