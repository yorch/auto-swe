/**
 * The final text of an agent run's Slack status message (`/auto-swe run <org/repo> <prompt>` or the
 * channel assistant's "Start agent run" button). One definition, because two processes write it:
 * the worker edits the message when the run ends, and the gateway edits it itself when the run had
 * already ended by the time the gateway recorded the message (the two race; see
 * `postSlackAgentRunStatus` in the gateway).
 *
 * Pure. Everything from outside (agent, repository and branch names) is escaped, and a link is
 * written only for a `https:` URL with none of Slack's link delimiters in it, so the text carries no
 * broadcast mention, link or markup it was not built with.
 */

export type AgentRunFinalStatus = 'SUCCESS' | 'FAILED' | 'TIMED_OUT' | 'SKIPPED' | 'CANCELLED';

/** The statuses a run ends in; `RUNNING` is the only other one. */
export const AGENT_RUN_FINAL_STATUSES: ReadonlySet<string> = new Set<AgentRunFinalStatus>([
  'SUCCESS',
  'FAILED',
  'TIMED_OUT',
  'SKIPPED',
  'CANCELLED',
]);

/** A `https:` URL a Slack link can carry: no whitespace and none of Slack's link delimiters. */
const SAFE_LINK_RE = /^https:\/\/[^\s<>|]+$/;

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

interface AgentRunOutput {
  branch?: unknown;
  prUrl?: unknown;
  prNumber?: unknown;
}

function runOutput(contextSnapshot: unknown): AgentRunOutput {
  const out = (contextSnapshot as { nodes?: { run?: { output?: unknown } } } | null | undefined)
    ?.nodes?.run?.output;
  return out && typeof out === 'object' ? (out as AgentRunOutput) : {};
}

/** The edited status message's text. */
export function slackAgentRunFinalText(input: {
  agent: string | null;
  repoLabel: string | null;
  status: AgentRunFinalStatus;
  contextSnapshot: unknown;
  requestUrl: string | null;
}): string {
  const what = [
    'Agent run',
    input.agent ? `\`${escapeText(input.agent)}\`` : null,
    input.repoLabel ? `on *${escapeText(input.repoLabel)}*` : null,
  ]
    .filter(Boolean)
    .join(' ');
  const out = runOutput(input.contextSnapshot);
  const parts: string[] = [];
  if (input.status === 'SUCCESS') {
    parts.push(`:white_check_mark: ${what} finished.`);
  } else if (input.status === 'CANCELLED') {
    parts.push(`:no_entry_sign: ${what} was cancelled.`);
  } else {
    parts.push(`:rotating_light: ${what} finished with status *${input.status}*.`);
  }
  if (typeof out.prUrl === 'string' && SAFE_LINK_RE.test(out.prUrl)) {
    const label = typeof out.prNumber === 'number' ? `#${out.prNumber}` : 'pull request';
    parts.push(`Draft pull request: <${out.prUrl}|${label}>.`);
  } else if (typeof out.branch === 'string' && out.branch) {
    parts.push(`Branch: \`${escapeText(out.branch)}\`.`);
  }
  if (input.requestUrl && SAFE_LINK_RE.test(input.requestUrl)) {
    parts.push(`<${input.requestUrl}|Open in auto-swe>`);
  }
  return parts.join(' ');
}
