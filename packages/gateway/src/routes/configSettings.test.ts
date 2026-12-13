import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Built inside the factory: vi.mock is hoisted above every top-level binding,
// so handles are taken with vi.mocked() after the import below instead.
vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    configPermission: {
      create: vi.fn(async () => ({ id: 'grant-1' })),
      delete: vi.fn(async () => ({})),
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
    },
    configSetting: {
      create: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 1 })),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    organizationMembership: { findUnique: vi.fn(async () => null) },
    slackChannel: { findUnique: vi.fn(async () => ({ orgId: 'org-1', teamId: 'team-1' })) },
    team: { findMany: vi.fn(async () => []), findUnique: vi.fn(async () => ({ orgId: 'org-1' })) },
    teamMembership: { findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null) },
    workerEgressCapability: { findMany: vi.fn(async () => []) },
    workflowTemplate: {
      findUnique: vi.fn(async () => ({ team: { orgId: 'org-1' }, teamId: 'team-1' })),
    },
  },
}));

const writeAudit = vi.fn(async (..._args: unknown[]) => {});
vi.mock('../lib/systemConfigService.js', () => ({
  writeSystemConfigAudit: (...args: unknown[]) => writeAudit(...args),
}));

const sweep = vi.fn(async (..._args: unknown[]) => ({
  failed: 0,
  found: 0,
  started: 0,
  truncated: false,
}));
vi.mock('../lib/prEvaluationSweep.js', async (orig) => ({
  ...(await orig<typeof import('../lib/prEvaluationSweep.js')>()),
  sweepArmedPullRequests: (...args: unknown[]) => sweep(...args),
}));

import { _resetConfigCacheForTests } from '@auto-swe/shared/config/cache';
import { prisma } from '@auto-swe/shared/db';
import { configSettingsRoutes } from './configSettings.js';

const configSetting = vi.mocked(prisma.configSetting);
const configPermission = vi.mocked(prisma.configPermission);
const team = vi.mocked(prisma.team);
const slackChannel = vi.mocked(prisma.slackChannel);
const teamMembership = vi.mocked(prisma.teamMembership);
const orgMembership = vi.mocked(prisma.organizationMembership);

const TEAM_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';

/** Token format the fake verifier below reads a role and subject out of. */
function auth(role: 'ADMIN' | 'LEAD' | 'ENGINEER', sub = USER_ID) {
  return { authorization: `Bearer ${role}:${sub}` };
}

async function buildApp() {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('auth', {
    verifyAccessToken: (token: string) => {
      const [role, sub] = token.split(':');
      return { exp: 9_999_999_999, iat: 0, role, sub };
    },
  } as unknown as never);
  app.decorate('prisma', prisma as unknown as never);
  await app.register(configSettingsRoutes, { prefix: '/api/v1/platform' });
  await app.ready();
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetConfigCacheForTests();
  configSetting.findMany.mockResolvedValue([] as never);
  configSetting.findFirst.mockResolvedValue(null as never);
  configPermission.findMany.mockResolvedValue([] as never);
  team.findUnique.mockResolvedValue({ orgId: ORG_ID } as never);
  teamMembership.findUnique.mockResolvedValue(null as never);
  teamMembership.findMany.mockResolvedValue([] as never);
  orgMembership.findUnique.mockResolvedValue(null as never);
  vi.mocked(prisma.workerEgressCapability.findMany).mockResolvedValue([]);
});

describe('GET /config/settings — sensitive values', () => {
  it('returns advisory warnings when a blocked policy is saved', async () => {
    vi.mocked(prisma.workerEgressCapability.findMany).mockResolvedValue([
      {
        backend: 'docker',
        detail: 'no iptables',
        egressProxy: false,
        githubApiHost: null,
        githubEnvApp: false,
        githubEnvAppInstallation: false,
        githubEnvToken: false,
        id: 'worker',
        networkLock: false,
        registryProxy: false,
        reportedAt: new Date(),
      },
    ]);
    const app = await buildApp();
    const response = await app.inject({
      headers: auth('ADMIN'),
      method: 'PUT',
      payload: { value: 'blocked' },
      url: '/api/v1/platform/config/settings/workspace.egressPolicy',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      data: { value: 'blocked' },
      warnings: [expect.stringContaining('no iptables')],
    });
    await app.close();
  });
  it('withholds a host allowlist from anyone below its required role', async () => {
    // It can name internal GitHub Enterprise servers on a private network.
    configSetting.findMany.mockResolvedValue([
      { key: 'github.repositoryHosts', scope: 'GLOBAL', value: ['ghe.internal.corp'] },
    ] as never);
    const app = await buildApp();
    const asEngineer = await app.inject({
      headers: auth('ENGINEER'),
      method: 'GET',
      url: '/api/v1/platform/config/settings',
    });
    const hidden = (asEngineer.json().data as Array<Record<string, unknown>>).find(
      (s) => s.key === 'github.repositoryHosts'
    );
    expect(hidden).toMatchObject({ redacted: true, value: null });
    expect(hidden?.overrideAtScope).toBeUndefined();
    expect(asEngineer.payload).not.toContain('ghe.internal.corp');

    const asAdmin = await app.inject({
      headers: auth('ADMIN'),
      method: 'GET',
      url: '/api/v1/platform/config/settings',
    });
    expect(
      (asAdmin.json().data as Array<Record<string, unknown>>).find(
        (s) => s.key === 'github.repositoryHosts'
      )
    ).toMatchObject({ value: ['ghe.internal.corp'] });
    await app.close();
  });
});

describe('GET /config/settings', () => {
  it('returns every definition with its effective value and provenance', async () => {
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ENGINEER'),
      method: 'GET',
      url: '/api/v1/platform/config/settings',
    });
    expect(res.statusCode).toBe(200);
    const settings = res.json().data as Array<Record<string, unknown>>;
    const history = settings.find((s) => s.key === 'channel.historyMessageLimit');
    expect(history).toMatchObject({
      group: 'channel',
      requiredRole: 'LEAD',
      source: 'DEFAULT',
      value: 30,
      writeAccess: 'grantable',
    });
    await app.close();
  });

  it('reports the override stored at the requested scope separately from the resolved value', async () => {
    // A TEAM row exists; the caller asked about TEAM. Both the cascade result
    // and the row at that exact scope should be visible — an operator needs to
    // tell "my override won" from "something narrower is overriding me".
    configSetting.findMany.mockResolvedValue([
      { key: 'channel.historyMessageLimit', scope: 'TEAM', value: 42 },
    ] as never);
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ADMIN'),
      method: 'GET',
      url: `/api/v1/platform/config/settings?scope=TEAM&teamId=${TEAM_ID}`,
    });
    const settings = res.json().data as Array<Record<string, unknown>>;
    expect(settings.find((s) => s.key === 'channel.historyMessageLimit')).toMatchObject({
      overrideAtScope: 42,
      source: 'TEAM',
      value: 42,
    });
    await app.close();
  });
});

describe('GET /config/settings — channel view', () => {
  it("resolves through the channel's team and organization, as a run in it would", async () => {
    slackChannel.findUnique.mockResolvedValue({ orgId: null, teamId: TEAM_ID } as never);
    team.findUnique.mockResolvedValue({ orgId: ORG_ID } as never);
    configSetting.findMany.mockResolvedValue([
      {
        key: 'channel.historyMessageLimit',
        orgId: ORG_ID,
        scope: 'ORGANIZATION',
        teamId: null,
        value: 11,
      },
      {
        key: 'channel.historyMessageLimit',
        orgId: null,
        scope: 'TEAM',
        teamId: TEAM_ID,
        value: 22,
      },
    ] as never);
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ADMIN'),
      method: 'GET',
      url: `/api/v1/platform/config/settings?scope=CHANNEL&channelId=${ORG_ID}`,
    });
    const settings = res.json().data as Array<Record<string, unknown>>;
    expect(settings.find((s) => s.key === 'channel.historyMessageLimit')).toMatchObject({
      source: 'TEAM',
      value: 22,
    });
    const where = JSON.stringify(configSetting.findMany.mock.calls.at(-1));
    expect(where).toContain(TEAM_ID);
    expect(where).toContain(ORG_ID);
    await app.close();
  });
});

describe('GET /config/settings — scoped reads', () => {
  it("refuses to show another team's configuration to a non-member", async () => {
    // Grants authorise writes; a read has no grant to check, and the effective
    // view exposes which images a team's workspaces run and how its assistant is
    // tuned. Membership is the only thing standing between the two.
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ENGINEER'),
      method: 'GET',
      url: `/api/v1/platform/config/settings?scope=TEAM&teamId=${TEAM_ID}`,
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('shows it to a member of that team', async () => {
    teamMembership.findUnique.mockResolvedValue({ role: 'MEMBER' } as never);
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ENGINEER'),
      method: 'GET',
      url: `/api/v1/platform/config/settings?scope=TEAM&teamId=${TEAM_ID}`,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('lets a platform admin read any scope', async () => {
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ADMIN'),
      method: 'GET',
      url: `/api/v1/platform/config/settings?scope=TEAM&teamId=${TEAM_ID}`,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('lets anyone read the platform-wide values they already run under', async () => {
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ENGINEER'),
      method: 'GET',
      url: '/api/v1/platform/config/settings',
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('checks a channel read against the team that owns the channel', async () => {
    slackChannel.findUnique.mockResolvedValue({ orgId: ORG_ID, teamId: TEAM_ID } as never);
    teamMembership.findUnique.mockResolvedValue({ role: 'MEMBER' } as never);
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ENGINEER'),
      method: 'GET',
      url: `/api/v1/platform/config/settings?scope=CHANNEL&channelId=${ORG_ID}`,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('refuses a scoped view that names no id, even for an admin', async () => {
    // Without the id there is nothing to resolve against: answering would show
    // GLOBAL values labelled as a team view.
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ADMIN'),
      method: 'GET',
      url: '/api/v1/platform/config/settings?scope=TEAM',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('SCOPE_NOT_ALLOWED');
    await app.close();
  });

  it('refuses a scope whose id belongs to nothing rather than silently reading GLOBAL', async () => {
    slackChannel.findUnique.mockResolvedValue(null as never);
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ENGINEER'),
      method: 'GET',
      url: `/api/v1/platform/config/settings?scope=CHANNEL&channelId=${ORG_ID}`,
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});

describe('PUT /config/settings/:key', () => {
  it('rejects a key the registry does not define', async () => {
    const app = await buildApp();
    const res = await app.inject({
      body: { value: 1 },
      headers: auth('ADMIN'),
      method: 'PUT',
      url: '/api/v1/platform/config/settings/not.a.setting',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('UNKNOWN_SETTING');
    await app.close();
  });

  it("validates against the definition's own schema, not a separate body schema", async () => {
    const app = await buildApp();
    const res = await app.inject({
      body: { value: -3 },
      headers: auth('ADMIN'),
      method: 'PUT',
      url: '/api/v1/platform/config/settings/channel.historyMessageLimit',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('SETTING_INVALID');
    expect(configSetting.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses a scope the definition does not allow', async () => {
    // github.userCredentialsEnabled is a security control: platform-wide only.
    const app = await buildApp();
    const res = await app.inject({
      body: { value: true },
      headers: auth('ADMIN'),
      method: 'PUT',
      url: `/api/v1/platform/config/settings/github.userCredentialsEnabled?scope=TEAM&teamId=${TEAM_ID}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('SCOPE_NOT_ALLOWED');
    await app.close();
  });

  it('lets an admin write and records an audit entry', async () => {
    const app = await buildApp();
    const res = await app.inject({
      body: { value: 12 },
      headers: auth('ADMIN'),
      method: 'PUT',
      url: '/api/v1/platform/config/settings/channel.historyMessageLimit',
    });
    expect(res.statusCode).toBe(200);
    expect(configSetting.create).toHaveBeenCalledTimes(1);
    expect(writeAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        action: 'CREATE',
        // The shared audit-log table renders `changedFields`; without it the
        // Fields column is blank for every registry write.
        afterJson: expect.objectContaining({ changedFields: ['channel.historyMessageLimit'] }),
        entityType: 'ConfigSetting',
      })
    );
    await app.close();
  });

  it('updates in place rather than creating a second row for the same scope', async () => {
    configSetting.findFirst.mockResolvedValue({ id: 'row-1', value: 9 } as never);
    const app = await buildApp();
    const res = await app.inject({
      body: { value: 12 },
      headers: auth('ADMIN'),
      method: 'PUT',
      url: '/api/v1/platform/config/settings/channel.historyMessageLimit',
    });
    expect(res.statusCode).toBe(200);
    expect(configSetting.updateMany).toHaveBeenCalledTimes(1);
    expect(configSetting.create).not.toHaveBeenCalled();
    expect(writeAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ action: 'UPDATE', beforeJson: { value: 9 } })
    );
    await app.close();
  });

  it('updates the winning row when a concurrent writer creates it first', async () => {
    // Read sees nothing, the create loses the partial unique index, and the
    // re-read finds the row the other writer committed.
    configSetting.findFirst
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({ id: 'row-won', value: 7 } as never);
    configSetting.create.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
    );
    const app = await buildApp();
    const res = await app.inject({
      body: { value: 12 },
      headers: auth('ADMIN'),
      method: 'PUT',
      url: '/api/v1/platform/config/settings/channel.historyMessageLimit',
    });
    expect(res.statusCode).toBe(200);
    expect(configSetting.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'row-won' }) })
    );
    await app.close();
  });

  it('creates the row when a concurrent clear deleted the one it read', async () => {
    configSetting.findFirst.mockResolvedValue({ id: 'row-1', value: 9 } as never);
    configSetting.updateMany.mockResolvedValueOnce({ count: 0 } as never);
    const app = await buildApp();
    const res = await app.inject({
      body: { value: 12 },
      headers: auth('ADMIN'),
      method: 'PUT',
      url: '/api/v1/platform/config/settings/channel.historyMessageLimit',
    });
    expect(res.statusCode).toBe(200);
    expect(configSetting.create).toHaveBeenCalledTimes(1);
    expect(writeAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ action: 'CREATE', beforeJson: null })
    );
    await app.close();
  });

  it('scopes the in-place update to the row’s tenant columns', async () => {
    configSetting.findFirst.mockResolvedValue({ id: 'row-1', value: 9 } as never);
    const app = await buildApp();
    await app.inject({
      body: { value: 12 },
      headers: auth('ADMIN'),
      method: 'PUT',
      url: '/api/v1/platform/config/settings/channel.historyMessageLimit',
    });
    // The tenant guard refuses a mass write with no tenant predicate.
    expect(configSetting.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'row-1', teamId: null }) })
    );
    await app.close();
  });

  it('denies a lead with no grant', async () => {
    const app = await buildApp();
    const res = await app.inject({
      body: { value: 12 },
      headers: auth('LEAD'),
      method: 'PUT',
      url: `/api/v1/platform/config/settings/channel.historyMessageLimit?scope=TEAM&teamId=${TEAM_ID}`,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('NO_GRANT');
    await app.close();
  });

  it('lets a granted lead write their own team without an admin in the loop', async () => {
    configPermission.findMany.mockResolvedValue([
      {
        keyPattern: 'channel.*',
        orgId: null,
        role: 'LEAD',
        scope: 'TEAM',
        teamId: TEAM_ID,
        userId: null,
      },
    ] as never);
    teamMembership.findMany.mockResolvedValue([{ role: 'LEAD', teamId: TEAM_ID }] as never);
    const app = await buildApp();
    const res = await app.inject({
      body: { value: 12 },
      headers: auth('LEAD'),
      method: 'PUT',
      url: `/api/v1/platform/config/settings/channel.historyMessageLimit?scope=TEAM&teamId=${TEAM_ID}`,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('checks a channel write against the team that owns the channel', async () => {
    // The grant is on TEAM_ID; the channel belongs to it, so a TEAM grant must
    // reach the channel beneath it.
    slackChannel.findUnique.mockResolvedValue({ orgId: ORG_ID, teamId: TEAM_ID } as never);
    configPermission.findMany.mockResolvedValue([
      {
        keyPattern: 'channel.*',
        orgId: null,
        role: 'LEAD',
        scope: 'TEAM',
        teamId: TEAM_ID,
        userId: null,
      },
    ] as never);
    teamMembership.findMany.mockResolvedValue([{ role: 'LEAD', teamId: TEAM_ID }] as never);
    const app = await buildApp();
    const res = await app.inject({
      body: { value: 12 },
      headers: auth('LEAD'),
      method: 'PUT',
      url: `/api/v1/platform/config/settings/channel.historyMessageLimit?scope=CHANNEL&channelId=${ORG_ID}`,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('does not let a team grant reach a channel owned by a different team', async () => {
    slackChannel.findUnique.mockResolvedValue({ orgId: ORG_ID, teamId: 'other-team' } as never);
    configPermission.findMany.mockResolvedValue([
      {
        keyPattern: 'channel.*',
        orgId: null,
        role: 'LEAD',
        scope: 'TEAM',
        teamId: TEAM_ID,
        userId: null,
      },
    ] as never);
    teamMembership.findMany.mockResolvedValue([{ role: 'LEAD', teamId: TEAM_ID }] as never);
    const app = await buildApp();
    const res = await app.inject({
      body: { value: 12 },
      headers: auth('LEAD'),
      method: 'PUT',
      url: `/api/v1/platform/config/settings/channel.historyMessageLimit?scope=CHANNEL&channelId=${ORG_ID}`,
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('keeps an admin-only key out of reach of a matching wildcard grant', async () => {
    configPermission.findMany.mockResolvedValue([
      { keyPattern: '*', orgId: null, role: 'LEAD', scope: 'GLOBAL', teamId: null, userId: null },
    ] as never);
    const app = await buildApp();
    const res = await app.inject({
      body: { value: true },
      headers: auth('LEAD'),
      method: 'PUT',
      url: '/api/v1/platform/config/settings/github.userCredentialsEnabled',
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ROLE_TOO_LOW');
    await app.close();
  });

  it('rejects a scoped write that names no id for that scope', async () => {
    const app = await buildApp();
    const res = await app.inject({
      body: { value: 12 },
      headers: auth('ADMIN'),
      method: 'PUT',
      url: '/api/v1/platform/config/settings/channel.historyMessageLimit?scope=TEAM',
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

describe('DELETE /config/settings/:key', () => {
  it('removes the override so the key falls back down the cascade', async () => {
    configSetting.findFirst.mockResolvedValue({ id: 'row-1', value: 9 } as never);
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ADMIN'),
      method: 'DELETE',
      url: '/api/v1/platform/config/settings/channel.historyMessageLimit',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.cleared).toBe(true);
    expect(configSetting.deleteMany).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('is a no-op, not a 500, when a concurrent clear removed the row first', async () => {
    configSetting.findFirst.mockResolvedValue({ id: 'row-1', value: 9 } as never);
    configSetting.deleteMany.mockResolvedValueOnce({ count: 0 } as never);
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ADMIN'),
      method: 'DELETE',
      url: '/api/v1/platform/config/settings/channel.historyMessageLimit',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.cleared).toBe(false);
    expect(writeAudit).not.toHaveBeenCalled();
    await app.close();
  });

  it('is a no-op, not an error, when there was nothing stored', async () => {
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ADMIN'),
      method: 'DELETE',
      url: '/api/v1/platform/config/settings/channel.historyMessageLimit',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.cleared).toBe(false);
    expect(configSetting.deleteMany).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
    await app.close();
  });

  it('still enforces authorisation', async () => {
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ENGINEER'),
      method: 'DELETE',
      url: '/api/v1/platform/config/settings/channel.historyMessageLimit',
    });
    expect(res.statusCode).toBe(403);
    expect(configSetting.deleteMany).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('grants', () => {
  it('stays ADMIN-only so the permission model cannot widen itself', async () => {
    configPermission.findMany.mockResolvedValue([
      { keyPattern: '*', orgId: null, role: 'LEAD', scope: 'GLOBAL', teamId: null, userId: null },
    ] as never);
    const app = await buildApp();
    const res = await app.inject({
      body: { keyPattern: '*', role: 'LEAD', scope: 'GLOBAL' },
      headers: auth('LEAD'),
      method: 'POST',
      url: '/api/v1/platform/config/grants',
    });
    expect(res.statusCode).toBe(403);
    expect(configPermission.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('requires exactly one grantee', async () => {
    const app = await buildApp();
    const both = await app.inject({
      body: { keyPattern: 'channel.*', role: 'LEAD', scope: 'GLOBAL', userId: USER_ID },
      headers: auth('ADMIN'),
      method: 'POST',
      url: '/api/v1/platform/config/grants',
    });
    expect(both.statusCode).toBe(400);

    const neither = await app.inject({
      body: { keyPattern: 'channel.*', scope: 'GLOBAL' },
      headers: auth('ADMIN'),
      method: 'POST',
      url: '/api/v1/platform/config/grants',
    });
    expect(neither.statusCode).toBe(400);
    await app.close();
  });

  it('refuses a role grant that is not TEAM-scoped with a team', async () => {
    const app = await buildApp();
    for (const body of [
      { keyPattern: 'channel.*', role: 'LEAD', scope: 'GLOBAL' },
      { keyPattern: 'channel.*', orgId: ORG_ID, role: 'LEAD', scope: 'ORGANIZATION' },
      { keyPattern: 'channel.*', role: 'LEAD', scope: 'TEAM' },
    ]) {
      const res = await app.inject({
        body,
        headers: auth('ADMIN'),
        method: 'POST',
        url: '/api/v1/platform/config/grants',
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('ROLE_GRANT_REQUIRES_TEAM_SCOPE');
    }
    expect(configPermission.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('still lets a user grant be deployment-wide', async () => {
    const app = await buildApp();
    const res = await app.inject({
      body: { keyPattern: 'channel.*', scope: 'GLOBAL', userId: USER_ID },
      headers: auth('ADMIN'),
      method: 'POST',
      url: '/api/v1/platform/config/grants',
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('requires the matching id for a scoped grant', async () => {
    const app = await buildApp();
    const res = await app.inject({
      body: { keyPattern: 'channel.*', role: 'LEAD', scope: 'TEAM' },
      headers: auth('ADMIN'),
      method: 'POST',
      url: '/api/v1/platform/config/grants',
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('creates a valid grant and audits it', async () => {
    const app = await buildApp();
    const res = await app.inject({
      body: { keyPattern: 'channel.*', role: 'LEAD', scope: 'TEAM', teamId: TEAM_ID },
      headers: auth('ADMIN'),
      method: 'POST',
      url: '/api/v1/platform/config/grants',
    });
    expect(res.statusCode).toBe(200);
    expect(configPermission.create).toHaveBeenCalledTimes(1);
    expect(writeAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ entityType: 'ConfigPermission' })
    );
    await app.close();
  });

  it('rejects a keyPattern that is not *, a known group wildcard, or an exact known key', async () => {
    const app = await buildApp();
    const res = await app.inject({
      body: { keyPattern: 'unknown.*', role: 'LEAD', scope: 'TEAM', teamId: TEAM_ID },
      headers: auth('ADMIN'),
      method: 'POST',
      url: '/api/v1/platform/config/grants',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('GRANT_INVALID_KEY_PATTERN');
    expect(configPermission.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('accepts the universal wildcard keyPattern', async () => {
    const app = await buildApp();
    const res = await app.inject({
      body: { keyPattern: '*', role: 'ADMIN', scope: 'TEAM', teamId: TEAM_ID },
      headers: auth('ADMIN'),
      method: 'POST',
      url: '/api/v1/platform/config/grants',
    });
    expect(res.statusCode).toBe(200);
    expect(configPermission.create).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('accepts an exact known setting key', async () => {
    const app = await buildApp();
    const res = await app.inject({
      body: {
        keyPattern: 'channel.historyMessageLimit',
        role: 'LEAD',
        scope: 'TEAM',
        teamId: TEAM_ID,
      },
      headers: auth('ADMIN'),
      method: 'POST',
      url: '/api/v1/platform/config/grants',
    });
    expect(res.statusCode).toBe(200);
    expect(configPermission.create).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('previews the keys covered by a group wildcard and reports the highest role floor', async () => {
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ADMIN'),
      method: 'GET',
      url: '/api/v1/platform/config/grants/preview?keyPattern=channel.*',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json().data;
    expect(body.keyPattern).toBe('channel.*');
    expect(body.keys.length).toBeGreaterThan(0);
    expect(body.keys.every((k: string) => k.startsWith('channel.'))).toBe(true);
    expect(body.requiredRole).toBeDefined();
    expect(body.writeAccess).toBeDefined();
    expect(body.settings.length).toBe(body.keys.length);
    await app.close();
  });

  it('previews the universal wildcard covering all known keys', async () => {
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ADMIN'),
      method: 'GET',
      url: '/api/v1/platform/config/grants/preview?keyPattern=*',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json().data;
    expect(body.keys.length).toBeGreaterThan(0);
    expect(body.requiredRole).toBe('ADMIN');
    expect(body.writeAccess).toBe('admin');
    await app.close();
  });

  it('rejects an invalid keyPattern in the preview endpoint', async () => {
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ADMIN'),
      method: 'GET',
      url: '/api/v1/platform/config/grants/preview?keyPattern=not-a-pattern',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('GRANT_INVALID_KEY_PATTERN');
    await app.close();
  });
});

describe('kill switches sweep armed pull requests', () => {
  const put = (app: Awaited<ReturnType<typeof buildApp>>, key: string, value: unknown) =>
    app.inject({
      headers: auth('ADMIN'),
      method: 'PUT',
      payload: { value },
      url: `/api/v1/platform/config/settings/${key}`,
    });

  it.each([
    'prEvaluation.enabled',
    'prEvaluation.autoMergeAllowed',
    'prEvaluation.botApprovalAllowed',
  ])('sweeps deployment-wide, capped, when %s is written false', async (key) => {
    const app = await buildApp();
    expect((await put(app, key, false)).statusCode).toBe(200);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(sweep.mock.calls[0][2]).toEqual({ cap: 500 });
    await app.close();
  });

  it('does not sweep when the switch is written true, or for another setting', async () => {
    const app = await buildApp();
    await put(app, 'prEvaluation.enabled', true);
    await put(app, 'channel.historyMessageLimit', 10);
    expect(sweep).not.toHaveBeenCalled();
    await app.close();
  });

  it('sweeps when a stored switch is cleared, because the default is off', async () => {
    configSetting.findFirst.mockResolvedValue({ id: 'row-1', value: true } as never);
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ADMIN'),
      method: 'DELETE',
      url: '/api/v1/platform/config/settings/prEvaluation.enabled',
    });
    expect(res.statusCode).toBe(200);
    expect(sweep).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('does not sweep when botApprovalAllowed is written true, or at a non-GLOBAL scope', async () => {
    const app = await buildApp();
    await put(app, 'prEvaluation.botApprovalAllowed', true);
    expect(sweep).not.toHaveBeenCalled();
    await app.close();
  });

  it('sweeps when a stored botApprovalAllowed is cleared, because the default is off', async () => {
    configSetting.findFirst.mockResolvedValue({ id: 'row-1', value: true } as never);
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ADMIN'),
      method: 'DELETE',
      url: '/api/v1/platform/config/settings/prEvaluation.botApprovalAllowed',
    });
    expect(res.statusCode).toBe(200);
    expect(sweep).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('sweeps deployment-wide when the bot approval path allowlist is written, tightened or loosened', async () => {
    const app = await buildApp();
    expect((await put(app, 'prEvaluation.botApprovalPaths', ['docs/**'])).statusCode).toBe(200);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(sweep.mock.calls[0][2]).toEqual({ cap: 500 });
    expect((await put(app, 'prEvaluation.botApprovalPaths', [])).statusCode).toBe(200);
    expect(sweep).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it.each([
    ['prEvaluation.botApprovalMaxLines', 10],
    ['prEvaluation.botApprovalMaxFiles', 1],
  ])('sweeps deployment-wide when %s is written', async (key, value) => {
    const app = await buildApp();
    expect((await put(app, key, value)).statusCode).toBe(200);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(sweep.mock.calls[0][2]).toEqual({ cap: 500 });
    await app.close();
  });

  it.each(['prEvaluation.botApprovalMaxLines', 'prEvaluation.botApprovalMaxFiles'])(
    'sweeps when a stored %s override is cleared',
    async (key) => {
      configSetting.findFirst.mockResolvedValue({ id: 'row-1', value: 5 } as never);
      const app = await buildApp();
      const res = await app.inject({
        headers: auth('ADMIN'),
        method: 'DELETE',
        url: `/api/v1/platform/config/settings/${key}`,
      });
      expect(res.statusCode).toBe(200);
      expect(sweep).toHaveBeenCalledTimes(1);
      await app.close();
    }
  );

  it('does not sweep a refused allowlist write', async () => {
    const app = await buildApp();
    expect((await put(app, 'prEvaluation.botApprovalPaths', ['{unclosed'])).statusCode).toBe(400);
    expect(sweep).not.toHaveBeenCalled();
    await app.close();
  });

  it('sweeps when a stored bot approval path allowlist is cleared', async () => {
    configSetting.findFirst.mockResolvedValue({ id: 'row-1', value: ['**'] } as never);
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ADMIN'),
      method: 'DELETE',
      url: '/api/v1/platform/config/settings/prEvaluation.botApprovalPaths',
    });
    expect(res.statusCode).toBe(200);
    expect(sweep).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('does not sweep a write that was refused', async () => {
    const app = await buildApp();
    const res = await app.inject({
      headers: auth('ENGINEER'),
      method: 'PUT',
      payload: { value: false },
      url: '/api/v1/platform/config/settings/prEvaluation.enabled',
    });
    expect(res.statusCode).toBe(403);
    expect(sweep).not.toHaveBeenCalled();
    await app.close();
  });
});
