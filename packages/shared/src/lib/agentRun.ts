import { z } from 'zod';
import { egressPolicySchema } from './egressPolicy.js';
import { BaseBranchSchema } from './gitRef.js';
import { parseProviderModelSpec } from './modelSpec.js';
import { PATH_SCOPE_MAX_LENGTH, PATH_SCOPES_MAX, parsePathScope } from './pathScope.js';
import { PLANNED_RUN_TEMPLATE_NAME } from './plannedRun.js';

/**
 * Agent runs: an ad-hoc "run this library Agent on this repository" launch.
 *
 * Pure, zod-only and isolate-safe, so the gateway (which validates a launch),
 * the worker (which re-validates it, because other launch paths reach the same
 * template) and the CLI share one definition of the payload, the denylist and
 * the size limits.
 */

/**
 * Name of the hidden system template behind `POST /api/v1/agent-runs`. Reserved:
 * the template create / rename routes and bundle install refuse it, because the
 * seed matches this template by name and a second row with the name would be
 * given the system spec.
 */
export const AGENT_RUN_TEMPLATE_NAME = 'Agent Run';

/**
 * Value of the dedicated `WorkflowTemplate.origin` marker on the system
 * template. NOT `'swe-starter'` (deployment-owned content an admin may edit) and
 * not a bundle `source`: the bundle installer treats any other non-null origin
 * as bundle-owned and appends versions to it, so a bundle must be refused both
 * the name and any `system:` origin (see `isReservedTemplateOrigin`).
 */
export const AGENT_RUN_TEMPLATE_ORIGIN = 'system:agent-run';

/** The internal step that owns the workspace, gate and push. System template only. */
export const AGENT_RUN_STEP = 'runAgentTask';

/** Every hidden system template's name. Each is matched by name by its seed. */
export const RESERVED_TEMPLATE_NAMES: readonly string[] = [
  AGENT_RUN_TEMPLATE_NAME,
  PLANNED_RUN_TEMPLATE_NAME,
];

/** Case-insensitive: the seed matches by name and a near-miss must not slip through. */
export function isReservedTemplateName(name: string): boolean {
  const normalised = name.trim().toLowerCase();
  return RESERVED_TEMPLATE_NAMES.some((reserved) => reserved.toLowerCase() === normalised);
}

/** `true` for an origin no bundle or API write may set. */
export function isReservedTemplateOrigin(origin: string | null | undefined): boolean {
  return typeof origin === 'string' && origin.startsWith('system:');
}

export const AGENT_RUN_DELIVERIES = ['none', 'branch', 'draft_pr'] as const;
export type AgentRunDelivery = (typeof AGENT_RUN_DELIVERIES)[number];

/**
 * Agent keys that must never be launched as an agent run. They back platform
 * mechanisms with their own contract (the security gate, the eval judge, memory
 * and workflow authoring) and a user steering one with free text is either a
 * way to talk the gate into passing or a way to reach a capability they were
 * never given. A code list rather than an `Agent` column: adding the column
 * needs a migration, and admins already curate which agents exist.
 */
export const NON_LAUNCHABLE_AGENT_KEYS: ReadonlySet<string> = new Set([
  'securityReview',
  'evalJudge',
  'commitToMemory',
  'validateContext',
  'lessonConsolidator',
  'workflowAuthor',
  'workflowExplainer',
  'repoDependencyInferrer',
  'channelAssistant',
  'appAssistant',
  'assistantTitler',
  'runTitler',
  'ciTriager',
  'prFeedbackResponder',
  'runPlanRouter',
  'prTitler',
  'orchestrator',
]);

export function isLaunchableAgentKey(key: string): boolean {
  return !NON_LAUNCHABLE_AGENT_KEYS.has(key);
}

/**
 * Multi-model agent runs: a worker model does the task and an adversary model reviews it.
 *
 * The pairing (`Agent.adversaryKey`, `Agent.adversaryRounds`) is admin data on the Agent version.
 * A launch may override the worker model and the adversary model, only with a spec on the
 * `models.selectableAllowlist` setting, and may only lower the number of reviews. One definition
 * here for the gateway, the worker, the CLI and the dashboard.
 */
export const ADVERSARY_AGENT_KEY = 'adversarialReviewer';
export const ADVERSARY_MIN_ROUNDS = 1;
export const ADVERSARY_MAX_ROUNDS = 5;
/** Reviews when a launch supplies an adversary for an Agent version that has no pairing. */
export const ADVERSARY_DEFAULT_ROUNDS = 2;
/**
 * Most findings kept from one verdict, most severe first. A diff reviewed in parts keeps every
 * CRITICAL and HIGH finding even past this, up to {@link ADVERSARY_MAX_KEPT_FINDINGS}; what the
 * caps drop is counted in `truncatedFindings`.
 */
export const ADVERSARY_MAX_FINDINGS = 30;
/** Hard ceiling on a verdict's findings: only CRITICAL and HIGH findings of a split diff reach it. */
export const ADVERSARY_MAX_KEPT_FINDINGS = 100;
export const ADVERSARY_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const;
export type AdversarySeverity = (typeof ADVERSARY_SEVERITIES)[number];

const ADVERSARY_KEY_GRAMMAR = /^[A-Za-z0-9_.-]{1,100}$/;

/** Why an Agent version's adversary pairing is refused; `ADVERSARY_NOT_FOUND` needs a database. */
export interface AdversaryPairingError {
  code:
    | 'ADVERSARY_KEY_INVALID'
    | 'ADVERSARY_NOT_FOUND'
    | 'ADVERSARY_NOT_LAUNCHABLE'
    | 'ADVERSARY_ROUNDS_INVALID'
    | 'ADVERSARY_ROUNDS_WITHOUT_KEY'
    | 'ADVERSARY_GROUNDING_WITHOUT_KEY'
    | 'ADVERSARY_VERIFIER_WITHOUT_KEY'
    | 'ADVERSARY_VERIFIER_WITHOUT_VERIFY';
  message: string;
}

/**
 * The checks on an adversary pairing that need no database, or `null`: rounds are a whole number
 * from {@link ADVERSARY_MIN_ROUNDS} to {@link ADVERSARY_MAX_ROUNDS} and need a key, as does any
 * grounding flag (`adversaryRunTests`, `adversaryTools`, `adversaryVerify`); the key is
 * well formed and, when `checkLaunchable`, launchable. A verifier key (`adversaryVerifierKey`)
 * needs a key and `adversaryVerify`, and is held to the same grammar and launchability
 * (`checkVerifierLaunchable`, default `checkLaunchable`). The agent library applies these on save
 * (and then looks the keys up), bundle install and the SDK apply them to a bundle's agents.
 */
export function adversaryPairingError(
  pairing: {
    adversaryKey?: string | null;
    adversaryRounds?: number | null;
    adversaryRunTests?: boolean | null;
    adversaryTools?: boolean | null;
    adversaryVerify?: boolean | null;
    adversaryVerifierKey?: string | null;
  },
  checkLaunchable: boolean,
  checkVerifierLaunchable: boolean = checkLaunchable
): AdversaryPairingError | null {
  const key = pairing.adversaryKey ?? null;
  const rounds = pairing.adversaryRounds ?? null;
  const verifierKey = pairing.adversaryVerifierKey ?? null;
  const grounded =
    pairing.adversaryRunTests === true ||
    pairing.adversaryTools === true ||
    pairing.adversaryVerify === true;
  if (
    rounds !== null &&
    (!Number.isInteger(rounds) || rounds < ADVERSARY_MIN_ROUNDS || rounds > ADVERSARY_MAX_ROUNDS)
  ) {
    return {
      code: 'ADVERSARY_ROUNDS_INVALID',
      message: `adversaryRounds must be a whole number from ${ADVERSARY_MIN_ROUNDS} to ${ADVERSARY_MAX_ROUNDS}.`,
    };
  }
  if (verifierKey !== null) {
    if (key === null) {
      return {
        code: 'ADVERSARY_VERIFIER_WITHOUT_KEY',
        message:
          'adversaryVerifierKey needs an adversaryKey: the verifier checks the paired adversary’s findings.',
      };
    }
    if (pairing.adversaryVerify !== true) {
      return {
        code: 'ADVERSARY_VERIFIER_WITHOUT_VERIFY',
        message:
          'adversaryVerifierKey needs adversaryVerify on: it names the agent that runs the verifier pass.',
      };
    }
    if (!ADVERSARY_KEY_GRAMMAR.test(verifierKey)) {
      return {
        code: 'ADVERSARY_KEY_INVALID',
        message: `'${verifierKey}' is not a valid agent key for the verifier.`,
      };
    }
    if (checkVerifierLaunchable && !isLaunchableAgentKey(verifierKey)) {
      return {
        code: 'ADVERSARY_NOT_LAUNCHABLE',
        message: `Agent '${verifierKey}' is not launchable, so it cannot be a verifier.`,
      };
    }
  }
  if (key === null) {
    if (grounded) {
      return {
        code: 'ADVERSARY_GROUNDING_WITHOUT_KEY',
        message:
          'adversaryRunTests, adversaryTools and adversaryVerify need an adversaryKey: they ground the paired adversary.',
      };
    }
    return rounds === null
      ? null
      : {
          code: 'ADVERSARY_ROUNDS_WITHOUT_KEY',
          message: 'adversaryRounds needs an adversaryKey: set both, or clear both.',
        };
  }
  if (!ADVERSARY_KEY_GRAMMAR.test(key)) {
    return { code: 'ADVERSARY_KEY_INVALID', message: `'${key}' is not a valid agent key.` };
  }
  if (checkLaunchable && !isLaunchableAgentKey(key)) {
    return {
      code: 'ADVERSARY_NOT_LAUNCHABLE',
      message: `Agent '${key}' is not launchable, so it cannot be an adversary.`,
    };
  }
  return null;
}

/** Refusal codes shared by the gateway (HTTP error `code`) and the worker (failure type). */
export const MULTI_MODEL_ERROR_CODES = {
  ADVERSARY_NOT_LAUNCHABLE: 'ADVERSARY_NOT_LAUNCHABLE',
  MODEL_NOT_ALLOWED: 'MODEL_NOT_ALLOWED',
  MODEL_RUNTIME_UNSUPPORTED: 'MODEL_RUNTIME_UNSUPPORTED',
  REVIEW_MODEL_NOT_ALLOWED: 'REVIEW_MODEL_NOT_ALLOWED',
  ROUNDS_EXCEED_DEFAULT: 'ROUNDS_EXCEED_DEFAULT',
} as const;

/** A `<provider>/<model-id>` spec, as `parseProviderModelSpec` accepts it. */
export const ModelSpecSchema = z
  .string()
  .min(3)
  .max(200)
  .superRefine((spec, ctx) => {
    try {
      parseProviderModelSpec(spec);
    } catch (err) {
      ctx.addIssue({ code: 'custom', message: (err as Error).message });
    }
  });

/** Whether `spec` is on the resolved `models.selectableAllowlist` (exact match). */
export function isSelectableModel(spec: string, allowlist: readonly string[]): boolean {
  return allowlist.includes(spec);
}

/** The launch-time adversary request: both fields optional, rounds can only lower a default. */
export const AgentRunAdversaryRequestSchema = z
  .object({
    model: ModelSpecSchema.optional(),
    rounds: z.number().int().min(ADVERSARY_MIN_ROUNDS).max(ADVERSARY_MAX_ROUNDS).optional(),
  })
  .strict();
export type AgentRunAdversaryRequest = z.infer<typeof AgentRunAdversaryRequestSchema>;

/** Bounds of `agentRun.adversaryMaxSteps`: the steps of one adversary call that has read-only tools. */
export const ADVERSARY_TOOL_STEPS_DEFAULT = 15;
export const ADVERSARY_TOOL_STEPS_MIN = 1;
export const ADVERSARY_TOOL_STEPS_MAX = 50;

export const ADVERSARY_RULINGS = ['fixed', 'not_fixed', 'withdrawn'] as const;
export type AdversaryRulingValue = (typeof ADVERSARY_RULINGS)[number];

/** One adversary finding, bounded. */
export const AdversaryFindingSchema = z.object({
  /** `tests` for the finding a failing test run adds; otherwise unset. */
  category: z.string().max(40).optional(),
  detail: z.string().max(2000),
  /**
   * Its stable id within the run: `f<round>-<n>` (`n` from 1 in the round's order), `f<round>-t` for
   * the finding a failing test run adds. A later round's rulings name it.
   */
  id: z.string().max(20).optional(),
  /** Raised in this round, not carried from an earlier one. */
  isNew: z.boolean().optional(),
  /** The line of `path` the finding is about, when the adversary named one. */
  line: z.number().int().positive().optional(),
  /** A platform note on the finding (why it was downgraded), never model text. */
  note: z.string().max(300).optional(),
  path: z.string().max(500).optional(),
  severity: z.enum(ADVERSARY_SEVERITIES),
  title: z.string().max(300),
  /** Set when a verifier ran: whether it confirmed the finding (false: downgraded to MEDIUM). */
  verified: z.boolean().optional(),
});
export type AdversaryFinding = z.infer<typeof AdversaryFindingSchema>;

/** The adversary's ruling on a blocking finding carried from the previous round. */
export const AdversaryRulingSchema = z.object({
  id: z.string().max(20),
  reason: z.string().max(1000).optional(),
  ruling: z.enum(ADVERSARY_RULINGS),
});
export type AdversaryRuling = z.infer<typeof AdversaryRulingSchema>;

/** What the adversary model must return each round (its structured output). */
export const AdversaryVerdictSchema = z.object({
  approved: z.boolean(),
  findings: z.array(AdversaryFindingSchema).max(ADVERSARY_MAX_KEPT_FINDINGS),
  /** Rulings on the carried findings, one per carried id (a missing one counts as `not_fixed`). */
  rulings: z.array(AdversaryRulingSchema).max(ADVERSARY_MAX_KEPT_FINDINGS).optional(),
  summary: z.string().max(2000),
  /** How many of `truncatedFindings` were CRITICAL or HIGH: only past ADVERSARY_MAX_KEPT_FINDINGS. */
  truncatedBlockingFindings: z.number().int().min(1).optional(),
  /** Findings the caps left out of a diff reviewed in parts (never a CRITICAL or HIGH under the ceiling). */
  truncatedFindings: z.number().int().min(1).optional(),
});
export type AdversaryVerdict = z.infer<typeof AdversaryVerdictSchema>;

/**
 * Approval is decided here, not taken on the model's word: approved only when the verdict says so
 * AND it carries no CRITICAL or HIGH finding.
 */
export function isAdversaryApproved(verdict: AdversaryVerdict): boolean {
  return (
    verdict.approved &&
    !verdict.findings.some((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH')
  );
}

export const ADVERSARY_STATUSES = ['approved', 'not_approved', 'incomplete', 'skipped'] as const;
export type AdversaryStatus = (typeof ADVERSARY_STATUSES)[number];

/** The `adversary` field of an agent run's output (activity result, step output, terminate result). */
export interface AgentRunAdversaryOutcome {
  agentKey: string;
  /** The adversary's bound `<provider>/<model-id>`. */
  modelSpec: string;
  /** The worker's bound `<provider>/<model-id>` (the override when one was given). */
  workerModelSpec: string;
  /**
   * Set when the adversary's model and the worker's are of one family (`modelFamily`), so the
   * review is less independent than a cross-family one. Advisory; absent when the families differ.
   */
  sameFamily?: boolean;
  roundsRun: number;
  roundsAllowed: number;
  status: AdversaryStatus;
  /** Why the review stopped short (`diff_too_large`, `max_steps`, `wall_clock`, `no_output`). */
  reason?: string;
  /** The last verdict's summary, redacted. */
  summary?: string;
  /**
   * The last verdict's findings, bounded by ADVERSARY_MAX_FINDINGS; a split diff's CRITICAL and
   * HIGH findings are all kept, up to ADVERSARY_MAX_KEPT_FINDINGS.
   */
  findings: AdversaryFinding[];
  /** Findings the caps left out of the last verdict, when any were. */
  truncatedFindings?: number;
  /** How many of `truncatedFindings` were CRITICAL or HIGH (only past the 100-finding ceiling). */
  truncatedBlockingFindings?: number;
  /**
   * How many parts the last review's diff was split into, when it was more than one. A split
   * review is always followed by one cross-part pass over every part's findings.
   */
  chunks?: number;
  /**
   * A follow-up's model overrides that are no longer on `models.selectableAllowlist`: that side
   * ran on the agent's own default instead. Absent when nothing fell back.
   */
  modelFallbacks?: AgentRunModelFallback[];
  /**
   * A follow-up's sides (worker, adversary) whose original run's agent version no longer resolves
   * (deleted or deactivated): that side ran the version that resolves now instead. Absent when
   * every version held.
   */
  versionFallbacks?: AgentRunVersionFallback[];
  /**
   * The last review's rulings on the previous round's blocking findings. A `not_fixed` finding
   * (or one with no ruling) stays among `findings`; a `withdrawn` one carries its reason here.
   */
  rulings?: AdversaryRuling[];
  /** One record per review made by this execution, in order: what grounded it and what it found. */
  rounds?: AgentRunAdversaryRound[];
  /**
   * The round whose tree was delivered, when it is not the last one reviewed: an earlier round
   * reviewed better (fewer CRITICAL, then HIGH, then failing tests, then MEDIUM findings), so the
   * run delivered that round's tree and `findings` are that round's.
   */
  deliveredRound?: number;
  /**
   * Set when an earlier round reviewed better but the last round's tree was delivered instead:
   * `tree_unavailable`, the last tree could not be read to fall back on, so no restore was tried;
   * `restore_failed`, restoring the earlier tree failed and the last tree was put back.
   */
  deliveryFallback?: 'restore_failed' | 'tree_unavailable';
  /** The grounding the agent version turned on (`adversaryRunTests`, `adversaryTools`, `adversaryVerify`). */
  grounding?: { runTests?: boolean; tools?: boolean; verify?: boolean };
  /**
   * The agent that ran the verifier pass, when the version names one (`adversaryVerifierKey`):
   * its key, version and bound model. `sameFamily` is set when its model and the worker's are of
   * one family; `ran`, whether any round made the verifier call (one is made only for new blocking
   * findings). Absent when the adversary verifies its own findings.
   */
  verifier?: {
    agentKey: string;
    version?: number;
    modelSpec: string;
    sameFamily?: boolean;
    ran?: boolean;
  };
}

/** The test run that grounded one adversary review, on a review copy of the round's change. */
export interface AgentRunAdversaryTests {
  /**
   * `passed`/`failed`: the command ran (failed includes a timeout); `no_command`: none resolved;
   * `skipped`: not run (see `reason`: `time`, `unavailable`).
   */
  status: 'passed' | 'failed' | 'no_command' | 'skipped';
  command?: string;
  durationMs?: number;
  reason?: string;
  /**
   * How the copy got its dependencies: `reused`, the archive of what setup installed at the base,
   * made once per run; `per_round`, setup ran on this copy. `setupNote` says why the archive was
   * not used (`archive_too_large`, `archive_unavailable`, `archive_distrusted`, `archive_time`).
   */
  setup?: 'reused' | 'per_round';
  setupNote?: string;
  /**
   * The offline install run because the change touched a manifest or lockfile: `installed`;
   * `deps_missing`, the manager reported a package its offline cache lacks (a failing test run is
   * then a MEDIUM finding, not HIGH); `install_failed`, any other failure, a timeout included
   * (`reason`; the test run keeps its severity); `skipped`, no offline install was made (`reason`).
   */
  deps?: {
    status: 'installed' | 'deps_missing' | 'install_failed' | 'skipped';
    manager?: string;
    reason?: string;
  };
}

/** One review round of an agent run's adversary. */
export interface AgentRunAdversaryRound {
  round: number;
  /** The model's own `approved` flag: a label only; approval is "no CRITICAL or HIGH finding". */
  modelApproved: boolean;
  /** CRITICAL and HIGH findings left after verification and rulings. */
  blocking: number;
  /** Findings of each severity the round ended with. */
  counts: Record<AdversarySeverity, number>;
  tests?: AgentRunAdversaryTests;
  /** Tool steps the review calls of this round took, when the adversary had tools. */
  toolSteps?: number;
  /** The verifier: how many findings it confirmed and how many it downgraded, or why it did not run. */
  verify?: { confirmed: number; downgraded: number } | { skipped: string };
  /** Grounding that was turned on but did not run this round, as `<what>: <why>` (`tools: time`). */
  skipped?: string[];
}

/**
 * The agent version a follow-up asked for (its original run's) and the one it ran instead.
 *
 * `reason: 'execution_mismatch'`: the original run's record of the rows it resolved belongs to
 * another Temporal execution than the one the follow-up continues, so the follow-up resolved this
 * side through the version pins instead; `requested` is then absent. `inheritedBy` names the agent
 * whose model this key's row supplies (`inheritsModelFrom`): a recorded parent row that no longer
 * resolves.
 */
export interface AgentRunVersionFallback {
  side: 'worker' | 'adversary' | 'verifier';
  key: string;
  requested?: number;
  resolved: number;
  reason?: 'execution_mismatch';
  inheritedBy?: string;
}

/**
 * The most version fallbacks an outcome lists: each side (worker, adversary, verifier), its
 * parent and a mismatch.
 */
export const AGENT_RUN_MAX_VERSION_FALLBACKS = 12;

/**
 * One version fallback as a sentence, for the pull request body and the outcome card. `code`
 * renders an agent key (a code span in markdown, the bare key elsewhere).
 */
export function versionFallbackText(
  f: AgentRunVersionFallback,
  code: (key: string) => string = (key) => key
): string {
  const agent = f.inheritedBy
    ? `${code(f.key)} (the ${f.side} agent ${code(f.inheritedBy)} inherits its model from it)`
    : `the ${f.side} agent ${code(f.key)}`;
  if (f.reason === 'execution_mismatch') {
    return `The original run’s record of ${agent} belongs to another execution of its workflow, so the run-start pins resolved it instead (version ${f.resolved}).`;
  }
  const requested =
    f.requested !== undefined ? `Version ${f.requested} of ${agent}` : `The row of ${agent}`;
  return `${requested}, which the original run used, no longer resolves, so version ${f.resolved} ran instead.`;
}

/** One side of a follow-up whose stored model override fell back to the agent's default. */
export interface AgentRunModelFallback {
  side: 'worker' | 'adversary';
  /** The override the original launch asked for, no longer allowed. */
  requested: string;
}

/** `<key>` or `<key>@<version>`, the grammar `parseAgentRef` accepts. */
export const AGENT_REF_RE = /^[A-Za-z0-9_.-]+(@[1-9][0-9]*)?$/;

/**
 * What the gateway writes to `RunInput.payload` and the system template reads
 * with `request.payload.*`. The worker parses it again with this same schema:
 * the template is reachable from other launch paths (`/workflow-templates/:id/runs`,
 * Slack, schedules, webhooks, bundles), so nothing the gateway checked may be
 * assumed.
 */
export const AgentRunPayloadSchema = z
  .object({
    /**
     * Launch-time adversary request. Unset: the Agent version's own pairing (or none). The model
     * must be on `models.selectableAllowlist`; `rounds` can only lower the default. Checked by
     * the gateway and again by the worker, as the ceilings are.
     */
    adversary: AgentRunAdversaryRequestSchema.optional(),
    agentRef: z.string().min(1).max(130).regex(AGENT_REF_RE),
    /** The branch the checkout is cut from and a draft PR targets. Unset: the default branch. */
    baseBranch: BaseBranchSchema.optional(),
    deliver: z.enum(AGENT_RUN_DELIVERIES).default('none'),
    /** Requested network egress policy; kept here so a re-run asks for the same one. */
    egressPolicy: egressPolicySchema.optional(),
    /** Per-launch caps. Can only lower the platform ceilings. */
    maxSteps: z.number().int().min(1).max(500).optional(),
    maxWallClockSeconds: z.number().int().min(60).max(14_400).optional(),
    /** Worker model override; must be on `models.selectableAllowlist`. Unset: the Agent's own model. */
    model: ModelSpecSchema.optional(),
    /** The orchestration that started this run as a child. Set by the gateway's child launch route only. */
    orchestrationId: z.string().uuid().optional(),
    /**
     * Repository paths a writer child may change (grammar in `pathScope.ts`, re-exported by
     * `orchestration.ts`). The push policy refuses any changed path outside them. Unset: no
     * restriction, as for a direct agent run. Never empty (an empty list would read as "nothing is
     * out of scope"), and every entry must parse.
     */
    pathScopes: z
      .array(z.string().max(PATH_SCOPE_MAX_LENGTH))
      .min(1)
      .max(PATH_SCOPES_MAX)
      .superRefine((scopes, ctx) => {
        scopes.forEach((raw, i) => {
          const parsed = parsePathScope(raw);
          if (!parsed.ok) {
            ctx.addIssue({ code: 'custom', message: parsed.reason, path: [i] });
          }
        });
      })
      .optional(),
    /**
     * The orchestration whose child this run re-runs. Only a note: the run is standalone, launched
     * by the person who re-ran it, with no orchestration id or path scopes of its own.
     */
    rerunOfOrchestrationId: z.string().uuid().optional(),
    reviewFixOfRunId: z.string().uuid().optional(),
  })
  .superRefine((v, ctx) => {
    // A child that delivers a branch or pull request is a writer, and a writer without scopes would
    // be unrestricted: the gateway's launch path must say where it may write.
    if (v.orchestrationId !== undefined && v.deliver !== 'none' && v.pathScopes === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'an orchestration child that delivers needs path scopes',
        path: ['pathScopes'],
      });
    }
  });
export type AgentRunPayload = z.infer<typeof AgentRunPayloadSchema>;

/** `min(requested ?? ceiling, ceiling)`: a launch can only lower a ceiling. */
export function clampToCeiling(requested: number | undefined, ceiling: number): number {
  return Math.min(requested ?? ceiling, ceiling);
}

/**
 * Synthetic ticket id for a run that has no ticket: `agent-<32 hex>`, the whole
 * UUID. A truncated id collides at tens of thousands of runs, and a branch
 * collision fails the non-force push after the full spend.
 */
export function agentRunTicketId(workRequestId: string): string {
  return `agent-${workRequestId.replace(/-/g, '').slice(0, 32)}`;
}

/**
 * Size limits. A diff rides in the activity result, in the step output and in
 * the terminate result, and Temporal rejects any payload over 2 MB, so a diff
 * large enough to fail the completion after the push would leave a pushed
 * branch and a FAILED run. Three copies of the returned diff stay well under
 * 2 MB at this cap even at 3 bytes per character.
 */
/** Longest launch prompt. It travels as the work request's description, which has the same bound. */
export const AGENT_RUN_MAX_PROMPT_CHARS = 20_000;
export const AGENT_RUN_MAX_OUTPUT_DIFF_CHARS = 100_000;
/**
 * Most of a diff the security gate reads in one model call. A delivered change over it is gated in
 * parts of at most this size, plus a cross-part pass, up to `agentRun.maxReviewedDiffChars`.
 */
export const AGENT_RUN_MAX_GATED_DIFF_CHARS = 300_000;
/**
 * Bounds of `agentRun.maxReviewedDiffChars`: the largest diff an agent run reviews (the adversary)
 * and delivers (the security gate), split into parts above {@link AGENT_RUN_MAX_GATED_DIFF_CHARS}.
 * The default is the code-review splitter's hard cap.
 */
export const AGENT_RUN_REVIEWED_DIFF_CHARS_DEFAULT = 900_000;
export const AGENT_RUN_REVIEWED_DIFF_CHARS_MIN = 300_000;
export const AGENT_RUN_REVIEWED_DIFF_CHARS_MAX = 3_000_000;
/** Longest agent text kept in the run output. */
export const AGENT_RUN_MAX_TEXT_CHARS = 20_000;
/** Most changed files a delivered run may publish. */
/**
 * Hard upper bound of `workspace.agentRunMaxWallClockSeconds` (4 h). The
 * workflow's activity timeout is derived from it
 * (`workflows/proxyOptions.ts` `T_AGENT_RUN_ACTIVITY_SECONDS`, which cannot
 * import this value because workflow code runs in an isolate; a test pins the two).
 */
export const AGENT_RUN_MAX_WALL_CLOCK_SECONDS = 14_400;
export const AGENT_RUN_MAX_CHANGED_FILES = 500;
/** Largest single changed file a delivered run may publish. */
export const AGENT_RUN_MAX_FILE_BYTES = 1_000_000;

/**
 * `WorkflowSpec` of the system template: one internal step, then terminate. The
 * workspace, the gate and the push all live inside `runAgentTask`, so there is no
 * node an author could remove, reorder or route around. Typed loosely (object
 * literal) like the channel templates, and parsed wherever it is consumed.
 */
export const AGENT_RUN_SPEC = {
  description:
    'System template behind POST /api/v1/agent-runs: runs one library agent against one repository in a throwaway workspace and optionally publishes the result. Not editable.',
  entry: 'run',
  name: AGENT_RUN_TEMPLATE_NAME,
  nodes: {
    done: {
      result: {
        adversary: { from: 'nodes.run.output.adversary' },
        baseSha: { from: 'nodes.run.output.baseSha' },
        branch: { from: 'nodes.run.output.branch' },
        deliver: { from: 'nodes.run.output.deliver' },
        diff: { from: 'nodes.run.output.diff' },
        diffTruncated: { from: 'nodes.run.output.diffTruncated' },
        diffUnreadable: { from: 'nodes.run.output.diffUnreadable' },
        diffVerified: { from: 'nodes.run.output.diffVerified' },
        filesChanged: { from: 'nodes.run.output.filesChanged' },
        gate: { from: 'nodes.run.output.gate' },
        gateParts: { from: 'nodes.run.output.gateParts' },
        headSha: { from: 'nodes.run.output.headSha' },
        mcp: { from: 'nodes.run.output.mcp' },
        mcpEgress: { from: 'nodes.run.output.mcpEgress' },
        prNumber: { from: 'nodes.run.output.prNumber' },
        prUrl: { from: 'nodes.run.output.prUrl' },
        stoppedReason: { from: 'nodes.run.output.stoppedReason' },
        text: { from: 'nodes.run.output.text' },
      },
      status: 'SUCCESS',
      type: 'terminate',
    },
    run: {
      inputs: { task: { from: 'request.description' } },
      next: 'done',
      spanName: 'llm.agent_run',
      step: AGENT_RUN_STEP,
      type: 'step',
    },
  },
  schemaVersion: 1,
} as const;

/**
 * The workspace tools that can change a repository checkout. One definition for the worker's
 * grant (`grantsWriteTools`), the orchestration launch surfaces that mark write-capable agents,
 * and the registry test that classifies the default allowlist.
 */
export const AGENT_RUN_WRITE_TOOL_IDS = ['writeFile', 'bash'] as const;

/**
 * True when an agent with these `toolKeys` is granted a write-capable workspace tool in an agent
 * run. `null` ("no opinion") grants the read tools only; a list grants exactly the tools it names.
 */
export function agentRunGrantsWriteTools(toolKeys: unknown): boolean {
  return Array.isArray(toolKeys) && AGENT_RUN_WRITE_TOOL_IDS.some((id) => toolKeys.includes(id));
}
