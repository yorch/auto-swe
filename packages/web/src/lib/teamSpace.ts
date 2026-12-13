import type { CapabilityKey } from '@auto-swe/shared/permissions/client';

/** The tabs of a team space, in display order. `path` is the segment after `/teams/<slug>`. */
export const TEAM_TABS = [
  { id: 'overview', label: 'Overview', path: '' },
  { id: 'work', label: 'Work', path: 'work' },
  { id: 'automations', label: 'Automations', path: 'automations' },
  { id: 'reports', label: 'Reports', path: 'reports' },
  { id: 'knowledge', label: 'Knowledge', path: 'knowledge' },
  { id: 'members', label: 'Members', path: 'members' },
  { id: 'manage', label: 'Manage', path: 'manage' },
  { id: 'governance', label: 'Governance', path: 'governance' },
  { id: 'settings', label: 'Settings', path: 'settings' },
] as const;

export type TeamTabId = (typeof TEAM_TABS)[number]['id'];

/** The address of a team space tab. */
export function teamHref(slug: string, tab: TeamTabId = 'overview'): string {
  const path = TEAM_TABS.find((t) => t.id === tab)?.path ?? '';
  return `/teams/${encodeURIComponent(slug)}${path ? `/${path}` : ''}`;
}

/** The tab a pathname is on: `/teams/<slug>` is the overview; null outside any team space. */
export function teamTabFromPath(pathname: string): TeamTabId | null {
  const match = /^\/teams\/[^/]+(?:\/([^/]+))?\/?$/.exec(pathname);
  if (!match) {
    return null;
  }
  return TEAM_TABS.find((t) => t.path === (match[1] ?? ''))?.id ?? null;
}

/** The slug in `/teams/<slug>/...`, or null outside a team space. */
export function teamSlugFromPath(pathname: string): string | null {
  const match = /^\/teams\/([^/]+)(?:\/|$)/.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

/**
 * What each gated tab needs. `capability` is the one the access-needed page describes; `held`
 * is every capability that opens the tab (Governance opens for either half of it). The server
 * gate (`requireTeamTabAccess`), the tab's own page and `teams/[slug]/forbidden.tsx` all read this.
 */
export const TEAM_TAB_ACCESS = {
  governance: {
    capability: 'team.autonomy-policy.read',
    held: ['team.autonomy-policy.read', 'team.security-events.read'],
    what: "Reading this team's governance",
  },
  manage: {
    capability: 'team.attention.read',
    held: ['team.attention.read'],
    what: 'Managing this team',
  },
  settings: {
    capability: 'team.settings.manage',
    held: ['team.settings.manage'],
    what: "Changing this team's settings",
  },
} as const satisfies Record<
  string,
  { capability: CapabilityKey; held: readonly CapabilityKey[]; what: string }
>;

export type GatedTeamTab = keyof typeof TEAM_TAB_ACCESS;
