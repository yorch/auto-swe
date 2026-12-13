# Evals

Evals measure the **quality of agent output** — something tests cannot do, because the unit tests
mock the LLM. They answer three questions a passing build leaves open: did this prompt or model
change make an agent better or worse, is the review network's judgment calibrated against what
humans actually merge, and has quality drifted since the last change.

Evals are a platform mechanism, not an SWE feature: the engine provides scoring, datasets, and
gating, and SWE ships the first datasets and rubrics as ordinary seed content.

The original RFC — conceptual grounding, the build-vs-buy analysis, and the risk register — is
preserved at [`history/evals-rfc.md`](./history/evals-rfc.md).

---

## 1. The three mechanisms

| Question | Mechanism |
|---|---|
| Has quality drifted? | **Online scoring** — `eval` nodes inside real workflow specs score live runs |
| Is this change a regression? | **Offline harness** — a frozen benchmark dataset, run against a candidate and a baseline agent version with paired statistics |
| Is this change safe at low volume? | **Canary routing** — a deterministic share of real traffic runs on a pinned candidate agent version |

Online scoring and the frozen benchmark are the foundation; both are deterministic and cheap.
Replaying full production history against original repository states is deliberately *not* built —
it depends on snapshot infrastructure that does not exist.

---

## 2. The `eval` node

`eval` is an ordinary workflow node type. It scores a value already in the run context and records
the result:

```jsonc
{
  "type": "eval",
  "target": { "from": "nodes.implement.output.diff" },
  "scorers": [
    { "kind": "gate",  "gate": "runTests" },
    { "kind": "assert", "expr": "$.linesChanged < 500" },
    { "kind": "pii" },
    { "kind": "trajectory" },
    { "kind": "judge", "rubricRef": "code-review-quality" }
  ],
  "judgeAdvisory": true,
  "onFail": "warn",
  "next": "review"
}
```

It dispatches to the `runEvalNode` activity, writes one `EvalResult` row per scorer, and binds its
result at `nodes.<id>.output`:

| Field | Meaning |
|---|---|
| `score` | Aggregate in [0, 1] for `cond` branching: 0 when a floor scorer failed, else the mean of the soft scorers that scored (1 when none did) |
| `floorPassed` | Every floor scorer passed |
| `perAxis` | Each scorer's value, keyed by scorer identity (`gate:runTests`, `judge:code-review-quality`); a scorer that could not score is absent |
| `errors` | Scorers that could not score, keyed by identity, mapped to the reason; `{}` when all scored |
| `decision` | `{ blocked, reason }` — the gate decision below |
| `passed` | `!decision.blocked` |
| `summary` | `eval blocked: <reason>` when blocked, else the reason |

A blocked eval is a failed node. `passed: false` sends it through `onFail` exactly like a failed
gate step: `block` (the default) records the step `FAILED` and fails the run with the summary as the
error, `warn` records it `FAILED` and carries on to `next`, and `{ retry: N }` re-runs the whole node
up to N more times before blocking. Each attempt runs every scorer again — gates re-execute and the
judge makes a new, separately paid call — so a retry only helps a scorer that can flake (a gate
with a flaky test, a judge on a bad day); a deterministic `assert`, `policy` or `pii` failure fails
every attempt. The output is bound in every case, so a `cond` after a `warn`
eval can still branch on `nodes.<id>.output.decision.blocked` or `score`. A spec that routes a
blocked eval with a `cond` sets `onFail: "warn"`; under the default it never reaches the `cond`.

The decision blocks when a floor scorer failed, or — only with `judgeAdvisory: false` — when a
judge scored below `evalJudgeThreshold` (Tier-2 defaults) or could not score at all. Otherwise the
eval passes, and the reason says whether a blocking judge cleared its threshold or the soft axes
were advisory.

### Scorer kinds

| Kind | Family | Fields | What it does |
|---|---|---|---|
| `gate` | floor | `gate`, optional `command` | Executes a real quality gate against the candidate's pushed branch on the repo's executor image. A `command` is code the author wrote: saving it takes the shell authoring role and writes a `WorkflowShellAudit` row ([nl-workflow-authoring.md](./nl-workflow-authoring.md#5-design-notes)); without one it runs what the repository's own gate would — its `gateCommands` entry, else the default for its detected stack ([repositories.md](./repositories.md#detected-stack)), else the built-in; a gate with no command resolves to a failed floor |
| `assert` | floor | `expr` | Evaluates a programmatic expression against the target (`$.`-prefixed paths, the `cond` grammar) |
| `policy` | floor | `riskClass` | Passes when the run's resolved autonomy policy sets that risk class to `auto`; fails on any other action (`require_approval`, which is also what a class the policy does not name resolves to) or when the eval runs outside a run. It never waits for an approval |
| `pii` | floor | — | Runs every active `PII` scanner pattern over the target (JSON-encoded when not a string); passes on no match, fails on a match, an incomplete scan, or a scan that skipped a quarantined pattern |
| `trajectory` | soft | — | Reads the current run's `AgentTrace` rows and scores tool correctness |
| `judge` | soft | `rubricRef` | An LLM judge (`evalJudge`, bound to its own model) scoring against the newest version of the `EvalRubric` whose slug is `rubricRef` |

`rubricRef` is a bare slug; the judge always uses that slug's newest version, so `slug@version` does
not resolve. Saving a spec warns (`RUBRIC_REF_UNRESOLVED`) when no rubric has the slug.

Floor scorers run first and short-circuit the judge when they fail, so a broken diff never costs a
judge call. When a `judge` scorer is present the activity is an LLM activity and is wrapped in
`AgentTracer` + `persistActivityTrace` like every other one. The judge's `EvalResult` row records the
model the call was priced at (`judgeModel`) and its cost (`costUsd`) — the same attribution
`recordLlmUsage` debited to the run, including a call that was paid for and then failed. A judge
that never reached a model (no rubric, an unresolvable agent) records neither.

**A judge that cannot score fails closed only when it is blocking.** A missing rubric, a failed
call, a spent budget, or output with no score leaves the judge with an error instead of a score.
The node output lists it under `errors` and leaves it out of `score` and `perAxis`. Its
`EvalResult` row keeps a neutral placeholder `value` of 0.5 and says so: `rationale` reads
`scorer error: <reason>` and `metadata.error` holds the reason (`rubric not found`,
`judge call failed`, `judge budget exhausted`, `judge returned no score`). The trends endpoint
(`GET /api/v1/platform/evals/trends`) leaves those rows out of its means. With
`judgeAdvisory: false` the error blocks the eval (`judge could not score (...)`) whatever the
threshold; an advisory judge's error does not.

Every `EvalResult` row an `eval` node writes carries the node's recording id in `nodeId`.

The cost estimator prices one `evalJudge` call per `judge` scorer and nothing for an eval without
one: the other scorers call no model.

**The `gate` scorer fails safe.** `runGateStandalone` resolves the SCM clone URL from the run's
connection, checks out the candidate's already-pushed branch (not a fresh branch off the default) on
the repo's `executorImage`, and executes the gate command. Any non-executable path — no linked run, a missing connection or ticket, a clone or
exec error — records `passed: false`. A floor scorer must never green-light unverified code by
silently passing.

That branch is the run's own work branch (`<branchPrefix>/<ticketId>`) unless the node names one with
`candidateRef`, a binding resolved like `target`:

```jsonc
{
  "type": "eval",
  "candidateRef": { "from": "nodes.implement.output.branch" },
  "target": { "from": "nodes.implement.output.diff" },
  "scorers": [{ "kind": "gate", "gate": "runTests" }]
}
```

Name one whenever the code under review is not on `<branchPrefix>/<ticketId>` — which a per-branch
fan-out subtask is not (`<branchPrefix>/<ticketId>/<subtask>`), and a step with its own `branch`
override or a `codeResult.branch` may not be either. A `candidateRef` that cannot be resolved falls
back to the default, and a binding whose path is wrong is reported by `validateSpec` just like
`target`'s, so a mistyped path does not silently score the wrong tree.

Scoring the wrong branch is wrong in **both** directions, and the second is the dangerous one:

- if `<branchPrefix>/<ticketId>` does not exist, the checkout fails and a floor scorer records
  `passed: false` — a failure the change never caused;
- if it exists — an older attempt's branch, or a sibling run's — the scorer runs against *that* tree.
  Its tests may pass, so the eval reports a green gate while verifying code the change never touched.

Leave `candidateRef` off only when the default branch really is the candidate.

---

## 3. Offline harness

`EvalDataset` holds versioned, scope-cascaded `EvalCase` rows; each case carries an `input`, an
optional `reference` (expected tests, golden diff, ideal answer), provenance back to a source run,
and tags. Running a dataset compares a **candidate** against a **baseline**, both given as
`key@version` agent refs, and reports paired statistics with error bars rather than a single number.

`runCaseDefault` resolves each ref in the dataset's tenant — its team and organization, with the
version pin applied — and builds the implementer through the same `buildImplementerTurnRunner` a run
uses, so the runtime, tool keys, skills, MCP binding and step budgets a TEAM or ORGANIZATION
override gives that tenant's runs are what the eval grades. A GLOBAL dataset resolves at GLOBAL
scope. It then runs a bounded TDD loop scoring the golden test's exit code.

**Setup secrets come from a linked repository.** A case's workspace runs the
[workspace setup](./repositories.md#workspace-setup) its pinned commit's `.auto-swe/setup.yml`
defines. A dataset may name one repository (`EvalDataset.setupSecretsConnectionId`, set on the
dataset page or with `PUT /api/v1/platform/evals/:id/setup-secrets-repository` by whoever manages
the dataset (below), audited; a team admin also needs `team.repos.eval-link` on the repository's
team, as the repository's own panel asks); every case's setup — the candidate's workspace, the flake screen and re-validation —
then reads the setup secrets that repository holds. A TEAM dataset may only name a repository of
its own team, and an ORGANIZATION dataset one of a team in its organization; the platform route
refuses others (`REPO_NOT_IN_DATASET_TEAM`, `REPO_NOT_IN_DATASET_ORG`). A team admin gets
`REPO_NOT_IN_DATASET_TEAM` for a repository that does not exist too, so the answer never says
whether another team's repository does; a platform admin gets `404 REPO_NOT_FOUND` for it. From a repository's
**Eval datasets using these secrets** panel, next to its setup secrets, a team admin links or
unlinks the team's datasets and an organization `ADMIN` of the team's organization links or unlinks the
organization's datasets; a platform ADMIN sees both
(`GET /api/v1/repositories/:id/setup/eval-datasets` lists what the caller may link, and is empty,
hiding the panel, for anyone else; `PUT /api/v1/repositories/:id/setup/eval-datasets/:datasetId`
with `{ linked }`, audited). GLOBAL datasets are linked by a platform ADMIN only. With no
repository named, setup runs with no secrets, and a setup that names one fails with
`WORKSPACE_SETUP_FAILED`. Deleting the repository clears the link.

**Who may read and change a dataset.** A platform admin (`platform.catalog.manage`) reads and
changes every dataset — platform-wide, organization and every team's — and the judge rubrics. A
TEAM dataset is also read by every member of its team (`team.evals.read`) and managed by its team's
admins (`team.evals.manage`, a `sensitive` capability: a dataset's golden tests run as code and its
runs spend the team's budget). Reading covers the dataset list and detail, its cases and lesson
corpus, its harness runs, and the results, trends and suite health of them; managing covers
creating and editing the dataset, re-checking its cases, changing a case's stack, its lesson corpus
and import, its setup-secrets repository and starting a run. Platform-wide (GLOBAL) and
ORGANIZATION datasets, and judge rubrics, stay a platform admin's. Every list and aggregate
(`GET /api/v1/platform/evals`, `…/runs`, `…/results`, `…/trends`, `…/suite-health`) is narrowed to
the TEAM datasets of the caller's teams before it counts anything, so another team's dataset, or a
platform-wide one, adds nothing to what a team member sees; for a caller who is not a platform
admin, `results` and `trends` hold only harness rows of those datasets, never a workflow run's
online signals. A dataset, or a harness run of one, the caller may not read answers
`404 DATASET_NOT_FOUND` (`404 EVAL_RUN_NOT_FOUND`), as if it did not exist; one they read but may not
manage answers `403 FORBIDDEN` naming `team.evals.manage`, or `the team is deactivated` for a
deactivated team, whose members still read it. Every check above (`REPO_NOT_IN_DATASET_TEAM`,
`LESSONS_NOT_IN_DATASET_TEAM`, `DATASET_SETUP_SECRETS_LINKED`, `DATASET_CHANGED`, the launch budget
check) applies to a team admin as to a platform admin, and every change is audited the same way.

**A team admin's screening is bounded.** A screen provisions a workspace per case per screen run
and makes no model call, so no budget bounds it. A create from anyone but a platform admin may hold
at most `evals.teamMaxCases` cases (default 200; a platform-admin setting) and answers
`400 TOO_MANY_CASES` above it; a platform admin's create is held only to the API's own limit of
10,000. A team admin's dataset or case re-screen, and a case stack change, answer
`409 SCREEN_IN_PROGRESS` while the dataset's screen (`eval-screen-<datasetId>`) is still running,
and `503` when Temporal cannot say whether it is; a platform admin's are not held.

**Past runs stay with the team they ran under.** A harness run records the team it ran under
(`EvalRun.attributedTeamId`, the dataset's team at launch), and every run read — the runs list, a
run's detail, and the `results` and `trends` built from its rows — follows that team, not the team
the dataset belongs to now. Moving a dataset from team A to team B therefore moves its cases and
lesson corpus to B, while the runs made under A stay readable by A's members and hidden from B's;
B's members read the runs made after the move. A's members keep a run's detail too, including the
dataset's name in it, though they can no longer open the dataset itself. A run with no recorded
team (one older than the attribution, or of a dataset that had no team at launch) follows the
dataset's current team. A dataset made platform-wide takes all its runs with it: a team reads runs
only of a dataset that is still a TEAM dataset.

**A case's repository URL never reads back with credentials.** A private fixture repository is
cloned with the credential written into its URL (`https://x-access-token:<token>@host/…`), the only
way a case authenticates; the harness, the flake screen and re-validation clone it as stored. Only a
platform admin may store such a URL: a create from anyone else whose case URL carries userinfo
answers `400 CASE_REPO_URL_HAS_CREDENTIALS`. Every read (`GET /api/v1/platform/evals/:id` and the
case routes) returns the URL with its userinfo removed, keeping the host and path, to every caller,
a platform admin included, so a stored credential is never shown to the team the dataset belongs to.

**A dataset may belong to a team.** The create body (`POST /api/v1/platform/evals`) and the edit
route (`PATCH /api/v1/platform/evals/:id`, which also changes the name and description) take an
optional `teamId`. Naming a team makes the dataset a TEAM dataset of that team; leaving it unset
keeps it platform-wide (GLOBAL), and clearing a TEAM dataset's team makes it GLOBAL again. A
platform admin may give a dataset any active team or none. A team admin may only name a team they
administer, and never none: they create only TEAM datasets of their teams, and move one only to
another team they administer (`403 FORBIDDEN`, naming `team.evals.manage`, or
`platform.catalog.manage` for no team or a non-TEAM scope; decided before the team is looked up, so
the refusal says nothing about whether it exists). The dashboard's New dataset dialog and the
dataset page's **Team** picker offer accordingly. The team must exist and be active
(`TEAM_NOT_FOUND`, `TEAM_INACTIVE`); a team with a scope other than `TEAM` is refused
(`DATASET_SCOPE_MISMATCH`), and so is a `TEAM` scope with no team (`DATASET_TEAM_REQUIRED`). A
dataset that reads another team's repository's setup secrets cannot move to a new team until the
link is cleared (`REPO_NOT_IN_DATASET_TEAM`), and one that reads any repository's setup secrets
cannot become platform-wide (`DATASET_SETUP_SECRETS_LINKED`): a GLOBAL dataset is linked only from
the platform page, so the repository's team could no longer see or clear the link. Lessons travel
with the dataset, so a dataset whose corpus was imported from repository memory moves only to the
team owning every source repository; one whose source lesson or repository is gone does not move
until its corpus is replaced (`LESSONS_NOT_IN_DATASET_TEAM`). A TEAM dataset likewise imports
lessons only from its own team's repositories (`REPO_NOT_IN_DATASET_TEAM`). The worker decides that
again when it writes the corpus (`replaceEvalLessons`), under a per-dataset lock that a team change
of the dataset also takes, against the dataset's team and the source repositories' teams as they
are then: an import whose dataset or repository changed team after the route's check writes nothing
and answers `409 LESSONS_NOT_IN_DATASET_TEAM`. A TEAM dataset created
with no team becomes GLOBAL when its team is cleared. The edit, the platform setup-secrets link and
the repository panel's link each write only if the dataset still has the team, scope and link they
checked; one that changed in between answers `409 DATASET_CHANGED`. Each change is audited. The dataset list and detail
(`GET /api/v1/platform/evals`, `GET …/:id`) carry `teamId` and `teamName`, and show a team member
only their teams' datasets (above). A team's admins also see its TEAM datasets in its repositories'
**Eval datasets using these secrets** panel, which lists the datasets of that one team.

**A team dataset charges its team.** A dataset's team is what its runs are charged to
(`ownerOfDataset`): every model call of its harness runs writes `AgentTrace.teamId` and the team's
organization, so the spend counts in the team's monthly spend (`teamMonthSpend`) and in its
organization's, and the call is held to the team's monthly USD cap and the organization's. Starting
a run (`POST /api/v1/platform/evals/runs`) checks both caps first, as every launch path does: a team
or organization already at its cap is refused with `402 TEAM_BUDGET_EXCEEDED` or
`402 ORG_BUDGET_EXCEEDED`, before any run row exists. A run that reaches the cap while it is going
stops at its next model call with a non-retryable `BUDGET_EXCEEDED`: before any case completed the
run fails, after one it ends partial with `partial.reason` `team_budget` (below). A dataset with no
team but an organization is checked against that organization's cap alone. A platform-wide
dataset is charged to no team and held to no team cap, and so is a dataset whose team was
deactivated after it was given one: a retired team is charged nothing, and neither is its
organization. Embedding the lesson corpus (`replaceEvalLessons`) is charged to the same owner. The
nightly regression run picks only a GLOBAL dataset with the configured slug (the oldest, when
several share it), so it never charges a team and checks no cap at launch. The harness reads the dataset's team once,
when its activity starts, so changing a dataset's team moves only runs whose harness starts
afterwards; a run already going keeps the owner and the attributed team it read.

**A run is attributed to the team of what it evaluates.** When the harness starts it writes
`EvalRun.attributedTeamId`: the dataset's own team, else the team owning its setup-secrets
repository, else nothing. Every trace row the run's cases write carries the run
(`AgentTrace.evalRunId`), so their security events reach that team's Governance tab
([autonomy-policies.md](./autonomy-policies.md)) as well as the platform feed. Spend is separate: a run's trace rows are charged to the dataset's owner (its team, else its
organization, else nobody), never to a team the run is attributed to only through the setup-secrets
repository.

**Only flake-screened cases are scored.** A case is scored once its reference passed every run of
its flake screen (§4). A case never screened, or whose screen failed, is skipped — as is a case
re-validation quarantined — so a flaky floor cannot move the verdict. Every run's summary carries
`unscreened`: the count and ids of the cases skipped as never screened (`neverScreened`,
`neverScreenedCaseIds`) and as failed screens (`screenFailed`, `screenFailedCaseIds`). The run page
and `auto-swe evals run` print those counts. A run that finds never-screened cases starts its
dataset's screen (§4) before scoring what is already screened, so a dataset screens itself on first
use.

**A run with no screened case is `INCONCLUSIVE`.** When the dataset has cases but none is
flake-screened, nothing is scored and there is no verdict: the run ends `INCONCLUSIVE` — neither
`SUCCESS` nor `FAILED` — and its summary's `inconclusive` names how many cases await screening
(`awaitingScreen`) and how many failed their screen (`screenFailed`). The run page explains it and
`auto-swe evals run` exits 2, as for a run without a verdict. Running again once the screen
finishes gives a verdict. A dataset with no cases at all is not inconclusive; its run is a
`SUCCESS` over nothing.

### Comparing runtimes

Each side of a run can name the implementer runtime it runs on: `candidateRuntime` and
`baselineRuntime` (`mastra`, `claude-code` or `pi`) on `POST /api/v1/platform/evals/runs`, or
`--candidate-runtime` / `--against-runtime` on `auto-swe evals run`. A side that names none runs on
what its agent resolves to in the dataset's scope: the Agent version's own `runtime`, else
`workspace.implementerRuntime` ([agents.md §3.7](./agents.md#37-runtimes-mastra-and-the-harnesses)). Giving both sides the
same agent ref and different runtimes grades one runtime against the other on the same prompt,
model and skills:

```bash
auto-swe evals run golden --candidate=implementer@3 --candidate-runtime=claude-code \
  --against=implementer@3 --against-runtime=mastra
```

The override is a pair of fields, not part of the agent ref. An agent ref (`key` or `key@version`)
names an Agent version and means the same thing in a workflow node, a canary and a run pin, none of
which can honour a runtime; a suffix such as `implementer@3#claude-code` would be accepted by the
grammar everywhere and mean something in only one place. As fields, existing refs are untouched,
the gateway validates the value against the runtime list, and the request is stored on the
`EvalRun` beside the refs.

The override enters `buildImplementerTurnRunner` as pins, in the tiers a production run's own pins
occupy: the agent's per-run runtime pin (`ctx.agentRuntimes`), which wins over the Agent version's
own `runtime`, and the run pin of `workspace.implementerRuntime`. The runtime is still chosen by
`resolveAgentRuntime`, nothing skips it, and a production run is unaffected. A case whose
runner was built on a different runtime than the one requested fails with
`EVAL_RUNTIME_MISMATCH` instead of grading the wrong runtime under the requested name.

Every harness result records the runtime that actually ran, whether or not the run overrode it: the
candidate arm's in `EvalResult.runtime`, the baseline arm's in its `metadata.baselineRuntime`. The
verdict's `summary.runtimes` lists the runtimes each side ran on across the completed cases.

**Cases run in a pinned image.** A case is scored, and its reference screened and re-validated,
in a pinned image, not the operator's configured workspace image, so a score stays comparable with
its history; moving an image re-baselines every score on it and calls for a re-screen. The image
follows the case's `stack` (`node`, `python`, `jvm` or `go`; set when the dataset is created and
changed afterwards on the dataset page or with `PATCH /evals/:id/cases/:caseId`): `node`, and a case
with no stack, run in `EVAL_WORKSPACE_IMAGE`; the others run in a digest-pinned upstream toolchain
base chosen in `evalWorkspaceImageFor`. A case names a stack, never an image, and a stack outside
that set fails the case instead of falling back to node. Those bases carry the language toolchain
only: the JVM base also carries Maven (on the JDK 21 major), a Gradle case brings its own wrapper, a
Python case installs what its golden test needs, and an image without `git` gets one installed when
the workspace starts. Changing a case's stack resets its stability check and takes it out of quarantine (a case is
quarantined when its reference stopped passing, and the wrong environment is a likely reason), since
the case now runs in a different environment, and starts the dataset's screen; the response says
whether that screen started. A screen already running on the old stack cannot record its result into
the case: its writes are conditional on the stack it ran in, as the re-validation's quarantine writes
are. Moving the JVM base onto Maven reset the stability check of every `jvm` case once, in a data
migration, because a screen taken on the bare JDK says nothing about the new image.

**Infrastructure errors throw rather than scoring zero.** A Docker, model, agent, or MCP failure
marks the `EvalRun` `FAILED`; it never records a false `0` that would poison the regression verdict
with infra noise.

**A spent budget ends the run early, not in failure.** A dataset run keeps no `WorkflowRun`, so its
calls are held to the runless cap (`workflow.runlessMaxInputTokens` /
`workflow.runlessMaxOutputTokens`), multiplied by the dataset's case count so the setting reads as
a per-case allowance. When the cap runs out part-way, the harness stops at that case and finishes
the run with a verdict over the cases already paired; the summary carries a `partial` marker
(completed and total case counts, the ids that did not run, the budget message). Run rows from the
API carry `partial: true` for it, and the dataset page's run list and the run page's header badge
read `SUCCESS (partial)` or `REGRESSION (partial)` in amber instead of a plain verdict. `auto-swe evals run` prints the partial line and exits 2 for a partial
`SUCCESS`, so a nightly gate never passes on a prefix; a partial `REGRESSION` still exits 1. A cap
reached before any case completed fails the run. The same early end applies when the organization's
monthly USD cap refuses a call, or the dataset's team's cap does: the summary's `partial.reason`
is then `org_budget` or `team_budget` rather than `budget`, and the run page names the organization
budget or the dataset team's budget.

Execution is durable: `EvalRunWorkflow` runs the dataset on Temporal, so a long benchmark survives
restarts like any other run.

---

## 4. Scheduling and canary

**Nightly regression.** `ScheduledEvalWorkflow` runs on a Temporal Schedule configured per
deployment at `/admin/workflow-defaults`. It runs the GLOBAL dataset with the configured slug, the
oldest when several share it; a team's or organization's dataset with that slug is never picked, and
a slug no GLOBAL dataset has makes the fire a no-op.

**Golden-set re-validation.** `ScheduledRevalidationWorkflow` fans out over datasets due for
re-validation and quarantines cases that have gone stale, so the benchmark does not silently decay
into measuring the wrong thing. A reference run that was killed by a signal or timed out says
nothing about the case, so the case is left as it is — neither quarantined nor restored — using the
same classification as flake screening (below). A quarantined case whose reference passes again is
restored, and
its flake screen is reset to never-screened: it passed its last screen in an older repository
state, so it is scored again only after a new one passes. Managed at `/admin/workflow-defaults`,
with `GET`/`PUT /api/v1/admin/config/revalidation` and a manual trigger endpoint
(`POST /api/v1/admin/config/revalidation/trigger`). The schedule is off by default. Its
`revalidationDatasetSlug` (the `datasetSlug` field of that endpoint) limits a sweep — re-validation
and the screening after it — to the datasets whose slug contains it; unset, a sweep covers every
dataset.

**Flake screening.** A case's reference — its golden test at the pinned commit, in the eval
workspace image the harness scores it in (the one its `stack` names) — is run up to
`evals.flakeScreenRuns` times (setting registry, default 3, GLOBAL only, ADMIN to change) by the
`screenDatasetCasesActivity` activity. The case is marked `flakeScreened` only when every run
passed; the first failing run ends its screen. Either way `flakeRuns` records the configured number
of runs, so `flakeRuns = 0` is a case never screened and `flakeRuns > 0` without `flakeScreened` is
a failed screen (a flaky reference, or one that never passes).

Screening starts itself. `EvalScreenWorkflow` runs under one id per dataset
(`eval-screen-<datasetId>`), and every starter joins a screen already running instead of starting a
second: creating a dataset with cases, an eval run that finds never-screened cases in its dataset
(§3), and an admin re-screen. A running screen reloads the dataset's never-screened cases when it
has worked through them, so a case added or reset while it ran is screened too. A start can still
join a screen whose activity has made its last load, so when the activity returns the workflow
counts the cases still never screened and screens again while any remain, up to five screens per
run; a case that hit an infrastructure error in the run is left for the next one. Every
re-validation sweep also screens each dataset's never-screened cases, one dataset at a time, after
all its re-validations.

A run that could not say anything about the test leaves the case unscreened for the next screen
rather than marking it flaky: a workspace that could not be provisioned or cloned, and a run killed
by a signal or a timeout — the runner's own timeout, or an exit status of 128 and above, such as
137 for the out-of-memory killer, up to 254. Every other non-zero exit, 255 included — what a
test's own `exit(-1)` produces — is a test failure. Each such error is counted on the case
(`flakeScreenInfraErrors`); at the third the case is recorded as a failed screen
(`flakeRuns > 0`, not `flakeScreened`), so a test that always dies stops being retried and shows
as failed. The activity
heartbeats after every reference run, under a five-minute heartbeat timeout. Quarantined cases are
not screened. A screen's result is written only if the case is still unscreened and its repository,
commit and golden test are still the ones it ran. A case's reference cannot be edited through the
API, so a new reference is a new case, which starts unscreened.

**Re-screening.** Whoever manages the dataset (§3) resets its cases, or one case, to never-screened
(`flakeRuns = 0`, `flakeScreened = false`, `flakeScreenInfraErrors = 0`) and starts the dataset's screen with
`POST /api/v1/platform/evals/:id/rescreen` or `POST /api/v1/platform/evals/:id/cases/:caseId/rescreen`,
the re-check buttons on the dataset page, or `auto-swe evals rescreen <dataset-id> [--case=<id>]`.
The reset is audited against the dataset, with how many of the cases were screened, failed their
screen, or were never screened before it. When the screen cannot start (Temporal unreachable) the
cases stay reset, and the next eval run of the dataset or the next sweep screens them. Until a new
screen passes, the harness does not score a reset case.

**Canary routing.** `resolveCanaryConfig()` reads the canary agent key and version from
`WorkflowDefaults`; `shouldRouteToCanary()` hashes the work-request ID (FNV-1a) for a deterministic
split. A routed run is stamped `isCanary` and gets the candidate version applied as an
`agentVersions` override, so its scores are directly comparable to the baseline population.

**Suite health.** Flake rate, stale rate, and judge/human agreement (kappa) are tracked against the
thresholds in the Tier-2 defaults (`evalHealthMaxFlakeRate`, `evalHealthMaxStaleRate`,
`evalHealthMinKappa`, `evalJudgeThreshold`). An unhealthy suite is not a trustworthy gate.
`GET /api/v1/platform/evals/suite-health` returns each dataset's case count, how many cases
re-validation quarantined as stale, how many are flake-screened, and the count of the
non-quarantined cases the harness skips as never screened or failed screens, each with the ids of
the oldest 50 of them, with the three
thresholds, and `/admin/evals` charts the stale rate per dataset against its ceiling. The dataset
page and `auto-swe evals show` mark each case as screened, flaky, or not checked yet.

---

## 5. Data model

| Model | Holds |
|---|---|
| `EvalResult` | One row per scorer — normalized `value`, `passed`, `rationale`, for a judge row the model and cost of its call, and for a harness row the implementer `runtime` the candidate ran on. Indexed for per-scorer and per-day trend queries |
| `EvalDataset` | A versioned, scope-cascaded benchmark |
| `EvalCase` | One case — `input`, optional `reference`, `sourceRunId` provenance, tags, its flake-screen state (`flakeScreened`, `flakeRuns`, `flakeScreenInfraErrors`) and whether re-validation quarantined it |
| `EvalRun` | One execution of a dataset — status, candidate/baseline refs, each side's optional runtime override, aggregate statistics, and the team it is attributed to for governance (`attributedTeamId`) |
| `EvalRubric` | A versioned judging rubric; `code-review-quality` ships seeded |

`EvalResult` joins to `WorkflowRun`, `WorkflowStep`, and `AgentTrace`, which is what turns one-off
verdicts into trends per template, model, and prompt version.

---

## 6. Surfaces

| Surface | Where |
|---|---|
| Dashboard | `/admin/evals`, open to anyone holding `team.evals.read` on a team and showing them only their teams' datasets (§3) — each scorer's daily mean over a 7, 30, or 90-day UTC window or a custom span of up to 366 days, charted by week above 90 days (`since` / `until` on `GET /api/v1/platform/evals/trends`); every captured result, paginated and filterable by scorer and source, linked to the run or harness run it scored; the datasets, each with its team, and New dataset for a team or platform admin; the judge rubrics, with a form to create a global one, for a platform admin only |
| Dataset detail | `/admin/evals/datasets/[id]` — its controls shown only to whoever manages the dataset; the dataset's team (changed after a confirmation that names the budget effect), the cases with their stability (flake-screen) state, a re-check of every case or of one already checked, the lesson corpus with an import from a repository's recorded lessons, and the dataset's harness runs, each side with its runtime override |
| Harness run detail | `/admin/evals/runs/[id]` — the paired verdict, overall and per tag, the runtimes each side ran on, the cases left unscored for want of a passing screen, why a run is inconclusive, and that run's results with the runtime of each |
| Run detail | The eval panel on `/runs/[id]` |
| REST | `/api/v1/platform/evals` (datasets, cases, runs, rubrics, `results`, `trends` — one bounded aggregate per UTC day — and `rescreen`) |
| CLI | `auto-swe evals` — list, show, `rescreen`, and `run` a dataset, optionally on a runtime per side; `results` prints a harness row's runtime |
| Schedules | `/admin/workflow-defaults` — nightly regression (dataset, candidate and baseline refs, cron, and a run-now button) and re-validation cadence |

---

## 7. Key files

| Path | Purpose |
|---|---|
| `packages/shared/src/workflow/spec.ts` | `EvalNodeSchema`, `EvalScorerSchema` |
| `packages/worker/src/activities/runEvalNode.ts` | Node execution, scorer dispatch, short-circuiting |
| `packages/worker/src/activities/evalHarness.ts` | `runCaseDefault`, dataset orchestration |
| `packages/worker/src/activities/evalRevalidate.ts` | Golden-set re-validation and quarantine |
| `packages/worker/src/activities/evalFlakeScreen.ts` | Flake screening of never-screened cases, and what counts as an infrastructure failure |
| `packages/worker/src/activities/evalWorkspaceImage.ts` | `EVAL_WORKSPACE_IMAGE` and `evalWorkspaceImageFor`, the pinned images cases are scored and screened in |
| `packages/worker/src/lib/evalScreenStart.ts` | Starting or joining a dataset's screen from an activity |
| `packages/worker/src/activities/prepareScheduledEvalRun.ts` | Scheduled-run setup |
| `packages/worker/src/workflows/evalRun.ts` | `EvalRunWorkflow` |
| `packages/worker/src/workflows/scheduledEval.ts`, `scheduledRevalidation.ts` | Schedule-driven workflows; the re-validation sweep also flake-screens |
| `packages/worker/src/workflows/evalScreen.ts` | `EvalScreenWorkflow`, one per dataset, started on dataset creation, by an eval run, and by a re-screen |
| `packages/gateway/src/routes/evals.ts` | Admin API |

> End-to-end verification of the Temporal, Docker, and LLM paths requires the full infrastructure
> stack running; the unit suite covers orchestration against mocks.

---

## Dataset lesson memory

Each dataset owns an isolated, static lesson corpus in `eval_lessons`. Production recall,
search, explanation and consolidation do not read this table. Eval recall and its tools do not
read `memory_items`. Whoever reads the dataset (§3) lists the corpus with
`GET /api/v1/platform/evals/:id/lessons`; whoever manages it replaces it with
`PUT /api/v1/platform/evals/:id/lessons` (`{lessons: [{content, failureType, tags}]}`), or snapshot
repository lessons with `POST /api/v1/platform/evals/:id/lessons/import` (`{repoId, limit}`).
Replacement clears a corpus when `lessons` is empty. The maximum is 50 lessons, each at most
5,000 characters. Replacement embeds through the worker's configured embedding helper before
atomically swapping the corpus. Import copies only active, non-quarantined, non-superseded
repository SWE lessons, retaining source IDs as provenance, not live links. Imported lessons are
replaceable just like authored lessons. Authoring requires a connected Temporal worker.

`POST /api/v1/platform/evals/runs` accepts `candidateMemoryMode` and `baselineMemoryMode`
(`on`, `shadow`, `off`), both defaulting to `off`. ON retrieves using the case input, injects the
production memory fence, and binds corpus-backed `searchLessons` and `explainLesson`. SHADOW
performs the same retrieval and traces matches without prompt or tool exposure. OFF does neither.
ON and SHADOW require a nonempty corpus. Retrieval uses the production limit and similarity
threshold with exact cosine ranking. An incompatible embedding model fails clearly.

Launch pins a SHA-256 hash of sorted content/failure-type tuples, including duplicates. The
harness verifies it before executing cases and fails if the corpus changes. It holds the loaded
corpus for the entire comparison. The summary records both modes, the hash and per-arm counts
of cases receiving (or in SHADOW, potentially receiving) at least one lesson. Retrieval traces
include mode, case ID, agent ref, lesson IDs, similarities, and matched/no-match results. Paired
statistics are unchanged. The dataset page lists the corpus; run detail shows modes and hash.
CLI equivalents are `--candidate-memory=on` and `--against-memory=off` on `evals run`.

## 8. Limitations

- **Eval memory is static.** Evals never write lessons back. Scheduled evals remain OFF/OFF.
  Content/failure type are hashed; metadata, embeddings and live model/config settings are not.
  Replacing identical text with different embeddings does not change the hash. A run fails on
  an incompatible embedding model; freeze provider/settings externally for stricter reproduction.

- **A dataset's cases are set when it is created.** The dashboard's New dataset dialog (and the
  dataset create API behind it) takes the dataset with all its cases, each with a prompt, repository
  URL, baseline commit, golden test, optional expectations text, optional `stack` and tags. No
  route adds a case to an existing dataset or edits a stored case's other fields, so a new case
  means a new dataset. A dataset gets a team or none (§3), never an organization: no route sets
  an ORGANIZATION dataset's organization, and the dialog has no per-case judge-rubric reference. A stored case's stack can be changed
  from the dataset page and by the case route, which resets that case's stability check and
  quarantine. The `gate` scorer is unaffected: it runs on the repository's own executor image.
- **Platform-wide and organization datasets are a platform admin's alone.** A team member never
  sees a GLOBAL dataset, including the one the nightly regression runs, nor an ORGANIZATION one;
  no organization role confers either eval capability, so an organization admin has no eval access
  to the organization's teams or datasets through that role. A team lead reads a team's datasets
  but only its admins change them.
- **A team member sees only harness signals on the eval pages.** For anyone but a platform admin,
  the results list and the trends are narrowed to harness rows of their teams' datasets; the online
  signals scorers write on workflow runs stay on each run's own page, and the template filter of
  the trends therefore matches nothing for them.
- **The pages stay under `/admin/evals`.** There is no Evals tab on a team's own page; a team member
  reaches the datasets from the Admin area's Evals entry, which lists every team of theirs together.
- **A team admin's re-screens are bounded in concurrency, not in number.** One screen of a dataset
  runs at a time, but a team admin may start the next as soon as one finishes; there is no per-team
  rate limit on screening, and its workspace time is charged to no budget.
- **A platform admin's scoped token reads only their own teams' datasets.** A personal access
  token with the `read` scope never exercises a platform capability and withholds its owner's
  platform role, so through it a platform admin reads the TEAM datasets of the teams they belong to,
  as any member would, and none of the GLOBAL or ORGANIZATION ones or another team's.
- **A repository's team move is not serialised with a dataset's corpus.** The corpus replacement
  and a dataset's team change share a lock, but moving a repository to another team takes no part
  in it: a corpus already imported from a repository keeps those lessons when the repository moves,
  and only the dataset's next team change (`LESSONS_NOT_IN_DATASET_TEAM`) or a replacement of the
  corpus notices.
- **The launch budget check is best-effort under concurrency.** `POST /api/v1/platform/evals/runs`
  reads the team's and the organization's spend as every launch path does, so runs started together
  read the same total, and a run already going spends until the mid-run guard stops it at its next
  model call.
- **Historical replay is not built.** Replaying real production tickets against their original
  repository states would need snapshot infrastructure the platform does not have. The regression
  gate rests on the frozen benchmark plus online scoring and canary instead.
- **End-to-end paths need real infrastructure.** The unit suite covers orchestration against mocked
  Docker, Temporal, and LLM calls; the harness has not been exercised against a live stack.
- **Only the stale rate of suite health is measured, and only as it is now.** The flake-rate and
  kappa thresholds are set at `/admin/workflow-defaults`, but nothing compares the failed-screen
  share against the flake-rate ceiling or stores a judge/human agreement figure, so there is nothing
  to chart for them; the stale rate is the quarantined share of cases today, with no history, so it
  is a bar per dataset and not a trend.
- **A new case is not scored until it is screened.** Screening a dataset runs up to k workspaces
  per case, one after another, so a run started while its dataset is being screened scores only the
  cases screened so far, and one that finds no screened case is `INCONCLUSIVE`. A dataset whose
  screen could not start (Temporal unreachable) is screened by its next eval run, the next sweep, or
  a re-screen.
- **Trends shift as the screened set grows.** A dataset's runs score whatever is screened when each
  run starts, so successive runs of one dataset can cover different cases — more as screening
  catches up, fewer after a re-screen. Pass rates and per-day means compared across that change
  compare different case sets; compare runs whose `unscreened` counts match.
- **Screening costs up to k reference runs per case.** `evals.flakeScreenRuns` multiplies the clone
  and golden-test time of every new case; a case's first failing run ends its screen. One screen of
  a dataset is a single activity with a four-hour limit; a dataset too large for it is finished by
  its retries and later starts, which skip the cases already recorded. A sweep screens a dataset in
  its own activity, not through the dataset's `EvalScreenWorkflow`, so a sweep and a screen started
  by a run can work on the same dataset at once and run one case's reference twice; only one result
  is recorded. Screens of different datasets are not limited together: each dataset has its own
  workflow, so datasets screened at once provision their workspaces at once; only a sweep screens
  its datasets one at a time.
- **The runner sees only the golden test's exit status.** A dependency install or network fetch
  inside the golden-test command that fails exits like a failing test and marks the case flaky; an
  admin re-screen clears it. In the other direction, a test suite that itself dies on a signal, or
  hangs past the runner's timeout, reads as an infrastructure failure: it is retried by the next
  screens and, after three, recorded as a failed screen, which a re-screen resets. The dataset
  page and `evals show` mark such a case as not checkable rather than flaky. A genuine
  outage of the workspace or registry can therefore fail cases that a re-screen then clears.
- **A failed screen stands until an admin re-screens it.** Nothing re-screens a case on its own once
  its screen is recorded, except re-validation restoring a quarantined case. Changing
  `evals.flakeScreenRuns` does not re-screen cases already screened; a dataset re-screen does.
- **k passes are evidence, not proof.** A reference that fails rarely can pass k runs and be scored;
  re-validation quarantines it later only if it fails on the run re-validation makes.
- **Trend breakdowns cover judge model, agent and runtime, and templates only for online signals.**
  `GET /api/v1/platform/evals/trends` accepts `by=judgeModel|agentKey|runtime` and `templateId`. A
  runtime breakdown sees only harness rows, the one place a runtime is recorded. A template
  filter keeps results of runs of that template, so offline harness rows, which have no run, drop
  out of it; there is no breakdown by prompt version.
- **A runtime override is per run, not per schedule.** The nightly regression schedule passes no
  runtime, so its sides run on what their agents resolve (the Agent's own runtime, else the
  setting); comparing runtimes is a manual `evals run`.
- **Runtime comparisons share a model constraint.** The `claude-code` runtime needs an Anthropic
  model; a side whose agent resolves to another provider fails the run (`HARNESS_UNSUPPORTED_MODEL`)
  rather than scoring zero.
- **A budget-limited verdict covers a prefix of the dataset.** The cap is shared by the whole run,
  so one expensive case can spend another's allowance, and the cases that did not run are the ones
  at the end of the dataset, not a sample. The run's status is still `SUCCESS` or `REGRESSION`, so
  a gate of its own that reads the status alone must check `summary.partial` as well;
  `auto-swe evals run` already does.
- **Some eval-node fields are accepted but not read.** A judge's `baselineFrom`, a trajectory
  scorer's `from`, and the node's `inputs` parse but change nothing: the judge scores the target
  against its rubric with no baseline, the trajectory scorer always reads the current run's own
  traces and reports only tool correctness, and scorers read only `target`. `validateSpec` warns
  (`IGNORED_FIELD`) on each.
- **A retried eval writes a full set of rows per attempt.** `{ retry: N }` re-runs every scorer, so
  each attempt records its own `EvalResult` rows and, with a judge, pays for its own judge call. The
  rows carry the node id but not the attempt, so the attempts of one node are told apart only by
  `createdAt`, and trend means count every attempt.
- **The results list still shows placeholder rows.** Only the trends endpoint excludes a scorer
  that could not score; `GET /api/v1/platform/evals/results` returns those rows with their 0.5
  placeholder and the `scorer error:` rationale.
- **The `policy` scorer reads the run's template, not its target.** It resolves the autonomy policy
  for the run's template and team, so it scores what the run is allowed to do, not the value under
  evaluation.
- **A judge is only as good as its rubric.** Suite health (flake rate, stale rate, judge/human
  kappa) is tracked precisely because an uncalibrated judge produces confident, wrong verdicts —
  check it before trusting a gate.
