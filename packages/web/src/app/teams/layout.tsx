import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { AccessLayout } from '@/components/auth/AccessLayout';
import { PATHNAME_HEADER } from '@/lib/config';
import { gatedTeamTabOf, requireTeamTabAccess } from '@/lib/teamAccess.server';

/**
 * The Teams directory and, below it, every team space. The directory used to sit in the Admin area,
 * whose layout admitted every role. A team space resolves its own slug against the caller's
 * memberships in its own layout, so this only requires a signed-in user.
 *
 * The Manage, Governance and Settings tabs are also gated here, on the server, so a refusal answers
 * HTTP 403 (`forbidden()`) and an unseen team 404. The gate sits above the team space's own client
 * layout because that layout suspends: once the response has begun streaming, the status is
 * already 200 and a refusal can no longer change it.
 */
export default async function TeamsLayout({ children }: { children: ReactNode }) {
  const gated = gatedTeamTabOf((await headers()).get(PATHNAME_HEADER));
  if (gated) {
    await requireTeamTabAccess(gated.slug, gated.tab);
  }
  return <AccessLayout access="any">{children}</AccessLayout>;
}
