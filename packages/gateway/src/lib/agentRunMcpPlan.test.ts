import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ allowOpen: false }));
vi.mock('@auto-swe/shared/config', () => ({
  resolveSettings: vi.fn(async () => ({ 'agentRun.mcpAllowOpenEgress': h.allowOpen })),
}));

import { planLaunchMcp } from './agentRunMcpPlan.js';

const CONN = 'cccccccc-1111-4111-8111-cccccccccccc';

function fakeFastify(state: {
  agent: Record<string, unknown> | null;
  connection: Record<string, unknown> | null;
  members: string[];
}) {
  const connectionFindUnique = vi.fn(async (args: { select: Record<string, unknown> }) => {
    if (!state.connection) {
      return null;
    }
    // The launcher reach query selects memberships; the first one the connection's own columns.
    return 'team' in args.select
      ? {
          shares: [],
          team: { memberships: state.members.map((userId) => ({ userId })) },
        }
      : state.connection;
  });
  return {
    log: { warn: vi.fn() },
    prisma: {
      agent: { findFirst: vi.fn(async () => state.agent) },
      connection: { findUnique: connectionFindUnique },
    },
  } as never;
}

const input = (over: Record<string, unknown> = {}) => ({
  agent: { key: 'contentWriter', scope: 'GLOBAL', version: 3 },
  caller: { kind: 'user', user: { sub: 'user-1' } } as never,
  egressPolicy: 'open' as const,
  orgId: 'org-1',
  repo: { teamId: 'team-1' },
  ...over,
});
const mcpConn = { isActive: true, shares: [], teamId: 'team-1', type: 'mcp' };

beforeEach(() => {
  h.allowOpen = false;
});

describe('planLaunchMcp', () => {
  it('reports a bound connection and the restricted egress it implies', async () => {
    const f = fakeFastify({
      agent: { mcpConnectionId: CONN, toolKeys: ['mcp'] },
      connection: mcpConn,
      members: ['user-1'],
    });
    await expect(planLaunchMcp(f, input())).resolves.toEqual({
      egressPolicy: 'restricted',
      mcp: 'bound',
      mcpEgress: 'restricted',
    });
    h.allowOpen = true;
    await expect(planLaunchMcp(f, input())).resolves.toEqual({
      egressPolicy: 'open',
      mcp: 'bound',
    });
    await expect(planLaunchMcp(f, input({ egressPolicy: 'blocked' }))).resolves.toEqual({
      egressPolicy: 'blocked',
      mcp: 'bound',
    });
  });

  it('reports a connection the launcher cannot reach as dropped', async () => {
    const f = fakeFastify({
      agent: { mcpConnectionId: CONN, toolKeys: null },
      connection: mcpConn,
      members: ['someone-else'],
    });
    await expect(planLaunchMcp(f, input())).resolves.toEqual({
      egressPolicy: 'open',
      mcp: 'dropped_unreachable',
    });
  });

  it('reports nothing when no connection would bind, or the prediction fails', async () => {
    const none = fakeFastify({ agent: { mcpConnectionId: null }, connection: null, members: [] });
    await expect(planLaunchMcp(none, input())).resolves.toEqual({ egressPolicy: 'open' });
    const notGranted = fakeFastify({
      agent: { mcpConnectionId: CONN, toolKeys: ['readFile'] },
      connection: mcpConn,
      members: ['user-1'],
    });
    await expect(planLaunchMcp(notGranted, input())).resolves.toEqual({ egressPolicy: 'open' });
    const otherTeam = fakeFastify({
      agent: { mcpConnectionId: CONN, toolKeys: ['mcp'] },
      connection: { ...mcpConn, teamId: 'team-9' },
      members: ['user-1'],
    });
    await expect(planLaunchMcp(otherTeam, input())).resolves.toEqual({ egressPolicy: 'open' });
    const broken = fakeFastify({ agent: null, connection: null, members: [] });
    (
      broken as unknown as { prisma: { agent: { findFirst: () => never } } }
    ).prisma.agent.findFirst = () => {
      throw new Error('db down');
    };
    await expect(planLaunchMcp(broken, input())).resolves.toEqual({ egressPolicy: 'open' });
  });
});
