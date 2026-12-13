import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';
import { deniedReasonHref } from '@/lib/accessDenied';
import { type Access, holdsAccess, type Permissions } from '@/lib/capabilities';
import {
  COOKIE_ACCESS_TOKEN,
  COOKIE_SESSION_MARKER,
  PATHNAME_HEADER,
  SEARCH_HEADER,
} from '@/lib/config';
import { apiInternalUrl } from '@/lib/env';

interface SessionUser {
  id: string;
  email: string;
  role: string;
  isActive: boolean;
}

/**
 * What the server-side session check learned. The cases are kept apart because
 * they call for different responses: `no-token` / `unauthorized` mean the
 * short-lived bearer is missing or expired (the longer-lived better-auth
 * session may still be fine), while `unavailable` means the gateway could not
 * answer at all (down, 429, 5xx) and says nothing about who the caller is.
 */
export type SessionCheck =
  | { status: 'ok'; user: SessionUser }
  | { status: 'no-token' }
  | { status: 'unauthorized' }
  | { status: 'forbidden' }
  | { status: 'unavailable'; detail: string };

/**
 * How long one request's server-side access checks wait for the gateway, together. A render that
 * gates on the answer must not hang behind a gateway that accepted the connection but never
 * answers: past this, the check reads as `unavailable` (the page says it could not verify access and
 * offers a reload), never as allowed and never as a 403 refusal.
 */
export const GATEWAY_CHECK_TIMEOUT_MS = 5_000;

type Unavailable = { status: 'unavailable'; detail: string };

const TIMED_OUT: Unavailable = {
  detail: 'The gateway did not answer in time.',
  status: 'unavailable',
};

/**
 * One deadline per request, started by its first gateway read and shared by the rest (the session,
 * then the permissions or usage scopes), so the checks together wait at most
 * {@link GATEWAY_CHECK_TIMEOUT_MS}, not that much each.
 */
const requestDeadline = cache((): AbortSignal => AbortSignal.timeout(GATEWAY_CHECK_TIMEOUT_MS));

/**
 * GET a gateway route with the caller's bearer, bounded by the request's deadline. The signal also
 * bounds reading the body ({@link readJson}). A failure to connect or a timeout is returned as an
 * `unavailable` result rather than thrown.
 */
async function gatewayGet(
  path: string,
  token: string | undefined
): Promise<Response | Unavailable> {
  try {
    return await fetch(`${apiInternalUrl()}${path}`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` },
      signal: requestDeadline(),
    });
  } catch (err) {
    return isTimeout(err)
      ? TIMED_OUT
      : { detail: 'The gateway is unreachable.', status: 'unavailable' };
  }
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

/**
 * Parse a JSON body: `{ body }`, with `body` null when it is not JSON, or the timeout's
 * `unavailable` when the deadline elapsed while it was read.
 */
async function readJson<T>(res: Response): Promise<{ body: T | null } | Unavailable> {
  try {
    return { body: (await res.json()) as T };
  } catch (err) {
    return isTimeout(err) ? TIMED_OUT : { body: null };
  }
}

// Memoized per request: a layout and a page below it both ask, and the gateway is asked once.
export const checkSession = cache(async (): Promise<SessionCheck> => {
  const cookieStore = await cookies();
  const token = cookieStore.get(COOKIE_ACCESS_TOKEN)?.value;

  if (!token) {
    return { status: 'no-token' };
  }

  // Server-side: this runs inside the web container, where the browser-facing
  // API URL (often http://localhost:8080) points at the container's own
  // loopback. API_INTERNAL_URL names the gateway on the compose network.
  const res = await gatewayGet('/api/v1/auth/me', token);
  if (!(res instanceof Response)) {
    return res;
  }

  if (res.status === 401) {
    return { status: 'unauthorized' };
  }
  if (res.status === 403) {
    return { status: 'forbidden' };
  }
  if (!res.ok) {
    return { detail: `The gateway answered HTTP ${res.status}.`, status: 'unavailable' };
  }

  const json = await readJson<{ data?: unknown }>(res);
  if ('status' in json) {
    return json;
  }
  const user = json.body?.data as SessionUser | undefined;

  if (!user || typeof user.role !== 'string') {
    return { detail: 'The gateway returned an unexpected response.', status: 'unavailable' };
  }

  return { status: 'ok', user };
});

export async function getSession(): Promise<SessionUser | null> {
  const result = await checkSession();
  return result.status === 'ok' ? result.user : null;
}

/**
 * Where to send a request whose bearer is missing or expired. The access-token
 * cookie lives an hour; the better-auth session (signalled by the marker
 * cookie) lives a week. When the marker is present the session is probably
 * still good, so route through the login page's bridge, which re-mints the
 * bearer from the session and returns to `path` — instead of bouncing the user
 * to `/` as if they lacked the role.
 */
async function reauthUrl(): Promise<string> {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()]);
  // The login page runs `redirect` through safeRedirectPath before using it.
  const path = `${headerStore.get(PATHNAME_HEADER) ?? '/'}${headerStore.get(SEARCH_HEADER) ?? ''}`;
  const params = new URLSearchParams({ redirect: path });
  if (cookieStore.get(COOKIE_SESSION_MARKER)?.value) {
    params.set('bridge', '1');
    params.set('reauth', '1');
  }
  return `/login?${params.toString()}`;
}

export type RoleCheck =
  | { status: 'ok'; user: SessionUser }
  | { status: 'unavailable'; detail: string };

/** {@link RoleCheck}, plus a signed-in person who lacks the page's access. */
export type AccessCheck = RoleCheck | { status: 'denied'; access: Access; user: SessionUser };

/**
 * Gate a server-rendered subtree on `access`: any signed-in person, a platform administrator, or a
 * capability of the catalog held anywhere. What is held comes from the gateway's effective
 * permissions (`GET /api/v1/me/permissions`), never from the role in the session. Redirects to the
 * login bridge when the bearer is missing/expired and to `/` when the account is inactive (Home
 * then explains why). Returns `denied` when the caller is signed in but lacks the access, for the
 * caller to answer with `forbidden()` (HTTP 403 and the nearest `forbidden.tsx`), and
 * `unavailable` when the gateway could not be asked, so an outage is not dressed up as "you are not allowed here". The gateway still checks
 * every request the page makes.
 */
export async function requireAccess(access: Access): Promise<AccessCheck> {
  const result = await requireActiveSession();
  if (result.status !== 'ok' || access === 'any') {
    return result;
  }
  const token = (await cookies()).get(COOKIE_ACCESS_TOKEN)?.value;
  const res = await gatewayGet('/api/v1/me/permissions', token);
  if (!(res instanceof Response)) {
    return res;
  }
  if (!res.ok) {
    return { detail: `The gateway answered HTTP ${res.status}.`, status: 'unavailable' };
  }
  const read = await readJson<Permissions>(res);
  if ('status' in read) {
    return read;
  }
  const perms = read.body;
  if (!perms || !Array.isArray(perms.platformCapabilities)) {
    return { detail: 'The gateway returned an unexpected response.', status: 'unavailable' };
  }
  if (!holdsAccess(perms, access)) {
    return { access, status: 'denied', user: result.user };
  }
  return result;
}

/** The redirects every gate shares: signed in, active, and the gateway answered. */
async function requireActiveSession(): Promise<RoleCheck> {
  const result = await checkSession();

  if (result.status === 'no-token' || result.status === 'unauthorized') {
    redirect(await reauthUrl());
  }
  if (result.status === 'forbidden') {
    redirect('/');
  }
  if (result.status === 'unavailable') {
    return result;
  }
  if (!result.user.isActive) {
    // Home explains it, as it does for a missing role.
    const headerStore = await headers();
    redirect(deniedReasonHref(headerStore.get(PATHNAME_HEADER) ?? '/', 'inactive'));
  }
  return result;
}

/**
 * Gate a server-rendered subtree on holding at least one LLM-usage scope — the
 * platform, a team the caller leads, or an organization they administer. The
 * platform role alone does not decide it: a team LEAD by membership may hold a
 * lower one. Same redirect and `unavailable` behaviour as {@link requireAccess};
 * the gateway still checks the scope of every report it serves.
 */
export async function requireUsageScope(): Promise<RoleCheck> {
  const result = await requireActiveSession();
  if (result.status !== 'ok') {
    return result;
  }
  const token = (await cookies()).get(COOKIE_ACCESS_TOKEN)?.value;
  const res = await gatewayGet('/api/v1/platform/usage/scopes', token);
  if (!(res instanceof Response)) {
    return res;
  }
  if (!res.ok) {
    return { detail: `The gateway answered HTTP ${res.status}.`, status: 'unavailable' };
  }
  const json = await readJson<{
    data?: { platform?: boolean; teams?: unknown[]; orgs?: unknown[] };
  }>(res);
  if ('status' in json) {
    return json;
  }
  const scopes = json.body?.data;
  if (!scopes) {
    return { detail: 'The gateway returned an unexpected response.', status: 'unavailable' };
  }
  if (!(scopes.platform || scopes.teams?.length || scopes.orgs?.length)) {
    const headerStore = await headers();
    redirect(deniedReasonHref(headerStore.get(PATHNAME_HEADER) ?? '/', 'usage'));
  }
  return result;
}
