import type { PrismaClient } from '@auto-swe/shared';
import type { AccessLog } from '@auto-swe/shared/lib/accessActor';
import {
  decidePushPermission,
  type PushPermissionActor,
  type RepoAccessGate,
} from '@auto-swe/shared/lib/repoAccessGate';
import type { PermissionRepo } from '@auto-swe/shared/lib/repoPermission';
import { isPlatformAdmin } from '@auto-swe/shared/permissions';
import type { FastifyReply } from 'fastify';
import type { JwtPayload } from '../plugins/auth.js';
import { sendError } from './httpErrors.js';
import { authorizeLaunch } from './launchAuthorization.js';

/**
 * Authority checks specific to orchestrations: the repo-less launch decision (a member of the
 * named team, the organization's and the team's caps) and the writer child's GitHub push
 * permission.
 */

export interface AuthorizedTeam {
  orgId: string;
  teamId: string;
}

/**
 * The launch decision for a run that names a team rather than a repository: the launcher belongs
 * to the (active) team and its organization, and neither the organization's nor the team's monthly
 * cap is spent. Platform ADMINs bypass membership, not the caps. A team the launcher is not in
 * answers exactly as one that does not exist. Sends the refusal and returns null on failure.
 */
export async function authorizeTeamLaunch(
  prisma: PrismaClient,
  reply: FastifyReply,
  input: {
    gate: RepoAccessGate | undefined;
    log?: AccessLog;
    teamId: string;
    user: JwtPayload;
  }
): Promise<AuthorizedTeam | null> {
  const { user } = input;
  const team = await prisma.team.findFirst({
    select: {
      id: true,
      isActive: true,
      memberships: { select: { userId: true }, where: { userId: user.sub } },
      monthlyBudgetUsdCents: true,
      name: true,
      organization: { select: { id: true, isActive: true, monthlyBudgetUsdCents: true } },
      orgId: true,
    },
    where: { id: input.teamId },
  });
  const member = team ? team.memberships.length > 0 || isPlatformAdmin(user) : false;
  if (!team?.isActive || !team.organization.isActive || !member) {
    sendError(reply, 404, 'TEAM_NOT_FOUND', 'Team not found');
    return null;
  }
  const decision = await authorizeLaunch(prisma, user, {
    gate: input.gate,
    log: input.log,
    orgs: [{ id: team.orgId, monthlyBudgetUsdCents: team.organization.monthlyBudgetUsdCents }],
    repos: [],
    teams: [
      {
        id: team.id,
        isMember: team.memberships.length > 0,
        monthlyBudgetUsdCents: team.monthlyBudgetUsdCents,
        name: team.name,
      },
    ],
  });
  if (!decision.ok) {
    reply.status(decision.refusal.status).send(decision.refusal.body);
    return null;
  }
  return { orgId: team.orgId, teamId: team.id };
}

export type PushPermission = { ok: true } | { ok: false; reason: string };

/**
 * Whether `actor` may have a run push to `repo`: the agent-run delivery decision
 * (`decidePushPermission`), read at the repository's team and organization, so the
 * `agentRun.requirePushPermission` waiver and the `agentRun.principalsMayDeliver` switch apply
 * here as they do to an agent run's own launch. A person's GitHub write permission is asked live;
 * there is no ADMIN bypass. Fails closed.
 */
export async function checkPushPermission(
  prisma: PrismaClient,
  actor: PushPermissionActor,
  repo: PermissionRepo & { id: string; teamId: string; team: { orgId: string } }
): Promise<PushPermission> {
  const decision = await decidePushPermission(prisma, {
    actor,
    repo,
    settingsCtx: { orgId: repo.team.orgId, teamId: repo.teamId },
  });
  return decision.allowed ? { ok: true } : { ok: false, reason: decision.message };
}
