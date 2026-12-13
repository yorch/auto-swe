import type { AgentRunDelivery } from '@auto-swe/shared/lib/agentRun';
import { SLACK_AGENT_RUN_ACTION_ID } from '@auto-swe/shared/lib/slackAgentRunToken';
import { SLACK_ACTION_VALUE_MAX } from '@auto-swe/shared/lib/slackRunPlanToken';
import {
  PROPOSAL_QUOTE_MAX_CHARS,
  type ProposalMessage,
  quoteForSlack,
} from './channelRunPlanProposal.js';
import { escapeSlackText } from './slackEscape.js';

/**
 * The Slack message that offers to start an agent run from a channel request, built by fixed code.
 *
 * The task is the text of the message the person wrote, quoted back escaped; it is never a model's
 * paraphrase. A model contributes only an agent key, a delivery mode and a repository hint, and the
 * repository is checked against what the person and the channel may use.
 */

/** The agent a channel launch runs when the request names none (as `/auto-swe run`). */
export const SLACK_AGENT_RUN_DEFAULT_AGENT = 'implementer';

const DELIVER_LABEL: Record<AgentRunDelivery, string> = {
  branch: 'and push a branch',
  draft_pr: 'and open a draft pull request',
  none: 'and show the change without publishing it',
};

export interface AgentRunProposalFacts {
  agent: string;
  deliver: AgentRunDelivery;
  prompt: string;
  repoLabel: string;
  token: string;
}

/**
 * The confirmation with its button, or `null` when it would not fit Slack's limits (a button
 * `value` of 2000 characters, a section of 3000). A `null` is reported to the person, never
 * trimmed: what is quoted must be exactly what the agent will be asked.
 */
export function buildAgentRunProposal(facts: AgentRunProposalFacts): ProposalMessage | null {
  if (facts.token.length > SLACK_ACTION_VALUE_MAX) {
    return null;
  }
  const quote = quoteForSlack(facts.prompt);
  if (quote.length > PROPOSAL_QUOTE_MAX_CHARS) {
    return null;
  }
  const text =
    `:robot_face: I can have the \`${escapeSlackText(facts.agent)}\` agent work on your request in ` +
    `*${escapeSlackText(facts.repoLabel)}* ${DELIVER_LABEL[facts.deliver]}:\n${quote}`;
  return {
    blocks: [
      { text: { text, type: 'mrkdwn' }, type: 'section' },
      {
        elements: [
          {
            text:
              'Only you can start this; the run acts as you, with your access. ' +
              'This button expires in 15 minutes.',
            type: 'mrkdwn',
          },
        ],
        type: 'context',
      },
      {
        elements: [
          {
            action_id: SLACK_AGENT_RUN_ACTION_ID,
            style: 'primary',
            text: { emoji: true, text: 'Start agent run', type: 'plain_text' },
            type: 'button',
            value: facts.token,
          },
        ],
        type: 'actions',
      },
    ],
    // The notification fallback names no outside text.
    text: 'I can start an agent run for your request. Use the button to start it.',
  };
}

export const AGENT_RUN_PROPOSAL_TEXT = {
  agentNotLaunchable:
    ":no_entry: That agent can't be launched as an agent run. Open the dashboard's *Start* page to pick one.",
  emptyTask: ":information_source: I couldn't find a task in that message for an agent to do.",
  linkAccount:
    ':lock: An agent run acts as you, so your Slack account has to be linked to auto-swe first. ' +
    'Link it in Settings, then ask me again.',
  noRepo:
    ":information_source: I couldn't tell which repository to run in: this channel has none " +
    'linked, or several. Name the repository in your request (or ask an admin to link one), ' +
    'then ask me again.',
  signingUnavailable:
    ":warning: I can't offer an agent run button right now (Slack signing is not configured). " +
    'Start it from the dashboard, or with `/auto-swe run <org/repo> <prompt>`.',
  tooLong:
    ':information_source: That request is too long to confirm here. Shorten it, or start the ' +
    "run from the dashboard's *Start* page.",
} as const;
