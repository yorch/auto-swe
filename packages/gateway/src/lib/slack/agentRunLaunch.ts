import type { PlatformRole } from '@auto-swe/shared';
import {
  AGENT_REF_RE,
  AGENT_RUN_DELIVERIES,
  AGENT_RUN_MAX_PROMPT_CHARS,
  type AgentRunDelivery,
  isLaunchableAgentKey,
  ModelSpecSchema,
} from '@auto-swe/shared/lib/agentRun';
import { resolveRepoAccessGateOrLastKnown } from '@auto-swe/shared/lib/repoAccessGate';
import { isRepoTeam } from '@auto-swe/shared/lib/repoMembership';
import {
  AGENT_RUN_FINAL_STATUSES,
  type AgentRunFinalStatus,
  slackAgentRunFinalText,
} from '@auto-swe/shared/lib/slackAgentRunStatusText';
import {
  resolveSlackBotTokenForSlackChannel,
  resolveSlackBotTokenForWorkspace,
  resolveWebUrl,
} from '@auto-swe/shared/lib/systemConfig';
import { isPlatformAdmin } from '@auto-swe/shared/permissions';
import type { FastifyInstance } from 'fastify';
import { escapeSlackMrkdwn } from '../hitlSlackSync.js';
import { asPlatformAdmin } from '../platformAdminScope.js';
import { postSlackMessageTo, updateSlackMessage } from '../slack.js';
import { reachableConnections } from '../tenantScope.js';

/**
 * Agent runs started from Slack: the `/auto-swe run <org/repo> <prompt>` slash command and the
 * channel assistant's "Start agent run" button share this one launch path.
 *
 * {@link launchAgentRunAsSlackUser} makes an in-process call to `POST /api/v1/agent-runs`, the
 * route the dashboard, the CLI and the REST API call, presenting a short-lived access token minted
 * for the platform user the Slack account is linked to. Nothing about the launch is decided here:
 * `requireAuth` re-reads the user (a deactivated one is refused) and the repository access gate,
 * and the route's launch pipeline applies every check it applies to anyone else (repository reach,
 * the approved hosts, the agent, the model allowlist, delivery and push permission, the budget
 * tier, concurrency and the kill switch). The token is never stored, logged or sent off the process.
 *
 * Slack identity is the account link (`User.slackId`, set by the Slack OAuth link flow at
 * `/api/v1/auth/slack/connect`); an unlinked or deactivated Slack user launches nothing.
 */

/** The agent a slash-command launch runs when it names none. */
export const SLACK_DEFAULT_AGENT = 'implementer';

/** Longest prompt excerpt quoted in a status message; the full prompt is on the run. */
const PROMPT_EXCERPT_CHARS = 280;

export interface SlackRunCommand {
  /** `org/name` or a repository UUID, as typed. */
  repo: string;
  prompt: string;
  agent: string;
  deliver: AgentRunDelivery;
  model?: string;
}

export type ParsedSlackRunCommand =
  | { kind: 'launch'; command: SlackRunCommand }
  /** Not the agent-run form: `/auto-swe run [description]` opens the work-request modal as before. */
  | { kind: 'modal' }
  | { kind: 'error'; message: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `org/name`: one slash, GitHub-style owner and repository names. */
const REPO_REF_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FLAGS = new Set(['agent', 'deliver', 'model']);

export const SLACK_RUN_USAGE =
  'Usage: `/auto-swe run <org/repo> <prompt>` with optional `--agent <key>`, ' +
  '`--deliver none|branch|draft_pr` and `--model <provider/model>` before the prompt.';

function looksLikeRepoRef(token: string): boolean {
  return REPO_REF_RE.test(token) || UUID_RE.test(token);
}

/** Slack escapes `&`, `<` and `>` in slash-command text; the prompt is the text the person typed. */
function unescapeSlackText(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/**
 * Parse the text after `/auto-swe run`. The agent-run form is `[flags] <org/repo> [flags] <prompt>`;
 * flags end at the first word that is not one, and the prompt is the rest of the text verbatim.
 * Text whose first word is neither a flag nor a repository reference (`org/name` or a UUID) is the
 * older `/auto-swe run [description]` form, which opens the work-request modal.
 */
export function parseSlackRunCommand(arg: string): ParsedSlackRunCommand {
  const text = arg.trim();
  if (!text) {
    return { kind: 'modal' };
  }
  const flags: Record<string, string> = {};
  let repo: string | undefined;
  let rest = text;
  let sawFlag = false;
  for (;;) {
    rest = rest.trimStart();
    const match = /^\S+/.exec(rest);
    if (!match) {
      break;
    }
    const word = match[0];
    if (word.startsWith('--')) {
      sawFlag = true;
      const eq = word.indexOf('=');
      const name = (eq === -1 ? word.slice(2) : word.slice(2, eq)).toLowerCase();
      if (!FLAGS.has(name)) {
        return { kind: 'error', message: `Unknown option \`${word}\`.\n${SLACK_RUN_USAGE}` };
      }
      if (flags[name] !== undefined) {
        return { kind: 'error', message: `\`--${name}\` was given twice.\n${SLACK_RUN_USAGE}` };
      }
      rest = rest.slice(word.length);
      if (eq !== -1) {
        flags[name] = word.slice(eq + 1);
      } else {
        const value = /^\s*(\S+)/.exec(rest);
        if (!value?.[1] || value[1].startsWith('--')) {
          return { kind: 'error', message: `\`--${name}\` needs a value.\n${SLACK_RUN_USAGE}` };
        }
        flags[name] = value[1];
        rest = rest.slice(value[0].length);
      }
      if (!flags[name]) {
        return { kind: 'error', message: `\`--${name}\` needs a value.\n${SLACK_RUN_USAGE}` };
      }
      continue;
    }
    if (repo === undefined) {
      if (!looksLikeRepoRef(word)) {
        if (sawFlag) {
          return {
            kind: 'error',
            message: `\`${escapeSlackMrkdwn(word)}\` is not a repository (\`org/name\`).\n${SLACK_RUN_USAGE}`,
          };
        }
        return { kind: 'modal' };
      }
      repo = word;
      rest = rest.slice(word.length);
      continue;
    }
    break;
  }
  if (repo === undefined) {
    return { kind: 'error', message: `Name a repository.\n${SLACK_RUN_USAGE}` };
  }
  const prompt = unescapeSlackText(rest.trim());
  if (!prompt) {
    return { kind: 'error', message: `Say what the agent should do.\n${SLACK_RUN_USAGE}` };
  }
  if (prompt.length > AGENT_RUN_MAX_PROMPT_CHARS) {
    return {
      kind: 'error',
      message: `That prompt is over ${AGENT_RUN_MAX_PROMPT_CHARS} characters; start the run from the dashboard instead.`,
    };
  }
  const agent = flags.agent ?? SLACK_DEFAULT_AGENT;
  const agentKey = agent.split('@')[0] ?? '';
  if (!AGENT_REF_RE.test(agent) || !isLaunchableAgentKey(agentKey)) {
    return {
      kind: 'error',
      message: `\`${escapeSlackMrkdwn(agent)}\` is not an agent an agent run can launch.`,
    };
  }
  const deliver = (flags.deliver ?? 'none') as AgentRunDelivery;
  if (!AGENT_RUN_DELIVERIES.includes(deliver)) {
    return {
      kind: 'error',
      message: `\`--deliver\` must be one of ${AGENT_RUN_DELIVERIES.map((d) => `\`${d}\``).join(', ')}.`,
    };
  }
  if (flags.model !== undefined && !ModelSpecSchema.safeParse(flags.model).success) {
    return {
      kind: 'error',
      message:
        '`--model` must be a `<provider>/<model-id>` spec, e.g. `anthropic/claude-sonnet-5-5`.',
    };
  }
  return {
    command: {
      agent,
      deliver,
      ...(flags.model ? { model: flags.model } : {}),
      prompt,
      repo,
    },
    kind: 'launch',
  };
}

export interface SlackLaunchUser {
  id: string;
  role: PlatformRole;
  slackId: string | null;
}

/**
 * The repository `ref` (`org/name`, case-insensitive, or an id) names among the active git
 * repositories `user` can reach, under the repository access gate; null when it names none. The
 * same reach rule as the run modal's picker: a repository the user cannot reach answers exactly as
 * one that does not exist. The launch route checks reach again.
 */
export async function findSlackLaunchRepo(
  fastify: FastifyInstance,
  user: SlackLaunchUser,
  ref: string
): Promise<{ id: string; label: string } | null> {
  const gate = (await resolveRepoAccessGateOrLastKnown()) ?? undefined;
  const reach = isPlatformAdmin(user) ? null : reachableConnections({ sub: user.id }, gate);
  const named = UUID_RE.test(ref)
    ? { id: ref }
    : {
        organizationName: { equals: ref.split('/')[0] ?? '', mode: 'insensitive' as const },
        repoName: { equals: ref.split('/')[1] ?? '', mode: 'insensitive' as const },
      };
  const rows = await asPlatformAdmin(
    user,
    'an admin may launch on any repository',
    ['Connection'],
    () =>
      fastify.prisma.connection.findMany({
        select: { id: true, organizationName: true, repoName: true },
        take: 2,
        where: { AND: [...(reach ? [reach] : []), { isActive: true, type: 'git_repo' }, named] },
      })
  );
  // Two repositories under one name (different hosts) is ambiguous: refuse rather than guess.
  if (rows.length !== 1 || !rows[0]) {
    return null;
  }
  return { id: rows[0].id, label: `${rows[0].organizationName}/${rows[0].repoName}` };
}

export type SlackLaunchResult =
  | { ok: true; workRequestId: string; deduplicated: boolean }
  | { ok: false; status: number; code: string; message: string };

/**
 * Launch an agent run as `user` through `POST /api/v1/agent-runs`, in process. `idempotencyKey`
 * becomes the `Idempotency-Key` header (a Slack button derives it from its token, so a second click
 * finds the first click's run instead of starting another).
 */
export async function launchAgentRunAsSlackUser(
  fastify: FastifyInstance,
  user: SlackLaunchUser,
  body: {
    agent: string;
    deliver: AgentRunDelivery;
    model?: string;
    prompt: string;
    repoId: string;
  },
  idempotencyKey?: string
): Promise<SlackLaunchResult> {
  // Minted per launch and used once, in this process. `requireAuth` verifies it like any other
  // access token and re-reads the user, so it asserts nothing the user record does not.
  const token = fastify.auth.signAccessToken({
    role: user.role,
    sub: user.id,
    ...(user.slackId ? { slackId: user.slackId } : {}),
  });
  const res = await fastify.inject({
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    },
    method: 'POST',
    payload: body,
    url: '/api/v1/agent-runs',
  });
  let parsed: unknown;
  try {
    parsed = res.payload ? JSON.parse(res.payload) : undefined;
  } catch {
    parsed = undefined;
  }
  const data = (parsed as { data?: { workRequestId?: unknown; deduplicated?: unknown } })?.data;
  if (res.statusCode >= 200 && res.statusCode < 300 && typeof data?.workRequestId === 'string') {
    return {
      deduplicated: data.deduplicated === true,
      ok: true,
      workRequestId: data.workRequestId,
    };
  }
  const err = (parsed as { error?: { code?: unknown; message?: unknown } })?.error;
  return {
    code: typeof err?.code === 'string' ? err.code : 'LAUNCH_FAILED',
    message: typeof err?.message === 'string' ? err.message : 'The agent run could not be started',
    ok: false,
    status: res.statusCode,
  };
}

/** The dashboard page that follows a launched request. */
export function agentRunRequestUrl(workRequestId: string): string {
  return `${resolveWebUrl().replace(/\/+$/, '')}/requests?request=${encodeURIComponent(workRequestId)}`;
}

const DELIVER_LABEL: Record<AgentRunDelivery, string> = {
  branch: 'pushes a branch',
  draft_pr: 'opens a draft pull request',
  none: 'shows the diff only',
};

/**
 * The status message a Slack launch posts. Everything from outside (the prompt, the agent and
 * repository names) is escaped, so none of it can carry a broadcast mention, a link or markup. The
 * worker replaces the text with the run's outcome when it ends.
 */
export function slackAgentRunStatusText(input: {
  agent: string;
  deliver: AgentRunDelivery;
  prompt: string;
  repoLabel: string;
  slackUserId: string | null;
  workRequestId: string;
}): string {
  const excerpt =
    input.prompt.length > PROMPT_EXCERPT_CHARS
      ? `${input.prompt.slice(0, PROMPT_EXCERPT_CHARS)}…`
      : input.prompt;
  const quote = escapeSlackMrkdwn(excerpt)
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  const who =
    input.slackUserId && /^[UW][A-Z0-9]+$/.test(input.slackUserId)
      ? `<@${input.slackUserId}> started`
      : 'Started';
  return (
    `:robot_face: ${who} an agent run: \`${escapeSlackMrkdwn(input.agent)}\` on ` +
    `*${escapeSlackMrkdwn(input.repoLabel)}* (${DELIVER_LABEL[input.deliver]}).\n${quote}\n` +
    `:hourglass_flowing_sand: Running. <${agentRunRequestUrl(input.workRequestId)}|Open in auto-swe>`
  );
}

/** A Slack user id the bot can open a direct message with. */
const SLACK_USER_ID_RE = /^[UW][A-Z0-9]+$/;

/**
 * Whether `slackChannelId` is a registered channel (`SlackChannel`, active, in the workspace the
 * request came from when that is known) bound to the repository's owning team or to a team the
 * repository is shared with. Only such a channel gets the public status message: it names the
 * asker, the repository and the prompt, and any other channel (another team's, an unregistered
 * one, a DM with someone else) may hold people who cannot see that repository. False when it
 * cannot be read.
 */
export async function slackChannelSharesRepoTeam(
  fastify: FastifyInstance,
  input: { slackChannelId: string; slackTeamId?: string | undefined; repoId: string }
): Promise<boolean> {
  try {
    const repo = await fastify.prisma.connection.findUnique({
      select: { shares: { select: { teamId: true } }, teamId: true },
      where: { id: input.repoId },
    });
    if (!repo) {
      return false;
    }
    const teamIds = [repo.teamId, ...repo.shares.map((share) => share.teamId)];
    const channel = await fastify.prisma.slackChannel.findFirst({
      select: { teamId: true },
      where: {
        isActive: true,
        slackChannelId: input.slackChannelId,
        teamId: { in: teamIds },
        ...(input.slackTeamId ? { workspace: { slackTeamId: input.slackTeamId } } : {}),
      },
    });
    return Boolean(channel && isRepoTeam(repo, channel.teamId));
  } catch {
    return false;
  }
}

/** Where a launch's status message went: the channel, the asker's DM, or nowhere. */
export type SlackStatusPlacement = 'channel' | 'dm' | false;

/**
 * Post the run's status message and record it on the run's request, so the worker can edit it
 * with the outcome and thread its notices under it.
 *
 * It goes to `slackChannelId` (in `threadTs` when given) only when that channel is bound to one of
 * the repository's teams ({@link slackChannelSharesRepoTeam}); otherwise to the asker's direct
 * message with the bot, so the asker, the repository and the prompt are never posted where people
 * outside the repository's teams read. The later edit goes wherever the message went.
 *
 * The launch returned before this records the message, so a very short run can end first and its
 * worker see no message to edit. After recording, this reads the run: when it has already ended,
 * the gateway edits the message itself with the same text the worker writes (the worker also reads
 * the record again after ending, so one of the two always edits it).
 *
 * Best-effort: the run is already started, so a Slack or database failure only costs the status
 * message, and the caller then tells the person privately instead.
 */
export async function postSlackAgentRunStatus(
  fastify: FastifyInstance,
  input: {
    /** The channel it was asked in; absent when Slack named none. */
    slackChannelId: string | undefined;
    /** The Slack workspace (`T…`) it was asked in, when Slack named it. */
    slackTeamId?: string | undefined;
    threadTs?: string;
    /** The asker, for the direct message when the channel does not qualify. */
    slackUserId: string | null;
    repoId: string;
    text: string;
    workRequestId: string;
    /** What the final edit names, as the worker's edit names it. */
    agent: string;
    repoLabel: string;
  }
): Promise<SlackStatusPlacement> {
  try {
    const inChannel = input.slackChannelId
      ? await slackChannelSharesRepoTeam(fastify, {
          repoId: input.repoId,
          slackChannelId: input.slackChannelId,
          slackTeamId: input.slackTeamId,
        })
      : false;
    let posted: { ts: string; channel: string } | null = null;
    let token: string | null = null;
    if (inChannel && input.slackChannelId) {
      token = await resolveSlackBotTokenForSlackChannel(input.slackChannelId);
      posted = await postSlackMessageTo(
        {
          channel: input.slackChannelId,
          text: input.text,
          ...(input.threadTs ? { threadTs: input.threadTs } : {}),
        },
        token ?? undefined
      );
    } else if (input.slackUserId && SLACK_USER_ID_RE.test(input.slackUserId)) {
      token = input.slackTeamId
        ? await resolveSlackBotTokenForWorkspace(input.slackTeamId)
        : await resolveSlackBotTokenForSlackChannel(input.slackChannelId ?? '');
      posted = await postSlackMessageTo(
        { channel: input.slackUserId, text: input.text },
        token ?? undefined
      );
    }
    if (!posted) {
      return false;
    }
    await fastify.prisma.runInput.update({
      data: {
        slackChannelId: posted.channel,
        // The thread the run's notices go to: the thread it was asked in, or the status message
        // itself when it was posted at the top of the channel or in the direct message.
        slackMessageTs: (inChannel ? input.threadTs : undefined) ?? posted.ts,
        slackStatusTs: posted.ts,
      },
      where: { id: input.workRequestId },
    });
    await editIfAlreadyEnded(fastify, input, posted, token);
    return inChannel ? 'channel' : 'dm';
  } catch (err) {
    fastify.log.warn(
      { err: err instanceof Error ? err.name : 'unknown', workRequestId: input.workRequestId },
      'slack agent run status message could not be posted or recorded'
    );
    return false;
  }
}

/** The gateway's half of the race in {@link postSlackAgentRunStatus}. Never throws. */
async function editIfAlreadyEnded(
  fastify: FastifyInstance,
  input: { agent: string; repoLabel: string; workRequestId: string },
  posted: { ts: string; channel: string },
  token: string | null
): Promise<void> {
  try {
    const run = await fastify.prisma.workflowRun.findFirst({
      orderBy: { startedAt: 'desc' },
      select: { contextSnapshot: true, status: true },
      where: { workRequestId: input.workRequestId },
    });
    if (!run || !AGENT_RUN_FINAL_STATUSES.has(run.status)) {
      return;
    }
    let requestUrl: string | null = null;
    try {
      requestUrl = agentRunRequestUrl(input.workRequestId);
    } catch {
      requestUrl = null;
    }
    await updateSlackMessage(
      {
        channel: posted.channel,
        text: slackAgentRunFinalText({
          agent: input.agent,
          contextSnapshot: run.contextSnapshot,
          repoLabel: input.repoLabel,
          requestUrl,
          status: run.status as AgentRunFinalStatus,
        }),
        ts: posted.ts,
      },
      token ?? undefined
    );
  } catch (err) {
    fastify.log.warn(
      { err: err instanceof Error ? err.name : 'unknown', workRequestId: input.workRequestId },
      'slack agent run status message could not be brought up to date'
    );
  }
}

/**
 * Reply privately through a Slack `response_url` (slash commands and interactions carry one). Only
 * a Slack hooks URL is posted to; anything else is dropped. Best-effort.
 */
export async function respondViaResponseUrl(
  responseUrl: string | undefined,
  text: string
): Promise<void> {
  if (!responseUrl) {
    return;
  }
  try {
    const url = new URL(responseUrl);
    if (url.protocol !== 'https:' || url.hostname !== 'hooks.slack.com') {
      return;
    }
    await fetch(url, {
      body: JSON.stringify({ replace_original: false, response_type: 'ephemeral', text }),
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    /* best-effort */
  }
}

/** The private reply for a refused launch: the route's own message, escaped. */
export function slackLaunchRefusalText(result: { code: string; message: string }): string {
  return `:no_entry: I couldn't start that agent run (${escapeSlackMrkdwn(result.code)}): ${escapeSlackMrkdwn(result.message)}`;
}
