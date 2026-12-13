import {
  SLACK_AGENT_RUN_ACTION_ID,
  type SlackAgentRunClaims,
  verifySlackAgentRunToken,
} from '@auto-swe/shared/lib/slackAgentRunToken';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { escapeSlackMrkdwn } from '../hitlSlackSync.js';
import {
  agentRunRequestUrl,
  launchAgentRunAsSlackUser,
  postSlackAgentRunStatus,
  type SlackLaunchUser,
  slackAgentRunStatusText,
  slackLaunchRefusalText,
} from './agentRunLaunch.js';
import { respondToInteraction } from './respond.js';
import type { SlackInteractivePayload } from './types.js';

export { SLACK_AGENT_RUN_ACTION_ID };

const TEXT = {
  alreadyUsed:
    ':information_source: This button was already used; the run it started is in the thread.',
  expired: ':hourglass: This button has expired. Ask me again to get a new one.',
  invalid: ':warning: This button is not valid. Ask me again to get a new one.',
  notYours: ':lock: Only the person whose request this is can start this agent run.',
  startFailed: ':warning: I could not start the agent run right now. Try again in a moment.',
} as const;

/** Refusal codes that mean the token's Idempotency-Key already started a run. */
const ALREADY_USED_CODES: ReadonlySet<string> = new Set([
  'RUN_CONFLICT',
  'IDEMPOTENCY_KEY_CONFLICT',
  'IDEMPOTENCY_KEY_MISMATCH',
]);

/** The button's message must be in the channel and thread the token names. */
function postedWhereTokenSays(payload: SlackInteractivePayload, claims: SlackAgentRunClaims) {
  if (payload.channel?.id !== claims.channelId) {
    return false;
  }
  const threadTs = payload.message?.thread_ts ?? payload.message?.ts;
  return threadTs === claims.threadTs;
}

/**
 * The "Start agent run" button (`block_actions`, action id `agent_run_launch`), posted by the
 * channel assistant's fixed code after its `launchAgentRun` tool recorded an intent.
 *
 * 1. verifies the token's signature and expiry (`@auto-swe/shared/lib/slackAgentRunToken`);
 * 2. requires the clicker to be the person the token names, and the click to come from the message
 *    in the channel and thread it was posted in;
 * 3. acknowledges the click (Slack waits 3 s at most), then launches out of band
 *    ({@link launchFromAgentRunButton}) through `POST /api/v1/agent-runs` as the platform user the
 *    clicker's Slack id links to (the interactivity route has already refused an unlinked or
 *    deactivated one) — the same path as `/auto-swe run`, so every launch check is the route's
 *    own — and tells the clicker the result privately when it is a refusal;
 * 4. consumes the token by launching under an Idempotency-Key derived from its id: a second click
 *    meets the first click's run and is answered "already used". A click refused before the run
 *    starts consumes nothing.
 *
 * The checks in 1 and 2 answer in the acknowledgement; everything after it reaches the clicker
 * through the interaction's `response_url`. The prompt lives only in the token and the run; no log
 * line here carries it.
 */
export async function handleAgentRunLaunchAction(
  fastify: FastifyInstance,
  request: FastifyRequest,
  user: SlackLaunchUser,
  payload: SlackInteractivePayload,
  signingSecret: string
): Promise<unknown> {
  const ack = (ok: boolean, reason: string) => ({
    data: { action: SLACK_AGENT_RUN_ACTION_ID, ok, reason },
  });
  const refuse = async (text: string, reason: string) => {
    await respondToInteraction(payload, text, { ephemeral: true });
    return ack(false, reason);
  };

  const verified = verifySlackAgentRunToken(payload.actions?.[0]?.value, signingSecret);
  if (!verified.ok) {
    return refuse(verified.issue === 'expired' ? TEXT.expired : TEXT.invalid, verified.issue);
  }
  const { claims } = verified;
  if (payload.user?.id !== claims.slackUserId) {
    return refuse(TEXT.notYours, 'not_creator');
  }
  if (!postedWhereTokenSays(payload, claims)) {
    return refuse(TEXT.invalid, 'wrong_message');
  }

  void launchFromAgentRunButton(fastify, request, user, payload, claims);
  return ack(true, 'accepted');
}

/**
 * The out-of-band half of {@link handleAgentRunLaunchAction}: launch, then post the run's status
 * message — in the thread when the channel is bound to one of the repository's teams, in the
 * clicker's direct message with the bot otherwise (`postSlackAgentRunStatus`) — and tell the clicker
 * privately about a refusal, a second click, or where the status went. Resolves to the outcome's
 * reason, for tests; never throws.
 */
export async function launchFromAgentRunButton(
  fastify: FastifyInstance,
  request: FastifyRequest,
  user: SlackLaunchUser,
  payload: SlackInteractivePayload,
  claims: SlackAgentRunClaims
): Promise<string> {
  const tell = async (text: string, reason: string) => {
    await respondToInteraction(payload, text, { ephemeral: true });
    return reason;
  };
  try {
    const launched = await launchAgentRunAsSlackUser(
      fastify,
      user,
      {
        agent: claims.agent,
        deliver: claims.deliver,
        prompt: claims.prompt,
        repoId: claims.repoId,
      },
      `slack-agent-run:${claims.jti}`
    );
    if (!launched.ok) {
      if (ALREADY_USED_CODES.has(launched.code)) {
        return tell(TEXT.alreadyUsed, 'already_used');
      }
      return tell(slackLaunchRefusalText(launched), launched.code);
    }
    if (launched.deduplicated) {
      return tell(TEXT.alreadyUsed, 'already_used');
    }

    const repoLabel = await repoLabelFor(fastify, claims.repoId);
    const placed = await postSlackAgentRunStatus(fastify, {
      agent: claims.agent,
      repoId: claims.repoId,
      repoLabel,
      slackChannelId: claims.channelId,
      slackTeamId: payload.team?.id,
      slackUserId: claims.slackUserId,
      text: slackAgentRunStatusText({
        agent: claims.agent,
        deliver: claims.deliver,
        prompt: claims.prompt,
        repoLabel,
        slackUserId: claims.slackUserId,
        workRequestId: launched.workRequestId,
      }),
      threadTs: claims.threadTs,
      workRequestId: launched.workRequestId,
    });
    if (placed === 'dm') {
      return tell(
        `:white_check_mark: Agent run started on *${escapeSlackMrkdwn(repoLabel)}*. Its status is ` +
          'in your direct messages with me: this channel is not registered to a team that has ' +
          'this repository, so I do not post it here.',
        'started'
      );
    }
    if (!placed) {
      return tell(
        `:white_check_mark: Agent run started on *${escapeSlackMrkdwn(repoLabel)}*. ` +
          `<${agentRunRequestUrl(launched.workRequestId)}|Open in auto-swe>`,
        'started'
      );
    }
    return 'started';
  } catch (err) {
    request.log.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'slack agent run could not be started'
    );
    return tell(TEXT.startFailed, 'start_failed');
  }
}

/** `org/name` of the repository, for the status message; the id when it cannot be read. */
async function repoLabelFor(fastify: FastifyInstance, repoId: string): Promise<string> {
  try {
    const row = await fastify.prisma.connection.findUnique({
      select: { organizationName: true, repoName: true },
      where: { id: repoId },
    });
    return row ? `${row.organizationName}/${row.repoName}` : repoId;
  } catch {
    return repoId;
  }
}
