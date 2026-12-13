'use client';

import { Suspense } from 'react';
import { TeamAccessNeeded } from '@/components/teams/space/TeamAccessNeeded';
import { TeamSettingsPanel } from '@/components/teams/space/TeamSettingsPanel';
import { useTeamSpace } from '@/components/teams/space/TeamSpaceContext';
import { QueryBoundary } from '@/components/ui/QueryBoundary';
import { useCanState } from '@/hooks/useCan';
import { TEAM_TAB_ACCESS } from '@/lib/teamSpace';

export default function TeamSettingsPage() {
  const { canSeeSettings, team } = useTeamSpace();
  // The layout's flag is false until the per-team answer lands; ask here too so a direct link
  // reads "loading" or the failure, never a not-found that the answer then contradicts.
  const settings = useCanState('team.settings.manage', { orgId: team.orgId, teamId: team.id });
  if (settings.pending || settings.error) {
    return (
      <QueryBoundary
        error={settings.error}
        isError={!!settings.error}
        isFetching={false}
        isLoading={settings.pending}
        label="team permissions"
        onRetry={settings.retry}
        shape="detail"
      />
    );
  }
  if (!canSeeSettings && !settings.allowed) {
    // The server gate (`teams/layout.tsx`) answers 403 first; this covers a gateway outage there.
    // The layout already answered not-found for a team the person cannot see; here they can see
    // it, so say what the tab needs rather than deny the team exists.
    return (
      <TeamAccessNeeded
        capability={TEAM_TAB_ACCESS.settings.capability}
        team={team}
        what={TEAM_TAB_ACCESS.settings.what}
      />
    );
  }
  return (
    <Suspense>
      <TeamSettingsPanel team={team} />
    </Suspense>
  );
}
