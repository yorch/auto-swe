import type { FastifyInstance, FastifyRequest } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const launchMock = vi.fn();
const postStatusMock = vi.fn(async (): Promise<unknown> => 'channel');
vi.mock('./agentRunLaunch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./agentRunLaunch.js')>()),
  launchAgentRunAsSlackUser: (...a: unknown[]) => launchMock(...a),
  postSlackAgentRunStatus: (...a: unknown[]) => postStatusMock(...(a as [])),
}));

const respondMock = vi.fn(async () => undefined);
vi.mock('./respond.js', () => ({
  respondToInteraction: (...a: unknown[]) => respondMock(...(a as [])),
}));

vi.mock('@auto-swe/shared/lib/systemConfig', () => ({
  resolveSlackBotTokenForSlackChannel: vi.fn(async () => 'xoxb-test'),
  resolveWebUrl: vi.fn(() => 'https://dash.example.com/'),
}));

vi.mock('@auto-swe/shared/lib/repoAccessGate', () => ({
  resolveRepoAccessGateOrLastKnown: vi.fn(async () => ({ mode: 'off', staleAfterHours: 72 })),
}));

import {
  type SlackAgentRunClaims,
  signSlackAgentRunToken,
  slackAgentRunPromptHash,
} from '@auto-swe/shared/lib/slackAgentRunToken';
import { handleAgentRunLaunchAction, launchFromAgentRunButton } from './agentRunActions.js';
import type { SlackInteractivePayload } from './types.js';

const SECRET = 'signing-secret';
const REPO_ID = '11111111-1111-4111-8111-111111111111';

const fastify = {
  prisma: {
    connection: {
      findUnique: vi.fn(async () => ({ organizationName: 'acme', repoName: 'api' })),
    },
  },
} as unknown as FastifyInstance;
const request = { log: { error: vi.fn(), warn: vi.fn() } } as unknown as FastifyRequest;
const user = { id: 'user-1', role: 'USER' as const, slackId: 'U1' };

function claims(overrides: Partial<SlackAgentRunClaims> = {}): SlackAgentRunClaims {
  const prompt = overrides.prompt ?? 'fix the flaky test';
  return {
    agent: 'implementer',
    channelId: 'C123',
    deliver: 'draft_pr',
    exp: Date.now() + 60_000,
    jti: 'ab'.repeat(12),
    prompt,
    promptHash: slackAgentRunPromptHash(prompt),
    repoId: REPO_ID,
    slackUserId: 'U1',
    threadTs: '111.222',
    ...overrides,
  };
}

function payload(
  token: string,
  overrides: Partial<SlackInteractivePayload> = {}
): SlackInteractivePayload {
  return {
    actions: [{ action_id: 'agent_run_launch', value: token }],
    channel: { id: 'C123' },
    message: { thread_ts: '111.222', ts: '111.333' },
    response_url: 'https://hooks.slack.com/r',
    type: 'block_actions',
    user: { id: 'U1' },
    ...overrides,
  };
}

const click = (p: SlackInteractivePayload) =>
  handleAgentRunLaunchAction(fastify, request, user, p, SECRET);
const told = () => respondMock.mock.calls.map((c) => (c as unknown as [unknown, string])[1]);

describe('handleAgentRunLaunchAction', () => {
  beforeEach(() => {
    launchMock.mockReset();
    postStatusMock.mockReset();
    postStatusMock.mockResolvedValue('channel');
    respondMock.mockClear();
  });

  it('acknowledges first, then launches as the clicker and posts the status in the thread', async () => {
    let release: (v: unknown) => void = () => undefined;
    launchMock.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      })
    );
    const result = await click(payload(signSlackAgentRunToken(claims(), SECRET)));
    // The acknowledgement does not wait for the launch.
    expect(result).toEqual({ data: { action: 'agent_run_launch', ok: true, reason: 'accepted' } });
    expect(postStatusMock).not.toHaveBeenCalled();
    release({ deduplicated: false, ok: true, workRequestId: 'wr-1' });
    await vi.waitFor(() => expect(postStatusMock).toHaveBeenCalled());
    expect(launchMock).toHaveBeenCalledWith(
      fastify,
      user,
      { agent: 'implementer', deliver: 'draft_pr', prompt: 'fix the flaky test', repoId: REPO_ID },
      `slack-agent-run:${'ab'.repeat(12)}`
    );
    expect(postStatusMock).toHaveBeenCalledWith(
      fastify,
      expect.objectContaining({
        repoId: REPO_ID,
        slackChannelId: 'C123',
        slackUserId: 'U1',
        threadTs: '111.222',
        workRequestId: 'wr-1',
      })
    );
  });

  it('refuses another person, another message, and a bad or expired token, launching nothing', async () => {
    const good = signSlackAgentRunToken(claims(), SECRET);
    const cases: Array<[SlackInteractivePayload, string]> = [
      [payload(good, { user: { id: 'U2' } }), 'not_creator'],
      [payload(good, { channel: { id: 'C999' } }), 'wrong_message'],
      [payload(good, { message: { ts: '999.1' } }), 'wrong_message'],
      [payload(signSlackAgentRunToken(claims(), 'other')), 'bad-signature'],
      [payload(signSlackAgentRunToken(claims({ exp: Date.now() - 1 }), SECRET)), 'expired'],
    ];
    for (const [p, reason] of cases) {
      expect(await click(p)).toMatchObject({ data: { ok: false, reason } });
    }
    expect(launchMock).not.toHaveBeenCalled();
  });
});

describe('launchFromAgentRunButton', () => {
  beforeEach(() => {
    launchMock.mockReset();
    postStatusMock.mockReset();
    postStatusMock.mockResolvedValue('channel');
    respondMock.mockClear();
  });

  const launch = () =>
    launchFromAgentRunButton(
      fastify,
      request,
      user,
      payload(signSlackAgentRunToken(claims(), SECRET)),
      claims()
    );

  it("tells the clicker the route's refusal privately", async () => {
    launchMock.mockResolvedValue({
      code: 'PUSH_PERMISSION_REQUIRED',
      message: 'You need write access <!channel>',
      ok: false,
      status: 403,
    });
    await expect(launch()).resolves.toBe('PUSH_PERMISSION_REQUIRED');
    expect(told()[0]).toContain('PUSH_PERMISSION_REQUIRED');
    expect(told()[0]).not.toContain('<!channel>');
    expect(postStatusMock).not.toHaveBeenCalled();
  });

  it('answers a second click "already used"', async () => {
    launchMock.mockResolvedValue({
      code: 'RUN_CONFLICT',
      message: 'A run with this idempotency key already exists',
      ok: false,
      status: 409,
    });
    await expect(launch()).resolves.toBe('already_used');
    launchMock.mockResolvedValue({ deduplicated: true, ok: true, workRequestId: 'wr-1' });
    await expect(launch()).resolves.toBe('already_used');
    expect(postStatusMock).not.toHaveBeenCalled();
  });

  it('tells the clicker the status went to their DM when the channel is not the repository team', async () => {
    launchMock.mockResolvedValue({ deduplicated: false, ok: true, workRequestId: 'wr-1' });
    postStatusMock.mockResolvedValue('dm');
    await expect(launch()).resolves.toBe('started');
    expect(told()[0]).toContain('direct messages');
  });

  it('says nothing more when the status is in the thread', async () => {
    launchMock.mockResolvedValue({ deduplicated: false, ok: true, workRequestId: 'wr-1' });
    await expect(launch()).resolves.toBe('started');
    expect(respondMock).not.toHaveBeenCalled();
  });

  it('reports a launch that throws as a failure, privately', async () => {
    launchMock.mockRejectedValue(new Error('boom'));
    await expect(launch()).resolves.toBe('start_failed');
    expect(told()[0]).toContain('could not start');
  });
});
