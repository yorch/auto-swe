import {
  ADVERSARY_MAX_ROUNDS,
  ADVERSARY_MIN_ROUNDS,
  ADVERSARY_STATUSES,
  type AdversaryFinding,
  type AdversaryRuling,
  type AdversaryStatus,
  AGENT_RUN_MAX_PROMPT_CHARS,
  type AgentRunAdversaryOutcome,
  type AgentRunAdversaryRound,
  type AgentRunDelivery,
} from '@auto-swe/shared/lib/agentRun';
import type { EgressPolicy } from '@auto-swe/shared/lib/egressPolicy';
import type {
  AgentRunAgent,
  AgentRunLaunchResponse,
  AgentRunLimits,
} from '@auto-swe/shared/types/api';
import type { BudgetTier } from '@auto-swe/shared/types/workflow';
import { ApiError } from '@/lib/api';
import { preflightRefusal } from '@/lib/launchPreflight';
import { randomId } from '@/lib/randomId';
import { isRecord } from '@/lib/utils';

export { AGENT_RUN_MAX_PROMPT_CHARS } from '@auto-swe/shared/lib/agentRun';

export type AgentRunDeliver = AgentRunDelivery;

/** Aliases kept for the call sites; the shared API types carry the adversary fields. */
export type AgentRunAgentView = AgentRunAgent;
export type AgentRunLimitsView = AgentRunLimits;
export type AgentRunLaunchView = AgentRunLaunchResponse;

/** The model picker's value for "Agent default" (a real spec always contains a slash). */
export const MODEL_DEFAULT = 'default';

export const ADVERSARY_ROUND_CHOICES = Array.from(
  { length: ADVERSARY_MAX_ROUNDS - ADVERSARY_MIN_ROUNDS + 1 },
  (_, i) => ADVERSARY_MIN_ROUNDS + i
);

export const DELIVER_OPTIONS: { value: AgentRunDeliver; label: string; description: string }[] = [
  {
    description: 'Nothing leaves the sandbox. You get the answer and the diff back.',
    label: 'Show me the result',
    value: 'none',
  },
  {
    description: 'Push the change to a new branch once the safety checks pass.',
    label: 'Push a branch',
    value: 'branch',
  },
  {
    description:
      'Push a branch and open a draft pull request. The platform never merges it; in an auto-mode repository, GitHub may merge a qualifying low-risk one once a person has marked it ready.',
    label: 'Open a draft pull request',
    value: 'draft_pr',
  },
];

/**
 * The network choice a launcher makes. `team` sends nothing, so the team's policy applies;
 * `open` is not offered because a launch can only narrow that policy.
 */
export type NetworkAccess = 'team' | Exclude<EgressPolicy, 'open'>;

export const NETWORK_ACCESS_OPTIONS: { value: NetworkAccess; label: string }[] = [
  { label: 'Use team default', value: 'team' },
  { label: 'Restricted', value: 'restricted' },
  { label: 'Blocked', value: 'blocked' },
];

export const NETWORK_ACCESS_HINT = networkAccessHint(true);

/**
 * The hint under the network-access choice. The git host is reachable under Blocked only when
 * the run clones a repository, so the hint names it only then.
 */
export function networkAccessHint(clonesRepository: boolean): string {
  return `Can only be stricter than your team's policy. Blocked leaves only the model and package proxies${
    clonesRepository ? " and the repository's git host" : ''
  } reachable.`;
}

export function parseNetworkAccess(raw: string): NetworkAccess {
  return NETWORK_ACCESS_OPTIONS.find((o) => o.value === raw)?.value ?? 'team';
}

/** The `egressPolicy` field of a launch body; absent for "Use team default". */
export function egressPolicyFor(choice: NetworkAccess): { egressPolicy?: EgressPolicy } {
  return choice === 'team' ? {} : { egressPolicy: choice };
}

/** `<key>` floats to the latest version; `<key>@<version>` pins the GLOBAL version. */
export function buildAgentRef(key: string, pinnedVersion: number | null): string {
  return pinnedVersion === null ? key : `${key}@${pinnedVersion}`;
}

export interface AgentRunFormValues {
  agentKey: string;
  /** `null` floats to the latest version. */
  pinnedVersion: number | null;
  prompt: string;
  repoId: string;
  deliver: AgentRunDeliver;
  /** Raw text of the optional caps; blank means "use the platform ceiling". */
  maxSteps: string;
  maxWallClockSeconds: string;
  /** Optional; absent reads as "Use team default". */
  networkAccess?: NetworkAccess;
  /** The chosen worker model spec; absent or blank is the agent's default. */
  workerModel?: string;
  /** The chosen adversary model spec; absent or blank is the agent's default. */
  adversaryModel?: string;
  /** The chosen number of reviews as text; absent or blank is the agent's default. */
  adversaryRounds?: string;
  /** The token budget tier; absent reads as `STANDARD`. */
  budgetTier?: BudgetTier;
}

export type AgentRunFormErrors = Partial<
  Record<'agentKey' | 'prompt' | 'repoId' | 'maxSteps' | 'maxWallClockSeconds', string>
>;

/** A blank cap is "not set"; anything but a plain positive integer is `NaN` (invalid). */
function parseCap(raw: string): number | undefined {
  const t = raw.trim();
  if (t === '') {
    return undefined;
  }
  return /^[1-9][0-9]*$/.test(t) ? Number(t) : Number.NaN;
}

function capError(
  raw: string,
  label: string,
  unit: string,
  bounds: { ceiling: number; min: number }
): string | undefined {
  const n = parseCap(raw);
  if (n === undefined) {
    return undefined;
  }
  if (Number.isNaN(n)) {
    return `${label} must be a whole number`;
  }
  if (n < bounds.min) {
    return `${label} must be at least ${bounds.min} ${unit}`;
  }
  if (n > bounds.ceiling) {
    return `${label} can only lower the platform ceiling of ${bounds.ceiling} ${unit}`;
  }
  return undefined;
}

/**
 * Client-side validation. A convenience only: the gateway re-checks everything
 * (and the worker again), and `limits` may be unavailable or stale, in which
 * case the caps are only checked for being whole numbers.
 */
export function validateAgentRunForm(
  v: AgentRunFormValues,
  limits: AgentRunLimits | undefined
): AgentRunFormErrors {
  const errors: AgentRunFormErrors = {};
  if (!v.agentKey) {
    errors.agentKey = 'Choose an agent';
  }
  if (!v.repoId) {
    errors.repoId = 'Choose a repository';
  }
  if (v.prompt.trim() === '') {
    errors.prompt = 'Tell the agent what to do';
  } else if (v.prompt.length > AGENT_RUN_MAX_PROMPT_CHARS) {
    errors.prompt = `The prompt can be at most ${AGENT_RUN_MAX_PROMPT_CHARS.toLocaleString('en-US')} characters`;
  }
  const steps = capError(
    v.maxSteps,
    'Max steps',
    'steps',
    limits
      ? { ceiling: limits.maxSteps.ceiling, min: limits.maxSteps.min }
      : { ceiling: 500, min: 1 }
  );
  if (steps) {
    errors.maxSteps = steps;
  }
  const clock = capError(
    v.maxWallClockSeconds,
    'Time limit',
    'seconds',
    limits
      ? { ceiling: limits.maxWallClockSeconds.ceiling, min: limits.maxWallClockSeconds.min }
      : { ceiling: 14_400, min: 60 }
  );
  if (clock) {
    errors.maxWallClockSeconds = clock;
  }
  return errors;
}

/**
 * The model and adversary fields of a launch body: only what differs from the agent's defaults.
 * `adversary` is left out entirely when neither of its fields was changed.
 */
export function modelOverridesFor(v: AgentRunFormValues): {
  model?: string;
  adversary?: { model?: string; rounds?: number };
} {
  const model = v.workerModel && v.workerModel !== MODEL_DEFAULT ? v.workerModel : undefined;
  const adversaryModel =
    v.adversaryModel && v.adversaryModel !== MODEL_DEFAULT ? v.adversaryModel : undefined;
  const rounds = v.adversaryRounds ? Number(v.adversaryRounds) : undefined;
  return {
    ...(model ? { model } : {}),
    ...(adversaryModel || rounds !== undefined
      ? {
          adversary: {
            ...(adversaryModel ? { model: adversaryModel } : {}),
            ...(rounds !== undefined ? { rounds } : {}),
          },
        }
      : {}),
  };
}

/** The request body for `POST /api/v1/agent-runs`; caps omitted when blank. */
export function buildLaunchBody(v: AgentRunFormValues) {
  return {
    ...modelOverridesFor(v),
    agent: buildAgentRef(v.agentKey, v.pinnedVersion),
    ...(v.budgetTier && v.budgetTier !== 'STANDARD' ? { budgetTier: v.budgetTier } : {}),
    deliver: v.deliver,
    maxSteps: parseCap(v.maxSteps),
    maxWallClockSeconds: parseCap(v.maxWallClockSeconds),
    prompt: v.prompt,
    repoId: v.repoId,
    ...egressPolicyFor(v.networkAccess ?? 'team'),
  };
}

export interface IdempotencyState {
  fingerprint: string;
  key: string;
}

/**
 * Idempotency for the launch: one key per distinct submission. Resubmitting
 * the same values (a retry after a dropped connection, a double click) reuses
 * the key, so the gateway answers `RUN_CONFLICT` instead of starting a second
 * run; changing anything, or starting over, mints a fresh one.
 */
export function idempotencyFor(
  prev: IdempotencyState | null,
  body: object,
  newKey: () => string = randomId
): IdempotencyState {
  const fingerprint = JSON.stringify(body);
  return prev && prev.fingerprint === fingerprint ? prev : { fingerprint, key: newKey() };
}

export interface LaunchErrorView {
  title: string;
  message: string;
  /** What the person can do next, when there is something. */
  hint?: string;
  /** Another click on Launch could succeed without changing anything. */
  retryable: boolean;
  /** The launch may already have started a run (an idempotent resubmission). */
  duplicate?: boolean;
  /** The refusal can be overridden by launching again with `acknowledgeUnchanged`. */
  runAnyway?: boolean;
  /** The earlier run that stopped as not actionable, for a link to it. */
  previousRunId?: string;
}

/** Fixed wording for a launch on a repository shared as view only; the server text is not shown. */
const VIEW_ONLY_LAUNCH_ERROR: LaunchErrorView = {
  hint: 'Ask a lead of the team that owns the repository to allow launching for your team.',
  message: 'This repository is view only for your team.',
  retryable: false,
  title: 'View only',
};

/**
 * The heading of the alert over a refused as-is re-run, worded the same on the run page
 * ("Re-run") and the request panel ("Retry"): the verb, then the gateway's reason.
 */
export function launchFailureTitle(verb: 'Re-run' | 'Retry', view: { title: string }): string {
  return `${verb} failed: ${view.title}`;
}

/** Explains a failed launch (or re-run) by the gateway's error code. */
export function describeLaunchError(err: unknown): LaunchErrorView {
  const message = err instanceof Error ? err.message : 'The launch failed';
  const status = err instanceof ApiError ? err.status : null;
  const code = err instanceof ApiError ? err.code : null;
  switch (code) {
    case 'AGENT_RUN_CONCURRENCY_EXCEEDED':
      return {
        hint: 'Runs hold a workspace for their whole duration. Try again when one finishes.',
        message,
        retryable: true,
        title: 'Too many agent runs in flight',
      };
    case 'AGENT_RUNS_DISABLED':
      return {
        hint: 'An administrator can enable them in Platform settings (workspace.agentRunMaxConcurrent*).',
        message,
        retryable: false,
        title: 'Agent runs are turned off',
      };
    case 'CAP_EXCEEDS_CEILING':
      return {
        hint: 'A run can only lower the platform ceilings. Lower the value or leave it blank.',
        message,
        retryable: false,
        title: 'Limit above the platform ceiling',
      };
    case 'AGENT_PIN_SHADOWED':
      return {
        hint: 'Set the Version field to "Latest" (on the details screen) to run your organization’s version of this agent.',
        message,
        retryable: false,
        title: 'That version cannot be pinned',
      };
    case 'AGENT_NOT_LAUNCHABLE':
      return {
        message,
        retryable: false,
        title: 'This agent cannot be launched',
      };
    case 'AGENT_NOT_FOUND':
      return {
        hint: 'It may have been deactivated or replaced. Reload the agent list.',
        message,
        retryable: false,
        title: 'Agent not found',
      };
    case 'PUSH_PERMISSION_REQUIRED':
      return {
        hint: 'Choose "Show the diff only" (deliver none), or ask someone with push access on GitHub to launch it. Linking your GitHub account, or saving a token for the repository, lets the platform check your access.',
        message,
        retryable: false,
        title: 'Push permission required to deliver',
      };
    case 'RUN_CONFLICT':
      return {
        duplicate: true,
        hint: 'This exact launch was already submitted. Check Runs before launching again.',
        message,
        retryable: false,
        title: 'Already started',
      };
    case 'UNCHANGED_AFTER_NOT_ACTIONABLE': {
      const details = err instanceof ApiError && isRecord(err.details) ? err.details : {};
      const stoppedAt =
        typeof details.stoppedAt === 'string' && !Number.isNaN(Date.parse(details.stoppedAt))
          ? new Date(details.stoppedAt).toLocaleString()
          : null;
      return {
        hint: 'If you have fixed what stopped it (for example tracker access), choose Run anyway; otherwise add the ticket text or acceptance criteria and submit again.',
        message: `It stopped as not actionable${stoppedAt ? ` on ${stoppedAt}` : ''}.`,
        ...(typeof details.previousRunId === 'string'
          ? { previousRunId: details.previousRunId }
          : {}),
        retryable: false,
        runAnyway: true,
        title: 'This request stopped before and has not changed',
      };
    }
    case 'EGRESS_POLICY_WIDENS':
      return {
        hint: 'Choose Use team default, or a stricter option.',
        message,
        retryable: false,
        title: 'Network access is looser than the team policy',
      };
    case 'PREFLIGHT_FAILED': {
      // The gateway's issues are worded for the caller: a non-admin is told whom to ask.
      const refusal = preflightRefusal(err);
      const issues = refusal?.blocking ?? [];
      const actions = [...new Set(issues.map((issue) => issue.action).filter(Boolean))];
      return {
        ...(actions.length > 0 ? { hint: actions.join(' ') } : {}),
        message: issues.length > 0 ? issues.map((issue) => issue.message).join(' ') : message,
        retryable: false,
        title: "This run can't start",
      };
    }
    case 'REPO_HOST_NOT_ALLOWED':
      return { message, retryable: false, title: 'Repository host not approved' };
    case 'NOT_A_GIT_REPO':
      return { message, retryable: false, title: 'Not a git repository' };
    case 'AGENT_RUN_TEMPLATE_MISSING':
      return {
        hint: 'Ask an administrator to run the database seed.',
        message,
        retryable: false,
        title: 'Agent runs are not set up',
      };
    case 'ORG_BUDGET_EXCEEDED':
    case 'TEAM_BUDGET_EXCEEDED': {
      // Fixed wording from the code alone: the server message carries no amount to show, and
      // none is parsed out of it.
      const scope = code === 'TEAM_BUDGET_EXCEEDED' ? 'team' : 'organization';
      // Only an organization admin can change the organization's cap.
      const who =
        code === 'TEAM_BUDGET_EXCEEDED'
          ? 'a team admin or an organization admin'
          : 'an organization administrator';
      return {
        hint: `Ask ${who} to raise the limit or review spend; work can start again once the budget allows it.`,
        message: `This launch was refused because the ${scope} has reached its monthly budget.`,
        retryable: false,
        title: `The ${scope} budget is used up`,
      };
    }
    case 'AGENT_RUN_NOT_FOUND':
      return { message, retryable: false, title: 'Agent run not found' };
    case 'REPOSITORY_VIEW_ONLY':
      return VIEW_ONLY_LAUNCH_ERROR;
    case 'MODEL_NOT_ALLOWED':
      return {
        hint: 'Choose a model from the list, or leave it on the agent’s default. An administrator manages the list in Platform settings (models.selectableAllowlist).',
        message,
        retryable: false,
        title: 'That model is not allowed for launches',
      };
    case 'MODEL_RUNTIME_UNSUPPORTED':
      return {
        hint: 'This agent runs on a harness that can only drive some models. Choose another model, or leave it on the agent’s default.',
        message,
        retryable: false,
        title: 'The agent’s runtime cannot use that model',
      };
    case 'ADVERSARY_NOT_LAUNCHABLE':
      return {
        hint: 'Leave the adversary on the agent’s default, or ask an administrator to fix the pairing in the agent library.',
        message,
        retryable: false,
        title: 'The adversary agent cannot be launched',
      };
    case 'ROUNDS_EXCEED_DEFAULT':
      return {
        hint: 'A launch can lower the number of adversary reviews, not raise it or switch the adversary off. Choose the default or fewer.',
        message,
        retryable: false,
        title: 'More reviews than the agent allows',
      };
    default:
      break;
  }
  if (status === 402) {
    // Fixed wording: a 402 of unknown code may carry an amount in its message, and none is shown.
    return {
      hint: 'Ask an organization administrator to raise the limit or review spend.',
      message: 'This launch was refused because a monthly budget has been reached.',
      retryable: false,
      title: 'Monthly budget reached',
    };
  }
  if (status === 403) {
    return {
      hint: 'You need to be a member of the repository’s team (or one it is shared with).',
      message,
      retryable: false,
      title: 'Not allowed',
    };
  }
  if (status === 404) {
    return { message, retryable: false, title: 'Not found' };
  }
  if (status === 409) {
    return { message, retryable: false, title: 'Cannot launch right now' };
  }
  return { message, retryable: true, title: 'The launch failed' };
}

// ── Run viewer ──────────────────────────────────────────────────────────────

export interface AgentRunOutcome {
  text: string;
  deliver: AgentRunDeliver;
  diff: string;
  diffTruncated: boolean;
  /** `false`: the diff is the agent's own view of its container and is not to be trusted. */
  diffVerified: boolean;
  /** The agent's diff could not be read: an empty diff here does not mean no change. */
  diffUnreadable: boolean;
  filesChanged: { path: string; operation: string; linesAdded: number; linesRemoved: number }[];
  gate: 'passed' | 'no_changes' | 'not_applicable' | null;
  /** Parts the security gate read a large diff in (plus a cross-part pass); `null` for one call. */
  gateParts: number | null;
  branch: string | null;
  prUrl: string | null;
  prNumber: number | null;
  headSha: string | null;
  stoppedReason: 'max_steps' | 'wall_clock' | null;
  /** The adversary's verdict and findings; `null` for a run with no adversary. */
  adversary: AgentRunAdversaryOutcome | null;
  /** The agent's MCP connection: bound, dropped (the launcher cannot reach it), or `null` for none. */
  mcp: 'bound' | 'dropped_unreachable' | null;
  /** MCP narrowed the workspace's `open` egress to `restricted`. */
  mcpEgressRestricted: boolean;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const;

function parseFinding(f: Record<string, unknown>): AdversaryFinding {
  const severity = SEVERITIES.find((s) => s === f.severity) ?? 'LOW';
  return {
    detail: typeof f.detail === 'string' ? f.detail : '',
    ...(str(f.path) ? { path: str(f.path) as string } : {}),
    ...(typeof f.line === 'number' && Number.isInteger(f.line) && f.line > 0
      ? { line: f.line }
      : {}),
    severity,
    title: typeof f.title === 'string' ? f.title : '(untitled)',
    ...(str(f.id) ? { id: str(f.id) as string } : {}),
    ...(typeof f.isNew === 'boolean' ? { isNew: f.isNew } : {}),
    ...(str(f.category) ? { category: str(f.category) as string } : {}),
    ...(typeof f.verified === 'boolean' ? { verified: f.verified } : {}),
    ...(str(f.note) ? { note: str(f.note) as string } : {}),
  };
}

const RULINGS = ['fixed', 'not_fixed', 'withdrawn'] as const;
const TEST_STATUSES = ['passed', 'failed', 'no_command', 'skipped'] as const;

function parseRuling(r: Record<string, unknown>): AdversaryRuling[] {
  const ruling = RULINGS.find((x) => x === r.ruling);
  const id = str(r.id);
  return ruling && id
    ? [{ id, ruling, ...(str(r.reason) ? { reason: str(r.reason) as string } : {}) }]
    : [];
}

function parseRound(r: Record<string, unknown>): AgentRunAdversaryRound[] {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  if (n(r.round) < 1) {
    return [];
  }
  const counts = isRecord(r.counts) ? r.counts : {};
  const tests = isRecord(r.tests) ? r.tests : null;
  const testStatus = tests ? TEST_STATUSES.find((s) => s === tests.status) : undefined;
  const verify = isRecord(r.verify) ? r.verify : null;
  return [
    {
      blocking: n(r.blocking),
      counts: {
        CRITICAL: n(counts.CRITICAL),
        HIGH: n(counts.HIGH),
        LOW: n(counts.LOW),
        MEDIUM: n(counts.MEDIUM),
      },
      modelApproved: r.modelApproved === true,
      round: n(r.round),
      ...(tests && testStatus
        ? {
            tests: {
              status: testStatus,
              ...(str(tests.command) ? { command: str(tests.command) as string } : {}),
              ...(typeof tests.durationMs === 'number' ? { durationMs: tests.durationMs } : {}),
              ...(str(tests.reason) ? { reason: str(tests.reason) as string } : {}),
              ...(tests.setup === 'reused' || tests.setup === 'per_round'
                ? { setup: tests.setup }
                : {}),
              ...(str(tests.setupNote) ? { setupNote: str(tests.setupNote) as string } : {}),
              ...(isRecord(tests.deps) &&
              (tests.deps.status === 'installed' ||
                tests.deps.status === 'deps_missing' ||
                tests.deps.status === 'install_failed' ||
                tests.deps.status === 'skipped')
                ? {
                    deps: {
                      status: tests.deps.status,
                      ...(str(tests.deps.manager)
                        ? { manager: str(tests.deps.manager) as string }
                        : {}),
                      ...(str(tests.deps.reason)
                        ? { reason: str(tests.deps.reason) as string }
                        : {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(typeof r.toolSteps === 'number' ? { toolSteps: r.toolSteps } : {}),
      ...(verify && str(verify.skipped)
        ? { verify: { skipped: str(verify.skipped) as string } }
        : verify
          ? { verify: { confirmed: n(verify.confirmed), downgraded: n(verify.downgraded) } }
          : {}),
      ...(Array.isArray(r.skipped)
        ? { skipped: r.skipped.filter((x): x is string => typeof x === 'string') }
        : {}),
    },
  ];
}

/** Reads the `adversary` field of a terminate result; `null` unless it carries a known status. */
function parseAdversary(raw: unknown): AgentRunAdversaryOutcome | null {
  if (!isRecord(raw)) {
    return null;
  }
  const status: AdversaryStatus | undefined = ADVERSARY_STATUSES.find((s) => s === raw.status);
  if (!status) {
    return null;
  }
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const fallbacks = (Array.isArray(raw.modelFallbacks) ? raw.modelFallbacks : [])
    .filter(isRecord)
    .flatMap((f) =>
      (f.side === 'worker' || f.side === 'adversary') && str(f.requested)
        ? [{ requested: str(f.requested) as string, side: f.side as 'worker' | 'adversary' }]
        : []
    );
  const versionFallbacks = (Array.isArray(raw.versionFallbacks) ? raw.versionFallbacks : [])
    .filter(isRecord)
    .flatMap((f) =>
      (f.side === 'worker' || f.side === 'adversary' || f.side === 'verifier') &&
      str(f.key) &&
      (count(f.requested) > 0 || f.reason === 'execution_mismatch') &&
      count(f.resolved) > 0
        ? [
            {
              key: str(f.key) as string,
              ...(count(f.requested) > 0 ? { requested: count(f.requested) } : {}),
              resolved: count(f.resolved),
              side: f.side as 'worker' | 'adversary' | 'verifier',
              ...(f.reason === 'execution_mismatch'
                ? { reason: 'execution_mismatch' as const }
                : {}),
              ...(str(f.inheritedBy) ? { inheritedBy: str(f.inheritedBy) as string } : {}),
            },
          ]
        : []
    );
  return {
    agentKey: typeof raw.agentKey === 'string' ? raw.agentKey : '',
    findings: (Array.isArray(raw.findings) ? raw.findings : []).filter(isRecord).map(parseFinding),
    modelSpec: typeof raw.modelSpec === 'string' ? raw.modelSpec : '',
    ...(str(raw.reason) ? { reason: str(raw.reason) as string } : {}),
    roundsAllowed: count(raw.roundsAllowed),
    roundsRun: count(raw.roundsRun),
    ...(raw.sameFamily === true ? { sameFamily: true } : {}),
    ...(isRecord(raw.verifier) && str(raw.verifier.agentKey) && str(raw.verifier.modelSpec)
      ? {
          verifier: {
            agentKey: str(raw.verifier.agentKey) as string,
            modelSpec: str(raw.verifier.modelSpec) as string,
            ...(count(raw.verifier.version) > 0 ? { version: count(raw.verifier.version) } : {}),
            ...(raw.verifier.sameFamily === true ? { sameFamily: true } : {}),
            ...(typeof raw.verifier.ran === 'boolean' ? { ran: raw.verifier.ran } : {}),
          },
        }
      : {}),
    status,
    ...(str(raw.summary) ? { summary: str(raw.summary) as string } : {}),
    workerModelSpec: typeof raw.workerModelSpec === 'string' ? raw.workerModelSpec : '',
    ...(count(raw.chunks) > 1 ? { chunks: count(raw.chunks) } : {}),
    ...(count(raw.truncatedBlockingFindings) > 0
      ? { truncatedBlockingFindings: count(raw.truncatedBlockingFindings) }
      : {}),
    ...(count(raw.truncatedFindings) > 0
      ? { truncatedFindings: count(raw.truncatedFindings) }
      : {}),
    ...(fallbacks.length > 0 ? { modelFallbacks: fallbacks } : {}),
    ...(versionFallbacks.length > 0 ? { versionFallbacks } : {}),
    ...(count(raw.deliveredRound) > 0 ? { deliveredRound: count(raw.deliveredRound) } : {}),
    ...(raw.deliveryFallback === 'restore_failed' || raw.deliveryFallback === 'tree_unavailable'
      ? { deliveryFallback: raw.deliveryFallback }
      : {}),
    ...(Array.isArray(raw.rounds) && raw.rounds.length > 0
      ? { rounds: raw.rounds.filter(isRecord).flatMap(parseRound) }
      : {}),
    ...(Array.isArray(raw.rulings) && raw.rulings.length > 0
      ? { rulings: raw.rulings.filter(isRecord).flatMap(parseRuling) }
      : {}),
  };
}

/** Reads the terminate result of an agent run, tolerantly: a missing field is absent, never a crash. */
export function parseAgentRunOutcome(result: unknown): AgentRunOutcome | null {
  if (!isRecord(result)) {
    return null;
  }
  const deliver =
    result.deliver === 'branch' || result.deliver === 'draft_pr' ? result.deliver : 'none';
  const files = Array.isArray(result.filesChanged) ? result.filesChanged : [];
  return {
    adversary: parseAdversary(result.adversary),
    branch: str(result.branch),
    deliver,
    diff: typeof result.diff === 'string' ? result.diff : '',
    diffTruncated: result.diffTruncated === true,
    diffUnreadable: result.diffUnreadable === true,
    diffVerified: result.diffVerified === true,
    filesChanged: files.filter(isRecord).map((f) => ({
      linesAdded: typeof f.linesAdded === 'number' ? f.linesAdded : 0,
      linesRemoved: typeof f.linesRemoved === 'number' ? f.linesRemoved : 0,
      operation: typeof f.operation === 'string' ? f.operation : 'MODIFY',
      path: typeof f.path === 'string' ? f.path : '(unknown)',
    })),
    gate:
      result.gate === 'passed' || result.gate === 'no_changes' || result.gate === 'not_applicable'
        ? result.gate
        : null,
    gateParts:
      typeof result.gateParts === 'number' &&
      Number.isInteger(result.gateParts) &&
      result.gateParts > 1
        ? result.gateParts
        : null,
    headSha: str(result.headSha),
    mcp: result.mcp === 'bound' || result.mcp === 'dropped_unreachable' ? result.mcp : null,
    mcpEgressRestricted: result.mcpEgress === 'restricted',
    prNumber: typeof result.prNumber === 'number' ? result.prNumber : null,
    prUrl: str(result.prUrl),
    stoppedReason:
      result.stoppedReason === 'max_steps' || result.stoppedReason === 'wall_clock'
        ? result.stoppedReason
        : null,
    text: typeof result.text === 'string' ? result.text : '',
  };
}

export {
  type AgentRunFailureView,
  classifyAgentRunFailure,
} from '@auto-swe/shared/lib/agentRunFailure';

/**
 * What a re-run of this agent run will do, read from the launch payload the run
 * kept (`contextSnapshot.request.payload`), else from its result. `null` when
 * neither says, which callers treat as "may publish".
 */
export function agentRunDeliver(run: {
  contextSnapshot?: unknown;
  result?: unknown;
}): AgentRunDeliver | null {
  const request = isRecord(run.contextSnapshot) ? run.contextSnapshot.request : null;
  const payload = isRecord(request) ? request.payload : null;
  for (const v of [
    isRecord(payload) ? payload.deliver : null,
    isRecord(run.result) ? run.result.deliver : null,
  ]) {
    if (v === 'none' || v === 'branch' || v === 'draft_pr') {
      return v;
    }
  }
  return null;
}

/** The consequence a re-run's confirmation names; `null` for a re-run that publishes nothing. */
export function rerunConsequence(deliver: AgentRunDeliver | null): string | null {
  switch (deliver) {
    case 'none':
      return null;
    case 'branch':
      return 'This starts a new agent run that pushes a new branch to the repository once its checks pass.';
    case 'draft_pr':
      return 'This starts a new agent run that pushes a new branch and opens a new draft pull request once its checks pass.';
    default:
      return 'This starts a new agent run. The original delivery is not recorded, so it may push a new branch or open a draft pull request.';
  }
}
