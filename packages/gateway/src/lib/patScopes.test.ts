import { CATALOG, type CapabilityKey } from '@auto-swe/shared/permissions';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { beforeAll, describe, expect, it } from 'vitest';
import { RBAC_OPTIONS, type RBACOptions } from '../plugins/auth.js';
import { registerApiRoutes } from '../routes/register.js';
import { assistantAccess, policyKey } from './assistantPolicy.js';
import { admitScopedPat, READ_SCOPE_MEMBER_ROUTES, readScopeAdmits } from './patScopes.js';

describe('admitScopedPat', () => {
  const runRead = {
    method: 'GET',
    serviceScopes: ['runs:read'] as const,
    url: '/api/v1/workflow-runs/:id',
  };

  it('admits a GET the route opts in to either through its service scope or read', () => {
    expect(admitScopedPat(['runs:read'], runRead)).toEqual({ ok: true });
    expect(admitScopedPat(['read'], runRead)).toEqual({ ok: true });
  });

  it('names every scope that would admit the call when none is held', () => {
    expect(admitScopedPat(['runs:cancel'], runRead)).toEqual({
      acceptedScopes: ['runs:read', 'read'],
      code: 'INSUFFICIENT_SCOPE',
      message: 'This call needs the runs:read or read scope, which this token does not carry',
      ok: false,
    });
  });

  it('needs every scope a route declares, as for a service token', () => {
    const route = { method: 'POST', serviceScopes: ['runs:launch', 'runs:read'], url: '/x' };
    expect(admitScopedPat(['runs:launch'], route)).toMatchObject({
      acceptedScopes: ['runs:launch and runs:read'],
      ok: false,
    });
    expect(admitScopedPat(['runs:read', 'runs:launch'], route)).toEqual({ ok: true });
  });

  it('read never admits a write, even one the assistant treats as a read', () => {
    expect(
      admitScopedPat(['read'], { method: 'POST', url: '/api/v1/workflow-templates/validate' })
    ).toMatchObject({ code: 'SCOPED_TOKEN_NOT_ALLOWED', ok: false });
  });

  it('refuses a route with no registered pattern', () => {
    expect(admitScopedPat(['read'], { method: 'GET', url: undefined })).toMatchObject({
      ok: false,
    });
  });
});

describe('the read scope and administrator routes', () => {
  it("refuses a GET gated by a platform capability, naming the read scope's reach", () => {
    const verdict = admitScopedPat(['read'], {
      gate: { capability: 'platform.audit.read' },
      method: 'GET',
      url: '/api/v1/platform/audit-log',
    });
    expect(verdict).toMatchObject({ acceptedScopes: [], code: 'SCOPED_TOKEN_NOT_ALLOWED' });
    expect(verdict.ok || verdict.message).toContain('regular member');
  });

  it('admits a GET gated by a team or organization capability', () => {
    expect(
      readScopeAdmits('GET', '/api/v1/teams/:id/security-events', {
        capability: 'team.security-events.read',
      })
    ).toBe(true);
    expect(
      readScopeAdmits('GET', '/api/v1/platform/organizations/:orgId', { capability: 'org.read' })
    ).toBe(true);
  });

  it('admits a handler-checked GET only when it checks a capability below platform scope', () => {
    expect(
      readScopeAdmits('GET', '/api/v1/platform/usage', {
        handlerChecked: ['team.usage.read', 'platform.reports.read-all'],
      })
    ).toBe(true);
    expect(
      readScopeAdmits('GET', '/api/v1/platform/usage', {
        handlerChecked: ['platform.reports.read-all'],
      })
    ).toBe(false);
  });

  it('refuses a GET with no capability that the reviewed list does not name', () => {
    // A read the assistant may make, but no capability says whose it is: closed until reviewed.
    expect(READ_SCOPE_MEMBER_ROUTES.has('GET /api/v1/lessons/stats')).toBe(false);
    expect(readScopeAdmits('GET', '/api/v1/lessons/stats')).toBe(false);
    expect(readScopeAdmits('GET', '/api/v1/campaigns')).toBe(true);
  });
});

/** The registered routes, with the `requireAuth` options of each. */
interface WalkedRoute {
  gates: RBACOptions[];
  key: string;
  method: string;
  url: string;
}

let walked: WalkedRoute[] = [];

beforeAll(async () => {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  for (const name of ['prisma', 'temporal', 'auth', 'mcpBridge']) {
    app.decorate(name, {} as never);
  }
  const seen: WalkedRoute[] = [];
  app.addHook('onRoute', (route) => {
    const hooks = [route.onRequest, route.preValidation, route.preHandler].flatMap((phase) =>
      Array.isArray(phase) ? phase : phase ? [phase] : []
    );
    const gates = hooks.flatMap((hook) => {
      const options = (hook as { [RBAC_OPTIONS]?: RBACOptions })[RBAC_OPTIONS];
      return options ? [options] : [];
    });
    for (const method of [route.method].flat().filter((m) => m === 'GET')) {
      seen.push({ gates, key: policyKey(method, route.url), method, url: route.url });
    }
  });
  await registerApiRoutes(app);
  await app.ready();
  await app.close();
  walked = seen;
}, 60_000);

/** Whether `read` admits the route: every `requireAuth` hook on it runs the admission. */
const admitted = (r: WalkedRoute) =>
  r.gates.length > 0 && r.gates.every((gate) => readScopeAdmits(r.method, r.url, gate));

const named = (gate: RBACOptions): CapabilityKey[] => [
  ...(gate.capability ? [gate.capability] : []),
  ...(gate.handlerChecked ?? []),
];

const isPlatform = (key: CapabilityKey) => CATALOG[key].scope === 'platform';

describe('the read scope against the registered routes', () => {
  it('walks a realistic route table, and admits a realistic share of it', () => {
    expect(walked.length).toBeGreaterThan(150);
    expect(walked.filter(admitted).length).toBeGreaterThan(80);
  });

  it('admits no route whose own check is a platform capability', () => {
    const exposed = walked
      .filter(admitted)
      .filter((r) => r.gates.some((gate) => gate.capability && isPlatform(gate.capability)))
      .map((r) => r.key);
    expect(exposed).toEqual([]);
  });

  it('admits no handler-checked route that checks only platform capabilities', () => {
    const exposed = walked
      .filter(admitted)
      .filter((r) =>
        r.gates.some((gate) => gate.handlerChecked?.length && gate.handlerChecked.every(isPlatform))
      )
      .map((r) => r.key);
    expect(exposed).toEqual([]);
  });

  it('refuses every assistant-readable GET gated by a platform capability', () => {
    const gatedByPlatform = walked.filter(
      (r) =>
        assistantAccess('GET', r.url) === 'read' &&
        r.gates.some((gate) => named(gate).length > 0 && named(gate).every(isPlatform))
    );
    // The administrator reads the scope must never reach, among them.
    expect(gatedByPlatform.map((r) => r.key)).toEqual(
      expect.arrayContaining([
        'GET /api/v1/platform/audit-log',
        'GET /api/v1/platform/audit-log/export',
        'GET /api/v1/platform/security-events',
        'GET /api/v1/users',
        'GET /api/v1/platform/organizations/budget-alerts',
      ])
    );
    expect(gatedByPlatform.filter(admitted).map((r) => r.key)).toEqual([]);
  });

  it('lists only registered GETs the assistant may read that declare no capability', () => {
    const byKey = new Map(walked.map((r) => [r.key, r]));
    const wrong = [...READ_SCOPE_MEMBER_ROUTES].filter((key) => {
      const route = byKey.get(key);
      return (
        !route ||
        assistantAccess('GET', route.url) !== 'read' ||
        route.gates.length === 0 ||
        route.gates.some((gate) => named(gate).length > 0)
      );
    });
    expect(wrong, 'a stale or unnecessary READ_SCOPE_MEMBER_ROUTES entry').toEqual([]);
  });

  it('admits a route with no capability only when the reviewed list names it', () => {
    const unlisted = walked
      .filter(admitted)
      .filter((r) => r.gates.every((gate) => named(gate).length === 0))
      .filter((r) => !READ_SCOPE_MEMBER_ROUTES.has(r.key))
      .map((r) => r.key);
    expect(unlisted).toEqual([]);
  });
});
