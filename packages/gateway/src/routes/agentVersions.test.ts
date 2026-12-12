import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@auto-swe/shared/lib/skillScanner', () => ({
  scanSkillContent: vi.fn(async () => ({ safe: true, warnings: [] })),
}));

import { agentVersionRoutes } from './agentVersions.js';

const ID = '00000000-0000-4000-8000-000000000001';
const V1 = '00000000-0000-4000-8000-0000000000a1';
const V2 = '00000000-0000-4000-8000-0000000000a2';
const SKILL = '00000000-0000-4000-8000-0000000000b1';

function row(version: number, over: Record<string, unknown> = {}) {
  return {
    channelId: null,
    createdById: 'u1',
    credentialId: null,
    description: null,
    harnessProfiles: [],
    id: version === 1 ? V1 : V2,
    inheritsModelFrom: null,
    isActive: true,
    isBuiltIn: false,
    isVerified: true,
    key: 'reviewer',
    mcpConnectionId: null,
    modelSpec: `anthropic/model-${version}`,
    name: 'Reviewer',
    orgId: null,
    origin: null,
    runtime: null,
    scope: 'GLOBAL',
    skillRefs: [],
    systemPrompt: `prompt ${version}`,
    teamId: null,
    toolKeys: null,
    version,
    workflowTemplateId: null,
    ...over,
  };
}

function newMockPrisma() {
  const prisma = {
    agent: {
      create: vi.fn().mockResolvedValue({ id: 'new' }),
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([row(2), row(1)]),
      findUnique: vi.fn().mockResolvedValue(row(2)),
      findUniqueOrThrow: vi.fn().mockResolvedValue({ ...row(3), skillRefs: [] }),
    },
    agentSkillRef: {
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    configAuditLog: { create: vi.fn().mockResolvedValue({}) },
    connection: { findUnique: vi.fn() },
    harnessProfile: { findUnique: vi.fn().mockResolvedValue({ status: 'OK' }) },
    modelCatalogEntry: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    // A GLOBAL credential for every provider, so no restore warns about coverage.
    providerCredential: { findMany: vi.fn().mockResolvedValue([{ apiBase: null }]) },
    skill: { findMany: vi.fn().mockResolvedValue([]) },
    user: { findMany: vi.fn().mockResolvedValue([{ email: 'a@x.dev', id: 'u1' }]) },
  };
  return Object.assign(prisma, {
    // The lineage's advisory lock (CLAUDE.md §7) runs on the transaction client.
    $executeRaw: vi.fn().mockResolvedValue(0),
    $transaction: async (arg: unknown) => (arg as (tx: typeof prisma) => Promise<unknown>)(prisma),
  });
}

async function buildApp(role: 'ADMIN' | 'ENGINEER' = 'ADMIN') {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  const prisma = newMockPrisma();
  app.decorate('prisma', prisma as unknown as never);
  app.decorate('auth', {
    verifyAccessToken: () => ({ exp: 9999999999, iat: 0, role, sub: 'admin-1' }),
  } as unknown as never);
  await app.register(agentVersionRoutes, { prefix: '/api/v1/platform' });
  await app.ready();
  return { app, prisma };
}

const AUTH = { authorization: 'Bearer fake' };
beforeEach(() => vi.clearAllMocks());

describe('GET /agent-library/:id/versions', () => {
  it('is ADMIN-only', async () => {
    const { app } = await buildApp('ENGINEER');
    const res = await app.inject({
      headers: AUTH,
      method: 'GET',
      url: `/api/v1/platform/agent-library/${ID}/versions`,
    });
    expect(res.statusCode).toBe(403);
  });

  it('lists every version of the lineage with its author', async () => {
    const { app, prisma } = await buildApp();
    const res = await app.inject({
      headers: AUTH,
      method: 'GET',
      url: `/api/v1/platform/agent-library/${ID}/versions`,
    });
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    expect(data[0].createdByEmail).toBe('a@x.dev');
    // The lineage filter pins every scope key, channel included.
    expect(prisma.agent.findMany.mock.calls[0][0].where).toMatchObject({
      channelId: null,
      key: 'reviewer',
      scope: 'GLOBAL',
    });
  });

  it('404s for an unknown agent', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findUnique.mockResolvedValue(null);
    const res = await app.inject({
      headers: AUTH,
      method: 'GET',
      url: `/api/v1/platform/agent-library/${ID}/versions`,
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /agent-library/:id/restore', () => {
  it('cuts a new version from the chosen old one', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1, { skillRefs: [{ skillId: SKILL, sortOrder: 0 }] }))
      .mockResolvedValueOnce(row(2)) // latest
      .mockResolvedValueOnce({ isActive: true, version: 2 }); // maxVersion
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(201);
    const created = prisma.agent.create.mock.calls[0][0].data;
    expect(created.version).toBe(3);
    expect(created.modelSpec).toBe('anthropic/model-1');
    expect(created.systemPrompt).toBe('prompt 1');
    expect(created.isVerified).toBe(false);
    expect(prisma.agentSkillRef.createMany.mock.calls[0][0].data[0].skillId).toBe(SKILL);
    expect(prisma.configAuditLog.create).toHaveBeenCalled();
  });

  it('restores the runtime the chosen version ran on', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1, { runtime: 'claude-code' }))
      .mockResolvedValueOnce(row(2, { runtime: 'mastra' }))
      .mockResolvedValueOnce({ isActive: true, version: 2 });
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(201);
    expect(prisma.agent.create.mock.calls[0][0].data.runtime).toBe('claude-code');
  });

  it('restores the adversary pairing the chosen version carried', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1, { adversaryKey: 'planner', adversaryRounds: 4 }))
      .mockResolvedValueOnce(row(2))
      .mockResolvedValueOnce({ id: 'adv' }) // the adversary still exists
      .mockResolvedValueOnce({ isActive: true, version: 2 });
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(201);
    expect(prisma.agent.create.mock.calls[0][0].data).toMatchObject({
      adversaryKey: 'planner',
      adversaryRounds: 4,
    });
  });

  it('refuses to restore an adversary that no longer exists', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1, { adversaryKey: 'gone', adversaryRounds: 2 }))
      .mockResolvedValueOnce(row(2))
      .mockResolvedValueOnce(null);
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('ADVERSARY_NOT_FOUND');
    expect(prisma.agent.create).not.toHaveBeenCalled();
  });

  it('restores the harness profile the chosen version was bound to', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1, { harnessProfiles: ['review-kit'], runtime: 'claude-code' }))
      .mockResolvedValueOnce(row(2))
      .mockResolvedValueOnce({ isActive: true, version: 2 });
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(201);
    expect(prisma.agent.create.mock.calls[0][0].data.harnessProfiles).toEqual(['review-kit']);
  });

  it('refuses to restore a profile that has been disabled since', async () => {
    const { app, prisma } = await buildApp();
    prisma.harnessProfile.findUnique.mockResolvedValue({ status: 'DISABLED' });
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1, { harnessProfiles: ['review-kit'], runtime: 'claude-code' }))
      .mockResolvedValueOnce(row(2))
      .mockResolvedValueOnce({ isActive: true, version: 2 });
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('PROFILE_DISABLED');
    expect(prisma.agent.create).not.toHaveBeenCalled();
  });

  it('returns runtimeWarnings when the restored model strands a harness heir', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1, { modelSpec: 'openai/gpt-6.1-sol' }))
      .mockResolvedValueOnce(row(2, { modelSpec: 'anthropic/model-2' }))
      .mockResolvedValueOnce({ isActive: true, version: 2 });
    prisma.agent.findUniqueOrThrow.mockResolvedValue({
      ...row(3, { modelSpec: 'openai/gpt-6.1-sol' }),
      skillRefs: [],
    });
    prisma.agent.findMany.mockImplementation(
      async ({ where }: { where: { inheritsModelFrom?: { in: string[] } } }) =>
        where.inheritsModelFrom?.in.includes('reviewer')
          ? [{ key: 'ciFixer', runtime: 'claude-code', scope: 'TEAM' }]
          : []
    );
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().runtimeWarnings).toEqual([
      expect.stringContaining("agent 'ciFixer' (TEAM) runs on claude-code"),
    ]);
  });

  it('returns no runtimeWarnings when the restored model is unchanged', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1, { modelSpec: 'openai/gpt-6.1-sol' }))
      .mockResolvedValueOnce(row(2, { modelSpec: 'openai/gpt-6.1-sol' }))
      .mockResolvedValueOnce({ isActive: true, version: 2 });
    prisma.agent.findUniqueOrThrow.mockResolvedValue({
      ...row(3, { modelSpec: 'openai/gpt-6.1-sol' }),
      skillRefs: [],
    });
    prisma.agent.findMany.mockResolvedValue([
      { key: 'ciFixer', runtime: 'claude-code', scope: 'TEAM' },
    ]);
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().runtimeWarnings).toBeUndefined();
    // The heir lookup is never reached: an unchanged model strands nobody.
    expect(
      prisma.agent.findMany.mock.calls.filter((call) => {
        const args: { where?: { inheritsModelFrom?: unknown } } | undefined = call[0];
        return args?.where?.inheritsModelFrom !== undefined;
      })
    ).toHaveLength(0);
  });

  it('keeps verification when the prompt is unchanged', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1, { systemPrompt: 'same' }))
      .mockResolvedValueOnce(row(2, { systemPrompt: 'same' }))
      .mockResolvedValueOnce({ isActive: true, version: 2 });
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(201);
    expect(prisma.agent.create.mock.calls[0][0].data.isVerified).toBe(true);
  });

  it('refuses a version whose MCP connection is no longer usable', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1, { mcpConnectionId: 'conn-1' }))
      .mockResolvedValueOnce(row(2));
    prisma.connection.findUnique.mockResolvedValue({ isActive: false, type: 'mcp' });
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_MCP_CONNECTION');
    expect(prisma.agent.create).not.toHaveBeenCalled();
  });

  it('refuses a version that names no model', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1, { inheritsModelFrom: null, modelSpec: null }))
      .mockResolvedValueOnce(row(2));
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('MODEL_REQUIRED');
    expect(prisma.agent.create).not.toHaveBeenCalled();
  });

  it('refuses to restore into a deactivated lineage', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1))
      .mockResolvedValueOnce(row(2, { isActive: false }));
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(409);
    expect(prisma.agent.create).not.toHaveBeenCalled();
  });

  it('reports a deactivation that lands before the write as a refusal, not a crash', async () => {
    const { app, prisma } = await buildApp();
    // The route's own check sees an active lineage; the read the service makes under its lock does
    // not. The reason is the operator's to act on, so it must not surface as a 500.
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1))
      .mockResolvedValueOnce(row(2))
      .mockResolvedValueOnce({ isActive: false, version: 2 });
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('AGENT_INACTIVE');
    expect(prisma.agent.create).not.toHaveBeenCalled();
  });

  it('refuses to restore a version whose added skill belongs to a disabled plugin', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1, { skillRefs: [{ skillId: SKILL, sortOrder: 0 }] }))
      .mockResolvedValueOnce(row(2)) // latest
      .mockResolvedValueOnce({ isActive: true, version: 2 }); // maxVersion
    prisma.skill.findMany.mockResolvedValue([
      { name: 'kit:review', pluginProfile: { id: 'p1', name: 'kit', status: 'DISABLED' } },
    ]);
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('SKILL_PLUGIN_DISABLED');
    expect(prisma.agent.create).not.toHaveBeenCalled();
  });

  it('warns, without failing, about a skill that has been deactivated', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst
      .mockResolvedValueOnce(row(1, { skillRefs: [{ skillId: SKILL, sortOrder: 0 }] }))
      .mockResolvedValueOnce(row(2))
      .mockResolvedValueOnce({ isActive: true, version: 2 });
    prisma.skill.findMany.mockResolvedValue([{ name: 'Careful reviewer' }]);
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().skillWarnings[0]).toMatch(/Careful reviewer/);
  });

  it('refuses a version from another lineage', async () => {
    const { app, prisma } = await buildApp();
    prisma.agent.findFirst.mockResolvedValueOnce(null);
    const res = await app.inject({
      headers: AUTH,
      method: 'POST',
      payload: { versionId: V1 },
      url: `/api/v1/platform/agent-library/${ID}/restore`,
    });
    expect(res.statusCode).toBe(404);
    expect(prisma.agent.create).not.toHaveBeenCalled();
  });
});
