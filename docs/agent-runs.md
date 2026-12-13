# Agent runs

An agent run is an ad-hoc launch of one library agent against one repository: pick an agent, give it a
prompt, and it works in a throwaway checkout. By default nothing leaves that sandbox and you get the
agent's answer and its diff back. Asked to, the platform publishes the result as a branch or a **draft**
pull request, and only after deterministic checks and the security gate have passed. Nothing is ever
merged by the platform; a human merges it, unless its repository is in `auto` mode, where GitHub may merge a qualifying low-risk one once a person has marked it ready.

It is the way to use a library agent (`contentWriter`, `supportResponder`, a team's own) without
authoring a workflow around it. A run that starts other agent runs is an [orchestration](./orchestrations.md);
the child runs it starts are ordinary agent runs, subject to the path scopes in section 4.1.

A finished agent run is also a source for [code review](./code-review.md): its PR, recorded branch
head, or unverified stored diff for `deliver: none`. The shared run viewer launches and lists reviews.

---

## 1. Launching one

| Surface | Call |
|---|---|
| API | `POST /api/v1/agent-runs` |
| Re-run | `POST /api/v1/agent-runs/:workRequestId/rerun` |
| Dashboard | **Start work** (`/start`), then **Run an agent** (section 11) |
| CLI | `auto-swe agent run <key[@version]> "<prompt>" --repo <org/name> [--deliver none\|branch\|draft_pr] [--max-steps N] [--timeout S] [--model M] [--adversary-model M] [--adversary-rounds N] [--wait]` |
| Slack command | `/auto-swe run <org/repo> <prompt>`, with optional `--agent <key[@version]>` (default `implementer`), `--deliver none\|branch\|draft_pr` and `--model <provider/model>` before the prompt (section 10) |
| Slack channel assistant | Ask the assistant in a channel; it offers a **Start agent run** button only the asker can press (section 10) |

Request body:

| Field | Meaning |
|---|---|
| `agent` | `key` (floats to the latest active version) or `key@version` (pins the GLOBAL version) |
| `prompt` | What to do. Up to 20,000 characters |
| `repoId` | The repository (a `git_repo` connection) |
| `deliver` | `none` (default), `branch`, or `draft_pr` |
| `baseBranch` | Optional. The branch the checkout is cut from and a draft PR targets, instead of the repository's default branch. Refused (`400`) when it is not a valid branch name or is one of the platform's `<branchPrefix>/…` work branches. A re-run keeps it |
| `maxSteps`, `maxWallClockSeconds` | Optional caps. They can only **lower** the platform ceilings (section 7) |
| `model` | Optional. The worker model, a `<provider>/<model-id>` spec on `models.selectableAllowlist` (section 5) |
| `adversary` | Optional. `{ model?, rounds? }`: the adversary's model (on the allowlist) and how many reviews it makes, which can only lower the agent's default (section 5) |
| `budgetTier` | `STANDARD` (default), `LARGE`, `EPIC`, as for any run |
| `callback` | Optional. `{ endpointId }` or `{ url }` under a callback endpoint of a team the caller belongs to, plus an optional `context` echoed back; the platform POSTs a signed body there when the run waits for a human and when it ends ([run-callbacks.md](./run-callbacks.md)). A re-run does not inherit it |

The response carries `workRequestId`, the Temporal workflow id, and `effective` (the limits the run
will actually use). The run row appears once a worker picks the workflow up; find it with
`GET /api/v1/workflow-runs?workRequestId=…` or `auto-swe runs list --work-request-id=…`. An
`Idempotency-Key` header makes a retried launch answer `409 RUN_CONFLICT` instead of starting a second
run; the key is scoped to the caller as well as the repository, so one user's key can neither collide
with nor reveal another's run.

A re-run starts a **new execution attempt under the same request** (new ticket id, so a new branch
name) from the stored parameters, as the
person re-running it, and re-validates everything: the agent may have been deactivated, a ceiling
lowered, or the caller's access revoked since. The generic `POST /work-requests/:id/retry` refuses an
agent run (`USE_AGENT_RUN_RERUN`): agent delivery requires a fresh ticket and branch for each
attempt. The agent re-run endpoint accepts optional `instructions` (up to 4,000 characters), appends
them to the original task for that attempt, and leaves the original request unchanged. A re-run records the previous run as `rerunOfRunId` ([run-provenance.md](./run-provenance.md)).
A re-run keeps the original run's `budgetTier`, as stored with its request, only when the person
re-running it is the one who made that request (`RunInput.requestedById`); anyone else re-runs at
`STANDARD`, and asks for a larger tier by launching. The dashboard form offers the
tier (`Standard`, `Large`, `Epic`) under Budget; it is sent only above `STANDARD`.

A run an orchestration started can be re-run too, as a **standalone run** of the person re-running it:
it gets a request of its own, carries no orchestration id and no path scopes, is part of no
orchestration, and passes every check a fresh launch does (repository reach, the agent allowlist, the
ceilings). It notes its source as `rerunOfOrchestrationId` in its payload and as an
`agent_run.rerun_of_orchestration` event, and names the child's run as `rerunOfRunId`. A child of a
repo-less orchestration has no repository to re-run against and is not found.

A run started from Slack also re-runs under a **request of its own**: its request holds the Slack status
message and thread (`slackStatusTs`, `slackChannelId`, `slackMessageTs`), which belong to that run, so a
re-run that reused it would edit the original's status message and post its notices in the original's
thread. The re-run has no Slack binding and reports as a dashboard launch does; it names the original's
run as `rerunOfRunId`.

### Who may launch, and as whom

A user who is a member of the repository's owning team **or of a team it is shared with**, through
the same launch decision every other path takes (repository access, GitHub permission under the access
gate, the organisation's monthly cap). The run acts as its launcher: with
`github.userCredentialsEnabled` on, the launcher's own saved GitHub token stands in for the platform
credential, subject to the host allowlist, exactly as for any run they start
([user-github-credentials.md](./user-github-credentials.md)).

A member of a shared team launches against the owning team's repository, so budget and concurrency are
charged to the **owning** team, and the agent resolves at GLOBAL and ORGANIZATION scope only (section 6).

**Delivering needs push permission.** A run that delivers (`deliver: branch` or `draft_pr`) needs the
person it acts for to hold write, maintain or admin access to the repository on GitHub, because a pushed
branch runs the repository's push-triggered CI, with its secrets, on code derived from their prompt. The
question is asked live, with the identity the run acts as: the launcher's own saved token for the
repository when there is one, else their linked GitHub login asked with the platform credential. It is
asked at launch (every path: the API, the CLI and dashboard, a re-run as the person re-running it, an
orchestration's child as its launcher) and again in the worker before the clone and once more just before
the push; a PR-feedback follow-up is judged as the person the original run acted for. Read access, no
linked GitHub identity, a run with no recorded launcher, a repository on a host the platform cannot ask
(any provider other than GitHub, or a host with no platform credential) and a lookup that fails all
refuse delivery with `403 PUSH_PERMISSION_REQUIRED` at launch, or a failed run of that type in the
worker; nothing is pushed. `deliver: none` is unaffected. This check does not follow `repoAccess.mode`
and has no platform-ADMIN bypass: the one waiver is the ADMIN-only `agentRun.requirePushPermission`
setting (on by default, overridable per team and organization), and turning it off restores delivery for
anyone who may launch. A service principal holds no GitHub identity, so its delivery is decided by a
second ADMIN-only setting, `agentRun.principalsMayDeliver` (on by default, overridable per team and
organization, read at the repository's team): on, a principal delivers on what its allowlist grants it;
off, or unreadable, its delivering runs are refused with `PUSH_PERMISSION_REQUIRED` at launch and in the
worker. A person is never judged by that setting.

A team's [service principal](./service-principals.md) may launch too, with a token carrying the
`runs:agent` scope (`runs:launch` is not enough: it starts only allowlisted templates), on a
repository on its allowlist that its team owns or has shared with it. The
organisation's monthly cap applies, and so do the principal's own daily and in-flight limits. Its run
acts as no one: it uses the platform credential and is attributed to the principal
(`RunInput.requestedByServiceId`). Its `Idempotency-Key` is scoped to the principal. A re-run and the
form-support reads below are for people only.

---

## 2. How a run executes

A launch is a `WorkflowRun` of a hidden GLOBAL system template, "Agent Run". Its spec is one internal
step, `runAgentTask`, then a terminate node that surfaces the step's output. Launch parameters travel in
`RunInput.payload`; there is no per-launch template version. The `ActiveWorkflow` ledger row is written
first, because the worker derives the run's team and organisation (settings, concurrency, budget) from it.

`runAgentTask` is the authority for everything an agent run may do. The gateway checks the same things
for good error messages, but the template is reachable from other launch paths
(`/workflow-templates/:id/runs`, Slack, schedules, webhooks, bundles), so the activity re-checks:

- it runs only for the system template (a dedicated `system:` origin, null team, reserved name);
- the run's ledger row names the same repository as the request;
- the payload parses (`AgentRunPayloadSchema`), the agent is not on the non-launchable list, and the
  ticket id has the `agent-<32 hex>` form, so a run can only publish under its own branch name;
- the ceilings, the kill switch and the concurrency cap (sections 6 and 7).

The activity makes a single attempt: a retry would re-spend and could re-publish. Its Temporal timeout
(6 h) is only a backstop; the real wall-clock bound is the per-run deadline inside the activity. The
timeout is the setting's hard maximum (4 h) plus 2 h of headroom for the clones, export, scan and push
around the loop, so a run at the ceiling is not killed mid-delivery.

### The hidden template

"Agent Run" is seeded with the starter content but is not starter content. It carries the reserved
`system:agent-run` origin and is:

- absent from the template list, the Slack picker, schedules and bundle exports, and `404` on every
  template route even for an ADMIN (the gateway guards the whole `/:id` route family);
- not creatable or renameable by name (`RESERVED_TEMPLATE_NAME`, case-insensitive);
- never touched by bundle install: the installer refuses its name and any `system:` source or origin
  with no flag able to lift it, because it treats any other non-null origin as bundle-owned and would
  otherwise append versions to it.

`runAgentTask` is an *internal* step. It is registered but left out of the palette and the authoring
catalog, and `validateSpec` rejects it (`INTERNAL_STEP`) in any authored, generated or bundled spec.

---

## 3. What the agent can use

The agent runs in a container cloned from the repository's default branch, using the repository's
executor image (or the configured workspace image). Its tools are the resolved agent's own, under a rule
that is deliberately stricter than the implementer's:

| `Agent.toolKeys` | Granted workspace tools |
|---|---|
| `null` (no opinion) | `readFile`, `listDirectory` |
| a list | exactly the workspace tools it names; `[]` and `["mcp"]` grant none |

The `browser` tool is separate from workspace tools and is granted only by explicitly listing
`browser` in `toolKeys`; a null list never grants it. It exposes browser start, navigation,
interaction, snapshots, screenshots and console inspection. Screenshots are attached to the run
before the tool returns, and browser session cleanup saves video and trace evidence.

A write tool is granted only when it is **named**, so `toolKeys` is an allowlist and `[]` really means no
tools. The implementer reads `null`, `[]` and "no workspace tool listed" as every tool; applied to arbitrary library agents that would hand `bash` and `writeFile`
to every agent that has no opinion about tools (`contentWriter`, `supportResponder` and the reviewer
personas all seed with `toolKeys: null`), and an agent run can publish what the agent writes.

The tool bodies are the implementer's, so the tool-level scanners apply unchanged: every `writeFile` is
checked against the sensitive-file patterns and the pre-write content rules, and every `bash` call
against the shell-command scanner. Skills are inlined into the system prompt (no `loadSkill`), and the
persona and skill fallbacks that `buildImplementerForActivity` applies to sub-role agents do not apply.
`submitLearning` and `provisionTool` bind on the grants that name them whichever loop runs, and the
harness is handed them from the same list the Mastra loop builds (`workerToolsFor`).

**MCP tools** bind per the agent's own configuration (`'mcp'` in `toolKeys`, or `null`/`[]`, plus an
`mcpConnectionId`), exactly as on an `agent` node, and only when the repository's team owns the
connection **and the launcher can reach it**: a member of the connection's owning team or of a team it is
shared with (a service principal's team must own it or have it shared). Otherwise the agent runs without
MCP tools and the trace records `mcp.binding_refused`. When it is the launcher who cannot reach it, the
run binds no MCP tool at all (a Claude Code plugin's servers included), records an
`agent_run.mcp_dropped` event and says `mcp: 'dropped_unreachable'` on its outcome; each plugin server is
held to the same launcher check where it binds. The check is the worker's, before any container exists;
the launch response's `effective.mcp` predicts it.

When MCP binds (the agent's own connection, or a plugin profile with mapped servers), the workspace's
`open` egress policy is narrowed to `restricted`, because open egress next to an MCP connection is a
second exfiltration channel: an `agent_run.mcp_egress_restricted` event, `mcpEgress: 'restricted'` on the
outcome, and `effective.egressPolicy: 'restricted'` with `effective.mcpEgress` in the launch response,
whether the `open` came from the cascade or the launch asked for it. The ADMIN-only
`agentRun.mcpAllowOpenEgress` setting (off by default, overridable per team and organization) keeps
`open`. `restricted` and `blocked` are kept as they are. See Limitations.

**The loop.** The agent runs on the platform's Mastra loop unless the Agent version sets
`runtime: claude-code` or `runtime: pi`, or the run-pinned `workspace.agentRunRuntime` setting
selects one (`mastra` by default); the implementer's `workspace.implementerRuntime` setting does not
apply to agent runs. The setting is read with the repository's owning team, so a team can choose the
loop for its repositories' runs; it carries only the loop, and the agent itself is still resolved at
GLOBAL and ORGANIZATION scope only (section 6). A loop that cannot drive the agent's model (`claude-code`
needs an Anthropic one) fails the run before any container exists. On the Claude Code harness the agent runs as one harness turn inside its
container, granted the harness tools that stand in for exactly the workspace tools above (`null` →
`Read`, `Glob`, `Grep`; `[]` → none), behind the same worker-side tool policy as the implementer, and
with the agent's MCP connection relayed from the worker, as it would bind on the Mastra loop. On Pi
the agent runs as one turn of Pi's loop in the worker, its tools acting on the container under the
same grant (`null` → `read`, `ls`, `grep`, `find`) and policy, and with the agent's MCP connection
relayed from the worker.
The choice is pinned on the run before the clone, when the step first resolves its agent (agent
runs skip the run-start snapshot other runs take), and recorded as an `agent.runtime` trace event. See
[agents.md §3.7](./agents.md#37-runtimes-mastra-and-the-harnesses).

---

## 4. Delivery and the trust boundary

| `deliver` | Result |
|---|---|
| `none` | The agent's text and its diff. The workspace is destroyed. The diff is the agent's own view, read from its container, and is labelled `diffVerified: false` |
| `branch` | The change is published to `<branchPrefix>/agent-<id>` after the checks below |
| `draft_pr` | As `branch`, then a **draft** pull request is opened. A repository that cannot hold drafts fails the run with `DRAFT_PR_UNSUPPORTED` and keeps the pushed branch; a ready-for-review PR is never opened in its place |

The agent runs as root in its own container and can replace `git`, rewrite `.git/config`, add
`refs/replace/*`, set a textconv driver or mark every file `-diff`. So **nothing about what may be
published is decided in that container, and the push credential never enters it.** After the agent
finishes, a delivering run:

1. creates a **fresh** container from the same image, cloned at the exact base SHA the agent started
   from, in which no agent code ever ran;
2. freezes the agent's container (so one snapshot is taken, not a tree still being written), has the
   Docker daemon copy its working tree (never `.git`) into the fresh one, measured against a size cap on
   the host, and replaces that checkout's tree with it;
3. commits the tree there as one engine-authored commit on the base (so a secret the agent committed and
   then deleted never reaches the remote), with hooks off;
4. reads the change back there with `--text --no-textconv --no-ext-diff` and `GIT_NO_REPLACE_OBJECTS=1`;
5. runs the deterministic policy, then the gate, on **that** commit (section 4.1);
6. asks GitHub once more whether the person the run acts for may push (section 1,
   `PUSH_PERMISSION_REQUIRED`), so access revoked while the run worked is not used;
7. pushes that exact SHA (`<sha>:refs/heads/<branch>`) from that container. The push function accepts only
   a branded `GatedCommit` minted by the gate and tied to the container that holds it, so a push with no
   passing gate does not type-check.

Whatever the agent does to its own container, the worst it can change is which bytes are copied, and
exactly the bytes copied are what is scanned and pushed. If the agent changed nothing, nothing is pushed
(`gate: no_changes`).

### 4.1 The push policy and the gate

Run in this order, all failing closed and all non-retryable:

1. **Deterministic policy, no model** (`AGENT_RUN_PUSH_POLICY`). Refuses any changed path matching a
   `SENSITIVE_FILE` pattern (deletions included), symlinks, gitlinks and submodules, binary files
   (detected by a NUL byte in the content, which `.gitattributes` cannot argue with, so UTF-16 text counts as binary here), files over 1 MB,
   more than 500 changed files, paths it cannot classify, and anything under `.github/workflows` or
   `.github/actions` unless `workspace.agentRunAllowWorkflowChanges` allows it. This keeps an agent from
   adding or editing a workflow; it does not stop a pushed branch running the repository's existing
   push-triggered workflows (see Limitations).
2. **Path scopes** (`AGENT_RUN_PATH_OUT_OF_SCOPE`), for a run an orchestration started. Every changed
   path must lie inside the run's assigned path scopes. Both sides of a rename are checked, and deletions
   count. A run an orchestration started with no scopes fails the same way; a run that no orchestration
   started and has no scopes is unaffected.
3. **Size bound** (`AGENT_RUN_DIFF_TOO_LARGE`). A diff over `agentRun.maxReviewedDiffChars` (default
   900,000 characters, 300,000 to 3,000,000, ADMIN-only, set per team or organization) is refused
   rather than truncated: a truncated scan would be a bypass. The error names the limit.
4. **Static code scan.** Advisory, as everywhere: findings are recorded and put in the PR body. It
   reads the whole diff, as the NUL-byte check before it does.
5. **The security gate** (`securityReview`). A diff of at most 300,000 characters is read in one model
   call. A larger one is read in parts: the [code review](./code-review.md) splitter cuts it into parts of
   at most 300,000 characters (by file, then by hunk), each part gets its own call, at most two at once,
   told it sees part *i* of *N* and given the fenced list of every changed file, and the part's diff
   follows unfenced, as a whole diff does. One more call, the **cross-part pass**, then reads every
   changed file, a diffstat and every part's files and findings (fenced, not the diff), and is asked
   only for issues that span parts: a check removed in one part that another relies on, input made safe
   in one part and used unsafely in another, a secret split across files. The gate fails closed as a
   whole: any call that errors, the cross-part pass's included, is `SECURITY_GATE_UNAVAILABLE` (a spend
   refusal such as `BUDGET_EXCEEDED` keeps its type, and the budget is checked before every call); any
   part or the cross-part pass that does not pass (a CRITICAL finding) is `SECURITY_GATE_FAILURE`, with
   the same message text the implementer's gate uses so alerts keyed on it still match. No later part is
   started once one has errored, and the cross-part pass runs only when every part passed.

A gate that read the diff in parts says so: an `agent_run.security_gate` event on the run (`parts`,
`crossPass`, the diff's size and the limit; a `security_gate.split` event is recorded when the split is
made), `gateParts` on the run's outcome, a "passed the security gate in *N* parts (+ a cross-part
pass)" badge on the outcome card, and a line in the draft pull request body. The implementation and fix
paths that share the gate (agents.md) still read every diff in one call.

On any failure nothing is pushed and no PR is opened; both containers are destroyed; the run is FAILED
with the message on the step row.

A run that stops at its step or time cap is still checked and, when delivery was asked for, published:
a timeout never skips the gate.

---

## 5. Worker and adversary models

An agent run uses one **worker** model, the agent's own, to do the task. A run may also have an
**adversary**: a second model that reviews the worker's output and sends findings back for another
pass. A cheap worker model with a strong adversary is the typical pairing. The adversary never blocks
delivery (see "What delivery does with the verdict" below).

### The pairing

An Agent version carries the default pairing:

| Field | Meaning |
|---|---|
| `adversaryKey` | The agent that reviews the worker's output. Any launchable agent key (section 6), the agent's own key included; null means no adversary |
| `adversaryRounds` | The number of adversary reviews, 1 to 5. Null with a key means 2. Rounds without a key are refused |
| `adversaryRunTests` | Before each review, run the repository's test command on a review copy of the change and give the result to the adversary (see "Grounding the review"). Off by default |
| `adversaryTools` | Give the adversary read-only `readFile`, `listDirectory` and `grep` over a review copy of the change. Off by default |
| `adversaryVerify` | Have one more adversary call confirm each new `CRITICAL` or `HIGH` finding; an unconfirmed one is downgraded to `MEDIUM`. Off by default |
| `adversaryVerifierKey` | The agent that makes the verifier call, on its own model. Needs `adversaryVerify` and an `adversaryKey`; null means the adversary verifies its own findings |

All six are set in the agent library by a platform administrator, the three switches and the verifier
next to the pairing. On a team's agent library routes too, a change to any of them takes `platform.agents.runtime.set`, the same floor as the runtime; a team write
that leaves them out or restates them keeps them. They are versioned like the rest of the agent, so an
edit cuts a new version and a restore carries them. They are **not inherited** along
`inheritsModelFrom`: a persona has no adversary unless its own row names one. A write is refused with
`400` when the key is malformed (`ADVERSARY_KEY_INVALID`), is not launchable
(`ADVERSARY_NOT_LAUNCHABLE`) or names no active agent reachable from the version's scope
(`ADVERSARY_NOT_FOUND`), when the rounds are outside 1 to 5 (`ADVERSARY_ROUNDS_INVALID`), or when rounds
are given without a key (`ADVERSARY_ROUNDS_WITHOUT_KEY`), or when a grounding switch is on without a key
(`ADVERSARY_GROUNDING_WITHOUT_KEY`), or when a verifier key is given without an adversary key
(`ADVERSARY_VERIFIER_WITHOUT_KEY`) or without `adversaryVerify` (`ADVERSARY_VERIFIER_WITHOUT_VERIFY`); a
verifier key is checked for grammar, launchability and reach as the adversary key is. A bundle carries the pairing of the agents it exports (the switches
only when on, in schema 4), and its install applies the same rules ([bundles.md](./bundles.md#adversary-pairing)).

The seeded persona `adversarialReviewer` (inherits its model from `reviewer`, no tools) is the default
adversary. Its prompt critiques a task, the worker's final text and its diff, and returns a structured
verdict. A pairing may name any other launchable agent instead. `GET /api/v1/agent-runs/agents`
returns each agent's `adversary` (`{ key, rounds }` or null; never a prompt).

### Model family

An adversary that shares the worker's model family tends to share its blind spots, so a
cross-family pairing (a Claude worker with a GPT or Gemini adversary, say) gives the more
independent review. The platform says so and never refuses on it.

A model's family comes from the model catalog's optional `family` column (`claude`, `gpt`, `gemini`
for the built-in rows), else from its spec: the provider for `anthropic`, `openai` and `google`; the
vendor segment of a routed spec such as `openrouter/anthropic/claude-opus-4-6` (an unlisted vendor, as in `openrouter/x-ai/grok-4`, is its own family), or of a dotted id such as `bedrock/anthropic.claude-sonnet`; a known model-name
prefix (`claude`, `gpt`, `gemini`, `llama`, `mistral`, `deepseek`, `qwen`); finally the provider
name. Where each side's model is not set on its own agent, it is the model that agent inherits.

The note appears in four places:

- **Agent library save.** A create, edit or restore of a version with an `adversaryKey` answers
  `pairingWarnings` (beside `catalogWarnings`) when the version's model and the adversary agent's
  default model are of one family. The agent is saved either way.
- **Launch form.** The form says so when the models each side would run, the agent's defaults or the
  ones picked, share a family. `GET /api/v1/agent-runs/agents` returns the default models of a pairing
  (`adversary.workerModel` and `adversary.model`) for it; the form judges on the names alone.
- **Launch response.** `effective.adversary` carries `sameFamily: true` and a `warning` sentence
  when the launch's resolved models share a family, judged with the catalog's families.
- **Outcome.** `adversary.sameFamily` is `true` on the outcome, and the outcome card and the PR's
  adversarial-review section carry a note. It is absent when the families differ.

A verifier agent (`adversaryVerifierKey`) is judged against the worker the same way: a library save
answers a `pairingWarnings` entry for it, and the outcome's `adversary.verifier.sameFamily`, the outcome
card and the pull request section say so. The launch form and the launch response judge the adversary
only.

### Launch fields

| Field | Meaning |
|---|---|
| `model` | Optional. A `<provider>/<model-id>` spec that replaces the agent's own model for the worker. Must be on the allowlist |
| `adversary` | Optional. `{ model?, rounds? }`. `model` is the adversary's model and must be on the allowlist; `rounds` is 1 to 5 |

The allowlist is the setting `models.selectableAllowlist` (ADMIN-only, overridable at team and
organization scope, default empty), read with the repository's owning team like
`workspace.agentRunRuntime`. It is empty by default, so no launch may choose a model until an
administrator lists some. `GET /api/v1/agent-runs/limits?repoId=…` returns the list resolved for that
repository as `selectableModels`. The CLI flags are `--model`, `--adversary-model` and
`--adversary-rounds` ([CLI README](../packages/cli/README.md)).

The rules:

- With no `adversary` field the run uses the agent version's pairing, or has no adversary when the
  version has none.
- `adversary.rounds` can only **lower** the pairing's rounds (or the default of 2 when the launch adds
  an adversary to an agent with no pairing).
- A launch cannot switch an adversary off: the pairing is administrator governance.
- `adversary.model` on an agent with no pairing adds `adversarialReviewer` on that model. An
  `adversary` with only `rounds` on such an agent is refused.
- The loop that drives the run must be able to drive the worker's model: `claude-code` needs an
  Anthropic model.
- A listed model still needs a usable credential and, under a USD cap, a catalog price
  (`MODEL_UNPRICED`, see Limitations). Both models are checked before any container exists.

Refusals, answered `400` by the gateway and raised again, non-retryable, by the worker (the allowlist
can change between launch and start):

| Code | Cause |
|---|---|
| `MODEL_NOT_ALLOWED` | `model` or `adversary.model` is not on the allowlist for the repository's team |
| `MODEL_RUNTIME_UNSUPPORTED` | The loop is `claude-code` and the worker model is not Anthropic |
| `ADVERSARY_NOT_LAUNCHABLE` | The pairing's key is not an active launchable agent at GLOBAL or ORGANIZATION scope, or the launch names an adversary for an agent with no pairing and gives no model |
| `ROUNDS_EXCEED_DEFAULT` | `adversary.rounds` is above the pairing's rounds |

A re-run keeps the stored `model` and `adversary` and re-validates them against the allowlist and the
agent as they are now. An orchestration's child runs take the agent's own pairing and model: the
child launch seam does not accept the fields. A launch through MCP (`start_agent_run`) takes the same
`model` and `adversary {model?, rounds?}` and passes them to this launch route unchanged, so the same
allowlist, rounds and runtime checks apply; the tool result's `effective` echoes the `model` and
`adversary` that took effect. `get_agent_run_limits` lists the `selectableModels` and `list_agents`
gives each agent's pairing.

### Follow-ups

A stored review fix and a pull-request feedback follow-up (section 12) run the adversary loop too. Each
re-plans it from the original launch: the stored `model` and `adversary` request plus the Agent row
the original run resolved, with the same rounds. Every run records, the first time it resolves each
agent key, the row it resolved to — id, scope and version — in `WorkflowRun.agentResolutions`, and
beside it every row the key's model chain walked (`inheritsModelFrom`): the parent a persona inherits
its model, runtime and reasoning level from. The first record of a key in a run is kept, and later
resolutions never overwrite it. The column holds one record per Temporal execution
(`{ executions: { <temporalRunId>: { <agentKey>: row } }, order: [...] }`), the last eight executions
of the run: a later execution that reuses the workflow id records its own and the oldest beyond eight
is dropped. A record written in the earlier single-map form (`{ __execution, <agentKey>: row }`) still
reads, as the one execution it names, and is rewritten in the keyed form on the next write.

A follow-up knows which execution it continues. An agent run names its execution's Temporal run id in
its result (`executionRunId`, kept in the step's outputs) and on the pull request row it opens
(`PullRequest.temporalRunId`). A stored fix reads the first, a feedback follow-up the second, and the
original run's record of that execution is used (`resolutionsForExecution`), whichever later
executions recorded theirs. An execution with no record (evicted past the eighth, or one that
recorded nothing), or a record of the old form that names none, is not used: each side resolves
through the version pins below, and the fallback is recorded with `reason: 'execution_mismatch'`. A
result or pull request from before the id was recorded uses the most recent record.

A follow-up resolves every recorded row by id — the worker's, the adversary's, the verifier's and the parents their
models are inherited from — so an ORGANIZATION override the original run used, an adversary agent
created after it started, or the parent row a persona took its model from then, is reproduced, and a
pairing or default rounds changed after the original run do not change the follow-up. A recorded row
is used only while it is active and at a scope the follow-up reaches (GLOBAL, or the follow-up's own
organization), so a row of another organization never resolves; the rows named by id are part of the
resolution's cache key. A key the original run did not record (a run from before the record existed)
resolves the version it pinned instead: its `key@version` ref, else its run-start pin in
`WorkflowRun.agentVersions`. An adversary that is the worker's own key keeps the worker's version.
When the recorded row or pinned version no longer resolves (deleted, deactivated, or out of scope),
that side runs what resolves now; a recorded parent that no longer resolves leaves its child's model to
the parent that resolves now. Each fallback is logged, recorded as an `agent_run.version_fallback`
activity event and in the outcome's `versionFallbacks` (with its `side`, `worker`, `adversary` or `verifier`, the recorded and resolved
version numbers, `inheritedBy` for a parent, and `reason` for an execution mismatch), and named in the
**Adversarial review** section and on the outcome card.

The follow-up also runs on the loop and plugin versions its original execution ran with. The original
run's runtimes (`WorkflowRun.agentRuntimes`, which its first execution snapshots) and harness profile
versions (`WorkflowRun.harnessProfileVersions`, used only when the pin map's owner is that execution)
reach the follow-up's resolution ahead of its own run's pins; an agent the original run pinned as having
no runtime of its own takes the `workspace.agentRunRuntime` value the original run pinned. Only the
plugin version is carried, never the original run's verified bindings, so a plugin bound on a team's
agent version is checked against the team's enablement as at any run, and a plugin that is no longer
approved, or whose pinned version is gone, resolves as at any run. None of this applies when the worker's
own row fell back, since the loop and plugins belonged to that row. Each pin map or plugin not
reproduced is logged and recorded as an `agent_run.pin_fallback` activity event, with `pins`
(`agentRuntimes` or `harnessProfileVersions`), a `reason` (`execution_mismatch`, `profile_unavailable`
or `version_fallback`) and, for one plugin, its `profile`.

Both models are re-checked against
`models.selectableAllowlist` for the repository's team as it is now, and a follow-up is not refused for
an override that is no longer allowed: that side (worker or adversary) falls back to the agent's own
default model. An original launch that added `adversarialReviewer` by naming its model keeps that
adversary on its default model. Each fallback is logged, recorded as an `agent_run.model_fallback`
activity event, listed in the outcome's `modelFallbacks`, and named in the **Adversarial review**
section of the pull request body or reply and on the outcome card. A plain re-run is still refused
with `MODEL_NOT_ALLOWED`.

A stored fix's verdict is part of its outcome like any `deliver: none` run's. A feedback follow-up's
verdict goes into the summary comment the round already posts on the pull request, and stays there
when a CI update re-renders that comment.

### The loop

The rounds run inside the one `runAgentTask` activity, in the agent's container, so the work is kept
between rounds and the step and wall-clock caps (section 7) cover all of them together, as they cover a
paused and resumed run.

1. The worker works on the prompt.
2. The adversary reads the task, the worker's final text and its diff, each fenced as untrusted data,
   and returns one structured verdict through a single model call (with no tools unless
   `adversaryTools` is on): `approved`, a `summary`, `rulings` on the findings it carried (below), and
   up to 30 findings (`CRITICAL`, `HIGH`, `MEDIUM`, `LOW`, each with a title, detail and optional path
   and line). Each finding gets a stable id, `f<round>-<n>`. A diff over 300,000 characters, up to `agentRun.maxReviewedDiffChars`, is split
   with the [code review](./code-review.md) splitter (by file, then by hunk) into parts of at most
   300,000 characters, and each part gets its own call, at most two at once. Each call is told it sees
   part *i* of *N* and is given the fenced list of every changed file. One more call by the same
   adversary, the **cross-part pass**, then reads the task, the worker's text, every changed file, a
   diffstat and every part's summary and findings (all fenced, not the diff), and reports only problems
   that span parts. The verdicts merge into one: approved only when every part's verdict and the
   cross-part pass's are, and then by the rule below. Each verdict first keeps its most severe findings
   up to an even share of 30 (at least 3), so one noisy part cannot crowd out the others; the findings
   then combine with duplicates dropped and the 30 most severe kept. Neither cap drops a CRITICAL or
   HIGH finding (up to 100 in all); `truncatedFindings` counts what was left out, and
   `truncatedBlockingFindings` how many of those were CRITICAL or HIGH (only past that ceiling). Summaries join under
   their part numbers, the cross-part pass's last.
3. **Approval is decided in code**: a review approves when no `CRITICAL` or `HIGH` finding is left
   after the rulings and the verifier. The model's `approved` is recorded as a label (`modelApproved`
   per round) and does not decide.
4. If `CRITICAL` or `HIGH` findings remain and reviews remain, the worker takes a **revision turn** in
   the same container: the original task plus those findings only, each with its id, fenced as data
   and screened for prompt injection as a stored review fix is. Findings the screen refuses are left
   out. `MEDIUM` and `LOW` findings never start a revision; they go to the pull request and the outcome.
5. After approval, or after the last allowed review, the best-reviewed round's tree is delivered.

`adversaryRounds` is the number of reviews. With 2 the sequence is work, review, revise, review,
deliver. A run that pauses for a person's answer keeps its round and the findings it answers, and
resumes in that round.

### Rulings

Review *k* is given the blocking findings of review *k − 1*, fenced, each with its id, and must rule on
each in `rulings`: `fixed`, `not_fixed`, or `withdrawn` with a `reason`. A missing ruling, or a
withdrawal without a reason, counts as `not_fixed`. A finding ruled `fixed` or withdrawn with a reason
is dropped; any other stays in the review's findings, marked not new (`isNew: false`), and is sent to
the worker again. New findings carry `isNew: true`. When a diff is reviewed in parts, a carried finding
is ruled on by the part that holds its file, and one with no path or a file in no part by the
cross-part pass; when parts disagree, `not_fixed` wins over `withdrawn`, which wins over `fixed`. The
delivered round's rulings are in the outcome (`rulings`, reasons redacted), and a withdrawal and its reason are shown on the
outcome card and in the pull request section.

### Grounding the review

Three switches on the worker's Agent version ground the adversary in more than the diff. Each runs
only while the activity has time left for it beyond a reserve kept for the reviews, the delivery gate
and the push (20 minutes before the activity's start-to-close timeout); otherwise the step is skipped
and the round says so (`skipped`, for example `tests: time`). No workflow timeout is extended.

- **Review copies.** The round's tree is read from the agent's container as a binary patch against the
  base commit, staged in a temporary index under neutral git configuration (fixed diff prefixes, no
  colour, renames or external diff, so the checkout's own config and index cannot reshape it; untracked
  files ignored by the tree's `.gitignore` or the repository's excludes are left out, as delivery leaves
  them out), and applied with hardened git to a fresh checkout of the base commit with egress `blocked`,
  on the repository's executor image. Nothing else is read from the agent's container. A review copy is
  an ordinary workspace, never `trusted` (that marks the delivery workspace alone, which runs no
  repository code): the test copy runs the change's code, so it keeps the deployment's sandbox runtime.
  It runs untrusted code over test files and configuration taken from the base commit. A copy is
  created only when a switch needs it, and destroyed in the activity's `finally`.
- **`adversaryRunTests`.** Before each review a fresh copy is created and the repository's setup runs
  on it at the base commit (or what an earlier round's setup wrote is extracted into it, below), as a code review's test copy is set up (`Connection.setup`, else the base's
  `.auto-swe/setup.yml`, under `workspace.setupEgressPolicy`; then egress is locked to `blocked`). Only
  then is the round's change applied and committed, the test files restored to the base commit's, a
  changed manifest or lockfile installed offline (below), every process left running stopped, and the
  repository's test command run, resolved as the delivery gate resolves it, from trusted configuration
  only (the connection's gate commands, then the base commit's
  `.auto-swe/gates.yml`, then the detected stack, the built-in Yarn command last: the gate's
  `runTests`). Setup counts against the time left: a test run starts only with at least 5 minutes
  left, and the command only with at least a minute left after setup (else `skipped`, `time`). The
  command is bounded by the time left (at most 10 minutes), and the copy is destroyed as soon as it
  returns. The output is redacted, cut to its first and last 10,000
  characters, screened for prompt injection like a CI log (a match withholds it; the status still
  counts) and given to the adversary fenced as `untrusted_test_output`. A failing run adds a `HIGH`
  finding (`f<round>-t`, category `tests`) that only a withdrawal with a reason removes, so a failure
  the change did not cause can be argued away with a stated reason; the next round's own test run
  replaces it (a round with no run, `no_command` or `skipped`, settles nothing, and the carried finding
  waits for a ruling). The next revision prompt carries a failed run's output, fenced and cut to its
  first and last lines, beside its finding. A repository with no test command (a detected stack with
  none) gets a note (`no_command`) and no finding.

  **Setup runs once per run, not once per round.** When a later review may follow, the test copy that
  sets up first archives, before the change is applied, every file that setup wrote or changed (found
  by change time against a marker touched before setup, inside the checkout with `.git` left out and
  in the container user's home). Credential files are never archived: `.npmrc`, `.yarnrc`,
  `.yarnrc.yml`, `.pypirc`, `.netrc`, `.git-credentials` and `.pgpass` anywhere, and `.ssh`, `.aws`,
  `.azure`, `.kube`, `.docker`, `.pip`, `.config/gh`, `.config/gcloud`, `.config/pip`,
  `.config/git/credentials`, `.config/pypoetry/auth.toml`, the Maven `settings.xml` files and
  `.gradle/gradle.properties` under the home directory; a later round runs with egress `blocked` and has
  no use for them. The tar leaves the container through the backend's existing copy-out path (the
  Docker archive endpoint, a tar stream from the pod under Kubernetes) and is kept on the worker as that
  copy wrote it, never unpacked there, until the activity ends; it goes back into each later round's copy
  through the same backend's tar copy-in, which under Kubernetes checks the tar before unpacking it.
  Each later round creates a fresh copy with egress `blocked` and no setup, extracts the archive into
  it, and goes on as above. A reused copy's test output is redacted with the secrets setup was given as
  well as its own, which the workspace that ran setup keeps in memory for the rest of the activity.

  The archive is capped at 1 GiB (`SETUP_ARCHIVE_MAX_BYTES`), a bound on what the worker holds on disk
  and copies into every round. Each archiving step is bounded by 15 minutes and the time left, and no
  archive is made with less than seven minutes left. An archive over the cap, one that cannot be made
  or extracted, or one skipped for time leaves every later round to set up its own copy. A round's
  `tests.setup` reads `reused` or `per_round`, and `setupNote` names why reuse stopped
  (`archive_too_large`, `archive_unavailable`, `archive_distrusted`, `archive_time`). A run that fails on
  an extracted copy is run again on a copy set up afresh when time allows. When that one passes, the
  archive is dropped for the rest of the run (`archive_distrusted`) and the fresh result counts. When it
  fails too, the archive is trusted, and a later failure on it is not run twice. The archive is recorded
  as an `agent_run.adversary_setup_archive` event (its size, or why there is none). A worker removes
  archive directories over 12 hours old from its temp directory when it starts, which covers one left
  by a worker that stopped mid-activity.

  **A changed manifest or lockfile is installed offline.** When the change touches a dependency
  manifest or lockfile, its dependencies are installed after the test files are restored, with egress
  already `blocked` and lifecycle scripts off, from what setup cached:
  - Yarn 4 with the network disabled and `--mode=skip-build`.
  - classic Yarn and npm with `--offline --ignore-scripts`, and pnpm with `--ignore-pnpmfile` as well.
  - `uv sync --offline --frozen --no-build --no-install-workspace`, which leaves the project itself as
    setup installed it.
  - `pip` only from a `wheelhouse` directory (else `skipped`, `no_wheel_cache`).
  - Go with `GOPROXY=off`.
  - Maven offline, only when its dependency plugin is cached (else `skipped`, `plugin_not_cached`).
  - Gradle offline through the wrapper, skipped (`tool_changed`) when the change touches `gradlew` or
    `gradle/wrapper/`.

  Lifecycle scripts off keeps package scripts from running, not the change's code: a Gradle or Maven
  build, a Yarn `yarnPath` or plugin, or a pip requirement naming a local path is the change's code,
  and runs here as the test command does. That is why the install runs after the restore, and why every
  process left running is stopped before the test command starts. The install is bounded by 5 minutes
  and the time left. Its result is the round's `tests.deps`:
  - `installed`.
  - `deps_missing`, only when the manager reports a package its offline cache lacks (npm
    `ENOTCACHED`, Yarn `YN0081` or its offline-mode errors, `ERR_PNPM_NO_OFFLINE_*`, Go's disabled
    module lookup, Maven's and Gradle's offline-mode resolution errors, uv's cache miss, pip's missing
    distribution).
  - `install_failed`, any other failure, a timeout included (`reason`).
  - `skipped`, with a reason (`unknown_stack`, `unknown_package_manager`, `no_offline_install`,
    `no_wheel_cache`, `plugin_not_cached`, `tool_changed`, `time`).

  A test failure in a `deps_missing` round is a `MEDIUM` finding, not `HIGH`, with a note saying the
  dependencies could not be installed, and the adversary is told so beside the output. A failure after
  `install_failed` stays `HIGH`. Either way a failing run counts against the round when the delivered
  round is chosen.
- **`adversaryTools`.** Every review call, the cross-part pass and the verifier get `readFile`,
  `listDirectory` and `grep` over another review copy, not set up and one in which no code is ever
  run (it is reset and re-patched each round). Nothing writes, runs a command of the repository or reaches the network.
  Every path is resolved inside the container and refused when it, or a symbolic link on the way,
  leaves the checkout or names `.git`; the search does not follow links. Output is capped at
  `workspace.maxToolOutputChars`. A call may take up to `agentRun.adversaryMaxSteps` model steps
  (default 15, 1 to 50, overridable per team and organization), each priced and debited as it lands.
- **`adversaryVerify`.** One more call reads the task, the text, the diff and each new `CRITICAL` or
  `HIGH` finding, and confirms or refutes each. An unconfirmed finding is downgraded to `MEDIUM` with a
  platform note and `verified: false`; a confirmed one gets `verified: true`. A finding the verifier's
  answer leaves out keeps its severity and stays unverified (no `verified`, and null in measurement).
  A verifier that fails keeps every finding as reported. The call is the adversary's unless the
  pairing names a verifier agent (`adversaryVerifierKey`): then that agent makes it, with its own
  prompt and model, resolved, recorded and reproduced in follow-ups as the adversary is. A verifier key
  that is the adversary's own is the adversary, resolved once, on the adversary's model. The outcome's
  `adversary.verifier` names its key, version and model, and `ran` says whether any round made the
  call (none is made without a new blocking finding); the pull request section says the findings were
  verified by it only when one was.

### The delivered round

With more than one review allowed, each reviewed round's tree is kept as a patch (and stored as an
`agent_run.adversary_round` artifact of the run, best effort). Every round is scored, by fewer
`CRITICAL` findings, then fewer `HIGH`, then tests not failing, then fewer `MEDIUM`; a tie goes to the
later round. A round whose tree could not be kept (over 20 MB as a patch, or unreadable) is scored too:
when it is the best, the tree in the agent's container is delivered as it is, never an earlier round
that scored worse.

When an earlier round with a kept tree scored better than the last, the last tree is read first, to
fall back on, and the earlier tree is restored into the agent's container and read back by digest
before delivery imports and gates it exactly as it would the last. The outcome's findings, rulings,
summary, text and status are then that round's, `deliveredRound` names it, and the pull request section
and outcome card say which round was delivered. When the last tree cannot be read, nothing is restored
and the last tree is delivered (`deliveryFallback: tree_unavailable`); when the restore fails, the last
tree is put back and delivered (`deliveryFallback: restore_failed`); both are labelled. Only when the
last tree cannot be put back either does the run fail with `AGENT_RUN_ROUND_RESTORE_FAILED`, rather than
deliver a tree no review saw. When the worker stopped mid-revision (a cap), the tree as it is is
delivered, as before.

### Status

The outcome's `adversary` field (`agentKey`, `modelSpec`, `workerModelSpec`, `roundsRun`,
`roundsAllowed`, `status`, `reason`, `summary`, bounded `findings`, and when they apply `chunks`, the
parts the last review's diff was split into, `truncatedFindings`, `modelFallbacks`,
`versionFallbacks`, `rulings`, `rounds` (per round: the model's label, counts by severity, the blocking
count, the test result with command and duration, how its copy was set up and its offline install, tool steps, what the verifier confirmed and
downgraded, and what was skipped), `deliveredRound`, `deliveryFallback`, `grounding`, the switches
in force, and `verifier`, the verifier agent when one is named) carries
one of these statuses:

| Status | Meaning |
|---|---|
| `approved` | A review approved the change |
| `not_approved` | The allowed reviews ran and the last did not approve; its findings are unresolved |
| `incomplete` | The loop stopped after at least one review, or while the worker was at a cap, with `reason` set |
| `skipped` | No review was made, with `reason` set |

Reasons: `diff_too_large` (the diff is over `agentRun.maxReviewedDiffChars`, or its read from the
agent's container was cut short, so it is not shown to the adversary), `diff_unreadable` (git could not
produce the diff), `no_output` (the worker produced neither text nor a change), `max_steps` and
`wall_clock` (the shared caps ran out), and `adversary_error` (the review call, the call for any one
part of a split diff, or the cross-part pass failed). The diff is read with an end marker only that
read knows, so a backend that stops capturing at its output cap and still reports success yields
`diff_too_large`, never a shorter diff judged as the whole change. A failed review call degrades the run to `skipped` or `incomplete`
with `adversary_error` and delivers the worker's change anyway; a refusal such as `BUDGET_EXCEEDED` still stops the run as anywhere else.

### What delivery does with the verdict

Delivery is unchanged. A run that is not approved still delivers through the same push policy and
security gate (section 4), which run after the adversary and are not influenced by it. The verdict only
shapes the draft pull request body, which gains an **Adversarial review** section (approved, or not
approved with the bounded findings, mentions defused), and the run's outcome card. A review made in
parts says so in the section's headline ("Reviewed in *N* parts (+ a cross-part pass): no single review
call saw the whole diff") and on the outcome card.

The adversary reads the agent's own unverified diff from its container. That is acceptable because it
judges quality, not trust: delivery still re-reads the change in a fresh trusted container and gates
that commit.

### Tracing and cost

Each review call is one `agent_run.adversary` activity event on the run (round, counts by severity,
whether the model and the code approved, tokens, cost, and for a split diff the part and the number of
parts, or `crossPass` for the cross-part pass); a failed review records the same event with the error.
The parts of a split diff and its cross-part pass are each priced, and a call made before another
failed is still charged.
A review is priced at the adversary's own model and debited to the run's ledger, and the worker is
priced at its own, so both models are charged to the run's tier budget and the organization's usage.
The budget is re-checked before every review.
With grounding on, a round also records `agent_run.adversary_tests` (the test result),
`agent_run.adversary_verify` (the verifier's counts, or its error) and `agent_run.adversary_round` (the
round's record, rulings and patch size), and delivery of an earlier round records
`agent_run.adversary_delivered_round`. Tool calls are traced like any agent's.

### Measuring a pairing

Every finding an adversary reports is recorded as an `AdversaryFinding` row (`adversary_findings`),
once per review round, so a deployment can tell whether a pairing finds problems worth fixing. A
row carries the run and its Temporal execution, the round, a stable id (`f<round>-<n>`), severity,
path, line when the adversary named one, title and category, whether it was new that round, the
worker agent's key and version, and the adversary and worker `<provider>/<model-id>` specs. Rows
gain marks as the run goes on:

| Mark | Set when |
|---|---|
| `ruling`, `rulingReason` | A later round's verdict ruled on the finding: `fixed`, `not_fixed` or `withdrawn` |
| `verified` | A verifier confirmed (`true`) or refuted (`false`) a blocking finding; null when none ran, it failed, or its answer left the finding out |
| `delivered` | The finding belongs to the round whose tree the run delivered, or was carried into that round still open |
| `humanActedOn` | A person raised the same path in a pull-request review thread that a feedback follow-up of the run's pull request answered, on a line within five lines of the finding's (both name a line) |
| `humanActedOnFile` | File only: the same path was raised in such a thread, but the finding or the thread names no line, so only the file matches. Weaker, and disjoint from `humanActedOn`: a later line match sets `humanActedOn` and clears this mark, so a finding counts in one rate at most |

Recording is best effort: it runs inside the activity, resolves the run from the activity context,
is idempotent per `(run, execution, finding id)`, truncates and credential-masks the text it stores,
and a failure is logged and never fails or changes the run. The rows are removed with their run.

The workflow-run rollup sweep aggregates them into `adversary_finding_daily_rollups` (per day the run
started, adversary model, worker model, agent and the run's attribution) in the same transaction as the
other report rollups, and the quality report (`GET /api/v1/reports/quality`, the **Quality** tab of the
reports page, and its CSV export) gains an `adversary` section with, per agent and model pair: findings,
the resolution rate (fixed over ruled), the withdrawn rate (withdrawn over ruled), the unconfirmed rate
(`verified = false` over verified findings) and the human-acted-on rate (over findings), reported twice:
`humanActedOnRate` (within five lines) and `humanActedOnFileRate` (file only; disjoint from the first). Days inside the
recompute window are read live from the rows; older days come from the rollups, under the same visibility
predicate as the other quality figures ([reporting](./reporting.md#quality)). A finding's later ruling,
`delivered` or human mark moves its `updated_at`, and the sweep rebuilds the start day of any run whose
finding changed since the previous sweep, so a late mark reaches a day outside the recompute window too.

---

## 6. Which agent, at which scope

An agent run resolves its agent at GLOBAL and the repository's ORGANIZATION scope only. TEAM-, CHANNEL-
and WORKFLOW_TEMPLATE-scope overrides do not apply, so a shared-team member never reaches the owning
team's own agents (and the MCP connections they bind). `key@version` pins the GLOBAL lineage, and is
refused (`AGENT_PIN_SHADOWED`) when the repository's organization has an active override of that key,
because the worker resolves the organization row first and the pin would silently not apply. Launch
without `@version` to run the override. The
launch-time agent-version snapshot applies as for any run.

The one thing a team does scope is the loop that drives the run: `workspace.agentRunRuntime` is read with the
repository's owning team (never the launcher's team) and the run's pinned settings. It carries only an enum, so
reading it at that scope exposes none of the owning team's agent prompts, skills or MCP connections.

A code list, `NON_LAUNCHABLE_AGENT_KEYS` (`securityReview`, `evalJudge`, `commitToMemory`,
`validateContext`, `lessonConsolidator`, `workflowAuthor`, `workflowExplainer`,
`repoDependencyInferrer`, `channelAssistant`, `appAssistant`, `ciTriager`), names agents that back a platform mechanism with its own
contract and cannot be launched. It is checked at the gateway and again in the worker.

---

## 7. Bounds

| Setting (`/admin/platform-settings`) | Default | Meaning |
|---|---|---|
| `workspace.agentRunMaxSteps` | 50 (max 500) | Ceiling on model steps in one run |
| `workspace.agentRunMaxWallClockSeconds` | 1800 (60 to 14,400) | Ceiling on time in the agent loop |
| `workspace.agentRunMaxConcurrentGlobal` | 4 | Runs in flight across the platform; `0` disables agent runs |
| `workspace.agentRunMaxConcurrentPerTeam` | 2 | Runs in flight for the repository's owning team; `0` disables for the team |
| `workspace.agentRunAllowWorkflowChanges` | off | Whether a delivering run may change `.github/workflows` or `.github/actions` |
| `agentRun.maxReviewedDiffChars` | 900,000 (300,000 to 3,000,000) | Largest diff the adversary reviews and the delivery gate reads, in parts above 300,000 characters |

The step and wall-clock ceilings also bound the `agent` nodes of [planned runs](./run-plans.md#agent-node-ceilings),
which are held to the same values resolved at the run's team and organization.

All are ADMIN-only and not run-pinned. A launch's caps can only **lower** the step and wall-clock
ceilings: the gateway rejects a larger value (`CAP_EXCEEDS_CEILING`) and the worker clamps again,
because a ceiling can drop between launch and start. The step and time ceilings cascade to team and
organization; the template and channel scopes are not offered, so a template cannot override a ceiling.

The diff carried in the run output is capped at 100,000 characters (`diffTruncated` says so), because it
rides in the activity result, the step output and the terminate result and Temporal rejects any payload
over 2 MB.

### Budget

Each model step is debited to the run's ledger **as it finishes**, and the budget is re-checked between
steps, so a long loop cannot overshoot its tier by an unbounded amount and a step that exhausts the
budget stops the loop with `BUDGET_EXCEEDED`. A run that hits its wall-clock deadline, is cancelled, or
fails mid-loop has already recorded every step that completed. (The generic `runAgent` call keeps its
single record at the end unless it is asked for per-step accounting, which agent runs are.)

An agent on a harness (Claude Code or Pi) is debited per model call instead of per step, and the budget
is re-checked after every debit, so an exhausted budget stops the run with `BUDGET_EXCEEDED` one call
late. On Pi, and on Claude Code through the worker's model proxy, every call is debited as its
response ends; on Claude Code without the proxy, each call the harness streams is debited once the
next call begins, and what the harness did not stream is charged when the turn ends (see
Limitations).

---

## 8. Concurrency

An agent run holds a worker activity slot and a workspace container for its whole duration, and the
worker has one small slot pool shared with every engineering run, eval and channel task, so the number
in flight is capped globally and per owning team.

The gateway answers `429 AGENT_RUN_CONCURRENCY_EXCEEDED` (or `403 AGENT_RUNS_DISABLED` for `0`). The
worker is the authority: it admits a run by deterministic **rank**, not by count-then-start. Of the runs
in flight, the oldest N (by launch time, then workflow id) are admitted and a newer one is refused with
`AGENT_RUN_CONCURRENCY_EXCEEDED` before it creates a container. Two simultaneous launches at a limit of
one cannot both proceed.

**A ledger row holds a slot only while its workflow is running in Temporal.** Both the gateway and
the worker reconcile the non-terminal rows against Temporal during an admission call. A row whose
workflow is finished or does not exist is closed (`currentStatus` set to `FAILED`, only if still
non-terminal) and stops counting. The reconciliation is lazy (it happens inside admission, with no
timer or schema), bounded (at most 8 Temporal lookups per call, each abandoned after 3 s, oldest
launch first, and a row confirmed running is not asked about again for a minute so a few long-running
runs cannot hide stale rows behind them), counts as gone only a definitively finished status
(`COMPLETED`, `FAILED`, `CANCELLED`, `TERMINATED`, `TIMED_OUT`) or a missing workflow, the same
rule on the gateway and the worker, skips the
calling run and any row launched in the last five minutes (the gateway writes the ledger row before it
starts the workflow), and fails safe: when Temporal cannot be asked, the row keeps its slot and a
warning is logged.

---

## 9. Observability

The agent loop persists its LLM trace as any agent activity does; the tool calls, the policy verdict
(`agent_run.push_policy`), the code scan and the push (`git.commit_push`) are activity events on the
same run. The run viewer shows them under the run found by `workRequestId`.

Each step is priced at the model the run resolved for the agent (the owning organization's override
or the pinned version), not at whatever the ambient context would resolve, so the run's tier budget
and the organization's usage are charged for the model that ran.

### Run titles

An agent run carries no label, so its prompt is all a list has to show. After a new launch the
gateway starts `RunTitleWorkflow` (`run-title-<workRequestId>`), whose one activity, `nameAgentRun`,
shows the `runTitler` agent the prompt (first 2,000 characters, fenced as data) and writes the
short title it returns to `RunInput.generatedTitle`. The trigger that derives `RunInput.title` from
the launch label falls back to that column, so every list, search and summary reads one `title`
and a label always wins. Where there is no generated title the dashboard falls back to the prompt
itself. A re-run reuses its request and its title; one that gets a request of its own (of an
orchestration's child or of a run started from Slack) is titled afresh. A template run launched
without a label gets a name derived from its inputs in the same column (see `docs/concepts.md`);
`runTitler` titles agent runs only, and never replaces a title already written. The setting
`workflow.generateRunTitles` (default on) switches the model call off, and the agent's model is set
in the agent library.

---

## 10. Relation to the channel assistant

An agent run and the channel assistant are different mechanisms that share only the model-call loop
(`runAgent`) and the Agent library.

| | Agent run | Channel assistant |
|---|---|---|
| Executes | One library agent against one `git_repo` repository, in a Docker workspace, as a single step of the hidden system template | A conversational turn (a single model call with intent-recording tools, no container), or a thread-bound `RunnableWorkflow` for a delegated task |
| Needs | A repository ledger row, a user launcher with repository membership, and an `agent-<32hex>` ticket id | A Slack channel; no repository for a general task |
| Budget | The run's tier budget, the organization cap and admission control | The channel's monthly budget, held before a turn and settled after |
| Acts as | The launching user | The Slack user, or no one, per the channel's repository-access mode |

A channel task is not an agent run for three reasons. The general route is repo-less on purpose, and
an agent run cannot start without a repository. The code route already launches the team's
engineering template, with its TDD loop, review network and CI wait, which a one-shot agent run
does not have. And the two authorise differently: an agent run requires a linked user, while a
mention needs no linked account when the channel's repository-access gate is off. The `channelAssistant`
agent is on `NON_LAUNCHABLE_AGENT_KEYS` for the same reason.

### Starting an agent run from Slack

Slack has two entry points, and both end in the same launch: an in-process call to
`POST /api/v1/agent-runs` (gateway `lib/slack/agentRunLaunch.ts`), presenting a short-lived access token
minted for the platform user the Slack account is linked to (`User.slackId`, set by the account-link
flow in [slack-app-setup.md](./slack-app-setup.md)). `requireAuth` re-reads that user and the repository
access gate, and the route's launch pipeline applies every check it applies to the dashboard or the CLI:
repository reach, the approved hosts, launch preflight, the agent, the model allowlist, delivery and its
push permission, the budget tier, concurrency and the kill switch. The run acts as that user, exactly as
a dashboard launch does. An unlinked or deactivated Slack user starts nothing. The channel's own repository-access
mode is not the authority here; the agent-run floor (a linked, active user with repository reach) is.

- **The slash command.** `/auto-swe run <org/repo> <prompt>` launches immediately, with no modal and
  no confirmation; it names the repository as `org/name` (or its
  id), among the active git repositories the user can reach; a name that matches none, or more than one,
  is refused privately. Options go before the prompt: `--agent` (default `implementer`), `--deliver`
  (default `none`) and `--model`. Text whose first word is neither an option nor a repository reference
  keeps opening the work-request modal, as `/auto-swe run [description]` always did. The command is
  acknowledged at once and launched out of band; a refusal is the route's own code and message, sent
  privately through the command's `response_url`. The launch carries an `Idempotency-Key` derived from
  the command's Slack `trigger_id` (`slack-command-agent-run:<trigger_id>`), so a command Slack delivers
  twice within the idempotency window starts one run.
- **The channel assistant.** Its `launchAgentRun` tool records an intent only, with a strict schema: an
  agent key, a delivery mode and a repository hint. It has no field for the task. After the turn, fixed
  code (`proposeChannelAgentRun`) takes the task from the asker's own message, resolves the repository
  by the channel's binding rules (a hint is honoured only when the message names it), requires a
  linked, active user who passes the channel's repository-access mode, and posts a confirmation quoting
  the task with a **Start agent run** button. The button's value is a signed token (15 minutes, Slack
  signing secret, `lib/slackAgentRunToken.ts`) binding the Slack user, channel, thread, task, repository,
  agent and delivery mode. Only that person can press it. The click is acknowledged at once, within
  Slack's three seconds, and launched out of band through the same in-process call, as the clicker,
  under an `Idempotency-Key` derived from the token, so a second click is told the button was already
  used; refusals reach the clicker privately through the interaction's `response_url`. The tool is not offered for another person's message (the "Ask auto-swe
  about this" shortcut).

Either way, a successful launch posts a status message (the asker, the agent, the repository, the
delivery mode, the start of the prompt and a link to the request). It goes in the channel, or in the
thread the assistant was asked in, only when that channel is a registered channel (`SlackChannel`,
active) bound to the repository's owning team or to a team the repository is shared with; anywhere else
(an unregistered channel, another team's channel, a direct message) it goes to the asker's direct message
with the bot instead, and the asker is told so privately, so the asker, the repository and the prompt are
never posted where people outside the repository's teams read. Its `ts` is recorded on the request (`RunInput.slackStatusTs`), with the channel
and the thread (`slackChannelId`, `slackMessageTs`), so step-failure notices and the merge note thread
under it, wherever it went. When the run ends, the worker edits the message in place with the final
status and the draft pull request link or the branch; the generic run-complete notice is not posted for
such a run. The status is recorded after the launch returns, so a short run can end first: the worker
reads the record again after it ends the run, and the gateway, after recording it, reads the run and
makes the same edit itself when the run has already ended (`lib/slackAgentRunStatusText.ts` in shared
holds the one text both write). Every
piece of outside text in both messages is escaped, and the worker's edit goes through the Slack writer
that defuses broadcast mentions.

---

## 11. The dashboard

**Start work** (`/start`, any signed-in user) offers workflow, agent, multi-repo epic and PRD
launch paths. The `/agent-runs` URL redirects to `/start?mode=agent`. The agent path is a form over
the same `POST /api/v1/agent-runs`. A review screen shows the repository, agent, task, delivery, and
limits before launch. Returning to the inputs preserves the draft. Launching opens the request
side panel in **Requests** (`/requests`), which groups its execution attempts.
Choosing a repository first scopes everything else to it, because the repository decides which agents
exist (its organization's overrides) and which ceilings apply (they cascade to team and organization).
When `selectableModels` is not empty the form offers **Worker model** and **Adversary model** pickers and an adversary rounds field (which can only lower the agent's default), and the review screen names both models; with an empty list they are not shown. The agent library editor has an **Adversary** section (agent and rounds) for administrators.
Two read endpoints, both any signed-in user, serve the form:

| Call | Answers |
|---|---|
| `GET /api/v1/agent-runs/agents[?repoId=…]` | The launchable agents, resolved exactly as a launch resolves them: GLOBAL, plus the repository's ORGANIZATION when `repoId` is given, never TEAM. Per key it returns the effective name, description, scope and latest version, and `pinnableVersions` (the GLOBAL versions a `key@version` pin can select; empty while an organization override shadows the key). The non-launchable list (section 6) is excluded in the query. `adversary` is the version's pairing, `{ key, rounds }` or null |
| `GET /api/v1/agent-runs/limits[?repoId=…]` | The step and wall-clock ceilings with their hard bounds, the concurrency settings, and `enabled` (false when the global switch, or with a `repoId` the owning team's, is `0`), plus `selectableModels`, the `models.selectableAllowlist` resolved for that repository (section 5). Numbers and model specs only |

A `repoId` the caller cannot reach (not a member of the owning team or a team it is shared with, or
refused by the repository access gate; a platform ADMIN reaches every active git repository) answers
`404 CONNECTION_NOT_FOUND`, the same as a repository that does not exist. That includes a caller who
is not a member of the repository's organization, because the launch refuses them too.

**Decision: any signed-in user may read launchable agents' names and descriptions.** The agent library is
otherwise ADMIN-only. `GET /agent-runs/agents` shows any signed-in user the key, name, description, scope and
version numbers of the agents they could launch, with or without a repository, and never a prompt,
skills, tools or model. A signed-in user could already launch those agents by key, so this discloses the
catalog of what is launchable, not how any agent works.

The form validates the caps against the reported ceilings before sending, but the gateway and the
worker stay authoritative; a ceiling that moved since the form loaded still surfaces as
`CAP_EXCEEDS_CEILING`. A launch carries an `Idempotency-Key`, reused only when the submitted values are
identical, so a retry after a dropped connection answers `RUN_CONFLICT` ("already started") instead of
starting a second run. Launch errors are explained by code: `AGENT_RUN_CONCURRENCY_EXCEEDED` (429),
`AGENT_RUNS_DISABLED` (403), `CAP_EXCEEDS_CEILING`, `AGENT_PIN_SHADOWED`, `AGENT_NOT_LAUNCHABLE`,
`AGENT_NOT_FOUND`, `REPO_HOST_NOT_ALLOWED`, `RUN_CONFLICT`, and the model refusals of section 5 (`MODEL_NOT_ALLOWED`, `MODEL_RUNTIME_UNSUPPORTED`, `ADVERSARY_NOT_LAUNCHABLE`, `ROUNDS_EXCEED_DEFAULT`).

### The run viewer

A run of the "Agent Run" template shows an **outcome card** in the run's side rail: the agent's text
(rendered as text), the files changed with line counts, the branch and, for `draft_pr`, the pull request
link (only an `https` URL is linked), the gate verdict (`passed`, `no_changes`, or not published), a
`diff verified` or `diff unverified` badge (section 4), and whether the run stopped at its step or time
cap. A run with an adversary also shows both models, the reviews made of those allowed, an approved, not approved, incomplete or skipped badge, and the last review's findings. The diff is behind a disclosure and says when it was cut at 100,000 characters. When the agent's
text was spilled out of the run's stored context (a `[stored as artifact …]` placeholder), the card
shows a **View full text** button that reads it on demand.

A failed run names its refusal above the generic failure card: the security gate, the gate being
unavailable, the push policy, a diff or working tree too large, an unsupported draft PR (the branch
stays pushed), a budget stop, or the concurrency limit. The interpreter records a failed step as
`<TYPE>: <message>` of the innermost failure (a failed activity otherwise reaches the workflow as a
wrapper whose message is always "Activity task failed"), and the viewer classifies on that leading
type, never on the message wording, which can quote text the agent chose.

The run detail carries `isAgentRun`, computed from the template's reserved origin; the viewer never
infers an agent run from the template's display name. **Re-run** calls
`POST /api/v1/agent-runs/:workRequestId/rerun` with a fresh `Idempotency-Key` and is offered for any
finished agent run. A re-run of a run that delivered a branch or draft pull request (or whose delivery
is not recorded) asks first and names what it will create; a `deliver: none` re-run is one click. The
hidden template's own link is not shown.

---

## 12. Feedback follow-ups

A pull request an agent run opened is a pull-request feedback target like any platform pull
request: a changes-requested review or an `/auto-swe fix` command on it can start a round of
the `address-pr-feedback` template ([pr-feedback.md](./pr-feedback.md)). On that path the
round follows up with *the same agent*: the original task plus the fenced feedback brief as
the prompt, resolved at GLOBAL and ORGANIZATION scope, run in a container it cannot push
from, gated in a fresh trusted container and pushed to the pull request's branch. The
agent-run ceilings and kill switch apply; the concurrency admission does not — a follow-up
takes no new slot. The follow-up keeps the worker and adversary agent versions of the execution
that opened the pull request, with the parents their models are inherited from (each falling back
to the current one when it no longer resolves), its worker model, and the runtime and plugin
versions it ran on, and runs its adversary loop. The models are re-checked against the allowlist and fall back to the agent's default
when no longer allowed (section 5, Follow-ups). The verdict is added to the round's summary comment.

---

## Limitations

- **A Slack launch reports its start and its end, nothing between.** The status message is edited once,
  when the run ends; a run waiting on a human or retrying shows "Running" until then. The bot must be
  in the channel to post it: otherwise the person is told privately, with a link, and the run has no
  Slack status. The edit is best-effort: when both the gateway and the worker see the ended run it is
  made twice with the same text, and a Slack failure at that moment leaves "Running".
- **The status goes to a direct message outside the repository's teams.** Only a registered channel
  bound to the repository's owning team or a team it is shared with gets the public status message;
  anywhere else the asker gets it by direct message, and the channel keeps no record of the run.
  Registration and team are the whole test: everyone in a qualifying channel sees the asker, the
  repository and the prompt, whether or not they are members of that team.
- **`/auto-swe run <org/repo> <prompt>` launches at once.** That form of the command starts the run
  with no modal and no confirmation step; only `/auto-swe run` alone, or with a description that does not
  start with a repository or an option, still opens the work-request modal it always opened.
- **A Slack launch takes the defaults the command cannot set.** The slash command sets the agent,
  delivery and worker model only; the budget tier is `STANDARD`, and base branch, caps, adversary
  model, egress policy, knowledge bases and callbacks are the launch defaults. The channel assistant's
  button carries the agent and delivery only. The slash command's `Idempotency-Key` is Slack's
  `trigger_id`, which is new on every invocation, so typing the command twice starts two runs; only a
  delivery Slack repeats is folded into the first.
- **The assistant's button carries the task in its value**, which Slack caps at 2,000 characters, so a
  request much over about a thousand characters gets no button and is pointed at the dashboard or the
  slash command. A Slack-launched run is charged to the repository's team like any agent run, never to
  the channel's assistant budget.
- **The adversary's test run installs a new dependency only from what setup cached.** Setup runs at
  the base commit, before the change is applied, and a changed manifest or lockfile is then installed
  with egress `blocked`, so a package that setup's install did not download stays missing
  (`deps_missing`), and so does any package of a stack with no offline install (`skipped`; `pip`
  without a `wheelhouse` directory, Maven without its dependency plugin cached, and Gradle with a
  changed wrapper among them). A failing run in a `deps_missing` round is a `MEDIUM` finding instead of
  `HIGH`; a missing package the install did not notice, an install that failed otherwise, a service or
  the network still fails as a `HIGH` finding unless the adversary withdraws it with a reason.
  Whether the install meets a cache miss is up to the change: a change that asks for a package no
  cache holds turns its own failing tests into a `MEDIUM` finding. The run still counts as failing when
  the delivered round is chosen, and the note says why it was downgraded. Turn
  `adversaryRunTests` off for such a repository, or give it a test command that runs offline. A setup
  failure skips the round's tests (`unavailable`).
- **The setup archive carries only the checkout and the home directory.** What setup wrote elsewhere
  (a system package, a file under `/usr` or `/opt`) is not carried to a later round, nor is anything
  setup started (a service) or changed in place without a new change time. A later round on such a
  repository can fail where the first passed; such a failure is run again on a copy set up afresh,
  and a pass there drops the archive for the rest of the run, at the cost of one more setup. Once a
  fresh setup has failed as an extracted copy did, the archive is trusted for the rest of the run, so
  a later round that differs only through it is not caught. Credential files are left out by name and
  path; a secret setup wrote under any other name is carried to the later rounds, and only the secrets
  setup was given (not one it fetched or derived) are redacted from their output.
- **The setup archive is held on the worker's disk for the length of the activity.** Up to 1 GiB per
  activity with an archive, in the worker's temp directory, so a worker running several such activities
  at once needs that much free space for each. A worker that stops mid-activity leaves its archive
  until a worker restarts on the same disk and removes the ones over 12 hours old.
- **Grounding costs time and money.** Each grounded round creates up to two review copies, each cloned
  afresh; the test copy's setup runs once per run, and each later round extracts its archive (up to
  1 GiB copied into every round) instead, but a round whose archive is too large, unavailable,
  distrusted or skipped for time sets up its own copy, and the first failure on an extracted copy costs
  a second, freshly set-up test run. The first round archives whenever a later round may follow, so a
  run approved at its first review has paid for an archive it never uses. An offline install takes up to 5 more minutes; tools and the verifier are further paid
  model calls.
  What does not fit the activity's remaining time is skipped and labelled, not queued, but a setup that
  starts with the time it needs can still run longer than the time left for extra work.
- **The round's tree is read with the agent container's own git binary and repository.** Configuration
  and the index are neutralised, but a tampered binary or object store can still misreport the tree;
  the patch can carry nothing but file changes onto a clean checkout, and delivery re-reads the tree
  independently either way.
- **A round's tree larger than 20 MB as a patch is not kept,** so it can be neither delivered as the best
  round nor copied for tests or tools; that round's tests and tools are skipped as `unavailable`.
- **The verifier is the adversary's own model unless the pairing names a verifier agent,** so without
  `adversaryVerifierKey` it can confirm its own mistake; it catches findings it cannot support when
  asked to, not systematic ones. A verifier agent on a model of the worker's family shares its blind
  spots, and is noted as such, not refused.
- **The same-family note is advisory and as good as the family it can find.** A model with no catalog
  `family` is classed by its name, so a routed spec whose vendor segment or model name the heuristic
  does not know is classed by its vendor segment (or, with none, its provider), and two unlisted models of one vendor or behind one gateway read as the same family. The launch form judges by name only; the launch response and the outcome also read the
  catalog. Nothing refuses a same-family pairing.
- **A run title is best-effort and written once.** The model call runs after the launch, so a list
  shows the prompt until it lands, and a run whose call fails, is declined or is skipped (setting
  off, no credential) keeps showing the prompt. A title is never regenerated, and the
  call is not retried.
- **Only a failure with a recognised type is explained.** The viewer names a refusal when the
  recorded error starts with one of the types it knows; any other failure shows the generic failure
  card with the recorded `<TYPE>: <message>`. Runs that failed before the interpreter recorded the
  type read "Activity task failed" and are not explained.
- **The repository picker lists up to 500 connections.** It reads the first page of the repository
  listing (the listing's maximum page size) and drops non-git connections afterwards, so those count
  toward the 500; a caller who can reach more cannot pick the rest in the form, and uses the CLI or the
  API.
- **A pushed branch runs the repository's existing `on: push` CI, with repository secrets, on
  agent-edited code.** Blocking changes under `.github/workflows` and `.github/actions` stops an agent
  adding or rewriting a workflow, not editing what an existing workflow executes (`package.json`
  scripts, a `Makefile`, test files, a CI shell script, a local action path elsewhere). Delivery needs
  the launcher's GitHub push permission (section 1), so the code is that of someone who could push it
  themselves; but the change is the agent's, steered by text in the repository and the prompt, and
  runs with the secrets before anyone reads it. With `agentRun.requirePushPermission` off, a
  repository member with no GitHub write access can get code derived from their prompt run there.
  `workspace.agentRunAllowWorkflowChanges` narrows this and does not close it.
- **Push permission is GitHub's answer at two moments.** It is asked at launch, before the clone and
  before the push, not held for the run; GitHub's own role is what is asked, not what the launcher's
  token may do (a fine-grained token restricted to read still reports its owner's role; the push then
  uses the run's credential). A repository on a provider other than GitHub, or on a GitHub host with no
  platform credential and no saved token, cannot be asked and refuses delivery unless the requirement is
  waived. A service principal is never asked about at all: with `agentRun.principalsMayDeliver` on (the
  default), its allowlist is the whole authority for delivery. A PR-feedback follow-up is judged as the
  original run's launcher, not as the reviewer whose comment started it, and MCP reach on a re-run is
  judged as the person re-running it (a principal cannot re-run).
- **MCP reach is decided by team membership, not by the connection's own access rules.** A launcher who
  belongs to the connection's owning team (or a team it is shared with) may use it through a text box,
  with its credentials and reach; the platform has no per-connection launcher list. A dropped
  connection is not reported until the run starts: the launch response predicts it from the agent's own
  connection only, not a plugin's.
- **Usage of the step in flight at a deadline abort is unrecorded.** Each completed model step is
  debited as it lands, but when the wall-clock deadline or a cancellation aborts a step mid-flight,
  that step's tokens are not recorded, so spend can exceed the ledger by at most one step.
- **Without the model proxy, a harness agent is metered from what it streams.** A call is debited
  once the next begins, so the call in flight is charged when the turn ends. A call the harness makes
  without streaming a message (a small-model side task) is charged only with the turn's totals and
  never triggers the check; a turn stopped at the deadline has no totals, so those calls are missed.
  The harness then also holds the model credential inside the agent's container. The worker's model
  proxy (`HARNESS_MODEL_PROXY_PORT`, required on the Kubernetes backend) closes both
  ([agents.md, Limitations](./agents.md#11-limitations)).
- **MCP next to a workspace is still an exfiltration channel.** An agent with an MCP connection and a
  readable repository can send source anywhere that connection reaches, steered by text in the
  repository. Binding it narrows the workspace's `open` egress to `restricted` (section 3), which closes
  the second channel, not this one: the MCP server itself is reached from the worker, under the
  connection's own network rules. `agentRun.mcpAllowOpenEgress` reopens the workspace's egress, and a
  `restricted` workspace still reaches its allowlist (git and package hosts); see
  [run egress policy](./run-activity.md#run-egress-policy). A repository whose setup or tests need open
  egress fails under `restricted` when its agent binds MCP.
- **A write-capable agent has `bash` in a container with open egress by default.** The trusted-container
  design protects what is *published* and the push credential; it does not stop the agent doing
  anything it likes inside its own sandbox. Under the `workspace.egressPolicy` setting (`restricted`
  or `blocked`, which a launch may also request with `egressPolicy`) the workspace is network-locked
  and the delivery workspace is created `blocked`; the remaining gaps are listed in
  [run activity, Limitations](./run-activity.md#limitations).
- **The gate is a model reading attacker-influenced text.** Everything that must not be argued with is
  deterministic and runs first, but the secret-in-code and injection judgement itself is the
  `securityReview` model's, which a prompt-injected diff can try to talk round. The PR body, the agent's
  summary and the branch name are not scanned (the summary is redacted, truncated and has mentions
  defused; the branch name and commit message are engine-authored).
- **The delivered diff must fit the gate.** A change over `agentRun.maxReviewedDiffChars` diff
  characters (900,000 by default), 500 files, 1 MB per file, or a working tree whose archive passes 512 MB (the copy is stopped at the cap while streaming, so a sparse file cannot fill the worker disk) is refused, not split. Ignored directories (`node_modules`, build
  output) are removed from the copy by the agent's own `git clean -fdX` on a best-effort basis; if that
  fails, the size cap decides.
- **A delivering run clones the repository twice,** once for the agent and once, at the exact base SHA
  with full history, for the trusted container. The second clone cannot be served from a copy the first
  one made or from a worker-side mirror without moving the trust boundary or adding infrastructure: the
  trusted container must start from objects no agent code touched, it also needs its own `origin` and
  credentialed fetch to push, and a worker-side mirror would need git, disk and the per-host credential
  handling on every worker backend (Docker and Kubernetes) beside the container clone it would replace.
  So the delivery container fetches for itself.
- **The cost estimate for the agent-run template is one typical run.** The system template's single
  step is priced at a fixed token budget at the implementer's rate. The agent, models, adversary rounds
  and budget tier are chosen per launch, so a spec-level estimate cannot see them; the run's tier budget
  is the real cap.
- **`deliver: none` shows an unverified diff.** It comes from the agent's own container, which the agent
  controls; it is for reading, not for trust, and is labelled so. When git cannot produce it there, the
  outcome carries `diffUnreadable` and the run viewer says the diff could not be read, rather than
  showing an empty diff as "no change".
- **Binary and workflow files are refused outright.** There is no per-file override; the only switch is
  `workspace.agentRunAllowWorkflowChanges`, and a refused run publishes nothing, including its
  permitted files.
- **No TDD loop, lesson retrieval, CI wait or fix loop.** An agent run opens (at most) a draft PR and
  stops; it does not wait for CI or iterate on review. The draft PR is tracked as a
  `PullRequest` row on the run's own ledger row (see [work-views.md](./work-views.md)), so it appears
  on `/pull-requests` and webhooks record its CI, merge, close and edits. The run has already ended by
  then, so those events are recorded without signalling it. A failure to write the row does not fail
  the run; it appears as a `pr.record_failed` event on the run. The run's `agent-<id>` ticket id is
  generated, so no tracker sync is attempted for it; the Slack merge note and the merge evaluation row
  still run.
- **One repository per run,** and the repository must be a `git_repo` connection.
- **A dead run can still hold a slot briefly.** Reconciliation (section 8) frees a slot only for a
  workflow Temporal reports finished or missing, at most 8 rows per admission call (a stale row behind
  more than 8 live ones is reached over successive calls), and not for a row
  launched in the last five minutes; while Temporal is unreachable the slot is kept. The reconciled row's
  `WorkflowRun` is not touched: only the ledger row that admission counts is closed.
- **Platform agents are excluded by a code list,** not a column, so adding a platform-internal agent
  means adding its key to `NON_LAUNCHABLE_AGENT_KEYS`.
- **The real-Docker check is opt-in.** The trusted-container shell is exercised against real containers
  by `agentRunFinalize.docker.test.ts` only when `AGENT_RUN_DOCKER_TEST=1`; the default suite exercises
  the same code against a fake workspace. The commit's author, committer and optional launcher
  trailer come from the `git.*` settings ([configuration.md §7](./configuration.md#7-git-commit-identity));
  `gitIdentity.docker.test.ts` checks them against real commits only when `GIT_IDENTITY_DOCKER_TEST=1`.
- **A model with no known price is refused only under a USD cap.** When the run's organization has a
  monthly USD budget and the agent's model has no catalog price, the run fails before it starts (before
  the container is created) with `MODEL_UNPRICED`, naming the model and the model catalog; the run
  viewer explains it. The same refusal applies to any `agent` node in a workflow template and to the engineering steps under an organization cap. With no organization cap the run proceeds and records $0
  (`llm.cost_pricing_known=false`): the token tier budgets still bind, since they count tokens.
- **A delegated channel task is not an agent run.** The assistant's `delegateTask` starts a different
  workflow (§10); only `launchAgentRun`, confirmed by the asker's button, or the slash command starts an
  agent run from Slack.
- **The adversary is a model reading attacker-influenced text.** A prompt-injected diff can try to
  argue its way to approval. Approval only shapes the pull request body and the badge, never what may
  be published: the push policy and the security gate are unchanged and run after it.
- **Without grounding, the adversary sees the task, the worker's text and the diff, not the
  repository.** With `adversaryTools` off it cannot check a claim about code outside the diff, and with
  `adversaryRunTests` off it has no test result to go on. With them on it reads a review copy and
  is given the repository's test result, but it still runs nothing itself, and the copy it reads is
  never set up.
- **A diff over `agentRun.maxReviewedDiffChars` gets no adversarial review** (`skipped`,
  `diff_too_large`), and a delivering run with one is refused.
- **A diff over 300,000 characters is judged in parts, by the adversary and by the security gate.** No
  single model call sees the whole change: each part's call sees one part plus the list of changed files,
  and the cross-part pass sees only the files, a diffstat and the parts' findings. A problem that shows
  only across parts and that no part's findings hint at can still be missed, or reported as missing by a
  part. The cost grows with the number of parts, and the reviews' value falls as a change grows; the
  labels say "reviewed in *N* parts" so a split review is not read as a whole one. Raising the limit
  above its 900,000 default makes this more likely; setting it to 300,000 refuses every diff that
  would be split.
- **A stored review fix starts from at most 100,000 characters.** Its source change is replayed from
  the stored diff, which is kept at 100,000 characters, and a truncated one is refused
  (`REVIEW_DIFF_TOO_LARGE`), so a fix reaches a split review only when its own revision grows the
  change past 300,000 characters.
- **A follow-up reproduces the original run's rows only where the run recorded them.** A run created
  before `WorkflowRun.agentResolutions` existed, or one whose record could not be written (the write
  is best effort: a failure is logged and never fails the run), is followed up through its run-start
  pins, which name GLOBAL versions only: an ORGANIZATION override it used is followed up by that
  override's latest active version, and an adversary agent with no pin resolves its current version.
  A run recorded before parents were recorded reproduces the worker and adversary rows but resolves
  their parents through the cascade, so a change to a parent's model since then reaches the follow-up.
- **A recorded row that no longer resolves falls back to the current one.** Deactivating or deleting
  the row, or a follow-up whose organization differs from the row's, runs what resolves now, with the
  fallback recorded; the version numbers in `versionFallbacks` do not say which scope each came from.
- **Row records keep eight executions; runtimes and plugin versions keep one.** A follow-up of an
  execution among the run's last eight reproduces its rows. Older ones, and a result or pull request
  from before the execution id was recorded (which takes the most recent record), resolve through the
  run-start pins, which name GLOBAL versions only. The runtimes (`WorkflowRun.agentRuntimes`, which the
  row's first execution snapshots) and the plugin pin map (`harnessProfileVersions`, which a later
  execution replaces) are single records read live by the running execution, so a follow-up of any other
  execution detects the mismatch and resolves them afresh.
- **Runtimes and plugin versions are reproduced from the original run's pins, not from what ran.** An
  agent with no runtime pinned at the original run's start, or whose snapshot left it out, resolves its
  runtime afresh in the follow-up, and a plugin the original execution never pinned is resolved as at
  any run. The original run's verified plugin bindings are not carried, so a team that has since
  removed a plugin's enablement fails the follow-up closed, as it would fail a new run.
- **Each revision is a new turn.** The worker keeps its files in the container, not its earlier
  conversation; the findings in the prompt are all it knows of the review.
- **The adversary reads an approximate diff.** Fencing rewrites `<` and `>` to `‹` and `›` so the text
  cannot close its own fence.
- **A failed review call does not fail the run.** It degrades to `skipped` or `incomplete` with the
  reason `adversary_error` and the change is delivered unreviewed.
- **Adversary measurement is a sample, not a verdict.** A rate counts what the adversary reported and
  what the loop did with it; a finding the worker fixed may have been wrong, and a finding nobody
  raised again may have been right. The human-acted-on mark matches by path and a line within five
  lines, so an unrelated thread near a finding counts, and a finding or thread with no line can only set
  the weaker file-only mark. A run's findings are only linked while a feedback follow-up runs on the
  run's own pull request. Rollup rows built before the file-only mark existed read it as zero until the
  day is rebuilt, and the dirty-day scan rebuilds only days whose findings changed after the previous
  sweep.
- **The allowlist is not a data-residency control on its own.** Every listed model receives the
  repository's code; list only providers you are willing to send code to.
