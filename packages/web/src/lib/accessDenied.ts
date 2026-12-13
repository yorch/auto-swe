import { CATALOG, isCapabilityKey } from '@auto-swe/shared/permissions/client';
import type { Access } from '@/lib/capabilities';
import { capabilityGranters, capabilityHoldersPhrase, joinOr } from '@/lib/capabilityHolders';
import { activeNavHref, knownPageTitle, NAV_ITEMS } from '@/lib/navigation';

/** What a page's access means in plain words, and whom a refused person can ask. */
export interface AccessRequirement {
  /** Completes "This page needs …". */
  needs: string;
  /** A sentence that heads off the obvious misreading, where there is one. */
  note?: string;
  ask: string;
}

/**
 * How a signed-in person who lacks `access` is told what a page needs. A capability is described
 * from the permission catalog (who holds it), never from the person's own roles.
 */
export function accessRequirement(access: Access): AccessRequirement {
  if (access === 'platform-admin') {
    return {
      ask: 'Ask a platform admin if you think you should have access.',
      needs: 'the platform admin role',
      note: 'Team and organization admin roles do not include it.',
    };
  }
  if (access === 'settings-writer') {
    return {
      ask: 'A platform admin can grant you a setting. Ask one if you think you should have access.',
      needs: 'permission to change at least one platform setting',
    };
  }
  if (access === 'any' || !isCapabilityKey(access)) {
    return {
      ask: 'Ask a platform admin if you think you should have access.',
      needs: 'more access than your account has',
    };
  }
  const description = CATALOG[access].description.replace(/\.$/, '');
  return {
    ask: `Ask ${joinOr(capabilityGranters(access))} if you think you should have access.`,
    needs: `to be ${capabilityHoldersPhrase(access)}`,
    note: `It lets a person: ${description.charAt(0).toLowerCase()}${description.slice(1)}.`,
  };
}

/**
 * What `path` needs, from the navigation entry that owns it. The entry's `access` is kept equal to
 * its route's `AccessLayout` (a test walks the layouts), so `forbidden.tsx`, which receives no
 * props, can say what the page needs without being told. A path no entry owns is `'any'`, which
 * `accessRequirement` words as "more access than your account has".
 */
export function accessForPath(path: string | null): Access {
  if (!path) {
    return 'any';
  }
  const href = activeNavHref(path.split('?')[0], NAV_ITEMS);
  return NAV_ITEMS.find((item) => item.href === href)?.access ?? 'any';
}

/**
 * A signed-in person who opens a page they lack access to gets HTTP 403 and `app/forbidden.tsx`
 * (`AccessLayout` calls `forbidden()`). Home still explains a denial it is sent: an inactive account, no usage scope,
 * or a link that carries `?denied=<path>&need=<access>`.
 */

/** Why a denial is not about a permission: no usage scope, or an inactive account. */
export type DeniedReason = 'usage' | 'inactive';

export function deniedReasonHref(path: string, reason: DeniedReason): string {
  return `/?${new URLSearchParams({ denied: path, reason }).toString()}`;
}

/** The notice Home shows, or null when the query carries no (valid) denial. */
export function deniedMessage(
  denied: string | null,
  need: string | null,
  reason: string | null = null
): string | null {
  // Only same-origin paths: this text is shown to the user, and the value is attacker-controllable.
  if (!denied?.startsWith('/') || denied.startsWith('//')) {
    return null;
  }
  // Home itself is where a denial lands; a notice about it would explain nothing.
  if (denied.split('?')[0] === '/') {
    return null;
  }
  const page = knownPageTitle(denied.split('?')[0]) ?? 'this page';
  if (reason === 'inactive') {
    return `Your account is waiting for approval, so you cannot open ${page} yet. Ask a platform admin to activate it.`;
  }
  if (reason === 'usage') {
    return `You need access to usage data to open ${page}. Ask a platform admin if you think you should have access.`;
  }
  // `need` is attacker-controllable text: only the one word it may name is read, nothing is echoed.
  const what = need === 'platform-admin' ? 'the platform admin role' : 'more access';
  const note =
    need === 'platform-admin' ? ' Team and organization admin roles do not include this page.' : '';
  return `You need ${what} to open ${page}.${note} Ask a platform admin if you think you should have access.`;
}
