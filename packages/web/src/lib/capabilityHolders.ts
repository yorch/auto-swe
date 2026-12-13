import {
  CATALOG,
  type CapabilityDef,
  type CapabilityKey,
  orgRuleApplies,
} from '@auto-swe/shared/permissions/client';
import { orgRankHolders, teamRankHolders } from '@/lib/roleLabels';

/**
 * Who holds a capability, in plain words, read from the permission catalog: the lowest team role
 * that confers it, the organization role where one applies, and platform admins. It describes the
 * catalog to a person who was refused, so they know whom to ask; it decides nothing, and the server
 * stays the authority on every request.
 */
export function capabilityHolders(key: CapabilityKey, teamName?: string | null): string[] {
  const def: CapabilityDef | undefined = CATALOG[key];
  if (!def) {
    return ['a platform admin'];
  }
  const holders: string[] = [];
  if (def.team) {
    holders.push(teamRankHolders(def.team, def.scope === 'team' ? teamName : 'a team'));
  }
  if (def.org && orgRuleApplies(def)) {
    holders.push(orgRankHolders(def.org, def.scope === 'team'));
  }
  if (def.platformAdmin !== false) {
    holders.push('a platform admin');
  }
  return holders.length > 0 ? holders : ['a platform admin'];
}

/** `['a', 'b', 'c']` as "a, b or c". */
export function joinOr(items: readonly string[]): string {
  if (items.length <= 1) {
    return items[0] ?? '';
  }
  return `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;
}

/** {@link capabilityHolders} as one phrase: "a lead or admin of Payments, … or a platform admin". */
export function capabilityHoldersPhrase(key: CapabilityKey, teamName?: string | null): string {
  return joinOr(capabilityHolders(key, teamName));
}

/**
 * Whom to ask for a capability: the people who can give the role that confers it. A team role is
 * given by the team's leads and admins, an organization role by the organization's admins, and a
 * platform admin can give any of them.
 */
export function capabilityGranters(key: CapabilityKey, teamName?: string | null): string[] {
  const def: CapabilityDef | undefined = CATALOG[key];
  const granters: string[] = [];
  if (def?.team && def.scope === 'team') {
    granters.push(`a lead or admin of ${teamName ?? 'your team'}`);
  }
  if (def?.org && orgRuleApplies(def)) {
    granters.push(
      def.scope === 'team' ? 'an admin of its organization' : 'an admin of your organization'
    );
  }
  granters.push('a platform admin');
  return granters;
}
