import { resolveSettings } from '@auto-swe/shared/config';
import type { EgressPolicy } from '@auto-swe/shared/lib/egressPolicy';
import {
  type ConnectionReacher,
  isRepoTeam,
  reacherMayUseConnection,
} from '@auto-swe/shared/lib/repoMembership';
import { runUnscoped } from '@auto-swe/shared/lib/tenantGuard';
import type { FastifyInstance } from 'fastify';
import type { RouteCaller } from '../plugins/auth.js';

/** What the launch response reports about the agent's MCP connection and the egress it implies. */
export interface LaunchMcpPlan {
  /** `bound`: the agent's connection binds. `dropped_unreachable`: the launcher cannot reach it. */
  mcp?: 'bound' | 'dropped_unreachable';
  /** The workspace egress the run will use once MCP is accounted for. */
  egressPolicy: EgressPolicy;
  /** Set when a bound connection narrowed `open` to `restricted`. */
  mcpEgress?: 'restricted';
}

/** The `'mcp'` tool key gate, as the worker reads it: null or empty grants every tool, MCP too. */
function mcpToolEnabled(toolKeys: unknown): boolean {
  if (!Array.isArray(toolKeys) || toolKeys.length === 0) {
    return true;
  }
  return toolKeys.includes('mcp');
}

/** The launcher an agent run's MCP reach is judged as: a person, or a principal's team. */
export function connectionReacherFor(caller: RouteCaller): ConnectionReacher {
  return caller.kind === 'user'
    ? { kind: 'user', userId: caller.user.sub }
    : { kind: 'team', teamId: caller.principal.teamId };
}

/**
 * Predict, for the launch response, what the worker will do with the agent's MCP connection: bind
 * it when the repository's team may use it and the launcher reaches it (a member of its owning team
 * or of a team it is shared with), drop it otherwise, and narrow `open` egress to `restricted` while
 * it binds unless `agentRun.mcpAllowOpenEgress` allows it. The worker decides again before any
 * container exists (it also counts a Claude Code plugin's mapped servers); this is the early, readable
 * answer. Never throws: on any failure the configured egress is reported unchanged.
 */
export async function planLaunchMcp(
  fastify: FastifyInstance,
  input: {
    agent: { key: string; scope: string; version: number };
    caller: RouteCaller;
    egressPolicy: EgressPolicy;
    orgId: string;
    repo: { teamId: string };
  }
): Promise<LaunchMcpPlan> {
  const unchanged: LaunchMcpPlan = { egressPolicy: input.egressPolicy };
  try {
    const row = await runUnscoped(
      'an agent run resolves its agent at GLOBAL and ORGANIZATION scope only',
      ['Agent'],
      () =>
        fastify.prisma.agent.findFirst({
          select: { mcpConnectionId: true, toolKeys: true },
          where: {
            isActive: true,
            key: input.agent.key,
            scope: input.agent.scope as 'GLOBAL' | 'ORGANIZATION',
            version: input.agent.version,
            ...(input.agent.scope === 'ORGANIZATION' ? { orgId: input.orgId } : {}),
          },
        })
    );
    if (!row?.mcpConnectionId || !mcpToolEnabled(row.toolKeys)) {
      return unchanged;
    }
    const connection = await fastify.prisma.connection.findUnique({
      select: { isActive: true, shares: { select: { teamId: true } }, teamId: true, type: true },
      where: { id: row.mcpConnectionId },
    });
    if (!connection?.isActive || connection.type !== 'mcp') {
      return unchanged;
    }
    if (!isRepoTeam(connection, input.repo.teamId)) {
      // The repository's team may not use it: the worker binds nothing, whoever launches.
      return unchanged;
    }
    const reaches = await reacherMayUseConnection(
      fastify.prisma,
      row.mcpConnectionId,
      connectionReacherFor(input.caller)
    );
    if (!reaches) {
      return { egressPolicy: input.egressPolicy, mcp: 'dropped_unreachable' };
    }
    if (input.egressPolicy !== 'open') {
      return { egressPolicy: input.egressPolicy, mcp: 'bound' };
    }
    const settings = await resolveSettings(['agentRun.mcpAllowOpenEgress'], {
      orgId: input.orgId,
      teamId: input.repo.teamId,
    });
    return settings['agentRun.mcpAllowOpenEgress'] === true
      ? { egressPolicy: 'open', mcp: 'bound' }
      : { egressPolicy: 'restricted', mcp: 'bound', mcpEgress: 'restricted' };
  } catch (err) {
    fastify.log.warn(
      { err },
      "could not predict an agent run's MCP binding for the launch response"
    );
    return unchanged;
  }
}
