import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { heldScope } from '../lib/authz.js';
import { MCP_BRIDGE_HEADER, mcpBridgePlugin } from '../lib/mcp/bridge.js';
import { createMcpTokenVerifier, type McpGrant } from '../lib/mcpTokenVerifier.js';
import {
  fakeVerifierDeps,
  makeSigningKey,
  mintToken,
  TEST_RESOURCE,
  TEST_USER,
  type TestKey,
} from '../test/mcpTokens.js';
import authPlugin, { requireAuth } from './auth.js';

// The gate is read from the settings registry, which needs a database this test does not have.
vi.mock('@auto-swe/shared/lib/repoAccessGate', () => ({
  resolveRepoAccessGateOrLastKnown: async () => ({ mode: 'off', staleAfterHours: 0 }),
}));

/**
 * The bridge's forgery tests: the real `requireAuth` and the real `authPlugin`, the real MCP
 * verifier over a test key set, probe routes that declare (or do not declare) `mcpScope`, and no
 * Authorization overwrite (`makeAuthedApp`'s default would hide every one of these cases).
 *
 * The secret exists only inside the bridge. The tests learn it the way a leak would: by watching
 * a real bridged call arrive, then replaying it by hand with the one thing changed.
 */
describe('requireAuth and the MCP bridge', () => {
  let key: TestKey;
  // The admin routes are exercised with an admin token, so the user consents to admin here.
  const state: NonNullable<Parameters<typeof fakeVerifierDeps>[1]> = { admin: true };
  let defaultGrant: McpGrant | null | undefined;

  async function build() {
    const deps = fakeVerifierDeps([key], state);
    defaultGrant = state.grant;
    const app = Fastify();
    app.decorate('prisma', {
      apiToken: { findUnique: async () => null, update: async () => ({}) },
      organizationMembership: { findMany: async () => [] },
      team: { findMany: async () => [] },
      // The token user is a member of one team, whatever their platform role.
      teamMembership: {
        findMany: async () => [{ role: 'MEMBER', team: { id: 'own-team', isActive: true } }],
      },
      // The same person through a session or API token, as the verifier sees them.
      user: {
        findUnique: async () => ({
          isActive: true,
          role: state.user?.role ?? 'USER',
          slackId: null,
        }),
      },
    } as never);
    await app.register(authPlugin);
    await app.register(mcpBridgePlugin, { verifier: createMcpTokenVerifier(deps) });

    // What the secret was, as a leak would reveal it: the header of a request the bridge made.
    const leak: { secret?: string } = {};
    app.addHook('onRequest', async (request) => {
      const header = request.headers[MCP_BRIDGE_HEADER];
      if (typeof header === 'string' && app.mcpBridge?.accepts(header)) {
        leak.secret = header;
      }
    });

    const probe = (request: {
      user?: { sub: string; role: string };
      mcpBridge?: unknown;
      authMethod?: string;
      platformAdminWithheld?: true;
    }) => ({
      authMethod: request.authMethod,
      bridge: request.mcpBridge,
      role: request.user?.role,
      sub: request.user?.sub,
      withheld: request.platformAdminWithheld ?? false,
    });
    app.get(
      '/probe/read',
      { config: { mcpScope: 'read' }, onRequest: requireAuth() },
      async (request) => probe(request)
    );
    app.post(
      '/probe/write',
      { config: { mcpScope: 'write' }, onRequest: requireAuth() },
      async (request) => probe(request)
    );
    app.get(
      '/probe/admin',
      { config: { mcpScope: 'admin' }, onRequest: requireAuth() },
      async (request) => probe(request)
    );
    app.get(
      '/probe/lead-only',
      {
        config: { mcpScope: 'read' },
        onRequest: requireAuth({ capability: 'platform.users.manage' }),
      },
      async (request) => probe(request)
    );
    // The teams a list would be filtered by: every team for a platform ADMIN, else their own.
    app.get(
      '/probe/teams',
      { config: { mcpScope: 'read' }, onRequest: requireAuth({ handlerChecked: ['team.read'] }) },
      async (request) => heldScope(request, 'team.read')
    );
    // A route that never opted in: the REST surface as it is today.
    app.get('/probe/undeclared', { onRequest: requireAuth() }, async (request) => probe(request));
    app.post('/api/v1/work-requests', { onRequest: requireAuth() }, async (request) =>
      probe(request)
    );
    await app.ready();
    return { app, leak };
  }

  let app: FastifyInstance;
  let leak: { secret?: string };
  let readToken: string;
  let writeToken: string;
  let adminToken: string;

  beforeAll(async () => {
    key = await makeSigningKey('bridge-key');
    readToken = await mintToken({ key });
    writeToken = await mintToken({ claims: { scope: 'mcp:read mcp:write' }, key });
    adminToken = await mintToken({ claims: { scope: 'mcp:read mcp:admin' }, key });
    ({ app, leak } = await build());
    // Observe one genuine bridged call, so the secret can be replayed.
    const res = await app.mcpBridge?.get(
      app,
      { clientIp: '203.0.113.9', scopes: ['mcp:read'], token: readToken, userId: TEST_USER },
      '/probe/read'
    );
    expect(res?.status).toBe(200);
    expect(leak.secret).toMatch(/^[0-9a-f]{64}$/);
  });

  beforeEach(() => {
    state.user = { isActive: true, role: 'USER' };
    state.writeToolsEnabled = true;
    state.grant = defaultGrant;
  });

  afterAll(async () => {
    await app.close();
  });

  const secret = () => leak.secret as string;
  const call = (method: 'GET' | 'POST', url: string, headers: Record<string, string | string[]>) =>
    app.inject({ headers, method, url });
  const bridged = (
    url: string,
    token: string,
    bridge: string | string[] | null = secret(),
    method: 'GET' | 'POST' = 'GET'
  ) =>
    call(method, url, {
      authorization: `Bearer ${token}`,
      ...(bridge === null ? {} : { [MCP_BRIDGE_HEADER]: bridge }),
    });

  it('serves a bridged call as the token user, with the current role and the grant', async () => {
    const res = await app.mcpBridge?.get(
      app,
      { clientIp: '203.0.113.9', scopes: ['mcp:read'], token: readToken, userId: TEST_USER },
      '/probe/read'
    );
    expect(res?.body).toEqual({
      authMethod: 'mcp',
      bridge: { clientId: 'client-abc', consentId: 'consent-1', scopes: ['mcp:read'] },
      role: 'USER',
      sub: TEST_USER,
      withheld: true,
    });
  });

  // 1
  it('refuses a valid MCP token sent straight to a REST route', async () => {
    const res = await bridged('/api/v1/work-requests', readToken, null, 'POST');
    expect(res.statusCode).toBe(401);
    const read = await bridged('/probe/read', readToken, null);
    expect(read.statusCode).toBe(401);
  });

  // 2
  it.each([
    ['empty', () => ''],
    ['random 64 hex', () => 'a'.repeat(64)],
    ['truncated', () => secret().slice(0, 63)],
    ['over-long', () => `${secret()}0`],
    ['the secret twice, comma-joined', () => `${secret()}, ${secret()}`],
    ['the secret duplicated as an array', () => [secret(), secret()]],
    ['the secret in another case', () => secret().toUpperCase()],
  ])('refuses a bridge header that is %s with 403', async (_name, value) => {
    const res = await bridged('/probe/read', readToken, value());
    expect(res.statusCode).toBe(403);
  });

  it('never falls through to another credential when the bridge header is wrong', async () => {
    // A valid API JWT, a valid PAT shape and the right route: the header's presence decides.
    const apiJwt = app.auth.signAccessToken({ role: 'ADMIN', sub: TEST_USER });
    for (const bearer of [apiJwt, 'ats_0123456789abcdef0123456789abcdef', readToken]) {
      const res = await bridged('/probe/read', bearer, 'wrong');
      expect(res.statusCode).toBe(403);
    }
  });

  // 3
  it('refuses the right secret on a route that declares no mcpScope', async () => {
    expect((await bridged('/probe/undeclared', readToken)).statusCode).toBe(403);
    expect((await bridged('/api/v1/work-requests', writeToken, secret(), 'POST')).statusCode).toBe(
      403
    );
  });

  // 5
  it('refuses the right secret with a credential that is not an MCP access token', async () => {
    const apiJwt = app.auth.signAccessToken({ role: 'ADMIN', sub: TEST_USER });
    const wrongType = await mintToken({ key, typ: 'JWT' });
    const wrongAudience = await mintToken({ claims: { aud: 'http://elsewhere/api' }, key });
    for (const token of [
      'ats_0123456789abcdef0123456789abcdef',
      apiJwt,
      wrongType,
      wrongAudience,
      'not-a-token',
    ]) {
      expect((await bridged('/probe/read', token)).statusCode, token).toBe(401);
    }
    // No bearer at all, and a session cookie in its place.
    const cookie = await call('GET', '/probe/read', {
      [MCP_BRIDGE_HEADER]: secret(),
      cookie: 'better-auth.session_token=anything.signature',
    });
    expect(cookie.statusCode).toBe(401);
    // A bearer that is not exactly `Bearer <token>`.
    const spaced = await call('GET', '/probe/read', {
      authorization: `Bearer ${readToken} extra`,
      [MCP_BRIDGE_HEADER]: secret(),
    });
    expect(spaced.statusCode).toBe(401);
  });

  // 7
  it('draws a different secret for every app instance', async () => {
    const other = await build();
    await other.app.mcpBridge?.get(
      other.app,
      { clientIp: '203.0.113.9', scopes: ['mcp:read'], token: readToken, userId: TEST_USER },
      '/probe/read'
    );
    expect(other.leak.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(other.leak.secret).not.toBe(secret());
    // And one instance's secret opens nothing on the other.
    const res = await other.app.inject({
      headers: { authorization: `Bearer ${readToken}`, [MCP_BRIDGE_HEADER]: secret() },
      method: 'GET',
      url: '/probe/read',
    });
    expect(res.statusCode).toBe(403);
    await other.app.close();
  });

  // 8
  describe('scopes', () => {
    it('lets a read token read and refuses it on a write route', async () => {
      expect((await bridged('/probe/read', readToken)).statusCode).toBe(200);
      const res = await bridged('/probe/write', readToken, secret(), 'POST');
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('INSUFFICIENT_SCOPE');
    });

    it('lets a write token write, and read, only while writes are enabled', async () => {
      expect((await bridged('/probe/write', writeToken, secret(), 'POST')).statusCode).toBe(200);
      expect((await bridged('/probe/read', writeToken)).statusCode).toBe(200);
      state.writeToolsEnabled = false;
      expect((await bridged('/probe/write', writeToken, secret(), 'POST')).statusCode).toBe(403);
      // Read survives: the token's read scope and the consent both stand.
      expect((await bridged('/probe/read', writeToken)).statusCode).toBe(200);
    });

    it('refuses a read or write token on an admin route with 403 INSUFFICIENT_SCOPE', async () => {
      for (const token of [readToken, writeToken]) {
        const res = await bridged('/probe/admin', token);
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe('INSUFFICIENT_SCOPE');
        expect(res.json().error.message).toContain('mcp:admin');
      }
    });

    it('lets an admin token read on read and admin routes, and refuses it on a write route', async () => {
      expect((await bridged('/probe/admin', adminToken)).statusCode).toBe(200);
      expect((await bridged('/probe/read', adminToken)).statusCode).toBe(200);
      const res = await bridged('/probe/write', adminToken, secret(), 'POST');
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('INSUFFICIENT_SCOPE');
    });

    it('refuses an admin token whose user consented to read only', async () => {
      state.grant = {
        clientActive: true,
        consentId: 'consent-1',
        consentScopes: ['mcp:read'],
        consentUpdatedAt: new Date(Date.now() - 60_000),
      };
      expect((await bridged('/probe/admin', adminToken)).statusCode).toBe(403);
    });

    it('narrows the token to what the user consented to', async () => {
      state.grant = {
        clientActive: true,
        consentId: 'consent-1',
        consentScopes: ['mcp:read'],
        consentUpdatedAt: new Date(Date.now() - 60_000),
      };
      expect((await bridged('/probe/write', writeToken, secret(), 'POST')).statusCode).toBe(403);
    });
  });

  it('keeps the route capability check: a bridged USER lacks platform.users.manage', async () => {
    expect((await bridged('/probe/lead-only', readToken)).statusCode).toBe(403);
  });

  it('uses the user as they are now: a deactivated user is refused, a demoted one is demoted', async () => {
    state.user = { isActive: false, role: 'USER' };
    expect((await bridged('/probe/read', readToken)).statusCode).toBe(401);
    state.user = { isActive: true, role: 'ADMIN' };
    // Promoted since the token was issued: read at call time, and on the admin tier it is ADMIN.
    expect((await bridged('/probe/admin', adminToken)).json().role).toBe('ADMIN');
  });

  // The rule a scoped personal access token follows: a leaked token of an administrator must not
  // read every team. Only the admin tier, behind its own `mcp:admin` consent, keeps the standing.
  describe('platform-admin standing', () => {
    const asCaller = (token: string, scopes: string[], path: string) =>
      app.mcpBridge?.get(app, { clientIp: '203.0.113.9', scopes, token, userId: TEST_USER }, path);
    const asAdminSession = (path: string) =>
      call('GET', path, {
        authorization: `Bearer ${app.auth.signAccessToken({ role: 'ADMIN', sub: TEST_USER })}`,
      });

    it('never lets an ADMIN read or write token call a platform-admin route through a tool', async () => {
      state.user = { isActive: true, role: 'ADMIN' };
      // The same person signed in passes the route's platform capability check.
      expect((await asAdminSession('/probe/lead-only')).statusCode).toBe(200);
      for (const token of [readToken, writeToken, adminToken]) {
        const res = await asCaller(token, ['mcp:read'], '/probe/lead-only');
        expect(res?.status).toBe(403);
      }
    });

    it('gives an ADMIN read or write token only the teams its user belongs to', async () => {
      state.user = { isActive: true, role: 'ADMIN' };
      expect((await asAdminSession('/probe/teams')).json()).toMatchObject({ all: true });
      for (const token of [readToken, writeToken, adminToken]) {
        const res = await asCaller(token, ['mcp:read'], '/probe/teams');
        expect(res?.status).toBe(200);
        expect(res?.body).toEqual({ all: false, orgIds: [], teamIds: ['own-team'] });
      }
      expect((await bridged('/probe/read', readToken)).json().role).toBe('USER');
      expect((await bridged('/probe/write', writeToken, secret(), 'POST')).json().role).toBe(
        'USER'
      );
    });

    it('keeps an ADMIN on the admin tier, which only an mcp:admin token reaches', async () => {
      state.user = { isActive: true, role: 'ADMIN' };
      const res = await bridged('/probe/admin', adminToken);
      expect(res.statusCode).toBe(200);
      expect(res.json().role).toBe('ADMIN');
      expect(res.json().withheld).toBe(false);
    });

    // What a launch that outlives the request (an orchestration) records, so its later calls
    // never act with more than this request had.
    it('marks the request as acting without platform-admin standing outside the admin tier', async () => {
      state.user = { isActive: true, role: 'ADMIN' };
      expect((await bridged('/probe/read', readToken)).json().withheld).toBe(true);
      expect((await bridged('/probe/write', writeToken, secret(), 'POST')).json().withheld).toBe(
        true
      );
      // The same person signed in acts with their full standing.
      expect((await asAdminSession('/probe/read')).json()).toMatchObject({
        role: 'ADMIN',
        withheld: false,
      });
    });

    it('leaves a non-admin as they were', async () => {
      const res = await asCaller(readToken, ['mcp:read'], '/probe/teams');
      expect(res?.body).toEqual({ all: false, orgIds: [], teamIds: ['own-team'] });
      expect((await bridged('/probe/read', readToken)).json().role).toBe('USER');
      expect((await bridged('/probe/admin', adminToken)).json().role).toBe('USER');
      expect((await asCaller(readToken, ['mcp:read'], '/probe/lead-only'))?.status).toBe(403);
    });
  });

  it('refuses a token whose consent was revoked, with the secret in hand', async () => {
    state.grant = null;
    expect((await bridged('/probe/read', readToken)).statusCode).toBe(401);
  });

  it('answers a verifier outage as a server error, not a refusal', async () => {
    const deps = fakeVerifierDeps([key]);
    deps.loadGrant = async () => {
      throw new Error('database down');
    };
    const broken = Fastify();
    broken.decorate('prisma', {} as never);
    await broken.register(authPlugin);
    await broken.register(mcpBridgePlugin, { verifier: createMcpTokenVerifier(deps) });
    broken.get(
      '/probe/read',
      { config: { mcpScope: 'read' }, onRequest: requireAuth() },
      async () => ({})
    );
    const res = await broken.mcpBridge?.get(
      broken,
      { clientIp: '203.0.113.9', scopes: ['mcp:read'], token: readToken, userId: TEST_USER },
      '/probe/read'
    );
    expect(res?.status).toBe(500);
    await broken.close();
  });

  it('is inert in an app with no bridge: the header alone opens nothing', async () => {
    const bare = Fastify();
    bare.decorate('prisma', {} as never);
    await bare.register(authPlugin);
    bare.get(
      '/probe/read',
      { config: { mcpScope: 'read' }, onRequest: requireAuth() },
      async () => ({})
    );
    const res = await bare.inject({
      headers: { authorization: `Bearer ${readToken}`, [MCP_BRIDGE_HEADER]: secret() },
      method: 'GET',
      url: '/probe/read',
    });
    expect(res.statusCode).toBe(403);
    await bare.close();
  });

  it('keeps TEST_RESOURCE honest: the audience these tokens carry is the one the verifier wants', async () => {
    const wrongAudience = await mintToken({ claims: { aud: `${TEST_RESOURCE}/x` }, key });
    expect((await bridged('/probe/read', wrongAudience)).statusCode).toBe(401);
  });
});
