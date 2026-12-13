/**
 * The two checks an agent run makes on the person it acts for, beside the checks on its
 * repository's team: whether that person may have the run push (`deliver: branch | draft_pr`),
 * and whether they may use the MCP connection the agent binds.
 *
 * The gateway asks both at launch for a readable refusal; the worker is the authority, because the
 * Agent Run template is reachable from other launch paths and a follow-up (a PR-feedback run)
 * pushes with no launch request at all.
 */
import { resolveSettings } from '@auto-swe/shared/config';
import { prisma } from '@auto-swe/shared/db';
import type { EgressPolicy } from '@auto-swe/shared/lib/egressPolicy';
import {
  decidePushPermission,
  PUSH_PERMISSION_REQUIRED,
} from '@auto-swe/shared/lib/repoAccessGate';
import type { ConnectionReacher } from '@auto-swe/shared/lib/repoMembership';
import type { PermissionRepo } from '@auto-swe/shared/lib/repoPermission';
import { ApplicationFailure } from '@temporalio/activity';
import { isMcpToolEnabled } from '../agents/mcpTools.js';
import { logWarn } from './activityLog.js';
import type { AgentTracer } from './agentTracer.js';
import type { ResolvedHarnessProfile } from './config/harnessProfile.js';
import { type McpConnectionTarget, resolveAgentMcpBinding } from './config/mcpConnection.js';
import type { ResolveCtx } from './config/types.js';
import type { AgentConnectionTenant } from './connectionAccess.js';

/** Who an agent run acts for: a person, a service principal's team, or nobody. */
export type AgentRunLauncher = ConnectionReacher;

/**
 * The launcher of a run from its recorded identities: the person who launched it, else the team
 * of the service principal that requested it, else nobody. A principal that is gone is nobody.
 * Throws on a database error: an unanswered question must not read as "nobody" (the activity
 * fails rather than silently dropping MCP or refusing delivery for the wrong reason).
 */
export async function agentRunLauncherOf(ids: {
  launchedById: string | null | undefined;
  requestedByServiceId: string | null | undefined;
}): Promise<AgentRunLauncher> {
  if (ids.launchedById) {
    return { kind: 'user', userId: ids.launchedById };
  }
  if (ids.requestedByServiceId) {
    const principal = await prisma.servicePrincipal.findUnique({
      select: { teamId: true },
      where: { id: ids.requestedByServiceId },
    });
    return principal ? { kind: 'team', teamId: principal.teamId } : { kind: 'none' };
  }
  return { kind: 'none' };
}

/**
 * Refuse a delivering run whose launcher may not push to the repository (`PUSH_PERMISSION_REQUIRED`,
 * non-retryable), unless `agentRun.requirePushPermission` is off for the repository's team. A
 * person needs GitHub push permission; a service principal's run delivers only while
 * `agentRun.principalsMayDeliver` is on; a run with no launcher is refused. Records an
 * `agent_run.push_permission` event either way.
 */
export async function assertAgentRunMayPush(args: {
  launcher: AgentRunLauncher;
  repo: PermissionRepo & { id: string };
  settingsCtx: Pick<ResolveCtx, 'orgId' | 'teamId'>;
  /** Where the check ran: before the clone, or just before the push. */
  stage: 'start' | 'push';
  tracer: Pick<AgentTracer, 'addActivityEvent'>;
}): Promise<void> {
  const decision = await decidePushPermission(prisma, {
    actor:
      args.launcher.kind === 'user'
        ? { kind: 'user', userId: args.launcher.userId }
        : args.launcher.kind === 'team'
          ? { kind: 'principal' }
          : { kind: 'none' },
    repo: args.repo,
    settingsCtx: {
      ...(args.settingsCtx.orgId ? { orgId: args.settingsCtx.orgId } : {}),
      ...(args.settingsCtx.teamId ? { teamId: args.settingsCtx.teamId } : {}),
    },
  });
  args.tracer.addActivityEvent({
    name: 'agent_run.push_permission',
    outputJson: decision.allowed
      ? { allowed: true, reason: decision.reason, stage: args.stage }
      : { allowed: false, refusal: decision.refusal, stage: args.stage },
  });
  if (!decision.allowed) {
    throw ApplicationFailure.nonRetryable(decision.message, PUSH_PERMISSION_REQUIRED, {
      refusal: decision.refusal,
    });
  }
}

/** What an agent run's MCP looks like once its launcher has been checked. */
export interface AgentRunMcpPlan {
  /**
   * `bound`: the agent's own connection binds. `dropped_unreachable`: it would have bound, but the
   * launcher cannot reach it, so the run binds no MCP tool at all. `none`: nothing to bind.
   */
  mcp: 'none' | 'bound' | 'dropped_unreachable';
  /** The workspace's egress policy: the cascade's, narrowed to `restricted` when MCP may bind. */
  egressPolicy: EgressPolicy;
  /** Set when MCP narrowed `open` to `restricted` (`agentRun.mcpAllowOpenEgress` is off). */
  egressRestrictedForMcp: boolean;
  /**
   * The agent's own connection, when `mcp` is `bound`; null otherwise. The run's loops bind this
   * and never resolve the connection again, so a connection that was not bound here (refused, or
   * a check that failed) cannot bind later into a workspace whose egress was not narrowed for it.
   */
  target: McpConnectionTarget | null;
}

/**
 * Decide, before any container exists, whether the agent's MCP binds for this launcher and what
 * egress the workspace then gets.
 *
 * The agent's own connection is resolved with the launcher in the tenant, so a connection the
 * repository's team may use but the launcher cannot reach is `dropped_unreachable` (with the
 * `mcp.binding_refused` event `resolveAgentMcpBinding` records). Plugin servers (a Claude Code
 * profile's mapped connections) are each checked against the launcher where they bind; here they
 * only count toward "MCP may bind", which narrows `open` egress to `restricted` unless
 * `agentRun.mcpAllowOpenEgress` allows it. A mapping count that cannot be read counts as binding.
 */
export async function planAgentRunMcp(args: {
  key: string;
  agentCtx: ResolveCtx;
  tenant: AgentConnectionTenant;
  settingsCtx: Pick<ResolveCtx, 'orgId' | 'teamId'>;
  toolKeys: string[] | null | undefined;
  profiles: ResolvedHarnessProfile[] | undefined;
  egressPolicy: EgressPolicy;
  /** The run binds no MCP tool anyway (a follow-up of an orchestration child). */
  withhold: boolean;
  tracer: Pick<AgentTracer, 'addActivityEvent'>;
}): Promise<AgentRunMcpPlan> {
  if (args.withhold) {
    return {
      egressPolicy: args.egressPolicy,
      egressRestrictedForMcp: false,
      mcp: 'none',
      target: null,
    };
  }
  const binding = await resolveAgentMcpBinding(args.key, args.agentCtx, {
    tenant: args.tenant,
    tracer: args.tracer,
  });
  const mcp: AgentRunMcpPlan['mcp'] =
    binding.kind === 'bound'
      ? 'bound'
      : binding.kind === 'refused' && binding.reason === 'launcher_unreachable'
        ? 'dropped_unreachable'
        : 'none';
  const target = binding.kind === 'bound' ? binding.target : null;
  if (mcp === 'dropped_unreachable' && binding.kind === 'refused') {
    args.tracer.addActivityEvent({
      name: 'agent_run.mcp_dropped',
      outputJson: { connectionId: binding.connectionId, reason: 'launcher_unreachable' },
    });
  }
  let pluginMayBind = false;
  if (
    mcp !== 'dropped_unreachable' &&
    args.profiles &&
    args.profiles.length > 0 &&
    args.toolKeys !== undefined &&
    isMcpToolEnabled(args.toolKeys)
  ) {
    try {
      pluginMayBind =
        (await prisma.pluginMcpMapping.count({
          where: { profile: { name: { in: args.profiles.map((p) => p.name) } } },
        })) > 0;
    } catch {
      pluginMayBind = true;
    }
  }
  if ((mcp !== 'bound' && !pluginMayBind) || args.egressPolicy !== 'open') {
    return { egressPolicy: args.egressPolicy, egressRestrictedForMcp: false, mcp, target };
  }
  let allowOpen = false;
  try {
    const settings = await resolveSettings(['agentRun.mcpAllowOpenEgress'], args.settingsCtx);
    allowOpen = settings['agentRun.mcpAllowOpenEgress'] === true;
  } catch (err) {
    // The narrower policy holds when the waiver cannot be read.
    logWarn('agentRun.mcpAllowOpenEgress could not be read; keeping egress restricted', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (allowOpen) {
    return { egressPolicy: 'open', egressRestrictedForMcp: false, mcp, target };
  }
  args.tracer.addActivityEvent({
    name: 'agent_run.mcp_egress_restricted',
    outputJson: { from: 'open', mcp, plugin: pluginMayBind, to: 'restricted' },
  });
  return { egressPolicy: 'restricted', egressRestrictedForMcp: true, mcp, target };
}
