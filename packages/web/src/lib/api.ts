import { API_BASE, COOKIE_ACCESS_TOKEN, COOKIE_SESSION_MARKER } from './config';
import { gatewayUnreachableMessage } from './networkErrors';
import { refusalMessage } from './refusalMessage';
import {
  MAX_INLINE_RETRIES,
  MAX_INLINE_RETRY_WAIT_MS,
  parseRetryAfterMs,
  whileServerBusy,
} from './serverBusy';
import { isRecord } from './utils';

function hasSessionMarkerCookie(): boolean {
  if (typeof document === 'undefined') {
    return false;
  }
  return document.cookie
    .split(';')
    .some((c) => c.trim().startsWith(`${COOKIE_SESSION_MARKER}=`) && !c.trim().endsWith('='));
}

/** Pages that are reachable signed out; a 401 there must not redirect. */
function isOnPublicAuthPage(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  const { pathname } = window.location;
  return ['/login', '/reset-password'].some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * A non-2xx gateway response. Extends `Error` with the message as before, so
 * every existing `errMsg(err)` caller is unchanged, and adds the HTTP status and
 * the gateway's machine-readable `error.code` for callers that branch on it.
 */
/** What a session-token refresh found: a new token, a refused session, or no answer at all. */
type RefreshOutcome = 'ok' | 'denied' | 'unavailable';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  /** The gateway's `error.details`, when it sends some (e.g. the names behind a 409). Untrusted. */
  readonly details: unknown;
  /** The capability key a 403 `FORBIDDEN` names in `error.missing`; null otherwise. */
  readonly missing: string | null;
  /**
   * Addresses the gateway names beside a string-form error (e.g. recipients that are not members
   * of the scope). Untrusted; null when the response named none.
   */
  readonly offendingAddresses: string[] | null;
  /** Opted-out addresses a write must confirm before re-adding; null when none were named. Untrusted. */
  readonly optedOutAddresses: string[] | null;
  /**
   * The per-repository refusals a multi-repository launch route attaches to a 403
   * (`error.reasons`); empty when the response named none. Untrusted.
   */
  readonly reasons: { repo: string; reason: string }[];
  /** The wait a 429's `Retry-After` header asks for, in ms; null when it named none. */
  retryAfterMs: number | null = null;

  constructor(
    message: string,
    status: number,
    code: string | null,
    details?: unknown,
    addresses?: { offendingAddresses?: string[]; optedOutAddresses?: string[] },
    reasons?: unknown,
    missing?: string | null
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.missing = missing ?? null;
    this.offendingAddresses = addresses?.offendingAddresses ?? null;
    this.optedOutAddresses = addresses?.optedOutAddresses ?? null;
    this.reasons = refusalReasons(reasons);
  }
}

/** The `{ repo, reason }` string pairs of an error body's `reasons`; anything else is dropped. */
function refusalReasons(value: unknown): { repo: string; reason: string }[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) =>
    isRecord(item) && typeof item.repo === 'string' && typeof item.reason === 'string'
      ? [{ reason: item.reason, repo: item.repo }]
      : []
  );
}

/** The string-array fields a gateway may attach to an error body; anything else is dropped. */
function addressList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : undefined;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * `fetch`, replaying a request the gateway's rate limiter refused (429 with a short
 * `Retry-After`). The limiter rejects before any handler runs, so a replay never repeats a
 * write. A 429 that names no wait, or a long one, is handed on for the caller to report.
 */
export async function sendWithRateLimitRetry(url: string, init: RequestInit): Promise<Response> {
  let response = await fetch(url, init);
  for (let attempt = 0; attempt < MAX_INLINE_RETRIES && response.status === 429; attempt++) {
    const waitMs = parseRetryAfterMs(response.headers.get('retry-after'));
    if (waitMs === null || waitMs > MAX_INLINE_RETRY_WAIT_MS) {
      break;
    }
    await whileServerBusy(() => sleep(Math.max(waitMs, 250)));
    response = await fetch(url, init);
  }
  return response;
}

export class ApiClient {
  private accessToken: string | null = null;
  private refreshPromise: Promise<RefreshOutcome> | null = null;
  private tokenGeneration = 0;

  setToken(token: string) {
    this.accessToken = token;
    this.tokenGeneration++;
    if (typeof window !== 'undefined') {
      // Mirror authStore's session marker: on https the cookie must not travel
      // over plain http.
      const secure = window.location.protocol === 'https:' ? '; Secure' : '';
      // biome-ignore lint/suspicious/noDocumentCookie: middleware-visible bearer token cookie for server-side admin guards.
      document.cookie = `${COOKIE_ACCESS_TOKEN}=${encodeURIComponent(token)}; path=/; max-age=3600; SameSite=Lax${secure}`;
    }
  }

  getToken(): string | null {
    return this.accessToken;
  }

  /**
   * Proactively exchange the better-auth session for a JWT and persist it in the
   * middleware-visible cookie. Useful on initial page load before the first
   * /api/v1/* call would otherwise trigger a lazy refresh.
   */
  refreshToken(): Promise<boolean> {
    return this.tryRefresh();
  }

  clearToken() {
    this.accessToken = null;
    this.tokenGeneration++;
    this.refreshPromise = null;
    if (typeof window !== 'undefined') {
      // biome-ignore lint/suspicious/noDocumentCookie: clears the middleware-visible cookie on sign-out
      document.cookie = `${COOKIE_ACCESS_TOKEN}=; path=/; max-age=0`;
    }
  }

  /** `inspect` sees the successful response (its headers) before the body is parsed. */
  async fetch<T>(
    path: string,
    options: RequestInit = {},
    inspect?: (res: Response) => void
  ): Promise<T> {
    const token = this.getToken();
    const headers: Record<string, string> = {
      // Only label a body that exists. Fastify rejects a JSON content-type
      // with an empty body (400 "Body cannot be empty"), which made every
      // DELETE from the dashboard fail against the real gateway.
      ...(options.body !== undefined && options.body !== null
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...((options.headers as Record<string, string>) ?? {}),
    };

    // `credentials: 'include'` sends the better-auth session cookie cross-
    // origin. The gateway's requireAuth tries the Authorization header first
    // (legacy JWT / PAT path) and falls back to the session cookie — so this
    // wrapper supports both auth modes without per-call branching.
    let response: Response;
    try {
      response = await sendWithRateLimitRetry(`${API_BASE}${path}`, {
        ...options,
        credentials: 'include',
        headers,
      });
    } catch (err) {
      // Network-level failure (gateway down, CORS rejected, DNS failure, …)
      // Rewrap with a message that says exactly what wasn't reachable.
      const friendly = gatewayUnreachableMessage(err, API_BASE);
      if (friendly) {
        throw new Error(friendly);
      }
      throw err;
    }

    if (response.status === 401) {
      // Only attempt JWT refresh when this request carried a token — a 401 on a
      // login attempt (wrong credentials) should surface as a normal API error
      // rather than triggering a redirect loop.
      if (token) {
        const refreshed = await this.tryRefreshOutcome();
        if (refreshed === 'unavailable') {
          // The gateway could not answer (rate limit, 5xx, network): that says nothing about
          // whether the session is still valid, so report the failure, never a sign-out.
          throw new ApiError('The server is busy. Try again in a moment.', 503, null);
        }
        if (refreshed === 'ok') {
          headers.Authorization = `Bearer ${this.accessToken}`;
          const retryResponse = await sendWithRateLimitRetry(`${API_BASE}${path}`, {
            ...options,
            credentials: 'include',
            headers,
          });
          // A 401 on the retry means the new token was also rejected — log out.
          if (retryResponse.status === 401) {
            this.expireSession();
          }
          if (!retryResponse.ok) {
            throw await this.toApiError(retryResponse);
          }
          inspect?.(retryResponse);
          return this.parseBody<T>(retryResponse);
        }
      }
      // JWT refresh failed or request used BetterAuth session only — session is gone.
      this.expireSession();
    }

    if (!response.ok) {
      throw await this.toApiError(response);
    }

    inspect?.(response);
    return this.parseBody<T>(response);
  }

  async download(path: string): Promise<Blob> {
    const token = this.getToken();
    const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
    let response = await sendWithRateLimitRetry(`${API_BASE}${path}`, {
      credentials: 'include',
      headers,
    });
    let refresh: RefreshOutcome = 'denied';
    if (response.status === 401 && token) {
      refresh = await this.tryRefreshOutcome();
      if (refresh === 'ok') {
        headers.Authorization = `Bearer ${this.accessToken}`;
        response = await sendWithRateLimitRetry(`${API_BASE}${path}`, {
          credentials: 'include',
          headers,
        });
      }
    }
    if (response.status === 401 && refresh !== 'unavailable') {
      this.expireSession();
    }
    if (!response.ok) {
      throw await this.toApiError(response);
    }
    return response.blob();
  }

  /**
   * Several gateway DELETE routes answer `204 No Content`. Calling `.json()` on
   * an empty body throws, which would reject the mutation *after* the server
   * already applied it — so the caller never runs its invalidation. Treat an
   * empty response as `undefined` instead.
   */
  private async parseBody<T>(res: Response): Promise<T> {
    if (res.status === 204 || res.headers.get('content-length') === '0') {
      return undefined as T;
    }
    // A file route (the audit CSV) answers text, which `json()` would reject.
    if ((res.headers.get('content-type') ?? '').startsWith('text/csv')) {
      return res.text() as Promise<T>;
    }
    return res.json() as Promise<T>;
  }

  private expireSession(): never {
    // Only a caller that had a session can lose one. With neither a bearer nor
    // the better-auth marker cookie this was an anonymous request (a public
    // page such as /reset-password), and bouncing it to /login would hijack
    // the page the visitor is on.
    const hadSession = this.accessToken !== null || hasSessionMarkerCookie();
    this.clearToken();
    if (typeof window !== 'undefined' && hadSession && !isOnPublicAuthPage()) {
      const here = `${window.location.pathname}${window.location.search}`;
      window.location.href = `/login?${new URLSearchParams({ redirect: here }).toString()}`;
    }
    throw new Error(hadSession ? 'Session expired' : 'Not signed in');
  }

  private async toApiError(res: Response): Promise<ApiError> {
    const body: unknown = await res.json().catch(() => ({}));
    const bodyError = isRecord(body) ? body.error : null;
    if (typeof bodyError === 'string') {
      const stringError = new ApiError(
        bodyError.length > 0 ? bodyError : `HTTP ${res.status}`,
        res.status,
        null,
        undefined,
        {
          offendingAddresses: addressList(isRecord(body) ? body.offendingAddresses : undefined),
          optedOutAddresses: addressList(isRecord(body) ? body.optedOutAddresses : undefined),
        }
      );
      stringError.retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
      return stringError;
    }
    const err = isRecord(bodyError) ? bodyError : null;
    const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
    const message =
      err && typeof err.message === 'string' && err.message.length > 0
        ? err.message
        : `HTTP ${res.status}`;
    const code = err && typeof err.code === 'string' ? err.code : null;
    const missing = err && typeof err.missing === 'string' ? err.missing : null;
    const apiError = new ApiError(
      res.status === 403 && code === 'FORBIDDEN' ? refusalMessage(message, missing) : message,
      res.status,
      code,
      err?.details,
      undefined,
      err?.reasons,
      missing
    );
    apiError.retryAfterMs = retryAfterMs;
    return apiError;
  }

  private tryRefresh(): Promise<boolean> {
    return this.tryRefreshOutcome().then((outcome) => outcome === 'ok');
  }

  private tryRefreshOutcome(): Promise<RefreshOutcome> {
    if (!this.refreshPromise) {
      this.refreshPromise = this.performRefresh().finally(() => {
        this.refreshPromise = null;
      });
    }
    return this.refreshPromise;
  }

  private async performRefresh(): Promise<RefreshOutcome> {
    const generation = this.tokenGeneration;
    try {
      // ARCH-4: the legacy /auth/refresh rotation endpoint is gone. A fresh
      // bearer is minted from the live better-auth session via the bridge;
      // with no session this fails and the caller falls through to login.
      const response = await sendWithRateLimitRetry(`${API_BASE}/api/v1/auth/session-token`, {
        credentials: 'include',
        method: 'POST',
      });

      // Only a refusal of the session itself is "denied". A 429, a 5xx or a network failure
      // cannot tell whether the session is valid, and must not read as a sign-out.
      if (response.status === 429 || response.status >= 500) {
        return 'unavailable';
      }
      if (!response.ok) {
        return 'denied';
      }

      const payload: unknown = await response.json();
      if (
        !isRecord(payload) ||
        !isRecord(payload.data) ||
        typeof payload.data.accessToken !== 'string' ||
        payload.data.accessToken.length === 0
      ) {
        return 'denied';
      }
      const accessToken = payload.data.accessToken;
      // Guard against any token change (logout or fresh login) that raced this
      // in-flight request — don't overwrite a token that's newer than ours.
      if (this.tokenGeneration !== generation) {
        return 'denied';
      }
      this.setToken(accessToken);
      return 'ok';
    } catch {
      return 'unavailable';
    }
  }

  get<T>(path: string, inspect?: (res: Response) => void) {
    return this.fetch<T>(path, {}, inspect);
  }

  post<T>(path: string, body: unknown) {
    return this.fetch<T>(path, { body: JSON.stringify(body), method: 'POST' });
  }

  patch<T>(path: string, body: unknown) {
    return this.fetch<T>(path, { body: JSON.stringify(body), method: 'PATCH' });
  }

  put<T>(path: string, body: unknown) {
    return this.fetch<T>(path, { body: JSON.stringify(body), method: 'PUT' });
  }

  delete<T>(path: string) {
    return this.fetch<T>(path, { method: 'DELETE' });
  }
}

export const api = new ApiClient();
