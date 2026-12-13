'use client';

import type { CapabilityKey } from '@auto-swe/shared/permissions/client';
import { ButtonLink } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { capabilityGranters, capabilityHoldersPhrase, joinOr } from '@/lib/capabilityHolders';
import { teamRoleLabel } from '@/lib/roleLabels';
import { teamHref } from '@/lib/teamSpace';

/**
 * A team page the person can reach (they can see the team) but whose tab needs more than they
 * hold: say what it needs and whom to ask, rather than a not-found page that denies the team
 * exists. A team the person cannot see at all still answers not-found from the layout.
 */
export function TeamAccessNeeded({
  capability,
  what,
  team,
}: {
  capability: CapabilityKey;
  /** The tab in a phrase: "Changing this team's settings". */
  what: string;
  team: { name: string; slug: string; myRole?: string | null };
}) {
  const holders = capabilityHoldersPhrase(capability, team.name);
  const ask = joinOr(capabilityGranters(capability, team.name));
  return (
    <EmptyState
      action={
        <ButtonLink href={teamHref(team.slug, 'overview')} size="sm">
          Back to {team.name}
        </ButtonLink>
      }
      bordered
      hint={`${what} needs ${holders}.${
        team.myRole ? ` Your role here is ${teamRoleLabel(team.myRole)}.` : ''
      } Ask ${ask} if you need it.`}
      icon="lock"
      title="You don't have access to this page"
    />
  );
}
