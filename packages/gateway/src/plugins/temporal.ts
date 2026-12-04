import { randomUUID } from 'node:crypto';
import type { EvalLessonInput } from '@auto-swe/shared';
import {
  type ClosedLedgerStatus,
  closedLedgerStatusFor,
  isWorkflowStatusFinished,
} from '@auto-swe/shared/lib/agentRunAdmission';
import {
  ASSISTANT_CONVERSATION_WORKFLOW,
  ASSISTANT_TITLE_WORKFLOW,
  ASSISTANT_TURN_SIGNAL,
  type AssistantConversationInput,
  type AssistantTitleInput,
  type AssistantTurnRequest,
  assistantConversationWorkflowId,
  assistantTitleWorkflowId,
} from '@auto-swe/shared/lib/assistantConversation';
import {
  ONBOARDING_PR_WORKFLOW_TYPE,
  type OnboardingPrInput,
  type OnboardingPrResult,
} from '@auto-swe/shared/lib/onboardingPr';
import { orchestrationWorkflowId } from '@auto-swe/shared/lib/orchestration';
import type { RunPlanMode } from '@auto-swe/shared/lib/plannedRun';
import {
  PR_EVALUATION_WORKFLOW_TYPE,
  type PrEvaluationInput,
} from '@auto-swe/shared/lib/prEvaluationWorkflow';
import type { RunPlanAgentPins } from '@auto-swe/shared/lib/runPlanAgentPins';
import {
  RUN_PLAN_GENERATION_WORKFLOW,
  RUN_PLAN_ROUTE_WORKFLOW,
} from '@auto-swe/shared/lib/runPlanWorkflows';
import {
  RUN_TITLE_WORKFLOW,
  type RunTitleInput,
  runTitleWorkflowId,
} from '@auto-swe/shared/lib/runTitle';
import { resolveTemporalAddress } from '@auto-swe/shared/lib/systemConfig';
import { traceContextClientInterceptor } from '@auto-swe/shared/lib/temporalTracing';
import type {
  ExecutorImageProbeResult,
  ImplementerRuntimeKind,
  RepoSetupFileProposal,
  RepoSetupFileProposalStatus,
} from '@auto-swe/shared/types/api';
import {
  CAMPAIGN_CANCEL_SIGNAL,
  CAMPAIGN_RECONCILER_WORKFLOW_TYPE,
  CAMPAIGN_WORKFLOW_TYPE,
  type CampaignReconcilerInput,
  type CampaignWorkflowInput,
  type ChannelAssistantTurnInput,
  type ConsolidateLessonsInput,
  type EpicRequest,
  type EvalScreenInput,
  type RepoWorkRequest,
  type ScheduledConsolidationInput,
  type ScheduledEvalInput,
  type ScheduledRevalidationInput,
} from '@auto-swe/shared/types/workflow';
import type {
  RunPlanCostEstimate,
  SkeletonReport,
  ValidationReport,
  WorkflowSpec,
} from '@auto-swe/shared/workflow';
import {
  Client,
  Connection,
  defaultPayloadConverter,
  ScheduleClient,
  type ScheduleHandle,
  ScheduleNotFoundError,
  type ScheduleOptionsAction,
  ScheduleOverlapPolicy,
  WorkflowIdConflictPolicy,
  WorkflowIdReusePolicy,
} from '@temporalio/client';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import {
  ORCHESTRATION_WORKFLOW_TYPE,
  type OrchestrationWorkflowInput,
} from '../lib/orchestrationInput.js';
import { TemporalUnavailableError } from '../lib/temporalErrors.js';
import { getErrorName } from './auth.js';

/**
 * One fixed id for the bulk memory re-embed, so Temporal refuses a second while
 * one runs — two walks would embed every stale row twice.
 */
const REEMBED_STALE_MEMORY_WORKFLOW_ID = 'reembed-stale-memory';

export const CONSOLIDATION_SCHEDULE_ID = 'auto-swe-lesson-consolidation';
export const EVAL_SCHEDULE_ID = 'auto-swe-eval-regression';
export const REVALIDATION_SCHEDULE_ID = 'auto-swe-eval-revalidation';
export const REPO_DEPENDENCY_SCAN_SCHEDULE_ID = 'auto-swe-repo-dependency-scan';
export const KNOWLEDGE_BASE_SYNC_SCHEDULE_ID = 'auto-swe-knowledge-base-sync';
export const REPO_ACCESS_SYNC_SCHEDULE_ID = 'auto-swe-repo-access-sync';
export const MODEL_DISCOVERY_SCHEDULE_ID = 'auto-swe-model-discovery';
export const RUN_REAPER_SCHEDULE_ID = 'auto-swe-run-reaper';
export const WORKSPACE_REAPER_SCHEDULE_ID = 'auto-swe-workspace-reaper';
export const AUTOMATION_DECISION_PRUNE_SCHEDULE_ID = 'auto-swe-automation-decision-prune';
export const SKILL_SOURCE_SYNC_SCHEDULE_ID = 'auto-swe-skill-source-sync';
export const MARKETPLACE_SYNC_SCHEDULE_ID = 'auto-swe-marketplace-sync';
export const OUTCOME_REPORT_SCHEDULE_ID = 'auto-swe-outcome-report';
export const SLACK_CHANNEL_SYNC_SCHEDULE_ID = 'auto-swe-slack-channel-sync';
export const CALLBACK_DELIVERY_SCHEDULE_ID = 'auto-swe-callback-delivery';
export const CALLBACK_DELIVERY_PRUNE_SCHEDULE_ID = 'auto-swe-callback-delivery-prune';
export const AGENT_TRANSCRIPT_PRUNE_SCHEDULE_ID = 'auto-swe-agent-transcript-prune';
export const AGENT_TRACE_ROLLUP_SCHEDULE_ID = 'auto-swe-agent-trace-rollup';
export const WORKFLOW_RUN_ROLLUP_SCHEDULE_ID = 'auto-swe-workflow-run-rollup';
export const REPORT_DIGEST_SCHEDULE_ID = 'auto-swe-report-digest';
export const AUDIT_ACTIVITY_PRUNE_SCHEDULE_ID = 'auto-swe-audit-activity-prune';
export const RUN_PLAN_SWEEP_SCHEDULE_ID = 'auto-swe-run-plan-sweep';
export const RUN_HISTORY_PRUNE_SCHEDULE_ID = 'auto-swe-run-history-prune';

/** Temporal Schedule ID for a ScheduledWorkRequest row. */
export function workRequestScheduleId(scheduleRowId: string): string {
  return `auto-swe-scheduled-wr-${scheduleRowId}`;
}

/** Temporal Schedule ID for a SlackChannel's ambient-mode digest (channel assistant P3). */
export function channelAmbientScheduleId(channelId: string): string {
  return `auto-swe-channel-ambient-${channelId}`;
}

/** Temporal Schedule ID for a SlackChannel's reactive-interjection poll (Gap A). */
export function channelReactiveScheduleId(channelId: string): string {
  return `auto-swe-channel-reactive-${channelId}`;
}

/**
 * Everything the recurring-work-request Schedule needs to start
 * RunnableWorkflow. Args are STATIC per Temporal's schedule model — template
 * resolution and the standing workRequestId are snapshotted at save time by
 * the gateway route, not at fire time.
 */
export interface OnboardingPrStatus {
  status: 'running' | 'completed' | 'failed';
  result?: OnboardingPrResult;
  /** A fixed string; never an upstream message or a stack. */
  error?: string;
}

export interface WorkRequestScheduleInput {
  scheduleRowId: string;
  cronExpression: string;
  paused: boolean;
  templateId: string;
  templateVersion: number;
  request: RepoWorkRequest;
}

export interface WorkRequestScheduleStatus {
  exists: boolean;
  paused: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
}

export interface ChannelAmbientScheduleInput {
  channelId: string;
  cronExpression: string;
}

export interface ChannelAmbientScheduleStatus {
  exists: boolean;
  paused: boolean;
  nextRunAt: string | null;
}

export interface ChannelReactiveScheduleInput {
  channelId: string;
  cronExpression: string;
}

export interface ConsolidationScheduleConfig {
  enabled: boolean;
  cronExpression: string;
  minClusterSize: number;
  similarityThreshold: number;
}

export interface ConsolidationScheduleStatus {
  exists: boolean;
  paused: boolean;
  nextRunAt: string | null;
}

export interface EvalScheduleConfig {
  enabled: boolean;
  cronExpression: string;
  datasetSlug: string;
  candidateRef: string;
  baselineRef: string;
}

export interface EvalScheduleStatus {
  exists: boolean;
  paused: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
}

/** Input to start an async NL-generation job. */
export interface WorkflowAuthorJobInput {
  prompt: string;
  teamId: string | null;
  name?: string;
  createdById?: string | null;
}

/** Poll result for an async NL-generation job. */
/** How long a setup-file pull request may wait for a worker before it is reported failed. */
const REPO_SETUP_FILE_PROPOSAL_TIMEOUT = '10 minutes';

export type WorkflowAuthorJobStatus =
  | { status: 'running'; phase?: string }
  | {
      status: 'done';
      result: { templateId: string; name: string; summary: string; attempts: number };
    }
  | { status: 'failed'; code: string; message: string };

/**
 * Input of `RunPlanGenerationWorkflow`, as the worker's `generateRunPlanSpec` activity reads it.
 * The gateway computes every field itself; none of it comes from the client.
 */
export interface RunPlanGenerationInput {
  intent: string;
  mode: RunPlanMode;
  teamId: string;
  orgId?: string | null;
  launchableAgentKeys: string[];
  agentKey?: string | null;
}

/**
 * What the generation workflow records in its Temporal memo, so a poll can tell whose job it is
 * without trusting the job id. The intent is deliberately not here, only its hash.
 */
export interface RunPlanGenerationMemo {
  ownerUserId: string;
  teamId: string;
  repoId: string;
  mode: RunPlanMode;
  intentHash: string;
}

/** The result of `RunPlanGenerationWorkflow` (the worker's `GenerateRunPlanSpecResult`). */
export interface RunPlanGenerationOutput {
  spec: WorkflowSpec;
  mode: RunPlanMode;
  summary: string;
  attempts: number;
  agentPins: RunPlanAgentPins;
  catalogHash: string;
  costEstimate: RunPlanCostEstimate;
  skeletonReport: SkeletonReport;
  validationReport: ValidationReport;
  injected: string[];
  model: string;
}

/** The ApplicationFailure types the generation activity throws, plus the bridge's own fallback. */
export type RunPlanJobFailureCode =
  | 'GENERATION_FAILED'
  | 'PLAN_INPUT_INVALID'
  | 'PLANNED_RUN_TEMPLATE_MISSING'
  | 'AGENTS_UNAVAILABLE'
  | 'GENERATION_UNAVAILABLE';

const RUN_PLAN_JOB_FAILURE_CODES: ReadonlySet<string> = new Set<RunPlanJobFailureCode>([
  'AGENTS_UNAVAILABLE',
  'GENERATION_FAILED',
  'PLAN_INPUT_INVALID',
  'PLANNED_RUN_TEMPLATE_MISSING',
]);

/** Where one generation job stands. `memo` is whatever the workflow was started with. */
export type RunPlanJobState =
  | { status: 'not_found' }
  | { status: 'running'; memo: Record<string, unknown> }
  | {
      status: 'done';
      memo: Record<string, unknown>;
      /** When the workflow closed; a job closed long ago is no longer turned into a plan. */
      closedAt: Date | null;
      /** The input the workflow ran with, read back from its history (the memo has no intent). */
      input: RunPlanGenerationInput;
      result: RunPlanGenerationOutput;
    }
  | { status: 'failed'; memo: Record<string, unknown>; code: RunPlanJobFailureCode };

/** One candidate the router may rank: the gateway has already filtered them by launch rights. */
export interface RunPlanRouteInput {
  intent: string;
  candidates: Array<{ id: string; name: string; description: string }>;
  maxResults: number;
  /** Required: ranking spend is always a team's. */
  teamId: string;
  orgId?: string | null;
}

export interface RunPlanRouteResult {
  matches: Array<{ templateId: string; reason: string; score: number }>;
  noneFit: boolean;
}

export interface RevalidationScheduleConfig {
  enabled: boolean;
  cronExpression: string;
  datasetSlug?: string | null;
}

export interface RevalidationScheduleStatus {
  exists: boolean;
  paused: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
}

/**
 * Repo dependency graph — the periodic re-scan that catches manifest drift and
 * repos newly onboarded since the last sweep (an unresolved suggestion becomes a
 * real edge once its repo exists). The workflow takes no arguments: it fans out
 * over every active git_repo itself.
 */
export interface RepoDependencyScanScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/**
 * The sweep that refreshes cached GitHub permission answers. Like the
 * dependency scan, the workflow discovers its own repository set, so the
 * schedule carries no arguments.
 */
export interface RepoAccessSyncScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

export interface RepoDependencyScanScheduleStatus {
  exists: boolean;
  paused: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
}

/**
 * The provider model-discovery sweep. The workflow lists each GLOBAL provider
 * credential's models itself, so the schedule carries no arguments.
 */
export interface ModelDiscoveryScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/**
 * The run reaper. The workflow finalizes runs whose Temporal execution ended
 * without finalizing them, so the schedule carries no arguments.
 */
export interface RunReaperScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/**
 * The orphaned-workspace reaper. The workflow's activity asks the worker's own
 * backend what to remove, so the schedule carries no arguments.
 */
export interface WorkspaceReaperScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/**
 * The automation ledger's retention sweep. The workflow reads its retention setting itself,
 * so the schedule carries no arguments.
 */
export interface AutomationDecisionPruneScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/**
 * The agent-transcript retention sweep. The workflow reads its retention
 * setting itself, so the schedule carries no arguments.
 */
export interface AgentTranscriptPruneScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/** The audit-log and activity-event retention sweep; the workflow reads its settings itself. */
export interface AuditActivityPruneScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/** The run-plan expiry sweep; the workflow takes no arguments. */
export interface RunPlanSweepScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/** The finished-run retention sweep; the workflow reads its setting itself. */
export interface RunHistoryPruneScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/**
 * The usage rollup sweep. The activity reads its backfill window from the worker's environment,
 * so the schedule carries no arguments.
 */
export interface AgentTraceRollupScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

export interface WorkflowRunRollupScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

export interface ReportDigestScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/**
 * The run-callback sweeps: one sends due deliveries, one deletes old ones. Each
 * workflow reads the outbox (and its retention setting) itself, so the
 * schedules carry no arguments.
 */
export interface CallbackDeliveryScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/**
 * The skill-source sweep. The workflow reads the tracked sources itself, so the
 * schedule carries no arguments.
 */
export interface SkillSourceSyncScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/**
 * The marketplace sweep. The workflow reads the tracked marketplaces itself, so the schedule
 * carries no arguments.
 */
export interface MarketplaceSyncScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/**
 * The outcome-report regeneration. The workflow reads the run data itself, so the schedule carries
 * no arguments.
 */
export interface OutcomeReportScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/**
 * The Slack channel sweep. The workflow reads the active channels itself, so the
 * schedule carries no arguments.
 */
export interface SlackChannelSyncScheduleConfig {
  enabled: boolean;
  cronExpression: string;
}

/** `connecting` covers both the first attempt and every retry after a failed one. */
export type TemporalConnectionState = 'connecting' | 'connected';

export interface TemporalPluginOptions {
  /** Delay before the first connect retry, doubling up to `maxMs`. Tests shrink it. */
  connectBackoffMs?: { initial: number; max: number };
}

/** Retries logged at warn before dropping to debug. */
const CONNECT_WARN_ATTEMPTS = 5;

const DEFAULT_CONNECT_BACKOFF_MS = { initial: 1000, max: 30_000 };

declare module 'fastify' {
  interface FastifyInstance {
    /** Whether the background Temporal connection is up. `/health` reports it. */
    temporalConnection: {
      state: () => TemporalConnectionState;
      /** Resolves once connected (immediately if already). Never rejects. */
      whenConnected: () => Promise<void>;
    };
    temporal: {
      startKnowledgeBaseIndex: (knowledgeBaseId: string) => Promise<void>;
      startRunnableWorkflow: (
        workflowId: string,
        input: { templateId: string; templateVersion: number; request: RepoWorkRequest },
        opts?: {
          /**
           * Refuse to start under the id of a closed execution as well as a running one
           * (`WorkflowIdReusePolicy.REJECT_DUPLICATE`). Absent, the server's default applies. A
           * campaign attempt's id names one attempt for good, so a reused id is never a new run.
           */
          rejectReuse?: boolean;
        }
      ) => Promise<void>;
      /**
       * Whether Temporal has an execution (running or closed) under this id. A `WorkflowNotFound`
       * answer is `false`; any other failure propagates, because "the server did not answer" must
       * not be read as "nothing was started".
       */
      workflowExecutionExists: (workflowId: string) => Promise<boolean>;
      /**
       * Whether the execution under this id is `'running'`, `'closed'` (still in retention, so the
       * id cannot be reused under `REJECT_DUPLICATE`) or `'none'`. Like `workflowExecutionExists`,
       * only `WorkflowNotFound` is `'none'`; any other failure propagates.
       */
      workflowExecutionState: (workflowId: string) => Promise<'running' | 'closed' | 'none'>;
      startEpicWorkflow: (workflowId: string, request: EpicRequest) => Promise<void>;
      /** Start a campaign's fan-out workflow. Its id is `campaign-<campaignId>`. */
      startCampaignWorkflow: (workflowId: string, input: CampaignWorkflowInput) => Promise<void>;
      /**
       * Ask a running campaign to stop. `'not-running'` when Temporal has no running execution to
       * signal (it closed, or is unknown): the caller reconciles the campaign's rows itself, since
       * a finalizer that failed would otherwise leave them open for good.
       */
      signalCampaignCancel: (workflowId: string) => Promise<'signalled' | 'not-running'>;
      /**
       * Start a reconciler campaign's workflow. Its id is `campaign-<campaignId>`, as the legacy
       * workflow's. It holds no queue and `continueAsNew`s, so it carries no execution timeout.
       */
      startCampaignReconcilerWorkflow: (
        workflowId: string,
        input: CampaignReconcilerInput
      ) => Promise<void>;
      /**
       * Deliver one of the reconciler's signals (`CAMPAIGN_CONTROL_SIGNAL`,
       * `CAMPAIGN_PULL_REQUEST_CHANGED_SIGNAL`). `'not-running'` when Temporal has no running
       * execution to signal. The database is the source of truth, so a caller treats a failed
       * delivery as a delay (the reconciler's backstop reads the rows), never as a failed action.
       */
      signalCampaignWorkflow: (
        workflowId: string,
        signalName: string,
        payload: unknown,
        /**
         * Signal-with-start: when given, the reconciler is started with this input under the same
         * id if none is running (a terminated or lost execution is recovered from the rows). The
         * caller has checked the campaign is reconciled and not final; omitted, a signal to a
         * workflow that is not running answers `'not-running'`.
         */
        startInput?: CampaignReconcilerInput
      ) => Promise<'signalled' | 'not-running'>;
      /**
       * Generate a WorkflowSpec from a natural-language description. Unlike the
       * other helpers this is request/response: it starts WorkflowAuthorWorkflow
       * and AWAITS the result (the generate→validate→repair loop runs in the
       * worker, where models bind).
       */
      generateWorkflowSpec: (
        workflowId: string,
        input: {
          prompt: string;
          teamId?: string | null;
          allowShell?: boolean;
          /** When set, refine this spec instead of generating from scratch. */
          baseSpec?: WorkflowSpec;
        }
      ) => Promise<{ spec: WorkflowSpec; summary: string; attempts: number }>;
      /**
       * Hand an in-app assistant conversation its next turn: signal its workflow, starting it
       * first when it is not running (it completes after a while idle).
       */
      sendAssistantTurn: (
        input: AssistantConversationInput,
        turn: AssistantTurnRequest
      ) => Promise<void>;
      /**
       * Signal an orchestration's workflow, starting it first when it is not running (an idle
       * orchestration completes after a while). `input` is used only when it starts.
       */
      signalWithStartOrchestration: (
        orchestrationId: string,
        input: OrchestrationWorkflowInput,
        signal: { name: string; payload: unknown }
      ) => Promise<void>;
      /**
       * Name an in-app assistant conversation now (its user reset the title to automatic). A
       * request while one runs for the same conversation joins it.
       */
      nameAssistantConversation: (input: AssistantTitleInput) => Promise<void>;
      /**
       * Title an agent run from its prompt, after it launched. A second request for the same run
       * while one runs joins it.
       */
      nameAgentRun: (input: RunTitleInput) => Promise<void>;
      /** Explain a WorkflowSpec in plain language (request/response). */
      explainWorkflowSpec: (
        workflowId: string,
        input: { spec: WorkflowSpec; teamId?: string | null }
      ) => Promise<{ explanation: string }>;
      /**
       * Probe a candidate executor image against the workspace contract by
       * starting it as a workspace container (request/response; image pulls
       * can take minutes).
       */
      probeExecutorImage: (
        workflowId: string,
        input: { detectedStack?: unknown; image?: string }
      ) => Promise<ExecutorImageProbeResult>;
      /** Start opening a pull request adding `.auto-swe/setup.yml` (does NOT await it). */
      startRepoSetupFileProposal: (
        workflowId: string,
        input: { connectionId: string; setup: unknown }
      ) => Promise<void>;
      /** Where a `startRepoSetupFileProposal` request stands. */
      getRepoSetupFileProposalStatus: (workflowId: string) => Promise<RepoSetupFileProposalStatus>;
      /** Start an async NL-generation job (does NOT await the result). */
      startWorkflowAuthorJob: (workflowId: string, input: WorkflowAuthorJobInput) => Promise<void>;
      /**
       * Start a run-plan generation job under `workflowId` (does NOT await it). `memo` is stored
       * on the execution so a poll can verify ownership. `started: false` means the id is taken
       * (a retried `Idempotency-Key`): nothing new was started.
       */
      startRunPlanGeneration: (
        workflowId: string,
        input: RunPlanGenerationInput,
        memo: RunPlanGenerationMemo
      ) => Promise<{ started: boolean }>;
      /** Where a generation job stands; never blocks on a running one. */
      getRunPlanJob: (workflowId: string) => Promise<RunPlanJobState>;
      /** Rank launchable templates for a goal (request/response, bounded to a few minutes). */
      routeRunPlan: (workflowId: string, input: RunPlanRouteInput) => Promise<RunPlanRouteResult>;
      /** Poll an async NL-generation job's status/progress/result. */
      getWorkflowAuthorJobStatus: (workflowId: string) => Promise<WorkflowAuthorJobStatus>;
      startChannelAssistant: (
        workflowId: string,
        input: ChannelAssistantTurnInput
      ) => Promise<void>;
      startReembedMemory: (workflowId: string, memoryId: string) => Promise<void>;
      /**
       * Start the bulk re-embed of memory the current embedding model did not
       * produce. `false` when one is already running: there is one at a time.
       */
      startReembedStaleMemory: () => Promise<boolean>;
      /** Whether the bulk re-embed is running now. */
      isReembedStaleMemoryRunning: () => Promise<boolean>;
      startRepoDependencyInference: (workflowId: string, repoId: string) => Promise<void>;
      startEvalRunWorkflow: (
        workflowId: string,
        input: {
          evalRunId: string;
          datasetId: string;
          candidateRef: string;
          baselineRef: string;
          candidateRuntime?: ImplementerRuntimeKind | null;
          baselineRuntime?: ImplementerRuntimeKind | null;
        }
      ) => Promise<void>;
      replaceEvalLessons: (datasetId: string, lessons: EvalLessonInput[]) => Promise<number>;
      /**
       * Flake-screen a dataset's never-screened cases (EvalScreenWorkflow). Joins
       * a screen already running under the same id instead of failing.
       */
      startEvalScreenWorkflow: (workflowId: string, input: EvalScreenInput) => Promise<void>;
      /**
       * Evaluate one pull request. The id is derived from the webhook delivery, so a
       * redelivery (even after the first run finished) is a no-op rather than an error.
       */
      startPrEvaluationWorkflow: (workflowId: string, input: PrEvaluationInput) => Promise<void>;
      startReviewFixRetry: (
        workflowId: string,
        input: { runId: string; attemptId: string; automationId?: string }
      ) => Promise<void>;
      /**
       * Open (or update) the pull request that adds a repository's `.auto-swe/` config files.
       * Joins a run still going under the same id; once it has closed, the same id starts a
       * fresh run, which finds nothing to do or refreshes the branch.
       */
      startOnboardingPrWorkflow: (workflowId: string, input: OnboardingPrInput) => Promise<void>;
      /** The run's state, with fixed-string failures; null when Temporal has no such execution. */
      getOnboardingPrStatus: (workflowId: string) => Promise<OnboardingPrStatus | null>;
      startConsolidationWorkflow: (
        workflowId: string,
        input: ConsolidateLessonsInput
      ) => Promise<void>;
      signalWorkflow: (workflowId: string, signalName: string, args?: unknown[]) => Promise<void>;
      isWorkflowRunning: (workflowId: string) => Promise<boolean>;
      /**
       * True only when the execution is definitively finished or does not exist
       * (`isWorkflowStatusFinished`, shared with the worker). Anything uncertain
       * is `false`; an unreachable Temporal throws.
       */
      isWorkflowGone: (workflowId: string) => Promise<boolean>;
      /**
       * The ledger status a finished execution closes its row with
       * (`closedLedgerStatusFor`; FAILED when it does not exist), null while it
       * runs; an unreachable Temporal throws.
       */
      workflowSettledStatus: (workflowId: string) => Promise<ClosedLedgerStatus | null>;
      cancelWorkflow: (workflowId: string) => Promise<void>;
      syncConsolidationSchedule: (config: ConsolidationScheduleConfig) => Promise<void>;
      getConsolidationScheduleStatus: () => Promise<ConsolidationScheduleStatus>;
      triggerConsolidationNow: () => Promise<void>;
      syncEvalSchedule: (config: EvalScheduleConfig) => Promise<void>;
      getEvalScheduleStatus: () => Promise<EvalScheduleStatus>;
      triggerEvalNow: () => Promise<void>;
      syncRevalidationSchedule: (config: RevalidationScheduleConfig) => Promise<void>;
      getRevalidationScheduleStatus: () => Promise<RevalidationScheduleStatus>;
      triggerRevalidationNow: () => Promise<void>;
      syncRepoDependencyScanSchedule: (config: RepoDependencyScanScheduleConfig) => Promise<void>;
      syncKnowledgeBaseSyncSchedule: (config: RepoDependencyScanScheduleConfig) => Promise<void>;
      syncRepoAccessSyncSchedule: (config: RepoAccessSyncScheduleConfig) => Promise<void>;
      syncModelDiscoverySchedule: (config: ModelDiscoveryScheduleConfig) => Promise<void>;
      syncRunReaperSchedule: (config: RunReaperScheduleConfig) => Promise<void>;
      syncWorkspaceReaperSchedule: (config: WorkspaceReaperScheduleConfig) => Promise<void>;
      syncCallbackDeliverySchedule: (config: CallbackDeliveryScheduleConfig) => Promise<void>;
      syncCallbackDeliveryPruneSchedule: (config: CallbackDeliveryScheduleConfig) => Promise<void>;
      syncAutomationDecisionPruneSchedule: (
        config: AutomationDecisionPruneScheduleConfig
      ) => Promise<void>;
      syncAgentTranscriptPruneSchedule: (
        config: AgentTranscriptPruneScheduleConfig
      ) => Promise<void>;
      syncAgentTraceRollupSchedule: (config: AgentTraceRollupScheduleConfig) => Promise<void>;
      syncWorkflowRunRollupSchedule: (config: WorkflowRunRollupScheduleConfig) => Promise<void>;
      syncReportDigestSchedule: (config: ReportDigestScheduleConfig) => Promise<void>;
      triggerReportDigestTest: (subscriptionId: string) => Promise<void>;
      syncAuditActivityPruneSchedule: (config: AuditActivityPruneScheduleConfig) => Promise<void>;
      syncRunPlanSweepSchedule: (config: RunPlanSweepScheduleConfig) => Promise<void>;
      syncRunHistoryPruneSchedule: (config: RunHistoryPruneScheduleConfig) => Promise<void>;
      syncSkillSourceSyncSchedule: (config: SkillSourceSyncScheduleConfig) => Promise<void>;
      syncMarketplaceSyncSchedule: (config: MarketplaceSyncScheduleConfig) => Promise<void>;
      syncOutcomeReportSchedule: (config: OutcomeReportScheduleConfig) => Promise<void>;
      syncSlackChannelSyncSchedule: (config: SlackChannelSyncScheduleConfig) => Promise<void>;
      getRepoDependencyScanScheduleStatus: () => Promise<RepoDependencyScanScheduleStatus>;
      triggerRepoDependencyScanNow: () => Promise<void>;
      /**
       * Scan ONE repository's dependencies and stack now (a just-onboarded repository), instead of
       * waiting for the weekly sweep. A scan of that repository already running is joined.
       */
      startRepoDependencyScan: (repoId: string) => Promise<void>;
      syncWorkRequestSchedule: (input: WorkRequestScheduleInput) => Promise<void>;
      deleteWorkRequestSchedule: (scheduleRowId: string) => Promise<void>;
      triggerWorkRequestSchedule: (scheduleRowId: string) => Promise<void>;
      getWorkRequestScheduleStatus: (scheduleRowId: string) => Promise<WorkRequestScheduleStatus>;
      syncChannelAmbientSchedule: (input: ChannelAmbientScheduleInput) => Promise<void>;
      deleteChannelAmbientSchedule: (channelId: string) => Promise<void>;
      getChannelAmbientScheduleStatus: (channelId: string) => Promise<ChannelAmbientScheduleStatus>;
      syncChannelReactiveSchedule: (input: ChannelReactiveScheduleInput) => Promise<void>;
      deleteChannelReactiveSchedule: (channelId: string) => Promise<void>;
    };
  }
}

/**
 * The input a closed generation workflow was started with, from the first event of its history.
 * The memo holds no intent text, and the plan record needs it; Temporal already keeps it.
 */
async function readRunPlanJobInput(handle: {
  fetchHistory: () => Promise<{
    events?: Array<{
      workflowExecutionStartedEventAttributes?: {
        input?: { payloads?: unknown[] | null } | null;
      } | null;
    }> | null;
  }>;
}): Promise<RunPlanGenerationInput> {
  const history = await handle.fetchHistory();
  const payload =
    history.events?.[0]?.workflowExecutionStartedEventAttributes?.input?.payloads?.[0];
  if (!payload) {
    throw new Error('the generation workflow has no recorded input');
  }
  return defaultPayloadConverter.fromPayload(payload as never) as RunPlanGenerationInput;
}

const temporalPlugin: FastifyPluginAsync<TemporalPluginOptions> = async (fastify, opts) => {
  const address = resolveTemporalAddress();
  const backoff = opts.connectBackoffMs ?? DEFAULT_CONNECT_BACKOFF_MS;

  // The plugin registers at once and connects in the background: an unreachable
  // Temporal must not stop the gateway from booting (it would fail plugin
  // registration with a timeout). Until the first connect succeeds every
  // `fastify.temporal.*` call rejects with TemporalUnavailableError. After it,
  // the SDK's gRPC channel reconnects on its own when the server drops.
  let live: { connection: Connection; client: Client; schedules: ScheduleClient } | null = null;
  let closing = false;
  let retryTimer: NodeJS.Timeout | undefined;
  let markConnected: () => void = () => undefined;
  const connected = new Promise<void>((resolve) => {
    markConnected = resolve;
  });

  function active() {
    if (!live) {
      throw new TemporalUnavailableError();
    }
    return live;
  }
  // Forward every property access to the live SDK object, so the helpers below
  // read exactly as they would against a connected client.
  const client = new Proxy({} as Client, {
    get: (_target, prop) => Reflect.get(active().client, prop),
  });
  const schedules = new Proxy({} as ScheduleClient, {
    get: (_target, prop) => Reflect.get(active().schedules, prop),
  });

  async function connectWithRetry(): Promise<void> {
    let delay = backoff.initial;
    for (let attempt = 1; !closing; attempt++) {
      let connection: Connection | undefined;
      try {
        connection = await Connection.connect({ address });
        if (closing) {
          await connection.close().catch(() => undefined);
          return;
        }
        live = {
          client: new Client({
            connection,
            // Stamps the request's trace context on every workflow it starts, so the
            // run's activities join the request's trace (see shared/lib/temporalTracing).
            interceptors: { workflow: [traceContextClientInterceptor()] },
          }),
          connection,
          schedules: new ScheduleClient({ connection }),
        };
        fastify.log.info({ address, attempt }, 'connected to Temporal');
        markConnected();
        return;
      } catch (err) {
        // A connection opened but unusable (client construction threw) must not leak.
        await connection?.close().catch(() => undefined);
        // Warn with the error for the first attempts, then a one-line debug per retry:
        // a long outage must not fill the log with the same stack every 30 seconds.
        const note = { address, attempt, retryInMs: delay };
        if (attempt <= CONNECT_WARN_ATTEMPTS) {
          fastify.log.warn(
            { ...note, err: attempt === 1 ? err : String(err) },
            'Temporal is unreachable; the gateway keeps running without it and will retry'
          );
        } else {
          fastify.log.debug({ ...note, err: String(err) }, 'Temporal still unreachable');
        }
        await new Promise<void>((resolve) => {
          retryTimer = setTimeout(resolve, delay);
          retryTimer.unref();
        });
        delay = Math.min(delay * 2, backoff.max);
      }
    }
  }
  void connectWithRetry();

  fastify.decorate('temporalConnection', {
    state: (): TemporalConnectionState => (live ? 'connected' : 'connecting'),
    whenConnected: () => connected,
  });

  function makeScheduleAction(input: ScheduledConsolidationInput) {
    return {
      args: [input],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType: 'ScheduledConsolidationWorkflow',
    };
  }

  // Re-validation schedule action: starts ScheduledRevalidationWorkflow, which
  // re-runs each EvalCase's reference against current repo state to detect stale cases.
  function makeRevalidationScheduleAction(input: ScheduledRevalidationInput) {
    return {
      args: [input],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType: 'ScheduledRevalidationWorkflow',
    };
  }

  // Repo-dependency re-scan action. The workflow discovers its own repo set, so
  // the schedule carries no arguments.
  function makeRepoDependencyScanScheduleAction() {
    return {
      args: [] as unknown[],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType: 'ScheduledRepoDependencyScanWorkflow',
    };
  }

  // Permission-sweep action. The workflow discovers its own (user, repo) pairs,
  // so the schedule carries no arguments.
  function makeRepoAccessSyncScheduleAction() {
    return {
      args: [] as unknown[],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType: 'ScheduledRepoAccessSyncWorkflow',
    };
  }

  // Model-discovery action. The workflow lists the providers itself, so the
  // schedule carries no arguments.
  function makeModelDiscoveryScheduleAction() {
    return {
      args: [] as unknown[],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType: 'ScheduledModelDiscoveryWorkflow',
    };
  }

  // Run-reaper action. The workflow finds the stranded runs itself, so the
  // schedule carries no arguments.
  function makeRunReaperScheduleAction() {
    return {
      args: [] as unknown[],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType: 'ScheduledRunReaperWorkflow',
    };
  }

  // Workspace-reaper action. The activity finds the orphans itself.
  function makeWorkspaceReaperScheduleAction() {
    return {
      args: [] as unknown[],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType: 'ScheduledWorkspaceReaperWorkflow',
    };
  }

  // Automation-ledger retention action. The workflow reads its setting itself.
  function makeAutomationDecisionPruneScheduleAction() {
    return {
      args: [] as unknown[],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType: 'ScheduledAutomationDecisionPruneWorkflow',
    };
  }

  // Run-callback sweep actions. Each workflow reads the outbox itself.
  function makeSweepAction(workflowType: string) {
    return {
      args: [] as unknown[],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType,
    };
  }

  // Skill-source sweep action. The workflow lists the sources itself, so the
  // schedule carries no arguments.
  function makeSkillSourceSyncScheduleAction() {
    return {
      args: [] as unknown[],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType: 'ScheduledSkillSourceSyncWorkflow',
    };
  }

  // Marketplace sweep action. The workflow lists the marketplaces itself, so the schedule carries
  // no arguments.
  function makeMarketplaceSyncScheduleAction() {
    return {
      args: [] as unknown[],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType: 'ScheduledMarketplaceSyncWorkflow',
    };
  }

  // Outcome-report action. The workflow reads the run data itself, so the schedule carries no
  // arguments.
  function makeOutcomeReportScheduleAction() {
    return {
      args: [] as unknown[],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType: 'ScheduledOutcomeReportWorkflow',
    };
  }

  // Slack channel sweep action. The workflow lists the channels itself, so the
  // schedule carries no arguments.
  function makeSlackChannelSyncScheduleAction() {
    return {
      args: [] as unknown[],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType: 'ScheduledSlackChannelSyncWorkflow',
    };
  }

  // Eval-regression schedule action: starts ScheduledEvalWorkflow, which
  // resolves the dataset slug and creates a fresh EvalRun row on each fire.
  function makeEvalScheduleAction(input: ScheduledEvalInput) {
    return {
      args: [input],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowType: 'ScheduledEvalWorkflow',
    };
  }

  /**
   * Schedule action for a recurring work request: starts the existing
   * RunnableWorkflow directly. The base `workflowId` is `sched-<rowId>`;
   * Temporal appends the per-fire scheduled timestamp to it (server default —
   * see temporal.api.schedule.v1 `Schedule.Action` / `workflow_id` docs:
   * "it may have a timestamp appended for uniqueness"), so every fire gets a
   * unique workflow ID and therefore its own WorkflowRun row.
   */
  function makeWorkRequestScheduleAction(input: WorkRequestScheduleInput) {
    return {
      args: [
        {
          request: input.request,
          templateId: input.templateId,
          templateVersion: input.templateVersion,
        },
      ],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowId: `sched-${input.scheduleRowId}`,
      workflowType: 'RunnableWorkflow',
    };
  }

  /**
   * Build a schedule action that starts a per-channel workflow on each fire.
   * The base `workflowId` is `<workflowIdPrefix>-<channelId>`; Temporal appends
   * the per-fire scheduled timestamp for uniqueness, so each fire gets its own
   * WorkflowRun.
   */
  function makeChannelScheduleAction(
    channelId: string,
    workflowIdPrefix: string,
    workflowType: string
  ) {
    return {
      args: [{ channelId }],
      taskQueue: 'engineering-workflow',
      type: 'startWorkflow' as const,
      workflowId: `${workflowIdPrefix}-${channelId}`,
      workflowType,
    };
  }

  /**
   * Shared describe-or-create reconciliation for a single Temporal Schedule.
   * If the schedule already exists, its cron + action (and, when `paused` is
   * provided, its paused state — preserving the rest of `prev.state`) are
   * updated in place; otherwise it is created with the SKIP overlap policy (a
   * fire while the previous run is still in flight is dropped, not stacked).
   * When `paused` is omitted, neither branch touches schedule state.
   */
  /**
   * `describe()` distinguishes "no such schedule" from "Temporal is unreachable"
   * only by error class. Treating every error as not-found made an outage look
   * like a clean slate: deletes reported success (leaving live schedules that
   * kept firing runs no row could stop) and status reads showed "not scheduled".
   */
  async function scheduleExists(handle: ScheduleHandle): Promise<boolean> {
    try {
      await handle.describe();
      return true;
    } catch (err) {
      if (err instanceof ScheduleNotFoundError) {
        return false;
      }
      throw err;
    }
  }

  async function deleteScheduleIfExists(scheduleId: string): Promise<void> {
    try {
      await schedules.getHandle(scheduleId).delete();
    } catch (err) {
      if (!(err instanceof ScheduleNotFoundError)) {
        throw err;
      }
      // Already gone (or never created) — deletion is idempotent.
    }
  }

  async function upsertSchedule(
    scheduleId: string,
    opts: { action: ScheduleOptionsAction; cronExpression: string; paused?: boolean }
  ): Promise<void> {
    const handle = schedules.getHandle(scheduleId);
    if (await scheduleExists(handle)) {
      // Schedule exists — update it in place. Any failure here is real
      // (timeout, bad cron, conflict) and must surface, not fall into create.
      await handle.update((prev) => ({
        ...prev,
        action: opts.action,
        spec: { cronExpressions: [opts.cronExpression] },
        ...(opts.paused !== undefined ? { state: { ...prev.state, paused: opts.paused } } : {}),
      }));
    } else {
      // Schedule doesn't exist yet — create it.
      await schedules.create({
        action: opts.action,
        policies: { overlap: ScheduleOverlapPolicy.SKIP },
        scheduleId,
        spec: { cronExpressions: [opts.cronExpression] },
        ...(opts.paused !== undefined ? { state: { paused: opts.paused } } : {}),
      });
    }
  }

  fastify.decorate('temporal', {
    async cancelWorkflow(workflowId: string): Promise<void> {
      const handle = client.workflow.getHandle(workflowId);
      await handle.cancel();
    },

    // ── Channel ambient-mode digest schedules (one Temporal Schedule per
    //    SlackChannel with ambientEnabled + ambientCron) ──

    async deleteChannelAmbientSchedule(channelId: string): Promise<void> {
      await deleteScheduleIfExists(channelAmbientScheduleId(channelId));
    },

    async deleteChannelReactiveSchedule(channelId: string): Promise<void> {
      await deleteScheduleIfExists(channelReactiveScheduleId(channelId));
    },

    // ── Recurring work-request schedules (one Temporal Schedule per
    //    ScheduledWorkRequest row) ──

    async deleteWorkRequestSchedule(scheduleRowId: string): Promise<void> {
      await deleteScheduleIfExists(workRequestScheduleId(scheduleRowId));
    },

    async explainWorkflowSpec(
      workflowId: string,
      input: { spec: WorkflowSpec; teamId?: string | null }
    ): Promise<{ explanation: string }> {
      return (await client.workflow.execute('WorkflowExplainWorkflow', {
        args: [input],
        taskQueue: 'engineering-workflow',
        workflowExecutionTimeout: '3 minutes',
        workflowId,
      })) as { explanation: string };
    },

    async generateWorkflowSpec(
      workflowId: string,
      input: {
        prompt: string;
        teamId?: string | null;
        allowShell?: boolean;
        baseSpec?: WorkflowSpec;
      }
    ): Promise<{ spec: WorkflowSpec; summary: string; attempts: number }> {
      // execute() = start + await result. Bounded above the activity's 5m
      // start-to-close so the workflow doesn't time out before the activity does.
      return (await client.workflow.execute('WorkflowAuthorWorkflow', {
        args: [input],
        taskQueue: 'engineering-workflow',
        workflowExecutionTimeout: '6 minutes',
        workflowId,
      })) as { spec: WorkflowSpec; summary: string; attempts: number };
    },

    async getChannelAmbientScheduleStatus(
      channelId: string
    ): Promise<ChannelAmbientScheduleStatus> {
      try {
        const handle = schedules.getHandle(channelAmbientScheduleId(channelId));
        const desc = await handle.describe();
        const nextTimes = desc.info.nextActionTimes;
        return {
          exists: true,
          nextRunAt: nextTimes.length > 0 ? nextTimes[0].toISOString() : null,
          paused: desc.state.paused,
        };
      } catch (err) {
        if (!(err instanceof ScheduleNotFoundError)) {
          throw err;
        }
        return { exists: false, nextRunAt: null, paused: false };
      }
    },

    async getConsolidationScheduleStatus(): Promise<ConsolidationScheduleStatus> {
      try {
        const handle = schedules.getHandle(CONSOLIDATION_SCHEDULE_ID);
        const desc = await handle.describe();
        const nextTimes = desc.info.nextActionTimes;
        return {
          exists: true,
          nextRunAt: nextTimes.length > 0 ? nextTimes[0].toISOString() : null,
          paused: desc.state.paused,
        };
      } catch (err) {
        if (!(err instanceof ScheduleNotFoundError)) {
          throw err;
        }
        return { exists: false, nextRunAt: null, paused: false };
      }
    },

    async getEvalScheduleStatus(): Promise<EvalScheduleStatus> {
      try {
        const handle = schedules.getHandle(EVAL_SCHEDULE_ID);
        const desc = await handle.describe();
        const nextTimes = desc.info.nextActionTimes;
        const lastAction = desc.info.recentActions.at(-1);
        return {
          exists: true,
          lastRunAt: lastAction ? lastAction.takenAt.toISOString() : null,
          nextRunAt: nextTimes.length > 0 ? nextTimes[0].toISOString() : null,
          paused: desc.state.paused,
        };
      } catch (err) {
        if (!(err instanceof ScheduleNotFoundError)) {
          throw err;
        }
        return { exists: false, lastRunAt: null, nextRunAt: null, paused: false };
      }
    },

    async getOnboardingPrStatus(workflowId: string): Promise<OnboardingPrStatus | null> {
      const handle = client.workflow.getHandle(workflowId);
      let name: string;
      try {
        name = (await handle.describe()).status.name;
      } catch (err) {
        if (getErrorName(err) === 'WorkflowNotFoundError') {
          return null;
        }
        throw err;
      }
      if (name === 'COMPLETED') {
        try {
          return { result: (await handle.result()) as OnboardingPrResult, status: 'completed' };
        } catch {
          return { error: 'The pull request result could not be read', status: 'failed' };
        }
      }
      if (isWorkflowStatusFinished(name)) {
        return { error: 'The onboarding pull request could not be opened', status: 'failed' };
      }
      return { status: 'running' };
    },

    async getRepoDependencyScanScheduleStatus(): Promise<RepoDependencyScanScheduleStatus> {
      try {
        const handle = schedules.getHandle(REPO_DEPENDENCY_SCAN_SCHEDULE_ID);
        const desc = await handle.describe();
        const nextTimes = desc.info.nextActionTimes;
        const lastAction = desc.info.recentActions.at(-1);
        return {
          exists: true,
          lastRunAt: lastAction ? lastAction.takenAt.toISOString() : null,
          nextRunAt: nextTimes.length > 0 ? nextTimes[0].toISOString() : null,
          paused: desc.state.paused,
        };
      } catch (err) {
        if (!(err instanceof ScheduleNotFoundError)) {
          throw err;
        }
        return { exists: false, lastRunAt: null, nextRunAt: null, paused: false };
      }
    },

    async getRepoSetupFileProposalStatus(workflowId: string): Promise<RepoSetupFileProposalStatus> {
      const handle = client.workflow.getHandle(workflowId);
      let desc: Awaited<ReturnType<typeof handle.describe>>;
      try {
        desc = await handle.describe();
      } catch (err) {
        // Only "no such execution" says anything about the request; Temporal being unreachable
        // must not read as a failure the user would then retry.
        if (getErrorName(err) !== 'WorkflowNotFoundError') {
          throw err;
        }
        return { detail: 'request not found', reason: 'error', status: 'failed' };
      }
      const name = desc.status.name;
      if (name === 'RUNNING') {
        return { status: 'queued' };
      }
      if (name === 'TIMED_OUT') {
        return {
          detail: `no worker finished the request within ${REPO_SETUP_FILE_PROPOSAL_TIMEOUT}`,
          reason: 'error',
          status: 'failed',
        };
      }
      try {
        const result = (await handle.result()) as RepoSetupFileProposal;
        return result.ok
          ? {
              branch: result.branch,
              prNumber: result.prNumber,
              prUrl: result.prUrl,
              status: 'opened',
            }
          : { detail: result.detail, reason: result.reason, status: 'failed' };
      } catch (err) {
        return {
          detail: err instanceof Error ? err.message : 'the request failed',
          reason: 'error',
          status: 'failed',
        };
      }
    },

    async getRevalidationScheduleStatus(): Promise<RevalidationScheduleStatus> {
      try {
        const handle = schedules.getHandle(REVALIDATION_SCHEDULE_ID);
        const desc = await handle.describe();
        const nextTimes = desc.info.nextActionTimes;
        const lastAction = desc.info.recentActions.at(-1);
        return {
          exists: true,
          lastRunAt: lastAction ? lastAction.takenAt.toISOString() : null,
          nextRunAt: nextTimes.length > 0 ? nextTimes[0].toISOString() : null,
          paused: desc.state.paused,
        };
      } catch (err) {
        if (!(err instanceof ScheduleNotFoundError)) {
          throw err;
        }
        return { exists: false, lastRunAt: null, nextRunAt: null, paused: false };
      }
    },

    async getRunPlanJob(workflowId: string): Promise<RunPlanJobState> {
      const handle = client.workflow.getHandle(workflowId);
      let desc: Awaited<ReturnType<typeof handle.describe>>;
      try {
        desc = await handle.describe();
      } catch (err) {
        // Only "no such execution" means the job is gone; an unreachable server says nothing.
        if (getErrorName(err) === 'WorkflowNotFoundError') {
          return { status: 'not_found' };
        }
        throw err;
      }
      const memo = (desc.memo ?? {}) as Record<string, unknown>;
      const name = desc.status.name;
      if (name === 'RUNNING') {
        return { memo, status: 'running' };
      }
      if (name === 'COMPLETED') {
        try {
          const result = (await handle.result()) as RunPlanGenerationOutput;
          const input = await readRunPlanJobInput(handle);
          return {
            closedAt: desc.closeTime ?? null,
            input,
            memo,
            result,
            status: 'done',
          };
        } catch {
          return { code: 'GENERATION_UNAVAILABLE', memo, status: 'failed' };
        }
      }
      // Terminal non-success: the structured ApplicationFailure type, anywhere in the cause chain.
      let code: RunPlanJobFailureCode = 'GENERATION_UNAVAILABLE';
      try {
        await handle.result();
      } catch (err) {
        let cur: unknown = err;
        for (let i = 0; i < 6 && cur instanceof Error; i++) {
          const t = (cur as { type?: unknown }).type;
          if (typeof t === 'string' && RUN_PLAN_JOB_FAILURE_CODES.has(t)) {
            code = t as RunPlanJobFailureCode;
            break;
          }
          cur = (cur as { cause?: unknown }).cause;
        }
      }
      return { code, memo, status: 'failed' };
    },

    async getWorkflowAuthorJobStatus(workflowId: string): Promise<WorkflowAuthorJobStatus> {
      const handle = client.workflow.getHandle(workflowId);
      let desc: Awaited<ReturnType<typeof handle.describe>>;
      try {
        desc = await handle.describe();
      } catch (err) {
        // Only "no such execution" means the job is gone. Any other failure (Temporal
        // unreachable, a timeout) says nothing about the job, so it must not be
        // reported as failed — the poller would stop and the user would retry a live job.
        if (getErrorName(err) !== 'WorkflowNotFoundError') {
          throw err;
        }
        return { code: 'NOT_FOUND', message: 'Generation job not found', status: 'failed' };
      }
      const name = desc.status.name;
      if (name === 'RUNNING') {
        let phase: string | undefined;
        try {
          const p = (await handle.query('authorJobProgress')) as { phase?: string };
          phase = p?.phase;
        } catch {
          // Query may race the handler registration at the very start — omit phase.
        }
        return { phase, status: 'running' };
      }
      if (name === 'COMPLETED') {
        // Guard the result fetch too: a payload/codec error on an otherwise
        // completed job should surface as a structured failure, not a 500 that
        // leaves the poller stuck on "Generating…".
        try {
          const full = (await handle.result()) as {
            templateId: string;
            name: string;
            summary: string;
            attempts: number;
          };
          // Only the fields a job returns, whatever else the workflow result carries.
          const { attempts, name: jobName, summary, templateId } = full;
          return { result: { attempts, name: jobName, summary, templateId }, status: 'done' };
        } catch {
          return {
            code: 'GENERATION_UNAVAILABLE',
            message: 'Generation finished but its result could not be read. Please try again.',
            status: 'failed',
          };
        }
      }
      // Terminal non-success: classify the failure. Prefer the structured
      // ApplicationFailure `type` (e.g. 'SHELL_NOT_ALLOWED'); fall back to the
      // message marker for the generation-failure case.
      let code = 'GENERATION_UNAVAILABLE';
      let message = 'Generation failed. Please try again.';
      try {
        await handle.result();
      } catch (err) {
        const types: string[] = [];
        const messages: string[] = [];
        let cur: unknown = err;
        for (let i = 0; i < 6 && cur instanceof Error; i++) {
          messages.push(cur.message);
          const t = (cur as { type?: unknown }).type;
          if (typeof t === 'string') {
            types.push(t);
          }
          cur = (cur as { cause?: unknown }).cause;
        }
        if (types.includes('SHELL_NOT_ALLOWED')) {
          code = 'SHELL_NOT_ALLOWED';
          message =
            'The generated workflow uses shell/container steps, which must be authored on the canvas.';
        } else if (messages.some((m) => m.includes('could not produce a valid WorkflowSpec'))) {
          code = 'GENERATION_FAILED';
          message =
            'The author agent could not produce a valid workflow from that description. Try rephrasing with more detail.';
        }
      }
      return { code, message, status: 'failed' };
    },

    async getWorkRequestScheduleStatus(scheduleRowId: string): Promise<WorkRequestScheduleStatus> {
      try {
        const handle = schedules.getHandle(workRequestScheduleId(scheduleRowId));
        const desc = await handle.describe();
        const nextTimes = desc.info.nextActionTimes;
        const lastAction = desc.info.recentActions.at(-1);
        return {
          exists: true,
          lastRunAt: lastAction ? lastAction.takenAt.toISOString() : null,
          nextRunAt: nextTimes.length > 0 ? nextTimes[0].toISOString() : null,
          paused: desc.state.paused,
        };
      } catch (err) {
        if (!(err instanceof ScheduleNotFoundError)) {
          throw err;
        }
        return { exists: false, lastRunAt: null, nextRunAt: null, paused: false };
      }
    },

    async isReembedStaleMemoryRunning(): Promise<boolean> {
      try {
        const desc = await client.workflow.getHandle(REEMBED_STALE_MEMORY_WORKFLOW_ID).describe();
        return desc.status.name === 'RUNNING';
      } catch (err) {
        if (getErrorName(err) === 'WorkflowNotFoundError') {
          return false;
        }
        throw err;
      }
    },

    /**
     * Is there an open execution under this id right now?
     *
     * For callers that must decide something expensive BEFORE signalling, and
     * for whom "there is nothing here" is the common answer. Signalling and
     * reading the not-found error is cheaper when the decision is free; it is
     * the wrong order when the decision costs an API call to a third party.
     *
     * Not-found and closed are the same answer — neither can receive a signal —
     * and any other error propagates, because "the server did not answer" must
     * not be read as "there is nothing running".
     */
    async isWorkflowGone(workflowId: string): Promise<boolean> {
      try {
        const description = await client.workflow.getHandle(workflowId).describe();
        return isWorkflowStatusFinished(description.status.name);
      } catch (err) {
        if (getErrorName(err) === 'WorkflowNotFoundError') {
          return true;
        }
        throw err;
      }
    },

    async isWorkflowRunning(workflowId: string): Promise<boolean> {
      try {
        const description = await client.workflow.getHandle(workflowId).describe();
        return description.status.name === 'RUNNING';
      } catch (err) {
        if (getErrorName(err) === 'WorkflowNotFoundError') {
          return false;
        }
        throw err;
      }
    },

    async nameAgentRun(input) {
      try {
        await client.workflow.start(RUN_TITLE_WORKFLOW, {
          args: [input],
          taskQueue: 'engineering-workflow',
          workflowId: runTitleWorkflowId(input.workRequestId),
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        });
      } catch (err) {
        if (getErrorName(err) !== 'WorkflowExecutionAlreadyStartedError') {
          throw err;
        }
      }
    },

    async nameAssistantConversation(input) {
      // A server that ignores the conflict policy answers a running id with
      // WorkflowExecutionAlreadyStartedError, which is the same join.
      try {
        await client.workflow.start(ASSISTANT_TITLE_WORKFLOW, {
          args: [input],
          taskQueue: 'engineering-workflow',
          workflowId: assistantTitleWorkflowId(input.conversationId),
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        });
      } catch (err) {
        if (getErrorName(err) !== 'WorkflowExecutionAlreadyStartedError') {
          throw err;
        }
      }
    },

    async probeExecutorImage(
      workflowId: string,
      input: { detectedStack?: unknown; image?: string }
    ): Promise<ExecutorImageProbeResult> {
      // execute() = start + await result. The bound sits above the activity's
      // 10-minute start-to-close (image pulls are slow) so the workflow does
      // not time out before the activity does.
      return (await client.workflow.execute('ExecutorImageProbeWorkflow', {
        args: [input],
        taskQueue: 'engineering-workflow',
        workflowExecutionTimeout: '11 minutes',
        workflowId,
      })) as ExecutorImageProbeResult;
    },

    async replaceEvalLessons(datasetId, lessons) {
      return (await client.workflow.execute('ReplaceEvalLessonsWorkflow', {
        args: [{ datasetId, lessons }],
        taskQueue: 'engineering-workflow',
        workflowExecutionTimeout: '6m',
        workflowId: `eval-corpus-${randomUUID()}`,
      })) as number;
    },

    async routeRunPlan(workflowId: string, input: RunPlanRouteInput): Promise<RunPlanRouteResult> {
      return (await client.workflow.execute(RUN_PLAN_ROUTE_WORKFLOW, {
        args: [input],
        taskQueue: 'engineering-workflow',
        workflowExecutionTimeout: '4 minutes',
        workflowId,
      })) as RunPlanRouteResult;
    },

    async sendAssistantTurn(input, turn) {
      await client.workflow.signalWithStart(ASSISTANT_CONVERSATION_WORKFLOW, {
        args: [input],
        signal: ASSISTANT_TURN_SIGNAL,
        signalArgs: [turn],
        taskQueue: 'engineering-workflow',
        workflowId: assistantConversationWorkflowId(input.conversationId),
      });
    },

    async signalCampaignCancel(workflowId: string): Promise<'signalled' | 'not-running'> {
      try {
        await client.workflow.getHandle(workflowId).signal(CAMPAIGN_CANCEL_SIGNAL);
        return 'signalled';
      } catch (err) {
        // A closed or forgotten execution cannot receive the signal. There is nothing left to
        // stop, but its finalizer may not have closed the rows; the route reconciles them.
        if (getErrorName(err) !== 'WorkflowNotFoundError') {
          throw err;
        }
        return 'not-running';
      }
    },

    async signalCampaignWorkflow(
      workflowId: string,
      signalName: string,
      payload: unknown,
      startInput?: CampaignReconcilerInput
    ): Promise<'signalled' | 'not-running'> {
      if (startInput) {
        await client.workflow.signalWithStart(CAMPAIGN_RECONCILER_WORKFLOW_TYPE, {
          args: [startInput],
          signal: signalName,
          signalArgs: [payload],
          taskQueue: 'engineering-workflow',
          workflowId,
          // A closed or terminated reconciler leaves the id free: the rows are what it recovers from.
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
        });
        return 'signalled';
      }
      try {
        await client.workflow.getHandle(workflowId).signal(signalName, payload);
        return 'signalled';
      } catch (err) {
        if (getErrorName(err) !== 'WorkflowNotFoundError') {
          throw err;
        }
        return 'not-running';
      }
    },

    async signalWithStartOrchestration(orchestrationId, input, signal) {
      await client.workflow.signalWithStart(ORCHESTRATION_WORKFLOW_TYPE, {
        args: [input],
        signal: signal.name,
        signalArgs: [signal.payload],
        taskQueue: 'engineering-workflow',
        workflowId: orchestrationWorkflowId(orchestrationId),
      });
    },

    async signalWorkflow(
      workflowId: string,
      signalName: string,
      args: unknown[] = []
    ): Promise<void> {
      const handle = client.workflow.getHandle(workflowId);
      await handle.signal(signalName, ...args);
    },

    async startCampaignReconcilerWorkflow(
      workflowId: string,
      input: CampaignReconcilerInput
    ): Promise<void> {
      await client.workflow.start(CAMPAIGN_RECONCILER_WORKFLOW_TYPE, {
        args: [input],
        taskQueue: 'engineering-workflow',
        workflowId,
      });
    },

    async startCampaignWorkflow(workflowId: string, input: CampaignWorkflowInput): Promise<void> {
      await client.workflow.start(CAMPAIGN_WORKFLOW_TYPE, {
        args: [input],
        taskQueue: 'engineering-workflow',
        workflowExecutionTimeout: '30d',
        workflowId,
      });
    },

    async startChannelAssistant(
      workflowId: string,
      input: ChannelAssistantTurnInput
    ): Promise<void> {
      // REJECT_DUPLICATE makes the deterministic `chan-<id>-<ts>` workflowId
      // idempotent: a re-delivered Slack event (same id) after the first run
      // has closed is rejected with WorkflowExecutionAlreadyStartedError rather
      // than silently starting a second run (duplicate reply + double cost).
      // The caller treats that error as a benign no-op.
      await client.workflow.start('ChannelAssistantWorkflow', {
        args: [input],
        taskQueue: 'engineering-workflow',
        workflowId,
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      });
    },

    async startConsolidationWorkflow(
      workflowId: string,
      input: ConsolidateLessonsInput
    ): Promise<void> {
      await client.workflow.start('ConsolidateLessonsWorkflow', {
        args: [input],
        taskQueue: 'engineering-workflow',
        workflowExecutionTimeout: '35 minutes',
        workflowId,
      });
    },

    async startEpicWorkflow(workflowId: string, request: EpicRequest): Promise<void> {
      await client.workflow.start('EpicOrchestratorWorkflow', {
        args: [request],
        taskQueue: 'engineering-workflow',
        workflowExecutionTimeout: '30d',
        workflowId,
      });
    },

    async startEvalRunWorkflow(
      workflowId: string,
      input: {
        evalRunId: string;
        datasetId: string;
        candidateRef: string;
        baselineRef: string;
        candidateRuntime?: ImplementerRuntimeKind | null;
        baselineRuntime?: ImplementerRuntimeKind | null;
      }
    ): Promise<void> {
      await client.workflow.start('EvalRunWorkflow', {
        args: [input],
        taskQueue: 'engineering-workflow',
        workflowExecutionTimeout: '5h',
        workflowId,
      });
    },

    async startEvalScreenWorkflow(workflowId: string, input: EvalScreenInput): Promise<void> {
      // One screen per dataset id: a start while one runs joins it, and a closed
      // one is started afresh. The workflow screens again while cases remain, so a
      // join after the activity's last load is still picked up. A server that
      // ignores the conflict policy answers an already-running id with
      // WorkflowExecutionAlreadyStartedError, which is the same join; one that
      // refuses the field answers InvalidArgument, which is rethrown.
      try {
        await client.workflow.start('EvalScreenWorkflow', {
          args: [input],
          taskQueue: 'engineering-workflow',
          workflowId,
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        });
      } catch (err) {
        if (getErrorName(err) !== 'WorkflowExecutionAlreadyStartedError') {
          throw err;
        }
      }
    },

    async startKnowledgeBaseIndex(knowledgeBaseId: string): Promise<void> {
      await client.workflow.start('IndexKnowledgeBaseWorkflow', {
        args: [{ knowledgeBaseId }],
        taskQueue: 'engineering-workflow',
        workflowId: `knowledge-base-index-${knowledgeBaseId}`,
        workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
      });
    },

    async startOnboardingPrWorkflow(workflowId: string, input: OnboardingPrInput): Promise<void> {
      // USE_EXISTING joins a run still going; the default reuse policy allows a new run once the
      // previous one closed. A server that ignores the conflict policy answers a running id with
      // WorkflowExecutionAlreadyStartedError, which is the same join.
      try {
        await client.workflow.start(ONBOARDING_PR_WORKFLOW_TYPE, {
          args: [input],
          taskQueue: 'engineering-workflow',
          workflowId,
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        });
      } catch (err) {
        if (getErrorName(err) !== 'WorkflowExecutionAlreadyStartedError') {
          throw err;
        }
      }
    },

    async startPrEvaluationWorkflow(workflowId: string, input: PrEvaluationInput): Promise<void> {
      // REJECT_DUPLICATE: the id names a delivery, and a redelivered one must not evaluate
      // again, whether the first run is still going or already closed.
      try {
        await client.workflow.start(PR_EVALUATION_WORKFLOW_TYPE, {
          args: [input],
          taskQueue: 'engineering-workflow',
          workflowId,
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        });
      } catch (err) {
        if (getErrorName(err) !== 'WorkflowExecutionAlreadyStartedError') {
          throw err;
        }
      }
    },

    async startReembedMemory(workflowId: string, memoryId: string): Promise<void> {
      // Re-embed one MemoryItem so its pgvector embedding catches up to edited
      // text. Mirrors startChannelAssistant's start-by-name; the caller wraps
      // this best-effort (a Temporal hiccup must not fail the synchronous edit).
      await client.workflow.start('ReembedMemoryWorkflow', {
        args: [{ memoryId }],
        taskQueue: 'engineering-workflow',
        workflowId,
      });
    },

    async startReembedStaleMemory(): Promise<boolean> {
      try {
        await client.workflow.start('ReembedStaleMemoryWorkflow', {
          args: [{}],
          taskQueue: 'engineering-workflow',
          workflowId: REEMBED_STALE_MEMORY_WORKFLOW_ID,
        });
        return true;
      } catch (err) {
        if (getErrorName(err) === 'WorkflowExecutionAlreadyStartedError') {
          return false;
        }
        throw err;
      }
    },

    // One-shot LLM inference for a single repo. The workflow id is caller-supplied
    // and repo-derived, so Temporal's dedup collapses a double-click into one run.
    async startRepoDependencyInference(workflowId: string, repoId: string): Promise<void> {
      await client.workflow.start('InferRepoDependenciesWorkflow', {
        args: [{ repoId }],
        taskQueue: 'engineering-workflow',
        workflowId,
      });
    },

    async startRepoDependencyScan(repoId: string): Promise<void> {
      // One scan per repository: a start while one runs joins it, and a closed one is started
      // afresh. The caller wraps this best-effort — a Temporal hiccup must not fail onboarding,
      // and the weekly sweep scans the repository anyway.
      try {
        await client.workflow.start('RepoDependencyScanOneWorkflow', {
          args: [{ repoId }],
          taskQueue: 'engineering-workflow',
          workflowId: `repo-dependency-scan-${repoId}`,
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        });
      } catch (err) {
        if (getErrorName(err) !== 'WorkflowExecutionAlreadyStartedError') {
          throw err;
        }
      }
    },

    async startRepoSetupFileProposal(
      workflowId: string,
      input: { connectionId: string; setup: unknown }
    ): Promise<void> {
      await client.workflow.start('RepoSetupFileProposalWorkflow', {
        args: [input],
        taskQueue: 'engineering-workflow',
        workflowExecutionTimeout: REPO_SETUP_FILE_PROPOSAL_TIMEOUT,
        workflowId,
      });
    },

    async startReviewFixRetry(
      workflowId: string,
      input: { runId: string; attemptId: string; automationId?: string }
    ): Promise<void> {
      try {
        await client.workflow.start('reviewFixRetryWorkflow', {
          args: [input],
          taskQueue: 'engineering-workflow',
          workflowId,
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
        });
      } catch (err) {
        if (getErrorName(err) !== 'WorkflowExecutionAlreadyStartedError') {
          throw err;
        }
      }
    },

    async startRunnableWorkflow(
      workflowId: string,
      input: { templateId: string; templateVersion: number; request: RepoWorkRequest },
      opts?: { rejectReuse?: boolean }
    ): Promise<void> {
      await client.workflow.start('RunnableWorkflow', {
        args: [input],
        taskQueue: 'engineering-workflow',
        workflowId,
        ...(opts?.rejectReuse
          ? { workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE }
          : {}),
      });
    },

    async startRunPlanGeneration(
      workflowId: string,
      input: RunPlanGenerationInput,
      memo: RunPlanGenerationMemo
    ): Promise<{ started: boolean }> {
      try {
        await client.workflow.start(RUN_PLAN_GENERATION_WORKFLOW, {
          args: [input],
          memo: { ...memo },
          taskQueue: 'engineering-workflow',
          // Above the activity's own bound (three model rounds), so the activity fails first.
          workflowExecutionTimeout: '12 minutes',
          workflowId,
          // A retried Idempotency-Key finds its job, finished or not; it never starts a second.
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        });
        return { started: true };
      } catch (err) {
        if (getErrorName(err) === 'WorkflowExecutionAlreadyStartedError') {
          return { started: false };
        }
        throw err;
      }
    },

    async startWorkflowAuthorJob(workflowId: string, input: WorkflowAuthorJobInput): Promise<void> {
      // Start without awaiting — the caller returns a job id and the client polls
      // getWorkflowAuthorJobStatus. 6m ceiling > the 5m generate activity.
      await client.workflow.start('WorkflowAuthorJobWorkflow', {
        args: [input],
        taskQueue: 'engineering-workflow',
        workflowExecutionTimeout: '6 minutes',
        workflowId,
      });
    },

    async syncAgentTraceRollupSchedule(config: AgentTraceRollupScheduleConfig): Promise<void> {
      await upsertSchedule(AGENT_TRACE_ROLLUP_SCHEDULE_ID, {
        action: makeSweepAction('ScheduledAgentTraceRollupWorkflow'),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    async syncAgentTranscriptPruneSchedule(
      config: AgentTranscriptPruneScheduleConfig
    ): Promise<void> {
      await upsertSchedule(AGENT_TRANSCRIPT_PRUNE_SCHEDULE_ID, {
        action: makeSweepAction('ScheduledAgentTranscriptPruneWorkflow'),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    async syncAuditActivityPruneSchedule(config: AuditActivityPruneScheduleConfig): Promise<void> {
      await upsertSchedule(AUDIT_ACTIVITY_PRUNE_SCHEDULE_ID, {
        action: makeSweepAction('ScheduledAuditActivityPruneWorkflow'),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    // ── Automation-ledger retention (one system-wide Temporal Schedule) ──

    async syncAutomationDecisionPruneSchedule(
      config: AutomationDecisionPruneScheduleConfig
    ): Promise<void> {
      await upsertSchedule(AUTOMATION_DECISION_PRUNE_SCHEDULE_ID, {
        action: makeAutomationDecisionPruneScheduleAction(),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    async syncCallbackDeliveryPruneSchedule(config: CallbackDeliveryScheduleConfig): Promise<void> {
      await upsertSchedule(CALLBACK_DELIVERY_PRUNE_SCHEDULE_ID, {
        action: makeSweepAction('ScheduledCallbackDeliveryPruneWorkflow'),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    // ── Run callbacks (two system-wide Temporal Schedules) ──

    async syncCallbackDeliverySchedule(config: CallbackDeliveryScheduleConfig): Promise<void> {
      await upsertSchedule(CALLBACK_DELIVERY_SCHEDULE_ID, {
        action: makeSweepAction('ScheduledCallbackDeliveryWorkflow'),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    async syncChannelAmbientSchedule(input: ChannelAmbientScheduleInput): Promise<void> {
      await upsertSchedule(channelAmbientScheduleId(input.channelId), {
        action: makeChannelScheduleAction(
          input.channelId,
          'channel-ambient',
          'ChannelAmbientWorkflow'
        ),
        cronExpression: input.cronExpression,
      });
    },

    async syncChannelReactiveSchedule(input: ChannelReactiveScheduleInput): Promise<void> {
      await upsertSchedule(channelReactiveScheduleId(input.channelId), {
        action: makeChannelScheduleAction(
          input.channelId,
          'channel-reactive',
          'ChannelReactiveWorkflow'
        ),
        cronExpression: input.cronExpression,
      });
    },

    async syncConsolidationSchedule(config: ConsolidationScheduleConfig): Promise<void> {
      // Empty input: `consolidateLessons` resolves minClusterSize/similarityThreshold
      // from `resolveConsolidationConfig()` itself on each fire, so the schedule's
      // static input no longer needs to carry them — an admin's config edit applies
      // on the next fire without re-syncing the schedule.
      const input: ScheduledConsolidationInput = {};
      await upsertSchedule(CONSOLIDATION_SCHEDULE_ID, {
        action: makeScheduleAction(input),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    // ── Eval regression schedule (one system-wide Temporal Schedule) ──

    async syncEvalSchedule(config: EvalScheduleConfig): Promise<void> {
      const input: ScheduledEvalInput = {
        baselineRef: config.baselineRef,
        candidateRef: config.candidateRef,
        datasetSlug: config.datasetSlug,
      };
      await upsertSchedule(EVAL_SCHEDULE_ID, {
        action: makeEvalScheduleAction(input),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    async syncKnowledgeBaseSyncSchedule(config: RepoDependencyScanScheduleConfig): Promise<void> {
      await upsertSchedule(KNOWLEDGE_BASE_SYNC_SCHEDULE_ID, {
        action: makeSweepAction('ScheduledKnowledgeBaseSyncWorkflow'),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    // ── Marketplace update check (one system-wide Temporal Schedule) ──

    async syncMarketplaceSyncSchedule(config: MarketplaceSyncScheduleConfig): Promise<void> {
      await upsertSchedule(MARKETPLACE_SYNC_SCHEDULE_ID, {
        action: makeMarketplaceSyncScheduleAction(),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    // ── Provider model discovery (one system-wide Temporal Schedule) ──

    async syncModelDiscoverySchedule(config: ModelDiscoveryScheduleConfig): Promise<void> {
      await upsertSchedule(MODEL_DISCOVERY_SCHEDULE_ID, {
        action: makeModelDiscoveryScheduleAction(),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    // ── Outcome report regeneration (one system-wide Temporal Schedule) ──

    async syncOutcomeReportSchedule(config: OutcomeReportScheduleConfig): Promise<void> {
      await upsertSchedule(OUTCOME_REPORT_SCHEDULE_ID, {
        action: makeOutcomeReportScheduleAction(),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    // ── Repo-access permission sweep (one system-wide Temporal Schedule) ──

    async syncRepoAccessSyncSchedule(config: RepoAccessSyncScheduleConfig): Promise<void> {
      await upsertSchedule(REPO_ACCESS_SYNC_SCHEDULE_ID, {
        action: makeRepoAccessSyncScheduleAction(),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    // ── Repo-dependency re-scan schedule (one system-wide Temporal Schedule) ──

    async syncRepoDependencyScanSchedule(config: RepoDependencyScanScheduleConfig): Promise<void> {
      await upsertSchedule(REPO_DEPENDENCY_SCAN_SCHEDULE_ID, {
        action: makeRepoDependencyScanScheduleAction(),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    async syncReportDigestSchedule(config: ReportDigestScheduleConfig): Promise<void> {
      await upsertSchedule(REPORT_DIGEST_SCHEDULE_ID, {
        action: makeSweepAction('ScheduledReportDigestWorkflow'),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    // ── Re-validation schedule (one system-wide Temporal Schedule) ──

    async syncRevalidationSchedule(config: RevalidationScheduleConfig): Promise<void> {
      const input: ScheduledRevalidationInput = {
        datasetSlug: config.datasetSlug ?? undefined,
      };
      await upsertSchedule(REVALIDATION_SCHEDULE_ID, {
        action: makeRevalidationScheduleAction(input),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    async syncRunHistoryPruneSchedule(config: RunHistoryPruneScheduleConfig): Promise<void> {
      await upsertSchedule(RUN_HISTORY_PRUNE_SCHEDULE_ID, {
        action: makeSweepAction('ScheduledRunHistoryPruneWorkflow'),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    async syncRunPlanSweepSchedule(config: RunPlanSweepScheduleConfig): Promise<void> {
      await upsertSchedule(RUN_PLAN_SWEEP_SCHEDULE_ID, {
        action: makeSweepAction('ScheduledRunPlanSweepWorkflow'),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    // ── Run reaper (one system-wide Temporal Schedule) ──

    async syncRunReaperSchedule(config: RunReaperScheduleConfig): Promise<void> {
      await upsertSchedule(RUN_REAPER_SCHEDULE_ID, {
        action: makeRunReaperScheduleAction(),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    // ── Skill-source update check (one system-wide Temporal Schedule) ──

    async syncSkillSourceSyncSchedule(config: SkillSourceSyncScheduleConfig): Promise<void> {
      await upsertSchedule(SKILL_SOURCE_SYNC_SCHEDULE_ID, {
        action: makeSkillSourceSyncScheduleAction(),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    // ── Slack channel privacy and membership sync (one system-wide Temporal Schedule) ──

    async syncSlackChannelSyncSchedule(config: SlackChannelSyncScheduleConfig): Promise<void> {
      await upsertSchedule(SLACK_CHANNEL_SYNC_SCHEDULE_ID, {
        action: makeSlackChannelSyncScheduleAction(),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    async syncWorkflowRunRollupSchedule(config: WorkflowRunRollupScheduleConfig): Promise<void> {
      await upsertSchedule(WORKFLOW_RUN_ROLLUP_SCHEDULE_ID, {
        action: makeSweepAction('ScheduledWorkflowRunRollupWorkflow'),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    async syncWorkRequestSchedule(input: WorkRequestScheduleInput): Promise<void> {
      await upsertSchedule(workRequestScheduleId(input.scheduleRowId), {
        action: makeWorkRequestScheduleAction(input),
        cronExpression: input.cronExpression,
        paused: input.paused,
      });
    },

    // ── Workspace reaper (one system-wide Temporal Schedule) ──

    async syncWorkspaceReaperSchedule(config: WorkspaceReaperScheduleConfig): Promise<void> {
      await upsertSchedule(WORKSPACE_REAPER_SCHEDULE_ID, {
        action: makeWorkspaceReaperScheduleAction(),
        cronExpression: config.cronExpression,
        paused: !config.enabled,
      });
    },

    async triggerConsolidationNow(): Promise<void> {
      const handle = schedules.getHandle(CONSOLIDATION_SCHEDULE_ID);
      await handle.trigger(ScheduleOverlapPolicy.ALLOW_ALL);
    },

    async triggerEvalNow(): Promise<void> {
      const handle = schedules.getHandle(EVAL_SCHEDULE_ID);
      await handle.trigger(ScheduleOverlapPolicy.SKIP);
    },

    // SKIP, not ALLOW_ALL: a scan sweeps every repo and writes edges, so
    // overlapping fires would race each other's find-then-write on the same rows.
    async triggerRepoDependencyScanNow(): Promise<void> {
      const handle = schedules.getHandle(REPO_DEPENDENCY_SCAN_SCHEDULE_ID);
      await handle.trigger(ScheduleOverlapPolicy.SKIP);
    },

    async triggerReportDigestTest(subscriptionId: string): Promise<void> {
      await client.workflow.start('ScheduledReportDigestWorkflow', {
        args: [{ sendTest: true, subscriptionId }],
        taskQueue: 'engineering-workflow',
        workflowId: `report-digest-test-${subscriptionId}`,
        workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
      });
    },

    async triggerRevalidationNow(): Promise<void> {
      const handle = schedules.getHandle(REVALIDATION_SCHEDULE_ID);
      await handle.trigger(ScheduleOverlapPolicy.SKIP);
    },

    async triggerWorkRequestSchedule(scheduleRowId: string): Promise<void> {
      const handle = schedules.getHandle(workRequestScheduleId(scheduleRowId));
      // SKIP: a manual fire while a previous fire is still running is dropped
      // (same branch / same standing work request — overlap is never useful).
      await handle.trigger(ScheduleOverlapPolicy.SKIP);
    },

    async workflowExecutionExists(workflowId: string): Promise<boolean> {
      try {
        await client.workflow.getHandle(workflowId).describe();
        return true;
      } catch (err) {
        if (getErrorName(err) === 'WorkflowNotFoundError') {
          return false;
        }
        throw err;
      }
    },

    async workflowExecutionState(workflowId: string): Promise<'running' | 'closed' | 'none'> {
      try {
        const description = await client.workflow.getHandle(workflowId).describe();
        return description.status.name === 'RUNNING' ? 'running' : 'closed';
      } catch (err) {
        if (getErrorName(err) === 'WorkflowNotFoundError') {
          return 'none';
        }
        throw err;
      }
    },

    async workflowSettledStatus(workflowId: string): Promise<ClosedLedgerStatus | null> {
      try {
        const description = await client.workflow.getHandle(workflowId).describe();
        return closedLedgerStatusFor(description.status.name);
      } catch (err) {
        if (getErrorName(err) === 'WorkflowNotFoundError') {
          return 'FAILED';
        }
        throw err;
      }
    },
  });

  fastify.addHook('onClose', async () => {
    closing = true;
    clearTimeout(retryTimer);
    await live?.connection.close().catch(() => undefined);
  });
};

export { temporalPlugin };
export default fp(temporalPlugin, { fastify: '5.x', name: 'temporal' });
