import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * React's `cache()` memoizes only inside a server-component request; the client build vitest loads
 * is a pass-through. This stand-in gives it a request scope the tests open and close, so the
 * tests can tell "memoized per request" from "fetched every call".
 */
const request = vi.hoisted(() => ({ memo: new Map<unknown, unknown>() }));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  cache:
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    (...args: A): R => {
      if (!request.memo.has(fn)) {
        request.memo.set(fn, fn(...args));
      }
      return request.memo.get(fn) as R;
    },
}));

const cookieJar = vi.hoisted(() => ({ token: 'tok' as string | undefined }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'access_token' && cookieJar.token ? { value: cookieJar.token } : undefined,
  }),
  headers: async () => new Headers({ 'x-pathname': '/admin/users' }),
}));
const redirect = vi.hoisted(() =>
  vi.fn((to: string) => {
    throw new Error(`NEXT_REDIRECT;${to}`);
  })
);
vi.mock('next/navigation', () => ({ redirect }));
vi.mock('@/lib/env', () => ({ apiInternalUrl: () => 'http://gateway.test' }));
vi.mock('@/lib/config', () => ({
  COOKIE_ACCESS_TOKEN: 'access_token',
  COOKIE_SESSION_MARKER: 'session_marker',
  PATHNAME_HEADER: 'x-pathname',
  SEARCH_HEADER: 'x-search',
}));

const { checkSession, GATEWAY_CHECK_TIMEOUT_MS, requireAccess } = await import('./auth.server');

const user = { email: 'm@example.com', id: 'u', isActive: true, role: 'USER' };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' }, status });

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  request.memo = new Map();
  cookieJar.token = 'tok';
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  redirect.mockClear();
});

describe('checkSession', () => {
  it('asks the gateway once for two calls in one request, again in the next request', async () => {
    fetchMock.mockImplementation(async () => json({ data: user }));
    const [a, b] = await Promise.all([checkSession(), checkSession()]);
    expect(await checkSession()).toEqual(a);
    expect(a).toEqual({ status: 'ok', user });
    expect(b).toEqual(a);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    request.memo = new Map(); // the next request
    await checkSession();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('bounds the request with a timeout signal', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    fetchMock.mockImplementation(async () => json({ data: user }));
    await checkSession();
    expect(timeout).toHaveBeenCalledWith(GATEWAY_CHECK_TIMEOUT_MS);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('reads a gateway that does not answer in time as unavailable', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })
    );
    const pending = checkSession();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    expect(await pending).toEqual({
      detail: 'The gateway did not answer in time.',
      status: 'unavailable',
    });
  });
});

describe('requireAccess', () => {
  it('shares one deadline between the session and the permissions read', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/api/v1/auth/me')
        ? json({ data: user })
        : json({ orgs: [], platformCapabilities: [], teams: [] })
    );
    await requireAccess('platform-admin');
    expect(timeout).toHaveBeenCalledTimes(1);
    const [me, perms] = fetchMock.mock.calls.map((c) => (c[1] as RequestInit).signal);
    expect(me).toBeInstanceOf(AbortSignal);
    expect(perms).toBe(me);
  });

  it('reads a deadline that elapses while the body is read as a timeout', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/v1/auth/me')) {
        return json({ data: user });
      }
      const res = json({ platformCapabilities: [] });
      vi.spyOn(res, 'json').mockRejectedValue(
        new DOMException('The operation timed out.', 'TimeoutError')
      );
      return res;
    });
    expect(await requireAccess('platform-admin')).toEqual({
      detail: 'The gateway did not answer in time.',
      status: 'unavailable',
    });
  });

  it('still reads a body that is not JSON as an unexpected response', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/api/v1/auth/me') ? json({ data: user }) : new Response('<html>')
    );
    expect(await requireAccess('platform-admin')).toEqual({
      detail: 'The gateway returned an unexpected response.',
      status: 'unavailable',
    });
  });

  it('fails closed on a permissions read that times out: unavailable, not allowed or denied', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    fetchMock.mockImplementation((url: string, init: RequestInit) => {
      if (url.endsWith('/api/v1/auth/me')) {
        return Promise.resolve(json({ data: user }));
      }
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    });
    const pending = requireAccess('platform-admin');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    expect(await pending).toEqual({
      detail: 'The gateway did not answer in time.',
      status: 'unavailable',
    });
  });

  it('reads a permissions answer that lacks the access as denied', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/api/v1/auth/me')
        ? json({ data: user })
        : json({ orgs: [], platformCapabilities: [], teams: [] })
    );
    expect(await requireAccess('platform-admin')).toEqual({
      access: 'platform-admin',
      status: 'denied',
      user,
    });
    const permsInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(permsInit.signal).toBeInstanceOf(AbortSignal);
  });
});
