/**
 * Eval routes (docs/evals.md §6).
 *
 * CRUD for frozen-benchmark datasets/cases and a paginated results-query
 * endpoint (the read path the `/admin/evals` dashboard uses). This file also
 * starts an offline harness run (a Temporal workflow) and owns the datasets,
 * cases, and result/run reads. A platform admin reaches every dataset; a team's
 * members read its TEAM datasets and its admins manage them (see `evalRoutes`).
 */

import {
  evalCorpusHash,
  evalCorpusLockKey,
  LESSONS_NOT_IN_DATASET_TEAM,
  type PrismaClient,
} from '@auto-swe/shared';
import { resolveSetting } from '@auto-swe/shared/config';
import { resolveWorkflowDefaults } from '@auto-swe/shared/lib/systemConfig';
import { runUnscoped } from '@auto-swe/shared/lib/tenantGuard';
import { evalScreenWorkflowId } from '@auto-swe/shared/lib/workflowId';
import type { Decision } from '@auto-swe/shared/permissions';
import {
  EVAL_SIGNAL_SOURCES,
  type EvalCaseDto,
  type EvalDatasetDetail,
  type EvalDatasetSummary,
  type EvalRescreenResultDto,
  type EvalResultDto,
  type EvalRubricDto,
  type EvalRunDto,
  type EvalScorerTrend,
  type EvalSuiteHealthDto,
  type EvalTrendsDto,
  IMPLEMENTER_RUNTIMES,
  toImplementerRuntime,
} from '@auto-swe/shared/types/api';
import { FLAKE_SCREEN_MAX_INFRA_ERRORS } from '@auto-swe/shared/types/workflow';
import { EVAL_SCORER_ERROR_PREFIX } from '@auto-swe/shared/workflow';
import type { FastifyBaseLogger, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { writeAuditLog } from '../lib/auditLog.js';
import { can, heldScope, replyRefusal } from '../lib/authz.js';
import {
  customRangeFields,
  refineCustomRange,
  resolveCustomRange,
  seriesBuckets,
  utcDayStart,
} from '../lib/dateWindow.js';
import { sendError } from '../lib/httpErrors.js';
import {
  authorizeLaunchBudgets,
  type LaunchDecision,
  sendLaunchRefusal,
} from '../lib/launchAuthorization.js';
import { mapLimited } from '../lib/mapLimited.js';
import { recordRunFinalized } from '../lib/metrics.js';
import { paginationQuery } from '../lib/pagination.js';
import { scanSkillAdvisory } from '../lib/skillScan.js';
import {
  isTemporalUnavailable,
  sendTemporalUnavailable,
  temporalConnected,
} from '../lib/temporalErrors.js';
import { type JwtPayload, requireAuth, requireUser } from '../plugins/auth.js';
import { projectEvalResult } from './workflowProjections.js';

const IdParam = z.object({ id: z.string().uuid() });

/** A Prisma client or the interactive transaction one hands its callback. */
type Tx = Pick<PrismaClient, 'evalLesson' | 'memoryItem'>;

/** The capability that reaches every dataset: platform-wide, organization and every team's. */
const PLATFORM_EVALS = 'platform.catalog.manage';

/**
 * Which datasets a caller may read. `all`: a platform admin, every dataset. `teams`: the TEAM
 * datasets of these teams, where the caller holds `team.evals.read`. A platform-wide or
 * organization dataset is read only under `all`. A platform admin's scoped token is `teams`: it
 * carries no platform capability and its owner's role is withheld, so it reads only the datasets of
 * the teams its owner belongs to.
 */
type EvalReadScope = { kind: 'all' } | { kind: 'teams'; teamIds: string[] };

/**
 * The dataset filter for a read scope, and whether the query spans tenants (so must run unscoped).
 * Every list and aggregate narrows through it, so a dataset a caller cannot open never shows in a
 * list, a count or a mean.
 */
function datasetFilter(scope: EvalReadScope): {
  where: { scope?: 'TEAM'; teamId?: { in: string[] } };
  spansTenants: boolean;
} {
  return scope.kind === 'all'
    ? { spansTenants: true, where: {} }
    : { spansTenants: false, where: { scope: 'TEAM', teamId: { in: scope.teamIds } } };
}

/**
 * The harness-run filter for a read scope that is not `all`. A run is read by the team it ran
 * under (`attributedTeamId`, written at launch), not by whichever team holds its dataset now, so a
 * dataset moved from one team to another takes its cases and corpus along but leaves its past runs
 * with the team that ran them. A run with no attribution (older than the column, or of a dataset
 * that had no team) follows its dataset's current team. Only runs of a dataset that is still a TEAM
 * dataset are read by a team: a dataset made platform-wide takes its runs with it.
 */
function runFilter(teamIds: string[]) {
  return {
    AND: [
      { dataset: { scope: 'TEAM' as const } },
      {
        OR: [
          { attributedTeamId: { in: teamIds } },
          { attributedTeamId: null, dataset: { teamId: { in: teamIds } } },
        ],
      },
    ],
  };
}

/** The tenant fields a dataset's access is decided on. */
interface DatasetTenant {
  scope: string;
  teamId: string | null;
}

/** The team a dataset is read and managed through: a TEAM dataset's team, else none. */
function datasetTeam(ds: DatasetTenant): string | null {
  return ds.scope === 'TEAM' ? ds.teamId : null;
}

/**
 * Whether a Temporal failure carries the ApplicationFailure `type` anywhere in its cause chain
 * (`WorkflowFailedError` → `ActivityFailure` → `ApplicationFailure`).
 */
function hasFailureType(err: unknown, type: string): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur instanceof Error; i++) {
    if ((cur as { type?: unknown }).type === type) {
      return true;
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}
const CaseParams = z.object({ caseId: z.string().uuid(), id: z.string().uuid() });

/** What a re-screen answers 404 with, by code. */
const RESCREEN_NOT_FOUND = {
  CASE_NOT_FOUND: 'Eval case not found in this dataset',
  DATASET_NOT_FOUND: 'Eval dataset not found',
} as const;

const CreateRubricBody = z.object({
  promptText: z.string().min(1).max(50_000),
  scale: z.string().max(40).default('0..1'),
  scope: z.enum(['GLOBAL', 'ORGANIZATION', 'TEAM', 'WORKFLOW_TEMPLATE']).default('GLOBAL'),
  slug: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9_-]+$/),
});

function toRubricDto(r: {
  id: string;
  slug: string;
  scope: 'GLOBAL' | 'ORGANIZATION' | 'TEAM' | 'CHANNEL' | 'WORKFLOW_TEMPLATE';
  version: number;
  promptText: string;
  scale: string;
  isBuiltIn: boolean;
  createdAt: Date;
}): EvalRubricDto {
  return {
    createdAt: r.createdAt.toISOString(),
    id: r.id,
    isBuiltIn: r.isBuiltIn,
    promptText: r.promptText,
    scale: r.scale,
    scope: r.scope,
    slug: r.slug,
    version: r.version,
  };
}

/** `scheme://userinfo@` on a string `URL` cannot parse. */
const AUTHORITY_USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i;

/**
 * Whether a case's repository URL carries userinfo (`https://token@host/…`). A case clones its
 * repository from this URL as written, so userinfo is how a private fixture repository
 * authenticates, and the worker turns it into a git auth header (`splitCloneCredential`).
 */
function hasUrlCredentials(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.username !== '' || url.password !== '';
  } catch {
    return AUTHORITY_USERINFO.test(raw);
  }
}

/**
 * The URL with its userinfo removed, host and path kept: what every reader is shown, so a
 * credential stored in a case is never read back through the API, by anyone.
 */
function redactUrlCredentials(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username === '' && url.password === '') {
      return raw;
    }
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return raw.replace(AUTHORITY_USERINFO, '$1');
  }
}

const CaseInput = z.object({
  baselineSha: z.string().min(1).max(200),
  goldenTest: z.string().min(1).max(4000),
  input: z.unknown(),
  reference: z.unknown().optional(),
  repoUrl: z.string().min(1).max(2000),
  stack: z.enum(['node', 'python', 'jvm', 'go']).nullable().optional(),
  tags: z.array(z.string().max(100)).max(50).optional(),
});

const UpdateCaseBody = z
  .object({ stack: z.enum(['node', 'python', 'jvm', 'go']).nullable() })
  .strict();

const CreateDatasetBody = z.object({
  cases: z.array(CaseInput).max(10_000).optional(),
  description: z.string().max(2000).nullable().optional(),
  name: z.string().min(1).max(200),
  /** Omitted: `TEAM` when a team is named, else `GLOBAL`. */
  scope: z.enum(['GLOBAL', 'ORGANIZATION', 'TEAM', 'WORKFLOW_TEMPLATE']).optional(),
  slug: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9_-]+$/),
  /**
   * The team the dataset belongs to, making it a TEAM dataset: its harness runs are charged to the
   * team and attributed to it. Omitted or null, the dataset is platform-wide.
   */
  teamId: z.string().uuid().nullable().optional(),
});

const UpdateDatasetBody = z
  .object({
    description: z.string().max(2000).nullable().optional(),
    name: z.string().min(1).max(200).optional(),
    /**
     * A team makes the dataset a TEAM dataset of that team; null makes a TEAM dataset platform-wide
     * (GLOBAL). Only runs started afterwards are charged and attributed by the new value.
     */
    teamId: z.string().uuid().nullable().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'Nothing to change' });

const SetupSecretsRepoBody = z.object({ connectionId: z.string().uuid().nullable() }).strict();

const StartRunBody = z.object({
  baselineMemoryMode: z.enum(['on', 'shadow', 'off']).default('off'),
  baselineRef: z.string().min(1).max(200),
  /**
   * Per-side implementer runtime override. Omitted or null, that side runs on
   * what its agent resolves to in the dataset's scope: the Agent's own
   * `runtime`, else `workspace.implementerRuntime`.
   */
  baselineRuntime: z.enum(IMPLEMENTER_RUNTIMES).nullable().optional(),
  candidateMemoryMode: z.enum(['on', 'shadow', 'off']).default('off'),
  candidateRef: z.string().min(1).max(200),
  candidateRuntime: z.enum(IMPLEMENTER_RUNTIMES).nullable().optional(),
  datasetId: z.string().uuid(),
});

const ResultsQuery = paginationQuery({ defaultLimit: 50, maxLimit: 200 }).extend({
  evalRunId: z.string().uuid().optional(),
  runId: z.string().uuid().optional(),
  scorer: z.string().max(200).optional(),
  source: z.enum(EVAL_SIGNAL_SOURCES).optional(),
});

const RunsQuery = paginationQuery({ defaultLimit: 20, maxLimit: 100 }).extend({
  datasetId: z.string().uuid().optional(),
});

const TREND_WINDOWS = [7, 30, 90] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Per-day aggregates in flight at once — see `mapLimited`. */
const TREND_CONCURRENCY = 3;
const TrendsQuery = refineCustomRange(
  z.object({
    ...customRangeFields,
    /** Split each scorer's series by this column of the result rows. */
    by: z.enum(['judgeModel', 'agentKey', 'runtime']).optional(),
    source: z.enum(EVAL_SIGNAL_SOURCES).optional(),
    /** Only results of runs of this workflow template (offline harness rows have no run). */
    templateId: z.string().uuid().optional(),
    window: z.coerce
      .number()
      .int()
      .refine((n) => (TREND_WINDOWS as readonly number[]).includes(n), {
        message: `window must be one of ${TREND_WINDOWS.join(', ')}`,
      })
      .default(30),
  })
);

/**
 * Case ids suite health lists per dataset and kind, oldest first. A dataset holds
 * up to 10,000 cases, every one unscreened right after it is created; the counts
 * beside the lists are the totals.
 */
const SUITE_HEALTH_CASE_IDS = 50;

/** Did the harness record `summary.partial` — a verdict over only some of the cases? */
function hasPartialVerdict(summary: unknown): boolean {
  return (
    typeof summary === 'object' &&
    summary !== null &&
    (summary as { partial?: unknown }).partial != null
  );
}

function toRunDto(run: {
  candidateMemoryMode?: 'ON' | 'SHADOW' | 'OFF';
  baselineMemoryMode?: 'ON' | 'SHADOW' | 'OFF';
  corpusHash?: string | null;
  dataset?: { name: string; slug: string } | null;
  id: string;
  datasetId: string;
  candidateRef: string;
  baselineRef: string;
  candidateRuntime: string | null;
  baselineRuntime: string | null;
  status: string;
  summary: unknown;
  startedAt: Date;
  endedAt: Date | null;
}): EvalRunDto {
  return {
    baselineMemoryMode: run.baselineMemoryMode ?? 'OFF',
    baselineRef: run.baselineRef,
    baselineRuntime: toImplementerRuntime(run.baselineRuntime),
    candidateMemoryMode: run.candidateMemoryMode ?? 'OFF',
    candidateRef: run.candidateRef,
    candidateRuntime: toImplementerRuntime(run.candidateRuntime),
    corpusHash: run.corpusHash ?? null,
    datasetId: run.datasetId,
    ...(run.dataset ? { datasetName: run.dataset.name, datasetSlug: run.dataset.slug } : {}),
    endedAt: run.endedAt?.toISOString() ?? null,
    id: run.id,
    partial: hasPartialVerdict(run.summary),
    startedAt: run.startedAt.toISOString(),
    status: run.status,
    summary: run.summary,
  };
}

const CASE_STACKS = ['node', 'python', 'jvm', 'go'] as const;

/** A stored stack as the DTO's union; a value outside the set (written around the API) reads as unset. */
function toCaseStack(stack: string | null): (typeof CASE_STACKS)[number] | null {
  return CASE_STACKS.find((s) => s === stack) ?? null;
}

function toCaseDto(c: {
  id: string;
  datasetId: string;
  input: unknown;
  repoUrl: string;
  baselineSha: string;
  goldenTest: string;
  reference: unknown;
  stack: string | null;
  tags: string[];
  flakeScreened: boolean;
  flakeRuns: number;
  flakeScreenInfraErrors: number;
  createdAt: Date;
}): EvalCaseDto {
  return {
    baselineSha: c.baselineSha,
    createdAt: c.createdAt.toISOString(),
    datasetId: c.datasetId,
    flakeRuns: c.flakeRuns,
    flakeScreened: c.flakeScreened,
    goldenTest: c.goldenTest,
    id: c.id,
    input: c.input,
    reference: c.reference,
    repoUrl: redactUrlCredentials(c.repoUrl),
    screenEnvironmentFailed:
      !c.flakeScreened &&
      c.flakeRuns > 0 &&
      c.flakeScreenInfraErrors >= FLAKE_SCREEN_MAX_INFRA_ERRORS,
    stack: toCaseStack(c.stack),
    tags: c.tags,
  };
}

export const evalRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  // `platform.catalog.manage` reaches every dataset, and may give one any active team or none. A
  // TEAM dataset is also read with `team.evals.read` and managed with `team.evals.manage` on its
  // team; platform-wide and organization datasets, and judge rubrics, stay platform-only. A dataset
  // the caller cannot read answers 404, as if it did not exist; one they read but may not manage,
  // 403.
  const adminOnly = requireAuth({ capability: PLATFORM_EVALS });
  const reading = requireAuth({ handlerChecked: [PLATFORM_EVALS, 'team.evals.read'] });
  const managing = requireAuth({ handlerChecked: [PLATFORM_EVALS, 'team.evals.manage'] });

  const isPlatformEvals = async (request: FastifyRequest) =>
    (await can(request, PLATFORM_EVALS)).allowed;

  /** The caller's read scope over datasets (see {@link EvalReadScope}). */
  const readScope = async (request: FastifyRequest): Promise<EvalReadScope> => {
    if (await isPlatformEvals(request)) {
      return { kind: 'all' };
    }
    // Only a platform admin holds `team.evals.read` everywhere, and they returned above; the
    // teams listed are the whole of what anyone else reads.
    const held = await heldScope(request, 'team.evals.read');
    return { kind: 'teams', teamIds: held.teamIds };
  };

  /** Whether the caller may read `ds`. */
  const mayRead = async (request: FastifyRequest, ds: DatasetTenant): Promise<boolean> => {
    if (await isPlatformEvals(request)) {
      return true;
    }
    const teamId = datasetTeam(ds);
    return teamId !== null && (await can(request, 'team.evals.read', { teamId })).allowed;
  };

  /**
   * Whether the caller may change `ds`: `ok`, `hidden` (they cannot read it either; answer 404) or
   * the refusal (they read it but may not manage it; answer 403).
   */
  const mayManage = async (
    request: FastifyRequest,
    ds: DatasetTenant
  ): Promise<'ok' | 'hidden' | Extract<Decision, { allowed: false }>> => {
    if (await isPlatformEvals(request)) {
      return 'ok';
    }
    if (!(await mayRead(request, ds))) {
      return 'hidden';
    }
    const decision = await can(request, 'team.evals.manage', {
      teamId: datasetTeam(ds) as string,
    });
    return decision.allowed ? 'ok' : decision;
  };

  /**
   * Answer a `mayManage` refusal: 404 `DATASET_NOT_FOUND` for a dataset the caller cannot read (or
   * that does not exist), 403 for one they read but may not manage. Returns whether it answered:
   * `false` when allowed, and for a platform admin asking about a missing dataset, which the
   * handler answers itself. A boolean, not the reply: a Fastify reply is a thenable, so an async
   * helper returning one would resolve to the sent response instead.
   */
  const refuseManage = async (
    request: FastifyRequest,
    reply: FastifyReply,
    ds: DatasetTenant | null
  ) => {
    // A platform admin is never refused: a missing dataset is the handler's own 404.
    const verdict = ds
      ? await mayManage(request, ds)
      : (await isPlatformEvals(request))
        ? 'ok'
        : 'hidden';
    if (verdict === 'ok') {
      return false;
    }
    if (verdict === 'hidden') {
      sendError(reply, 404, 'DATASET_NOT_FOUND', 'Eval dataset not found');
    } else {
      replyRefusal(reply, verdict);
    }
    return true;
  };

  /**
   * Whether the caller may give a dataset `teamId` (null: no team) on a create or a team change.
   * Only a platform admin makes a dataset platform-wide or gives it any team; anyone else needs
   * `team.evals.manage` on the team. Returns whether it answered with a refusal.
   */
  const refuseAssignment = async (
    request: FastifyRequest,
    reply: FastifyReply,
    teamId: string | null
  ) => {
    const platform = await can(request, PLATFORM_EVALS);
    if (platform.allowed) {
      return false;
    }
    const decision =
      teamId === null ? platform : await can(request, 'team.evals.manage', { teamId });
    if (decision.allowed) {
      return false;
    }
    replyRefusal(reply, decision);
    return true;
  };

  /** The owning team's name for the dataset DTOs, read through the dataset's `team` relation. */
  const withTeamName = { team: { select: { name: true } } } as const;

  /**
   * The budget decision for a harness run of a dataset, taken at launch: the monthly caps of what
   * the run is charged to, the same owner `ownerOfDataset` charges in the worker. An active team
   * holds the run to its cap and its organization's; a dataset with no team but an organization to
   * the organization's; a platform-wide dataset, and one whose team was deactivated, are charged to
   * nobody and so are never refused here. The refusals, codes and statuses are every launch path's
   * (`402 ORG_BUDGET_EXCEEDED`, `402 TEAM_BUDGET_EXCEEDED`). The refusal may name the team: the caller
   * is a platform admin, who reads every dataset's team in the listing, or an admin of that team.
   */
  const datasetLaunchBudgets = async (ds: {
    orgId: string | null;
    team: {
      id: string;
      isActive: boolean;
      monthlyBudgetUsdCents: number | null;
      name: string;
      organization: { id: string; monthlyBudgetUsdCents: number | null };
    } | null;
  }): Promise<LaunchDecision> => {
    const team = ds.team;
    if (team) {
      if (!team.isActive) {
        return { ok: true };
      }
      return authorizeLaunchBudgets(fastify.prisma, {
        orgs: [team.organization],
        teams: [
          {
            id: team.id,
            isMember: true,
            monthlyBudgetUsdCents: team.monthlyBudgetUsdCents,
            name: team.name,
          },
        ],
      });
    }
    if (ds.orgId) {
      const org = await fastify.prisma.organization.findUnique({
        select: { id: true, monthlyBudgetUsdCents: true },
        where: { id: ds.orgId },
      });
      return authorizeLaunchBudgets(fastify.prisma, { orgs: org ? [org] : [] });
    }
    return { ok: true };
  };

  /**
   * Whether `teamId` names a team a dataset may be given: one that exists and is active. A
   * deactivated team's spend and governance views are retired, so nothing new is charged to it.
   */
  const assignableTeam = async (
    teamId: string
  ): Promise<{ ok: true; name: string } | { ok: false; code: string; message: string }> => {
    const team = await fastify.prisma.team.findUnique({
      select: { isActive: true, name: true },
      where: { id: teamId },
    });
    if (!team) {
      return { code: 'TEAM_NOT_FOUND', message: 'Team not found', ok: false };
    }
    if (!team.isActive) {
      return {
        code: 'TEAM_INACTIVE',
        message: 'A deactivated team cannot own a dataset',
        ok: false,
      };
    }
    return { name: team.name, ok: true };
  };

  /**
   * Whether every lesson the dataset's corpus imported from repository memory came from a
   * repository of `teamId`. An imported lesson whose source memory item or repository is gone
   * counts as from elsewhere: its provenance can no longer be shown. Read through `db`, the
   * transaction holding the corpus lock when a team change decides on it.
   */
  const importedLessonsBelongTo = async (db: Tx, datasetId: string, teamId: string) => {
    const imported = await db.evalLesson.findMany({
      select: { sourceMemoryItemId: true },
      where: { datasetId, source: 'IMPORTED' },
    });
    if (imported.length === 0) {
      return true;
    }
    const ids = imported.map((l) => l.sourceMemoryItemId);
    if (ids.some((id) => id === null)) {
      return false;
    }
    const wanted = [...new Set(ids as string[])];
    const sources = await runUnscoped(
      "checks the provenance of a dataset's imported lessons across teams",
      ['MemoryItem'],
      () =>
        db.memoryItem.findMany({
          select: { id: true, repository: { select: { teamId: true } } },
          where: { id: { in: wanted } },
        })
    );
    return (
      sources.length === wanted.length &&
      sources.every((m) => m.repository !== null && m.repository.teamId === teamId)
    );
  };

  const LessonInput = z.object({
    content: z.string().trim().min(1).max(5000),
    failureType: z.string().max(100).nullable().optional(),
    tags: z.array(z.string().max(100)).max(20).optional(),
  });
  app.get(
    '/evals/:id/lessons',
    { onRequest: reading, schema: { params: IdParam } },
    async (request, reply) => {
      const datasetId = request.params.id;
      const ds = await fastify.prisma.evalDataset.findUnique({
        select: { scope: true, teamId: true },
        where: { id: datasetId },
      });
      if (!(ds && (await mayRead(request, ds)))) {
        return sendError(reply, 404, 'DATASET_NOT_FOUND', 'Eval dataset not found');
      }
      const lessons = await fastify.prisma.evalLesson.findMany({
        orderBy: [{ content: 'asc' }, { id: 'asc' }],
        where: { datasetId },
      });
      return { data: { corpusHash: evalCorpusHash(lessons), count: lessons.length, lessons } };
    }
  );
  app.put(
    '/evals/:id/lessons',
    {
      onRequest: managing,
      schema: { body: z.object({ lessons: z.array(LessonInput).max(50) }), params: IdParam },
    },
    async (request, reply) => {
      const datasetId = request.params.id;
      const ds = await fastify.prisma.evalDataset.findUnique({
        select: { scope: true, teamId: true },
        where: { id: datasetId },
      });
      const refused = await refuseManage(request, reply, ds);
      if (refused) {
        return reply;
      }
      if (!temporalConnected(fastify)) {
        return sendTemporalUnavailable(reply);
      }
      const count = await fastify.temporal.replaceEvalLessons(datasetId, request.body.lessons);
      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor: requireUser(request),
        after: { lessonCount: count },
        entityId: datasetId,
        entityType: 'EvalDataset',
      });
      return { data: { count } };
    }
  );
  app.post(
    '/evals/:id/lessons/import',
    {
      onRequest: managing,
      schema: {
        body: z.object({
          limit: z.number().int().min(1).max(50).default(50),
          repoId: z.string().uuid(),
        }),
        params: IdParam,
      },
    },
    async (request, reply) => {
      const datasetId = request.params.id;
      const ds = await fastify.prisma.evalDataset.findUnique({ where: { id: datasetId } });
      const refused = await refuseManage(request, reply, ds);
      if (refused) {
        return reply;
      }
      if (!ds) {
        return sendError(reply, 404, 'DATASET_NOT_FOUND', 'Eval dataset not found');
      }
      // A team's dataset takes lessons only from its own team's repositories: another team's
      // memory would otherwise prime runs whose output that team's governance feed shows. Anyone
      // but a platform admin manages only TEAM datasets, as an admin of the dataset's team, so the
      // repository is also one they reach.
      if (ds.scope === 'TEAM') {
        const repo = await fastify.prisma.connection.findUnique({
          select: { teamId: true },
          where: { id: request.body.repoId },
        });
        if (!repo || repo.teamId !== ds.teamId) {
          return sendError(
            reply,
            400,
            'REPO_NOT_IN_DATASET_TEAM',
            "A team dataset can only import lessons from a repository of the dataset's team"
          );
        }
      }
      if (!temporalConnected(fastify)) {
        return sendTemporalUnavailable(reply);
      }
      const rows = await runUnscoped(
        'admin snapshots lessons from the explicitly selected repository',
        ['MemoryItem'],
        () =>
          fastify.prisma.memoryItem.findMany({
            orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
            select: { content: true, failureType: true, id: true, lessonSummary: true, tags: true },
            take: request.body.limit,
            where: {
              consolidatedAt: null,
              quarantinedAt: null,
              repoId: request.body.repoId,
              scope: 'swe-lessons',
              supersededAt: null,
            },
          })
      );
      const lessons = rows.map((row) => ({
        content: (row.lessonSummary ?? row.content).slice(0, 5000),
        failureType: row.failureType,
        source: 'IMPORTED' as const,
        sourceMemoryItemId: row.id,
        tags: row.tags,
      }));
      let count: number;
      try {
        count = await fastify.temporal.replaceEvalLessons(datasetId, lessons);
      } catch (err) {
        // The worker re-checks provenance under the corpus lock: the dataset's team, or the
        // repository's, changed after the check above.
        if (hasFailureType(err, LESSONS_NOT_IN_DATASET_TEAM)) {
          return sendError(
            reply,
            409,
            LESSONS_NOT_IN_DATASET_TEAM,
            "The dataset's team or the repository's changed during the import; nothing was imported"
          );
        }
        throw err;
      }
      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor: requireUser(request),
        after: { lessonCount: count, sourceRepoId: request.body.repoId },
        entityId: datasetId,
        entityType: 'EvalDataset',
      });
      return { data: { count } };
    }
  );

  // ── List datasets ──
  app.get('/evals', { onRequest: reading }, async (request) => {
    // The team names ride the same query: the relation is read per listed dataset, never as a
    // separate listing of teams.
    const filter = datasetFilter(await readScope(request));
    const list = () =>
      fastify.prisma.evalDataset.findMany({
        include: { _count: { select: { cases: true } }, ...withTeamName },
        orderBy: { createdAt: 'desc' },
        where: filter.where,
      });
    const rows = filter.spansTenants
      ? await runUnscoped('platform dataset listing spans every team', ['EvalDataset'], list)
      : await list();
    const data: EvalDatasetSummary[] = rows.map((r) => ({
      caseCount: r._count.cases,
      createdAt: r.createdAt.toISOString(),
      description: r.description,
      id: r.id,
      name: r.name,
      scope: r.scope,
      slug: r.slug,
      teamId: r.teamId,
      teamName: r.team?.name ?? null,
    }));
    return { data };
  });

  // ── Create a dataset (+ optional cases) ──
  app.post(
    '/evals',
    { onRequest: managing, schema: { body: CreateDatasetBody } },
    async (request, reply) => {
      const actor = requireUser(request);
      const { cases, description, name, slug } = request.body;
      const teamId = request.body.teamId ?? null;
      if (teamId && request.body.scope && request.body.scope !== 'TEAM') {
        return sendError(
          reply,
          400,
          'DATASET_SCOPE_MISMATCH',
          'A dataset with a team is a TEAM dataset; omit the scope or send TEAM'
        );
      }
      if (!teamId && request.body.scope === 'TEAM') {
        return sendError(reply, 400, 'DATASET_TEAM_REQUIRED', 'A TEAM dataset needs a team');
      }
      // Before the team is looked up, so a refusal says nothing about whether it exists.
      const refused = await refuseAssignment(request, reply, teamId);
      if (refused) {
        return reply;
      }
      // A credential in a case's URL is read by every case's clone, and the members of the team
      // would run it in benchmarks. Only a platform admin stores one, for a private fixture.
      if (
        !(await isPlatformEvals(request)) &&
        (cases ?? []).some((c) => hasUrlCredentials(c.repoUrl))
      ) {
        return sendError(
          reply,
          400,
          'CASE_REPO_URL_HAS_CREDENTIALS',
          "A case's repository URL may not carry credentials; only a platform admin stores one"
        );
      }
      // A team admin's create screens every case at once, and no model budget bounds that work.
      if (!(await isPlatformEvals(request))) {
        const maxCases = await resolveSetting('evals.teamMaxCases');
        if ((cases ?? []).length > maxCases) {
          return sendError(
            reply,
            400,
            'TOO_MANY_CASES',
            `A dataset may be created with at most ${maxCases} cases; a platform admin creates a larger one`
          );
        }
      }
      let teamName: string | null = null;
      if (teamId) {
        const team = await assignableTeam(teamId);
        if (!team.ok) {
          return sendError(reply, 400, team.code, team.message);
        }
        teamName = team.name;
      }
      const scope = teamId ? 'TEAM' : (request.body.scope ?? 'GLOBAL');
      const dataset = await fastify.prisma.evalDataset.create({
        data: {
          description: description ?? null,
          name,
          scope,
          slug,
          teamId,
          ...(cases && cases.length > 0
            ? {
                cases: {
                  create: cases.map((c) => ({
                    baselineSha: c.baselineSha,
                    goldenTest: c.goldenTest,
                    input: (c.input ?? {}) as object,
                    reference: (c.reference ?? undefined) as object | undefined,
                    repoUrl: c.repoUrl,
                    stack: c.stack ?? null,
                    tags: c.tags ?? [],
                  })),
                },
              }
            : {}),
        },
        include: { _count: { select: { cases: true } } },
      });
      await writeAuditLog(fastify, {
        action: 'CREATE',
        actor,
        after: {
          name: dataset.name,
          scope: dataset.scope,
          slug: dataset.slug,
          teamId: dataset.teamId,
        },
        entityId: dataset.id,
        entityType: 'EvalDataset',
      });
      // New cases start unscreened, and the harness scores only screened cases.
      // Best-effort: a case this start misses is screened when an eval run of
      // the dataset finds it unscreened, or by the re-validation sweep, so a
      // Temporal outage never fails the create.
      if (dataset._count.cases > 0) {
        try {
          await fastify.temporal.startEvalScreenWorkflow(evalScreenWorkflowId(dataset.id), {
            datasetId: dataset.id,
          });
        } catch (err) {
          request.log.error({ datasetId: dataset.id, err }, 'failed to start EvalScreenWorkflow');
        }
      }
      const data: EvalDatasetSummary = {
        caseCount: dataset._count.cases,
        createdAt: dataset.createdAt.toISOString(),
        description: dataset.description,
        id: dataset.id,
        name: dataset.name,
        scope: dataset.scope,
        slug: dataset.slug,
        teamId: dataset.teamId,
        teamName,
      };
      return reply.status(201).send({ data });
    }
  );

  // ── Edit a dataset: name, description, team ──
  // Changing the team moves the charging and governance of harness runs started afterwards; a run
  // already going keeps the owner it read when its harness started (docs/evals.md §3).
  app.patch(
    '/evals/:id',
    { onRequest: managing, schema: { body: UpdateDatasetBody, params: IdParam } },
    async (request, reply) => {
      const actor = requireUser(request);
      const body = request.body;
      const ds = await fastify.prisma.evalDataset.findUnique({
        include: {
          _count: { select: { cases: true } },
          setupSecretsConnection: { select: { teamId: true } },
          ...withTeamName,
        },
        where: { id: request.params.id },
      });
      const refused = await refuseManage(request, reply, ds);
      if (refused) {
        return reply;
      }
      if (!ds) {
        return sendError(reply, 404, 'DATASET_NOT_FOUND', 'Eval dataset not found');
      }
      const data: {
        description?: string | null;
        name?: string;
        orgId?: null;
        scope?: 'GLOBAL' | 'TEAM';
        teamId?: string | null;
      } = {};
      if (body.name !== undefined) {
        data.name = body.name;
      }
      if (body.description !== undefined) {
        data.description = body.description;
      }
      // A TEAM dataset with no team (created before a team was required) also counts as a change
      // when its team is cleared: it becomes GLOBAL.
      const teamChanges =
        body.teamId !== undefined &&
        (body.teamId !== ds.teamId || (body.teamId === null && ds.scope === 'TEAM'));
      // A team admin may move a dataset only to another team they manage, never make it
      // platform-wide: the destination needs the same authority as a create there.
      if (teamChanges) {
        const refusedTarget = await refuseAssignment(request, reply, body.teamId ?? null);
        if (refusedTarget) {
          return reply;
        }
      }
      if (teamChanges && body.teamId) {
        const target = body.teamId;
        const team = await assignableTeam(target);
        if (!team.ok) {
          return sendError(reply, 400, team.code, team.message);
        }
        // A TEAM dataset may only read the setup secrets of its own team's repository (the
        // rule `PUT …/setup-secrets-repository` enforces), so a link elsewhere is cleared first.
        if (ds.setupSecretsConnection && ds.setupSecretsConnection.teamId !== target) {
          return sendError(
            reply,
            400,
            'REPO_NOT_IN_DATASET_TEAM',
            "The dataset reads another team's repository's setup secrets; unlink it first"
          );
        }
        data.teamId = target;
        data.scope = 'TEAM';
        data.orgId = null;
      } else if (teamChanges) {
        // A platform-wide dataset is linked only from the platform page, so a team whose
        // repository it reads could no longer see or clear the link: unlink first.
        if (ds.setupSecretsConnectionId) {
          return sendError(
            reply,
            400,
            'DATASET_SETUP_SECRETS_LINKED',
            "The dataset reads a repository's setup secrets; unlink it before making it platform-wide"
          );
        }
        data.teamId = null;
        // Only a TEAM dataset turns platform-wide; another scope keeps what it is.
        if (ds.scope === 'TEAM') {
          data.scope = 'GLOBAL';
        }
      }
      if (Object.keys(data).length > 0) {
        const outcome = await fastify.prisma.$transaction(async (tx) => {
          const target = data.teamId;
          if (target) {
            // Lessons imported from a repository's memory carry that repository's team's
            // knowledge; they may move only to that team. One whose source is gone cannot be
            // placed, so it holds the move too: replace the corpus first. Decided under the
            // corpus lock the worker's replacement takes, so a lesson import cannot land between
            // this check and the move.
            // CLAUDE.md §7 exception: serialize a team change with the corpus replacement.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${evalCorpusLockKey(ds.id)}, 0))`;
            if (!(await importedLessonsBelongTo(tx, ds.id, target))) {
              return 'LESSONS' as const;
            }
          }
          // Conditional on what was checked: a concurrent link of setup secrets, or another team
          // change, between the read and this write answers 409 instead of being overwritten.
          const { count } = await tx.evalDataset.updateMany({
            data,
            where: {
              id: ds.id,
              scope: ds.scope,
              setupSecretsConnectionId: ds.setupSecretsConnectionId,
              teamId: ds.teamId,
            },
          });
          return count === 0 ? ('CHANGED' as const) : ('DONE' as const);
        });
        if (outcome === 'LESSONS') {
          return sendError(
            reply,
            400,
            LESSONS_NOT_IN_DATASET_TEAM,
            "The dataset's lesson corpus was imported from a repository outside that team; replace it first"
          );
        }
        if (outcome === 'CHANGED') {
          return sendError(
            reply,
            409,
            'DATASET_CHANGED',
            'The dataset changed while this edit was checked; reload and try again'
          );
        }
      }
      const updated =
        Object.keys(data).length > 0
          ? ((await fastify.prisma.evalDataset.findUnique({
              include: withTeamName,
              where: { id: ds.id },
            })) ?? ds)
          : ds;
      if (Object.keys(data).length > 0) {
        await writeAuditLog(fastify, {
          action: 'UPDATE',
          actor,
          after: data,
          before: Object.fromEntries(
            Object.keys(data).map((k) => [k, ds[k as keyof typeof data] ?? null])
          ),
          entityId: ds.id,
          entityType: 'EvalDataset',
        });
      }
      const out: EvalDatasetSummary = {
        caseCount: ds._count.cases,
        createdAt: updated.createdAt.toISOString(),
        description: updated.description,
        id: updated.id,
        name: updated.name,
        scope: updated.scope,
        slug: updated.slug,
        teamId: updated.teamId,
        teamName: updated.team?.name ?? null,
      };
      return { data: out };
    }
  );

  // ── Dataset detail (with cases) ──
  app.get(
    '/evals/:id',
    { onRequest: reading, schema: { params: IdParam } },
    async (request, reply) => {
      const ds = await fastify.prisma.evalDataset.findUnique({
        include: {
          _count: { select: { cases: true } },
          cases: { orderBy: { createdAt: 'asc' } },
          lessons: true,
          setupSecretsConnection: { select: { id: true, organizationName: true, repoName: true } },
          ...withTeamName,
        },
        where: { id: request.params.id },
      });
      if (!(ds && (await mayRead(request, ds)))) {
        return sendError(reply, 404, 'DATASET_NOT_FOUND', 'Eval dataset not found');
      }
      const data: EvalDatasetDetail = {
        caseCount: ds._count.cases,
        cases: ds.cases.map(toCaseDto),
        createdAt: ds.createdAt.toISOString(),
        description: ds.description,
        id: ds.id,
        lessons: (ds.lessons ?? []).map((lesson) => ({
          content: lesson.content,
          failureType: lesson.failureType,
          id: lesson.id,
          source: lesson.source,
          tags: lesson.tags,
        })),
        name: ds.name,
        orgId: ds.orgId,
        scope: ds.scope,
        setupSecretsRepository: ds.setupSecretsConnection
          ? {
              id: ds.setupSecretsConnection.id,
              name: `${ds.setupSecretsConnection.organizationName}/${ds.setupSecretsConnection.repoName}`,
            }
          : null,
        slug: ds.slug,
        teamId: ds.teamId,
        teamName: ds.team?.name ?? null,
      };
      return { data };
    }
  );

  // ── Link the repository whose setup secrets the cases' setup reads ──
  // A TEAM dataset may only link a repository of its own team, and an ORG dataset one of its own
  // organization, so a platform admin cannot hand one tenant's secrets to another's fixtures; a
  // GLOBAL dataset may link any repository.
  app.put(
    '/evals/:id/setup-secrets-repository',
    {
      onRequest: requireAuth({
        handlerChecked: [PLATFORM_EVALS, 'team.evals.manage', 'team.repos.eval-link'],
      }),
      schema: { body: SetupSecretsRepoBody, params: IdParam },
    },
    async (request, reply) => {
      const actor = requireUser(request);
      const { connectionId } = request.body;
      const ds = await fastify.prisma.evalDataset.findUnique({
        select: {
          id: true,
          orgId: true,
          scope: true,
          setupSecretsConnectionId: true,
          teamId: true,
        },
        where: { id: request.params.id },
      });
      const refused = await refuseManage(request, reply, ds);
      if (refused) {
        return reply;
      }
      if (!ds) {
        return sendError(reply, 404, 'DATASET_NOT_FOUND', 'Eval dataset not found');
      }
      const platform = await isPlatformEvals(request);
      if (connectionId) {
        const repo = await fastify.prisma.connection.findUnique({
          select: { team: { select: { orgId: true } }, teamId: true, type: true },
          where: { id: connectionId },
        });
        const outsideTeam = repo?.type !== 'git_repo' || repo.teamId !== ds.teamId;
        // Anyone but a platform admin manages only TEAM datasets, and is answered alike for a
        // missing repository and another team's, so the answer says nothing about whether a
        // repository outside their team exists. A platform admin, who reaches every repository,
        // is told which.
        if (!platform && outsideTeam) {
          return sendError(
            reply,
            400,
            'REPO_NOT_IN_DATASET_TEAM',
            "A team dataset can only use a repository of the dataset's team"
          );
        }
        if (repo?.type !== 'git_repo') {
          return sendError(reply, 404, 'REPO_NOT_FOUND', 'Repository not found');
        }
        if (ds.scope === 'TEAM' && repo.teamId !== ds.teamId) {
          return sendError(
            reply,
            400,
            'REPO_NOT_IN_DATASET_TEAM',
            "A team dataset can only use a repository of the dataset's team"
          );
        }
        // A team admin links their team's repository with the same authority the repository's
        // own setup page asks (`team.repos.eval-link`). Here the repository is the dataset's team's.
        if (!platform && repo.teamId) {
          const link = await can(request, 'team.repos.eval-link', { teamId: repo.teamId });
          if (!link.allowed) {
            return replyRefusal(reply, link);
          }
        }
        if (ds.scope === 'ORGANIZATION' && (repo.team?.orgId ?? null) !== ds.orgId) {
          return sendError(
            reply,
            400,
            'REPO_NOT_IN_DATASET_ORG',
            "An organization dataset can only use a repository of the dataset's organization"
          );
        }
      }
      // Conditional on the tenant checked above: a concurrent team or organization change between
      // the read and this write answers 409 rather than linking another tenant's secrets.
      const { count } = await fastify.prisma.evalDataset.updateMany({
        data: { setupSecretsConnectionId: connectionId },
        where: { id: ds.id, orgId: ds.orgId, scope: ds.scope, teamId: ds.teamId },
      });
      if (count === 0) {
        return sendError(
          reply,
          409,
          'DATASET_CHANGED',
          'The dataset changed while this link was checked; reload and try again'
        );
      }
      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor,
        after: { setupSecretsConnectionId: connectionId },
        before: { setupSecretsConnectionId: ds.setupSecretsConnectionId },
        entityId: ds.id,
        entityType: 'EvalDataset',
      });
      return { data: { setupSecretsConnectionId: connectionId } };
    }
  );

  // ── Re-screen a dataset's cases, or one case ──
  // Resets the flake-screen state (flakeRuns 0 marks a case never screened) and
  // starts the dataset's screen, which joins one already running. For a case
  // that failed its screen for a reason since fixed, or after the reference's
  // environment changed. Until the new screen passes, the harness skips the case.
  const rescreen = async (
    actor: JwtPayload,
    log: FastifyBaseLogger,
    datasetId: string,
    caseId: string | null
  ): Promise<EvalRescreenResultDto | keyof typeof RESCREEN_NOT_FOUND> => {
    const ds = await fastify.prisma.evalDataset.findUnique({
      select: { id: true },
      where: { id: datasetId },
    });
    if (!ds) {
      return 'DATASET_NOT_FOUND';
    }
    // What the reset discards, for the audit: how many of the cases were screened,
    // failed their screen, or were never screened. Counted in the reset's own
    // repeatable-read transaction, so a screen recording a result meanwhile
    // cannot skew them.
    const scope = { datasetId: ds.id, ...(caseId ? { id: caseId } : {}) };
    const count = await fastify.prisma.$transaction(
      async (tx) => {
        const screenedBefore = await tx.evalCase.count({
          where: { ...scope, flakeScreened: true },
        });
        const failedBefore = await tx.evalCase.count({
          where: { ...scope, flakeRuns: { gt: 0 }, flakeScreened: false },
        });
        const neverBefore = await tx.evalCase.count({ where: { ...scope, flakeRuns: 0 } });
        const reset = await tx.evalCase.updateMany({
          data: { flakeRuns: 0, flakeScreened: false, flakeScreenInfraErrors: 0 },
          where: scope,
        });
        if (caseId && reset.count === 0) {
          return 0;
        }
        await writeAuditLog(fastify, {
          action: 'UPDATE',
          actor,
          after: { flakeRuns: 0, flakeScreened: false, rescreen: caseId ? { caseId } : 'dataset' },
          before: { failed: failedBefore, neverScreened: neverBefore, screened: screenedBefore },
          client: tx,
          entityId: ds.id,
          entityType: 'EvalDataset',
        });
        return reset.count;
      },
      // One snapshot for the counts and the reset, so the audit matches what was reset.
      { isolationLevel: 'RepeatableRead' }
    );
    if (caseId && count === 0) {
      return 'CASE_NOT_FOUND';
    }
    // Best-effort, like the start on create: the cases are reset either way, and
    // the next eval run of the dataset or the re-validation sweep screens them.
    let screenStarted = false;
    if (count > 0) {
      try {
        await fastify.temporal.startEvalScreenWorkflow(evalScreenWorkflowId(ds.id), {
          datasetId: ds.id,
        });
        screenStarted = true;
      } catch (err) {
        log.error({ datasetId: ds.id, err }, 'failed to start EvalScreenWorkflow');
      }
    }
    return { reset: count, screenStarted };
  };

  /**
   * Refuse anyone but a platform admin a re-screen while the dataset's screen is still running:
   * 409 `SCREEN_IN_PROGRESS`. A screen provisions workspaces for every case it checks and no model
   * budget bounds it, so a team admin starts one at a time. When Temporal cannot say, 503: the
   * check fails closed. Returns whether it answered.
   */
  const refuseScreenInProgress = async (
    request: FastifyRequest,
    reply: FastifyReply,
    datasetId: string
  ) => {
    if (await isPlatformEvals(request)) {
      return false;
    }
    let running: boolean;
    try {
      running = await fastify.temporal.isWorkflowRunning(evalScreenWorkflowId(datasetId));
    } catch (err) {
      request.log.error({ datasetId, err }, 'could not tell whether an eval screen is running');
      sendTemporalUnavailable(reply);
      return true;
    }
    if (running) {
      sendError(
        reply,
        409,
        'SCREEN_IN_PROGRESS',
        "The dataset's cases are being screened; start another screen once this one finishes"
      );
      return true;
    }
    return false;
  };

  /** The dataset's tenant, for the routes that check it before anything else. */
  const tenantOf = (id: string) =>
    fastify.prisma.evalDataset.findUnique({
      select: { scope: true, teamId: true },
      where: { id },
    });

  app.post(
    '/evals/:id/rescreen',
    { onRequest: managing, schema: { params: IdParam } },
    async (request, reply) => {
      const refused =
        (await refuseManage(request, reply, await tenantOf(request.params.id))) ||
        (await refuseScreenInProgress(request, reply, request.params.id));
      if (refused) {
        return reply;
      }
      const out = await rescreen(requireUser(request), request.log, request.params.id, null);
      if (typeof out === 'string') {
        return sendError(reply, 404, out, RESCREEN_NOT_FOUND[out]);
      }
      return reply.status(202).send({ data: out });
    }
  );

  app.post(
    '/evals/:id/cases/:caseId/rescreen',
    { onRequest: managing, schema: { params: CaseParams } },
    async (request, reply) => {
      const { caseId, id } = request.params;
      const refused =
        (await refuseManage(request, reply, await tenantOf(id))) ||
        (await refuseScreenInProgress(request, reply, id));
      if (refused) {
        return reply;
      }
      const out = await rescreen(requireUser(request), request.log, id, caseId);
      if (typeof out === 'string') {
        return sendError(reply, 404, out, RESCREEN_NOT_FOUND[out]);
      }
      return reply.status(202).send({ data: out });
    }
  );

  // ── Change a case's stack ──
  // A different stack is a different environment, so the screen the case passed
  // (or failed) no longer says anything: the flake-screen state is reset exactly
  // as a re-screen resets it, and the dataset's screen is started. An unchanged
  // stack writes nothing.
  app.patch(
    '/evals/:id/cases/:caseId',
    { onRequest: managing, schema: { body: UpdateCaseBody, params: CaseParams } },
    async (request, reply) => {
      const { caseId, id } = request.params;
      const { stack } = request.body;
      const refused = await refuseManage(request, reply, await tenantOf(id));
      if (refused) {
        return reply;
      }
      const existing = await fastify.prisma.evalCase.findFirst({
        where: { datasetId: id, id: caseId },
      });
      if (!existing) {
        return sendError(reply, 404, 'CASE_NOT_FOUND', RESCREEN_NOT_FOUND.CASE_NOT_FOUND);
      }
      // `null` is node, so null → node (and node → null) is the same environment: no write, no
      // re-screen, whichever way the caller spells it.
      if ((existing.stack ?? 'node') === (stack ?? 'node')) {
        return { data: toCaseDto(existing), screenStarted: false };
      }
      if (await refuseScreenInProgress(request, reply, id)) {
        return reply;
      }
      const actor = requireUser(request);
      const updated = await fastify.prisma.$transaction(async (tx) => {
        const row = await tx.evalCase.update({
          // `quarantined` goes too: a case is quarantined when its reference stopped passing, and
          // the wrong environment is a likely reason, so the new stack gets a fresh chance.
          data: {
            flakeRuns: 0,
            flakeScreened: false,
            flakeScreenInfraErrors: 0,
            quarantined: false,
            stack,
          },
          where: { id: existing.id },
        });
        await writeAuditLog(fastify, {
          action: 'UPDATE',
          actor,
          after: { stack },
          before: { stack: existing.stack },
          client: tx,
          entityId: existing.id,
          entityType: 'EvalCase',
        });
        return row;
      });
      // Best-effort, like the start on create and on re-screen: the case is reset
      // either way, and the next eval run of the dataset or the re-validation
      // sweep screens it.
      let screenStarted = false;
      try {
        await fastify.temporal.startEvalScreenWorkflow(evalScreenWorkflowId(id), {
          datasetId: id,
        });
        screenStarted = true;
      } catch (err) {
        request.log.error({ datasetId: id, err }, 'failed to start EvalScreenWorkflow');
      }
      return { data: toCaseDto(updated), screenStarted };
    }
  );

  // ── Results query (paginated; the /admin/evals dashboard reads it) ──
  app.get(
    '/evals/results',
    { onRequest: reading, schema: { querystring: ResultsQuery } },
    async (request) => {
      const { evalRunId, limit, offset, runId, scorer, source } = request.query;
      const scope = await readScope(request);
      const where = {
        // Anyone but a platform admin reads only the harness rows of runs they may read;
        // online rows (a workflow run's, no harness run) are read on that run.
        ...(scope.kind === 'all' ? {} : { evalRun: runFilter(scope.teamIds) }),
        ...(runId ? { runId } : {}),
        ...(evalRunId ? { evalRunId } : {}),
        ...(source ? { source } : {}),
        ...(scorer ? { scorer } : {}),
      };
      const [rows, total] = await Promise.all([
        fastify.prisma.evalResult.findMany({
          // `id` breaks ties so offset pages neither repeat nor skip rows.
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: offset,
          take: limit,
          where,
        }),
        fastify.prisma.evalResult.count({ where }),
      ]);
      const data: EvalResultDto[] = rows.map(projectEvalResult);
      return { data, meta: { limit, offset, total } };
    }
  );

  // ── Per-scorer daily trend ──
  // Prisma cannot truncate to a day, so this is one bounded groupBy per UTC day
  // (at most 90 days, or weekly above that: at most 53 queries), a few at a time. Scorers are a small key space, and the
  // window-wide figures are folded from the daily ones rather than re-scanned.
  app.get(
    '/evals/trends',
    { onRequest: reading, schema: { querystring: TrendsQuery } },
    async (request) => {
      const { by, source, templateId } = request.query;
      const scope = await readScope(request);
      // As the results list: anyone but a platform admin aggregates only the harness rows of the
      // runs they may read.
      const visible = scope.kind === 'all' ? {} : { evalRun: runFilter(scope.teamIds) };
      const custom = resolveCustomRange(request.query);
      const windowDays = custom?.days ?? request.query.window;
      // Whole UTC days closed at the end of today, as the usage report does.
      const until = custom ? custom.end.getTime() : utcDayStart(Date.now()) + DAY_MS;
      const since = custom ? custom.start.getTime() : until - windowDays * DAY_MS;
      const { bucketDays, buckets } = seriesBuckets(since, windowDays);
      const perDay = await mapLimited(buckets, TREND_CONCURRENCY, ({ end, start }) =>
        fastify.prisma.evalResult.groupBy({
          _avg: { value: true },
          _count: { _all: true },
          by: by ? ['scorer', by] : ['scorer'],
          where: {
            createdAt: { gte: new Date(start), lt: new Date(end) },
            // A scorer that could not score wrote a placeholder value; a mean that
            // counted it would read a broken judge as a mediocre candidate. The
            // NULL arm is explicit: `NOT LIKE` alone drops every NULL rationale.
            OR: [
              { rationale: null },
              { NOT: { rationale: { startsWith: EVAL_SCORER_ERROR_PREFIX } } },
            ],
            ...(source ? { source } : {}),
            ...(templateId ? { run: { templateId } } : {}),
            ...visible,
          },
        })
      );

      // A series is a scorer, or a scorer split by the `by` column. JSON keeps
      // a null breakdown (a row no model or agent produced) distinct from any string.
      const byScorer = new Map<
        string,
        {
          scorer: string;
          breakdown: string | null;
          n: number;
          sum: number;
          daily: Map<number, { n: number; mean: number }>;
        }
      >();
      perDay.forEach((groups, dayIndex) => {
        for (const g of groups) {
          const n = g._count._all;
          const mean = g._avg.value ?? 0;
          const breakdown = by ? ((g as Record<string, unknown>)[by] as string | null) : null;
          const key = JSON.stringify([g.scorer, breakdown]);
          const acc = byScorer.get(key) ?? {
            breakdown,
            daily: new Map(),
            n: 0,
            scorer: g.scorer,
            sum: 0,
          };
          acc.n += n;
          acc.sum += mean * n;
          acc.daily.set(dayIndex, { mean, n });
          byScorer.set(key, acc);
        }
      });
      const scorers: EvalScorerTrend[] = [...byScorer.values()]
        .sort(
          (a, b) =>
            a.scorer.localeCompare(b.scorer) || (a.breakdown ?? '').localeCompare(b.breakdown ?? '')
        )
        .map((acc) => ({
          ...(by ? { breakdown: acc.breakdown } : {}),
          daily: buckets.map(({ start }, i) => {
            const day = acc.daily.get(i);
            return {
              date: new Date(start).toISOString().slice(0, 10),
              mean: day?.mean ?? null,
              n: day?.n ?? 0,
            };
          }),
          mean: acc.sum / acc.n,
          n: acc.n,
          scorer: acc.scorer,
        }));
      const data: EvalTrendsDto = {
        ...(by ? { by } : {}),
        bucketDays,
        scorers,
        since: new Date(since).toISOString(),
        until: new Date(until).toISOString(),
        windowDays,
      };
      return { data };
    }
  );

  // ── Suite health ──
  // What the stored data can say about a benchmark's health: the share of each
  // dataset's golden cases quarantined as stale (exact), how many are flake-screened, and
  // which the harness skips for want of a passing screen. Grouped counts over the cases plus,
  // per dataset, a bounded read of the oldest unscreened ids; the thresholds are the Tier-2
  // defaults the gate uses.
  app.get('/evals/suite-health', { onRequest: reading }, async (request) => {
    const scope = await readScope(request);
    const filter = datasetFilter(scope);
    const listDatasets = () =>
      fastify.prisma.evalDataset.findMany({
        select: { id: true, name: true, slug: true },
        where: filter.where,
      });
    const datasets = filter.spansTenants
      ? await runUnscoped('platform suite health spans every team', ['EvalDataset'], listDatasets)
      : await listDatasets();
    // The case counts of the listed datasets only, so no other dataset reaches the figures.
    const ofListed = scope.kind === 'all' ? {} : { datasetId: { in: datasets.map((d) => d.id) } };
    const [groups, neverGroups, defaults] = await Promise.all([
      fastify.prisma.evalCase.groupBy({
        _count: { _all: true },
        by: ['datasetId', 'quarantined', 'flakeScreened'],
        where: ofListed,
      }),
      // flakeRuns = 0 marks a case never screened; above it, a screen that failed.
      fastify.prisma.evalCase.groupBy({
        _count: { _all: true },
        by: ['datasetId'],
        where: { flakeRuns: 0, flakeScreened: false, quarantined: false, ...ofListed },
      }),
      resolveWorkflowDefaults(),
    ]);
    const perDataset = new Map<
      string,
      { cases: number; quarantined: number; screened: number; unscreened: number }
    >();
    for (const g of groups) {
      const acc = perDataset.get(g.datasetId) ?? {
        cases: 0,
        quarantined: 0,
        screened: 0,
        unscreened: 0,
      };
      acc.cases += g._count._all;
      acc.quarantined += g.quarantined ? g._count._all : 0;
      acc.screened += g.flakeScreened ? g._count._all : 0;
      acc.unscreened += !g.flakeScreened && !g.quarantined ? g._count._all : 0;
      perDataset.set(g.datasetId, acc);
    }
    const neverCounts = new Map(neverGroups.map((g) => [g.datasetId, g._count._all]));
    // The cases the harness skips: not quarantined (skipped for that already) and not screened.
    const skippedIds = async (datasetId: string, failed: boolean): Promise<string[]> => {
      const rows = await fastify.prisma.evalCase.findMany({
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true },
        take: SUITE_HEALTH_CASE_IDS,
        where: {
          datasetId,
          flakeRuns: failed ? { gt: 0 } : 0,
          flakeScreened: false,
          quarantined: false,
        },
      });
      return rows.map((r) => r.id);
    };
    // One dataset at a time: each may read two id lists, and firing them all at
    // once for many datasets would outrun the connection pool.
    const rows: EvalSuiteHealthDto['datasets'] = [];
    for (const d of datasets) {
      const acc = perDataset.get(d.id) ?? { cases: 0, quarantined: 0, screened: 0, unscreened: 0 };
      const never = neverCounts.get(d.id) ?? 0;
      const failed = Math.max(0, acc.unscreened - never);
      rows.push({
        cases: acc.cases,
        datasetId: d.id,
        flakeScreened: acc.screened,
        name: d.name,
        neverScreened: never,
        neverScreenedCaseIds: never > 0 ? await skippedIds(d.id, false) : [],
        quarantined: acc.quarantined,
        screenFailed: failed,
        screenFailedCaseIds: failed > 0 ? await skippedIds(d.id, true) : [],
        slug: d.slug,
        staleRate: acc.cases > 0 ? acc.quarantined / acc.cases : 0,
      });
    }
    const data: EvalSuiteHealthDto = {
      datasets: rows.sort((a, b) => a.slug.localeCompare(b.slug)),
      thresholds: {
        maxFlakeRate: defaults.evalHealthMaxFlakeRate,
        maxStaleRate: defaults.evalHealthMaxStaleRate,
        minKappa: defaults.evalHealthMinKappa,
      },
    };
    return { data };
  });

  // ── List eval runs (newest first) ──
  app.get(
    '/evals/runs',
    { onRequest: reading, schema: { querystring: RunsQuery } },
    async (request) => {
      const { datasetId, limit, offset } = request.query;
      const scope = await readScope(request);
      const where = {
        ...(datasetId ? { datasetId } : {}),
        ...(scope.kind === 'all' ? {} : runFilter(scope.teamIds)),
      };
      const [rows, total] = await Promise.all([
        fastify.prisma.evalRun.findMany({
          // The dataset's name, so a list across datasets says which benchmark each run scored.
          include: { dataset: { select: { name: true, slug: true } } },
          // `id` breaks ties so offset pages neither repeat nor skip rows.
          orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
          skip: offset,
          take: limit,
          where,
        }),
        fastify.prisma.evalRun.count({ where }),
      ]);
      return { data: rows.map(toRunDto), meta: { limit, offset, total } };
    }
  );

  // ── Eval run detail ──
  app.get(
    '/evals/runs/:id',
    { onRequest: reading, schema: { params: IdParam } },
    async (request, reply) => {
      const run = await fastify.prisma.evalRun.findUnique({
        include: { dataset: { select: { name: true, scope: true, slug: true, teamId: true } } },
        where: { id: request.params.id },
      });
      // As the list: the team the run ran under reads it, wherever its dataset is now.
      const readable =
        run &&
        ((await isPlatformEvals(request)) ||
          (run.dataset.scope === 'TEAM' &&
            (await mayRead(request, {
              scope: 'TEAM',
              teamId: run.attributedTeamId ?? run.dataset.teamId,
            }))));
      if (!readable) {
        return sendError(reply, 404, 'EVAL_RUN_NOT_FOUND', 'Eval run not found');
      }
      return {
        data: toRunDto({ ...run, dataset: { name: run.dataset.name, slug: run.dataset.slug } }),
      };
    }
  );

  // ── Start an offline harness run ──
  // Creates the EvalRun row; the durable harness (a Temporal workflow wrapping
  // runEvalHarness) is started here — that start is the integration seam
  // (docs/evals.md §3). The CLI polls GET /evals/runs/:id for the verdict.
  app.post(
    '/evals/runs',
    { onRequest: managing, schema: { body: StartRunBody } },
    async (request, reply) => {
      const { baselineRef, candidateRef, datasetId } = request.body;
      const baselineRuntime = request.body.baselineRuntime ?? null;
      const candidateRuntime = request.body.candidateRuntime ?? null;
      const ds = await fastify.prisma.evalDataset.findUnique({
        include: {
          team: {
            select: {
              id: true,
              isActive: true,
              monthlyBudgetUsdCents: true,
              name: true,
              organization: { select: { id: true, monthlyBudgetUsdCents: true } },
            },
          },
        },
        where: { id: datasetId },
      });
      const refused = await refuseManage(request, reply, ds);
      if (refused) {
        return reply;
      }
      if (!ds) {
        return sendError(reply, 404, 'DATASET_NOT_FOUND', 'Eval dataset not found');
      }
      // After the permission check, so the answer to a caller who may not launch says nothing
      // about Temporal; before any row exists, since with no Temporal there is nothing to start,
      // and a FAILED row plus a FAILED metric would record an outage as an eval result.
      if (!temporalConnected(fastify)) {
        return sendTemporalUnavailable(reply);
      }
      const corpus = await fastify.prisma.evalLesson.findMany({
        select: { content: true, failureType: true },
        where: { datasetId },
      });
      if (
        corpus.length === 0 &&
        (request.body.candidateMemoryMode !== 'off' || request.body.baselineMemoryMode !== 'off')
      ) {
        return sendError(
          reply,
          400,
          'EMPTY_EVAL_CORPUS',
          'ON and SHADOW require a nonempty lesson corpus'
        );
      }
      // Before any row exists, like every launch: a team (or organization) already at its cap
      // would otherwise stop the run only at its first model call.
      const budget = await datasetLaunchBudgets(ds);
      if (!budget.ok) {
        return sendLaunchRefusal(reply, budget.refusal);
      }
      const corpusHash = evalCorpusHash(corpus);
      const run = await fastify.prisma.evalRun.create({
        data: {
          // Attributed now rather than when the harness starts, so a team change in between
          // cannot hand the run to the dataset's next team. The harness fills it in otherwise.
          attributedTeamId: datasetTeam(ds),
          baselineMemoryMode: request.body.baselineMemoryMode.toUpperCase() as
            | 'ON'
            | 'SHADOW'
            | 'OFF',
          baselineRef,
          baselineRuntime,
          candidateMemoryMode: request.body.candidateMemoryMode.toUpperCase() as
            | 'ON'
            | 'SHADOW'
            | 'OFF',
          candidateRef,
          candidateRuntime,
          corpusHash,
          datasetId,
          status: 'RUNNING',
        },
      });
      // Start the durable harness workflow. There is no retry endpoint and the
      // CLI polls this row for a verdict, so a start failure must be visible:
      // mark the row FAILED and answer 502 rather than leaving it RUNNING forever.
      try {
        await fastify.temporal.startEvalRunWorkflow(`eval-${run.id}`, {
          baselineRef,
          baselineRuntime,
          candidateRef,
          candidateRuntime,
          datasetId,
          evalRunId: run.id,
        });
      } catch (err) {
        request.log.error({ err, evalRunId: run.id }, 'failed to start EvalRunWorkflow');
        await fastify.prisma.evalRun.update({
          data: {
            endedAt: new Date(),
            status: 'FAILED',
            summary: { error: err instanceof Error ? err.message : String(err) },
          },
          where: { id: run.id },
        });
        // No workflow exists to finalize this run, so it is counted here.
        recordRunFinalized('FAILED', 'eval');
        if (isTemporalUnavailable(err)) {
          return sendTemporalUnavailable(reply);
        }
        return sendError(reply, 502, 'EVAL_START_FAILED', 'Could not start the eval run workflow');
      }
      // After the start, like every launch row: a refused or failed start leaves none, and a
      // failed audit write is logged rather than turned into an error for a run that is going.
      try {
        await writeAuditLog(fastify, {
          action: 'CREATE',
          actor: requireUser(request),
          after: {
            baselineRef,
            candidateRef,
            datasetId,
            source: 'eval-run',
            temporalWorkflowId: `eval-${run.id}`,
          },
          entityId: run.id,
          entityType: 'EvalRun',
        });
      } catch (err) {
        request.log.error({ err, evalRunId: run.id }, 'eval launch audit write failed');
      }
      return reply.status(202).send({ data: toRunDto(run) });
    }
  );

  // ── List judge rubrics ──
  app.get('/evals/rubrics', { onRequest: adminOnly }, async () => {
    const rows = await runUnscoped('admin rubric listing spans every team', ['EvalRubric'], () =>
      fastify.prisma.evalRubric.findMany({ orderBy: { createdAt: 'desc' } })
    );
    const data: EvalRubricDto[] = rows.map(toRubricDto);
    return { data };
  });

  // ── Create a judge rubric ──
  // promptText is scanned for injection/exfiltration like Skill/agent prompt
  // text — non-blocking warnings are returned alongside the created rubric.
  app.post(
    '/evals/rubrics',
    { onRequest: adminOnly, schema: { body: CreateRubricBody } },
    async (request, reply) => {
      const actor = requireUser(request);
      const { promptText, scale, scope, slug } = request.body;
      const scanWarnings = await scanSkillAdvisory(null, promptText);
      const rubric = await fastify.prisma.evalRubric.create({
        data: { promptText, scale, scope, slug },
      });
      await writeAuditLog(fastify, {
        action: 'CREATE',
        actor,
        after: { scope: rubric.scope, slug: rubric.slug, version: rubric.version },
        entityId: rubric.id,
        entityType: 'EvalRubric',
      });
      return reply.status(201).send({ data: toRubricDto(rubric), scanWarnings });
    }
  );
};
