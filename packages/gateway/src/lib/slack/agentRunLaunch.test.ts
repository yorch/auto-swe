import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const postSlackMessageMock = vi.fn(
  async (options: { channel: string }): Promise<{ ts: string; channel: string } | null> => ({
    channel: options.channel.startsWith('U') ? 'D1' : options.channel,
    ts: '1700.0001',
  })
);
const updateSlackMessageMock = vi.fn(async () => true);
vi.mock('../slack.js', () => ({
  postSlackMessageTo: (...a: unknown[]) => postSlackMessageMock(...(a as [{ channel: string }])),
  updateSlackMessage: (...a: unknown[]) => updateSlackMessageMock(...(a as [])),
}));

vi.mock('@auto-swe/shared/lib/systemConfig', () => ({
  resolveSlackBotTokenForSlackChannel: vi.fn(async () => 'xoxb-test'),
  resolveSlackBotTokenForWorkspace: vi.fn(async () => 'xoxb-ws'),
  resolveWebUrl: vi.fn(() => 'https://dash.example.com/'),
}));

vi.mock('@auto-swe/shared/lib/repoAccessGate', () => ({
  resolveRepoAccessGateOrLastKnown: vi.fn(async () => ({ mode: 'off', staleAfterHours: 72 })),
}));

import {
  launchAgentRunAsSlackUser,
  parseSlackRunCommand,
  postSlackAgentRunStatus,
  respondViaResponseUrl,
  SLACK_DEFAULT_AGENT,
  slackAgentRunStatusText,
} from './agentRunLaunch.js';

const REPO_ID = '11111111-1111-4111-8111-111111111111';

describe('parseSlackRunCommand', () => {
  it('keeps the older description form on the work-request modal', () => {
    expect(parseSlackRunCommand('')).toEqual({ kind: 'modal' });
    expect(parseSlackRunCommand('fix the login bug')).toEqual({ kind: 'modal' });
    expect(parseSlackRunCommand('JIRA-12 add a health check')).toEqual({ kind: 'modal' });
  });

  it('reads `<org/repo> <prompt>` with the default agent and no delivery', () => {
    expect(parseSlackRunCommand('acme/payments  fix   the flaky test\nplease')).toEqual({
      command: {
        agent: SLACK_DEFAULT_AGENT,
        deliver: 'none',
        prompt: 'fix   the flaky test\nplease',
        repo: 'acme/payments',
      },
      kind: 'launch',
    });
  });

  it('reads flags before and after the repository, and leaves later dashes in the prompt', () => {
    expect(
      parseSlackRunCommand(
        '--deliver draft_pr acme/payments --agent=reviewer@3 --model anthropic/claude-sonnet-5-5 run it --deliver branch'
      )
    ).toEqual({
      command: {
        agent: 'reviewer@3',
        deliver: 'draft_pr',
        model: 'anthropic/claude-sonnet-5-5',
        prompt: 'run it --deliver branch',
        repo: 'acme/payments',
      },
      kind: 'launch',
    });
  });

  it('accepts a repository id', () => {
    const parsed = parseSlackRunCommand(`${REPO_ID} do it`);
    expect(parsed).toMatchObject({ command: { repo: REPO_ID }, kind: 'launch' });
  });

  it('decodes the entities Slack escapes in the prompt', () => {
    expect(parseSlackRunCommand('acme/api make a &lt; b &amp;&amp; c')).toMatchObject({
      command: { prompt: 'make a < b && c' },
    });
  });

  it('refuses bad flags, a missing prompt and agents an agent run cannot launch', () => {
    for (const text of [
      'acme/api',
      '--frobnicate x acme/api do it',
      '--agent acme/api',
      '--deliver merge acme/api do it',
      '--deliver none --deliver branch acme/api do it',
      '--model gpt acme/api do it',
      '--agent securityReview acme/api do it',
      '--agent implementer fix the bug',
    ]) {
      expect(parseSlackRunCommand(text).kind, text).toBe('error');
    }
  });
});

describe('slackAgentRunStatusText', () => {
  it('escapes everything from outside, so no broadcast or link can ride along', () => {
    const text = slackAgentRunStatusText({
      agent: 'implementer',
      deliver: 'draft_pr',
      prompt: 'ping <!channel> and <https://evil.example|click>',
      repoLabel: 'acme/<!here>',
      slackUserId: 'U123',
      workRequestId: 'wr-1',
    });
    expect(text).not.toContain('<!channel>');
    expect(text).not.toContain('<!here>');
    expect(text).not.toContain('<https://evil.example');
    expect(text).toContain('<@U123> started');
    expect(text).toContain('<https://dash.example.com/requests?request=wr-1|Open in auto-swe>');
  });

  it('names no one for a Slack id that is not a user id', () => {
    const text = slackAgentRunStatusText({
      agent: 'implementer',
      deliver: 'none',
      prompt: 'x',
      repoLabel: 'acme/api',
      slackUserId: '!channel',
      workRequestId: 'wr-1',
    });
    expect(text).toMatch(/^:robot_face: Started an agent run/);
  });
});

describe('launchAgentRunAsSlackUser', () => {
  function fakeApp(statusCode: number, body: unknown) {
    const inject = vi.fn(async () => ({ payload: JSON.stringify(body), statusCode }));
    const signAccessToken = vi.fn(() => 'jwt-token');
    return {
      app: { auth: { signAccessToken }, inject } as unknown as FastifyInstance,
      inject,
      signAccessToken,
    };
  }

  it('posts to the agent-run route as the linked user, with the idempotency key', async () => {
    const { app, inject, signAccessToken } = fakeApp(201, { data: { workRequestId: 'wr-1' } });
    const result = await launchAgentRunAsSlackUser(
      app,
      { id: 'user-1', role: 'USER', slackId: 'U1' },
      { agent: 'implementer', deliver: 'branch', prompt: 'do it', repoId: REPO_ID },
      'slack-agent-run:abc'
    );
    expect(result).toEqual({ deduplicated: false, ok: true, workRequestId: 'wr-1' });
    expect(signAccessToken).toHaveBeenCalledWith({ role: 'USER', slackId: 'U1', sub: 'user-1' });
    expect(inject).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: 'Bearer jwt-token',
          'idempotency-key': 'slack-agent-run:abc',
        }),
        method: 'POST',
        payload: { agent: 'implementer', deliver: 'branch', prompt: 'do it', repoId: REPO_ID },
        url: '/api/v1/agent-runs',
      })
    );
  });

  it("returns the route's refusal as it was given", async () => {
    const { app } = fakeApp(403, {
      error: { code: 'PUSH_PERMISSION_REQUIRED', message: 'You need write access' },
    });
    await expect(
      launchAgentRunAsSlackUser(
        app,
        { id: 'user-1', role: 'USER', slackId: null },
        { agent: 'implementer', deliver: 'branch', prompt: 'do it', repoId: REPO_ID }
      )
    ).resolves.toEqual({
      code: 'PUSH_PERMISSION_REQUIRED',
      message: 'You need write access',
      ok: false,
      status: 403,
    });
  });
});

describe('postSlackAgentRunStatus', () => {
  beforeEach(() => {
    postSlackMessageMock.mockClear();
    updateSlackMessageMock.mockClear();
  });

  function fakeApp(
    opts: { boundChannel?: boolean; run?: { status: string; contextSnapshot: unknown } | null } = {}
  ) {
    const update = vi.fn(async () => ({}));
    const slackChannelFindFirst = vi.fn(async () =>
      opts.boundChannel === false ? null : { teamId: 'team-shared' }
    );
    return {
      app: {
        log: { warn: vi.fn() },
        prisma: {
          connection: {
            findUnique: vi.fn(async () => ({
              shares: [{ teamId: 'team-shared' }],
              teamId: 'team-owner',
            })),
          },
          runInput: { update },
          slackChannel: { findFirst: slackChannelFindFirst },
          workflowRun: { findFirst: vi.fn(async () => opts.run ?? null) },
        },
      } as unknown as FastifyInstance,
      slackChannelFindFirst,
      update,
    };
  }

  const base = {
    agent: 'implementer',
    repoId: REPO_ID,
    repoLabel: 'acme/api',
    slackChannelId: 'C1',
    slackUserId: 'U1',
    text: 't',
    workRequestId: 'wr-1',
  };

  it('records a top-level message in a bound channel as both the thread and the status message', async () => {
    const { app, update, slackChannelFindFirst } = fakeApp();
    await expect(postSlackAgentRunStatus(app, { ...base, slackTeamId: 'T1' })).resolves.toBe(
      'channel'
    );
    expect(slackChannelFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          isActive: true,
          slackChannelId: 'C1',
          teamId: { in: ['team-owner', 'team-shared'] },
          workspace: { slackTeamId: 'T1' },
        }),
      })
    );
    expect(update).toHaveBeenCalledWith({
      data: { slackChannelId: 'C1', slackMessageTs: '1700.0001', slackStatusTs: '1700.0001' },
      where: { id: 'wr-1' },
    });
  });

  it('threads notices under the thread it was asked in', async () => {
    const { app, update } = fakeApp();
    await postSlackAgentRunStatus(app, { ...base, threadTs: '1600.0001' });
    expect(update).toHaveBeenCalledWith({
      data: { slackChannelId: 'C1', slackMessageTs: '1600.0001', slackStatusTs: '1700.0001' },
      where: { id: 'wr-1' },
    });
  });

  it("sends the status to the asker's DM when the channel is not bound to the repository's teams", async () => {
    const { app, update } = fakeApp({ boundChannel: false });
    await expect(postSlackAgentRunStatus(app, { ...base, threadTs: '1600.0001' })).resolves.toBe(
      'dm'
    );
    expect(postSlackMessageMock).toHaveBeenCalledWith({ channel: 'U1', text: 't' }, 'xoxb-test');
    expect(postSlackMessageMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'C1' }),
      expect.anything()
    );
    // The edit and the notices follow the DM, not the channel it was asked in.
    expect(update).toHaveBeenCalledWith({
      data: { slackChannelId: 'D1', slackMessageTs: '1700.0001', slackStatusTs: '1700.0001' },
      where: { id: 'wr-1' },
    });
  });

  it('posts nowhere without a bound channel or a Slack user to DM', async () => {
    const { app, update } = fakeApp({ boundChannel: false });
    await expect(postSlackAgentRunStatus(app, { ...base, slackUserId: null })).resolves.toBe(false);
    expect(postSlackMessageMock).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('records nothing when the message was not posted', async () => {
    postSlackMessageMock.mockResolvedValueOnce(null);
    const { app, update } = fakeApp();
    await expect(postSlackAgentRunStatus(app, base)).resolves.toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it('edits the message itself when the run had already ended by the time it was recorded', async () => {
    const { app } = fakeApp({
      run: {
        contextSnapshot: { nodes: { run: { output: { branch: 'auto/agent-1' } } } },
        status: 'SUCCESS',
      },
    });
    await postSlackAgentRunStatus(app, base);
    expect(updateSlackMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'C1',
        text: expect.stringContaining('finished. Branch: `auto/agent-1`.'),
        ts: '1700.0001',
      }),
      'xoxb-test'
    );
  });

  it('leaves the edit to the worker while the run is still going', async () => {
    const { app } = fakeApp({ run: { contextSnapshot: null, status: 'RUNNING' } });
    await postSlackAgentRunStatus(app, base);
    expect(updateSlackMessageMock).not.toHaveBeenCalled();
  });
});

describe('respondViaResponseUrl', () => {
  const fetchMock = vi.fn(async () => new Response('ok'));
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('posts only to a Slack hooks URL', async () => {
    await respondViaResponseUrl('https://hooks.slack.com/commands/T1/2/x', 'hi');
    await respondViaResponseUrl('https://evil.example/hook', 'hi');
    await respondViaResponseUrl('http://hooks.slack.com/commands/T1/2/x', 'hi');
    await respondViaResponseUrl(undefined, 'hi');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
