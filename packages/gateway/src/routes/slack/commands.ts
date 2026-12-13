import {
  resolveSlackBotTokenForWorkspace,
  resolveSlackConfig,
} from '@auto-swe/shared/lib/systemConfig';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { escapeSlackMrkdwn } from '../../lib/hitlSlackSync.js';
import {
  agentRunRequestUrl,
  findSlackLaunchRepo,
  launchAgentRunAsSlackUser,
  parseSlackRunCommand,
  postSlackAgentRunStatus,
  respondViaResponseUrl,
  type SlackLaunchUser,
  type SlackRunCommand,
  slackAgentRunStatusText,
  slackLaunchRefusalText,
} from '../../lib/slack/agentRunLaunch.js';
import { buildRunModalView } from '../../lib/slack/runModal.js';
import {
  ephemeral,
  findTemplateByName,
  formatTemplateList,
  formatTemplateShow,
  listVisibleTemplates,
  slashHelpText,
} from '../../lib/slack/slashCommands.js';
import { openSlackView, verifySlackSignature } from '../../lib/slack.js';

export async function registerCommandRoutes(fastify: FastifyInstance): Promise<void> {
  // POST /api/v1/auth/slack/commands — Handle Slack slash commands
  // The slash command is `/auto-swe` (configured in the Slack app manifest). It
  // dispatches on `text` to subcommands:
  //   /auto-swe workflows list            → list visible workflow templates
  //   /auto-swe workflows show <name>     → show one template's spec
  //   /auto-swe run                       → open the work-request modal (workflow picker)
  //   /auto-swe run <org/repo> <prompt>   → start an agent run as the linked user (optional
  //                                         `--agent`, `--deliver`, `--model` before the prompt)
  // The slash-command handler must reply within 3s so we keep the handlers thin
  // (no Temporal start here — modal submit handles that; an agent run is launched after the
  // acknowledgement, out of band).
  fastify.post(
    '/commands',
    {
      config: {
        authz: 'public',
        publicReason: 'Slack request signature (signing secret) verified by verifySlackSignature',
        rawBody: true,
      },
    },
    async (request, reply) => {
      const { signingSecret } = await resolveSlackConfig();
      if (!signingSecret) {
        return reply.status(503).send({
          error: { code: 'SLACK_NOT_CONFIGURED', message: 'Slack signing secret not configured' },
        });
      }
      const timestamp = request.headers['x-slack-request-timestamp'] as string | undefined;
      const signature = request.headers['x-slack-signature'] as string | undefined;
      const rawBody = (request as FastifyRequest & { rawBody?: string | Buffer }).rawBody;
      if (
        !timestamp ||
        !signature ||
        !rawBody ||
        !verifySlackSignature(rawBody.toString(), timestamp, signature, signingSecret)
      ) {
        return reply.status(401).send({
          error: { code: 'SLACK_AUTH_FAILED', message: 'Invalid Slack signature' },
        });
      }

      // Slack sends slash commands as application/x-www-form-urlencoded
      const body = request.body as Record<string, string | undefined>;
      const slackUserId = body.user_id ?? '';
      const text = (body.text ?? '').trim();
      const triggerId = body.trigger_id ?? '';
      const channelId = body.channel_id ?? '';

      const user = slackUserId
        ? await fastify.prisma.user.findFirst({ where: { isActive: true, slackId: slackUserId } })
        : null;
      if (!user) {
        // Ephemeral reply — only visible to the invoking user
        return ephemeral(
          'Your Slack account is not linked to auto-swe. Visit /api/v1/auth/slack/connect to link it.'
        );
      }

      const [head, ...rest] = text.split(/\s+/).filter(Boolean);
      const sub = head ?? '';
      const arg = rest.join(' ').trim();

      try {
        if (sub === 'workflows' && (rest[0] ?? '') === 'list') {
          const tpls = await listVisibleTemplates(fastify, user);
          return ephemeral(formatTemplateList(tpls));
        }
        if (sub === 'workflows' && (rest[0] ?? '') === 'show') {
          const name = rest.slice(1).join(' ').trim();
          if (!name) {
            return ephemeral('Usage: `/auto-swe workflows show <name>`');
          }
          const tpl = await findTemplateByName(fastify, user, name);
          if (!tpl) {
            return ephemeral(`No workflow template named "${name}" is visible to you.`);
          }
          return ephemeral(formatTemplateShow(tpl));
        }
        if (sub === 'run') {
          // `/auto-swe run <org/repo> <prompt>` starts an agent run; anything else keeps opening
          // the work-request modal, with the text as its description.
          const parsed = parseSlackRunCommand(arg);
          if (parsed.kind === 'error') {
            return ephemeral(parsed.message);
          }
          if (parsed.kind === 'launch') {
            const repo = await findSlackLaunchRepo(fastify, user, parsed.command.repo);
            if (!repo) {
              return ephemeral(
                `No repository \`${escapeSlackMrkdwn(parsed.command.repo)}\` that you can reach. Name it as \`org/name\`.`
              );
            }
            // Acknowledge now (Slack waits 3 s at most) and launch out of band; the outcome is the
            // status message (in the channel when it belongs to one of the repository's teams, in
            // the person's DM otherwise), or a private reply when the launch is refused.
            void launchFromSlashCommand(fastify, request, user, parsed.command, repo, {
              channelId,
              responseUrl: body.response_url,
              slackTeamId: body.team_id,
              triggerId,
            });
            return ephemeral(
              `:hourglass_flowing_sand: Starting an agent run on *${escapeSlackMrkdwn(repo.label)}*…`
            );
          }
          if (!triggerId) {
            return ephemeral('Slack did not provide a trigger_id — please try again.');
          }
          const built = await buildRunModalView(fastify, user, channelId, arg);
          if (!built.ok) {
            return ephemeral(built.error);
          }
          // Per-workspace token (Full multi-workspace): the slash command carries
          // the invoking workspace's `team_id` — open the modal with that
          // workspace's bot token (singleton fallback inside the resolver).
          const slackBotToken = await resolveSlackBotTokenForWorkspace(body.team_id ?? '');
          const opened = await openSlackView(
            { triggerId, view: built.view },
            slackBotToken ?? undefined
          );
          if (!opened.ok) {
            return ephemeral(`Could not open modal: ${opened.error ?? 'unknown error'}`);
          }
          return reply.send(''); // empty 200 ack
        }
        if (sub === 'help' || sub === '' || sub === undefined) {
          return ephemeral(slashHelpText());
        }
        return ephemeral(`Unknown subcommand "${sub}".\n\n${slashHelpText()}`);
      } catch (err) {
        request.log.error({ err }, 'slack slash command failed');
        return ephemeral(
          `Command failed: ${err instanceof Error ? err.message : 'internal error'}`
        );
      }
    }
  );
}

/** Namespaces a slash command's `trigger_id` as the launch's Idempotency-Key. */
const SLASH_COMMAND_IDEMPOTENCY_PREFIX = 'slack-command-agent-run:';

/**
 * The out-of-band half of `/auto-swe run <org/repo> <prompt>`: launch through the agent-run route
 * as the linked user, then post the status message (the worker edits it with the outcome). It goes
 * into the channel the command was typed in only when that channel is bound to one of the
 * repository's teams, and to the person's direct message with the bot otherwise
 * (`postSlackAgentRunStatus`). A refusal, or a status message the bot could not post, is told to
 * the person privately. Never throws.
 *
 * The launch carries an Idempotency-Key derived from Slack's `trigger_id`, which is unique per
 * invocation: a command Slack delivers twice (a retry after a slow acknowledgement) finds the first
 * delivery's run instead of starting a second one.
 */
async function launchFromSlashCommand(
  fastify: FastifyInstance,
  request: FastifyRequest,
  user: SlackLaunchUser,
  command: SlackRunCommand,
  repo: { id: string; label: string },
  slack: {
    channelId: string;
    responseUrl: string | undefined;
    slackTeamId: string | undefined;
    triggerId: string;
  }
): Promise<void> {
  try {
    const launched = await launchAgentRunAsSlackUser(
      fastify,
      user,
      {
        agent: command.agent,
        deliver: command.deliver,
        ...(command.model ? { model: command.model } : {}),
        prompt: command.prompt,
        repoId: repo.id,
      },
      slack.triggerId ? `${SLASH_COMMAND_IDEMPOTENCY_PREFIX}${slack.triggerId}` : undefined
    );
    if (!launched.ok) {
      await respondViaResponseUrl(slack.responseUrl, slackLaunchRefusalText(launched));
      return;
    }
    if (launched.deduplicated) {
      // A second delivery of the same command: the first one already posted its status.
      return;
    }
    const placed = await postSlackAgentRunStatus(fastify, {
      agent: command.agent,
      repoId: repo.id,
      repoLabel: repo.label,
      slackChannelId: slack.channelId || undefined,
      slackTeamId: slack.slackTeamId,
      slackUserId: user.slackId,
      text: slackAgentRunStatusText({
        agent: command.agent,
        deliver: command.deliver,
        prompt: command.prompt,
        repoLabel: repo.label,
        slackUserId: user.slackId,
        workRequestId: launched.workRequestId,
      }),
      workRequestId: launched.workRequestId,
    });
    if (placed === 'dm') {
      await respondViaResponseUrl(
        slack.responseUrl,
        `:white_check_mark: Agent run started on *${escapeSlackMrkdwn(repo.label)}*. ` +
          'Its status is in your direct messages with me: this channel is not registered to a ' +
          'team that has this repository, so I do not post it here.'
      );
    } else if (!placed) {
      await respondViaResponseUrl(
        slack.responseUrl,
        `:white_check_mark: Agent run started on *${escapeSlackMrkdwn(repo.label)}*. ` +
          `<${agentRunRequestUrl(launched.workRequestId)}|Open in auto-swe>`
      );
    }
  } catch (err) {
    request.log.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'slack agent run launch failed'
    );
    await respondViaResponseUrl(
      slack.responseUrl,
      ':warning: I could not start that agent run right now. Try again in a moment.'
    );
  }
}
