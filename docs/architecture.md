# Architecture

How auto-swe is put together. For conventions and implementation gotchas see
[AGENTS.md](../AGENTS.md); for the agent layer see [agents.md](./agents.md); for deployment see
[deployment.md](./deployment.md).

---

## 1. System Context

```mermaid
flowchart LR
    subgraph Clients
        WEB[Web Dashboard\nNext.js :3000]
        CLI[CLI\nauto-swe binary]
        HTTP[HTTP / API\ncurl / CI scripts]
        SLACK[Slack\nslash command + assistant]
    end

    subgraph auto-swe
        GW[Gateway\nFastify :8080]
        WK[Worker\nTemporal poller]
        DB[(PostgreSQL 18\n+ pgvector)]
        TMP[Temporal Server\n:7233 / :8233]
        OBS[Grafana LGTM\nOTel collector]
    end

    subgraph External
        GH[GitHub\nAPI + Webhooks]
        LLM[LLM Providers\nAnthropic / OpenAI / Google\n/ OpenAI-compatible]
        S3[S3-compatible\nArtifact Store\noptional]
        EMAIL[Email\nSMTP or Resend\noptional]
    end

    Clients -->|REST + cookie| GW
    GW <-->|gRPC| TMP
    GW <--> DB
    WK <-->|gRPC| TMP
    WK <--> DB
    WK -->|docker run / exec| WK
    WK -->|GitHub API| GH
    WK -->|LLM calls| LLM
    WK -->|Artifacts| S3
    GH -->|Webhooks| GW
    GW -->|OTLP| OBS
    WK -->|OTLP| OBS
    GW -->|Magic-link email| EMAIL
```

Two invariants shape everything else:

- **The gateway is stateless.** All durable state lives in Temporal and Postgres. It boots without Temporal and connects in the background; until it does, routes that need Temporal answer `503 TEMPORAL_UNAVAILABLE` and `/health` reports `"temporal":"connecting"` ([deployment.md §4](./deployment.md#starting-without-temporal)).
- **The worker drives all execution.** No LLM call ever happens in the gateway.

A third property holds across everything the platform ships, though it is a property of the
activity catalog rather than an enforced boundary: **by default nothing merges a pull request.** No
activity calls an immediate-merge API, and no seeded template merges — the SWE flow opens a PR and
parks, and a Temporal signal bridges the GitHub merge webhook back to the waiting workflow. The one
sanctioned exception is opt-in per repository: in `auto` mode the pull-request evaluator calls
`enablePullRequestAutoMerge`, which asks GitHub to merge later, once GitHub's own branch rules hold
([pr-evaluation.md](./pr-evaluation.md)), and with a second GitHub App configured and a repository's
bot-approval switch on, a low-risk change within strict limits can merge with no human approval
([pr-evaluation.md §16](./pr-evaluation.md#16-bot-approval)). See §10 for where the first part stops being a guarantee.

---

## 2. Package Map

```
packages/
├── shared/      Prisma schema, DB client, shared types, workflow spec + interpreter
├── gateway/     Fastify 5 HTTP API — auth, RBAC, routing, webhooks, admin
├── worker/      Temporal worker — Mastra agents, activities, workflow runners
├── web/         Next.js 16 dashboard — App Router, TanStack Query, Zustand, React Flow
├── cli/         auto-swe binary — REST client + local bundle authoring
└── sdk/         @auto-swe/sdk — bundle authoring helpers
```

### `packages/shared`

| Path | Purpose |
|------|---------|
| `src/db.ts` | Singleton `PrismaClient` — import this everywhere |
| `src/prisma/schema.prisma` | **Authoritative data model** — the Prisma models (see §6) |
| `src/prisma/seed.ts` | Seeds the admin user, default team, sample connection, default template, built-in skills + scanner patterns, and the GLOBAL `Agent` rows |
| `src/prisma/migrations/` | The consolidated `20260618000000_init` baseline (generated from `schema.prisma`) plus the hand-written `20260618000001_custom_constraints_and_indexes` beside it; new changes append their own migration once the schema is deployed |
| `src/skills/` | Built-in skill definitions, one file per skill; `index.ts` exports `BUILTIN_SKILLS` |
| `src/scannerPatterns/index.ts` | `BUILTIN_SCANNER_PATTERNS` — synced at gateway startup |
| `src/lib/syncBuiltins.ts` | Seeded built-in templates, agents, skills, and scanner patterns; idempotent, and never overwrites admin-owned state (see [Versioning and reproducibility](#versioning-and-reproducibility)) |
| `src/lib/skillScanner.ts` | `scanSkillContent(text)` — injection/exfiltration scan of skill text and LLM output |
| `src/lib/crypto.ts` | AES-256-GCM helpers for encrypted credential columns |
| `src/lib/systemConfig.ts` | `resolveXxxConfig()` resolvers for every singleton config table |
| `src/lib/billing.ts` | `currentYearMonth()` — the month-bucket key shared by the worker writer and gateway reader |
| `src/lib/connectionTypes.ts` | Typed registry of supported `Connection.type` values and their metadata |
| `src/lib/outcomePublishers.ts` | Typed registry of outcome publishers (`openPullRequest`, `updateRecord`, `sendMessage`, etc.) |
| `src/lib/workspaceProviders.ts` | Typed registry of workspace provider types (`git_repo`, `document`, `issue_tracker`, `record`, `api_only`) and the connection types each accepts — `document` takes `notion` and `confluence`, `record` takes `zendesk` and `hubspot` |
| `src/lib/integrations/` | Read-only issue-tracker (Jira / Linear / GitHub Issues), knowledge-base (Confluence / Notion) and Figma connectors, fetched at work-request submit time; best-effort, never block a submission. The platform tracker and knowledge-base clients (Jira, Confluence, GitHub Issues) and the admin Jira field detection first pass `checkConnectorBaseUrl`: strict first, with the connector's private-network opt-in waiving only private-address refusals. The worker's per-connection Jira URL uses a narrower same-origin opt-in |
| `src/workflow/spec.ts` | `WorkflowSpec` Zod schema — the node-type union |
| `src/workflow/interpreter.ts` | **Pure DAG interpreter** (`runSpec`) — no Temporal imports; side effects go through `Dispatcher` |
| `src/workflow/expr.ts` | Expression evaluator for `cond` predicates (jsonpath + comparison, no JS sandbox) |
| `src/workflow/stepRegistry.ts` | Step catalog — importable by gateway and web without a worker dependency |
| `src/workflow/templates/ticketToMerge.ts` | The seeded `ticket-to-merge` spec — the global default template |
| `src/workflow/shellImageAllowlist.ts` | Built-in image allowlist + per-team extension |
| `src/workflow/signalSlots.ts` | Maps spec signal names → Temporal signal names |
| `src/workflow/specDiff.ts` | Version diff used by the editor |
| `src/workflow/analytics.ts` | Pure aggregation helpers behind the analytics routes |

### `packages/gateway`

| Path | Purpose |
|------|---------|
| `src/index.ts` | Entry point; also hosts the session-token bridge and `GET /api/v1/auth/providers` |
| `src/plugins/auth.ts` | **Auth middleware** — `requireAuth({ requiredRole, requiredTeamRole, requiredOrgRole })`, role hierarchy |
| `src/plugins/prisma.ts`, `src/plugins/temporal.ts` | Decorate `fastify.prisma` / `fastify.temporal` |
| `src/lib/betterAuth.ts` | better-auth instance — email+password, GitHub/Google OAuth, Okta SSO (OIDC), magic-link, cookie sessions |
| `src/lib/workflowLaunch.ts` | `launchTrackedWorkflow` — the single launch path; every route that starts a run goes through it. Writes the `RunInput` (+ `ActiveWorkflow`, when the launch keeps one) in one transaction, **then** starts the Temporal workflow, deleting the rows if the start fails. The unique index on `ActiveWorkflow.temporalWorkflowId` is the atomic dedup gate, so a run cannot execute without a ledger row to attribute its spend and PRs to. |
| `src/lib/idempotency.ts` | `Idempotency-Key` support for the two generic triggers — hashes the caller's key into a deterministic workflow ID so the dedup gate above has something stable to fire on. `POST /work-requests` reuses only its header schema: it keeps its ticket-derived workflow ID and stores the key on `RunInput` (unique per submitter) instead — see [product overview](./product-overview.md) |
| `src/lib/github.ts` | GitHub webhook HMAC verification + the paginated repository listing behind repo import (plain `fetch`; the gateway carries no Octokit) |
| `src/lib/slack.ts` | Slack request-signature verification + Web API helpers (post a message, publish App Home, open a view) |
| `src/routes/slack.ts`, `src/routes/slack/` | Slack OAuth, slash-command, events, and interactive routes (mounted at `/api/v1/auth/slack`); their logic lives in `src/lib/slack/` |
| `src/lib/launchAuthorization.ts` | `authorizeLaunch` — the one launch decision (repository access, org membership, org monthly cap) every launch path takes |
| `src/lib/orgAccess.ts` | Org membership and monthly-cap checks behind `authorizeLaunch`, plus `assertOrgAccess` / `assertOrgBudget` for handlers that derive their org from the body rather than a route param |
| `src/lib/auditLog.ts` | `writeAuditLog()` — `ConfigAuditLog` rows for every config mutation |
| `src/lib/telemetry.ts` | OpenTelemetry SDK init |
| `src/routes/` | Work requests, workflows, runs, templates, projections, webhooks, epics, connections, teams, users, memory, skills, agent library, tokens, model config, admin, scanner patterns, security events, inbox (HITL), system config, schedules, Slack, organizations, bundles, evals |
| `src/routes/codeReview.ts` | [Code-review API](./code-review.md#api): source-run review launch, review picker, and audited ADMIN preset/attachment CRUD |

### `packages/worker`

| Path | Purpose |
|------|---------|
| `src/index.ts` | Entry — runs `assertConfigReady()`, then starts the Temporal worker |
| `src/workflows/runnable.ts` | **`RunnableWorkflow`** — the generic workflow; wires activity proxies to `Dispatcher` and calls `runSpec` |
| `src/workflows/runnableSteps.ts` | `STEP_EXECUTORS` — one executor per step name, mapping a step node's `config` + `inputs` onto its activity |
| `src/workflows/runnableActivities.ts` | The activity proxies (timeouts and retry policies) the dispatcher and step executors call |
| `src/workflows/runnableContext.ts` | Bounds step records before they enter history; spills oversized run-context values to artifacts at finalization (read back through `GET /workflow-runs/:id/artifacts/:artifactId`) |
| `src/workflows/epicOrchestrator.ts` | **`EpicOrchestratorWorkflow`** — decomposes multi-repo epics, fans out children in dependency order (an epic runs here while `workflow.campaignReconciler` is off) |
| `src/workflows/campaignReconciler.ts` | **`CampaignReconcilerWorkflow`** — works a campaign's database rows toward its goal: delivery, checks, discovery, scheduling, attempt starts through the gateway ([campaigns.md](./campaigns.md#11-the-reconciler)). The older `CampaignWorkflow` finishes the campaigns launched on it |
| `src/activities/executeImplementation.ts` | **Core agent loop** — DinD workspace, clone, implementer agent, TDD loop |
| `src/activities/runReviewNetwork.ts` | Security / domain / performance reviewers in parallel via `Promise.allSettled` |
| `src/activities/qualityGates.ts` | `runLint` / `runTypecheck` / `runTests` / `runBuild` / `runVulnScan` / `runPerfBench` |
| `src/activities/ciFixLoop.ts` | `fetchCILogs` + `executeCIFixImplementation` — CI self-healing |
| `src/activities/workspace.ts` | DinD helpers — `createWorkspace()` returns `{ exec, execCapture, gitAuthed, destroy }`, plus `shellQuote()` |
| `src/activities/decomposition.ts` | `planDecomposition` → `Subtask[]` for fan-out |
| `src/activities/validateContext.ts` | Context validator → `ContextSnapshot` |
| `src/activities/gatherTicketContext.ts` | Context gatherer: the run's tracker ticket (with comments and parent) → a typed digest for `validate` and `implement` |
| `src/activities/commitToMemory.ts` | Memory summarization → `MemoryItem` + embedding |
| `src/activities/createOrUpdatePullRequest.ts` | PR create/update through the SCM provider; idempotent on branch |
| `src/lib/scm/` | `ScmProvider` abstraction and the provider registry (`index.ts`, [below](#source-control-provider-seam)); `github.ts` builds the authenticated Octokit client (the only Octokit in the codebase) and `ciStatus.ts` reads check runs |
|| `src/activities/resolveWorkspace.ts` | Materialise workspace context for a declared `workspaceProvider` |
|| `src/activities/genericActions.ts` | Generic `readSource`/`writeOutcome`/`runTool` activities dispatched by `Connection.type` |
| `src/activities/templates.ts` | Resolves the run's `WorkflowSpec` (cascade + A/B routing); `createWorkflowRun`, `recordWorkflowStep`, `finalizeWorkflowRun` |
| `src/activities/state.ts` | `updateDomainState` and the human-step lifecycle (`createHumanStep`, `resolveHumanStep`, `cancelPendingHumanSteps`) |
| `src/activities/shellStep.ts` | `runShellStep` — ephemeral container, image allowlist, audit write |
| `src/lib/config/agentResolver.ts` | `resolveAgent(key, ctx)` — the sole model/skill/tool resolver |
| `src/lib/config/agentSpec.ts`, `agentRef.ts`, `agentSkills.ts`, `resolver.ts`, `mcpConnection.ts` | Spec composition, `key@version` parsing, skill/tool loading, credential + embedding resolution, MCP URL resolution |
| `src/lib/models.ts` | `getModel(key, ctx)` — shim over `resolveAgent` |
| `src/lib/embeddings.ts` | `generateEmbedding` — resolves `EmbeddingConfig`, enforces 1536 dimensions |
| `src/lib/costTracking.ts` | `recordLlmUsage` — per-call USD metering, OTel span attributes, budget enforcement |
| `src/lib/agentTracer.ts`, `activityContext.ts` | `AgentTracer` + `persistActivityTrace` |
| `src/lib/activityNodeTag.ts`, `src/workflows/nodeTag*.ts` | Spec-node attribution: workflow interceptor stamps a header, activity interceptor reads it |
| `src/lib/scannerPatternLoader.ts` | `makePatternLoader(type)` — 60 s TTL cache factory shared by three scanners |
| `src/lib/shellCommandScanner.ts`, `sensitiveFileScanner.ts`, `codeSecurityScanner.ts` | Runtime scanners (see [AGENTS.md §6](../AGENTS.md#runtime-security-scanners)) |
| `src/agents/` | Mastra agents — implementer, review network, planner, decomposer, pre-write security check, MCP tool loading |

### Source-control provider seam

Everything the execution path needs from a source-control host goes through the `ScmProvider`
interface in `packages/worker/src/lib/scm/types.ts`. Activities never construct a client: they call
`getScmProvider(repoRef)` and `toRepoRef(connection)` from `scm/index.ts`.

- **Dispatch.** `Connection.scmProvider` (default `github`, never null) names the provider.
  `toRepoRef` copies it onto the `RepoRef`, and it is a required input, so a query that selects a
  repository without it fails to compile instead of silently resolving to GitHub. `getScmProvider`
  looks the name up in an explicit registry; `github` maps to `GitHubScmProvider` and is the only
  entry. The registry table is frozen. A test may stand a second provider in beside it
  (`registerScmProviderForTest`, which runs only when `NODE_ENV` is `test` and `VITEST` is set, and
  never replaces a real entry), but the real table is never mutated.
- **No fallback.** A name with no registry entry throws a non-retryable `ApplicationFailure` of type
  `SCM_PROVIDER_UNSUPPORTED` that names it. It never routes to GitHub: that would send another
  host's URL a GitHub credential, and a platform credential never leaves its host. There is no stub
  class standing in for a provider that is not implemented.
- **Who writes the column.** Only the database default does. The gateway's repository create and
  update bodies do not carry it, so a client cannot choose a provider.
- **GitHub-only paths.** The pull-request evaluation refuses any repository whose `scmProvider` is
  not `github` with the same non-retryable failure, whether or not that provider is registered,
  because the rest of that activity (the approver App, host family, branch rules) is
  GitHub-specific. For a GitHub repository it runs through the provider the registry dispatches to.
  One path stays open for a repository whose column changed after the platform armed auto-merge or
  recorded a bot approval there: the skip-and-disarm path (a deactivated or switched-off
  repository, and the `disarm-sweep` trigger) reads the repository as the GitHub repository it was
  and undoes the arming. It makes no call when nothing was recorded. A transient failure (the
  retryable `AUTO_MERGE_DISABLE_FAILED`, a 5xx, a rate limit) is rethrown so Temporal retries it;
  only a standing refusal (a non-retryable error, or a disarm whose read of the pull request was
  refused for good) is logged and swallowed.

**No GitHub credential reaches a non-GitHub repository.** The column is read where the credential
is chosen, not only where the provider is dispatched, because the gateway and the shared lookups
reach GitHub without going through `getScmProvider`. A row whose `scmProvider` is not `github` is
refused at:

- `resolvePlatformCredential` (`shared/lib/githubHostCredential.ts`): `InstallationScopedRepo`
  requires `scmProvider`, and any other value answers scope `scm-provider`, which carries no
  `config`. Every caller (the worker's GitHub client, the gateway's access probe, pull-request file
  reads, PR-feedback reads, the check-run lookup, the startup host check, the shared permission
  lookup) must handle it before it can read a credential. A skill source is not a repository row
  and passes `github`.
- `resolveUserCredential` (`shared/lib/connectionCredential.ts`): selects the column with the row
  and throws `ScmProviderMismatchError`. It does not answer null, because null means "fall back to
  the platform credential".
- `lookupRepoPermission` and `lookupPermissionViaUserCredential` (`shared/lib/repoPermission.ts`):
  answer `host-mismatch` ("could not ask") before any credential is chosen. The launch gate
  (`decideRepoLaunch`, reached by the gateway, the Slack paths and the worker's
  `scheduledFireAuthorization`) refuses with `host-mismatch` before consulting a stored login or a
  saved token.
- The reviewer's write credential (`resolveReviewerWrite`, gateway): reads the mismatch as
  `unusable`, so the pull-request cockpit and the review writes answer that a saved token cannot be
  used instead of failing with a server error.
- Saving a token (`PUT /api/v1/repositories/:id/credential`): selects the column and answers `409`
  `SCM_PROVIDER_UNSUPPORTED` before the token is sent anywhere or stored. Removing a token stays
  open for every row.
- The pull-request evaluation policy route (`PUT /api/v1/repositories/:id/pr-evaluation`): refuses
  `auto` mode and bot approval for such a row with the same `409`, since the worker refuses it at
  run time; turning either off stays open.
- The approver App (`getApproverClient`): throws the non-retryable `SCM_PROVIDER_UNSUPPORTED`
  before reading its configuration, because its host check reads URLs only.
- The worker's GitHub client (`scm/github.ts`): `runToken`, `platformCredential` and
  `launcherToken` throw `SCM_PROVIDER_UNSUPPORTED`, `repoPermission` answers `host-mismatch` and
  `fetchCiLogs` returns an error text.
- GitHub webhook matching: `webhookRepositoryWhere` and the user-event query of the access refresh
  select GitHub rows only, so a same-named repository on another provider is never acted on.
- `mintGitHubCloneUrl` (a setup step cloning a dependency by owner and name) selects GitHub rows
  only.

The repository sweep that refreshes recorded permissions (`syncRepoAccess`) counts a repository its
registry cannot dispatch as skipped, logs it and carries on, so one such row does not stop the
refresh for the repositories after it.

A new provider is a registry entry plus a class that implements the whole interface, and must also:

1. Keep every source invariant (`yarn invariants:check`) true for its file. The SCM directory is
   covered by directory at any depth, so a new file there is subject to the no-bare-`fetch`,
   redirect-policy and no-immediate-merge rules from its first commit, and provider network code
   written outside that directory fails a separate tripwire. Humans merge: the only merge-capable
   call is an opt-in auto-merge that the host completes once its own protection holds, and a
   provider that adds one adds its single file to `IMMEDIATE_MERGE_PROVIDER_ALLOWLIST` in
   `scripts/check-invariants.mjs` deliberately (the allowlist is empty).
2. Keep all of its code in `packages/worker/src/lib/scm/`, including what the gateway needs from
   the host (permission lookups, pull-request reads, CI reads). The gateway and shared code that
   exist today are GitHub's and refuse other providers as above; a provider's gateway-side reads
   belong behind the same guards (`createGuardedFetch`, `redirect` policy), and `yarn
   invariants:check` fails another provider's API paths and SDK imports found elsewhere.
3. Send a platform credential only to its own host family. That needs a host-family analogue of
   `resolvePlatformCredential` and `resolveGitHubToken`'s host guard, so a credential minted for one
   host is refused on another. A per-user token path must keep what `resolveUserCredential` does:
   the `github.userCredentialHosts` allowlist, and the binding to the web and API origins the token
   was verified against, so a repointed repository needs the token saved again.
4. Take repository URLs only through `normaliseRepositoryUrls` and check `repositoryHostsAllowed`
   before any credential is sent to them ([repositories.md](./repositories.md#2-url-overrides-and-approved-hosts)),
   and make every request to an operator-supplied URL through `createGuardedFetch`.
5. Require a non-null `githubUrl` on every non-GitHub row. The repository identity unique index
   (`connections_git_repo_host_org_repo_ci_uidx`, over `COALESCE(github_url, '')` and the
   lower-cased owner and name) does not include the provider, and a NULL URL means the instance's
   GitHub host, so a GitLab row with no URL would collide with, and be read as, a GitHub repository
   of the same name.
6. Settle what `organizationName` and `repoName` hold. A GitLab nested group (`group/subgroup`)
   does not fit the single owner segment that the workflow ID (`eng-<org>-<repo>-<ticket>`), the
   branch name and the clone URL are built from, and the workflow ID is already not unique on its
   own (see `chooseWorkflowId`).
7. Settle what `prNumber` means. The code stores one integer per pull request and builds URLs and
   workflow IDs from it; GitLab's per-project `iid` and its global `id` are different numbers and
   only one can be it.
8. Verify inbound webhooks with a secret stored through the encrypted system-config envelope and
   compared in constant time, bound to the host the secret proves; each provider has its own
   trust model (GitHub signs the body with an HMAC; GitLab sends the secret as a token header), and
   webhook parsing stays in the gateway and maps to the shared domain events. GitHub deliveries
   only ever match GitHub rows.
9. Add the provider's name to the gateway's accepted values for repository create and update, with
   its own host allowlist, in the same change that registers it; until then the API accepts none.

### `packages/web`

| Path | Purpose |
|------|---------|
| `src/app/page.tsx` | Dashboard home — KPIs, "needs attention" queue, recent activity |
| `src/app/runs/[id]/` | Linked investigation workspace — anchored verdict and shared branch/attempt selection across Events, Graph, Timing and Transcript; supporting Overview, Evidence, Activity and Details panels. Graph viewport and trace filters/expansion survive view changes. Events includes exact execution timestamps; replay shows active executions, phases and historically reached step bands. Live elapsed timing and historical playback use `src/lib/runPlayback.ts`; trace linkage uses `src/lib/traceLinkage.ts`. Legacy layout preferences remain readable by the API but do not switch the workspace. |
| `src/app/requests/`, `src/app/approvals/`, `src/app/pull-requests/`, `src/app/tickets/` | Work — requests with their attempts, pending human steps with respond forms, and the pull-request and ticket views |
| `src/app/teams/[slug]/` | The team space — Overview, Work, Automations, Reports, Knowledge, Members, Manage and Settings tabs for one team, taken from the route slug; the team switcher and the sidebar's My teams group link here ([teams.md](./teams.md#3-the-team-space)) |
| `src/app/library/[id]/` | Canvas-first workflow workspace — compact version selector, alternate outline/palette, collapsible edit/read-only node inspection; separate Settings and Versions panels retain the read-only description, triggers, A/B experiments and analytics. Removal is canvas-scoped, confirmed and undoable until another edit. |
| `src/app/{agents,skills,review-presets}/` | Build — agents and the agent library, skills and Review presets; the Workflow library also belongs to Build |
| `src/app/{models,mcp,bundles,connections}/` | Connect — model configuration, MCP connections, bundles, repositories and other connections |
| `src/app/{knowledge,knowledge-bases,lessons}/` | One Knowledge destination with a shared header and role-filtered tabs, retaining each route's URL |
| `src/app/admin/` | Admin — one area with its own sub-navigation (`layout.tsx` renders `components/layout/AdminNav.tsx`): users, organizations, sessions, API tokens, scanner patterns, harness profiles, PR evaluations, autonomy policies and decisions, security events, audit log, user activity, assistant failures, platform settings, workflow defaults, platform review presets, config grants, Slack channels, integrations, GitHub installations, error baselines, evals. The Teams directory, Analytics, Reports, LLM usage and Automations are top-level pages under Teams, Insights and Automations, not Admin pages; `/admin/teams/:id` is still the Admin page of one team |
| `src/lib/navigation.ts` | The page map: sidebar groups, Admin sub-navigation, page titles and breadcrumbs. Old addresses redirect permanently through `LEGACY_REDIRECTS` in `next.config.ts` |
| `src/hooks/` | TanStack Query hooks split by resource domain |
| `src/stores/` | Zustand — `authStore` (identity), `themeStore` (theme and palette preference), `sidebarStore` (persisted desktop collapse preference), `entityTitleStore` (detail breadcrumb titles), `assistantStore` (assistant panel) |
| `src/components/ui/` | Design-system primitives — `Button`, `Input`, `Select`, `Textarea`, `Card`, `Modal`, `ConfirmModal`, `Alert`, `TabBar`, `Pagination`, `PageHeader`, `QueryBoundary`, shaped skeleton placeholders (`LoadingState.tsx`), `FieldWrapper`, `Th`, `Stat`, `StatusBadge`, `ToggleSwitch`, `CopyButton` |
| `src/lib/palette.ts` | Each palette and theme's colours as checked literals, for the SVG contexts that cannot resolve `var()` |
| `src/lib/api.ts` | `ApiClient` — all fetches; no direct `fetch` in components |

**Design system.** Tokens are defined via Tailwind v4 `@theme` in `globals.css`: `ink-*`
surfaces and borders, `paper-*` text, `accent-*` (violet, the primary accent), `accent2-*`
(teal, the secondary accent; in review), and status colours named by role: `success-*`,
`warning-*` (waiting), `danger-*` (failure), `info-*` (running). The accent is reserved for the primary action, the current selection
and keyboard focus; links are body colour with an underline, and status colours only ever mean a
status. The design is flat: solid fills and visible borders, no gradients or glows, and a three-step
radius scale (4px small controls and badges, 8px inputs, buttons and menus, 12px cards and modals).
Two palettes re-point the same token names: navy (the default) and graphite (neutral greys,
`data-palette="graphite"`), each in dark and light (`:root[data-theme='light']`). Both attributes are
set on `<html>` before first paint; users switch the theme from the top bar, the command palette or
the user menu, and the palette from the command palette or the user menu (`stores/themeStore.ts`).
The command palette (⌘K) also searches requests, runs and workflows the user can see, through the
list endpoints' own text filters (`search` on requests, `q` on runs and templates), so the same
visibility rules apply. Those filters match a request's description, ticket ID and launch label
(the title a list shows, which the database derives from the launch payload into
`run_inputs.title`) and a template's name and description.
The root font size is 14px, and every type step
is pinned to whole pixels — `text-2xs` 11px (uppercase labels only), `text-xs` 12px,
`text-sm` 13px, `text-base` 14px, then `text-lg` 16 through `text-5xl` 44px for titles and display
— so components use those steps rather than arbitrary `text-[Npx]` values. Legacy `var(--muted-foreground)` style aliases are bridged for compatibility; new code uses
tokens directly. SVG presentation attributes — Recharts axis ticks, React Flow edge strokes and markers —
do not resolve `var()`, so those read hex literals for the painted palette and theme from
`lib/palette.ts`; `palette.test.ts` parses `globals.css` and fails if a literal drifts from its token
or if any palette's text ramp drops below its contrast floors, and a second guard fails the build if a
component reaches past the theme into a default Tailwind colour scale.

**Data fetching.** All server state lives in TanStack Query (staleTime 30 s, retry 1). Running
workflows poll on an adaptive 3 s interval; terminal-state queries use 30 s. The run page loads its
traces once, then each poll reads the run without traces and only the traces created since the
newest one it holds (`GET /api/v1/workflow-runs/:id/traces?since=`), appending them. A trace's
`createdAt` is the writing worker's clock, at millisecond precision, when it recorded the event — not
when the row committed — so buffering, a slow insert, or a lagging worker clock can commit a row older than one
already read. The cursor trails the gateway's time at the previous tail read (the newest trace, on
the first poll) by 10 s and the page merges by trace id, which covers the common case and lets an
idle run's poll come back empty. For the rest, the tail also returns `total`, the run's trace count read in
the same snapshot as the rows: when the merged set does not match it, that poll re-reads every
trimmed trace instead. The page also re-reads them all once when the run turns terminal. The spec
snapshot is fixed when a run starts, so the page reads it once and every later read passes
`includeSpec=false` — the gateway then leaves the column out of the query — and carries the held
copy over; the flag defaults to true for other callers. Nothing streams: updates arrive on the poll, not as they are written.

Dispatch nodes record a `RUNNING` step before scheduling their activity and update the same
node/attempt row on completion, preserving its start time. The command is Temporal-patched so
existing histories replay with their original command sequence. Agent execution paths flush
buffered traces at most once a second while active; workspace preparation emits start and
completion events before the model loop. A live run opens Events without a node filter. Selecting
a graph node or execution intentionally narrows the evidence until the selection is cleared.
Launch acceptance is separate from worker execution: discovery continues at a slower interval
after a delayed-start warning rather than assuming the worker has started or abandoning the run.

---

## 3. Run Lifecycle

The engine walks whatever DAG the run's `WorkflowSpec` declares — the sequence below is the shape of
the seeded `ticket-to-merge` template, not a fixed pipeline. It is worth reading in full because
it exercises nearly every mechanism (agent activities, sandboxes, gates, signals, memory); a
template that omits half of it is equally valid.

End-to-end, from API call to merged pull request:

```mermaid
sequenceDiagram
    participant Client
    participant Gateway
    participant DB as PostgreSQL
    participant Temporal
    participant Worker
    participant DinD as Docker Sandbox
    participant GitHub

    Client->>Gateway: POST /api/v1/work-requests
    Gateway->>DB: INSERT run_inputs + active_workflows (one transaction)
    Gateway->>Temporal: workflow.start(RunnableWorkflow)
    Gateway-->>Client: {workRequestId, workflowIds}

    Temporal->>Worker: dispatch to task queue
    Worker->>DB: FETCH WorkflowSpec (template version, A/B routing)
    Note over Worker: runSpec(spec, dispatcher) walks the DAG

    Worker->>Worker: validateContext → ContextSnapshot
    Worker->>Worker: executeImplementation
    Worker->>DinD: docker run + git clone + checkout branch
    loop TDD iterations
        Worker->>LLM: implementer agent writes code + tests
        Worker->>DinD: run tests
    end
    Worker->>DinD: docker rm (always, in finally)

    Worker->>Worker: runReviewNetwork (three reviewers in parallel)
    Worker->>Worker: quality gates (lint / typecheck / tests / build)

    Worker->>GitHub: createOrUpdatePullRequest
    Worker->>DB: INSERT pull_requests

    Worker->>DB: UPDATE active_workflows (AWAITING_CI)
    Temporal-->>Worker: await ciPipelineSignal
    GitHub->>Gateway: POST /api/v1/webhooks/ci (check_run completed)
    Gateway->>Temporal: signal ciPipelineSignal

    Worker->>DB: UPDATE active_workflows (AWAITING_HUMAN_MERGE)
    Temporal-->>Worker: await humanMergeSignal
    GitHub->>Gateway: POST /api/v1/webhooks/git (PR merged)
    Gateway->>Temporal: signal humanMergeSignal

    Worker->>Worker: commitToMemory (MemoryItem + embedding)
    Worker->>DB: finalizeWorkflowRun (cost, tokens, org billing)
```

**CI verdicts are matched to a commit, not just to a PR.** The `check_run` handler (reached at
`/webhooks/ci`, and at `/webhooks/git` for an App's single webhook URL) only signals a
run when the tracked pull request is awaiting a verdict *at the head the event describes*
(`ciStatus = PENDING` at that `headSha`). That pairing is what stops a redelivered verdict for an
older commit from resuming a run that has already moved on. `createOrUpdatePullRequest` arms it by
resetting `ciStatus` whenever it moves the head, so a template that waits on `ciPipelineSignal`
**must reach that wait through a `createOrUpdatePullRequest` step**. Every built-in template does.
A hand-authored template that pushes by some other route and then waits on `ciPipelineSignal` gets
its first verdict and silently ignores every later one, failing at the wait's own timeout rather
than at the point of the mistake.

**Multi-repo epics.** `POST /api/v1/epics` starts `EpicOrchestratorWorkflow` instead, or, while `workflow.campaignReconciler` is on and the repositories' teams have campaigns enabled, launches the epic as a planned campaign ([campaigns.md](./campaigns.md#12-epics)); the description below is the epic workflow's. It takes team LEAD or team ADMIN membership of the team that **owns** every repository the epic names, whatever the caller's platform role (`authorizeLaunch` with `requireOwningTeamLead`; a platform ADMIN passes, and a share does not count). A refusal is `403 FORBIDDEN` naming the repositories, in the `reasons` list as `team-lead-required`, and never the owning team. `POST /api/v1/prd-runs` takes the same requirement for the repositories a PRD run names. The epic route is the only path that starts an epic; schedules, automations and the Slack modal start other workflows. The workflow: the planner
agent decomposes the brief into per-repo subtasks (every repository the epic names is in the plan;
the planner only orders them), a dependency graph is built, and each repo's child
`RunnableWorkflow` starts as soon as the repos it depends on have succeeded — it does not wait for
unrelated siblings. The parent reports `PLANNING → FANNING_OUT → COMPLETED/FAILED/CANCELLED`; an
epic with no repos to run is `FAILED`, never vacuously `COMPLETED`. Repos downstream of a failure
are marked `SKIPPED` with a reason rather than silently omitted. An epic whose history began before
event-driven scheduling replays under the earlier wave scheduling (`patched`), where a wave of
ready repos starts together and the next wave waits for all of them. The epic list shows a non-admin the epics
they requested and those with a started child on a repository they can reach, so an epic still in
`PLANNING` is listed only for its requester and ADMINs until its first child starts.

---

## 4. Workflow Engine

Every run goes through the configurable engine. A `WorkflowSpec` is a Zod-validated JSON DAG; a
pure interpreter walks it; a `Dispatcher` is the only seam to the outside world.

```mermaid
flowchart TD
    subgraph shared [packages/shared — portable]
        SPEC[WorkflowSpec\nspec.ts]
        INTERP[Interpreter\ninterpreter.ts\nrunSpec + Dispatcher]
        EXPR[Expression Evaluator\nexpr.ts]
    end
    subgraph worker [packages/worker — Temporal]
        RUNNABLE[RunnableWorkflow\nwires activity proxies → Dispatcher]
        ACTS[Activities]
    end
    subgraph gateway [packages/gateway]
        TMPL[template routes\nCRUD + step catalog]
        RESOLVER[templates activity\nversion + A/B routing]
    end
    subgraph web [packages/web]
        EDITOR[TemplateEditor\nReact Flow canvas]
        VIEWER[WorkflowDag\nread-only run viewer]
    end
    SPEC --> INTERP --> RUNNABLE --> ACTS
    INTERP --> EXPR
    TMPL --> SPEC
    RESOLVER --> SPEC
    EDITOR --> SPEC
    VIEWER --> SPEC
```

### Node types

The spec supports the node types below.

| Node type | Purpose | Key fields |
|-----------|---------|-----------|
| `step` | Dispatch a registered activity | `step`, `inputs`, `next`, `onFail`, `config` |
| `agent` | Run a library Agent by reference | `agentRef` (`<key>` or `<key>@<version>`), `userMessage`, `systemPrompt`, `inputs`, `workspace` (run in a throwaway checkout of the run's repository), `onFail` |
| `mcp` | Call one tool on an `mcp` Connection | `connectionRef` (a literal id, checked against the run's team at run time), `tool`, `inputs`, `onFail` |
| `eval` | Score a value with floor/judge/trajectory scorers, then gate or branch | `target`, `candidateRef`, `scorers[]`, `judgeAdvisory`, `onFail` |
| `set` | Write values into the run context | `values` (path → binding) |
| `cond` | Branch on a boolean expression | `expr`, `onTrue`, `onFalse` |
| `signal` | Await a named Temporal signal with a timeout | `name`, `timeout`, `onReceive`, `onTimeout`, `storeAs` |
| `terminate` | End the run with a status | `status`, `result` |
| `fanOut` | Run a subgraph once per item in an array | `over`, `subgraph`, `join`, `itemKey`, `concurrency`, `onBranchFail`, `exports`, `pluck` |
| `shell` | Run a user-authored command in an ephemeral container | `image`, `command`, `network`, `timeoutMs`, `memory`, `cpus`, `onFail` |
| `containerStep` | Coded capability — an image with a JSON in/out contract | `image`, `command`, `inputs`, `transport` (`stdout`/`ndjson`/`sidecar`), `sidecar`, `onFail` |
| `humanApproval` | Pause for a binary approve/reject | `title`, `description`, `approverCount`, `contextFrom`, `onApprove`, `onReject`, `onRequestChanges` (optional), `onTimeout`, `timeout` |
| `humanDecision` | Pause for a 2–10 option branch | `options`, `description`, `contextFrom`, `storeAs`, `timeout`, `onTimeout` |
| `humanInput` | Pause for a typed form, written back into context | `fields`, `description`, `onSubmit`, `timeout`, `onTimeout`, `storeAs` |
| `humanReview` | Pause for an annotated review of displayed content | `contentFrom`, `description`, `onSubmit`, `timeout`, `onTimeout`, `storeAs` |

Each node type's full field list, output paths, failure behaviour and a complete example are in
[workflow-nodes.md](./workflow-nodes.md).

The four human nodes are handled inside the interpreter: each creates a `WorkflowHumanStep` row,
optionally notifies Slack, then parks on the `hitl_<nodeId>` signal until an inbox or Slack response
arrives, or the timeout routes to `onTimeout`. See [hitl-workflows.md](./hitl-workflows.md).

#### Presentation fields: `group` and `title`

Every node may carry two optional, presentation-only strings. `group` (up to 40 characters) is a
phase label such as `review loop` or `CI loop`; `title` (up to 80) is a name shown in place of the
node id. The interpreter, the worker, the cost estimator and template analytics never read them, and
they are absent on a spec saved without them, so such a spec parses and hashes exactly as it
always did — including inside a signed bundle, whose content hash covers the spec as written. They
are fields, not node types. The four human nodes already carry a required `title` (the approver's
inbox heading, up to 200 characters), so they take only `group`, and their `title` is what the canvas
shows as their name.

`validateSpec` raises an advisory `GROUP_NOT_CONTIGUOUS` warning when the edges between the nodes
sharing a `group` (direction ignored) do not join them into one connected piece, because a card
standing in for members with no edge between them would misdraw the graph. It checks connectedness
only: it does not require a single entry or exit, and a connected group with a path that leaves and
re-enters it passes. Both `group` and `title` are trimmed when a spec is read, so `ci` and `ci ` are
one group, and a value that is not a non-blank string within the limits is treated as absent on read
while the save API rejects it.

Reading is tolerant by design: a stored or bundle-installed spec may carry a `title` or `group` in any
shape, because before these fields existed such a key was ignored. A bad value therefore drops that
field and nothing else, and never fails run creation or hides a run's graph.

#### Plumbing fields: `storeAs`, `onFailure`, `status`, `maxVisits`, `resetVisits`

Five optional fields let a node do the bookkeeping that used to take a node of its own. `storeAs`
copies a dispatch node's output to a context path; `onFailure` routes a node that has finally failed
(thrown error or failed gate, after any `onFail` retry) to a node or ends the run with a status;
`status` sets the domain status on entering any node, before it dispatches; and `maxVisits` with
`onExhausted` sends the entry past the limit elsewhere, counting at `nodes.<id>.visits`; and
`resetVisits` sets the listed nodes' counts back to 0 when the node is entered, before its own count.
The interpreter owns all five, so they are workflow state and replay the same way. Cost estimation reads
`onFailure` and `onExhausted` node ids as the dearer alternative to `next`. Semantics and
gotchas are in [workflow-nodes.md §8](./workflow-nodes.md#8-plumbing-fields).

**Macros** record a piece of the engineering workflow by name and arguments (`uses` on the spec, a
`use` tag on each node it produced) beside the flat nodes. The nodes stay the canonical spec: a write
expands a use into them, a save refuses nodes that differ from a fresh expansion, and the
interpreter, worker and analytics never read the metadata. See
[workflow-nodes.md §9](./workflow-nodes.md#9-macros).

#### Reading a large graph

The same spec is shown three ways, none of which changes it:

- **Canvas.** A card shows the node's `title` (its id when there is none; the id stays in the
  card's tooltip and the inspector) and a badge for its `group`. Bookkeeping nodes (`set` and
  `updateDomainState`) can be folded out of view, and, on the read-only canvases, each contiguous
  group of two or more nodes can be folded into one card with a count. Edges into the group lead
  to the card and each distinct way out of it is drawn as an exit. A group holding a node that
  failed, is running or pending, carries a diff mark, or is selected stays open. Clicking a card, or
  pressing Enter on it, opens that group. A static graph of more than 20 nodes (the library view,
  with no run statuses or diff marks) opens with every group already folded, so it reads as a few
  phases first; a run's graph and a diff open expanded, because folding there would move the layout
  under the viewer. The run recorder names the current step by its title with its phase ("phase 2 of
  5"), and the launch summary lists the template's phases. The editor never folds, because a hidden node is one the
  author cannot change.
- **Outline.** The steps as a list in flow order (a walk from the entry that follows each node's edges
  in order), gathered under their `group` headings, with a status beside each row when a run overlay
  is supplied. Rows are selectable and keyboard-driven: Up and Down move and select, Home and End
  jump, and a heading folds its group. It is offered on the template page, in the run viewer, and as
  a rail in the editor.
- **Inspector.** `title` and `group` are edited in the node inspector; clearing one removes the key.

#### How the built-in templates are written

The seeded templates are flat specs like any other, but they are authored with a set of pure helpers
in `packages/shared/src/workflow/templates/authoring/` that expand when the template module loads:
`reviewLoop`, `ciLoop` (with `waitForCi`), `openPullRequest`, `validatePhase`, `signalGate`,
`policyGatedWrite`, `sourceHead`, and small node factories for status stamps, quality gates, counters
and terminals. A helper returns ordinary nodes under the ids the templates have always used, stamped
with a `group` and `title`; nothing in a stored spec, a run snapshot, or a bundle refers to a helper.
`golden.test.ts` holds every built-in to the flat spec it was seeded as (stored under
`templates/__golden__/`), apart from a short list of intended changes, so a refactor of a helper
cannot alter a template unnoticed. An edit to a template or helper is released like any other change
to a built-in: `syncBuiltins` compares specs key-order-insensitively and appends a new version.

The built-ins that wait on CI handle a failing check in one of two ways, both with the same limit:
the CI fixer runs on the failure logs, and a third failing check ends the run `FAILED` (two fix
attempts). The implementer's fix session pushes its own commit to the branch; the
`createOrUpdatePullRequest` step that follows only re-arms the pull request's CI wait for the new
head, which is what lets the CI webhook match a verdict to it. `agent-reviewed-pr`, `code-and-ci`,
`dependency-update`, `staged-deploy-signals`, `external-approval-gate`, `consensus-review` and `four-eyes`
go straight from the fix back to the CI wait. `ticket-to-merge` instead sends the fixed code
back through its review loop first. `approve-before-pr` only observes CI: both outcomes end the run.
A CI failure therefore spends agent time and tokens before the run can fail. In the engineering
templates, but not in `staged-deploy-signals` or `external-approval-gate`, a CI or review loop that runs out
of attempts stores a lesson about it first ([memory.md §2](./memory.md#2-writing-lessons)).

`consensus-review` and `four-eyes` put CI ahead of their gate, so the gate sees code that is already
green and identical to the pull request head. Both open the pull request (ready for review; the
step has no draft option) and run CI with the fix loop first. `four-eyes` then asks two people, who
see the head commit, the pull request URL, how many rejections came before, whether the code
changed since, and whether the last fix made no change; `consensus-review` then runs its two
reviewers. In `four-eyes` a change request — which needs a written note — goes to a fix (the fix
session pushes, and is told the note), CI again with a fresh two-attempt budget, and both gates
again; a rejection stops the run, and a third change request fails it. In `consensus-review` a
rejecting reviewer does the same through its own loop. Nothing carries over between rounds: each
round creates new pending human steps, so an approval never covers different code. The agent-review
attempts and the sign-off change requests of `four-eyes` are separate budgets of three; in
`consensus-review` the consensus attempts are the one review budget, shared across CI rounds.

A fix that changes nothing makes no commit, so the head stays the one CI already judged and no CI
event can follow. These two templates never wait for one:

- a no-op CI fix counts as a spent attempt and the loop goes round again (fetch logs, fix) until the
  two-attempt limit ends the run `FAILED`;
- a no-op sign-off fix goes straight back to both people for the same code, shown with
  `noChangeMade` true and `changedSinceLastSignoff` false. The rejection was already counted, so
  repeated no-ops end in the same third-rejection `FAILED`;
- a no-op consensus fix goes straight back to the two reviewers, bounded the same way.

#### Limitations

- A CI fix is pushed by the fix session before the step that re-arms the pull request's CI wait runs.
  A verdict that completes in that gap, a few seconds, has no matching head and is dropped by the CI
  webhook, and a signal-mode wait then runs to its 4 h timeout. `ticket-to-merge` can route to
  polling to avoid it; `four-eyes` and `consensus-review` wait on the signal only.
- The pull request in `four-eyes` and `consensus-review` is opened ready for review before any person
  (`four-eyes`) or any reviewer (`consensus-review`) has judged the change. Opening it posts the Slack
  "ready for review" message, syncs the tracker and the knowledge base, and lets GitHub request
  reviewers from CODEOWNERS. A run that ends `FAILED` or `TIMED_OUT` leaves that pull request open:
  nothing in the platform merges or closes pull requests. The SCM layer can open a draft, but no
  activity passes `draft` and there is no step that marks a draft ready, so a draft-first flow is not
  available.
- Only `four-eyes` and `consensus-review` guard a fix that changed nothing. In the other repush
  templates a no-op CI fix leaves the head CI already judged, no new event arrives, and the CI wait
  runs to its 4 h timeout.
- A `humanApproval` itself records no written reason; `four-eyes` asks for one in a separate question,
  and a skipped or timed-out question gives the fix session no detail.
- A group collapses only when it has two or more members and they form one connected piece; otherwise
  it is left open and the contiguity warning says why.
- Collapsing is a read-only canvas feature. The editor shows every node, and offers the outline
  beside its canvas instead.
- `group` and `title` are not part of the natural-language authoring prompt, so a generated draft
  carries none until an author adds them.
- Phases are the distinct `group` labels in breadth-first order from the entry. In a branching
  template that is an approximation of the order a run takes, and a phase on an untaken branch is
  still counted.
- A group is collapsed all at once or expanded one card at a time; there is no per-group collapse
  control on the canvas (the outline folds each heading separately).

### Dispatcher

```
interface Dispatcher {
  dispatchStep({ nodeId, specNodeId?, stepAttempt?, step, config, inputs, ctx, cancellation? }) → Promise<unknown>
  dispatchShell?({ nodeId, specNodeId?, stepAttempt?, node, inputs, ctx, cancellation? })       → Promise<unknown>
  waitSignal(name, timeout, { abandoned? }?)                         → Promise<unknown | undefined>
  recordStep({ nodeId, status, inputs?, outputs?, error?, attempt? }) → Promise<void>
  notifyHumanStep?({ ... })                                          → Promise<void>
  resolveHumanStep?({ nodeId, status })                              → Promise<void>
  isCancellation?(err)                                               → boolean
  patched?(id)                                                       → boolean
}
```

`RunnableWorkflow` implements this by wrapping activity proxies. The dispatch nodes — `step`,
`agent`, `mcp`, `eval`, `containerStep`, and `shell` — cross the activity boundary, and the human
nodes call `notifyHumanStep` / `resolveHumanStep` for their bookkeeping. `set`, `cond`, `signal`,
`terminate`, and `fanOut` are handled internally. Each dispatch carries the node's spec key and the
interpreter's attempt next to the (branch-prefixed) recording id; the dispatcher stamps them on the
activity so every `AgentTrace` it writes names its node (see [agents.md §8.4](./agents.md)). Because the interpreter has no Temporal imports, it runs in tests against a mock
dispatcher, and the gateway can import the step catalog without a worker dependency.

**How a run ends when something goes wrong.** A failure the interpreter raises itself — a blocking
gate's `passed: false`, a fan-out branch that failed under `onBranchFail: 'block'`, the transition
cap, an `over` that is not an array, an expression or executor error — fails the run once, as a
non-retryable `WORKFLOW_SPEC_FAILED` carrying the original message, after the run row is finalized
`FAILED`. An activity failure fails it as itself. A cancellation of the run (`isCancellation`) ends
it `CANCELLED`: it bypasses `onError: 'continue'`, `onFail` and `onBranchFail`, including when it
reaches an activity inside a fan-out branch, where only a sibling's block-mode cancel is a branch
cancellation. `onFail: { retry: N }` does not re-run an attempt whose error is marked non-retryable
(on itself or its cause, as an activity's non-retryable `ApplicationFailure` is); the node fails at
once under block semantics. The interpreter asks `patched(id)` before each of these behaviours, so a
run recorded before them replays as it ran.

A block-mode cancel stops the interpreter waiting on a branch's signal or human wait but leaves the
Temporal condition itself to run out, so the workflow's commands do not change; the wait is told it
was `abandoned`, and a payload that arrives afterwards stays for the next wait on that name instead
of being consumed. A `signal` node keeps its spec `name` inside a fan-out branch, because external
senders address it by that name, so concurrent branches all wait on one slot, and each delivery is
consumed by exactly one waiting branch. The others keep waiting for the rest of their own timeout
rather than taking `onTimeout` (behind `patched('shared-signal-wait-rewaits-on-empty-slot')`, so a
run recorded earlier still takes `onTimeout` at once), and `validateSpec` raises an advisory
`SIGNAL_SHARED_ACROSS_BRANCHES` warning for a `signal` node reachable inside a fan-out whose
`concurrency` is not 1. Step records carry each string input, output and error cut to 8,000 characters
(activity inputs are written to the workflow history); the full values remain in the run context,
which the final snapshot spills to artifacts. A spilled string is replaced by a
`[stored as artifact <id> — <n> bytes]` placeholder, and `GET /api/v1/workflow-runs/:id/artifacts/:artifactId`
returns its text (`{ data: { text, sizeBytes } }`) to a signed-in user who can see the run. It answers
`404 RUN_NOT_FOUND` when the run is not visible, one `404 ARTIFACT_NOT_FOUND` when the artifact is
missing, belongs to another run, is not a `context-overflow` artifact, or is not `ready`,
`413 ARTIFACT_TOO_LARGE` above 24,000,000 bytes (no genuine spill is larger), and
`502 ARTIFACT_READ_FAILED` when the stored bytes cannot be read. The run page turns each placeholder in a result into a button that opens the full text.

`validateSpec` reports `RESERVED_PATH_SEGMENT` as an error when a path the run writes — a `storeAs`,
a `set` key, a fan-out `exports` entry, or a node id (outputs land at `nodes.<id>.output`) — contains
`__proto__`, `prototype` or `constructor`, which the interpreter refuses to write through.

### Versioning and reproducibility

A run freezes its `WorkflowSpec` into `WorkflowRun.specSnapshot` and its resolved agent versions
into `WorkflowRun.agentVersions` at start. Editing a template or an agent afterwards cannot change
what an in-flight or already-completed run did. Template versions are immutable; the active version
is promoted explicitly, and a second version can be routed as an A/B experiment by a deterministic
per-ticket split.

Built-in templates follow the same rule. `syncBuiltins()` runs at every gateway start and creates
a missing built-in template, but on an existing one it never touches `status`, `isDefault` or
`activeVersion`, and never rewrites a version. When a release changes a built-in spec it appends a
new version, and activates it only when the template is still active on the previous built-in
version; a template an admin archived or moved onto their own version keeps that choice, and so
does one running a live A/B experiment (`experimentSplit` above zero): the new version is appended,
a warning names the template, and the admin promotes it when the experiment ends. Template-level
fields (`inputSchema`, `workspaceProvider`) are filled where the row has none, and an admin's edit
is never reverted. A release that changes a built-in `inputSchema` records the outgoing value in
`PREVIOUS_BUILTIN_INPUT_SCHEMAS` (`shared/src/lib/syncBuiltins.ts`), the same way model defaults
are moved: a template whose stored schema still equals one an earlier release shipped (compared
key-order-insensitively) is moved onto the new one, with or without a spec change, but only while
it is active on its latest built-in version and runs no A/B experiment. Any other stored value is
an admin's and stays. A built-in template that stops shipping is listed in
`RETIRED_BUILTIN_TEMPLATES` (`shared/src/lib/syncBuiltins.ts`) with the template that replaces it;
sync then archives its GLOBAL row, but only when it is `ACTIVE`, not the default, running no A/B
experiment, active on its latest built-in version and referenced by no automation, schedule,
template webhook or service principal. Any other row is left as it is and one warning per process
names it and its replacement (and, for a referenced row, the kinds of reference). Rows are never deleted (runs and versions reference them), runs in
flight and pinned versions are unaffected, and the template picker lists `ACTIVE` templates only.
A
built-in version is one with no author (`createdBy` and `generatedBy` both null). The same
create-if-missing rule covers the GLOBAL agents and their skill refs: a ref an admin removed stays
removed, and only a built-in skill the seed has added since the agent was created is attached to an existing agent. The one
change to an existing agent is a model move: an untouched seed whose latest version still carries a
default an earlier release shipped gets a new version on the current default, as
[model configuration](./model-configuration.md) describes. That version copies its predecessor's
refs, so a removal survives it, and the version it replaces is left alone for the runs pinned to it.

### Configuration cascade

Every per-agent config — model, prompt, skills, tools — resolves through five scopes, most specific
first:

```
WORKFLOW_TEMPLATE  →  CHANNEL  →  TEAM  →  ORGANIZATION  →  GLOBAL
```

`CHANNEL` applies only to channel-resident runs, `ORGANIZATION` only when the run's team belongs to
an org, so a deployment using neither behaves exactly like a three-level cascade. There is no
fallback past `GLOBAL`; a missing row throws `ConfigMissingError`, and `assertConfigReady()`
validates every required row at worker boot. Full rules in
[AGENTS.md §6](../AGENTS.md#agents-skills-and-tool-access); the agent layer itself is in
[agents.md](./agents.md).

Operator policy — the tuning knobs that are not agent config — resolves through the same five scopes
via the **setting registry**, which adds an env-var tier and a definition default below `GLOBAL`
rather than throwing, and can freeze a value to a run. See
[configuration.md](./configuration.md).

---

## 5. Authentication

Four independent auth paths on every protected route:

```mermaid
flowchart LR
    REQ[Incoming Request] --> SNIFF{Authorization\nheader?}
    SNIFF -->|Bearer asst_...| ASST[Assistant path\nJWT + route policy]
    SNIFF -->|Bearer ats_...| PAT[PAT path\nSHA-256 hash lookup]
    SNIFF -->|Bearer eyJ...| JWT[JWT path\nHS256 or RS256]
    SNIFF -->|absent| COOKIE[Cookie path\nbetter-auth session\n60s in-memory cache]
    ASST --> RBAC[requireAuth\nrole + team + org checks]
    PAT --> RBAC
    JWT --> RBAC
    COOKIE --> RBAC
    RBAC --> ROUTE[Route handler]
```

| Path | Token format | Storage | Issued by |
|------|-------------|---------|-----------|
| better-auth cookie | HTTP-only session cookie | `sessions` (60 s in-memory cache) | `POST /api/auth/sign-in/*` — email+password, GitHub, Google, magic-link |
| PAT bearer | `ats_<base64url-32B>` | `api_tokens` (hash only) | Settings → API tokens |
| Service principal bearer | `ats_<base64url-32B>` | `api_tokens` (hash only), owned by a `ServicePrincipal` | A team's Manage tab, Service principals section — see [service-principals.md](./service-principals.md) |
| JWT bearer | `eyJ…` (HS256/RS256) | — | `POST /api/v1/auth/session-token`, which exchanges an active session cookie for a short-lived JWT |
| Assistant bearer | `asst_` + a JWT of its own audience | — | `app.auth.signAssistantToken`, for one user and one in-app assistant conversation, 15 minutes |

A service principal's token takes the PAT path but never becomes a user: it sets
`request.principal`, and `requireAuth` refuses it (`401 SERVICE_TOKEN_NOT_ALLOWED`) on every route
that does not declare `config.serviceScopes`. The ones that do are the agent-run and template-run launches and the
run list, read and cancel routes.

A person's token may carry scopes too (`PERSONAL_TOKEN_SCOPES`: `read` and the four `runs:*` service
scopes), chosen when it is created. A token with none keeps its owner's full access. A token with any
is admitted only where one of them applies (`lib/patScopes.ts`): a `runs:*` scope on a route whose
`config.serviceScopes` it covers, and `read` on a `GET` that `lib/assistantPolicy.ts` marks `read`, so
token and secret listings, event streams, bulk exports and OAuth redirects stay closed to it.

`read` covers only what a regular member could read, so an administrator's `read` token does not reach
the administrator's reads (`readScopeAdmits`). The signal is the route's own capability declaration: a
route whose `requireAuth({ capability })` is platform-scoped (the catalog in
`shared/permissions/catalog/platform.ts`) is refused, and a handler-checked route is admitted only when
at least one capability it checks is below platform scope. A route that declares no capability carries
no such signal, so it is refused to `read` until `READ_SCOPE_MEMBER_ROUTES` lists it as a reviewed
member read; a new route is therefore closed to `read` whether or not it is an administrator's. Inside
an admitted route a scoped token never exercises a platform-scoped capability either: `can()` refuses
it and `heldScope()` returns nothing (`lib/authz.ts`), so a route that serves a team, an organization
or the whole platform by query answers a scoped token for its team and organization only.
`patScopes.test.ts` walks the registered routes and fails if `read` admits a platform-gated one.

A scoped token also carries no platform-admin standing. `verifyPatPayload` (`plugins/auth.ts`) gives an
administrator's scoped token the platform role `USER` in `request.user.role`, so every decision that
reads the request's role (`isPlatformAdmin`, `can()`, `heldScope()`, the run and repository visibility
filters, team and organization membership checks) treats the holder as a person with only the team and
organization memberships they hold. An administrator's `read` token therefore reads their own teams'
runs, members and security feed and is refused or filtered on every other team's, as a member's token
is. The launch re-check (`currentLaunchActor` in `lib/workflowLaunch.ts`) re-reads the role from the
database but never raises it above the standing the request acted with. `GET /me/permissions` answers
for the same standing, so a scoped token reports `platformRole` `USER` and no platform capabilities.
Only an unscoped token and a session carry the administrator's standing. MCP read and write tokens
follow the same rule: a bridged call acts as `USER` for an administrator, and only an `mcp:admin` token
on the admin-tier routes keeps the standing ([permissions.md](./permissions.md#asking),
[mcp-server.md](./mcp-server.md#how-a-tool-is-authorized)). An orchestration launched by either kind of
token records it and keeps acting without the standing ([orchestrations.md](./orchestrations.md#8-the-orchestration-token)).

`GET /users/lookup` (the platform user directory) is refused to a `read`-scoped token by design, even
for a team lead: a platform-wide directory is a wider read than any team's data, so adding members
needs an unscoped token or a session.

Any other route answers `403 INSUFFICIENT_SCOPE`, naming the scope that would admit the call, or
`403 SCOPED_TOKEN_NOT_ALLOWED` when no scope would (its message says when the call is a read beyond
the `read` scope); a route stays closed to scoped tokens until it opts in. An admitted call is still the owner's: `request.user` is the person, and the route's capability
check and the handler's own checks apply to them as before, so a scope narrows and never widens. No
scope admits the token routes, so a scoped token cannot list, issue or revoke tokens, and it cannot
reach the session-token bridge (which reads only a session cookie) or the MCP endpoint (which accepts
only OAuth tokens). A stored scope the gateway does not know grants nothing and still makes the token
scoped.

An assistant token acts as its user, with the user's current role, but only where
`lib/assistantPolicy.ts` allows. That table decides, per route, whether the in-app assistant may call
it freely (`read`), only with the user's confirmation (`confirm`), or not at all; a route with no
entry, every `DELETE` and every deprecated alias are refused with `403 ASSISTANT_NOT_ALLOWED`, and so
is every call while `assistant.enabled` is off. A `confirm` call must name, in `x-assistant-action`,
an `AssistantAction` the user confirmed on their own session for exactly that method, URL and body;
the gateway spends it once the body is parsed and refuses the request if it differs. A `confirm` route
may also name body fields the assistant never sends (`ASSISTANT_REFUSED_BODY_FIELDS`; today `isActive` on
the organization `PATCH`): a body carrying one is refused with `403 ASSISTANT_NOT_ALLOWED` before a
confirmation is spent, and the field cannot be proposed. `request.assistant`
tells a handler the call came from the assistant. A token is also refused once the conversation it
was minted for is closed or is not its user's, so closing a conversation revokes every token issued
for it. The assistant never calls, whatever the user may do, a route marked `never` in
`lib/assistantPolicy.ts`; for example one that answers a human step or confirms an action, that
reads, creates or rotates a secret or credential, that manages users, roles, memberships or
permission grants, that deletes, or that starts a workload. The policy file lists every reason. The
assistant explains how to do those in the dashboard instead. The assistant is a dashboard panel only: the Slack
channel assistant and the MCP server keep their own tools, because acting as the invoking user in a shared
Slack channel has no settled identity or confirmation. The design rationale is frozen in
[history/in-app-assistant.md](./history/in-app-assistant.md).

The assistant itself runs in the worker. Each conversation is one `AssistantConversationWorkflow`
(id `assistant-<conversationId>`) that the gateway starts or signals with `signalWithStart` when the
user posts to `/api/v1/assistant/conversations`; it runs one turn at a time and completes after 30
minutes idle. A turn is the `runAssistantTurn` activity: the `appAssistant` agent with read-only tools
— `searchDocs` over the docs the worker image ships, `workflowInventory`, `getPageContext`,
`describeApi` (the registered routes the policy admits, with their schemas) and `callApi` (GET only).
`describeApi` and `callApi` call the gateway over HTTP at `API_INTERNAL_URL` with the turn's
assistant token; `getPageContext` returns the page context the user's message carried; `searchDocs`
and `workflowInventory` read only what ships with the worker. `searchDocs` returns each section cut
to 1,500 characters with its `/docs` link. A section over the cap because of a table is cut by
rows rather than at a character offset — the rows matching the most query terms with the table's
header, the prose before the table, the other rows in table order, then the prose after it, while
they fit — and says how many rows it left out. `workflowInventory`
answers "which node types, registered steps and built-in templates exist, and which templates use
each" from `collectWorkflowInventory()` (`shared/workflow/inventory.ts`), the same data
[workflow-inventory.md](./workflow-inventory.md) is rendered from, so the two cannot disagree. Each
answer carries a `doc` link to cite (node-type and lookup rows also carry their own), and internal
steps are flagged. The reply is written into its
`AssistantMessage` row as the model streams it, and the gateway streams that row to the panel as
server-sent events.

A conversation starts with the first line of its first message as its title
(`AssistantConversation.titleSource` `FIRST_MESSAGE`). Each turn also runs
`nameAssistantConversation` alongside the reply: while the title is still the first message's and
`assistant.generateTitles` is on, the `assistantTitler` agent (no tools; default model
`anthropic/claude-haiku-4-5-20251001`, which an admin changes in the agent library like any other
agent's) reads the user's first message and their latest three — never the replies — and returns a
short title, written as `MODEL`. It may decline when the messages do not yet say what the
conversation is about. A turn tries on each of the user's first three messages and then on the 5th,
10th, 20th and every doubling after, so a conversation that finds its topic late is still named
while one that never does costs a call per doubling. A title the model wrote is not revisited as the
conversation moves on, so it never changes under the user. The reply waits up to 10 s for the title
before it is marked COMPLETE, so the panel, which re-reads the conversation when a reply finishes,
usually shows the title at once.

The user renames a conversation from the panel header or from the history list
(`PATCH /api/v1/assistant/conversations/:id`), which writes `USER`; the model's write is conditional
on `FIRST_MESSAGE`, so a rename made while it works is never overwritten. **Auto** in the rename
field hands the title back (`POST /api/v1/assistant/conversations/:id/title/reset`): the title
returns to the first message's and, while `assistant.enabled` and `assistant.generateTitles` are both
on, the gateway starts `AssistantTitleWorkflow` (id `assistant-title-<conversationId>`; a reset
while one runs joins it), which names the conversation at once whatever its message count. The
response's `naming` says whether it did, and the panel re-reads the conversation every 2.5 s, up to
eight times, until a title other than the first message's appears. The titler's calls are priced
like the turn's, to the same user, and a turn's trace rows carry its reply id.

A reply that fails shows the user a fixed sentence (`error`), and also records the underlying cause
in `AssistantMessage.errorDetail`: the error's name, failure type and message and the first few causes
it wraps, scrubbed of credential-shaped text and the turn's token. It is written by the turn activity
when the turn throws, by `failAssistantReply` when the activity never reported back (a timeout or a
dead worker, which says to look in Temporal), and by the gateway when the turn could not be handed to
the workflow. Admins read it at `/admin/assistant` (`GET /api/v1/platform/assistant/failures`), across
every user and newest first. Opening one failure lists the agent trace rows its turn wrote: kind,
tool or model, tokens, duration, error, and the OpenTelemetry trace id to look up in Tempo. A turn
tags every row it writes with its reply (`AgentTrace.assistantMessageId`), and the view reads them by
that tag; rows written before the tag existed are found instead by the conversation's workflow id,
between the end of the turn before and the failure. The view
never shows what was said: no message text, conversation title, or trace `inputJson`/`outputJson`. The
assistant itself may not call these routes.

A JWT's role claim is not trusted on its own: after verifying the signature, the gateway re-reads
the user's current role and `isActive` flag (behind a 30 s in-process cache), so a demotion or
deactivation applies before the token expires. Changing a user's role or active flag drops that
user's cached sessions and bearer state on the node that made the change at once; other gateway
nodes pick it up when their cache entries expire.

**MCP clients** authenticate against a fourth component, an OAuth 2.1 authorization server that is part
of the gateway: better-auth's OAuth provider and `jwt` plugin, served under `/api/auth/oauth2/*` and
published at `/.well-known/oauth-authorization-server/api/auth`. It issues short-lived JWT access tokens
whose audience is the MCP resource (`{BETTER_AUTH_URL}/api/v1/mcp`), signed with a key distinct from the
REST API's, so a token from one is not valid on the other. A Fastify plugin in front of better-auth
(`mcpOAuthGate.ts`) decides which provider endpoints exist, who may authorize and what a client may
register; the operator switches are the registry settings `mcp.enabled` and `mcp.writeToolsEnabled`. The
tables it uses are the `oauth*` and `jwks` models. Details, and what it does not do, are in
[oauth-setup.md](./oauth-setup.md#the-platform-as-an-oauth-server-for-mcp-clients).

**Authorization** is declarative on the `requireAuth` hook. Platform roles are
`USER < ADMIN`; team roles are `MEMBER < LEAD < ADMIN`. `requiredTeamRole` resolves team membership from a route's team param;
`requiredOrgRole` resolves `OrganizationMembership` from its `:orgId` param and checks
`MEMBER < ADMIN`. An organization `ADMIN` therefore self-serves their own org regardless of platform
role, and a platform `ADMIN` bypasses the org check. Handlers that derive the org from the request
body rather than a route param — every launch path, notably — take the org checks inline through
`authorizeLaunch` instead. Tenant isolation is enforced in the application layer, not by database row policies.

**Run visibility** keys on the run, never on its template: a non-admin sees a run they requested, a
run whose work request targets a repository they can reach, a run of a template their team owns,
a channel-assistant run in a Slack channel their team owns, or a connection-less run a service
principal of their team requested (a principal's run on a repository goes by the repository terms). That one predicate also gates
cancelling a run and resolving its human steps, from the dashboard and from Slack buttons, and it
filters each template's "last run" summary. A run of a GLOBAL template is therefore not visible to
everyone. Every term is an exact relational match, and a multi-repository run is decided per run:
an epic child is reached through its own repository (`WorkflowRun.connectionId`), never through the
epic's shared work request, so a member of one of the epic's teams reaches that team's child and
not the others. A PRD run records its primary repository as its work request's connection, and a
channel run links its channel (`WorkflowRun.channelId`).
What falls outside every term is visible to its requester and platform ADMINs only — see
[`hitl-workflows.md`](./hitl-workflows.md#limitations).

---

## 6. Data Model

`packages/shared/src/prisma/schema.prisma` is authoritative.

```mermaid
erDiagram
    User ||--o{ TeamMembership : "belongs to"
    User ||--o{ ApiToken : has
    User ||--o{ Account : "better-auth"
    User ||--o{ Session : "better-auth"

    Organization ||--o{ Team : owns
    Organization ||--o{ OrganizationMembership : "grants org roles"
    Organization ||--o{ OrgMonthlyUsage : "accrues billing"

    Team ||--o{ TeamMembership : has
    Team ||--o{ Connection : owns
    Team ||--o{ WorkflowTemplate : owns
    Team ||--o{ Agent : configures

    Connection ||--o{ ActiveWorkflow : tracks
    Connection ||--o{ PullRequest : has
    Connection ||--o{ MemoryItem : learns
    Connection ||--o{ RunInput : targets

    RunInput ||--o| ContextSnapshot : captures
    RunInput ||--o{ ActiveWorkflow : drives
    RunInput ||--o{ WorkflowRun : records

    WorkflowTemplate ||--o{ WorkflowTemplateVersion : versions
    WorkflowTemplate ||--o{ WorkflowRun : spawns
    WorkflowTemplateVersion ||--o{ WorkflowShellAudit : audits

    WorkflowRun ||--o{ WorkflowStep : contains
    WorkflowRun ||--o{ WorkflowArtifact : stores
    WorkflowRun ||--o{ AgentTrace : traces
    WorkflowRun ||--o{ RunEvidence : records
    WorkflowArtifact ||--o| RunEvidence : backs

    ActiveWorkflow ||--o{ PullRequest : opens
    ActiveWorkflow ||--o{ MemoryItem : generates

    Agent }o--|| ProviderCredential : uses
    Agent ||--o{ AgentSkillRef : "has skills"
    EmbeddingConfig }o--|| ProviderCredential : uses
```

| Group | Models | Purpose |
|-------|--------|---------|
| Identity | `User`, `Account`, `Session`, `Verification` | better-auth sessions, PATs, the JWT bridge; `User.preferences` JSONB holds per-user UI settings (run-detail layout, last team and pinned team slugs; the slugs are hints, never checked against membership) |
| Auth tokens | `ApiToken`, `ServicePrincipal` | `ats_*` bearer tokens, owned by a user or by a team's service principal; only the hash is stored. A service principal carries its repository and template allowlists and its own limits |
| Tenancy & RBAC | `Organization`, `Team`, `TeamMembership`, `OrganizationMembership` | `Organization` is the top-level tenant; every `Team` nests under one. `OrgRole` is organization `ADMIN` / organization `MEMBER` |
| Connections | `Connection` | Typed binding to an external system. `type` is validated against the runtime registry in `@auto-swe/shared/lib/connectionTypes` (`git_repo`, `issue_tracker`, `notion`, `confluence`, `zendesk`, `pagerduty`, `pagerduty_events`, `hubspot`, `slack_workspace`, `http_api`, `mcp`). `type='git_repo'` carries repo coordinates, default branch, and gate commands; other types store type-specific settings in `config`. Token-based connection types may store an AES-256-GCM encrypted API token (`apiKeyCiphertext`/`Nonce`/`AuthTag`/`Version`). Git-identity columns are nullable for non-git types, and git uniqueness is a partial unique index scoped to `type='git_repo'` |
| Repository sharing | `ConnectionTeamShare` | A further team, in the owning team's organization, whose members may see and launch on a repository; the owning team keeps management. See [repositories.md](./repositories.md) |
| Per-user credentials | `ConnectionCredential` | One user's own encrypted GitHub token for one repository, bound to the origins it was verified against and used only for runs that user launched (`WorkflowRun.launchedById`). See [user-github-credentials.md](./user-github-credentials.md) |
| Work | `RunInput`, `ContextSnapshot` | `RunInput.payload` is the generic request body, validated against the template's `inputSchema`. The in-memory `RunRequest` type is the base for domain-specific requests such as `RepoWorkRequest`; `ContextSnapshot` is an SWE satellite keyed by run |
| Execution state | `ActiveWorkflow`, `PullRequest` | Temporal ↔ DB state sync |
| Workflow engine | `WorkflowTemplate`, `WorkflowTemplateVersion`, `WorkflowRun`, `WorkflowStep`, `WorkflowArtifact`, `WorkflowShellAudit` | Versioning, run tracking, artifact storage, shell audit |
| Observability | `AgentTrace` | Per-activity tool-call / LLM-response / activity-event rows |
| UI evidence | `RunEvidence` | One screenshot, video, trace or log attached to a run, backed 1:1 by a `WorkflowArtifact`; carries kind, source (`uiVerify` or `agent`), workflow node, attempt, caption, page URL and image dimensions. Read through short-lived user-bound links ([ui-validation.md](./ui-validation.md)) |
| Agent transcripts | `AgentTranscript`, `AgentTranscriptPart`, `TranscriptAccessLog` | One transcript per activity attempt, its gzipped NDJSON parts (each a `WorkflowArtifact` with a sha256), and the audit trail of who read, exported, verified or held them. See [transcripts.md](./transcripts.md) |
| Memory | `MemoryItem`, `LessonFlag` | pgvector semantic memory, 1536-dim with an HNSW index; `scope` partitions domains (`swe-lessons`, `channel-memory`); `entityType`/`entityId` are written alongside the repo and channel columns, but every reader filters on `repo_id`, `channel_id`, `team_id` or `org_id`; a `LessonFlag` is one reader's report that a repository lesson is wrong |
| Agent config | `Agent`, `AgentSkillRef`, `Skill`, `SkillRevision`, `SkillSource` | Versioned agents scoped GLOBAL / ORGANIZATION / TEAM / CHANNEL / WORKFLOW_TEMPLATE, joined to skills via `AgentSkillRef` |
| Plugins | `HarnessProfile`, `HarnessProfileVersion`, `MarketplaceSource`, `PluginEnablement`, `PluginMcpMapping` | Approved Claude Code plugins as immutable, content-hashed profiles with a hook switch and update tracking; tracked plugin marketplaces; team enablement; administrator mappings of a plugin's HTTP MCP servers to `mcp` Connections, relayed to the agents bound to the plugin. An `Agent` binds a list of profile names (`Agent.harnessProfiles`). See [harness-profiles.md](./harness-profiles.md) |
| Model config | `ProviderCredential`, `EmbeddingConfig`, `ConfigAuditLog` | Encrypted keys, embedding singleton, config audit trail |
| System config | `GitHubConfig`, `SlackConfig`, `WorkflowDefaults`, `IssueTrackerConfig`, `KnowledgeBaseConfig`, `FigmaConfig` | Singletons (`id='default'`) with encrypted secrets and env-var fallback. Sign-in credentials (Google, Okta, GitHub OAuth) and artifact storage are environment-only; workspace sizing is an environment default that the `workspace.memory` and `workspace.cpus` settings override per team, organization or template — see [configuration.md](./configuration.md) |
| Per-host webhook secrets | `GitHubHostWebhookSecret` | One GitHub Enterprise host's encrypted webhook secret, keyed by lowercase `host[:port]` and used only for deliveries naming that host in `X-GitHub-Enterprise-Host`. Platform infrastructure, not tenant-scoped. See [repositories.md](./repositories.md) |
| Per-host platform credentials | `GitHubHostCredential` | One non-instance GitHub host's encrypted PAT and/or GitHub App (id and private key), keyed by the lowercase `host[:port]` of its host family. A repository on that host is reached with this set and never the instance's. Platform infrastructure, not tenant-scoped. See [repositories.md](./repositories.md) |
| Billing | `OrgMonthlyUsage`, `ChannelMonthlyUsage`, `ChannelBudgetHold` | Monthly cost/run/token aggregates keyed by `(scope, yearMonth)`; a hold row is one turn's outstanding claim on a channel's remaining budget |
| Channel assistant | `SlackWorkspace`, `SlackChannel`, `SlackChannelMember`, `ChannelThreadSession`, `ChannelOpenItem` | See [channel-assistant.md](./channel-assistant.md) |
| Evals | `EvalDataset`, `EvalCase`, `EvalRun`, `EvalRubric` | See [evals.md](./evals.md) |
| Distribution | `InstalledBundle` | Installed bundles as a managed base layer |
| Scanners | `ScannerPattern` | DB-backed regex patterns across the scanner pattern types |

**Billing idempotency.** `finalizeWorkflowRun` performs the run-denormalize update and the
`OrgMonthlyUsage` increment-upsert in one transaction, and only the write that sets `endedAt`
bills, so a Temporal activity retry cannot double-count. `runsCompleted` counts only `SUCCESS`; cost
and tokens accrue for every terminal status. A dashboard cancel that Temporal accepts sets a
`RunnableWorkflow` run `CANCELLED` and leaves `endedAt` null: the workflow's cancellation path then
finalizes it in a non-cancellable scope, keeping `CANCELLED` whatever outcome it reports, and bills
everything the run spent — what it spent while stopping included. A channel turn (the global
Channel Assistant template) finalizes in a cancellable scope, so the cancel would reject its
finalization; the cancel ends it directly, which costs the org cap nothing because channel turns
bill their channel, not an org. A cancel that finds no execution left to stop leaves a non-channel
run for the run reaper (§8), which finalizes and bills it; a channel turn is ended by the cancel
itself. `Organization.monthlyBudgetUsdCents` caps monthly spend —
every launch path returns `402 ORG_BUDGET_EXCEEDED` once the month's spend meets the cap. The
refusal names the state, never the cap: the amount is an organization ADMIN's to read.
The launch paths — work requests and their re-runs, epics, PRD runs, schedules, template runs and
the Slack run modal — take one decision, `authorizeLaunch` (`gateway/src/lib/launchAuthorization.ts`):
repository access, then membership of every org the launch spends against, then each org's cap.
A launch with no connection that spends against an org — a template run or template webhook call
(the template team's org), a service principal's template run (its own team's org), a team
automation (the team's org) — records that org on the request as `RunInput.billingOrgId`, so the run
is billed to, counted under and capped by the org its launch was gated against, and records the
team the same decision held to its own cap as `RunInput.billingTeamId`, the last source of the run's
attributed team. A re-run reuses the
request, and so the org: a connection-less re-run is gated against the org the request is charged
to — for a service principal's run, the principal's team's org, so the person re-running it must be
a member of that org. A request charged to no org (its connection or org was deleted, or its
template had no team when it launched) is gated against its template team's org, as a fresh launch
is, and that org is recorded on the request in the transaction that writes the re-run's ledger row.
The spend the cap reads is `orgMonthSpend` (`@auto-swe/shared/lib/billing`): `OrgMonthlyUsage`, plus
what each unfinalized run billed to the org has accrued so far (its own ledger row, or its trace
rows when it has none), plus this month's trace rows of runless workflows attributed to the org.
An in-flight run counts whenever it started, because finalization bills it to the month it ends in,
and "in flight" means `endedAt` is null — a cancelled run counts there until it finalizes.
All three are read in one REPEATABLE READ snapshot, so a run finalizing at that moment is counted
on exactly one side. When the connection pool cannot start that transaction in time (Prisma
`P2028`), the same reads run without the snapshot rather than failing the launch: a run finalizing
during them then counts twice or not at all, which is off by one run rather than every in-flight
run. The scheduled-fire check reads the same figure, and the org budget endpoint
returns it as `currentMonthSpend` beside the finalized `currentMonthUsage`. The cap is still
best-effort under concurrency: launches that arrive together see the same total.
A run already going meets the cap too: `assertBudgetAvailable` also reads `orgMonthSpend` for the
run's organization (found as billing finds it: the work request's connection, else the run's own
connection, else — only when the run has no connection — the ledger row's repository, else the org the request was charged to at launch, else — for a workflow with no run — its spend owner) and refuses the next model call with a non-retryable `BUDGET_EXCEEDED` once spend
reaches the cap. That read goes through a per-org cache of one config-cache window (30 s), holding
the cap and the spend together, so a refusal clears within a window of the cap being raised.
The cap and org membership are managed at `/api/v1/platform/organizations/:orgId/budget` and
`/members`. Reading the cap and the spend in dollars (`GET …/budget`, and the budget fields of
`GET /api/v1/platform/organizations` and `GET …/organizations/:orgId`) takes an organization ADMIN, or platform
ADMIN. Any org member reads `GET …/organizations/:orgId/budget/status`: a state (`no_cap`, `ok`,
`alert`, `projected_over`, `over`), the percentage used and the alert threshold, with no amount
([teams.md](./teams.md#the-budget-meter)). `currentYearMonth()` in `@auto-swe/shared/lib/billing` is the shared month-bucket key,
so the worker writer and the gateway reader cannot disagree about which month a run lands in.

---

## 7. Infrastructure

```mermaid
flowchart LR
    subgraph docker-compose.infra.yml
        PG[(postgres\npgvector/pgvector:pg18\n:5432)]
        PGTMP[(postgres-temporal\nno host port)]
        TMPSETUP[temporal-setup\nadmin-tools, one-shot]
        TMP[temporal\nserver :7233]
        TMPNS[temporal-setup-namespace\none-shot]
        TMPUI[temporal-ui\n:8233]
        GARAGE[garage\n:9000 S3 API\nprofile: objectstore]
        TMPSETUP --> PGTMP
        TMP --> TMPSETUP
        TMPNS --> TMP
        TMPUI --> TMP
    end

    subgraph docker-compose.app.yml
        GW2[gateway :8080]
        WK2[worker]
        WEB2[web :3000]
        OTEL[otel-lgtm\nGrafana :3001 / OTLP :4317,:4318]
        GW2 --> PG
        WK2 --> PG
        GW2 -->|gRPC| TMP
        WK2 -->|gRPC| TMP
        WK2 -->|artifacts| GARAGE
        WK2 -->|DOCKER_HOST tcp| DBR[docker-policy-broker]
        DBR -->|separate internal network| DSP[docker-socket-proxy]
        DSP -->|/var/run/docker.sock| HOST[Docker daemon]
        GW2 --> OTEL
        WK2 --> OTEL
        WEB2 --> GW2
    end
```

`docker-compose.app.yml` is an overlay — it references infra services and is not runnable
standalone. The worker creates workspaces through the repo-owned `docker-policy-broker`, then HAProxy (`docker-socket-proxy`), which alone mounts `/var/run/docker.sock`. The worker cannot reach HAProxy's separate internal network. The broker validates methods, canonical/versioned paths, queries, bounded duplicate-free JSON and container profiles; injects private ownership labels; and permits only owned container, exec and volume operations. Its private persistent state reconstructs ownership and retains exec IDs and root phase state across restart. It serves nothing until reconstruction succeeds. Arbitrary host binds, privileged mode, devices, host namespaces, unconfined security options and unsafe runtime overrides are refused. Helper profiles have narrow capability sets and owned namespace targets; the hosts writer's sole bind is derived independently from daemon inspection. Images use operator-configured repository patterns, with exact helper references. See [deployment](./deployment.md#0-what-youre-deploying) for configuration and limits. Root exec admission is a phase-state heuristic (before the first non-root exec, or on already-root containers), not proof of execution provenance. A worker-selected profile is never proof of trusted intent. The artifact
store is one of three: an S3-compatible bucket (the bundled Garage, behind the `objectstore` compose
profile, or any hosted provider via `ARTIFACT_S3_ENDPOINT`), a mounted directory (`ARTIFACT_FS_DIR`,
single host, read by the gateway and written by the worker), or Postgres inline blobs as the fallback
when neither is configured. `ARTIFACT_WRITE_BACKEND` picks the writer when more than one is set up;
reads dispatch on the row's recorded backend, so a switch does not orphan old artifacts. See
[deployment.md §5c](./deployment.md).

---

## 8. Observability & Cost

Every worker LLM call is wrapped in an OpenTelemetry span, exported over OTLP to the Grafana LGTM
stack. Every activity attempt is itself wrapped in an `activity.<type>` span by a worker activity
interceptor (`lib/activitySpans.ts`), so an attempt's `llm.*` spans share one trace, and its
`temporal.workflow_id` attribute finds a run's traces in Tempo. The same trace ID is what
`AgentTrace.otelTraceId` records, which is how the run viewer links an LLM call to Tempo.

**Agent transcripts.** Every activity attempt records its model traffic at full fidelity into
gzipped, hash-chained transcript parts — see [transcripts.md](./transcripts.md).

**Trace propagation.** A run has a workflow span, and its activities hang off it. The workflow span
is a child of whoever started the run, so the hierarchy is starter → workflow → activity. None of it
loads OpenTelemetry into the workflow isolate:

| Hop | Where | What it does |
|---|---|---|
| Start | `traceContextClientInterceptor` (`shared/lib/temporalTracing.ts`), on the gateway's Temporal client and the worker's own | Writes the active W3C context (`traceparent`, `tracestate`) into an `x-auto-swe-trace` header on every workflow start and signal-with-start, and — on the gateway's client only — every signal and update |
| Workflow | `workflows/traceContextInterceptor.ts`, registered through `interceptors.workflowModules` | Derives the run's workflow span id by arithmetic from its workflow id and run id (`workflows/workflowSpan.ts`, replay-stable), then rewrites that header so its parent span is the workflow span and puts it on every scheduled activity, local activity, child workflow and continue-as-new. A run that arrives without a usable header gets a derived trace id hashed from its workflow id and first run id, and its workflow span is the root of that trace. The newest signal's or update's header travels beside it as `x-auto-swe-trace-signal`. When the run's workflow code ends, the interceptor calls the `workflowSpans` sink |
| Workflow span | `lib/workflowSpanSink.ts`, registered as a Temporal sink with `callDuringReplay: false` | Builds a finished `workflow.<type>` span with exactly the ids the interceptor derived — the tracer API cannot be told a span id, so it constructs the SDK's public `ReadableSpan` and hands it to a batch span processor in front of the OTLP exporter, with the same resource as the SDK's own spans — with `temporal.workflow_id`, `temporal.run_id`, `temporal.workflow_type` and `temporal.outcome` attributes, an error status when the run failed (a run cancelled by the user, including while awaiting an activity, is recorded as `cancelled` and is not an error), and the run's start and end times. With telemetry off the sink does nothing |
| Activity | the activity interceptor | Extracts the header and starts `activity.<type>` as a child of the workflow span, with a span link to the signal's span when the signal header is present |

So a gateway request — its Fastify and HTTP server spans — the run's workflow span, and every
activity of the run, are one trace in Tempo. A child workflow's span is a child of its parent's
workflow span, and each run of a continue-as-new chain has its own span, parented on the previous
run's. A workflow started without a span around it (a Temporal schedule) gets one trace per run, with
the workflow span as its root; the carrier is flagged sampled so a parent-based sampler keeps it, and
a starter's own flags decide sampling otherwise. An approval or steering signal does not move the run
into the sender's trace: activities scheduled after it link to the signal's span instead, so the
approval request is one click from the work it released. Headers and sink calls are not part of the
command stream Temporal compares on replay: `runnable.traceContext.replay.test.ts` replays every
committed fixture with both workflow interceptors registered. `@temporalio/interceptors-opentelemetry`
is not used: it pins the 1.x OpenTelemetry SDK beside this repo's 2.x one, and runs OpenTelemetry
inside the isolate.

**Instrumentation.** The gateway and worker start the OpenTelemetry SDK from a preload,
`src/instrument.ts`, passed to `node --import` — the Dockerfile `CMD`, `yarn start` and `yarn dev`
all pass it, with `--disable-warning=DEP0205` beside it. Both services are ESM, and an ESM entry point evaluates every static import before its
own first statement, so an SDK started from `index.ts` would find `http` already bound and patch
nothing. The preload also registers the `import-in-the-middle` loader hook for exactly the modules
the instrumentations patch (`http` and `https`, plus `fastify` on the gateway), because the
instrumentations' own `require` hook never sees an ESM import. Outbound `fetch` — model providers,
Octokit, the tracker and knowledge-base connectors — is traced by the undici instrumentation, which
subscribes to Node's diagnostics channels and needs no patching.

| Span attribute | Value |
|-----------|-------|
| `llm.cost_usd` | USD cost computed from the model catalog, falling back to `BUILTIN_MODELS` |
| `llm.cost_price_source` | `catalog`, `builtin` or `unknown` — where `llm.cost_usd`'s price came from |
| `llm.cost_pricing_known` | `false` when the model has no price entry — usage is still recorded at zero cost, except that a call under an organization or channel monthly USD budget is refused before it is made (`MODEL_UNPRICED`) |
| `workflow.budget_remaining_input` / `_output` | Remaining token budget for the run |

**Logs.** The worker's Temporal Runtime logger (`lib/otelLogger.ts`) writes every line to stderr as
before and also emits it as an OpenTelemetry log record, exported over OTLP to Loki. That covers
the SDK's own logging and everything activities log through `@temporalio/activity`'s `log`
(`lib/activityLog.ts`). An activity logs inside its own async context, so its records carry the
`activity.<type>` span's trace and span id, and Temporal's metadata — workflow id, activity type,
attempt — becomes their attributes. An `Error` in that metadata, at any depth and including its
`cause`, is exported with its name, message and stack rather than as `{}`, and the first top-level
one also sets the OpenTelemetry `exception.type`, `exception.message` and `exception.stacktrace`
attributes. Temporal's `taskToken` is not exported: it is an opaque per-attempt token nobody
searches by. The `[bash:audit]` and `[mcp:audit]` lines go through `auditLog` (`lib/activityLog.ts`):
stdout as before and, inside an activity, the same text through that logger, so they reach Loki
with the activity's trace and workflow id.

The gateway's Fastify logger is pino. `@opentelemetry/instrumentation-pino` stamps `trace_id`,
`span_id` and `trace_flags` on every line it writes to stdout and emits each as an OTLP log record,
exported to Loki beside the worker's, so a request's log lines share its trace id.

The worker exports metrics (`lib/metrics.ts`), and the gateway exports its share of the run counter
(`gateway/src/lib/metrics.ts`), labelled only by low-cardinality keys — model, agent, activity,
status, source, tier — never a run or ticket:

| Metric (Prometheus name) | Labels | Recorded by |
|---|---|---|
| `llm_calls_total`, `llm_tokens_total`, `llm_cost_usd_total` | `model`, `agent` (+ `direction` on tokens) | `recordLlmUsage`, embedding usage |
| `workflow_runs_finalized_total` | `status`, `source` | Once per run, by whichever write ended it: `worker` (`finalizeWorkflowRun`), `channel` (`finalizeChannelRun`), `eval` (an `EvalRun` verdict, or the gateway marking a run whose workflow failed to start), `gateway` (a dashboard cancel), `reaper` (the run reaper, below). The worker, channel and eval-verdict writes are conditional on `endedAt` still being null and the dashboard cancel on `status` still being `RUNNING`, so a retried activity or a cancel racing the workflow's own finalisation counts once. A run the dashboard cancelled is counted by the cancel; the worker or channel write that later sets its `endedAt` keeps it `CANCELLED` and does not count it again. The gateway's eval start-failure write is unconditional: no workflow exists to finalise that row, so nothing else writes it |
| `workflow_budget_exceeded_total` | `tier` | `recordLlmUsage`, on each call that ends over the tier |
| `activity_duration_seconds` (histogram) | `activity`, `outcome` (`success` / `failure` / `cancelled`) | the activity interceptor |
| `transcript_persist_failures_total` | `stage` (`create` / `part` / `close`) | `recordTranscriptPersistFailure` in the worker's transcript recorder |
| `transcript_access_log_failures_total` | `action` | the gateway's transcript-access logging |

Temporal Core's own runtime metrics export beside them. The bundled `otel-lgtm` container provisions
an **auto-swe — LLM & workflow overview** dashboard from `infra/grafana/` — spend, calls, and tokens
by model and agent, run outcomes, activity p95 latency and failure rate, recent activity traces, and
the two transcript failure counters. The same container also provisions two transcript alert rules
from `infra/grafana/provisioning/auto-swe-alerts.yaml` — they fire in Grafana → Alerting only, with
no contact point, until an operator adds one.

**Budget tiers.** Every run carries a tier, set at submission (default `STANDARD`).
`recordLlmUsage` accrues tokens and cost onto `ActiveWorkflow` *before* checking the limit, so the
ledger shows real overage, then throws a non-retryable `BUDGET_EXCEEDED` failure once the cap is
passed. The input cap counts dollar-equivalent input tokens, not the raw tokens the UI shows (below).

| Tier | Input cap | Output cap |
|---|---|---|
| `STANDARD` | 2,000,000 | 500,000 |
| `LARGE` | 8,000,000 | 2,000,000 |
| `EPIC` | 20,000,000 | 5,000,000 |

These are DB-backed defaults on the `WorkflowDefaults` singleton, editable at `/admin/workflow-defaults`,
falling back to the built-in `BUDGET_LIMITS` when unconfigured.

**The input cap counts dollar-equivalent tokens.** An agent loop resends its growing context on
every turn, and the provider serves most of it from the prompt cache at a fraction of the input
price, so raw prompt tokens overstate what such a loop costs. Each call adds to the cap its input
priced the way the call is priced: uncached input at 1, cache reads and cache writes at the model's
own cache multipliers (the model catalog row where it sets one, else the code table — Anthropic
reads at 0.1 and writes at 1.25, with 2 for a 1-hour write). A call that reports no cache breakdown,
or whose model has no known price, counts its raw tokens. The figure is fixed when the call is
recorded, so a later price edit changes only calls made afterwards, never a run already under way.

`ActiveWorkflow.tokensInputCountedUsed` holds the counted total beside `tokensInputUsed`, which stays
the raw total that the UI, the run record and the org usage rollup display; both move in one atomic
update. The pre-call gate and the post-call check both compare the counted column to the tier's
input cap, and the `workflow.budget_remaining_input_tokens` span attribute is the counted
remainder. Output tokens are counted as before. When the two input figures differ, the failure
message gives both:
`Budget exceeded for tier STANDARD: 2,013,000/2,000,000 input tokens counted (2,488,649 raw), ...`.

**Runless workflows.** Workflow authoring and explaining, scheduled evals, lesson consolidation and
repo-dependency inference keep neither a ledger row nor a run, so no tier applies. Each execution is
capped instead by `workflow.runlessMaxInputTokens` / `workflow.runlessMaxOutputTokens` (default
20,000,000 / 5,000,000, overridable per team or organization, resolved against the execution's
spend owner). Its spend is the sum of its own `llm_response` trace rows — keyed by workflow id and
Temporal run id, since some of these ids are reused across executions — plus the calls this worker
has recorded that its activities have not yet persisted. `assertBudgetAvailable` refuses a call
once the cap is reached, and `recordLlmUsage` fails the call that passes it with a non-retryable
`BUDGET_EXCEEDED`. An eval dataset run multiplies the cap by its case count, and finishes with a
partial verdict rather than failing when the cap runs out after some cases completed (see
[evals.md](./evals.md)). Epic planning is not runless: it is held to the tier of the epic's own
ledger row. Its calls also count toward the org cap, as runless spend: the planning activity
declares the first named repository's team as the owner of its trace rows (only that activity — a
child run is counted through its own run and ledger row, and stamping it too would count its spend
twice), and the epic's ledger row itself is never read by `orgMonthSpend`, so nothing is counted
twice.

**Run reaper.** A run is finalized — ended and billed to its org — by its own workflow's last step,
so a workflow that never reaches it would otherwise stay "in flight" for the org cap for ever. The
`auto-swe-run-reaper` Temporal Schedule (`RUN_REAPER_ENABLED`, default `true`; `RUN_REAPER_CRON`,
default every 15 minutes) starts `ScheduledRunReaperWorkflow`, whose one activity (`reapStrandedRuns`)
takes up to 200 unfinalized runs older than 10 minutes and asks Temporal about each. It picks them
never-checked first, then least recently checked (`WorkflowRun.reapCheckedAt`, stamped on every run
found still running), so a crowd of long-lived live runs rotates behind newer ones rather than
holding the batch.
A run whose execution is finished or no longer exists is ended through `finalizeRun`, the same core
as the workflow's own finalize step, so billing and the `workflow_runs_finalized_total` count
(`source=reaper`) happen exactly once however the two race. A run whose execution closed within the
last hour, or closed after the last sweep that found it still running (up to a day back, because a
run waits its turn in the rotation and its notice should not be lost to that wait), still gets the
usual Slack run-complete notice, in-thread channel report and tracker sync. A finalize that fails
is retried on the next sweep, not a rotation later, only while its execution closed within the last
hour (the widened window above applies to a finalize that succeeds, not to this retry); past that
hour the run is stamped like a live one, so a run that cannot be finalized holds the front of the
queue for at most an hour after its execution closed. For an execution that closed before both, or that Temporal no
longer has, the reaper finalizes billing and status only (a channel task's cost still accrues to
its channel) and logs, once it has done so, that it did not notify, because a first sweep over
history would otherwise post every orphan at once, even against tickets a later run completed.
Billing goes to the month of finalization, like every other finalization: the cap
counts an unfinalized run's spend in the current month whenever it started, so billing it
elsewhere would move spend out of the figure the cap reads. A run that crosses a month boundary,
or is reaped late, therefore lands wholly in the month it ends in; apportioning it would need
per-call timestamps. A
Temporal status maps to a run status as `COMPLETED` → `SUCCESS`, `TIMED_OUT` → `TIMED_OUT`,
`CANCELLED` and `TERMINATED` → `CANCELLED` (stopped on purpose), `FAILED` and an execution Temporal
has forgotten → `FAILED` (`COMPLETED` means the workflow returned; a channel turn whose own
finalize failed is therefore recorded `SUCCESS` whatever its turn's outcome); a run the dashboard already cancelled stays `CANCELLED`. A lookup that
fails or exceeds its 5 s deadline leaves the run alone, so a live run is never billed on a Temporal
hiccup. Channel turns end through `finalizeChannelRun`, which bills their channel, not an org. A
dashboard cancel that finds the execution gone leaves the run for the reaper rather than ending it
unbilled; the one exception is a channel turn, which bills no org and ends in the cancel itself.

**Agent traces.** Each LLM-calling activity records tool calls, LLM requests/responses, and named
events as `AgentTrace` rows, which power the `/runs/[id]` viewer. The pattern — including the
mandatory `finally` — is in [AGENTS.md §6](../AGENTS.md#agent-observability-agenttracer).

**Usage.** Every LLM call and every successful embedding call writes one `llm_response` row
carrying its model, tokens, cost, and the team and organization whose spend it is
([agents.md §8.5](./agents.md#85-spend-attribution)) — including calls from workflows that keep no
`WorkflowRun` — so those rows are the one complete record of spend.
`GET /api/v1/platform/usage?window=7|30|90[&teamId=…|&orgId=…]` (or `since=YYYY-MM-DD&until=YYYY-MM-DD`, inclusive UTC days, at most 366 and bucketed weekly above 90, in place of `window`) aggregates them into totals, a
per-UTC-day series, breakdowns by team, organization, model, agent, and activity (calls, tokens,
average latency of the calls that succeeded, error rate, cost), the spend from workflows without a
run, and the ten runs that spent most inside the window. With no filter the report is
platform-wide and ADMIN-only, since it includes spend no team owns; a team LEAD (by team
membership) may read their team and an organization ADMIN their organization, and every query of a scoped
report carries the `teamId`/`orgId` predicate the tenant guard checks. The dashboard renders it at
`/insights/usage` with a scope picker. `GET /api/v1/platform/usage/scopes` returns what the caller may
read — `platform` (ADMIN), the teams they lead, the organizations they administer — by the same rules
as the report. The page, its layout, and the sidebar entry all gate on that list being non-empty
rather than on the platform role, so a team LEAD or organization ADMIN whose platform role is `USER` reaches
it; the report route still checks every request.

A daily rollup keeps the report fast on a long history. The `ScheduledAgentTraceRollupWorkflow`
sweep sums each UTC day of `llm_response` traces into `agent_trace_daily_usage`, keyed by team,
organization, run, agent, resolved `Agent` row, model, activity and the user who launched the run, rewriting the last two
completed days on every pass (a trace is stamped at transaction start, so it can land after
midnight) and, with `AGENT_TRACE_ROLLUP_BACKFILL_DAYS` set, building older days that have none.
Each day is replaced in one transaction, so a reader never sees it half written. The report reads a
day from the rollup only when it is older than those two days and has rollup rows; every other
day, and the whole report when the sweep is off or has not run, comes from `agent_traces`. The
rollup is therefore an optimization with two documented exceptions (see Limitations): the totals, breakdowns, daily series, previous period, mean
latency of successful calls, error counts, unattributed spend and top runs equal the live figures up
to floating-point tolerance (the rollup stores cost to ten decimals and sums are added in a
different order). The one deliberate difference from earlier reports is in `topRuns`: a run's token
counts are now summed over every `llm_response` row of the run in the window, including unpriced and
zero-cost calls, where they used to cover only calls with a cost above zero; a run is still listed
only if its cost is positive, and the costs are unchanged. When both sources contribute, each
keeps its 100 costliest runs, the other source's sums for those runs are fetched, and the ranking is
accepted only if it passes a threshold test (no run outside both lists can beat the tenth); otherwise
the lists are widened once to 5,000. Runs that no longer exist are dropped before the list is cut to
ten. The sweep is environment-gated
(`AGENT_TRACE_ROLLUP_ENABLED`, default `true`; `AGENT_TRACE_ROLLUP_CRON`; see
[configuration.md](./configuration.md)), and `AGENT_TRACE_ROLLUP_BACKFILL_DAYS` is read by the
worker that runs it.

**Run history retention.** Run history is kept forever by default. `workflow.runRetentionDays` (ADMIN,
GLOBAL only; `0`, the default, keeps everything, otherwise at least 30 days) turns on a daily sweep,
`ScheduledRunHistoryPruneWorkflow` (`RUN_HISTORY_PRUNE_ENABLED`, default `true`, a no-op while the
setting is `0`; `RUN_HISTORY_PRUNE_CRON`, default `17 5 * * *`; see [configuration.md](./configuration.md)).
It deletes a `WorkflowRun` whose status is `SUCCESS`, `FAILED`, `TIMED_OUT`, `SKIPPED` or `CANCELLED` and
whose `endedAt` is older than the cutoff, 100 runs per statement, at most 10,000 deleted per sweep and
at most 6 minutes per sweep (the next sweep continues). A run still `RUNNING`, including one parked on a human step, is never touched. The
floor of 30 days sits far past the rollup's two-day rewrite window, so a run's spend is summarised well
before its traces can go.

The deletion cascades in the database to the run's steps, traces, artifacts, human steps and their
approvals, eval results, outcome references, autonomy decisions, trusted-knowledge evidence, callback
deliveries, UI evidence rows, recorded outbound HTTP calls (which also have their own retention
setting), steering messages, failure assignments and the run's review-launch intents. It sets null on
memory items (the lesson stays, minus its link to the run), on agent transcripts (which keep their own
retention), on the run effects ledger (`RunEffect` keeps its `workflowId` and its own retention), on
pull request attribution, on orchestration children and review links, and on the run plan that
launched it. No foreign key to a run restricts its deletion. Usage rollup rows, the transcript access
log, audit-log rows, pull requests, work requests, the `ActiveWorkflow` ledger and the monthly usage
tables have no foreign key to a run and are not touched. An artifact whose payload lives outside
Postgres (an object-store object or a file in the filesystem store) is deleted before the run,
because the cascade removes only the row, and so is the public-bucket copy of a screenshot's UI
evidence, because nothing references it once the evidence row is gone.

A finished run past the cutoff is **kept** when its `ActiveWorkflow` row is not terminal or has an
open pull request (PR feedback reads the run that opened the pull request), when a callback delivery
for it is still pending, when it is under a transcript legal hold, when a step started or a trace was written since the cutoff (a
re-started workflow id keeps its first execution's end state), when it has LLM traces but no
usage-rollup row (deleting it would erase its spend from days still read live), when it is a child of
an orchestration that is `ACTIVE` or `WAITING`, when a review launch that names it as its source is
still being retried, or when one of its artifact payloads or public evidence copies could not be
deleted. While no object-store bucket is configured, a run with an object-store artifact is not
considered at all, and likewise a run with a filesystem-store artifact while no store directory is
configured (the query leaves it out, and the sweep logs one warning naming the backends). The sweep
logs what it deleted and how many runs it kept for each reason.

The report's `byUser` ranks the ten users whose launched runs spent most, with a trace attributed to
`WorkflowRun.launchedById` only when its Temporal run id is the one that wrote the run row (a
workflow id that is started again does not inherit the earlier launcher's spend). Spend with no
launcher — runless workflows, webhook and scheduled launches, traces that predate the Temporal run
id — is reported in `byUserUnattributed`. An ADMIN sees every launcher with name and email. A team
LEAD or organization ADMIN sees names only, and only for launchers who belong to the team or organization the
report is scoped to; every other launcher is folded into one unnamed `outsideScope` row so a scoped
report does not reveal who else spends elsewhere.

`/insights/usage` renders it as a "Top N users" table, N being the rows the API returned: the name, and the email only when the API sent
one, with "Unknown user" for a launcher without a name, an "Outside this scope" row, and a line for
the unattributed spend. Only the top ten are named, so the rows and that line do not add up to the
headline spend.

Workflow analytics read the same whole-UTC-day windows. `GET /api/v1/workflow-templates/analytics`
and `GET /api/v1/workflow-templates/:id/analytics` turn `window=<days>` into the last that many UTC
days, closed at the end of today (`resolveWindow()` in `gateway/src/lib/dateWindow.ts`), so a preset
and a custom `since`/`until` span of the same days report the same numbers, and the comparison
period is the same number of days directly before. Weekly-bucketed charts (a usage or eval window
above 90 days) say "week" in their summary, table and tooltips.

Estimated human time saved is the sum of each successful run's estimate, snapshotted from the
template when the run started. Global analytics groups exact totals by template, workspace provider
and integration in the database; the run-time series and duration percentiles use at most 50,000
narrow rows and sets `seriesTruncated` when that cap cuts into the requested window. The legacy
zero-cost fallback also reads at most 50,000 runs and sets `legacyCostTruncated` if capped. The
`isTruncated` field remains as a compatibility alias. Analytics exports are available as CSV or
NDJSON from `/api/v1/workflow-templates/analytics/export`; platform usage exports the model, agent
and node breakdowns from `/api/v1/platform/usage/export` with the same scope and role checks as
the usage report.

Workflow runs store nullable reporting-only team and organization attribution. The selected team is
the run connection's team, then the work-request connection's team, channel team, requesting
service's team, or template team, in that order. The selected team's organization is used; when no
team is available, the work request's billing organization is used. These fields do not affect run
visibility.

Pull requests store their template id, template version, and associated run id. A worker links a PR
only through an active workflow in the same repository. `WorkflowRun.workflowId` is unique, so the
run is resolved by that workflow id rather than by recency;
historical rows use the same repository guard and selection. Outcomes and template analytics read
these persisted fields. Human-step resolutions store `resolvedVia` as `web`, `slack`, `api_token`,
`mcp`, or `assistant`; older rows remain null.

Daily workflow-run rollups serve completed days older than the configured recompute horizon; recent
or uncovered days are read live. Global analytics daily series and durations, template per-version
metrics, delivery, and rollup-backed quality rates combine both sources. `rollupDays` and `liveDays`
report coverage, and truncation applies only to live reads. Non-ADMIN reporting includes a run when
its attributed team is one of the caller's member teams or its attributed organization is one the
caller administers. The same scope applies to rollups and live slices. `teamId` narrows both to one
authorized team. `WORKFLOW_RUN_ROLLUP_BACKFILL_DAYS` optionally builds older history; its default
is zero.

The global analytics response also carries `approvalLatency`: how long people took to answer the
human steps (`WorkflowHumanStep`) requested in the window, for the runs the caller may see, overall
and per template (`computeApprovalLatency()` in `shared/src/workflow/analytics.ts`). The wait is
`requestedAt` to `resolvedAt` and is measured for `RESOLVED` steps only, as `resolved.count`,
`p50Ms` and `p95Ms`. `TIMED_OUT`, `CANCELLED` and `PENDING` steps are counted separately and are in
no percentile. It reads at most 10,000 steps, newest first, and sets `isTruncated` when the cap cut
into the window. `/insights/analytics` renders it as the Approval latency card, and its pull-request
outcomes card reads `GET /api/v1/pull-requests/outcomes` ([work-views.md](./work-views.md)).

### Workspace hardening

The agent workspace container executes LLM-generated commands, so its posture matters more than
anything else in the system. `createWorkspace()` (`activities/workspace.ts`) applies:

**History-preserving delivery is a separate trust boundary.** Implementer/TDD, shared fix sessions
(CI, review, gate and PR feedback), resumed rebases and decomposition merges opt into
`bundleDelivery`. Their `gitAuthed` fetch, `ls-remote` and push run in a fresh `trusted: true`
workspace without setup, tools, knowledge bases or services. The agent only creates or fetches local
git bundles; it never receives the delivery credential. Docker copies the bundle through the daemon;
Kubernetes uses the backend's capped single-file copy-out and copy-in. Both enforce a 512 MiB export
limit. The trusted checkout starts shallow and deepens only when required to span the starting base.

`lib/bundleDelivery.ts` verifies incoming bundles, fetches into a private ref with hooks disabled and
object checking enabled, runs strict `git fsck`, checks the imported SHA against the requested SHA,
and proves it descends from the remote branch tip read in the trusted container (or the original
workspace base for a new branch). Only that immutable SHA is pushed. Existing delivery uses
fast-forward pushes, including after resumed rebases; no force push is introduced. Commit and merge
history is preserved, unlike agent-run tree delivery's single engine-authored commit. Remote fetches
travel the opposite way: trusted fetch, bundle export, backend copy, credential-free local fetch.
Trusted workspaces are destroyed on success and failure. Existing path and test-integrity checks
remain in place, but bundle validation is not a substitute for reviewing the change's content.

| Control | Detail |
|---|---|
| Capabilities | `--cap-drop=ALL`, `--security-opt=no-new-privileges` |
| User and writable paths | Docker agent workspaces use `--user 1000:1000`, matching the default Kubernetes UID/GID. The daemon prepares `/workspace`, `/workspace/target-repo` and `HOME=/workspace/.home` for that user before provisioning; archive-mode `docker cp` imports belong to the configured container user. Only `WORKSPACE_RUN_AS_ROOT=true` restores image-defined `USER` and `HOME` |
| Resources | Memory, CPU, and PID caps from `WORKSPACE_MEMORY` / `WORKSPACE_CPUS` / `WORKSPACE_PIDS_LIMIT`; an ADMIN may override memory and CPU per team, organization or template with `workspace.memory` / `workspace.cpus`, pinned to the run at start (the PID cap stays the deployment's) |
| Network | Docker workspaces keep public internet access under `open`, but a verified OUTPUT baseline rejects private, link-local, multicast, reserved and IPv4-embedding IPv6 ranges. Loopback and established replies are accepted first, then cloud metadata is rejected before exceptions for worker proxy ports, configured DNS, the repository git host and operator CIDRs (`WORKSPACE_PRIVATE_EGRESS_ALLOW`). `WORKSPACE_BLOCK_PRIVATE_EGRESS=false` disables private-range blocking. The later restricted/blocked lock detaches this baseline and defaults INPUT and OUTPUT to DROP |
| Clone credential | Scrubbed from `.git/config` immediately after clone, then re-injected per-call by `gitAuthed` via `http.extraheader` for push and fetch only, so it never sits at rest in the workspace. The header value is never in the script: the script reads it from `$ASW_GIT_AUTH`, which the caller supplies as `secretEnv` (Docker `-e NAME` from the client's environment; Kubernetes a stdin preamble), because a Kubernetes exec's argv is an apiserver URL kept in audit logs. The script names it as `${ASW_GIT_AUTH:?…}`, so a variable that was not delivered aborts the script instead of sending the request unauthenticated. Dependency checkouts (`cloneDependencyRepos`) clone the same way: from the clean URL, hardened, with the header as `secretEnv` |
| Authenticated git calls | Each one (`authedGitScript`) first rewrites `.git/config` from an allow-list — repository format, `origin` pinned to the scrubbed URL, plain `origin` fetch refspecs — so a planted `url.*.insteadOf`, `http.<url>.proxy`, `include.path`, `credential.helper` or rewritten remote cannot redirect the header; refuses a `.git` that is a gitfile or symlink; pins `GIT_DIR` / `GIT_WORK_TREE` to the repository and refuses unless `git rev-parse --absolute-git-dir` names exactly that `.git`, so a `.git` broken on purpose is an error rather than a fallback to a parent `/workspace/.git` or `/.git` whose config was never rewritten; in the agent workspace, first SIGKILLs every process except PID 1, the container's keeper and the call's own process tree, so nothing the agent left running can read the header from `/proc/<pid>/cmdline` or rewrite the config between the rewrite and the call; runs with hooks off (`core.hooksPath=/dev/null`), system and global config ignored, `core.fsmonitor`/`ext::`/submodule recursion disabled, automatic `gc` and `maintenance` off (`gc.auto=0`, `maintenance.auto=false`: either can detach a background process that keeps the call's environment, header included, after the call returns); and pushes to the scrubbed URL explicitly with `--no-verify`. A built-in `SENSITIVE_FILE` pattern also hard-blocks `writeFile` and shell redirects into `.git/` |
| Cloud metadata | A short-lived `NET_ADMIN` helper installs IPv4 and IPv6 iptables REJECTs in the workspace netns, before any allow entry. The worker verifies kernel read-back and removes the workspace on failure. `WORKSPACE_BLOCK_METADATA` defaults on; when private blocking is off, the verified metadata-only baseline still applies |
| Docker socket | **Not** mounted into the workspace — there is no daemon-level escape path |
| Sandbox runtime | Optional Docker `WORKSPACE_RUNTIME` applies to agent/author containers and their sidecars, not fresh delivery. Worker boot fails unless runtime inspection, real baseline/blocked traffic tests and a `/workspace` copy round trip pass. Default runsc remains refused; runsc-host uses namespace iptables and copy-visible rootfs settings. Kata uses IPv4 stateful tc/ct on validated tcfilter tap + veth ingress, a trusted runc holder and an inert trusted Kata sandbox before untrusted children share that VM (see deployment) |
| Timed-out commands | Every `docker exec` carries a per-call `AUTO_SWE_EXEC_ID` tag; when a command overruns its timeout, its whole in-container process tree (found by that tag in `/proc/*/environ`) is stopped and killed, not just the local `docker exec` client. The container runs under `--init`, so the killed processes are reaped rather than left holding PIDs |
| Memory-killed commands | A captured command (a quality gate, the agent's `bash` tool, the CI verifier) that exits 137 gets a note appended to its stderr saying it was most likely killed because the workspace ran out of memory, naming the limit the workspace was created with and the `workspace.memory` setting and `WORKSPACE_MEMORY` that raise it. It is a heuristic on the exit status alone: 137 is SIGKILL, and the note says "most likely". The result is otherwise an ordinary failed command, so the gate fails and the fixer reads the note in the log; nothing is made non-retryable |
| Provisioning failure | The container is named before `docker run`, and any failure from `docker run` onward removes it by that name |

Repository setup, git configuration, package caches and catalog tool installation run as the
workspace user. Docker preparation installs missing git and bash through a fixed root bootstrap,
before any clone, setup or agent code. It uses absolute package-manager paths, a clean environment
and a system-only PATH from `/`. Root bootstrap access is one-shot and closed before the workspace
handle is returned; ordinary exec revokes it too, and attached handles have no bootstrap authority.
Unsupported images or failed installs fail creation clearly. Curated images preinstall these tools.
Catalog tools install without a package manager under `/workspace/.tools`, and
Claude Code and Pi use writable paths under `/workspace/.harness`. Dependency-cache keys include
the UID and HOME so an archive from a different execution identity is not reused. Trusted agent-run
delivery stages imported files under `/workspace/.agent-stage`, not a root-owned directory at `/`.
The NET_ADMIN helper and attached services retain their separate user/capability contracts.

**The browser runs inside that same container.** UI validation does not get a privileged sidecar or
the Docker socket: a driver daemon starts beside the app under test, Chromium reaches the preview over
`localhost`, and every other host is blocked in a Playwright route handler except those the recipe
allowlists. Chromium runs without its own sandbox (`chromiumSandbox: false`) in a container that
already drops every capability and forbids privilege escalation, and its egress is the workspace's own
proxy configuration. It needs an image that carries Playwright and a glibc Chromium —
`defaults/Dockerfile.node-browser`, which is not the default Alpine Node image
([ui-validation.md](./ui-validation.md)).

Everything the worker does to a workspace goes through `WorkspaceBackend`
(`lib/workspaceBackend/`): create, attach, exec (capture and throwing variants), spawn, copy
out/in, pause, remove. `WORKSPACE_BACKEND` picks the driver for the whole worker process: Docker
(the default) or Kubernetes (`kubernetes`, any other value is Docker). Both meet the same
obligations: `create()` applies the hardening itself (Docker: `--init`, `--cap-drop=ALL`,
`no-new-privileges`, UID/GID 1000 unless opted out, the metadata add-hosts, `sleep infinity`, the verified baseline before services,
and the optional `WORKSPACE_DISK_LIMIT` storage cap; Kubernetes: the pod spec below) and
records the keeper's in-container PID once, right after start ("the only child of PID 1" cannot
be found reliably later); secret env (`secretEnv` on `exec`, `execShell`, `spawn` and `runHelper`)
travels by *name* only, never as a value on a command line (`docker exec -e NAME` resolves the
value from the docker client's environment, and a name that is not a plain identifier is refused; a
Kubernetes exec takes argv only, so a value there would be readable in `/proc` and the apiserver
audit log — see below); and
`remove()` is idempotent. `createWorkspace`, the harness exec/spawn paths and agent-run finalize
sit on this seam, and so does the ephemeral shell/container-step sandbox:
- `runEphemeral` and `startDetached` run author commands. They always apply the sandbox lockdown:
  `--read-only`, a `/tmp` tmpfs, `--cap-drop=ALL`, `no-new-privileges` and a PID cap. The caller
  only chooses the mount, env, resource caps, network mode and resolved egress hosts. A credential
  (the registry-proxy token) goes in the spec's `secretEnv`, which travels by name like the
  other secret env.
- Docker `egress` steps first start a locked-down network holder on the bridge, install and
  verify the workspace private-range/metadata baseline, then start author code in that namespace.
  DNS and host pins belong to the holder; the DNS allowlist filter remains in effect.
  If the helper needs to install iptables under filtered DNS, it temporarily uses `WORKSPACE_DNS`
  and restores the filter before installing rules or starting author code.
  Detached container-step sidecars publish their loopback port from the holder and share its baseline.
  Under `restricted` with a team allowlist, the holder receives the strict workspace rule builder's
  verified default-deny lock before author startup, admitting only the wired egress and registry
  proxy endpoints. Direct public-IP sockets and `--noproxy` fail. Detached sidecars share this lock;
  their published port admits the Docker host gateway and established replies only, so outbound
  requests must use the proxy too. Under `open`, the baseline alone applies.
  Foreground completion and sidecar teardown remove the holder; its workspace labels also make
  it eligible for orphan reaping. `network: none` does not create a holder. Kubernetes does not
  support ephemeral steps or detached container-step sidecars.
- `runHelper` runs the shell step's own git clone and finalize containers. Both
  clone from the credential-free URL and read the git credential from `$ASW_GIT_AUTH`, supplied as
  `secretEnv`. These are platform-authored scripts, kept on a separate method so that no flag on a shared spec can drop
  the lockdown from an author command.
- `createVolume` and `removeVolume` manage the step volumes.

**Plugin checks.** Two sweeps read plugin sources and record what they find; neither installs anything.
The `auto-swe-skill-source-sync` Temporal Schedule (`SKILL_SOURCE_SYNC_ENABLED`, `SKILL_SOURCE_SYNC_CRON`)
runs the skill-source check and then, in the same activity, the check of every non-disabled approved
harness profile's ref. The `auto-swe-marketplace-sync` Temporal Schedule (`MARKETPLACE_SYNC_ENABLED`, `MARKETPLACE_SYNC_CRON`)
starts `ScheduledMarketplaceSyncWorkflow`, whose one activity (`syncMarketplaces`) asks each tracked
marketplace which commit its ref names. Each records `latestSha`, the tracking status and the time of its
check; the admin accepts an update by hand ([harness-profiles.md §10–11](./harness-profiles.md#10-update-tracking)).

**Orphaned workspaces.** A workspace is removed in its activity's `finally`, so a worker that is
killed or crashes first would leave its container or pod behind. The
`auto-swe-workspace-reaper` Temporal Schedule (`WORKSPACE_REAPER_ENABLED`, default `true`;
`WORKSPACE_REAPER_CRON`, default every 15 minutes) starts `ScheduledWorkspaceReaperWorkflow`, whose
one activity (`reapOrphanedWorkspaces`) calls `reapOrphans` on the worker's backend, removing at
most 25 containers per sweep on Docker or 25 pods on Kubernetes (the rest wait for the next one). On
Docker a workspace and each of its sidecar and service containers count separately. It judges from the
workspace itself, never from the worker's memory, so a workspace belonging to another worker on the
same Docker host or namespace is safe while it is within its lifetime:
- Docker: every workspace container, ephemeral step container, network holder, detached sidecar and repo-preview
  service container (`<workspace>-svc-<name>`) is created with the labels `auto-swe.workspace=true`
  and `auto-swe.created-at=<epoch seconds>`. The baseline helper carries these labels too,
  runs `--rm` and exits once it has installed and reported its rules. The sweep lists
  (`docker ps --all`) only containers with the marker label and `docker rm -f`s those older than
  seven hours. That bound is the longest activity that holds a workspace, plus an hour for clock
  skew between workers. The six-hour activities (`T_AGENT_RUN_ACTIVITY`, the four-hour wall-clock
  ceiling plus two hours of headroom) are the agent run step (`runAgentTask`) and the PR-feedback
  agent task (`runAgentPrFeedbackTask`). Shorter activities also hold a workspace, for example the
  eval harness (four hours), the 30-minute agent activities (`executeImplementation`,
  `runReviewNetwork`, `resolveMergeConflict`), and the 60-minute shell, container, UI-verify
  (`runUiVerify`) and CI-verify (`verifyCiFix`) steps. A container with no readable creation label
  is kept.
- Kubernetes: the sweep lists pods carrying both `app.kubernetes.io/managed-by=auto-swe` and
  `asw/role=workspace` in the workspace namespace and deletes those that are `Succeeded` or `Failed`
  (a deadline kill is `Failed`), or are still not terminal ten minutes past their own
  `activeDeadlineSeconds`, which means the kubelet did not enforce it. The worker's Role already
  grants `list` and `delete` on pods.

Each removal and each failure is logged at warn level, and the activity never throws: a sweep that
cannot list or remove tries again on the next tick. The Docker sweep lists through the socket proxy's
existing `containers` path.

The dev smoke script `agents/pi/smoke.ts` is the only Docker caller outside the seam.

#### Kubernetes backend

With `WORKSPACE_BACKEND=kubernetes` an agent workspace is a Pod in one namespace
(`K8S_WORKSPACE_NAMESPACE`), reached with `kubectl exec` (the worker image carries a pinned
`kubectl`; `spawn()` returns a real `ChildProcess`, and in-cluster or kubeconfig credentials work
unchanged). Reference manifests for the namespace, NetworkPolicy, quota and RBAC are in
`infra/kubernetes/workspace-namespace.yaml`; [`deployment.md`](./deployment.md#kubernetes) is the
runbook.

| Concern | What the Kubernetes driver does |
|---|---|
| Pod hardening | `buildWorkspacePod` (`lib/workspaceBackend/kubernetes/podSpec.ts`): PodSecurity `restricted` — `runAsNonRoot` with an explicit `runAsUser` (`K8S_WORKSPACE_RUN_AS_UID`, default 1000: Kubernetes cannot prove a named image `USER` is non-root), all capabilities dropped, no privilege escalation, `RuntimeDefault` seccomp, no service-account token, no host namespaces or paths. Requests equal limits (Guaranteed QoS). Service sidecars do not share the workspace's size: each gets a fixed 512Mi memory, 1 CPU and 4Gi ephemeral storage (the same memory and CPU as a Docker service container), so a pod costs the workspace size plus a constant per service. `K8S_WORKSPACE_RUNTIME_CLASS` selects an optional sandboxed runtime |
| Lifetime | `activeDeadlineSeconds` (`K8S_WORKSPACE_MAX_LIFETIME_SEC`, default 24 h) is a hard limit the kubelet enforces even if the worker dies. `remove()` deletes the pod and is idempotent |
| Keeper PID | `shareProcessNamespace` makes the pod's `pause` process PID 1 (it reaps orphans, the role `--init` plays), leaving `sleep infinity` as its only child, which the same keeper probe finds. Zero or several candidates fail creation |
| Secret env | Values travel on the exec's **stdin**: a shell wrapper reads `NAME=value` lines up to a blank line, exports them and `exec`s the command; any stdin of the caller's own follows the blank line. Nothing secret is in argv (so not in the apiserver audit log or the worker's process table) or in a file in the pod. A value that is empty or holds a line break cannot be carried and is refused before `kubectl` starts. Non-secret env goes through `env(1)` in argv |
| Creation-time secret env | `WorkspaceContainerSpec.secretEnv` (the registry-proxy token, `YARN_NPM_AUTH_TOKEN` and `COREPACK_NPM_TOKEN`, which Yarn Berry and Corepack read from the environment of every command, the agent's own included, so one exec's stdin cannot carry it). The driver creates a per-pod `Secret` (`<pod>-env`, `type: Opaque`, labelled `asw/role=workspace-env` and `asw/workspace=<pod>`) from a manifest on `kubectl`'s stdin **after** the Pod, which names each variable with `valueFrom.secretKeyRef`, so the value is not in the Pod object, `kubectl get pod -o yaml` or the `pods create` audit entry (default audit policies log Secrets at Metadata level). Until the Secret exists the kubelet holds the container in `CreateContainerConfigError` and retries. The Secret manifest carries an `ownerReferences` entry naming the Pod (its UID read from `pods create`; no `controller`, no `blockOwnerDeletion`), so deleting the pod object by any means garbage-collects it, and the worker needs only `create` and `delete` on `secrets`. `remove()` deletes the pod and then the Secret (`--ignore-not-found`) whether or not the pod delete worked. A `create()` failure after the Pod exists deletes the Secret, and the Pod too when the Secret itself could not be made. Docker names the variable (`docker run -e NAME`) and hands the value to the client in its environment |
| Working tree | An `emptyDir` at `/workspace` with a size limit; it dies with the pod |
| Copy | `copyOut` streams the pod's own `tar` to a file, capped while streaming. Because the agent could have replaced that binary, `copyIn` runs `assertSafeArchive` on the archive first and refuses absolute paths, `..`, hard links, devices, entries below a symlink the archive created, and symlinks that are absolute or climb above the root. `copyFileIn` keeps the file mode so the harness binary stays executable |
| Pause | `kill -STOP -1` in the pod: SIGSTOP cannot be caught, and the tree is quiescent for the copy |
| Cloud metadata and egress | The namespace's NetworkPolicy, not a sidecar (`NET_ADMIN` is forbidden under `restricted`). The GCP metadata hostnames also resolve to `0.0.0.0` through `hostAliases` |
| Start-up check | A worker refuses to start unless it holds the RBAC it needs and a probe pod cannot reach the metadata endpoint or the cluster API address, which proves the CNI enforces the policy. `K8S_REQUIRE_NETWORK_POLICY=false` skips only the second check, for a local cluster |
| Required sandbox | `K8S_REQUIRE_RUNTIME_CLASS=true` requires a configured `K8S_WORKSPACE_RUNTIME_CLASS`, cluster-scoped `get runtimeclasses` permission, and a probe pod returning the expected `runtimeClassName`. It reuses the NetworkPolicy probe pod or creates its own if that probe is disabled. Kata is the VM-isolation option: the reference RuntimeClass and optional Helm resource select a node-installed `kata` CRI handler with pod overhead; an existing class can be referenced instead. This check does not depend on an admission policy |
| Proxies | Workspaces reach the worker's model, registry and egress proxies at the URLs the deployment advertises (`HARNESS_MODEL_PROXY_URL`, `REGISTRY_PROXY_URL`, `EGRESS_PROXY_URL`): a Service name, not the Docker host alias. The model proxy is required: `assertWorkspaceInfraEnv()` fails the boot unless `HARNESS_MODEL_PROXY_PORT` is set and `HARNESS_MODEL_PROXY_URL` is set to something other than the Docker host alias, a loopback or unspecified host (`localhost`, `127.0.0.0/8`, `[::1]`, `0.0.0.0`, which from a pod is the pod itself) or the `{hostname}` placeholder, so the provider key never enters a workspace pod. The registry and egress proxies are optional: when `REGISTRY_PROXY_PORT` or `EGRESS_PROXY_PORT` is set, the boot likewise fails unless its URL is set and passes the same rule. It does not check that the Service exists or is reachable |

Package installs go through a second seam: when `REGISTRY_PROXY_PORT` is set the worker runs a
read-only package registry proxy for npm, Go modules, PyPI and Maven ([package-registries.md](./package-registries.md)) — the workspace
gets a per-workspace token, the real upstream credential never enters the container, and in
`lockfile` mode only the committed lockfile's `name@version` pairs resolve.

`shellQuote()` wraps every `docker exec … sh -c` and every clone/checkout argument. It is the
injection boundary for agent-generated commands; treat any change to it, or any caller that
bypasses it, as security-critical.

> The Docker baseline is covered by script and driver unit tests. A real-Docker smoke test is
> necessary to verify the deployment runtime and helper image.

**Shell and container steps get the same credential treatment.** `runShellStep`
(`activities/shellStep.ts`) clones the branch into a Docker volume that is then bind-mounted into
the container running the author-supplied command, so a token left in `.git/config` would be
readable by that command — and, on a `network: 'egress'` step, exfiltratable. `origin` is therefore
reset to the credential-free URL in the same script as the clone, and the post-command commit/push
(a separate container, after the command has exited) authenticates per-call through
`http.extraheader`. Both paths share `splitCloneCredential()` / `authedGitScript()` with
`createWorkspace`, and the finalize container runs every git command — `status`, `add`, `commit`,
not just `push` — hardened, pinned to the repository and after the config rewrite, since the author
command had write access to the volume's `.git/`. Filter, diff and merge drivers need a config entry
to run and the rewrite keeps none, so an in-tree `.gitattributes` naming one is inert. Output redaction of the token remains on every sink as defense in depth, but it
is not the containment: it matches the exact substring, so any transform (`base64`, `rev`, `tr`)
would defeat it.

> **Consequence for authors:** a shell-step command cannot run its own authenticated `git fetch`,
> `pull`, or `push` against a private repo — it holds no credential. Leave changes in the working
> tree instead; the step commits and pushes them to the run's branch after the command exits.

**What is committed, pushed and scanned after an agent ran.** The agent edits a checkout it can also
run commands in, so it can move any ref, plant a hook, edit `.git/packed-refs`, write
`.git/info/grafts` or set a config key. Every implementer step (the TDD implementation, the CI, review
and gate fix sessions, with or without `allowedPaths`) therefore treats the checkout as untrusted:

- The base is a commit sha recorded **before the first agent turn** and before the repository's setup
  command runs its own code (`startPathGuard`, called right after the sync to the work branch, with
  the test-integrity start commit and a pause's start sha): the previous result's base when one is
  carried, the default branch's tip, or for a session that starts on a branch ahead of it the fork
  point, read at that moment. No ref or merge base is resolved afterwards.
- The commit is made with hooks off, the identity passed explicitly and the same hardened, pinned,
  graft-free git call as every read (`commitStaged`). Repository hooks (a `pre-commit` or `commit-msg`
  hook, including ones a package manager installed through `core.hooksPath`) do not run for these
  commits. `HEAD` is read once, right after the commit; that sha is what is pushed
  (`<sha>:refs/heads/<branch>`), what is scanned and what the result reports as `headSha`.
- The diff the security gate, the code scan and the reviewers read is the recorded base against that sha, as a
  two-tree comparison through pinned `diff-tree` plumbing (`diffForResult`). Every pinned read of a
  diff or a name list ends with a per-call nonce line printed after git exits; stdout without it (a
  backend that cut the output at its cap) fails the read closed instead of passing a shortened diff.
  The single-value reads (a commit sha, the two tree ids) carry no marker and are checked by shape
  instead: a value that is not a full sha is unreadable. A file that is binary BY NAME (`png`, `jar`,
  `so`, `pdf`, `sqlite`, `lockb`, `onnx`, `pkl`, `keystore` and similar, and `.DS_Store`;
  `scanDiffText.ts`) and holds a NUL is replaced by its header and the printable strings (8 or more
  characters, ASCII and UTF-16LE/BE) of its added lines, so a key embedded in a binary is still
  scanned; so is a file whose first bytes are an ELF, Mach-O, PE, WebAssembly, ZIP or gzip header
  when its name does not claim to be text (an extension-less `tools/protoc`), and one whose path
  matches `workspace.nulAllowedPaths`. The first 64 KiB of the strings go to the model, marked
  `strings truncated` when there are more; every string past that is checked locally for the shape
  of a credential and a match is kept; more than 8 MiB of strings fails closed. A file whose every
  line is UTF-16 text of the Latin-1 range (every character's other byte a NUL) is decoded and
  kept whole as UTF-8. Every other file is kept whole with control characters made visible, never
  cut, and a NUL byte on one of its added lines puts a `[NUL byte in text file <path>]` line ahead
  of its section, which `runPostDiffSecurityGate` turns into a CRITICAL `hidden-content` finding
  before any model call. A path is read from the `diff --git` line as git wrote it, so a name git
  quotes (a quote, a backslash, a tab) is unquoted first. An agent run's delivery gate reads its
  diff through the same function (`diffBetweenCommits`) from the trusted container, and
  `mergeBranches` runs no setup command, merges the shas it recorded with the resolver's hooks-off
  merge and pushes the tracked sha.
- The merge-conflict resolver commits its merges the same way. Right after the checkout is reset to
  the target, and before the setup command or any agent turn, it records the start commit and every
  source tip (`recordMergeInputs`), and each merge takes in that sha, never the ref name. Before each
  merge it rewrites the repository config from the same allow-list as authenticated git calls and
  deletes `.git/info/attributes`, so a merge driver, filter or attribute the agent planted does not
  run. For a conflict it snapshots the index; afterwards it stages the conflicted files, refuses any
  other change to the index, commits with hooks off, accepts the commit only if its parents are
  exactly the two recorded tips (read from the commit object) and its committed tree, outside the
  conflicted files, equals the snapshot's stage-0 entries (so a merge the agent committed itself and
  then unstaged from is refused). It scans everything that changed against the recorded parent with
  no pathspec, for its own resolutions and for every clean merge made after its first resolver
  session, and pushes the sha it tracked.

**Security scanners.** Seven run during agent execution at distinct stages: sensitive file, pre-write content, shell
command, code security, skill content, LLM output, and memory content. All but the pre-write content
check match DB regex patterns. Table and rules in
[AGENTS.md §6](../AGENTS.md#runtime-security-scanners); the dashboards are `/admin/security` and the
per-run panel on `/runs/[id]`.

A launch-time check sits beside them and is not one of the seven. The Description scan
(`gateway/src/lib/descriptionScan.ts`) screens a description a person typed, on the template-run route,
`POST /work-requests` and the Slack run modal, against the INJECTION patterns only. It is advisory: it
never blocks a launch, and it records matched pattern labels in the launch's audit row. See
[`concepts.md`](./concepts.md#running-work).

---

## 9. Key Design Decisions

The load-bearing ones, with rationale:

| Decision | Rationale |
|----------|-----------|
| `RunnableWorkflow` over a hardcoded workflow | Teams configure and version their own DAGs without code changes |
| Pure interpreter in `shared` | Importable by the V8 workflow isolate, by tests, and by the gateway — none of which can take a Temporal dependency |
| `Dispatcher` interface | Decouples spec traversal from activity dispatch; makes the engine testable with a mock |
| Frozen `specSnapshot` + `agentVersions` per run | A run is reproducible; later edits cannot rewrite what already happened |
| DB-backed model config | Per-team and per-template model overrides with no env vars and no redeploy |
| AES-256-GCM for credentials | Keys encrypted at rest; `CONFIG_ENCRYPTION_KEY` is the only LLM-related env var |
| Three auth paths | CLI and CI use PATs, browsers use session cookies, and the bridge issues short-lived JWTs for the API surface |
| Docker by default, Kubernetes pods optional | Docker needs no cluster and runs under Compose; `WORKSPACE_BACKEND=kubernetes` runs agent workspaces as hardened pods on a cluster that enforces NetworkPolicy |
| Temporal for orchestration | Durable execution — runs survive crashes, wait days for human and CI signals, and replay deterministically |
| pgvector for memory | Semantic retrieval surfaces relevant past lessons into agent context |
| Human-governed merges | By default nothing merges a PR and a signal bridges the merge webhook (see §10); the opt-in exceptions are `auto` mode's native auto-merge and bot approval of low-risk changes ([pr-evaluation.md](./pr-evaluation.md)) |

---

## 10. Limitations

- **Sandbox runtime gates run only at worker boot.** They do not continuously verify runtime or network changes. Docker's gate samples IPv4 private HTTP and public TCP and refuses an inconclusive public pre-check. Default runsc's netstack bypasses namespace OUTPUT rules despite verified read-back. runsc-host restores Linux namespace filtering by exposing the host kernel netstack, so its isolation differs from default gVisor. Copy visibility requires disabling gVisor's root overlay and shared rootfs access; copies into internal tmpfs mounts such as `/tmp` remain unsupported. Kata requires usable KVM/nested virtualization and adds per-group VM and helper overhead. Kubernetes validates the returned RuntimeClass name, not the cluster's handler implementation or VM isolation, and its node/CNI setup needs separate validation.
- **Docker Kata supports only IPv4 tcfilter.** IPv6 is dropped even when explicitly allowed; ARP is forwarded and other L2 protocols are dropped. macvtap and unknown layouts are refused. Denials DROP rather than REJECT and can time out. A fresh conntrack zone and verified two-direction guards separate policy generations; a failed replacement destroys the group. runc/runsc-host retain iptables.
- **Kata containers in one step share one VM.** The author and its sidecars/preview services are not separated by a VM boundary. Trusted runc holders/helpers and a prebuilt trusted image are required. Docker policy-broker profiles for owned CRI sandbox annotations and runc exceptions are not included. The tested Kata Go shim is deprecated upstream; Rust shim profiles are not validated.

Current constraints of the system as built. Deliberate product boundaries are in
[product-overview.md §7](./product-overview.md#7-non-goals--out-of-scope).

- **A scoped personal access token reaches only the routes that opted in.** Its `runs:*` scopes
  cover the routes a service token may call and `read` covers plain reads; there is no scope for any
  other write, so submitting a work request, an epic or a PRD run, answering a human step or editing
  configuration needs a token with full access. A launch made with a scoped token is still the
  owner's launch, so the run, and an orchestration's sub-agent runs, act with the owner's access.
  Scopes are fixed when the token is created; changing them means issuing a new token.
- **A scoped token's standing is decided at the gateway only.** An administrator's scoped token acts
  without platform-admin standing in every gateway decision, but a run it launches is re-checked in
  the worker against the launcher's stored role, which still holds it. A route without a capability
  that checks for an administrator inside its handler is closed to `read` only because
  `READ_SCOPE_MEMBER_ROUTES` does not list it; that list is reviewed by hand, not derived.

- **Service containers have a fixed size and it is not configurable.** A service sidecar (a database
  or cache started next to the workspace) gets 512 MiB of memory and 1 CPU on both backends, and on
  Kubernetes 4Gi of ephemeral storage, whatever the workspace size is. A service that needs more
  (a search engine, a SQL Server image) is killed for memory, and one that writes past the storage
  limit gets the whole pod evicted, workspace included. The `workspace.memory` and `workspace.cpus`
  settings size the workspace container only.

- **The post-diff security scan refuses what it cannot read whole.** The text sections of the diff
  it reads are whole (no lockfile or minified-file exclusion, no truncation), because a cut or an
  exclusion is a place to hide a payload. A diff over 300,000 characters fails the step as
  `SECURITY_GATE_DIFF_TOO_LARGE` (non-retryable) before any model reads it, and before the push on
  the implementer paths. An agent run's delivery gate alone reads a larger diff, up to
  `agentRun.maxReviewedDiffChars`, in parts plus a cross-part pass, each a whole read of its part
  ([agent-runs.md §4.1](./agent-runs.md#41-the-push-policy-and-the-gate)). A smaller change that is still too large for the `securityReview` model's
  context makes the gate call fail, which fails the step as `SECURITY_GATE_UNAVAILABLE`
  (non-retryable) rather than passing it unscanned; so does a diff too large to read from the
  workspace, one whose output was cut short, and a binary with more than 8 MiB of printable strings.
  A binary is scanned through those strings only (ASCII and UTF-16), so a secret stored in a way
  that is not printable text (compressed or encoded inside the file) is not seen. Only the first
  64 KiB of a larger binary's strings reach the model; past that only strings with the shape of a
  credential are kept, so a secret without such a shape beyond the cap is not reviewed. Binary is
  decided by file name and, for a name that does not claim to be text, by an executable or archive
  header at the start of the file, which the diff shows only when its first hunk starts at line 1;
  UTF-16 text is decoded. Any other file that adds a NUL byte is refused as `hidden-content`; the
  `workspace.nulAllowedPaths` setting is the override for a file whose name cannot change (a
  fixture, a tool-fixed name, an unlisted extension, an extension-less binary changed mid-file,
  UTF-16 text outside the Latin-1 range). A repository can instead store UTF-16 text as UTF-8 with
  `working-tree-encoding` in `.gitattributes`.
- **The gate does not review executable artifacts.** A committed `.so`, `.dll`, `.dylib`, `.exe`,
  `.jar`, `.class`, `.wasm`, `.node`, `.pyc` or `.dex` (a modified `gradle-wrapper.jar`, say) is
  reduced to its printable strings and passes if those look benign. Such a change reaches a draft
  pull request that a human merges (in a repository in `auto` mode, GitHub may merge it once a person has marked it ready and it qualifies as low-risk), but CI runs on the pushed branch first, and the test and build
  code an agent writes executes in CI too. Treat executable artifacts as code: CODEOWNERS or a
  branch rule should send them to a reviewer.
- **The recorded base is what the unguarded steps now depend on.** A step reports the change against
  a sha read before the agent ran. That read happens in the same container the agent later controls
  and trusts the checkout's object database at that moment; a clone that was already tampered with
  before the first turn (a poisoned custom image) is outside this. The read, the commit and the
  push are pinned against the configuration, refs, hooks and grafts the agent can reach. Replacing the
  `git` binary (or `sh`) in the container, which needs root there, is outside that model and defeats
  every git-based check.
- **Clean merges before the conflict resolver's first session are not scanned as resolver output.**
  A source branch merged without conflict, before any agent ran in the checkout, arrives with the
  changes it was scanned for when it was pushed. Every merge from the first resolver session on is
  scanned whole, clean or not, which costs a read of the source branches' own changes again. The
  config rewrite before each merge shares the limit of authenticated git calls: a process an agent
  left running can race it. That re-read also applies the NUL rule to a file a person pushed to a
  source branch: one that adds a NUL byte and is neither named like a binary, UTF-16 text nor on
  `workspace.nulAllowedPaths` is refused there although it was accepted when pushed.
- **GitHub is the only source-control provider.** GitLab and Bitbucket are not implemented; the
  provider registry has no entry for either, and a repository whose `scmProvider` is anything but
  `github` is refused where a GitHub credential is chosen and by the worker's activities
  ([Source-control provider seam](#source-control-provider-seam)).
- **The refusal of a GitHub credential for another provider's repository is a convention at its
  choke points, not a property the compiler or a check proves.** It holds where a repository row's
  `scmProvider` is passed to `resolvePlatformCredential`, `resolveUserCredential` or the permission
  lookups. Code that builds a GitHub client from `resolveGitHubConfig()` directly and aims it at a
  repository's URLs bypasses it, and `yarn invariants:check` does not see that. The GitHub
  credentials that are not tied to a repository row are unaffected by design: the sign-in
  organization check, the repository listing, the account-ownership check for stored logins, and
  the approver App and host-credential probes.
- **Standing an arming down for a repository that left GitHub is best effort.** The skip-and-disarm
  path reads the row as the GitHub repository it was; a transient failure is retried, but if its
  URLs now point at a host the GitHub credentials do not serve, the standing refusal is logged and
  the arming is left for a person to cancel. The path runs only for a stand-down trigger (a
  repository or feature switched off, a `disarm-sweep`), because a row of another provider receives
  no webhooks.
- **A repository that left GitHub keeps its recorded permission rows** until
  `repoAccess.viewStaleAfterHours` stops counting them; nothing deletes them when the column
  changes.
- **The tests for the credential refusal pin outcomes, not layers.** A suite asserts that a request
  is refused or that no call is made, not which of the several choke points did it, so a refusal
  moved from one layer to another keeps the suite green.
- **A node's `status` field writes the live domain status only**, as a free-form string; it does not
  update the pinned run record. The `onFailure` / `onExhausted` terminal shorthand cannot end a run
  `CANCELLED`.
- **The generic `http_api` connector is narrow.** The base URL must be https, at most 2048
  characters, without encoded dots, slashes or percent signs, `.`/`..` segments or port 0, and
  there is no private-network opt-in. A response is read to at most 256 KiB and the serialised
  result is held to the same figure: capped text comes back with `truncated: true`, and a body
  whose content type is not JSON, NDJSON, XML, YAML, `text/*`, form data or a `+json`/`+xml` type
  is not returned at all (`body: null`, `bodyOmitted: 'binary'`, with the content type and length
  in `headers`); a response with no `Content-Type` is treated the same way, even when it is JSON.
  A bearer or header token must be printable ASCII without spaces, so a value such as
  `Token abc` cannot be stored for `header` auth. HubSpot responses over the same cap fail. There is no pagination helper, so a
  caller walks pages with repeated steps. `runTool` `request` is governed as a mutation even for a
  GET, because governance keys on the tool name and `request` is not on the read-only list.
- **`http_api` `readSource` is an ungoverned, credentialed GET.** It takes no approval and writes
  no ledger row, and its path, query and the connection's token are the only inputs that decide
  what is read. An API whose GET has side effects therefore bypasses approval through `readSource`;
  point a template at such an endpoint with `writeOutcome` or `runTool` instead. A read takes no
  per-request `headers` (the connection's `defaultHeaders` still apply).
- **The `http_api` base path is a request-construction boundary, not an authorization boundary.**
  The connector refuses paths that would leave the prefix as written (`..`, `;`, encoded dots,
  slashes or percent signs, backslashes) and headers that rewrite the path or method
  (`X-Original-URL`, `X-HTTP-Method-Override` and kin, `Forwarded`, `X-Forwarded-*`), but the
  server decides what a path means, and the token is bound to the origin, not the path, so a team
  lead can change the prefix without re-entering it.
- **A 429 or a failed name resolution is retried, a refused destination is not.** For `http_api`
  both leave nothing sent, so a governed write releases its ledger claim and Temporal retries it;
  a destination the SSRF guard refuses fails permanently. `hubspot` treats a 429 the same way, and
  a name-resolution failure (`ENOTFOUND` or `EAI_AGAIN` on the transport error or its cause chain)
  too; any other transport failure may have reached the provider, so a governed write stays
  pending and its retry is refused as ambiguous.
- **For an `mcp` `writeOutcome` or `runTool`, approval is checked after the server is contacted.**
  The core connects and lists the server's tools before it can classify the tool and check the
  approval gate, as the `mcp` node does, so a call that is then refused for want of approval has
  already opened a connection with the credential.
- **`hubspot` covers CRM v3 objects through a private-app token only.** There is no OAuth app flow,
  and no associations, batch or other API families.
- **An MCP tool-level error fails the generic steps, and is never retried, even for a read-only
  tool.** A result with `isError: true` fails `readSource`, `writeOutcome` and `runTool` with a
  non-retryable error naming the tool, not the result text, so a transient server error is not
  retried by Temporal. For a governed call the core has already recorded that result as done, so a retry of
  the same step replays it and fails again instead of calling the server twice; the `mcp` node
  itself returns such a result as ordinary output.
- **Historical PRs without a repository-matched active workflow and run remain unattributed.**
  Historical human-step and approval rows do not have a resolution source and remain null.
- **The input cap bounds dollar-equivalent input tokens, not dollars.** Output tokens have their own
  cap, and a run's cost is the sum of both. A cache-heavy run counts well under its raw total, so
  the effective headroom of such a run is larger than a raw count gave it. Cache writes count above
  raw (1.25x for 5 minutes, 2x for 1 hour on Anthropic), so a run that keeps rewriting its context,
  for example after a tool-turn gap longer than the cache TTL, can reach the cap at roughly 1.6M
  raw tokens: the cap is reached above the raw rate as well as below it. A loop of uncached input
  reaches it at the raw rate.
- **The Mastra implementer runtime debits once per turn.** Its usage is recorded after the turn
  ends, so one turn can pass the cap before the check fires; the harness runtimes debit each model
  call as they report it.
- **The runless cap is not weighted.** `workflow.runlessMaxInputTokens` sums raw trace tokens.
- **A run that predates the counted column carries its raw input total as its counted total.** It is
  held to the raw figure it had accrued and counts only later calls at the dollar-equivalent rate.
- **The counted column is written only by a build that knows it.** After a rollback to an older build
  and a re-upgrade, the calls the older build recorded are missing from the counted total, so those
  runs have headroom equal to what they spent meanwhile; nothing backfills it again. A worker that
  starts before the gateway has applied the migration fails on the missing column.
- **The usage top-runs ranking is exact only up to a 5,000-run list per source.** With the live
  traces and the rollup both in play, a run is missed only if it ranks below 5,000 in both
  sources and still places in the top ten by the two added, after the threshold test has already
  forced the widening. Rollup rows have no foreign key to a run, so a deleted run keeps its rollup
  spend in the totals and breakdowns but is omitted from `topRuns`; the lookup considers the 200
  costliest ranked runs, so more than 190 deleted runs ahead of the live ones would shorten the list.
- **Run retention removes history, and the run-level view of spend with it.** A deleted run drops out
  of the run list, the run viewer, `topRuns`, its eval results and its autonomy decisions. Spend already
  in the usage rollup, in `ActiveWorkflow` and in the monthly usage tables is kept, so totals and
  breakdowns do not shrink for a rolled-up day, but a day still read from live traces loses the run's
  calls.
- **A window longer than the retention period silently loses data.** The global and per-template
  analytics (cost, estimated human time saved, success rate, autonomy share, and the previous-period
  comparison) and the Slack channel run and spend list are computed from `WorkflowRun` rows. The
  analytics presets are 7, 30 and 90 days and a custom range may reach 365, and each view also reads an
  equally long previous period. Retention below 90 days truncates the 90-day preset, below 180 its
  previous-period comparison, and below 365 the longest custom range, with no marker that rows are
  missing. The 30-day floor is kept because it is the shortest period that is safe for the rollup and
  for PR feedback; choose a value that covers the windows your operators read.
- **A run is kept, or deleted, one sweep at a time.** The sweep keeps a run with traces and no rollup
  row, so with `AGENT_TRACE_ROLLUP_BACKFILL_DAYS` at `0` the runs from before the rollup was first
  enabled are never deleted until that backfill has built their days; the same holds while
  `AGENT_TRACE_ROLLUP_ENABLED` is `false`. The check counts a run as rolled up when it has any rollup
  row, so a run spanning a rolled-up day and one not yet rolled up (a partial backfill) can lose the
  live spend of the latter. Every sweep starts from the oldest run again and
  walks forward, reading kept runs as it goes, until it has deleted 10,000, read 500,000 runs or used its
  6 minutes. A run that is kept for good (no rollup row, or a pending callback that never completes)
  therefore costs read time in every sweep, and if more kept runs than one sweep can read lie ahead of
  a deletable run, that run is not reached until they are no longer kept (backfill the rollup, close
  the pull request, deliver or retire the callback). Runs with object-store artifacts are not even
  read while no bucket is configured, nor runs with filesystem-store artifacts while no store
  directory is configured, and are kept forever. Pending callbacks and runs
  with an open pull request are kept only while that is true: once the delivery completes or the pull
  request closes, the next sweep deletes the run. A run with a step started or a trace written since
  the cutoff is kept too, because a workflow id that is started again keeps its first execution's end
  state.
- **Run retention can leave dangling ids and half-cleaned runs.** `EvalCase.sourceRunId`,
  `KnowledgeItem.producerRunId`, `TranscriptAccessLog.runId` and audit-log rows keep pointing at the
  id of a deleted run. Artifact objects are deleted with the currently configured bucket, not the
  row's `s3Bucket`: with the object store unconfigured, runs that have object-store artifacts are kept
  forever (the query leaves them out), and a filesystem artifact whose store directory is not the one
  that wrote it (the store marker differs) fails closed and keeps its run. A public evidence copy is
  deleted from the row's `publicBucket`, else from `UI_EVIDENCE_PUBLIC_BUCKET`, through the same
  object-store client, so a deployment that names a public bucket but no object store keeps every
  run that has screenshot evidence. A run kept after some of its artifacts were deleted has lost
  those artifacts, and the next sweep retries the rest. A transcript of a deleted run loses its run
  link and is then readable by an ADMIN only.
- **A PRD parent that re-runs its launch step can relaunch a child whose run was deleted.** PRD
  recovery treats "a `WorkflowRun` exists for the child's work request" as proof the child was
  launched. The sweep cannot tell that a run belongs to a still-running PRD parent: a child's request
  id is a hash of the parent's request and story index, and its ledger row carries no parent
  workflow id. Keep `workflow.runRetentionDays` longer than any PRD run can take to finish.
- **`byUser` scans per run while the sweep is off.** Days without a rollup are grouped by
  (run, Temporal run id) and each run's launcher is read from `workflow_runs`, in chunks, so a long
  window with no rollup costs a scan proportional to the number of runs. Rolled-up days read a
  stored launcher instead. The backfill builds ten missing days per sweep, so a long history takes
  several sweeps to become fast.
- **The usage rollup can differ from the live figures in two cases.**
  - *Deleted spend.* A rollup row has no foreign key, so spend of a run that was deleted (directly,
    or by the cascade from its team or request) stays in every rolled day, while the same spend
    vanishes from days still read from `agent_traces`. Totals, breakdowns by team, organization,
    agent and model, and unattributed spend therefore shrink for a day only as it is rebuilt, and
    `topRuns` omits the run.
  - *Late commits.* A trace committed after its day's last rewrite but stamped with that day
    (the stamp is the transaction start) is missed once the day passes the two-day horizon, for
    example when the sweep stops running for a while. Rebuild the day (delete its rollup rows and
    let the backfill rebuild it) to include it.
- **The usage rollup does not see late traces older than two days, or runs it cannot attribute.**
  The sweep rewrites only the last two completed UTC days, so a trace written into an older day
  after its rollup was built is missing from the rollup until that day is rebuilt (a backfill
  skips days that already have rollup rows; delete a day's rows to force it). Days the sweep has not
  reached are read from the live traces and are exact. `byUser` counts a trace only when its run row
  and Temporal run id identify the launcher: assistant turns and other runless traces have no
  launcher, and a run launched before the Temporal run id was recorded is unattributed.
- **The Kubernetes backend runs agent workspaces only.** Shell steps, container steps and
  sidecars need a volume shared by several containers in turn, which a pod's `emptyDir` cannot
  provide; with `WORKSPACE_BACKEND=kubernetes` they fail with a non-retryable
  `WORKSPACE_BACKEND_UNSUPPORTED` before touching anything. Run them on a Docker worker.
- **Remaining in-workspace authenticated git exposes the credential to its own process tree.** The
  in-container shell expands `$ASW_GIT_AUTH` into git's argv, and the variable is in the
  environment of every process the script starts. The stray-process sweep that opens each
  `gitAuthed` call is what keeps an agent's leftover processes from reading either; the initial
  clone and dependency checkouts have no sweep. Review fetches, repeated CI-verification setup,
  dependency, submodule, LFS and knowledge-base operations still run in the workspace; some follow
  repository setup or test execution. Trusted bundle delivery does not isolate those operations.
- **A shell step's clone helper shows the git credential to the Docker host.** The helper's shell
  expands `$ASW_GIT_AUTH` into git's argv, so the header is in that process's command line for the
  length of the clone, visible in `ps` on the worker host. The `docker run` argument list carries
  only the variable's name. Shell steps do not run under the Kubernetes backend.
- **The pinned Claude Code settings file is writable by the agent.** When a provider `apiBase` may
  carry a credential, the highest-priority settings layer is staged as a file under the harness
  home, owned by the user the agent's shell runs as, and rewritten every turn. The URL and the key
  are already in the harness's environment, so the file adds no new secret, but an agent that edits
  it can change what a later read of that layer returns.
- **A Kubernetes worker is a single replica.** The model proxy and the registry proxy keep their
  token registrations (and the registry allowlist) in the worker's memory, so a pod whose request
  reached another replica would be refused. There is no worker autoscaling until that state is
  shared.
- **Kubernetes workspaces lack two Docker protections that have no per-pod equivalent.**
  `--pids-limit`: Kubernetes has only the kubelet-wide `podPidsLimit`, so set it on the node
  pool; `WORKSPACE_PIDS_LIMIT` is not applied. The `NET_ADMIN` metadata sidecar: PodSecurity
  `restricted` forbids it, so the NetworkPolicy does that job, and `WORKSPACE_DNS` is not applied
  either (workspaces use cluster DNS so a Service name resolves).
- **The orphaned-workspace sweep is periodic, bounded by age, and runs on one worker.** A Docker
  container that leaks is removed once it is seven hours old, not when its worker dies. A Kubernetes
  pod that has failed or been deadline-killed is deleted at the next 15-minute sweep, but a pod
  orphaned while still running is deleted only once it is terminal or ten minutes past its
  `activeDeadlineSeconds`, which defaults to 86,400 s, so it can hold its share of the namespace
  quota for up to that maximum lifetime; `K8S_WORKSPACE_MAX_LIFETIME_SEC` is the lever. A sweep
  removes at most 25 pods and leaves the rest for the next one. The sweep runs wherever the
  scheduled activity lands, so on a deployment with workers on separate Docker hosts only the host
  of the worker that picks it up is swept in a given tick.
- **The Docker sweep trusts its marker label.** Any container on the same daemon carrying
  `auto-swe.workspace=true` and an old `auto-swe.created-at` (an image `LABEL` run by something other
  than the worker, say) is treated as a workspace and removed; the worker's own `--label` flags
  override an image's labels. Containers created before the labels existed carry no marker and are
  never touched, and neither are the `runHelper` git containers, the short-lived metadata-block
  container, or the step volumes (`createVolume`). The sweep is off with `WORKSPACE_REAPER_ENABLED=false`.
- **The registry-proxy token is still readable inside a Kubernetes workspace and to a namespace
  reader of Secrets.** It is in the process environment of the workspace container by design
  (Corepack and Yarn Berry read it from there), and anyone with `get secrets` in the workspace
  namespace can read the per-pod Secret while it exists, as can anyone with etcd access (Secrets
  are base64 in etcd unless the cluster encrypts them at rest). The token is only valid for that
  run's registry proxy and its allowlist, and dies with the worker's in-memory registration. A
  worker that dies between creating the Pod and the Secret leaves no Secret at all: the pod sits
  in `CreateContainerConfigError` until its `activeDeadlineSeconds`, and the orphaned-workspace
  sweep deletes it ten minutes later. Every Secret that does exist
  is owned by its pod from creation, so no Secret can be orphaned.
- **Kubernetes Pod admission is not Secret ownership authorization.** The namespace's
  ValidatingAdmissionPolicy requires the NetworkPolicy role label, disabled token automount,
  default/designated service accounts, safe volumes and the configured runtime class. Secret env
  references must name the pod's own `<pod>-env` Secret; `envFrom` is forbidden, including in init
  and ephemeral containers. CEL cannot check that Secret's owner UID. Regular workspace names
  have 64 random bits and resist blind guessing but are discoverable through the worker's Pod
  list/get rights; name reuse
  during Secret garbage collection can expose a previous workspace's Secret. PodSecurity stays
  `restricted`, so root/capability-adding preview services remain rejected without an operator
  exception. The admission readiness gate runs at boot, not continuously.
- **Kubernetes `copyOut` runs the agent's `tar`.** The archive is validated before it is
  extracted anywhere, but the export itself is produced by a binary in the agent-controlled
  container, so a hostile run can make it fail or produce an archive that is refused.
- **A run fails permanently on any non-Temporal error from workflow code.** `RunnableWorkflow`
  turns every such error into a non-retryable `WORKFLOW_SPEC_FAILED`, because the spec failures that
  produce them are deterministic. A bug in the workflow code itself is therefore not retried by a
  later deploy either: the run fails, and the work is started again rather than resumed.
- **Step records are cut, not spilled.** A string over 8,000 characters in a step's recorded inputs,
  outputs or error is truncated in `workflow_steps`; only the run's final context keeps the full
  value (as an artifact), so a value a later node overwrote survives only in its truncated record.
  The run page offers the full text of a placeholder in a run's result, not of a cut step record.
- **A spilled result is readable only by a signed-in user, and renders whole.** The artifact route
  does not accept a service principal (`401 SERVICE_TOKEN_NOT_ALLOWED`) although
  `GET /workflow-runs/:id` does with `runs:read`, so a principal sees the placeholder and not the
  text behind it. The run page renders a fetched artifact, up to several megabytes, in full inside
  its modal.
- **Control-flow nodes are recorded only when they fail.** `set`, `cond` and `terminate` write no
  `workflow_steps` row on the happy path, so the nodes that decide a run's shape are largely absent
  from the per-step table. Analytics also skips `PENDING`, `RUNNING` and `SKIPPED`, and a fan-out
  branch records under a prefixed id (`fan[0]/impl`), so one node's failure rate is split across its
  branches rather than aggregated.
- **Approval latency reads shorter than the truth, and mixes every answerer.** A step still
  waiting has no answer time and is left out, so the figures rise as such steps resolve. A timed-out
  or cancelled step is closed by the system and is counted, not timed. In the policy-gated write
  pattern (`policyGatedWrite`), an `auto` decision routes around the approval node, so no step is
  created and that gate adds no near-zero wait; the interpreter does not enforce this, so a
  workflow that wires its approval node unconditionally still creates a step per run. A step
  answered by a script or service token through the API counts like any other, and the
  figures do not separate people from automation. On a multi-approver step the wait ends when the
  last needed approval arrives. The steps are grouped by the template of their run and by the
  window their request fell in, not by who was asked.
- **Per-agent-version figures describe usage, not outcomes.** Each `llm_response` row records the
  `Agent` row (`agent_id`, `agent_version`) that resolved for the call, and
  `GET /api/v1/platform/agent-library/:id/version-stats` sums them per version and model. The
  figures are not a controlled comparison and carry no run-outcome rate: the runs behind two
  versions differ in more than the version. `WorkflowRun.agentVersions` is a snapshot of the GLOBAL
  active versions at run start, not a record of what ran; `WorkflowRun.agentResolutions` records the
  row each agent key first resolved to in the run's latest execution, and the parents its model
  chain walked (best effort, so a key whose write failed has no entry), but not later resolutions
  of the same key. Embeddings and
  every row written before the columns have a null `agent_id`, and the rollup days built from
  those rows carry none and are not rewritten. See [agents.md §8.6](./agents.md#86-agent-version-attribution).
- **A run's branch name is recomputed by every activity, not pinned.** `branchPrefix` lives on the
  `WorkflowDefaults` singleton, and `executeImplementation`, the quality gates, the CI steps and a
  shell step each resolve it when they run. An edit between two steps of one run makes the later step
  compute a different work branch than the earlier one pushed to — though only where the step has no
  explicit override: a gate's `branch` config, a node's own `branch`, and a `CodeResult.branch`
  already in context each take precedence over the recomputed name. The failure mode is a step that
  cannot find the branch it expects (a gate then refuses rather than checking the wrong tree), or, if
  a branch of that name happens to exist, one that reads the wrong tree. Unlike the interpreter's
  bounds, this is not a run-pinned setting — see
  [configuration.md §4](./configuration.md#4-run-pinned-settings) for what is pinned and why.
- **`Idempotency-Key` on `POST /work-requests` has an in-progress window and never expires.** The
  ledger rows are written before the Temporal start, so a same-key request that arrives while the
  start is in flight gets `409 IDEMPOTENCY_KEY_IN_PROGRESS` (`Retry-After`), not success: the key only
  replays once `RunInput.startedActiveWorkflowId` is stamped after a successful start. If the start
  fails the rows are deleted and the key is free. Two failures can leave the key `IN_PROGRESS`
  indefinitely, and they need opposite remedies; an operator tells them apart by asking Temporal
  whether the workflow id of the `ActiveWorkflow` row exists (Temporal UI, or `temporal workflow
  describe`). (1) The stamp write failed after a successful start (the gateway logs `could not confirm
  idempotent launch`, or it died between the start and the stamp): a run **is** live. Set
  `run_inputs.started_active_workflow_id` to that run's `active_workflows.id`; the key then replays
  normally. (2) Compensation failed after a failed start: no run exists (Temporal has no such
  execution). Delete the leftover `ActiveWorkflow` row and then its `RunInput` row; the key is free. In
  neither case does the key turn into a false success. Keys are never expired or swept, so a key is permanently bound to its first ticket,
  repository, description and budget tier. A concurrent same-key loser whose winner then failed to start
  gets `409 IDEMPOTENCY_KEY_RETRY`. Only this route honours the key on `RunInput`; the generic triggers
  hash it into a workflow ID instead.
- **Tenant isolation is application-layer only.** Org and team membership are checked on the routes;
  there are no database row-level policies. A missing check is a data-exposure bug, not something
  the database will catch. The shared Prisma singleton carries a `tenantGuard` extension — applied
  once, in `db.ts`, and everything else decorates or imports that singleton rather than building a
  second client, so gateway and worker are covered by the same attachment. It fails a multi-row
  query (`findMany` / `count` / `aggregate` / `groupBy` / `updateMany` / `deleteMany`) on a model
  with a `teamId`/`orgId` when the query has no tenant predicate. A predicate has to *narrow*:
  `NOT`, a `not`/`none` operator, and a null `channelId` are all read as unscoped, since each
  matches every tenant but one; so is an `undefined` value (`{ teamId: undefined }`), which Prisma
  drops from the filter entirely. Every
  call site is accounted for: a deliberate cross-tenant read declares itself with
  `runUnscoped(reason, models, fn)`, and the common `admin ? {} : filter` shape uses
  `asPlatformAdmin`,
  which keeps the guard live for everyone except the role meant to see everything. It throws in
  every environment by default, so a missing tenant filter fails fast rather than leaking data; set
  `TENANT_GUARD_WARN=1` to warn instead of throw while triaging false positives. Single-row lookups
  are deliberately unguarded — `findUnique` by id is the normal fetch-then-check shape — and raw SQL
  bypasses the extension entirely. This is defence in depth, not the row-level security it stands in for.
- **A built-in template's `workspaceProvider` follows its spec.** It is filled only where the row
  has none, together with an auto-activated new built-in version; nothing records the value an
  earlier release shipped, so a release that changes it for an already-seeded template does not
  reach an existing deployment.
- **A retired built-in is archived, not removed.** Its row, versions and runs stay, and an
  untouched row is archived at the next boot. A retired template an admin edited, made the default,
  or is running an experiment on, or one an automation, schedule, template webhook or service
  principal still points at, stays `ACTIVE` with a warning until an admin archives it, and a
  team's own copy of the name is never touched. Nothing records that an admin reactivated an
  archived built-in, so an administrator who wants a retired built-in back makes a copy;
  reactivating the built-in row is undone at the next start-up.
- **A built-in `inputSchema` moves only from a value a release recorded.** A schema change that is
  not added to `PREVIOUS_BUILTIN_INPUT_SCHEMAS` never reaches an existing deployment, and one that
  is still skips a template an admin moved off its built-in version, archived, or is running an
  A/B experiment on: those keep the old schema until an admin updates it.
- **A `runUnscoped` exemption still covers repeat queries on the models it names.** It is an
  `AsyncLocalStorage` region, so everything awaited inside inherits it; naming the models bounds
  that — a query on anything else inside the block still fails — but a *second* query on an
  already-named model does not. That is the residual hole, and it is deliberate: several call sites
  legitimately wrap a `Promise.all` of two or three queries on the same model, so a
  one-query-per-region rule would not fit them.
- **The guard is enforced at run time but audited statically.** Route tests decorate a mocked
  Prisma, so the extension never runs on them and a forgotten filter there is caught only by the
  source check. The runtime guard throws by default; only `TENANT_GUARD_WARN=1` turns it into a log
  line, and then a forgotten filter can reach a log line nobody reads.
  `tenantGuard.coverage.test.ts` closes that by reading the source: every mass query on a tenant-scoped model must carry a tenant key in an inline
  `where`, or sit inside a `runUnscoped`/`asPlatformAdmin` that names *that* model. It also fails if
  any file outside a named allowlist constructs its own `PrismaClient`, since a second client is an
  unguarded one. It parses rather than pattern-matches, and hands each reconstructed `where` to the
  guard's own `hasTenantPredicate`, so the audit and the runtime rule cannot disagree about what
  counts as scoped. What it cannot see is anything needing types or a call graph: a `where` hoisted
  behind a variable, a helper call, or a conditional spread is undecidable to it. Those few sites
  are listed by name in the test, verified by hand, and each entry declares how many call sites it
  covers, so the allowlist cannot widen without someone editing it.
- **A sandboxed command gets at most 50 minutes, whatever its `timeoutMs` says.** The `shell` and
  `containerStep` schemas accept a `timeoutMs` up to one hour, but the step's activity also has one
  hour, and a shell step clones before its command and commits and pushes after it. The worker caps
  the command's wall clock at 50 minutes so the activity cannot time out (and be retried) while the
  first attempt may still push; a stored spec asking for more is not rejected, it runs under the cap.
- **Under `open`, shell-step allowlisting is cooperative.** The DNS filter does not restrict
  literal public-IP connections. Under `restricted`, the holder's proxy-only network lock prevents
  direct connections; wildcard allowlist matching happens in the proxy.
- **"Nothing merges" is a property of the catalog, not a boundary.** No activity calls an
  immediate-merge API and no seeded template merges (the opt-in `auto` mode of
  [pr-evaluation.md](./pr-evaluation.md) only asks GitHub to auto-merge later), but `shell` and `containerStep` nodes take
  `network: 'egress'` against the team's allowlist. A team that allowlists the GitHub API host and
  supplies a token can author a DAG that merges. The guarantee covers what the platform ships; it
  is not enforced against what a team authors.
- **Non-root workspaces do not make arbitrary images safe.** Custom images must provide tools and
  writable application paths for UID/GID 1000; image files outside the prepared workspace directories
  are not recursively reassigned. `WORKSPACE_RUN_AS_ROOT=true` preserves the image's user, including
  root when that is its default. Shell/containerStep author containers and their sidecars still use
  image-defined users: their volumes can hold root-owned clones or operator host mounts, and this
  control does not change ownership of those mounts. Network holders and trusted helpers are unchanged.
- **Non-delivery authenticated git still runs inside the workspace.** The agent owns its checkout
  and HOME; the root opt-out can also let it replace system binaries. The sweep before each
  authenticated call kills what the agent left running, but it is a
  scan of `/proc`, not a freeze of the container: a process that forks faster than the two stop
  passes can reach it may survive, and a process started by another `docker exec` in the instant
  between the sweep and the call is not covered. A replaced `git` binary (or `sh`, `sed`) is not
  touched by the sweep at all; the config rewrite, the repository pin and hook suppression close
  the configuration routes, not that one. The same limit applies to the test-integrity guard of fix
  sessions, which reads the change with that `git` (see the Limitations of
  [ci-failure-triggers.md](./ci-failure-triggers.md#limitations)): tampering below git defeats every
  git-based check. Implementer/fix/merge delivery isolates the credential and validates object
  integrity and ancestry in a fresh trusted container, but does not re-run those semantic guards
  there. Review fetches, repeated CI-verification setup and dependency/submodule/LFS/knowledge-base
  checkouts retain this in-workspace credential boundary. Agent runs additionally check content
  and push from a fresh container the agent never ran in
  ([agent-runs.md §4](./agent-runs.md#4-delivery-and-the-trust-boundary)). The
  hardening also ignores `/etc/gitconfig`, so a custom workspace image that configures a private CA
  or proxy there must set it through the environment (`GIT_SSL_CAINFO`, `HTTPS_PROXY`) instead.
- **The agent workspace keeps public internet access** under `open`; the Docker baseline is not
  default-deny. DNS remains available and names are not pinned, so a git host whose addresses change
  may need operator CIDRs. Docker shell/container steps with `network: egress` receive the same
  baseline before author code runs. Live Docker enforcement depends on the helper image and runtime;
  creation fails closed if rule installation or kernel read-back fails.
- **Scanner pattern edits propagate by TTL, not invalidation.** Gateway and worker are separate
  processes with independent 60 s caches, so a pattern change can take up to a minute to reach the
  worker and the two can briefly disagree.
- **Scanner regex execution is bounded, not proven safe.** Patterns run in a pooled worker thread
  killed at the `SCANNER_REGEX_BUDGET_MS` budget (default 250 ms) per scanned window, so a
  catastrophic one cannot wedge the process — but once it has overrun twice in isolation it is
  quarantined per process for 10 min: the blocking scanners then block on it outright until an
  admin fixes the row, the advisory ones run without it. See
  [agents.md §11](./agents.md#11-limitations).
- **The runless cap is bounded, not exact.** It sums persisted trace rows plus this worker's
  unpersisted calls, so calls in flight on another worker are invisible until their activity
  persists, an activity's own calls are invisible for the moment its trace write is committing, and
  the rows of a failed trace write count only on the worker that made them. A budget read that
  fails lets the call through rather than failing a call already paid for.
- **Metrics undercount at their edges.** `llm_calls_total` counts agent calls, not model round
  trips inside a tool loop. Prometheus `increase()` reads a new series' first sample as its
  baseline; status, source and tier series are seeded with a zero at boot, but a model's or agent's
  first call after a worker restart does not appear in increase-based panels. A process that ends a
  run and dies before its next periodic export loses that increment.
- **HTTP instrumentation depends on the preload.** A service started without
  `--import ./dist/instrument.js` (a hand-written `node dist/index.js`) still initialises the SDK
  and exports spans and metrics, but `http` and `fastify` go unpatched. With telemetry enabled, a
  hand-written `node` command without `--disable-warning=DEP0205` prints that warning at boot:
  `import-in-the-middle` registers through `module.register()`, which Node 26 deprecates in favour
  of `module.registerHooks()`, and neither it nor the OpenTelemetry instrumentation package offers
  that yet. The start scripts and Dockerfile `CMD`s pass the flag, which silences only that code.
- **A run's workflow span is exported when its workflow code ends.** A long run, a human-approval
  wait included, has no span in Tempo until it finishes, though its activities appear as they run,
  under a parent the backend does not yet have. A run terminated or timed out from outside never runs
  workflow code, so its span is never exported and its activities stay under a missing parent. A
  workflow error that is not a Temporal failure fails the workflow task, which Temporal retries, so
  it exports nothing until the run actually ends (that holds while the worker leaves
  `failureExceptionTypes` unset, as it does). Sinks run before Temporal records the completion, so a
  final workflow task that Temporal rejects or retries — a signal racing the end, a task timeout, a
  worker that dies mid-task — exports the span again; the duplicate has the same span id. The span covers the
  run, not the idle time between activities. A signal's link reaches only activities scheduled after
  it, and only the newest signal's: work already running when it arrives, and earlier signals, are
  not linked.
- **Log export is limited to pino and the Temporal logger.** Plain `console` output other than the
  audit lines stays on stdout only. An audit line outside an activity (the unit-test path) is stdout
  only. Workflow-code logs arrive through the SDK's sink after the activation that produced them, so
  they carry no trace context. Inside an activity an audit line appears twice in a container's
  output — once on stdout, once on the Temporal logger's stderr.
- **Usage is attributed at write time, not by repository.** The team and org breakdowns read the
  owner each trace row was written with, so rows older than those columns, spend with no
  derivable owner, and rows written while the run lookup failed land under "no team". The last are
  left ownerless on purpose: a row with an org and no run counts toward the org cap as runless
  spend, which would bill a run already counted from its ledger a second time. There is no per-repository breakdown. The page opens for anyone holding a usage
  scope (`GET /usage/scopes`, checked by `requireUsageScope()` in the page layout), so an organization ADMIN
  or team LEAD with a lower platform role can open it; the gateway limits which scopes each may read. The daily series is one aggregate per UTC day, so a 90-day window
  costs 90 small queries.
  A failed embedding writes no row, so embedding error rates always read 0%, and a row whose call
  succeeded with a degraded result can carry an `error` (the decomposer's singleton fallback does),
  so it counts as a failure.
- **The org cap counts unfinalized runs until they finalize.** A run whose workflow ended without
  finalizing it — terminated outside the worker, or cancelled before its first activity was
  recorded — keeps its accrued cost in the in-flight figure until the run reaper ends it, so it
  counts for up to the 10-minute grace plus a sweep interval, and for as long as the reaper is
  disabled (`RUN_REAPER_ENABLED=false`) or Temporal is unreachable. A sweep checks 200 runs, so with
  more unfinalized runs than that a stranded one is reached after at most
  `ceil(unfinalized / 200)` sweeps. The first sweep over a long history reaps 200 per interval,
  billing each into the current month and notifying no one for runs that ended over an hour ago, so
  that month's usage report carries the spend of every run reaped late.
  A run is counted for, capped under and billed to one organization, found in this order: its work
  request's connection, else — only when the request names none, as an epic child's and a scheduled
  fire's do not — the run's own connection, else — only when the run has no connection — the
  repository of the run's own ledger row, else — only when that row names no repository — the org
  its launch charged the request to (`RunInput.billingOrgId`). A connection that is found decides
  even when its team has no organization: the run is then billed to no one, never to the next
  source. A
  scheduled fire gets its connection and ledger row at its first activity, from the schedule's
  repository (and its branch and budget tier), so it is capped, counted in flight and billed to that
  repository's organization like any other run. For the same reason a running fire counts against
  its creator's MCP concurrency cap and appears in team-scoped workflow lists, as any launched run
  does.
  Spend with no org on it — a runless workflow with no derivable owner, or a connection-less run of a
  global template launched by a person or a template webhook, which no org decision gates — is
  outside the cap. An
  epic's planning is attributed to one team, the first repository the epic names, even when the
  epic spans organizations; each child run is billed to its own repository's organization.
- **The org cap is checked before each call, so spend can overshoot it.** A run's next call is
  refused only once the cached org spend has reached the cap. Up to one cache window (30 s) of new
  calls, from every run of the org at once, plus the full cost of every call or Claude Code harness
  turn already admitted, can land after the cap is crossed: an admitted call completes and bills in
  full, its cost reaches the ledger only after it returns, and a harness turn reports usage only
  when the turn ends. A spend or cap read that fails lets the call through. A
  repo-less channel task bills its channel, not an org, so the org cap never refuses it; a code-route
  channel task and a PRD run bill their connection's org and are refused like any run.
- **Budget enforcement is a gate, not a reservation.** `assertBudgetAvailable` refuses a call for a
  workflow whose tier is already spent, and `recordLlmUsage` accrues atomically and re-checks after.
  A workflow sitting just under its limit is still allowed one more call of unknown size, because a
  call's cost is not known until it returns. A true reservation needs a declared max-output-token
  budget per call site, which the agent configs do not carry.
- **Rotating `CONFIG_ENCRYPTION_KEY` needs both keys present.** `rotateEncryptionKey` re-encrypts
  every row, but the old key must stay in `CONFIG_ENCRYPTION_KEY_PREVIOUS` until it reports nothing
  left to move. Dropping it while rows remain at the old version makes those secrets unrecoverable —
  the run exits non-zero and names them for exactly this reason. Only one previous version is held,
  so two rotations cannot overlap.
- **Linear status sync resolves by state *type* when names differ.** Linear teams name workflow
  states freely, so an exact name match is tried first and otherwise the target maps through
  Linear's five canonical state types. A status with neither an exact name nor a type mapping
  no-ops rather than failing the run.
- **Replay guards command shape, not data.** The determinism fixtures cover every node type
  the interpreter dispatches, plus the finalization spill path, a workflow cancel during a fan-out,
  a signal timeout and a human gate inside a fan-out branch; `orchestration.replay.test.ts` does the
  same for the epic orchestrator (event-driven scheduling, planning, cancel) and the channel
  workflows (each assistant turn branch, the deferred-task wrapper, ambient, reactive). Temporal
  compares command type and sequence rather than activity arguments — permuting same-type branch
  activities replays clean either way. Replay also only guards paths a *recorded* history walked,
  so a new node type or workflow branch needs a new fixture; both replay tests assert their fixture
  list explicitly so losing one fails loudly rather than quietly narrowing the guard. An epic's or
  channel task's own children are guarded only as `RunnableWorkflow` histories, not as part of the
  parent's.
- **One signal delivery wakes one fan-out branch.** A `signal` node inside concurrent fan-out
  branches waits on the same name in every branch, and a delivery cannot be addressed to a branch:
  the first branch to resume takes it, and a sender must signal once per waiting branch for all of
  them to go on. Even that is reliable only when the deliveries reach the workflow in separate
  workflow tasks: a slot holds one payload, so deliveries that land in the same activation
  coalesce and the last one wins. A branch that wakes to an already-taken delivery waits out the
  rest of its own timeout; a run recorded before that re-wait (it sits behind
  `patched('shared-signal-wait-rewaits-on-empty-slot')`) replays as it ran, sending that branch to
  `onTimeout` at once. The per-branch names that human nodes get are not applied to `signal` nodes,
  because external senders such as the CI and merge webhooks signal by the spec name.
- **Generic workspace and outcome dispatch is wired end-to-end, with a write usable again by the same
  node.** `Connection.type`, `RunRequest`, `MemoryItem.entityType`/
  `entityId`, `workspaceProvider` on `WorkflowTemplate`, and outcome publishers are typed and
  registered. The generic trigger endpoints propagate the validated `payload` and `connectionId`
  through `RunInput` and the `RepoWorkRequest` that starts `RunnableWorkflow`, and the interpreter
  dispatches `resolveWorkspace`, `readSource`, `writeOutcome`, and `runTool` as built-in steps.
  The three steps that change something outside the platform — `writeOutcome`, a mutating `runTool`,
  and a non-read-only `mcpCallTool` — gate on the run's recorded autonomy decision and key the same
  idempotency ledger on the run, the node's recording id (its visit number on a loop's later passes)
  and the connection, so a retry of the same visit reuses the recorded result instead of acting
  again, while two write nodes, two fan-out branches, or two passes of a loop each act — a loop's
  *second visit* is a different node id, so it acts. That is completed-result caching, not
  exactly-once delivery: the remote call and the ledger row are not one transaction (see
  [autonomy-policies.md §4.1](./autonomy-policies.md#41-the-mutation-boundary)).
  A write node that names no explicit payload writes its own inputs, less `connectionId`. The
  steps are concrete for the connection types in `GENERIC_STEP_CONNECTION_TYPES`
  (`shared/lib/connectionTypes.ts`, the one matrix): `readSource` for Notion, Zendesk, issue
  trackers, Confluence, `http_api`, `hubspot` and `mcp`; `writeOutcome` for those and Slack;
  `runTool` for Zendesk, Slack, issue trackers, Confluence, `http_api`, `hubspot`, `mcp` and
  Notion. Any other pairing, including every step over `git_repo` and `readSource` over
  `slack_workspace`, fails with a non-retryable `CONNECTOR_NOT_IMPLEMENTED` before the provider is
  contacted or a ledger row is claimed, so no step reports success without acting. An input that
  does not match a handler's shape is refused before any request. The `http_api`, `hubspot` and
  `mcp` shapes:
  - **`http_api`** takes its destination from the connection's `config`: `baseUrl` (https, no
    private-network opt-in), `authType` (`bearer` by default, `basic`, `header` or an explicit
    `none`; a connection that stores no token must say `none`, or its steps are refused),
    `authHeaderName`, `basicUsername` and `defaultHeaders`. The stored token goes
    only to the `baseUrl` origin, redirects are refused, and the response body is capped at 256 KiB.
    `readSource` takes `query: { path, query? }` and sends a GET, returning
    `{ status, body, truncated?, bodyOmitted? }`; per-request `headers` are refused.
    `writeOutcome` takes `data: { method?, path, query?, headers?,
    body? }` with `method` one of `POST` (the default), `PUT`, `PATCH` or `DELETE`; its `reference`
    is the response's `Location` header (returned, never followed), else the status, and the
    answer is in `response`. `runTool` has one
    tool, `request`, with `{ method, path, query?, headers?, body? }` (GET allowed) and returns the
    same shape as `output`.
  - **`hubspot`** reads and writes CRM v3 objects with the connection's private-app token.
    `readSource` takes `{ objectType, objectId, properties? }` or `{ objectType, search }`.
    `writeOutcome` takes `{ objectType, objectId?, properties }`, updating when `objectId` is
    present and creating otherwise; its `reference` is the record id. `runTool` tools are
    `fetchRecord` and `searchRecords` (reads) and `createRecord` and `updateRecord` (writes).
  - **`mcp`** takes `{ tool, inputs? }` in all three steps and runs through the same core as the
    `mcp` node (template-team reach check, the connection's tool allowlist, result screening, its
    own ledger and approval). `readSource` refuses a tool the server did not annotate
    `readOnlyHint: true`; `writeOutcome` always governs; `runTool` governs by the tool's
    `readOnlyHint`, never by its name, so a server tool called `fetchPage` is not exempt. The
    steps check the run's connection pin and then hand the call to the core without claiming the
    ledger themselves.
  - **`notion`** `runTool` tools are `fetchPage` (read), `createPage` and `appendBlocks`.

  The `record` workspace provider metadata currently targets `zendesk` only.
- **A template's declared connections are authorized at launch, and mutating tools obey the
  approval gate.** The launch takes the same decision for each `connection`-typed field the
  template's `inputSchema` declares, not only for `payload.connectionId`: a node may name its own
  connection, so a template that reads from one system and writes to another would otherwise let a
  caller pair their own connection with someone else's and have the worker use that team's token. A
  declared field's `connectionType` is enforced too, including when the field repeats the run's own
  connection id, because a write node dispatches on the resolved connection's type. On the worker
  side, `runTool` refuses anything not on its read-only list until a recorded `require_approval`
  decision is satisfied, exactly as `writeOutcome` does.
  **Where this stops:** the declared schema is an input contract, not a credential boundary. A
  template whose graph binds a connection from a field the schema does not describe as one — a
  `format: 'uuid'` string, a nested payload path, an array element — is not authorized by this, and
  the worker resolves it regardless; and the `POST /work-requests/:id/retry` path for a **git-repo**
  run re-authorizes the repository but not the connections its stored payload declares (the
  non-git retry path does). That is now what happens for a connection a node resolves from the
  run's inputs: the authorized set is resolved once, when the run is created, and pinned on the
  row (`WorkflowRun.authorizedConnectionIds`), and `assertConnectionAuthorized` refuses a
  connection outside it where the connection is loaded — before its credential is decrypted. The
  declared schema is therefore a boundary rather than a hint: a connection named through a field
  the template does not declare is never in the set, whichever node resolved it, including one
  whose value came from another node's output. The schema it reads is the one **the version it
  executes** was created under: a version snapshots `inputSchema` beside its `spec`
  (`WorkflowTemplateVersion.inputSchema`), which a trigger fills on insert so no writer can forget
  it and a backfill gave to the versions that predate the column. Retyping an input on the
  template therefore cannot widen the pin of a run already under way, nor refuse an experiment arm
  or a rollback the connection its own version declares; a version that declared no schema
  declares no connection. A run with **no** pin (created before that column existed) is let
  through with a warning rather than stranded, and every new execution writes one. One gap
  remains: a **literal** reference — an `mcp` node's `connectionRef` — is in no pin and is checked
  against the template's team instead (`assertRunMayUseConnection`), so reassigning a template
  mid-run moves that authority.
- **The connections a payload declares are authorized before a run is created.** The pin is derived
  from the payload, so it cannot answer "may this identity reach them" — it authorizes whatever the
  payload names. The launches that call `validateRunConnection` decide it up front; two paths that
  can start a run decide it themselves, with the acting identity they have: an **automation fire**
  (`gateway/src/lib/automations/declaredConnections.ts`, the acting team's reach — a fire has no
  user) and the **git-repo retry** (`routes/workRequests.ts`, through the same
  `authorizePayloadDeclaredConnections` a launch uses, with the row it has already decided). A
  **scheduled work request** needs neither: its request carries no payload, so it declares no
  connection, and `scheduledFireRefusal` (`worker/src/activities/scheduledFireAuthorization.ts`)
  re-takes its owner's repository decision on every fire.
- **A template may not type a key the platform fills from text as a `connection`.** `ticketId` and
  `description` are text the platform supplies — from the Slack modal, `POST /work-requests`, an
  event or an automation's occurrence — so a schema typing either as a `connection` would make that
  text the connection a run uses, chosen by whoever supplies the ticket, with the run's authorized
  set derived from the payload. `inputSchemaProblems` refuses it where a schema is saved (a template
  write, or a bundle install), which is why a path whose payload has a fixed shape needs no check of
  its own; the Slack modal additionally refuses such a template at submit, which covers a schema
  saved before this rule. `connectionId` may still be a `connection`: it is the run's own, which
  every launch authorizes.
- An existing automation is also re-checked at fire, because the template may have changed since the
  automation was saved: the source's `templateProblem` runs again, so a mapping stored against a
  string input that the template later retyped to `connection` is refused rather than letting the
  event's own sender choose the connection the run uses.
- **A literal connection reference is checked where it is used.** An `mcp` node names its server
  with `connectionRef`, an id written into the spec rather than a payload binding, so no launch path
  authorizes it: `assertRunMayUseConnection` (`worker/src/lib/connectionAccess.ts`) refuses one the
  run's template may not use, before the server is contacted. The rule is
  `templateReachesConnection`: a team's template may use a connection that team owns or has had
  shared with it, and a global template — which only an ADMIN may author — may use any. An agent's
  `mcpConnectionId` follows a stricter rule (`agentMayUseConnection`,
  [agents.md §3.5](./agents.md#35-mcp-tools-first-class-mcp-connection-opt-in)): the Agent row chose
  it, not the template's author, and a GLOBAL Agent row applies to every team's runs, so only a team
  that owns the connection — the run's, else its template's — authorizes it. The save-time reference check reports the same
  violation as a warning (`MCP_REF_NOT_REACHABLE`), so an author learns at edit time instead of at
  run time. It is a **run-time** check because a save-time one cannot be a boundary: the value a
  binding reads can be written by a `set` node, by a `signal` node's `storeAs`, or by a binding's own
  `default`, so "this path is declared" never established "this id is authorized".
- **A connection's stored token is bound to the destination it was entered for.** `config` is
  editable by a team LEAD, who cannot read the secret in the row, so repointing a connection is how
  they would collect it. The update route therefore refuses an edit that would keep a stored token
  while moving where it is sent — the base URL, the tracker provider, or the Zendesk subdomain —
  with `409 TOKEN_ORIGIN_CHANGE`, exactly as the `mcp` route does; supplying a new token, or
  clearing the stored one, is the explicit consent. `credentialDestination`
  (`shared/src/lib/credentialDestination.ts`) is the per-type answer to "where would this row's
  secret go", mapped over `ConnectionType` so a new type does not compile until its author says.
  **What this rests on:** the check is on the write, so it holds only while the create and update
  routes are the sole writers of a non-`mcp` connection's `config`; a new writer has to make the same
  check, and nothing enforces that. The `mcp` type reports its destination here for completeness but
  is guarded by its own route. A `git_repo` row's `api_key_*` columns are inert — the platform and
  per-user repository credentials live in `GitHubConfig`/`ConnectionCredential` and are bound to
  their host by `resolvePlatformCredential`/`resolveUserCredential` — so there is nothing to bind.
  The URL guard is a separate rule and still applies: it refuses loopback, link-local,
  cloud-metadata and unspecified addresses whatever the opt-in says, and a credentialed request has
  to be HTTPS unless the host text itself is refused as a private address and an admin opted that
  exact origin in. That condition is decided on the **host text and only on it**: a private-range or
  `.internal`/`.local` spelling gets the exemption, and the check does not require the name to
  resolve privately — an opted-in `http://wiki.corp.internal` that resolves to a public address is
  reached over HTTP with the credential. A private host written as an ordinary DNS name (say
  `wiki.corp.example.com`) is refused over HTTP while the same host written as its address is
  allowed, so a plain-HTTP internal deployment configures the address or moves to HTTPS. The
  HTTPS rule applies to the tracker connector too, so a self-hosted Jira reached over plain HTTP on
  a public address fails non-retryably and has to move to HTTPS.
- **An external write is claimed before it is sent, and an unrecorded outcome stops the run.** The
  ledger's row is written *before* the provider is called and completed with what it returned
  (`WorkflowOutcomeReference.state`, `PENDING` → `DONE`, one row per `(run, node, connection)`), so a
  retry returns what a completed attempt produced and refuses with a non-retryable
  `OUTCOME_AMBIGUOUS` when an attempt may have reached the provider without recording anything. What
  that buys is a stop rather than a second effect — and a claim is resolved by a person, because
  nothing here can tell whether the provider acted. Two things stay outside it. A **new run** for the
  same work starts with an empty ledger, since a restart is a new workflow id, so the claim governs
  retries within one execution. And an update that received no caller-supplied `version` still
  re-reads the page, so one that replaces an edit a person made in between is not detectable here; a
  supplied `version` is honoured rather than refreshed, which refuses that retry as stale instead.
  What a connection *tool* writes has no ledger at all. The connector treats a 2xx whose body is not
  JSON, is `null`, or describes a different page as a **non-retryable** failure, so an ambiguous
  commit receives neither an automatic retry nor a reconciliation.
- **A refused outbound request is retried like a transport failure.** `SsrfBlockedError` is thrown
  both for an address the guard refuses and for a host that could not be resolved, so the connector
  does not classify it and a refused request spends the activity's retries before failing. A host
  *literal* that is never allowed (loopback, link-local, unspecified, cloud metadata) is refused by
  the text check before any request; a host *name* that resolves to one is refused only at connect
  time, and that refusal is the retried one. A redirecting endpoint behaves the same way:
  `redirect: 'error'` refuses the hop — so the credential is never forwarded — and the rejection is
  indistinguishable from a transport error at the call site.
- **Approval evidence is not correlated to the decision that required it.** `assertApprovalSatisfied`
  refuses a write while the run's latest `publishOutcome` decision is `require_approval` and no
  `approve` event follows it. It compares timestamps for the run, not the decision, the target, the
  payload or the approver count the policy asked for — so in a run with several human steps, an
  approval recorded for a *different* step satisfies it. An approval threshold above one is not
  enforced here at all. Binding the evidence to the specific decision and its resolved human step is
  the fix; both `writeOutcome` and `runTool` inherit the current behaviour.
- **The run page polls; nothing is pushed.** A running run's page learns of a new trace, step, or
  status up to 3 s after it is written. Only traces are fetched incrementally: each poll still
  re-reads the run's steps whole, and the 10 s overlap re-reads a trace on each
  poll for up to 10 s after the read that first returned it. A trace that commits behind the cursor is not lost, but it costs a full
  re-read of every trimmed trace on the poll that notices it; a worker whose clock lags the others
  by more than 10 s triggers one on every poll it writes during.
- **Some assistant failures have no trace rows or no recorded cause.** A turn that failed before it
  wrote a trace row (the agent or its provider credential could not be resolved) shows none on
  `/admin/assistant`, only its `errorDetail`; replies that failed before `errorDetail` existed show
  no cause, and their untagged rows are matched by time rather than by reply. For those, the worker
  log line `[assistantTurn] turn failed` and the Temporal history of `assistant-<conversationId>`
  remain the sources.
- **A conversation title needs a credential for the titler's own model.** `assistantTitler` does not
  share `appAssistant`'s model; its default is Anthropic's Haiku. A deployment with no Anthropic
  credential gets no model-written titles until an admin points the agent at a model it has: each
  failed attempt is a worker warning (`[assistantTitle] could not name the conversation`), and the
  conversation keeps its first message as its title. The panel shows no error.
- **A model-written title does not follow the conversation.** Once the model names a conversation it
  is not asked again, so a conversation that moves on keeps its first topic's title until the user
  renames it or presses **Auto**. After **Auto**, the panel looks for the new title for about 20 s; a
  title written later shows on the panel's next read of the conversation.
- **The assistant's workflow inventory covers built-ins only.** `workflowInventory` lists the node
  types, registered steps and built-in templates the code defines. Teams' own templates and
  bundle-installed ones are not in it, so "which templates use this step" counts built-in templates
  only; the assistant reads a team's templates through `callApi`. A `searchDocs` section is
  capped, so a long table answered from the docs shows only some of its rows.
- **The filesystem artifact store is single-host.** Its rows record the store's identity and the API
  refuses to start against a different (or empty) mount, so a wrong volume is a failed boot rather
  than missing evidence — but it cannot span hosts. Kubernetes needs a `ReadWriteMany` volume for
  every gateway and worker replica (`infra/kubernetes/artifact-store.yaml` is the reference claim),
  and a shared filesystem has to provide the POSIX rename/fsync and lookup semantics the writer
  relies on — S3 is the supported multi-node store ([deployment.md §5c](./deployment.md)). A local
  directory also sets the deployment's capacity: a full disk fails the artifact write, and nothing
  replicates or deduplicates the files.
- **Deleting a run does not delete its artifacts.** `WorkflowArtifact.run` cascades, so removing a
  run drops the rows without calling `deleteArtifact`; the stored payload (S3 object or file) stays.
  The transcript sweep's pending pass only removes writes that never completed. This predates the
  filesystem store and applies to all three backends.
- **UI evidence is stored, then linked.** A recording, trace or screenshot is written to the artifact
  store as a ready artifact before its `RunEvidence` row is created, so a worker killed between the
  two writes leaves an object nothing points at until the daily transcript sweep removes it (it reaps
  ready `ui.*` artifacts older than a day with no evidence row, alongside the transcript-part and
  pending passes). The write path is not streaming: a 50 MB recording is held in worker memory while
  it is read out of the container and written to the store. Reads are streamed (`getArtifactStream`)
  where the response is the raw payload — run evidence — and still buffered for the transcript and
  text views that transform the bytes.
- **The browser image is not the default image.** `docker.yml` publishes `executor-node-browser`
  beside the other curated executor images, and `build-executor.yml` can build it for one repository
  with `stack: node-browser`. A deployment that wants UI validation sets it as the repository's
  executor image (or leaves the repository without a preview recipe, which skips the step). A
  preview service sidecar running under Kubernetes as root or with added capabilities needs a
  namespace exception.
