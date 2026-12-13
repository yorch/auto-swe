import { AsyncLocalStorage } from 'node:async_hooks';
import { prisma } from '@auto-swe/shared/db';
import { isPlatformAdmin } from '@auto-swe/shared/permissions';

/**
 * The team a runless activity's trace rows belong to for governance (`AgentTrace.attributedTeamId`):
 * the team whose security feed (`GET /api/v1/teams/:id/security-events`) shows them.
 *
 * A row with a run is the run's: its team is `WorkflowRun.attributedTeamId`, and this scope is
 * ignored for it. A workflow that keeps no run (the in-app assistant, workflow authoring, dependency
 * inference, …) has nothing for the feed to join through, so the activity names the team itself.
 *
 * This is NOT spend attribution. Spend is `withSpendOwner` → `AgentTrace.teamId`, which budgets,
 * billing and the team cap read; nothing that counts money reads this column. The two usually name
 * the same team, but they are decided separately so that a governance rule can never charge a team
 * or hold a launch to its cap.
 */
const traceTeamScope = new AsyncLocalStorage<Promise<string | null>>();

/**
 * Runs `fn` with every runless trace row it persists attributed to `teamId` for governance. Takes a
 * promise so the lookup runs beside the activity; a failed lookup attributes to nobody, never fails
 * the activity. Every `teamId` must come from a database read (the helpers below): the column is a
 * foreign key, and a write naming a team that does not exist would lose the whole trace batch.
 */
export function withTraceTeam<T>(
  teamId: Promise<string | null | undefined>,
  fn: () => Promise<T>
): Promise<T> {
  return traceTeamScope.run(
    teamId.then(
      (id) => id ?? null,
      () => null
    ),
    fn
  );
}

/** The governance team of the current scope, or null. Never throws. */
export async function currentTraceTeam(): Promise<string | null> {
  try {
    return (await traceTeamScope.getStore()) ?? null;
  } catch {
    return null;
  }
}

/** A team, when it exists. For work whose team the caller has already authorised. */
export async function traceTeamOfTeam(teamId: string | null | undefined): Promise<string | null> {
  if (!teamId) {
    return null;
  }
  const team = await prisma.team.findUnique({ select: { id: true }, where: { id: teamId } });
  return team?.id ?? null;
}

/** The team owning a repository (connection). */
export async function traceTeamOfConnection(
  connectionId: string | null | undefined
): Promise<string | null> {
  if (!connectionId) {
    return null;
  }
  const connection = await prisma.connection.findUnique({
    select: { teamId: true },
    where: { id: connectionId },
  });
  return connection?.teamId ?? null;
}

/**
 * The team a user's own work (an in-app assistant conversation) belongs to: the one active team
 * they are a member of, and nobody when they are in none or several, when their memberships span
 * more than one organization (an organization-level membership counts), or when they are a platform
 * administrator.
 *
 * A conversation carries no team of its own. The page context on each message names what the user
 * was looking at, but the browser supplies it and it changes per message, so it is a hint for the
 * assistant, not an attribution anyone could rely on: a user could file their conversation's events
 * into a team's feed, or keep them out of their own, by choosing the page. Membership is recorded
 * by the platform; with exactly one team there is only one feed the work can belong to, and with
 * several the platform cannot know which one, so it leaves the rows unattributed (the platform feed
 * still shows them) rather than guessing. The organization and administrator rules keep content the
 * assistant read elsewhere out of one team's feed: a user who also reaches another organization, or
 * every team, may have the assistant read data that team's leads may not see, and the team feed shows
 * a row's input and output. Membership is read when the activity starts, so a user who later joins
 * or leaves a team does not move rows already written.
 */
export async function traceTeamOfUser(userId: string | null | undefined): Promise<string | null> {
  if (!userId) {
    return null;
  }
  const user = await prisma.user.findUnique({
    select: {
      // An inactive team is not a team the user works in (as for the spend owner).
      memberships: {
        select: { team: { select: { id: true, orgId: true } } },
        where: { team: { isActive: true } },
      },
      orgMemberships: { select: { orgId: true } },
      role: true,
    },
    where: { id: userId },
  });
  if (!user || isPlatformAdmin({ role: user.role })) {
    return null;
  }
  const orgIds = new Set<string | null>([
    ...user.orgMemberships.map((m) => m.orgId),
    ...user.memberships.map((m) => m.team.orgId),
  ]);
  const teams = new Set(user.memberships.map((m) => m.team.id));
  const [only] = teams;
  return teams.size === 1 && orgIds.size <= 1 && only ? only : null;
}
