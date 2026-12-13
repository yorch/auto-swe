// @vitest-environment jsdom
import type { WorkflowTemplateSummary } from '@auto-swe/shared/types/api';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gatewayError, setupFetchMock, withQuery } from '@/test/rtl-helpers';
import { WorkflowLaunchForm } from './WorkflowLaunchForm';

const template = {
  activeVersion: 2,
  createdAt: '',
  description: 'Produces a short summary.',
  experimentSplit: null,
  experimentVersion: null,
  id: 'template-1',
  inputSchema: {
    properties: { description: { type: 'string' } },
    required: ['description'],
    type: 'object',
  },
  isDefault: false,
  lastRun: null,
  name: 'Write a summary',
  status: 'ACTIVE',
  team: null,
  updatedAt: '',
  versionCount: 2,
  webhookConfigured: false,
  webhookSigning: {
    configured: false,
    lastFour: null,
    previousExpiresAt: null,
    requireSignature: false,
  },
} satisfies WorkflowTemplateSummary;
afterEach(() => vi.unstubAllGlobals());

function gateway() {
  const bodies: unknown[] = [];
  setupFetchMock({
    'GET /api/v1/repositories': () => ({ data: [], meta: { total: 0 } }),
    'GET /api/v1/workflow-templates/template-1': () => ({
      data: {
        ...template,
        activeVersionSpec: {
          spec: {
            entry: 'done',
            name: 'Summary',
            nodes: {
              done: {
                result: { text: { literal: 'summary' } },
                status: 'SUCCESS',
                type: 'terminate',
              },
            },
            schemaVersion: 1,
          },
        },
      },
    }),
    'POST /api/v1/workflow-templates/template-1/runs': (body) => {
      bodies.push(body);
      return { data: { temporalWorkflowId: 'wf-1', workRequestId: 'request-1' } };
    },
  });
  return bodies;
}

describe('workflow launch', () => {
  it.each([
    ['zendesk-ticket-reply', 'Support ticket reply'],
    ['My custom workflow', 'My custom workflow'],
  ])('uses the display title for %s in the task subtitle', (name, title) => {
    gateway();
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={{ ...template, name }} />));
    expect(screen.getByText(`Name this task and fill in what ${title} needs.`)).toBeTruthy();
  });
  it('renders required schema fields first, preserving declared order within each group', () => {
    gateway();
    render(
      withQuery(
        <WorkflowLaunchForm
          onLaunched={vi.fn()}
          template={{
            ...template,
            inputSchema: {
              properties: Object.fromEntries([
                ['ticketId', { type: 'string' }],
                ['githubRunId', { type: 'string' }],
                ['prdContent', { type: 'string' }],
                ['description', { type: 'string' }],
              ]),
              required: ['description', 'githubRunId'],
              type: 'object',
            },
            workspaceProvider: 'api_only',
          }}
        />
      )
    );
    const fields = [
      screen.getByLabelText(/Task name/),
      screen.getByLabelText(/GitHub run ID/),
      screen.getByLabelText(/Description/),
      screen.getByLabelText(/Ticket ID/),
      screen.getByLabelText(/PRD content/),
    ];
    for (let index = 1; index < fields.length; index++) {
      expect(fields[index - 1]?.compareDocumentPosition(fields[index] as Node)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING
      );
    }
  });
  it('uses the declared field title and humanized enum in review, keeping the raw payload', async () => {
    const bodies = gateway();
    render(
      withQuery(
        <WorkflowLaunchForm
          onLaunched={vi.fn()}
          template={{
            ...template,
            inputSchema: {
              properties: {
                delivery: {
                  default: 'draft_pr',
                  enum: ['draft_pr'],
                  title: 'Delivery mode',
                  type: 'string',
                },
              },
              type: 'object',
            },
            workspaceProvider: 'api_only',
          }}
        />
      )
    );
    fireEvent.change(screen.getByLabelText(/Task name/), { target: { value: 'Task' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    expect(await screen.findByText('Delivery mode')).toBeTruthy();
    expect(screen.getByText('Draft PR')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Launch workflow' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ payload: { delivery: 'draft_pr' } });
  });
  it('shows the default budget tier, not a blank row, when none was chosen', async () => {
    gateway();
    render(
      withQuery(
        <WorkflowLaunchForm
          onLaunched={vi.fn()}
          template={{
            ...template,
            inputSchema: {
              properties: {
                budget: { enum: ['STANDARD', 'LARGE', 'EPIC'], type: 'string' },
                note: { type: 'string' },
              },
              type: 'object',
            },
            workspaceProvider: 'api_only',
          }}
        />
      )
    );
    fireEvent.change(screen.getByLabelText(/Task name/), { target: { value: 'Task' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    expect(await screen.findByText('Standard (default)')).toBeTruthy();
    // The untouched optional text field has no row at all.
    expect(screen.queryByText('Note')).toBeNull();
  });
  it.each([
    ['api_only', false],
    ['git_repo', true],
    [undefined, true],
  ] as const)(
    'names the git host in the network hint only when %s clones one',
    (provider, names) => {
      gateway();
      render(
        withQuery(
          <WorkflowLaunchForm
            onLaunched={vi.fn()}
            template={{ ...template, workspaceProvider: provider }}
          />
        )
      );
      expect(Boolean(screen.queryByText(/repository's git host/))).toBe(names);
    }
  );
  it('omits the review process summary when the picker already shows it', async () => {
    gateway();
    render(
      withQuery(
        <WorkflowLaunchForm onLaunched={vi.fn()} showProcessSummary={false} template={template} />
      )
    );
    fireEvent.change(screen.getByLabelText(/Task name/), { target: { value: 'Task' } });
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: 'Brief' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    expect(await screen.findByRole('button', { name: 'Launch workflow' })).toBeTruthy();
    expect(screen.queryByText('Declared outputs')).toBeNull();
  });
  it.each(['git_repo', null] as const)(
    'uses a default brief for schema-less %s templates',
    async (workspaceProvider) => {
      const bodies: unknown[] = [];
      setupFetchMock({
        'GET /api/v1/repositories': () => ({
          data: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              organizationName: 'acme',
              repoName: 'api',
              type: 'git_repo',
            },
            { id: '22222222-2222-4222-8222-222222222222', name: 'Notion', type: 'notion' },
          ],
        }),
        'GET /api/v1/workflow-templates/template-1': () => ({
          data: { ...template, activeVersionSpec: null },
        }),
        'POST /api/v1/workflow-templates/template-1/runs': (body) => {
          bodies.push(body);
          return { data: { workRequestId: 'request-1' } };
        },
      });
      render(
        withQuery(
          <WorkflowLaunchForm
            onLaunched={vi.fn()}
            template={{ ...template, inputSchema: null, workspaceProvider }}
          />
        )
      );
      expect(screen.getByRole('textbox', { name: /Description/ }).tagName).toBe('TEXTAREA');
      const picker = await screen.findByRole('combobox', { name: /Repository/ });
      fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
      expect(screen.getAllByText('This field is required')).toHaveLength(2);
      expect(bodies).toEqual([]);
      fireEvent.click(screen.getByRole('button', { name: 'Try a sample task' }));
      expect(
        (screen.getByRole('textbox', { name: /Description/ }) as HTMLTextAreaElement).value
      ).toMatch(/Troubleshooting/);
      act(() => picker.focus());
      fireEvent.change(picker, { target: { value: 'acme' } });
      expect(screen.queryByRole('option', { name: 'Notion' })).toBeNull();
      fireEvent.click(screen.getByRole('option', { name: 'acme/api' }));
      fireEvent.change(screen.getByLabelText('Ticket ID'), { target: { value: 'bad..id' } });
      fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
      expect(screen.getByText(/Enter a valid ticket ID/)).toBeTruthy();
      fireEvent.change(screen.getByLabelText('Ticket ID'), { target: { value: 'DEMO-1' } });
      fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Launch workflow' }));
      await waitFor(() => expect(bodies).toHaveLength(1));
      expect(bodies[0]).toMatchObject({
        payload: {
          connectionId: '11111111-1111-4111-8111-111111111111',
          description: expect.stringContaining('Troubleshooting'),
          ticketId: 'DEMO-1',
        },
      });
    }
  );

  it('does not add a coding brief for a schema-less non-git workspace', () => {
    gateway();
    render(
      withQuery(
        <WorkflowLaunchForm
          onLaunched={vi.fn()}
          template={{ ...template, inputSchema: null, workspaceProvider: 'api_only' }}
        />
      )
    );
    expect(screen.queryByLabelText(/Description/)).toBeNull();
    expect(screen.queryByLabelText('Ticket ID')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try a sample task' })).toBeNull();
  });
  it('sends knowledge base additions and refs for a repo-less team template', async () => {
    const bodies: unknown[] = [];
    setupFetchMock({
      'GET /api/v1/knowledge-bases': () => ({ data: [{ id: 'kb1', name: 'Docs', status: 'OK' }] }),
      'GET /api/v1/repositories': () => ({ data: [], meta: { total: 0 } }),
      'GET /api/v1/teams/team1/knowledge-bases/effective': () => ({
        data: { dropped: [], refusedExclusions: [], selected: [] },
      }),
      'GET /api/v1/workflow-templates/template-1': () => ({
        data: { ...template, activeVersionSpec: { spec: null } },
      }),
      'POST /api/v1/workflow-templates/template-1/runs': (body) => {
        bodies.push(body);
        return { data: { workRequestId: 'request-1' } };
      },
    });
    render(
      withQuery(
        <WorkflowLaunchForm
          onLaunched={vi.fn()}
          template={{ ...template, team: { id: 'team1', name: 'Platform', slug: 'platform' } }}
        />
      )
    );
    fireEvent.change(screen.getByLabelText(/Task name/), { target: { value: 'Summarize' } });
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: 'Notes' } });
    const details = screen.getByText('Knowledge bases · optional').closest('details');
    if (!details) {
      throw new Error('missing picker');
    }
    details.open = true;
    fireEvent(details, new Event('toggle'));
    fireEvent.click(await screen.findByRole('button', { name: /Add knowledge base/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'Docs' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.change(screen.getByLabelText('Docs ref'), { target: { value: 'release' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Launch workflow' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ knowledgeBases: { add: [{ id: 'kb1', ref: 'release' }] } });
  });
  it('validates inputs, preserves them on Back, and launches once after review', async () => {
    const bodies = gateway();
    const launched = vi.fn();
    render(withQuery(<WorkflowLaunchForm onLaunched={launched} template={template} />));
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    expect(screen.getByText('This field is required')).toBeTruthy();
    expect(bodies).toEqual([]);
    fireEvent.change(screen.getByLabelText(/Task name/), {
      target: { value: 'Summarize the release' },
    });
    fireEvent.change(screen.getByLabelText(/Description/), {
      target: { value: 'Use the release notes' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    expect(await screen.findByText('Declared outputs')).toBeTruthy();
    expect(bodies).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Back to details' }));
    expect((screen.getByLabelText(/Description/) as HTMLInputElement).value).toBe(
      'Use the release notes'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    const button = screen.getByRole('button', { name: 'Launch workflow' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(launched).toHaveBeenCalledWith('request-1'));
    expect(bodies).toEqual([
      { label: 'Summarize the release', payload: { description: 'Use the release notes' } },
    ]);
  });
});

describe('workflow launch network access', () => {
  it('sends the chosen network access, and nothing when the team default stands', async () => {
    const bodies = gateway();
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={template} />));
    fireEvent.change(screen.getByLabelText(/Task name/), { target: { value: 'Summarize' } });
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: 'Notes' } });
    fireEvent.click(screen.getByRole('button', { name: /network access/i }));
    fireEvent.click(await screen.findByRole('option', { name: 'Restricted' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Launch workflow' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ egressPolicy: 'restricted' });
  });
});

describe('workflow launch after a not-actionable stop', () => {
  it('explains the refusal and launches only after Run anyway, with the flag', async () => {
    const bodies: unknown[] = [];
    setupFetchMock({
      'GET /api/v1/repositories': () => ({ data: [], meta: { total: 0 } }),
      'GET /api/v1/workflow-templates/template-1': () => ({
        data: { ...template, activeVersionSpec: { spec: null } },
      }),
    });
    const inner = vi.mocked(globalThis.fetch);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (
        init?.method === 'POST' &&
        String(input).endsWith('/workflow-templates/template-1/runs')
      ) {
        const body = JSON.parse(init.body as string);
        bodies.push(body);
        return body.acknowledgeUnchanged
          ? new Response(
              JSON.stringify({ data: { temporalWorkflowId: 'wf-1', workRequestId: 'request-2' } }),
              { headers: { 'content-type': 'application/json' }, status: 201 }
            )
          : new Response(
              JSON.stringify({
                error: {
                  code: 'UNCHANGED_AFTER_NOT_ACTIONABLE',
                  details: { previousRunId: 'run-1', stoppedAt: '2026-10-27T10:00:00.000Z' },
                  message: 'unchanged',
                },
              }),
              { headers: { 'content-type': 'application/json' }, status: 409 }
            );
      }
      return inner(input, init);
    });
    const launched = vi.fn();
    render(withQuery(<WorkflowLaunchForm onLaunched={launched} template={template} />));
    fireEvent.change(screen.getByLabelText(/Task name/), { target: { value: 'Ticket' } });
    fireEvent.change(screen.getByLabelText(/Description/), {
      target: { value: 'https://jira.example.com/browse/X-1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Launch workflow' }));
    expect(await screen.findByText(/This request stopped before and has not changed/)).toBeTruthy();
    expect(screen.getByText(/If you have fixed what stopped it/)).toBeTruthy();
    expect(screen.getByText(/add the ticket text or acceptance criteria/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View the earlier run' }).getAttribute('href')).toBe(
      '/runs/run-1'
    );
    expect(launched).not.toHaveBeenCalled();
    const runAnyway = screen.getByRole('button', { name: 'Run anyway' }) as HTMLButtonElement;
    fireEvent.click(runAnyway);
    fireEvent.click(runAnyway);
    await waitFor(() => expect(launched).toHaveBeenCalledWith('request-2'));
    expect(launched).toHaveBeenCalledTimes(1);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).not.toHaveProperty('acknowledgeUnchanged');
    expect(bodies[1]).toMatchObject({ acknowledgeUnchanged: true });
  });
});

describe('workflow launch sample', () => {
  it('fills the task name and the free-text field without launching', async () => {
    const bodies = gateway();
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={template} />));
    fireEvent.click(screen.getByRole('button', { name: 'Try a sample task' }));
    expect((screen.getByLabelText(/Task name/) as HTMLInputElement).value).toBe('Sample task');
    expect((screen.getByLabelText(/Description/) as HTMLInputElement).value).toMatch(
      /Troubleshooting/
    );
    expect(bodies).toEqual([]);
    expect(
      (screen.getByRole('button', { name: 'Try a sample task' }) as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it('fills a product brief for a workflow whose free-text field is brief', () => {
    gateway();
    render(
      withQuery(
        <WorkflowLaunchForm
          onLaunched={vi.fn()}
          template={{
            ...template,
            inputSchema: {
              properties: {
                brief: { type: 'string' },
                targetPageId: { type: 'string' },
              },
              required: ['brief'],
              type: 'object',
            },
          }}
        />
      )
    );
    fireEvent.click(screen.getByRole('button', { name: 'Try a sample task' }));
    expect((screen.getByLabelText(/brief/i) as HTMLTextAreaElement).value).toMatch(
      /Draft a short PRD/
    );
  });

  it('offers no sample when the workflow has no free-text field to fill', () => {
    gateway();
    render(
      withQuery(
        <WorkflowLaunchForm
          onLaunched={vi.fn()}
          template={{
            ...template,
            inputSchema: {
              properties: { count: { type: 'number' } },
              required: [],
              type: 'object',
            },
          }}
        />
      )
    );
    expect(screen.queryByRole('button', { name: 'Try a sample task' })).toBeNull();
  });
});

describe('workflow launch with a provider that needs a connection', () => {
  it('asks for a matching connection and sends it as connectionId', async () => {
    const bodies: unknown[] = [];
    setupFetchMock({
      'GET /api/v1/repositories': () => ({
        data: [
          { id: 'conn-1', name: 'Support desk', type: 'issue_tracker' },
          { id: 'conn-2', organizationName: 'acme', repoName: 'api', type: 'git_repo' },
        ],
        meta: { total: 2 },
      }),
      'GET /api/v1/workflow-templates/template-1': () => ({
        data: { ...template, activeVersionSpec: null },
      }),
      'POST /api/v1/workflow-templates/template-1/runs': (body) => {
        bodies.push(body);
        return { data: { temporalWorkflowId: 'wf-1', workRequestId: 'request-1' } };
      },
    });
    const launched = vi.fn();
    render(
      withQuery(
        <WorkflowLaunchForm
          onLaunched={launched}
          template={{ ...template, workspaceProvider: 'issue_tracker' }}
        />
      )
    );
    fireEvent.change(screen.getByLabelText(/Task name/), { target: { value: 'Triage' } });
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: 'Look' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    expect(await screen.findByText('Choose a connection to run against')).toBeTruthy();
    expect(bodies).toEqual([]);

    const input = await screen.findByRole('combobox', { name: /Target connection/ });
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'Support' } });
    expect(screen.queryByRole('option', { name: 'acme/api' })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: 'Support desk' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    expect((await screen.findAllByText('Support desk')).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Launch workflow' }));
    await waitFor(() => expect(launched).toHaveBeenCalledWith('request-1'));
    expect(bodies).toEqual([
      { label: 'Triage', payload: { connectionId: 'conn-1', description: 'Look' } },
    ]);
  });
});

describe('workflow launch task name and ticket', () => {
  const ticketTemplate = {
    ...template,
    inputSchema: {
      properties: {
        connectionId: { connectionType: 'git_repo', type: 'connection' },
        description: { type: 'string' },
        ticketId: { type: 'string' },
      },
      required: ['connectionId', 'description'],
      type: 'object',
    },
  } as WorkflowTemplateSummary;
  const repoId = '11111111-1111-4111-8111-111111111111';

  function ticketGateway(preview: unknown) {
    const bodies: unknown[] = [];
    setupFetchMock({
      'GET /api/v1/repositories': () => ({
        data: [{ id: repoId, organizationName: 'acme', repoName: 'api', type: 'git_repo' }],
      }),
      'GET /api/v1/tickets/preview': () => ({ data: preview }),
      'GET /api/v1/workflow-templates/template-1': () => ({
        data: { ...ticketTemplate, activeVersionSpec: null },
      }),
      'POST /api/v1/workflow-templates/template-1/runs': (body) => {
        bodies.push(body);
        return { data: { workRequestId: 'request-1' } };
      },
    });
    return bodies;
  }
  async function pickRepo() {
    const picker = await screen.findByRole('combobox', { name: /Repository|Connection/ });
    act(() => picker.focus());
    fireEvent.change(picker, { target: { value: 'acme' } });
    fireEvent.click(screen.getByRole('option', { name: 'acme/api' }));
  }

  it('launches without a task name and omits the label', async () => {
    const bodies = gateway();
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={template} />));
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: 'Brief' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    expect(await screen.findByRole('button', { name: 'Launch workflow' })).toBeTruthy();
    expect(screen.queryByText('Task')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Launch workflow' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({ payload: { description: 'Brief' } });
  });

  it('makes the description optional once a valid ticket id is given', async () => {
    const bodies = ticketGateway({});
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={ticketTemplate} />));
    await pickRepo();
    expect(screen.getByText(/Without a Ticket ID the run gets no tracker context/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    expect(screen.getByText('This field is required')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Ticket ID'), { target: { value: 'PAY-1' } });
    expect(screen.getByText(/Optional when a Ticket ID is given/)).toBeTruthy();
    expect(screen.getByText(/Names the branch and, when an issue tracker/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Launch workflow' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({
      payload: { connectionId: repoId, description: '', ticketId: 'PAY-1' },
    });
  });

  it('validates the ticket id on a custom schema and strips an empty one', async () => {
    const bodies = ticketGateway({});
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={ticketTemplate} />));
    await pickRepo();
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: 'Brief' } });
    fireEvent.change(screen.getByLabelText('Ticket ID'), { target: { value: 'bad..id' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    expect(screen.getByText(/Enter a valid ticket ID/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Ticket ID'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Launch workflow' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect((bodies[0] as { payload: object }).payload).not.toHaveProperty('ticketId');
  });

  it('fetches a title, shows it as text, and only sets the name on request', async () => {
    ticketGateway({
      configured: true,
      found: true,
      status: 'Open',
      title: '<b>Fix login</b>',
      url: null,
    });
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={ticketTemplate} />));
    expect(screen.queryByRole('button', { name: 'Fetch title' })).toBeNull();
    await pickRepo();
    const fetchButton = screen.getByRole('button', { name: 'Fetch title' }) as HTMLButtonElement;
    expect(fetchButton.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Ticket ID'), { target: { value: 'PAY-1' } });
    expect(fetchButton.disabled).toBe(false);
    fireEvent.click(fetchButton);
    expect(await screen.findByText('<b>Fix login</b> · Open')).toBeTruthy();
    expect((screen.getByLabelText(/Task name/) as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText(/Description/) as HTMLTextAreaElement).value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Use as task name' }));
    expect((screen.getByLabelText(/Task name/) as HTMLInputElement).value).toBe('<b>Fix login</b>');
  });

  it.each([
    [
      { configured: false, found: false, status: null, title: null, url: null },
      /No issue tracker is configured/,
    ],
    [{ configured: true, found: false, status: null, title: null, url: null }, /couldn't be read/],
  ])('explains a preview that has no title', async (preview, message) => {
    ticketGateway(preview);
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={ticketTemplate} />));
    await pickRepo();
    fireEvent.change(screen.getByLabelText('Ticket ID'), { target: { value: 'PAY-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fetch title' }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Use as task name' })).toBeNull();
  });

  it('requires the description again when the tracker is not configured', async () => {
    ticketGateway({ configured: false, found: false, status: null, title: null, url: null });
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={ticketTemplate} />));
    await pickRepo();
    fireEvent.change(screen.getByLabelText('Ticket ID'), { target: { value: 'PAY-1' } });
    expect(screen.getByText(/Optional when a Ticket ID is given/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Fetch title' }));
    expect(await screen.findByText(/No issue tracker is configured/)).toBeTruthy();
    expect(screen.queryByText(/Optional when a Ticket ID is given/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    expect(screen.getByText('This field is required')).toBeTruthy();
  });

  it('says the tracker could not be reached, and drops that once the ticket id changes', async () => {
    ticketGateway({});
    const ok = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/tickets/preview')
        ? new Response(JSON.stringify({ error: { code: 'TRACKER_UNAVAILABLE', message: 'x' } }), {
            headers: { 'content-type': 'application/json' },
            status: 503,
          })
        : ok(input, init)
    );
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={ticketTemplate} />));
    await pickRepo();
    fireEvent.change(screen.getByLabelText('Ticket ID'), { target: { value: 'PAY-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fetch title' }));
    expect(await screen.findByText("Couldn't reach the issue tracker. Try again.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Ticket ID'), { target: { value: 'PAY-2' } });
    expect(screen.queryByText("Couldn't reach the issue tracker. Try again.")).toBeNull();
  });

  it('describes the task name default as description first, then the ticket', async () => {
    ticketGateway({});
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={ticketTemplate} />));
    expect(await screen.findByText(/first line of the description, or the ticket/)).toBeTruthy();
  });
});

describe('workflow launch warnings', () => {
  function warningGateway(warnings?: { code: string; message: string }[]) {
    setupFetchMock({
      'GET /api/v1/repositories': () => ({ data: [], meta: { total: 0 } }),
      'GET /api/v1/workflow-templates/template-1': () => ({
        data: { ...template, activeVersionSpec: null },
      }),
      'POST /api/v1/workflow-templates/template-1/runs': () => ({
        data: {
          temporalWorkflowId: 'wf-1',
          workRequestId: 'request-1',
          ...(warnings ? { warnings } : {}),
        },
      }),
    });
  }
  async function launchForm(onLaunched: (id: string) => void) {
    render(withQuery(<WorkflowLaunchForm onLaunched={onLaunched} template={template} />));
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: 'Brief' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Launch workflow' }));
  }

  it('holds the form on a notice until Continue, with the launch locked', async () => {
    warningGateway([
      { code: 'DESCRIPTION_INJECTION_SUSPECTED', message: 'Looks like <b>instructions</b>' },
    ]);
    const launched = vi.fn();
    await launchForm(launched);
    expect(await screen.findByText('Your workflow has started.')).toBeTruthy();
    expect(screen.getByText(/The run was not blocked/)).toBeTruthy();
    // Untrusted text: shown literally, never parsed as markup.
    expect(screen.getByText('Looks like <b>instructions</b>')).toBeTruthy();
    expect(document.querySelector('li b')).toBeNull();
    const next = screen.getByRole('button', { name: 'Continue to request' });
    await waitFor(() => expect(document.activeElement).toBe(next));
    expect(launched).not.toHaveBeenCalled();
    expect(
      (screen.getByRole('button', { name: 'Launch workflow' }) as HTMLButtonElement).disabled
    ).toBe(true);
    fireEvent.click(next);
    expect(launched).toHaveBeenCalledTimes(1);
    expect(launched).toHaveBeenCalledWith('request-1');
  });

  it.each([[undefined], [[]]])('navigates at once when warnings are %j', async (warnings) => {
    warningGateway(warnings);
    const launched = vi.fn();
    await launchForm(launched);
    await waitFor(() => expect(launched).toHaveBeenCalledWith('request-1'));
    expect(screen.queryByText('Your workflow has started.')).toBeNull();
  });
});

describe('workflow launch preflight', () => {
  const repoTemplate = {
    ...template,
    inputSchema: {
      properties: {
        connectionId: { connectionType: 'git_repo', type: 'connection' },
        description: { type: 'string' },
      },
      required: ['connectionId', 'description'],
      type: 'object',
    },
  } as WorkflowTemplateSummary;
  const repoId = '11111111-1111-4111-8111-111111111111';
  const placeholder = {
    action:
      'Choose another repository. If none is listed, ask a lead of your team or a platform admin to connect one.',
    code: 'PLACEHOLDER_REPOSITORY',
    message: 'your-org/your-repo is the sample repository created by the database seed.',
  };

  function preflightGateway(opts: { preflight: unknown; run?: () => unknown }) {
    const bodies: unknown[] = [];
    const spy = setupFetchMock({
      'GET /api/v1/repositories': () => ({
        data: [
          { id: repoId, organizationName: 'your-org', repoName: 'your-repo', type: 'git_repo' },
        ],
      }),
      'GET /api/v1/workflow-templates/template-1': () => ({
        data: { ...repoTemplate, activeVersionSpec: null },
      }),
      'GET /api/v1/workflow-templates/template-1/preflight': () => ({ data: opts.preflight }),
      'POST /api/v1/workflow-templates/template-1/runs': (body) => {
        bodies.push(body);
        return opts.run ? opts.run() : { data: { workRequestId: 'request-1' } };
      },
    });
    const preflightUrls = () =>
      spy.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/preflight'));
    return { bodies, preflightUrls };
  }

  async function fillAndPick() {
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: 'Brief' } });
    const picker = await screen.findByRole('combobox', { name: /Repository|Connection/ });
    act(() => picker.focus());
    fireEvent.change(picker, { target: { value: 'your' } });
    fireEvent.click(screen.getByRole('option', { name: 'your-org/your-repo' }));
  }

  it('shows why the run cannot start before submit and keeps Launch disabled', async () => {
    const { bodies, preflightUrls } = preflightGateway({
      preflight: { blocking: [placeholder], warnings: [] },
    });
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={repoTemplate} />));
    await fillAndPick();
    expect(await screen.findByText(placeholder.message)).toBeTruthy();
    expect(screen.getByText("This run can't start")).toBeTruthy();
    expect(screen.getByText(placeholder.action)).toBeTruthy();
    // A member is told whom to ask; no admin page is linked.
    expect(screen.queryByRole('link', { name: 'Open settings' })).toBeNull();
    expect(preflightUrls().at(-1)).toContain(`connectionId=${repoId}`);
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    const launch = await screen.findByRole('button', { name: 'Launch workflow' });
    expect((launch as HTMLButtonElement).disabled).toBe(true);
    expect(bodies).toEqual([]);
  });

  it('links an admin to the page that fixes it', async () => {
    preflightGateway({
      preflight: {
        blocking: [
          {
            action: 'Add a token or GitHub App under Admin > Integrations > GitHub.',
            code: 'NO_GIT_CREDENTIAL',
            href: '/admin/integrations',
            message: 'No GitHub token or GitHub App installation is configured for github.com.',
          },
        ],
        warnings: [],
      },
    });
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={repoTemplate} />));
    await fillAndPick();
    const link = await screen.findByRole('link', { name: 'Open settings' });
    expect(link.getAttribute('href')).toBe('/admin/integrations');
  });

  it('warns without blocking the launch', async () => {
    const launched = vi.fn();
    const { bodies } = preflightGateway({
      preflight: {
        blocking: [],
        warnings: [
          {
            action: 'The run may still fail if no GitHub credential is usable when it starts.',
            code: 'GIT_CREDENTIAL_UNVERIFIED',
            message: "The repository's GitHub credential could not be checked right now.",
          },
        ],
      },
    });
    render(withQuery(<WorkflowLaunchForm onLaunched={launched} template={repoTemplate} />));
    await fillAndPick();
    expect(await screen.findByText('This run may fail')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Launch workflow' }));
    await waitFor(() => expect(launched).toHaveBeenCalledWith('request-1'));
    expect(bodies).toHaveLength(1);
  });

  it("presents the launch's own refusal as the issues it names", async () => {
    // The check before submit found nothing (it changed since, or it could not run).
    preflightGateway({
      preflight: { blocking: [], warnings: [] },
      run: () =>
        gatewayError(422, 'PREFLIGHT_FAILED', 'This run cannot succeed: …', {
          issues: [placeholder],
          warnings: [],
        }),
    });
    render(withQuery(<WorkflowLaunchForm onLaunched={vi.fn()} template={repoTemplate} />));
    await fillAndPick();
    fireEvent.click(screen.getByRole('button', { name: 'Review workflow' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Launch workflow' }));
    expect(await screen.findByText(placeholder.message)).toBeTruthy();
    expect(screen.getByText(placeholder.action)).toBeTruthy();
    expect(screen.queryByText('This run cannot succeed: …')).toBeNull();
  });
});
