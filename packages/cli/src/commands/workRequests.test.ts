import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REPO_PAGE_SIZE, runWorkRequestsCommand } from './workRequests.js';

const ENV = { apiUrl: 'http://gw', token: 't' };

describe('runWorkRequestsCommand', () => {
  let stderrWrites: string[];
  let stdoutWrites: string[];
  let originalErr: typeof process.stderr.write;
  let originalOut: typeof process.stdout.write;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    stderrWrites = [];
    stdoutWrites = [];
    originalErr = process.stderr.write;
    originalOut = process.stdout.write;
    process.stderr.write = ((s: string | Uint8Array) => {
      stderrWrites.push(typeof s === 'string' ? s : Buffer.from(s).toString());
      return true;
    }) as typeof process.stderr.write;
    process.stdout.write = ((s: string | Uint8Array) => {
      stdoutWrites.push(typeof s === 'string' ? s : Buffer.from(s).toString());
      return true;
    }) as typeof process.stdout.write;
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    process.stderr.write = originalErr;
    process.stdout.write = originalOut;
    globalThis.fetch = originalFetch;
  });

  it('shows help on --help', async () => {
    const code = await runWorkRequestsCommand(['--help'], ENV);
    expect(code).toBe(0);
    expect(stdoutWrites.join('')).toContain('--ticket');
  });

  it('errors when --ticket is missing', async () => {
    const code = await runWorkRequestsCommand(['--description=foo', '--repo=org/repo'], ENV);
    expect(code).toBe(1);
    expect(stderrWrites.join('')).toContain('--ticket');
  });

  it('does not require --description: the server builds the brief from the ticket', async () => {
    const reposPayload = JSON.stringify({
      data: [{ id: 'repo-1', isActive: true, organizationName: 'org', repoName: 'repo' }],
    });
    const wrPayload = JSON.stringify({
      data: { workflowIds: ['wf-1'], workRequestId: 'wr-1' },
    });
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string, init?: { body?: string }) => {
      if ((url as string).includes('/repositories')) {
        return Promise.resolve({ ok: true, status: 200, text: async () => reposPayload });
      }
      if (init?.body) {
        bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return Promise.resolve({ ok: true, status: 200, text: async () => wrPayload });
    }) as unknown as typeof fetch;

    const code = await runWorkRequestsCommand(['--ticket=T-1', '--repo=org/repo'], ENV);
    expect(code).toBe(0);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty('description');
    expect(bodies[0]).toMatchObject({ externalTicketId: 'T-1', repoIds: ['repo-1'] });
  });

  it('still requires --ticket when --description is omitted', async () => {
    const code = await runWorkRequestsCommand(['--repo=org/repo'], ENV);
    expect(code).toBe(1);
    expect(stderrWrites.join('')).toContain('--ticket');
  });

  it('prints the response warnings to stderr and still succeeds', async () => {
    const reposPayload = JSON.stringify({
      data: [{ id: 'repo-1', isActive: true, organizationName: 'org', repoName: 'repo' }],
    });
    const wrPayload = JSON.stringify({
      data: {
        warnings: [{ code: 'DESCRIPTION_INJECTION_SUSPECTED', message: 'Looks odd.' }],
        workflowIds: ['wf-1'],
        workRequestId: 'wr-1',
      },
    });
    globalThis.fetch = vi.fn().mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: async () => ((url as string).includes('/repositories') ? reposPayload : wrPayload),
      })
    ) as unknown as typeof fetch;

    const code = await runWorkRequestsCommand(
      ['--ticket=T-1', '--description=do it', '--repo=org/repo'],
      ENV
    );
    expect(code).toBe(0);
    expect(stderrWrites.join('')).toContain('Warning: Looks odd.');
    expect(stdoutWrites.join('')).toContain('Work request submitted.');
  });

  it('sends the description in the body when it is given', async () => {
    const reposPayload = JSON.stringify({
      data: [{ id: 'repo-1', isActive: true, organizationName: 'org', repoName: 'repo' }],
    });
    const wrPayload = JSON.stringify({ data: { workflowIds: ['wf-1'], workRequestId: 'wr-1' } });
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string, init?: { body?: string }) => {
      if ((url as string).includes('/repositories')) {
        return Promise.resolve({ ok: true, status: 200, text: async () => reposPayload });
      }
      if (init?.body) {
        bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return Promise.resolve({ ok: true, status: 200, text: async () => wrPayload });
    }) as unknown as typeof fetch;

    const code = await runWorkRequestsCommand(
      ['--ticket=T-1', '--description=do it', '--repo=org/repo'],
      ENV
    );
    expect(code).toBe(0);
    expect(bodies[0]).toMatchObject({ description: 'do it' });
  });

  it('errors when --repo is missing', async () => {
    const code = await runWorkRequestsCommand(['--ticket=T-1', '--description=foo'], ENV);
    expect(code).toBe(1);
    expect(stderrWrites.join('')).toContain('--repo');
  });

  it('rejects the unsupported --workflow flag instead of silently ignoring it', async () => {
    const code = await runWorkRequestsCommand(
      ['--ticket=T-1', '--description=foo', '--repo=org/repo', '--workflow=custom'],
      ENV
    );
    expect(code).toBe(1);
    expect(stderrWrites.join('')).toContain('workflows run');
  });

  it('errors when --repo format is invalid', async () => {
    const code = await runWorkRequestsCommand(
      ['--ticket=T-1', '--description=foo', '--repo=noslash'],
      ENV
    );
    expect(code).toBe(1);
    expect(stderrWrites.join('')).toContain('org/name');
  });

  it('errors when repo not found in gateway', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [] }),
    }) as unknown as typeof fetch;
    const code = await runWorkRequestsCommand(
      ['--ticket=T-1', '--description=foo', '--repo=org/repo'],
      ENV
    );
    expect(code).toBe(1);
    expect(stderrWrites.join('')).toContain('not found');
  });

  it('submits work request and prints confirmation', async () => {
    const reposPayload = JSON.stringify({
      data: [{ id: 'repo-1', isActive: true, organizationName: 'org', repoName: 'repo' }],
    });
    const teamsPayload = JSON.stringify({ data: [] });
    // Real POST /api/v1/work-requests response shape (201).
    const wrPayload = JSON.stringify({
      data: { workflowIds: ['wf-1'], workRequestId: 'wr-1' },
    });
    const calls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      calls.push(url as string);
      if ((url as string).includes('/repositories')) {
        return Promise.resolve({ ok: true, status: 200, text: async () => reposPayload });
      }
      if ((url as string).includes('/teams')) {
        return Promise.resolve({ ok: true, status: 200, text: async () => teamsPayload });
      }
      return Promise.resolve({ ok: true, status: 200, text: async () => wrPayload });
    }) as unknown as typeof fetch;

    const code = await runWorkRequestsCommand(
      ['--ticket=T-1', '--description=foo', '--repo=org/repo'],
      ENV
    );
    expect(code).toBe(0);
    const out = stdoutWrites.join('');
    expect(out).toContain('Work request submitted');
    expect(out).toContain('wr-1');
    expect(out).toContain('wf-1');
    expect(out).not.toContain('undefined');
    expect(calls.some((u) => u.includes('/work-requests'))).toBe(true);
    // The id the endpoint returns is an ActiveWorkflow id, not a run id: the
    // output must not present it as one, and must say how to find the run.
    expect(out).toContain('Active workflow: wf-1');
    expect(out).toContain('runs list --work-request-id=wr-1');
    expect(out).not.toContain('runs tail <runId>');
  });

  it('sends --egress-policy in the body only when given, and rejects other values', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Promise.resolve({
        ok: true,
        status: 201,
        text: async () =>
          JSON.stringify({ data: { workflowIds: ['wf-1'], workRequestId: 'wr-1' } }),
      });
    }) as unknown as typeof fetch;
    const base = [
      '--ticket=T-1',
      '--description=foo',
      '--repo-id=550e8400-e29b-41d4-a716-446655440000',
    ];

    expect(await runWorkRequestsCommand([...base, '--egress-policy=restricted'], ENV)).toBe(0);
    expect(bodies[0]).toMatchObject({ egressPolicy: 'restricted' });
    expect(await runWorkRequestsCommand(base, ENV)).toBe(0);
    expect(bodies[1]).not.toHaveProperty('egressPolicy');

    expect(await runWorkRequestsCommand([...base, '--egress-policy=wide'], ENV)).toBe(1);
    expect(stderrWrites.join('')).toContain(
      '--egress-policy must be one of: open, restricted, blocked'
    );
    expect(bodies).toHaveLength(2);
  });

  it('prints the gateway message for an unknown-field refusal, suggestion included', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () =>
        JSON.stringify({
          error: {
            code: 'UNKNOWN_FIELD',
            details: { fields: ['descripton'], suggestions: { descripton: 'description' } },
            message: '`descripton` is not a known field; did you mean `description`?',
          },
        }),
    }) as unknown as typeof fetch;
    const code = await runWorkRequestsCommand(
      ['--ticket=T-1', '--description=foo', '--repo-id=550e8400-e29b-41d4-a716-446655440000'],
      ENV
    );
    expect(code).toBe(2);
    expect(stderrWrites.join('')).toContain(
      'UNKNOWN_FIELD: `descripton` is not a known field; did you mean `description`?'
    );
  });

  it('rejects an empty --idempotency-key instead of silently dropping it', async () => {
    const code = await runWorkRequestsCommand(
      ['--ticket=T-1', '--description=foo', '--repo=org/repo', '--idempotency-key='],
      ENV
    );
    expect(code).toBe(1);
    expect(stderrWrites.join('')).toContain('--idempotency-key');
  });

  it('sends --idempotency-key as a header and reports a replay', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    globalThis.fetch = vi
      .fn()
      .mockImplementation((url: string, init?: { headers: Record<string, string> }) => {
        seen.push({ headers: init?.headers ?? {}, url });
        const body = url.includes('/work-requests')
          ? { data: { deduplicated: true, workflowIds: ['wf-1'], workRequestId: 'wr-1' } }
          : { data: [{ id: 'repo-1', organizationName: 'org', repoName: 'repo' }] };
        return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(body) });
      }) as unknown as typeof fetch;

    const code = await runWorkRequestsCommand(
      ['--ticket=T-1', '--description=foo', '--repo=org/repo', '--idempotency-key=abc'],
      ENV
    );
    expect(code).toBe(0);
    const post = seen.find((c) => c.url.includes('/work-requests'));
    expect(post?.headers['Idempotency-Key']).toBe('abc');
    expect(stdoutWrites.join('')).toContain('already submitted');
    expect(stdoutWrites.join('')).toContain('wr-1');
  });

  describe('after a not-actionable stop', () => {
    const posts: Array<Record<string, unknown>> = [];
    const stubGateway = (refuse: boolean) => {
      posts.length = 0;
      globalThis.fetch = vi.fn().mockImplementation((url: string, init?: { body?: string }) => {
        if (!url.includes('/work-requests')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                data: [{ id: 'repo-1', organizationName: 'org', repoName: 'repo' }],
              }),
          });
        }
        const body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
        posts.push(body);
        return Promise.resolve(
          refuse && !body.acknowledgeUnchanged
            ? {
                ok: false,
                status: 409,
                text: async () =>
                  JSON.stringify({
                    error: {
                      code: 'UNCHANGED_AFTER_NOT_ACTIONABLE',
                      details: { previousRunId: 'run-9' },
                      message: 'unchanged',
                    },
                  }),
              }
            : {
                ok: true,
                status: 201,
                text: async () =>
                  JSON.stringify({ data: { workflowIds: ['wf-1'], workRequestId: 'wr-1' } }),
              }
        );
      }) as unknown as typeof fetch;
    };
    const args = ['--ticket=T-1', '--description=foo', '--repo=org/repo'];

    it('names the earlier run and the flag that overrides the refusal', async () => {
      stubGateway(true);
      const code = await runWorkRequestsCommand(args, ENV);
      expect(code).toBe(2);
      const err = stderrWrites.join('');
      expect(err).toContain('UNCHANGED_AFTER_NOT_ACTIONABLE');
      expect(err).toContain('run-9');
      expect(err).toContain('has not changed');
      expect(err).toContain('--acknowledge-unchanged');
    });

    it('sends acknowledgeUnchanged with --acknowledge-unchanged', async () => {
      stubGateway(true);
      expect(await runWorkRequestsCommand([...args, '--acknowledge-unchanged'], ENV)).toBe(0);
      expect(posts[0]).toMatchObject({ acknowledgeUnchanged: true });
    });
  });

  it('pages through /repositories until it finds the repo', async () => {
    const filler = Array.from({ length: REPO_PAGE_SIZE }, (_, i) => ({
      id: `r-${i}`,
      organizationName: 'org',
      repoName: `other-${i}`,
    }));
    const pages: Record<string, unknown> = {
      '0': { data: filler, meta: { limit: REPO_PAGE_SIZE, offset: 0, total: REPO_PAGE_SIZE + 1 } },
      [String(REPO_PAGE_SIZE)]: {
        data: [{ id: 'repo-late', organizationName: 'Org', repoName: 'Late' }],
        meta: { limit: REPO_PAGE_SIZE, offset: REPO_PAGE_SIZE, total: REPO_PAGE_SIZE + 1 },
      },
    };
    const posted: unknown[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const u = new URL(url);
      if (u.pathname === '/api/v1/repositories') {
        const body = pages[u.searchParams.get('offset') ?? ''];
        return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(body) });
      }
      posted.push(JSON.parse(String(init?.body)));
      return Promise.resolve({
        ok: true,
        status: 201,
        text: async () =>
          JSON.stringify({ data: { workflowIds: ['aw-1'], workRequestId: 'wr-1' } }),
      });
    }) as unknown as typeof fetch;

    const code = await runWorkRequestsCommand(
      ['--ticket=T-1', '--description=foo', '--repo=org/late'],
      ENV
    );
    expect(code).toBe(0);
    expect(posted[0]).toMatchObject({ repoIds: ['repo-late'] });
  });

  it('stops paging at meta.total and reports not found', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      calls.push(url);
      return Promise.resolve({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            data: [{ id: 'r', organizationName: 'org', repoName: 'x' }],
            meta: { total: 1 },
          }),
      });
    }) as unknown as typeof fetch;
    const code = await runWorkRequestsCommand(
      ['--ticket=T-1', '--description=foo', '--repo=org/missing'],
      ENV
    );
    expect(code).toBe(1);
    expect(calls).toHaveLength(1);
  });
});
