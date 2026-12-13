import crypto from 'node:crypto';
import { AGENT_REF_RE, AGENT_RUN_DELIVERIES, type AgentRunPayload } from './agentRun.js';

/**
 * The token a Slack "Start agent run" button carries as its `value`.
 *
 * The channel assistant's `launchAgentRun` tool records an intent; fixed worker code then posts a
 * confirmation whose button holds this token, and the gateway verifies it when the button is
 * clicked and launches the run through the agent-run launch route, as the clicker. Signed with the
 * Slack signing secret (both processes resolve the same one), under its own domain prefix, so a
 * signature made for the plan button (`slackRunPlanToken.ts`) or any other purpose cannot stand in
 * for it, nor this one for them.
 *
 * What it binds, all chosen by fixed code and none by a model:
 *
 * - `slackUserId`: only the person whose message is the task may click it;
 * - `channelId` and `threadTs`: the message it was posted in;
 * - `prompt` and `promptHash`: the task, verbatim (the person's own message), so the gateway needs
 *   no store to learn it. The hash is checked again on verification;
 * - `repoId`, `agent` and `deliver`: what runs, where, and what it may publish;
 * - `jti` and `exp`: a random id the gateway derives the launch's Idempotency-Key from (a second
 *   click finds the first one's run rather than starting another) and an expiry.
 *
 * A token is not a credential: the gateway acts as the platform user the clicker's Slack id links
 * to, and the launch route re-checks everything (repository reach, the agent, delivery, budget and
 * concurrency) at click time.
 */

export const SLACK_AGENT_RUN_ACTION_ID = 'agent_run_launch';
/** How long a launch confirmation stays clickable. */
export const SLACK_AGENT_RUN_TOKEN_TTL_MS = 15 * 60_000;

export interface SlackAgentRunClaims {
  /** Random id; the gateway derives the launch's Idempotency-Key from it. */
  jti: string;
  slackUserId: string;
  /** The Slack channel id (`C…`) the confirmation was posted in. */
  channelId: string;
  threadTs: string;
  prompt: string;
  promptHash: string;
  repoId: string;
  /** `<key>` or `<key>@<version>`, the agent-run launch grammar. */
  agent: string;
  deliver: AgentRunPayload['deliver'];
  /** Expiry, epoch milliseconds. */
  exp: number;
}

export type SlackAgentRunTokenIssue = 'malformed' | 'bad-signature' | 'expired';

export function slackAgentRunPromptHash(prompt: string): string {
  return crypto.createHash('sha256').update(`slack-agent-run-prompt\n${prompt}`).digest('hex');
}

function hmacHex(secret: string, data: string): string {
  return crypto.createHmac('sha256', secret).update(`slack-agent-run:${data}`).digest('hex');
}

export function signSlackAgentRunToken(claims: SlackAgentRunClaims, secret: string): string {
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${body}.${hmacHex(secret, body)}`;
}

const DELIVERIES: ReadonlySet<string> = new Set(AGENT_RUN_DELIVERIES);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function verifySlackAgentRunToken(
  raw: string | undefined,
  secret: string,
  now: number = Date.now()
): { ok: true; claims: SlackAgentRunClaims } | { ok: false; issue: SlackAgentRunTokenIssue } {
  const [body, sig, ...rest] = (raw ?? '').split('.');
  if (!body || !sig || rest.length > 0) {
    return { issue: 'malformed', ok: false };
  }
  const expected = Buffer.from(hmacHex(secret, body));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    return { issue: 'bad-signature', ok: false };
  }
  let c: Partial<SlackAgentRunClaims>;
  try {
    c = JSON.parse(Buffer.from(body, 'base64url').toString()) as Partial<SlackAgentRunClaims>;
  } catch {
    return { issue: 'malformed', ok: false };
  }
  if (
    typeof c !== 'object' ||
    c === null ||
    typeof c.jti !== 'string' ||
    !/^[0-9a-f]{16,64}$/.test(c.jti) ||
    typeof c.slackUserId !== 'string' ||
    !c.slackUserId ||
    typeof c.channelId !== 'string' ||
    !c.channelId ||
    typeof c.threadTs !== 'string' ||
    !c.threadTs ||
    typeof c.prompt !== 'string' ||
    !c.prompt ||
    typeof c.promptHash !== 'string' ||
    typeof c.repoId !== 'string' ||
    !UUID_RE.test(c.repoId) ||
    typeof c.agent !== 'string' ||
    !AGENT_REF_RE.test(c.agent) ||
    typeof c.deliver !== 'string' ||
    !DELIVERIES.has(c.deliver) ||
    typeof c.exp !== 'number' ||
    // The signed prompt must still be the text the hash names.
    c.promptHash !== slackAgentRunPromptHash(c.prompt)
  ) {
    return { issue: 'malformed', ok: false };
  }
  if (c.exp <= now) {
    return { issue: 'expired', ok: false };
  }
  return { claims: c as SlackAgentRunClaims, ok: true };
}
