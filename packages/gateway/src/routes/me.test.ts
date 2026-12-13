import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The settings registry and the revocation are exercised against real stores elsewhere
// (lib/mcpGrants.pg.test.ts); here the routes' own behaviour is what matters.
const mcpMocks = vi.hoisted(() => ({
  listMcpGrants: vi.fn(),
  resolveSetting: vi.fn(),
  resolveSettings: vi.fn(),
  revokeMcpGrants: vi.fn(),
}));
vi.mock('@auto-swe/shared/config', () => ({
  resolveSetting: mcpMocks.resolveSetting,
  resolveSettings: mcpMocks.resolveSettings,
}));
vi.mock('../lib/mcpGrants.js', () => ({
  listMcpGrants: mcpMocks.listMcpGrants,
  revokeMcpGrants: mcpMocks.revokeMcpGrants,
}));

import { meRoutes } from './me.js';

const patScopes: { value: string[] } = { value: [] };

async function buildApp() {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const mockPrisma = {
    // A platform administrator's personal access token; `patScopes.value` is what it carries.
    apiToken: {
      findUnique: vi.fn(async () => ({
        expiresAt: null,
        id: 'tok-1',
        revokedAt: null,
        scopes: patScopes.value,
        servicePrincipal: null,
        user: { id: 'user-1', isActive: true, role: 'ADMIN' },
      })),
      update: vi.fn(async () => ({})),
    },
    configPermission: { findMany: vi.fn(async () => []) },
    organizationMembership: { findMany: vi.fn(async () => []) },
    team: { findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null) },
    teamMembership: { findMany: vi.fn(async () => []) },
    user: {
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
    },
  };

  const mockAuth = {
    hashToken: (t: string) => `hash:${t}`,
    verifyAccessToken: () => ({
      exp: 9999999999,
      iat: 0,
      role: 'ENGINEER' as const,
      sub: 'user-1',
    }),
  };

  app.decorate('prisma', mockPrisma as unknown as never);
  app.decorate('auth', mockAuth as unknown as never);

  await app.register(meRoutes, { prefix: '/api/v1/me' });
  await app.ready();

  return { app, mockPrisma };
}

const AUTH_HEADER = { authorization: 'Bearer fake-jwt' };

describe('meRoutes', () => {
  let ctx: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    ctx = await buildApp();
  });
  afterAll(() => ctx.app.close());
  beforeEach(() => {
    ctx.mockPrisma.user.findUniqueOrThrow.mockClear();
    ctx.mockPrisma.user.update.mockClear();
  });

  describe('GET /api/v1/me/permissions with an administrator’s access token', () => {
    const permissions = async (scopes: string[]) => {
      patScopes.value = scopes;
      const res = await ctx.app.inject({
        headers: { authorization: 'Bearer ats_admin' },
        method: 'GET',
        url: '/api/v1/me/permissions',
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as { platformRole: string; platformCapabilities: string[] };
    };

    it('reports the standing a scoped token acts with: no platform administration', async () => {
      const body = await permissions(['read']);
      expect(body.platformRole).toBe('USER');
      expect(body.platformCapabilities).toEqual([]);
    });

    it('reports platform administration for an unscoped token', async () => {
      const body = await permissions([]);
      expect(body.platformRole).toBe('ADMIN');
      expect(body.platformCapabilities.length).toBeGreaterThan(0);
    });
  });

  describe('GET /api/v1/me/preferences', () => {
    it('returns the user preferences', async () => {
      ctx.mockPrisma.user.findUniqueOrThrow.mockResolvedValueOnce({
        preferences: { runDetailLayout: 'A' },
      });

      const res = await ctx.app.inject({
        headers: AUTH_HEADER,
        method: 'GET',
        url: '/api/v1/me/preferences',
      });

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.payload)).toEqual({
        preferences: { runDetailLayout: 'A' },
      });
    });

    it('returns 401 without auth', async () => {
      const res = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/me/preferences',
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('PATCH /api/v1/me/preferences', () => {
    it('merges the new value and returns updated preferences', async () => {
      // Existing preferences has an extra key that should survive the patch
      ctx.mockPrisma.user.findUniqueOrThrow.mockResolvedValueOnce({
        preferences: { otherKey: 'keep-me', runDetailLayout: 'A' },
      });
      ctx.mockPrisma.user.update.mockResolvedValueOnce({
        preferences: { otherKey: 'keep-me', runDetailLayout: 'B' },
      });

      const res = await ctx.app.inject({
        headers: AUTH_HEADER,
        method: 'PATCH',
        payload: { runDetailLayout: 'B' },
        url: '/api/v1/me/preferences',
      });

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.payload)).toEqual({
        preferences: { otherKey: 'keep-me', runDetailLayout: 'B' },
      });
      expect(ctx.mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          // otherKey must be preserved from the existing preferences
          data: { preferences: { otherKey: 'keep-me', runDetailLayout: 'B' } },
        })
      );
    });

    it('persists lastTeamSlug and a de-duplicated pinnedTeamSlugs', async () => {
      ctx.mockPrisma.user.findUniqueOrThrow.mockResolvedValueOnce({ preferences: {} });
      ctx.mockPrisma.user.update.mockResolvedValueOnce({ preferences: {} });
      const res = await ctx.app.inject({
        headers: AUTH_HEADER,
        method: 'PATCH',
        payload: {
          lastTeamSlug: 'payments',
          pinnedTeamSlugs: ['payments', 'platform', 'payments'],
        },
        url: '/api/v1/me/preferences',
      });
      expect(res.statusCode).toBe(200);
      expect(ctx.mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            preferences: { lastTeamSlug: 'payments', pinnedTeamSlugs: ['payments', 'platform'] },
          },
        })
      );
    });

    it('keeps an existing runDetailLayout when only team slugs are patched', async () => {
      ctx.mockPrisma.user.findUniqueOrThrow.mockResolvedValueOnce({
        preferences: { runDetailLayout: 'C' },
      });
      ctx.mockPrisma.user.update.mockResolvedValueOnce({ preferences: {} });
      const res = await ctx.app.inject({
        headers: AUTH_HEADER,
        method: 'PATCH',
        payload: { lastTeamSlug: 'payments', pinnedTeamSlugs: ['payments'] },
        url: '/api/v1/me/preferences',
      });
      expect(res.statusCode).toBe(200);
      expect(ctx.mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            preferences: {
              lastTeamSlug: 'payments',
              pinnedTeamSlugs: ['payments'],
              runDetailLayout: 'C',
            },
          },
        })
      );
    });

    it('accepts a null lastTeamSlug to clear it', async () => {
      ctx.mockPrisma.user.findUniqueOrThrow.mockResolvedValueOnce({ preferences: {} });
      ctx.mockPrisma.user.update.mockResolvedValueOnce({ preferences: {} });
      const res = await ctx.app.inject({
        headers: AUTH_HEADER,
        method: 'PATCH',
        payload: { lastTeamSlug: null },
        url: '/api/v1/me/preferences',
      });
      expect(res.statusCode).toBe(200);
    });

    it.each([
      { lastTeamSlug: 'Not A Slug' },
      { pinnedTeamSlugs: ['UPPER'] },
      { pinnedTeamSlugs: Array.from({ length: 21 }, (_, i) => `team-${i}`) },
    ])('rejects an invalid team preference %#', async (payload) => {
      const res = await ctx.app.inject({
        headers: AUTH_HEADER,
        method: 'PATCH',
        payload,
        url: '/api/v1/me/preferences',
      });
      expect(res.statusCode).toBe(400);
      expect(ctx.mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('strips unknown keys from the request body', async () => {
      ctx.mockPrisma.user.findUniqueOrThrow.mockResolvedValueOnce({
        preferences: {},
      });
      ctx.mockPrisma.user.update.mockResolvedValueOnce({ preferences: {} });

      const res = await ctx.app.inject({
        headers: AUTH_HEADER,
        method: 'PATCH',
        // `unknownKey` is not in the Zod schema and should be stripped
        payload: { runDetailLayout: 'A', unknownKey: 'evil' },
        url: '/api/v1/me/preferences',
      });

      expect(res.statusCode).toBe(200);
      // The update was called with only the whitelisted key
      expect(ctx.mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { preferences: { runDetailLayout: 'A' } },
        })
      );
    });

    it('returns 401 without auth', async () => {
      const res = await ctx.app.inject({
        method: 'PATCH',
        payload: { runDetailLayout: 'B' },
        url: '/api/v1/me/preferences',
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('MCP grants', () => {
    beforeEach(() => {
      mcpMocks.listMcpGrants.mockReset();
      mcpMocks.revokeMcpGrants.mockReset();
      mcpMocks.resolveSettings
        .mockReset()
        .mockResolvedValue({ 'mcp.enabled': false, 'mcp.writeToolsEnabled': false });
    });

    it('lists only the caller’s grants and reports the operator switches', async () => {
      mcpMocks.listMcpGrants.mockResolvedValueOnce([
        {
          clientId: 'c1',
          clientName: 'Claude Code',
          grantedAt: new Date('2026-01-02T00:00:00Z'),
          redirectUris: ['http://127.0.0.1:33333/cb'],
          scopes: ['mcp:read'],
        },
      ]);

      const res = await ctx.app.inject({
        headers: AUTH_HEADER,
        method: 'GET',
        url: '/api/v1/me/mcp-grants',
      });

      expect(res.statusCode).toBe(200);
      expect(mcpMocks.listMcpGrants).toHaveBeenCalledWith(ctx.mockPrisma, 'user-1');
      expect(JSON.parse(res.payload)).toEqual({
        data: [
          {
            clientId: 'c1',
            clientName: 'Claude Code',
            grantedAt: '2026-01-02T00:00:00.000Z',
            redirectUris: ['http://127.0.0.1:33333/cb'],
            scopes: ['mcp:read'],
          },
        ],
        mcp: { enabled: false, writeToolsEnabled: false },
      });
    });

    it('revokes a grant as the caller, whatever the client id, and answers 204', async () => {
      mcpMocks.revokeMcpGrants.mockResolvedValueOnce(true);

      const res = await ctx.app.inject({
        headers: AUTH_HEADER,
        method: 'DELETE',
        url: '/api/v1/me/mcp-grants/client-abc',
      });

      expect(res.statusCode).toBe(204);
      // The user id comes from the credential; a path cannot name another user's grant.
      expect(mcpMocks.revokeMcpGrants).toHaveBeenCalledWith(ctx.mockPrisma, {
        actorId: 'user-1',
        clientId: 'client-abc',
        userId: 'user-1',
      });
    });

    it('answers 404 when the caller holds no such grant', async () => {
      mcpMocks.revokeMcpGrants.mockResolvedValueOnce(false);
      const res = await ctx.app.inject({
        headers: AUTH_HEADER,
        method: 'DELETE',
        url: '/api/v1/me/mcp-grants/someone-elses',
      });
      expect(res.statusCode).toBe(404);
    });

    it('requires authentication on both routes', async () => {
      const list = await ctx.app.inject({ method: 'GET', url: '/api/v1/me/mcp-grants' });
      const del = await ctx.app.inject({ method: 'DELETE', url: '/api/v1/me/mcp-grants/c1' });
      expect(list.statusCode).toBe(401);
      expect(del.statusCode).toBe(401);
      expect(mcpMocks.revokeMcpGrants).not.toHaveBeenCalled();
    });
  });
  describe('GET /api/v1/me/permissions', () => {
    it("answers the caller's own standing, empty for a person with no memberships", async () => {
      const res = await ctx.app.inject({
        headers: AUTH_HEADER,
        method: 'GET',
        url: '/api/v1/me/permissions',
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        canWriteAnySetting: false,
        organizations: [],
        platformCapabilities: expect.any(Array),
        platformRole: 'ENGINEER',
        teams: [],
      });
    });

    it('answers 403 for a team the caller has no standing on, existing or not', async () => {
      const res = await ctx.app.inject({
        headers: AUTH_HEADER,
        method: 'GET',
        url: '/api/v1/me/permissions?teamId=00000000-0000-4000-8000-0000000000aa',
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    });

    it('requires authentication', async () => {
      const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/me/permissions' });
      expect(res.statusCode).toBe(401);
    });
  });
});
