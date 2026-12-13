/**
 * Step registry — the catalog of step metadata that workflow specs may
 * reference. Lives in `shared` so the gateway can validate templates against
 * the catalog and the web editor can render the palette + per-node config
 * forms without pulling in worker-only code.
 *
 * Activity wiring still lives in the worker package (see
 * packages/worker/src/workflows/runnableSteps.ts) — only the metadata is shared.
 *
 * Adding a new step:
 *   1. Implement the activity in packages/worker/src/activities/.
 *   2. Export it from activities/index.ts.
 *   3. Add the name to `BUILTIN_STEPS` in registry-types.ts.
 *   4. Register a StepMetadata entry here.
 *   5. Add an entry to the `STEP_EXECUTORS` map in workflows/runnableSteps.ts
 *      (and to `STEP_REQUIRED_AGENTS` if the step resolves a model).
 *
 * The worker calls `assertBuiltinStepsRegistered()` at boot, and
 * `stepRequiredAgents.coverage.test.ts` checks `BUILTIN_STEPS` against the
 * executor table, so a step missing from either list fails before it ships.
 */

import { WORKSPACE_PROVIDER_TYPES } from '../lib/workspaceProviders.js';
import { BUILTIN_STEPS, type StepMetadata } from './registry-types.js';

const REGISTRY = new Map<string, StepMetadata>();

register({
  category: 'shell',
  configFields: [],
  description:
    'Load a finished run change from a verified PR or branch head, or safely reapply a stored diff at its recorded base into a local-only commit. Stored changes that cannot be verified remain explicitly unverified. Run the repository test gate on a verified checkout when the review preset enables runTests; never push the review checkout.',
  label: 'Load change for review',
  name: 'loadChangeForReview',
});
register({
  category: 'vcs',
  configFields: [],
  description:
    'Summarize review findings, publish a marked PR comment, and request best-effort PR re-evaluation.',
  label: 'Publish review result',
  name: 'publishReviewResult',
});

const SYSTEM_PROMPT_FIELD = {
  description:
    'Override the agent system prompt for this step. Leave empty to use the team/global default configured at /models.',
  key: 'systemPrompt',
  label: 'System prompt',
  multiline: true,
  type: 'string' as const,
} as const;

export const KNOWLEDGE_TOOL_IDS = ['searchKnowledge', 'submitLearning'] as const;
export const IMPLEMENTER_TOOL_IDS = ['readFile', 'writeFile', 'listDirectory', 'bash'] as const;

/**
 * Pseudo tool-key (P2/WS2) that grants an Agent its MCP tools at run time. Not a
 * workspace tool — when present in an Agent's `toolKeys`, the run binds the tools
 * exposed by the referenced `mcp` server/Connection (see worker `loadMcpTools`).
 */
export const MCP_TOOL_KEY = 'mcp' as const;

/**
 * The full set of tool keys an Agent's `toolKeys` may contain: the four workspace
 * tools plus the `'mcp'` pseudo-key. Used to validate Agent tool config and to
 * populate the tool picker in the Agent library UI.
 */
export const AGENT_TOOL_KEYS = [
  ...IMPLEMENTER_TOOL_IDS,
  MCP_TOOL_KEY,
  'browser',
  'provisionTool',
  ...KNOWLEDGE_TOOL_IDS,
] as const;
export type AgentToolKey = (typeof AGENT_TOOL_KEYS)[number];

/**
 * Cross-repo context injection (repo dependency graph, P2). The cheap tier
 * injects a bounded prompt block describing the repo's active 1-hop neighbours,
 * so it is on unless a template turns it off; the checkout tier clones those
 * upstream repos into the workspace, so it is opt-in.
 */
const CROSS_REPO_CONTEXT_FIELD = {
  description:
    'Inject the repo dependency graph (upstream contracts + downstream consumers) into the agent prompt. On by default; uncheck to omit it for this step.',
  key: 'crossRepoContext',
  label: 'Cross-repo dependency context',
  type: 'boolean' as const,
} as const;

const CROSS_REPO_CHECKOUT_FIELD = {
  description:
    'Also clone this repo\'s upstream dependencies read-only into /workspace/deps so the agent can read their source. Slower and more expensive — off by default. Requires "Cross-repo dependency context".',
  key: 'crossRepoCheckout',
  label: 'Check out upstream repos',
  type: 'boolean' as const,
} as const;

const KNOWLEDGE_BASES_FIELD = {
  default: true,
  description:
    'Use the run’s pinned knowledge bases as untrusted reference material. On by default; uncheck to omit KB files, search scope and decomposition prompt context for this step.',
  key: 'knowledgeBases',
  label: 'Knowledge bases',
  type: 'boolean' as const,
} as const;

const ALLOWED_PATHS_FIELD = {
  description:
    'JSON array of what this step may change: a repo-relative file ("docs/a.md"), a directory by a trailing slash ("docs/"), or an extension ("**/*.md"). A change that touches any other file fails the step before it is committed or pushed. Leave empty for no restriction.',
  key: 'allowedPaths',
  label: 'Allowed paths',
  type: 'json' as const,
} as const;

const TEST_INTEGRITY_FIELD = {
  description:
    "The weakest test-integrity guard this step runs with. 'block' fails the step, before anything is pushed, when the change deletes, skips or weakens tests or loosens the test command or CI config; the platform setting can only make the guard stricter than this, never looser. Leave empty to follow the setting (and the guard runs only on steps that refuse workflow changes).",
  enumValues: ['warn', 'block'],
  key: 'testIntegrity',
  label: 'Test-integrity guard floor',
  type: 'enum' as const,
} as const;

const IMPLEMENTER_TOOLS_FIELD = {
  description:
    'Tools available to the implementer agent. Leave empty to enable all tools (default). Uncheck a tool to restrict the agent from using it.',
  enumValues: IMPLEMENTER_TOOL_IDS,
  key: 'tools',
  label: 'Enabled tools',
  type: 'stringArray' as const,
} as const;

function register(meta: StepMetadata): void {
  const knowledgeBaseAgent = [
    'executeImplementation',
    'executeCIFixImplementation',
    'executeReviewFixImplementation',
    'executeGateFixImplementation',
    'executePrFeedbackImplementation',
    'runAgentPrFeedbackTask',
    'resolveMergeConflict',
    'runAgentNode',
    'runAgentTask',
    'planDecomposition',
  ].includes(meta.name);
  REGISTRY.set(
    meta.name,
    knowledgeBaseAgent
      ? { ...meta, configFields: [...(meta.configFields ?? []), KNOWLEDGE_BASES_FIELD] }
      : meta
  );
}

register({
  category: 'control',
  configFields: [
    {
      description: 'Domain status label written to ActiveWorkflow.currentStatus.',
      key: 'status',
      label: 'Status',
      required: true,
      type: 'string',
    },
  ],
  description: "Update the workflow row's currentStatus column.",
  label: 'Update domain state',
  name: 'updateDomainState',
});

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD],
  costHint: { role: 'validateContext', tokensIn: 4000, tokensOut: 500 },
  description:
    'Extract success criteria from the work request payload. Output: `successCriteria`, `actionable` (false when every criterion is an `AMBIGUOUS:` entry, or a successful extraction found none), `ambiguities`.',
  label: 'Validate context',
  name: 'validateContext',
});

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD],
  costHint: { role: 'planner', tokensIn: 6000, tokensOut: 800 },
  description:
    "Read the run's tracker ticket, with its newest comments and its parent issue, and digest it into one typed result (summary, requirements, acceptance criteria, constraints, open questions). Output: `available`, `digested`, `text`, `unavailableReason`; later steps take `text`. A run with no ticket returns `available: false` without a model call, and `unavailableReason` names why the ticket could not be read (a fixed class such as `forbidden` or `not_found`, never tracker text; empty when it was read).",
  label: 'Gather ticket context',
  name: 'gatherTicketContext',
});

register({
  category: 'control',
  configFields: [
    {
      description:
        'The comment text, usually bound from an earlier step’s output. Cut to 30,000 characters, with a marker saying so.',
      key: 'body',
      label: 'Comment',
      multiline: true,
      required: true,
      type: 'string',
    },
    {
      description: 'Optional first line of the comment, followed by a blank line.',
      key: 'heading',
      label: 'Heading',
      type: 'string',
    },
  ],
  description:
    "Post one comment to the run's tracker ticket through the configured issue tracker. Output: `posted`, and a `reason` when it did not post. A run with no ticket, a platform-generated ticket id, no tracker configured, a body that is not text, a comment the tracker refuses, or a step that times out or loses its worker returns `posted: false` without failing the run; after a timeout the comment may or may not have been posted. On the GitHub tracker the ticket id names its own repository, so the step posts only when that repository is one the run targets, on the host the tracker writes to, or one an operator listed in `github.trackerIssueRepositories`; otherwise it returns `posted: false`. Credential-shaped text is masked, and on GitHub and Linear @mentions and images are neutralised.",
  label: 'Post ticket comment',
  name: 'postTicketComment',
});

register({
  category: 'agent',
  configFields: [
    SYSTEM_PROMPT_FIELD,
    IMPLEMENTER_TOOLS_FIELD,
    CROSS_REPO_CONTEXT_FIELD,
    CROSS_REPO_CHECKOUT_FIELD,
    ALLOWED_PATHS_FIELD,
    TEST_INTEGRITY_FIELD,
  ],
  costHint: { role: 'implementer', tokensIn: 20000, tokensOut: 8000 },
  description: 'Run the implementer agent inside a fresh Docker workspace.',
  label: 'Execute implementation',
  name: 'executeImplementation',
});

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD, CROSS_REPO_CONTEXT_FIELD],
  costHint: { role: 'reviewer', tokensIn: 15000, tokensOut: 3000 },
  description: 'Run the security / domain / performance reviewer agents in parallel.',
  label: 'Run review network',
  name: 'runReviewNetwork',
});

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD, IMPLEMENTER_TOOLS_FIELD, ALLOWED_PATHS_FIELD],
  costHint: { role: 'implementer', tokensIn: 15000, tokensOut: 5000 },
  description: 'Re-run the implementer with reviewer rejection feedback.',
  label: 'Apply review fix',
  name: 'executeReviewFixImplementation',
});

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD, IMPLEMENTER_TOOLS_FIELD],
  costHint: { role: 'implementer', tokensIn: 15000, tokensOut: 5000 },
  description: 'Re-run the implementer with CI failure logs as context.',
  label: 'Apply CI fix',
  name: 'executeCIFixImplementation',
});

register({
  category: 'vcs',
  configFields: [
    {
      description:
        "Seconds to wait for Qodo to finish reviewing the pull request's head commit, at most 600. Leave empty for the team's `qodo.reviewWaitSeconds` setting. 0 reads once.",
      key: 'waitSeconds',
      label: 'Wait (s)',
      type: 'number',
    },
    {
      description:
        'Ignore open findings below this level. Leave empty to count every level. The result never blocks the run by itself: route on `blocking` or `status` with a condition.',
      enumValues: ['action_required', 'remediation_recommended', 'informational'],
      key: 'minActionLevel',
      label: 'Lowest finding level',
      type: 'enum',
    },
  ],
  description:
    "Wait for and read Qodo's review of the pull request this run opened (inputs: prUrl, headSha), so a later condition can route on its severity. Reads the review Qodo's own PR bot produces; it cannot start one. Never fails the run.",
  label: 'Wait for Qodo review',
  name: 'awaitQodoReview',
});

register({
  category: 'vcs',
  configFields: [
    {
      description:
        'Open the PR as a draft. A repository that cannot hold drafts fails the step; it never gets a ready-for-review PR instead. Off by default.',
      key: 'draft',
      label: 'Open as draft',
      type: 'boolean',
    },
  ],
  description: 'Create or update the PR for this work request.',
  label: 'Create or update PR',
  name: 'createOrUpdatePullRequest',
});

register({
  category: 'vcs',
  configFields: [],
  description:
    'List the models each provider offers through the GLOBAL provider credentials, inside the worker, ' +
    'and return a markdown list of ids as guidance for an implementation step. Keys never leave the worker. ' +
    'Fails fast if the repository does not hold the catalog file (packages/shared/src/lib/builtinModels.ts), ' +
    'and reports a previous refresh still open (its branch or pull request) so the run can stop before any cost.',
  label: 'List provider models',
  name: 'listProviderModels',
});

register({
  category: 'vcs',
  configFields: [],
  description:
    'Compare the pushed model catalog file with the one the change started from, and find every added or ' +
    'repriced row whose figure differs from the community price list (models.priceListUrl) without a ' +
    '"// price list says" comment. output.ok is false with output.summary as a finding for the fixer. ' +
    'Passes, saying why, when the list is off or unreadable.',
  label: 'Check price-list notes',
  name: 'checkPriceListNotes',
});

register({
  category: 'control',
  configFields: [],
  description: 'Fetch and truncate CI logs from the given URL.',
  label: 'Fetch CI logs',
  name: 'fetchCILogs',
});

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD],
  description:
    "Read a failed GitHub Actions run by id (payload.githubRunId / runAttempt) from the run's own " +
    'repository, check the platform may act on it (not a fork, a branch, the open PR), and have the ' +
    'ciTriager agent classify the failure from its logs. Code decides output.decision: fix, report or skip.',
  label: 'Triage a CI failure',
  name: 'triageCiFailure',
});

register({
  category: 'vcs',
  configFields: [],
  description:
    'Post the CI triage diagnosis (and the fix PR, if any) on the failing pull request as one ' +
    'comment it edits on later failures. Best-effort; only when the payload asks for it.',
  label: 'Report a CI triage',
  name: 'reportCiTriage',
});

register({
  category: 'vcs',
  configFields: [],
  description:
    "Push a CI fix onto the failing pull request's own branch as a fast-forward, instead of a " +
    'draft pull request. Only for a run a CI-failure trigger started with the built-in template, ' +
    'where the trigger asks for it and an admin allows it, onto a branch that is not the default, ' +
    'protected or listed; output.pushed is false with the reason otherwise, for a fallback.',
  label: 'Push a CI fix to the pull request',
  name: 'pushCiFixToPullRequest',
});

register({
  category: 'gate',
  configFields: [],
  description:
    'Run the command the CI triager says reproduces the failure on the failing branch, then on ' +
    'the fix, in a fresh workspace. Only the whole run: of a step the host reports as failed, ' +
    'read from the workflow file, and that the shell scanner clears is run. ' +
    'output.verification.status is verified, ' +
    'not_reproduced, still_failing or unverified; output.codeResult carries it in its notes for ' +
    'the pull request. Never fails the run.',
  label: 'Verify a CI fix',
  name: 'verifyCiFix',
});

register({
  category: 'vcs',
  configFields: [],
  description:
    "Delete the run's own work branch once a fix pushed onto a pull request's branch is done " +
    'with. The pull request branch itself is never touched.',
  label: 'Finish a pushed CI fix',
  name: 'finishCiFixPush',
});

// ── Pull-request feedback (the address-pr-feedback template) ─────────────────

register({
  category: 'control',
  configFields: [],
  description:
    'Gather one round of pull-request feedback: re-read the trigger and the pull request ' +
    "from the host by id, re-derive the pull request's origin from the database, keep the " +
    "threads a repo member wrote, screen every comment for injection, count this source's " +
    "rounds, and create the work branch at the pull request's head. output.decision decides.",
  label: 'Gather pull-request feedback',
  name: 'gatherPrFeedback',
});

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD],
  costHint: { role: 'implementer', tokensIn: 15000, tokensOut: 5000 },
  description: 'Re-run the implementer with the fenced feedback brief as context.',
  label: 'Address pull-request feedback',
  name: 'executePrFeedbackImplementation',
});

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD],
  costHint: { role: 'implementer', tokensIn: 20000, tokensOut: 8000 },
  description:
    'Follow up on a pull request an agent run opened, with the same agent: the original ' +
    'task plus the fenced brief (and fenced CI logs on a follow-up) as the prompt, a fresh ' +
    'trusted container to commit and gate, and a non-force push to the work branch.',
  label: 'Agent-run feedback task',
  name: 'runAgentPrFeedbackTask',
});

register({
  category: 'vcs',
  configFields: [
    {
      description:
        'Keep the work branch after the push, for a follow-up that watches the pushed commit.',
      key: 'keepWorkBranch',
      label: 'Keep work branch',
      type: 'boolean',
    },
  ],
  description:
    "Push a feedback fix onto the pull request's own branch as a fast-forward. Only for a run " +
    'the feedback automation started with the built-in template, onto a branch that is not ' +
    'the default, protected or listed; output.pushed is false with the reason otherwise.',
  label: 'Push a feedback fix to the pull request',
  name: 'pushPrFeedbackToPullRequest',
});

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD],
  costHint: { role: 'planner', tokensIn: 6000, tokensOut: 1000 },
  description:
    'Report a feedback round on the pull request: one marked summary comment it edits, and a ' +
    'reply on each answered thread. Best-effort; a skip mode posts only the reason.',
  label: 'Respond to pull-request feedback',
  name: 'respondToPrFeedback',
});

register({
  category: 'vcs',
  configFields: [],
  description:
    "Delete a feedback round's work branch once the round is done with it: after a push its " +
    'head is the pushed commit; after a refused push or a dead end it is still the pull ' +
    "request's head. Anything else keeps it. The pull request's branch is never touched.",
  label: 'Finish a feedback round',
  name: 'finishPrFeedbackPush',
});

// ── CI wait strategy ─────────────────────────────────────────────────────────

register({
  category: 'control',
  configFields: [],
  description:
    'Read the CI wait strategy (webhook signal vs. active polling) from the workflow defaults. ' +
    'Returns { mode, intervalSec, graceSec, deadlineSec } for a downstream cond + poll step.',
  label: 'Resolve CI wait config',
  name: 'resolveCiWaitConfig',
});

register({
  category: 'gate',
  configFields: [
    {
      description:
        'Git ref (branch or SHA) whose CI status to poll. Defaults to context.currentCodeResult.branch.',
      key: 'ref',
      label: 'Ref',
      type: 'string',
    },
    {
      description: 'Seconds between status polls.',
      key: 'intervalSec',
      label: 'Poll interval (s)',
      type: 'number',
    },
    {
      description:
        'Seconds to wait for the first check run to appear before treating CI as absent.',
      key: 'graceSec',
      label: 'Grace period (s)',
      type: 'number',
    },
    {
      description: 'Seconds after which polling gives up and the step fails.',
      key: 'deadlineSec',
      label: 'Deadline (s)',
      type: 'number',
    },
  ],
  description:
    'Poll GitHub for the CI result of a ref instead of waiting for a webhook signal. ' +
    'Returns the same { passed, ... } payload the ciPipelineSignal carries.',
  label: 'Wait for CI (polling)',
  name: 'waitForCiByPolling',
});

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD],
  costHint: { role: 'commitToMemory', tokensIn: 6000, tokensOut: 1000 },
  description: 'Summarize the run and store a lesson in pgvector memory.',
  label: 'Commit to memory',
  name: 'commitToMemory',
});

register({
  category: 'control',
  configFields: [
    { key: 'query', label: 'Query', required: true, type: 'string' },
    { default: 5, key: 'limit', label: 'Maximum results', type: 'number' },
    KNOWLEDGE_BASES_FIELD,
  ],
  description: 'Retrieve authorized governed knowledge as untrusted evidence.',
  label: 'Retrieve knowledge',
  name: 'retrieveKnowledge',
});

register({
  category: 'control',
  configFields: [
    { key: 'title', label: 'Title', required: true, type: 'string' },
    { key: 'content', label: 'Learning', multiline: true, required: true, type: 'string' },
    { key: 'nodeId', label: 'Evidence node ID', required: true, type: 'string' },
    { key: 'idempotencyKey', label: 'Idempotency key', required: true, type: 'string' },
    { key: 'evidence', label: 'Evidence references', required: true, type: 'json' },
  ],
  description: 'Capture a locally scoped unreviewed learning from persisted run evidence.',
  label: 'Capture learning',
  name: 'captureLearning',
});

// ── Generic workspace / source / outcome / tool steps (non-SWE workflows) ──

register({
  category: 'control',
  configFields: [
    {
      description: 'Workspace provider this run targets. Defaults to the template provider.',
      enumValues: WORKSPACE_PROVIDER_TYPES,
      key: 'workspaceProvider',
      label: 'Workspace provider',
      type: 'enum',
    },
  ],
  description:
    'Materialise the workspace context (git repo, Notion page, Zendesk ticket, etc.) for a run.',
  label: 'Resolve workspace',
  name: 'resolveWorkspace',
});

register({
  category: 'control',
  configFields: [],
  description: 'Read a source object from the target connection (page, ticket, record, issue).',
  label: 'Read source',
  name: 'readSource',
});

register({
  category: 'control',
  configFields: [],
  description:
    'Write a validated outcome to the target connection (page, ticket, record, issue tracker, Slack).',
  label: 'Write outcome',
  name: 'writeOutcome',
});

register({
  category: 'control',
  configFields: [
    {
      description:
        'Risk class of the action being attempted (e.g. external_communication, external_write, internal_read).',
      key: 'action',
      label: 'Action risk class',
      type: 'string',
    },
  ],
  description:
    'Evaluate the autonomy policy for an external-facing action and decide whether to auto-publish or require approval.',
  label: 'Publish outcome',
  name: 'publishOutcome',
});

register({
  category: 'control',
  configFields: [],
  description: 'Run a named tool on a connection (e.g. fetchTicket, postMessage, createIssue).',
  label: 'Run connection tool',
  name: 'runTool',
});

// ── Phase 2 — Quality gates ─────────────────────────────────────────────────
//
// Each gate accepts an optional `command` override and `timeoutMs`. The
// activity falls back through repo-level overrides (Repository.gateCommands)
// and the built-in defaults if a value is not supplied here.

const GATE_CONFIG_FIELDS = [
  {
    description:
      'Shell command run in the workspace. Overrides repo-level Repository.gateCommands and the built-in default.',
    key: 'command',
    label: 'Command',
    type: 'string' as const,
  },
  {
    description: 'Wall-clock limit for the gate run, in milliseconds. Defaults to 600000 (10 min).',
    key: 'timeoutMs',
    label: 'Timeout (ms)',
    type: 'number' as const,
  },
] as const;

register({
  category: 'gate',
  configFields: GATE_CONFIG_FIELDS,
  description: 'Run the repo lint command in the workspace and surface pass/fail.',
  label: 'Run lint',
  name: 'runLint',
});

register({
  category: 'gate',
  configFields: GATE_CONFIG_FIELDS,
  description: 'Run the repo typecheck command in the workspace.',
  label: 'Run typecheck',
  name: 'runTypecheck',
});

register({
  category: 'gate',
  configFields: [
    ...GATE_CONFIG_FIELDS,
    {
      description:
        "Verify against the repository's original tests. Before the command runs, every test file, test support file and pure test-runner config the change touched is put back to its content at the base the change's code result recorded (context.currentCodeResult.baseSha, read before any agent or recipe ran), in this gate's own workspace only: nothing is committed or pushed, so the branch keeps the change as made. Added test files are removed for the run. Fails the gate run (it does not pass) when the original tests cannot be restored, when the code result recorded no base, or when the branch tip is not the commit the code result reported. Manifests such as package.json and go.mod are never restored. Off by default.",
      key: 'protectTests',
      label: 'Protect the original tests',
      type: 'boolean' as const,
    },
  ],
  description: 'Run the full test suite as a hard gate (separate from implementer TDD).',
  label: 'Run tests',
  name: 'runTests',
});

register({
  category: 'gate',
  configFields: GATE_CONFIG_FIELDS,
  description: 'Run the build command (e.g. yarn build) in the workspace.',
  label: 'Run build',
  name: 'runBuild',
});

register({
  category: 'gate',
  configFields: GATE_CONFIG_FIELDS,
  description: 'Run a vulnerability scan against the workspace dependencies.',
  label: 'Run vuln scan',
  name: 'runVulnScan',
});

register({
  category: 'gate',
  configFields: [
    {
      description:
        'Gates to run, in order. Each is the same gate a single-gate step runs, with its own result, log and trusted-evidence row.',
      key: 'gates',
      label: 'Gates',
      required: true,
      type: 'json',
    },
    {
      description:
        'One workspace for every gate (default) or one per gate. A shared workspace is the point of this step — lint, typecheck and tests would otherwise clone and install the repository three times — but the commands then share a tree, so one that mutates files affects the gates after it.',
      enumValues: ['shared', 'per-gate'],
      key: 'isolation',
      label: 'Isolation',
      type: 'enum',
    },
    {
      description: 'Stop at the first failing gate instead of running the rest.',
      key: 'stopOnFailure',
      label: 'Stop on failure',
      type: 'boolean',
    },
  ],
  description:
    'Run several quality gates, provisioning one workspace for all of them. Results are per-gate at ' +
    'output.gates.<name>; output.passed is true only when every gate ran and passed.',
  label: 'Run quality gates',
  name: 'runQualityGates',
});

register({
  category: 'gate',
  configFields: [
    {
      description: 'Which configured UI checks to run. Defaults to both when e2e is configured.',
      enumValues: ['smoke', 'e2e', 'both'],
      key: 'mode',
      label: 'Mode',
      type: 'enum',
    },
    {
      description: 'Record a browser video. Defaults to true.',
      key: 'recordVideo',
      label: 'Record video',
      type: 'boolean',
    },
    {
      description: 'Fail when the browser reports console errors. Defaults to true.',
      key: 'failOnConsoleErrors',
      label: 'Fail on console errors',
      type: 'boolean',
    },
    {
      description: 'Wall-clock limit for UI verification, in milliseconds. Defaults to 1200000.',
      key: 'timeoutMs',
      label: 'Timeout (ms)',
      type: 'number',
    },
    {
      description: 'Branch to verify. Defaults to the branch produced by implementation.',
      key: 'branch',
      label: 'Branch',
      type: 'string',
    },
  ],
  description: 'Run the repository app preview smoke checks and configured end-to-end tests.',
  label: 'Verify UI',
  name: 'uiVerify',
});

register({
  category: 'gate',
  configFields: GATE_CONFIG_FIELDS,
  description:
    'Run an operator-provided performance benchmark. No default command: a node with no ' +
    "`command` fails rather than passing, so give it one or set `onFail: 'warn'` to make it optional.",
  label: 'Run perf bench',
  name: 'runPerfBench',
});

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD, IMPLEMENTER_TOOLS_FIELD, TEST_INTEGRITY_FIELD],
  costHint: { role: 'implementer', tokensIn: 15000, tokensOut: 5000 },
  description: 'Re-run the implementer with a failed gate output as context.',
  label: 'Apply gate fix',
  name: 'executeGateFixImplementation',
});

register({
  category: 'vcs',
  configFields: [
    {
      description:
        "A recipe in the campaign catalogue, such as 'npm-dependency@1' or 'go-module@1'. Normally bound from the run's input (`inputs.recipe`); empty runs nothing.",
      key: 'recipe',
      label: 'Recipe',
      type: 'string' as const,
    },
  ],
  description:
    'Run a code-owned campaign recipe (a deterministic dependency upgrade) against the repository in a sandbox, and push the result to the work branch. Inputs: `recipe`, `packageName`, `targetVersion`; the parameters are validated again by the worker. Output: `skipped` (no recipe named), `passed`, `filesChanged`, and, when files changed, `codeResult` for the gates and the pull request. A repository the recipe does not apply to (the package is not used, or it is already at the version) passes with no files changed; a layout the recipe cannot handle fails, having pushed nothing.',
  label: 'Apply recipe',
  name: 'applyRecipe',
});

// ── Phase 3 — Decomposition + branch merging ────────────────────────────────

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD],
  costHint: { role: 'planner', tokensIn: 6000, tokensOut: 2000 },
  description:
    'Split a work request into feature-level subtasks (one subagent per subtask). Returns { subtasks: Subtask[] }.',
  label: 'Plan decomposition',
  name: 'planDecomposition',
});

register({
  category: 'agent',
  // systemPrompt overrides the decomposition planner prompt for this node.
  // costHint.role is a rough palette estimate; the activity runs on the channel's
  // channelAssistant model, whose opus-class default `reviewer` approximates (the
  // cheaper `planner` price would materially under-estimate it).
  configFields: [SYSTEM_PROMPT_FIELD],
  costHint: { role: 'reviewer', tokensIn: 2000, tokensOut: 800 },
  description:
    'Decompose a general channel task into 1..N independent subtasks. Returns { subtasks, subtaskCount }; returns a single subtask (the whole task) for cohesive work.',
  label: 'Plan channel task',
  name: 'planChannelTask',
});

register({
  category: 'agent',
  // systemPrompt overrides the SYNTHESIS prompt (the per-subtask branch runs use
  // the channel agent's own configured prompt). costHint.role is a rough palette
  // estimate; the activity runs on the channel's channelAssistant model, whose
  // opus-class default `reviewer` approximates.
  configFields: [SYSTEM_PROMPT_FIELD],
  costHint: { role: 'reviewer', tokensIn: 8000, tokensOut: 4000 },
  description:
    'Run each planned subtask through the channel assistant (bounded concurrency) and synthesize the partial answers into one reply. Returns { text }.',
  label: 'Run channel subtasks',
  name: 'runChannelSubtasks',
});

register({
  category: 'vcs',
  configFields: [
    {
      description: 'Prefix for each auto-generated merge commit message. Default: "auto-merge".',
      key: 'mergeMessagePrefix',
      label: 'Merge commit prefix',
      type: 'string',
    },
  ],
  description:
    'Merge N subtask branches into the parent feature branch. Aborts on conflict and reports which branch failed.',
  label: 'Merge branches',
  name: 'mergeBranches',
});

register({
  category: 'agent',
  configFields: [
    {
      description: 'Prefix for the merge commit produced after conflicts are resolved.',
      key: 'mergeMessagePrefix',
      label: 'Merge commit prefix',
      type: 'string',
    },
    {
      description:
        'How many resolver passes to run per conflicted branch before giving up. Default: 1.',
      key: 'maxAttemptsPerBranch',
      label: 'Max attempts per branch',
      type: 'number',
    },
    SYSTEM_PROMPT_FIELD,
    IMPLEMENTER_TOOLS_FIELD,
  ],
  costHint: { role: 'implementer', tokensIn: 12000, tokensOut: 4000 },
  description:
    'Run the implementer agent against conflict markers to resolve a failed merge in-place, then push.',
  label: 'Resolve merge conflict',
  name: 'resolveMergeConflict',
});

register({
  category: 'agent',
  configFields: [
    {
      description: 'Library Agent to run: "<key>" (latest) or "<key>@<version>" (pinned).',
      key: 'agentRef',
      label: 'Agent reference',
      required: true,
      type: 'string',
    },
    {
      description: 'Literal user message. Leave empty to pass the resolved node inputs as JSON.',
      key: 'userMessage',
      label: 'User message',
      multiline: true,
      type: 'string',
    },
    SYSTEM_PROMPT_FIELD,
  ],
  // The referenced Agent's real model is not statically knowable: the ref may
  // float, and the agent's own configuration lives in the database. This is an
  // explicit proxy — a mid-range estimate, NOT a bound in either direction. An
  // agent loop can make many model calls and exceed it, and a cheap sub-role can
  // come in under it. Without any hint an agent node contributed nothing at all,
  // which is worse than a rough number.
  costHint: { role: 'implementer', tokensIn: 20000, tokensOut: 8000 },
  description:
    'Run a library Agent by reference (the declarative agent node). Prefer the typed node: its fields are checked and it has an inspector form.',
  label: 'Run agent',
  name: 'runAgentNode',
});

// The Agent Run system template's one step. Internal: the workspace, the gate and
// the push live in this activity, so it must not be placeable in an authored
// template (the gateway refuses it everywhere but the system template, and the
// worker refuses to run it for any other template).
register({
  category: 'agent',
  configFields: [],
  // A typical agent run, priced at the implementer's rate: a tool loop of a few dozen steps whose
  // context is re-read each step. The step's agent, models, adversary rounds and budget tier are
  // chosen at launch, so a spec-level estimate cannot see them; the run's tier budget is the cap.
  costHint: { role: 'implementer', tokensIn: 300_000, tokensOut: 25_000 },
  description:
    'Run a library agent against a repository in a throwaway workspace and optionally publish what it wrote. System template only.',
  internal: true,
  label: 'Agent run (system)',
  name: 'runAgentTask',
});

/**
 * The registered steps that are the executor behind a declarative node type.
 *
 * Both spellings dispatch identically — the interpreter packs the node into a
 * `step` dispatch — but only the node type carries typed fields, an inspector
 * form, and the gateway's shell gating. `validateSpec` warns an author off the
 * step spelling rather than refusing it: `mcp`, `eval`, `agent` and
 * `containerStep` nodes are the documented way to author these, and a stored
 * spec that names the step keeps working.
 */
export const EXECUTOR_STEP_ALIASES: Readonly<Record<string, string>> = {
  mcpCallTool: 'mcp',
  runAgentNode: 'agent',
  runContainerStep: 'containerStep',
  runEvalNode: 'eval',
};

// ── Executors behind the declarative eval / mcp / containerStep nodes ────────
//
// The interpreter packs each node's own fields into `config` and dispatches
// through the step path, so these appear here for validation, the palette and
// cost estimation; templates normally author the node type, not a `step`.

register({
  category: 'gate',
  configFields: [
    {
      description:
        'Scorer list: hard `gate`/`assert` scorers run first and short-circuit; `trajectory`/`judge` are advisory.',
      key: 'scorers',
      label: 'Scorers',
      required: true,
      type: 'json',
    },
    {
      description: 'The value under evaluation (the eval node binds this from `target`).',
      key: 'targetValue',
      label: 'Target value',
      type: 'json',
    },
    {
      description: 'When false, a calibrated judge axis may block the gate. Default: advisory.',
      key: 'judgeAdvisory',
      label: 'Judge is advisory',
      type: 'boolean',
    },
  ],
  costHint: { role: 'evalJudge', tokensIn: 6000, tokensOut: 800 },
  description:
    'Run eval scorers against a value and bind an aggregate score. The judge scorer is one evalJudge LLM call.' +
    ' Prefer the typed node: its fields are checked and it has an inspector form.',
  label: 'Run eval',
  name: 'runEvalNode',
});

register({
  category: 'control',
  configFields: [
    {
      description: 'Name of the active `mcp` Connection whose server exposes the tool.',
      key: 'connectionRef',
      label: 'MCP connection',
      required: true,
      type: 'string',
    },
    {
      description: 'Tool name as listed by the MCP server.',
      key: 'tool',
      label: 'Tool',
      required: true,
      type: 'string',
    },
  ],
  description:
    'Call one tool on an external MCP server with the resolved inputs as arguments. Prefer the typed node: its fields are checked and it has an inspector form.',
  label: 'Call MCP tool',
  name: 'mcpCallTool',
});

register({
  category: 'shell',
  configFields: [
    {
      description: 'Container image to run (must be on the shell image allowlist).',
      key: 'image',
      label: 'Image',
      required: true,
      type: 'string',
    },
    {
      description: 'Command to run in the container. Defaults to the image entrypoint.',
      key: 'command',
      label: 'Command',
      type: 'string',
    },
    {
      description: 'Network mode. `none` (default) or `egress`.',
      enumValues: ['none', 'egress'],
      key: 'network',
      label: 'Network',
      type: 'enum',
    },
    {
      description:
        'How the step returns its result: JSON on stdout, NDJSON stream, or a sidecar HTTP request.',
      enumValues: ['stdout', 'ndjson', 'sidecar'],
      key: 'transport',
      label: 'Transport',
      type: 'enum',
    },
    { description: 'Memory cap, e.g. "1g".', key: 'memory', label: 'Memory', type: 'string' },
    { description: 'CPU cap.', key: 'cpus', label: 'CPUs', type: 'number' },
    {
      description: 'Wall-clock limit for the container run, in milliseconds.',
      key: 'timeoutMs',
      label: 'Timeout (ms)',
      type: 'number',
    },
  ],
  description:
    'Run a container-contract coded step: an ephemeral image with the inputs as JSON env, output parsed from stdout.' +
    ' Prefer the typed node: its fields are checked and it has an inspector form.',
  label: 'Run container step',
  name: 'runContainerStep',
});

// ── PRD decomposition workflow ───────────────────────────────────────────────

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD],
  costHint: { role: 'planner', tokensIn: 8000, tokensOut: 1500 },
  description:
    'Analyse a PRD document for engineering readiness: gaps, ambiguities, missing NFRs. ' +
    'Returns { summary, readiness, gaps }.',
  label: 'Analyse PRD',
  name: 'analyzePrd',
});

register({
  category: 'agent',
  configFields: [SYSTEM_PROMPT_FIELD],
  costHint: { role: 'planner', tokensIn: 12000, tokensOut: 3000 },
  description:
    'Decompose a PRD (plus optional PM feedback) into epics and stories with acceptance criteria. ' +
    'Returns { rationale, epics }.',
  label: 'Decompose PRD',
  name: 'decomposePrd',
});

register({
  category: 'control',
  configFields: [],
  description:
    'Best-effort creation of epics and stories in the configured tracker (Jira / Linear / GitHub Issues). ' +
    'Uses onFail: warn so a tracker outage never blocks the implementation queue.',
  label: 'Create tracker items',
  name: 'createTrackerItems',
});

register({
  category: 'control',
  configFields: [],
  description:
    'Submit each approved story as a separate implementation work request, ' +
    'starting a RunnableWorkflow per story. Returns { workRequestIds }.',
  label: 'Submit PRD work requests',
  name: 'submitPrdWorkRequests',
});

register({
  category: 'control',
  configFields: [
    {
      description:
        'What the agent returned: a document review (`docReview`), ticket plan (`ticketPlan`), incident diagnosis (`incidentTriage`), incident postmortem (`incidentPostmortem`), or repository setup draft (`repoOnboardingDraft`).',
      enumValues: [
        'docReview',
        'ticketPlan',
        'incidentTriage',
        'incidentPostmortem',
        'repoOnboardingDraft',
      ],
      key: 'kind',
      label: 'Kind',
      required: true,
      type: 'enum',
    },
  ],
  description:
    "Check a document-review agent's JSON reply against its shape and render it for a person to read. " +
    "Reads `inputs.text` (the agent node's `output.text`). Output: `valid` (false with a fixed `error` " +
    'when the reply is not the expected JSON, which the template can branch on), `markdown`, and by kind: ' +
    '`ready`, `summary`, `findingCount`, `blockingCount`, `comments` for a review (a review that lists a ' +
    'blocker or a major finding is never ready), or `plan`, `ticketCount`, `subtaskCount` for a plan, or `summary`, `fixable`, `confidence`, `brief` for an incident triage (whose invalid output carries the reply itself as `markdown`, so it can still be posted), or `title` and `summary` for an incident postmortem (invalid output likewise carries the reply as `markdown`), or a validated `draft` from the last fenced JSON block for repository onboarding. Returns invalid output rather than throwing on malformed replies.',
  label: 'Check agent output',
  name: 'parseAgentOutput',
});

register({
  category: 'vcs',
  configFields: [],
  description:
    'Open one configuration pull request from inputs.draft (validated setup, gateCommands and optional previewConfig) for inputs.connectionId or the run workspace connection. Optional inputs.trialReport supplies a bounded, redacted PR-body report, excluded from the content hash. Derives its content hash and proposer from the current run; never merges.',
  label: 'Propose repository onboarding',
  name: 'repoOnboardingPr',
});

register({
  category: 'shell',
  configFields: [],
  description:
    'Test inputs.draft in a fresh base-branch workspace for inputs.connectionId or the run workspace connection, under the real run network policy without persisting setup blockers. Returns trialPassed, repairable, items, blockers and markdown.',
  label: 'Trial repository onboarding',
  name: 'repoOnboardingTrial',
});

/** Get metadata for a step name. Throws on unknown step. */
export function getStepMetadata(name: string): StepMetadata {
  const meta = REGISTRY.get(name);
  if (!meta) {
    throw new Error(`unknown step: ${name}`);
  }
  return meta;
}

/** The steps an author may use. Internal steps are registered but not listed. */
export function listSteps(): StepMetadata[] {
  return Array.from(REGISTRY.values()).filter((s) => !s.internal);
}

/** Every registered step, internal ones included. */
export function listAllSteps(): StepMetadata[] {
  return Array.from(REGISTRY.values());
}

export function hasStep(name: string): boolean {
  return REGISTRY.has(name);
}

/** Sanity check at worker startup: every BUILTIN_STEPS entry must be registered. */
export function assertBuiltinStepsRegistered(): void {
  const missing = BUILTIN_STEPS.filter((s) => !REGISTRY.has(s));
  if (missing.length) {
    throw new Error(`step registry is missing required builtins: ${missing.join(', ')}`);
  }
}
