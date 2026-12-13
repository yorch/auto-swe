import crypto from 'node:crypto';
import { prisma } from '@auto-swe/shared/db';
import {
  AGENT_REF_RE,
  AGENT_RUN_MAX_PROMPT_CHARS,
  type AgentRunDelivery,
  isLaunchableAgentKey,
} from '@auto-swe/shared/lib/agentRun';
import {
  SLACK_AGENT_RUN_TOKEN_TTL_MS,
  signSlackAgentRunToken,
  slackAgentRunPromptHash,
} from '@auto-swe/shared/lib/slackAgentRunToken';
import { resolveSlackConfig } from '@auto-swe/shared/lib/systemConfig';
import {
  AGENT_RUN_PROPOSAL_TEXT,
  buildAgentRunProposal,
  SLACK_AGENT_RUN_DEFAULT_AGENT,
} from '../lib/channelAgentRunProposal.js';
import {
  explain,
  goalFromSlackMessage,
  type ProposalMessage,
  SLACK_RAW_GOAL_MAX_CHARS,
} from '../lib/channelRunPlanProposal.js';
import {
  decideChannelRepoAccess,
  resolveChannelRepo,
  SLACK_TASK_REFUSAL_MESSAGE,
} from './channelTask.js';

/**
 * Channel assistant: the fixed-code half of the `launchAgentRun` tool.
 *
 * The tool records only an agent key, a delivery mode and a repository hint. This activity, which
 * runs after the turn, decides everything else: the task is the invoking person's own message, the
 * repository is one this channel's team may use and the person may reach, and the person must be a
 * linked, active user. It signs a single-use, expiring token binding all of that to the person, the
 * channel and the thread, and returns the Slack message that carries it. It starts nothing: the
 * button asks the gateway to launch through `POST /api/v1/agent-runs` as the clicker, the same path
 * as `/auto-swe run <org/repo> <prompt>`, where every launch check applies again.
 *
 * Nothing here logs the task text.
 */

export interface LaunchAgentRunIntent {
  agentKey?: string | undefined;
  deliver?: AgentRunDelivery | undefined;
  repoHint?: string | undefined;
}

export interface ProposeChannelAgentRunInput {
  /** SlackChannel.id (our row). */
  channelId: string;
  /** The Slack channel id (`C…`) the proposal is posted in. */
  slackChannelId: string;
  threadTs: string;
  /** The Slack user who wrote the message: the only person who may click the button. */
  userSlackId: string;
  /** That user's message, as the gateway received it (the bot mention already stripped). */
  userText: string;
  intent: LaunchAgentRunIntent;
}

/** What the access refusals say when an agent run, not a code task, is what was refused. */
const AGENT_RUN_REFUSAL_OVERRIDES = {
  'gate-unreadable':
    "I can't offer an agent run right now: the access policy could not be read. Try again shortly.",
  'no-linked-account': AGENT_RUN_PROPOSAL_TEXT.linkAccount,
  'repo-unreadable':
    "I can't offer an agent run right now: that repository could not be read. Try again shortly.",
} as const;

export async function proposeChannelAgentRun(
  input: ProposeChannelAgentRunInput
): Promise<ProposalMessage> {
  if (input.userText.length > SLACK_RAW_GOAL_MAX_CHARS) {
    return explain(AGENT_RUN_PROPOSAL_TEXT.tooLong);
  }
  const prompt = goalFromSlackMessage(input.userText);
  if (!prompt) {
    return explain(AGENT_RUN_PROPOSAL_TEXT.emptyTask);
  }
  if (prompt.length > AGENT_RUN_MAX_PROMPT_CHARS) {
    return explain(AGENT_RUN_PROPOSAL_TEXT.tooLong);
  }

  const agent = input.intent.agentKey?.trim() || SLACK_AGENT_RUN_DEFAULT_AGENT;
  if (!AGENT_REF_RE.test(agent) || !isLaunchableAgentKey(agent.split('@')[0] ?? '')) {
    return explain(AGENT_RUN_PROPOSAL_TEXT.agentNotLaunchable);
  }
  const deliver: AgentRunDelivery = input.intent.deliver ?? 'none';

  // Who is asking: a linked, active platform user. The gateway checks this again at the click.
  const user = await prisma.user.findFirst({
    select: { id: true },
    where: { isActive: true, slackId: input.userSlackId },
  });
  if (!user) {
    return explain(AGENT_RUN_PROPOSAL_TEXT.linkAccount);
  }

  // The repository comes from the channel's own binding rules. A model's hint is honoured only
  // when the person's own message names it; otherwise the default (the team's one repository).
  const hint = input.intent.repoHint?.trim();
  const honouredHint = hint && prompt.toLowerCase().includes(hint.toLowerCase()) ? hint : undefined;
  const repo = await resolveChannelRepo(input.channelId, honouredHint);
  if (!repo) {
    return explain(AGENT_RUN_PROPOSAL_TEXT.noRepo);
  }
  const verdict = await decideChannelRepoAccess(input.userSlackId, repo.repoId);
  if (!verdict.allowed) {
    const override = (AGENT_RUN_REFUSAL_OVERRIDES as Record<string, string>)[verdict.reason];
    return explain(`:lock: ${override ?? SLACK_TASK_REFUSAL_MESSAGE[verdict.reason]}`);
  }
  const connection = await prisma.connection.findUnique({
    select: { organizationName: true, repoName: true },
    where: { id: repo.repoId },
  });
  if (!connection) {
    return explain(AGENT_RUN_PROPOSAL_TEXT.noRepo);
  }

  const { signingSecret } = await resolveSlackConfig();
  if (!signingSecret) {
    return explain(AGENT_RUN_PROPOSAL_TEXT.signingUnavailable);
  }
  const token = signSlackAgentRunToken(
    {
      agent,
      channelId: input.slackChannelId,
      deliver,
      exp: Date.now() + SLACK_AGENT_RUN_TOKEN_TTL_MS,
      jti: crypto.randomBytes(16).toString('hex'),
      prompt,
      promptHash: slackAgentRunPromptHash(prompt),
      repoId: repo.repoId,
      slackUserId: input.userSlackId,
      threadTs: input.threadTs,
    },
    signingSecret
  );
  const proposal = buildAgentRunProposal({
    agent,
    deliver,
    prompt,
    repoLabel: `${connection.organizationName}/${connection.repoName}`,
    token,
  });
  return proposal ?? explain(AGENT_RUN_PROPOSAL_TEXT.tooLong);
}
