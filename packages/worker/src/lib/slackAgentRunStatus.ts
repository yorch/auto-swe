import { prisma } from '@auto-swe/shared/db';
import { AgentRunPayloadSchema } from '@auto-swe/shared/lib/agentRun';
import {
  type AgentRunFinalStatus,
  slackAgentRunFinalText,
} from '@auto-swe/shared/lib/slackAgentRunStatusText';
import { resolveWebUrl } from '@auto-swe/shared/lib/systemConfig';
import { logError } from './activityLog.js';
import { updateSlackMessage } from './slackNotify.js';

/**
 * The end of an agent run started from Slack (`/auto-swe run <org/repo> <prompt>` or the channel
 * assistant's "Start agent run" button): the gateway posted a status message and recorded its `ts`
 * on the request (`RunInput.slackStatusTs`); here the worker edits that message in place with the
 * run's final status and what it delivered (the draft pull request or the branch).
 *
 * Edited through `updateSlackMessage`, which defuses broadcast mentions in the text it sends;
 * everything from outside is escaped as well. Best-effort and never throws: the run has ended.
 *
 * The gateway records the message after the launch returns, so a very short run can end first.
 * The worker therefore reads the binding again after the run is ended
 * ({@link readSlackAgentRunStatusBinding}), and the gateway, after recording it, edits the message
 * itself when it finds the run already ended. Between them one of the two always sees both the
 * message and the ended run; when both do, the message is edited twice with the same text.
 */

export type { AgentRunFinalStatus };
export { slackAgentRunFinalText };

/** The request's Slack status binding as it is now. */
export interface SlackAgentRunStatusBinding {
  slackChannelId: string | null;
  slackStatusTs: string | null;
}

/**
 * Re-read the request's Slack status binding after the run is ended, so a message the gateway
 * recorded while the run was finishing is still edited. Null when it cannot be read; the caller
 * then keeps the binding it read before.
 */
export async function readSlackAgentRunStatusBinding(
  workRequestId: string | null | undefined
): Promise<SlackAgentRunStatusBinding | null> {
  if (!workRequestId) {
    return null;
  }
  try {
    const row = await prisma.runInput.findUnique({
      select: { slackChannelId: true, slackStatusTs: true },
      where: { id: workRequestId },
    });
    return row ?? null;
  } catch {
    return null;
  }
}

/**
 * Edit the run's Slack status message, when it has one. `report` is false for a run the reaper
 * ended, as for the channel-task report: a notice met long after the fact.
 */
export async function updateSlackAgentRunStatus(input: {
  status: AgentRunFinalStatus;
  contextSnapshot: unknown;
  report: boolean;
  workRequestId: string | null | undefined;
  workRequest:
    | {
        payload?: unknown;
        slackChannelId: string | null;
        slackStatusTs?: string | null;
        connectionId?: string | null;
      }
    | null
    | undefined;
}): Promise<void> {
  const wr = input.workRequest;
  if (!input.report || !wr?.slackChannelId || !wr.slackStatusTs) {
    return;
  }
  try {
    const payload = AgentRunPayloadSchema.safeParse(wr.payload);
    const connection = wr.connectionId
      ? await prisma.connection.findUnique({
          select: { organizationName: true, repoName: true },
          where: { id: wr.connectionId },
        })
      : null;
    let requestUrl: string | null = null;
    if (input.workRequestId) {
      try {
        requestUrl = `${resolveWebUrl().replace(/\/+$/, '')}/requests?request=${encodeURIComponent(input.workRequestId)}`;
      } catch {
        requestUrl = null;
      }
    }
    const text = slackAgentRunFinalText({
      agent: payload.success ? payload.data.agentRef : null,
      contextSnapshot: input.contextSnapshot,
      repoLabel: connection ? `${connection.organizationName}/${connection.repoName}` : null,
      requestUrl,
      status: input.status,
    });
    await updateSlackMessage(wr.slackChannelId, wr.slackStatusTs, text);
  } catch (err) {
    logError('[updateSlackAgentRunStatus] could not edit the Slack status message', {
      err: err instanceof Error ? err.message : String(err),
      workRequestId: input.workRequestId,
    });
  }
}
