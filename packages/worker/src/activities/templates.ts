import { randomUUID } from 'node:crypto';
import { Prisma } from '@auto-swe/shared';
import type { SettingResolveCtx } from '@auto-swe/shared/config';
import { snapshotPinnedSettings } from '@auto-swe/shared/config';
import { prisma } from '@auto-swe/shared/db';
import { AGENT_RUN_TEMPLATE_ORIGIN } from '@auto-swe/shared/lib/agentRun';
import {
  recordAutomationActivity,
  SCHEDULE_FIRE_SOURCE,
} from '@auto-swe/shared/lib/automationLedger';
import { billedOrgId, currentYearMonth } from '@auto-swe/shared/lib/billing';
import { CHANNEL_TASK_WORKFLOW_PREFIX } from '@auto-swe/shared/lib/channelTask';
import {
  ReviewRunPayloadSchema,
  resolveReviewOf,
  reviewWorkflowId,
} from '@auto-swe/shared/lib/codeReview';
import {
  type EgressPolicy,
  egressPolicySchema,
  narrowEgressPolicy,
} from '@auto-swe/shared/lib/egressPolicy';
import { isInputSchema, runAuthorizedConnectionIds } from '@auto-swe/shared/lib/inputSchema';
import type { TrackerWriteback } from '@auto-swe/shared/lib/integrations/ticketFailure';
import type { KnowledgeBaseOverrides } from '@auto-swe/shared/lib/knowledgeBaseResolution';
import { PLANNED_RUN_TEMPLATE_ORIGIN } from '@auto-swe/shared/lib/plannedRun';
import { loadReviewSource, reviewRunId } from '@auto-swe/shared/lib/reviewLaunch';
import { isRunTrigger, type RunTrigger } from '@auto-swe/shared/lib/runTrigger';
import { resolveIssueTrackerConfig, resolveWebUrl } from '@auto-swe/shared/lib/systemConfig';
import { runUnscoped } from '@auto-swe/shared/lib/tenantGuard';
import {
  isTrackerTicket,
  syncTrackerOnEvent,
  type TrackerSyncEvent,
} from '@auto-swe/shared/lib/trackerSync';
import { isPlatformAdmin } from '@auto-swe/shared/permissions';
import type { WorkflowSpec } from '@auto-swe/shared/workflow';
import { migrateSpec, parseWorkflowSpec, SPEC_SCHEMA_VERSION } from '@auto-swe/shared/workflow';
import {
  attributionTeamSelect,
  resolveRunTenantScope,
  resolveWorkflowRunAttribution,
  runInputAttributionSelect,
} from '@auto-swe/shared/workflow/runAttribution';
import { Context } from '@temporalio/activity';
import { currentTemporalRunId } from '../lib/activityContext.js';
import { logError, logWarn } from '../lib/activityLog.js';
import {
  callbackDeliveryRow,
  insertCallbackDelivery,
  runCallbackFor,
  runPullRequestUrl,
} from '../lib/callbackOutbox.js';
import { markCampaignAttemptRunStarted, onCampaignRunFinalized } from '../lib/campaignAttempts.js';
import { backfillPinnedSettings } from '../lib/config/pinnedSettings.js';
import { PIN_EXECUTION_KEY, pinMapOwner } from '../lib/config/pluginEnablement.js';
import { recordTrackerSync } from '../lib/effectLedger.js';
import { type EndRunOutcome, endWorkflowRun } from '../lib/endRun.js';
import { recordWorkerLaunchAudit, type WorkerLaunchSource } from '../lib/launchAudit.js';
import { assignLessonRecall } from '../lib/lessonRecallAssignment.js';
import { recordRunFinalized } from '../lib/metrics.js';
import {
  childOrchestrationIdOf,
  markChildRunStarted,
  onOrchestrationRunFinalized,
} from '../lib/orchestrationChildren.js';
import {
  claimPlanWithRun,
  loadApprovedPlan,
  type PinnedPlan,
  PLANNED_RUN_REFUSAL_TYPE,
} from '../lib/plannedRunPin.js';
import { pinDetectionsOnRun } from '../lib/runDetection.js';
import { currentRunLauncherId } from '../lib/runLauncher.js';
import {
  snapshotAgentRuntimes,
  snapshotAgentVersions,
  snapshotHarnessProfileVersions,
  snapshotSkillRevisions,
} from '../lib/runPins.js';
import {
  readSlackAgentRunStatusBinding,
  updateSlackAgentRunStatus,
} from '../lib/slackAgentRunStatus.js';
import { escapeSlackText } from '../lib/slackEscape.js';
import {
  notifySlackRunComplete,
  notifySlackStepFailure,
  postSlackThreadMessage,
} from '../lib/slackNotify.js';
import { buildTaskResultCard } from '../lib/taskResultCard.js';
import { sumRunTraceUsage } from '../lib/traceTotals.js';
import { accrueChannelUsage } from './channelAssistant.js';

import { enqueueReviewLaunchIntents } from './reviewLaunches.js';
import {
  assertScheduledFireAuthorized,
  assertScheduledFireSourceSnapshot,
  SCHEDULE_FIRE_ID_RE,
} from './scheduledFireAuthorization.js';

/**
 * Workflow run lifecycle activities. These live OUTSIDE the workflow file so
 * the interpreter (which runs in the V8 isolate) can call them through proxies.
 */

interface KnowledgeSourceSnapshot {
  knowledgeSourceKind: 'UNKNOWN' | 'REPOSITORY' | 'TEAM';
  knowledgeSourceRepoId: string | null;
  knowledgeSourceTeamId: string | null;
  knowledgeSourceOrgId: string | null;
}

/**
 * An epic child's authorized source, derived when the child itself starts.
 *
 * The epic orchestrator no longer runs a pre-launch verification step, so there is no row
 * holding the child's tuple by the time the run materializes. The child resolves it from the
 * launch instead: the gateway stored every authorized `{repoId, teamId, orgId}` the caller
 * was allowed to launch on in `RunInput.knowledgeRepoSources`, so the child takes the entry
 * for its own repository and re-checks it against the current state — the launcher is still
 * an active member of that team and organization (current platform ADMIN being the explicit
 * bypass), and the repository, its team and its organization are still active and still the
 * ones the entry names.
 *
 * Anything else is `UNKNOWN`: never a widened scope from the epic's other repositories, and
 * never an inference from a missing or moved tuple.
 */
async function epicChildSourceSnapshot(
  input: CreateWorkflowRunInput
): Promise<KnowledgeSourceSnapshot> {
  const unknown: KnowledgeSourceSnapshot = {
    knowledgeSourceKind: 'UNKNOWN',
    knowledgeSourceOrgId: null,
    knowledgeSourceRepoId: null,
    knowledgeSourceTeamId: null,
  };
  const actorId = input.launchedById;
  // Bound as consts: narrowing of a property access is not preserved inside the transaction
  // callback below, and an un-narrowed `where` makes Prisma fall back to the overload without
  // `select` — silently dropping the relations the checks below read.
  const repoId = input.repoId;
  const workRequestId = input.workRequestId;
  const parentWorkflowId = input.parentWorkflowId;
  if (!parentWorkflowId || !repoId || !workRequestId || !actorId) {
    return unknown;
  }
  // Same protocol the pre-launch activity used, and the same one the PRD child transaction uses:
  // launcher user → connection → sorted teams → sorted organizations. Without it the checks below
  // would not be serialized against a concurrent membership, share or ownership change.
  return prisma.$transaction(async (tx) => {
    // CLAUDE.md §7 exception: serialize the launcher recheck with user updates.
    const lockedUser = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM users WHERE id = ${actorId}::uuid FOR UPDATE
    `;
    const actor = lockedUser.length
      ? await tx.user.findUnique({
          select: { isActive: true, role: true },
          where: { id: actorId },
        })
      : null;
    if (!actor?.isActive) {
      return unknown;
    }
    const launch = await tx.runInput.findUnique({
      select: { knowledgeRepoSources: true },
      where: { id: workRequestId },
    });
    const sources = Array.isArray(launch?.knowledgeRepoSources)
      ? launch.knowledgeRepoSources.filter(
          (source): source is { repoId: string; teamId: string; orgId: string } =>
            typeof source === 'object' &&
            source !== null &&
            typeof (source as { repoId?: unknown }).repoId === 'string' &&
            typeof (source as { teamId?: unknown }).teamId === 'string' &&
            typeof (source as { orgId?: unknown }).orgId === 'string'
        )
      : [];
    const expected = sources.find((source) => source.repoId === repoId);
    if (!expected) {
      return unknown;
    }
    // CLAUDE.md §7 exception: lock the connection before discovering its owner and shares.
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM connections WHERE id = ${expected.repoId}::uuid FOR UPDATE
    `;
    const identity = locked.length
      ? await tx.connection.findUnique({
          select: {
            shares: { select: { teamId: true } },
            team: { select: { orgId: true } },
            teamId: true,
          },
          where: { id: expected.repoId },
        })
      : null;
    if (!identity) {
      return unknown;
    }
    const teamIds = [
      ...new Set([
        identity.teamId,
        ...identity.shares.map((share) => share.teamId),
        expected.teamId,
      ]),
    ].sort();
    for (const teamId of teamIds) {
      // CLAUDE.md §7 exception: serialize source checks with membership changes.
      const teamLock = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM teams WHERE id = ${teamId}::uuid FOR UPDATE
      `;
      if (teamLock.length === 0) {
        return unknown;
      }
    }
    const orgIds = [...new Set([identity.team.orgId, expected.orgId])].sort();
    for (const orgId of orgIds) {
      // CLAUDE.md §7 exception: serialize org membership checks with revocation.
      const orgLock = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM organizations WHERE id = ${orgId}::uuid FOR UPDATE
      `;
      if (orgLock.length === 0) {
        return unknown;
      }
    }
    const repository = await tx.connection.findUnique({
      select: {
        id: true,
        isActive: true,
        shares: {
          select: {
            team: {
              select: {
                isActive: true,
                memberships: { select: { userId: true }, where: { userId: actorId } },
              },
            },
          },
        },
        team: {
          select: {
            isActive: true,
            memberships: { select: { userId: true }, where: { userId: actorId } },
            organization: { select: { isActive: true } },
            orgId: true,
          },
        },
        teamId: true,
        type: true,
      },
      where: { id: repoId },
    });
    const teamMembership = await tx.teamMembership.findUnique({
      select: { userId: true },
      where: { userId_teamId: { teamId: expected.teamId, userId: actorId } },
    });
    const orgMembership = await tx.organizationMembership.findUnique({
      select: { userId: true },
      where: { userId_orgId: { orgId: expected.orgId, userId: actorId } },
    });
    const exact = Boolean(
      repository?.isActive &&
        repository.type === 'git_repo' &&
        repository.team.isActive &&
        repository.team.organization.isActive &&
        repository.id === expected.repoId &&
        repository.teamId === expected.teamId &&
        repository.team.orgId === expected.orgId
    );
    if (!exact || !repository) {
      return unknown;
    }
    // The platform ADMIN bypass is the same explicit one every other repository check makes.
    const platformAdmin = isPlatformAdmin({ kind: 'user', role: actor.role });
    const member =
      platformAdmin ||
      Boolean(teamMembership) ||
      repository.shares.some((share) => share.team.isActive && share.team.memberships.length > 0);
    const orgMember = platformAdmin || Boolean(orgMembership);
    if (!member || !orgMember) {
      return unknown;
    }
    return {
      knowledgeSourceKind: 'REPOSITORY',
      knowledgeSourceOrgId: expected.orgId,
      knowledgeSourceRepoId: expected.repoId,
      knowledgeSourceTeamId: expected.teamId,
    };
  });
}

async function knowledgeSourceSnapshot(
  input: CreateWorkflowRunInput
): Promise<KnowledgeSourceSnapshot> {
  const unknown: KnowledgeSourceSnapshot = {
    knowledgeSourceKind: 'UNKNOWN',
    knowledgeSourceOrgId: null,
    knowledgeSourceRepoId: null,
    knowledgeSourceTeamId: null,
  };
  // An epic child derives its own tuple at start: nothing pre-creates its ledger row with a
  // source any more (see `epicChildSourceSnapshot`).
  if (input.parentWorkflowId) {
    return epicChildSourceSnapshot(input);
  }
  const requestSource = input.workRequestId
    ? await prisma.runInput.findUnique({
        select: {
          knowledgeSourceKind: true,
          knowledgeSourceOrgId: true,
          knowledgeSourceRepoId: true,
          knowledgeSourceTeamId: true,
        },
        where: { id: input.workRequestId },
      })
    : null;
  if (
    !requestSource?.knowledgeSourceKind ||
    !requestSource.knowledgeSourceTeamId ||
    !requestSource.knowledgeSourceOrgId ||
    (requestSource.knowledgeSourceKind === 'REPOSITORY' && !requestSource.knowledgeSourceRepoId) ||
    (requestSource.knowledgeSourceKind === 'TEAM' && requestSource.knowledgeSourceRepoId)
  ) {
    return unknown;
  }
  return {
    knowledgeSourceKind: requestSource.knowledgeSourceKind,
    knowledgeSourceOrgId: requestSource.knowledgeSourceOrgId,
    knowledgeSourceRepoId: requestSource.knowledgeSourceRepoId,
    knowledgeSourceTeamId: requestSource.knowledgeSourceTeamId,
  };
}

export interface CreateWorkflowRunInput {
  knowledgeBaseOverrides?: KnowledgeBaseOverrides;
  workflowId: string;
  templateId: string;
  templateVersion: number;
  workRequestId?: string;
  /// Who started this execution (see `RunRequest.launchedById`). Absent for a
  /// webhook or cron start, which then uses only the platform credential.
  launchedById?: string;
  /// Provenance, written once at create (see `RunRequest.trigger`); never a credential key.
  trigger?: RunTrigger;
  triggerRefId?: string;
  initiatedById?: string;
  initiatedByServiceId?: string;
  rerunOfRunId?: string;
  /// Evals P2 canary: when set, this agent key is pinned to candidateVersion
  /// for the life of the run, and the run is tagged isCanary=true.
  canaryAgentKey?: string;
  canaryVersion?: number;
  /// The launcher's requested `workspace.egressPolicy` (see `RunRequest.egressPolicy`). Narrows
  /// the pinned value; a request looser than the cascade is ignored.
  egressPolicy?: EgressPolicy;
  /**
   * Set when this run is a child of an epic orchestrator. The gateway writes
   * the ledger row for the epic, not for its children, so the child's row is
   * created here — see {@link ensureEpicChildLedgerRow}.
   */
  parentWorkflowId?: string;
  /** The child's target connection, recorded on its ledger row. */
  repoId?: string | null;
  /**
   * The connection this run acts on — its repository, or the connection a template run
   * without one is scoped to — carried so the authorization pin can include it.
   *
   * Distinct from `repoId`, which is set only for a scheduled fire and an epic child: an
   * ordinary run sets neither, and its repository is still the connection it reads and
   * writes through.
   */
  runConnectionId?: string | null;
  /**
   * The run's generic payload, as the workflow received it. Carried rather than re-read so
   * the authorized set is resolved from exactly the payload the run was launched with.
   */
  payload?: unknown;
}

/**
 * Give an epic child run its own `ActiveWorkflow` ledger row, linked to the
 * epic's work request, its repository and its parent.
 *
 * Every budget read and write keys on the workflow's own row
 * (`assertBudgetAvailable` / `recordLlmUsage`), and a child had none until a
 * template's first `updateDomainState` self-registered a bare one — so a
 * child's LLM spend before that was unmetered and uncapped, and after it sat on
 * a row nothing linked back to the epic's work request. The run finalizer then
 * found no ledger for the child and org usage never saw its spend.
 *
 * Idempotent (a Temporal retry, or a row `updateDomainState` already created,
 * just gets its links filled in) and it never touches `currentStatus` or the
 * counters on an existing row. The child inherits the epic's budget tier.
 */
async function ensureEpicChildLedgerRow(input: CreateWorkflowRunInput): Promise<void> {
  if (!input.parentWorkflowId) {
    return;
  }
  const parent = await prisma.activeWorkflow.findUnique({
    select: { budgetTier: true },
    where: { temporalWorkflowId: input.parentWorkflowId },
  });
  const links = {
    parentWorkflowId: input.parentWorkflowId,
    repoId: input.repoId ?? null,
    workRequestId: input.workRequestId ?? null,
  };
  await prisma.activeWorkflow.upsert({
    create: {
      ...links,
      budgetTier: parent?.budgetTier ?? 'STANDARD',
      currentStatus: 'STARTING',
      temporalWorkflowId: input.workflowId,
    },
    update: links,
    where: { temporalWorkflowId: input.workflowId },
  });
}

interface ScheduledFireAnchor {
  assignedBranch: string | null;
  budgetTier: string;
  repoId: string;
}

/** The schedule's anchor row, when this run is a fire of the schedule whose work request it carries. */
async function scheduledFireAnchor(
  input: CreateWorkflowRunInput
): Promise<ScheduledFireAnchor | null> {
  const match = input.workRequestId ? SCHEDULE_FIRE_ID_RE.exec(input.workflowId) : null;
  if (!match) {
    return null;
  }
  const anchor = await prisma.activeWorkflow.findUnique({
    select: { assignedBranch: true, budgetTier: true, repoId: true, workRequestId: true },
    where: { temporalWorkflowId: `sched-${match[1]}` },
  });
  if (!anchor?.repoId || anchor.workRequestId !== input.workRequestId) {
    return null;
  }
  return { ...anchor, repoId: anchor.repoId };
}

/**
 * Give a scheduled fire its own `ActiveWorkflow` ledger row, carrying the
 * schedule's repository, branch and budget tier.
 *
 * A fire is a run of the schedule's standing work request, which names no
 * connection, and the only ledger row it has is the schedule's anchor
 * (`sched-<id>`, never a real fire's id). The fire's spend accrues to a row
 * keyed by its own workflow id, which nothing created until a template's first
 * `updateDomainState` self-registered a bare one: no repository, so no
 * organization for the cap or for billing, no link to the work request, so the
 * finalizer billed the anchor's zero, and the default budget tier instead of
 * the schedule's. The returned repository goes on the run row as its
 * `connectionId`, so the cap guard, the in-flight count and `finalizeRun` all
 * reach the org through the run, as for an epic child.
 *
 * Written by `createWorkflowRun` only after the run row exists: a row written
 * ahead of it would sit in STARTING for ever if the run never came to be (the
 * reaper closes rows through runs), counted against the schedule creator's
 * concurrency cap. The repository is read earlier, by `scheduledFireAnchor`,
 * because the run row and the pinned settings need it. Idempotent, and never
 * touches `currentStatus` or the counters of an existing row.
 */
async function writeScheduledFireLedgerRow(
  input: CreateWorkflowRunInput,
  anchor: ScheduledFireAnchor
): Promise<void> {
  const links = { repoId: anchor.repoId, workRequestId: input.workRequestId ?? null };
  await prisma.activeWorkflow.upsert({
    create: {
      ...links,
      assignedBranch: anchor.assignedBranch,
      budgetTier: anchor.budgetTier,
      currentStatus: 'STARTING',
      temporalWorkflowId: input.workflowId,
    },
    update: links,
    where: { temporalWorkflowId: input.workflowId },
  });
  await prisma.workflowRun.updateMany({
    data: { attributedRepoId: anchor.repoId },
    where: { workflowId: input.workflowId },
  });
}

/**
 * The refusal message when a run's repository points at a retired installation,
 * or null when it does not.
 *
 * Resolves the connection from the run's own `repoId` when it carries one (an
 * epic child), else through the work request. A run with neither, or whose
 * work request targets no connection, is not checked here — see the
 * Limitations in docs/repo-access-gating.md.
 */
async function installationRetiredForRun(
  input: Pick<CreateWorkflowRunInput, 'repoId' | 'workRequestId'>
): Promise<string | null> {
  const select = {
    installation: { select: { isActive: true } },
    organizationName: true,
    repoName: true,
  } as const;
  // An epic child names its own repository; its work request is the epic's,
  // which targets no single connection, so it must be checked by `repoId`.
  const connection = input.repoId
    ? await prisma.connection.findUnique({ select, where: { id: input.repoId } })
    : input.workRequestId
      ? ((
          await prisma.runInput.findUnique({
            select: { connection: { select } },
            where: { id: input.workRequestId },
          })
        )?.connection ?? null)
      : null;
  if (!connection?.installation || connection.installation.isActive) {
    return null;
  }
  return `the GitHub App installation for ${connection.organizationName}/${connection.repoName} has been retired; point the repository at a current installation before starting new work`;
}

const PROVENANCE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The provenance columns are foreign keys, but they only describe the run: a user deleted
 * or a service principal revoked between the launch and this activity, or a malformed id,
 * must not make the insert throw and retire the launch. Each id that does not resolve is
 * dropped to null with a warning, and an unknown trigger likewise.
 */
async function resolveProvenance(input: CreateWorkflowRunInput): Promise<{
  initiatedById: string | null;
  initiatedByServiceId: string | null;
  rerunOfRunId: string | null;
  trigger: RunTrigger | null;
  triggerRefId: string | null;
}> {
  const keep = async (
    field: string,
    id: string | undefined,
    exists: (id: string) => Promise<boolean>
  ): Promise<string | null> => {
    if (!id) {
      return null;
    }
    if (!PROVENANCE_UUID_RE.test(id) || !(await exists(id))) {
      logWarn('dropping a run provenance id that does not resolve', { field });
      return null;
    }
    return id;
  };
  const trigger = input.trigger ?? null;
  if (trigger !== null && !isRunTrigger(trigger)) {
    logWarn('dropping an unknown run trigger', { trigger: String(trigger) });
  }
  return {
    initiatedById: await keep(
      'initiatedById',
      input.initiatedById,
      async (id) => (await prisma.user.count({ where: { id } })) > 0
    ),
    initiatedByServiceId: await keep(
      'initiatedByServiceId',
      input.initiatedByServiceId,
      async (id) =>
        (await runUnscoped(
          'existence check of a service principal id the gateway already authorised at launch',
          ['ServicePrincipal'],
          () => prisma.servicePrincipal.count({ where: { id } })
        )) > 0
    ),
    rerunOfRunId: await keep(
      'rerunOfRunId',
      input.rerunOfRunId,
      async (id) => (await prisma.workflowRun.count({ where: { id } })) > 0
    ),
    ...derivedTrigger(input, isRunTrigger(trigger) ? trigger : null),
  };
}

/**
 * The trigger of a run whose request carries none, derived from what the worker can see: an
 * epic child names its parent workflow; a schedule fire started before provenance existed holds
 * frozen Temporal arguments without it, but its workflow id is `sched-<row id>…`. A trigger the
 * request supplied is never overwritten, and neither is its `triggerRefId`.
 */
function derivedTrigger(
  input: Pick<CreateWorkflowRunInput, 'parentWorkflowId' | 'triggerRefId' | 'workflowId'>,
  trigger: RunTrigger | null
): { trigger: RunTrigger | null; triggerRefId: string | null } {
  if (trigger !== null) {
    return { trigger, triggerRefId: input.triggerRefId ?? null };
  }
  if (input.parentWorkflowId) {
    return { trigger: 'epic-child', triggerRefId: input.triggerRefId ?? input.parentWorkflowId };
  }
  const scheduleId = SCHEDULE_FIRE_ID_RE.exec(input.workflowId)?.[1];
  if (scheduleId) {
    return { trigger: 'schedule', triggerRefId: input.triggerRefId ?? scheduleId };
  }
  return { trigger: null, triggerRefId: input.triggerRefId ?? null };
}

/**
 * Creates the WorkflowRun row (used by RunnableWorkflow on first tick) and
 * returns its id + the spec snapshot. The spec is snapshotted on the row so
 * later edits to the template don't affect this run.
 */
export async function createWorkflowRun(
  input: CreateWorkflowRunInput
): Promise<
  | { runId: string; spec: WorkflowSpec; pinnedSettings?: Record<string, unknown> }
  | { error: string }
> {
  // Before anything else: has the installation this run's repository reaches
  // been retired?
  //
  // Checked here, inside the run's FIRST activity, rather than added as a new
  // activity call — the workflow's command sequence is replayed against
  // committed history fixtures, and an extra call would break every one of
  // them. An activity's own internals are free to change.
  //
  // The gateway refuses a retired installation at every launch path it owns,
  // but not every run starts at the gateway. A scheduled work request's
  // Temporal Schedule starts this workflow directly, so a schedule created
  // before retirement would otherwise keep pushing indefinitely — the standing
  // exemption for a cron fire is "there is no user to check", and this check
  // reads no user.
  //
  // It is also the only access condition a DEFERRED run re-reads. The channel
  // assistant's code task decides the requester's repository access when the
  // task is created, which for a task scheduled with `runAt` can be long before
  // it starts; nothing re-asks GitHub at the moment it does. Retirement is
  // re-read here because it is the one condition that takes no user.
  //
  // This is the run's start, so nothing already under way is affected, which is
  // what "retirement stops new work" was supposed to mean everywhere.
  // A scheduled fire re-takes the owner's launch decision (repository access,
  // org membership, the org's cap) before anything else, including the
  // retirement check below — which it subsumes for a fire, and whose returned
  // `{ error }` would wedge the schedule. Throws a non-retryable failure; a
  // no-op for every run that is not a scheduled fire.
  await assertScheduledFireAuthorized(input);

  const retired = await installationRetiredForRun(input);
  if (retired) {
    await retireFailedLaunch(input);
    return { error: retired };
  }

  const version = await prisma.workflowTemplateVersion.findUnique({
    include: {
      template: {
        select: {
          estimatedHumanTimeSavedMinutes: true,
          inputSchema: true,
          kind: true,
          origin: true,
          team: { select: attributionTeamSelect },
          workspaceProvider: true,
        },
      },
    },
    where: { templateId_version: { templateId: input.templateId, version: input.templateVersion } },
  });
  if (!version) {
    await retireFailedLaunch(input);
    return { error: `template ${input.templateId}@v${input.templateVersion} not found` };
  }

  let spec: WorkflowSpec;
  const reviewPayload =
    version.template?.kind === 'review' ? ReviewRunPayloadSchema.safeParse(input.payload) : null;
  if (reviewPayload) {
    if (!reviewPayload.success) {
      await retireFailedLaunch(input);
      return { error: 'REVIEW_TEMPLATE_NEEDS_SOURCE: review templates require a source run' };
    }
    const source = await loadReviewSource(prisma, reviewPayload.data.sourceRunId);
    if (
      !resolveReviewOf(source.facts).ok ||
      source.connectionId !== reviewPayload.data.connectionId ||
      reviewPayload.data.connectionId !== input.runConnectionId
    ) {
      await retireFailedLaunch(input);
      return { error: 'REVIEW_SOURCE_INVALID: source run cannot be reviewed on this connection' };
    }
  }
  try {
    const migrated = migrateSpec(version.spec, SPEC_SCHEMA_VERSION);
    spec = parseWorkflowSpec(migrated);
  } catch (err) {
    await retireFailedLaunch(input);
    return { error: err instanceof Error ? err.message : String(err) };
  }

  // An epic child's ledger row must exist before its first LLM call, and this
  // is the run's first activity. Written only once the template has resolved
  // and parsed: every `{ error }` return above ends the run before it starts,
  // and a row written ahead of one would sit in STARTING forever, counted as
  // live work that nothing will ever finish.
  await ensureEpicChildLedgerRow(input);
  // A fire's ledger row is written after its run row below, not here: see
  // `writeScheduledFireLedgerRow`.
  const scheduledAnchor = await scheduledFireAnchor(input);
  const scheduledRepoId = scheduledAnchor?.repoId ?? null;

  // P1/WS3: snapshot the active GLOBAL Agent versions so this run resolves a
  // fixed Agent version regardless of later library edits. One row per key
  // today (version 1); kept as a { key: version } map for forward pins.
  const agentVersions = await snapshotAgentVersions();

  // Evals P2 canary: override the candidate agent's pinned version so
  // resolveAgent routes this run to the candidate arm.
  const { canaryAgentKey, canaryVersion } = input;
  const isCanary = !!(canaryAgentKey && canaryVersion != null);
  if (canaryAgentKey && canaryVersion != null) {
    agentVersions[canaryAgentKey] = canaryVersion;
  }

  // Resolved before the pins: the billed team is the tenant they fall back to when the run has no
  // repository (see `runSettingsContext`).
  const attributionConnectionId = input.runConnectionId ?? input.repoId ?? scheduledRepoId ?? null;
  const [attributionConnection, attributionWorkRequest] = await Promise.all([
    attributionConnectionId
      ? prisma.connection.findUnique({
          select: { team: { select: attributionTeamSelect } },
          where: { id: attributionConnectionId },
        })
      : null,
    input.workRequestId
      ? prisma.runInput.findUnique({
          select: runInputAttributionSelect,
          where: { id: input.workRequestId },
        })
      : null,
  ]);
  const activeWorkflow = await prisma.activeWorkflow.findUnique({
    select: { repoId: true },
    where: { temporalWorkflowId: input.workflowId },
  });
  const attribution = resolveWorkflowRunAttribution({
    activeWorkflowRepoId: activeWorkflow?.repoId,
    connection: attributionConnection,
    connectionId: (input.parentWorkflowId && input.repoId ? input.repoId : scheduledRepoId) ?? null,
    template: { team: version.template?.team ?? null },
    workRequest: attributionWorkRequest,
  });
  // Freeze the registry settings marked `runPinned` for the life of this run,
  // alongside the agent-version pin. The interpreter runs in the V8 isolate and
  // cannot read the database, and a run that started under one transition
  // ceiling must finish under the same one or its replay history stops matching
  // its code — so these are resolved once, here, and carried forward.
  const settingsCtx = await runSettingsContext(input, scheduledRepoId, attribution);

  // A run of the hidden Planned Run template executes the approved plan's spec, not the
  // template's placeholder. Everything about the plan is read and refused here, before the run row
  // exists; the workflow only sees the spec this activity returns. The origin is the system
  // marker no bundle or API write can set, and it must sit on a template with no owning team.
  let pinnedPlan: PinnedPlan | null = null;
  if (version.template?.origin === PLANNED_RUN_TEMPLATE_ORIGIN && !version.template.team) {
    try {
      pinnedPlan = await loadApprovedPlan(input, {
        orgId: settingsCtx.orgId,
        teamId: settingsCtx.teamId,
        workflowTemplateId: input.templateId,
      });
    } catch (err) {
      await retireRefusedPlannedLaunch(input, err);
      throw err;
    }
    spec = pinnedPlan.spec;
  }
  const pinnedSettings = narrowPinnedEgressPolicy(
    await snapshotPinnedSettings(settingsCtx),
    input.egressPolicy,
    input.workflowId
  );

  // Skill text is a second input to every agent: freeze the revision of every
  // skill visible to this run so a mid-run edit cannot reach a retry or a replay.
  // An epic's children are runs of their own and pin at their own start, so an
  // edit between the epic's start and a child's reaches that child.
  const skillRevisions = await snapshotSkillRevisions(await skillTenantContext(input, settingsCtx));

  // Which loop drives each agent, frozen for the run as the agent versions are:
  // resolved in the same scope and under the same version pins its activities
  // use, so a later edit of an agent or a scoped override cannot switch it. An
  // agent run is the exception: `runAgentTask` resolves its one agent in a
  // narrower scope (no team or template override applies to a shared launch)
  // and pins it there, before its clone, so it pins at first use instead.
  const agentRuntimes =
    version.template?.origin === AGENT_RUN_TEMPLATE_ORIGIN
      ? undefined
      : await snapshotAgentRuntimes({ ...settingsCtx, agentVersions });

  // The harness profile version behind each bound agent, frozen the same way and for the
  // same reason (an approval or a disable mid-run must not change what the run was
  // given). An agent run pins at first use, like its runtime.
  const harnessProfileVersions =
    version.template?.origin === AGENT_RUN_TEMPLATE_ORIGIN
      ? undefined
      : await snapshotHarnessProfileVersions({ ...settingsCtx, agentVersions });

  // Upsert by workflowId — re-runs of a Temporal workflow execution with the
  // same workflowId should not create duplicate rows. `update: {}` preserves the
  // original spec, agentVersions and pinnedSettings snapshots across Temporal
  // retries.
  //
  // The launcher and Temporal run id are written on create only, for the same
  // reason. If the workflow id was reused by a later execution, this row still
  // names the earlier one's run id, so `currentRunLauncherId` will not match it
  // and the later execution gets no user credential — never the earlier
  // launcher's.
  const sourceSnapshot = await knowledgeSourceSnapshot(input);
  // The connections this run may use, resolved now and pinned on the row. A node that
  // resolves anything else is refused where it is used, which is what makes a template's
  // declared schema a boundary rather than a hint. Computed here because this activity is
  // the only writer of a run row: a scheduled fire, an epic child and a channel task all
  // arrive without the gateway computing a set.
  // The set comes from the schema **this version** was created under, not the template's current
  // one: a version snapshots its schema (`WorkflowTemplateVersion.inputSchema`), so retyping an
  // input afterwards cannot widen the pin of a run already under way, nor refuse a connection to
  // an experiment arm or a rollback that runs an older version. A version written before the
  // column existed was backfilled from its template, so null means "this version declared no
  // schema" — the same answer the template would have given then.
  const authorizedConnectionIds = runAuthorizedConnectionIds({
    inputSchema: isInputSchema(version.inputSchema) ? version.inputSchema : null,
    payload: input.payload ?? null,
    workspaceConnectionId: input.runConnectionId ?? input.repoId ?? scheduledRepoId ?? null,
  });
  const runId = reviewPayload?.success ? reviewRunId(input.workflowId) : randomUUID();
  const resolvedProvenance = await resolveProvenance(input);
  // A planned run names its plan as its trigger reference whatever the launcher wrote: the
  // provenance is what ties the run (and, through it, a pull request) back to the plan.
  const provenance = pinnedPlan
    ? { ...resolvedProvenance, trigger: 'planned-run' as const, triggerRefId: pinnedPlan.planId }
    : resolvedProvenance;
  // The orchestration this run is a child of, confirmed against the child row the gateway wrote
  // at launch. It is what lets `finalizeRun` find the child and signal the orchestrator.
  const orchestrationId = await childOrchestrationIdOf(input.payload, input.workRequestId);
  const runUpsert: Prisma.WorkflowRunUpsertArgs = {
    create: {
      id: runId,
      ...(orchestrationId ? { orchestrationId } : {}),
      ...assignLessonRecall(runId, pinnedSettings),
      ...(reviewPayload?.success
        ? {
            connectionId: reviewPayload.data.connectionId,
            reviewOfRunId: reviewPayload.data.sourceRunId,
            reviewPresetId: reviewPayload.data.presetId ?? null,
          }
        : {}),
      ...(input.knowledgeBaseOverrides
        ? { knowledgeBaseOverrides: input.knowledgeBaseOverrides as Prisma.InputJsonObject }
        : {}),
      agentVersions,
      attributedOrgId: attribution.attributedOrgId,
      attributedRepoId: attribution.attributedRepoId,
      attributedTeamId: attribution.attributedTeamId,
      ...(agentRuntimes ? { agentRuntimes: agentRuntimes as Prisma.InputJsonObject } : {}),
      ...(harnessProfileVersions
        ? { harnessProfileVersions: harnessProfileVersions as Prisma.InputJsonObject }
        : {}),
      ...sourceSnapshot,
      authorizedConnectionIds: authorizedConnectionIds as Prisma.InputJsonValue,
      // An epic child's own repository. Its work request is the epic's and
      // spans every repository, so run visibility reads this instead — a member
      // of one of the epic's teams reaches that team's child, not all of them.
      ...(input.parentWorkflowId && input.repoId ? { connectionId: input.repoId } : {}),
      // A scheduled fire's standing work request names no connection either.
      ...(scheduledRepoId ? { connectionId: scheduledRepoId } : {}),
      estimatedHumanTimeSaved: version.template?.estimatedHumanTimeSavedMinutes ?? null,
      // Provenance (create only, so the first execution keeps naming who started it):
      initiatedById: provenance.initiatedById,
      initiatedByServiceId: provenance.initiatedByServiceId,
      isCanary,
      launchedById: input.launchedById ?? null,
      outcomeDomain: version.template?.workspaceProvider ?? null,
      pinnedSettings: pinnedSettings as Prisma.InputJsonObject,
      rerunOfRunId: provenance.rerunOfRunId,
      skillRevisions,
      // SAFETY: spec was parsed by WorkflowSpecSchema immediately above.
      specSnapshot: spec as unknown as object,
      status: 'RUNNING',
      templateId: input.templateId,
      templateVersion: input.templateVersion,
      temporalRunId: currentTemporalRunId(),
      trigger: provenance.trigger,
      triggerRefId: provenance.triggerRefId,
      workflowId: input.workflowId,
      workRequestId: input.workRequestId,
    },
    // Nothing else is written on conflict: the launcher and Temporal run id must keep
    // naming the FIRST execution, so a later execution of a reused workflow id cannot act
    // as the earlier one's launcher (see the comment above). The authorized set is the one
    // field refreshed, because it describes THIS execution: leaving the first one's in
    // place would pin a retry to a set resolved from a payload it may not share, and would
    // leave a row that predates the column unpinned forever.
    update: { authorizedConnectionIds: authorizedConnectionIds as Prisma.InputJsonValue },
    where: { workflowId: input.workflowId },
  };
  const run = pinnedPlan
    ? // The run row and the plan's claim commit together: a row without the claim could be
      // started twice from one approval, a claim without the row would strand the plan LAUNCHED.
      await claimPlanWithRun<Awaited<ReturnType<typeof prisma.workflowRun.upsert>>>(
        pinnedPlan,
        runUpsert
      ).catch(async (err: unknown) => {
        // The loser of a duplicate launch throws a refusal; its ledger row has no run to belong to.
        await retireRefusedPlannedLaunch(input, err);
        throw err;
      })
    : input.workRequestId && input.workflowId.startsWith('sched-')
      ? await prisma.$transaction(async (tx) => {
          const existing = await tx.workflowRun.findUnique({
            select: { id: true },
            where: { workflowId: input.workflowId },
          });
          if (!existing) {
            await assertScheduledFireSourceSnapshot(tx, input);
          }
          return tx.workflowRun.upsert(runUpsert);
        })
      : await prisma.workflowRun.upsert(runUpsert);

  // The child's row names its run from now on (the gateway's steering route refuses until it
  // does). Best-effort: the orchestration's polling backstop completes the same move.
  if (orchestrationId && input.workRequestId) {
    try {
      await markChildRunStarted({
        orchestrationId,
        runId: run.id,
        workRequestId: input.workRequestId,
      });
    } catch (err) {
      logWarn('could not mark the orchestration child as running; the backstop will', {
        err: String(err),
        runId: run.id,
      });
    }
  }

  // A campaign attempt's child run names itself on its attempt, so the attempt finds its pull
  // request and its finish through the run. A run that belongs to no attempt changes nothing;
  // best-effort, since the reconciler's read completes the same move.
  try {
    await markCampaignAttemptRunStarted({ runId: run.id, workflowId: input.workflowId });
  } catch (err) {
    logWarn('could not name the run on its campaign attempt; the reconciler will', {
      err: String(err),
      runId: run.id,
    });
  }

  // A reused workflow id keeps the first execution's row (`update` writes nothing), and so
  // its plugin pins, which name that execution. This execution resolves plugins fresh: its
  // own snapshot replaces the earlier one's, compare-and-set so a concurrent activity's
  // first-use pin is not clobbered. A retry of the same execution finds its own id and
  // changes nothing.
  const pinnedExecution = (harnessProfileVersions as Record<string, unknown> | undefined)?.[
    PIN_EXECUTION_KEY
  ];
  const priorOwner = pinMapOwner(run.harnessProfileVersions, run.temporalRunId);
  if (
    harnessProfileVersions &&
    typeof pinnedExecution === 'string' &&
    priorOwner !== null &&
    priorOwner !== pinnedExecution
  ) {
    await prisma.workflowRun.updateMany({
      data: { harnessProfileVersions: harnessProfileVersions as Prisma.InputJsonObject },
      where: {
        harnessProfileVersions: run.harnessProfileVersions
          ? { equals: run.harnessProfileVersions as Prisma.InputJsonObject }
          : { equals: Prisma.DbNull },
        id: run.id,
      },
    });
  }

  if (reviewPayload?.success && reviewPayload.data.presetId) {
    const intent = await prisma.reviewLaunchIntent.findUnique({
      where: {
        sourceRunId_presetId: {
          presetId: reviewPayload.data.presetId,
          sourceRunId: reviewPayload.data.sourceRunId,
        },
      },
    });
    if (
      intent &&
      input.workflowId ===
        reviewWorkflowId(reviewPayload.data.connectionId, intent.id.replace(/-/g, ''))
    ) {
      await prisma.reviewLaunchIntent.updateMany({
        data: { reviewRunId: run.id },
        where: { id: intent.id, reviewRunId: null },
      });
    }
  }

  // Pin the stack detection of every connection the run may use, so a scan landing mid-run cannot
  // move a later step to another image or directory. Best-effort: without a pin the run reads the
  // live detection, exactly as it did before the pin existed.
  try {
    await pinDetectionsOnRun(run.id, authorizedConnectionIds);
  } catch (err) {
    logWarn('could not pin stack detections on the run; it will read them live', {
      err: String(err),
      runId: run.id,
    });
  }

  // An epic child and a channel task start from workflow code, where no gateway request writes
  // their launch row; this activity is their first and the run row now exists. A scheduled fire
  // is recorded in the decision ledger below instead.
  const workerLaunchSource = workerLaunchSourceOf(input);
  if (workerLaunchSource) {
    await recordWorkerLaunchAudit({
      actorId: await launchAuditActor(input),
      details: {
        parentWorkflowId: input.parentWorkflowId ?? null,
        templateId: input.templateId,
        temporalWorkflowId: input.workflowId,
        workRequestId: input.workRequestId ?? null,
      },
      entityId: run.id,
      entityType: 'WorkflowRun',
      source: workerLaunchSource,
    });
  }

  // The ledger row only has to exist before the run's first LLM call, which is
  // after this activity returns.
  if (scheduledAnchor) {
    await writeScheduledFireLedgerRow(input, scheduledAnchor);
    // The fire in the schedule's decision history, keyed by the fire: a retry records it once.
    const schedule = await prisma.scheduledWorkRequest.findFirst({
      select: { id: true },
      where: { workRequestId: input.workRequestId },
    });
    if (schedule) {
      await recordAutomationActivity(
        prisma,
        {
          connectionId: scheduledRepoId,
          facts: { workflowId: input.workflowId },
          key: `${SCHEDULE_FIRE_SOURCE}:${input.workflowId}`,
          outcome: 'STARTED',
          ownerId: schedule.id,
          source: SCHEDULE_FIRE_SOURCE,
          temporalWorkflowId: input.workflowId,
          workRequestId: input.workRequestId ?? null,
        },
        (err) =>
          logWarn('could not record a schedule fire in the decision ledger', { err: String(err) })
      );
    }
  }

  // Read the pin back off the row rather than trusting the value just computed:
  // on a Temporal retry `update: {}` keeps the *original* snapshot, and the run
  // must keep using that one. A row that pre-dates the column, or a run-pinned
  // setting, gets the missing keys added at their value now.
  const persisted = await backfillPinnedSettings(run.id, run.pinnedSettings, pinnedSettings);
  if (!persisted) {
    // Retryable: the row kept changing underneath; the next attempt reads it afresh.
    throw new Error(`createWorkflowRun: could not backfill pinned settings on run ${run.id}`);
  }

  // Always return the spec actually stored on the row. On a Temporal retry the
  // row may already exist (update: {}), and returning the freshly-parsed spec
  // from `version.spec` would make the workflow see a different snapshot than
  // the history recorded.
  return {
    pinnedSettings: persisted,
    runId: run.id,
    // SAFETY: persisted specSnapshot was validated on initial create from the parsed spec.
    spec: (run.specSnapshot as unknown as WorkflowSpec) ?? spec,
  };
}

/// The launch door of a run the worker started from workflow code, or null for every run whose
/// launch the gateway already audited. A PRD child starts inside an activity, which audits it.
function workerLaunchSourceOf(
  input: Pick<CreateWorkflowRunInput, 'parentWorkflowId' | 'workflowId'>
): WorkerLaunchSource | null {
  if (input.parentWorkflowId) {
    return 'epic-child';
  }
  return input.workflowId.startsWith(CHANNEL_TASK_WORKFLOW_PREFIX) ? 'channel-task' : null;
}

/// Who the launch audit names. A repo-less channel task carries no `launchedById` (that field is
/// the identity a user credential is keyed on, set only for a code task), but its work request
/// records who asked, and that person is who launched it. For the AUDIT ACTOR only: never use
/// this as a credential key, which stays `launchedById`.
async function launchAuditActor(input: CreateWorkflowRunInput): Promise<string | null> {
  if (input.launchedById || !input.workRequestId) {
    return input.launchedById ?? null;
  }
  try {
    const request = await prisma.runInput.findUnique({
      select: { requestedById: true },
      where: { id: input.workRequestId },
    });
    return request?.requestedById ?? null;
  } catch {
    // Attribution is best-effort; the row is still worth writing without an actor.
    return null;
  }
}

/// The tenant whose skills a run can see. Normally the settings context's team and
/// org. A repo-less channel task has neither (no connection, no ledger repo), so
/// fall back to the tenant of the Slack channel the request came from: the same
/// channel row the channel's own activities scope to. Deliberately not folded into
/// `runSettingsContext`: that one must keep matching `currentRequestContext()`.
async function skillTenantContext(
  input: CreateWorkflowRunInput,
  settingsCtx: SettingResolveCtx
): Promise<SettingResolveCtx> {
  if (settingsCtx.teamId || settingsCtx.orgId || !input.workRequestId) {
    return settingsCtx;
  }
  const request = await prisma.runInput.findUnique({
    select: { slackChannelId: true },
    where: { id: input.workRequestId },
  });
  if (!request?.slackChannelId) {
    return settingsCtx;
  }
  const channel = await prisma.slackChannel.findFirst({
    select: { orgId: true, teamId: true },
    where: { slackChannelId: request.slackChannelId },
  });
  return channel
    ? { ...settingsCtx, orgId: channel.orgId ?? undefined, teamId: channel.teamId ?? undefined }
    : settingsCtx;
}

/// A launcher's requested egress policy narrows the cascade value that was just snapshotted, and
/// the narrowed value is what gets pinned, so a retry or replay reads the same one. The gateway
/// refuses a looser request at launch; this is the re-check for launch paths that skip it, and it
/// falls back to the cascade value rather than failing the run.
export function narrowPinnedEgressPolicy(
  pins: Record<string, unknown>,
  requested: EgressPolicy | undefined,
  workflowId: string
): Record<string, unknown> {
  if (requested === undefined) {
    return pins;
  }
  const ceiling = egressPolicySchema.safeParse(pins['workspace.egressPolicy']);
  if (!ceiling.success) {
    return pins;
  }
  const narrowed = narrowEgressPolicy(ceiling.data, requested);
  if (!narrowed.ok) {
    logWarn('requested egress policy is looser than the configured one; using the configured one', {
      ceiling: narrowed.ceiling,
      requested,
      workflowId,
    });
    return pins;
  }
  return { ...pins, 'workspace.egressPolicy': narrowed.policy };
}

/// Scope context for the run's pinned-settings snapshot. The template comes from
/// the input; team and org have to be derived, and they must land on the SAME
/// tenant `currentRequestContext()` resolves for this run's activities — a
/// snapshot pinned at GLOBAL while every other setting resolves at TEAM is worse
/// than no pin at all.
///
/// Two sources, because the launch paths disagree: `POST /work-requests` sets
/// `RunInput.connectionId`, while the Slack slash-command and scheduled-request
/// paths leave it null and carry the repo on `ActiveWorkflow.repoId` instead.
/// `currentRequestContext()` reads the latter, so this reads both.
async function runSettingsContext(
  input: CreateWorkflowRunInput,
  scheduledRepoId: string | null = null,
  attribution?: { attributedOrgId: string | null; attributedTeamId: string | null }
): Promise<SettingResolveCtx> {
  const ctx: SettingResolveCtx = { workflowTemplateId: input.templateId };

  const [request, active, fireRepo] = await Promise.all([
    input.workRequestId
      ? prisma.runInput.findUnique({
          select: { connection: { select: { team: { select: { orgId: true } }, teamId: true } } },
          where: { id: input.workRequestId },
        })
      : null,
    prisma.activeWorkflow.findFirst({
      select: { repository: { select: { team: { select: { orgId: true } }, teamId: true } } },
      where: { temporalWorkflowId: input.workflowId },
    }),
    // A scheduled fire's own ledger row is written after the settings are
    // pinned, so its repository comes from the schedule's anchor instead.
    scheduledRepoId
      ? prisma.connection.findUnique({
          select: { team: { select: { orgId: true } }, teamId: true },
          where: { id: scheduledRepoId },
        })
      : null,
  ]);

  const team = request?.connection ?? active?.repository ?? fireRepo;
  // A run with no repository falls back to the team it is attributed to, through the helper
  // `currentRequestContext()` uses, so the pins and the activities resolve one tenant.
  const scope = resolveRunTenantScope({
    attributedTeam:
      attribution?.attributedTeamId && attribution.attributedOrgId
        ? { id: attribution.attributedTeamId, orgId: attribution.attributedOrgId }
        : null,
    repositoryTeam: team ? { orgId: team.team?.orgId, teamId: team.teamId } : null,
  });
  ctx.teamId = scope.teamId;
  ctx.orgId = scope.orgId;
  return ctx;
}

export interface RecordStepInput {
  runId: string;
  nodeId: string;
  specNodeId?: string;
  nodeType?: string;
  stepName?: string;
  status: 'PENDING' | 'RUNNING' | 'PASSED' | 'FAILED' | 'SKIPPED';
  inputs?: unknown;
  outputs?: unknown;
  error?: string;
  attempt?: number;
}

export async function recordWorkflowStep(input: RecordStepInput): Promise<void> {
  const now = new Date();
  const attempt = input.attempt ?? 1;

  // Temporal can retry an activity within the same attempt number under some
  // failure modes; the unique constraint on (run_id, node_id, attempt) plus an
  // upsert makes step recording idempotent.
  await prisma.workflowStep.upsert({
    create: {
      attempt,
      endedAt: input.status === 'RUNNING' || input.status === 'PENDING' ? null : now,
      error: input.error,
      inputs: input.inputs as object | undefined,
      nodeId: input.nodeId,
      nodeType: input.nodeType,
      outputs: input.outputs as object | undefined,
      runId: input.runId,
      specNodeId: input.specNodeId,
      startedAt: now,
      status: input.status,
      stepName: input.stepName,
    },
    update: {
      endedAt: input.status === 'RUNNING' || input.status === 'PENDING' ? null : now,
      error: input.error,
      inputs: input.inputs as object | undefined,
      nodeType: input.nodeType,
      outputs: input.outputs as object | undefined,
      specNodeId: input.specNodeId,
      status: input.status,
      stepName: input.stepName,
    },
    where: { runId_nodeId_attempt: { attempt, nodeId: input.nodeId, runId: input.runId } },
  });

  // Phase-7: best-effort Slack notification on terminal FAILED records. The
  // interpreter records the FAILED row only after onFail retry budget is
  // exhausted (or for warn-mode it records and continues), so we won't spam
  // the channel on every mid-retry attempt. Guard on the Temporal activity
  // attempt as well, so a notification that succeeds but is followed by an
  // activity failure is not re-sent on retry.
  if (input.status === 'FAILED' && Context.current().info.attempt === 1) {
    await notifySlackStepFailure({
      attempt: input.attempt ?? 1,
      error: input.error,
      nodeId: input.nodeId,
      runId: input.runId,
    });
  }
}

export async function finalizeWorkflowRun(
  runId: string,
  status: 'SUCCESS' | 'FAILED' | 'TIMED_OUT' | 'SKIPPED' | 'CANCELLED',
  contextSnapshot?: unknown
): Promise<void> {
  await finalizeRun(runId, status, contextSnapshot, 'worker');
}

/**
 * The finalization core: ends the run, bills its org, and fires the terminal
 * side effects, exactly once however many callers race (`endWorkflowRun`
 * guards the write). `source` labels `workflow_runs_finalized_total`; the run
 * reaper reaches the same core as the workflow's own finalize step, so a run it
 * ends is billed identically. `notify: false` suppresses the user-facing side
 * effects (Slack run-complete notice, in-thread channel report, tracker sync):
 * the reaper passes it for a run whose execution closed long ago or no longer
 * exists, because a first sweep over history would otherwise post every orphan at
 * once, possibly against tickets a later run already completed. A run that
 * ended minutes ago still notifies. Resolves true when this call ended the run,
 * false when another attempt already had.
 */
export async function finalizeRun(
  runId: string,
  status: 'SUCCESS' | 'FAILED' | 'TIMED_OUT' | 'SKIPPED' | 'CANCELLED',
  contextSnapshot: unknown,
  source: 'worker' | 'reaper',
  // User-facing notices (Slack, in-thread report, tracker sync). The reaper
  // turns them off only for a run that ended long ago or whose execution is gone.
  notify = true
): Promise<boolean> {
  // Phase-8 denormalize the run's cost + token totals onto workflow_runs at finalize
  // time. Read the workRequest → activeWorkflows join once, sum, then write back.
  const run = await prisma.workflowRun.findUnique({
    select: {
      connection: { select: { team: { select: { id: true, orgId: true } } } },
      connectionId: true,
      endedAt: true,
      orchestrationId: true,
      reviewOfRunId: true,
      startedAt: true,
      template: { select: { kind: true } },
      templateId: true,
      workflowId: true,
      workRequest: {
        select: {
          activeWorkflows: {
            select: {
              costUsdAccrued: true,
              temporalWorkflowId: true,
              tokensInputUsed: true,
              tokensOutputUsed: true,
            },
          },
          billingOrgId: true,
          connection: {
            select: { team: { select: { id: true, orgId: true } } },
          },
          connectionId: true,
          externalTicketId: true,
          // Channel assistant (Phase A): a channel-launched task run carries its
          // origin in `payload.channelId` + the Slack thread coordinates. Used
          // below to accrue cost to ChannelMonthlyUsage + report the result back.
          payload: true,
          slackChannelId: true,
          slackMessageTs: true,
          // An agent run started from Slack: the status message the worker edits at the end.
          slackStatusTs: true,
          ticketIsSynthetic: true,
        },
      },
      workRequestId: true,
    },
    where: { id: runId },
  });
  // The run's ledger is its OWN row when it has one. An epic's work request
  // carries the epic's row plus one per child, so summing every row under the
  // work request would bill each child for the whole epic — and add the same
  // spend to org usage once per child. Falls back to every row under the work
  // request when none matches (the historical behaviour).
  const requestWorkflows = run?.workRequest?.activeWorkflows ?? [];
  const ownWorkflows = requestWorkflows.filter((aw) => aw.temporalWorkflowId === run?.workflowId);
  const workflows = ownWorkflows.length > 0 ? ownWorkflows : requestWorkflows;
  let costUsdAccrued = workflows.reduce((sum, aw) => sum + aw.costUsdAccrued, 0);
  let tokensInputTotal = workflows.reduce((sum, aw) => sum + (aw.tokensInputUsed ?? 0n), 0n);
  let tokensOutputTotal = workflows.reduce((sum, aw) => sum + (aw.tokensOutputUsed ?? 0n), 0n);

  // Phase-5 metadata: outcome type, human step presence, and autonomy.
  const [outcomeRefs, humanStepCount, autonomyDecisions, errorEvals] = await Promise.all([
    prisma.workflowOutcomeReference.findFirst({
      orderBy: { createdAt: 'asc' },
      select: { result: true },
      where: { runId },
    }),
    prisma.workflowHumanStep.count({ where: { runId } }),
    prisma.autonomyDecision.findMany({
      select: { event: true, payload: true },
      where: { runId },
    }),
    prisma.evalResult.findMany({
      select: { source: true },
      where: { passed: false, runId },
    }),
  ]);

  const firstConnectionType =
    outcomeRefs &&
    typeof outcomeRefs.result === 'object' &&
    outcomeRefs.result !== null &&
    'connectionType' in outcomeRefs.result
      ? String((outcomeRefs.result as { connectionType?: unknown }).connectionType)
      : undefined;
  const hadHumanStep = humanStepCount > 0;
  const wasAutonomous =
    !hadHumanStep &&
    autonomyDecisions.length > 0 &&
    autonomyDecisions.every((d) => {
      if (d.event !== 'publish') {
        return true;
      }
      const decision =
        typeof d.payload === 'object' && d.payload !== null && 'decision' in d.payload
          ? String((d.payload as { decision?: unknown }).decision)
          : undefined;
      return decision === 'auto';
    });

  const ERROR_EVAL_SOURCES = new Set(['GATE', 'ASSERT', 'PII', 'POLICY', 'REVIEW', 'HUMAN_AUDIT']);
  const hasError = errorEvals.some((e) => ERROR_EVAL_SOURCES.has(e.source));

  // Repo-less runs (e.g. a general Channel Task) have no ActiveWorkflow ledger
  // row, so `recordLlmUsage` never accrued run-level cost/tokens there — the only
  // record of the spend is the run's AgentTrace rows. Sum those so `/runs` shows
  // the real cost instead of $0/0 tokens. (SWE runs always have an ActiveWorkflow,
  // so this branch is skipped for them.) The summed cost is reused below for the
  // channel-budget ledger so `finalizeChannelTaskRun` doesn't re-aggregate.
  let channelTraceCostUsd: number | undefined;
  if (workflows.length === 0) {
    const traceTotals = await sumRunTraceUsage(runId);
    costUsdAccrued = traceTotals.costUsd;
    tokensInputTotal = traceTotals.inputTokens;
    tokensOutputTotal = traceTotals.outputTokens;
    channelTraceCostUsd = costUsdAccrued;
  }

  // P5: aggregate cost into OrgMonthlyUsage with Prisma's increment operator
  // (race-safe across concurrent finalizations). finalizeWorkflowRun is a Temporal
  // activity that can be retried, so we gate the write on the atomic
  // `updateMany` count instead of a stale pre-read. The denormalize update + org
  // upsert run in one transaction when an org is present. That makes the pair
  // atomic: a retry after commit sees endedAt set and count === 0; a retry after
  // rollback re-reads endedAt null and re-does both. runsCompleted counts only
  // SUCCESS; cost/tokens accrue for every terminal status (real spend).
  if (run?.endedAt != null) {
    return false;
  }

  // A `run.completed` callback (docs/run-callbacks.md), read now and inserted in the terminal
  // transaction below, so it is recorded exactly when — and only when — this call ends the run.
  // The reaper reaches here too, and a reaped run reports like any other: a caller waiting for
  // the outcome still wants it, however late.
  const completionCallback = run
    ? await runCallbackFor(run.workRequestId, run.workflowId, 'run.completed')
    : null;
  const completionPullRequestUrl =
    completionCallback && run ? await runPullRequestUrl(run.workflowId) : null;
  const completionDelivery = (endedWith: string, endedAt: Date) =>
    completionCallback && run
      ? callbackDeliveryRow({
          run: {
            costUsd: costUsdAccrued,
            endedAt,
            id: runId,
            pullRequestUrl: completionPullRequestUrl,
            startedAt: run.startedAt,
            status: endedWith,
            workflowId: run.workflowId,
            workRequestId: run.workRequestId,
          },
          target: completionCallback,
          type: 'run.completed',
        })
      : null;

  // An epic's work request targets no single connection, so an epic child
  // reaches its org through its own run's connection; a run with no connection
  // anywhere, through its own ledger row's repository, else through the org its
  // launch charged the request to (`billingOrgId`). The order
  // `readOrgMonthSpend` and `resolveBilledOrg` (the mid-run cap) also use, so a
  // run is billed to the org the cap counted it under.
  const placedByConnection = !!(run?.workRequest?.connectionId || run?.connectionId);
  let ledgerOrgId: string | null = null;
  if (!placedByConnection && run?.workflowId) {
    // The ledger row is read by workflow id whether or not it is linked to the
    // work request, as the cap guard reads it, so both find the same org.
    const ledger = await prisma.activeWorkflow.findFirst({
      select: { repository: { select: { team: { select: { orgId: true } } } } },
      where: { temporalWorkflowId: run.workflowId },
    });
    ledgerOrgId = ledger?.repository?.team?.orgId ?? null;
  }
  const orgId = billedOrgId({
    ledgerOrgId,
    requestBillingOrgId: run?.workRequest?.billingOrgId,
    requestConnectionId: run?.workRequest?.connectionId,
    requestOrgId: run?.workRequest?.connection?.team?.orgId,
    runConnectionId: run?.connectionId,
    runOrgId: run?.connection?.team?.orgId,
  });

  // A run the dashboard cancelled ends CANCELLED whatever the workflow reports
  // (`endWorkflowRun`), and everything below follows the status it ended with.
  const endedStatus = (o: EndRunOutcome) => (o === 'cancelled' ? 'CANCELLED' : status);
  // Write the terminal status back to the ActiveWorkflow row. Templates only
  // advance currentStatus through happy-path states, so without this a
  // failed/timed-out/cancelled run leaves its row "active" forever and the
  // dashboard KPIs drift. SUCCESS maps to COMPLETED (a no-op on specs that
  // already set it). SKIPPED, a terminate node ending the run without work, has
  // no ledger value of its own and maps to COMPLETED too: the execution ended
  // as designed, and a row left non-terminal would block a retry or a scheduled
  // fire of the request for ever. The run row keeps SKIPPED.
  const activeWorkflowStatus = (s: typeof status) =>
    s === 'SUCCESS' || s === 'SKIPPED' ? 'COMPLETED' : s;

  const terminalUpdate = {
    contextSnapshot: contextSnapshot as object | undefined,
    costUsdAccrued,
    endedAt: new Date(),
    hadHumanStep,
    hasError,
    outcomeType: firstConnectionType ?? null,
    status,
    tokensInputTotal,
    tokensOutputTotal,
    wasAutonomous,
  };

  let outcome: EndRunOutcome;
  if (orgId) {
    // Always the month of finalization, whoever finalizes: the cap counts an
    // unfinalized run's spend in the current month whenever it started
    // (`orgMonthSpend`), so billing it anywhere else would move spend out of the
    // figure the cap reads. A run that crosses a month boundary, or is reaped
    // late, lands wholly in the month it ends in; splitting it would need
    // per-call timestamps on the ledger.
    const yearMonth = currentYearMonth();
    outcome = await prisma.$transaction(async (tx) => {
      // CLAUDE.md §7 exception: a transaction-scoped advisory lock serialises
      // concurrent finalisations for one org; Prisma has no API for it.
      // `$executeRaw`, not `$queryRaw`: the lock function returns void, which
      // the Prisma 7 driver adapter cannot deserialise as a result column.
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(${orgId}, 0))
      `;
      const ended = await endWorkflowRun(tx, runId, terminalUpdate);
      if (ended === 'alreadyEnded') {
        return ended; // already finalized by a concurrent attempt
      }
      const endedWith = endedStatus(ended);
      await enqueueReviewLaunchIntents(
        tx,
        {
          connectionId: run?.connectionId ?? run?.workRequest?.connectionId,
          id: runId,
          orgId: (run?.connection ?? run?.workRequest?.connection)?.team?.orgId,
          reviewOfRunId: run?.reviewOfRunId,
          teamId: (run?.connection ?? run?.workRequest?.connection)?.team?.id,
          templateId: run?.templateId ?? '',
          templateKind: run?.template?.kind,
        },
        endedWith
      );
      const delivery = completionDelivery(endedWith, terminalUpdate.endedAt);
      if (delivery) {
        await insertCallbackDelivery(tx, delivery);
      }
      const terminalStatus = activeWorkflowStatus(endedWith);
      if (terminalStatus && run?.workflowId) {
        await tx.activeWorkflow.updateMany({
          data: { currentStatus: terminalStatus },
          where: { temporalWorkflowId: run.workflowId },
        });
      }
      const runsIncrement = endedWith === 'SUCCESS' ? 1 : 0;
      await tx.orgMonthlyUsage.upsert({
        create: {
          costUsdAccrued,
          orgId,
          runsCompleted: runsIncrement,
          tokensInput: tokensInputTotal,
          tokensOutput: tokensOutputTotal,
          yearMonth,
        },
        update: {
          costUsdAccrued: { increment: costUsdAccrued },
          runsCompleted: { increment: runsIncrement },
          tokensInput: { increment: tokensInputTotal },
          tokensOutput: { increment: tokensOutputTotal },
        },
        where: { orgId_yearMonth: { orgId, yearMonth } },
      });
      return ended;
    });
  } else {
    outcome = await prisma.$transaction(async (tx) => {
      const ended = await endWorkflowRun(tx, runId, terminalUpdate);
      if (ended === 'alreadyEnded') {
        return ended; // already finalized by a concurrent attempt
      }
      const delivery = completionDelivery(endedStatus(ended), terminalUpdate.endedAt);
      await enqueueReviewLaunchIntents(
        tx,
        {
          connectionId: run?.connectionId ?? run?.workRequest?.connectionId,
          id: runId,
          reviewOfRunId: run?.reviewOfRunId,
          templateId: run?.templateId ?? '',
          templateKind: run?.template?.kind,
        },
        endedStatus(ended)
      );
      if (delivery) {
        await insertCallbackDelivery(tx, delivery);
      }
      const terminalStatus = activeWorkflowStatus(endedStatus(ended));
      if (terminalStatus && run?.workflowId) {
        await tx.activeWorkflow.updateMany({
          data: { currentStatus: terminalStatus },
          where: { temporalWorkflowId: run.workflowId },
        });
      }
      return ended;
    });
  }

  if (outcome === 'alreadyEnded') {
    return false;
  }
  // Counted only by the attempt that finalized, so a retried activity cannot
  // double it — and not for a run the dashboard cancelled, which the cancel
  // route already counted.
  if (outcome === 'ended') {
    recordRunFinalized(status, source);
  }
  const finalStatus = endedStatus(outcome);

  // A child an orchestration started: record its structured result and tell the orchestrator.
  // Never throws, and the run is already ended.
  if (run?.orchestrationId) {
    await onOrchestrationRunFinalized(runId);
  }

  // A child a campaign started as an attempt: record its outcome and tell the campaign's
  // workflow. A no-op for every other run. Never throws, and the run is already ended.
  await onCampaignRunFinalized(runId);

  // The side effects below (Slack notifications + channel task finalization +
  // tracker sync) are non-idempotent. Only fire them when we actually finalized
  // the run above, and each one is best-effort: the run is already ended, so a
  // retry after a throw here would stop at `alreadyEnded` and fire none of them.
  // Channel-task runs own their terminal in-thread report (finalizeChannelTaskRun
  // below — opt-in-independent, exactly one message). Skip the generic
  // run-complete notification for them: the CODE route resolves a real
  // team-via-connection, so notifySlackRunComplete would otherwise post a SECOND,
  // redundant completion message into the SAME thread (double-post). For ordinary
  // SWE runs this still fires (gated on the team's `slackNotifySuccess` opt-in).
  const channelTaskPayload = readChannelTaskPayload(run?.workRequest?.payload);
  // An agent run started from Slack reports by editing its own status message (below), so the
  // generic run-complete notice would be a second message in the same thread. Read again now the
  // run is ended: the gateway records the message after the launch returns, and a short run can
  // have been read above before it did (the gateway edits it itself when it finds the run ended).
  const slackStatusBinding = run?.workRequest
    ? ((await readSlackAgentRunStatusBinding(run.workRequestId)) ?? run.workRequest)
    : null;
  const slackStatusMessage = Boolean(slackStatusBinding?.slackStatusTs);
  if (!channelTaskPayload && !slackStatusMessage && notify) {
    await notifySlackRunComplete({ runId, status: finalStatus });
  }

  // Channel assistant (Phase A): for a channel-launched task run, (a) accrue its
  // cost to the channel's monthly budget (from the run's AgentTrace rows; for the
  // code route that is a SEPARATE ledger from the OrgMonthlyUsage the connection
  // path already billed — different tables, not a double-count) and (b) report
  // the result back into the originating thread REGARDLESS of the team success
  // opt-in (these runs are user-requested in-thread). Both best-effort. We pass the
  // already-summed trace cost (general route) + the in-hand contextSnapshot so it
  // re-reads neither.
  await finalizeChannelTaskRun(runId, finalStatus, run?.workRequest, channelTaskPayload, {
    contextSnapshot,
    endedAt: terminalUpdate.endedAt,
    report: notify,
    startedAt: run?.startedAt,
    traceCostUsd: channelTraceCostUsd,
  });

  // An agent run started from Slack: edit its status message with the outcome. Best-effort.
  if (slackStatusMessage) {
    await updateSlackAgentRunStatus({
      contextSnapshot,
      report: notify,
      status: finalStatus,
      workRequest: run?.workRequest ? { ...run.workRequest, ...slackStatusBinding } : null,
      workRequestId: run?.workRequestId,
    });
  }

  // Best-effort tracker sync on workflow terminal status. The run is already
  // ended: a throw here would retry the activity into the `alreadyEnded` early
  // return, so the sync would be lost either way — it is logged instead.
  const externalTicketId = run?.workRequest?.externalTicketId;
  if (
    notify &&
    externalTicketId &&
    isTrackerTicket(run?.workRequest) &&
    (finalStatus === 'SUCCESS' || finalStatus === 'FAILED' || finalStatus === 'TIMED_OUT')
  ) {
    try {
      const trackerConfig = await resolveIssueTrackerConfig();
      const event: TrackerWriteback['event'] =
        finalStatus === 'SUCCESS' ? 'workflow_completed' : 'workflow_failed';
      const trackerEvent: TrackerSyncEvent =
        event === 'workflow_completed'
          ? { issueId: externalTicketId, type: event }
          : {
              issueId: externalTicketId,
              summary: `Workflow ended with status: ${finalStatus}`,
              type: event,
            };
      let wrote: boolean | undefined;
      let provider: TrackerWriteback['provider'];
      const failure = await syncTrackerOnEvent(trackerEvent, trackerConfig, {
        launcher: currentRunLauncherId,
        onOutcome: (outcome) => {
          wrote = outcome.wrote;
          provider = outcome.provider;
        },
        runInputId: run?.workRequestId,
        warn: logWarn,
      });
      await recordTrackerSync(trackerEvent, failure, wrote);
      // Either event writes to the ticket (a failed run comments, a finished one moves its status
      // and links its PR), and the sync resolves the first write the tracker refused: say so.
      if (failure) {
        await recordTrackerWriteback(runId, { event, failure, ...(provider ? { provider } : {}) });
      }
    } catch (err) {
      logError(`[finalizeRun] tracker sync failed for run ${runId}:`, {
        err: err instanceof Error ? err.message : err,
        runId,
      });
    }
  }
  return true;
}

/**
 * Stamp the write the tracker refused onto the run's snapshot, so the run page can say the
 * ticket was not updated. Merges into the snapshot the run was ended with, read back from the
 * row (the terminal write skips the column when the run ended with none). Never throws: the run
 * is already finalized.
 */
async function recordTrackerWriteback(
  runId: string,
  trackerWriteback: TrackerWriteback
): Promise<void> {
  try {
    const row = await prisma.workflowRun.findUnique({
      select: { contextSnapshot: true },
      where: { id: runId },
    });
    const held = row?.contextSnapshot;
    await prisma.workflowRun.update({
      data: {
        contextSnapshot: {
          ...(typeof held === 'object' && held !== null && !Array.isArray(held) ? held : {}),
          trackerWriteback,
        },
      },
      where: { id: runId },
    });
  } catch (err) {
    logError(`[finalizeRun] could not record the tracker write-back failure for run ${runId}:`, {
      err: err instanceof Error ? err.message : err,
      runId,
    });
  }
}

/** Shape of the `payload` we stamp onto a channel-task RunInput. */
interface ChannelTaskPayload {
  kind?: string;
  channelId?: string;
  title?: string;
}

/**
 * Narrow a RunInput `payload` to a channel-task payload — returns it only when
 * `kind === 'channel-task'` and a `channelId` is present, else `null`. Shared by
 * `finalizeWorkflowRun` (to suppress the duplicate run-complete notification) and
 * `finalizeChannelTaskRun` so the channel-task discriminant is parsed once.
 */
function readChannelTaskPayload(payload: unknown): ChannelTaskPayload | null {
  const p = (payload ?? null) as ChannelTaskPayload | null;
  if (p?.kind !== 'channel-task' || !p.channelId) {
    return null;
  }
  return p;
}

/** Max chars of the agent's result text posted back to the thread. */
const CHANNEL_TASK_RESULT_MAX = 3500;

/**
 * Channel assistant (Phase A): finalize the channel-specific side effects of a
 * channel-launched task run. No-ops for any non-channel run (the common SWE
 * path). Both steps are best-effort + wrapped so they never fail the finalize.
 *
 *  1. Accrue the run's total cost to `ChannelMonthlyUsage` (the per-channel
 *     budget ledger). The cost lives in the run's AgentTrace rows — channel
 *     tasks have no ActiveWorkflow, so `recordLlmUsage` never wrote a run-level
 *     ledger row, and there's no connection→org link, so OrgMonthlyUsage was not
 *     touched either (no double-count).
 *  2. Post the run's result back into the originating Slack thread regardless of
 *     `Team.slackNotifySuccess` — these runs are explicitly user-requested
 *     in-thread, so they always report.
 */
async function finalizeChannelTaskRun(
  runId: string,
  status: 'SUCCESS' | 'FAILED' | 'TIMED_OUT' | 'SKIPPED' | 'CANCELLED',
  workRequest:
    | {
        slackChannelId: string | null;
        slackMessageTs: string | null;
      }
    | null
    | undefined,
  payload: ChannelTaskPayload | null,
  ctx: {
    contextSnapshot: unknown;
    report: boolean;
    traceCostUsd: number | undefined;
    startedAt?: Date | null | undefined;
    endedAt?: Date | null | undefined;
  }
): Promise<void> {
  // `payload` is the already-narrowed channel-task discriminant from
  // `finalizeWorkflowRun` (`readChannelTaskPayload`). Null → not a channel task.
  if (!payload?.channelId) {
    return;
  }
  const channelId = payload.channelId;

  // 1. Accrue cost to the channel ledger. `finalizeWorkflowRun` already summed the
  //    run's AgentTrace cost for the repo-less general route (passed as
  //    `traceCostUsd`); reuse it rather than re-aggregating. The code route bills
  //    OrgMonthlyUsage via its connection path, so here we sum its AgentTrace cost
  //    once for the SEPARATE channel ledger (a different table, not a double-count).
  try {
    const costUsd =
      ctx.traceCostUsd ??
      (
        await runUnscoped('scoped by the run being finalized', ['AgentTrace'], () =>
          prisma.agentTrace.aggregate({ _sum: { costUsd: true }, where: { runId } })
        )
      )._sum.costUsd ??
      0;
    await accrueChannelUsage(channelId, costUsd);
  } catch (err) {
    logError(`[finalizeChannelTaskRun] failed to accrue channel usage for ${channelId}:`, {
      channelId,
      err: err instanceof Error ? err.message : err,
    });
  }

  // 2. Report the result back into the originating thread (opt-in-independent).
  //    Not for a run the reaper ended: the accrual above is billing, this is a
  //    notice the user would meet long after the fact.
  if (!ctx.report) {
    return;
  }
  const slackChannelId = workRequest?.slackChannelId;
  const threadTs = workRequest?.slackMessageTs;
  if (!slackChannelId || !threadTs) {
    return;
  }
  try {
    const reason = status === 'FAILED' ? await priceRefusalReason(runId) : undefined;
    const text = buildChannelTaskResultText(ctx.contextSnapshot, status, payload.title, reason);
    // A card (headline, the result, status/duration/cost, an Open run link) when it validates; the
    // plain text report it always was otherwise, so a refused card never costs the thread its
    // result.
    const webUrl = resolveWebUrl();
    let card: ReturnType<typeof buildTaskResultCard> = null;
    try {
      card = buildTaskResultCard({
        costUsd: ctx.traceCostUsd,
        dashboardHost: new URL(webUrl).host,
        endedAt: ctx.endedAt,
        fallbackText: text,
        reason,
        resultText: channelTaskResultText(ctx.contextSnapshot),
        runUrl: `${webUrl.replace(/\/+$/, '')}/runs/${encodeURIComponent(runId)}`,
        startedAt: ctx.startedAt,
        status,
        title: payload.title,
      });
    } catch {
      // An unparseable WEB_URL: no card, plain text.
    }
    await postSlackThreadMessage(slackChannelId, threadTs, card?.text ?? text, card?.blocks);
  } catch (err) {
    // Best-effort: a Slack failure must not fail the finalize.
    logError(`[finalizeChannelTaskRun] failed to post result for channel ${channelId}:`, {
      channelId,
      err: err instanceof Error ? err.message : err,
    });
  }
}

const PRICE_REFUSAL_PREFIXES = ['MODEL_UNPRICED: ', 'MODEL_PRICE_UNAVAILABLE: '];

/**
 * The reason a task failed when the cause was a refused model call (no price
 * under the channel's USD cap), read from the failed step the interpreter
 * recorded as `<TYPE>: <message>`; otherwise nothing. Best-effort: a lookup
 * failure leaves the generic line.
 */
async function priceRefusalReason(runId: string): Promise<string | undefined> {
  try {
    const step = await prisma.workflowStep.findFirst({
      orderBy: { endedAt: 'desc' },
      select: { error: true },
      where: {
        OR: PRICE_REFUSAL_PREFIXES.map((p) => ({ error: { startsWith: p } })),
        runId,
        status: 'FAILED',
      },
    });
    const error = step?.error;
    const prefix = error ? PRICE_REFUSAL_PREFIXES.find((p) => error.startsWith(p)) : undefined;
    return error && prefix ? error.slice(prefix.length) : undefined;
  } catch {
    return undefined;
  }
}

/** The agent's answer text from a task run's context snapshot, or `''` when it produced none. */
function channelTaskResultText(contextSnapshot: unknown): string {
  const snapshot = (contextSnapshot ?? null) as {
    nodes?: {
      composite?: { output?: { text?: unknown } };
      task?: { output?: { text?: unknown } };
    };
  } | null;
  const out = snapshot?.nodes?.composite?.output?.text ?? snapshot?.nodes?.task?.output?.text;
  return typeof out === 'string' ? out.trim() : '';
}

/**
 * Build the in-thread result message for a finished channel task. On SUCCESS we
 * surface the general-route agent's text result from the in-hand `contextSnapshot`.
 * The Channel Task spec has two answer-producing shapes: the decompose path ends at
 * the `composite` step node (`runChannelSubtasks`), the single-agent path at `task` —
 * read `composite` first, falling back to `task`. When neither is present — the code
 * route (a SWE run with different node ids) or an empty answer — we post a plain
 * completion line. The code route's PR link is already threaded into the conversation
 * by `notifySlackPrReady` at PR-open time, so we don't re-surface it here. Non-success
 * statuses get a short failure note. Truncated to {@link CHANNEL_TASK_RESULT_MAX} chars.
 */
export function buildChannelTaskResultText(
  contextSnapshot: unknown,
  status: 'SUCCESS' | 'FAILED' | 'TIMED_OUT' | 'SKIPPED' | 'CANCELLED',
  title: string | undefined,
  reason?: string
): string {
  const titleLine = title ? ` *${escapeSlackText(title)}*` : '';
  if (status !== 'SUCCESS') {
    const why = reason ? ` ${reason}` : '';
    return `:rotating_light: Task${titleLine} finished with status *${status}*.${why}`;
  }

  const resultText = channelTaskResultText(contextSnapshot);

  if (!resultText) {
    return `:white_check_mark: Task${titleLine} is done.`;
  }
  const body =
    resultText.length > CHANNEL_TASK_RESULT_MAX
      ? `${resultText.slice(0, CHANNEL_TASK_RESULT_MAX)}…`
      : resultText;
  return `:white_check_mark: Task${titleLine} is done:\n\n${body}`;
}

/**
 * Retire the launch record of a run whose setup failed before it began.
 *
 * A launch that claims its ledger row before starting (a PRD child, and every gateway launch
 * that writes its row first) would otherwise leave that row in `STARTING` forever: the run
 * never came into existence, so nothing else will move the row on, and the allocator counts a
 * nonterminal row as live work for that ticket — a reservation nothing will release.
 *
 * Scoped to the row that is still `STARTING` and names this execution's workflow id and work
 * request, so it can neither touch another submission's row nor overwrite a status a real run
 * already set. The request and repository stay linked for later recovery. It does not check
 * Temporal's run id (`ActiveWorkflow` has none) and takes its ids from the caller, so it is only
 * as precise as the callers: this activity's own `{ error }` returns, and `RunnableWorkflow`,
 * which passes its own `workflowInfo().workflowId` and recorded request.
 *
 * Called from this activity's own `{ error }` returns, and from the workflow when setup threw
 * on every retry (see `RunnableWorkflow`), which is the case an activity cannot detect itself
 * — it cannot know it is the last attempt.
 */
export async function retireFailedLaunch(input: {
  workflowId: string;
  workRequestId?: string | null;
}): Promise<void> {
  if (!input.workRequestId) {
    return;
  }
  await prisma.activeWorkflow.updateMany({
    data: { currentStatus: 'FAILED' },
    where: {
      currentStatus: 'STARTING',
      temporalWorkflowId: input.workflowId,
      workRequestId: input.workRequestId,
    },
  });
}

/**
 * Retire the ledger row of a Planned Run launch the pin refused (an unapproved, expired, tampered
 * or already-launched plan, or a launcher who lost access).
 *
 * The gateway writes that row as `IMPLEMENTING` in the same transaction as the work request, so
 * `retireFailedLaunch` (which retires only `STARTING`) leaves it behind: a nonterminal row that
 * counts as live work for the repository and, for a library-agent plan, as an agent-run
 * concurrency slot, until a reconciler notices the workflow is gone. Only a refusal retires it
 * (`PLANNED_RUN_REFUSED`): any other error is retried by Temporal and the row must survive that.
 * Scoped to the row naming this execution's workflow id and work request.
 */
export async function retireRefusedPlannedLaunch(
  input: { workflowId: string; workRequestId?: string | null },
  err: unknown
): Promise<void> {
  if ((err as { type?: unknown } | null)?.type !== PLANNED_RUN_REFUSAL_TYPE) {
    return;
  }
  if (!input.workRequestId) {
    return;
  }
  await prisma.activeWorkflow.updateMany({
    data: { currentStatus: 'FAILED' },
    where: {
      currentStatus: { in: ['STARTING', 'IMPLEMENTING'] },
      temporalWorkflowId: input.workflowId,
      workRequestId: input.workRequestId,
    },
  });
}

/**
 * The repository has no active default workflow template anywhere it could
 * inherit one from.
 *
 * A distinct type because callers treat this as a deliberate skip — there is
 * nothing to run for this repository — while every other failure from
 * {@link resolveTemplateForRepo} is a database or configuration fault that must
 * fail the activity. A bare `catch` cannot tell those apart, which is how a
 * connection failure became "this story was submitted" with nothing started.
 */
export class NoTemplateForRepoError extends Error {}

export async function resolveTemplateForRepo(
  repoId: string
): Promise<{ templateId: string; templateVersion: number }> {
  const repo = await prisma.connection.findUniqueOrThrow({
    select: { teamId: true },
    where: { id: repoId },
  });

  const teamTpl = await prisma.workflowTemplate.findFirst({
    orderBy: [{ activeVersion: 'desc' }, { updatedAt: 'desc' }],
    where: { isDefault: true, status: 'ACTIVE', teamId: repo.teamId },
  });
  const tpl =
    teamTpl ??
    (await prisma.workflowTemplate.findFirst({
      orderBy: [{ activeVersion: 'desc' }, { updatedAt: 'desc' }],
      where: { isDefault: true, status: 'ACTIVE', teamId: null },
    }));

  if (!tpl?.activeVersion) {
    throw new NoTemplateForRepoError(
      `no active default workflow template for repo ${repoId} (team ${repo.teamId}). Run \`yarn db:seed\`.`
    );
  }
  return { templateId: tpl.id, templateVersion: tpl.activeVersion };
}
