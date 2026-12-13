import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@auto-swe/shared/lib/skillScanner', () => ({
  scanSkillContent: vi.fn(async () => ({ safe: true, warnings: [] })),
}));

import { packFiles } from '@auto-swe/shared/lib/harnessProfile';
import { scanSkillContent } from '@auto-swe/shared/lib/skillScanner';
import { emptyStanding, setTeam, withStanding } from '../test/repoStanding.js';
import { agentLibraryRoutes, teamAgentLibraryRoutes } from './agentLibrary.js';

function newMockPrisma() {
  const prisma = {
    agent: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn().mockResolvedValue({ skillRefs: [] }),
      updateMany: vi.fn(),
    },
    agentSkillRef: {
      create: vi.fn().mockResolvedValue({}),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    configAuditLog: { create: vi.fn().mockResolvedValue({}) },
    connection: { findUnique: vi.fn() },
    harnessProfile: { findUnique: vi.fn().mockResolvedValue({ status: 'OK' }) },
    harnessProfileVersion: { findMany: vi.fn().mockResolvedValue([]) },
    // Empty: a saved spec is checked against the catalog plus the built-in table.
    modelCatalogEntry: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    // P5: org-scoped agent creation validates the org exists via this lookup.
    organization: { findUnique: vi.fn() },
    // The permissions loader reads these (`withStanding` answers them from a plain description).
    organizationMembership: { findMany: vi.fn().mockResolvedValue([]) },
    pluginEnablement: { findMany: vi.fn().mockResolvedValue([]) },
    providerCredential: { findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn() },
    skill: { findMany: vi.fn().mockResolvedValue([]) },
    // Channel assistant Phase 1: CHANNEL-scoped agent creation validates the channel exists.
    slackChannel: { findUnique: vi.fn() },
    team: { findMany: vi.fn(), findUnique: vi.fn() },
    teamMembership: { findMany: vi.fn(), findUnique: vi.fn() },
    workflowTemplate: { findUnique: vi.fn() },
  };
  // The service wraps agent + skill-ref writes in an interactive transaction;
  // hand the callback the same fake so the assertions below still see the calls.
  return Object.assign(prisma, {
    // The lineage's advisory lock (CLAUDE.md §7) runs on the transaction client.
    $executeRaw: vi.fn().mockResolvedValue(0),
    $transaction: async (arg: unknown) =>
      typeof arg === 'function'
        ? (arg as (tx: typeof prisma) => Promise<unknown>)(prisma)
        : Promise.all(arg as Promise<unknown>[]),
  });
}

async function buildAdminApp(role: 'ADMIN' | 'ENGINEER' = 'ADMIN') {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  const mockPrisma = newMockPrisma();
  app.decorate('prisma', mockPrisma as unknown as never);
  app.decorate('auth', {
    verifyAccessToken: () => ({ exp: 9999999999, iat: 0, role, sub: 'admin-1' }),
  } as unknown as never);
  await app.register(agentLibraryRoutes, { prefix: '/api/v1/platform' });
  await app.ready();
  return { app, mockPrisma };
}

async function buildTeamApp(membershipRole: 'ADMIN' | 'MEMBER' | null) {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  const mockPrisma = newMockPrisma();
  mockPrisma.teamMembership.findUnique.mockResolvedValue(
    membershipRole ? { role: membershipRole } : null
  );
  const standing = emptyStanding();
  if (membershipRole) {
    setTeam(standing, TEAM, { role: membershipRole });
  }
  app.decorate('prisma', withStanding(mockPrisma, standing) as unknown as never);
  app.decorate('auth', {
    verifyAccessToken: () => ({ exp: 9999999999, iat: 0, role: 'ENGINEER', sub: 'u-1' }),
  } as unknown as never);
  await app.register(teamAgentLibraryRoutes, { prefix: '/api/v1/teams' });
  await app.ready();
  return { app, mockPrisma };
}

const AUTH = { authorization: 'Bearer fake' };
const TEAM = '11111111-1111-4111-8111-111111111111';

beforeEach(() => vi.clearAllMocks());

describe('agentLibraryRoutes — admin', () => {
  it('lists only the latest version per lineage', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findMany.mockResolvedValue([
      { id: 'a2', key: 'a', scope: 'GLOBAL', teamId: null, version: 2, workflowTemplateId: null },
      { id: 'a1', key: 'a', scope: 'GLOBAL', teamId: null, version: 1, workflowTemplateId: null },
      { id: 'b1', key: 'b', scope: 'GLOBAL', teamId: null, version: 1, workflowTemplateId: null },
    ]);
    const res = await app.inject({
      headers: AUTH,
      method: 'GET',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.payload).data;
    expect(data.map((r: { id: string }) => r.id)).toEqual(['a2', 'b1']);
    await app.close();
  });

  it('rejects a non-admin', async () => {
    const { app } = await buildAdminApp('ENGINEER');
    const res = await app.inject({
      headers: AUTH,
      method: 'GET',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  // Regression: z.coerce.boolean() treats the *string* "false" as truthy
  // (Boolean("false") === true), so ?all=false used to behave like ?all=true
  // and return every version instead of just the latest.
  it('lists only the latest version per lineage when all=false is explicit', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findMany.mockResolvedValue([
      { id: 'a2', key: 'a', scope: 'GLOBAL', teamId: null, version: 2, workflowTemplateId: null },
      { id: 'a1', key: 'a', scope: 'GLOBAL', teamId: null, version: 1, workflowTemplateId: null },
    ]);
    const res = await app.inject({
      headers: AUTH,
      method: 'GET',
      url: '/api/v1/platform/agent-library?all=false',
    });
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.payload).data;
    expect(data.map((r: { id: string }) => r.id)).toEqual(['a2']);
    await app.close();
  });

  it('lists every version per lineage when all=true', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findMany.mockResolvedValue([
      { id: 'a2', key: 'a', scope: 'GLOBAL', teamId: null, version: 2, workflowTemplateId: null },
      { id: 'a1', key: 'a', scope: 'GLOBAL', teamId: null, version: 1, workflowTemplateId: null },
    ]);
    const res = await app.inject({
      headers: AUTH,
      method: 'GET',
      url: '/api/v1/platform/agent-library?all=true',
    });
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.payload).data;
    expect(data.map((r: { id: string }) => r.id)).toEqual(['a2', 'a1']);
    await app.close();
  });

  it('rejects an all value other than true/false', async () => {
    const { app } = await buildAdminApp();
    const res = await app.inject({
      headers: AUTH,
      method: 'GET',
      url: '/api/v1/platform/agent-library?all=1',
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('creates a new GLOBAL agent (v1) and audits it', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null); // maxVersion = 0
    mockPrisma.agent.create.mockResolvedValue({
      id: 'new-1',
      key: 'myAgent',
      name: 'My Agent',
      scope: 'GLOBAL',
      version: 1,
    });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      id: 'new-1',
      key: 'myAgent',
      name: 'My Agent',
      scope: 'GLOBAL',
      skillRefs: [],
      version: 1,
    });
    const res = await app.inject({
      body: {
        key: 'myAgent',
        modelSpec: 'anthropic/claude-opus-5-5',
        name: 'My Agent',
        scope: 'GLOBAL',
        systemPrompt: 'hi',
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.payload).data.id).toBe('new-1');
    expect(mockPrisma.configAuditLog.create).toHaveBeenCalled();
    await app.close();
  });

  it('reports scan-incomplete, without refusing, when the prompt scan could not complete on create', async () => {
    vi.mocked(scanSkillContent).mockResolvedValueOnce({
      incomplete: true,
      incompleteReason: 'load-failed',
      safe: true,
      warnings: [],
    });
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'n1', key: 'myAgent', version: 1 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      id: 'n1',
      key: 'myAgent',
      skillRefs: [],
      version: 1,
    });
    const res = await app.inject({
      body: {
        key: 'myAgent',
        modelSpec: 'anthropic/claude-opus-5-5',
        name: 'My Agent',
        scope: 'GLOBAL',
        systemPrompt: 'hi',
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.payload).scanWarnings).toEqual([
      expect.stringContaining('scan-incomplete'),
    ]);
    await app.close();
  });

  it('reports scan-incomplete, without refusing, when the prompt scan throws on update', async () => {
    vi.mocked(scanSkillContent).mockRejectedValueOnce(new Error('db down'));
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue({
      credentialId: null,
      description: null,
      harnessProfiles: [],
      id: '33333333-3333-4333-8333-333333333333',
      inheritsModelFrom: null,
      isBuiltIn: true,
      isVerified: true,
      key: 'reviewer',
      modelSpec: null,
      name: 'Reviewer',
      origin: 'swe-starter',
      scope: 'GLOBAL',
      systemPrompt: null,
      teamId: null,
      toolKeys: null,
      version: 1,
      workflowTemplateId: null,
    });
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', key: 'reviewer', version: 2 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      id: 'v2',
      key: 'reviewer',
      skillRefs: [],
      version: 2,
    });
    const res = await app.inject({
      body: { systemPrompt: 'new prompt' },
      headers: AUTH,
      method: 'PUT',
      url: '/api/v1/platform/agent-library/33333333-3333-4333-8333-333333333333',
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).scanWarnings).toEqual([
      expect.stringContaining('scan-incomplete'),
    ]);
    await app.close();
  });

  it("accepts 'mcp' in toolKeys (WS2)", async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'mcp-1', key: 'mcpAgent', version: 1 });
    const res = await app.inject({
      body: {
        key: 'mcpAgent',
        modelSpec: 'anthropic/claude-opus-5-5',
        name: 'MCP Agent',
        scope: 'GLOBAL',
        toolKeys: ['bash', 'mcp'],
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(201);
    await app.close();
  });

  it('rejects an unknown tool key', async () => {
    const { app } = await buildAdminApp();
    const res = await app.inject({
      body: { key: 'x', name: 'X', scope: 'GLOBAL', toolKeys: ['bogusTool'] },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('creates an agent with a valid mcpConnectionId (P2/WS3)', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.connection.findUnique.mockResolvedValue({
      id: 'mcp-conn',
      isActive: true,
      teamId: 'team-x',
      type: 'mcp',
    });
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'a-1', key: 'mcpA', version: 1 });
    const res = await app.inject({
      body: {
        key: 'mcpA',
        mcpConnectionId: '22222222-2222-4222-8222-222222222222',
        modelSpec: 'anthropic/claude-opus-5-5',
        name: 'MCP A',
        scope: 'GLOBAL',
        toolKeys: ['bash', 'mcp'],
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ mcpConnectionId: '22222222-2222-4222-8222-222222222222' }),
      })
    );
    await app.close();
  });

  it('400s when mcpConnectionId points at a non-mcp connection', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.connection.findUnique.mockResolvedValue({
      id: 'git-conn',
      isActive: true,
      teamId: 'team-x',
      type: 'git_repo',
    });
    const res = await app.inject({
      body: {
        key: 'badMcp',
        mcpConnectionId: '22222222-2222-4222-8222-222222222222',
        name: 'Bad',
        scope: 'GLOBAL',
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error.code).toBe('INVALID_MCP_CONNECTION');
    await app.close();
  });

  it('creates a CHANNEL-scoped agent (channel assistant Phase 1)', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.slackChannel.findUnique.mockResolvedValue({ id: 'chan-1' });
    mockPrisma.agent.findFirst.mockResolvedValue(null); // maxVersion = 0
    mockPrisma.agent.create.mockResolvedValue({
      channelId: '44444444-4444-4444-8444-444444444444',
      id: 'chan-agent-1',
      key: 'channelAssistant',
      name: 'Channel Assistant',
      scope: 'CHANNEL',
      version: 1,
    });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      channelId: '44444444-4444-4444-8444-444444444444',
      id: 'chan-agent-1',
      key: 'channelAssistant',
      name: 'Channel Assistant',
      scope: 'CHANNEL',
      skillRefs: [],
      version: 1,
    });
    const res = await app.inject({
      body: {
        channelId: '44444444-4444-4444-8444-444444444444',
        key: 'channelAssistant',
        modelSpec: 'anthropic/claude-opus-5-5',
        name: 'Channel Assistant',
        scope: 'CHANNEL',
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ channelId: '44444444-4444-4444-8444-444444444444' }),
      })
    );
    await app.close();
  });

  it('400s when a CHANNEL-scope create omits channelId', async () => {
    const { app } = await buildAdminApp();
    const res = await app.inject({
      body: { key: 'channelAssistant', name: 'Channel Assistant', scope: 'CHANNEL' },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('409s when the lineage already exists', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 }); // maxVersion = 1
    const res = await app.inject({
      body: {
        key: 'reviewer',
        modelSpec: 'anthropic/claude-opus-5-5',
        name: 'Reviewer',
        scope: 'GLOBAL',
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(409);
    await app.close();
  });

  it('400s when a TEAM-scope create names a missing team', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.team.findUnique.mockResolvedValue(null);
    const res = await app.inject({
      body: { key: 'x', name: 'X', scope: 'TEAM', teamId: TEAM },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('cuts a new version on update', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue({
      credentialId: null,
      description: null,
      harnessProfiles: [],
      id: '33333333-3333-4333-8333-333333333333',
      inheritsModelFrom: null,
      isBuiltIn: true,
      isVerified: true,
      key: 'reviewer',
      modelSpec: null,
      name: 'Reviewer',
      origin: 'swe-starter',
      scope: 'GLOBAL',
      systemPrompt: null,
      teamId: null,
      toolKeys: null,
      version: 1,
      workflowTemplateId: null,
    });
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 }); // maxVersion = 1
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', key: 'reviewer', version: 2 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      id: 'v2',
      key: 'reviewer',
      modelSpec: 'anthropic/claude-opus-4-8', // a built-in model: priced, so no warning
      skillRefs: [],
      version: 2,
    });
    const res = await app.inject({
      body: { modelSpec: 'anthropic/claude-opus-4-8' },
      headers: AUTH,
      method: 'PUT',
      url: '/api/v1/platform/agent-library/33333333-3333-4333-8333-333333333333',
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).data.version).toBe(2);
    expect(JSON.parse(res.payload)).not.toHaveProperty('catalogWarnings');
    expect(mockPrisma.agent.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ version: 2 }) })
    );
    await app.close();
  });

  it('warns, without refusing, when the saved model is not in the catalog', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue({
      credentialId: null,
      description: null,
      harnessProfiles: [],
      id: '33333333-3333-4333-8333-333333333333',
      inheritsModelFrom: null,
      isBuiltIn: true,
      isVerified: true,
      key: 'reviewer',
      modelSpec: null,
      name: 'Reviewer',
      origin: 'swe-starter',
      scope: 'GLOBAL',
      systemPrompt: null,
      teamId: null,
      toolKeys: null,
      version: 1,
      workflowTemplateId: null,
    });
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 }); // maxVersion = 1
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', key: 'reviewer', version: 2 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      id: 'v2',
      key: 'reviewer',
      modelSpec: 'openai/gpt-5-5',
      skillRefs: [],
      version: 2,
    });
    const res = await app.inject({
      body: { modelSpec: 'openai/gpt-5-5' },
      headers: AUTH,
      method: 'PUT',
      url: '/api/v1/platform/agent-library/33333333-3333-4333-8333-333333333333',
    });
    expect(res.statusCode).toBe(200);
    const [warning] = JSON.parse(res.payload).catalogWarnings;
    expect(warning).toContain('recorded at $0');
    expect(warning).toContain("Did you mean 'openai/gpt-5.5'?");
    await app.close();
  });

  it('deactivates a lineage on delete', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue({
      harnessProfiles: [],
      id: '33333333-3333-4333-8333-333333333333',
      key: 'reviewer',
      scope: 'GLOBAL',
      teamId: null,
      workflowTemplateId: null,
    });
    mockPrisma.agent.updateMany.mockResolvedValue({ count: 3 });
    const res = await app.inject({
      headers: AUTH,
      method: 'DELETE',
      url: '/api/v1/platform/agent-library/33333333-3333-4333-8333-333333333333',
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).data.deactivated).toBe(3);
    await app.close();
  });

  it('refuses to deactivate a GLOBAL built-in agent without force, and allows it with force', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    const id = '33333333-3333-4333-8333-333333333333';
    mockPrisma.agent.findUnique.mockResolvedValue({
      harnessProfiles: [],
      id,
      isBuiltIn: true,
      key: 'implementer',
      scope: 'GLOBAL',
      teamId: null,
      workflowTemplateId: null,
    });
    mockPrisma.agent.updateMany.mockResolvedValue({ count: 1 });
    const refused = await app.inject({
      headers: AUTH,
      method: 'DELETE',
      url: `/api/v1/platform/agent-library/${id}`,
    });
    expect(refused.statusCode).toBe(409);
    expect(JSON.parse(refused.payload).error.code).toBe('BUILTIN_AGENT_REQUIRES_FORCE');
    expect(mockPrisma.agent.updateMany).not.toHaveBeenCalled();
    const forced = await app.inject({
      headers: AUTH,
      method: 'DELETE',
      url: `/api/v1/platform/agent-library/${id}?force=true`,
    });
    expect(forced.statusCode).toBe(200);
    expect(mockPrisma.agent.updateMany).toHaveBeenCalledTimes(1);
    const audit = mockPrisma.configAuditLog.create.mock.calls.at(-1)?.[0] as {
      data: { afterJson: unknown };
    };
    expect(audit.data.afterJson).toEqual({ force: true, isBuiltIn: true });
    await app.close();
  });

  it('does not require force for a scoped override of a built-in key', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue({
      harnessProfiles: [],
      id: '33333333-3333-4333-8333-333333333333',
      isBuiltIn: true,
      key: 'implementer',
      scope: 'TEAM',
      teamId: '44444444-4444-4444-8444-444444444444',
      workflowTemplateId: null,
    });
    mockPrisma.agent.updateMany.mockResolvedValue({ count: 1 });
    const res = await app.inject({
      headers: AUTH,
      method: 'DELETE',
      url: '/api/v1/platform/agent-library/33333333-3333-4333-8333-333333333333',
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});

describe('teamAgentLibraryRoutes — team owner', () => {
  it('lets a team ADMIN create a TEAM agent', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({
      id: 't-1',
      key: 'teamAgent',
      scope: 'TEAM',
      version: 1,
    });
    const res = await app.inject({
      body: { inheritsModelFrom: 'reviewer', key: 'teamAgent', name: 'Team Agent' },
      headers: AUTH,
      method: 'POST',
      url: `/api/v1/teams/${TEAM}/agent-library`,
    });
    expect(res.statusCode).toBe(201);
    await app.close();
  });

  it('rejects a non-admin team member', async () => {
    const { app } = await buildTeamApp('MEMBER');
    const res = await app.inject({
      body: { key: 'teamAgent', name: 'Team Agent' },
      headers: AUTH,
      method: 'POST',
      url: `/api/v1/teams/${TEAM}/agent-library`,
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});

describe('agent model spec', () => {
  async function create(modelSpec: unknown, extra: Record<string, unknown> = {}) {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'a-1', key: 'spec', version: 1 });
    const res = await app.inject({
      body: { key: 'spec', modelSpec, name: 'Spec', scope: 'GLOBAL', ...extra },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    await app.close();
    return { mockPrisma, res };
  }

  it('refuses a spec that names no provider', async () => {
    const { mockPrisma, res } = await create('gpt-6-luna');
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
  });

  it('stores the spec with its provider lowercased', async () => {
    const { mockPrisma, res } = await create(' OpenRouter/openai/gpt-6-luna ');
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ modelSpec: 'openrouter/openai/gpt-6-luna' }),
      })
    );
  });

  it('reads an empty spec as no model of its own', async () => {
    const { mockPrisma, res } = await create('', { inheritsModelFrom: 'reviewer' });
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ modelSpec: null }) })
    );
  });
});

describe('agent credential coverage warnings', () => {
  function savedRow(over: Record<string, unknown>) {
    return {
      credentialId: null,
      id: 'a-1',
      key: 'cov',
      modelSpec: 'openrouter/openai/gpt-6-luna',
      orgId: null,
      scope: 'GLOBAL',
      skillRefs: [],
      teamId: null,
      version: 1,
      ...over,
    };
  }

  async function adminCreate(creds: Array<{ apiBase: string | null }>, body = {}) {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'a-1', key: 'cov', version: 1 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue(savedRow(body));
    mockPrisma.providerCredential.findMany.mockResolvedValue(creds);
    const res = await app.inject({
      body: {
        key: 'cov',
        modelSpec: 'openrouter/openai/gpt-6-luna',
        name: 'Cov',
        scope: 'GLOBAL',
        ...body,
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    await app.close();
    return { body: JSON.parse(res.payload), mockPrisma, statusCode: res.statusCode };
  }

  it('saves, but warns, when no GLOBAL credential exists for the provider', async () => {
    const r = await adminCreate([]);
    expect(r.statusCode).toBe(201);
    expect(r.body.credentialWarnings).toEqual([
      expect.stringContaining("No GLOBAL credential exists for provider 'openrouter'"),
    ]);
    expect(r.mockPrisma.providerCredential.findMany).toHaveBeenCalledWith({
      select: { apiBase: true },
      where: { OR: [{ scope: 'GLOBAL' }], provider: 'openrouter' },
    });
  });

  it('warns when a custom provider’s only credentials lack an apiBase', async () => {
    const r = await adminCreate([{ apiBase: null }]);
    expect(r.body.credentialWarnings).toEqual([expect.stringContaining('needs an apiBase')]);
  });

  it('says nothing when a usable credential is reachable', async () => {
    const r = await adminCreate([{ apiBase: 'https://openrouter.ai/api/v1' }]);
    expect(r.body.credentialWarnings).toBeUndefined();
  });

  it('checks a TEAM agent against GLOBAL, its team’s and its organization’s credentials', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.team.findUnique.mockResolvedValue({ id: TEAM, orgId: 'org-1' });
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'a-1', key: 'cov', version: 1 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue(savedRow({ scope: 'TEAM', teamId: TEAM }));
    mockPrisma.providerCredential.findMany.mockResolvedValue([]);
    const res = await app.inject({
      body: { key: 'cov', modelSpec: 'openrouter/openai/gpt-6-luna', name: 'Cov' },
      headers: AUTH,
      method: 'POST',
      url: `/api/v1/teams/${TEAM}/agent-library`,
    });
    await app.close();
    expect(JSON.parse(res.payload).credentialWarnings).toEqual([
      expect.stringContaining('is reachable from this agent'),
    ]);
    expect(mockPrisma.providerCredential.findMany).toHaveBeenCalledWith({
      select: { apiBase: true },
      where: {
        OR: [
          { scope: 'GLOBAL' },
          { scope: 'TEAM', teamId: TEAM },
          { orgId: 'org-1', scope: 'ORGANIZATION' },
        ],
        provider: 'openrouter',
      },
    });
  });

  it('does not look for coverage on a pinned agent', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.providerCredential.findUnique.mockResolvedValue({
      orgId: null,
      provider: 'openrouter',
      scope: 'GLOBAL',
      teamId: null,
    });
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'a-1', key: 'cov', version: 1 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue(savedRow({ credentialId: 'c-1' }));
    await app.inject({
      body: {
        credentialId: '33333333-3333-4333-8333-333333333333',
        key: 'cov',
        modelSpec: 'openrouter/openai/gpt-6-luna',
        name: 'Cov',
        scope: 'GLOBAL',
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    await app.close();
    expect(mockPrisma.providerCredential.findMany).not.toHaveBeenCalled();
  });
});

describe('agent credential pin', () => {
  const CRED = '33333333-3333-4333-8333-333333333333';
  const OTHER_TEAM = '44444444-4444-4444-8444-444444444444';

  async function teamCreate(cred: Record<string, unknown> | null, teamOrgId: string | null = null) {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.providerCredential.findUnique.mockResolvedValue(cred);
    mockPrisma.team.findUnique.mockResolvedValue({ id: TEAM, orgId: teamOrgId });
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({
      id: 't-1',
      key: 'pinned',
      scope: 'TEAM',
      version: 1,
    });
    const res = await app.inject({
      body: {
        credentialId: CRED,
        key: 'pinned',
        modelSpec: 'openrouter/openai/gpt-6-luna',
        name: 'Pinned',
      },
      headers: AUTH,
      method: 'POST',
      url: `/api/v1/teams/${TEAM}/agent-library`,
    });
    await app.close();
    return { body: JSON.parse(res.payload), mockPrisma, statusCode: res.statusCode };
  }

  it('lets a team pin its own credential', async () => {
    const r = await teamCreate({
      orgId: null,
      provider: 'openrouter',
      scope: 'TEAM',
      teamId: TEAM,
    });
    expect(r.statusCode).toBe(201);
  });

  it('lets a team pin a GLOBAL credential', async () => {
    const r = await teamCreate({
      orgId: null,
      provider: 'openrouter',
      scope: 'GLOBAL',
      teamId: null,
    });
    expect(r.statusCode).toBe(201);
  });

  it('lets a team pin its organization’s credential, and no other organization’s', async () => {
    const own = await teamCreate(
      { orgId: 'org-1', provider: 'openrouter', scope: 'ORGANIZATION', teamId: null },
      'org-1'
    );
    expect(own.statusCode).toBe(201);
    const other = await teamCreate(
      { orgId: 'org-2', provider: 'openrouter', scope: 'ORGANIZATION', teamId: null },
      'org-1'
    );
    expect(other.statusCode).toBe(400);
    expect(other.body.error.code).toBe('INVALID_CREDENTIAL');
  });

  it('refuses another team’s credential', async () => {
    const r = await teamCreate({
      orgId: null,
      provider: 'openrouter',
      scope: 'TEAM',
      teamId: OTHER_TEAM,
    });
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toEqual({
      code: 'INVALID_CREDENTIAL',
      message: 'Credential belongs to a different team',
    });
    expect(r.mockPrisma.agent.create).not.toHaveBeenCalled();
  });

  it('refuses a credential of another provider than the model spec', async () => {
    const r = await teamCreate({ orgId: null, provider: 'openai', scope: 'GLOBAL', teamId: null });
    expect(r.statusCode).toBe(400);
    expect(r.body.error.message).toContain("routes to 'openrouter'");
  });

  it('refuses a credential that does not exist', async () => {
    const r = await teamCreate(null);
    expect(r.statusCode).toBe(400);
    expect(r.body.error.message).toBe('Credential not found');
  });

  it('checks an edit that changes only the model against the pin it keeps', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findUnique.mockResolvedValue({
      credentialId: CRED,
      harnessProfiles: [],
      id: 'a-1',
      inheritsModelFrom: null,
      key: 'pinned',
      modelSpec: 'openrouter/openai/gpt-6-luna',
      orgId: null,
      runtime: null,
      scope: 'TEAM',
      skillRefs: [],
      teamId: TEAM,
      version: 1,
    });
    mockPrisma.providerCredential.findUnique.mockResolvedValue({
      orgId: null,
      provider: 'openrouter',
      scope: 'GLOBAL',
      teamId: null,
    });
    const res = await app.inject({
      body: { modelSpec: 'opencode-go/glm-5.2' },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/teams/${TEAM}/agent-library/11111111-1111-4111-8111-111111111111`,
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error.code).toBe('INVALID_CREDENTIAL');
    await app.close();
  });

  it('does not re-check a pin on an edit that touches neither pin nor model', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue({
      credentialId: CRED,
      harnessProfiles: [],
      id: 'a-1',
      inheritsModelFrom: null,
      key: 'pinned',
      modelSpec: 'openrouter/openai/gpt-6-luna',
      orgId: null,
      runtime: null,
      scope: 'GLOBAL',
      skillRefs: [],
      teamId: null,
      version: 1,
    });
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'a-2', key: 'pinned', version: 2 });
    await app.inject({
      body: { description: 'new words' },
      headers: AUTH,
      method: 'PUT',
      url: '/api/v1/platform/agent-library/11111111-1111-4111-8111-111111111111',
    });
    expect(mockPrisma.providerCredential.findUnique).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('GET /api/v1/teams/:id/agent-library/options', () => {
  it('lets any team member list keys, names, models and bound plugin names only', async () => {
    const { app, mockPrisma } = await buildTeamApp('MEMBER');
    mockPrisma.agent.findMany.mockResolvedValue([
      {
        harnessProfiles: ['acme-pack'],
        key: 'reviewer',
        modelSpec: 'anthropic/a',
        name: 'Reviewer',
        scope: 'GLOBAL',
      },
      {
        harnessProfiles: [],
        key: 'reviewer',
        modelSpec: 'anthropic/b',
        name: 'Team reviewer',
        scope: 'TEAM',
      },
      {
        harnessProfiles: ['a', 'b'],
        key: 'planner',
        modelSpec: null,
        name: 'Planner',
        scope: 'GLOBAL',
      },
    ]);
    const res = await app.inject({
      headers: AUTH,
      method: 'GET',
      url: `/api/v1/teams/${TEAM}/agent-library/options`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual([
      { harnessProfiles: [], key: 'reviewer', modelSpec: 'anthropic/b', name: 'Team reviewer' },
      { harnessProfiles: ['a', 'b'], key: 'planner', modelSpec: null, name: 'Planner' },
    ]);
    const arg = mockPrisma.agent.findMany.mock.calls[0][0];
    expect(arg.select).toEqual({
      harnessProfiles: true,
      key: true,
      modelSpec: true,
      name: true,
      scope: true,
    });
    expect(arg.where.OR).toContainEqual({ scope: 'TEAM', teamId: TEAM });
    await app.close();
  });

  it('rejects a user who is not in the team', async () => {
    const { app } = await buildTeamApp(null);
    const res = await app.inject({
      headers: AUTH,
      method: 'GET',
      url: `/api/v1/teams/${TEAM}/agent-library/options`,
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});

const AGENT_ID = '33333333-3333-4333-8333-333333333333';

function teamAgentRow(overrides: Record<string, unknown> = {}) {
  return {
    channelId: null,
    credentialId: null,
    description: null,
    harnessProfiles: [],
    id: AGENT_ID,
    inheritsModelFrom: null,
    isBuiltIn: false,
    isVerified: false,
    key: 'teamAgent',
    mcpConnectionId: null,
    modelSpec: 'anthropic/claude-opus-5-5',
    name: 'Team Agent',
    orgId: null,
    origin: null,
    runtime: null,
    scope: 'TEAM',
    systemPrompt: null,
    teamId: TEAM,
    toolKeys: null,
    version: 1,
    workflowTemplateId: null,
    ...overrides,
  };
}

describe('agent model required', () => {
  it('refuses to create an agent with neither a model nor a parent to inherit one from', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    const res = await app.inject({
      body: { key: 'myAgent', modelSpec: '', name: 'My Agent', scope: 'GLOBAL' },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('MODEL_REQUIRED');
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses a TEAM override with no model of its own and no parent', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    const res = await app.inject({
      body: { key: 'teamAgent', name: 'Team Agent' },
      headers: AUTH,
      method: 'POST',
      url: `/api/v1/teams/${TEAM}/agent-library`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('MODEL_REQUIRED');
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses an edit that blanks the only model a TEAM override has', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow({ inheritsModelFrom: null }));
    const res = await app.inject({
      body: { modelSpec: null },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/teams/${TEAM}/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('MODEL_REQUIRED');
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses an edit that clears both bindings on a platform agent', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({
        inheritsModelFrom: 'reviewer',
        modelSpec: null,
        scope: 'GLOBAL',
        teamId: null,
      })
    );
    const res = await app.inject({
      body: { inheritsModelFrom: null },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/platform/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('MODEL_REQUIRED');
    await app.close();
  });

  it('lets an edit switch from an own model to inheriting one', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow({ inheritsModelFrom: null }));
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({ id: 'v2', skillRefs: [], version: 2 });
    const res = await app.inject({
      body: { inheritsModelFrom: 'reviewer', modelSpec: null },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/teams/${TEAM}/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('still lets an older row that lacks a model have its other fields edited', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({ inheritsModelFrom: null, modelSpec: null })
    );
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({ id: 'v2', skillRefs: [], version: 2 });
    const res = await app.inject({
      body: { description: 'edited' },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/teams/${TEAM}/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});

describe('agent runtime', () => {
  it('lets an admin create an agent that runs on the harness', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    const res = await app.inject({
      body: {
        key: 'myAgent',
        modelSpec: 'anthropic/claude-opus-5-5',
        name: 'My Agent',
        runtime: 'claude-code',
        scope: 'GLOBAL',
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.runtime).toBe('claude-code');
    await app.close();
  });

  it('stores no opinion when the runtime is left out', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    await app.inject({
      body: { inheritsModelFrom: 'reviewer', key: 'myAgent', name: 'My Agent', scope: 'GLOBAL' },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.runtime).toBeNull();
    await app.close();
  });

  it('stores the reasoning level an agent asks for, and none when left out', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    const res = await app.inject({
      body: {
        key: 'myAgent',
        modelSpec: 'anthropic/claude-opus-5-5',
        name: 'My Agent',
        reasoning: 'high',
        scope: 'GLOBAL',
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.reasoning).toBe('high');
    await app.inject({
      body: {
        key: 'other',
        modelSpec: 'anthropic/claude-opus-5-5',
        name: 'Other',
        scope: 'GLOBAL',
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(mockPrisma.agent.create.mock.calls[1]?.[0].data.reasoning).toBeNull();
    await app.close();
  });

  it('rejects a reasoning level it does not know', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    const res = await app.inject({
      body: { key: 'myAgent', name: 'My Agent', reasoning: 'max', scope: 'GLOBAL' },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('rejects a runtime it does not know', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    const res = await app.inject({
      body: { key: 'myAgent', name: 'My Agent', runtime: 'codex', scope: 'GLOBAL' },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses the harness for an agent whose own model is not Anthropic', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    const res = await app.inject({
      body: {
        key: 'myAgent',
        modelSpec: 'openai/gpt-6.1-sol',
        name: 'My Agent',
        runtime: 'claude-code',
        scope: 'GLOBAL',
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('RUNTIME_MODEL_MISMATCH');
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('checks the merged version on update: a new model against the kept runtime', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({ runtime: 'claude-code', scope: 'GLOBAL', teamId: null })
    );
    const res = await app.inject({
      body: { modelSpec: 'google/gemini-3.8-flash' },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/platform/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('RUNTIME_MODEL_MISMATCH');
    await app.close();
  });

  it('carries the runtime onto the next version, and audits a change', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({ runtime: 'claude-code', scope: 'GLOBAL', teamId: null })
    );
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      id: 'v2',
      modelSpec: 'anthropic/claude-opus-4-8',
      runtime: 'claude-code',
      skillRefs: [],
      version: 2,
    });
    const res = await app.inject({
      body: { description: 'edited' },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/platform/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.runtime).toBe('claude-code');
    expect(mockPrisma.configAuditLog.create).toHaveBeenCalled();
    const { data } = mockPrisma.configAuditLog.create.mock.calls[0]?.[0] ?? {};
    expect(data).toMatchObject({
      afterJson: { modelSpec: 'anthropic/claude-opus-4-8', runtime: 'claude-code', version: 2 },
      beforeJson: { modelSpec: 'anthropic/claude-opus-5-5', runtime: 'claude-code', version: 1 },
    });
    await app.close();
  });

  /** `findFirst` as the routes use it: the platform-wide rows below, and no lineage yet. */
  function platformRows(rows: Record<string, Record<string, unknown>>) {
    return async ({ where }: { where: { key?: string; scope?: string } }) =>
      where.scope === 'GLOBAL' && where.key && rows[where.key] ? rows[where.key] : null;
  }

  it('starts a new TEAM override on the platform-wide runtime, which a team admin may restate but not change', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findFirst.mockImplementation(
      platformRows({ implementer: { runtime: 'claude-code' } })
    );
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    const create = (body: Record<string, unknown>) =>
      app.inject({
        body: {
          key: 'implementer',
          modelSpec: 'anthropic/claude-opus-5-5',
          name: 'Team implementer',
          ...body,
        },
        headers: AUTH,
        method: 'POST',
        url: `/api/v1/teams/${TEAM}/agent-library`,
      });

    expect((await create({})).statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.runtime).toBe('claude-code');
    expect((await create({ runtime: 'claude-code' })).statusCode).toBe(201);
    expect((await create({ runtime: 'mastra' })).statusCode).toBe(403);
    await app.close();
  });

  it('starts the override with no runtime when the harness cannot drive its own model', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findFirst.mockImplementation(
      platformRows({ implementer: { runtime: 'claude-code' } })
    );
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    const res = await app.inject({
      body: { key: 'implementer', modelSpec: 'openai/gpt-6.1-sol', name: 'Team implementer' },
      headers: AUTH,
      method: 'POST',
      url: `/api/v1/teams/${TEAM}/agent-library`,
    });
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.runtime).toBeNull();
    await app.close();
  });

  it('refuses the harness for an agent that inherits a model the harness cannot drive', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockImplementation(
      platformRows({
        implementer: { inheritsModelFrom: null, modelSpec: 'openai/gpt-6.1-sol' },
        middle: { inheritsModelFrom: 'implementer', modelSpec: null },
      })
    );
    const res = await app.inject({
      body: {
        inheritsModelFrom: 'middle',
        key: 'myFixer',
        name: 'My Fixer',
        runtime: 'claude-code',
        scope: 'GLOBAL',
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: 'RUNTIME_MODEL_MISMATCH',
      message: expect.stringContaining("inherits 'openai/gpt-6.1-sol' from 'middle'"),
    });
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('warns, without refusing, when a new model would strand harness agents that inherit it', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({ key: 'implementer', scope: 'GLOBAL', teamId: null })
    );
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      id: 'v2',
      key: 'implementer',
      modelSpec: 'openai/gpt-6.1-sol',
      skillRefs: [],
      version: 2,
    });
    // ciFixer inherits through a persona with no model or runtime of its own.
    mockPrisma.agent.findMany.mockImplementation(
      async ({ where }: { where: { inheritsModelFrom?: { in: string[] } } }) => {
        const from = where.inheritsModelFrom?.in ?? [];
        if (from.includes('implementer')) {
          return [{ key: 'persona', runtime: null, scope: 'GLOBAL' }];
        }
        if (from.includes('persona')) {
          return [{ key: 'ciFixer', runtime: 'claude-code', scope: 'TEAM' }];
        }
        return [];
      }
    );
    const res = await app.inject({
      body: { modelSpec: 'openai/gpt-6.1-sol' },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/platform/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().runtimeWarnings).toEqual([
      expect.stringContaining("agent 'ciFixer' (TEAM) runs on claude-code"),
    ]);
    await app.close();
  });

  it('names only platform-wide and own-team heirs to a team admin', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow());
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      id: 'v2',
      key: 'teamAgent',
      modelSpec: 'openai/gpt-6.1-sol',
      skillRefs: [],
      version: 2,
    });
    const res = await app.inject({
      body: { modelSpec: 'openai/gpt-6.1-sol' },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/teams/${TEAM}/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.agent.findMany.mock.calls[0]?.[0].where.OR).toEqual([
      { scope: 'GLOBAL' },
      { scope: 'TEAM', teamId: TEAM },
    ]);
    await app.close();
  });

  it('refuses a team admin who sets a runtime on create', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    const res = await app.inject({
      body: { key: 'teamAgent', name: 'Team Agent', runtime: 'claude-code' },
      headers: AUTH,
      method: 'POST',
      url: `/api/v1/teams/${TEAM}/agent-library`,
    });
    expect(res.statusCode).toBe(403);
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses a team admin who changes the runtime an admin chose', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow({ runtime: 'claude-code' }));
    for (const runtime of ['mastra', null]) {
      const res = await app.inject({
        body: { runtime },
        headers: AUTH,
        method: 'PUT',
        url: `/api/v1/teams/${TEAM}/agent-library/${AGENT_ID}`,
      });
      expect(res.statusCode, String(runtime)).toBe(403);
    }
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('lets a team admin edit other fields, keeping the runtime an admin chose', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow({ runtime: 'claude-code' }));
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
    for (const body of [{ description: 'edited' }, { description: 'x', runtime: 'claude-code' }]) {
      mockPrisma.agent.create.mockClear();
      const res = await app.inject({
        body,
        headers: AUTH,
        method: 'PUT',
        url: `/api/v1/teams/${TEAM}/agent-library/${AGENT_ID}`,
      });
      expect(res.statusCode, JSON.stringify(body)).toBe(200);
      expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.runtime).toBe('claude-code');
    }
    await app.close();
  });

  it('audits a team admin edit like the platform route does', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow({ runtime: 'claude-code' }));
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      id: 'v2',
      modelSpec: 'anthropic/claude-sonnet-5-5',
      runtime: 'claude-code',
      skillRefs: [],
      version: 2,
    });
    const res = await app.inject({
      body: { modelSpec: 'anthropic/claude-sonnet-5-5' },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/teams/${TEAM}/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.configAuditLog.create).toHaveBeenCalledTimes(1);
    const { data } = mockPrisma.configAuditLog.create.mock.calls[0]?.[0] ?? {};
    expect(data).toMatchObject({
      action: 'UPDATE',
      // The model is what a team admin most often changes here, so the row must show it.
      afterJson: { modelSpec: 'anthropic/claude-sonnet-5-5', runtime: 'claude-code', version: 2 },
      beforeJson: {
        key: 'teamAgent',
        modelSpec: 'anthropic/claude-opus-5-5',
        runtime: 'claude-code',
        scope: 'TEAM',
        teamId: TEAM,
        version: 1,
      },
      entityId: 'v2',
      entityType: 'Agent',
    });
    await app.close();
  });

  it('writes no audit row when a team admin edit is refused', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow({ runtime: 'claude-code' }));
    const res = await app.inject({
      body: { runtime: 'mastra' },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/teams/${TEAM}/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(403);
    expect(mockPrisma.configAuditLog.create).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('activation belongs to the lineage', () => {
  it('refuses an edit of a deactivated lineage', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow({ scope: 'GLOBAL', teamId: null }));
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: false, version: 1 });
    const res = await app.inject({
      body: { description: 'edited' },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/platform/agent-library/${AGENT_ID}`,
    });
    // An edit that revives an agent by accident is worse than one that refuses and says so.
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('AGENT_INACTIVE');
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    expect(mockPrisma.configAuditLog.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('reactivates when asked, and records the switch', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({ isActive: false, scope: 'GLOBAL', teamId: null })
    );
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: false, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-2', isActive: true, version: 2 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      id: 'new-2',
      isActive: true,
      key: 'teamAgent',
      skillRefs: [],
      version: 2,
    });
    const res = await app.inject({
      body: { isActive: true },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/platform/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.agent.create.mock.calls[0][0].data.isActive).toBe(true);
    expect(mockPrisma.configAuditLog.create.mock.calls[0][0].data).toMatchObject({
      afterJson: { isActive: true },
      beforeJson: { isActive: false },
    });
    await app.close();
  });

  it('refuses to deactivate through an edit', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    // Switching off is the DELETE route: it does the whole lineage, not one version of it.
    const res = await app.inject({
      body: { isActive: false },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/platform/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('records the activation the write saw, not the one it read before locking', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    // The editor's row says active; by the time the write holds the lock it does not, and the
    // explicit request is what puts it back on. An audit reading the stale row would say it was
    // never switched off.
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({ isActive: true, scope: 'GLOBAL', teamId: null })
    );
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: false, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-4', isActive: true, version: 2 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      id: 'new-4',
      isActive: true,
      key: 'teamAgent',
      skillRefs: [],
      version: 2,
    });
    const res = await app.inject({
      body: { isActive: true },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/platform/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.configAuditLog.create.mock.calls[0][0].data).toMatchObject({
      afterJson: { isActive: true },
      beforeJson: { isActive: false },
    });
    await app.close();
  });

  it('takes the lineage lock to edit and to deactivate', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow({ scope: 'GLOBAL', teamId: null }));
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-3', isActive: true, version: 2 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      id: 'new-3',
      isActive: true,
      key: 'teamAgent',
      skillRefs: [],
      version: 2,
    });
    const edited = await app.inject({
      body: { description: 'edited' },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/platform/agent-library/${AGENT_ID}`,
    });
    expect(edited.statusCode).toBe(200);
    expect(mockPrisma.$executeRaw).toHaveBeenCalled();

    // The same lock on the other side of the race is what makes the two one step.
    mockPrisma.$executeRaw.mockClear();
    mockPrisma.agent.updateMany.mockResolvedValue({ count: 1 });
    const deleted = await app.inject({
      headers: AUTH,
      method: 'DELETE',
      url: `/api/v1/platform/agent-library/${AGENT_ID}`,
    });
    expect(deleted.statusCode).toBe(200);
    expect(mockPrisma.$executeRaw).toHaveBeenCalled();
    await app.close();
  });
});

describe('concurrent agent edits', () => {
  const uniqueViolation = () => Object.assign(new Error('unique'), { code: 'P2002' });

  it('refuses an edit of a version that is no longer the newest of its lineage', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow({ scope: 'GLOBAL', teamId: null }));
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 2 }); // someone cut v2 since
    const res = await app.inject({
      body: { description: 'edited' },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/platform/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('AGENT_CHANGED');
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    expect(mockPrisma.configAuditLog.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses a team admin edit of a stale version the same way', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow());
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 3 });
    const res = await app.inject({
      body: { description: 'edited' },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/teams/${TEAM}/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('AGENT_CHANGED');
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses a skill listed twice as bad input, before any write', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    const skillId = '33333333-3333-4333-8333-333333333333';
    const res = await app.inject({
      body: {
        skillRefs: [
          { skillId, sortOrder: 0 },
          { skillId, sortOrder: 1 },
        ],
      },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/platform/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('answers 409, not 500, when a concurrent edit cut the same version first', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow({ scope: 'GLOBAL', teamId: null }));
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockRejectedValue(uniqueViolation());
    const res = await app.inject({
      body: { description: 'edited' },
      headers: AUTH,
      method: 'PUT',
      url: `/api/v1/platform/agent-library/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('AGENT_CHANGED');
    await app.close();
  });

  it('answers 409, not 500, when a concurrent create of the same lineage won', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null); // no lineage when checked
    mockPrisma.agent.create.mockRejectedValue(uniqueViolation());
    const res = await app.inject({
      body: {
        key: 'myAgent',
        modelSpec: 'anthropic/claude-opus-5-5',
        name: 'My Agent',
        scope: 'GLOBAL',
      },
      headers: AUTH,
      method: 'POST',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('CONFLICT');
    await app.close();
  });
});

describe('agent harness profile', () => {
  const PROFILE = 'review-kit';
  const OPUS = 'anthropic/claude-opus-5-5';
  const globalPost = (body: Record<string, unknown>) => ({
    body: { key: 'myAgent', modelSpec: OPUS, name: 'My Agent', scope: 'GLOBAL', ...body },
    headers: AUTH,
    method: 'POST' as const,
    url: '/api/v1/platform/agent-library',
  });
  const globalPut = (body: Record<string, unknown>) => ({
    body,
    headers: AUTH,
    method: 'PUT' as const,
    url: `/api/v1/platform/agent-library/${AGENT_ID}`,
  });
  const teamPut = (body: Record<string, unknown>) => ({
    body,
    headers: AUTH,
    method: 'PUT' as const,
    url: `/api/v1/teams/${TEAM}/agent-library/${AGENT_ID}`,
  });

  it('lets an admin bind an OK profile on the claude-code runtime', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    const res = await app.inject(
      globalPost({ harnessProfiles: [PROFILE], runtime: 'claude-code' })
    );
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.harnessProfiles).toEqual([PROFILE]);
    await app.close();
  });

  it('stores none when the profile is left out', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    await app.inject(globalPost({ runtime: 'claude-code' }));
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.harnessProfiles).toEqual([]);
    await app.close();
  });

  it('refuses a profile on a runtime that is not claude-code', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    for (const runtime of ['mastra', null]) {
      const res = await app.inject(globalPost({ harnessProfiles: [PROFILE], runtime }));
      expect(res.statusCode, String(runtime)).toBe(400);
      expect(res.json().error.code).toBe('PROFILE_RUNTIME_MISMATCH');
    }
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('takes the runtime from the platform-wide chain when the version names none', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockImplementation(async ({ where }: { where: { key?: string } }) =>
      where.key === 'implementer' ? { inheritsModelFrom: null, runtime: 'claude-code' } : null
    );
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    const res = await app.inject(
      globalPost({
        harnessProfiles: [PROFILE],
        inheritsModelFrom: 'implementer',
        modelSpec: undefined,
      })
    );
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.harnessProfiles).toEqual([PROFILE]);
    await app.close();
  });

  it('refuses a profile that does not exist or is disabled', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.harnessProfile.findUnique.mockResolvedValueOnce(null);
    const missing = await app.inject(
      globalPost({ harnessProfiles: ['nope'], runtime: 'claude-code' })
    );
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe('PROFILE_NOT_FOUND');
    mockPrisma.harnessProfile.findUnique.mockResolvedValueOnce({ status: 'DISABLED' });
    const disabled = await app.inject(
      globalPost({ harnessProfiles: [PROFILE], runtime: 'claude-code' })
    );
    expect(disabled.statusCode).toBe(400);
    expect(disabled.json().error.code).toBe('PROFILE_DISABLED');
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('carries the profile onto the next version, and clears it with null', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({
        harnessProfiles: [PROFILE],
        runtime: 'claude-code',
        scope: 'GLOBAL',
        teamId: null,
      })
    );
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
    expect((await app.inject(globalPut({ description: 'x' }))).statusCode).toBe(200);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.harnessProfiles).toEqual([PROFILE]);
    mockPrisma.agent.create.mockClear();
    expect((await app.inject(globalPut({ harnessProfiles: [] }))).statusCode).toBe(200);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.harnessProfiles).toEqual([]);
    await app.close();
  });

  it('refuses to move a bound version off the claude-code runtime', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({
        harnessProfiles: [PROFILE],
        runtime: 'claude-code',
        scope: 'GLOBAL',
        teamId: null,
      })
    );
    const res = await app.inject(globalPut({ runtime: 'mastra' }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('PROFILE_RUNTIME_MISMATCH');
    await app.close();
  });

  it('does not re-check the status of a profile a version already carries', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({
        harnessProfiles: [PROFILE],
        runtime: 'claude-code',
        scope: 'GLOBAL',
        teamId: null,
      })
    );
    mockPrisma.harnessProfile.findUnique.mockResolvedValue({ status: 'DISABLED' });
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
    expect((await app.inject(globalPut({ description: 'x' }))).statusCode).toBe(200);
    await app.close();
  });

  /** A team enablement as the lookup returns it, keyed by the profile id the profile lookup gives. */
  const enabledFor = (mockPrisma: ReturnType<typeof newMockPrisma>, ids: string[]) => {
    mockPrisma.harnessProfile.findUnique.mockImplementation(
      async ({ where }: { where: { name: string } }) => ({
        id: `id-${where.name}`,
        latestVersion: 1,
        status: 'OK',
      })
    );
    mockPrisma.pluginEnablement.findMany.mockResolvedValue(ids.map((id) => ({ profileId: id })));
  };

  it('lets a team admin bind a plugin the team enabled, remove bindings and restate them', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({ harnessProfiles: [PROFILE], runtime: 'claude-code' })
    );
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
    enabledFor(mockPrisma, ['id-other-kit']);
    const res = await app.inject(teamPut({ harnessProfiles: [PROFILE, 'other-kit'] }));
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.harnessProfiles).toEqual([
      PROFILE,
      'other-kit',
    ]);
    // Removing is free, even when the team enabled nothing any more.
    enabledFor(mockPrisma, []);
    for (const body of [
      { description: 'edited' },
      { harnessProfiles: [PROFILE] },
      { harnessProfiles: [] },
    ]) {
      mockPrisma.agent.create.mockClear();
      const out = await app.inject(teamPut(body));
      expect(out.statusCode, JSON.stringify(body)).toBe(200);
    }
    await app.close();
  });

  it('refuses a team override binding a plugin the team has not enabled, listing the missing ones', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({ harnessProfiles: [PROFILE], runtime: 'claude-code' })
    );
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    enabledFor(mockPrisma, []);
    const res = await app.inject(teamPut({ harnessProfiles: [PROFILE, 'a-kit', 'b-kit'] }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('PROFILE_NOT_ENABLED');
    expect(res.json().error.message).toContain("'a-kit'");
    expect(res.json().error.message).toContain("'b-kit'");
    expect(res.json().error.message).not.toContain(`'${PROFILE}'`);
    expect(mockPrisma.pluginEnablement.findMany.mock.calls[0]?.[0].where.teamId).toBe(TEAM);
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('requires the enablement of an ADMIN too, when the override is TEAM-scoped, but not for GLOBAL', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    mockPrisma.team.findUnique.mockResolvedValue({ id: TEAM });
    enabledFor(mockPrisma, []);
    const teamScoped = await app.inject(
      globalPost({
        harnessProfiles: [PROFILE],
        runtime: 'claude-code',
        scope: 'TEAM',
        teamId: TEAM,
      })
    );
    expect(teamScoped.statusCode).toBe(400);
    expect(teamScoped.json().error.code).toBe('PROFILE_NOT_ENABLED');
    const global = await app.inject(
      globalPost({ harnessProfiles: [PROFILE], runtime: 'claude-code' })
    );
    expect(global.statusCode).toBe(201);
    expect(mockPrisma.pluginEnablement.findMany).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('lets a team admin bind an enabled plugin on create, and refuses an unenabled one', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findFirst.mockImplementation(
      async ({ where }: { where: { key?: string; scope?: string } }) =>
        where.scope === 'GLOBAL' && where.key === 'implementer'
          ? { harnessProfiles: [], runtime: 'claude-code' }
          : null
    );
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    const create = () =>
      app.inject({
        body: { harnessProfiles: [PROFILE], key: 'implementer', modelSpec: OPUS, name: 'Team' },
        headers: AUTH,
        method: 'POST',
        url: `/api/v1/teams/${TEAM}/agent-library`,
      });
    enabledFor(mockPrisma, []);
    expect((await create()).json().error.code).toBe('PROFILE_NOT_ENABLED');
    enabledFor(mockPrisma, [`id-${PROFILE}`]);
    expect((await create()).statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.harnessProfiles).toEqual([PROFILE]);
    await app.close();
  });

  it('starts a new TEAM override on the platform-wide profiles the team enabled, noting the rest', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findFirst.mockImplementation(
      async ({ where }: { where: { key?: string; scope?: string } }) =>
        where.scope === 'GLOBAL' && where.key === 'implementer'
          ? { harnessProfiles: [PROFILE, 'other-kit'], runtime: 'claude-code' }
          : null
    );
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    mockPrisma.pluginEnablement.findMany.mockResolvedValue([{ profile: { name: PROFILE } }]);
    const res = await app.inject({
      body: { key: 'implementer', modelSpec: OPUS, name: 'Team implementer' },
      headers: AUTH,
      method: 'POST',
      url: `/api/v1/teams/${TEAM}/agent-library`,
    });
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.harnessProfiles).toEqual([PROFILE]);
    expect(res.json().profileNotes).toEqual([expect.stringContaining("'other-kit'")]);
    expect(res.json().profileCarried).toEqual([PROFILE]);
    await app.close();
  });

  it('uses an explicit empty harnessProfiles as given: no inheritance, no profileCarried', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findFirst.mockImplementation(
      async ({ where }: { where: { key?: string; scope?: string } }) =>
        where.scope === 'GLOBAL' && where.key === 'implementer'
          ? { harnessProfiles: [PROFILE], runtime: 'claude-code' }
          : null
    );
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    const res = await app.inject({
      body: { harnessProfiles: [], key: 'implementer', modelSpec: OPUS, name: 'Team implementer' },
      headers: AUTH,
      method: 'POST',
      url: `/api/v1/teams/${TEAM}/agent-library`,
    });
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.harnessProfiles).toEqual([]);
    expect(res.json().profileCarried).toBeUndefined();
    await app.close();
  });

  it.each(['ORGANIZATION', 'CHANNEL', 'WORKFLOW_TEMPLATE', 'GLOBAL'] as const)(
    'needs no team enablement for an ADMIN-written %s save',
    async (scope) => {
      const { app, mockPrisma } = await buildAdminApp();
      mockPrisma.agent.findUnique.mockResolvedValue(
        teamAgentRow({
          channelId: scope === 'CHANNEL' ? 'chan-1' : null,
          harnessProfiles: [],
          orgId: scope === 'ORGANIZATION' ? 'org-1' : null,
          runtime: 'claude-code',
          scope,
          teamId: null,
          workflowTemplateId: scope === 'WORKFLOW_TEMPLATE' ? 'tpl-1' : null,
        })
      );
      mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
      mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
      enabledFor(mockPrisma, []);
      const res = await app.inject(globalPut({ harnessProfiles: [PROFILE] }));
      expect(res.statusCode).toBe(200);
      expect(mockPrisma.pluginEnablement.findMany).not.toHaveBeenCalled();
      await app.close();
    }
  );

  describe('attaching skills projected from a plugin', () => {
    const SKILL = '44444444-4444-4444-8444-444444444444';
    const projected = (status: 'OK' | 'DISABLED') => [
      { name: 'kit:review', pluginProfile: { id: 'p1', name: 'kit', status } },
    ];
    const edit = (body: Record<string, unknown>) => teamPut(body);

    it('refuses a TEAM attach when the team has not enabled the plugin, and allows it once enabled', async () => {
      const { app, mockPrisma } = await buildTeamApp('ADMIN');
      mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow());
      mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
      mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
      mockPrisma.skill.findMany.mockResolvedValue(projected('OK'));
      mockPrisma.pluginEnablement.findMany.mockResolvedValue([]);
      const refs = { skillRefs: [{ skillId: SKILL, sortOrder: 0 }] };
      const res = await app.inject(edit(refs));
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('SKILL_PLUGIN_NOT_ENABLED');
      expect(res.json().error.message).toContain("'kit:review'");
      expect(mockPrisma.agent.create).not.toHaveBeenCalled();
      mockPrisma.pluginEnablement.findMany.mockResolvedValue([{ profileId: 'p1' }]);
      expect((await app.inject(edit(refs))).statusCode).toBe(200);
      await app.close();
    });

    it('lets removing and carrying a projected skill through; only additions are checked', async () => {
      const { app, mockPrisma } = await buildTeamApp('ADMIN');
      mockPrisma.agent.findUnique.mockResolvedValue(teamAgentRow());
      mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
      mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
      mockPrisma.skill.findMany.mockResolvedValue(projected('DISABLED'));
      expect((await app.inject(edit({ skillRefs: [] }))).statusCode).toBe(200);
      mockPrisma.agentSkillRef.findMany.mockResolvedValue([{ skillId: SKILL }]);
      expect(
        (await app.inject(edit({ skillRefs: [{ skillId: SKILL, sortOrder: 0 }] }))).statusCode
      ).toBe(200);
      await app.close();
    });

    it('needs no enablement at platform scope, but refuses a disabled plugin at every scope', async () => {
      const { app, mockPrisma } = await buildAdminApp();
      mockPrisma.agent.findUnique.mockResolvedValue(
        teamAgentRow({ scope: 'GLOBAL', teamId: null })
      );
      mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
      mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
      mockPrisma.pluginEnablement.findMany.mockResolvedValue([]);
      const refs = { skillRefs: [{ skillId: SKILL, sortOrder: 0 }] };
      mockPrisma.skill.findMany.mockResolvedValue(projected('OK'));
      expect((await app.inject(globalPut(refs))).statusCode).toBe(200);
      expect(mockPrisma.pluginEnablement.findMany).not.toHaveBeenCalled();
      mockPrisma.skill.findMany.mockResolvedValue(projected('DISABLED'));
      const res = await app.inject(globalPut(refs));
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('SKILL_PLUGIN_DISABLED');
      await app.close();
    });
  });

  it('refuses a profile listed twice', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    const res = await app.inject(
      globalPost({ harnessProfiles: [PROFILE, PROFILE], runtime: 'claude-code' })
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('PROFILE_DUPLICATE');
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses two profiles whose plugin.json names collide, naming both', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    const snapshot = (plugin: string) => {
      const manifest = { description: 'd', name: 'x', plugins: ['plugins/p'] };
      return {
        files: new Uint8Array(
          packFiles([
            { bytes: Buffer.from(JSON.stringify(manifest)), mode: '100644', path: 'profile.json' },
            {
              bytes: Buffer.from(JSON.stringify({ name: plugin })),
              mode: '100644',
              path: 'plugins/p/.claude-plugin/plugin.json',
            },
          ])
        ),
        manifest,
      };
    };
    mockPrisma.harnessProfile.findUnique.mockImplementation(
      async ({ where }: { where: { name: string } }) => ({
        id: `id-${where.name}`,
        latestVersion: 1,
        status: 'OK',
      })
    );
    mockPrisma.harnessProfileVersion.findMany.mockResolvedValue([
      { profileId: 'id-kit-a', ...snapshot('Shared') },
      { profileId: 'id-kit-b', ...snapshot('shared') },
    ]);
    const res = await app.inject(
      globalPost({ harnessProfiles: ['kit-a', 'kit-b'], runtime: 'claude-code' })
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('PROFILE_NAME_COLLISION');
    expect(res.json().error.message).toContain("'kit-a'");
    expect(res.json().error.message).toContain("'kit-b'");
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    // Distinct names bind fine.
    mockPrisma.harnessProfileVersion.findMany.mockResolvedValue([
      { profileId: 'id-kit-a', ...snapshot('one') },
      { profileId: 'id-kit-b', ...snapshot('two') },
    ]);
    const ok = await app.inject(
      globalPost({ harnessProfiles: ['kit-a', 'kit-b'], runtime: 'claude-code' })
    );
    expect(ok.statusCode).toBe(201);
    await app.close();
  });

  it('does not carry the profile into an override that is not on the harness', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findFirst.mockImplementation(
      async ({ where }: { where: { key?: string; scope?: string } }) =>
        where.scope === 'GLOBAL' && where.key === 'implementer'
          ? { harnessProfiles: [PROFILE], runtime: 'claude-code' }
          : null
    );
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    // The override's own model is one the harness cannot drive, so it starts with no runtime.
    const res = await app.inject({
      body: { key: 'implementer', modelSpec: 'openai/gpt-6.1-sol', name: 'Team implementer' },
      headers: AUTH,
      method: 'POST',
      url: `/api/v1/teams/${TEAM}/agent-library`,
    });
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data.harnessProfiles).toEqual([]);
    await app.close();
  });

  it('exposes harnessProfiles in the listing', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findMany.mockResolvedValue([
      {
        harnessProfiles: [PROFILE],
        id: 'a1',
        key: 'a',
        scope: 'GLOBAL',
        teamId: null,
        version: 1,
        workflowTemplateId: null,
      },
    ]);
    const res = await app.inject({
      headers: AUTH,
      method: 'GET',
      url: '/api/v1/platform/agent-library',
    });
    expect(res.json().data[0].harnessProfiles).toEqual([PROFILE]);
    await app.close();
  });
});

describe('agent adversary pairing', () => {
  const GLOBAL_URL = '/api/v1/platform/agent-library';

  function create(
    app: Awaited<ReturnType<typeof buildAdminApp>>['app'],
    body: Record<string, unknown>
  ) {
    return app.inject({
      body: {
        key: 'writer',
        modelSpec: 'anthropic/claude-opus-5-5',
        name: 'Writer',
        scope: 'GLOBAL',
        ...body,
      },
      headers: AUTH,
      method: 'POST',
      url: GLOBAL_URL,
    });
  }

  it('stores the key and rounds on create when the adversary is an active launchable agent', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    // maxVersion = 0, then the adversary lookup finds a row.
    mockPrisma.agent.findFirst.mockImplementation(async ({ where }: { where: { key?: string } }) =>
      where.key === 'reviewer' ? { id: 'adv' } : null
    );
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    const res = await create(app, { adversaryKey: 'reviewer', adversaryRounds: 3 });
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data).toMatchObject({
      adversaryKey: 'reviewer',
      adversaryRounds: 3,
    });
    expect(mockPrisma.agent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ isActive: true, key: 'reviewer' }),
      })
    );
    await app.close();
  });

  it('stores null for both when the pairing is left out', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    expect((await create(app, {})).statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data).toMatchObject({
      adversaryKey: null,
      adversaryRounds: null,
    });
    await app.close();
  });

  it('stores the grounding switches with a key, off by default', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockImplementation(async ({ where }: { where: { key?: string } }) =>
      where.key === 'reviewer' ? { id: 'adv' } : null
    );
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    const res = await create(app, {
      adversaryKey: 'reviewer',
      adversaryRunTests: true,
      adversaryVerify: true,
    });
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data).toMatchObject({
      adversaryRunTests: true,
      adversaryTools: false,
      adversaryVerify: true,
    });
    await app.close();
  });

  it('refuses a grounding switch without a key', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    const res = await create(app, { adversaryTools: true });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('ADVERSARY_GROUNDING_WITHOUT_KEY');
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('stores a verifier agent with verification on, and checks it names an active agent', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockImplementation(async ({ where }: { where: { key?: string } }) =>
      where.key === 'reviewer' || where.key === 'securityReviewer' ? { id: 'x' } : null
    );
    mockPrisma.agent.create.mockResolvedValue({ id: 'new-1', version: 1 });
    const res = await create(app, {
      adversaryKey: 'reviewer',
      adversaryVerifierKey: 'securityReviewer',
      adversaryVerify: true,
    });
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data).toMatchObject({
      adversaryVerifierKey: 'securityReviewer',
      adversaryVerify: true,
    });
    const missing = await create(app, {
      adversaryKey: 'reviewer',
      adversaryVerifierKey: 'nobody',
      adversaryVerify: true,
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe('ADVERSARY_NOT_FOUND');
    await app.close();
  });

  it('refuses a verifier agent without verification or without an adversary', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue({ id: 'x' });
    const noVerify = await create(app, {
      adversaryKey: 'reviewer',
      adversaryVerifierKey: 'reviewer',
    });
    expect(noVerify.statusCode).toBe(400);
    expect(noVerify.json().error.code).toBe('ADVERSARY_VERIFIER_WITHOUT_VERIFY');
    const noKey = await create(app, { adversaryVerifierKey: 'reviewer', adversaryVerify: true });
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json().error.code).toBe('ADVERSARY_VERIFIER_WITHOUT_KEY');
    const notLaunchable = await create(app, {
      adversaryKey: 'reviewer',
      adversaryVerifierKey: 'securityReview',
      adversaryVerify: true,
    });
    expect(notLaunchable.json().error.code).toBe('ADVERSARY_NOT_LAUNCHABLE');
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses rounds without a key', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    const res = await create(app, { adversaryRounds: 2 });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('ADVERSARY_ROUNDS_WITHOUT_KEY');
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses rounds outside the allowed range and keys outside the grammar', async () => {
    const { app } = await buildAdminApp();
    expect((await create(app, { adversaryKey: 'reviewer', adversaryRounds: 0 })).statusCode).toBe(
      400
    );
    expect((await create(app, { adversaryKey: 'reviewer', adversaryRounds: 6 })).statusCode).toBe(
      400
    );
    expect((await create(app, { adversaryKey: 'bad key!' })).statusCode).toBe(400);
    await app.close();
  });

  it('refuses an adversary that is not launchable', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    const res = await create(app, { adversaryKey: 'securityReview' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('ADVERSARY_NOT_LAUNCHABLE');
    await app.close();
  });

  it('refuses an adversary that names no active agent', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findFirst.mockResolvedValue(null);
    const res = await create(app, { adversaryKey: 'nobody' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('ADVERSARY_NOT_FOUND');
    expect(mockPrisma.agent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('carries the pairing onto the next version and sets it on edit', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({ adversaryKey: 'reviewer', adversaryRounds: 2, scope: 'GLOBAL', teamId: null })
    );
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
    mockPrisma.agent.findUniqueOrThrow.mockResolvedValue({
      adversaryKey: 'reviewer',
      adversaryRounds: 2,
      id: 'v2',
      modelSpec: 'anthropic/claude-opus-5-5',
      skillRefs: [],
      version: 2,
    });
    const url = `${GLOBAL_URL}/${AGENT_ID}`;
    const edit = (body: Record<string, unknown>) =>
      app.inject({ body, headers: AUTH, method: 'PUT', url });

    expect((await edit({ description: 'edited' })).statusCode).toBe(200);
    expect(mockPrisma.agent.create.mock.calls[0]?.[0].data).toMatchObject({
      adversaryKey: 'reviewer',
      adversaryRounds: 2,
    });
    const { data } = mockPrisma.configAuditLog.create.mock.calls[0]?.[0] ?? {};
    expect(data).toMatchObject({
      afterJson: { adversaryKey: 'reviewer', adversaryRounds: 2 },
      beforeJson: { adversaryKey: 'reviewer', adversaryRounds: 2 },
    });

    expect((await edit({ adversaryKey: 'planner', adversaryRounds: 4 })).statusCode).toBe(200);
    expect(mockPrisma.agent.create.mock.calls[1]?.[0].data).toMatchObject({
      adversaryKey: 'planner',
      adversaryRounds: 4,
    });

    // Clearing the key while rounds remain is refused; clearing both is allowed.
    const orphan = await edit({ adversaryKey: null });
    expect(orphan.statusCode).toBe(400);
    expect(orphan.json().error.code).toBe('ADVERSARY_ROUNDS_WITHOUT_KEY');
    expect((await edit({ adversaryKey: null, adversaryRounds: null })).statusCode).toBe(200);
    expect(mockPrisma.agent.create.mock.calls[2]?.[0].data).toMatchObject({
      adversaryKey: null,
      adversaryRounds: null,
    });
    await app.close();
  });

  it('does not re-check an adversary an edit leaves alone', async () => {
    const { app, mockPrisma } = await buildAdminApp();
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({ adversaryKey: 'gone', scope: 'GLOBAL', teamId: null })
    );
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
    const res = await app.inject({
      body: { description: 'edited' },
      headers: AUTH,
      method: 'PUT',
      url: `${GLOBAL_URL}/${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('lets a team admin restate the pairing but not change it', async () => {
    const { app, mockPrisma } = await buildTeamApp('ADMIN');
    mockPrisma.agent.findUnique.mockResolvedValue(
      teamAgentRow({ adversaryKey: 'reviewer', adversaryRounds: 2 })
    );
    mockPrisma.agent.findFirst.mockResolvedValue({ isActive: true, version: 1 });
    mockPrisma.agent.create.mockResolvedValue({ id: 'v2', version: 2 });
    const url = `/api/v1/teams/${TEAM}/agent-library/${AGENT_ID}`;
    const edit = (body: Record<string, unknown>) =>
      app.inject({ body, headers: AUTH, method: 'PUT', url });
    expect((await edit({ adversaryKey: 'reviewer', adversaryRounds: 2 })).statusCode).toBe(200);
    expect((await edit({ adversaryRounds: 3 })).statusCode).toBe(403);
    expect((await edit({ adversaryVerifierKey: 'reviewer' })).statusCode).toBe(403);
    const created = await app.inject({
      body: {
        adversaryKey: 'reviewer',
        key: 'x',
        modelSpec: 'anthropic/claude-opus-5-5',
        name: 'X',
      },
      headers: AUTH,
      method: 'POST',
      url: `/api/v1/teams/${TEAM}/agent-library`,
    });
    expect(created.statusCode).toBe(403);
    await app.close();
  });
});
