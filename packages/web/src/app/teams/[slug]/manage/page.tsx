'use client';

import { TeamAccessNeeded } from '@/components/teams/space/TeamAccessNeeded';
import { TeamManagePanel } from '@/components/teams/space/TeamManagePanel';
import { useTeamSpace } from '@/components/teams/space/TeamSpaceContext';
import { QueryBoundary } from '@/components/ui/QueryBoundary';
import { useCanState } from '@/hooks/useCan';

export default function TeamManagePage() {
  const { canManageBudget, team } = useTeamSpace();
  const manage = useCanState('team.attention.read', { orgId: team.orgId, teamId: team.id });
  if (manage.pending || manage.error) {
    return (
      <QueryBoundary
        error={manage.error}
        isError={!!manage.error}
        isFetching={false}
        isLoading={manage.pending}
        label="team permissions"
        onRetry={manage.retry}
        shape="detail"
      />
    );
  }
  if (!manage.allowed) {
    // The layout already answered not-found for a team the person cannot see; here they can see
    // it, so say what the tab needs rather than deny the team exists.
    return (
      <TeamAccessNeeded capability="team.attention.read" team={team} what="Managing this team" />
    );
  }
  return <TeamManagePanel canManageBudget={canManageBudget} team={team} />;
}
