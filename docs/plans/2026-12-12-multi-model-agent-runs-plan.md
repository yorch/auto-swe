# Multi-model agent runs (worker + adversary) — Implementation Plan

Workspace: branch `claude/charming-fermi-5lzv6l`
Jira: N/A

An agent run today uses exactly one model: the launched Agent version's `modelSpec`. This plan lets one
agent run use two models. A **worker** model does the task, and an **adversary** model reviews the
worker's output and sends findings back for another pass. For example, a cheap model (DeepSeek Flash)
does the work and Opus is the adversary. The same change lets a code-review preset choose the model its
reviewers run on.

It ships as one change (one pull request). The tasks below are ordered by dependency and each is its
own commit.

Conventions for every task:

- Read `CLAUDE.md` first. Docs describe the system in present tense (§5): no status prose, no PR
  numbers, no phase labels in living docs. Known gaps go in the feature doc's `## Limitations`.
- The schema task reads the `prisma-pgvector-hnsw` skill first and hand-checks the generated
  migration for dropped HNSW or CHECK DDL. Agent rows use `findFirst` + conditional create, never
  `upsert`.
- No new gateway route is planned. If one becomes necessary it gets an entry in
  `packages/gateway/src/lib/assistantPolicy.ts`.
- Model binding goes through the resolver (`resolveAgent` / `getBoundModel`); nothing calls a
  provider constructor directly.
- Every LLM-calling path records through `AgentTracer` and persists in a `finally`.
- Tests are co-located. Mock Prisma for unit tests.
- A change an operator must act on adds an entry to `docs/upgrade-notes.md` in the same commit.
- Before each commit run the full gate set in `CLAUDE.md` §5 (install, typecheck, lint on explicit
  directories, test, build, docs:check, invariants:check, the three Docker builds). If Docker is
  unavailable, say so in the hand-off and the PR.

## Decisions (settled with the product owner)

1. **Who chooses the pairing.** An Agent version carries a default adversary (an agent key and a
   round count), set by admins like any other Agent field. At launch a caller may override the
   **worker** model and the **adversary** model, but only with a model spec on an admin-set allowlist.
2. **What the adversary sees.** The task and the worker's output only: the original prompt, the
   worker's final text and its diff, each fenced as data. One structured-verdict model call per round,
   with no workspace tools.
3. **When the rounds run out without approval.** The run delivers anyway, through the unchanged push
   policy and security gate. The unresolved findings go in the draft PR body and on the run's outcome
   card, marked as not approved. Nothing is refused because of the adversary.
4. **Review presets.** In the same change, a review preset gets an optional reviewer model, chosen
   from the same allowlist, so the post-run review network can run on a chosen model.

## Design

### Where the loop lives

An agent run is one activity, `runAgentTask`. It creates the agent's container, runs the loop, then
does the trusted-container delivery, all inside that activity, with a single attempt. The worker's
container lives only inside that activity, so the adversary rounds also run **inside
`runAgentTaskCore`**, not as separate workflow nodes. This is a correction to the first sketch, which
put each round in its own activity: that would have needed the container to outlive the activity.

Consequences:

- `AGENT_RUN_SPEC` gains only an `adversary` field on the terminate result. No new node and no new
  control-flow shape, so **no new replay fixture**. The existing `agent-run.bin` must replay unchanged
  and is never re-recorded.
- The step and wall-clock caps cover all rounds together, in the same way they already cover the
  rounds of a paused-and-resumed run (`carriedUsage`).

### The round loop

```
round 1:   worker loop (prompt)                       → text₁, diff₁
           adversary(task, text₁, diff₁)              → verdict₁
           approved? → deliver
round k:   worker loop (prompt + fenced findingsₖ₋₁)  → textₖ, diffₖ   (same container, files kept)
           adversary(task, textₖ, diffₖ)              → verdictₖ
after N reviews and still not approved → deliver, flagged
```

- `rounds` is the number of adversary reviews (1–5, default 2). With `rounds: 2` the sequence is
  work → review → revise → review → deliver.
- The revision prompt is the original task followed by the previous verdict's findings, fenced and
  screened the way the review-fix follow-up already does it (`storedReviewFix.ts`). It is a fresh
  `runAgent` / harness turn in the same container, so it works the same way on Mastra, Claude Code
  and Pi.
- **Approval is decided by code, not taken on the model's word.** A round is approved only when the
  verdict says `approved: true` **and** it has no `CRITICAL` or `HIGH` finding.
- **The loop stops early** if the worker hits its step or time cap, the budget runs out
  (`BUDGET_EXCEEDED` stops the run as it does today), or the worker produced neither text nor diff.
  A stop for a cap delivers with `stoppedReason` set and adversary status `incomplete`.
- **A diff over `AGENT_RUN_MAX_GATED_DIFF_CHARS` is not shown to the adversary.** That round is
  recorded as `skipped: diff_too_large`. A delivering run would be refused by the gate anyway, and a
  `deliver: none` run returns with the adversary status `skipped`.
- **The adversary reads the worker's unverified diff.** It comes from the agent's own container, and
  that is acceptable here because the adversary judges quality, not trust. Delivery still re-reads the
  change in the fresh trusted container and gates *that* commit, exactly as today.

### The adversary call

- **The agent.** A new seeded persona, `adversarialReviewer`, inherits its model from `reviewer`
  (Opus by default) and has a prompt for critiquing a task, the worker's text and its diff, with
  `toolKeys: []`. Any launchable agent key may be named as an adversary. Keys on
  `NON_LAUNCHABLE_AGENT_KEYS` are refused, and the agent's own key is allowed (the same prompt on a
  different model is a valid pairing).
- **One call per round.** It is a single `runAgent` call with an output schema and no tools:
  `{ approved: boolean, summary: string, findings: { severity: CRITICAL|HIGH|MEDIUM|LOW, path?: string, title: string, detail: string }[] }`.
  The findings are capped at 30 and each field is bounded in size.
- **The input is fenced as data.** The user message holds the task, the worker's text (redacted, as
  for the run output) and the diff. This is the same pattern as the security gate, and like the gate
  it is a model reading attacker-influenced text (see Limitations).
- **Scope.** The adversary resolves at GLOBAL and ORGANIZATION scope, with the same `agentCtx` as the
  worker. It is recorded in the run's agent-version snapshot.
- **Tracing and cost.** Each call is traced (`agent_run.adversary` activity events, one per round,
  with the verdict and the token usage) and priced at the adversary's own bound spec on the run's
  ledger. `assertModelPricedForUsdCap` runs for both models **before any container exists**.

### Model override

- **Added after resolution.** A helper `withModelOverride(resolved, spec, ctx)` in
  `lib/config/agentResolver.ts` replaces `resolved.model` after `resolveAgent`. It is not a new field
  in the resolver's cache key, so the ~30 s cache can never serve an overridden model to another
  caller. It parses the provider and resolves the credential through `resolveProviderCredential`.
  An Agent credential pin is used only when the pin's provider matches the override; otherwise the
  cascade is used, without the noisy "pin not usable" warning.
- **Reasoning.** The override keeps the Agent's `reasoning` level, which `lib/models.ts` maps per
  provider and ignores where a provider has no such option.
- **Runtime fit.** The harness bind (`HARNESSES.select(...).bind`) sees the **overridden** model, so
  the existing rule "a loop that cannot drive the model fails before any container exists" covers it:
  `claude-code` with a DeepSeek worker fails early. The gateway checks the same thing at launch so the
  caller gets a clear `400 MODEL_RUNTIME_UNSUPPORTED`.

### The allowlist setting

`models.selectableAllowlist` in `packages/shared/src/config/registry.ts`:

| Property | Value |
|---|---|
| Schema | array (max 50) of `<provider>/<model-id>` specs, each validated by `parseProviderModelSpec` |
| Default | `[]` (no launch-time model choice anywhere) |
| `overridableAt` | `TEAM`, `ORGANIZATION` (read with the repository's owning team, as `workspace.agentRunRuntime` is; it holds only spec strings) |
| `writeAccess` | `admin` |
| `runPinned` | `false`. The worker re-checks at run start, the way it re-checks ceilings |

It gates three things: a launch's worker model, a launch's adversary model, and a review preset's
reviewer model. A spec on the list still needs a usable credential and, under a USD cap, a catalog
price. Both are checked before any container exists.

### Data model

- **`Agent`:** `adversaryKey String? @map("adversary_key")` and
  `adversaryRounds Int? @map("adversary_rounds")`, with a CHECK constraint (1..5, or null). Neither is
  inherited along `inheritsModelFrom` (like `harnessProfiles`). Versioned like every other Agent
  field: an edit cuts a new version.
- **`ReviewPreset`:** `reviewerModelSpec String? @map("reviewer_model_spec")`.
- One Prisma migration for both tables. The CHECK goes in that migration's SQL by hand, and the
  generated diff is checked for dropped HNSW/CHECK DDL per the skill.

### Launch surface

`CreateAgentRunBody` / `AgentRunPayloadSchema` gain:

| Field | Meaning |
|---|---|
| `model` | Optional worker model override. Must be on the allowlist |
| `adversary` | Optional `{ model?: string, rounds?: number }`. `model` must be on the allowlist. `rounds` can only **lower** the Agent's default (or the default of 2 when the launch supplies the adversary) |

Rules:

- With no `adversary` field, the run uses the Agent version's pairing, or no adversary if the version
  has none.
- `adversary.model` on an Agent with no pairing adds `adversarialReviewer` on that model.
- **A launch cannot switch off an Agent's adversary.** The pairing is admin governance. This is the one
  open question below.
- **Re-runs** keep the stored `model` / `adversary` and re-validate them against the allowlist as it
  is now.
- **Orchestration children** take the Agent's pairing. The child launch seam does not accept the new
  fields.
- **PR-feedback and review-fix follow-ups** (`prFeedback.ts`, the stored review fix) run no adversary.
  They already answer a review, and `runAgentTaskCore` takes the adversary plan as an explicit input
  that only `runAgentTask` computes.
- **Pause and resume:** the saved state gains `adversaryRound` and the pending findings, so a run that
  pauses in round 2 resumes in round 2.

New refusal codes, at the gateway and again in the worker:

- `MODEL_NOT_ALLOWED`
- `MODEL_RUNTIME_UNSUPPORTED`
- `ADVERSARY_NOT_LAUNCHABLE`
- `ROUNDS_EXCEED_DEFAULT`

`GET /agent-runs/agents` returns each agent's `adversary` default (key and rounds; never a prompt).
`GET /agent-runs/limits?repoId=` returns the allowlist resolved for that repository.

### Output

`AgentTaskCoreResult` and the terminate result gain:

```ts
adversary?: {
  agentKey: string; modelSpec: string; workerModelSpec: string;
  roundsRun: number; roundsAllowed: number;
  status: 'approved' | 'not_approved' | 'incomplete' | 'skipped';
  findings: Finding[];            // last verdict's, bounded
}
```

All of this stays well under the 2 MB Temporal payload limit, because the findings are capped.
`prBody` gains an "Adversarial review" section: approved, or **not approved** with the bounded
findings, with mentions neutralised.

### Review presets

- **Validation.** Preset create and edit (`routes/codeReview.ts`, `shared/lib/codeReview.ts`) accept
  `reviewerModelSpec`, validated against the allowlist resolved at the preset's scope (team presets at
  their team; global presets at GLOBAL only).
- **Into the payload.** `reviewLaunch.ts` copies it into `ReviewRunPayload`, and the review step
  passes it to `runReviewNetwork`.
- **Binding.** `reviewNetwork.ts` binds every persona through `getBoundModel(key)` and then
  `withModelOverride`, so all three personas run on the preset's model with their own prompts and
  skills. The price check before the fan-out covers it.
- **Run time.** The worker re-checks the allowlist. A spec that has since come off the list fails the
  review with `REVIEW_MODEL_NOT_ALLOWED` rather than quietly reviewing on another model.

### Dashboard and CLI

- **Agent library editor** (`components/agents/AgentFormFields.tsx`): an "Adversary" section with the
  agent picker and the round count.
- **Start work → Run an agent** (`components/agentRuns/AgentRunForm.tsx`,
  `web/src/lib/agentRun.ts`):
  - "Worker model" and "Adversary model" pickers, populated from the allowlist and shown only when it
    is not empty;
  - an adversary rounds field;
  - the review screen names both models.
- **Outcome card** (`components/runs/AgentRunOutcomeCard.tsx`): both models, the rounds run, the
  approved / not-approved / incomplete / skipped badge and the findings.
- **Review presets** (`components/ReviewPresetsView.tsx`): a reviewer model picker.
- **CLI** (`packages/cli/src/commands/agent.ts`): `--model`, `--adversary-model` and
  `--adversary-rounds` on `auto-swe agent run`.

## Tasks (one commit each)

1. **`feat(shared): add the selectable model allowlist setting`**: `models.selectableAllowlist` with
   schema tests (bad spec, duplicates, the size cap), and the `docs/configuration.md` entry.
2. **`feat(shared): store adversary pairing on agents and reviewer model on presets`**: the
   schema, the migration with its CHECK constraint, and the Agent library service create/edit/restore
   paths and their API (`agentLibraryService.ts`, `routes/agentLibrary.ts`,
   `routes/agentVersions.ts`). An admin-only write is validated: the key exists and is launchable, and
   the rounds are 1–5. Plus the `docs/agents.md` §1 entity table.
3. **`feat(worker): override a resolved agent's model`**: `withModelOverride` and its credential
   rules, with tests for the cache isolation, pin and provider mismatch, and an unknown provider.
4. **`feat(shared): seed the adversarialReviewer persona`**: `SWE_AGENTS` entry, its prompt, the
   roster lines in `AGENTS.md` and `docs/agents.md` (`yarn docs:check` enforces both).
5. **`feat(worker): run an adversary loop inside agent runs`**:
   - the payload fields and the adversary plan;
   - the loop in `runAgentTaskCore` and the verdict schema;
   - the approval rule, the early stops, the pause state;
   - the trace events, the PR body section and the terminate-result field.
   Tests use the fake workspace: approved first round; approved on revision; not approved after N
   (delivers, flagged); cap hit mid-loop; diff too large; budget stop; resume in round 2; a follow-up
   path runs no adversary; a `claude-code` runtime with a non-Anthropic override fails before a
   container. `runnable.replay.test.ts` must pass with `agent-run.bin` untouched.
6. **`feat(gateway): accept model and adversary on agent-run launches`**: the body schema, the
   allowlist and runtime checks, rounds-only-lower, re-run re-validation, the `/agents` and `/limits`
   additions, and the route tests (including service principals and the orchestration seam ignoring
   the fields).
7. **`feat(worker): run a review preset on its chosen model`**: the payload plumbing, the persona
   binding override, the run-time allowlist re-check and the network tests. The preset write path and
   its tests belong here too, if they were not finished in task 2.
8. **`feat(web): pick worker and adversary models and show the verdict`**: the editor, the launch
   form, the outcome card, the preset picker and the component tests.
9. **`feat(cli): add model and adversary flags to agent run`**: flags, help text,
   `packages/cli/README.md`.
10. **`docs: describe multi-model agent runs`**: a new section in `docs/agent-runs.md`
    (launch fields, the loop, the output, the refusal codes) and its Limitations; `docs/code-review.md`
    for the preset model; `docs/model-configuration.md` with an OpenAI-compatible provider example
    (credential + `apiBase` + catalog price); `docs/upgrade-notes.md` (the migration). Then run
    `yarn workspace @auto-swe/site build`.

## Limitations to record in the living docs

- **The adversary is a model reading attacker-influenced text.** A prompt-injected diff can try to
  argue its way to approval. Approval only shapes the PR body and the badge, never what may be
  published: the push policy and `securityReview` gate are unchanged and still run after it.
- **It sees the task and the change, not the repository.** It cannot check a claim about code outside
  the diff, and it never runs tests.
- **A diff over 300,000 characters gets no adversarial review.** It is not chunked as the code-review
  network does it.
- **Each revision is a new turn with the findings in its prompt.** The worker does not keep its
  earlier conversation, only the files in its container.
- **Bundles do not carry the pairing.** `adversaryKey` / `adversaryRounds` are not in the bundle Agent
  schema, so an exported agent installs without its adversary.
- **The allowlist is not a data-residency control on its own.** Any listed model receives the
  repository's code. Admins list only providers they are willing to send code to.

## Open question

- **Can a launch switch off an Agent's default adversary?** The plan says no: it is admin governance,
  and an `adversary.rounds` of at least 1 is enforced when the version has a pairing. If yes instead, it
  is an `adversary: false` field and one more refusal path to drop.
