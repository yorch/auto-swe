// Side-effect import: registers built-in codemods (v1→v2, …) at module load.
import './codemods.js';

export type {
  AnalyticsResult,
  AnalyticsRunRow,
  AnalyticsStepRow,
  ApprovalLatencyRow,
  DailyRunCount,
  GlobalAnalyticsGroup,
  GlobalAnalyticsResult,
  GlobalAnalyticsTemplateRow,
  SignificanceHint,
} from './analytics.js';
export {
  APPROVAL_LATENCY_TEMPLATE_LIMIT,
  computeAnalytics,
  computeApprovalLatency,
  computeDailyRunSeries,
  computeGlobalAnalytics,
  computeGlobalAnalyticsFromGroups,
  MIN_SAMPLES_FOR_SIGNIFICANCE,
  normalizeRecordingNodeId,
} from './analytics.js';
export type {
  AuthoringAgentRef,
  AuthoringCatalog,
  AuthoringMcpRef,
  WorkflowAuthorOutput,
  WorkflowExplanation,
} from './authoring.js';
export {
  buildAuthorRequestMessage,
  buildExplainRequestMessage,
  buildRefineRequestMessage,
  buildRepairRequestMessage,
  renderAuthoringCatalog,
  stripMacroTags,
  WorkflowAuthorOutputSchema,
  WorkflowExplanationSchema,
} from './authoring.js';
export type { Codemod } from './codemod.js';
export { migrateSpec, registerCodemod } from './codemod.js';
export {
  AGENT_WORKSPACE_AUDIT_IMAGE,
  collectAuthoredCode,
  collectAuthoredCommandNodes,
  collectShellNodes,
  findAuthoredCommandNodes,
  findContainerCodeNodes,
  hasAuthoredCode,
  hasAuthoredCommand,
  hasContainerCodeNode,
  isAuthoredCommandNode,
  isCommandGateStep,
  isContainerCodeNode,
  isShellCategoryStep,
  type ShellNodeWithId,
} from './containerCode.js';
export type { CostEstimate, CostRole, UnpricedReason } from './costEstimator.js';
export {
  DEFAULT_FANOUT_WIDTH,
  DEFAULT_ROLE_PRICING,
  describeCostExclusions,
  estimateSpecCost,
} from './costEstimator.js';
export { EVAL_SCORER_ERROR_PREFIX } from './evalResultMarker.js';
export type { Context } from './expr.js';
export {
  evalBoolean,
  evalExpr,
  lookupPath,
  resolveBinding,
} from './expr.js';
export type { CancellationToken, Dispatcher, InterpreterResult } from './interpreter.js';
export {
  approvalAllowsRequestChanges,
  BranchCancelledError,
  DEFAULT_FANOUT_CONCURRENCY,
  DEFAULT_MAX_TRANSITIONS,
  normalizeApproverCount,
  REQUEST_CHANGES_OPTION,
  runSpec,
} from './interpreter.js';
export type { MacroDefinition, MacroUse, UseProblem, UseProblemCode } from './macros.js';
export {
  collectUseProblems,
  detachUse,
  expandUse,
  findUseProblems,
  getMacro,
  isValidUseId,
  MACROS,
  MacroUseError,
  materializeUses,
  reexpandUse,
  useEntry,
} from './macros.js';
export type {
  OutcomeGroupMetrics,
  OutcomeGuardTrip,
  OutcomePullRequest,
  OutcomeRepoRow,
  OutcomeReport,
  OutcomeRun,
  OutcomeStep,
  OutcomeTemplateRow,
  WorkItemState,
} from './outcomeMetrics.js';
export {
  computeOutcomeReport,
  OUTCOME_METRICS_METHOD_VERSION,
  renderOutcomeReportMarkdown,
  workItemKeyFor,
} from './outcomeMetrics.js';
export type { PolicyGatedApproval } from './policyGates.js';
export { policyGatedApprovals } from './policyGates.js';
export type {
  BuiltinStepName,
  StepCategory,
  StepFieldDef,
  StepMetadata,
} from './registry-types.js';
export { BUILTIN_STEPS } from './registry-types.js';
export type { ReportDigest, ReportDigestInput } from './reportDigest.js';
export { buildReportDigest } from './reportDigest.js';
export type {
  AutomationFireInput,
  AutomationReportRow,
  AutonomyDecisionInput,
  DeliveryMetrics,
  DeliveryPullRequest,
  DeliveryReport,
  DeliveryRun,
  HitlReport,
  HumanStepInput,
  ParsedReviewVerdict,
  QualityAdversaryReport,
  QualityPullRequest,
  QualityReport,
  QualityRun,
  QualityStep,
  ReviewTrace,
} from './reports.js';
export {
  computeAutomationReport,
  computeDeliveryReport,
  computeHitlReport,
  computeQualityReport,
  parseReviewVerdict,
  QUALITY_FIX_STEPS,
  QUALITY_GATE_STEPS,
  REVIEW_SEVERITIES,
  REVIEWER_TYPES,
} from './reports.js';
export type {
  RunAttributionTeam,
  WorkflowRunAttribution,
  WorkflowRunAttributionSources,
} from './runAttribution.js';
export {
  attributionTeamRelationSelect,
  attributionTeamSelect,
  resolveWorkflowRunAttribution,
  runInputAttributionSelect,
} from './runAttribution.js';
export * from './runPlan/index.js';
export {
  assertShellImageAllowed,
  BUILTIN_SHELL_IMAGES,
  DOCKER_IMAGE_REF_RE,
  isShellImageAllowed,
  ShellImageNotAllowedError,
} from './shellImageAllowlist.js';
export { SignalSlots } from './signalSlots.js';
export type {
  Binding,
  CondNode,
  ContainerStepNode,
  EvalNode,
  EvalScorer,
  FanOutNode,
  HumanApprovalNode,
  HumanDecisionNode,
  HumanInputNode,
  HumanReviewNode,
  Node,
  OnFailMode,
  SetNode,
  ShellNode,
  SignalNode,
  StepNode,
  TerminateNode,
  WorkflowSpec,
} from './spec.js';
export {
  BindingSchema,
  findInvalidPresentation,
  isValidWaitDuration,
  MAX_FANOUT_CONCURRENCY,
  MAX_NODE_GROUP_LENGTH,
  MAX_NODE_TITLE_LENGTH,
  MAX_RESET_VISITS,
  MAX_USE_ID_LENGTH,
  NodeSchema,
  nodeEdges,
  parseWorkflowSpec,
  readNodeEdge,
  SPEC_SCHEMA_VERSION,
  setNodeEdge,
  USE_ID_RE,
  WorkflowSpecSchema,
  waitDurationMs,
} from './spec.js';
export type { SpecDiff, SpecMetaChange } from './specDiff.js';
export { diffSpecs, specsEqual } from './specDiff.js';
export {
  AGENT_TOOL_KEYS,
  type AgentToolKey,
  assertBuiltinStepsRegistered,
  getStepMetadata,
  hasStep,
  listAllSteps,
  listSteps,
  MCP_TOOL_KEY,
} from './stepRegistry.js';
// Exported only so the worker's workflow test can run the real specs: the package has no
// export path for `templates/`, and (like TICKET_TO_MERGE_SPEC) they are pure data.
export { AGENT_REVIEWED_PR_SPEC } from './templates/agentReviewedPr.js';
export { CI_TRIAGE_AND_FIX_SPEC } from './templates/ciTriageAndFix.js';
export { CODE_AND_CI_SPEC } from './templates/codeAndCi.js';
export { CONSENSUS_REVIEW_SPEC } from './templates/consensusReview.js';
export { DEPENDENCY_UPDATE_SPEC } from './templates/dependencyUpdate.js';
export { FOUR_EYES_SPEC } from './templates/fourEyes.js';
export { REPO_ONBOARDING_INPUT_SCHEMA, REPO_ONBOARDING_SPEC } from './templates/repoOnboarding.js';
export { TICKET_TO_MERGE_SPEC } from './templates/ticketToMerge.js';
export type {
  ValidateSpecOptions,
  ValidationIssue,
  ValidationReport,
  ValidationSeverity,
} from './validateSpec.js';
export {
  findInternalSteps,
  formatValidationErrors,
  formatValidationIssue,
  splitGroups,
  validateSpec,
} from './validateSpec.js';
export type {
  AdversaryFindingDailyRollupFindingInput,
  AdversaryFindingDailyRollupRow,
  AdversaryFindingDailyRollupRunInput,
  BuildWorkflowRunRollupsInput,
  HumanStepDailyRollupInput,
  HumanStepDailyRollupRow,
  ReviewVerdictDailyRollupRow,
  ReviewVerdictDailyRollupRunInput,
  ReviewVerdictDailyRollupTraceInput,
  WorkflowRunRollupPullRequestInput,
  WorkflowRunRollupRow,
  WorkflowRunRollupRunInput,
  WorkflowRunRollupStepInput,
  WorkflowRunRollupTraceInput,
} from './workflowRunRollup.js';
export {
  buildAdversaryFindingDailyRollups,
  buildHumanStepDailyRollups,
  buildReviewVerdictDailyRollups,
  buildWorkflowRunDailyRollups,
  CI_FIX_ROUND_BUCKETS,
  CI_FIX_ROUND_OVERFLOW,
  ciFixRoundsFromBuckets,
  combineWorkflowRunRollupRows,
  DURATION_BUCKET_BOUNDS_MS,
  durationBucketForMs,
  durationPercentileFromBuckets,
  WORKFLOW_RUN_DAY_MS,
  WORKFLOW_RUN_ROLLUP_BUCKET_VERSION,
  WORKFLOW_RUN_ROLLUP_RECOMPUTE_DAYS,
  workflowRunRollupInputFromRun,
} from './workflowRunRollup.js';
export type {
  WorkflowRunDurationStats,
  WorkflowRunTemplateVersionMetrics,
} from './workflowRunRollupReports.js';
export {
  dailyRunSeriesFromRollups,
  deliveryReportFromRollups,
  emptyCiFixRoundsBuckets,
  humanStepMetricsFromRollups,
  qualityAdversaryFromRollups,
  qualityMetricsFromRollups,
  qualityReviewFromRollups,
  workflowRunDurationStatsFromRollups,
  workflowTemplatePerVersionFromRollups,
} from './workflowRunRollupReports.js';
