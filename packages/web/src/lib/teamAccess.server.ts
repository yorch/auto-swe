import type { TeamSummary } from '@auto-swe/shared/types/api';
import { cookies } from 'next/headers';
import { forbidden, notFound } from 'next/navigation';
import { cache } from 'react';
import { requireActiveSession } from '@/lib/auth.server';
import {
  holdsCapability,
  isPlatformAdminAnswer,
  mayHoldViaOrg,
  orgCanConfer,
  type Permissions,
  teamEntry,
} from '@/lib/capabilities';
import { COOKIE_ACCESS_TOKEN } from '@/lib/config';
import { apiInternalUrl } from '@/lib/env';
import {
  type GatedTeamTab,
  TEAM_TAB_ACCESS,
  teamSlugFromPath,
  teamTabFromPath,
} from '@/lib/teamSpace';

async function gatewayGet(path: string): Promise<{ status: number; body: unknown } | null> {
  const token = (await cookies()).get(COOKIE_ACCESS_TOKEN)?.value;
  try {
    const res = await fetch(`${apiInternalUrl()}${path}`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` },
    });
    return { body: res.ok ? await res.json().catch(() => null) : null, status: res.status };
  } catch {
    return null;
  }
}

export type TeamLookup =
  | { status: 'found'; team: TeamSummary }
  | { status: 'missing' }
  | { status: 'unavailable' };

/**
 * The team `slug` names among those the caller can see: their own teams, then the ones they can
 * list without belonging to (an organization admin's, a platform admin's), the same two reads the
 * team space's layout makes. `missing` is only answered when both reads succeeded, so an outage
 * is never taken for "no such team". Memoized per request, so the gate and the forbidden page
 * share one lookup.
 */
export const lookupVisibleTeam = cache(async (slug: string): Promise<TeamLookup> => {
  const [mine, all] = await Promise.all([
    gatewayGet('/api/v1/teams?member=true'),
    gatewayGet('/api/v1/teams'),
  ]);
  const teams = [mine, all].flatMap((r) =>
    r?.status === 200 && Array.isArray((r.body as { data?: unknown } | null)?.data)
      ? ((r.body as { data: TeamSummary[] }).data ?? [])
      : []
  );
  const team = teams.find((t) => t.slug === slug);
  if (team) {
    return { status: 'found', team };
  }
  return mine?.status === 200 && all?.status === 200
    ? { status: 'missing' }
    : { status: 'unavailable' };
});

/** The gated tab and team slug a path names, or null for any other path. */
export function gatedTeamTabOf(path: string | null): { slug: string; tab: GatedTeamTab } | null {
  const bare = path?.split('?')[0];
  const tab = bare ? teamTabFromPath(bare) : null;
  const slug = bare ? teamSlugFromPath(bare) : null;
  return slug && tab && tab in TEAM_TAB_ACCESS ? { slug, tab: tab as GatedTeamTab } : null;
}

/**
 * Gate a gated team tab on the server so a refusal answers HTTP 403 (and a team the caller cannot
 * see answers 404) instead of a 200 page that says so. A team the person cannot see is not-found,
 * which says nothing about whether it exists; one they can see but whose tab needs more is
 * `forbidden()`, rendered by `teams/[slug]/forbidden.tsx`. When the gateway cannot answer, this
 * returns and lets the tab's own client-side check decide, so an outage is not a refusal.
 */
export async function requireTeamTabAccess(slug: string, tab: GatedTeamTab): Promise<void> {
  const session = await requireActiveSession();
  if (session.status !== 'ok') {
    return;
  }
  const lookup = await lookupVisibleTeam(slug);
  if (lookup.status === 'missing') {
    notFound();
  }
  if (lookup.status !== 'found') {
    return;
  }
  const { team } = lookup;
  const perms = await gatewayGet('/api/v1/me/permissions');
  const base = perms?.status === 200 ? (perms.body as Permissions | null) : null;
  if (!base || !Array.isArray(base.platformCapabilities)) {
    return;
  }
  const { held } = TEAM_TAB_ACCESS[tab];
  const scope = { orgId: team.orgId, teamId: team.id };
  // The narrowed answer adds what an organization role confers on a team the person is not in.
  // The gateway answers 403 for "no standing", which is "holds nothing"; any other failure is not.
  let narrowed: Permissions | null = null;
  if (
    !isPlatformAdminAnswer(base) &&
    !teamEntry(base, team.id) &&
    held.some(orgCanConfer) &&
    mayHoldViaOrg(base, team.orgId)
  ) {
    const answer = await gatewayGet(`/api/v1/me/permissions?teamId=${team.id}`);
    if (answer?.status === 200) {
      narrowed = answer.body as Permissions | null;
    } else if (answer?.status !== 403) {
      return;
    }
  }
  if (!held.some((key) => holdsCapability(base, key, scope, narrowed))) {
    forbidden();
  }
}
