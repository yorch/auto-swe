// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_RUN_MAX_PROMPT_CHARS } from '@/lib/agentRun';
import { withQuery } from '@/test/rtl-helpers';
import { AgentRunForm } from './AgentRunForm';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const REPO = {
  _count: { activeWorkflows: 0 },
  id: 'repo-1',
  organizationName: 'acme',
  repoName: 'api',
  team: { id: 't1', name: 'platform', slug: 'platform' },
  type: 'git_repo',
};
const NOT_GIT = { ...REPO, id: 'mcp-1', name: 'My MCP', type: 'mcp' };

const AGENTS = [
  {
    description: 'Writes content',
    key: 'contentWriter',
    name: 'Content writer',
    pinnableVersions: [3, 2],
    scope: 'GLOBAL',
    version: 3,
  },
];

const LIMITS = {
  concurrency: { global: 4, perTeam: 2 },
  enabled: true,
  maxSteps: { ceiling: 50, max: 500, min: 1 },
  maxWallClockSeconds: { ceiling: 1800, max: 14400, min: 60 },
};

const ADVERSARY_AGENTS = [{ ...AGENTS[0], adversary: { key: 'adversarialReviewer', rounds: 3 } }];
const MODELS = ['openai/gpt-6-astra', 'google/gemini-3.1-pro-preview'];

interface Stub {
  agents?: unknown;
  secondRepo?: boolean;
  /** The caller's team may see `repo-2` but not launch on it. */
  viewOnly?: boolean;
  /** Read per request: the owner's budget has run out for `repo-1`. */
  overBudget?: boolean;
  limits?: unknown;
  /** The limits request fails, as a gateway outage would. */
  limitsFail?: boolean;
  launch?: () => Response;
}

function stubGateway(stub: Stub = {}) {
  const launches: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      headers: { 'content-type': 'application/json' },
      status,
    });
  const spy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    const path = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && path === '/api/v1/teams') {
      return json({ data: [{ id: 'mine', myRole: 'MEMBER', name: 'Mine', slug: 'mine' }] });
    }
    if (method === 'GET' && path === '/api/v1/repositories') {
      const other = {
        ...REPO,
        id: 'repo-2',
        repoName: 'other',
        ...(stub.viewOnly
          ? {
              shares: [{ canLaunch: false, team: { id: 'mine', name: 'Mine', slug: 'mine' } }],
              team: { id: 'owner', name: 'Owner', slug: 'owner' },
            }
          : {}),
      };
      return json({
        data: [
          stub.overBudget
            ? {
                ...REPO,
                launchBudget: {
                  alertThresholdPercent: null,
                  percentUsed: 120,
                  scope: 'team',
                  state: 'over',
                },
              }
            : REPO,
          NOT_GIT,
          ...(stub.secondRepo || stub.viewOnly ? [other] : []),
        ],
        meta: { limit: 500, offset: 0, total: stub.secondRepo ? 3 : 2 },
      });
    }
    if (method === 'GET' && path === '/api/v1/agent-runs/agents') {
      return json({ data: stub.agents ?? AGENTS });
    }
    if (method === 'GET' && path === '/api/v1/knowledge-bases') {
      return json({ data: [{ id: 'kb1', name: 'Docs', status: 'OK' }] });
    }
    if (method === 'GET' && path?.endsWith('/knowledge-bases/effective')) {
      return json({ data: { dropped: [], refusedExclusions: [], selected: [] } });
    }
    if (method === 'GET' && path === '/api/v1/agent-runs/limits') {
      if (stub.limitsFail) {
        return json({ error: { code: 'INTERNAL', message: 'down' } }, 500);
      }
      return json({ data: stub.limits ?? LIMITS });
    }
    if (method === 'GET' && path === '/api/v1/workflow-runs') {
      return json({ data: [] });
    }
    if (method === 'POST' && path === '/api/v1/agent-runs') {
      launches.push({
        body: JSON.parse(init?.body as string),
        headers: init?.headers as Record<string, string>,
      });
      return (
        stub.launch?.() ??
        json(
          {
            data: {
              effective: { deliver: 'none', maxSteps: 50, maxWallClockSeconds: 1800 },
              temporalWorkflowId: 'agent-1',
              workflowId: 'aw-1',
              workRequestId: 'wr-1',
            },
          },
          201
        )
      );
    }
    throw new Error(`unmocked ${method} ${path}`);
  });
  vi.stubGlobal('fetch', spy);
  return { launches, spy };
}

/** Focus a combobox, type, and pick the option, as the Combobox tests do. */
function pick(name: RegExp, text: string, option: RegExp) {
  const input = screen.getByRole('combobox', { name });
  act(() => input.focus());
  fireEvent.change(input, { target: { value: text } });
  fireEvent.click(screen.getByRole('option', { name: option }));
}

async function fill(prompt = 'fix the typo') {
  await waitFor(() => expect(screen.getByRole('combobox', { name: /repository/i })).toBeTruthy());
  await waitFor(() =>
    expect(
      (screen.getByRole('combobox', { name: /repository/i }) as HTMLInputElement).placeholder
    ).not.toMatch(/loading/i)
  );
  pick(/repository/i, 'acme', /acme\/api/);
  await waitFor(() =>
    expect((screen.getByRole('combobox', { name: /agent/i }) as HTMLInputElement).disabled).toBe(
      false
    )
  );
  await waitFor(() => expect(screen.getByText(/Platform ceiling: 50/)).toBeTruthy());
  pick(/^agent/i, 'content', /Content writer/);
  fireEvent.change(screen.getByLabelText(/prompt/i), { target: { value: prompt } });
}

// jsdom render plus several waitFor polls per case (slowest measured ~4s). The describe timeout raises
// the jsdom default of 20s to 30s for headroom under load.
describe('AgentRunForm', { timeout: 30_000 }, () => {
  it.each([false, true])(
    'binds knowledge-base launch overrides to their chosen repository (switch=%s)',
    async (switchRepo) => {
      const { launches } = stubGateway({ secondRepo: true });
      render(withQuery(<AgentRunForm />));
      await fill();
      const details = screen.getByText('Knowledge bases · optional').closest('details');
      if (!details) {
        throw new Error('missing picker');
      }
      details.open = true;
      fireEvent(details, new Event('toggle'));
      fireEvent.click(await screen.findByRole('button', { name: /Add knowledge base/ }));
      fireEvent.click(await screen.findByRole('option', { name: 'Docs' }));
      fireEvent.click(screen.getByRole('button', { name: 'Add' }));
      fireEvent.change(screen.getByLabelText('Docs ref'), { target: { value: 'v2' } });
      if (switchRepo) {
        pick(/repository/i, 'other', /acme\/other/);
        await waitFor(() =>
          expect(
            (screen.getByRole('combobox', { name: /^agent/i }) as HTMLInputElement).placeholder
          ).not.toMatch(/loading/i)
        );
        await screen.findByText(/Platform ceiling: 50\./);
        pick(/^agent/i, 'content', /Content writer/);
      }
      fireEvent.click(screen.getByRole('button', { name: /run agent/i }));
      await waitFor(() => expect(launches).toHaveLength(1));
      if (switchRepo) {
        expect(launches[0].body).not.toHaveProperty('knowledgeBases');
      } else {
        expect(launches[0].body).toMatchObject({
          knowledgeBases: { add: [{ id: 'kb1', ref: 'v2' }] },
        });
      }
    }
  );
  it('lists a repository that is view only for the caller’s team disabled, with the reason', async () => {
    stubGateway({ viewOnly: true });
    render(withQuery(<AgentRunForm />));
    await waitFor(() =>
      expect(
        (screen.getByRole('combobox', { name: /repository/i }) as HTMLInputElement).placeholder
      ).not.toMatch(/loading/i)
    );
    const input = screen.getByRole('combobox', { name: /repository/i });
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'acme' } });
    await waitFor(() => {
      const option = screen.getByRole('option', { name: /acme\/other/ });
      expect(option.getAttribute('aria-disabled')).toBe('true');
      expect(option.textContent).toContain(
        'Owner team set this repository to view only for your team'
      );
    });
    expect(
      screen.getByRole('option', { name: /acme\/api/ }).getAttribute('aria-disabled')
    ).not.toBe('true');
  });

  it('offers git repositories only, and shows the platform ceilings once a repository is chosen', async () => {
    stubGateway();
    render(withQuery(<AgentRunForm />));
    await fill();
    expect(screen.getByText(/Platform ceiling: 50\./)).toBeTruthy();
    expect(screen.getByText(/Platform ceiling: 1800\./)).toBeTruthy();
    expect(screen.queryByRole('option', { name: /My MCP/ })).toBeNull();
  });

  it('clears a chosen repository whose budget has since run out, with a note', async () => {
    const stub: Stub = {};
    stubGateway(stub);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AgentRunForm />
      </QueryClientProvider>
    );
    await fill();
    expect(screen.getByText(/Platform ceiling: 50\./)).toBeTruthy();
    stub.overBudget = true;
    await act(async () => {
      await qc.invalidateQueries();
    });
    expect(await screen.findByText('Repository cleared')).toBeTruthy();
    expect(screen.getByText(/Over platform's budget this month/)).toBeTruthy();
    expect((screen.getByRole('combobox', { name: /repository/i }) as HTMLInputElement).value).toBe(
      ''
    );
    expect((screen.getByRole('combobox', { name: /agent/i }) as HTMLInputElement).disabled).toBe(
      true
    );
  });

  it('says the limits could not load, offers a retry, and keeps Run disabled', async () => {
    stubGateway({ limitsFail: true });
    render(withQuery(<AgentRunForm />));
    expect(await screen.findByText('Could not load the run limits')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect((screen.getByRole('button', { name: /run agent/i }) as HTMLButtonElement).disabled).toBe(
      true
    );
  });

  it('shows the prompt counter in the error tone and marks the field invalid over the limit', async () => {
    stubGateway();
    render(withQuery(<AgentRunForm />));
    await fill('x'.repeat(AGENT_RUN_MAX_PROMPT_CHARS + 1));
    const message = await screen.findByText(/Shorten the prompt/);
    expect(message.className).toContain('text-danger-400');
    expect(screen.getByLabelText(/prompt/i).getAttribute('aria-invalid')).toBe('true');
  });

  it('refuses a cap above the ceiling client-side and sends nothing', async () => {
    const { launches } = stubGateway();
    render(withQuery(<AgentRunForm />));
    await fill();
    fireEvent.change(screen.getByLabelText(/max steps/i), { target: { value: '51' } });
    fireEvent.click(screen.getByRole('button', { name: /run agent/i }));
    expect(await screen.findByText(/can only lower the platform ceiling of 50/)).toBeTruthy();
    expect(launches).toEqual([]);
  });

  it('launches with the chosen values and an Idempotency-Key', async () => {
    const { launches } = stubGateway();
    render(withQuery(<AgentRunForm />));
    await fill();
    fireEvent.change(screen.getByLabelText(/max steps/i), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('radio', { name: /draft pull request/i }));
    fireEvent.click(screen.getByRole('button', { name: /run agent/i }));
    expect(await screen.findByText(/Agent run started/)).toBeTruthy();
    expect(launches).toHaveLength(1);
    expect(launches[0]?.body).toEqual({
      agent: 'contentWriter',
      deliver: 'draft_pr',
      maxSteps: 10,
      prompt: 'fix the typo',
      repoId: 'repo-1',
    });
    expect(launches[0]?.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('offers no Models section without an allowlist or an adversary', async () => {
    stubGateway();
    render(withQuery(<AgentRunForm />));
    await fill();
    expect(screen.queryByText('Models')).toBeNull();
    expect(screen.queryByRole('button', { name: /worker model/i })).toBeNull();
  });

  it('offers the pickers from the allowlist and sends overrides only when changed', async () => {
    const { launches } = stubGateway({ limits: { ...LIMITS, selectableModels: MODELS } });
    render(withQuery(<AgentRunForm />));
    await fill();
    expect(await screen.findByRole('button', { name: /worker model/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /adversary model/i })).toBeTruthy();
    // This agent has no adversary, so there is no review count to choose.
    expect(screen.queryByRole('button', { name: /adversary reviews/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /worker model/i }));
    expect(await screen.findByRole('option', { name: 'Agent default' })).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: 'openai/gpt-6-astra' }));
    fireEvent.click(screen.getByRole('button', { name: /run agent/i }));
    expect(await screen.findByText(/Agent run started/)).toBeTruthy();
    expect(launches[0]?.body.model).toBe('openai/gpt-6-astra');
    expect(launches[0]?.body).not.toHaveProperty('adversary');
  });

  it('disables review counts above the agent default and sends a lower one', async () => {
    const { launches } = stubGateway({
      agents: ADVERSARY_AGENTS,
      limits: { ...LIMITS, selectableModels: MODELS },
    });
    render(withQuery(<AgentRunForm />));
    await fill();
    fireEvent.click(await screen.findByRole('button', { name: /adversary reviews/i }));
    expect(screen.getByRole('option', { name: '4' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('option', { name: '5' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('option', { name: '2' }).getAttribute('aria-disabled')).toBeNull();
    expect(
      screen.getByText(/The agent's default is 3\. A launch can lower it, not raise it/)
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: '2' }));
    fireEvent.click(screen.getByRole('button', { name: /adversary model/i }));
    fireEvent.click(await screen.findByRole('option', { name: 'google/gemini-3.1-pro-preview' }));
    fireEvent.click(screen.getByRole('button', { name: /run agent/i }));
    expect(await screen.findByText(/Agent run started/)).toBeTruthy();
    expect(launches[0]?.body.adversary).toEqual({
      model: 'google/gemini-3.1-pro-preview',
      rounds: 2,
    });
    expect(launches[0]?.body).not.toHaveProperty('model');
  });

  it('shows the adversary on the review screen and leaves it out of the body at the default', async () => {
    const { launches } = stubGateway({ agents: ADVERSARY_AGENTS });
    render(withQuery(<AgentRunForm reviewBeforeLaunch />));
    await fill();
    fireEvent.click(screen.getByRole('button', { name: /review agent run/i }));
    expect(await screen.findByText('Reviews')).toBeTruthy();
    expect(screen.getByText('Up to 3')).toBeTruthy();
    expect(screen.getByText(/Not approved after 3 reviews\? The run still delivers/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /launch agent/i }));
    expect(await screen.findByText(/Agent run started/)).toBeTruthy();
    expect(launches[0]?.body).not.toHaveProperty('adversary');
    expect(launches[0]?.body).not.toHaveProperty('model');
  });

  it('explains a refused model by its code', async () => {
    stubGateway({
      launch: () =>
        new Response(JSON.stringify({ error: { code: 'MODEL_NOT_ALLOWED', message: 'no' } }), {
          headers: { 'content-type': 'application/json' },
          status: 400,
        }),
      limits: { ...LIMITS, selectableModels: MODELS },
    });
    render(withQuery(<AgentRunForm />));
    await fill();
    fireEvent.click(screen.getByRole('button', { name: /run agent/i }));
    expect(await screen.findByText('That model is not allowed for launches')).toBeTruthy();
  });

  it('sends a stricter network access only when one is chosen', async () => {
    const { launches } = stubGateway();
    render(withQuery(<AgentRunForm />));
    await fill();
    fireEvent.click(screen.getByRole('button', { name: /network access/i }));
    fireEvent.click(await screen.findByRole('option', { name: 'Blocked' }));
    fireEvent.click(screen.getByRole('button', { name: /run agent/i }));
    expect(await screen.findByText(/Agent run started/)).toBeTruthy();
    expect(launches[0]?.body.egressPolicy).toBe('blocked');
  });

  it('renders the 429 concurrency error clearly and reuses the key on an identical retry', async () => {
    const reject = () =>
      new Response(
        JSON.stringify({
          error: { code: 'AGENT_RUN_CONCURRENCY_EXCEEDED', message: 'at the team limit' },
        }),
        { headers: { 'content-type': 'application/json' }, status: 429 }
      );
    const { launches } = stubGateway({ launch: reject });
    render(withQuery(<AgentRunForm />));
    await fill();
    const button = () => screen.getByRole('button', { name: /run agent/i });
    fireEvent.click(button());
    expect(await screen.findByText(/Too many agent runs in flight/)).toBeTruthy();
    expect(screen.getByText('at the team limit')).toBeTruthy();
    await waitFor(() => expect((button() as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button());
    await waitFor(() => expect(launches).toHaveLength(2));
    expect(launches[1]?.headers['Idempotency-Key']).toBe(launches[0]?.headers['Idempotency-Key']);
  });

  it('shows 403 AGENT_RUNS_DISABLED and 400 CAP_EXCEEDS_CEILING by their codes', async () => {
    let n = 0;
    const codes = [
      [403, 'AGENT_RUNS_DISABLED', 'Agent runs are turned off'],
      [400, 'CAP_EXCEEDS_CEILING', 'Limit above the platform ceiling'],
    ] as const;
    const { launches } = stubGateway({
      launch: () => {
        const [status, code] = codes[n++] ?? codes[1];
        return new Response(JSON.stringify({ error: { code, message: code } }), {
          headers: { 'content-type': 'application/json' },
          status,
        });
      },
    });
    render(withQuery(<AgentRunForm />));
    await fill();
    fireEvent.click(screen.getByRole('button', { name: /run agent/i }));
    expect(await screen.findByText(new RegExp(codes[0][2]))).toBeTruthy();
    // Editing the prompt clears the stale error, then the next launch fails differently.
    fireEvent.change(screen.getByLabelText(/prompt/i), { target: { value: 'again' } });
    fireEvent.click(screen.getByRole('button', { name: /run agent/i }));
    expect(await screen.findByText(new RegExp(codes[1][2]))).toBeTruthy();
    expect(launches).toHaveLength(2);
    // A changed prompt is a different submission and gets a different key.
    expect(launches[1]?.headers['Idempotency-Key']).not.toBe(
      launches[0]?.headers['Idempotency-Key']
    );
  });

  it('reviews before launch, preserves values on Back, and opens the request after launch', async () => {
    const { launches } = stubGateway();
    const launched = vi.fn();
    render(withQuery(<AgentRunForm onLaunched={launched} reviewBeforeLaunch />));
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Review agent run' }));
    expect(screen.getByText('Review and launch')).toBeTruthy();
    expect(launches).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Back to details' }));
    expect((screen.getByLabelText(/prompt/i) as HTMLTextAreaElement).value).toBe('fix the typo');
    fireEvent.click(screen.getByRole('button', { name: 'Review agent run' }));
    fireEvent.click(screen.getByRole('button', { name: 'Launch agent' }));
    await waitFor(() => expect(launched).toHaveBeenCalledTimes(1));
    expect(launches).toHaveLength(1);
  });

  it('keeps the hint and the runs link on a launch error shown on the review screen', async () => {
    const codes = ['AGENT_PIN_SHADOWED', 'RUN_CONFLICT'];
    let n = 0;
    stubGateway({
      launch: () =>
        new Response(
          JSON.stringify({ error: { code: codes[n++] ?? 'RUN_CONFLICT', message: 'refused' } }),
          { headers: { 'content-type': 'application/json' }, status: 409 }
        ),
    });
    render(withQuery(<AgentRunForm reviewBeforeLaunch />));
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Review agent run' }));
    fireEvent.click(screen.getByRole('button', { name: 'Launch agent' }));
    // The launch happens from the review screen, so that is where the error must be complete.
    expect(await screen.findByText(/That version cannot be pinned/)).toBeTruthy();
    expect(screen.getByText(/Version field to "Latest" \(on the details screen\)/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Launch agent' }));
    expect(await screen.findByText(/Already started/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View runs' }).getAttribute('href')).toBe('/runs');
  });

  it('blocks launching when the platform has agent runs turned off', async () => {
    stubGateway({ limits: { ...LIMITS, enabled: false } });
    render(withQuery(<AgentRunForm />));
    await fill();
    expect(await screen.findByText(/Agent runs are turned off/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /run agent/i }) as HTMLButtonElement).disabled).toBe(
      true
    );
  });

  it('fills a read-only sample prompt without launching, then protects typed text', async () => {
    const { launches } = stubGateway();
    render(withQuery(<AgentRunForm reviewBeforeLaunch />));
    fireEvent.click(screen.getByRole('button', { name: 'Try a sample task' }));
    const prompt = screen.getByLabelText(/Prompt/) as HTMLTextAreaElement;
    expect(prompt.value).toMatch(/Do not change any files/);
    expect(launches).toEqual([]);
    expect(
      (screen.getByRole('button', { name: 'Try a sample task' }) as HTMLButtonElement).disabled
    ).toBe(true);
    fireEvent.change(prompt, { target: { value: 'my own text' } });
    expect(prompt.value).toBe('my own text');
  });

  it('does not overwrite a prompt the user typed', () => {
    stubGateway();
    render(withQuery(<AgentRunForm reviewBeforeLaunch />));
    fireEvent.change(screen.getByLabelText(/Prompt/), { target: { value: 'mine' } });
    expect(
      (screen.getByRole('button', { name: 'Try a sample task' }) as HTMLButtonElement).disabled
    ).toBe(true);
    expect((screen.getByLabelText(/Prompt/) as HTMLTextAreaElement).value).toBe('mine');
  });

  it('offers no sample outside the guided Start work page', () => {
    stubGateway();
    render(withQuery(<AgentRunForm />));
    expect(screen.queryByRole('button', { name: 'Try a sample task' })).toBeNull();
  });

  it('offers version pins for the chosen agent', async () => {
    stubGateway();
    render(withQuery(<AgentRunForm />));
    await fill();
    expect(await screen.findByText(/Latest is v3/)).toBeTruthy();
  });
});
