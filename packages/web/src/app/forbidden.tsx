import { headers } from 'next/headers';
import { AccessDenied } from '@/components/auth/AccessDenied';
import { TeamAccessNeeded } from '@/components/teams/space/TeamAccessNeeded';
import { accessForPath } from '@/lib/accessDenied';
import { PATHNAME_HEADER } from '@/lib/config';
import { gatedTeamTabOf, lookupVisibleTeam } from '@/lib/teamAccess.server';
import { TEAM_TAB_ACCESS } from '@/lib/teamSpace';

/**
 * The page behind `forbidden()` (HTTP 403): what the page needs and whom to ask. A `forbidden.tsx`
 * takes no props, so it reads the path the proxy forwards: a gated team tab says what the tab
 * needs and the person's own role on the team; any other page takes its requirement from the
 * navigation entry that owns it.
 */
export default async function Forbidden() {
  const path = (await headers()).get(PATHNAME_HEADER);
  const gated = gatedTeamTabOf(path);
  if (gated) {
    const lookup = await lookupVisibleTeam(gated.slug);
    if (lookup.status === 'found') {
      const { capability, what } = TEAM_TAB_ACCESS[gated.tab];
      return <TeamAccessNeeded capability={capability} team={lookup.team} what={what} />;
    }
  }
  return <AccessDenied access={accessForPath(path)} path={path} />;
}
