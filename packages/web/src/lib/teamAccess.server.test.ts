import { beforeEach, describe, expect, it, vi } from 'vitest';

const gateway = vi.hoisted(() => ({
  routes: {} as Record<string, { status: number; body?: unknown } | 'throw'>,
}));
const nav = vi.hoisted(() => ({
  forbidden: vi.fn(() => {
    throw new Error('FORBIDDEN');
  }),
  notFound: vi.fn(() => {
    throw new Error('NOT_FOUND');
  }),
}));
const session = vi.hoisted(() => ({ status: 'ok' as 'ok' | 'unavailable' }));

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => ({ value: 'tok' }) }),
}));
vi.mock('next/navigation', () => nav);
vi.mock('react', async (orig) => ({
  ...(await orig<typeof import('react')>()),
  cache: <T>(f: T) => f,
}));
vi.mock('@/lib/env', async (orig) => ({
  ...(await orig<typeof import('@/lib/env')>()),
  apiInternalUrl: () => 'http://gw',
}));
vi.mock('@/lib/auth.server', () => ({
  requireActiveSession: async () =>
    session.status === 'ok'
      ? { status: 'ok', user: { id: 'u' } }
      : { detail: 'down', status: 'unavailable' },
}));

import { gatedTeamTabOf, requireTeamTabAccess } from './teamAccess.server';

const team = { id: 't1', name: 'Payments', orgId: 'o1', slug: 'payments' };

beforeEach(() => {
  nav.forbidden.mockClear();
  nav.notFound.mockClear();
  session.status = 'ok';
  gateway.routes = {
    '/api/v1/teams': { body: { data: [team] }, status: 200 },
    '/api/v1/teams?member=true': { body: { data: [] }, status: 200 },
  };
  vi.stubGlobal('fetch', async (url: string) => {
    const route = gateway.routes[url.replace('http://gw', '')];
    if (!route || route === 'throw') {
      throw new Error('unreachable');
    }
    return { json: async () => route.body, ok: route.status < 400, status: route.status };
  });
});

const perms = (over: Record<string, unknown> = {}) => ({
  body: { organizations: [], platformCapabilities: [], teams: [], ...over },
  status: 200,
});
const memberOf = (capabilities: string[]) => ({
  teams: [
    { capabilities: capabilities.map((key) => ({ authority: 'team-role', key })), teamId: 't1' },
  ],
});

describe('requireTeamTabAccess', () => {
  it('lets a holder of the tab capability through', async () => {
    gateway.routes['/api/v1/me/permissions'] = perms(memberOf(['team.settings.manage']));
    await expect(requireTeamTabAccess('payments', 'settings')).resolves.toBeUndefined();
    expect(nav.forbidden).not.toHaveBeenCalled();
  });

  it('answers forbidden() for a visible team whose tab needs more', async () => {
    gateway.routes['/api/v1/me/permissions'] = perms(memberOf(['team.members.read']));
    await expect(requireTeamTabAccess('payments', 'settings')).rejects.toThrow('FORBIDDEN');
    expect(nav.forbidden).toHaveBeenCalledTimes(1);
  });

  it('opens Governance for either half of it', async () => {
    gateway.routes['/api/v1/me/permissions'] = perms(memberOf(['team.security-events.read']));
    await expect(requireTeamTabAccess('payments', 'governance')).resolves.toBeUndefined();
  });

  it('answers not-found, not forbidden, for a team the person cannot see', async () => {
    gateway.routes['/api/v1/teams'] = { body: { data: [] }, status: 200 };
    gateway.routes['/api/v1/me/permissions'] = perms();
    await expect(requireTeamTabAccess('payments', 'settings')).rejects.toThrow('NOT_FOUND');
    expect(nav.forbidden).not.toHaveBeenCalled();
  });

  it('asks the narrowed answer for an organization member and honours its 403 as "nothing"', async () => {
    gateway.routes['/api/v1/me/permissions'] = perms({
      organizations: [{ capabilities: [], name: 'Org', orgId: 'o1', role: 'MEMBER' }],
    });
    gateway.routes['/api/v1/me/permissions?teamId=t1'] = { status: 403 };
    await expect(requireTeamTabAccess('payments', 'settings')).rejects.toThrow('FORBIDDEN');
  });

  it('lets an organization admin through on the narrowed answer', async () => {
    gateway.routes['/api/v1/me/permissions'] = perms({
      organizations: [{ capabilities: [], name: 'Org', orgId: 'o1', role: 'ADMIN' }],
    });
    gateway.routes['/api/v1/me/permissions?teamId=t1'] = perms(memberOf(['team.settings.manage']));
    await expect(requireTeamTabAccess('payments', 'settings')).resolves.toBeUndefined();
  });

  it('never refuses on an outage: the tab reports it itself', async () => {
    gateway.routes['/api/v1/me/permissions'] = { status: 503 };
    await expect(requireTeamTabAccess('payments', 'settings')).resolves.toBeUndefined();
    gateway.routes['/api/v1/teams'] = 'throw';
    await expect(requireTeamTabAccess('payments', 'settings')).resolves.toBeUndefined();
    session.status = 'unavailable';
    await expect(requireTeamTabAccess('payments', 'settings')).resolves.toBeUndefined();
    expect(nav.forbidden).not.toHaveBeenCalled();
    expect(nav.notFound).not.toHaveBeenCalled();
  });
});

describe('gatedTeamTabOf', () => {
  it('names the gated tabs of a team space and nothing else', () => {
    expect(gatedTeamTabOf('/teams/payments/settings')).toEqual({
      slug: 'payments',
      tab: 'settings',
    });
    expect(gatedTeamTabOf('/teams/payments/manage?x=1')).toEqual({
      slug: 'payments',
      tab: 'manage',
    });
    expect(gatedTeamTabOf('/teams/payments/governance')?.tab).toBe('governance');
    expect(gatedTeamTabOf('/teams/payments/members')).toBeNull();
    expect(gatedTeamTabOf('/teams/payments')).toBeNull();
    expect(gatedTeamTabOf('/admin/settings')).toBeNull();
    expect(gatedTeamTabOf(null)).toBeNull();
  });
});
