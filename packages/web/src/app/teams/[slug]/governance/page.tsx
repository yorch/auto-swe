'use client';

import NotFound from '@/app/not-found';
import { TeamGovernancePanel } from '@/components/teams/space/TeamGovernancePanel';
import { useTeamSpace } from '@/components/teams/space/TeamSpaceContext';
import { QueryBoundary } from '@/components/ui/QueryBoundary';
import { useCanState } from '@/hooks/useCan';

/** A team's governance, read-only: offered to whoever may read its policy or its security events. */
export default function TeamGovernancePage() {
  const { team } = useTeamSpace();
  const scope = { orgId: team.orgId, teamId: team.id };
  const policy = useCanState('team.autonomy-policy.read', scope);
  const events = useCanState('team.security-events.read', scope);
  const pending = policy.pending || events.pending;
  const error = policy.error ?? events.error;
  if (pending || error) {
    return (
      <QueryBoundary
        error={error}
        isError={!!error}
        isFetching={false}
        isLoading={pending}
        label="team permissions"
        onRetry={() => {
          policy.retry();
          events.retry();
        }}
        shape="detail"
      />
    );
  }
  if (!policy.allowed && !events.allowed) {
    return <NotFound />;
  }
  return <TeamGovernancePanel team={team} />;
}
