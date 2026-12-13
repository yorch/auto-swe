import { headers } from 'next/headers';
import { AccessDenied } from '@/components/auth/AccessDenied';
import { accessForPath } from '@/lib/accessDenied';
import { PATHNAME_HEADER } from '@/lib/config';

/**
 * The page behind `forbidden()` (HTTP 403): what the page needs and whom to ask. A `forbidden.tsx`
 * takes no props, so it reads the path the proxy forwards and takes the requirement from the
 * navigation entry that owns it.
 */
export default async function Forbidden() {
  const path = (await headers()).get(PATHNAME_HEADER);
  return <AccessDenied access={accessForPath(path)} path={path} />;
}
