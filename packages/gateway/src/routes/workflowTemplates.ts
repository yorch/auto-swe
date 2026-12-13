import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@auto-swe/shared';
import { resolveSettings } from '@auto-swe/shared/config';
import { isSystemManagedTemplate } from '@auto-swe/shared/lib/channelTask';
import { egressPolicySchema } from '@auto-swe/shared/lib/egressPolicy';
import {
  inputSchemaProblems,
  isInputSchema,
  validateInputPayload,
} from '@auto-swe/shared/lib/inputSchema';
import {
  effectiveAutonomyRule,
  PLATFORM_FALLBACK_POLICY_NAME,
  resolveAutonomyPolicy,
} from '@auto-swe/shared/lib/resolveAutonomyPolicy';
import { CallbackRequestSchema } from '@auto-swe/shared/lib/runCallbacks';
import { findUnauditedNodes, recordShellAudit } from '@auto-swe/shared/lib/shellAudit';
import { defaultTaskName } from '@auto-swe/shared/lib/taskName';
import { runUnscoped } from '@auto-swe/shared/lib/tenantGuard';
import type { TrackerLaunchTeam } from '@auto-swe/shared/lib/trackerSync';
import {
  getWorkspaceProviderMetadata,
  isWorkspaceProviderType,
  type WorkspaceProviderType,
  WorkspaceProviderTypeSchema,
} from '@auto-swe/shared/lib/workspaceProviders';
import {
  type CapabilityKey,
  isPlatformAdmin,
  notAuthor,
  can as sharedCan,
  userActor,
} from '@auto-swe/shared/permissions';
import { WORKFLOW_TEMPLATE_STATUSES } from '@auto-swe/shared/types/api';
import {
  BUDGET_TIERS,
  type BudgetTier,
  type RepoWorkRequest,
} from '@auto-swe/shared/types/workflow';
import {
  buildWorkflowRunDailyRollups,
  computeAnalytics,
  computeApprovalLatency,
  computeGlobalAnalyticsFromGroups,
  dailyRunSeriesFromRollups,
  diffSpecs,
  type GlobalAnalyticsGroup,
  migrateSpec,
  parseWorkflowSpec,
  policyGatedApprovals,
  SPEC_SCHEMA_VERSION,
  WORKFLOW_RUN_ROLLUP_BUCKET_VERSION,
  type WorkflowSpec,
  workflowRunDurationStatsFromRollups,
  workflowRunRollupInputFromRun,
  workflowTemplatePerVersionFromRollups,
} from '@auto-swe/shared/workflow';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { advisoryWarnings } from '../lib/advisoryWarnings.js';
import { writeAuditLog } from '../lib/auditLog.js';
import { can, heldScope } from '../lib/authz.js';
import { csvRow } from '../lib/csv.js';
import { customRangeFields, refineCustomRange, resolveWindow } from '../lib/dateWindow.js';
import { launchWarningsFor, scanLaunchDescription } from '../lib/descriptionScan.js';
import { refuseWideningEgressPolicy } from '../lib/egressPolicyLaunch.js';
import { experimentBucket } from '../lib/experimentBucket.js';
import { sendError } from '../lib/httpErrors.js';
import { IdempotencyHeaderSchema, workflowIdFromIdempotencyKey } from '../lib/idempotency.js';
import {
  KnowledgeBaseOverridesSchema,
  validateKnowledgeBaseOverrides,
} from '../lib/knowledgeBases.js';
import {
  authorizeLaunch,
  authorizeServiceLaunch,
  sendLaunchRefusal,
} from '../lib/launchAuthorization.js';
import { launchBaseBranch } from '../lib/launchBaseBranch.js';
import { resolveLaunchBrief } from '../lib/launchBrief.js';
import {
  loadLaunchPreflight,
  preflightAudienceFor,
  refuseFailedPreflight,
  templateRunPreflightTarget,
} from '../lib/launchPreflight.js';
import {
  assertMcpWriteAllowed,
  mcpWriteAuditHook,
  mcpWriteBegin,
  sendRunCapRefusal,
} from '../lib/mcpWriteGuard.js';
import { asPlatformAdmin } from '../lib/platformAdminScope.js';
import { isUniqueConstraintError } from '../lib/prismaErrors.js';
import {
  callbackScopeForCaller,
  resolveLaunchCallback,
  sendCallbackRefusal,
  withoutCallback,
} from '../lib/runCallbackLaunch.js';
import { validateRunConnection } from '../lib/runConnection.js';
import { runProvenance } from '../lib/runProvenance.js';
import { buildWorkflowRunVisibilityFilter } from '../lib/runVisibility.js';
import {
  idempotencyCallerScope,
  sendServiceLaunchRefusal,
  serviceLaunchableTemplateWhere,
  servicePrincipalLaunchGuard,
} from '../lib/servicePrincipals.js';
import {
  assertShellAuthoringAllowed,
  assertShellImagesAllowed,
  checkSpec,
  collectAuthoredCode,
  parseSpecOrThrow,
  type ShellNodeWithId,
  specErrorsOf,
  specValidationWarnings,
} from '../lib/specCheck.js';
import { validateSpecRefs } from '../lib/specRefValidation.js';
import {
  EXCLUDE_SYSTEM_TEMPLATES,
  isReservedTemplateName,
  isSystemTemplate,
} from '../lib/systemTemplate.js';
import {
  inputsSatisfySchema,
  launchableTemplateWhere,
  sendTemplateNotLaunchable,
  teamMembershipFilter,
  templateWriteWhere,
} from '../lib/templateLaunch.js';
import {
  checkTemplateSave,
  RESERVED_TEMPLATE_NAME_MESSAGE,
  TEMPLATE_NAME_CONFLICT_MESSAGE,
} from '../lib/templateSaveCheck.js';
import {
  CLEARED_SIGNING_COLUMNS,
  rotatedSigningColumns,
  signatureRequiredByPolicy,
  type WebhookSigningState,
  webhookSigningState,
} from '../lib/templateWebhookSigning.js';
import {
  memberOrgs,
  memberOrSharedTeams,
  memberTeams,
  reachableConnections,
} from '../lib/tenantScope.js';
import { isValidTicketId } from '../lib/ticketId.js';
import { launchTrackedTemplateRun } from '../lib/trackedTemplateLaunch.js';
import { loadLaunchTrackerContexts } from '../lib/trackerLaunchContexts.js';
import { refuseUnchangedRerun } from '../lib/unchangedRerun.js';
import { rejectUnknownFields } from '../lib/unknownFields.js';
import { planWindow } from '../lib/usageWindows.js';
import {
  resolveWorkflowRunAttributionScope,
  workflowRunAttributionWhere,
  workflowRunRollupAttributionWhere,
} from '../lib/workflowRunAttributionScope.js';
import {
  coveredWorkflowRunRollupDays,
  startedAtWhere,
  workflowRunRollupHorizonMs,
} from '../lib/workflowRunRollupWindows.js';
import { type JwtPayload, requireAuth, requireCaller, requireUser } from '../plugins/auth.js';
import {
  projectRunSummary,
  RUN_INITIATOR_INCLUDE,
  RunListPaginationQuery,
  runDeclinedWrite,
} from './workflowProjections.js';

/**
 * Stable marker the `generateWorkflowSpec` activity puts in its thrown message
 * when the model fails to produce a valid spec after all repair attempts. Used
 * to tell a genuine generation failure (→ 422) from an infra error (→ 503).
 */
const AUTHOR_GENERATION_FAILURE_MARKER = 'could not produce a valid WorkflowSpec';

/**
 * A Temporal `WorkflowFailedError` wraps the activity's `ApplicationFailure` in a
 * `cause` chain, so walk it looking for the author-failure marker.
 */
function isAuthorGenerationFailure(err: unknown): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur instanceof Error; i++) {
    if (cur.message.includes(AUTHOR_GENERATION_FAILURE_MARKER)) {
      return true;
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

const TEMPLATE_AUTHOR_REFUSAL = {
  code: 'FORBIDDEN',
  message: 'Requires LEAD membership on an active team to author its templates',
} as const;

const TEMPLATE_REVIEW_REFUSAL = {
  code: 'FORBIDDEN',
  message: 'Reviewing a template version requires a lead or admin of the team that owns it',
} as const;

/**
 * Shared authoring check for the generate endpoints and for saving a run plan as a template: a
 * team template needs `capability` (default `team.templates.write`) on its active owning team;
 * a global (team-less) one is a platform admin's alone, because the capability asked with no team
 * is theirs only. Returns the `allowShell` hint (`team.templates.shell.author`) on success, or a
 * reply to send. Pass `request` from a route that declares the capability in `handlerChecked`, so
 * the check is recorded for that route.
 */
export async function resolveTemplateAuthScope(
  fastify: FastifyInstance,
  user: JwtPayload,
  teamId: string | null,
  opts: {
    capability?: 'team.templates.generate' | 'team.templates.write';
    request?: FastifyRequest;
  } = {}
): Promise<{ ok: true; allowShell: boolean } | { ok: false; statusCode: number; body: unknown }> {
  const resource = teamId ? { teamId } : undefined;
  const ask = async (capability: CapabilityKey) =>
    (opts.request
      ? await can(opts.request, capability, resource)
      : await sharedCan(fastify.prisma, userActor(user), capability, resource)
    ).allowed;
  if (!(await ask(opts.capability ?? 'team.templates.write'))) {
    return teamId
      ? { body: { error: TEMPLATE_AUTHOR_REFUSAL }, ok: false, statusCode: 403 }
      : {
          body: {
            error: { code: 'FORBIDDEN', message: 'Only admins may create global templates' },
          },
          ok: false,
          statusCode: 403,
        };
  }
  return { allowShell: await ask('team.templates.shell.author'), ok: true };
}

type ServingAuthorization =
  | { ok: false; statusCode: number; body: unknown }
  | {
      ok: true;
      /** Writes the audit rows the check found missing; run it in the write's transaction. */
      record: (tx: Pick<FastifyInstance['prisma'], 'workflowShellAudit' | 'team'>) => Promise<void>;
    };

/** The stored spec as the predicates read it; an unparseable one still exposes its nodes. */
function storedSpecForGates(spec: unknown): WorkflowSpec | null {
  try {
    return parseWorkflowSpec(migrateSpec(spec, SPEC_SCHEMA_VERSION));
  } catch {
    const nodes = (spec as { nodes?: unknown } | null)?.nodes;
    return nodes && typeof nodes === 'object' ? (spec as WorkflowSpec) : null;
  }
}

/**
 * The shell-authoring gate for a version about to serve runs — reviewed, promoted, made the
 * active version of a template set ACTIVE, or made an experiment arm. A version saved through
 * this API already passed `assertShellAuthoringAllowed` and carries a `WorkflowShellAudit` row
 * per container node and per authored command; one that arrived any other way (a version
 * `syncBuiltins` wrote, or one whose rows were pruned) has code with no row. A row covers the
 * exact node, image and command it records — one audited gate of a `runQualityGates` node
 * vouches for no other. For the uncovered code the caller must hold the shell authoring role,
 * and its rows are recorded with the caller as author, so the person who let the code serve
 * runs is on record. A version with no authored code, or whose every command is audited,
 * passes untouched.
 */
async function authorizeServingVersion(
  fastify: FastifyInstance,
  user: JwtPayload,
  teamId: string | null,
  version: { id: string; spec: unknown }
): Promise<ServingAuthorization> {
  const spec = storedSpecForGates(version.spec);
  const { authoredNodes, shellNodes } = spec
    ? collectAuthoredCode(spec)
    : { authoredNodes: [], shellNodes: [] };
  if (authoredNodes.length === 0) {
    return { ok: true, record: async () => {} };
  }
  const missing = await findUnauditedNodes(fastify.prisma, version.id, authoredNodes);
  if (missing.length === 0) {
    return { ok: true, record: async () => {} };
  }
  const refusal = await assertShellAuthoringAllowed(fastify, user, teamId, missing);
  if (refusal) {
    return { ok: false, ...refusal };
  }
  // The egress snapshot is what the container nodes' network policy is at sign-off.
  const needsEgress = teamId !== null && missing.some((m) => shellNodes.includes(m));
  const team = needsEgress
    ? await fastify.prisma.team.findUnique({
        select: { egressAllowlist: true },
        where: { id: teamId },
      })
    : null;
  return {
    ok: true,
    record: (tx) =>
      recordShellAudit(tx, version.id, teamId, user.sub, missing, team?.egressAllowlist ?? []),
  };
}

/** Stands in for the description while the schema is checked and the ticket has not been read. */
const TICKET_BRIEF_PLACEHOLDER = '(read from the ticket)';

/** Only a template whose input schema declares a string `description` takes a ticket-built brief. */
function declaresStringDescription(inputSchema: unknown): boolean {
  if (!isInputSchema(inputSchema)) {
    return false;
  }
  const prop = inputSchema.properties.description;
  return typeof prop === 'object' && prop !== null && prop.type === 'string';
}

const TemplateIdParam = z.object({ id: z.string().uuid() });
const ApprovalRulesQuery = z.object({ teamId: z.string().uuid().optional() });
const VersionParam = z.object({ id: z.string().uuid(), version: z.coerce.number().int().min(1) });

const CreateTemplateBody = z.object({
  description: z.string().max(2000).optional(),
  kind: z.enum(['review', 'automation']).nullable().optional(),
  name: z.string().min(1).max(120),
  spec: z.unknown(),
  /**
   * DRAFT keeps a template out of launch until someone activates it (the dashboard's blank
   * workflow, whose only step is a placeholder). Omitted, a created template is ACTIVE.
   */
  status: z.enum(['ACTIVE', 'DRAFT']).optional(),
  teamId: z.string().uuid().nullable().optional(),
  workspaceProvider: WorkspaceProviderTypeSchema.nullable().optional(),
});

const UpdateTemplateBody = z.object({
  description: z.string().max(2000).optional(),
  estimatedHumanTimeSavedMinutes: z.number().min(0).nullable().optional(),
  experimentSplit: z.number().int().min(0).max(100).nullable().optional(),
  experimentVersion: z.number().int().min(1).nullable().optional(),
  // Shape-checked, not rewritten: a keyword of the wrong type would crash the forms rendered
  // from it, or be read as something else by the validator.
  inputSchema: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .superRefine((v, ctx) => {
      for (const message of v == null ? [] : inputSchemaProblems(v)) {
        ctx.addIssue({ code: 'custom', message });
      }
    }),
  isDefault: z.boolean().optional(),
  kind: z.enum(['review', 'automation']).nullable().optional(),
  name: z.string().min(1).max(120).optional(),
  status: z.enum(WORKFLOW_TEMPLATE_STATUSES).optional(),
  workspaceProvider: WorkspaceProviderTypeSchema.nullable().optional(),
});

const CreateVersionBody = z.object({ spec: z.unknown() });
const ValidateSpecBody = z
  .object({
    /** The version the edit started from; needs `templateId`. */
    baseVersion: z.number().int().min(1).optional(),
    /** The name the template would be saved under (create, or a rename with `templateId`). */
    name: z.string().min(1).max(120).optional(),
    spec: z.unknown(),
    teamId: z.string().uuid().optional(),
    templateId: z.string().uuid().optional(),
  })
  .refine((b) => b.baseVersion === undefined || b.templateId !== undefined, {
    message: 'baseVersion needs templateId',
    path: ['baseVersion'],
  });
const PromoteBody = z.object({ version: z.number().int().min(1) });
const RequireSignatureBody = z.object({ required: z.boolean() });
const ListTemplatesQuery = z.object({
  /** Text filter over the template's name and description. */
  q: z.string().trim().max(200).optional(),
  teamId: z.string().uuid().optional(),
});
const TEMPLATE_INCLUDE = {
  _count: { select: { versions: true } },
  team: { select: { id: true, name: true, orgId: true, slug: true } },
} satisfies Prisma.WorkflowTemplateInclude;

type TemplateWithIncludes = Prisma.WorkflowTemplateGetPayload<{ include: typeof TEMPLATE_INCLUDE }>;

/**
 * Create a template + its initial v1 version + shell audit in one transaction
 * (so a failed audit insert rolls back the template, keeping API success aligned
 * with persisted state). Shared by `POST /` (status ACTIVE) and `POST /generate`
 * (status DRAFT) so the persist/audit shape lives in one place.
 */
/// Auditable subset of a template row: what it is and what it serves, never its spec text.
export function templateAuditFields(row: {
  activeVersion: number | null;
  description: string;
  experimentSplit: number | null;
  experimentVersion: number | null;
  id: string;
  isDefault: boolean;
  name: string;
  status: string;
  teamId: string | null;
  workspaceProvider: string | null;
}) {
  return {
    activeVersion: row.activeVersion,
    description: row.description,
    experimentSplit: row.experimentSplit,
    experimentVersion: row.experimentVersion,
    id: row.id,
    isDefault: row.isDefault,
    name: row.name,
    status: row.status,
    teamId: row.teamId,
    workspaceProvider: row.workspaceProvider,
  };
}

export async function createTemplateWithInitialVersion(
  prisma: FastifyInstance['prisma'],
  args: {
    name: string;
    description: string;
    teamId: string | null;
    status: 'ACTIVE' | 'DRAFT';
    specJson: object;
    authorUserId: string;
    /** Every node of authored code, each recorded in `WorkflowShellAudit`. */
    auditNodes: ShellNodeWithId[];
    egressAllowlist: string[];
    workspaceProvider: string | null;
    generatedBy?: string | null;
    kind?: 'review' | 'automation' | null;
  }
): Promise<TemplateWithIncludes> {
  return prisma.$transaction(async (tx) => {
    const created = await tx.workflowTemplate.create({
      data: {
        activeVersion: 1,
        description: args.description,
        kind: args.kind ?? null,
        name: args.name,
        status: args.status,
        teamId: args.teamId,
        versions: {
          create: {
            createdBy: args.authorUserId,
            generatedBy: args.generatedBy,
            spec: args.specJson,
            version: 1,
          },
        },
        workspaceProvider: args.workspaceProvider,
      },
      include: { ...TEMPLATE_INCLUDE, versions: { select: { id: true, version: true } } },
    });
    const initialVersion = created.versions[0];
    if (initialVersion) {
      await recordShellAudit(
        tx,
        initialVersion.id,
        args.teamId,
        args.authorUserId,
        args.auditNodes,
        args.egressAllowlist
      );
    }
    return created;
  });
}

/**
 * Append a new immutable version to an existing template, picking the next
 * version number under concurrency. SELECT max(version)+1 / INSERT is racy — two
 * simultaneous saves would pick the same `next` and Prisma's unique
 * (templateId, version) constraint would 500 the loser — so this retries on
 * P2002 with a fresh max, bounded so a runaway loop can't spin forever. Each
 * attempt's version-create + shell-audit run in one transaction so a failed
 * audit rolls the version back too. Returns the created row, or `null` when the
 * retry budget is exhausted (the caller maps that to a 409). Shared by
 * `POST /:id/versions` and `POST /:id/refine`.
 */
async function createTemplateVersion(
  prisma: FastifyInstance['prisma'],
  args: {
    templateId: string;
    teamId: string | null;
    specJson: object;
    authorUserId: string;
    /** Every node of authored code, each recorded in `WorkflowShellAudit`. */
    auditNodes: ShellNodeWithId[];
    egressAllowlist: string[];
    generatedBy?: string | null;
  }
): Promise<{
  id: string;
  version: number;
  spec: unknown;
  createdAt: Date;
  createdBy: string | null;
  generatedBy: string | null;
  reviewedAt: Date | null;
  reviewedBy: string | null;
} | null> {
  const MAX_RETRIES = 5;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const last = await prisma.workflowTemplateVersion.findFirst({
      orderBy: { version: 'desc' },
      select: { version: true },
      where: { templateId: args.templateId },
    });
    const next = (last?.version ?? 0) + 1;
    try {
      return await prisma.$transaction(async (tx) => {
        const row = await tx.workflowTemplateVersion.create({
          data: {
            createdBy: args.authorUserId,
            generatedBy: args.generatedBy,
            spec: args.specJson,
            templateId: args.templateId,
            version: next,
          },
        });
        await recordShellAudit(
          tx,
          row.id,
          args.teamId,
          args.authorUserId,
          args.auditNodes,
          args.egressAllowlist
        );
        return row;
      });
    } catch (err: unknown) {
      const e = err as { code?: string };
      if (e.code !== 'P2002') {
        throw err;
      }
    }
  }
  return null;
}

interface LastRunRow {
  templateId: string;
  id: string;
  status: string;
  startedAt: Date;
  endedAt: Date | null;
  workRequestId: string | null;
  /** The run succeeded but ended at a rejected approval, so nothing was written. */
  declinedWrite: boolean;
}

/**
 * The newest run of each template **that the caller may see**.
 *
 * `visibility` is the caller's run-visibility predicate. Without it a GLOBAL
 * template's card would name the id and status of whichever team's run
 * happened to be newest — another tenant's run, one click from a 404. It is
 * applied to both queries, so the "newest" is the newest visible run rather
 * than a hidden run's timestamp matched against a visible one. Nested under
 * `AND` because the non-admin predicate is itself an `OR`.
 */
async function loadLastRuns(
  fastify: FastifyInstance,
  templateIds: string[],
  visibility: Prisma.WorkflowRunWhereInput
): Promise<Map<string, LastRunRow>> {
  if (templateIds.length === 0) {
    return new Map();
  }
  // Prisma applies `distinct` in memory after fetching every matching row (no
  // DISTINCT ON is emitted), so the naive findMany({ distinct }) loaded the full
  // run history of every visible template on each list call. Two bounded
  // queries instead: the newest startedAt per template, then just those rows.
  const heads = await fastify.prisma.workflowRun.groupBy({
    _max: { startedAt: true },
    by: ['templateId'],
    where: { AND: [visibility], templateId: { in: templateIds } },
  });
  const keys = heads.flatMap((h) =>
    h.templateId && h._max.startedAt
      ? [{ startedAt: h._max.startedAt, templateId: h.templateId }]
      : []
  );
  if (keys.length === 0) {
    return new Map();
  }
  const rows = (await fastify.prisma.workflowRun.findMany({
    orderBy: { startedAt: 'desc' },
    select: {
      endedAt: true,
      id: true,
      startedAt: true,
      status: true,
      templateId: true,
      workRequestId: true,
    },
    where: { AND: [visibility], OR: keys },
  })) as unknown as Omit<LastRunRow, 'declinedWrite'>[];
  // A run's result lives in its context snapshot, which can be large: read it only for the
  // newest run of each template, and only when that run succeeded (only a SUCCESS run can have
  // ended at a rejected approval).
  const succeededIds = rows.filter((r) => r.status === 'SUCCESS').map((r) => r.id);
  const snapshots = succeededIds.length
    ? await fastify.prisma.workflowRun.findMany({
        select: { contextSnapshot: true, id: true },
        where: { id: { in: succeededIds } },
      })
    : [];
  const declined = new Set(
    snapshots.filter((r) => runDeclinedWrite('SUCCESS', r.contextSnapshot)).map((r) => r.id)
  );
  // Newest first; a tie on startedAt keeps the first one seen.
  const map = new Map<string, LastRunRow>();
  for (const r of rows) {
    if (!map.has(r.templateId)) {
      map.set(r.templateId, { ...r, declinedWrite: declined.has(r.id) });
    }
  }
  return map;
}

function projectTemplate(tpl: TemplateWithIncludes, lastRun: LastRunRow | undefined) {
  return {
    activeVersion: tpl.activeVersion,
    createdAt: tpl.createdAt,
    description: tpl.description,
    estimatedHumanTimeSavedMinutes: tpl.estimatedHumanTimeSavedMinutes ?? null,
    experimentSplit: tpl.experimentSplit,
    experimentVersion: tpl.experimentVersion,
    id: tpl.id,
    inputSchema: tpl.inputSchema ?? null,
    isDefault: tpl.isDefault,
    kind: tpl.kind,
    lastRun: lastRun
      ? {
          declinedWrite: lastRun.declinedWrite,
          endedAt: lastRun.endedAt,
          id: lastRun.id,
          startedAt: lastRun.startedAt,
          status: lastRun.status,
          workRequestId: lastRun.workRequestId,
        }
      : null,
    name: tpl.name,
    status: tpl.status,
    team: tpl.team ? { id: tpl.team.id, name: tpl.team.name, slug: tpl.team.slug } : null,
    updatedAt: tpl.updatedAt,
    versionCount: tpl._count.versions,
    // The token is an unauthenticated trigger credential: expose only whether
    // one exists. The plaintext is returned once, by POST /:id/webhook/regenerate.
    webhookConfigured: tpl.webhookToken != null,
    // Whether calls are signed, never the secret (returned once, by the rotate route).
    webhookSigning: webhookSigningState(tpl),
    workspaceProvider: tpl.workspaceProvider ?? null,
  };
}

function sendSpecHasErrors(reply: FastifyReply, errors: string[], action: string) {
  const shown = errors.slice(0, 5).join('; ');
  const more = errors.length > 5 ? `; and ${errors.length - 5} more` : '';
  return reply.status(409).send({
    error: {
      code: 'SPEC_HAS_ERRORS',
      details: { errorCount: errors.length, errors },
      message: `This version has ${errors.length} error${errors.length === 1 ? '' : 's'} and cannot ${action} until they are fixed: ${shown}${more}`,
    },
  });
}

export const workflowTemplateRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // The templates the caller may change: every one for a platform admin, and those of the active
  // teams they hold `team.templates.write` on otherwise. The same set the write routes ask, so a
  // list and the action behind it cannot disagree.
  const writeFilter = async (request: FastifyRequest) =>
    templateWriteWhere(await heldScope(request, 'team.templates.write'));

  // A system template ("Agent Run") is not addressable through any template
  // route: not read, edited, versioned, promoted, refined, run, scheduled, or
  // given a webhook. Runs a launch creates through its own endpoint stay visible
  // in /runs. `preHandler` runs after the route's `onRequest` auth, so a probe
  // that is not signed in learns nothing.
  app.addHook('preHandler', async (request, reply) => {
    const id = (request.params as { id?: unknown } | undefined)?.id;
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) {
      return;
    }
    const t = await fastify.prisma.workflowTemplate.findFirst({
      select: { origin: true, teamId: true },
      where: { id },
    });
    if (t && isSystemTemplate(t)) {
      return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
    }
  });

  // ── Cross-template analytics (phase 8) ──
  // GET /analytics?window=<days>
  // Aggregates run counts + cost across every template visible to the caller.
  // Must come BEFORE the `/:id`-style routes so 'analytics' doesn't get matched
  // as a UUID parameter by Fastify's prefix tree.
  const GlobalAnalyticsQuery = refineCustomRange(
    z.object({
      ...customRangeFields,
      window: z.coerce.number().int().min(1).max(365).default(30),
    })
  );
  const buildGlobalAnalyticsReport = async (
    request: FastifyRequest<{ Querystring: z.infer<typeof GlobalAnalyticsQuery> }>
  ) => {
    const user = requireUser(request);
    // Whole UTC days, custom range or preset alike, so a preset covers the same span a custom
    // range of that many days would, and the previous period lines up with it.
    const {
      days: windowDays,
      end: windowEnd,
      previousStart,
      start: windowStart,
    } = resolveWindow(request.query, request.query.window);
    const attributionScope = await resolveWorkflowRunAttributionScope(
      fastify.prisma,
      user,
      request.repoAccessGate
    );
    const ANALYTICS_ROW_CAP = 50_000;
    const APPROVAL_STEP_ROW_CAP = 10_000;
    const GROUP_BY = [
      'templateId',
      'status',
      'outcomeDomain',
      'outcomeType',
      'wasAutonomous',
      'hadHumanStep',
      'hasError',
    ] as const;
    const runWhere = (start: Date, end: Date) => ({
      startedAt: { gte: start, lt: end },
      ...workflowRunAttributionWhere(attributionScope),
    });
    const groupsQuery = (start: Date, end: Date) =>
      fastify.prisma.workflowRun.groupBy({
        _count: { _all: true },
        _sum: { costUsdAccrued: true, estimatedHumanTimeSaved: true },
        by: [...GROUP_BY],
        where: runWhere(start, end),
      });
    const legacyQuery = fastify.prisma.workflowRun.findMany({
      orderBy: { startedAt: 'desc' },
      select: {
        costUsdAccrued: true,
        estimatedHumanTimeSaved: true,
        hadHumanStep: true,
        hasError: true,
        id: true,
        outcomeDomain: true,
        outcomeType: true,
        startedAt: true,
        status: true,
        templateId: true,
        wasAutonomous: true,
        workflowId: true,
        workRequest: {
          select: {
            activeWorkflows: { select: { costUsdAccrued: true, temporalWorkflowId: true } },
          },
        },
      },
      take: ANALYTICS_ROW_CAP + 1,
      where: {
        ...runWhere(previousStart, windowEnd),
        costUsdAccrued: 0,
      },
    });
    const nowMs = Date.now();
    const coveredDays = await coveredWorkflowRunRollupDays(
      fastify.prisma,
      previousStart.getTime(),
      windowEnd.getTime(),
      nowMs
    );
    const currentPlan = planWindow(
      windowStart.getTime(),
      windowEnd.getTime(),
      coveredDays,
      workflowRunRollupHorizonMs(nowMs)
    );
    const previousPlan = planWindow(
      previousStart.getTime(),
      windowStart.getTime(),
      coveredDays,
      workflowRunRollupHorizonMs(nowMs)
    );
    const rollupsQuery = (days: Date[]) =>
      days.length
        ? runUnscoped(
            'global analytics rollups use the same persisted attribution scope as live rows',
            ['WorkflowRunDailyRollup'],
            () =>
              fastify.prisma.workflowRunDailyRollup.findMany({
                where: {
                  AND: [
                    {
                      bucketVersion: WORKFLOW_RUN_ROLLUP_BUCKET_VERSION,
                      day: { in: days },
                    },
                    workflowRunRollupAttributionWhere(attributionScope),
                  ],
                },
              })
          )
        : Promise.resolve([]);
    const durationSeriesQuery = (plan: ReturnType<typeof planWindow>) =>
      plan.live.length
        ? runUnscoped(
            'global analytics duration rows use the same persisted attribution scope as rollups',
            ['WorkflowRun'],
            () =>
              fastify.prisma.workflowRun.findMany({
                orderBy: { startedAt: 'desc' },
                select: {
                  attributedOrgId: true,
                  attributedRepoId: true,
                  attributedTeamId: true,
                  connectionId: true,
                  costUsdAccrued: true,
                  endedAt: true,
                  estimatedHumanTimeSaved: true,
                  hadHumanStep: true,
                  id: true,
                  outcomeDomain: true,
                  outcomeType: true,
                  startedAt: true,
                  status: true,
                  templateId: true,
                  templateVersion: true,
                  wasAutonomous: true,
                  workflowId: true,
                  workRequest: {
                    select: {
                      activeWorkflows: {
                        select: { costUsdAccrued: true, repoId: true, temporalWorkflowId: true },
                      },
                    },
                  },
                },
                take: ANALYTICS_ROW_CAP + 1,
                where: {
                  AND: [startedAtWhere(plan.live), workflowRunAttributionWhere(attributionScope)],
                },
              })
          )
        : Promise.resolve([]);
    // Human-step wait times: the steps requested in the window, of the runs the caller may see
    // (the step table carries no tenant column, so visibility comes from the run).
    const stepsQuery = fastify.prisma.workflowHumanStep.findMany({
      orderBy: { requestedAt: 'desc' },
      select: {
        requestedAt: true,
        resolvedAt: true,
        run: { select: { templateId: true } },
        status: true,
      },
      take: APPROVAL_STEP_ROW_CAP + 1,
      where: {
        requestedAt: { gte: windowStart, lt: windowEnd },
        run: workflowRunAttributionWhere(attributionScope),
      },
    });
    const [
      rawCurrentGroups,
      rawPreviousGroups,
      legacyRows,
      currentRollupRows,
      previousRollupRows,
      currentSeriesRows,
      previousSeriesRows,
      baselines,
      stepRows,
    ] = await Promise.all([
      groupsQuery(windowStart, windowEnd),
      groupsQuery(previousStart, windowStart),
      legacyQuery,
      rollupsQuery(currentPlan.rollupDays),
      rollupsQuery(previousPlan.rollupDays),
      durationSeriesQuery(currentPlan),
      durationSeriesQuery(previousPlan),
      fastify.prisma.humanErrorBaseline.findMany({
        select: { domain: true, errorRate: true, outcomeType: true, sampleSize: true },
        where: { organization: memberOrgs(user) },
      }),
      stepsQuery,
    ]);
    const allGroups = [...rawCurrentGroups, ...rawPreviousGroups] as GlobalAnalyticsGroup[];
    const templateRows = await runUnscoped(
      'template names for caller-visible analytics groups',
      ['WorkflowTemplate'],
      () =>
        fastify.prisma.workflowTemplate.findMany({
          select: { id: true, name: true },
          where: {
            AND: [
              {
                id: {
                  in: [
                    ...new Set(
                      allGroups
                        .map((group) => group.templateId)
                        .filter((id): id is string => id !== null)
                        .concat(stepRows.map((step) => step.run.templateId))
                    ),
                  ],
                },
              },
              teamMembershipFilter(user),
            ],
          },
        })
    );
    const templateNames = new Map(templateRows.map((template) => [template.id, template.name]));
    for (const id of new Set([
      ...allGroups.map((group) => group.templateId).filter((id): id is string => id !== null),
      ...stepRows.map((step) => step.run.templateId),
    ])) {
      if (!templateNames.has(id)) {
        templateNames.set(id, 'Private template');
      }
    }
    const groupKey = (group: Pick<GlobalAnalyticsGroup, (typeof GROUP_BY)[number]>) =>
      JSON.stringify(GROUP_BY.map((key) => group[key]));
    const addLegacyCost = (
      groups: GlobalAnalyticsGroup[],
      rows: typeof legacyRows
    ): GlobalAnalyticsGroup[] => {
      const byKey = new Map(
        groups.map((group) => [groupKey(group), { ...group, _sum: { ...group._sum } }])
      );
      for (const row of rows) {
        const fallbackCost = (row.workRequest?.activeWorkflows ?? [])
          .filter((workflow) => workflow.temporalWorkflowId === row.workflowId)
          .reduce((sum, workflow) => sum + workflow.costUsdAccrued, 0);
        if (fallbackCost <= 0) {
          continue;
        }
        const group = byKey.get(groupKey(row));
        if (group) {
          group._sum.costUsdAccrued = (group._sum.costUsdAccrued ?? 0) + fallbackCost;
        }
      }
      return [...byKey.values()];
    };
    const currentGroups = addLegacyCost(
      rawCurrentGroups as GlobalAnalyticsGroup[],
      legacyRows.filter((row) => row.startedAt >= windowStart)
    );
    const previousGroups = addLegacyCost(
      rawPreviousGroups as GlobalAnalyticsGroup[],
      legacyRows.filter((row) => row.startedAt < windowStart)
    );
    const approvalLatency = computeApprovalLatency(
      stepRows.slice(0, APPROVAL_STEP_ROW_CAP).map((s) => ({
        requestedAt: s.requestedAt,
        resolvedAt: s.resolvedAt,
        status: s.status,
        templateId: s.run.templateId,
        templateName: templateNames.get(s.run.templateId) ?? 'Private template',
      })),
      stepRows.length > APPROVAL_STEP_ROW_CAP
    );
    const legacyCostTruncated = legacyRows.length > ANALYTICS_ROW_CAP;
    const currentSeriesKept = currentSeriesRows.slice(0, ANALYTICS_ROW_CAP);
    const previousSeriesKept = previousSeriesRows.slice(0, ANALYTICS_ROW_CAP);
    const seriesTruncated =
      currentSeriesRows.length > ANALYTICS_ROW_CAP || previousSeriesRows.length > ANALYTICS_ROW_CAP;
    const currentLiveRollups = buildWorkflowRunDailyRollups({
      pullRequests: [],
      runs: currentSeriesKept.map(workflowRunRollupInputFromRun),
      steps: [],
      traces: [],
    });
    const currentDuration = workflowRunDurationStatsFromRollups(
      currentRollupRows,
      currentSeriesKept
    );
    const previousDuration = workflowRunDurationStatsFromRollups(
      previousRollupRows,
      previousSeriesKept
    );
    const liveDays = (ranges: typeof currentPlan.live) =>
      ranges.reduce(
        (sum, range) => sum + (range.lt.getTime() - range.gte.getTime()) / 86_400_000,
        0
      );
    const baselineRows = baselines.map((b) => ({
      domain: b.domain,
      errorRate: b.errorRate,
      outcomeType: b.outcomeType,
      sampleSize: b.sampleSize,
    }));
    const analytics = computeGlobalAnalyticsFromGroups(
      currentGroups,
      templateNames,
      windowDays,
      baselineRows
    );
    const prev = computeGlobalAnalyticsFromGroups(previousGroups, templateNames, windowDays);
    return {
      data: {
        ...analytics,
        approvalLatency,
        daily: dailyRunSeriesFromRollups(
          [...currentRollupRows, ...currentLiveRollups],
          windowStart,
          new Date(windowEnd.getTime() - 1)
        ),
        isTruncated: currentSeriesRows.length > ANALYTICS_ROW_CAP,
        legacyCostTruncated,
        liveDays: liveDays(currentPlan.live),
        p50DurationMs: currentDuration.p50DurationMs,
        p95DurationMs: currentDuration.p95DurationMs,
        previous: prev && {
          autonomyRate: prev.autonomyRate,
          estimatedHumanTimeSavedTotal: prev.estimatedHumanTimeSavedTotal,
          humanReviewRate: prev.humanReviewRate,
          liveDays: liveDays(previousPlan.live),
          p50DurationMs: previousDuration.p50DurationMs,
          p95DurationMs: previousDuration.p95DurationMs,
          rollupDays: previousPlan.rollupDays.length,
          successRate: prev.successRate,
          totalCost: prev.totalCost,
          totalRuns: prev.totalRuns,
        },
        rollupDays: currentPlan.rollupDays.length,
        seriesTruncated,
      },
    };
  };
  app.get(
    '/analytics',
    {
      onRequest: requireAuth(),
      schema: { querystring: GlobalAnalyticsQuery },
    },
    buildGlobalAnalyticsReport
  );

  const AnalyticsExportQuery = refineCustomRange(
    z.object({
      ...customRangeFields,
      format: z.enum(['csv', 'ndjson']).default('csv'),
      window: z.coerce.number().int().min(1).max(365).default(30),
    })
  );
  app.get(
    '/analytics/export',
    {
      onRequest: requireAuth(),
      schema: { querystring: AnalyticsExportQuery },
    },
    async (request, reply) => {
      const { data } = await buildGlobalAnalyticsReport(
        request as unknown as Parameters<typeof buildGlobalAnalyticsReport>[0]
      );
      const { format } = request.query;
      const columns = [
        'templateId',
        'name',
        'runs',
        'succeeded',
        'failed',
        'successRate',
        'totalCost',
        'avgCostPerRun',
        'timeSavedMinutes',
        'autonomyRate',
      ];
      const rows = data.perTemplate.map((template) => [
        template.templateId,
        template.templateName,
        template.totalRuns,
        template.succeeded,
        template.failed,
        template.successRate,
        template.totalCost,
        template.avgCostPerRun,
        template.estimatedHumanTimeSavedTotal,
        template.autonomyRate,
      ]);
      async function* lines() {
        if (format === 'csv') {
          yield csvRow(columns);
        }
        for (const row of rows) {
          yield format === 'csv'
            ? csvRow(row)
            : `${JSON.stringify(Object.fromEntries(columns.map((key, index) => [key, row[index]])))}\n`;
        }
      }
      return reply
        .header(
          'Content-Disposition',
          `attachment; filename="workflow-template-analytics.${format}"`
        )
        .header(
          'Content-Type',
          format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson'
        )
        .send(Readable.from(lines()));
    }
  );

  // ── Generate a template from a natural-language description ──
  // POST /generate { prompt, teamId?, name? }
  // Runs the workflowAuthor agent (in the worker) to synthesize a WorkflowSpec,
  // then persists it as a DRAFT template so a human can review/edit it on the
  // canvas before activating. Same authoring RBAC + shell gating as POST /.
  // Placed before `/:id` so 'generate' is not matched as a template UUID.
  const GenerateTemplateBody = z.object({
    name: z.string().min(1).max(120).optional(),
    prompt: z.string().min(1).max(8000),
    teamId: z.string().uuid().nullable().optional(),
    workspaceProvider: WorkspaceProviderTypeSchema.nullable().optional(),
  });
  app.post(
    '/generate',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.generate'] }),
      schema: { body: GenerateTemplateBody },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const { prompt, teamId, name: nameOverride } = request.body;

      // RBAC mirrors POST /: non-admins may only target a team they belong to and
      // may not author global templates. `allowShell` is the hint passed to the
      // author agent (the real gate is assertShellAuthoringAllowed at persist).
      const scope = await resolveTemplateAuthScope(fastify, user, teamId ?? null, {
        capability: 'team.templates.generate',
        request,
      });
      if (!scope.ok) {
        return reply.status(scope.statusCode).send(scope.body);
      }
      const { allowShell } = scope;

      // Generate via the worker (start WorkflowAuthorWorkflow + await its result).
      let generated: { spec: WorkflowSpec; summary: string; attempts: number };
      try {
        const wfId = `wfauthor-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
        generated = await fastify.temporal.generateWorkflowSpec(wfId, {
          allowShell,
          prompt,
          teamId: teamId ?? null,
        });
      } catch (err) {
        request.log.error({ err }, 'workflow generation failed');
        // Distinguish a genuine "model couldn't produce a valid spec" (the user
        // should rephrase → 422) from an infrastructure failure (worker down,
        // Temporal unreachable → 503, rephrasing won't help). The author activity
        // tags the former with a stable marker in its thrown message.
        if (isAuthorGenerationFailure(err)) {
          return sendError(
            reply,
            422,
            'GENERATION_FAILED',
            'The author agent could not produce a valid workflow from that description. Try rephrasing with more detail.'
          );
        }
        return sendError(
          reply,
          503,
          'GENERATION_UNAVAILABLE',
          'Workflow generation is temporarily unavailable. Please try again shortly.'
        );
      }

      // Defensive re-validation (the worker already validated against the schema).
      let parsed: unknown;
      try {
        parsed = parseSpecOrThrow(generated.spec);
      } catch (err) {
        const e = err as Error & { statusCode?: number };
        return sendError(reply, e.statusCode ?? 400, 'INVALID_SPEC', e.message);
      }

      const parsedSpec = parsed as WorkflowSpec;
      // Caller may override the model-chosen name; keep template + spec name aligned.
      if (nameOverride) {
        parsedSpec.name = nameOverride;
      }
      if (nameOverride && isReservedTemplateName(nameOverride)) {
        return sendError(reply, 400, 'RESERVED_TEMPLATE_NAME', RESERVED_TEMPLATE_NAME_MESSAGE);
      }
      // A model-chosen name is not the caller's to refuse: keep it from colliding with the
      // reserved system template by renaming it.
      if (isReservedTemplateName(parsedSpec.name)) {
        parsedSpec.name = `${parsedSpec.name} (generated)`;
      }
      const name = parsedSpec.name;

      const { authoredNodes, shellNodes } = collectAuthoredCode(parsedSpec);
      const [rbac, imgGate] = await Promise.all([
        assertShellAuthoringAllowed(fastify, user, teamId ?? null, authoredNodes),
        assertShellImagesAllowed(fastify, teamId ?? null, shellNodes),
      ]);
      if (rbac) {
        return reply.status(rbac.statusCode).send(rbac.body);
      }
      if (!imgGate.ok) {
        return reply.status(imgGate.statusCode).send(imgGate.body);
      }
      const { egressAllowlist } = imgGate;

      try {
        // DRAFT (not ACTIVE): the human reviews/edits on the canvas, then activates.
        const tpl = await createTemplateWithInitialVersion(fastify.prisma, {
          auditNodes: authoredNodes,
          authorUserId: user.sub,
          description: parsedSpec.description ?? '',
          egressAllowlist,
          generatedBy: 'workflow_author',
          name,
          specJson: parsed as object,
          status: 'DRAFT',
          teamId: teamId ?? null,
          workspaceProvider: request.body.workspaceProvider ?? null,
        });
        await writeAuditLog(fastify, {
          action: 'CREATE',
          actor: user,
          after: { ...templateAuditFields(tpl), generatedBy: 'workflow_author' },
          entityId: tpl.id,
          entityType: 'WorkflowTemplate',
        });
        const warnings = [
          ...(await advisoryWarnings(
            'workflow spec references',
            () => validateSpecRefs(fastify.prisma, parsedSpec, teamId ?? null),
            []
          )),
          ...specValidationWarnings(parsedSpec),
        ];
        return reply.status(201).send({
          attempts: generated.attempts,
          data: projectTemplate(tpl, undefined),
          spec: parsed,
          summary: generated.summary,
          ...(warnings.length > 0 ? { warnings } : {}),
        });
      } catch (err: unknown) {
        const e = err as { code?: string };
        if (e.code === 'P2002') {
          return sendError(
            reply,
            409,
            'NAME_CONFLICT',
            `A template named "${name}" already exists — pass a different "name".`
          );
        }
        throw err;
      }
    }
  );

  // ── Async generation: start a job ──
  // POST /generate/jobs { prompt, teamId?, name? } → 202 { jobId }
  // Non-blocking variant of POST /generate: starts WorkflowAuthorJobWorkflow
  // (which generates AND persists the DRAFT worker-side) and returns a job id the
  // client polls. Avoids holding the HTTP request open for the whole generation
  // (proxy idle-timeouts). This path is not shell-authorized (the job refuses
  // shell nodes); use the synchronous POST /generate for shell-capable authoring.
  app.post(
    '/generate/jobs',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.generate'] }),
      schema: { body: GenerateTemplateBody },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const { prompt, teamId, name } = request.body;
      const scope = await resolveTemplateAuthScope(fastify, user, teamId ?? null, {
        capability: 'team.templates.generate',
        request,
      });
      if (!scope.ok) {
        return reply.status(scope.statusCode).send(scope.body);
      }
      const jobId = `wfauthorjob-${crypto.randomUUID().replace(/-/g, '')}`;
      await fastify.temporal.startWorkflowAuthorJob(jobId, {
        createdById: user.sub,
        name,
        prompt,
        teamId: teamId ?? null,
      });
      return reply.status(202).send({ data: { jobId } });
    }
  );

  // ── Async generation: poll a job ──
  // GET /generate/jobs/:jobId → { status: 'running'|'done'|'failed', ... }
  // Exactly the id `POST /generate/jobs` mints. Any other value would let the poll read the result
  // of an unrelated workflow in the namespace, whose id the caller chooses.
  const JobIdParam = z.object({ jobId: z.string().regex(/^wfauthorjob-[0-9a-f]{32}$/) });
  app.get(
    '/generate/jobs/:jobId',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.generate'] }),
      schema: { params: JobIdParam },
    },
    async (request, reply) => {
      // The job id is the only handle, so the caller must at least lead a team. Without a team
      // role there is nothing else to check: the job records its creator, but the status does not.
      if (!(await can(request, 'team.templates.generate', { anyTeam: true })).allowed) {
        return reply.status(403).send({ error: TEMPLATE_AUTHOR_REFUSAL });
      }
      const status = await fastify.temporal.getWorkflowAuthorJobStatus(request.params.jobId);
      if (status.status === 'running') {
        return { data: { phase: status.phase ?? 'generating', status: 'running' } };
      }
      if (status.status === 'done') {
        return { data: { status: 'done', ...status.result } };
      }
      return { data: { code: status.code, message: status.message, status: 'failed' } };
    }
  );

  // ── List templates ──
  app.get(
    '/',
    {
      config: { mcpScope: 'read' },
      onRequest: requireAuth(),
      schema: { querystring: ListTemplatesQuery },
    },
    async (request) => {
      const user = requireUser(request);
      const where: Prisma.WorkflowTemplateWhereInput = {
        // Both fragments are keyed `OR`; spreading them would let the second
        // overwrite the first and drop the membership scope for non-admins.
        AND: [
          teamMembershipFilter(user),
          EXCLUDE_SYSTEM_TEMPLATES,
          ...(request.query.q
            ? [
                {
                  OR: [
                    { name: { contains: request.query.q, mode: 'insensitive' as const } },
                    { description: { contains: request.query.q, mode: 'insensitive' as const } },
                  ],
                },
              ]
            : []),
        ],
        ...(request.query.teamId ? { teamId: request.query.teamId } : {}),
        ...(request.mcpBridge ? { activeVersion: { not: null }, status: 'ACTIVE' } : {}),
      };
      if (request.mcpBridge) {
        const templates = await asPlatformAdmin(
          user,
          'admin discovers launchable templates through MCP',
          ['WorkflowTemplate'],
          () =>
            fastify.prisma.workflowTemplate.findMany({
              orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
              select: {
                activeVersion: true,
                description: true,
                id: true,
                inputSchema: true,
                name: true,
                status: true,
                teamId: true,
              },
              where,
            })
        );
        return {
          data: templates
            .filter((t) => !isSystemManagedTemplate({ name: t.name, team: t.teamId ? {} : null }))
            .map(({ teamId: _teamId, ...t }) => t),
        };
      }
      // `teamMembershipFilter` is `{}` for a platform admin.
      const templates = await asPlatformAdmin(
        user,
        "admin lists every team's templates",
        ['WorkflowTemplate'],
        () =>
          fastify.prisma.workflowTemplate.findMany({
            include: TEMPLATE_INCLUDE,
            orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
            where,
          })
      );
      const lastRuns = await loadLastRuns(
        fastify,
        templates.map((t) => t.id),
        buildWorkflowRunVisibilityFilter(user, request.repoAccessGate)
      );
      return { data: templates.map((t) => projectTemplate(t, lastRuns.get(t.id))) };
    }
  );

  // ── Create template ──
  app.post(
    '/',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.write'] }),
      schema: { body: CreateTemplateBody },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const { name, description, teamId, spec, workspaceProvider } = request.body;
      if (isReservedTemplateName(name)) {
        return sendError(reply, 400, 'RESERVED_TEMPLATE_NAME', RESERVED_TEMPLATE_NAME_MESSAGE);
      }

      let parsed: unknown;
      try {
        parsed = parseSpecOrThrow(spec);
      } catch (err) {
        const e = err as Error & { statusCode?: number };
        return sendError(reply, e.statusCode ?? 400, 'INVALID_SPEC', e.message);
      }

      // Non-admins may only create team-owned templates for teams they belong to,
      // and may not create global (teamId = null) templates.
      if (!(await can(request, 'team.templates.write', teamId ? { teamId } : undefined)).allowed) {
        if (!teamId) {
          return sendError(reply, 403, 'FORBIDDEN', 'Only admins may create global templates');
        }
        return reply.status(403).send({ error: TEMPLATE_AUTHOR_REFUSAL });
      }

      const parsedSpec = parsed as WorkflowSpec;
      const { authoredNodes, shellNodes } = collectAuthoredCode(parsedSpec);
      const [rbac, imgGate] = await Promise.all([
        assertShellAuthoringAllowed(fastify, user, teamId ?? null, authoredNodes),
        assertShellImagesAllowed(fastify, teamId ?? null, shellNodes),
      ]);
      if (rbac) {
        return reply.status(rbac.statusCode).send(rbac.body);
      }
      if (!imgGate.ok) {
        return reply.status(imgGate.statusCode).send(imgGate.body);
      }
      const { egressAllowlist } = imgGate;

      try {
        const tpl = await createTemplateWithInitialVersion(fastify.prisma, {
          auditNodes: authoredNodes,
          authorUserId: user.sub,
          description: description ?? '',
          egressAllowlist,
          kind: request.body.kind,
          name,
          specJson: parsed as object,
          status: request.body.status ?? 'ACTIVE',
          teamId: teamId ?? null,
          workspaceProvider: workspaceProvider ?? 'git_repo',
        });
        await writeAuditLog(fastify, {
          action: 'CREATE',
          actor: user,
          after: templateAuditFields(tpl),
          entityId: tpl.id,
          entityType: 'WorkflowTemplate',
        });
        // Non-fatal: surface unresolved agent/mcp refs as warnings (never blocks save).
        const warnings = [
          ...(await advisoryWarnings(
            'workflow spec references',
            () => validateSpecRefs(fastify.prisma, parsedSpec, teamId ?? null),
            []
          )),
          ...specValidationWarnings(parsedSpec),
        ];
        return reply.status(201).send({
          data: projectTemplate(tpl, undefined),
          ...(warnings.length > 0 ? { warnings } : {}),
        });
      } catch (err: unknown) {
        const e = err as { code?: string; message?: string };
        if (e.code === 'P2002') {
          return sendError(reply, 409, 'NAME_CONFLICT', TEMPLATE_NAME_CONFLICT_MESSAGE);
        }
        throw err;
      }
    }
  );

  // ── Check a spec without saving it ──
  // Runs the checks a save runs (`checkSpec`) and answers with them as data. Writes nothing —
  // no template, version, shell-audit or config-audit row — and never executes the workflow.
  // The scope the shell-authoring gate needs comes from `templateId` (the template's own
  // team) or `teamId` (a template not saved yet); with neither, the spec is judged as a
  // global template, as `POST /` does — including its refusal of a non-admin (an `authoring`
  // issue here, a 403 there, and only once the spec parses, as on create).
  app.post(
    '/validate',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.write'] }),
      schema: { body: ValidateSpecBody },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const { spec, templateId, teamId, name, baseVersion } = request.body;

      let scopeTeamId: string | null = teamId ?? null;
      if (templateId) {
        // Same lookup as the version-create route: a template the caller cannot write is 404.
        const tpl = await fastify.prisma.workflowTemplate.findFirst({
          select: { origin: true, teamId: true },
          where: { id: templateId, ...(await writeFilter(request)) },
        });
        if (!tpl || isSystemTemplate(tpl)) {
          return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
        }
        scopeTeamId = tpl.teamId;
      } else if (scopeTeamId) {
        // As on create: a team the caller cannot author for is refused, so the team's image
        // allowlist is never echoed back to someone outside it.
        if (!(await can(request, 'team.templates.write', { teamId: scopeTeamId })).allowed) {
          return reply.status(403).send({ error: TEMPLATE_AUTHOR_REFUSAL });
        }
      } else if (!(await can(request, 'team.templates.write')).allowed) {
        // No scope named: the spec is judged as a global one, and the checks below look agent
        // keys and connection ids up across teams. Someone who leads no team has no business
        // asking, so the answer would only be an existence oracle.
        if (!(await can(request, 'team.templates.write', { anyTeam: true })).allowed) {
          return reply.status(403).send({ error: TEMPLATE_AUTHOR_REFUSAL });
        }
      }

      const issues = await checkSpec(fastify, user, scopeTeamId, spec);
      // The name and version outcomes of a save. The scope was authorised above (a template the
      // caller writes, or a team they author for), and a global scope has no name lookup at all,
      // so only names the caller could save over are ever read.
      issues.push(
        ...(await checkTemplateSave(fastify.prisma, {
          baseVersion,
          name,
          teamId: scopeTeamId,
          templateId,
        }))
      );
      if (
        !templateId &&
        !scopeTeamId &&
        !(await can(request, 'team.templates.write')).allowed &&
        !issues.some((i) => i.source === 'schema')
      ) {
        issues.push({
          code: 'FORBIDDEN',
          message: 'Only admins may create global templates',
          severity: 'error',
          source: 'authoring',
        });
      }
      return {
        data: { issues, ok: issues.every((i) => i.severity !== 'error') },
      };
    }
  );

  // ── The approval rule each policy-gated write of a template resolves to, for a launching team ──
  // The launch form's review summary reads this so it says what the run will do, not only that the
  // template contains an approval node. Same gate as the launch (`launchableTemplateWhere`); the
  // resolution is the worker's own (`resolveAutonomyPolicy`), template team first, then the launching
  // team, so a platform-wide template follows the team the caller launches for.
  app.get(
    '/:id/approval-rules',
    {
      onRequest: requireAuth(),
      schema: { params: TemplateIdParam, querystring: ApprovalRulesQuery },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const tpl = await fastify.prisma.workflowTemplate.findFirst({
        select: { activeVersion: true, id: true, teamId: true },
        where: launchableTemplateWhere(user, request.params.id),
      });
      if (!tpl) {
        return sendTemplateNotLaunchable(reply);
      }
      const requestedTeamId = request.query.teamId ?? null;
      // A team's policy is shown to its members, and to whoever launches on a repository it owns.
      if (requestedTeamId && !isPlatformAdmin(userActor(user))) {
        const reachable = await fastify.prisma.team.findFirst({
          select: { id: true },
          where: {
            id: requestedTeamId,
            OR: [memberTeams(user), { repositories: { some: memberOrSharedTeams(user) } }],
          },
        });
        if (!reachable) {
          return sendError(reply, 404, 'TEAM_NOT_FOUND', 'Team not found');
        }
      }
      const version = tpl.activeVersion
        ? await fastify.prisma.workflowTemplateVersion.findUnique({
            select: { spec: true },
            where: { templateId_version: { templateId: tpl.id, version: tpl.activeVersion } },
          })
        : null;
      let riskClasses: string[] = [];
      if (version) {
        try {
          riskClasses = [
            ...new Set(
              policyGatedApprovals(parseWorkflowSpec(version.spec)).map((g) => g.riskClass)
            ),
          ];
        } catch {
          // A spec that no longer parses has no gates to show; the launch itself refuses it.
        }
      }
      // The worker's order: the template's own team, else the team the run is attributed to.
      const teamId = tpl.teamId ?? requestedTeamId;
      const rules = await Promise.all(
        riskClasses.map(async (riskClass) => {
          const policy = await resolveAutonomyPolicy(tpl.id, teamId, riskClass);
          const effective = effectiveAutonomyRule(policy.rules, riskClass);
          return {
            action: effective.decision,
            ...(effective.decision === 'require_approval'
              ? { approverCount: effective.approverCount }
              : {}),
            policyName: policy.name === PLATFORM_FALLBACK_POLICY_NAME ? null : policy.name,
            riskClass,
          };
        })
      );
      return { data: { rules, teamId, templateId: tpl.id } };
    }
  );

  // ── Get template detail (with versions list + active spec) ──
  app.get(
    '/:id',
    {
      onRequest: requireAuth(),
      schema: { params: TemplateIdParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const tpl = await fastify.prisma.workflowTemplate.findFirst({
        include: {
          ...TEMPLATE_INCLUDE,
          versions: {
            orderBy: { version: 'desc' },
            select: {
              createdAt: true,
              createdBy: true,
              generatedBy: true,
              id: true,
              reviewedAt: true,
              reviewedBy: true,
              version: true,
            },
          },
        },
        where: { id: request.params.id, ...teamMembershipFilter(user) },
      });
      if (!tpl) {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      const lastRuns = await loadLastRuns(
        fastify,
        [tpl.id],
        buildWorkflowRunVisibilityFilter(user, request.repoAccessGate)
      );
      const base = projectTemplate(tpl, lastRuns.get(tpl.id));
      const activeVersionRow = tpl.activeVersion
        ? await fastify.prisma.workflowTemplateVersion.findUnique({
            where: { templateId_version: { templateId: tpl.id, version: tpl.activeVersion } },
          })
        : null;
      // Whether policy forces signing for this template's team or organization — the dashboard
      // shows it beside the template's own switch.
      const signaturePolicy = await signatureRequiredByPolicy({
        orgId: tpl.team?.orgId ?? null,
        teamId: tpl.teamId,
      });
      return {
        data: {
          ...base,
          activeVersionSpec: activeVersionRow
            ? {
                createdAt: activeVersionRow.createdAt,
                createdBy: activeVersionRow.createdBy,
                generatedBy: activeVersionRow.generatedBy,
                id: activeVersionRow.id,
                reviewedAt: activeVersionRow.reviewedAt,
                reviewedBy: activeVersionRow.reviewedBy,
                spec: activeVersionRow.spec,
                version: activeVersionRow.version,
              }
            : null,
          versions: tpl.versions,
          webhookSignatureRequiredByPolicy: signaturePolicy,
        },
      };
    }
  );

  // ── Patch metadata (rename, description, default flag, status) ──
  app.patch(
    '/:id',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.write'] }),
      schema: { body: UpdateTemplateBody, params: TemplateIdParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      if (request.body.name !== undefined && isReservedTemplateName(request.body.name)) {
        return sendError(reply, 400, 'RESERVED_TEMPLATE_NAME', RESERVED_TEMPLATE_NAME_MESSAGE);
      }
      const existing = await fastify.prisma.workflowTemplate.findFirst({
        where: { id: request.params.id, ...(await writeFilter(request)) },
      });
      if (!existing) {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }

      // Experiment-config validation. Done at PATCH time (vs. a CHECK constraint)
      // because the rule depends on a sibling row (the version must exist for
      // this template) which Postgres can't express cheaply.
      const expVersion = request.body.experimentVersion;
      const expSplit = request.body.experimentSplit;
      // Audit rows the shell-authoring checks below found missing, written with the update,
      // keyed by version so a version that is both the arm and the active one is recorded once.
      const servingRecords = new Map<
        string,
        (tx: Pick<FastifyInstance['prisma'], 'workflowShellAudit' | 'team'>) => Promise<void>
      >();
      if (expVersion !== undefined && expVersion !== null) {
        const v = await fastify.prisma.workflowTemplateVersion.findUnique({
          where: { templateId_version: { templateId: existing.id, version: expVersion } },
        });
        if (!v) {
          return sendError(
            reply,
            400,
            'EXPERIMENT_VERSION_NOT_FOUND',
            `Version ${expVersion} does not exist on this template`
          );
        }
        // An experiment arm serves real runs exactly like the active version,
        // so it carries the same review requirement `/promote` enforces.
        if (v.generatedBy && !v.reviewedAt) {
          return sendError(
            reply,
            409,
            'REVIEW_REQUIRED',
            'This AI-generated version must be reviewed and approved before it can serve experiment traffic.'
          );
        }
        const serving = await authorizeServingVersion(fastify, user, existing.teamId, v);
        if (!serving.ok) {
          return reply.status(serving.statusCode).send(serving.body);
        }
        servingRecords.set(v.id, serving.record);
      }
      // Setting a template ACTIVE (restoring an archived one, say) serves real runs from
      // its active version, so it carries the same preconditions `/promote` enforces.
      if (request.body.status === 'ACTIVE' && existing.status !== 'ACTIVE') {
        if (existing.activeVersion === null) {
          return sendError(
            reply,
            409,
            'NO_ACTIVE_VERSION',
            'This template has no active version — promote a version first'
          );
        }
        const activeRow = await fastify.prisma.workflowTemplateVersion.findUnique({
          where: {
            templateId_version: { templateId: existing.id, version: existing.activeVersion },
          },
        });
        if (activeRow?.generatedBy && !activeRow.reviewedAt) {
          return sendError(
            reply,
            409,
            'REVIEW_REQUIRED',
            'This AI-generated version must be reviewed and approved before the template can be activated.'
          );
        }
        if (activeRow) {
          const errs = specErrorsOf(activeRow.spec);
          if (errs.length > 0) {
            return sendSpecHasErrors(reply, errs, 'be activated');
          }
          const serving = await authorizeServingVersion(fastify, user, existing.teamId, activeRow);
          if (!serving.ok) {
            return reply.status(serving.statusCode).send(serving.body);
          }
          servingRecords.set(activeRow.id, serving.record);
        }
      }
      // Enabling traffic split without a destination version is meaningless and
      // would silently no-op in the resolver — reject it up front.
      const nextExpVersion = expVersion !== undefined ? expVersion : existing.experimentVersion;
      const nextExpSplit = expSplit !== undefined ? expSplit : existing.experimentSplit;
      if (nextExpSplit !== null && nextExpSplit > 0 && nextExpVersion === null) {
        return sendError(
          reply,
          400,
          'EXPERIMENT_VERSION_REQUIRED',
          'experimentSplit > 0 requires experimentVersion to be set'
        );
      }
      if (
        nextExpSplit !== null &&
        nextExpSplit > 0 &&
        nextExpVersion !== null &&
        (expVersion !== undefined || expSplit !== undefined)
      ) {
        const armRow = await fastify.prisma.workflowTemplateVersion.findUnique({
          where: { templateId_version: { templateId: existing.id, version: nextExpVersion } },
        });
        const errs = armRow ? specErrorsOf(armRow.spec) : [];
        if (errs.length > 0) {
          return sendSpecHasErrors(reply, errs, 'be used in an experiment');
        }
      }

      const { inputSchema: rawInputSchema, ...restBody } = request.body;
      const updateData: Prisma.WorkflowTemplateUpdateInput = {
        ...restBody,
        ...(rawInputSchema !== undefined && {
          inputSchema:
            rawInputSchema != null
              ? (rawInputSchema as unknown as Prisma.InputJsonValue)
              : Prisma.DbNull,
        }),
      };

      // Toggling isDefault has team-wide side effects: ensure exactly one
      // default per (teamId, isDefault=true). Clearing siblings and applying
      // this update run in one transaction so a concurrent read can never
      // observe a moment with zero (or more than one) default template for
      // the team.
      let updated: TemplateWithIncludes;
      try {
        updated = await fastify.prisma.$transaction(async (tx) => {
          for (const record of servingRecords.values()) {
            await record(tx);
          }
          if (request.body.isDefault === true) {
            await tx.workflowTemplate.updateMany({
              data: { isDefault: false },
              where: { id: { not: existing.id }, teamId: existing.teamId },
            });
          }
          return tx.workflowTemplate.update({
            data: updateData,
            include: TEMPLATE_INCLUDE,
            where: { id: existing.id },
          });
        });
      } catch (err) {
        // The (team_id, name) unique index: a rename onto a name the team already uses.
        if (request.body.name !== undefined && isUniqueConstraintError(err)) {
          return sendError(reply, 409, 'NAME_CONFLICT', TEMPLATE_NAME_CONFLICT_MESSAGE);
        }
        throw err;
      }
      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor: user,
        after: templateAuditFields(updated),
        before: templateAuditFields(existing),
        entityId: existing.id,
        entityType: 'WorkflowTemplate',
      });
      const lastRuns = await loadLastRuns(
        fastify,
        [updated.id],
        buildWorkflowRunVisibilityFilter(user, request.repoAccessGate)
      );
      return { data: projectTemplate(updated, lastRuns.get(updated.id)) };
    }
  );

  // ── Explain a template in plain language ──
  // POST /:id/explain — runs the workflowExplainer agent over the active
  // version's spec and returns a Markdown explanation. Read-level (any signed-in person):
  // it touches no state, just describes an already-visible template.
  app.post(
    '/:id/explain',
    {
      onRequest: requireAuth(),
      schema: { params: TemplateIdParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const tpl = await fastify.prisma.workflowTemplate.findFirst({
        select: { activeVersion: true, id: true, teamId: true },
        where: { id: request.params.id, ...teamMembershipFilter(user) },
      });
      if (!tpl) {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      if (!tpl.activeVersion) {
        return sendError(
          reply,
          400,
          'NO_ACTIVE_VERSION',
          'Template has no active version to explain'
        );
      }
      const version = await fastify.prisma.workflowTemplateVersion.findUnique({
        where: { templateId_version: { templateId: tpl.id, version: tpl.activeVersion } },
      });
      if (!version) {
        return sendError(reply, 404, 'VERSION_NOT_FOUND', 'Active version not found');
      }
      // Migrate an older stored spec to the current schema first (the codemod
      // path the interpreter runs at workflow start), then parse — so a viewable,
      // runnable template can always be explained rather than 400-ing here.
      let parsedSpec: WorkflowSpec;
      try {
        parsedSpec = parseWorkflowSpec(migrateSpec(version.spec, SPEC_SCHEMA_VERSION));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'invalid spec';
        return sendError(reply, 400, 'INVALID_SPEC', message);
      }

      try {
        const wfId = `wfexplain-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const { explanation } = await fastify.temporal.explainWorkflowSpec(wfId, {
          spec: parsedSpec,
          teamId: tpl.teamId,
        });
        return { data: { explanation } };
      } catch (err) {
        request.log.error({ err }, 'workflow explanation failed');
        return sendError(
          reply,
          503,
          'EXPLAIN_UNAVAILABLE',
          'Could not generate an explanation right now. Please try again shortly.'
        );
      }
    }
  );

  // ── Refine a template conversationally ──
  // POST /:id/refine { prompt } — seed the workflowAuthor agent with the
  // template's LATEST version spec + a plain-language change, then save the
  // refined result as a NEW version (DRAFT-friendly: history is preserved and a
  // human still activates). This is the inverse-of-generate iteration loop that
  // backs the web chat panel and the Slack thread. Write-level (team LEAD through
  // `templateWriteFilter`), same shell gating as POST /:id/versions.
  const RefineTemplateBody = z.object({
    prompt: z.string().min(1).max(8000),
  });
  app.post(
    '/:id/refine',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.write'] }),
      schema: { body: RefineTemplateBody, params: TemplateIdParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const tpl = await fastify.prisma.workflowTemplate.findFirst({
        select: { id: true, name: true, teamId: true },
        where: { id: request.params.id, ...(await writeFilter(request)) },
      });
      if (!tpl) {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      // Refine the most recent version (the current draft state), not the
      // promoted one — that's what the user is iterating on.
      const latest = await fastify.prisma.workflowTemplateVersion.findFirst({
        orderBy: { version: 'desc' },
        where: { templateId: tpl.id },
      });
      if (!latest) {
        return sendError(reply, 400, 'NO_VERSION', 'Template has no version to refine');
      }
      let baseSpec: WorkflowSpec;
      try {
        baseSpec = parseWorkflowSpec(migrateSpec(latest.spec, SPEC_SCHEMA_VERSION));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'invalid spec';
        return sendError(reply, 400, 'INVALID_SPEC', message);
      }

      // `allowShell` is a hint to the author agent (the real gate is
      // assertShellAuthoringAllowed at persist). Mirror the version-create
      // stance: any LEAD member may refine, but only admins / team-admins may
      // (re)introduce shell nodes.
      const allowShell = (
        await can(
          request,
          'team.templates.shell.author',
          tpl.teamId ? { teamId: tpl.teamId } : undefined
        )
      ).allowed;

      let generated: { spec: WorkflowSpec; summary: string; attempts: number };
      try {
        const wfId = `wfrefine-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
        generated = await fastify.temporal.generateWorkflowSpec(wfId, {
          allowShell,
          baseSpec,
          prompt: request.body.prompt,
          teamId: tpl.teamId,
        });
      } catch (err) {
        request.log.error({ err }, 'workflow refinement failed');
        if (isAuthorGenerationFailure(err)) {
          return sendError(
            reply,
            422,
            'REFINE_FAILED',
            'The author agent could not apply that change. Try rephrasing the request with more detail.'
          );
        }
        return sendError(
          reply,
          503,
          'REFINE_UNAVAILABLE',
          'Workflow refinement is temporarily unavailable. Please try again shortly.'
        );
      }

      let parsed: unknown;
      try {
        parsed = parseSpecOrThrow(generated.spec);
      } catch (err) {
        const e = err as Error & { statusCode?: number };
        return sendError(reply, e.statusCode ?? 400, 'INVALID_SPEC', e.message);
      }
      const parsedSpec = parsed as WorkflowSpec;
      // Keep the spec name pinned to the template so a refinement can't silently
      // rename (or collide) the template it belongs to.
      parsedSpec.name = tpl.name;

      const { authoredNodes, shellNodes } = collectAuthoredCode(parsedSpec);
      const [rbac, imgGate] = await Promise.all([
        assertShellAuthoringAllowed(fastify, user, tpl.teamId, authoredNodes),
        assertShellImagesAllowed(fastify, tpl.teamId, shellNodes),
      ]);
      if (rbac) {
        return reply.status(rbac.statusCode).send(rbac.body);
      }
      if (!imgGate.ok) {
        return reply.status(imgGate.statusCode).send(imgGate.body);
      }

      const created = await createTemplateVersion(fastify.prisma, {
        auditNodes: authoredNodes,
        authorUserId: user.sub,
        egressAllowlist: imgGate.egressAllowlist,
        generatedBy: 'workflow_author',
        specJson: parsedSpec as object,
        teamId: tpl.teamId,
        templateId: tpl.id,
      });
      if (!created) {
        return sendError(
          reply,
          409,
          'VERSION_CONFLICT',
          'Concurrent version writes — please retry'
        );
      }
      const warnings = [
        ...(await advisoryWarnings(
          'workflow spec references',
          () => validateSpecRefs(fastify.prisma, parsedSpec, tpl.teamId),
          []
        )),
        ...specValidationWarnings(parsedSpec),
      ];
      return reply.status(201).send({
        attempts: generated.attempts,
        data: {
          createdAt: created.createdAt,
          createdBy: created.createdBy,
          generatedBy: created.generatedBy,
          id: created.id,
          reviewedAt: created.reviewedAt,
          reviewedBy: created.reviewedBy,
          spec: created.spec,
          version: created.version,
        },
        spec: parsedSpec,
        summary: generated.summary,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    }
  );

  // ── Get a specific version's spec ──
  app.get(
    '/:id/versions/:version',
    {
      onRequest: requireAuth(),
      schema: { params: VersionParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const tpl = await fastify.prisma.workflowTemplate.findFirst({
        select: { id: true },
        where: { id: request.params.id, ...teamMembershipFilter(user) },
      });
      if (!tpl) {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      const version = await fastify.prisma.workflowTemplateVersion.findUnique({
        where: {
          templateId_version: { templateId: tpl.id, version: request.params.version },
        },
      });
      if (!version) {
        return sendError(reply, 404, 'VERSION_NOT_FOUND', 'Version not found');
      }
      return {
        data: {
          createdAt: version.createdAt,
          createdBy: version.createdBy,
          generatedBy: version.generatedBy,
          id: version.id,
          reviewedAt: version.reviewedAt,
          reviewedBy: version.reviewedBy,
          spec: version.spec,
          version: version.version,
        },
      };
    }
  );

  // ── Review a generated version before it can be promoted ──
  // POST /:id/versions/:version/review
  // Marks a version as human-reviewed. Required for AI-generated versions
  // (generatedBy is set) before POST /:id/promote will accept them.
  app.post(
    '/:id/versions/:version/review',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.review'] }),
      schema: { params: VersionParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const tpl = await fastify.prisma.workflowTemplate.findFirst({
        select: { id: true, teamId: true },
        where: { id: request.params.id, ...(await writeFilter(request)) },
      });
      if (!tpl) {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      // The filter above scopes the lookup by `team.templates.write`; the capability this route
      // declares is the review one, so ask it here (recorded for the backstop).
      if (
        !(
          await can(
            request,
            'team.templates.review',
            tpl.teamId ? { teamId: tpl.teamId } : undefined
          )
        ).allowed
      ) {
        return reply.status(403).send({ error: TEMPLATE_REVIEW_REFUSAL });
      }
      const target = await fastify.prisma.workflowTemplateVersion.findUnique({
        select: { createdBy: true, generatedBy: true, id: true, spec: true },
        where: { templateId_version: { templateId: tpl.id, version: request.params.version } },
      });
      if (!target) {
        return sendError(reply, 404, 'VERSION_NOT_FOUND', 'Version not found');
      }
      // Review is a second pair of eyes on what the author agent produced for
      // someone. The person who asked for the generation approving it is no
      // review at all, so it takes someone else — or a platform admin.
      if (
        target.generatedBy &&
        !notAuthor(user.sub, target.createdBy) &&
        !isPlatformAdmin(userActor(user))
      ) {
        return sendError(
          reply,
          403,
          'SELF_REVIEW_FORBIDDEN',
          'A generated version must be reviewed by someone other than the person who generated it.'
        );
      }
      // Approving a version vouches for the code it runs, so code with no audit row takes
      // the shell authoring role here, as it would have at save.
      const serving = await authorizeServingVersion(fastify, user, tpl.teamId, target);
      if (!serving.ok) {
        return reply.status(serving.statusCode).send(serving.body);
      }
      const version = await fastify.prisma.$transaction(async (tx) => {
        await serving.record(tx);
        return tx.workflowTemplateVersion.update({
          data: { reviewedAt: new Date(), reviewedBy: user.sub },
          where: {
            templateId_version: { templateId: tpl.id, version: request.params.version },
          },
        });
      });
      return {
        data: {
          createdAt: version.createdAt,
          createdBy: version.createdBy,
          generatedBy: version.generatedBy,
          id: version.id,
          reviewedAt: version.reviewedAt,
          reviewedBy: version.reviewedBy,
          spec: version.spec,
          version: version.version,
        },
      };
    }
  );

  // ── Create a new version ──
  app.post(
    '/:id/versions',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.write'] }),
      schema: { body: CreateVersionBody, params: TemplateIdParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const tpl = await fastify.prisma.workflowTemplate.findFirst({
        where: { id: request.params.id, ...(await writeFilter(request)) },
      });
      if (!tpl) {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }

      let parsed: unknown;
      try {
        parsed = parseSpecOrThrow(request.body.spec);
      } catch (err) {
        const e = err as Error & { statusCode?: number };
        return sendError(reply, e.statusCode ?? 400, 'INVALID_SPEC', e.message);
      }

      const parsedSpec = parsed as WorkflowSpec;
      const { authoredNodes, shellNodes } = collectAuthoredCode(parsedSpec);
      const [rbac, imgGate] = await Promise.all([
        assertShellAuthoringAllowed(fastify, user, tpl.teamId, authoredNodes),
        assertShellImagesAllowed(fastify, tpl.teamId, shellNodes),
      ]);
      if (rbac) {
        return reply.status(rbac.statusCode).send(rbac.body);
      }
      if (!imgGate.ok) {
        return reply.status(imgGate.statusCode).send(imgGate.body);
      }
      const { egressAllowlist } = imgGate;

      const created = await createTemplateVersion(fastify.prisma, {
        auditNodes: authoredNodes,
        authorUserId: user.sub,
        egressAllowlist,
        specJson: parsed as object,
        teamId: tpl.teamId,
        templateId: tpl.id,
      });
      if (!created) {
        return sendError(
          reply,
          409,
          'VERSION_CONFLICT',
          'Concurrent version writes — please retry'
        );
      }
      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor: user,
        after: { newVersion: created.version },
        before: { newVersion: null },
        entityId: tpl.id,
        entityType: 'WorkflowTemplate',
      });
      const warnings = [
        ...(await advisoryWarnings(
          'workflow spec references',
          () => validateSpecRefs(fastify.prisma, parsed as WorkflowSpec, tpl.teamId),
          []
        )),
        ...specValidationWarnings(parsed as WorkflowSpec),
      ];
      return reply.status(201).send({
        data: {
          createdAt: created.createdAt,
          createdBy: created.createdBy,
          generatedBy: created.generatedBy,
          id: created.id,
          reviewedAt: created.reviewedAt,
          reviewedBy: created.reviewedBy,
          spec: created.spec,
          version: created.version,
        },
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    }
  );

  // ── Promote a version to active ──
  app.post(
    '/:id/promote',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.write'] }),
      schema: { body: PromoteBody, params: TemplateIdParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const tpl = await fastify.prisma.workflowTemplate.findFirst({
        where: { id: request.params.id, ...(await writeFilter(request)) },
      });
      if (!tpl) {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      const version = await fastify.prisma.workflowTemplateVersion.findUnique({
        where: {
          templateId_version: { templateId: tpl.id, version: request.body.version },
        },
      });
      if (!version) {
        return sendError(reply, 404, 'VERSION_NOT_FOUND', 'Version not found');
      }
      if (version.generatedBy && !version.reviewedAt) {
        return sendError(
          reply,
          409,
          'REVIEW_REQUIRED',
          'This AI-generated version must be reviewed and approved before it can be promoted to active.'
        );
      }
      const promoteErrors = specErrorsOf(version.spec);
      if (promoteErrors.length > 0) {
        return sendSpecHasErrors(reply, promoteErrors, 'be promoted');
      }
      const serving = await authorizeServingVersion(fastify, user, tpl.teamId, version);
      if (!serving.ok) {
        return reply.status(serving.statusCode).send(serving.body);
      }
      const updated = await fastify.prisma.$transaction(async (tx) => {
        await serving.record(tx);
        return tx.workflowTemplate.update({
          data: { activeVersion: request.body.version, status: 'ACTIVE' },
          include: TEMPLATE_INCLUDE,
          where: { id: tpl.id },
        });
      });
      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor: user,
        after: templateAuditFields(updated),
        before: templateAuditFields(tpl),
        entityId: tpl.id,
        entityType: 'WorkflowTemplate',
      });
      const lastRuns = await loadLastRuns(
        fastify,
        [updated.id],
        buildWorkflowRunVisibilityFilter(user, request.repoAccessGate)
      );
      return { data: projectTemplate(updated, lastRuns.get(updated.id)) };
    }
  );

  // ── Run a template (generic trigger) ──
  // POST /:id/runs
  // Creates a RunInput + starts a Temporal workflow for any template with an
  // active version. The request body is the generic payload validated against
  // the template's declared inputSchema (if any). Non-SWE templates that don't
  // need a connectionId may omit it; externalTicketId is auto-generated.
  const RunTemplateBody = z
    .object({
      /** Launch a request that is unchanged since a not-actionable stop (docs/agents.md §3.8). */
      acknowledgeUnchanged: z.boolean().optional(),
      /** Where to report the run's outcome (docs/run-callbacks.md). */
      callback: CallbackRequestSchema.optional(),
      /** Network egress for this run's containers; can only be stricter than the configured policy. */
      egressPolicy: egressPolicySchema.optional(),
      knowledgeBases: KnowledgeBaseOverridesSchema.optional(),
      label: z.string().max(200).optional(),
      payload: z.record(z.string(), z.unknown()).optional().default({}),
    })
    .strict();

  /**
   * The keys of the template's input schema, for the "did you mean `payload.x`?" suggestion on an
   * unknown top-level field. Read under the launcher's own visibility filter, so a template the
   * caller cannot launch yields no hint.
   */
  const payloadKeysFor = async (request: FastifyRequest) => {
    const id = (request.params as { id?: unknown }).id;
    if (typeof id !== 'string' || !z.string().uuid().safeParse(id).success) {
      return null;
    }
    const caller = requireCaller(request);
    const tpl = await fastify.prisma.workflowTemplate.findFirst({
      select: { inputSchema: true },
      where:
        caller.kind === 'service'
          ? serviceLaunchableTemplateWhere(caller.principal, id)
          : launchableTemplateWhere(caller.user, id),
    });
    return tpl && isInputSchema(tpl.inputSchema)
      ? { keys: Object.keys(tpl.inputSchema.properties), prefix: 'payload' }
      : null;
  };

  app.post(
    '/:id/runs',
    {
      // Open to service principals: docs/service-principals.md. One handler for both kinds of
      // caller, so a principal goes through every check a person does, plus its own.
      config: { mcpScope: 'write', serviceScopes: ['runs:launch'] },
      onRequest: requireAuth(),
      onSend: mcpWriteAuditHook,
      preValidation: [
        mcpWriteBegin('start_template_run'),
        rejectUnknownFields(RunTemplateBody, { nestedKeys: payloadKeysFor }),
      ],
      schema: {
        body: RunTemplateBody,
        headers: IdempotencyHeaderSchema,
        params: TemplateIdParam,
      },
    },
    async (request, reply) => {
      const caller = requireCaller(request);
      const user = caller.kind === 'user' ? caller.user : null;
      const service = caller.kind === 'service' ? caller.principal : undefined;
      const idempotencyKey = request.headers['idempotency-key'];
      const mcpWrite = await assertMcpWriteAllowed(request, reply, {
        submit: {
          budgetTier:
            typeof request.body.payload.budget === 'string'
              ? request.body.payload.budget
              : 'STANDARD',
          idempotencyKey,
        },
        tool: 'start_template_run',
      });
      if (mcpWrite.refused) {
        return mcpWrite.refused;
      }
      if (request.mcpBridge) {
        const settings = await resolveSettings(['mcp.templateRunsEnabled']);
        if (!settings['mcp.templateRunsEnabled']) {
          return sendError(
            reply,
            403,
            'MCP_TEMPLATE_RUNS_DISABLED',
            'MCP template launches are disabled'
          );
        }
        if (request.body.callback !== undefined) {
          return sendError(
            reply,
            400,
            'MCP_CALLBACK_NOT_ALLOWED',
            'Callbacks are not accepted through MCP'
          );
        }
      }
      const tpl = await fastify.prisma.workflowTemplate.findFirst({
        select: {
          activeVersion: true,
          experimentSplit: true,
          experimentVersion: true,
          id: true,
          inputSchema: true,
          kind: true,
          name: true,
          team: {
            select: {
              id: true,
              // Filtered to the caller, so a refusal may name the team to a member only.
              memberships: {
                select: { userId: true },
                where: { userId: user?.sub ?? '00000000-0000-0000-0000-000000000000' },
              },
              monthlyBudgetUsdCents: true,
              name: true,
              organization: { select: { id: true, monthlyBudgetUsdCents: true } },
              orgId: true,
            },
          },
          teamId: true,
          workspaceProvider: true,
        },
        // A principal reaches only the templates on its allowlist, global or its team's.
        where:
          caller.kind === 'service'
            ? serviceLaunchableTemplateWhere(caller.principal, request.params.id)
            : launchableTemplateWhere(caller.user, request.params.id),
      });
      if (!tpl) {
        return sendTemplateNotLaunchable(reply);
      }
      if (tpl.kind === 'review') {
        return sendError(
          reply,
          409,
          'REVIEW_TEMPLATE_NEEDS_SOURCE',
          'Review templates must be launched for a finished source run'
        );
      }
      // The platform starts the Channel Assistant from Slack; a hand-launched run would
      // have no channel to answer in.
      if (isSystemManagedTemplate({ name: tpl.name, team: tpl.teamId ? {} : null })) {
        return sendError(
          reply,
          409,
          'SYSTEM_MANAGED_TEMPLATE',
          'The Channel Assistant is started by the platform from Slack and cannot be run by hand.'
        );
      }
      if (!tpl.activeVersion) {
        return sendError(
          reply,
          400,
          'NO_ACTIVE_VERSION',
          'Template has no active version — promote a version first'
        );
      }

      const shortTplId = tpl.id.replace(/-/g, '').slice(0, 8);
      const temporalWorkflowId = idempotencyKey
        ? workflowIdFromIdempotencyKey(
            'wf',
            request.mcpBridge || service
              ? `${shortTplId}-${idempotencyCallerScope(caller)}`
              : shortTplId,
            idempotencyKey
          )
        : `wf-${shortTplId}-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
      // The override is a launch-time choice, not part of the request: it is neither stored nor
      // compared with a replayed request.
      const { acknowledgeUnchanged, ...storable } = request.body;
      const requestPayload = JSON.stringify(withoutCallback(storable));
      const replay = async () => {
        if (!request.mcpBridge) {
          return null;
        }
        const previous = await fastify.prisma.activeWorkflow.findUnique({
          select: {
            workRequest: {
              select: { requestedById: true, requestPayload: true, templateId: true },
            },
            workRequestId: true,
          },
          where: { temporalWorkflowId },
        });
        if (
          !previous?.workRequest ||
          previous.workRequest.requestedById !== user?.sub ||
          previous.workRequest.templateId !== tpl.id
        ) {
          return null;
        }
        let storedInput: unknown;
        try {
          storedInput = JSON.parse(previous.workRequest.requestPayload);
        } catch {
          storedInput = null;
        }
        const prior = RunTemplateBody.omit({ callback: true }).safeParse(storedInput);
        if (!prior.success || !isDeepStrictEqual(prior.data, withoutCallback(storable))) {
          return {
            reply: sendError(
              reply,
              422,
              'IDEMPOTENCY_KEY_MISMATCH',
              'This key was used for different template-run inputs'
            ),
          };
        }
        return {
          reply: reply.send({
            data: { deduplicated: true, workRequestId: previous.workRequestId },
          }),
        };
      };
      const previous = await replay();
      if (previous) {
        return previous.reply;
      }

      const submittedPayload = request.body.payload ?? {};
      // The payload the run is launched with. It differs from what the caller submitted only when
      // the description is built from the ticket below; `requestPayload` above is the submitted
      // request and is never touched, so a replayed request still compares byte-identical.
      let payload: Record<string, unknown> = submittedPayload;

      // An empty `ticketId` is an unset field (a form submits one), not an invalid id.
      const ticketIdInput =
        typeof submittedPayload.ticketId === 'string' && submittedPayload.ticketId !== ''
          ? submittedPayload.ticketId
          : null;
      // No description but a valid ticket: the brief is built from the tracker after the
      // repository is authorized. A schema that requires a description sees a placeholder.
      const needsTicketBrief =
        declaresStringDescription(tpl.inputSchema) &&
        ticketIdInput !== null &&
        isValidTicketId(ticketIdInput) &&
        !(
          typeof submittedPayload.description === 'string' &&
          submittedPayload.description.trim() !== ''
        );

      if (
        !inputsSatisfySchema(
          reply,
          tpl.inputSchema,
          needsTicketBrief
            ? { ...submittedPayload, description: TICKET_BRIEF_PLACEHOLDER }
            : submittedPayload,
          // The brief is checked against the description rules once it is built.
          needsTicketBrief ? { deferField: 'description' } : undefined
        )
      ) {
        return;
      }

      // Extract well-known fields from the generic payload so they map onto the
      // RepoWorkRequest struct that Temporal expects. Non-SWE templates that omit
      // these fields get sensible defaults; the worker reads the full payload from
      // RunInput.payload for anything beyond the base fields.
      const connectionId = typeof payload.connectionId === 'string' ? payload.connectionId : null;
      let description =
        typeof payload.description === 'string' ? payload.description : (request.body.label ?? '');
      const workRequestId = crypto.randomUUID();
      const budgetTier: BudgetTier = BUDGET_TIERS.find((t) => t === payload.budget) ?? 'STANDARD';
      // Correlation key, not a ticket. A timestamp fallback used to make this
      // unique but useless — two runs a millisecond apart were indistinguishable
      // in the run list and nothing linked the key back to the run it named.
      // The work-request id is already unique and already the thing you would
      // look up.
      //
      // It also becomes the branch name (`<prefix>/<ticketId>`) and part of the
      // Temporal workflow id in the worker, so an explicit `ticketId` must be a
      // valid ticket id. The label (the task name) is free text and never a ticket id;
      // without a `ticketId` the work-request id stands in.
      if (ticketIdInput !== null && !isValidTicketId(ticketIdInput)) {
        return sendError(
          reply,
          400,
          'INVALID_TICKET_ID',
          'payload.ticketId may only contain letters, digits, ".", "_", "#", "/" and "-", and must be a valid git ref component'
        );
      }
      const externalTicketId = ticketIdInput ?? workRequestId;

      const split = tpl.experimentSplit ?? 0;
      const resolvedVersion =
        split > 0 && tpl.experimentVersion != null
          ? experimentBucket(externalTicketId, tpl.id) < split
            ? tpl.experimentVersion
            : tpl.activeVersion
          : tpl.activeVersion;

      // Validate the workspace provider / connection pairing when the template
      // declares one. A non-api_only provider needs a connection of the matching
      // type; api_only may omit it.
      const providerMeta =
        tpl.workspaceProvider && isWorkspaceProviderType(tpl.workspaceProvider)
          ? getWorkspaceProviderMetadata(tpl.workspaceProvider)
          : null;

      // Validate the connection and provider pairing, then resolve the org for
      // the budget gate. Authenticated callers are allowed any connection they
      // have team access to; public/webhook callers are scoped to the template's
      // team because there is no authenticated user.
      const connectionResult = await validateRunConnection(
        {
          connectionId,
          gate: request.repoAccessGate,
          inputSchema: isInputSchema(tpl.inputSchema) ? tpl.inputSchema : null,
          log: request.log,
          payload,
          prisma: fastify.prisma,
          providerMeta,
          ...(service ? { service } : {}),
          templateTeamId: tpl.teamId,
          user,
        },
        reply
      );
      if (!connectionResult.ok) {
        return;
      }
      // With a connection, `validateRunConnection` took the whole launch
      // decision against the connection's org, and the run is billed there.
      // Without one the run spends the org chosen here, which is both gated now
      // and stamped on the request (`billingOrgId`) so billing, the in-flight
      // figure and the mid-run cap count the run against that same org.
      let billingOrgId: string | null = null;
      // The team whose own cap the same decision applied, stamped beside the org (`billingTeamId`):
      // the last source of the run's attributed team, so its spend counts where it was gated.
      let billingTeamId: string | null = null;
      if (caller.kind === 'user') {
        // A person's connection-less run spends its template team's org.
        if (!connectionId && tpl.team?.organization) {
          billingOrgId = tpl.team.organization.id;
          billingTeamId = tpl.team.id;
          const authorization = await authorizeLaunch(fastify.prisma, caller.user, {
            gate: request.repoAccessGate,
            log: request.log,
            orgs: [tpl.team.organization],
            repos: [],
            // The run spends its template's team, the team it is attributed to.
            teams: [
              {
                id: tpl.team.id,
                isMember: tpl.team.memberships.length > 0,
                monthlyBudgetUsdCents: tpl.team.monthlyBudgetUsdCents,
                name: tpl.team.name,
              },
            ],
          });
          if (!authorization.ok) {
            return sendLaunchRefusal(reply, authorization.refusal);
          }
        }
      } else if (!connectionId) {
        // A principal's connection-less run is held to its own team's org cap as well as the
        // template team's, so a global template with no repository is never a run no cap
        // applies to. It is billed to its own team's org: a principal launches only global
        // templates and its own team's, so that is the template team's org whenever the
        // template has a team, and the one org a global template's run can be charged to.
        const principalTeam = await fastify.prisma.team.findUnique({
          select: {
            id: true,
            monthlyBudgetUsdCents: true,
            name: true,
            organization: { select: { id: true, monthlyBudgetUsdCents: true } },
          },
          where: { id: caller.principal.teamId },
        });
        billingOrgId = principalTeam?.organization?.id ?? null;
        billingTeamId = principalTeam?.id ?? null;
        const orgs = [tpl.team?.organization, principalTeam?.organization].filter(
          (o): o is { id: string; monthlyBudgetUsdCents: number | null } => !!o
        );
        // Attribution puts such a run on the principal's team before the template's, so the
        // principal's team is held to its cap, and the template's too (stricter, like the orgs).
        const teams = [principalTeam, tpl.team]
          .filter((t): t is NonNullable<typeof t> => !!t)
          .map((t) => ({
            id: t.id,
            isMember: false,
            monthlyBudgetUsdCents: t.monthlyBudgetUsdCents,
            name: t.name,
          }));
        const authorization = await authorizeServiceLaunch(fastify.prisma, caller.principal, {
          orgs,
          repos: [],
          teams,
        });
        if (!authorization.ok) {
          return sendLaunchRefusal(reply, authorization.refusal);
        }
      }

      // A launch may narrow the network egress policy for its run, never widen it. Resolved at the
      // tenant the worker pins the run at: the connection's team and org, and none for a
      // connection-less run (the template's own team does not count there).
      const wideningEgress = await refuseWideningEgressPolicy(reply, request.body.egressPolicy, {
        orgId: connectionResult.source?.orgId,
        teamId: connectionResult.source?.teamId,
        workflowTemplateId: tpl.id,
      });
      if (wideningEgress) {
        return reply;
      }

      // A run that is certain to fail is refused now rather than minutes later in the worker.
      // Only a run that clones its target (a git workspace on a `git_repo` connection) is judged.
      const preflight = await loadLaunchPreflight(fastify.prisma, {
        audience: preflightAudienceFor(request),
        launcherId: user?.sub ?? null,
        ...(await templateRunPreflightTarget(fastify.prisma, {
          connectionId,
          workspaceProvider: tpl.workspaceProvider,
        })),
      });
      if (refuseFailedPreflight(reply, preflight)) {
        return reply;
      }

      // An optional `baseBranch` in the payload: the branch the run's change is cut from
      // and its pull request targets (unset: the repository's default branch).
      const base = await launchBaseBranch(payload, reply);
      if (!base.ok) {
        return;
      }

      // Checked before anything is written; stored sealed beside the request, never in
      // `requestPayload` (the URL's query may carry the receiver's token).
      const callback = await resolveLaunchCallback(fastify.prisma, {
        callback: request.body.callback,
        ...callbackScopeForCaller(fastify.prisma, caller, tpl.id),
        workflowId: temporalWorkflowId,
      });
      if (!callback.ok) {
        return sendCallbackRefusal(reply, callback);
      }
      // A launch with no repository and no template team resolves the tracker project allowlist at
      // its launcher's contexts, computed ONCE here: stored on the run (`trackerScopeContexts`,
      // which the worker reads instead of re-deriving, so a launcher who later leaves a team
      // changes nothing mid-run) and used for the brief lookup below. A person's active teams
      // plus any organization they belong to through no listed team; a service principal's own
      // team. A lookup that fails refuses the launch: recording nothing would leave the worker to
      // resolve a service principal's run at GLOBAL, dropping its team's restriction.
      const recordTrackerContexts = !connectionId && !tpl.teamId;
      let trackerScopeContexts: TrackerLaunchTeam[] | null = null;
      if (recordTrackerContexts) {
        try {
          trackerScopeContexts = await loadLaunchTrackerContexts(
            fastify.prisma,
            caller.kind === 'user'
              ? { kind: 'user', userId: caller.user.sub }
              : { kind: 'service', teamId: caller.principal.teamId }
          );
        } catch (err) {
          request.log.warn({ err }, 'Launcher team lookup failed');
          return sendError(
            reply,
            503,
            'LAUNCH_SCOPE_UNAVAILABLE',
            'The launch could not be checked against the issue tracker allowlist; try again'
          );
        }
      }
      // Every refusal and authorization above has passed, so the tracker is read only for a launch
      // that will go ahead. After this the description is final: the unchanged-rerun check below
      // and the run itself see the brief.
      if (needsTicketBrief && ticketIdInput !== null) {
        const repo = connectionId
          ? await fastify.prisma.connection.findFirst({
              select: {
                githubApiUrl: true,
                githubUrl: true,
                organizationName: true,
                repoName: true,
                team: { select: { orgId: true } },
                teamId: true,
              },
              where: { id: connectionId, type: 'git_repo' },
            })
          : null;
        // A launch with no git repository reads the project-key allowlist at the template's team
        // and organization. A global template has none, so the contexts computed above apply (a
        // person's own active teams and organizations, or a service principal's own team): each
        // context's list overrides GLOBAL where it sets one, and none resolves at GLOBAL. The
        // worker reads the same recorded value.
        let launchTeam: TrackerLaunchTeam | TrackerLaunchTeam[] | null = null;
        if (tpl.teamId) {
          launchTeam = { orgId: tpl.team?.orgId ?? null, teamId: tpl.teamId };
        } else if (!repo && recordTrackerContexts) {
          launchTeam = trackerScopeContexts;
        } else if (!repo && caller.kind === 'user') {
          // A connection that names no git repository: nothing is recorded, and the worker
          // re-derives the launcher's teams, so the brief does too.
          try {
            const memberships = await fastify.prisma.teamMembership.findMany({
              select: { team: { select: { orgId: true } }, teamId: true },
              where: {
                team: { isActive: true, organization: { isActive: true } },
                userId: caller.user.sub,
              },
            });
            launchTeam = memberships.map((m) => ({ orgId: m.team.orgId, teamId: m.teamId }));
          } catch (err) {
            request.log.warn({ err }, 'Launcher team lookup failed');
            return sendError(
              reply,
              400,
              'DESCRIPTION_REQUIRED',
              'A description is required: the ticket could not be read from the issue tracker'
            );
          }
        }
        const resolved = await resolveLaunchBrief({
          connection: repo,
          launchTeam,
          log: request.log,
          ticketId: ticketIdInput,
        });
        if (!resolved.ok) {
          return sendError(
            reply,
            400,
            'DESCRIPTION_REQUIRED',
            'A description is required: the ticket could not be read from the issue tracker'
          );
        }
        const brief = resolved.description;
        const finalPayload = { ...submittedPayload, description: brief };
        if (
          isInputSchema(tpl.inputSchema) &&
          !validateInputPayload(tpl.inputSchema, finalPayload).ok
        ) {
          return sendError(
            reply,
            400,
            'DESCRIPTION_REQUIRED',
            "A description is required: the ticket-derived brief doesn't satisfy this workflow's description rules, so type a description"
          );
        }
        description = brief;
        payload = finalPayload;
      }
      // An identical request that stopped as not actionable would stop again. After the
      // key-derived id exists: a replayed key of such a run is the ordinary RUN_CONFLICT, not this.
      const replayedKey =
        user && idempotencyKey
          ? await fastify.prisma.activeWorkflow.findUnique({
              select: { id: true },
              where: { temporalWorkflowId },
            })
          : null;
      if (
        !replayedKey &&
        (await refuseUnchangedRerun(
          { gate: request.repoAccessGate, log: request.log, prisma: fastify.prisma, user },
          {
            description,
            payload,
            templateId: tpl.id,
            templateVersion: resolvedVersion,
          },
          reply,
          acknowledgeUnchanged
        ))
      ) {
        return;
      }

      // Advisory only, and only for text the caller typed: whatever string became `description`
      // (the payload's, or the label standing in for it) unless it is the ticket-derived brief.
      // After every refusal above, so a refused launch scans nothing; never affects the outcome.
      const typedDescription = !needsTicketBrief && description.trim() !== '' ? description : null;
      const descriptionScan =
        typedDescription !== null ? await scanLaunchDescription(typedDescription) : null;

      const kbSource =
        connectionResult.source ??
        (tpl.teamId && tpl.team?.orgId
          ? { orgId: tpl.team.orgId, teamId: tpl.teamId }
          : caller.kind === 'service' && billingOrgId
            ? { orgId: billingOrgId, teamId: caller.principal.teamId }
            : undefined);
      const knowledgeBaseOverrides = await validateKnowledgeBaseOverrides(
        fastify.prisma,
        reply,
        kbSource ? { ...kbSource, templateId: tpl.id } : undefined,
        request.body.knowledgeBases
      );
      if (knowledgeBaseOverrides === false) {
        return;
      }
      const launchedWithoutLabel = (request.body.label ?? '').trim() === '';
      const repoWorkRequest: RepoWorkRequest = {
        ...(knowledgeBaseOverrides ? { knowledgeBaseOverrides } : {}),
        budgetTier,
        connectionId,
        description,
        ...(request.body.egressPolicy ? { egressPolicy: request.body.egressPolicy } : {}),
        externalTicketId,
        // A service principal's run uses the platform credential.
        ...(user ? { launchedById: user.sub } : {}),
        payload,
        repoId: connectionId,
        requestPayload,
        workRequestId,
        workspaceProvider: tpl.workspaceProvider as WorkspaceProviderType | null,
        ...runProvenance({
          actor: user,
          serviceId: service?.servicePrincipalId,
          trigger: service ? 'service-token' : 'template-run',
        }),
      };

      // Ledger rows first, workflow second, rolled back if the start fails —
      // see `launchTrackedWorkflow`.
      const launch = await launchTrackedTemplateRun(
        fastify,
        {
          billingOrgId,
          billingTeamId,
          callback: callback.create,
          // A caller that gave no label gets the name the dashboard form would have given it. It
          // goes in `generatedTitle`, never the payload: `requestPayload` is the replay record, and
          // a label (a trigger reads it) still wins.
          generatedTitle: launchedWithoutLabel
            ? defaultTaskName(
                isInputSchema(tpl.inputSchema) ? tpl.inputSchema : null,
                submittedPayload
              )
            : null,
          request: repoWorkRequest,
          requestedByServiceId: service?.servicePrincipalId,
          source: connectionResult.source
            ? { knowledgeSourceRepo: connectionResult.source }
            : !connectionId && tpl.teamId && tpl.team?.orgId
              ? { knowledgeSourceTeam: { orgId: tpl.team.orgId, teamId: tpl.teamId } }
              : {},
          templateId: tpl.id,
          templateVersion: resolvedVersion,
          temporalWorkflowId,
          ...(trackerScopeContexts ? { trackerScopeContexts } : {}),
        },
        {
          ...(service
            ? {
                guard: servicePrincipalLaunchGuard(service.servicePrincipalId, {
                  ...(user ? { actorId: user.sub } : {}),
                  connectionId,
                  templateId: tpl.id,
                }),
              }
            : { guard: mcpWrite.launchGuard }),
          audit: {
            actor: user ?? null,
            ...(descriptionScan
              ? {
                  descriptionScan: {
                    incomplete: descriptionScan.incomplete,
                    matches: descriptionScan.matches,
                  },
                }
              : {}),
            ...(request.body.egressPolicy ? { egressPolicy: request.body.egressPolicy } : {}),
            source: service ? 'service-token' : 'template-run',
          },
          log: fastify.log,
          sourceAuthorization: user ? { actor: user } : {},
        }
      );
      if (!launch.ok) {
        const raced = await replay();
        if (raced) {
          return raced.reply;
        }
        if (launch.reason === 'GUARD_REFUSED') {
          if (request.mcpBridge) {
            return sendRunCapRefusal(reply);
          }
          return sendServiceLaunchRefusal(reply, launch.refusal);
        }
        return sendError(reply, 409, 'RUN_CONFLICT', 'A run with this workflow ID already exists');
      }

      const warnings = descriptionScan ? launchWarningsFor(descriptionScan) : [];
      return reply.status(201).send({
        data: {
          ...(callback.target ? { callback: { target: callback.target } } : {}),
          temporalWorkflowId,
          ...(warnings.length > 0 ? { warnings } : {}),
          workflowId: launch.activeWorkflowId,
          workRequestId,
        },
      });
    }
  );

  // ── Launch preflight ──
  // GET /:id/preflight?connectionId= — what the run launch would refuse (`PREFLIGHT_FAILED`) or
  // warn about for this template and target, so the launch form can say so before submit. The
  // same decision the launch takes; it starts and stores nothing. A template the caller cannot
  // launch, or a connection they cannot reach, answers 404 as one that does not exist.
  app.get(
    '/:id/preflight',
    {
      onRequest: requireAuth(),
      schema: {
        params: TemplateIdParam,
        querystring: z.object({ connectionId: z.string().uuid().optional() }),
      },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const tpl = await fastify.prisma.workflowTemplate.findFirst({
        select: { id: true, workspaceProvider: true },
        where: launchableTemplateWhere(user, request.params.id),
      });
      if (!tpl) {
        return sendTemplateNotLaunchable(reply);
      }
      const { connectionId } = request.query;
      if (connectionId) {
        const reach = isPlatformAdmin(userActor(user))
          ? null
          : reachableConnections(user, request.repoAccessGate);
        const reachable = await asPlatformAdmin(
          user,
          'an admin may launch on any repository',
          ['Connection'],
          () =>
            fastify.prisma.connection.findFirst({
              select: { id: true },
              where: { AND: [...(reach ? [reach] : []), { id: connectionId, isActive: true }] },
            })
        );
        if (!reachable) {
          return sendError(reply, 404, 'CONNECTION_NOT_FOUND', 'Connection not found or inactive');
        }
      }
      const result = await loadLaunchPreflight(fastify.prisma, {
        audience: preflightAudienceFor(request),
        launcherId: user.sub,
        ...(await templateRunPreflightTarget(fastify.prisma, {
          connectionId: connectionId ?? null,
          workspaceProvider: tpl.workspaceProvider,
        })),
      });
      return { data: result };
    }
  );

  // ── Paginated runs for a template ──
  app.get(
    '/:id/runs',
    {
      onRequest: requireAuth(),
      schema: { params: TemplateIdParam, querystring: RunListPaginationQuery },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const tpl = await fastify.prisma.workflowTemplate.findFirst({
        select: { id: true },
        where: { id: request.params.id, ...teamMembershipFilter(user) },
      });
      if (!tpl) {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      const { limit, offset } = request.query;
      const [rows, total] = await Promise.all([
        fastify.prisma.workflowRun.findMany({
          include: {
            ...RUN_INITIATOR_INCLUDE,
            workRequest: {
              select: { description: true, externalTicketId: true, id: true, title: true },
            },
          },
          orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
          skip: offset,
          take: limit,
          where: {
            templateId: tpl.id,
            ...buildWorkflowRunVisibilityFilter(user, request.repoAccessGate),
          },
        }),
        fastify.prisma.workflowRun.count({
          where: {
            templateId: tpl.id,
            ...buildWorkflowRunVisibilityFilter(user, request.repoAccessGate),
          },
        }),
      ]);
      return {
        data: rows.map((r) => projectRunSummary(r)),
        meta: { limit, offset, total },
      };
    }
  );

  // ── Webhook: generate a new token ──
  // POST /:id/webhook/regenerate — team LEAD of the owning team, generates a new random webhook token.
  app.post(
    '/:id/webhook/regenerate',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.write'] }),
      schema: { params: TemplateIdParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const existing = await fastify.prisma.workflowTemplate.findFirst({
        where: { id: request.params.id, ...(await writeFilter(request)) },
      });
      if (!existing) {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      const token = crypto.randomUUID();
      await fastify.prisma.workflowTemplate.update({
        data: { webhookToken: token },
        where: { id: existing.id },
      });
      // Only whether a webhook exists is recorded — never the token, which is a credential.
      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor: user,
        after: { webhookEnabled: true },
        before: { webhookEnabled: existing.webhookToken != null },
        entityId: existing.id,
        entityType: 'WorkflowTemplate',
      });
      return reply.status(200).send({ data: { webhookToken: token } });
    }
  );

  // ── Webhook: revoke token ──
  // DELETE /:id/webhook — team LEAD of the owning team, removes the webhook token.
  app.delete(
    '/:id/webhook',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.write'] }),
      schema: { params: TemplateIdParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const existing = await fastify.prisma.workflowTemplate.findFirst({
        where: { id: request.params.id, ...(await writeFilter(request)) },
      });
      if (!existing) {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      await fastify.prisma.workflowTemplate.update({
        data: { webhookToken: null },
        where: { id: existing.id },
      });
      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor: user,
        after: { webhookEnabled: false },
        before: { webhookEnabled: existing.webhookToken != null },
        entityId: existing.id,
        entityType: 'WorkflowTemplate',
      });
      return reply.status(204).send();
    }
  );

  // ── Webhook signing (docs/automations.md §5) ──
  // Same permission as the token routes: team LEAD of the owning team, through the write filter.
  // The audit log records whether a secret exists and the switch, never the secret.
  const loadWritableTemplate = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const existing = await fastify.prisma.workflowTemplate.findFirst({
      where: { id: request.params.id, ...(await writeFilter(request)) },
    });
    if (!existing) {
      await sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      return null;
    }
    return existing;
  };
  /**
   * Update one template's signing columns only if `condition` still holds, through the caller's
   * write filter, then re-read the row through the same filter. `gone` means the template no
   * longer exists or the caller may no longer edit it (404); `conflict` means it exists but the
   * condition no longer held (409); `ok` carries the row as written, which responses and the
   * audit log are built from. The guard cannot read the write filter's spread (an ADMIN's
   * is empty, and a global template has no team), so the calls are marked rather than filtered.
   */
  const updateSigningIf = async (
    request: FastifyRequest,
    id: string,
    data: Prisma.WorkflowTemplateUpdateManyMutationInput,
    condition: Prisma.WorkflowTemplateWhereInput
  ) =>
    runUnscoped(
      'one template by id, constrained by the caller’s write filter',
      ['WorkflowTemplate'],
      async () => {
        const writable = await writeFilter(request);
        const { count } = await fastify.prisma.workflowTemplate.updateMany({
          data,
          where: { AND: [{ id }, writable, condition] },
        });
        const row = await fastify.prisma.workflowTemplate.findFirst({
          where: { AND: [{ id }, writable] },
        });
        if (!row) {
          return { status: 'gone' as const };
        }
        return count === 0 ? { row, status: 'conflict' as const } : { row, status: 'ok' as const };
      }
    );
  const signingAudit = (state: WebhookSigningState) => ({
    webhookRequireSignature: state.requireSignature,
    webhookSigningPreviousActive: state.previousExpiresAt !== null,
    webhookSigningSecretConfigured: state.configured,
  });

  // POST /:id/webhook/signing-secret/rotate — a new signing secret, returned once. The one it
  // replaces stays valid for 24 hours, so a sender can move over without dropping calls.
  app.post(
    '/:id/webhook/signing-secret/rotate',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.write'] }),
      schema: { params: TemplateIdParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const existing = await loadWritableTemplate(request, reply);
      if (!existing) {
        return;
      }
      const now = new Date();
      const before = webhookSigningState(existing, now);
      const rotated = rotatedSigningColumns(existing, now);
      // Conditional on the secret read: two rotations racing would otherwise both hand out a
      // secret, and the one written first would be silently replaced.
      const write = await updateSigningIf(request, existing.id, rotated.data, {
        webhookSigningSecretNonce: existing.webhookSigningSecretNonce
          ? { equals: existing.webhookSigningSecretNonce }
          : null,
      });
      if (write.status === 'gone') {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      if (write.status === 'conflict') {
        return sendError(
          reply,
          409,
          'SIGNING_SECRET_CHANGED',
          'The signing secret changed while it was being rotated; try again'
        );
      }
      const after = webhookSigningState(write.row, now);
      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor: user,
        after: signingAudit(after),
        before: signingAudit(before),
        entityId: existing.id,
        entityType: 'WorkflowTemplate',
      });
      return reply.status(200).send({
        data: {
          signingSecret: rotated.secret,
          webhookSigning: after,
        },
      });
    }
  );

  // DELETE /:id/webhook/signing-secret — removes the current and the previous secret. Refused
  // while the template requires signatures, which would otherwise refuse every call.
  app.delete(
    '/:id/webhook/signing-secret',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.write'] }),
      schema: { params: TemplateIdParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const existing = await loadWritableTemplate(request, reply);
      if (!existing) {
        return;
      }
      if (existing.webhookRequireSignature) {
        return sendError(
          reply,
          409,
          'WEBHOOK_SIGNATURE_REQUIRED',
          'This webhook requires signed calls; turn that off before removing its signing secret'
        );
      }
      const now = new Date();
      // Conditional on the switch still being off: a concurrent PUT that turned it on must not
      // end with signatures required and no secret.
      const cleared = await updateSigningIf(request, existing.id, CLEARED_SIGNING_COLUMNS, {
        webhookRequireSignature: false,
      });
      if (cleared.status === 'gone') {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      if (cleared.status === 'conflict') {
        return sendError(
          reply,
          409,
          'WEBHOOK_SIGNATURE_REQUIRED',
          'This webhook requires signed calls; turn that off before removing its signing secret'
        );
      }
      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor: user,
        after: signingAudit(webhookSigningState(cleared.row, now)),
        before: signingAudit(webhookSigningState(existing, now)),
        entityId: existing.id,
        entityType: 'WorkflowTemplate',
      });
      return reply.status(204).send();
    }
  );

  // PUT /:id/webhook/require-signature — whether unsigned calls are refused. Turning it on needs
  // a signing secret first, so the switch cannot lock the webhook out by accident.
  app.put(
    '/:id/webhook/require-signature',
    {
      onRequest: requireAuth({ handlerChecked: ['team.templates.write'] }),
      schema: { body: RequireSignatureBody, params: TemplateIdParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const existing = await loadWritableTemplate(request, reply);
      if (!existing) {
        return;
      }
      const { required } = request.body;
      if (required && existing.webhookSigningSecretCiphertext == null) {
        return sendError(
          reply,
          409,
          'WEBHOOK_SIGNING_NOT_CONFIGURED',
          'Generate a signing secret before requiring signed calls'
        );
      }
      const now = new Date();
      // Turning it on is conditional on a secret still existing: a concurrent DELETE of the
      // secret must not leave signatures required with nothing to sign with.
      const changed = await updateSigningIf(
        request,
        existing.id,
        { webhookRequireSignature: required },
        required ? { webhookSigningSecretCiphertext: { not: null } } : {}
      );
      if (changed.status === 'gone') {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      if (changed.status === 'conflict') {
        return sendError(
          reply,
          409,
          'WEBHOOK_SIGNING_NOT_CONFIGURED',
          'Generate a signing secret before requiring signed calls'
        );
      }
      const updated = changed.row;
      if (existing.webhookRequireSignature !== required) {
        await writeAuditLog(fastify, {
          action: 'UPDATE',
          actor: user,
          after: signingAudit(webhookSigningState(updated, now)),
          before: signingAudit(webhookSigningState(existing, now)),
          entityId: existing.id,
          entityType: 'WorkflowTemplate',
        });
      }
      return { data: { webhookSigning: webhookSigningState(updated, now) } };
    }
  );

  // ── Spec diff between two versions ──
  // GET /:id/diff?a=<version>&b=<version>
  // Returns the structural diff between two versions of the same template,
  // so the editor can paint added/removed/changed nodes in the DAG.
  const DiffQuery = z.object({
    a: z.coerce.number().int().min(1),
    b: z.coerce.number().int().min(1),
  });
  app.get(
    '/:id/diff',
    {
      onRequest: requireAuth(),
      schema: { params: TemplateIdParam, querystring: DiffQuery },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const tpl = await fastify.prisma.workflowTemplate.findFirst({
        select: { id: true },
        where: { id: request.params.id, ...teamMembershipFilter(user) },
      });
      if (!tpl) {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      const [verA, verB] = await Promise.all([
        fastify.prisma.workflowTemplateVersion.findUnique({
          where: { templateId_version: { templateId: tpl.id, version: request.query.a } },
        }),
        fastify.prisma.workflowTemplateVersion.findUnique({
          where: { templateId_version: { templateId: tpl.id, version: request.query.b } },
        }),
      ]);
      if (!verA || !verB) {
        return sendError(reply, 404, 'VERSION_NOT_FOUND', 'One or both versions not found');
      }
      // `spec` is stored as parsed JSON; cast at the boundary. Both rows were
      // validated against WorkflowSpecSchema when they landed, so the cast is safe.
      const specA = verA.spec as unknown as WorkflowSpec;
      // SAFETY: this persisted version passed WorkflowSpecSchema validation when created.
      const specB = verB.spec as unknown as WorkflowSpec;
      const diff = diffSpecs(specA, specB);
      return {
        data: {
          a: { spec: specA, version: verA.version },
          b: { spec: specB, version: verB.version },
          diff,
        },
      };
    }
  );

  // ── Analytics for a template ──
  // GET /:id/analytics?window=<days>
  // Aggregates from workflow_runs + workflow_steps. Cost data is joined via
  // workRequest → activeWorkflow (cost accrues on the Temporal workflow, not
  // the per-run record).
  const AnalyticsQuery = z.object({
    window: z.coerce.number().int().min(1).max(365).default(30),
  });
  app.get(
    '/:id/analytics',
    {
      onRequest: requireAuth(),
      schema: { params: TemplateIdParam, querystring: AnalyticsQuery },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const tpl = await fastify.prisma.workflowTemplate.findFirst({
        select: { id: true },
        where: { id: request.params.id, ...teamMembershipFilter(user) },
      });
      if (!tpl) {
        return sendError(reply, 404, 'TEMPLATE_NOT_FOUND', 'Template not found');
      }
      // Whole UTC days, as the cross-template rollup and custom ranges are.
      const { end: windowEnd, start: windowStart } = resolveWindow({}, request.query.window);
      const scope = await resolveWorkflowRunAttributionScope(
        fastify.prisma,
        user,
        request.repoAccessGate
      );
      // Hard cap on rows pulled into memory. Templates with high run volume
      // would otherwise OOM the gateway on a 90d window. At the cap the rollup
      // becomes an approximation of the most recent N runs/steps in the window.
      const ANALYTICS_ROW_CAP = 10_000;

      const [runs, steps] = await Promise.all([
        fastify.prisma.workflowRun.findMany({
          orderBy: { startedAt: 'desc' },
          select: {
            costUsdAccrued: true,
            endedAt: true,
            estimatedHumanTimeSaved: true,
            hadHumanStep: true,
            hasError: true,
            id: true,
            outcomeType: true,
            startedAt: true,
            status: true,
            templateVersion: true,
            wasAutonomous: true,
            workflowId: true,
            // Kept for back-compat with rows that pre-date the phase-8
            // denormalization write (analytics.ts falls back to summing this
            // when costUsdAccrued is zero). Cheap because RUNNING runs are
            // bounded.
            workRequest: {
              select: {
                activeWorkflows: { select: { costUsdAccrued: true, temporalWorkflowId: true } },
              },
            },
          },
          take: ANALYTICS_ROW_CAP + 1,
          where: {
            startedAt: { gte: windowStart },
            templateId: tpl.id,
            // Visibility: same predicate used on /runs so a global template's
            // runs are not exposed through a different team's work request.
            ...workflowRunAttributionWhere(scope),
          },
        }),
        fastify.prisma.workflowStep.findMany({
          orderBy: { startedAt: 'desc' },
          select: { nodeId: true, status: true },
          take: ANALYTICS_ROW_CAP + 1,
          where: {
            run: {
              startedAt: { gte: windowStart },
              templateId: tpl.id,
              ...workflowRunAttributionWhere(scope),
            },
          },
        }),
      ]);

      const isTruncated = runs.length > ANALYTICS_ROW_CAP || steps.length > ANALYTICS_ROW_CAP;
      // Which node ids the versions in the window declare. Feeds the per-step
      // rollup so a fan-out branch's recorded ids (`fan[0]/impl`) fold back onto
      // the node the spec declares instead of splitting its failure rate. A
      // window can span several versions (A/B, or history), so the union is
      // taken; a spec that has gone missing simply leaves its ids to be stripped
      // structurally instead.
      const versions = [...new Set(runs.slice(0, ANALYTICS_ROW_CAP).map((r) => r.templateVersion))];
      const knownNodeIds = new Set<string>();
      if (versions.length > 0) {
        const versionRows = await fastify.prisma.workflowTemplateVersion.findMany({
          select: { spec: true },
          where: { templateId: tpl.id, version: { in: versions } },
        });
        for (const row of versionRows) {
          const nodes = (row.spec as { nodes?: Record<string, unknown> } | null)?.nodes;
          if (nodes && typeof nodes === 'object') {
            for (const id of Object.keys(nodes)) {
              knownNodeIds.add(id);
            }
          }
        }
      }
      const selectedRuns = runs.slice(0, ANALYTICS_ROW_CAP);
      const runIds = selectedRuns.map((run) => run.id);
      const pullRequests = runIds.length
        ? await fastify.prisma.pullRequest.findMany({
            select: {
              runId: true,
              status: true,
              templateVersion: true,
            },
            where: {
              runId: { in: runIds },
              templateVersion: { not: null },
            },
          })
        : [];
      const runPullRequests = pullRequests.flatMap((pr) =>
        pr.runId && pr.templateVersion !== null
          ? [{ runId: pr.runId, status: pr.status, templateVersion: pr.templateVersion }]
          : []
      );
      const nowMs = Date.now();
      const coveredDays = await coveredWorkflowRunRollupDays(
        fastify.prisma,
        windowStart.getTime(),
        windowEnd.getTime(),
        nowMs
      );
      const plan = planWindow(
        windowStart.getTime(),
        windowEnd.getTime(),
        coveredDays,
        workflowRunRollupHorizonMs(nowMs)
      );
      const [versionRollups, versionLiveRows] = await Promise.all([
        plan.rollupDays.length
          ? runUnscoped(
              'template per-version rollups are filtered by template and caller attribution',
              ['WorkflowRunDailyRollup'],
              () =>
                fastify.prisma.workflowRunDailyRollup.findMany({
                  where: {
                    AND: [
                      {
                        bucketVersion: WORKFLOW_RUN_ROLLUP_BUCKET_VERSION,
                        day: { in: plan.rollupDays },
                        templateId: tpl.id,
                      },
                      workflowRunRollupAttributionWhere(scope),
                    ],
                  },
                })
            )
          : Promise.resolve([]),
        plan.live.length
          ? runUnscoped(
              'template per-version live rows use the same attribution as rollups',
              ['WorkflowRun'],
              () =>
                fastify.prisma.workflowRun.findMany({
                  orderBy: { startedAt: 'desc' },
                  select: {
                    attributedOrgId: true,
                    attributedRepoId: true,
                    attributedTeamId: true,
                    connectionId: true,
                    costUsdAccrued: true,
                    endedAt: true,
                    estimatedHumanTimeSaved: true,
                    hadHumanStep: true,
                    id: true,
                    outcomeDomain: true,
                    outcomeType: true,
                    startedAt: true,
                    status: true,
                    templateId: true,
                    templateVersion: true,
                    wasAutonomous: true,
                    workflowId: true,
                    workRequest: {
                      select: {
                        activeWorkflows: {
                          select: {
                            costUsdAccrued: true,
                            repoId: true,
                            temporalWorkflowId: true,
                          },
                        },
                      },
                    },
                  },
                  take: ANALYTICS_ROW_CAP + 1,
                  where: {
                    AND: [
                      { templateId: tpl.id },
                      startedAtWhere(plan.live),
                      workflowRunAttributionWhere(scope),
                    ],
                  },
                })
            )
          : Promise.resolve([]),
      ]);
      const versionLiveTruncated = versionLiveRows.length > ANALYTICS_ROW_CAP;
      const versionLiveRuns = versionLiveRows.slice(0, ANALYTICS_ROW_CAP);
      const versionLivePrs = versionLiveRuns.length
        ? await runUnscoped(
            'template per-version live PRs are limited to caller-scoped runs',
            ['PullRequest'],
            () =>
              fastify.prisma.pullRequest.findMany({
                orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
                select: { ciStatus: true, mergedAt: true, runId: true, status: true },
                take: ANALYTICS_ROW_CAP + 1,
                where: { runId: { in: versionLiveRuns.map((run) => run.id) } },
              })
          )
        : [];
      const versionPrsTruncated = versionLivePrs.length > ANALYTICS_ROW_CAP;
      const liveVersionRollups = buildWorkflowRunDailyRollups({
        pullRequests: versionLivePrs.slice(0, ANALYTICS_ROW_CAP).flatMap((pr) =>
          pr.runId
            ? [
                {
                  ciStatus: pr.ciStatus,
                  mergedAt: pr.mergedAt,
                  runId: pr.runId,
                  status: pr.status,
                },
              ]
            : []
        ),
        runs: versionLiveRuns.map(workflowRunRollupInputFromRun),
        steps: [],
        traces: [],
      });
      const versionsWithRollups = new Set(
        versionRollups.flatMap((row) => (row.templateVersion === null ? [] : [row.templateVersion]))
      );
      const exactLiveDurationsByVersion = new Map<number, number[]>();
      for (const run of versionLiveRuns) {
        if (versionsWithRollups.has(run.templateVersion) || !run.endedAt) {
          continue;
        }
        const durations = exactLiveDurationsByVersion.get(run.templateVersion) ?? [];
        durations.push(Math.max(0, run.endedAt.getTime() - run.startedAt.getTime()));
        exactLiveDurationsByVersion.set(run.templateVersion, durations);
      }
      const versionMetrics = workflowTemplatePerVersionFromRollups(
        [...versionRollups, ...liveVersionRollups],
        exactLiveDurationsByVersion
      );
      const analytics = computeAnalytics(
        selectedRuns,
        steps.slice(0, ANALYTICS_ROW_CAP),
        request.query.window,
        knownNodeIds,
        runPullRequests
      );
      return {
        data: {
          ...analytics,
          isTruncated: isTruncated || versionLiveTruncated || versionPrsTruncated,
          liveDays: plan.live.reduce(
            (sum, live) => sum + (live.lt.getTime() - live.gte.getTime()) / 86_400_000,
            0
          ),
          perVersion: versionMetrics,
          perVersionCounts: versionMetrics.map(({ runs, version }) => ({ count: runs, version })),
          rollupDays: plan.rollupDays.length,
        },
      };
    }
  );
};
