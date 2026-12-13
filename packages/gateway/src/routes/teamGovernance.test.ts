import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../test/warmAuthImports.js';
import { teamGovernanceRoutes } from './teamGovernance.js';

const ME = '11111111-1111-4111-8111-111111111111';
const TEAM = '22222222-2222-4222-8222-222222222222';
const OTHER_TEAM = '33333333-3333-4333-8333-333333333333';
const RUN = '55555555-5555-4555-8555-555555555551';
const TEAM_POLICY = '66666666-6666-4666-8666-666666666661';
const GLOBAL_POLICY = '66666666-6666-4666-8666-666666666662';
const TEMPLATE_POLICY = '66666666-6666-4666-8666-666666666663';
const TEMPLATE = '77777777-7777-4777-8777-777777777771';
const AUTH = { authorization: 'Bearer fake' };

type Where = Record<string, unknown>;
type QueryArgs = { skip?: number; take?: number; where: Where };

interface Fixture {
  /** The caller's role per team; a team absent here is one they are not a member of. */
  roles: Record<string, 'ADMIN' | 'LEAD' | 'MEMBER'>;
  platformRole?: 'ADMIN' | 'ENGINEER';
  teamDefaults?: unknown[];
  globalDefaults?: unknown[];
  templateOverrides?: unknown[];
  decisions?: unknown[];
  traces?: unknown[];
  /** Authenticate with a personal access token carrying these scopes instead of a JWT. */
  patScopes?: string[];
}

const policyRow = (over: Record<string, unknown>) => ({
  description: null,
  id: TEAM_POLICY,
  isDefault: true,
  name: 'Team default',
  rules: { external_communication: { action: 'auto' } },
  teamId: TEAM,
  template: null,
  templateId: null,
  updatedAt: new Date('2026-06-01T00:00:00Z'),
  ...over,
});

async function build(fx: Fixture) {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  const prisma = {
    agentTrace: {
      count: vi.fn(async (_args: { where: Where }) => (fx.traces ?? []).length),
      findMany: vi.fn(async (_args: QueryArgs) => fx.traces ?? []),
    },
    autonomyDecision: {
      count: vi.fn(async (_args: { where: Where }) => (fx.decisions ?? []).length),
      findMany: vi.fn(async (_args: QueryArgs) => fx.decisions ?? []),
    },
    autonomyPolicy: {
      findMany: vi.fn(async (args: { where: Where }) => {
        const { where } = args;
        if (where.templateId === null && where.teamId === TEAM) {
          return fx.teamDefaults ?? [];
        }
        if (where.templateId === null && where.teamId === null) {
          return fx.globalDefaults ?? [];
        }
        if (where.template) {
          return fx.templateOverrides ?? [];
        }
        return [];
      }),
    },
    organizationMembership: { findMany: vi.fn().mockResolvedValue([]) },
    // The permissions loader's read of the team, and the route's own existence check.
    team: {
      findMany: vi.fn(async () => [
        { id: TEAM, isActive: true, orgId: 'org-1' },
        { id: OTHER_TEAM, isActive: true, orgId: 'org-1' },
      ]),
      findUnique: vi.fn(async (args: { where: { id: string } }) => ({ id: args.where.id })),
    },
    teamMembership: {
      findMany: vi.fn(async (args: { where: { teamId?: string | { in: string[] } } }) => {
        const wanted = args.where.teamId;
        const ids =
          typeof wanted === 'string' ? [wanted] : (wanted?.in ?? Object.keys(fx.roles ?? {}));
        return ids
          .filter((id) => fx.roles[id] !== undefined)
          .map((id) => ({ role: fx.roles[id], teamId: id, userId: ME }));
      }),
      findUnique: vi.fn(async (args: { where: { userId_teamId: { teamId: string } } }) => {
        const role = fx.roles[args.where.userId_teamId.teamId];
        return role ? { role } : null;
      }),
    },
  };
  if (fx.patScopes) {
    Object.assign(prisma, {
      apiToken: {
        findUnique: vi.fn().mockResolvedValue({
          expiresAt: null,
          id: 'tok-1',
          revokedAt: null,
          scopes: fx.patScopes,
          servicePrincipal: null,
          user: { id: ME, isActive: true, role: fx.platformRole ?? 'ENGINEER' },
        }),
        update: vi.fn().mockResolvedValue({}),
      },
    });
  }
  app.decorate('prisma', prisma as never);
  app.decorate('auth', {
    hashToken: (t: string) => `hash:${t}`,
    verifyAccessToken: () => ({
      exp: 9999999999,
      iat: 0,
      role: fx.platformRole ?? 'ENGINEER',
      sub: ME,
    }),
  } as never);
  await app.register(teamGovernanceRoutes, { prefix: '/api/v1/teams' });
  await app.ready();
  return { app, prisma };
}

let open: Awaited<ReturnType<typeof build>> | undefined;
async function get(fx: Fixture, url: string) {
  open = await build(fx);
  const headers = fx.patScopes ? { authorization: 'Bearer ats_person' } : AUTH;
  const res = await open.app.inject({ headers, method: 'GET', url });
  return { prisma: open.prisma, res };
}
afterEach(async () => {
  await open?.app.close();
  open = undefined;
});

const POLICY_URL = `/api/v1/teams/${TEAM}/autonomy-policy`;
const DECISIONS_URL = `/api/v1/teams/${TEAM}/autonomy-decisions`;
const EVENTS_URL = `/api/v1/teams/${TEAM}/security-events`;

describe('who may read a team’s governance', () => {
  for (const url of [POLICY_URL, DECISIONS_URL, EVENTS_URL]) {
    it(`lets a team lead read ${url.split('/').at(-1)}`, async () => {
      const { res } = await get({ roles: { [TEAM]: 'LEAD' } }, url);
      expect(res.statusCode, res.body).toBe(200);
    });

    it(`refuses a plain member ${url.split('/').at(-1)}`, async () => {
      const { prisma, res } = await get({ roles: { [TEAM]: 'MEMBER' } }, url);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.missing).toBe(
        url === EVENTS_URL ? 'team.security-events.read' : 'team.autonomy-policy.read'
      );
      expect(prisma.autonomyPolicy.findMany).not.toHaveBeenCalled();
      expect(prisma.autonomyDecision.findMany).not.toHaveBeenCalled();
      expect(prisma.agentTrace.findMany).not.toHaveBeenCalled();
    });

    it(`refuses the lead of another team ${url.split('/').at(-1)}`, async () => {
      const { res } = await get({ roles: { [OTHER_TEAM]: 'LEAD' } }, url);
      expect(res.statusCode).toBe(403);
    });
  }

  it('lets a platform admin read without a team role', async () => {
    const { res } = await get({ platformRole: 'ADMIN', roles: {} }, POLICY_URL);
    expect(res.statusCode, res.body).toBe(200);
  });
});

describe('GET /api/v1/teams/:id/autonomy-policy', () => {
  it('answers with the team default as the effective policy, every known class spelled out', async () => {
    const { res } = await get(
      {
        globalDefaults: [policyRow({ id: GLOBAL_POLICY, name: 'Global default', teamId: null })],
        roles: { [TEAM]: 'LEAD' },
        teamDefaults: [policyRow({})],
      },
      POLICY_URL
    );
    expect(res.statusCode, res.body).toBe(200);
    const { data } = res.json();
    expect(data.effective).toMatchObject({
      name: 'Team default',
      policyId: TEAM_POLICY,
      source: 'team',
    });
    const byClass = Object.fromEntries(
      data.effective.rules.map((r: { riskClass: string }) => [r.riskClass, r])
    );
    expect(byClass.external_communication).toEqual({
      action: 'auto',
      approverCount: null,
      named: true,
      riskClass: 'external_communication',
    });
    // A class the policy does not name requires approval, as a run reads it.
    expect(byClass.mass_communication).toEqual({
      action: 'require_approval',
      approverCount: 1,
      named: false,
      riskClass: 'mass_communication',
    });
    expect(data.teamPolicies.map((p: { id: string }) => p.id)).toEqual([TEAM_POLICY]);
    expect(data.globalPolicies.map((p: { id: string }) => p.id)).toEqual([GLOBAL_POLICY]);
  });

  it('falls back to the global default, then to the built-in rules', async () => {
    const global = await get(
      {
        globalDefaults: [policyRow({ id: GLOBAL_POLICY, name: 'Global default', teamId: null })],
        roles: { [TEAM]: 'LEAD' },
      },
      POLICY_URL
    );
    expect(global.res.json().data.effective).toMatchObject({
      name: 'Global default',
      source: 'global',
    });
    await open?.app.close();

    const fallback = await get({ roles: { [TEAM]: 'LEAD' } }, POLICY_URL);
    const effective = fallback.res.json().data.effective;
    expect(effective).toMatchObject({ policyId: null, source: 'fallback' });
    expect(
      effective.rules.find((r: { riskClass: string }) => r.riskClass === 'mass_communication')
    ).toMatchObject({ action: 'require_approval', approverCount: 2 });
  });

  it('reports two team defaults as an ambiguous scope, as the worker fails closed on it', async () => {
    const { res } = await get(
      {
        roles: { [TEAM]: 'LEAD' },
        teamDefaults: [policyRow({}), policyRow({ id: GLOBAL_POLICY, name: 'Second' })],
      },
      POLICY_URL
    );
    expect(res.json().data.effective).toMatchObject({
      name: 'ambiguous policy scope',
      source: 'ambiguous',
    });
  });

  it('lists template overrides only for the team’s own and platform-wide templates', async () => {
    const { prisma, res } = await get(
      {
        roles: { [TEAM]: 'LEAD' },
        templateOverrides: [
          policyRow({
            id: TEMPLATE_POLICY,
            isDefault: false,
            name: 'Release notes',
            teamId: null,
            template: { id: TEMPLATE, name: 'Release notes', teamId: null },
            templateId: TEMPLATE,
          }),
        ],
      },
      POLICY_URL
    );
    expect(res.json().data.templatePolicies).toEqual([
      expect.objectContaining({
        id: TEMPLATE_POLICY,
        template: { id: TEMPLATE, name: 'Release notes', teamOwned: false },
      }),
    ]);
    const templateQuery = prisma.autonomyPolicy.findMany.mock.calls
      .map((c) => c[0].where)
      .find((w) => w.template);
    expect(templateQuery).toEqual({
      isDefault: false,
      teamId: null,
      template: { OR: [{ teamId: TEAM }, { teamId: null }] },
    });
  });
});

describe('GET /api/v1/teams/:id/autonomy-decisions', () => {
  it('reads only decisions on runs attributed to the team that the caller can see', async () => {
    const decision = {
      actorId: null,
      createdAt: new Date('2026-06-02T10:00:00Z'),
      event: 'publish',
      id: '88888888-8888-4888-8888-888888888881',
      payload: { decision: 'auto' },
      policyName: 'Team default',
      requiredApprovers: 1,
      riskClass: 'external_communication',
      runId: RUN,
    };
    const { prisma, res } = await get(
      { decisions: [decision], roles: { [TEAM]: 'LEAD' } },
      `${DECISIONS_URL}?limit=10&offset=0`
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().meta).toEqual({ limit: 10, offset: 0, total: 1 });
    expect(res.json().data[0]).toMatchObject({ event: 'publish', runId: RUN });
    const { skip, take, where } = prisma.autonomyDecision.findMany.mock.calls[0][0];
    expect({ skip, take }).toEqual({ skip: 0, take: 10 });
    const runScope = (where.run as { AND: unknown[] }).AND;
    expect(runScope[0]).toEqual({ attributedTeamId: TEAM });
    // The caller's own run visibility narrows it too: a lead is not a platform admin.
    expect(runScope[1]).toHaveProperty('OR');
    expect(prisma.autonomyDecision.count).toHaveBeenCalledWith({ where });
  });
});

describe('GET /api/v1/teams/:id/security-events', () => {
  it('narrows the feed to the team’s visible runs, beside the type predicates', async () => {
    const { prisma, res } = await get(
      {
        roles: { [TEAM]: 'LEAD' },
        traces: [
          {
            createdAt: new Date('2026-06-02T10:00:00Z'),
            error: 'blocked by shell command scanner: curl',
            id: 't1',
            inputJson: {},
            nodeId: 'executeImplementation',
            outputJson: {},
            run: {
              startedAt: new Date('2026-06-02T09:00:00Z'),
              workflowId: 'wf',
              workRequest: null,
            },
            runId: RUN,
            toolName: 'bash',
            type: 'tool_call',
            workflowId: 'wf',
          },
        ],
      },
      `${EVENTS_URL}?type=SHELL_BLOCK`
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.map((e: { eventType: string }) => e.eventType)).toEqual(['SHELL_BLOCK']);
    const { where } = prisma.agentTrace.findMany.mock.calls[0][0];
    expect(where.OR).toEqual([{ error: { startsWith: 'blocked by shell command scanner' } }]);
    const [scope] = where.AND as Array<{ OR: [{ run: { AND: unknown[] } }, unknown] }>;
    const [runs] = scope.OR;
    expect(runs.run.AND[0]).toEqual({ attributedTeamId: TEAM });
    expect(runs.run.AND[1]).toHaveProperty('OR');
  });

  it('includes the runless rows of eval runs attributed to the team, and only those', async () => {
    const { prisma, res } = await get({ roles: { [TEAM]: 'LEAD' }, traces: [] }, EVENTS_URL);
    expect(res.statusCode, res.body).toBe(200);
    const { where } = prisma.agentTrace.findMany.mock.calls[0][0];
    const [scope] = where.AND as Array<{ OR: unknown[] }>;
    expect(scope.OR[1]).toEqual({ evalRun: { attributedTeamId: TEAM }, runId: null });
  });

  it('includes the other runless rows attributed to the team, and only runless ones', async () => {
    const { prisma, res } = await get(
      {
        roles: { [TEAM]: 'LEAD' },
        traces: [
          {
            createdAt: new Date('2026-06-02T10:00:00Z'),
            error: null,
            id: 't2',
            inputJson: {},
            nodeId: 'runAssistantTurn',
            outputJson: { findings: [] },
            run: null,
            runId: null,
            toolName: 'llm.suspicious_output',
            type: 'activity_event',
            workflowId: 'assistant-0b1c2d3e',
          },
        ],
      },
      `${EVENTS_URL}?type=LLM_SUSPICIOUS`
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toEqual([
      expect.objectContaining({
        eventType: 'LLM_SUSPICIOUS',
        runId: null,
        workflowId: 'assistant-0b1c2d3e',
      }),
    ]);
    const { where } = prisma.agentTrace.findMany.mock.calls[0][0];
    const [scope] = where.AND as Array<{ OR: unknown[] }>;
    expect(scope.OR).toHaveLength(3);
    expect(scope.OR[2]).toEqual({ attributedTeamId: TEAM, runId: null });
    expect(prisma.agentTrace.count).toHaveBeenCalledWith({ where });
  });

  it('refuses the feed, runless rows included, to a member without the capability', async () => {
    const asOutsider: Record<string, 'MEMBER'> = {};
    for (const roles of [asOutsider, { [TEAM]: 'MEMBER' as const }]) {
      const { prisma, res } = await get({ roles, traces: [] }, EVENTS_URL);
      expect(res.statusCode).toBe(403);
      expect(prisma.agentTrace.findMany).not.toHaveBeenCalled();
    }
  });
});

describe('an administrator’s scoped access token reads the security feed as a member would', () => {
  const runFilterOf = (prisma: Awaited<ReturnType<typeof build>>['prisma']) => {
    const { where } = prisma.agentTrace.findMany.mock.calls[0][0];
    const [scope] = where.AND as Array<{ OR: [{ run: { AND: unknown[] } }, unknown] }>;
    return scope.OR[0].run.AND[1];
  };

  it('refuses another team’s feed to an administrator’s read token', async () => {
    const { prisma, res } = await get(
      { patScopes: ['read'], platformRole: 'ADMIN', roles: {} },
      EVENTS_URL
    );
    expect(res.statusCode).toBe(403);
    expect(res.json().error.missing).toBe('team.security-events.read');
    expect(prisma.agentTrace.findMany).not.toHaveBeenCalled();
  });

  it('serves the feed of a team the administrator leads, filtered to the runs they may see', async () => {
    const scoped = await get(
      { patScopes: ['read'], platformRole: 'ADMIN', roles: { [TEAM]: 'LEAD' }, traces: [] },
      EVENTS_URL
    );
    expect(scoped.res.statusCode, scoped.res.body).toBe(200);
    const member = await get({ roles: { [TEAM]: 'LEAD' }, traces: [] }, EVENTS_URL);
    expect(runFilterOf(scoped.prisma)).toEqual(runFilterOf(member.prisma));
    const admin = await get({ platformRole: 'ADMIN', roles: {}, traces: [] }, EVENTS_URL);
    expect(runFilterOf(admin.prisma)).not.toEqual(runFilterOf(member.prisma));
  });

  it('leaves an unscoped administrator token and an administrator’s session their full reach', async () => {
    const unscoped = await get(
      { patScopes: [], platformRole: 'ADMIN', roles: {}, traces: [] },
      EVENTS_URL
    );
    expect(unscoped.res.statusCode, unscoped.res.body).toBe(200);
    const session = await get({ platformRole: 'ADMIN', roles: {}, traces: [] }, EVENTS_URL);
    expect(session.res.statusCode, session.res.body).toBe(200);
    expect(runFilterOf(unscoped.prisma)).toEqual(runFilterOf(session.prisma));
  });
});
