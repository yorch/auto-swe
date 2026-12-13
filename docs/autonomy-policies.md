# Autonomy policies

> How a run decides whether it may act on its own or must stop and ask a person. Policies are
> resolved per run, cascade from template to team to global, and fail closed. For the human-facing
> side of a stop see [hitl-workflows.md](./hitl-workflows.md); for where the setting lives see
> [configuration.md](./configuration.md).

---

## 1. What a policy decides

Approval gates in a workflow answer "should a person see this?" by being placed in the DAG. An
autonomy policy answers the same question **without** the workflow author having to decide in
advance, by classifying the *kind* of thing the run is about to do and looking up what that class
requires.

A policy is a map from **risk class** to a rule:

```json
{
  "internal_read":          { "action": "auto" },
  "internal_write":         { "action": "auto" },
  "external_communication": { "action": "require_approval" },
  "mass_communication":     { "action": "require_approval", "approverCount": 2 }
}
```

`action` is one of `auto` or `require_approval` — those two values are the whole vocabulary.
`approverCount` raises the bar to a number of **distinct** approvers; it defaults to one.

Risk classes are free-form strings, not an enum. The policy editor offers the known set
(`KNOWN_RISK_CLASSES` in `shared/src/lib/autonomyPolicy.ts`: the four above plus `external_write`) as
a picker and shows each by its plain-language name; a policy that already carries another class keeps
it. The API accepts any name, so a deployment may use whatever its workflows publish. A class nobody has written a rule for
resolves to `require_approval`, so adding a new class is safe by construction — it starts closed
and an operator opens it deliberately.

---

## 2. Resolution

`resolveAutonomyPolicy` (`packages/shared/src/lib/resolveAutonomyPolicy.ts`, used by the worker and
the gateway) walks from the most specific scope to the least:

```
template override  →  team default  →  global default  →  built-in fallback
```

The team is the template's owning team; a platform-wide template, which every built-in is, has
none, so the run's own team (the one its spend is attributed to) is used instead.

Each level re-checks that the row it found really has the shape of that scope — a template policy
must have a `templateId`, no `teamId`, and `isDefault: false` — so a row edited into an ambiguous
state cannot be silently read as a broader default than it is.

Two things make this different from the config cascades elsewhere in the platform:

- **There is no "no policy" outcome.** The built-in fallback in
  `packages/shared/src/lib/autonomyPolicy.ts` is the floor, so a deployment that has configured
  nothing still requires approval for external and mass communication.
- **Ambiguity fails closed, loudly.** If more than one row matches a scope, resolution returns a
  policy literally named `ambiguous policy scope` whose rule for the requested class is
  `require_approval`. The run stops and the reason names the problem, rather than a coin toss
  deciding whether a message goes out.

The team it resolves for is the template's own team, or, for a platform-wide template, the team the
run is attributed to. The launch form shows the result: a policy-gated write in its review summary
reads, for example, "Approve write — automatic (platform default)" or "Approve write — needs 1
approver (policy Payments)", resolved for the team that owns the selected repository
(`GET /api/v1/workflow-templates/:id/approval-rules`).

---

## 3. Failing closed

`getSafeAutonomyRules` validates stored rules against `AutonomyRulesSchema` on every read. Stored
JSON that no longer parses — an older shape, a hand-edited row, a bad import — does not throw and
does not pass through:

| Stored rules | Result |
|---|---|
| Valid | Used as written |
| `null` or absent | The built-in fallback set |
| Malformed | The fallback set, **plus** `require_approval` forced for the class being asked about |

The last row is the one that matters. A run asking "may I send this external message?" against a
corrupt policy gets `require_approval` for exactly that question, not a generic default that might
happen to allow it.

---

## 4. Where it is enforced

Two call sites resolve a policy, and both are activities rather than workflow code, because the
policy lives in the database and workflow code cannot read it:

| Call site | What it gates |
|---|---|
| `packages/worker/src/activities/publishOutcome.ts` | A run about to publish an outcome — post a message, file a ticket, notify a channel |
| `packages/worker/src/activities/runEvalNode.ts` | An `eval` node carrying a `policy` scorer, which evaluates a risk class as part of scoring |

The `policy` scorer is one of the `eval` node's scorer kinds and takes a `riskClass`. It lets a
workflow assert that a given class would be allowed under current policy, without performing the
action.

A `require_approval` decision does not fail the run. It converts the step into a wait, which the
inbox and the Slack teammate both surface the same way any other human gate is surfaced.

The `policy` scorer is the exception: it never waits. It passes only when the class resolves to
`auto`; any other action — `require_approval`, or a class the policy does not name — fails that
floor scorer, which blocks the eval, and the `eval` node's `onFail` decides what happens next
(`block` fails the run, `warn` carries on). See [evals.md §2](./evals.md#2-the-eval-node).

### 4.1 The mutation boundary

A recorded decision is only a gate if the step that performs the action checks it. That check lives
in `packages/worker/src/lib/externalWrite.ts` and covers the three workflow steps that change
something outside the platform — `writeOutcome`, `runTool` and `mcpCallTool`:

- Before a mutation, the latest `publish` decision for the run **that required approval** is read. If
  no `approve` was recorded after it, the step is refused with a non-retryable `APPROVAL_REQUIRED`.
  A run that recorded no such decision is not gated — the policy exists where something asked for it.
- **A write with no decision on the way in is ungated**, so `validateSpec` warns for it
  (`WRITE_WITHOUT_POLICY`) on each `writeOutcome` step or `mcp` node that no `publishOutcome`
  reaches. It is reachability, not dominance — a write that is also reachable by a route skipping
  the decision passes the check — and `runTool` is left out because its tool name is normally a
  binding, so a static check cannot tell a read from a write; the runtime guard classifies that one
  at call time. `policyGatedWrite` emits the whole idiom, approval branch included.
- The decision is matched to the **run**, not to the action: a run-wide requirement, from any risk
  class, holds every mutation until it is satisfied, and the guard cannot tell an approval for one
  human step from an approval for another. A template that gates one action and then performs an
  unrelated write is therefore held by the first gate. That is the conservative direction, and it is
  the same rule `writeOutcome` has always used. It also means a later decision that would have
  allowed something else cannot clear an earlier requirement: the guard reads the latest
  *requirement*, not the latest decision.
- The risk class is the template's to declare, not the run's: `publishOutcome` reads `config.action`
  and ignores an `action` input, and `validateSpec` refuses a spec that supplies one
  (`ACTION_CLASS_BOUND`). A payload-fillable class would let whoever supplies the payload choose the
  class it is judged by — and since a requirement from any class holds every mutation, that is a gate
  the claimant sets for itself.
- Connector tools that only read (`fetchTicket`, `fetchIssue`) are exempt: they change nothing, so
  they are neither gated nor recorded. So is an MCP tool its server declares read-only with the
  protocol's `readOnlyHint` annotation. Every other call — including an MCP tool with no annotation,
  whose `readOnlyHint` defaults to false — is treated as a mutation.
- A mutation is also claimed against the outcome ledger (see
  [architecture.md §4](./architecture.md#4-workflow-engine)): the claim is written **before** the
  provider is called and completed with what it returned. A retry that finds a completed row returns
  that result instead of repeating the effect, and one that finds a bare claim is refused with a
  non-retryable `OUTCOME_AMBIGUOUS` — the provider may have acted and the attempt that called it
  recorded nothing, so repeating it is how one effort becomes two. The approval guard and the
  connection checks (authorization, active, supported type, token decryption) run before the claim
  is taken, and the `writeOutcome` and `runTool` handlers' payload and tool-name checks release it
  (`notSent`), so those refusals stay retryable. Two limits remain, stated because they are what this
  is not: a **new run** for the same work starts with an empty ledger, since a restart is a new
  workflow id, and a claim whose outcome was never learned has to be resolved by a person — nothing
  here clears it on its own.

Outside this boundary:

- **An agent's own tool calls.** An agent granted the `mcp` tool key calls MCP tools inside its own
  loop, through `lib/mcpTools.ts`, which does not consult this guard or the ledger. Governance for
  those is the agent's tool grant and the connection's operator switch.
- **Sandbox steps.** `shell` and `containerStep` reach the network through the sandbox rather than a
  connector, so they are governed by the image allowlist and the egress allowlist instead. Egress
  filtering is DNS-based: an IP-direct connection is not filtered, and a wildcard entry is
  informational (see [architecture.md §10](./architecture.md#10-limitations)).

---

## 5. The decision log

Every evaluation writes an `AutonomyDecision` row against the run: the `event`
(`publish`, `approve`, `reject`, `approve_partial`), the actor where there is one, the resolved
`policyName`, the `riskClass`, and the `requiredApprovers` in force at that moment.

The record is deliberately a point-in-time snapshot. Editing a policy afterwards does not rewrite
what a past run was held to, which is what makes the log answerable in an audit: it says what the
rule *was*, not what it is now.

Browse it at `/admin/policies/decisions`, or read it over the API.

---

## 6. Managing policies

| Surface | Where |
|---|---|
| Policy list and editor | `/admin/policies` |
| Decision log | `/admin/policies/decisions` |
| API | `GET`/`POST` `/api/v1/admin/autonomy-policies`, `DELETE /api/v1/admin/autonomy-policies/:id`, `GET /api/v1/admin/autonomy-decisions` |
| A team's read-only view | `/teams/<slug>/governance` ([§6.1](#61-a-teams-read-only-view)) |

The same routes are mounted under `/api/v1/platform` as well as `/api/v1/admin`. Every one of them
needs `platform.catalog.manage`, which only a platform admin holds: creating, changing and deleting a
policy is a platform admin's alone.

### 6.1 A team's read-only view

A team's leads see what governs the team's runs without being able to change it. The team page's
**Governance** tab (`/teams/<slug>/governance`) shows it to whoever holds `team.autonomy-policy.read`
or `team.security-events.read` on the team: a team `LEAD` or `ADMIN`, and a platform admin. An
organization admin without a team role does not hold either. The tab says that a platform admin
edits the policies, and offers no control that writes.

| Route | Capability | Answers |
|---|---|---|
| `GET /api/v1/teams/:id/autonomy-policy` | `team.autonomy-policy.read` | The effective policy, and the rows behind it |
| `GET /api/v1/teams/:id/autonomy-decisions` | `team.autonomy-policy.read` | The decision log for the team's runs, newest first, paginated (`limit` up to 200, `offset`, optional `riskClass` and `runId`) |
| `GET /api/v1/teams/:id/security-events` | `team.security-events.read` | The security events of the team's runs, of the offline eval runs attributed to it, and of the other runless work attributed to it ([agents.md §3.4](./agents.md#34-write-tool-security-chain)) |

The effective policy is the worker's own cascade (`resolveAutonomyPolicyWith` in
`packages/shared/src/lib/resolveAutonomyPolicy.ts`, which `resolveAutonomyPolicy` calls) asked with no
template: the team default, else the global default, else the built-in fallback, with the same
ambiguity and malformed-rule handling as §2 and §3. It names the level that answered (`team`,
`global`, `fallback`, `ambiguous`) and spells out every known risk class plus any class the policy
names, each with its action and approver count; a class no rule names shows as `require_approval`,
which is how a run reads it. Beside it the route lists the team's default rows, the global default
rows, and the template overrides on the team's own templates and on platform-wide templates, since
those override the team's default for a run of that template.

The decisions and the security events are those of runs attributed to the team
(`WorkflowRun.attributedTeamId`, one team per run), narrowed again by the caller's own run
visibility. A run on a repository merely shared to the team is the owning team's, and is not listed.

An offline eval run ([evals.md §3](./evals.md#3-offline-harness)) keeps no `WorkflowRun`, so its
security events reach a team through the eval run instead: `EvalRun.attributedTeamId` is the team
of what it evaluates — the dataset's own team, else the team owning the repository whose setup
secrets its cases read — written once when the harness starts, and every trace row its cases
write carries the eval run (`AgentTrace.evalRunId`). That attribution is for governance only: the
run's spend stays with the dataset's owner, so a platform dataset linked to a team's repository is
listed on that team's tab without counting against its budget.

Other work that keeps no `WorkflowRun` reaches a team through the trace row itself:
`AgentTrace.attributedTeamId`, stamped when the row is written from the team the activity names
(`withTraceTeam` in `packages/worker/src/lib/traceTeam.ts`). Only a row with no run carries it; a
row with a run is the run's, whatever the activity named.

| Runless work | Attributed to |
|---|---|
| In-app assistant turn and conversation title (`appAssistant`, `assistantTitler`; workflow `assistant-<conversationId>`) | The user's one active team; nobody when they belong to none or to several, when their memberships span more than one organization, or for a platform administrator (the assistant may have read what that team's leads may not see) |
| Workflow authoring, refinement and explanation (`workflowAuthor`, `workflowExplainer`), including a Slack channel's generate and refine when it runs without a channel run | The team the gateway authorised the request for: the template's owning team, or the channel's team; nobody for a platform-wide template |
| Repository dependency inference (`repoDependencyInferrer`) | The repository's owning team |
| Lesson consolidation (`lessonConsolidator`) | The repository's owning team |
| Epic planning | The first repository's owning team, the one the launch was checked against |
| Campaign planning | The campaign's owning team |
| Run-plan generation and routing | The requesting team |
| Orchestrator turns (`orchestrator`) | The orchestration's team |
| Run titles (`runTitler`) | The run's repository's team, else the team its launch was held to; never the requester's teams |

An assistant conversation carries no team of its own. Each message records the page the user was
on, but the browser supplies it and it changes from message to message, so it would let a user file
their conversation's events into another team's feed, or keep them out of their own, by choosing
the page. Membership is the platform's own record: with one team there is only one feed the work
can belong to, and with several the platform cannot tell which, so the rows stay unattributed rather
than land on a guess.

Like an eval run's, this attribution is governance only. A row's spend is `AgentTrace.teamId`
(`withSpendOwner`), decided separately; nothing that counts money — the team and organization
budgets, the monthly caps, billing, the usage report — reads `attributedTeamId`, so attributing a
row to a team never charges that team or holds a launch to its cap.

Policies are stored in `autonomy_policies` (`AutonomyPolicy`), keyed by an optional `teamId` and an
optional `templateId` plus an `isDefault` flag, which together encode the scope the resolver
expects.

---

## Limitations

- **Two actions only.** `auto` and `require_approval` are the entire vocabulary. There is no "deny
  outright", no time-boxed auto-approval, and no escalation path — a class is either open or it
  waits for a person.
- **`approverCount` is a count, not a list.** A rule can demand two distinct approvers; it cannot
  demand a *particular* person, a role, or a group. Who is allowed to approve is whatever the run's
  team membership and RBAC already permit.
- **Risk classes are unvalidated strings.** The editor offers only the known set, but the API and a
  workflow step accept any name, and nothing checks that a class a workflow publishes matches a class
  a policy names. A typo does not error; it silently lands on the unknown-class default and
  requires approval, which is safe but is not the rule the author thought they wrote.
- **Scope is template or team, never channel or organization.** The other config cascades in this
  platform resolve through five levels; this one has three, and a channel-resident run inherits its
  template's or team's policy with no channel-level override.
- **A team's view shows the default, not each template's answer.** The effective policy on the
  Governance tab is the team level of the cascade. A run of a template with its own override is
  held to that override instead; the tab lists those overrides but does not resolve each one, and a
  template owned by another team, whose policy governs a run of it wherever it runs, is not listed.
- **A team's decision log follows attribution.** It lists decisions on runs attributed to the team.
  A run with no attributed team (rows from before attribution was recorded) appears in no team's
  log, only in the platform log.
- **Eval runs reach a team's security feed only once attributed.** An eval run whose dataset names
  no team and links no repository, and every eval run that predates the attribution, carries no
  team, so its security events appear only in the platform feed
  (`GET /api/v1/platform/security-events`). Attribution is fixed when the run starts: relinking the
  dataset's setup-secrets repository afterwards does not move a run already attributed.
- **Other runless work reaches a team's feed only once attributed.** Rows written before
  `AgentTrace.attributedTeamId` existed stay unattributed and are not backfilled, and so do rows
  whose work has no derivable team: an assistant turn by a user in no team or in several, authoring
  for a platform-wide template, a repository-access sweep, an embedding-only job. All of them appear
  only in the platform feed. Attribution is fixed when the row is written: a user who later joins or
  leaves a team, or a repository that changes team, does not move rows already written.
- **Runless rows are not narrowed by run visibility.** A run's events are filtered again by the
  caller's own run visibility (repository access included); a runless row has no run to filter by,
  so every holder of `team.security-events.read` on the team sees all of its runless rows, as with
  eval runs. That includes the security events of a teammate's in-app assistant turns.
- **The decision log records outcomes, not deliberation.** It captures what was decided and under
  which policy, not the diff, the message, or whatever the approver actually looked at before
  deciding.
- **Editing a policy does not disturb waiting runs.** A run already parked at a gate keeps the
  approver count it was given. Loosening a policy will not release it, and tightening one will not
  raise its bar.
- **Some pre-send refusals still strand a claim.** Only the checks in the `writeOutcome` and
  `runTool` handlers release a claim as `notSent`. A refusal raised elsewhere after the claim — a
  connection config that fails to parse, a connector's own validation or URL check before it makes
  the request, or an MCP call that fails before reaching the server — is indistinguishable from an
  ambiguous failure, so the claim stays and the next attempt is refused with `OUTCOME_AMBIGUOUS`
  until a person resolves it.
