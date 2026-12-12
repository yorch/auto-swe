import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from './api';

describe('ApiClient request shaping', () => {
  const fetchMock = vi.fn();
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ data: { ok: true } }), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      })
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function sentHeaders(): Record<string, string> {
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    return init.headers as Record<string, string>;
  }

  it('does not label a body-less DELETE as JSON (Fastify rejects an empty JSON body)', async () => {
    const client = new ApiClient();
    client.setToken('jwt-1');
    await client.delete('/api/v1/auth/tokens/abc');
    expect(sentHeaders()['Content-Type']).toBeUndefined();
    expect(sentHeaders().Authorization).toBe('Bearer jwt-1');
  });

  it('labels POST bodies as JSON', async () => {
    const client = new ApiClient();
    await client.post('/api/v1/teams', { name: 'x' });
    expect(sentHeaders()['Content-Type']).toBe('application/json');
  });

  it('treats 204 No Content as an empty result', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const client = new ApiClient();
    await expect(client.delete('/api/v1/skills/abc')).resolves.toBeUndefined();
  });

  it('uses a string gateway error as the API error message', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Send-test is limited to once per minute' }), {
        headers: { 'content-type': 'application/json' },
        status: 429,
      })
    );
    const client = new ApiClient();

    await expect(client.get('/api/v1/report-digests/test')).rejects.toMatchObject({
      code: null,
      details: undefined,
      message: 'Send-test is limited to once per minute',
      status: 429,
    });
  });

  it('keeps the addresses a string-form gateway error names beside its message', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: 'Recipients must be active users who belong to the subscription scope',
          offendingAddresses: ['outsider@example.test'],
        }),
        { headers: { 'content-type': 'application/json' }, status: 400 }
      )
    );
    const client = new ApiClient();

    await expect(client.get('/api/v1/report-digests')).rejects.toMatchObject({
      offendingAddresses: ['outsider@example.test'],
      optedOutAddresses: null,
      status: 400,
    });
  });
});

describe('ApiClient 401 handling', () => {
  const originalFetch = globalThis.fetch;

  function stubBrowser(pathname: string, cookie: string) {
    const location = { href: `http://app${pathname}`, pathname, search: '' };
    vi.stubGlobal('window', { location });
    vi.stubGlobal('document', { cookie });
    return location;
  }

  beforeEach(() => {
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 401 })) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
  });

  it('does not redirect an anonymous visitor on a public page', async () => {
    const location = stubBrowser('/reset-password', '');
    const client = new ApiClient();
    await expect(client.get('/api/v1/approvals')).rejects.toThrow('Not signed in');
    expect(location.href).toBe('http://app/reset-password');
  });

  it('does not redirect when there never was a session, even off a public page', async () => {
    const location = stubBrowser('/runs', '');
    const client = new ApiClient();
    await expect(client.get('/api/v1/runs')).rejects.toThrow('Not signed in');
    expect(location.href).toBe('http://app/runs');
  });

  it('sends a caller whose session lapsed to /login with a return path', async () => {
    const location = stubBrowser('/runs', 'web-session-active=1');
    const client = new ApiClient();
    await expect(client.get('/api/v1/runs')).rejects.toThrow('Session expired');
    expect(location.href).toBe('/login?redirect=%2Fruns');
  });
});

describe('ApiClient rate limiting', () => {
  const originalFetch = globalThis.fetch;
  const ok = () =>
    new Response(JSON.stringify({ data: 1 }), {
      headers: { 'content-type': 'application/json' },
      status: 200,
    });
  const limited = (retryAfter: string | null) =>
    new Response(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'slow down' } }), {
      headers: retryAfter === null ? {} : { 'retry-after': retryAfter },
      status: 429,
    });

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
  });

  it('waits out a short Retry-After and replays the request', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(limited('2')).mockResolvedValueOnce(ok());
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const pending = new ApiClient().get('/api/v1/runs');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    await expect(pending).resolves.toEqual({ data: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('hands on a 429 whose wait is too long, with the wait attached', async () => {
    const fetchMock = vi.fn().mockResolvedValue(limited('45'));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(new ApiClient().get('/api/v1/runs')).rejects.toMatchObject({
      retryAfterMs: 45_000,
      status: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up after two replays', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => limited('1'));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const pending = new ApiClient().get('/api/v1/runs');
    const settled = expect(pending).rejects.toMatchObject({ status: 429 });
    await vi.advanceTimersByTimeAsync(5_000);
    await settled;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not treat a limited session-token refresh as a sign-out', async () => {
    const location = { href: 'http://app/runs', pathname: '/runs', search: '' };
    vi.stubGlobal('window', { location });
    vi.stubGlobal('document', { cookie: 'web-session-active=1' });
    const fetchMock = vi.fn(async (url: string) =>
      String(url).endsWith('/session-token') ? limited('60') : new Response('{}', { status: 401 })
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const client = new ApiClient();
    client.setToken('jwt-1');
    await expect(client.get('/api/v1/runs')).rejects.toMatchObject({ status: 503 });
    expect(location.href).toBe('http://app/runs');
    expect(client.getToken()).toBe('jwt-1');
  });
});
