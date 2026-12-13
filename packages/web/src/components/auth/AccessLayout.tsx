import type { ReactNode } from 'react';
import { Alert } from '@/components/ui/Alert';
import { requireAccess } from '@/lib/auth.server';
import type { Access } from '@/lib/capabilities';
import { AccessDenied } from './AccessDenied';

interface AccessLayoutProps {
  access: Access;
  children: ReactNode;
}

/**
 * A server-side gate for a route's pages: `access` is a platform administrator, a capability held
 * anywhere, or `'any'` for a page the API narrows itself. A signed-in person without it sees what
 * the page needs and whom to ask, not the page.
 */
export async function AccessLayout({ access, children }: AccessLayoutProps) {
  const result = await requireAccess(access);
  if (result.status === 'unavailable') {
    // The gateway could not confirm who the caller is. Say so rather than
    // redirecting as if they lacked the access — a reload usually fixes it.
    return (
      <Alert className="mt-4">
        Could not verify your access to this page. {result.detail} Reload to try again.
      </Alert>
    );
  }
  if (result.status === 'denied') {
    // Said in place, at the address the person opened, instead of a redirect Home.
    return <AccessDenied access={result.access} path={result.path} />;
  }
  return <>{children}</>;
}
