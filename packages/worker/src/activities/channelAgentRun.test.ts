import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    connection: { findUnique: vi.fn() },
    user: { findFirst: vi.fn() },
  },
}));

const resolveSlackConfigMock = vi.fn();
vi.mock('@auto-swe/shared/lib/systemConfig', () => ({
  resolveSlackConfig: () => resolveSlackConfigMock(),
}));

const resolveChannelRepoMock = vi.fn();
const decideMock = vi.fn();
vi.mock('./channelTask.js', () => ({
  decideChannelRepoAccess: (...a: unknown[]) => decideMock(...a),
  resolveChannelRepo: (...a: unknown[]) => resolveChannelRepoMock(...a),
  SLACK_TASK_REFUSAL_MESSAGE: {
    'not-a-team-member': 'I cannot start that here: You do not have access to this repository.',
  },
}));

import { prisma } from '@auto-swe/shared/db';
import { verifySlackAgentRunToken } from '@auto-swe/shared/lib/slackAgentRunToken';
import { type ProposeChannelAgentRunInput, proposeChannelAgentRun } from './channelAgentRun.js';

const SECRET = 'signing-secret';
const REPO_ID = '11111111-1111-4111-8111-111111111111';

function input(overrides: Partial<ProposeChannelAgentRunInput> = {}): ProposeChannelAgentRunInput {
  return {
    channelId: 'chan-1',
    intent: {},
    slackChannelId: 'C123',
    threadTs: '111.222',
    userSlackId: 'U1',
    userText: 'fix the flaky checkout test in payments-api',
    ...overrides,
  };
}

function tokenOf(blocks: unknown[] | undefined) {
  const actions = (blocks as Array<{ type: string; elements?: Array<{ value?: string }> }>).find(
    (b) => b.type === 'actions'
  );
  const out = verifySlackAgentRunToken(actions?.elements?.[0]?.value, SECRET);
  if (!out.ok) {
    throw new Error(`token did not verify: ${out.issue}`);
  }
  return out.claims;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'user-1' } as never);
  vi.mocked(prisma.connection.findUnique).mockResolvedValue({
    organizationName: 'acme',
    repoName: 'payments-api',
  } as never);
  resolveSlackConfigMock.mockResolvedValue({ signingSecret: SECRET });
  resolveChannelRepoMock.mockResolvedValue({ repoId: REPO_ID });
  decideMock.mockResolvedValue({ allowed: true });
});

describe('proposeChannelAgentRun', () => {
  it('offers a button binding the person, the thread, their own words, the agent and the repository', async () => {
    const out = await proposeChannelAgentRun(
      input({ intent: { agentKey: 'reviewer', deliver: 'draft_pr' } })
    );
    expect(tokenOf(out.blocks)).toMatchObject({
      agent: 'reviewer',
      channelId: 'C123',
      deliver: 'draft_pr',
      prompt: 'fix the flaky checkout test in payments-api',
      repoId: REPO_ID,
      slackUserId: 'U1',
      threadTs: '111.222',
    });
    expect(JSON.stringify(out.blocks)).toContain('Start agent run');
    expect(JSON.stringify(out.blocks)).toContain('acme/payments-api');
  });

  it('defaults to the implementer delivering nothing, and strips mention tokens from the task', async () => {
    const out = await proposeChannelAgentRun(input({ userText: '<@UBOT> add a health check' }));
    expect(tokenOf(out.blocks)).toMatchObject({
      agent: 'implementer',
      deliver: 'none',
      prompt: 'add a health check',
    });
  });

  it('honours a repository hint only when the person named it', async () => {
    await proposeChannelAgentRun(input({ intent: { repoHint: 'payments-api' } }));
    expect(resolveChannelRepoMock).toHaveBeenLastCalledWith('chan-1', 'payments-api');
    await proposeChannelAgentRun(input({ intent: { repoHint: 'billing' } }));
    expect(resolveChannelRepoMock).toHaveBeenLastCalledWith('chan-1', undefined);
  });

  it('offers no button to an unlinked person, on a refused repository, or for a platform agent', async () => {
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce(null);
    expect((await proposeChannelAgentRun(input())).blocks).toBeUndefined();

    decideMock.mockResolvedValueOnce({ allowed: false, reason: 'not-a-team-member' });
    const refused = await proposeChannelAgentRun(input());
    expect(refused.blocks).toBeUndefined();
    expect(refused.text).toContain('do not have access');

    const platform = await proposeChannelAgentRun(
      input({ intent: { agentKey: 'securityReview' } })
    );
    expect(platform.blocks).toBeUndefined();

    resolveChannelRepoMock.mockResolvedValueOnce(null);
    expect((await proposeChannelAgentRun(input())).blocks).toBeUndefined();
  });

  it('offers no button when the task would not fit the button', async () => {
    const out = await proposeChannelAgentRun(input({ userText: 'x '.repeat(1200) }));
    expect(out.blocks).toBeUndefined();
  });
});
