/**
 * Explains why an agent run failed, from the error the interpreter recorded on
 * the failed step.
 *
 * The interpreter records `<TYPE>: <message>` for a typed activity failure
 * (`describeStepError`), so this keys on the leading TYPE token and never on the
 * message wording: messages carry text the agent influenced (the push policy
 * lists the changed file paths), and a file named after another error must not
 * change which refusal is reported. Pure and dependency-free so the worker's
 * tests and the dashboard share one definition.
 */

export interface AgentRunFailureView {
  code: string;
  title: string;
  explanation: string;
}

const FAILURES: Record<string, Omit<AgentRunFailureView, 'code'>> = {
  AGENT_NOT_LAUNCHABLE: {
    explanation: 'This agent backs a platform mechanism and cannot be launched as an agent run.',
    title: 'Agent cannot be launched',
  },
  AGENT_RUN_CONCURRENCY_EXCEEDED: {
    explanation:
      'Too many agent runs were in flight when this one started. Re-run when one finishes.',
    title: 'Concurrency limit reached',
  },
  AGENT_RUN_DIFF_TOO_LARGE: {
    explanation:
      'The change is over the largest diff this platform gates for delivery (the error names the limit; an administrator sets it with agentRun.maxReviewedDiffChars), or its diff could not be read, and a partial scan would not be a scan. Ask for a smaller change.',
    title: 'Change too large to check',
  },
  AGENT_RUN_EXPORT_TOO_LARGE: {
    explanation:
      'The working tree is too large to copy out of the sandbox. Keep dependency and build output in ignored paths.',
    title: 'Working tree too large',
  },
  AGENT_RUN_PATH_OUT_OF_SCOPE: {
    explanation:
      'This agent tried to change files outside the paths it was assigned. Nothing was pushed, including the files that were in scope. The offending paths are listed in the error as plain text. Re-run with a wider path scope, or ask for a narrower change.',
    title: 'Changed files outside its assigned paths',
  },
  AGENT_RUN_PUSH_POLICY: {
    explanation:
      'The change touches something an agent run may never publish (a sensitive file, a binary, a symlink or submodule, an oversized file, or a workflow file). Nothing was pushed, including the files that were allowed.',
    title: 'Refused by the push policy',
  },
  AGENT_RUNS_DISABLED: {
    explanation: 'Agent runs are switched off for this team or the platform.',
    title: 'Agent runs are disabled',
  },
  BUDGET_EXCEEDED: {
    explanation:
      'The run reached its budget and stopped. Use a larger budget tier or a narrower task.',
    title: 'Budget exhausted',
  },
  CONFIG_MISSING: {
    explanation:
      'The platform is missing configuration this run needs, such as a GitHub credential for the repository; the failed-step card names what is missing. A re-run fails the same way until it is added.',
    title: 'Platform configuration missing',
  },
  DRAFT_PR_UNSUPPORTED: {
    explanation:
      'The branch was pushed, but this repository cannot hold draft pull requests, so none was opened (a ready-for-review one is never opened instead). Open a pull request from the branch yourself, or re-run with "Push a branch".',
    title: 'Draft pull requests are not supported here',
  },
  MODEL_PRICE_UNAVAILABLE: {
    explanation:
      "The model catalog could not be read, so the price of the agent's model was not known while a monthly USD budget applies. Nothing ran. Re-run in a minute.",
    title: 'Model price unavailable',
  },
  MODEL_UNPRICED: {
    explanation:
      'The model this agent is bound to has no price in the model catalog, and a monthly USD budget applies, so its spend could not be counted. Nothing ran. A re-run fails the same way until the model is priced or the agent is bound to a priced one.',
    title: 'Model has no price',
  },
  PR_CREATE_FAILED: {
    explanation:
      'The branch was pushed, but opening the pull request failed. The branch is still there.',
    title: 'Pull request could not be opened',
  },
  PUSH_PERMISSION_REQUIRED: {
    explanation:
      "Delivering an agent run needs the push permission (write, maintain or admin) on GitHub of the person it acts for, and that could not be confirmed: they lack it, have no linked GitHub identity, the run acts for no person (a service principal), the repository's host cannot be asked, or GitHub could not be reached. Nothing was pushed. Re-run with deliver none, or re-run as someone with push access; an administrator can waive the requirement with agentRun.requirePushPermission.",
    title: 'Push permission required',
  },
  SECURITY_GATE_FAILURE: {
    explanation:
      'The security gate found a critical issue in the change. Nothing was pushed and no pull request was opened.',
    title: 'Blocked by the security gate',
  },
  SECURITY_GATE_UNAVAILABLE: {
    explanation:
      'The security gate could not run, so the change was not published. A gate that cannot say the change is clean never lets it through. Re-run to try again.',
    title: 'Security gate unavailable',
  },
};

const TYPE_PREFIX = /^([A-Z][A-Z0-9_]*): /;

/** The leading TYPE token of a recorded step error, or null when it carries none. */
export function failureTypeCode(error: string | null | undefined): string | null {
  return (error ? TYPE_PREFIX.exec(error)?.[1] : undefined) ?? null;
}

/** `null` when the error carries no recognised type; the generic failure card still shows it. */
export function classifyAgentRunFailure(
  error: string | null | undefined
): AgentRunFailureView | null {
  const code = failureTypeCode(error);
  const known = code ? FAILURES[code] : undefined;
  return code && known ? { code, ...known } : null;
}

/**
 * Who can fix a failure that is a missing or wrong piece of platform configuration, and how the
 * next step reads for them and for everyone else. Worded like launch preflight's issues: the
 * person who holds `capability` is told where (and given `href`); anyone else is told whom to ask,
 * with no link to a page they cannot open.
 */
interface FailureFix {
  /** The capability of the permission catalog that the fixing page needs. */
  capability: string;
  href: string;
  linkLabel: string;
  fixer: string;
  others: string;
}

const OWN_TOKEN =
  ' Where personal GitHub tokens are enabled, you can also save your own token for this repository on the Connections page.';

const FIXES: Record<string, FailureFix> = {
  CONFIG_MISSING: {
    capability: 'platform.integrations.manage',
    fixer:
      'Add the missing configuration under Admin > Integrations (the failed-step card names it), then re-run.',
    href: '/admin/integrations',
    linkLabel: 'Open Integrations',
    others: `Ask a platform admin to add the missing configuration; the failed-step card names it.${OWN_TOKEN}`,
  },
  MODEL_UNPRICED: {
    capability: 'platform.catalog.manage',
    fixer: "Add the model's price in the model catalog, or bind the agent to a priced model.",
    href: '/models?tab=catalog',
    linkLabel: 'Open the model catalog',
    others: "Ask a platform admin to add the model's price to the model catalog.",
  },
  REPO_CREDENTIAL_HOST_MISMATCH: {
    capability: 'platform.integrations.manage',
    fixer:
      "Add a PAT or GitHub App for the repository's host under Admin > Integrations > GitHub > Per-host credentials.",
    href: '/admin/integrations',
    linkLabel: 'Open Integrations',
    others: `Ask a platform admin to configure GitHub access for this repository's host.${OWN_TOKEN}`,
  },
  REPO_NOT_VISIBLE_TO_INSTALLATION: {
    capability: 'platform.integrations.manage',
    fixer:
      'Give the GitHub App installation access to this repository on GitHub, or point the repository at an installation that has it.',
    href: '/admin/github-installations',
    linkLabel: 'Open GitHub installations',
    others: "Ask a platform admin to give the platform's GitHub App access to this repository.",
  },
};

/** The next step after a configuration failure, worded for the person reading it. */
export interface FailureNextStep {
  /** The capability that fixes it, so a caller can say which one the reader lacks. */
  capability: string;
  text: string;
  /** Set only for a reader who holds `capability`, so it never links to a page they cannot open. */
  href?: string;
  linkLabel?: string;
}

/**
 * The next step for a failure someone has to fix in the platform's configuration, or null when the
 * error is not one of those. `holds` answers whether the reader holds a capability; the dashboard
 * passes what `GET /me/permissions` said, and an unknown answer must be `false`.
 */
export function failureNextStep(
  error: string | null | undefined,
  holds: (capability: string) => boolean
): FailureNextStep | null {
  const code = failureTypeCode(error);
  const fix = code ? FIXES[code] : undefined;
  if (!fix) {
    return null;
  }
  return holds(fix.capability)
    ? { capability: fix.capability, href: fix.href, linkLabel: fix.linkLabel, text: fix.fixer }
    : { capability: fix.capability, text: fix.others };
}

/**
 * Error types a retry with the same configuration cannot get past: missing or unusable
 * configuration and credentials, a run the platform refuses to start, and a policy the run cannot
 * be held to. Each one fails the next attempt the same way, whatever instructions it carries.
 * Agent, test, model-output and transient failures are absent on purpose: another attempt, or
 * instructions to the agent, can change their outcome.
 */
const NOT_FIXED_BY_RETRY: Record<string, string> = {
  AGENT_NOT_LAUNCHABLE:
    'This agent cannot be launched as an agent run, so another attempt is refused the same way.',
  AGENT_RUNS_DISABLED:
    'Agent runs are switched off for this team or the platform, so another attempt is refused until they are switched back on.',
  CONFIG_MISSING:
    'No GitHub token or App installation is configured for this repository, so another attempt is refused until an administrator adds one.',
  CREDENTIAL_UNREADABLE:
    'Your saved GitHub token cannot be read, so another attempt you start fails the same way until you save it again.',
  EGRESS_POLICY_UNENFORCEABLE:
    "The team's network policy could not be enforced on this workspace, so another attempt fails the same way until an administrator changes the policy or configures the egress proxy.",
  HARNESS_POLICY_UNENFORCEABLE:
    "The agent's harness cannot enforce the run's policy, so another attempt fails the same way until an administrator selects a different implementer runtime.",
  HARNESS_UNSUPPORTED_MODEL:
    "The agent's harness does not support its model, so another attempt fails the same way until the agent is changed.",
  MODEL_CONFIG_INVALID:
    'The model configuration is invalid, so another attempt fails the same way until it is corrected.',
  MODEL_UNPRICED:
    'The model has no price while a USD budget applies, so another attempt fails the same way until it is priced.',
  PLUGIN_NOT_ENABLED:
    'The run needs a plugin that is not enabled, so another attempt fails the same way until it is.',
  PUSH_PERMISSION_REQUIRED:
    'Delivering this run needs push permission on GitHub for the person it acts for, so another attempt is refused until they have write access and a linked GitHub identity, or an administrator waives the requirement.',
  REPO_CREDENTIAL_HOST_MISMATCH:
    "No platform credential is configured for the repository's host, so another attempt fails the same way until one is.",
  REPO_HOST_MISCONFIGURED:
    "The repository's URLs are on different hosts, so another attempt fails the same way until they are corrected.",
  REPO_HOST_NOT_ALLOWED:
    "The repository's host is not on the approved host list, so another attempt fails the same way until an administrator approves it.",
  REPO_INSTALLATION_HOST_MISMATCH:
    "The repository's GitHub App installation is recorded for a different host, so another attempt is refused until an administrator corrects it.",
  REPO_NOT_VISIBLE_TO_INSTALLATION:
    'The GitHub App installation cannot see this repository, so another attempt fails the same way until it is given access.',
  SCM_PROVIDER_UNSUPPORTED:
    "The repository's provider is not supported for this step, so another attempt fails the same way.",
  WORKSPACE_BACKEND_UNSUPPORTED:
    'The workspace backend does not support what this run needs, so another attempt fails the same way until it runs on a worker with the Docker backend.',
};

/**
 * Codes whose cause no administrator or deployer action removes: the agent is statically not
 * launchable, or the repository's provider (fixed at creation) has no implementation of the step.
 * A retry is not offered for these at all. Policy, runtime and backend refusals are not here:
 * an administrator or deployer can change what caused them.
 */
const PERMANENT: ReadonlySet<string> = new Set([
  'AGENT_NOT_LAUNCHABLE',
  'SCM_PROVIDER_UNSUPPORTED',
]);

/**
 * Codes a re-run is refused for before any attempt starts, on every retry path: launch preflight's
 * git-credential check (`gateway/lib/launchPreflight.ts` over `shared/lib/gitCredentialState.ts`:
 * no token or installation, no credential for the host, an installation recorded for another
 * host, inconsistent URLs), and the agent-run launch's static agent check.
 */
const REFUSED_UP_FRONT: ReadonlySet<string> = new Set([
  'AGENT_NOT_LAUNCHABLE',
  'CONFIG_MISSING',
  'REPO_CREDENTIAL_HOST_MISMATCH',
  'REPO_HOST_MISCONFIGURED',
  'REPO_INSTALLATION_HOST_MISMATCH',
]);

/**
 * Codes refused up front only when the re-run goes through the agent-run launch
 * (`gateway/lib/agentRunLaunch.ts`: the agent-runs switch, the approved-host check and, for a
 * delivering run, the re-runner's push permission). A template run's `/retry` checks none of them,
 * so there the attempt starts and fails the same way (a follow-up's push is checked in the worker).
 */
const REFUSED_UP_FRONT_FOR_AGENT_RUNS: ReadonlySet<string> = new Set([
  'AGENT_RUNS_DISABLED',
  'PUSH_PERMISSION_REQUIRED',
  'REPO_HOST_NOT_ALLOWED',
]);

export interface RetryAdvice {
  reason: string;
  /** A re-run is refused before it starts (422 preflight, or the launch's own 400/403). */
  refusedUpFront: boolean;
  /** No fix of the cause is available to anyone, so no retry is offered. */
  permanent: boolean;
}

/** Why instructions cannot help, and what a plain retry would do; null when they can. */
export function retryAdvice(
  error: string | null | undefined,
  opts: { isAgentRun?: boolean } = {}
): RetryAdvice | null {
  const code = failureTypeCode(error);
  const reason = code ? NOT_FIXED_BY_RETRY[code] : undefined;
  if (!code || !reason) {
    return null;
  }
  return {
    permanent: PERMANENT.has(code),
    reason,
    refusedUpFront:
      REFUSED_UP_FRONT.has(code) ||
      (opts.isAgentRun === true && REFUSED_UP_FRONT_FOR_AGENT_RUNS.has(code)),
  };
}

/**
 * Why another attempt cannot help, or null when it can (or the error is not one this knows).
 * Keyed on the recorded TYPE token only, like {@link classifyAgentRunFailure}.
 */
export function retryCannotHelpReason(error: string | null | undefined): string | null {
  return retryAdvice(error)?.reason ?? null;
}
