import { randomBytes } from 'node:crypto';
import { resolveSettings } from '@auto-swe/shared/config';
import { prisma } from '@auto-swe/shared/db';
import {
  ADVERSARY_TOOL_STEPS_DEFAULT,
  type AdversaryFinding,
  AGENT_RUN_MAX_OUTPUT_DIFF_CHARS,
  AGENT_RUN_MAX_TEXT_CHARS,
  AGENT_RUN_MAX_VERSION_FALLBACKS,
  AGENT_RUN_TEMPLATE_NAME,
  AGENT_RUN_TEMPLATE_ORIGIN,
  type AgentRunAdversaryOutcome,
  type AgentRunAdversaryRequest,
  type AgentRunModelFallback,
  AgentRunPayloadSchema,
  type AgentRunVersionFallback,
  clampToCeiling,
  isLaunchableAgentKey,
  isSelectableModel,
  MULTI_MODEL_ERROR_CODES,
} from '@auto-swe/shared/lib/agentRun';
import { type AdmissionDecision, decideAdmission } from '@auto-swe/shared/lib/agentRunAdmission';
import { executorImageFor } from '@auto-swe/shared/lib/executorImage';
import type { NeedsInputQuestion } from '@auto-swe/shared/lib/needsInput';
import type { PreviewConfigSchema } from '@auto-swe/shared/lib/previewConfig';
import { clampPullRequestTitle } from '@auto-swe/shared/lib/pullRequest';
import { resolveWorkflowDefaults } from '@auto-swe/shared/lib/systemConfig';
import { workBranchOf } from '@auto-swe/shared/lib/workflowId';
import type { FileChange, RepoWorkRequest } from '@auto-swe/shared/types/workflow';
import { ApplicationFailure } from '@temporalio/activity';
import {
  grantedWorkspaceToolIds,
  grantsBrowserTool,
  selectAgentRunTools,
} from '../agents/agentRunTools.js';
import { BrowserToolset, createMastraBrowserTools } from '../agents/browserTools.js';
import type { BoundHarness } from '../agents/harness/registry.js';
import { HARNESSES } from '../agents/harnessRegistry.js';
import { runImplementerTurn } from '../agents/implementerRuntime.js';
import { buildKnowledgeTools } from '../agents/knowledgeTools.js';
import { toMastraTools } from '../agents/mastraTool.js';
import { loadMcpTools } from '../agents/mcpTools.js';
import { readWorkspaceRepoContext, repoContextBlock } from '../agents/repoContext.js';
import { workerToolsFor } from '../agents/sessionTools.js';
import { buildWorkspaceTools } from '../agents/workspaceTools.js';
import {
  currentTemporalRunId,
  currentWorkflowId,
  persistActivityTrace,
  startTraceFlushing,
  traceWorkspacePreparation,
} from '../lib/activityContext.js';
import { logWarn } from '../lib/activityLog.js';
import { markDeliveredFindings } from '../lib/adversaryFindings.js';
import {
  type AgentRunLauncher,
  type AgentRunMcpPlan,
  agentRunLauncherOf,
  assertAgentRunMayPush,
  planAgentRunMcp,
} from '../lib/agentRunLauncherGuards.js';
import { loadLiveAgentRunSlots } from '../lib/agentRunSlots.js';
import { AgentTracer, redactString } from '../lib/agentTracer.js';
import { boundToolKeys } from '../lib/boundToolKeys.js';
import { parseAgentRef } from '../lib/config/agentRef.js';
import type { AgentResolution } from '../lib/config/agentResolutions.js';
import {
  type ResolvedAgent,
  resolveAgent,
  withModelOverride,
} from '../lib/config/agentResolver.js';
import { resolveAgentRuntime } from '../lib/config/agentRuntime.js';
import { type AgentTools, composeAgentPrompt, resolveAgentSpec } from '../lib/config/agentSpec.js';
import { currentRequestContext } from '../lib/config/contextLookup.js';
import {
  type ResolvedHarnessProfile,
  resolveProfileForRuntime,
} from '../lib/config/harnessProfile.js';
import type { McpConnectionTarget } from '../lib/config/mcpConnection.js';
import { ConfigMissingError } from '../lib/config/resolver.js';
import type { ModelBackedAgentKey, ResolveCtx } from '../lib/config/types.js';
import type { AgentConnectionTenant } from '../lib/connectionAccess.js';
import { assertBudgetAvailable } from '../lib/costTracking.js';
import { resolveRunEgressPolicy } from '../lib/egressWiring.js';
import { throwIfActivityCancelled, withHeartbeat } from '../lib/execUtils.js';
import {
  inheritedFallbacks,
  type OriginalRunPins,
  recordedRowIds,
  reproducedRunPins,
} from '../lib/followUpReproduction.js';
import { knowledgeBasePromptBlock } from '../lib/knowledgeBasePrompt.js';
import { withMcpApproval } from '../lib/mcpApproval.js';
import { adversarySameFamily } from '../lib/modelFamilyNote.js';
import { childOrchestrationIdOf } from '../lib/orchestrationChildren.js';
import {
  carriedUsage,
  checkSurfaceState,
  cloneCredentialSecrets,
  type NeedsInputResult,
  type PauseOptions,
  pausable,
  pauseForInput,
  readResumeInput,
  readSurfaceState,
  restoreForResume,
  resumeCheckoutSha,
  resumeMessage,
} from '../lib/pauseResume.js';
import { resolvePreviewFromScm } from '../lib/repoConfigResolver.js';
import { requireRepoId } from '../lib/requireRepoId.js';
import { resolveRunBaseBranch } from '../lib/runBaseBranch.js';
import { withRunDetection } from '../lib/runDetection.js';
import { loadRunKnowledgeBases } from '../lib/runKnowledgeBases.js';
import { currentRunLauncherId } from '../lib/runLauncher.js';
import { createSteeringPrepareStep } from '../lib/runSteering.js';
import { getScmProvider, toRepoRef } from '../lib/scm/index.js';
import { DraftPullRequestUnsupportedError } from '../lib/scm/types.js';
import { storedFixInput } from '../lib/storedAgentChange.js';
import { applyStoredPatch } from '../lib/storedPatch.js';
import { assertModelPricedForUsdCap } from '../lib/usdCapGuard.js';
import {
  AdversaryChunkError,
  AdversaryPauseStateSchema,
  type AdversaryPlan,
  adversaryDiffTooLarge,
  adversaryPrSection,
  bindResolvedModel,
  type FollowUpAdversary,
  findingsForPauseState,
  outcomeFindings,
  outcomeSummary,
  planAdversary,
  planFollowUpModels,
  revisionPrompt,
} from './agentRunAdversary.js';
import {
  commitTrustedTree,
  gateTrustedCommit,
  importAgentTree,
  pushGatedCommit,
} from './agentRunFinalize.js';
import { AdversaryReviewSession, type RoundResult } from './agentRunGrounding.js';
import { renderTemplate } from './createOrUpdatePullRequest.js';
import { resolvePrTitle } from './prTitle.js';
import { runAgent } from './runAgent.js';
import { runRepolessAgent } from './runRepolessAgentTask.js';
import { parseDiffToFileChanges } from './utils.js';
import { createWorkspace, shellQuote, type Workspace } from './workspace.js';

export interface RunAgentTaskInput extends PauseOptions {
  knowledgeBases?: boolean;
  /** The run's request: `payload` carries the launch parameters, `description` the prompt. */
  request: RepoWorkRequest;
}

export interface RunAgentTaskResult {
  agent: string;
  /** The agent's final text, redacted and truncated. */
  text: string;
  stoppedReason?: 'max_steps' | 'wall_clock';
  deliver: 'none' | 'branch' | 'draft_pr';
  /** The change as a diff, capped. For `deliver: none` it is the agent's own view and unverified. */
  diff: string;
  diffTruncated: boolean;
  /** False when the diff came from the agent's container rather than the trusted one. */
  diffVerified: boolean;
  filesChanged: FileChange[];
  /** What happened at the gate: `passed` (published), `no_changes`, or `not_applicable` (deliver none). */
  gate: 'passed' | 'no_changes' | 'not_applicable';
  /** Parts the security gate read a large diff in (plus a cross-part pass); absent for one call. */
  gateParts?: number;
  /** `deliver: none` only: git could not produce the agent's diff, so `diff` is empty, not "no change". */
  diffUnreadable?: boolean;
  codeSecurityFindingCount: number;
  baseSha: string;
  branch?: string;
  headSha?: string;
  prNumber?: number;
  prUrl?: string;
  effective: { maxSteps: number; maxWallClockSeconds: number };
  steps?: number;
  costUsd?: number;
  /** The adversary's review of the run, when the run had an adversary. */
  adversary?: AgentRunAdversaryOutcome;
  /**
   * The Temporal run id of the execution that produced this result. A stored review fix reads it
   * from the step's outputs to reproduce that execution's recorded rows, runtimes and plugin
   * versions only, never a later execution's under the same workflow id.
   */
  executionRunId?: string;
}

const TICKET_RE = /^agent-[0-9a-f]{32}$/;

function refuse(message: string, type: string, details?: unknown): ApplicationFailure {
  return ApplicationFailure.nonRetryable(message, type, ...(details ? [details] : []));
}

/**
 * The internal step behind the hidden "Agent Run" system template: run one
 * library agent against one repository, optionally publishing what it wrote.
 *
 * It is the AUTHORITY for everything an agent run may do. The gateway checks the
 * same things for good error messages, but this template is reachable from other
 * launch paths (`/workflow-templates/:id/runs`, Slack, schedules, webhooks,
 * bundles), so nothing here assumes the gateway ran. Single attempt: a retry
 * would re-spend and could re-publish.
 */
export async function runAgentTask(
  input: RunAgentTaskInput & { allowPause?: undefined; resumeInput?: undefined }
): Promise<RunAgentTaskResult>;
export async function runAgentTask(
  input: RunAgentTaskInput
): Promise<RunAgentTaskResult | NeedsInputResult>;
export async function runAgentTask(
  input: RunAgentTaskInput
): Promise<RunAgentTaskResult | NeedsInputResult> {
  return withHeartbeat('runAgentTask', runAgentTaskImpl(input));
}

/**
 * What every caller hands the shared agent-run core: which agent (resolved at GLOBAL and
 * ORGANIZATION scope), on which repository, what the prompt and the branch pair are, which
 * ceilings were already decided, and whether the gated commit is pushed.
 */
export interface AgentTaskCoreInput extends PauseOptions {
  initialChange?: { baseSha: string; diff: string };
  knowledgeBases?: boolean;
  /** The `git_repo` connection row, with its installation. */
  repo: Parameters<typeof toRepoRef>[0] & {
    detectedStack?: unknown;
    executorImage?: string | null;
    /** `Connection.setup`; absent or null reads `.auto-swe/setup.yml`. */
    setup?: unknown;
    teamId: string | null;
  };
  /** The library agent key (already checked `isLaunchableAgentKey`). */
  key: string;
  /** The version the run pinned, when one was. */
  version?: number;
  /**
   * A follow-up's original run's version of `key` (its `key@version` ref, else its run-start
   * pin). Resolved in place of `version`, so the follow-up plans its adversary from the version
   * the original ran; when that version no longer resolves, `version` (or the current one) runs
   * instead and the fallback is recorded (`agent_run.version_fallback`, the outcome's
   * `versionFallbacks`).
   */
  originalVersion?: number;
  /**
   * A follow-up's original run's run-start agent pins (`WorkflowRun.agentVersions`). The
   * adversary resolves at its pin there, falling back to this run's own pin when that version no
   * longer resolves (recorded as for the worker). Unset: the adversary resolves at this run's pins.
   */
  originalPins?: Record<string, number>;
  /**
   * A follow-up's original run's record of the Agent rows it resolved
   * (`WorkflowRun.agentResolutions`). The worker and the adversary resolve their key's recorded
   * row by id, ahead of `originalVersion` and `originalPins`, so an ORGANIZATION override or an
   * agent created after the original run started is reproduced. A recorded row that no longer
   * resolves here (deactivated, deleted, or at a scope this run cannot reach) falls back to the
   * current resolution, recorded as a version fallback. A key with no record uses the pins.
   */
  originalResolutions?: Record<string, AgentResolution>;
  /**
   * What a follow-up reproduces of its original execution beside the rows: its runtimes and plugin
   * versions (into the resolve context, ahead of this run's own pins, unless the worker's row fell
   * back), whether the row record belonged to another execution (each side's fallback to the pins
   * is then recorded with `reason: 'execution_mismatch'`), and the pins it could not reproduce
   * (`agent_run.pin_fallback` events). See `followUpReproduction`.
   */
  originalRunPins?: OriginalRunPins;
  /** The run's agent/skill pinning, carried into the resolve context. */
  agentVersions?: ResolveCtx['agentVersions'];
  skillRevisions?: ResolveCtx['skillRevisions'];
  /** The tenant context the run resolved: ceilings and MCP scoping come from it. */
  baseCtx: ResolveCtx;
  effective: { maxSteps: number; maxWallClockSeconds: number };
  prompt: string;
  /** The branch the checkout is cut from and a fix is diffed against. */
  baseBranch: string;
  /** The branch the gated commit is pushed to. */
  branch: string;
  /**
   * The run's `WorkflowRun.id`, set only for a run an orchestration started: the Mastra loop
   * drains its undelivered steering messages at each step boundary.
   */
  steeringRunId?: string;
  /** The commit message of the gated commit. */
  commitMessage: string;
  /** The run's path scopes (a writer child); the push policy refuses any path outside them. */
  pathScopes?: readonly string[];
  /** The run is an orchestration child: scopes are mandatory for a delivering one. */
  orchestrated?: boolean;
  /** The run re-runs an orchestration's child as a standalone run; recorded as an event. */
  rerunOfOrchestrationId?: string;
  /**
   * Bind no MCP tool on either loop and record `agent.mcp_withheld`. For a run that has no
   * approval guard of its own but continues an orchestration child's work (its PR follow-up).
   */
  withholdMcp?: boolean;
  /**
   * Who the run acts for. A delivering run needs their push permission (`agentRun.requirePushPermission`),
   * checked before the clone and again before the push; the agent's MCP connection binds only when
   * they can reach it, else the run binds no MCP tool (`mcp: 'dropped_unreachable'`).
   */
  launcher: AgentRunLauncher;
  /** `push` delivers through the fresh trusted container; `none` reports the agent's own diff. */
  deliver: 'push' | 'none';
  /** Whether the gate lets the agent touch workflow files. */
  allowWorkflowChanges: boolean;
  /**
   * The launch's worker model, already checked against `models.selectableAllowlist`. Replaces
   * the resolved Agent's model before the price check and the harness bind. Set only by an
   * agent-run launch (`runAgentTask`).
   */
  modelOverride?: string;
  /**
   * Present for an agent-run launch and its follow-ups (a stored review fix, a PR-feedback run):
   * the run may have an adversary, which is planned from the resolved Agent version's pairing
   * and this request (its model already checked against the allowlist). A follow-up passes the
   * original launch's request with `followUp`, so a model that fell back keeps its adversary and
   * its rounds are never refused. Unset: no adversary.
   */
  adversary?: { request?: AgentRunAdversaryRequest; followUp?: FollowUpAdversary };
  /**
   * A follow-up's stored model overrides that are no longer allowed and fell back to the agent's
   * defaults: recorded as an `agent_run.model_fallback` event and on the adversary outcome.
   */
  modelFallbacks?: AgentRunModelFallback[];
  /**
   * Runs inside the core's try after a pushed commit, before the trace persists — the caller's
   * publish step (the agent run's draft pull request). Never called for `deliver: 'none'` or
   * a `no_changes` result.
   */
  afterPush?: (args: {
    adversary?: AgentRunAdversaryOutcome;
    branch: string;
    filesChanged: FileChange[];
    findingsCount: number;
    /** Parts the security gate read the diff in; above 1 a cross-part pass also ran. */
    gateParts: number;
    headSha: string;
    stoppedReason?: 'max_steps' | 'wall_clock';
    text: string;
    tracer: AgentTracer;
  }) => Promise<void>;
}

export interface AgentTaskCoreResult {
  /** The adversary's review, when the run had an adversary. */
  adversary?: AgentRunAdversaryOutcome;
  agent: string;
  baseSha: string;
  branch?: string;
  codeSecurityFindingCount: number;
  costUsd?: number;
  diff: string;
  diffTruncated: boolean;
  diffVerified: boolean;
  effective: { maxSteps: number; maxWallClockSeconds: number };
  filesChanged: FileChange[];
  gate: 'passed' | 'no_changes' | 'not_applicable';
  /** Parts the security gate read a large diff in (plus a cross-part pass); absent for one call. */
  gateParts?: number;
  /** `deliver: none` only: git could not produce the agent's diff, so `diff` is empty, not "no change". */
  diffUnreadable?: boolean;
  headSha?: string;
  /** The agent's MCP connection: bound, or dropped because the launcher cannot reach it. */
  mcp?: 'bound' | 'dropped_unreachable';
  /** Set when MCP narrowed the workspace's `open` egress to `restricted`. */
  mcpEgress?: 'restricted';
  steps?: number;
  stoppedReason?: 'max_steps' | 'wall_clock';
  text: string;
}

/**
 * The core of an agent task: resolve the agent (GLOBAL + ORGANIZATION only — the caller's
 * team must never shape it), pick its runtime, run it in a container it cannot push from,
 * then commit and gate what it wrote in a FRESH container and push the gated commit.
 * Who may call it at all is each caller's own check.
 */
export async function runAgentTaskCore(
  input: AgentTaskCoreInput & { allowPause?: undefined; resumeInput?: undefined }
): Promise<AgentTaskCoreResult>;
export async function runAgentTaskCore(
  input: AgentTaskCoreInput
): Promise<AgentTaskCoreResult | NeedsInputResult>;
export async function runAgentTaskCore(
  input: AgentTaskCoreInput
): Promise<AgentTaskCoreResult | NeedsInputResult> {
  const {
    key,
    version,
    baseCtx,
    effective,
    prompt,
    baseBranch,
    branch,
    commitMessage,
    deliver,
    allowWorkflowChanges,
  } = input;
  // Its callers load the row; the stack the run began with is read here, once, for both
  // workspaces below.
  const repo = await withRunDetection(input.repo);
  // No workflowTemplateId: an agent run's template is the hidden Agent Run one, which carries no overrides.
  const settingsCtx: ResolveCtx = { orgId: baseCtx.orgId, teamId: baseCtx.teamId };
  const settings = await resolveSettings(
    [
      'agentRun.adversaryMaxSteps',
      'agentRun.maxReviewedDiffChars',
      'workspace.agentRunAllowWorkflowChanges',
      'workspace.maxToolOutputChars',
    ],
    settingsCtx
  );
  // The largest diff the adversary reviews and the delivery gate reads, in parts above one call.
  const maxReviewedDiffChars = settings['agentRun.maxReviewedDiffChars'];
  const ctxPinning = (pin: number | undefined): ResolveCtx => ({
    agentVersions: {
      ...(baseCtx.agentVersions ?? {}),
      ...(pin !== undefined ? { [key]: pin } : {}),
    },
    orgId: baseCtx.orgId,
    skillRevisions: baseCtx.skillRevisions,
  });
  // The run after a pause: a state that is not this run's is refused before a clone.
  const resume = input.resumeInput ? readResumeInput(input.resumeInput) : undefined;
  if (resume) {
    checkSurfaceState(resume.resume, { agentKey: key, branch, kind: 'runAgentTask' });
  }
  // A follow-up resolves the Agent row its original run recorded, else the version it pinned; one
  // that no longer resolves falls back to this run's own resolution rather than failing the
  // follow-up.
  const versionFallbacks: AgentRunVersionFallback[] = [];
  const originalRow = input.originalResolutions?.[key];
  // Every row the original execution recorded (the worker, the adversary and the parents their
  // models are inherited from) resolves by id, each only while active and in reach of this ctx.
  const originalRowIds = recordedRowIds(input.originalResolutions);
  let agentCtx: ResolveCtx;
  let versionResolved: ResolvedAgent;
  if (originalRow) {
    agentCtx = { ...ctxPinning(version), agentRowIds: originalRowIds };
    try {
      versionResolved = await resolveAgent(key, agentCtx);
    } catch (err) {
      // The recorded row was found but cannot be resolved (a parent its model inherits from is
      // gone): the current resolution runs instead, as for a row that is gone itself.
      if (!(err instanceof ConfigMissingError)) {
        throw err;
      }
      agentCtx = ctxPinning(version);
      versionResolved = await resolveAgent(key, agentCtx);
    }
    if (versionResolved.id !== originalRow.id) {
      // The row did not resolve here, so the cascade answered: the same answer as without it.
      agentCtx = ctxPinning(version);
      versionFallbacks.push({
        key,
        requested: originalRow.version,
        resolved: versionResolved.version,
        side: 'worker',
      });
    } else {
      // The row reproduced; a parent its model is inherited from may not have.
      versionFallbacks.push(
        ...inheritedFallbacks(versionResolved, input.originalResolutions, 'worker')
      );
    }
  } else {
    agentCtx = ctxPinning(input.originalVersion ?? version);
    try {
      versionResolved = await resolveAgent(key, agentCtx);
    } catch (err) {
      if (
        input.originalVersion === undefined ||
        input.originalVersion === version ||
        !(err instanceof ConfigMissingError)
      ) {
        throw err;
      }
      agentCtx = ctxPinning(version);
      versionResolved = await resolveAgent(key, agentCtx);
      versionFallbacks.push({
        key,
        requested: input.originalVersion,
        resolved: versionResolved.version,
        side: 'worker',
      });
    }
    if (input.originalRunPins?.resolutionsMismatch) {
      // The original run's row record is another execution's: the pins answered instead.
      versionFallbacks.unshift({
        key,
        reason: 'execution_mismatch',
        resolved: versionResolved.version,
        side: 'worker',
      });
    }
  }
  // The launch's worker model replaces the version's own before anything reads it: the price
  // check, the harness bind and every step's pricing see the override.
  const resolved = input.modelOverride
    ? await withModelOverride(versionResolved, input.modelOverride, agentCtx)
    : versionResolved;
  // Before any container exists: an unpriced model under a USD cap is refused
  // here rather than after a clone (runAgent checks again before the call).
  await assertModelPricedForUsdCap(resolved.model.spec);
  // The adversary, for an agent-run launch: planned from this version's pairing, resolved at the
  // same GLOBAL + ORGANIZATION scope as the worker, its model overridden and priced, all before
  // a clone.
  const adversaryPlan = input.adversary
    ? planAdversary(versionResolved, input.adversary.request, input.adversary.followUp)
    : undefined;
  const adversary = adversaryPlan
    ? await resolveAdversary(adversaryPlan, agentCtx, {
        key,
        originalPins: input.originalPins,
        originalResolutions: input.originalResolutions,
        resolutionsMismatch: input.originalRunPins?.resolutionsMismatch === true,
        versionFallbacks,
      })
    : undefined;
  // The verifier the version names, resolved like the adversary (a follow-up reproduces its
  // recorded row) but always on its own model: a launch's adversary model is the adversary's. A
  // verifier that is the adversary's own key is the adversary, resolved and recorded once.
  const verifier =
    adversaryPlan?.verifierKey && adversary && adversaryPlan.verifierKey === adversaryPlan.agentKey
      ? adversary
      : adversaryPlan?.verifierKey && adversary
        ? await resolveAdversary(
            { agentKey: adversaryPlan.verifierKey },
            agentCtx,
            {
              key,
              originalPins: input.originalPins,
              originalResolutions: input.originalResolutions,
              resolutionsMismatch: input.originalRunPins?.resolutionsMismatch === true,
              versionFallbacks,
            },
            'verifier'
          )
        : undefined;
  // Advisory: both models of one family make the review less independent. Recorded on the
  // outcome and the PR body; never refuses or delays the run.
  const sameFamily = adversary
    ? await adversarySameFamily(resolved.model.spec, adversary.model.spec)
    : false;
  const verifierSameFamily =
    verifier === adversary
      ? sameFamily
      : verifier
        ? await adversarySameFamily(resolved.model.spec, verifier.model.spec)
        : false;
  // A follow-up runs on the loop and plugin versions its original execution ran with, unless the
  // worker's own row fell back (they belonged to that row): caller-supplied pins, ahead of this
  // run's own and never written back. What could not be reproduced is recorded below.
  const runPins = reproducedRunPins(
    input.originalRunPins,
    versionFallbacks.some((f) => f.side === 'worker' && f.key === key && !f.inheritedBy)
  );
  agentCtx = { ...agentCtx, ...runPins.ctx };
  // The Agent resolves without the owning team (agentCtx); the loop's setting is an enum with
  // nothing of the team's to expose, so it reads with the repository's owning team and the
  // run's pinned settings.
  const loop = await resolveAgentRuntime(key, agentCtx, 'agentRunSetting', {
    ...settingsCtx,
    pinnedSettings: baseCtx.pinnedSettings,
  });
  const harness =
    loop.runtime === 'mastra' ? undefined : bindHarness(loop.runtime, key, resolved, input);

  const repoRef = toRepoRef(repo);
  const scm = getScmProvider(repoRef);
  const { authedCloneUrl } = await scm.cloneCredentials(repoRef);
  let services: ReturnType<typeof PreviewConfigSchema.parse>['services'];
  if (grantsBrowserTool(resolved.toolKeys)) {
    const previewRow = await prisma.connection.findUnique({
      select: { previewConfig: true },
      where: { id: repo.id },
    });
    services = (
      await resolvePreviewFromScm({ ...repo, previewConfig: previewRow?.previewConfig }, baseBranch)
    )?.services;
  }

  // The run's pinned egress policy. The agent's container takes it as is. The trusted delivery
  // container runs no agent code (git commit, scan, push) and needs only the repository's git
  // host, so under any restricting policy it is locked to exactly that — `blocked` — rather than
  // inheriting the agent's proxy wiring; under `open` it is unchanged.
  // An MCP connection that binds narrows `open` to `restricted` (planAgentRunMcp, below).
  let egressPolicy = await resolveRunEgressPolicy(repo.teamId);

  const tracer = new AgentTracer();
  // Claude Code runs with the profile the Agent is bound to (or fails closed
  // without it, before any container exists); any other loop notes that the
  // profile was not applied.
  const profiles = await resolveProfileForRuntime({
    agentKey: key,
    ctx: agentCtx,
    resolved,
    runtime: loop.runtime,
    tracer,
  });
  let agentWs: Workspace | undefined;
  let trusted: Workspace | undefined;
  // The adversary's rounds: grounding, rulings and the best round's tree (agentRunGrounding.ts).
  let session: AdversaryReviewSession | undefined;
  // Each Mastra round hands over the close of the MCP client and browser it opened.
  const closers: Array<() => Promise<void>> = [];
  const stopTraceFlushing = startTraceFlushing(tracer, resolved.key);
  // The launcher's MCP reach, set below before any container exists.
  let mcpPlan: AgentRunMcpPlan | undefined;
  const mcpTenant = { ...settingsCtx, launcher: input.launcher };
  try {
    // Before any container exists: a delivering run's launcher must be able to push (asked again
    // before the push), and the agent's MCP binds only when the launcher can reach it.
    if (deliver === 'push') {
      await assertAgentRunMayPush({
        launcher: input.launcher,
        repo,
        settingsCtx,
        stage: 'start',
        tracer,
      });
    }
    mcpPlan = await planAgentRunMcp({
      agentCtx,
      egressPolicy,
      key,
      profiles,
      settingsCtx,
      tenant: mcpTenant,
      toolKeys: resolved.toolKeys,
      tracer,
      withhold: input.withholdMcp === true,
    });
    egressPolicy = mcpPlan.egressPolicy;
    // The agent's container is cloned with the credential (a private repo needs
    // it) but the credential is never written into it: origin is the clean URL
    // and only `gitAuthed` injects the header, which the agent run never calls
    // on this workspace.
    const references = await loadRunKnowledgeBases({
      knowledgeBases: input.knowledgeBases,
      repoId: repo.id,
      teamId: repo.teamId,
    });
    agentWs = await traceWorkspacePreparation(tracer, resolved.key, () =>
      createWorkspace(
        authedCloneUrl,
        branch,
        baseBranch,
        executorImageFor(repo),
        // A resumed run is cut from the commit its saved tree was taken against, not the branch tip.
        resumeCheckoutSha(resume) ?? input.initialChange?.baseSha,
        undefined,
        {
          ...(resumeCheckoutSha(resume) ? { trustedBaseBranch: baseBranch } : {}),
          detectedStack: repo.detectedStack,
          egressPolicy,
          knowledgeBaseSnapshotIds: references.snapshotIds,
          knowledgeBases: references.checkouts,
          repoSetup: { connectionId: repo.id, defer: true, field: repo.setup },
          services,
          teamId: repo.teamId,
          toolsFor: { connectionId: repo.id },
        }
      )
    );
    await agentWs.finishSetup?.();
    const baseSha = (await agentWs.exec('git rev-parse HEAD')).trim();
    // Only now: the repository's setup command runs its own code, which on a run built on an
    // earlier agent's branch includes what that agent pushed. The commit the change is measured
    // from is recorded above, so that code cannot choose it.
    await agentWs.runSetup?.();
    if (input.initialChange) {
      if (deliver !== 'none') {
        throw refuse('Stored fixes cannot publish a branch', 'REVIEW_FIX_INVALID');
      }
      await applyStoredPatch(agentWs, input.initialChange);
    }

    tracer.addActivityEvent({
      name: 'agent.runtime',
      outputJson: {
        agentKey: key,
        egressPolicy: agentWs.egressPolicy,
        runtime: loop.runtime,
        setupEgressPolicy: agentWs.setupEgressPolicy,
        source: loop.source,
      },
    });
    if (input.rerunOfOrchestrationId) {
      tracer.addActivityEvent({
        name: 'agent_run.rerun_of_orchestration',
        outputJson: { orchestrationId: input.rerunOfOrchestrationId },
      });
    }
    if (input.withholdMcp) {
      tracer.addActivityEvent({
        name: 'agent.mcp_withheld',
        outputJson: { reason: 'orchestration_followup' },
      });
    }
    for (const fallback of versionFallbacks) {
      logWarn('follow-up agent version no longer resolves; using the current version', {
        ...fallback,
      });
      tracer.addActivityEvent({ name: 'agent_run.version_fallback', outputJson: fallback });
    }
    for (const fallback of runPins.fallbacks) {
      logWarn('follow-up could not reproduce the original run’s pins; using this run’s own', {
        ...fallback,
      });
      tracer.addActivityEvent({ name: 'agent_run.pin_fallback', outputJson: fallback });
    }
    for (const fallback of input.modelFallbacks ?? []) {
      logWarn('follow-up model override no longer allowed; using the agent default', {
        requested: fallback.requested,
        side: fallback.side,
      });
      tracer.addActivityEvent({
        name: 'agent_run.model_fallback',
        outputJson: {
          modelSpec: fallback.side === 'worker' ? resolved.model.spec : adversary?.model.spec,
          requested: fallback.requested,
          side: fallback.side,
        },
      });
    }
    // The paused run's tree goes back into the agent's container before its first turn;
    // delivery still judges it from a fresh container, as for any run.
    if (resume) {
      await restoreForResume({
        resume,
        surface: 'runAgentTask',
        tracer,
        workspace: agentWs,
      });
    }
    // The caps cover the whole run, not each round: what earlier rounds used is carried in
    // the saved state and taken off here. Spent already, the loop still gets the smallest
    // budget (one step, one second) and stops at once with its stopped reason. That floor
    // can overshoot a cap by at most the pause limit's rounds plus one (one step each).
    const used = carriedUsage(resume);
    const loopStartedAt = Date.now();
    // One deadline for every round: the adversary's revisions share the run's wall clock.
    const deadline = AbortSignal.timeout(
      Math.max(1000, effective.maxWallClockSeconds * 1000 - used.elapsedMs)
    );
    const loopInput: AgentLoopInput = {
      ...pausable(input.allowPause, loop.runtime),
      agentCtx,
      deadline,
      key,
      maxSteps: Math.max(1, effective.maxSteps - used.steps),
      maxToolOutputChars: settings['workspace.maxToolOutputChars'],
      profiles,
      prompt,
      repoId: input.repo.id,
      resolved,
      settingsCtx,
      ...(input.orchestrated ? { orchestrated: true } : {}),
      ...(input.withholdMcp || mcpPlan.mcp === 'dropped_unreachable' ? { withholdMcp: true } : {}),
      mcpTenant,
      plannedMcp: mcpPlan.target,
      ...(input.steeringRunId ? { steeringRunId: input.steeringRunId } : {}),
      tracer,
      workspace: agentWs,
    };
    // A run paused in a revision round resumes in that round, answering the same findings.
    const saved =
      resume && adversaryPlan
        ? readSurfaceState(
            resume.resume,
            { agentKey: key, branch, kind: 'runAgentTask' },
            AdversaryPauseStateSchema
          )
        : undefined;
    let round = Math.min(saved?.adversaryRound ?? 1, adversaryPlan?.rounds ?? 1);
    let pending: AdversaryFinding[] | undefined =
      round > 1 ? (saved?.adversaryFindings ?? []) : undefined;
    let resumeTurn = resume;
    let steps = used.steps;
    let costUsd: number | undefined;
    let stoppedReason: 'max_steps' | 'wall_clock' | undefined;
    let outcome: AgentRunAdversaryOutcome | undefined;
    let lastVerdict:
      | {
          findings: AdversaryFinding[];
          summary: string;
          truncatedFindings?: number;
          truncatedBlockingFindings?: number;
        }
      | undefined = pending ? { findings: pending, summary: '' } : undefined;
    // Parts the last review's diff was split into.
    let lastChunks = 1;
    // Reviews made so far: those before a resumed round, then one per review here.
    let roundsRun = round - 1;
    if (adversaryPlan && adversary) {
      session = new AdversaryReviewSession({
        adversary,
        adversaryMaxSteps: settings['agentRun.adversaryMaxSteps'] ?? ADVERSARY_TOOL_STEPS_DEFAULT,
        authedCloneUrl,
        baseBranch,
        baseSha,
        branch,
        ...(pending?.length ? { carried: pending, startRound: round } : {}),
        ctx: settingsCtx,
        ...(adversaryPlan.grounding ? { grounding: adversaryPlan.grounding } : {}),
        maxReviewedDiffChars,
        maxToolOutputChars: settings['workspace.maxToolOutputChars'],
        repo,
        rounds: adversaryPlan.rounds,
        task: prompt,
        tracer,
        ...(verifier ? { verifier } : {}),
        workerKey: key,
        workerModelSpec: resolved.model.spec,
        workerVersion: versionResolved.version,
      });
    }
    // The round whose tree is delivered, once known (set only when that tree was reviewed as is).
    let deliveredRound: number | undefined;
    /** Findings of earlier rounds still open in the delivered tree (counted delivered too). */
    let carriedFindingIds: string[] = [];
    /** Set when an earlier round reviewed better but the last tree was delivered. */
    let deliveryFallback: AgentRunAdversaryOutcome['deliveryFallback'];
    /** A failed test run's output, for the next revision prompt beside its finding. */
    let pendingTestOutput: RoundResult['testOutput'];
    const outcomeOf = (
      status: AgentRunAdversaryOutcome['status'],
      reason?: string
    ): AgentRunAdversaryOutcome => ({
      agentKey: adversary?.key ?? '',
      findings: outcomeFindings(lastVerdict?.findings ?? []),
      modelSpec: adversary?.model.spec ?? '',
      ...(reason ? { reason } : {}),
      roundsAllowed: adversaryPlan?.rounds ?? 0,
      roundsRun,
      status,
      ...(lastVerdict?.summary ? { summary: outcomeSummary(lastVerdict.summary) } : {}),
      workerModelSpec: resolved.model.spec,
      ...(sameFamily ? { sameFamily: true } : {}),
      ...(verifier
        ? {
            verifier: {
              agentKey: verifier.key,
              modelSpec: verifier.model.spec,
              // Whether a verifier call was made in any round (none is made without new
              // blocking findings to check).
              ran: (session?.outcomeFields().rounds ?? []).some(
                (r) => r.verify !== undefined && !('skipped' in r.verify)
              ),
              version: verifier.version,
              ...(verifierSameFamily ? { sameFamily: true } : {}),
            },
          }
        : {}),
      ...(lastChunks > 1 ? { chunks: lastChunks } : {}),
      ...(lastVerdict?.truncatedFindings
        ? { truncatedFindings: lastVerdict.truncatedFindings }
        : {}),
      ...(lastVerdict?.truncatedBlockingFindings
        ? { truncatedBlockingFindings: lastVerdict.truncatedBlockingFindings }
        : {}),
      ...(input.modelFallbacks?.length ? { modelFallbacks: input.modelFallbacks } : {}),
      ...(versionFallbacks.length
        ? { versionFallbacks: versionFallbacks.slice(0, AGENT_RUN_MAX_VERSION_FALLBACKS) }
        : {}),
      ...(session ? session.outcomeFields() : {}),
      ...(deliveredRound !== undefined && deliveredRound !== roundsRun ? { deliveredRound } : {}),
      ...(deliveryFallback ? { deliveryFallback } : {}),
    });
    let result: AgentLoopResult;
    // The round loop: the worker works, the adversary reviews, and an unapproved change goes
    // back to the worker in the same container (its files kept) until a review approves it,
    // the reviews run out, or a cap or an empty attempt stops it. Delivery follows whatever
    // the verdict.
    for (;;) {
      const taskPrompt = pending
        ? await revisionPrompt(prompt, pending, pendingTestOutput)
        : prompt;
      const turnInput: AgentLoopInput = {
        ...loopInput,
        maxSteps: Math.max(1, effective.maxSteps - steps),
        prompt: resumeTurn ? resumeMessage(resumeTurn, taskPrompt) : taskPrompt,
      };
      resumeTurn = undefined;
      result = harness
        ? await runOnHarness(turnInput, harness)
        : await runOnMastra(turnInput, (close) => {
            closers.push(close);
          });
      steps += result.steps ?? 0;
      costUsd = addCost(costUsd, result.costUsd);
      session?.treeChanged();
      // The agent asked a person: nothing is delivered. The tree is saved from the agent's
      // container, and both containers are removed below as for any run.
      if (result.needsInput) {
        return await pauseForInput({
          lastText: result.text,
          questions: result.needsInput,
          secrets: cloneCredentialSecrets(authedCloneUrl),
          startSha: baseSha,
          state: {
            agentKey: key,
            branch,
            usedElapsedMs: used.elapsedMs + (Date.now() - loopStartedAt),
            usedSteps: steps,
            ...(adversaryPlan
              ? {
                  adversaryRound: round,
                  ...(pending ? { adversaryFindings: findingsForPauseState(pending) } : {}),
                }
              : {}),
          },
          surface: 'runAgentTask',
          tracer,
          workspace: agentWs,
        });
      }
      stoppedReason = result.stoppedReason;
      if (!adversaryPlan || !adversary) {
        break;
      }
      if (result.stoppedReason) {
        outcome = outcomeOf('incomplete', result.stoppedReason);
        break;
      }
      const reviewText = redactString(result.text ?? '').slice(0, AGENT_RUN_MAX_TEXT_CHARS);
      const read = await agentDiff(agentWs, baseSha);
      const reviewDiff = read.diff;
      const shortOf = (reason: string) =>
        outcomeOf(roundsRun > 0 ? 'incomplete' : 'skipped', reason);
      // A diff that was not read in full is never reviewed: an empty or cut-short diff would be
      // judged as if it were the whole change.
      if (read.status === 'failed') {
        outcome = shortOf('diff_unreadable');
        break;
      }
      if (!reviewText.trim() && !reviewDiff) {
        outcome = shortOf('no_output');
        break;
      }
      // Over the one-call bound the diff is reviewed in parts; past the run's limit, not at all.
      if (read.status === 'truncated' || adversaryDiffTooLarge(reviewDiff, maxReviewedDiffChars)) {
        outcome = shortOf('diff_too_large');
        break;
      }
      let review: RoundResult;
      try {
        review = await (session as AdversaryReviewSession).review({
          agentWs,
          diff: reviewDiff,
          round,
          text: reviewText,
        });
      } catch (err) {
        // A refusal (the budget, a price) and a cancellation stop the run as anywhere else; a
        // review that merely failed does not keep the worker's change from being delivered.
        if (err instanceof ApplicationFailure) {
          throw err;
        }
        throwIfActivityCancelled();
        // The parts reviewed before one failed were still paid for.
        if (err instanceof AdversaryChunkError) {
          costUsd = addCost(costUsd, err.costUsd);
        }
        const error = err instanceof Error ? err.message : String(err);
        logWarn('agent run adversary review failed; delivering without it', { error, round });
        tracer.addActivityEvent({
          error,
          name: 'agent_run.adversary',
          outputJson: { modelSpec: adversary.model.spec, round },
        });
        outcome = shortOf('adversary_error');
        break;
      }
      costUsd = addCost(costUsd, review.costUsd);
      lastVerdict = review;
      lastChunks = review.chunks;
      roundsRun = round;
      // Approval is "no CRITICAL or HIGH finding left" after verification and rulings; the
      // model's own `approved` is a label on the round. MEDIUM and LOW never trigger a revision.
      if (review.blocking.length === 0) {
        outcome = outcomeOf('approved');
        break;
      }
      if (round >= adversaryPlan.rounds) {
        outcome = outcomeOf('not_approved');
        break;
      }
      // Another revision needs what is left of the caps the rounds share.
      if (steps >= effective.maxSteps || deadline.aborted) {
        stoppedReason = steps >= effective.maxSteps ? 'max_steps' : 'wall_clock';
        outcome = outcomeOf('incomplete', stoppedReason);
        break;
      }
      // Only what still blocks goes back to the worker.
      pending = review.blocking;
      pendingTestOutput = review.testOutput;
      round += 1;
    }
    // The best-reviewed round's tree is delivered: when an earlier round reviewed better than the
    // last, its tree is restored into the agent's container and imported and gated as usual.
    const chosen = outcome && session ? await session.chooseDelivery(agentWs) : undefined;
    if (chosen && outcome) {
      deliveredRound = chosen.round;
      deliveryFallback = chosen.fallback;
      carriedFindingIds = chosen.findings
        .filter((f) => f.isNew === false && f.id)
        .map((f) => f.id as string);
      lastVerdict = chosen;
      lastChunks = chosen.chunks;
      // The outcome describes the delivered round: its findings, its rulings, and a status that
      // agrees with them (an approval never stands beside an open CRITICAL or HIGH finding).
      const status =
        chosen.blocking.length === 0
          ? outcome.status === 'not_approved'
            ? 'approved'
            : outcome.status
          : outcome.status === 'approved'
            ? 'not_approved'
            : outcome.status;
      outcome = outcomeOf(status, outcome.reason);
    }
    // The delivered round's own summary when an earlier round's tree is delivered.
    const text =
      chosen && chosen.round !== roundsRun
        ? chosen.text
        : redactString(result.text ?? '').slice(0, AGENT_RUN_MAX_TEXT_CHARS);
    const base: Omit<
      AgentTaskCoreResult,
      | 'diff'
      | 'diffTruncated'
      | 'diffVerified'
      | 'filesChanged'
      | 'gate'
      | 'codeSecurityFindingCount'
    > = {
      ...(outcome ? { adversary: outcome } : {}),
      agent: key,
      baseSha,
      costUsd,
      effective,
      ...(mcpPlan.mcp !== 'none' ? { mcp: mcpPlan.mcp } : {}),
      ...(mcpPlan.egressRestrictedForMcp ? { mcpEgress: 'restricted' as const } : {}),
      steps,
      stoppedReason,
      text,
    };
    if (deliver === 'none') {
      // Display only, and unverified; a read cut short (always past the output cap) says so, and a
      // read that failed is flagged so an empty diff does not read as "no change".
      const read = await agentDiff(agentWs, baseSha);
      const raw = read.diff;
      if (deliveredRound !== undefined) {
        await markDeliveredFindings({ carriedFindingIds, deliveredRound });
      }
      return {
        ...base,
        ...capDiff(raw),
        ...(read.status === 'truncated' ? { diffTruncated: true } : {}),
        ...(read.status === 'failed' ? { diffUnreadable: true } : {}),
        codeSecurityFindingCount: 0,
        diffVerified: false,
        filesChanged: capFilesChanged(parseDiffToFileChanges(raw)),
        gate: 'not_applicable',
      };
    }

    // Delivery: judge and publish from a FRESH container the agent never ran in.
    throwIfActivityCancelled();
    trusted = await createWorkspace(
      authedCloneUrl,
      branch,
      baseBranch,
      executorImageFor(repo),
      baseSha,
      undefined,
      {
        detectedStack: repo.detectedStack,
        egressPolicy: egressPolicy === 'open' ? 'open' : 'blocked',
        teamId: repo.teamId,
        trusted: true,
      }
    );
    await importAgentTree(agentWs, trusted);
    const committed = await commitTrustedTree(trusted, baseSha, commitMessage);
    if (committed.empty) {
      return {
        ...base,
        codeSecurityFindingCount: 0,
        diff: '',
        diffTruncated: false,
        diffVerified: true,
        filesChanged: [],
        gate: 'no_changes',
      };
    }
    const gated = await gateTrustedCommit(trusted, {
      allowWorkflowChanges:
        allowWorkflowChanges && settings['workspace.agentRunAllowWorkflowChanges'],
      baseSha,
      maxDiffChars: maxReviewedDiffChars,
      orchestrated: input.orchestrated === true,
      pathScopes: input.pathScopes,
      sha: committed.sha,
      tracer,
    });
    // Asked again at the push: access revoked while the run worked is not used.
    await assertAgentRunMayPush({
      launcher: input.launcher,
      repo,
      settingsCtx,
      stage: 'push',
      tracer,
    });
    await pushGatedCommit(trusted, gated, branch);
    if (deliveredRound !== undefined) {
      await markDeliveredFindings({ carriedFindingIds, deliveredRound });
    }
    tracer.addActivityEvent({
      name: 'git.commit_push',
      outputJson: { branch, headSha: gated.sha },
    });
    await input.afterPush?.({
      ...(outcome ? { adversary: outcome } : {}),
      branch,
      filesChanged: gated.filesChanged,
      findingsCount: gated.codeSecurityFindings.length,
      gateParts: gated.gateParts,
      headSha: gated.sha,
      stoppedReason,
      text,
      tracer,
    });
    return {
      ...base,
      branch,
      codeSecurityFindingCount: gated.codeSecurityFindings.length,
      headSha: gated.sha,
      ...capDiff(gated.diff),
      diffVerified: true,
      filesChanged: capFilesChanged(gated.filesChanged),
      gate: 'passed',
      ...(gated.gateParts > 1 ? { gateParts: gated.gateParts } : {}),
    };
  } finally {
    stopTraceFlushing();
    for (const close of closers) {
      await close();
    }
    await persistActivityTrace(tracer, resolved.key);
    // The agent workspace never holds the push credential, but both are removed.
    await agentWs?.destroy();
    await trusted?.destroy();
    await session?.destroy();
  }
}

async function runAgentTaskImpl({
  allowPause,
  knowledgeBases,
  request,
  resumeInput,
}: RunAgentTaskInput): Promise<RunAgentTaskResult | NeedsInputResult> {
  // No repository: a READER child of a repo-less orchestration (checked below), which runs with
  // no workspace at all. Anything else without one is refused as before (`requireRepoId`).
  const repoId = request.repoId ? requireRepoId(request, 'runAgentTask') : null;
  const workflowId = currentWorkflowId();

  // ── 1. Only the system template may run this, against the repo its ledger row names.
  const run = await prisma.workflowRun.findUnique({
    select: {
      id: true,
      template: { select: { name: true, origin: true, teamId: true } },
      templateId: true,
    },
    where: { workflowId },
  });
  if (
    !run ||
    run.template.origin !== AGENT_RUN_TEMPLATE_ORIGIN ||
    run.template.name !== AGENT_RUN_TEMPLATE_NAME ||
    run.template.teamId !== null
  ) {
    throw refuse(
      'runAgentTask is an internal step of the Agent Run system template',
      'AGENT_RUN_NOT_SYSTEM_TEMPLATE'
    );
  }
  const ledger = await prisma.activeWorkflow.findFirst({
    select: { id: true, repoId: true, temporalWorkflowId: true },
    where: { temporalWorkflowId: workflowId },
  });
  if (!ledger || (repoId === null ? ledger.repoId !== null : ledger.repoId !== repoId)) {
    throw refuse(
      'The run does not name the repository its ledger row names',
      'AGENT_RUN_REPO_MISMATCH'
    );
  }

  // ── 2. The launch parameters, re-validated here.
  const parsed = AgentRunPayloadSchema.safeParse(request.payload);
  if (!parsed.success) {
    throw refuse(`Invalid agent run payload: ${parsed.error.message}`, 'AGENT_RUN_INVALID_PAYLOAD');
  }
  const payload = parsed.data;
  const { key, version } = parseAgentRef(payload.agentRef);
  if (!isLaunchableAgentKey(key)) {
    throw refuse(`Agent '${key}' cannot be launched as an agent run`, 'AGENT_NOT_LAUNCHABLE');
  }
  // A repo-less run is only ever an orchestration reader: the child row the gateway wrote in the
  // launch transaction must confirm it, it delivers nothing, and the team it is billed to comes
  // from its work request. Any other launch path that reaches this step without a repository is
  // refused here, whatever its payload says.
  let repolessTenant: { orgId: string | undefined; teamId: string } | undefined;
  if (repoId === null) {
    const confirmed = await childOrchestrationIdOf(request.payload, request.workRequestId);
    if (!confirmed || payload.deliver !== 'none' || payload.reviewFixOfRunId) {
      throw refuse(
        'A run with no repository must be a read-only child of an orchestration',
        'NO_CONNECTION'
      );
    }
    const billed = request.workRequestId
      ? await prisma.runInput.findUnique({
          select: { billingOrgId: true, billingTeamId: true },
          where: { id: request.workRequestId },
        })
      : null;
    if (!billed?.billingTeamId) {
      throw refuse('A run with no repository names no team to bill', 'NO_CONNECTION');
    }
    repolessTenant = { orgId: billed.billingOrgId ?? undefined, teamId: billed.billingTeamId };
  }
  // An orchestration's MCP approval guard is keyed by this run's row id, read with the same query
  // that proved the template (never a second lookup that could fail on its own). Without it the
  // guard cannot be built, and an unguarded MCP call is never allowed: fail the run.
  const orchestrationRunId = payload.orchestrationId ? run.id : undefined;
  if (payload.orchestrationId && !orchestrationRunId) {
    throw refuse(
      'The run of an orchestration child could not be identified, so its MCP calls cannot be guarded',
      'ORCHESTRATION_RUN_UNKNOWN'
    );
  }
  if (!TICKET_RE.test(request.externalTicketId)) {
    throw refuse(
      'Agent runs publish under their own agent-<id> branch names',
      'AGENT_RUN_INVALID_PAYLOAD'
    );
  }

  // ── 3. Ceilings, kill switch and concurrency, from the platform's settings.
  const baseCtx: ResolveCtx = repolessTenant
    ? { ...(await currentRequestContext()), ...repolessTenant }
    : await currentRequestContext();
  // The template can never override a ceiling: the cascade is read with the
  // owning team and org only.
  const settingsCtx: ResolveCtx = { orgId: baseCtx.orgId, teamId: baseCtx.teamId };
  const settings = await resolveSettings(
    [
      'workspace.agentRunMaxSteps',
      'workspace.agentRunMaxWallClockSeconds',
      'workspace.agentRunMaxConcurrentGlobal',
      'workspace.agentRunMaxConcurrentPerTeam',
      'workspace.agentRunAllowWorkflowChanges',
      'workspace.maxToolOutputChars',
      'models.selectableAllowlist',
    ],
    settingsCtx
  );
  // A launch's worker and adversary models, re-checked against the allowlist as it is now (a
  // re-run re-validates what it stored), before any container exists. A stored review fix is a
  // follow-up of a launch admitted earlier: a model no longer allowed falls back to the agent's
  // default for that side instead of failing it.
  const allowlist = settings['models.selectableAllowlist'];
  const followUpModels = payload.reviewFixOfRunId
    ? planFollowUpModels(payload, allowlist)
    : undefined;
  for (const [spec, what] of followUpModels
    ? []
    : ([
        [payload.model, 'worker'],
        [payload.adversary?.model, 'adversary'],
      ] as const)) {
    if (spec !== undefined && !isSelectableModel(spec, Array.isArray(allowlist) ? allowlist : [])) {
      throw refuse(
        `The ${what} model '${spec}' is not on the models.selectableAllowlist setting for this repository's team`,
        MULTI_MODEL_ERROR_CODES.MODEL_NOT_ALLOWED
      );
    }
  }
  const limits = {
    global: settings['workspace.agentRunMaxConcurrentGlobal'],
    perTeam: settings['workspace.agentRunMaxConcurrentPerTeam'],
  };
  // A resumed run was admitted when it first started and kept its slot while it waited
  // (see `loadLiveAgentRunSlots`). A cap lowered meanwhile must not refuse it now; only
  // the kill switch (a limit of 0) still does.
  const admission: AdmissionDecision =
    resumeInput !== undefined
      ? limits.global <= 0 || limits.perTeam <= 0
        ? { admitted: false, reason: 'disabled' }
        : { admitted: true }
      : decideAdmission(
          await loadLiveAgentRunSlots(run.templateId, workflowId),
          { teamId: baseCtx.teamId ?? null, workflowId },
          limits
        );
  if (!admission.admitted) {
    throw refuse(
      admission.reason === 'disabled'
        ? 'Agent runs are disabled for this team'
        : `Too many agent runs are in flight (${admission.reason})`,
      admission.reason === 'disabled' ? 'AGENT_RUNS_DISABLED' : 'AGENT_RUN_CONCURRENCY_EXCEEDED'
    );
  }
  const effective = {
    maxSteps: clampToCeiling(payload.maxSteps, settings['workspace.agentRunMaxSteps']),
    maxWallClockSeconds: clampToCeiling(
      payload.maxWallClockSeconds,
      settings['workspace.agentRunMaxWallClockSeconds']
    ),
  };

  // ── 4. The shared core: resolve the agent at GLOBAL + ORGANIZATION (never the
  // owning team's scope — a member of a team the repo is shared with launches
  // this), run it in its container, gate the commit and push it.
  // Who the run acts for: this execution's launcher, else the service principal that requested it.
  // A re-run is for people only (the route refuses service tokens) and records the person re-running
  // as `launchedById`, so a principal's `requestedByServiceId` decides only a run no person launched.
  const launcher = await agentRunLauncherOf({
    launchedById: await currentRunLauncherId(),
    requestedByServiceId: request.workRequestId
      ? (
          await prisma.runInput.findUnique({
            select: { requestedByServiceId: true },
            where: { id: request.workRequestId },
          })
        )?.requestedByServiceId
      : null,
  });
  if (repoId === null) {
    // No clone, container, push policy, gate or delivery.
    return await runRepolessAgent({
      agentRef: payload.agentRef,
      baseCtx,
      effective,
      key,
      launcher,
      prompt: request.description,
      runId: orchestrationRunId as string,
      ...(version !== undefined ? { version } : {}),
    });
  }
  const repo = await prisma.connection.findUniqueOrThrow({
    include: { installation: { select: { host: true, installationId: true } } },
    where: { id: repoId },
  });
  const workflowDefaults = await resolveWorkflowDefaults();
  const branch = workBranchOf(request, workflowDefaults.branchPrefix);
  // The branch the checkout is cut from and a draft PR targets: the launch's, else the
  // repository's default. Refused before any container exists when it is not one a run
  // may use.
  const baseBranch = await resolveRunBaseBranch(payload.baseBranch, repo);
  if (payload.reviewFixOfRunId && payload.deliver !== 'none') {
    throw refuse('Stored fixes must use deliver:none', 'REVIEW_FIX_INVALID');
  }
  const storedFix = payload.reviewFixOfRunId
    ? await storedFixInput(payload.reviewFixOfRunId, repoId, payload.agentRef)
    : undefined;
  const initialChange = storedFix
    ? { baseSha: storedFix.baseSha, diff: storedFix.diff }
    : undefined;
  let pr: { prNumber: number; prUrl: string } | undefined;
  const repoRef = toRepoRef(repo);
  const scm = getScmProvider(repoRef);
  // A run an orchestration started takes steering messages at step or tool boundaries.
  const steeringRunId = orchestrationRunId;
  const core = await runAgentTaskCore({
    agentVersions: baseCtx.agentVersions,
    allowPause,
    allowWorkflowChanges: true,
    baseBranch,
    baseCtx,
    branch,
    commitMessage: `auto: agent run ${request.externalTicketId} (${payload.agentRef})`,
    deliver: payload.deliver === 'none' ? 'none' : 'push',
    effective,
    launcher,
    orchestrated: payload.orchestrationId !== undefined,
    ...(payload.rerunOfOrchestrationId
      ? { rerunOfOrchestrationId: payload.rerunOfOrchestrationId }
      : {}),
    ...(payload.pathScopes ? { pathScopes: payload.pathScopes } : {}),
    initialChange,
    key,
    // A stored fix resolves the version its source run used (section 5, follow-ups).
    ...(storedFix?.sourceVersion !== undefined ? { originalVersion: storedFix.sourceVersion } : {}),
    ...(storedFix ? { originalPins: storedFix.sourcePins } : {}),
    ...(storedFix ? { originalResolutions: storedFix.sourceResolutions } : {}),
    ...(storedFix ? { originalRunPins: storedFix.sourceRunPins } : {}),
    knowledgeBases,
    // A stored review fix runs the adversary its source run was launched with (its payload is a
    // copy of the source run's), on the models still allowed.
    ...(followUpModels
      ? {
          adversary: {
            followUp: followUpModels.followUp,
            ...(followUpModels.adversaryRequest
              ? { request: followUpModels.adversaryRequest }
              : {}),
          },
          ...(followUpModels.modelOverride ? { modelOverride: followUpModels.modelOverride } : {}),
          ...(followUpModels.fallbacks.length ? { modelFallbacks: followUpModels.fallbacks } : {}),
        }
      : {
          ...(payload.model ? { modelOverride: payload.model } : {}),
          adversary: payload.adversary ? { request: payload.adversary } : {},
        }),
    prompt: request.description,
    repo,
    resumeInput,
    skillRevisions: baseCtx.skillRevisions,
    ...(steeringRunId ? { steeringRunId } : {}),
    version,
    ...(payload.deliver !== 'draft_pr'
      ? {}
      : {
          afterPush: async (pushed) => {
            const title = await resolvePrTitle({
              agentCtx: { orgId: baseCtx.orgId },
              ctx: { orgId: baseCtx.orgId, teamId: baseCtx.teamId },
              defaultsTemplate: workflowDefaults.prTitleTemplate,
              description: request.description,
              files: pushed.filesChanged,
              // An agent run keeps its own descriptive title until a template is set for the
              // repository or the registry; the global defaults template is the workflow path's.
              legacyTitle: prTitle(request.description),
              renderTemplate: (template) =>
                renderTemplate(template, {
                  description: request.description,
                  ticketId: request.externalTicketId,
                }),
              repo,
              ticketId: request.externalTicketId,
              tracer: pushed.tracer,
            });
            try {
              pr = await scm.createOrUpdatePullRequest({
                baseBranch,
                body: prBody({
                  adversary: pushed.adversary,
                  agent: payload.agentRef,
                  files: pushed.filesChanged,
                  findings: pushed.findingsCount,
                  gateParts: pushed.gateParts,
                  stoppedReason: pushed.stoppedReason,
                  text: pushed.text,
                  workflowId,
                }),
                draft: true,
                headBranch: branch,
                repo: repoRef,
                title,
              });
            } catch (err) {
              // The branch is already published, and stays so. A repository that cannot
              // hold drafts must never get a ready-for-review PR in its place.
              const unsupported = err instanceof DraftPullRequestUnsupportedError;
              throw refuse(
                unsupported
                  ? `This repository does not support draft pull requests. The branch ${branch} was pushed (${pushed.headSha}); open a pull request from it manually or re-run with deliver=branch.`
                  : `The branch ${branch} was pushed (${pushed.headSha}) but the pull request could not be opened: ${err instanceof Error ? err.message : String(err)}`,
                unsupported ? 'DRAFT_PR_UNSUPPORTED' : 'PR_CREATE_FAILED',
                { branch, headSha: pushed.headSha }
              );
            }
            await recordAgentRunPullRequest(
              {
                headSha: pushed.headSha,
                isDraft: true,
                ledgerId: ledger.id,
                prNumber: pr.prNumber,
                repoId,
                temporalWorkflowId: ledger.temporalWorkflowId,
                title,
              },
              pushed.tracer
            );
          },
        }),
  });

  // Paused for a person's answer: nothing was delivered, so there is no result to shape.
  if ('needsInput' in core) {
    return core;
  }
  const executionRunId = currentTemporalRunId();
  return {
    ...core,
    agent: payload.agentRef,
    deliver: payload.deliver,
    ...(executionRunId ? { executionRunId } : {}),
    ...(pr ? { prNumber: pr.prNumber, prUrl: pr.prUrl } : {}),
  };
}

/** The sum of two optional costs; undefined only when neither was reported. */
function addCost(total: number | undefined, more: number | undefined): number | undefined {
  return more === undefined ? total : (total ?? 0) + more;
}

/**
 * The harness for `runtime`, bound to the worker's resolved model. A harness refuses a model it
 * cannot drive before any container exists; when the model is the launch's override, that
 * refusal is the launch's to fix and says so (`MODEL_RUNTIME_UNSUPPORTED`).
 */
function bindHarness(
  runtime: string,
  key: string,
  resolved: ResolvedAgent,
  input: Pick<AgentTaskCoreInput, 'modelOverride'>
): BoundHarness {
  const registered = HARNESSES.select(runtime);
  try {
    return registered.bind(key, resolved.model);
  } catch (err) {
    if (
      input.modelOverride &&
      err instanceof ApplicationFailure &&
      err.type === 'HARNESS_UNSUPPORTED_MODEL'
    ) {
      throw refuse(
        `The ${registered.label} runtime this agent runs on cannot drive the launch's model '${input.modelOverride}': ${err.message}`,
        MULTI_MODEL_ERROR_CODES.MODEL_RUNTIME_UNSUPPORTED
      );
    }
    throw err;
  }
}

/**
 * The adversary's Agent, resolved at the worker's GLOBAL + ORGANIZATION scope, its model the
 * launch's override when one was given, and priced under a USD cap before any container exists.
 * A follow-up resolves the Agent row its original run recorded for the adversary's key
 * (`originalResolutions`), else the version its original run pinned (`originalPins`); when that
 * row or version no longer resolves, this run's own resolution, recording the fallback. An
 * adversary that is the worker's own key keeps the worker's version, as it did in the original run.
 */
async function resolveAdversary(
  plan: Pick<AdversaryPlan, 'agentKey' | 'modelOverride'>,
  agentCtx: ResolveCtx,
  followUp: {
    key: string;
    originalPins?: Record<string, number>;
    originalResolutions?: Record<string, AgentResolution>;
    /** The original run's row record was another execution's, so none was passed. */
    resolutionsMismatch?: boolean;
    versionFallbacks: AgentRunVersionFallback[];
  },
  side: 'adversary' | 'verifier' = 'adversary'
): Promise<ResolvedAgent> {
  const ownKey = plan.agentKey === followUp.key;
  const originalRow = ownKey ? undefined : followUp.originalResolutions?.[plan.agentKey];
  const originalPin = ownKey || originalRow ? undefined : followUp.originalPins?.[plan.agentKey];
  const ownPin = agentCtx.agentVersions?.[plan.agentKey];
  let base: ResolvedAgent;
  if (originalRow) {
    try {
      // Every recorded row, so the parent the adversary's model is inherited from reproduces too.
      base = await resolveAgent(plan.agentKey, {
        ...agentCtx,
        agentRowIds: {
          ...(agentCtx.agentRowIds ?? {}),
          ...recordedRowIds(followUp.originalResolutions),
        },
      });
    } catch (err) {
      // Found but unresolvable (its model's parent is gone): the current resolution runs instead.
      if (!(err instanceof ConfigMissingError)) {
        throw err;
      }
      base = await resolveAgent(plan.agentKey, agentCtx);
    }
    if (base.id !== originalRow.id) {
      followUp.versionFallbacks.push({
        key: plan.agentKey,
        requested: originalRow.version,
        resolved: base.version,
        side,
      });
    } else {
      followUp.versionFallbacks.push(
        ...inheritedFallbacks(base, followUp.originalResolutions, side)
      );
    }
  } else if (originalPin === undefined || originalPin === ownPin) {
    base = await resolveAgent(plan.agentKey, agentCtx);
  } else {
    try {
      base = await resolveAgent(plan.agentKey, {
        ...agentCtx,
        agentVersions: { ...(agentCtx.agentVersions ?? {}), [plan.agentKey]: originalPin },
      });
    } catch (err) {
      if (!(err instanceof ConfigMissingError)) {
        throw err;
      }
      base = await resolveAgent(plan.agentKey, agentCtx);
      followUp.versionFallbacks.push({
        key: plan.agentKey,
        requested: originalPin,
        resolved: base.version,
        side,
      });
    }
  }
  if (!originalRow && !ownKey && followUp.resolutionsMismatch) {
    // The original run's row record is another execution's: the pins answered instead.
    followUp.versionFallbacks.push({
      key: plan.agentKey,
      reason: 'execution_mismatch',
      resolved: base.version,
      side,
    });
  }
  const adversary = plan.modelOverride
    ? await withModelOverride(base, plan.modelOverride, agentCtx)
    : base;
  await assertModelPricedForUsdCap(adversary.model.spec);
  return adversary;
}

/**
 * An orchestration's run waits for the launcher before an MCP write runs (`lib/mcpApproval.ts`);
 * any other run's target comes back as it was.
 */
function guardedMcpTarget(
  target: McpConnectionTarget | null,
  input: Pick<AgentLoopInput, 'deadline' | 'orchestrated' | 'steeringRunId'>,
  tracer: AgentTracer
) {
  if (input.orchestrated && !input.steeringRunId) {
    // Fail closed: an orchestration's run with no run id has no guard, and no MCP tool is bound.
    throw refuse(
      'The run of an orchestration child has no run id, so its MCP calls cannot be guarded',
      'ORCHESTRATION_RUN_UNKNOWN'
    );
  }
  return input.steeringRunId
    ? withMcpApproval(target, {
        expectOrchestrated: true,
        runId: input.steeringRunId,
        signal: input.deadline,
        tracer,
      })
    : target;
}

interface AgentLoopInput {
  /** The run belongs to an orchestration: its MCP target must carry the approval guard. */
  orchestrated?: boolean;
  /** Bind no MCP tool (a follow-up of an orchestration child, or a launcher who cannot reach it). */
  withholdMcp?: boolean;
  /** What the plugins' MCP connections are checked against: team and launcher. */
  mcpTenant: AgentConnectionTenant;
  /**
   * The agent's own connection as `planAgentRunMcp` decided it before the workspace existed (its
   * egress was narrowed for it). The loops bind this and never resolve the connection again.
   */
  plannedMcp: McpConnectionTarget | null;
  /** The agent may stop to ask a person (set only for a runtime that can). */
  allowPause?: true;
  agentCtx: ResolveCtx;
  /** The run's wall clock: reaching it stops the loop, it does not fail it. */
  deadline: AbortSignal;
  key: string;
  maxSteps: number;
  maxToolOutputChars: number;
  /** The approved harness profiles (plugins), for a Claude Code run. */
  profiles?: ResolvedHarnessProfile[];
  prompt: string;
  resolved: ResolvedAgent;
  settingsCtx: ResolveCtx;
  tracer: AgentTracer;
  repoId: string;
  /** Drain this run's steering messages at step (Mastra) or tool (Claude Code, Pi) boundaries. */
  steeringRunId?: string;
  workspace: Workspace;
}

interface AgentLoopResult {
  costUsd?: number;
  /** The questions the agent asked when the turn ended at one. */
  needsInput?: NeedsInputQuestion[];
  steps?: number;
  stoppedReason?: 'max_steps' | 'wall_clock';
  text?: string;
}

/**
 * The Mastra loop: the workspace tools the Agent's `toolKeys` grant (read tools
 * unless a write tool is NAMED), its MCP server, and every step debited as it
 * lands. `onMcp` hands the MCP client's close to the caller's `finally`.
 */
async function runOnMastra(
  input: AgentLoopInput,
  onMcp: (close: () => Promise<void>) => void
): Promise<AgentLoopResult> {
  const { agentCtx, key, resolved, tracer } = input;
  const built = buildWorkspaceTools(input.workspace, tracer, input.maxToolOutputChars);
  const knowledgeTools = buildKnowledgeTools(tracer, {
    includeGoverned: resolved.toolKeys?.includes('searchKnowledge') ?? false,
    snapshotIds: input.workspace.knowledgeBaseSnapshotIds ?? [],
  });
  const closeFns: Array<() => Promise<void>> = [];
  const browserToolset = grantsBrowserTool(resolved.toolKeys)
    ? new BrowserToolset({
        containerId: input.workspace.containerId,
        repoId: input.repoId,
        tracer,
        workspace: input.workspace,
      })
    : undefined;
  if (browserToolset) {
    closeFns.push(browserToolset.close.bind(browserToolset));
  }
  const browserTools = browserToolset ? createMastraBrowserTools(browserToolset) : undefined;
  // The worker-side tools this Agent's grants open — learning submission, the
  // catalog installer — from the one list both loops build (`workerToolsFor`).
  const workerToolset = toMastraTools(
    workerToolsFor({
      ctx: input.settingsCtx,
      toolKeys: resolved.toolKeys,
      tracer,
      workspace: input.workspace,
    }),
    tracer
  );
  onMcp(async () => {
    await Promise.allSettled(closeFns.map((close) => close()));
  });
  // Bound to `resolved`'s model: a launch's override, which a second resolution would not see,
  // and the model the run was priced and checked against before its container existed.
  const spec = bindResolvedModel(
    await resolveAgentSpec(
      {
        agentKey: key as ModelBackedAgentKey,
        // Knowledge tools are offered only when the Agent names them; resolveAgentSpec
        // intersects offered tools with `toolKeys`, so nothing else binds them.
        // SAFETY: every value is a Mastra tool — `createTool` from the workspace builders,
        // `createMastraBrowserTools`, `toMastraTools` — and `AgentTools` is Mastra's record of them
        // keyed by name. The cast only reconciles the several independent record types the spreads
        // produce into that one keyed record; no tool's shape is being asserted.
        availableTools: {
          ...selectAgentRunTools(built, resolved.toolKeys),
          ...(browserTools ?? {}),
          ...workerToolset,
          ...(resolved.toolKeys?.includes('searchKnowledge')
            ? { searchKnowledge: knowledgeTools.searchKnowledge }
            : {}),
        } as unknown as AgentTools,
        basePrompt: '',
      },
      agentCtx
    ),
    resolved
  );
  // `toolKeys` names the grant (`browser`), not the concrete tool ids, so the
  // intersection above would drop every browser tool. The grant is explicit and
  // already checked by `grantsBrowserTool`, so bind them here.
  if (browserTools) {
    spec.tools = { ...browserTools, ...spec.tools } as AgentTools;
  }
  if (input.workspace.knowledgeBaseSnapshotIds?.length) {
    spec.tools = { ...spec.tools, searchKnowledge: knowledgeTools.searchKnowledge } as AgentTools;
  }
  // Likewise the worker-side grants: named explicitly, and each re-checks its own
  // grant when it is called.
  if (Object.keys(workerToolset).length > 0) {
    spec.tools = { ...workerToolset, ...spec.tools } as AgentTools;
  }
  spec.systemPrompt = [
    `${spec.systemPrompt}\n\n${WORKSPACE_PREAMBLE}${await knowledgeBasePromptBlock(input.workspace)}`.trim(),
    // The repository's own instruction file, at the end of the prompt as the Pi runtime
    // places it, so an agent run reads the same file on either loop.
    repoContextBlock(readWorkspaceRepoContext(input.workspace)),
  ]
    .filter(Boolean)
    .join('\n\n');

  // MCP per the agent's own configuration (a known exfiltration channel next
  // to a workspace; documented in docs/agent-runs.md). The agent resolves with
  // no team, so the connection is checked against the repository's team.
  const mcpTarget =
    input.withholdMcp || !input.plannedMcp
      ? null
      : await guardedMcpTarget(input.plannedMcp, input, tracer);
  let mcpTools: AgentTools | undefined;
  if (mcpTarget) {
    const loaded = await loadMcpTools(mcpTarget, tracer);
    closeFns.push(loaded.close);
    mcpTools = loaded.tools as AgentTools;
    spec.tools = { ...loaded.tools, ...spec.tools } as AgentTools;
  }

  throwIfActivityCancelled();
  const result = await runAgent(spec, input.prompt, {
    abortSignal: input.deadline,
    ctx: input.settingsCtx,
    maxSteps: input.maxSteps,
    perStepAccounting: true,
    ...(input.steeringRunId
      ? { prepareStep: createSteeringPrepareStep(input.steeringRunId, tracer) }
      : {}),
    // The workspace and MCP tools record their own calls on this tracer; any
    // other tool's calls are recorded from the loop's steps.
    selfRecordingTools: boundToolKeys(spec.tools, built, mcpTools, browserTools, workerToolset),
    spanName: 'llm.agent_run',
    tracer,
  });
  return {
    costUsd: result.costUsd,
    steps: result.stepCount,
    stoppedReason: result.stoppedReason,
    text: result.text,
  };
}

/**
 * The harness the Agent asked for (Claude Code), in the agent's own container, as one turn.
 *
 * It is granted exactly the harness tools that stand in for the workspace
 * tools the Mastra loop would have granted (`grantedWorkspaceToolIds`), never
 * the implementer's "no opinion means everything", and every call goes through
 * the same worker-side policy as an implementer's. The Agent's MCP connection,
 * if it binds one, is relayed to the harness from the worker.
 * Each model call is debited as soon as the harness finishes it and the budget
 * re-checked (`perCallAccounting`), as the Mastra loop debits every step, so an
 * exhausted budget stops the run with `BUDGET_EXCEEDED` after the call in flight.
 */
async function runOnHarness(
  input: AgentLoopInput,
  harness: BoundHarness
): Promise<AgentLoopResult> {
  const { key, resolved, tracer } = input;
  // Prompt and skills come from `resolved`, the resolution the harness is bound to.
  const systemPrompt = composeAgentPrompt(resolved);
  const runtime = harness.build({
    deadline: input.deadline,
    toolKeys: resolved.toolKeys,
    ...(grantsBrowserTool(resolved.toolKeys)
      ? {
          browserToolset: new BrowserToolset({
            containerId: input.workspace.containerId,
            repoId: input.repoId,
            tracer,
            workspace: input.workspace,
          }),
        }
      : {}),
    exactToolKeys: grantedWorkspaceToolIds(resolved.toolKeys),
    loadProjectSettings: true,
    maxTurns: input.maxSteps,
    // The connection the Mastra loop would bind, relayed from the worker.
    mcp:
      input.withholdMcp || !input.plannedMcp
        ? null
        : await guardedMcpTarget(input.plannedMcp, input, tracer),
    // The worker-side tools the Mastra branch binds for the same grants
    // (`workerToolsFor`); a harness without them ignores this.
    workerTools: workerToolsFor({
      ctx: input.settingsCtx,
      toolKeys: resolved.toolKeys,
      tracer,
      workspace: input.workspace,
    }),
    ...(input.allowPause ? { allowPause: true } : {}),
    ...(input.profiles ? { profiles: input.profiles } : {}),
    // Claude Code and Pi drain steering at their tool boundaries.
    ...(input.steeringRunId ? { steeringRunId: input.steeringRunId } : {}),
    // The plugins' mapped connections follow the Agent's own: the repository's team checks them,
    // an orchestration's approval guard wraps them, and a follow-up that withholds MCP gets none.
    ...(input.profiles && !input.withholdMcp
      ? {
          pluginMcp: {
            guard: (target) => guardedMcpTarget(target, input, tracer),
            tenant: input.mcpTenant,
            toolKeys: resolved.toolKeys,
          },
        }
      : {}),
    tracer,
    workspace: input.workspace,
  });

  try {
    throwIfActivityCancelled();
    await assertBudgetAvailable(`agent.${key}`);
    const turn = await runImplementerTurn({
      agent: { id: resolved.id, version: resolved.version },
      boundModelSpec: resolved.model.spec,
      context: { agentRun: true },
      role: key,
      runtime,
      system:
        `${systemPrompt}\n\n${WORKSPACE_PREAMBLE}${await knowledgeBasePromptBlock(input.workspace)}`.trim(),
      tracer,
      usageEvent: 'llm.agent_run',
      user: input.prompt,
    });
    return {
      costUsd: turn.attribution.costUsd,
      ...(turn.needsInput ? { needsInput: turn.needsInput } : {}),
      steps: turn.steps,
      stoppedReason: turn.stoppedReason,
      text: turn.text,
    };
  } finally {
    await runtime.close?.();
  }
}

/**
 * Track the PR on the run's own ledger row, as the workflow's PR step does, so it
 * shows on /pull-requests and the webhook lifecycle finds it. Never fails the run:
 * the PR is already open and the branch pushed, and a retry of this activity would
 * not reuse the open PR (it would be refused as a duplicate). The failure is
 * logged and traced instead, so the run viewer shows it.
 *
 * Always a `create`: the host just opened a new PR, so a row already holding this
 * (repository, number) belongs to a different PR (the repository was repointed or
 * recreated and numbering restarted). The partial unique index refuses the insert,
 * and that other row, with its workflow link and MERGED state, stays untouched.
 */
async function recordAgentRunPullRequest(
  args: {
    headSha: string;
    isDraft: boolean;
    ledgerId: string;
    prNumber: number;
    repoId: string;
    temporalWorkflowId: string;
    title: string;
  },
  tracer: AgentTracer
): Promise<void> {
  try {
    const run = await prisma.workflowRun.findUnique({
      select: { id: true, templateId: true, templateVersion: true },
      where: { workflowId: args.temporalWorkflowId },
    });
    await prisma.pullRequest.create({
      data: {
        ciStatus: 'PENDING',
        headSha: args.headSha,
        isDraft: args.isDraft,
        prNumber: args.prNumber,
        repoId: args.repoId,
        runId: run?.id ?? null,
        status: 'OPEN',
        templateId: run?.templateId ?? null,
        templateVersion: run?.templateVersion ?? null,
        // The execution that opened it: a feedback follow-up reproduces this execution's pins.
        temporalRunId: currentTemporalRunId(),
        title: clampPullRequestTitle(args.title),
        workflowId: args.ledgerId,
      },
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logWarn('agent run pull request was opened but could not be tracked', {
      error,
      prNumber: args.prNumber,
    });
    tracer.addActivityEvent({
      error,
      name: 'pr.record_failed',
      outputJson: { prNumber: args.prNumber },
    });
  }
}

const WORKSPACE_PREAMBLE = [
  'You are working in a throwaway checkout of the repository, rooted at the current directory.',
  'Use only the tools you were given. Do not run `git commit` or `git push` and do not touch anything under `.git`: when you finish, the platform copies the working tree out, commits it itself and reviews it.',
  'Changes to secrets or credential files, symbolic links, submodules, binary files and CI workflow files are refused when publishing, so do not make them.',
].join('\n');

/** The agent's own diff as read: `failed` (git failed, `diff` empty) or `truncated` (cut short). */
export interface AgentDiffRead {
  diff: string;
  status: 'ok' | 'failed' | 'truncated';
}

/**
 * The agent's own diff against the base, for the adversary and for display; it comes from an
 * untrusted container. A backend can cut captured output short and still report success (the
 * local capture stops at 10 MB, the Kubernetes exec at its cap), so the command ends, after git
 * exits, with a nonce only this call knows: a read without it at the very end is `truncated`, never
 * a complete, shorter diff.
 */
export async function agentDiff(
  ws: Pick<Workspace, 'execCapture'>,
  baseSha: string
): Promise<AgentDiffRead> {
  const nonce = randomBytes(16).toString('hex');
  const r = await ws.execCapture(
    `git add -A >/dev/null 2>&1; git diff --cached --text --no-textconv --no-ext-diff --no-color ${shellQuote(baseSha)}; rc=$?; printf '\\n%s\\n' ${nonce}; exit $rc`,
    { timeoutMs: 120_000 }
  );
  if (r.exitCode !== 0) {
    return { diff: '', status: 'failed' };
  }
  const marker = `\n${nonce}\n`;
  if (!r.stdout.endsWith(marker)) {
    const cut = r.stdout.lastIndexOf(`\n${nonce}`);
    return { diff: cut >= 0 ? r.stdout.slice(0, cut) : r.stdout, status: 'truncated' };
  }
  return { diff: r.stdout.slice(0, r.stdout.length - marker.length), status: 'ok' };
}

function capDiff(diff: string): { diff: string; diffTruncated: boolean } {
  if (diff.length <= AGENT_RUN_MAX_OUTPUT_DIFF_CHARS) {
    return { diff, diffTruncated: false };
  }
  return {
    diff: `${diff.slice(0, AGENT_RUN_MAX_OUTPUT_DIFF_CHARS)}\n[diff truncated]`,
    diffTruncated: true,
  };
}

/** Result limits: Temporal rejects a payload over 2 MB, and a failed completion would follow a push. */
const RESULT_MAX_FILES = 200;
const RESULT_MAX_PATH_CHARS = 300;

/** Bound `filesChanged` in count and per-path length (a path is agent-controlled, up to 4 KB). */
function capFilesChanged(files: FileChange[]): FileChange[] {
  return files
    .slice(0, RESULT_MAX_FILES)
    .map((f) =>
      f.path.length > RESULT_MAX_PATH_CHARS
        ? { ...f, path: `${f.path.slice(0, RESULT_MAX_PATH_CHARS)}...` }
        : f
    );
}

/**
 * The changed-file list as one fenced block. A path is agent-controlled, so it
 * must not be able to close a code span, start markdown or an image beacon, or
 * mention anyone: the fence is longer than any backtick run inside it (inline
 * code spans nest nothing), control characters are replaced, and every path is
 * length-capped.
 */
function fencedFileList(files: FileChange[]): string {
  const lines = files.slice(0, 100).map((f) => {
    const safe = Array.from(f.path.slice(0, RESULT_MAX_PATH_CHARS), (ch) => {
      const code = ch.charCodeAt(0);
      return code < 0x20 || code === 0x7f ? '?' : ch;
    }).join('');
    return `${safe} (${f.operation}, +${f.linesAdded}/-${f.linesRemoved})`;
  });
  const longestRun = Math.max(0, ...(lines.join('\n').match(/`+/g) ?? []).map((r) => r.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return [fence, ...lines.map(neutraliseMentions), fence].join('\n');
}

/** Agent text must not notify people: a zero-width space defuses `@user` and `@org/team` mentions. */
function neutraliseMentions(s: string): string {
  return s.replace(/@/g, '@\u200b');
}

function prTitle(prompt: string): string {
  const oneLine = prompt.replace(/\s+/g, ' ').trim();
  return `[auto-swe] agent run: ${oneLine.slice(0, 80)}${oneLine.length > 80 ? '...' : ''}`;
}

function prBody(args: {
  adversary?: AgentRunAdversaryOutcome;
  agent: string;
  files: FileChange[];
  findings: number;
  /** Parts the security gate read the diff in; above 1 a cross-part pass also ran. */
  gateParts?: number;
  stoppedReason?: string;
  text: string;
  workflowId: string;
}): string {
  const list = fencedFileList(args.files);
  return [
    `Opened as a **draft** by an auto-swe agent run (\`${args.agent}\`, run \`${args.workflowId}\`).`,
    '',
    'This change passed the platform security gate. It was **not** tested or reviewed by a person; treat it as untrusted until you have.',
    args.gateParts && args.gateParts > 1
      ? `\nThe security gate read this diff in ${args.gateParts} parts (+ a cross-part pass): it was too large for one model call, so no single call saw the whole change.`
      : '',
    args.stoppedReason
      ? `\nThe run stopped early (${args.stoppedReason === 'max_steps' ? 'step limit' : 'time limit'}); the work may be incomplete.`
      : '',
    args.findings > 0
      ? `\nThe static code scanner reported ${args.findings} advisory finding(s) on this diff.`
      : '',
    '',
    `### Files changed (${args.files.length})`,
    list,
    '',
    '### Agent summary',
    args.text
      ? `> ${neutraliseMentions(args.text.slice(0, 3000)).replace(/\n/g, '\n> ')}`
      : '_(no summary)_',
    '',
    ...(args.adversary ? [adversaryPrSection(args.adversary), ''] : []),
    '---',
    '_Generated by auto-swe. Humans merge._',
  ]
    .filter((l) => l !== undefined)
    .join('\n');
}
