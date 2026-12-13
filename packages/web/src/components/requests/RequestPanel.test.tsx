// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupFetchMock, stubDialogPrototype, withQuery } from '@/test/rtl-helpers';
import { RequestPanel, requestProgress } from './RequestPanel';

vi.mock('@/components/workflow/WorkflowDag', () => ({
  WorkflowDag: () => <div>Workflow diagram</div>,
}));
const REQUEST = '11111111-1111-4111-8111-111111111111';
const base = {
  contextSnapshot: {},
  humanSteps: [],
  result: null,
  specSnapshot: {},
  startedAt: '2026-10-01T12:00:00Z',
  steps: [],
  templateName: 'Custom',
  traces: [],
  workRequest: { description: 'Update dependencies', externalTicketId: 'DEP-1', id: REQUEST },
};
const success = {
  ...base,
  id: 'run-success',
  result: { prNumber: 7, prUrl: 'https://github.com/acme/api/pull/7' },
  status: 'SUCCESS',
  steps: [
    { attempt: 1, error: 'An old failure', id: 'recovered', nodeId: 'build', status: 'FAILED' },
    { attempt: 2, id: 'passed', nodeId: 'build', status: 'PASSED' },
  ],
};
const failed = {
  ...base,
  id: 'run-failed',
  status: 'FAILED',
  steps: [
    {
      attempt: 1,
      error: 'CI failed on the old attempt',
      id: 'failure',
      nodeId: 'build',
      status: 'FAILED',
    },
  ],
};
function gateway() {
  return setupFetchMock({
    'GET /api/v1/human-steps': () => ({ data: [] }),
    'GET /api/v1/workflow-runs': () => ({
      data: [success, failed],
      meta: { limit: 20, offset: 0, total: 2 },
    }),
    'GET /api/v1/workflow-runs/requests': () => ({
      data: [],
      meta: { limit: 1, offset: 0, total: 0 },
    }),
    'GET /api/v1/workflow-runs/run-failed': () => ({ data: failed }),
    'GET /api/v1/workflow-runs/run-success': () => ({ data: success }),
  });
}
beforeEach(stubDialogPrototype);
afterEach(() => vi.unstubAllGlobals());

describe('request side panel', () => {
  it('names the matching setup blocker on the request blocker line', async () => {
    const setupRun = {
      ...failed,
      contextSnapshot: { request: { repoId: 'repo-setup' } },
      steps: [{ ...failed.steps[0], error: 'WORKSPACE_SETUP_FAILED: missing foo' }],
      workflowId: 'workflow-setup',
    };
    setupFetchMock({
      'GET /api/v1/human-steps': () => ({ data: [] }),
      'GET /api/v1/repositories/repo-setup/setup-blockers': () => ({
        blockers: [
          {
            id: 'blocker',
            kind: 'missing_tool',
            lastWorkflowId: 'workflow-setup',
            remedy: 'Install foo in the workspace image.',
            subject: 'foo',
          },
        ],
      }),
      'GET /api/v1/workflow-runs': () => ({ data: [setupRun], meta: { total: 1 } }),
      'GET /api/v1/workflow-runs/requests': () => ({ data: [], meta: { total: 0 } }),
      'GET /api/v1/workflow-runs/run-failed': () => ({ data: setupRun }),
    });
    render(withQuery(<RequestPanel onClose={vi.fn()} requestId={REQUEST} />));
    expect(await screen.findByText('Blocker: Missing tool')).toBeTruthy();
    expect(screen.getByText('Install foo in the workspace image.')).toBeTruthy();
    expect(screen.getByText('WORKSPACE_SETUP_FAILED: missing foo')).toBeTruthy();
  });

  it('waits for a queued review request without reading its reserved run, then shows the execution', async () => {
    let started = false;
    const fetch = setupFetchMock({
      'GET /api/v1/human-steps': () => ({ data: [] }),
      'GET /api/v1/workflow-runs': () => ({
        data: started ? [{ ...success, id: 'review-1' }] : [],
        meta: { limit: 20, offset: 0, total: started ? 1 : 0 },
      }),
      'GET /api/v1/workflow-runs/requests': () => ({ data: [], meta: { total: 0 } }),
      'GET /api/v1/workflow-runs/review-1': () => ({ data: { ...success, id: 'review-1' } }),
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <RequestPanel onClose={vi.fn()} requestId={REQUEST} />
      </QueryClientProvider>
    );
    await screen.findByText(/No visible attempts yet/);
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/workflow-runs/review-1'))).toBe(
      false
    );
    expect(screen.queryByText(/Could not load/)).toBeNull();
    started = true;
    await act(async () => {
      await qc.invalidateQueries();
    });
    const link = await screen.findByRole('link', { name: /Open full diagnostics/ });
    expect(link.getAttribute('href')).toBe('/runs/review-1');
    expect(screen.queryByText(/No visible attempts yet/)).toBeNull();
  });

  it('leads with the latest result and does not resurrect a recovered step failure', async () => {
    const spy = gateway();
    render(withQuery(<RequestPanel onClose={vi.fn()} requestId={REQUEST} />));
    expect(await screen.findByText('Review PR #7')).toBeTruthy();
    expect(screen.queryByText('An old failure')).toBeNull();
    expect(screen.queryByText('CI failed on the old attempt')).toBeNull();
    const link = screen.getByRole('link', { name: /Open full diagnostics/ });
    expect(link.getAttribute('href')).toBe('/runs/run-success');
    const calls = spy.mock.calls.map(([url]) => String(url));
    expect(calls.some((url) => url.includes('human-steps?runId=run-success'))).toBe(true);
    expect(calls.some((url) => url.includes('includeTraces=true'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Previous.*failed/i }));
    expect(await screen.findByText('CI failed on the old attempt')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry with instructions' })).toBeNull();
  });

  it('starts one retry with instructions and follows the returned execution', async () => {
    let retried = false;
    const next = { ...success, id: 'run-retry', workflowId: 'wf-retry' };
    const spy = setupFetchMock({
      'GET /api/v1/human-steps': () => ({ data: [] }),
      'GET /api/v1/workflow-runs': () => ({
        data: retried ? [next, failed] : [failed],
        meta: { total: retried ? 2 : 1 },
      }),
      'GET /api/v1/workflow-runs/requests': () => ({ data: [], meta: { total: 0 } }),
      'GET /api/v1/workflow-runs/run-failed': () => ({ data: failed }),
      'GET /api/v1/workflow-runs/run-retry': () => ({ data: next }),
      [`POST /api/v1/work-requests/${REQUEST}/retry`]: () => {
        retried = true;
        return {
          data: { temporalWorkflowId: 'wf-retry', workflowIds: ['ledger'], workRequestId: REQUEST },
        };
      },
    });
    render(withQuery(<RequestPanel onClose={vi.fn()} requestId={REQUEST} />));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry with instructions' }));
    fireEvent.change(screen.getByLabelText('Additional instructions'), {
      target: { value: 'Check CI before publishing' },
    });
    const launch = screen.getByRole('button', { name: 'Start attempt' });
    fireEvent.click(launch);
    fireEvent.click(launch);
    await waitFor(() =>
      expect(screen.getByRole('link', { name: /Open full diagnostics/ }).getAttribute('href')).toBe(
        '/runs/run-retry'
      )
    );
    const writes = spy.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0][1]?.body as string)).toEqual({
      instructions: 'Check CI before publishing',
    });
  });

  it('offers a plain retry, with no instructions, for a failure instructions cannot fix', async () => {
    const config = {
      ...failed,
      steps: [{ ...failed.steps[0], error: 'CONFIG_MISSING: GitHub token not configured.' }],
    };
    let retried = false;
    const next = { ...success, id: 'run-retry', workflowId: 'wf-retry' };
    const spy = setupFetchMock({
      'GET /api/v1/human-steps': () => ({ data: [] }),
      'GET /api/v1/workflow-runs': () => ({
        data: retried ? [next, config] : [config],
        meta: { total: retried ? 2 : 1 },
      }),
      'GET /api/v1/workflow-runs/requests': () => ({ data: [], meta: { total: 0 } }),
      'GET /api/v1/workflow-runs/run-failed': () => ({ data: config }),
      'GET /api/v1/workflow-runs/run-retry': () => ({ data: next }),
      [`POST /api/v1/work-requests/${REQUEST}/retry`]: () => {
        retried = true;
        return {
          data: { temporalWorkflowId: 'wf-retry', workflowIds: ['ledger'], workRequestId: REQUEST },
        };
      },
    });
    render(withQuery(<RequestPanel onClose={vi.fn()} requestId={REQUEST} />));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect((retry as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Retry with instructions' })).toBeNull();
    expect(screen.getByText(/No GitHub token or App installation is configured/)).toBeTruthy();
    // Launch preflight checks a missing git credential, so the retry is refused, not started.
    expect(screen.getByText(/is refused with the reason/)).toBeTruthy();
    expect(screen.queryByText(/fails the same way until the cause is fixed/)).toBeNull();
    // The reader holds no integrations capability: told whom to ask, never linked to Admin.
    expect(screen.getByText(/Ask a platform admin to add the missing configuration/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open Integrations' })).toBeNull();
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole('link', { name: /Open full diagnostics/ }).getAttribute('href')).toBe(
        '/runs/run-retry'
      )
    );
    expect(screen.queryByLabelText('Additional instructions')).toBeNull();
    const writes = spy.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0][1]?.body as string)).toEqual({});
  });

  it("words the gateway's preflight refusal when the cause is still there", async () => {
    const config = {
      ...failed,
      steps: [{ ...failed.steps[0], error: 'CONFIG_MISSING: GitHub token not configured.' }],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), {
            headers: { 'content-type': 'application/json' },
            status,
          });
        if (init?.method === 'POST') {
          return json(
            {
              error: {
                code: 'PREFLIGHT_FAILED',
                details: {
                  issues: [
                    {
                      action: 'Ask a platform admin to add it.',
                      code: 'GITHUB_NOT_CONFIGURED',
                      message: 'No GitHub credential is configured.',
                    },
                  ],
                },
                message: 'Launch preflight failed',
              },
            },
            422
          );
        }
        if (url.includes('/workflow-runs/run-failed')) {
          return json({ data: config });
        }
        if (url.includes('/workflow-runs/requests')) {
          return json({ data: [], meta: { total: 0 } });
        }
        if (url.includes('/workflow-runs')) {
          return json({ data: [config], meta: { total: 1 } });
        }
        return json({ data: [] });
      })
    );
    render(withQuery(<RequestPanel onClose={vi.fn()} requestId={REQUEST} />));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    const alert = await screen.findByText(/Retry failed: This run can't start/);
    expect(alert.parentElement?.textContent).toContain('No GitHub credential is configured.');
    expect(alert.parentElement?.textContent).toContain('Ask a platform admin to add it.');
  });

  it('offers no retry at all for a failure nothing can fix', async () => {
    const permanent = {
      ...failed,
      steps: [{ ...failed.steps[0], error: 'SCM_PROVIDER_UNSUPPORTED: no' }],
    };
    setupFetchMock({
      'GET /api/v1/human-steps': () => ({ data: [] }),
      'GET /api/v1/workflow-runs': () => ({ data: [permanent], meta: { total: 1 } }),
      'GET /api/v1/workflow-runs/requests': () => ({ data: [], meta: { total: 0 } }),
      'GET /api/v1/workflow-runs/run-failed': () => ({ data: permanent }),
    });
    render(withQuery(<RequestPanel onClose={vi.fn()} requestId={REQUEST} />));
    expect(await screen.findByText(/so no retry is offered/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry with instructions' })).toBeNull();
  });

  it('says a retry is refused up front only where it is', async () => {
    const mismatch = {
      ...failed,
      steps: [{ ...failed.steps[0], error: 'REPO_CREDENTIAL_HOST_MISMATCH: x' }],
    };
    setupFetchMock({
      'GET /api/v1/human-steps': () => ({ data: [] }),
      'GET /api/v1/workflow-runs': () => ({ data: [mismatch], meta: { total: 1 } }),
      'GET /api/v1/workflow-runs/requests': () => ({ data: [], meta: { total: 0 } }),
      'GET /api/v1/workflow-runs/run-failed': () => ({ data: mismatch }),
    });
    render(withQuery(<RequestPanel onClose={vi.fn()} requestId={REQUEST} />));
    expect(await screen.findByText(/is refused with the reason while the cause/)).toBeTruthy();
  });

  it.each([
    ['MODEL_UNPRICED: x', 'a cause nothing checks first'],
    [
      'AGENT_RUNS_DISABLED: x',
      'the agent-runs switch on a template run, whose retry does not check it',
    ],
  ])('says a retry of %s starts an attempt that fails the same way (%s)', async (error) => {
    const run = { ...failed, steps: [{ ...failed.steps[0], error }] };
    setupFetchMock({
      'GET /api/v1/human-steps': () => ({ data: [] }),
      'GET /api/v1/workflow-runs': () => ({ data: [run], meta: { total: 1 } }),
      'GET /api/v1/workflow-runs/requests': () => ({ data: [], meta: { total: 0 } }),
      'GET /api/v1/workflow-runs/run-failed': () => ({ data: run }),
    });
    render(withQuery(<RequestPanel onClose={vi.fn()} requestId={REQUEST} />));
    expect(await screen.findByText(/fails the same way until the cause is fixed/)).toBeTruthy();
    expect(screen.queryByText(/is refused with the reason/)).toBeNull();
  });

  it('offers Run anyway after an unchanged-request refusal of the plain retry', async () => {
    const config = {
      ...failed,
      steps: [{ ...failed.steps[0], error: 'CONFIG_MISSING: x' }],
    };
    const bodies: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), {
            headers: { 'content-type': 'application/json' },
            status,
          });
        if (init?.method === 'POST') {
          bodies.push(JSON.parse(String(init.body)));
          return bodies.length === 1
            ? json(
                {
                  error: {
                    code: 'UNCHANGED_AFTER_NOT_ACTIONABLE',
                    details: { previousRunId: 'run-failed' },
                    message: 'm',
                  },
                },
                409
              )
            : json({ data: { temporalWorkflowId: 'wf', workflowIds: [], workRequestId: REQUEST } });
        }
        if (url.includes('/workflow-runs/run-failed')) {
          return json({ data: config });
        }
        if (url.includes('/workflow-runs/requests')) {
          return json({ data: [], meta: { total: 0 } });
        }
        if (url.includes('/workflow-runs')) {
          return json({ data: [config], meta: { total: 1 } });
        }
        return json({ data: [] });
      })
    );
    render(withQuery(<RequestPanel onClose={vi.fn()} requestId={REQUEST} />));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    const runAnyway = await screen.findByRole('button', { name: 'Run anyway' });
    expect(screen.getByRole('link', { name: 'View the earlier run' })).toBeTruthy();
    fireEvent.click(runAnyway);
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies).toEqual([{}, { acknowledgeUnchanged: true }]);
  });

  it('asks before a plain retry of an agent run that delivers, then calls the rerun endpoint', async () => {
    const agentFailed = {
      ...failed,
      contextSnapshot: { request: { payload: { deliver: 'draft_pr' } } },
      isAgentRun: true,
      steps: [{ ...failed.steps[0], error: 'CONFIG_MISSING: x' }],
    };
    const spy = setupFetchMock({
      'GET /api/v1/human-steps': () => ({ data: [] }),
      'GET /api/v1/workflow-runs': () => ({ data: [agentFailed], meta: { total: 1 } }),
      'GET /api/v1/workflow-runs/requests': () => ({ data: [], meta: { total: 0 } }),
      'GET /api/v1/workflow-runs/run-failed': () => ({ data: agentFailed }),
      [`POST /api/v1/agent-runs/${REQUEST}/rerun`]: () => ({
        data: { temporalWorkflowId: 'wf-agent', workRequestId: REQUEST },
      }),
    });
    render(withQuery(<RequestPanel onClose={vi.fn()} requestId={REQUEST} />));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(spy.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    await screen.findByText('Retry this agent run?');
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry' }).at(-1) as HTMLElement);
    await waitFor(() =>
      expect(spy.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true)
    );
    const [, init] = spy.mock.calls.find(([, i]) => i?.method === 'POST') ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({});
    expect(JSON.stringify(init?.headers)).toMatch(/Idempotency-Key/i);
  });

  it('keeps Retry with instructions for a push-policy failure', async () => {
    const pushPolicy = {
      ...failed,
      steps: [{ ...failed.steps[0], error: 'AGENT_RUN_PUSH_POLICY: pushing is not allowed' }],
    };
    setupFetchMock({
      'GET /api/v1/human-steps': () => ({ data: [] }),
      'GET /api/v1/workflow-runs': () => ({ data: [pushPolicy], meta: { total: 1 } }),
      'GET /api/v1/workflow-runs/requests': () => ({ data: [], meta: { total: 0 } }),
      'GET /api/v1/workflow-runs/run-failed': () => ({ data: pushPolicy }),
    });
    render(withQuery(<RequestPanel onClose={vi.fn()} requestId={REQUEST} />));
    const retry = await screen.findByRole('button', { name: 'Retry with instructions' });
    expect((retry as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('shows query failures instead of claiming a request has no attempts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { message: 'Unavailable' } }), { status: 503 })
      )
    );
    render(withQuery(<RequestPanel onClose={vi.fn()} requestId={REQUEST} />));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('Could not load request attempts')
    );
    expect(screen.queryByText(/No visible attempts yet/)).toBeNull();
  });
});

describe('requestProgress', () => {
  it('does not read a run that has done 2 of 12 steps as 2 of 2', () => {
    const p = requestProgress({ passed: 2, recorded: 2, running: true, specStepTotal: 12 });
    expect(p.label).toBe('2 steps completed, of up to 12.');
    expect(p.fraction).toBeCloseTo(2 / 12);
  });

  it('states only the count when the workflow total is unknown', () => {
    const p = requestProgress({ passed: 1, recorded: 1, running: true, specStepTotal: 0 });
    expect(p).toEqual({ fraction: 0, label: '1 step completed so far.' });
  });

  it('measures a finished run against the steps it recorded', () => {
    const p = requestProgress({ passed: 3, recorded: 4, running: false, specStepTotal: 12 });
    expect(p).toEqual({ fraction: 0.75, label: '3 of 4 steps passed.' });
  });
});

describe('request side panel naming', () => {
  it('names the dialog after the request once it has loaded', async () => {
    gateway();
    render(withQuery(<RequestPanel onClose={vi.fn()} requestId={REQUEST} />));
    await screen.findByText('Review PR #7');
    expect(document.querySelector('dialog')?.getAttribute('aria-label')).toBe(
      'Request: Update dependencies'
    );
  });
});
