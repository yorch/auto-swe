import type { Prisma } from '@auto-swe/shared';
import { resolveSlackBotTokenForSlackChannel } from '@auto-swe/shared/lib/systemConfig';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { writeAuditLog } from '../lib/auditLog.js';
import { can, heldScope } from '../lib/authz.js';
import {
  type HitlResolveErrorCode,
  resolvedViaForAuthMethod,
  resolveHitlStep,
} from '../lib/hitlResolve.js';
import { syncSlackHumanStepOutcome } from '../lib/hitlSlackSync.js';
import { sendError } from '../lib/httpErrors.js';
import {
  answerableStepIds,
  humanStepListWhere,
  humanStepMineScope,
  humanStepSearchWhere,
  humanStepTeamScope,
} from '../lib/humanStepFilters.js';
import { NUDGE_INTERVAL_MS, nudgeSlackMessage, nudgeText } from '../lib/humanStepNudge.js';
import { ownerTeamIdsOfStepRun, STEP_RUN_OWNER_SELECT } from '../lib/humanStepOwners.js';
import { anyOfTeams } from '../lib/launchAuthorization.js';
import { booleanQueryParam } from '../lib/queryParams.js';
import { ownerTeamOfRun, RUN_OWNER_TEAM_SELECT } from '../lib/runTeamScope.js';
import { buildWorkflowHumanStepVisibilityFilter } from '../lib/runVisibility.js';
import { postSlackMessage } from '../lib/slack.js';
import { assertTeamParam } from '../lib/teamParam.js';
import { sendTemporalUnavailable } from '../lib/temporalErrors.js';
import { requireAuth, requireUser } from '../plugins/auth.js';

/** The run's repository: its owning team (for `ownerTeam`) and the name shown beside a step. */
const STEP_REPO_SELECT = {
  select: {
    organizationName: true,
    repoName: true,
    team: RUN_OWNER_TEAM_SELECT.connection.select.team,
  },
} as const;

type RepoRef = {
  organizationName?: string | null;
  repoName?: string | null;
  team: { id: string; name: string; slug: string };
};

/** `org/repo` for a git repository, or null when the run has none or it records no name. */
function repositoryOf(run: {
  connection?: RepoRef | null;
  workRequest?: { connection?: RepoRef | null } | null;
}): string | null {
  const repo = run.connection ?? run.workRequest?.connection;
  if (!repo?.repoName) {
    return null;
  }
  return repo.organizationName ? `${repo.organizationName}/${repo.repoName}` : repo.repoName;
}

const StepIdParam = z.object({ id: z.string().uuid() });

const ListQuery = z.object({
  /** Only pending steps the caller may answer and has not already answered. */
  actionable: booleanQueryParam(false),
  /**
   * Only steps the caller answered, of any kind and outcome: the step's `resolvedBy` is the caller
   * (single-approver answers, rejects, decisions, inputs, reviews, and the response that completed a
   * multi-approver step) or the caller has a recorded approval row on it. Only narrows the list.
   */
  answeredByMe: booleanQueryParam(false),
  /** Include `meta.total` even when no page parameter is given (the sidebar badge reads it). */
  count: booleanQueryParam(false),
  /** Only steps of this kind. */
  kind: z.enum(['APPROVAL', 'DECISION', 'INPUT', 'REVIEW']).optional(),
  /** Page size; defaults to 100 for `PENDING` and 200 for `ALL`. */
  limit: z.coerce.number().int().min(1).max(200).optional(),
  /**
   * Only steps on runs of the caller's own teams' work: a repository one of their teams owns or
   * is shared, or a template one of their teams owns. A platform ADMIN's visibility is every run,
   * so this is what makes their list match the desk summary's count. Only narrows the list.
   */
  mine: booleanQueryParam(false),
  offset: z.coerce.number().int().min(0).optional(),
  overdue: booleanQueryParam(false),
  /**
   * Case-insensitive text search over the step's title and description, the run's ticket id and
   * request description, and its repository (`org/repo`). Only narrows the list.
   */
  q: z.string().trim().max(200).optional(),
  runId: z.string().uuid().optional(),
  sort: z
    .enum(['requestedAt:asc', 'requestedAt:desc', 'timeoutAt:asc', 'timeoutAt:desc'])
    .default('requestedAt:desc'),
  status: z.enum(['PENDING', 'ALL']).default('PENDING'),
  /**
   * Only steps on runs of this team's work: a repository it owns or that is shared to it, or a
   * template it owns. The caller must be a member of the team (404 otherwise; a platform ADMIN
   * passes). Only narrows the list.
   */
  teamId: z.string().uuid().optional(),
});

const RespondBody = z.object({
  action: z.string().min(1).max(50),
  /** An approver's note on an approval step; recorded and shown to the requester. */
  comment: z.string().max(2000).optional(),
  value: z.unknown().optional(),
});

const ErrorResponseSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

const HumanStepRunSchema = z.object({
  id: z.string().uuid(),
  /** The team that owns the run's repository; null when the run has none. */
  ownerTeam: z.object({ id: z.string(), name: z.string(), slug: z.string() }).nullable(),
  /** The run's repository as `org/repo`; null when it has none. */
  repository: z.string().nullable(),
  status: z.string(),
  workflowId: z.string(),
  workRequest: z
    .object({
      description: z.string().nullable(),
      externalTicketId: z.string().nullable(),
      /** The request's name: its label, else a generated title; null when it has neither. */
      title: z.string().nullable().optional(),
    })
    .nullable(),
  workRequestId: z.string().uuid().nullable(),
});

const HumanStepResponseSchema = z.object({
  action: z.string(),
  byName: z.string().nullable(),
  comment: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  /** A submitted review's text or a chosen decision option; null for other kinds. */
  value: z.string().nullable(),
});

const HumanStepListItemSchema = z.object({
  approvalsRemaining: z.number().int().min(0),
  /** Whether the caller may answer this step now: the actionable filter's rule, not visibility. */
  canAnswer: z.boolean(),
  /**
   * Whether the caller may remind the approvers now: the step is pending, overdue and announced
   * in Slack, and the caller is a platform ADMIN or a LEAD or ADMIN of a team that owns the run.
   */
  canNudge: z.boolean(),
  context: z.unknown().nullable(),
  currentApprovers: z.number().int().min(0),
  description: z.string().nullable(),
  fields: z.unknown().nullable(),
  /** Whether the step's Slack announcement can be replied to; the message itself is never returned. */
  hasSlackThread: z.boolean(),
  id: z.string().uuid(),
  kind: z.string(),
  /** When the approvers were last reminded, or null. */
  lastNudgedAt: z.string().nullable(),
  /**
   * The action the caller answered with, or null: their recorded approval row's action, else the
   * stored action when the caller resolved the step.
   */
  myResponse: z.string().nullable(),
  nodeId: z.string(),
  options: z.unknown().nullable(),
  requestedAt: z.string(),
  requiredApprovers: z.number().int().min(1),
  resolvedAt: z.string().nullable(),
  /** Each recorded answer with its optional comment, oldest first. */
  responses: z.array(HumanStepResponseSchema),
  run: HumanStepRunSchema.nullable(),
  runId: z.string().uuid(),
  status: z.string(),
  timeoutAt: z.string().nullable(),
  title: z.string(),
});

const HumanApprovalSchema = z.object({
  action: z.string(),
  resolvedAt: z.string().nullable(),
  resolvedBy: z.string().uuid().nullable(),
});

const HumanStepDetailSchema = z.object({
  _count: z.object({ humanApprovals: z.number().int() }),
  /** Whether the caller may answer this step now: the actionable filter's rule, not visibility. */
  canAnswer: z.boolean(),
  context: z.unknown().nullable(),
  description: z.string().nullable(),
  fields: z.unknown().nullable(),
  humanApprovals: z.array(HumanApprovalSchema),
  id: z.string().uuid(),
  kind: z.string(),
  nodeId: z.string(),
  options: z.unknown().nullable(),
  payload: z.unknown().nullable(),
  requestedAt: z.string(),
  requiredApprovers: z.number().int().min(1),
  resolvedAt: z.string().nullable(),
  resolvedBy: z.string().uuid().nullable(),
  run: HumanStepRunSchema.nullable(),
  runId: z.string().uuid(),
  signalName: z.string(),
  status: z.string(),
  timeoutAt: z.string().nullable(),
  title: z.string(),
});

const NudgeResponseSchema = z.object({ data: z.object({ nudgedAt: z.string() }) });

const StepListResponseSchema = z.object({
  data: z.array(HumanStepListItemSchema),
  /** Present only when the request asked for a total: `answeredByMe`, `limit` or `offset`. */
  meta: z
    .object({
      limit: z.number().int(),
      offset: z.number().int(),
      /** Rows matching the filters, not capped by `limit`. */
      total: z.number().int().min(0),
    })
    .optional(),
});
const StepDetailResponseSchema = z.object({ data: HumanStepDetailSchema });

const RespondResponseSchema = z.object({
  data: z.object({
    approvalsRemaining: z.number().int().min(0),
    currentApprovers: z.number().int().min(0),
    id: z.string().uuid(),
    requiredApprovers: z.number().int().min(1),
    signalSent: z.boolean(),
    status: z.string(),
  }),
});

/** A step's run as the API shows it: its fields and the owning team, never the relations read for it. */
function projectStepRun<
  R extends {
    id: string;
    status: string;
    workflowId: string;
    workRequestId: string | null;
    workRequest: {
      description: string | null;
      externalTicketId: string | null;
      title?: string | null;
      connection?: RepoRef | null;
    } | null;
    connection?: RepoRef | null;
  },
>(run: R | null) {
  if (!run) {
    return null;
  }
  return {
    id: run.id,
    ownerTeam: ownerTeamOfRun(run),
    repository: repositoryOf(run),
    status: run.status,
    workflowId: run.workflowId,
    workRequest: run.workRequest
      ? {
          description: run.workRequest.description,
          externalTicketId: run.workRequest.externalTicketId,
          title: run.workRequest.title ?? null,
        }
      : null,
    workRequestId: run.workRequestId,
  };
}

function commentOf(value: unknown): string | null {
  if (value && typeof value === 'object' && 'comment' in value) {
    const comment = (value as { comment: unknown }).comment;
    return typeof comment === 'string' && comment ? comment : null;
  }
  return null;
}

function formatDate(value: Date): string;
function formatDate(value: unknown): string | null;
function formatDate(value: unknown): string | null {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string') {
    return value;
  }
  return null;
}

/**
 * HTTP status per resolve-core error code. The resolve logic itself lives in
 * `lib/hitlResolve.ts` so the Slack interactivity handler can share it — this
 * map preserves the inbox route's original wire contract exactly.
 */
const STATUS_BY_CODE: Record<HitlResolveErrorCode, 200 | 400 | 404 | 409 | 502 | 503> = {
  ALREADY_RESOLVED: 409,
  INVALID_ACTION: 400,
  INVALID_VALUE: 400,
  NOT_FOUND: 404,
  REASON_REQUIRED: 400,
  RUN_NOT_RUNNING: 409,
  SIGNAL_FAILED: 502,
  TEMPORAL_UNAVAILABLE: 503,
  UNKNOWN_KIND: 400,
};

const MAX_INBOX_STREAMS_PER_USER = 5;
/** Poll cadence of an open inbox stream. Mutable only so a test can shorten it. */
export const inboxStreamTuning = { pollMs: 3000 };
/** user id → number of currently open `/inbox/stream` connections. */
const openInboxStreams = new Map<string, number>();

/**
 * Every response recorded on a step. Approval rows carry the approvers; a reject (or any
 * single-shot answer) on a multi-approver step resolves through the step's own payload and
 * writes no row, so that response is appended when no row already accounts for it.
 */
function stepResponses(s: {
  kind: string;
  humanApprovals: {
    action: string;
    resolvedAt: Date | null;
    resolvedBy: string | null;
    resolvedByUser: { email?: string | null; name: string | null } | null;
    value: unknown;
  }[];
  payload: unknown;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  resolvedByUser: { email?: string | null; name: string | null } | null;
  status: string;
}) {
  const rows = s.humanApprovals.map((a) => ({
    action: a.action,
    byName: a.resolvedByUser?.name ?? a.resolvedByUser?.email ?? null,
    comment: commentOf(a.value),
    resolvedAt: formatDate(a.resolvedAt),
    value: null,
  }));
  if (s.status !== 'RESOLVED' || !s.payload || typeof s.payload !== 'object') {
    return rows;
  }
  const action = String((s.payload as { action?: unknown }).action ?? 'respond');
  const resolver = (s.payload as { resolvedBy?: unknown }).resolvedBy ?? s.resolvedBy;
  const accounted = s.humanApprovals.some(
    (a) => a.action === action && (resolver == null || a.resolvedBy === resolver)
  );
  if (accounted) {
    return rows;
  }
  return [
    ...rows,
    {
      action,
      byName: s.resolvedByUser?.name ?? s.resolvedByUser?.email ?? null,
      comment: commentOf(s.payload),
      resolvedAt: formatDate(s.resolvedAt),
      value: answerValue(s.kind, s.payload),
    },
  ];
}

/**
 * What the caller answered. A multi-approver approval is a `humanApprovals` row; every other answer
 * (and the approval that completes the step) resolves through the step itself, whose stored payload
 * holds the action. A step resolved by a timeout or by someone else is not the caller's.
 */
function myResponseOf(
  s: {
    humanApprovals: { action: string; resolvedBy: string | null }[];
    payload: unknown;
    resolvedBy: string | null;
    status: string;
  },
  userId: string
): string | null {
  const row = s.humanApprovals.find((a) => a.resolvedBy === userId);
  if (row) {
    return row.action;
  }
  if (s.status !== 'RESOLVED' || s.resolvedBy !== userId) {
    return null;
  }
  const action = (s.payload as { action?: unknown } | null)?.action;
  return typeof action === 'string' && action ? action : 'respond';
}

/** The answer text a requester can read: a review's notes or the option a decision picked. */
function answerValue(kind: string, payload: unknown): string | null {
  if (kind !== 'REVIEW' && kind !== 'DECISION') {
    return null;
  }
  const value = (payload as { value?: unknown }).value;
  return typeof value === 'string' && value ? value : null;
}

export const humanStepRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // List pending (or all) human steps for current user
  app.get(
    '/',
    {
      config: { mcpScope: 'read' },
      onRequest: requireAuth(),
      schema: { querystring: ListQuery, response: { 200: StepListResponseSchema } },
    },
    async (request) => {
      const user = requireUser(request);
      const {
        actionable,
        answeredByMe,
        count,
        kind,
        limit,
        mine,
        offset,
        overdue,
        q,
        sort,
        status,
        runId,
        teamId,
      } = request.query;
      if (teamId) {
        await assertTeamParam(fastify.prisma, user, teamId);
      }
      const pageSize = limit ?? (status === 'ALL' ? 200 : 100);
      const orderBy =
        sort === 'requestedAt:asc'
          ? { requestedAt: 'asc' as const }
          : sort === 'timeoutAt:asc'
            ? { timeoutAt: 'asc' as const }
            : sort === 'timeoutAt:desc'
              ? { timeoutAt: 'desc' as const }
              : { requestedAt: 'desc' as const };
      const listWhere = humanStepListWhere(user, request.repoAccessGate, {
        actionable,
        answeredByMe,
        overdue,
        runId,
        status,
      });
      // Each narrowing term is its own AND element: `listWhere` owns keys such as `OR` and `AND`.
      const narrowing: Prisma.WorkflowHumanStepWhereInput[] = [
        ...(mine ? [humanStepMineScope(user)] : []),
        ...(teamId ? [humanStepTeamScope(teamId)] : []),
        ...(kind ? [{ kind }] : []),
        ...(q ? [humanStepSearchWhere(q)] : []),
      ];
      const where: Prisma.WorkflowHumanStepWhereInput =
        narrowing.length > 0 ? { AND: [listWhere, ...narrowing] } : listWhere;
      // The count is a second query on the hottest HITL read (the sidebar badge polls it), so it
      // runs only for a caller that asked for a total.
      const wantsTotal = answeredByMe || count || limit !== undefined || offset !== undefined;
      const skip = offset ?? 0;
      const [total, steps] = await Promise.all([
        wantsTotal ? fastify.prisma.workflowHumanStep.count({ where }) : Promise.resolve(null),
        fastify.prisma.workflowHumanStep.findMany({
          include: {
            _count: { select: { humanApprovals: true } },
            humanApprovals: {
              orderBy: { resolvedAt: 'asc' },
              select: {
                action: true,
                resolvedAt: true,
                resolvedBy: true,
                resolvedByUser: { select: { email: true, name: true } },
                value: true,
              },
            },
            resolvedByUser: { select: { email: true, name: true } },
            run: {
              select: {
                ...RUN_OWNER_TEAM_SELECT,
                connection: STEP_REPO_SELECT,
                id: true,
                status: true,
                template: { select: { teamId: true } },
                workflowId: true,
                workRequest: {
                  select: {
                    connection: STEP_REPO_SELECT,
                    description: true,
                    externalTicketId: true,
                    title: true,
                  },
                },
                workRequestId: true,
              },
            },
          },
          orderBy,
          skip,
          take: pageSize,
          where,
        }),
      ]);
      // One query over the page, by the same predicate `actionable=true` filters with.
      // A service-principal token is refused on the answer route, so it answers nothing here.
      const answerable =
        request.authMethod === 'service'
          ? new Set<string>()
          : await answerableStepIds(
              fastify.prisma,
              user,
              request.repoAccessGate,
              steps.map((s) => s.id)
            );
      const nudgeNow = Date.now();
      const nudgeable = (s: (typeof steps)[number]) =>
        s.status === 'PENDING' &&
        s.timeoutAt !== null &&
        s.timeoutAt.getTime() < nudgeNow &&
        nudgeSlackMessage(s.slackMessage) !== null;
      // The set the nudge route's own decision reads, so the button and the action agree. Asked
      // only when some step on the page can be nudged at all.
      const nudgeScope = steps.some(nudgeable)
        ? await heldScope(request, 'team.approvals.nudge')
        : { all: false, orgIds: [], teamIds: [] as string[] };
      const leadTeams = new Set(nudgeScope.teamIds);
      return {
        data: steps.map((s) => ({
          approvalsRemaining: Math.max(0, s.requiredApprovers - s._count.humanApprovals),
          canAnswer: answerable.has(s.id),
          canNudge:
            nudgeable(s) &&
            (nudgeScope.all ||
              ownerTeamIdsOfStepRun(s.run).some((teamId) => leadTeams.has(teamId))),
          context: s.context,
          currentApprovers: s._count.humanApprovals,
          description: s.description,
          fields: s.fields,
          hasSlackThread: nudgeSlackMessage(s.slackMessage) !== null,
          id: s.id,
          kind: s.kind,
          lastNudgedAt: s.lastNudgedAt ? s.lastNudgedAt.toISOString() : null,
          myResponse: myResponseOf(s, user.sub),
          nodeId: s.nodeId,
          options: s.options,
          requestedAt: formatDate(s.requestedAt),
          requiredApprovers: s.requiredApprovers,
          resolvedAt: formatDate(s.resolvedAt),
          responses: stepResponses(s),
          run: projectStepRun(s.run),
          runId: s.runId,
          status: s.status,
          timeoutAt: formatDate(s.timeoutAt),
          title: s.title,
        })),
        ...(total === null ? {} : { meta: { limit: pageSize, offset: skip, total } }),
      };
    }
  );

  // SSE stream — emits 'change' events when the pending-step set changes
  app.get('/stream', { onRequest: requireAuth() }, async (request, reply) => {
    const user = requireUser(request);

    // Each stream polls the DB every 3 s for as long as it stays open and the
    // global rate limiter only sees the initial request, so bound how many a
    // single user may hold before the response is hijacked.
    const openCount = openInboxStreams.get(user.sub) ?? 0;
    if (openCount >= MAX_INBOX_STREAMS_PER_USER) {
      return sendError(
        reply,
        429,
        'TOO_MANY_STREAMS',
        `At most ${MAX_INBOX_STREAMS_PER_USER} concurrent inbox streams per user`
      );
    }
    openInboxStreams.set(user.sub, openCount + 1);
    const releaseStream = () => {
      const remaining = (openInboxStreams.get(user.sub) ?? 1) - 1;
      if (remaining <= 0) {
        openInboxStreams.delete(user.sub);
      } else {
        openInboxStreams.set(user.sub, remaining);
      }
    };

    reply.hijack();

    const res = reply.raw;
    // Hijacking bypasses Fastify's send path, so headers other plugins set on
    // the *reply* (notably @fastify/cors's Access-Control-Allow-Origin from
    // its onRequest hook) would never reach the socket. Without them the
    // browser's EventSource is blocked by CORS on every cross-origin
    // deployment, reconnects in a tight loop and trips the rate limiter.
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) {
        res.setHeader(name, value as string | number | string[]);
      }
    }
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const write = (chunk: string) => {
      if (!res.writableEnded) {
        res.write(chunk);
      }
    };

    write(`event: ping\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);

    // A change signature for the user's visible pending set, from one aggregate over the same
    // `where` as the inbox list, so a poll costs a bounded index read however large the inbox
    // is (the ids are never loaded). It is `count|oldest requestedAt|newest requestedAt`.
    // Detected: any net change in the number of visible pending steps, and any change of the
    // oldest or newest pending step. A step resolved while another is added in the same window
    // keeps the count, but new steps are stamped `requestedAt = now()` and so move the newest
    // timestamp. Residual gaps: removing an interior step while adding one whose requestedAt
    // falls inside the existing range (not produced by the platform, which never backdates),
    // and a visibility change that swaps equal-sized sets with identical bounds. The web client's
    // 30 s fallback poll covers both. The `change` payload carries no ids; clients refetch.
    const fetchSignature = async (): Promise<string> => {
      const agg = await fastify.prisma.workflowHumanStep.aggregate({
        _count: { _all: true },
        _max: { requestedAt: true },
        _min: { requestedAt: true },
        where: {
          status: 'PENDING',
          ...buildWorkflowHumanStepVisibilityFilter(user, request.repoAccessGate),
        },
      });
      return `${agg._count._all}|${agg._min.requestedAt?.getTime() ?? ''}|${
        agg._max.requestedAt?.getTime() ?? ''
      }`;
    };

    let knownSignature = '';
    let pollTimeout: ReturnType<typeof setTimeout> | null = null;
    let keepAliveInterval: ReturnType<typeof setInterval> | null = null;
    let closed = false;

    return new Promise<void>((resolve) => {
      const cleanup = () => {
        if (closed) {
          return;
        }
        closed = true;
        releaseStream();
        if (pollTimeout) {
          clearTimeout(pollTimeout);
        }
        if (keepAliveInterval) {
          clearInterval(keepAliveInterval);
        }
        if (!res.writableEnded) {
          res.end();
        }
        resolve();
      };
      // Registered before the first await: a client that disconnects during the initial query
      // would otherwise never fire 'close' for a listener added after it, leaking the per-user
      // slot and, once started, a 3 s database poll that nothing stops.
      request.raw.once('close', cleanup);
      request.raw.once('error', cleanup);

      const poll = async () => {
        try {
          const current = await fetchSignature();
          if (!closed && current !== knownSignature) {
            write(`event: change\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
            knownSignature = current;
          }
        } catch (err) {
          // Keep the stream open (the next poll may succeed) but say so — a
          // persistently failing DB otherwise looks like a silently frozen inbox.
          request.log.warn({ err }, 'inbox stream: poll failed');
        }
        if (!closed) {
          pollTimeout = setTimeout(poll, inboxStreamTuning.pollMs);
        }
      };

      void (async () => {
        try {
          knownSignature = await fetchSignature();
        } catch (err) {
          // After hijack() Fastify cannot answer for us; end the stream so the
          // browser EventSource reconnects instead of hanging on a dead socket.
          request.log.warn({ err }, 'inbox stream: initial fetch failed');
          cleanup();
          return;
        }
        if (closed) {
          return;
        }
        pollTimeout = setTimeout(poll, inboxStreamTuning.pollMs);
        keepAliveInterval = setInterval(() => {
          write(': keepalive\n\n');
        }, 25000);
      })();
    });
  });

  // Get one step
  app.get(
    '/:id',
    {
      onRequest: requireAuth(),
      schema: {
        params: StepIdParam,
        response: { 200: StepDetailResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const step = await fastify.prisma.workflowHumanStep.findFirst({
        include: {
          _count: { select: { humanApprovals: true } },
          humanApprovals: { select: { action: true, resolvedAt: true, resolvedBy: true } },
          run: {
            select: {
              ...RUN_OWNER_TEAM_SELECT,
              connection: STEP_REPO_SELECT,
              id: true,
              status: true,
              workflowId: true,
              workRequest: {
                select: {
                  connection: STEP_REPO_SELECT,
                  description: true,
                  externalTicketId: true,
                  title: true,
                },
              },
              workRequestId: true,
            },
          },
        },
        where: {
          id: request.params.id,
          ...buildWorkflowHumanStepVisibilityFilter(user, request.repoAccessGate),
        },
      });
      if (!step) {
        return sendError(reply, 404, 'NOT_FOUND', 'Human step not found');
      }
      const answerable =
        request.authMethod === 'service'
          ? new Set<string>()
          : await answerableStepIds(fastify.prisma, user, request.repoAccessGate, [step.id]);
      return {
        data: {
          ...step,
          canAnswer: answerable.has(step.id),
          humanApprovals: step.humanApprovals.map((a) => ({
            ...a,
            resolvedAt: formatDate(a.resolvedAt),
          })),
          requestedAt: formatDate(step.requestedAt),
          resolvedAt: formatDate(step.resolvedAt),
          run: projectStepRun(step.run),
          timeoutAt: formatDate(step.timeoutAt),
        },
      };
    }
  );

  // Respond to a pending step. The validation / atomic-resolve / signal-with-
  // rollback core is shared with the Slack `hitl_resolve` button handler via
  // lib/hitlResolve.ts.
  app.post(
    '/:id/respond',
    {
      onRequest: requireAuth(),
      schema: {
        body: RespondBody,
        params: StepIdParam,
        response: {
          200: RespondResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          502: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (request.authMethod === 'service') {
        return sendError(reply, 403, 'FORBIDDEN', 'Service principals cannot resolve human steps');
      }
      const user = requireUser(request);
      const { action, comment, value } = request.body;

      const result = await resolveHitlStep(
        {
          gate: request.repoAccessGate,
          log: request.log,
          prisma: fastify.prisma,
          temporal: fastify.temporal,
        },
        request.params.id,
        action,
        value,
        { ...user, via: resolvedViaForAuthMethod(request.authMethod) },
        comment
      );

      if (!result.ok) {
        if (result.code === 'TEMPORAL_UNAVAILABLE') {
          return sendTemporalUnavailable(reply);
        }
        return sendError(reply, STATUS_BY_CODE[result.code], result.code, result.message);
      }

      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor: user,
        after: {
          action,
          ...(comment?.trim() ? { comment: comment.trim() } : {}),
          resolvedBy: user.sub,
          status: result.status,
          value,
        },
        before: { status: 'PENDING' },
        entityId: result.runId,
        entityType: 'WorkflowRun',
      });

      // Show the decision (and the approver's note) on the Slack message that announced the step.
      if (result.status === 'RESOLVED') {
        // Not awaited: the answer is already recorded and this never throws.
        void syncSlackHumanStepOutcome(
          { log: request.log, prisma: fastify.prisma },
          result.stepId,
          { action, comment, userId: user.sub, value }
        );
      }

      // `signalSent: false` means the decision was recorded but the workflow it
      // was meant for no longer exists — a 200 with a caveat, not a failure the
      // caller can retry into success (see lib/hitlResolve.ts).
      return {
        data: {
          approvalsRemaining: result.approvalsRemaining,
          currentApprovers: result.currentApprovers,
          id: result.stepId,
          requiredApprovers: result.requiredApprovers,
          signalSent: result.signalSent,
          status: result.status,
        },
      };
    }
  );

  // Remind the approvers of an overdue step with one reply in the thread of its Slack announcement.
  app.post(
    '/:id/nudge',
    {
      onRequest: requireAuth({ handlerChecked: ['team.approvals.nudge'] }),
      schema: {
        params: StepIdParam,
        response: {
          200: NudgeResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          429: ErrorResponseSchema,
          502: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const step = await fastify.prisma.workflowHumanStep.findFirst({
        select: {
          lastNudgedAt: true,
          requestedAt: true,
          run: { select: STEP_RUN_OWNER_SELECT },
          slackMessage: true,
          status: true,
          timeoutAt: true,
          title: true,
        },
        where: {
          id: request.params.id,
          ...buildWorkflowHumanStepVisibilityFilter(user, request.repoAccessGate),
        },
      });
      if (!step) {
        return sendError(reply, 404, 'NOT_FOUND', 'Human step not found');
      }
      // Only a LEAD or ADMIN of a team that owns the run may nudge; checked after visibility, so
      // a refusal tells the caller nothing about a step they cannot see.
      const nudgeDecision = await can(
        request,
        'team.approvals.nudge',
        anyOfTeams(ownerTeamIdsOfStepRun(step.run))
      );
      if (!nudgeDecision.allowed) {
        return sendError(
          reply,
          403,
          'FORBIDDEN',
          'Only a LEAD or ADMIN of the team that owns the run can nudge its approvers'
        );
      }
      const message = nudgeSlackMessage(step.slackMessage);
      const now = new Date();
      if (
        step.status !== 'PENDING' ||
        !step.timeoutAt ||
        step.timeoutAt.getTime() >= now.getTime() ||
        !message
      ) {
        return sendError(
          reply,
          409,
          'NUDGE_UNAVAILABLE',
          'Only an overdue, pending step announced in Slack can be nudged'
        );
      }
      const token = await resolveSlackBotTokenForSlackChannel(message.channel);
      if (!token) {
        return sendError(reply, 502, 'SLACK_POST_FAILED', 'The reminder could not be posted');
      }
      // Claim the slot before posting, so two concurrent calls cannot both post.
      const claimed = await fastify.prisma.workflowHumanStep.updateMany({
        data: { lastNudgedAt: now },
        where: {
          id: request.params.id,
          OR: [
            { lastNudgedAt: null },
            { lastNudgedAt: { lt: new Date(now.getTime() - NUDGE_INTERVAL_MS) } },
          ],
          status: 'PENDING',
        },
      });
      if (claimed.count === 0) {
        return sendError(
          reply,
          429,
          'NUDGE_RATE_LIMITED',
          'This step was nudged within the last four hours'
        );
      }
      const posted = await postSlackMessage(
        {
          channel: message.channel,
          text: nudgeText(step.title, step.requestedAt),
          threadTs: message.ts,
        },
        token
      );
      if (!posted) {
        await fastify.prisma.workflowHumanStep.updateMany({
          data: { lastNudgedAt: step.lastNudgedAt },
          where: { id: request.params.id, lastNudgedAt: now },
        });
        return sendError(reply, 502, 'SLACK_POST_FAILED', 'The reminder could not be posted');
      }
      // The reminder is out and the slot is claimed, so a failed audit write is logged rather than
      // surfaced as a failure the caller would retry into the rate limit.
      try {
        await writeAuditLog(fastify, {
          action: 'UPDATE',
          actor: user,
          after: { nudged: true },
          entityId: request.params.id,
          entityType: 'WorkflowHumanStep',
        });
      } catch (err) {
        request.log.error({ err, stepId: request.params.id }, 'nudge audit write failed');
      }
      return { data: { nudgedAt: now.toISOString() } };
    }
  );
};
