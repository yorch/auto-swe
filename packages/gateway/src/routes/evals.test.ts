import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@auto-swe/shared/lib/skillScanner', () => ({
  scanSkillContent: vi.fn(async () => ({ warnings: ['heads up'] })),
}));

const { recordRunFinalized } = vi.hoisted(() => ({ recordRunFinalized: vi.fn() }));
vi.mock('@auto-swe/shared/lib/systemConfig', () => ({
  resolveWorkflowDefaults: vi.fn(async () => ({
    evalHealthMaxFlakeRate: 0.1,
    evalHealthMaxStaleRate: 0.2,
    evalHealthMinKappa: 0.4,
  })),
}));
vi.mock('../lib/metrics.js', () => ({ recordRunFinalized }));
// The registry settings the routes read; any other key resolves as it would.
const settings = vi.hoisted((): Record<string, unknown> => ({ 'evals.teamMaxCases': 200 }));
vi.mock('@auto-swe/shared/config', async (importOriginal) => {
  const original = await importOriginal<typeof import('@auto-swe/shared/config')>();
  return {
    ...original,
    resolveSetting: vi.fn(async (key: string, ctx?: object) =>
      key in settings
        ? settings[key]
        : (original.resolveSetting as (k: string, c?: object) => Promise<unknown>)(key, ctx)
    ),
  };
});
// Org and team spend come from the mock's `orgMonthlyUsage` row and `teamSpendUsd` map.
vi.mock('@auto-swe/shared/lib/billing', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...(await import('../test/billingMock.js')),
}));

import { scanSkillContent } from '@auto-swe/shared/lib/skillScanner';
import { EVAL_SCORER_ERROR_PREFIX } from '@auto-swe/shared/workflow';
import { emptyStanding, type StandingState, setTeam, withStanding } from '../test/repoStanding.js';
import { evalRoutes } from './evals.js';

function newMockPrisma() {
  const prisma = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    // Interactive transactions run against the same double.
    $transaction: vi.fn(
      async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(prisma)
    ),
    configAuditLog: { create: vi.fn().mockResolvedValue({}) },
    connection: { findUnique: vi.fn() },
    evalCase: {
      count: vi.fn().mockResolvedValue(0),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      groupBy: vi.fn().mockResolvedValue([]),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    evalDataset: {
      create: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    evalLesson: { findMany: vi.fn().mockResolvedValue([]) },
    evalResult: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
      groupBy: vi.fn().mockResolvedValue([]),
    },
    evalRubric: {
      create: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
    },
    evalRun: {
      count: vi.fn().mockResolvedValue(0),
      create: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    memoryItem: { findMany: vi.fn().mockResolvedValue([]) },
    organization: { findUnique: vi.fn().mockResolvedValue(null) },
    orgMonthlyUsage: { findUnique: vi.fn().mockResolvedValue(null) },
    team: { findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn().mockResolvedValue(null) },
    teamSpendUsd: {} as Record<string, number>,
  };
  return prisma;
}

async function buildApp(
  role: 'ADMIN' | 'ENGINEER' = 'ADMIN',
  startEvalRunWorkflow: () => Promise<void> = async () => {},
  temporalState: 'connected' | 'connecting' = 'connected',
  /** The caller's team and organization standing, for a caller who is not a platform admin. */
  standing: StandingState = emptyStanding(),
  /** Authenticate with a personal access token carrying these scopes, owned by a `role` user. */
  patScopes?: string[]
) {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  const prisma = Object.assign(newMockPrisma(), {
    apiToken: {
      findUnique: vi.fn(async () =>
        patScopes
          ? {
              expiresAt: null,
              id: 'tok-1',
              revokedAt: null,
              scopes: patScopes,
              servicePrincipal: null,
              user: { id: 'admin-1', isActive: true, role },
            }
          : null
      ),
      update: vi.fn(async () => ({})),
    },
  });
  app.decorate('prisma', withStanding(prisma, standing) as unknown as never);
  app.decorate('auth', {
    hashToken: (token: string) => `hash:${token}`,
    verifyAccessToken: () => ({ exp: 9999999999, iat: 0, role, sub: 'admin-1' }),
  } as unknown as never);
  const startEvalScreenWorkflow = vi.fn(async (_id: string, _input: { datasetId: string }) => {});
  const isWorkflowRunning = vi.fn(async (_id: string) => false);
  const replaceEvalLessons = vi.fn(
    async (_datasetId: string, lessons: unknown[]) => lessons.length
  );
  app.decorate('temporal', {
    isWorkflowRunning,
    replaceEvalLessons,
    startEvalRunWorkflow,
    startEvalScreenWorkflow,
  } as unknown as never);
  app.decorate('temporalConnection', { state: () => temporalState } as unknown as never);
  await app.register(evalRoutes, { prefix: '/api/v1/platform' });
  await app.ready();
  return { app, isWorkflowRunning, prisma, replaceEvalLessons, startEvalScreenWorkflow };
}

const AUTH = { authorization: 'Bearer fake' };

beforeEach(() => vi.clearAllMocks());

describe('evalRoutes', () => {
  it.each(['GET', 'PUT', 'POST'] as const)(
    "hides another team's corpus (%s) from a non-member as missing",
    async (method) => {
      const { app, prisma, replaceEvalLessons } = await buildApp('ENGINEER');
      prisma.evalDataset.findUnique.mockResolvedValue({
        id: 'dataset',
        scope: 'TEAM',
        teamId: '99999999-9999-4999-8999-999999999999',
      });
      const res = await app.inject({
        headers: AUTH,
        method,
        url: `/api/v1/platform/evals/11111111-1111-4111-8111-111111111111/lessons${method === 'POST' ? '/import' : ''}`,
        ...(method === 'PUT'
          ? { payload: { lessons: [] } }
          : method === 'POST'
            ? { payload: { repoId: '22222222-2222-4222-8222-222222222222' } }
            : {}),
      });
      expect(res.statusCode).toBe(404);
      expect(replaceEvalLessons).not.toHaveBeenCalled();
    }
  );
  it('lists a hashed corpus and handles missing datasets', async () => {
    const { app, prisma } = await buildApp();
    const url = '/api/v1/platform/evals/11111111-1111-4111-8111-111111111111/lessons';
    expect((await app.inject({ headers: AUTH, method: 'GET', url })).statusCode).toBe(404);
    prisma.evalDataset.findUnique.mockResolvedValue({ id: 'dataset' });
    prisma.evalLesson.findMany.mockResolvedValue([
      { content: 'Use transactions', failureType: null },
    ]);
    const res = await app.inject({ headers: AUTH, method: 'GET', url });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      corpusHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      count: 1,
      lessons: [{ content: 'Use transactions' }],
    });
  });
  it('replaces and clears authored corpora, rejecting caps', async () => {
    const { app, prisma, replaceEvalLessons } = await buildApp();
    prisma.evalDataset.findUnique.mockResolvedValue({ id: 'dataset' });
    const url = '/api/v1/platform/evals/11111111-1111-4111-8111-111111111111/lessons';
    for (const lessons of [[{ content: 'Use transactions', tags: ['db'] }], []]) {
      expect(
        (await app.inject({ headers: AUTH, method: 'PUT', payload: { lessons }, url })).statusCode
      ).toBe(200);
      expect(replaceEvalLessons).toHaveBeenLastCalledWith(
        '11111111-1111-4111-8111-111111111111',
        lessons
      );
    }
    for (const lessons of [
      Array.from({ length: 51 }, () => ({ content: 'one' })),
      [{ content: 'x'.repeat(5001) }],
      [{ content: ' ' }],
    ]) {
      expect(
        (await app.inject({ headers: AUTH, method: 'PUT', payload: { lessons }, url })).statusCode
      ).toBe(400);
    }
    expect(replaceEvalLessons).toHaveBeenCalledTimes(2);
  });
  it('imports only active lessons from the requested repository with provenance', async () => {
    const { app, prisma, replaceEvalLessons } = await buildApp();
    prisma.evalDataset.findUnique.mockResolvedValue({ id: 'dataset' });
    prisma.memoryItem.findMany.mockResolvedValue([
      {
        content: 'raw',
        failureType: 'TEST',
        id: 'source',
        lessonSummary: 'Use transactions',
        tags: ['db'],
      },
    ]);
    const repoId = '22222222-2222-4222-8222-222222222222';
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { limit: 3, repoId },
      url: '/api/v1/platform/evals/11111111-1111-4111-8111-111111111111/lessons/import',
    });
    expect(res.statusCode).toBe(200);
    expect(prisma.memoryItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 3,
        where: {
          consolidatedAt: null,
          quarantinedAt: null,
          repoId,
          scope: 'swe-lessons',
          supersededAt: null,
        },
      })
    );
    expect(replaceEvalLessons).toHaveBeenCalledWith(expect.any(String), [
      {
        content: 'Use transactions',
        failureType: 'TEST',
        source: 'IMPORTED',
        sourceMemoryItemId: 'source',
        tags: ['db'],
      },
    ]);
  });
  it('rejects enabled arms with empty corpora and pins independent modes/hash', async () => {
    const { app, prisma } = await buildApp();
    prisma.evalDataset.findUnique.mockResolvedValue({ id: 'dataset' });
    prisma.evalRun.create.mockResolvedValue({ endedAt: null, id: 'run', startedAt: new Date() });
    const payload = {
      baselineMemoryMode: 'shadow',
      baselineRef: 'same',
      candidateMemoryMode: 'on',
      candidateRef: 'same',
      datasetId: '11111111-1111-4111-8111-111111111111',
    };
    const request = {
      headers: AUTH,
      method: 'POST' as const,
      payload,
      url: '/api/v1/platform/evals/runs',
    };
    expect((await app.inject(request)).statusCode).toBe(400);
    expect(prisma.evalRun.create).not.toHaveBeenCalled();
    prisma.evalLesson.findMany.mockResolvedValue([
      { content: 'Use transactions', failureType: null },
    ]);
    expect((await app.inject(request)).statusCode).toBe(202);
    expect(prisma.evalRun.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          baselineMemoryMode: 'SHADOW',
          candidateMemoryMode: 'ON',
          corpusHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        }),
      })
    );
  });
  it('lists no dataset for a caller who belongs to no team', async () => {
    const { app, prisma } = await buildApp('ENGINEER');
    const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/platform/evals' });
    expect(res.statusCode).toBe(200);
    expect(prisma.evalDataset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { scope: 'TEAM', teamId: { in: [] } } })
    );
  });

  it('lists datasets with a case count', async () => {
    const { app, prisma } = await buildApp();
    prisma.evalDataset.findMany.mockResolvedValue([
      {
        _count: { cases: 3 },
        createdAt: new Date('2026-06-24T00:00:00Z'),
        description: null,
        id: 'd1',
        name: 'SWE golden',
        scope: 'GLOBAL',
        slug: 'swe-golden',
      },
    ]);
    const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/platform/evals' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).data[0]).toMatchObject({ caseCount: 3, slug: 'swe-golden' });
  });

  it('creates a dataset with cases and writes an audit log', async () => {
    const { app, prisma } = await buildApp();
    prisma.evalDataset.create.mockResolvedValue({
      _count: { cases: 1 },
      createdAt: new Date('2026-06-24T00:00:00Z'),
      description: null,
      id: 'd2',
      name: 'New',
      scope: 'GLOBAL',
      slug: 'new-set',
    });
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: {
        cases: [
          {
            baselineSha: 'abc123',
            goldenTest: 'yarn test',
            input: { t: 1 },
            repoUrl: 'https://x/y',
          },
        ],
        name: 'New',
        slug: 'new-set',
      },
      url: '/api/v1/platform/evals',
    });
    expect(res.statusCode).toBe(201);
    expect(prisma.evalDataset.create).toHaveBeenCalledTimes(1);
    // case was passed through to the nested create
    const createArg = prisma.evalDataset.create.mock.calls[0][0];
    expect(createArg.data.cases.create[0]).toMatchObject({
      baselineSha: 'abc123',
      repoUrl: 'https://x/y',
    });
    expect(prisma.configAuditLog.create).toHaveBeenCalledTimes(1);
  });

  it('stores the stack a case names, null when it names none, and refuses an unknown one', async () => {
    const { app, prisma } = await buildApp();
    prisma.evalDataset.create.mockResolvedValue({
      _count: { cases: 2 },
      createdAt: new Date('2026-06-24T00:00:00Z'),
      description: null,
      id: 'd2',
      name: 'New',
      scope: 'GLOBAL',
      slug: 'new-set',
    });
    const base = { baselineSha: 'abc', goldenTest: 'pytest', input: {}, repoUrl: 'https://x/y' };
    const ok = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { cases: [{ ...base, stack: 'python' }, base], name: 'New', slug: 'new-set' },
      url: '/api/v1/platform/evals',
    });
    expect(ok.statusCode).toBe(201);
    const create = prisma.evalDataset.create.mock.calls[0][0].data.cases.create;
    expect(create.map((c: { stack: unknown }) => c.stack)).toEqual(['python', null]);
    const bad = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { cases: [{ ...base, stack: 'ruby' }], name: 'New', slug: 'other' },
      url: '/api/v1/platform/evals',
    });
    expect(bad.statusCode).toBe(400);
    expect(prisma.evalDataset.create).toHaveBeenCalledTimes(1);
  });

  it('starts a flake screen of the new cases', async () => {
    const { app, prisma, startEvalScreenWorkflow } = await buildApp();
    prisma.evalDataset.create.mockResolvedValue({
      _count: { cases: 1 },
      createdAt: new Date('2026-06-24T00:00:00Z'),
      description: null,
      id: 'd2',
      name: 'New',
      scope: 'GLOBAL',
      slug: 'new-set',
    });
    const payload = {
      cases: [{ baselineSha: 'abc', goldenTest: 'yarn test', input: {}, repoUrl: 'https://x/y' }],
      name: 'New',
      slug: 'new-set',
    };
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload,
      url: '/api/v1/platform/evals',
    });
    expect(res.statusCode).toBe(201);
    expect(startEvalScreenWorkflow).toHaveBeenCalledWith('eval-screen-d2', { datasetId: 'd2' });
  });

  it('still creates the dataset when the flake screen cannot start', async () => {
    const { app, prisma, startEvalScreenWorkflow } = await buildApp();
    startEvalScreenWorkflow.mockRejectedValue(new Error('temporal unreachable'));
    prisma.evalDataset.create.mockResolvedValue({
      _count: { cases: 1 },
      createdAt: new Date('2026-06-24T00:00:00Z'),
      description: null,
      id: 'd2',
      name: 'New',
      scope: 'GLOBAL',
      slug: 'new-set',
    });
    const payload = {
      cases: [{ baselineSha: 'abc', goldenTest: 'yarn test', input: {}, repoUrl: 'https://x/y' }],
      name: 'New',
      slug: 'new-set',
    };
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload,
      url: '/api/v1/platform/evals',
    });
    expect(res.statusCode).toBe(201);
  });

  it('starts no flake screen for a dataset created without cases', async () => {
    const { app, prisma, startEvalScreenWorkflow } = await buildApp();
    prisma.evalDataset.create.mockResolvedValue({
      _count: { cases: 0 },
      createdAt: new Date('2026-06-24T00:00:00Z'),
      description: null,
      id: 'd3',
      name: 'Empty',
      scope: 'GLOBAL',
      slug: 'empty',
    });
    const payload = { name: 'Empty', slug: 'empty' };
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload,
      url: '/api/v1/platform/evals',
    });
    expect(res.statusCode).toBe(201);
    expect(startEvalScreenWorkflow).not.toHaveBeenCalled();
  });

  describe('POST /evals/runs budget at launch', () => {
    const TEAM = '44444444-4444-4444-8444-444444444444';
    const start = (app: Awaited<ReturnType<typeof buildApp>>['app']) =>
      app.inject({
        headers: AUTH,
        method: 'POST',
        payload: {
          baselineRef: 'a',
          candidateRef: 'b',
          datasetId: '11111111-1111-4111-8111-111111111111',
        },
        url: '/api/v1/platform/evals/runs',
      });
    const teamDataset = (over: Record<string, unknown> = {}) => ({
      id: 'd1',
      orgId: null,
      scope: 'TEAM',
      team: {
        id: TEAM,
        isActive: true,
        monthlyBudgetUsdCents: 1000,
        name: 'Payments',
        organization: { id: 'org-1', monthlyBudgetUsdCents: null },
        ...over,
      },
      teamId: TEAM,
    });
    const created = {
      baselineRef: 'a',
      candidateRef: 'b',
      datasetId: 'd1',
      endedAt: null,
      id: 'run-1',
      startedAt: new Date('2026-06-24T00:00:00Z'),
      status: 'RUNNING',
      summary: null,
    };

    it("refuses with 402 TEAM_BUDGET_EXCEEDED, before any row, once the dataset's team is at its cap", async () => {
      const started = vi.fn(async () => {});
      const { app, prisma } = await buildApp('ADMIN', started);
      prisma.evalDataset.findUnique.mockResolvedValue(teamDataset());
      prisma.teamSpendUsd[TEAM] = 10;
      const res = await start(app);
      expect(res.statusCode).toBe(402);
      expect(res.json().error.code).toBe('TEAM_BUDGET_EXCEEDED');
      expect(res.json().error.message).toContain('Payments');
      expect(prisma.evalRun.create).not.toHaveBeenCalled();
      expect(started).not.toHaveBeenCalled();
    });

    it("refuses with 402 ORG_BUDGET_EXCEEDED once the team's organization is at its cap", async () => {
      const { app, prisma } = await buildApp();
      prisma.evalDataset.findUnique.mockResolvedValue(
        teamDataset({
          monthlyBudgetUsdCents: null,
          organization: { id: 'org-1', monthlyBudgetUsdCents: 500 },
        })
      );
      prisma.orgMonthlyUsage.findUnique.mockResolvedValue({ costUsdAccrued: 5 });
      const res = await start(app);
      expect(res.statusCode).toBe(402);
      expect(res.json().error.code).toBe('ORG_BUDGET_EXCEEDED');
      expect(prisma.evalRun.create).not.toHaveBeenCalled();
    });

    it('starts a team dataset whose team is under its cap', async () => {
      const started = vi.fn(async () => {});
      const { app, prisma } = await buildApp('ADMIN', started);
      prisma.evalDataset.findUnique.mockResolvedValue(teamDataset());
      prisma.teamSpendUsd[TEAM] = 9.99;
      prisma.evalRun.create.mockResolvedValue(created);
      expect((await start(app)).statusCode).toBe(202);
      expect(started).toHaveBeenCalledOnce();
    });

    it('never refuses a platform-wide dataset, or one whose team was deactivated', async () => {
      const { app, prisma } = await buildApp();
      prisma.evalRun.create.mockResolvedValue(created);
      prisma.teamSpendUsd[TEAM] = 1_000_000;
      prisma.orgMonthlyUsage.findUnique.mockResolvedValue({ costUsdAccrued: 1_000_000 });
      prisma.evalDataset.findUnique.mockResolvedValueOnce({
        id: 'd1',
        orgId: null,
        scope: 'GLOBAL',
        team: null,
        teamId: null,
      });
      expect((await start(app)).statusCode).toBe(202);
      prisma.evalDataset.findUnique.mockResolvedValueOnce(
        teamDataset({
          isActive: false,
          organization: { id: 'org-1', monthlyBudgetUsdCents: 1 },
        })
      );
      expect((await start(app)).statusCode).toBe(202);
      expect(prisma.orgMonthlyUsage.findUnique).not.toHaveBeenCalled();
    });

    it("holds a dataset with only an organization to that organization's cap", async () => {
      const { app, prisma } = await buildApp();
      prisma.evalDataset.findUnique.mockResolvedValue({
        id: 'd1',
        orgId: 'org-2',
        scope: 'ORGANIZATION',
        team: null,
        teamId: null,
      });
      prisma.organization.findUnique.mockResolvedValue({
        id: 'org-2',
        monthlyBudgetUsdCents: 100,
      });
      prisma.orgMonthlyUsage.findUnique.mockResolvedValue({ costUsdAccrued: 1 });
      const res = await start(app);
      expect(res.statusCode).toBe(402);
      expect(res.json().error.code).toBe('ORG_BUDGET_EXCEEDED');
    });
  });

  describe('dataset team', () => {
    const TEAM = '44444444-4444-4444-8444-444444444444';
    const OTHER = '55555555-5555-4555-8555-555555555555';
    const DS = '66666666-6666-4666-8666-666666666666';
    const row = (over: Record<string, unknown> = {}) => ({
      _count: { cases: 0 },
      createdAt: new Date('2026-06-24T00:00:00Z'),
      description: null,
      id: DS,
      name: 'Team set',
      orgId: null,
      scope: 'TEAM',
      setupSecretsConnection: null,
      setupSecretsConnectionId: null,
      slug: 'team-set',
      teamId: TEAM,
      ...over,
    });

    it('creates a TEAM dataset of the named team and reports its name', async () => {
      const { app, prisma } = await buildApp();
      prisma.team.findUnique.mockResolvedValue({ isActive: true, name: 'Payments' });
      prisma.evalDataset.create.mockResolvedValue(row());
      const res = await app.inject({
        headers: AUTH,
        method: 'POST',
        payload: { name: 'Team set', slug: 'team-set', teamId: TEAM },
        url: '/api/v1/platform/evals',
      });
      expect(res.statusCode).toBe(201);
      expect(prisma.evalDataset.create.mock.calls[0][0].data).toMatchObject({
        scope: 'TEAM',
        teamId: TEAM,
      });
      expect(res.json().data).toMatchObject({ teamId: TEAM, teamName: 'Payments' });
      expect(prisma.configAuditLog.create.mock.calls[0][0].data.afterJson).toMatchObject({
        teamId: TEAM,
      });
    });

    it('creates a platform-wide dataset when no team is named', async () => {
      const { app, prisma } = await buildApp();
      prisma.evalDataset.create.mockResolvedValue(row({ scope: 'GLOBAL', teamId: null }));
      const res = await app.inject({
        headers: AUTH,
        method: 'POST',
        payload: { name: 'Global', slug: 'global' },
        url: '/api/v1/platform/evals',
      });
      expect(res.statusCode).toBe(201);
      expect(prisma.evalDataset.create.mock.calls[0][0].data).toMatchObject({
        scope: 'GLOBAL',
        teamId: null,
      });
      expect(prisma.team.findUnique).not.toHaveBeenCalled();
    });

    it.each([
      ['an unknown team', null, 'TEAM_NOT_FOUND'],
      ['a deactivated team', { isActive: false, name: 'Old' }, 'TEAM_INACTIVE'],
    ])('refuses %s', async (_label, team, code) => {
      const { app, prisma } = await buildApp();
      prisma.team.findUnique.mockResolvedValue(team);
      const res = await app.inject({
        headers: AUTH,
        method: 'POST',
        payload: { name: 'X', slug: 'x', teamId: TEAM },
        url: '/api/v1/platform/evals',
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe(code);
      expect(prisma.evalDataset.create).not.toHaveBeenCalled();
    });

    it('refuses a team with a non-TEAM scope, and a TEAM scope with no team', async () => {
      const { app, prisma } = await buildApp();
      const withScope = await app.inject({
        headers: AUTH,
        method: 'POST',
        payload: { name: 'X', scope: 'GLOBAL', slug: 'x', teamId: TEAM },
        url: '/api/v1/platform/evals',
      });
      expect(withScope.json().error.code).toBe('DATASET_SCOPE_MISMATCH');
      const noTeam = await app.inject({
        headers: AUTH,
        method: 'POST',
        payload: { name: 'X', scope: 'TEAM', slug: 'x' },
        url: '/api/v1/platform/evals',
      });
      expect(noTeam.json().error.code).toBe('DATASET_TEAM_REQUIRED');
      expect(prisma.evalDataset.create).not.toHaveBeenCalled();
    });

    it("forbids a non-member creating a dataset of a team, and hides the team's dataset from their edit", async () => {
      const { app, prisma } = await buildApp('ENGINEER');
      prisma.evalDataset.findUnique.mockResolvedValue(row());
      const create = await app.inject({
        headers: AUTH,
        method: 'POST',
        payload: { name: 'X', slug: 'x', teamId: TEAM },
        url: '/api/v1/platform/evals',
      });
      expect(create.statusCode).toBe(403);
      const edit = await app.inject({
        headers: AUTH,
        method: 'PATCH',
        payload: { teamId: TEAM },
        url: `/api/v1/platform/evals/${DS}`,
      });
      expect(edit.statusCode).toBe(404);
      expect(prisma.evalDataset.create).not.toHaveBeenCalled();
      expect(prisma.evalDataset.update).not.toHaveBeenCalled();
    });

    it("lists and reads no other team's dataset for a non-member, so no team dataset leaks", async () => {
      const { app, prisma } = await buildApp('ENGINEER');
      prisma.evalDataset.findUnique.mockResolvedValue(row());
      const list = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals',
      });
      expect(list.statusCode).toBe(200);
      expect(prisma.evalDataset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { scope: 'TEAM', teamId: { in: [] } } })
      );
      const detail = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: `/api/v1/platform/evals/${DS}`,
      });
      expect(detail.statusCode).toBe(404);
      expect(detail.payload).not.toContain('Team set');
    });

    it('lists each dataset with its team name', async () => {
      const { app, prisma } = await buildApp();
      prisma.evalDataset.findMany.mockResolvedValue([
        row({ team: { name: 'Payments' } }),
        row({ id: 'g', scope: 'GLOBAL', slug: 'g', team: null, teamId: null }),
      ]);
      const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/platform/evals' });
      expect(res.json().data.map((d: { teamName: string | null }) => d.teamName)).toEqual([
        'Payments',
        null,
      ]);
      // The names come through the dataset's team relation, in the same query.
      expect(prisma.evalDataset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({ team: { select: { name: true } } }),
        })
      );
      expect(prisma.team.findMany).not.toHaveBeenCalled();
    });

    it("reads a dataset's team name through its team relation", async () => {
      const { app, prisma } = await buildApp();
      prisma.evalDataset.findUnique.mockResolvedValue({
        ...row({ team: { name: 'Payments' } }),
        cases: [],
        lessons: [],
      });
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: `/api/v1/platform/evals/${DS}`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ teamId: TEAM, teamName: 'Payments' });
      expect(prisma.evalDataset.findUnique.mock.calls[0][0].include.team).toEqual({
        select: { name: true },
      });
      expect(prisma.team.findMany).not.toHaveBeenCalled();
    });

    const patch = (app: Awaited<ReturnType<typeof buildApp>>['app'], payload: object) =>
      app.inject({ headers: AUTH, method: 'PATCH', payload, url: `/api/v1/platform/evals/${DS}` });
    /** The dataset read before the edit, then the one re-read after it. */
    const before = (
      prisma: ReturnType<typeof newMockPrisma>,
      first: ReturnType<typeof row>,
      after: ReturnType<typeof row> = first
    ) => prisma.evalDataset.findUnique.mockResolvedValueOnce(first).mockResolvedValueOnce(after);

    it('gives a platform-wide dataset a team, making it a TEAM dataset, and audits it', async () => {
      const { app, prisma } = await buildApp();
      before(prisma, row({ scope: 'GLOBAL', teamId: null }), row({ team: { name: 'Payments' } }));
      prisma.team.findUnique.mockResolvedValue({ isActive: true, name: 'Payments' });
      const res = await patch(app, { teamId: TEAM });
      expect(res.statusCode).toBe(200);
      // Conditional on what was checked: the scope, team and setup-secrets link it read.
      expect(prisma.evalDataset.updateMany).toHaveBeenCalledWith({
        data: { orgId: null, scope: 'TEAM', teamId: TEAM },
        where: { id: DS, scope: 'GLOBAL', setupSecretsConnectionId: null, teamId: null },
      });
      expect(res.json().data).toMatchObject({ scope: 'TEAM', teamId: TEAM, teamName: 'Payments' });
      expect(prisma.configAuditLog.create.mock.calls[0][0].data).toMatchObject({
        afterJson: { teamId: TEAM },
        beforeJson: { teamId: null },
      });
    });

    it('answers 409, unaudited, when a setup-secrets link or team changed after the check', async () => {
      const { app, prisma } = await buildApp();
      before(prisma, row({ scope: 'GLOBAL', teamId: null }));
      prisma.team.findUnique.mockResolvedValue({ isActive: true, name: 'Payments' });
      prisma.evalDataset.updateMany.mockResolvedValue({ count: 0 });
      const res = await patch(app, { teamId: TEAM });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('DATASET_CHANGED');
      expect(prisma.configAuditLog.create).not.toHaveBeenCalled();
    });

    it('makes a TEAM dataset platform-wide when its team is cleared', async () => {
      const { app, prisma } = await buildApp();
      before(prisma, row(), row({ scope: 'GLOBAL', teamId: null }));
      const res = await patch(app, { teamId: null });
      expect(res.statusCode).toBe(200);
      expect(prisma.evalDataset.updateMany).toHaveBeenCalledWith({
        data: { scope: 'GLOBAL', teamId: null },
        where: { id: DS, scope: 'TEAM', setupSecretsConnectionId: null, teamId: TEAM },
      });
    });

    it('makes a TEAM dataset that never had a team platform-wide', async () => {
      const { app, prisma } = await buildApp();
      before(prisma, row({ teamId: null }), row({ scope: 'GLOBAL', teamId: null }));
      const res = await patch(app, { teamId: null });
      expect(res.statusCode).toBe(200);
      expect(prisma.evalDataset.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { scope: 'GLOBAL', teamId: null } })
      );
    });

    it("refuses to make a dataset platform-wide while it reads a repository's setup secrets", async () => {
      const { app, prisma } = await buildApp();
      before(
        prisma,
        row({ setupSecretsConnection: { teamId: TEAM }, setupSecretsConnectionId: 'repo-a' })
      );
      const res = await patch(app, { teamId: null });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('DATASET_SETUP_SECRETS_LINKED');
      expect(prisma.evalDataset.updateMany).not.toHaveBeenCalled();
    });

    it("refuses a new team while the dataset reads another team's setup secrets", async () => {
      const { app, prisma } = await buildApp();
      before(
        prisma,
        row({ setupSecretsConnection: { teamId: TEAM }, setupSecretsConnectionId: 'repo-a' })
      );
      prisma.team.findUnique.mockResolvedValue({ isActive: true, name: 'Other' });
      const res = await patch(app, { teamId: OTHER });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('REPO_NOT_IN_DATASET_TEAM');
      expect(prisma.evalDataset.updateMany).not.toHaveBeenCalled();
    });

    it('moves imported lessons only to the team whose repository they came from', async () => {
      const { app, prisma } = await buildApp();
      prisma.team.findUnique.mockResolvedValue({ isActive: true, name: 'Other' });
      prisma.evalLesson.findMany.mockResolvedValue([{ sourceMemoryItemId: 'm1' }]);
      // From the current team's repository: refused for another team.
      before(prisma, row());
      prisma.memoryItem.findMany.mockResolvedValue([{ id: 'm1', repository: { teamId: TEAM } }]);
      const away = await patch(app, { teamId: OTHER });
      expect(away.statusCode).toBe(400);
      expect(away.json().error.code).toBe('LESSONS_NOT_IN_DATASET_TEAM');
      // A source that is gone cannot be placed either.
      before(prisma, row());
      prisma.memoryItem.findMany.mockResolvedValue([]);
      expect((await patch(app, { teamId: OTHER })).statusCode).toBe(400);
      expect(prisma.evalDataset.updateMany).not.toHaveBeenCalled();
      // From the target team's repository: allowed.
      before(prisma, row({ scope: 'GLOBAL', teamId: null }));
      prisma.memoryItem.findMany.mockResolvedValue([{ id: 'm1', repository: { teamId: OTHER } }]);
      expect((await patch(app, { teamId: OTHER })).statusCode).toBe(200);
      expect(prisma.evalLesson.findMany).toHaveBeenCalledWith({
        select: { sourceMemoryItemId: true },
        where: { datasetId: DS, source: 'IMPORTED' },
      });
    });

    it("decides a team move's lesson check under the corpus lock the worker's import takes", async () => {
      const { app, prisma } = await buildApp();
      prisma.team.findUnique.mockResolvedValue({ isActive: true, name: 'Other' });
      const order: string[] = [];
      prisma.$executeRaw.mockImplementation(async (sql: TemplateStringsArray, ...values) => {
        order.push(`lock:${sql.join('?')}:${values.join(',')}`);
        return 1;
      });
      prisma.evalLesson.findMany.mockImplementation(async () => {
        order.push('check');
        return [];
      });
      prisma.evalDataset.updateMany.mockImplementation(async () => {
        order.push('move');
        return { count: 1 };
      });
      before(prisma, row());
      expect((await patch(app, { teamId: OTHER })).statusCode).toBe(200);
      expect(order).toEqual([
        expect.stringMatching(/^lock:SELECT pg_advisory_xact_lock.*:eval-corpus:/),
        'check',
        'move',
      ]);
      expect(order[0]).toContain(DS);
      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });

    it('answers 409 when the worker refuses an import whose team changed after the check', async () => {
      const { app, prisma, replaceEvalLessons } = await buildApp();
      prisma.evalDataset.findUnique.mockResolvedValue(row());
      prisma.connection.findUnique.mockResolvedValue({ teamId: TEAM });
      prisma.memoryItem.findMany.mockResolvedValue([
        { content: 'c', failureType: null, id: 'm1', lessonSummary: null, tags: [] },
      ]);
      // WorkflowFailedError → ActivityFailure → ApplicationFailure, as the client throws it.
      const failure = Object.assign(new Error('refused'), { type: 'LESSONS_NOT_IN_DATASET_TEAM' });
      replaceEvalLessons.mockRejectedValueOnce(
        Object.assign(new Error('Workflow execution failed'), {
          cause: Object.assign(new Error('Activity task failed'), { cause: failure }),
        })
      );
      const res = await app.inject({
        headers: AUTH,
        method: 'POST',
        payload: { repoId: OTHER },
        url: `/api/v1/platform/evals/${DS}/lessons/import`,
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('LESSONS_NOT_IN_DATASET_TEAM');
      expect(prisma.configAuditLog.create).not.toHaveBeenCalled();
    });

    it("refuses importing another team's repository lessons into a team dataset", async () => {
      const { app, prisma } = await buildApp();
      prisma.evalDataset.findUnique.mockResolvedValue(row());
      prisma.connection.findUnique.mockResolvedValue({ teamId: OTHER });
      const res = await app.inject({
        headers: AUTH,
        method: 'POST',
        payload: { repoId: OTHER },
        url: `/api/v1/platform/evals/${DS}/lessons/import`,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('REPO_NOT_IN_DATASET_TEAM');
      expect(prisma.memoryItem.findMany).not.toHaveBeenCalled();
    });

    it('edits name and description alone, and answers 404 for an unknown dataset', async () => {
      const { app, prisma } = await buildApp();
      before(prisma, row(), row({ name: 'Renamed' }));
      const ok = await patch(app, { description: 'd', name: 'Renamed' });
      expect(ok.statusCode).toBe(200);
      expect(prisma.evalDataset.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { description: 'd', name: 'Renamed' } })
      );
      expect(ok.json().data.name).toBe('Renamed');
      prisma.evalDataset.findUnique.mockResolvedValueOnce(null);
      expect((await patch(app, { name: 'x' })).statusCode).toBe(404);
      expect((await patch(app, {})).statusCode).toBe(400);
    });
  });

  it('rejects an invalid slug', async () => {
    const { app } = await buildApp();
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { name: 'X', slug: 'Bad Slug!' },
      url: '/api/v1/platform/evals',
    });
    expect(res.statusCode).toBe(400);
  });

  it('creates a rubric, scans its text, and returns scan warnings', async () => {
    const { app, prisma } = await buildApp();
    prisma.evalRubric.create.mockResolvedValue({
      createdAt: new Date('2026-06-24T00:00:00Z'),
      id: 'ru1',
      isBuiltIn: false,
      promptText: 'grade it',
      scale: '0..1',
      scope: 'GLOBAL',
      slug: 'code-review-quality',
      version: 1,
    });
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { promptText: 'grade it', slug: 'code-review-quality' },
      url: '/api/v1/platform/evals/rubrics',
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.payload);
    expect(body.data.slug).toBe('code-review-quality');
    expect(body.scanWarnings).toEqual(['heads up']);
  });

  it('reports scan-incomplete, without refusing, when the rubric scan could not complete', async () => {
    vi.mocked(scanSkillContent).mockResolvedValueOnce({
      incomplete: true,
      incompleteReason: 'load-failed',
      safe: true,
      warnings: [],
    });
    const { app, prisma } = await buildApp();
    prisma.evalRubric.create.mockResolvedValue({
      createdAt: new Date('2026-06-24T00:00:00Z'),
      id: 'ru2',
      isBuiltIn: false,
      promptText: 'grade it',
      scale: '0..1',
      scope: 'GLOBAL',
      slug: 'code-review-quality',
      version: 1,
    });
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { promptText: 'grade it', slug: 'code-review-quality' },
      url: '/api/v1/platform/evals/rubrics',
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.payload).scanWarnings).toEqual([
      expect.stringContaining('scan-incomplete'),
    ]);
  });

  it('starts an eval run (202) after checking the dataset exists', async () => {
    const { app, prisma } = await buildApp();
    prisma.evalDataset.findUnique.mockResolvedValue({ id: 'd1' });
    prisma.evalRun.create.mockResolvedValue({
      baselineRef: 'last-release',
      candidateRef: 'main',
      datasetId: 'd1',
      endedAt: null,
      id: 'run-9',
      startedAt: new Date('2026-06-24T00:00:00Z'),
      status: 'RUNNING',
      summary: null,
    });
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: {
        baselineRef: 'last-release',
        candidateRef: 'main',
        datasetId: '11111111-1111-4111-8111-111111111111',
      },
      url: '/api/v1/platform/evals/runs',
    });
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.payload).data.id).toBe('run-9');
  });

  it('carries a per-side runtime override onto the run row and into the workflow', async () => {
    const started = vi.fn(async (..._args: unknown[]) => {});
    const { app, prisma } = await buildApp('ADMIN', started);
    prisma.evalDataset.findUnique.mockResolvedValue({ id: 'd1' });
    prisma.evalRun.create.mockImplementation(async ({ data }: { data: object }) => ({
      ...data,
      endedAt: null,
      id: 'run-11',
      startedAt: new Date('2026-06-24T00:00:00Z'),
      summary: null,
    }));
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: {
        baselineRef: 'implementer@3',
        baselineRuntime: 'mastra',
        candidateRef: 'implementer@3',
        candidateRuntime: 'claude-code',
        datasetId: '11111111-1111-4111-8111-111111111111',
      },
      url: '/api/v1/platform/evals/runs',
    });
    expect(res.statusCode).toBe(202);
    expect(prisma.evalRun.create.mock.calls[0][0].data).toMatchObject({
      baselineRuntime: 'mastra',
      candidateRuntime: 'claude-code',
    });
    expect(started).toHaveBeenCalledWith('eval-run-11', {
      baselineRef: 'implementer@3',
      baselineRuntime: 'mastra',
      candidateRef: 'implementer@3',
      candidateRuntime: 'claude-code',
      datasetId: '11111111-1111-4111-8111-111111111111',
      evalRunId: 'run-11',
    });
    expect(JSON.parse(res.payload).data).toMatchObject({
      baselineRuntime: 'mastra',
      candidateRuntime: 'claude-code',
    });
  });

  it('writes one launch audit row once the workflow has started, none when the start fails', async () => {
    const started = vi.fn(async (..._args: unknown[]) => {});
    const { app, prisma } = await buildApp('ADMIN', started);
    prisma.evalDataset.findUnique.mockResolvedValue({ id: 'd1' });
    prisma.evalRun.create.mockResolvedValue({
      baselineRef: 'b',
      candidateRef: 'c',
      datasetId: 'd1',
      endedAt: null,
      id: 'run-13',
      startedAt: new Date('2026-06-24T00:00:00Z'),
      status: 'RUNNING',
      summary: null,
    });
    prisma.configAuditLog.create.mockClear();
    const payload = {
      baselineRef: 'b',
      candidateRef: 'c',
      datasetId: '11111111-1111-4111-8111-111111111111',
    };
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload,
      url: '/api/v1/platform/evals/runs',
    });
    expect(res.statusCode).toBe(202);
    expect(prisma.configAuditLog.create).toHaveBeenCalledTimes(1);
    expect(prisma.configAuditLog.create.mock.calls[0][0].data).toMatchObject({
      action: 'CREATE',
      afterJson: { source: 'eval-run', temporalWorkflowId: 'eval-run-13' },
      entityId: 'run-13',
      entityType: 'EvalRun',
    });

    // A failed audit write never fails the launched run.
    prisma.configAuditLog.create.mockRejectedValueOnce(new Error('db down'));
    const again = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload,
      url: '/api/v1/platform/evals/runs',
    });
    expect(again.statusCode).toBe(202);

    // A failed start leaves no launch row.
    prisma.configAuditLog.create.mockClear();
    started.mockRejectedValueOnce(new Error('boom'));
    const failed = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload,
      url: '/api/v1/platform/evals/runs',
    });
    expect(failed.statusCode).toBe(502);
    expect(prisma.configAuditLog.create).not.toHaveBeenCalled();
  });

  it('leaves both runtimes to the setting when the request names none', async () => {
    const started = vi.fn(async (..._args: unknown[]) => {});
    const { app, prisma } = await buildApp('ADMIN', started);
    prisma.evalDataset.findUnique.mockResolvedValue({ id: 'd1' });
    prisma.evalRun.create.mockResolvedValue({ id: 'run-12' });
    await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: {
        baselineRef: 'b',
        candidateRef: 'c',
        datasetId: '11111111-1111-4111-8111-111111111111',
      },
      url: '/api/v1/platform/evals/runs',
    });
    expect(prisma.evalRun.create.mock.calls[0][0].data).toMatchObject({
      baselineRuntime: null,
      candidateRuntime: null,
    });
    expect(started.mock.calls[0][1]).toMatchObject({
      baselineRuntime: null,
      candidateRuntime: null,
    });
  });

  it('rejects an unknown runtime', async () => {
    const { app, prisma } = await buildApp();
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: {
        baselineRef: 'b',
        candidateRef: 'c',
        candidateRuntime: 'codex',
        datasetId: '11111111-1111-4111-8111-111111111111',
      },
      url: '/api/v1/platform/evals/runs',
    });
    expect(res.statusCode).toBe(400);
    expect(prisma.evalRun.create).not.toHaveBeenCalled();
  });

  it('marks a run whose workflow failed to start FAILED, and counts it as finalized', async () => {
    const { app, prisma } = await buildApp('ADMIN', async () => {
      throw new Error('temporal unreachable');
    });
    prisma.evalDataset.findUnique.mockResolvedValue({ id: 'd1' });
    prisma.evalRun.create.mockResolvedValue({ id: 'run-10' });
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: {
        baselineRef: 'b',
        candidateRef: 'c',
        datasetId: '11111111-1111-4111-8111-111111111111',
      },
      url: '/api/v1/platform/evals/runs',
    });
    expect(res.statusCode).toBe(502);
    expect(prisma.evalRun.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'run-10' } })
    );
    expect(recordRunFinalized).toHaveBeenCalledExactlyOnceWith('FAILED', 'eval');
  });

  it('answers 503 TEMPORAL_UNAVAILABLE before creating any row or metric while Temporal is not connected', async () => {
    const { app, prisma } = await buildApp('ADMIN', async () => {}, 'connecting');
    prisma.evalDataset.findUnique.mockResolvedValue({ id: 'd1' });
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: {
        baselineRef: 'b',
        candidateRef: 'c',
        datasetId: '11111111-1111-4111-8111-111111111111',
      },
      url: '/api/v1/platform/evals/runs',
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('TEMPORAL_UNAVAILABLE');
    expect(res.headers['retry-after']).toBe('5');
    expect(prisma.evalRun.create).not.toHaveBeenCalled();
    expect(prisma.evalRun.update).not.toHaveBeenCalled();
    expect(recordRunFinalized).not.toHaveBeenCalled();
  });

  it('404s starting a run for a missing dataset', async () => {
    const { app, prisma } = await buildApp();
    prisma.evalDataset.findUnique.mockResolvedValue(null);
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: {
        baselineRef: 'b',
        candidateRef: 'c',
        datasetId: '11111111-1111-4111-8111-111111111111',
      },
      url: '/api/v1/platform/evals/runs',
    });
    expect(res.statusCode).toBe(404);
  });

  it('queries results with pagination meta', async () => {
    const { app, prisma } = await buildApp();
    prisma.evalResult.findMany.mockResolvedValue([
      {
        agentKey: null,
        caseId: null,
        createdAt: new Date('2026-06-24T00:00:00Z'),
        evalRunId: 'er1',
        id: 'e1',
        metadata: null,
        nodeId: 'runTests',
        passed: true,
        rationale: null,
        runId: 'r1',
        runtime: 'claude-code',
        scorer: 'gate:runTests',
        scoreType: 'BOOLEAN',
        source: 'GATE',
        value: 1,
      },
    ]);
    prisma.evalResult.count.mockResolvedValue(1);
    const res = await app.inject({
      headers: AUTH,
      method: 'GET',
      url: '/api/v1/platform/evals/results?source=GATE&limit=10',
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.meta).toEqual({ limit: 10, offset: 0, total: 1 });
    expect(body.data[0].scorer).toBe('gate:runTests');
    expect(body.data[0]).toMatchObject({
      caseId: null,
      evalRunId: 'er1',
      runId: 'r1',
      runtime: 'claude-code',
    });
    // the source filter reaches the where clause
    expect(prisma.evalResult.findMany.mock.calls[0][0].where).toMatchObject({ source: 'GATE' });
  });

  it('filters results by every eval signal source, including policy signals', async () => {
    const { app, prisma } = await buildApp();
    const res = await app.inject({
      headers: AUTH,
      method: 'GET',
      url: '/api/v1/platform/evals/results?source=POLICY&scorer=policy:x&offset=50',
    });
    expect(res.statusCode).toBe(200);
    expect(prisma.evalResult.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: 50,
        where: { scorer: 'policy:x', source: 'POLICY' },
      })
    );
  });

  describe('GET /evals/trends', () => {
    it('buckets each scorer by UTC day and folds the window mean from the days', async () => {
      vi.useFakeTimers({ now: new Date('2026-09-10T12:00:00Z'), toFake: ['Date'] });
      try {
        const { app, prisma } = await buildApp();
        prisma.evalResult.groupBy.mockImplementation(
          async ({ where }: { where: { createdAt: { gte: Date } } }) => {
            const day = where.createdAt.gte.toISOString().slice(0, 10);
            if (day === '2026-09-09') {
              return [{ _avg: { value: 1 }, _count: { _all: 3 }, scorer: 'gate:runTests' }];
            }
            if (day === '2026-09-10') {
              return [
                { _avg: { value: 0 }, _count: { _all: 1 }, scorer: 'gate:runTests' },
                { _avg: { value: 0.5 }, _count: { _all: 2 }, scorer: 'merge' },
              ];
            }
            return [];
          }
        );
        const res = await app.inject({
          headers: AUTH,
          method: 'GET',
          url: '/api/v1/platform/evals/trends?window=7&source=GATE',
        });
        expect(res.statusCode).toBe(200);
        const { data } = JSON.parse(res.payload);
        // One bounded aggregate per day, each carrying the source filter.
        expect(prisma.evalResult.groupBy).toHaveBeenCalledTimes(7);
        expect(prisma.evalResult.groupBy.mock.calls[0][0].where).toMatchObject({
          createdAt: {
            gte: new Date('2026-09-04T00:00:00Z'),
            lt: new Date('2026-09-05T00:00:00Z'),
          },
          // Placeholder rows of a scorer that could not score stay out of every mean.
          OR: [
            { rationale: null },
            { NOT: { rationale: { startsWith: EVAL_SCORER_ERROR_PREFIX } } },
          ],
          source: 'GATE',
        });
        expect(data.windowDays).toBe(7);
        expect(data.since).toBe('2026-09-04T00:00:00.000Z');
        expect(data.until).toBe('2026-09-11T00:00:00.000Z');
        const gate = data.scorers.find((s: { scorer: string }) => s.scorer === 'gate:runTests');
        expect(gate.n).toBe(4);
        expect(gate.mean).toBeCloseTo(0.75);
        expect(gate.daily).toHaveLength(7);
        expect(gate.daily[0]).toEqual({ date: '2026-09-04', mean: null, n: 0 });
        expect(gate.daily[5]).toEqual({ date: '2026-09-09', mean: 1, n: 3 });
        expect(gate.daily[6]).toEqual({ date: '2026-09-10', mean: 0, n: 1 });
        expect(data.scorers.map((s: { scorer: string }) => s.scorer)).toEqual([
          'gate:runTests',
          'merge',
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('splits each scorer by the requested dimension and filters by template', async () => {
      vi.useFakeTimers({ now: new Date('2026-09-10T12:00:00Z'), toFake: ['Date'] });
      try {
        const { app, prisma } = await buildApp();
        const TEMPLATE = '22222222-2222-4222-8222-222222222222';
        prisma.evalResult.groupBy.mockImplementation(
          async ({ where }: { where: { createdAt: { gte: Date } } }) =>
            where.createdAt.gte.toISOString().startsWith('2026-09-10')
              ? [
                  { _avg: { value: 1 }, _count: { _all: 1 }, judgeModel: 'a/x', scorer: 'judge' },
                  { _avg: { value: 0 }, _count: { _all: 3 }, judgeModel: 'b/y', scorer: 'judge' },
                  { _avg: { value: 0.5 }, _count: { _all: 2 }, judgeModel: null, scorer: 'judge' },
                ]
              : []
        );
        const res = await app.inject({
          headers: AUTH,
          method: 'GET',
          url: `/api/v1/platform/evals/trends?window=7&by=judgeModel&templateId=${TEMPLATE}`,
        });
        expect(res.statusCode).toBe(200);
        const call = prisma.evalResult.groupBy.mock.calls[0][0];
        expect(call.by).toEqual(['scorer', 'judgeModel']);
        expect(call.where.run).toEqual({ templateId: TEMPLATE });
        const { data } = JSON.parse(res.payload);
        expect(data.by).toBe('judgeModel');
        expect(
          data.scorers.map((s: { breakdown: string | null; n: number }) => [s.breakdown, s.n])
        ).toEqual([
          [null, 2],
          ['a/x', 1],
          ['b/y', 3],
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('splits a scorer by the implementer runtime that produced it', async () => {
      const { app, prisma } = await buildApp();
      prisma.evalResult.groupBy.mockResolvedValue([]);
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals/trends?window=7&by=runtime',
      });
      expect(res.statusCode).toBe(200);
      expect(prisma.evalResult.groupBy.mock.calls[0][0].by).toEqual(['scorer', 'runtime']);
      expect(JSON.parse(res.payload).data.by).toBe('runtime');
    });

    it('rejects an unknown breakdown dimension', async () => {
      const { app } = await buildApp();
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals/trends?by=scorer',
      });
      expect(res.statusCode).toBe(400);
    });

    it('rejects a window outside 7/30/90', async () => {
      const { app } = await buildApp();
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals/trends?window=365',
      });
      expect(res.statusCode).toBe(400);
    });

    it('serves a custom range of whole UTC days', async () => {
      const { app, prisma } = await buildApp();
      prisma.evalResult.groupBy.mockResolvedValue([]);
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals/trends?since=2026-01-10&until=2026-01-12',
      });
      expect(res.statusCode).toBe(200);
      const { data } = JSON.parse(res.payload);
      expect(data.windowDays).toBe(3);
      expect(data.since).toBe('2026-01-10T00:00:00.000Z');
      expect(data.until).toBe('2026-01-13T00:00:00.000Z');
      expect(prisma.evalResult.groupBy).toHaveBeenCalledTimes(3);
    });

    it('buckets a range over 90 days by week (at most 53 queries)', async () => {
      const { app, prisma } = await buildApp();
      prisma.evalResult.groupBy.mockResolvedValue([]);
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals/trends?since=2025-10-01&until=2026-06-30',
      });
      expect(res.statusCode).toBe(200);
      const { data } = JSON.parse(res.payload);
      expect(data.bucketDays).toBe(7);
      expect(prisma.evalResult.groupBy).toHaveBeenCalledTimes(39);
    });

    it('rejects a half-given or backwards custom range', async () => {
      const { app } = await buildApp();
      for (const qs of ['since=2026-01-10', 'since=2026-01-10&until=2026-01-01']) {
        const res = await app.inject({
          headers: AUTH,
          method: 'GET',
          url: `/api/v1/platform/evals/trends?${qs}`,
        });
        expect(res.statusCode).toBe(400);
      }
    });

    it('aggregates only the harness results of datasets the caller may read', async () => {
      const { app, prisma } = await buildApp('ENGINEER');
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals/trends?window=7',
      });
      expect(res.statusCode).toBe(200);
      for (const [args] of prisma.evalResult.groupBy.mock.calls) {
        expect(args.where.evalRun).toEqual({
          AND: [
            { dataset: { scope: 'TEAM' } },
            {
              OR: [
                { attributedTeamId: { in: [] } },
                { attributedTeamId: null, dataset: { teamId: { in: [] } } },
              ],
            },
          ],
        });
      }
    });
  });

  describe('GET /evals/runs', () => {
    it("lists a dataset's runs newest first with a total", async () => {
      const { app, prisma } = await buildApp();
      prisma.evalRun.findMany.mockResolvedValue([
        {
          baselineRef: 'main',
          baselineRuntime: null,
          candidateRef: 'feat',
          candidateRuntime: 'claude-code',
          dataset: { name: 'Golden tickets', slug: 'golden' },
          datasetId: '11111111-1111-4111-8111-111111111111',
          endedAt: null,
          id: 'run-a',
          startedAt: new Date('2026-09-01T00:00:00Z'),
          status: 'RUNNING',
          summary: null,
        },
      ]);
      prisma.evalRun.count.mockResolvedValue(21);
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals/runs?datasetId=11111111-1111-4111-8111-111111111111&offset=20',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.meta).toEqual({ limit: 20, offset: 20, total: 21 });
      expect(body.data[0]).toMatchObject({
        baselineRuntime: null,
        candidateRuntime: 'claude-code',
        datasetName: 'Golden tickets',
        datasetSlug: 'golden',
        endedAt: null,
        id: 'run-a',
        status: 'RUNNING',
      });
      expect(prisma.evalRun.findMany).toHaveBeenCalledWith({
        include: { dataset: { select: { name: true, slug: true } } },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        skip: 20,
        take: 20,
        where: { datasetId: '11111111-1111-4111-8111-111111111111' },
      });
    });

    it('flags a run whose verdict covers only some of the cases', async () => {
      const { app, prisma } = await buildApp();
      const base = {
        baselineRef: 'main',
        candidateRef: 'feat',
        datasetId: '11111111-1111-4111-8111-111111111111',
        endedAt: new Date('2026-09-01T01:00:00Z'),
        startedAt: new Date('2026-09-01T00:00:00Z'),
        status: 'SUCCESS',
      };
      prisma.evalRun.findMany.mockResolvedValue([
        { ...base, id: 'full', summary: { summary: 'ok' } },
        { ...base, id: 'part', summary: { partial: { completedCases: 2, totalCases: 5 } } },
        { ...base, id: 'none', summary: null },
      ]);
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals/runs',
      });
      expect(JSON.parse(res.payload).data.map((r: { partial: boolean }) => r.partial)).toEqual([
        false,
        true,
        false,
      ]);
    });

    it('lists only the runs of datasets the caller may read', async () => {
      const { app, prisma } = await buildApp('ENGINEER');
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals/runs',
      });
      expect(res.statusCode).toBe(200);
      const where = {
        AND: [
          { dataset: { scope: 'TEAM' } },
          {
            OR: [
              { attributedTeamId: { in: [] } },
              { attributedTeamId: null, dataset: { teamId: { in: [] } } },
            ],
          },
        ],
      };
      expect(prisma.evalRun.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(prisma.evalRun.count).toHaveBeenCalledWith({ where });
    });
  });

  describe('GET /evals/suite-health', () => {
    it('reports each dataset’s quarantined share and unscreened cases beside the thresholds', async () => {
      const { app, prisma } = await buildApp();
      prisma.evalDataset.findMany.mockResolvedValue([
        { id: 'd2', name: 'Empty', slug: 'empty' },
        { id: 'd1', name: 'Bench', slug: 'bench' },
      ]);
      // The by-state groups, and the never-screened (flakeRuns 0) count per dataset.
      prisma.evalCase.groupBy.mockImplementation(async (args: { by: string[] }) =>
        args.by.length === 1
          ? [{ _count: { _all: 1 }, datasetId: 'd1' }]
          : [
              { _count: { _all: 6 }, datasetId: 'd1', flakeScreened: true, quarantined: false },
              { _count: { _all: 1 }, datasetId: 'd1', flakeScreened: true, quarantined: true },
              { _count: { _all: 1 }, datasetId: 'd1', flakeScreened: false, quarantined: true },
              { _count: { _all: 2 }, datasetId: 'd1', flakeScreened: false, quarantined: false },
            ]
      );
      prisma.evalCase.findMany.mockImplementation(
        async (args: { where: { flakeRuns: unknown } }) =>
          args.where.flakeRuns === 0 ? [{ id: 'c9' }] : [{ id: 'c10' }]
      );
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals/suite-health',
      });
      expect(res.statusCode).toBe(200);
      expect(prisma.evalCase.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 50,
          where: {
            datasetId: 'd1',
            flakeRuns: { gt: 0 },
            flakeScreened: false,
            quarantined: false,
          },
        })
      );
      expect(JSON.parse(res.payload).data).toEqual({
        datasets: [
          {
            cases: 10,
            datasetId: 'd1',
            flakeScreened: 7,
            name: 'Bench',
            neverScreened: 1,
            neverScreenedCaseIds: ['c9'],
            quarantined: 2,
            screenFailed: 1,
            screenFailedCaseIds: ['c10'],
            slug: 'bench',
            staleRate: 0.2,
          },
          {
            cases: 0,
            datasetId: 'd2',
            flakeScreened: 0,
            name: 'Empty',
            neverScreened: 0,
            neverScreenedCaseIds: [],
            quarantined: 0,
            screenFailed: 0,
            screenFailedCaseIds: [],
            slug: 'empty',
            staleRate: 0,
          },
        ],
        thresholds: { maxFlakeRate: 0.1, maxStaleRate: 0.2, minKappa: 0.4 },
      });
    });

    it('lists at most the oldest 50 unscreened case ids, beside the full counts', async () => {
      const { app, prisma } = await buildApp();
      prisma.evalDataset.findMany.mockResolvedValue([{ id: 'd1', name: 'Big', slug: 'big' }]);
      prisma.evalCase.groupBy.mockImplementation(async (args: { by: string[] }) =>
        args.by.length === 1
          ? [{ _count: { _all: 60 }, datasetId: 'd1' }]
          : [{ _count: { _all: 120 }, datasetId: 'd1', flakeScreened: false, quarantined: false }]
      );
      // The database applies `take`: the read never holds more than 50 ids.
      prisma.evalCase.findMany.mockImplementation(
        async (args: { take: number; where: { flakeRuns: unknown } }) =>
          Array.from({ length: args.take }, (_, i) => ({
            id: `${args.where.flakeRuns === 0 ? 'n' : 'f'}${i}`,
          }))
      );
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals/suite-health',
      });
      const [d] = JSON.parse(res.payload).data.datasets;
      expect(d.neverScreened).toBe(60);
      expect(d.neverScreenedCaseIds).toHaveLength(50);
      expect(d.neverScreenedCaseIds[0]).toBe('n0');
      expect(d.screenFailed).toBe(60);
      expect(d.screenFailedCaseIds).toHaveLength(50);
      expect(prisma.evalCase.findMany).toHaveBeenCalledTimes(2);
    });

    it('counts only the cases of datasets the caller may read', async () => {
      const { app, prisma } = await buildApp('ENGINEER');
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals/suite-health',
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.datasets).toEqual([]);
      expect(prisma.evalDataset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { scope: 'TEAM', teamId: { in: [] } } })
      );
      for (const [args] of prisma.evalCase.groupBy.mock.calls) {
        expect(args.where.datasetId).toEqual({ in: [] });
      }
    });
  });

  describe('GET /evals/:id', () => {
    it('marks a case whose failed screen came from killed runs as not checkable', async () => {
      const { app, prisma } = await buildApp();
      const at = new Date('2026-09-01T00:00:00.000Z');
      const base = {
        baselineSha: 'abc',
        createdAt: at,
        datasetId: 'd1',
        goldenTest: 'yarn test',
        input: {},
        reference: null,
        repoUrl: 'https://x/y',
        tags: [],
      };
      prisma.evalDataset.findUnique.mockResolvedValue({
        _count: { cases: 2 },
        cases: [
          { ...base, flakeRuns: 3, flakeScreened: false, flakeScreenInfraErrors: 3, id: 'env' },
          { ...base, flakeRuns: 3, flakeScreened: false, flakeScreenInfraErrors: 1, id: 'flaky' },
        ],
        createdAt: at,
        description: null,
        id: 'd1',
        name: 'Golden',
        scope: 'GLOBAL',
        slug: 'golden',
      });
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/platform/evals/33333333-3333-4333-8333-333333333333',
      });
      expect(res.statusCode).toBe(200);
      const cases = res.json().data.cases as { id: string; screenEnvironmentFailed: boolean }[];
      expect(cases.map((c) => [c.id, c.screenEnvironmentFailed])).toEqual([
        ['env', true],
        ['flaky', false],
      ]);
    });
  });

  describe('POST /evals/:id/rescreen', () => {
    const DS = '11111111-1111-4111-8111-111111111111';
    const CASE = '22222222-2222-4222-8222-222222222222';

    it('resets every case of the dataset, audits it, and starts the screen', async () => {
      const { app, prisma, startEvalScreenWorkflow } = await buildApp();
      prisma.evalDataset.findUnique.mockResolvedValue({ id: DS });
      prisma.evalCase.updateMany.mockResolvedValue({ count: 3 });
      prisma.evalCase.count
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1);
      const res = await app.inject({
        headers: AUTH,
        method: 'POST',
        url: `/api/v1/platform/evals/${DS}/rescreen`,
      });
      expect(res.statusCode).toBe(202);
      expect(res.json().data).toEqual({ reset: 3, screenStarted: true });
      expect(prisma.evalCase.updateMany).toHaveBeenCalledWith({
        data: { flakeRuns: 0, flakeScreened: false, flakeScreenInfraErrors: 0 },
        where: { datasetId: DS },
      });
      expect(prisma.configAuditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'UPDATE',
          actorId: 'admin-1',
          // What the reset discards: screened, failed-screen and never-screened counts.
          beforeJson: { failed: 1, neverScreened: 1, screened: 1 },
          entityId: DS,
          entityType: 'EvalDataset',
        }),
      });
      expect(startEvalScreenWorkflow).toHaveBeenCalledWith(`eval-screen-${DS}`, {
        datasetId: DS,
      });
    });

    it('resets one case of the dataset', async () => {
      const { app, prisma } = await buildApp();
      prisma.evalDataset.findUnique.mockResolvedValue({ id: DS });
      prisma.evalCase.updateMany.mockResolvedValue({ count: 1 });
      const res = await app.inject({
        headers: AUTH,
        method: 'POST',
        url: `/api/v1/platform/evals/${DS}/cases/${CASE}/rescreen`,
      });
      expect(res.statusCode).toBe(202);
      expect(prisma.evalCase.updateMany).toHaveBeenCalledWith({
        data: { flakeRuns: 0, flakeScreened: false, flakeScreenInfraErrors: 0 },
        where: { datasetId: DS, id: CASE },
      });
    });

    it('404s a case that is not in the dataset, without auditing or screening', async () => {
      const { app, prisma, startEvalScreenWorkflow } = await buildApp();
      prisma.evalDataset.findUnique.mockResolvedValue({ id: DS });
      prisma.evalCase.updateMany.mockResolvedValue({ count: 0 });
      const res = await app.inject({
        headers: AUTH,
        method: 'POST',
        url: `/api/v1/platform/evals/${DS}/cases/${CASE}/rescreen`,
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('CASE_NOT_FOUND');
      expect(prisma.configAuditLog.create).not.toHaveBeenCalled();
      expect(startEvalScreenWorkflow).not.toHaveBeenCalled();
    });

    it('404s a missing dataset', async () => {
      const { app, prisma } = await buildApp();
      prisma.evalDataset.findUnique.mockResolvedValue(null);
      const res = await app.inject({
        headers: AUTH,
        method: 'POST',
        url: `/api/v1/platform/evals/${DS}/rescreen`,
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('DATASET_NOT_FOUND');
      expect(prisma.evalCase.updateMany).not.toHaveBeenCalled();
    });

    it('still resets the cases when the screen cannot start', async () => {
      const { app, prisma, startEvalScreenWorkflow } = await buildApp();
      startEvalScreenWorkflow.mockRejectedValue(new Error('temporal unreachable'));
      prisma.evalDataset.findUnique.mockResolvedValue({ id: DS });
      prisma.evalCase.updateMany.mockResolvedValue({ count: 2 });
      const res = await app.inject({
        headers: AUTH,
        method: 'POST',
        url: `/api/v1/platform/evals/${DS}/rescreen`,
      });
      expect(res.statusCode).toBe(202);
      expect(res.json().data).toEqual({ reset: 2, screenStarted: false });
    });

    it("hides another team's dataset from a non-member as missing", async () => {
      const { app, prisma } = await buildApp('ENGINEER');
      prisma.evalDataset.findUnique.mockResolvedValue({ id: DS, scope: 'TEAM', teamId: 'team-b' });
      const res = await app.inject({
        headers: AUTH,
        method: 'POST',
        url: `/api/v1/platform/evals/${DS}/rescreen`,
      });
      expect(res.statusCode).toBe(404);
      expect(prisma.evalCase.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('PATCH /evals/:id/cases/:caseId', () => {
    const DS = '11111111-1111-4111-8111-111111111111';
    const CASE = '22222222-2222-4222-8222-222222222222';
    const url = `/api/v1/platform/evals/${DS}/cases/${CASE}`;
    const row = (stack: string | null) => ({
      baselineSha: 'abc',
      createdAt: new Date('2026-06-24T00:00:00Z'),
      datasetId: DS,
      flakeRuns: 3,
      flakeScreened: true,
      flakeScreenInfraErrors: 0,
      goldenTest: 'yarn test',
      id: CASE,
      input: {},
      reference: null,
      repoUrl: 'https://x/y',
      stack,
      tags: [],
    });
    const patch = (app: Awaited<ReturnType<typeof buildApp>>['app'], payload: unknown) =>
      app.inject({ headers: AUTH, method: 'PATCH', payload: payload as object, url });

    it('changes the stack, resets the screen, audits it and starts the screen', async () => {
      const { app, prisma, startEvalScreenWorkflow } = await buildApp();
      prisma.evalCase.findFirst.mockResolvedValue(row(null));
      prisma.evalCase.update.mockResolvedValue({
        ...row('jvm'),
        flakeRuns: 0,
        flakeScreened: false,
      });
      const res = await patch(app, { stack: 'jvm' });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ flakeScreened: false, id: CASE, stack: 'jvm' });
      expect(prisma.evalCase.findFirst).toHaveBeenCalledWith({
        where: { datasetId: DS, id: CASE },
      });
      expect(prisma.evalCase.update).toHaveBeenCalledWith({
        data: {
          flakeRuns: 0,
          flakeScreened: false,
          flakeScreenInfraErrors: 0,
          quarantined: false,
          stack: 'jvm',
        },
        where: { id: CASE },
      });
      expect(prisma.configAuditLog.create).toHaveBeenCalledTimes(1);
      expect(prisma.configAuditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'UPDATE',
          actorId: 'admin-1',
          afterJson: { stack: 'jvm' },
          beforeJson: { stack: null },
          entityId: CASE,
          entityType: 'EvalCase',
        }),
      });
      expect(startEvalScreenWorkflow).toHaveBeenCalledWith(`eval-screen-${DS}`, {
        datasetId: DS,
      });
      expect(res.json().screenStarted).toBe(true);
    });

    it('reports that the screen did not start, instead of claiming it did', async () => {
      const { app, prisma, startEvalScreenWorkflow } = await buildApp();
      prisma.evalCase.findFirst.mockResolvedValue(row(null));
      prisma.evalCase.update.mockResolvedValue(row('go'));
      startEvalScreenWorkflow.mockRejectedValueOnce(new Error('temporal down'));
      const res = await patch(app, { stack: 'go' });
      expect(res.statusCode).toBe(200);
      expect(res.json().screenStarted).toBe(false);
    });

    it('takes a quarantined case out of quarantine along with the reset', async () => {
      const { app, prisma } = await buildApp();
      prisma.evalCase.findFirst.mockResolvedValue({ ...row('python'), quarantined: true });
      prisma.evalCase.update.mockResolvedValue(row('jvm'));
      await patch(app, { stack: 'jvm' });
      expect(prisma.evalCase.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ quarantined: false }) })
      );
    });

    it('clears the stack with null', async () => {
      const { app, prisma } = await buildApp();
      prisma.evalCase.findFirst.mockResolvedValue(row('python'));
      prisma.evalCase.update.mockResolvedValue(row(null));
      const res = await patch(app, { stack: null });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.stack).toBeNull();
      expect(prisma.evalCase.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ stack: null }) })
      );
    });

    it('writes nothing and starts no screen when the stack is unchanged', async () => {
      const { app, prisma, startEvalScreenWorkflow } = await buildApp();
      prisma.evalCase.findFirst.mockResolvedValue(row('go'));
      const res = await patch(app, { stack: 'go' });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ flakeScreened: true, stack: 'go' });
      expect(prisma.evalCase.update).not.toHaveBeenCalled();
      expect(prisma.configAuditLog.create).not.toHaveBeenCalled();
      expect(startEvalScreenWorkflow).not.toHaveBeenCalled();
    });

    it('treats null and node as the same environment: no write, no re-screen', async () => {
      const { app, prisma, startEvalScreenWorkflow } = await buildApp();
      prisma.evalCase.findFirst.mockResolvedValue(row(null));
      expect((await patch(app, { stack: 'node' })).statusCode).toBe(200);
      prisma.evalCase.findFirst.mockResolvedValue(row('node'));
      expect((await patch(app, { stack: null })).statusCode).toBe(200);
      expect(prisma.evalCase.update).not.toHaveBeenCalled();
      expect(startEvalScreenWorkflow).not.toHaveBeenCalled();
    });

    it('refuses an unknown stack or an extra field without writing', async () => {
      const { app, prisma } = await buildApp();
      prisma.evalCase.findFirst.mockResolvedValue(row(null));
      expect((await patch(app, { stack: 'ruby' })).statusCode).toBe(400);
      expect((await patch(app, { stack: 'go', tags: [] })).statusCode).toBe(400);
      expect((await patch(app, {})).statusCode).toBe(400);
      expect(prisma.evalCase.update).not.toHaveBeenCalled();
    });

    it('404s a case that is not in the dataset', async () => {
      const { app, prisma, startEvalScreenWorkflow } = await buildApp();
      prisma.evalCase.findFirst.mockResolvedValue(null);
      const res = await patch(app, { stack: 'go' });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('CASE_NOT_FOUND');
      expect(prisma.evalCase.update).not.toHaveBeenCalled();
      expect(startEvalScreenWorkflow).not.toHaveBeenCalled();
    });

    it("hides another team's dataset from a non-member as missing", async () => {
      const { app, prisma } = await buildApp('ENGINEER');
      prisma.evalDataset.findUnique.mockResolvedValue({ id: DS, scope: 'TEAM', teamId: 'team-b' });
      const res = await patch(app, { stack: 'go' });
      expect(res.statusCode).toBe(404);
      expect(prisma.evalCase.findFirst).not.toHaveBeenCalled();
      expect(prisma.evalCase.update).not.toHaveBeenCalled();
    });

    it('still changes the stack when the screen cannot start', async () => {
      const { app, prisma, startEvalScreenWorkflow } = await buildApp();
      startEvalScreenWorkflow.mockRejectedValue(new Error('temporal unreachable'));
      prisma.evalCase.findFirst.mockResolvedValue(row(null));
      prisma.evalCase.update.mockResolvedValue(row('go'));
      const res = await patch(app, { stack: 'go' });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.stack).toBe('go');
    });
  });
});

describe('PUT /evals/:id/setup-secrets-repository', () => {
  const put = (app: Awaited<ReturnType<typeof buildApp>>['app'], connectionId: string | null) =>
    app.inject({
      headers: AUTH,
      method: 'PUT',
      payload: { connectionId },
      url: '/api/v1/platform/evals/00000000-0000-4000-8000-000000000001/setup-secrets-repository',
    });
  const REPO = '00000000-0000-4000-8000-0000000000aa';
  const teamDataset = {
    id: 'd1',
    scope: 'TEAM',
    setupSecretsConnectionId: null,
    teamId: 'team-a',
  };

  it('links a repository of the dataset team and audits the change', async () => {
    const { app, prisma } = await buildApp();
    prisma.evalDataset.findUnique.mockResolvedValue(teamDataset);
    prisma.connection.findUnique.mockResolvedValue({ teamId: 'team-a', type: 'git_repo' });
    const res = await put(app, REPO);
    expect(res.statusCode).toBe(200);
    expect(prisma.evalDataset.updateMany).toHaveBeenCalledWith({
      data: { setupSecretsConnectionId: REPO },
      where: { id: 'd1', orgId: undefined, scope: 'TEAM', teamId: 'team-a' },
    });
    expect(prisma.configAuditLog.create).toHaveBeenCalledOnce();
  });

  it("refuses another team's repository for a team dataset", async () => {
    const { app, prisma } = await buildApp();
    prisma.evalDataset.findUnique.mockResolvedValue(teamDataset);
    prisma.connection.findUnique.mockResolvedValue({ teamId: 'team-b', type: 'git_repo' });
    const res = await put(app, REPO);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error.code).toBe('REPO_NOT_IN_DATASET_TEAM');
    expect(prisma.evalDataset.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a repository outside an organization dataset's organization", async () => {
    const { app, prisma } = await buildApp();
    prisma.evalDataset.findUnique.mockResolvedValue({
      ...teamDataset,
      orgId: 'org-a',
      scope: 'ORGANIZATION',
      teamId: null,
    });
    prisma.connection.findUnique.mockResolvedValue({
      team: { orgId: 'org-b' },
      teamId: 'team-b',
      type: 'git_repo',
    });
    const res = await put(app, REPO);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error.code).toBe('REPO_NOT_IN_DATASET_ORG');
    prisma.connection.findUnique.mockResolvedValue({
      team: { orgId: 'org-a' },
      teamId: 'team-a',
      type: 'git_repo',
    });
    expect((await put(app, REPO)).statusCode).toBe(200);
    expect(prisma.evalDataset.updateMany).toHaveBeenCalledOnce();
  });

  it('refuses a connection that is not a repository', async () => {
    const { app, prisma } = await buildApp();
    prisma.evalDataset.findUnique.mockResolvedValue(teamDataset);
    prisma.connection.findUnique.mockResolvedValue({ teamId: 'team-a', type: 'jira' });
    expect((await put(app, REPO)).statusCode).toBe(404);
    expect(prisma.evalDataset.updateMany).not.toHaveBeenCalled();
  });

  it('clears the link', async () => {
    const { app, prisma } = await buildApp();
    prisma.evalDataset.findUnique.mockResolvedValue({
      ...teamDataset,
      setupSecretsConnectionId: REPO,
    });
    expect((await put(app, null)).statusCode).toBe(200);
    expect(prisma.evalDataset.updateMany).toHaveBeenCalledWith({
      data: { setupSecretsConnectionId: null },
      where: expect.objectContaining({ id: 'd1' }),
    });
  });

  it('answers 409 when the dataset moved to another tenant after the check', async () => {
    const { app, prisma } = await buildApp();
    prisma.evalDataset.findUnique.mockResolvedValue(teamDataset);
    prisma.connection.findUnique.mockResolvedValue({ teamId: 'team-a', type: 'git_repo' });
    prisma.evalDataset.updateMany.mockResolvedValue({ count: 0 });
    const res = await put(app, REPO);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('DATASET_CHANGED');
    expect(prisma.configAuditLog.create).not.toHaveBeenCalled();
  });

  it("hides another team's dataset from a non-member as missing", async () => {
    const { app, prisma } = await buildApp('ENGINEER');
    prisma.evalDataset.findUnique.mockResolvedValue(teamDataset);
    expect((await put(app, REPO)).statusCode).toBe(404);
    expect(prisma.evalDataset.updateMany).not.toHaveBeenCalled();
  });
});

describe('team access to eval datasets', () => {
  const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const DS = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const RUN = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const REPO = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const dataset = (over: Record<string, unknown> = {}) => ({
    _count: { cases: 0 },
    cases: [],
    createdAt: new Date('2026-06-24T00:00:00Z'),
    description: null,
    id: DS,
    lessons: [],
    name: 'Team A set',
    orgId: null,
    scope: 'TEAM',
    setupSecretsConnection: null,
    setupSecretsConnectionId: null,
    slug: 'team-a-set',
    team: null,
    teamId: A,
    ...over,
  });
  const GLOBAL = { scope: 'GLOBAL', teamId: null };

  type Caller = 'platformAdmin' | 'managerA' | 'memberA' | 'memberB' | 'outsider';
  const app = async (caller: Caller, teamActive = true) => {
    const standing = emptyStanding();
    if (caller === 'managerA') {
      setTeam(standing, A, { isActive: teamActive, role: 'ADMIN' });
      setTeam(standing, B, { role: 'LEAD' });
    } else if (caller === 'memberA') {
      setTeam(standing, A, { isActive: teamActive, role: 'MEMBER' });
    } else if (caller === 'memberB') {
      setTeam(standing, B, { role: 'MEMBER' });
    } else {
      // Teams exist whether or not the caller belongs to them.
      setTeam(standing, A, { isActive: teamActive });
      setTeam(standing, B);
    }
    return buildApp(
      caller === 'platformAdmin' ? 'ADMIN' : 'ENGINEER',
      async () => {},
      'connected',
      standing
    );
  };
  const get = (built: Awaited<ReturnType<typeof buildApp>>, url: string) =>
    built.app.inject({ headers: AUTH, method: 'GET', url: `/api/v1/platform${url}` });
  const send = (
    built: Awaited<ReturnType<typeof buildApp>>,
    method: 'POST' | 'PATCH' | 'PUT',
    url: string,
    payload: object = {}
  ) => built.app.inject({ headers: AUTH, method, payload, url: `/api/v1/platform${url}` });

  describe('reads', () => {
    it("reads only the owner's teams' datasets through a platform admin's scoped token", async () => {
      const standing = emptyStanding();
      setTeam(standing, A, { role: 'MEMBER' });
      setTeam(standing, B);
      const built = await buildApp('ADMIN', async () => {}, 'connected', standing, ['read']);
      const res = await built.app.inject({
        headers: { authorization: 'Bearer ats_person' },
        method: 'GET',
        url: '/api/v1/platform/evals',
      });
      expect(res.statusCode).toBe(200);
      expect(built.prisma.evalDataset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { scope: 'TEAM', teamId: { in: [A] } } })
      );
      built.prisma.evalDataset.findUnique.mockResolvedValue(dataset(GLOBAL));
      const global = await built.app.inject({
        headers: { authorization: 'Bearer ats_person' },
        method: 'GET',
        url: `/api/v1/platform/evals/${DS}`,
      });
      expect(global.statusCode).toBe(404);
    });

    it.each([
      ['platformAdmin', undefined],
      ['managerA', { scope: 'TEAM', teamId: { in: [A, B] } }],
      ['memberA', { scope: 'TEAM', teamId: { in: [A] } }],
      ['memberB', { scope: 'TEAM', teamId: { in: [B] } }],
      ['outsider', { scope: 'TEAM', teamId: { in: [] } }],
    ] as const)('lists the datasets %s may read, and no other', async (caller, where) => {
      const built = await app(caller);
      expect((await get(built, '/evals')).statusCode).toBe(200);
      // A platform admin's listing has no filter at all (it runs unscoped); every other caller's
      // is narrowed to the TEAM datasets of the teams they may read.
      expect(vi.mocked(built.prisma.evalDataset.findMany).mock.calls[0]?.[0]?.where).toEqual(where);
    });

    it.each([
      ['platformAdmin', 200],
      ['managerA', 200],
      ['memberA', 200],
      ['memberB', 404],
      ['outsider', 404],
    ] as const)("answers %s on team A's dataset with %i", async (caller, status) => {
      const built = await app(caller);
      built.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
      built.prisma.evalLesson.findMany.mockResolvedValue([]);
      built.prisma.evalRun.findUnique.mockResolvedValue({
        baselineRef: 'a',
        baselineRuntime: null,
        candidateRef: 'b',
        candidateRuntime: null,
        dataset: { name: 'Team A set', scope: 'TEAM', slug: 'team-a-set', teamId: A },
        datasetId: DS,
        endedAt: null,
        id: RUN,
        startedAt: new Date('2026-06-24T00:00:00Z'),
        status: 'RUNNING',
        summary: null,
      });
      for (const url of [`/evals/${DS}`, `/evals/${DS}/lessons`, `/evals/runs/${RUN}`]) {
        const res = await get(built, url);
        expect(res.statusCode, url).toBe(status);
        if (status === 404) {
          expect(res.payload).not.toContain('Team A set');
        }
      }
    });

    it.each(['managerA', 'memberA'] as const)(
      'hides a platform-wide dataset and its runs from %s',
      async (caller) => {
        const built = await app(caller);
        built.prisma.evalDataset.findUnique.mockResolvedValue(dataset(GLOBAL));
        built.prisma.evalRun.findUnique.mockResolvedValue({
          dataset: { name: 'Global set', ...GLOBAL, slug: 'g' },
          id: RUN,
        });
        for (const url of [`/evals/${DS}`, `/evals/${DS}/lessons`, `/evals/runs/${RUN}`]) {
          expect((await get(built, url)).statusCode, url).toBe(404);
        }
      }
    );

    it("narrows results, trends, runs and suite health to a member's own team", async () => {
      const built = await app('memberA');
      const runWhere = {
        AND: [
          { dataset: { scope: 'TEAM' } },
          {
            OR: [
              { attributedTeamId: { in: [A] } },
              { attributedTeamId: null, dataset: { teamId: { in: [A] } } },
            ],
          },
        ],
      };
      expect((await get(built, '/evals/results')).statusCode).toBe(200);
      expect(built.prisma.evalResult.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ evalRun: runWhere }) })
      );
      expect((await get(built, '/evals/trends?window=7')).statusCode).toBe(200);
      expect(built.prisma.evalResult.groupBy).toHaveBeenCalled();
      for (const [args] of built.prisma.evalResult.groupBy.mock.calls) {
        expect(args.where.evalRun).toEqual(runWhere);
      }
      expect((await get(built, '/evals/runs')).statusCode).toBe(200);
      expect(built.prisma.evalRun.count).toHaveBeenCalledWith({ where: runWhere });
      built.prisma.evalDataset.findMany.mockResolvedValue([
        { id: DS, name: 'Team A set', slug: 'team-a-set' },
      ]);
      expect((await get(built, '/evals/suite-health')).statusCode).toBe(200);
      for (const [args] of built.prisma.evalCase.groupBy.mock.calls) {
        expect(args.where.datasetId).toEqual({ in: [DS] });
      }
    });

    describe('after the dataset moves from team A to team B', () => {
      /** Whether a run row satisfies a Prisma `where` of the shape the run filter builds. */
      const matches = (where: unknown, row: Record<string, unknown>): boolean =>
        Object.entries(where as Record<string, unknown>).every(([key, cond]) => {
          if (key === 'AND') {
            return (cond as unknown[]).every((c) => matches(c, row));
          }
          if (key === 'OR') {
            return (cond as unknown[]).some((c) => matches(c, row));
          }
          const value = row[key];
          if (cond === null) {
            return value === null;
          }
          if (typeof cond === 'object' && cond !== null && 'in' in cond) {
            return (cond.in as unknown[]).includes(value);
          }
          if (typeof cond === 'object' && cond !== null) {
            return matches(cond, value as Record<string, unknown>);
          }
          return value === cond;
        });
      const movedDataset = { name: 'Team A set', scope: 'TEAM', slug: 'team-a-set', teamId: B };
      const runs = {
        // Ran while the dataset was A's.
        ranUnderA: { attributedTeamId: A, dataset: movedDataset, id: RUN },
        // Ran after the move.
        ranUnderB: { attributedTeamId: B, dataset: movedDataset, id: 'run-b' },
        // Older than attribution: follows the dataset's current team.
        unattributed: { attributedTeamId: null, dataset: movedDataset, id: 'run-old' },
      };
      const visibleTo = async (caller: Caller) => {
        const built = await app(caller);
        await get(built, '/evals/runs');
        const where = built.prisma.evalRun.count.mock.calls[0]?.[0].where;
        return Object.entries(runs)
          .filter(([, row]) => matches(where, row))
          .map(([name]) => name);
      };

      it("leaves A's runs with A and gives B only its own and the unattributed ones", async () => {
        expect(await visibleTo('memberA')).toEqual(['ranUnderA']);
        expect(await visibleTo('memberB')).toEqual(['ranUnderB', 'unattributed']);
        expect(await visibleTo('outsider')).toEqual([]);
      });

      it.each([
        ['memberA', 200],
        ['memberB', 404],
      ] as const)(
        "answers %s on a run A made, now under B's dataset, with %i",
        async (caller, status) => {
          const built = await app(caller);
          built.prisma.evalRun.findUnique.mockResolvedValue({
            ...runs.ranUnderA,
            baselineRef: 'main',
            candidateRef: 'feat',
            datasetId: DS,
            endedAt: null,
            startedAt: new Date('2026-06-24T00:00:00Z'),
            status: 'SUCCESS',
            summary: null,
          });
          expect((await get(built, `/evals/runs/${RUN}`)).statusCode).toBe(status);
        }
      );

      it('hides a run of a dataset made platform-wide from the team it ran under', async () => {
        const built = await app('memberA');
        built.prisma.evalRun.findUnique.mockResolvedValue({
          attributedTeamId: A,
          dataset: { name: 'Now global', ...GLOBAL, slug: 'g' },
          id: RUN,
        });
        expect((await get(built, `/evals/runs/${RUN}`)).statusCode).toBe(404);
      });
    });

    it('leaves results, trends and runs unfiltered for a platform admin', async () => {
      const built = await app('platformAdmin');
      await get(built, '/evals/results');
      expect(built.prisma.evalResult.findMany.mock.calls[0]?.[0].where).not.toHaveProperty(
        'evalRun'
      );
      await get(built, '/evals/runs');
      expect(built.prisma.evalRun.count).toHaveBeenCalledWith({ where: {} });
    });

    it('keeps judge rubrics platform-only', async () => {
      for (const caller of ['managerA', 'memberA'] as const) {
        const built = await app(caller);
        expect((await get(built, '/evals/rubrics')).statusCode).toBe(403);
        expect(
          (await send(built, 'POST', '/evals/rubrics', { promptText: 'x', slug: 'r' })).statusCode
        ).toBe(403);
      }
    });
  });

  describe('writes', () => {
    it.each([
      ['platformAdmin', 200],
      ['managerA', 200],
      ['memberA', 403],
      ['memberB', 404],
      ['outsider', 404],
    ] as const)("answers %s renaming team A's dataset with %i", async (caller, status) => {
      const built = await app(caller);
      built.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
      const res = await send(built, 'PATCH', `/evals/${DS}`, { name: 'Renamed' });
      expect(res.statusCode).toBe(status);
      if (status === 403) {
        expect(res.json().error.missing).toBe('team.evals.manage');
      }
      if (status !== 200) {
        expect(built.prisma.evalDataset.updateMany).not.toHaveBeenCalled();
      }
    });

    it.each([
      ['rescreen', 'POST', `/evals/${DS}/rescreen`, {}],
      ['case stack', 'PATCH', `/evals/${DS}/cases/${RUN}`, { stack: 'go' }],
      ['corpus', 'PUT', `/evals/${DS}/lessons`, { lessons: [] }],
      ['lesson import', 'POST', `/evals/${DS}/lessons/import`, { repoId: REPO }],
      ['setup secrets', 'PUT', `/evals/${DS}/setup-secrets-repository`, { connectionId: null }],
      ['launch', 'POST', '/evals/runs', { baselineRef: 'a', candidateRef: 'b', datasetId: DS }],
    ] as const)(
      'refuses a member of the team the %s of its dataset',
      async (_n, method, url, body) => {
        const built = await app('memberA');
        built.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
        const res = await send(built, method, url, body);
        expect(res.statusCode).toBe(403);
        expect(res.json().error.missing).toBe('team.evals.manage');
        expect(built.replaceEvalLessons).not.toHaveBeenCalled();
        expect(built.prisma.evalRun.create).not.toHaveBeenCalled();
        expect(built.prisma.evalCase.updateMany).not.toHaveBeenCalled();
      }
    );

    describe('bounds on the screening a team admin starts', () => {
      const caseBody = (i: number) => ({
        baselineSha: 'abc',
        goldenTest: 'yarn test',
        input: `Fix ${i}`,
        repoUrl: `https://github.com/acme/app-${i}`,
      });
      const create = (built: Awaited<ReturnType<typeof buildApp>>, n: number) =>
        send(built, 'POST', '/evals', {
          cases: Array.from({ length: n }, (_, i) => caseBody(i)),
          name: 'Big',
          slug: 'big',
          teamId: A,
        });

      it("refuses a team admin's dataset over the case cap, and not a platform admin's", async () => {
        settings['evals.teamMaxCases'] = 3;
        try {
          const team = await app('managerA');
          team.prisma.team.findUnique.mockResolvedValue({ isActive: true, name: 'A' });
          const refused = await create(team, 4);
          expect(refused.statusCode).toBe(400);
          expect(refused.json().error.code).toBe('TOO_MANY_CASES');
          expect(team.prisma.evalDataset.create).not.toHaveBeenCalled();
          expect(team.startEvalScreenWorkflow).not.toHaveBeenCalled();

          const admin = await app('platformAdmin');
          admin.prisma.team.findUnique.mockResolvedValue({ isActive: true, name: 'A' });
          admin.prisma.evalDataset.create.mockResolvedValue({
            ...dataset(),
            _count: { cases: 4 },
          });
          expect((await create(admin, 4)).statusCode).toBe(201);
        } finally {
          settings['evals.teamMaxCases'] = 200;
        }
      });

      it.each([
        ['rescreen', 'POST', `/evals/${DS}/rescreen`, {}],
        ['case rescreen', 'POST', `/evals/${DS}/cases/${RUN}/rescreen`, {}],
        ['case stack', 'PATCH', `/evals/${DS}/cases/${RUN}`, { stack: 'go' }],
      ] as const)(
        "refuses a team admin's %s while the dataset's screen runs",
        async (_n, method, url, body) => {
          const built = await app('managerA');
          built.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
          built.prisma.evalCase.findFirst.mockResolvedValue({ id: RUN, stack: null });
          built.isWorkflowRunning.mockResolvedValue(true);
          const res = await send(built, method, url, body);
          expect(res.statusCode).toBe(409);
          expect(res.json().error.code).toBe('SCREEN_IN_PROGRESS');
          expect(built.isWorkflowRunning).toHaveBeenCalledWith(`eval-screen-${DS}`);
          expect(built.prisma.evalCase.updateMany).not.toHaveBeenCalled();
          expect(built.prisma.evalCase.update).not.toHaveBeenCalled();
          expect(built.startEvalScreenWorkflow).not.toHaveBeenCalled();
        }
      );

      it('fails closed when Temporal cannot say whether a screen runs', async () => {
        const built = await app('managerA');
        built.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
        built.isWorkflowRunning.mockRejectedValue(new Error('unreachable'));
        const res = await send(built, 'POST', `/evals/${DS}/rescreen`);
        expect(res.statusCode).toBe(503);
        expect(built.prisma.evalCase.updateMany).not.toHaveBeenCalled();
      });

      it("never holds a platform admin's re-screen to a running screen", async () => {
        const built = await app('platformAdmin');
        built.prisma.evalDataset.findUnique.mockResolvedValue({ id: DS });
        built.isWorkflowRunning.mockResolvedValue(true);
        expect((await send(built, 'POST', `/evals/${DS}/rescreen`)).statusCode).toBe(202);
        expect(built.isWorkflowRunning).not.toHaveBeenCalled();
      });
    });

    it.each([
      ['memberA', 403],
      ['memberB', 404],
      ['outsider', 404],
    ] as const)(
      "answers %s's launch with %i before saying anything about Temporal",
      async (caller, status) => {
        const standing = emptyStanding();
        if (caller === 'memberA') {
          setTeam(standing, A, { role: 'MEMBER' });
        } else {
          setTeam(standing, A);
          setTeam(standing, B, caller === 'memberB' ? { role: 'MEMBER' } : {});
        }
        const built = await buildApp('ENGINEER', async () => {}, 'connecting', standing);
        built.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
        const res = await send(built, 'POST', '/evals/runs', {
          baselineRef: 'a',
          candidateRef: 'b',
          datasetId: DS,
        });
        expect(res.statusCode).toBe(status);
        expect(built.prisma.evalRun.create).not.toHaveBeenCalled();
      }
    );

    it("lets a team admin re-check, edit the corpus of and launch their team's dataset", async () => {
      const built = await app('managerA');
      built.prisma.evalDataset.findUnique.mockResolvedValue(
        dataset({
          team: {
            id: A,
            isActive: true,
            monthlyBudgetUsdCents: null,
            name: 'A',
            organization: { id: 'org-1', monthlyBudgetUsdCents: null },
          },
        })
      );
      built.prisma.evalRun.create.mockResolvedValue({
        baselineRef: 'a',
        candidateRef: 'b',
        datasetId: DS,
        endedAt: null,
        id: RUN,
        startedAt: new Date(),
        status: 'RUNNING',
        summary: null,
      });
      expect((await send(built, 'POST', `/evals/${DS}/rescreen`)).statusCode).toBe(202);
      expect((await send(built, 'PUT', `/evals/${DS}/lessons`, { lessons: [] })).statusCode).toBe(
        200
      );
      const launch = await send(built, 'POST', '/evals/runs', {
        baselineRef: 'a',
        candidateRef: 'b',
        datasetId: DS,
      });
      expect(launch.statusCode).toBe(202);
      // Attributed at launch, so a later move of the dataset leaves the run with team A.
      expect(built.prisma.evalRun.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ attributedTeamId: A }),
      });
      expect(built.prisma.configAuditLog.create).toHaveBeenCalled();
    });

    it("holds a team admin's launch to the team's budget like a platform admin's", async () => {
      const built = await app('managerA');
      built.prisma.evalDataset.findUnique.mockResolvedValue(
        dataset({
          team: {
            id: A,
            isActive: true,
            monthlyBudgetUsdCents: 1000,
            name: 'Payments',
            organization: { id: 'org-1', monthlyBudgetUsdCents: null },
          },
        })
      );
      built.prisma.teamSpendUsd[A] = 10;
      const res = await send(built, 'POST', '/evals/runs', {
        baselineRef: 'a',
        candidateRef: 'b',
        datasetId: DS,
      });
      expect(res.statusCode).toBe(402);
      expect(res.json().error.code).toBe('TEAM_BUDGET_EXCEEDED');
      expect(built.prisma.evalRun.create).not.toHaveBeenCalled();
    });

    it('hides a platform-wide dataset from a team admin on every write', async () => {
      const built = await app('managerA');
      built.prisma.evalDataset.findUnique.mockResolvedValue(dataset(GLOBAL));
      for (const [method, url, body] of [
        ['PATCH', `/evals/${DS}`, { name: 'x' }],
        ['POST', `/evals/${DS}/rescreen`, {}],
        ['PUT', `/evals/${DS}/lessons`, { lessons: [] }],
        ['POST', '/evals/runs', { baselineRef: 'a', candidateRef: 'b', datasetId: DS }],
      ] as const) {
        expect((await send(built, method, url, body)).statusCode, url).toBe(404);
      }
    });

    it('refuses a deactivated team’s admin every write, while its members still read', async () => {
      const manager = await app('managerA', false);
      manager.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
      const res = await send(manager, 'PATCH', `/evals/${DS}`, { name: 'x' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.message).toMatch(/deactivated/);
      const member = await app('memberA', false);
      member.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
      expect((await get(member, `/evals/${DS}`)).statusCode).toBe(200);
    });

    describe('create', () => {
      const create = (built: Awaited<ReturnType<typeof buildApp>>, body: object) =>
        send(built, 'POST', '/evals', { name: 'X', slug: 'x', ...body });

      it('lets a team admin create a dataset of their team', async () => {
        const built = await app('managerA');
        built.prisma.team.findUnique.mockResolvedValue({ isActive: true, name: 'A' });
        built.prisma.evalDataset.create.mockResolvedValue(
          dataset({ _count: { cases: 0 }, name: 'X', slug: 'x' })
        );
        const res = await create(built, { teamId: A });
        expect(res.statusCode).toBe(201);
        expect(built.prisma.evalDataset.create).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ scope: 'TEAM', teamId: A }) })
        );
        expect(built.prisma.configAuditLog.create).toHaveBeenCalledOnce();
      });

      it.each([
        ['no team', {}, 'platform.catalog.manage'],
        ['a GLOBAL scope', { scope: 'GLOBAL' }, 'platform.catalog.manage'],
        ['an ORGANIZATION scope', { scope: 'ORGANIZATION' }, 'platform.catalog.manage'],
        ['a team they lead but do not administer', { teamId: B }, 'team.evals.manage'],
      ])('refuses a team admin a dataset with %s', async (_n, body, missing) => {
        const built = await app('managerA');
        const res = await create(built, body);
        expect(res.statusCode).toBe(403);
        expect(res.json().error.missing).toBe(missing);
        expect(built.prisma.team.findUnique).not.toHaveBeenCalled();
        expect(built.prisma.evalDataset.create).not.toHaveBeenCalled();
      });

      it.each(['memberA', 'outsider'] as const)('refuses %s a dataset of team A', async (c) => {
        const built = await app(c);
        const res = await create(built, { teamId: A });
        expect(res.statusCode).toBe(403);
        expect(built.prisma.evalDataset.create).not.toHaveBeenCalled();
      });
    });

    describe('team change', () => {
      it('refuses a team admin making their dataset platform-wide', async () => {
        const built = await app('managerA');
        built.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
        const res = await send(built, 'PATCH', `/evals/${DS}`, { teamId: null });
        expect(res.statusCode).toBe(403);
        expect(res.json().error.missing).toBe('platform.catalog.manage');
        expect(built.prisma.evalDataset.updateMany).not.toHaveBeenCalled();
      });

      it('refuses a team admin moving their dataset to a team they do not administer', async () => {
        const built = await app('managerA');
        built.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
        const res = await send(built, 'PATCH', `/evals/${DS}`, { teamId: B });
        expect(res.statusCode).toBe(403);
        expect(res.json().error.missing).toBe('team.evals.manage');
        expect(built.prisma.team.findUnique).not.toHaveBeenCalled();
        expect(built.prisma.evalDataset.updateMany).not.toHaveBeenCalled();
      });

      it('lets an admin of both teams move a dataset, under the existing checks', async () => {
        const standing = emptyStanding();
        setTeam(standing, A, { role: 'ADMIN' });
        setTeam(standing, B, { role: 'ADMIN' });
        const built = await buildApp('ENGINEER', async () => {}, 'connected', standing);
        built.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
        built.prisma.team.findUnique.mockResolvedValue({ isActive: true, name: 'B' });
        const res = await send(built, 'PATCH', `/evals/${DS}`, { teamId: B });
        expect(res.statusCode).toBe(200);
        expect(built.prisma.$executeRaw).toHaveBeenCalled();
        expect(built.prisma.evalDataset.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ teamId: B }) })
        );
      });
    });

    describe('repositories', () => {
      it("refuses a team admin importing lessons from another team's repository", async () => {
        const built = await app('managerA');
        built.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
        built.prisma.connection.findUnique.mockResolvedValue({ teamId: B });
        const res = await send(built, 'POST', `/evals/${DS}/lessons/import`, { repoId: REPO });
        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe('REPO_NOT_IN_DATASET_TEAM');
        expect(built.replaceEvalLessons).not.toHaveBeenCalled();
      });

      it.each([
        ['missing', null],
        ["another team's", { teamId: B, type: 'git_repo' }],
        ['non-repository', { teamId: A, type: 'jira' }],
      ] as const)(
        'answers a team admin linking a %s repository like any other outside the team',
        async (_n, repo) => {
          const built = await app('managerA');
          built.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
          built.prisma.connection.findUnique.mockResolvedValue(repo);
          const res = await send(built, 'PUT', `/evals/${DS}/setup-secrets-repository`, {
            connectionId: REPO,
          });
          expect(res.statusCode).toBe(400);
          expect(res.json().error.code).toBe('REPO_NOT_IN_DATASET_TEAM');
          expect(built.prisma.evalDataset.updateMany).not.toHaveBeenCalled();
        }
      );

      it("lets a team admin link their team's repository's setup secrets, and no other", async () => {
        const built = await app('managerA');
        built.prisma.evalDataset.findUnique.mockResolvedValue(dataset());
        built.prisma.connection.findUnique.mockResolvedValue({ teamId: B, type: 'git_repo' });
        const other = await send(built, 'PUT', `/evals/${DS}/setup-secrets-repository`, {
          connectionId: REPO,
        });
        expect(other.statusCode).toBe(400);
        expect(other.json().error.code).toBe('REPO_NOT_IN_DATASET_TEAM');
        built.prisma.connection.findUnique.mockResolvedValue({ teamId: A, type: 'git_repo' });
        const own = await send(built, 'PUT', `/evals/${DS}/setup-secrets-repository`, {
          connectionId: REPO,
        });
        expect(own.statusCode).toBe(200);
        expect(built.prisma.evalDataset.updateMany).toHaveBeenCalledOnce();
        expect(built.prisma.configAuditLog.create).toHaveBeenCalledOnce();
      });
    });
  });
});

describe('credentials in a case repository URL', () => {
  const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const DS = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const caseRow = (repoUrl: string) => ({
    baselineSha: 'abc',
    createdAt: new Date('2026-06-24T00:00:00Z'),
    datasetId: DS,
    flakeRuns: 0,
    flakeScreened: false,
    flakeScreenInfraErrors: 0,
    goldenTest: 'yarn test',
    id: 'c1',
    input: {},
    reference: null,
    repoUrl,
    stack: null,
    tags: [],
  });
  const caseBody = (repoUrl: string) => ({
    baselineSha: 'abc',
    goldenTest: 'yarn test',
    input: 'Fix it',
    repoUrl,
  });

  it.each(['ADMIN', 'ENGINEER'] as const)(
    'never returns the userinfo of a stored URL, to a %s',
    async (role) => {
      const standing = emptyStanding();
      setTeam(standing, A, { role: 'MEMBER' });
      const { app, prisma } = await buildApp(role, async () => {}, 'connected', standing);
      prisma.evalDataset.findUnique.mockResolvedValue({
        _count: { cases: 2 },
        cases: [
          caseRow('https://x-access-token:ghp_secret@github.com/acme/app.git'),
          caseRow('https://github.com/acme/public.git'),
        ],
        createdAt: new Date(),
        description: null,
        id: DS,
        lessons: [],
        name: 'Set',
        orgId: null,
        scope: 'TEAM',
        setupSecretsConnection: null,
        slug: 'set',
        team: null,
        teamId: A,
      });
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: `/api/v1/platform/evals/${DS}`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.payload).not.toContain('ghp_secret');
      expect(res.payload).not.toContain('x-access-token');
      expect(res.json().data.cases.map((c: { repoUrl: string }) => c.repoUrl)).toEqual([
        'https://github.com/acme/app.git',
        'https://github.com/acme/public.git',
      ]);
    }
  );

  it("refuses a team admin a case whose URL carries credentials, and stores a platform admin's", async () => {
    const standing = emptyStanding();
    setTeam(standing, A, { role: 'ADMIN' });
    const team = await buildApp('ENGINEER', async () => {}, 'connected', standing);
    team.prisma.team.findUnique.mockResolvedValue({ isActive: true, name: 'A' });
    const refused = await team.app.inject({
      headers: AUTH,
      method: 'POST',
      payload: {
        cases: [caseBody('https://github.com/acme/ok'), caseBody('https://tok@github.com/acme/x')],
        name: 'X',
        slug: 'x',
        teamId: A,
      },
      url: '/api/v1/platform/evals',
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.code).toBe('CASE_REPO_URL_HAS_CREDENTIALS');
    expect(team.prisma.evalDataset.create).not.toHaveBeenCalled();

    const admin = await buildApp();
    admin.prisma.evalDataset.create.mockResolvedValue({
      _count: { cases: 1 },
      createdAt: new Date(),
      description: null,
      id: DS,
      name: 'X',
      scope: 'GLOBAL',
      slug: 'x',
      teamId: null,
    });
    const stored = await admin.app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { cases: [caseBody('https://tok@github.com/acme/x')], name: 'X', slug: 'x' },
      url: '/api/v1/platform/evals',
    });
    expect(stored.statusCode).toBe(201);
  });
});
