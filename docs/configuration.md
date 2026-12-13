# Configuration

Every knob in auto-swe lives in one of three places, and which one it lives in follows a single
rule: **what must be true before a process can reach the database stays in the environment;
everything else is data an operator can change without a deploy.**

| Tier | Lives in | Contents | Changed by |
|---|---|---|---|
| Bootstrap | Environment, permanently | `DATABASE_URL`, `CONFIG_ENCRYPTION_KEY`, `TEMPORAL_ADDRESS`, `PORT`, JWT/auth secrets, `BUNDLE_TRUSTED_KEYS`, `NEXT_PUBLIC_*`; sign-in credentials (`GITHUB_CLIENT_*`, `GOOGLE_CLIENT_*`, `OKTA_*`); artifact storage (`ARTIFACT_S3_*`, `ARTIFACT_FS_DIR`, `ARTIFACT_WRITE_BACKEND`, `AWS_*`); workspace sizing defaults, images and network (`WORKSPACE_*`); the harness model proxy (`HARNESS_MODEL_PROXY_*`, `REGISTRY_PROXY_*`); `WORKER_MAX_CONCURRENT_ACTIVITIES`; `SCANNER_REGEX_BUDGET_MS`; the scheduled sweeps (`REPO_ACCESS_SYNC_*`, `REPO_DEPENDENCY_SCAN_*`, `MODEL_DISCOVERY_*`, `RUN_REAPER_*`, `WORKSPACE_REAPER_*`, `AUTOMATION_DECISION_PRUNE_*`, `SKILL_SOURCE_SYNC_*`, `SLACK_CHANNEL_SYNC_*`, `CALLBACK_DELIVERY_*`, `CALLBACK_DELIVERY_PRUNE_*`, `AGENT_TRANSCRIPT_PRUNE_*`, `AGENT_TRACE_ROLLUP_*`, `AUDIT_ACTIVITY_PRUNE_*`, `RUN_PLAN_SWEEP_*`, `RUN_HISTORY_PRUNE_*`) | The deploy pipeline |
| Integrations | Singleton config tables | GitHub, the GitHub approver App (database only, no environment fallback), Slack, issue tracker, knowledge base, Figma, workflow defaults | Admins, at `/admin/integrations` and `/admin/workflow-defaults`; the approver App in its own card on the GitHub tab of `/admin/integrations` (or `PUT /api/v1/integrations/github-approver-app`) |
| Policy | The setting registry | Operator knobs, not constants in the worker | Admins and grant holders, at `/admin/platform-settings` |

Each integration tab compares its form with the saved config: Save stays disabled with "No unsaved
changes" until something differs (a typed secret or a cleared field counts), the footer shows the
number of unsaved changes, and reloading, following an in-app link or switching tabs asks before it
discards them.

The bootstrap tier is deliberately not DB-backed. `CONFIG_ENCRYPTION_KEY` decrypts every other
secret, and `BUNDLE_TRUSTED_KEYS` is the trust anchor for bundle signatures — anyone with database
write access could otherwise mark a malicious bundle verified.

The bootstrap tier also holds anything an admin edit could never usefully change, or should not be
able to. Sign-in credentials and the Okta issuer are read once when the gateway boots, so an
editable copy needs a restart to apply and would only add a second place to look. Storage is a
deploy-time infrastructure choice, and workspace sizing defaults and sidecar images describe the host the
worker runs on. The worker validates those variables at boot and refuses to start on one it cannot
use — a malformed image reference, a non-numeric limit, or `WORKSPACE_BLOCK_METADATA` set to anything
but `true` or `false`. The gateway does the same for the sweep variables: a flag that is not `true` or
`false`, or a cron expression that is not five fields. The sweeps are environment variables rather
than settings because the gateway applies them to Temporal once, at startup, so an edit in a form
would not take effect until a restart. Past boot the resolvers fall back to defaults instead of throwing, because they
run on paths (the scanners) that must never abort their caller.

Workspace values besides the agent-run bounds live in the registry: `workspace.egressPolicy` (the run egress
policy), `workspace.setupEgressPolicy` (setup networking), and `workspace.gitHelperImage`, which cascades to team and
organization because a team on an isolated network may need its own mirror. The bounds on agent runs
(`workspace.agentRunMaxSteps`, `workspace.agentRunMaxWallClockSeconds`,
`workspace.agentRunMaxConcurrentGlobal`, `workspace.agentRunMaxConcurrentPerTeam` and
`workspace.agentRunAllowWorkflowChanges`) are registry settings too, all ADMIN-only; see
[agent-runs.md](./agent-runs.md#7-bounds). The `agentRun` group holds `agentRun.maxReviewedDiffChars`
(ADMIN-only, team and organization overrides, not run-pinned): the largest diff, in characters, an
agent run has reviewed by its adversary and read by its delivery gate, from 300,000 to 3,000,000 and
900,000 by default. Above 300,000 characters both read the diff in parts plus one cross-part pass, so no
single model call sees the whole change and each part is a paid call; over the limit the adversary
review is skipped and a delivering run is refused with `AGENT_RUN_DIFF_TOO_LARGE`
([agent-runs.md §4.1](./agent-runs.md#41-the-push-policy-and-the-gate)). Code reviews keep their own
fixed 900,000-character limit. The group also holds three ADMIN-only switches with team and organization
overrides: `agentRun.requirePushPermission` (on by default) refuses a delivering agent run whose launcher
lacks GitHub push permission on the repository, `agentRun.principalsMayDeliver` (on by default) decides
whether a service principal's runs and orchestration writers may deliver at all, since a principal has no
GitHub permission to ask about, and `agentRun.mcpAllowOpenEgress` (off by default) lets an
agent run whose agent binds an MCP connection keep the `open` egress policy instead of being narrowed to
`restricted` ([agent-runs.md §1](./agent-runs.md#who-may-launch-and-as-whom), [§3](./agent-runs.md#3-what-the-agent-can-use)). `workspace.agentRunRuntime` picks the loop (`mastra`, `claude-code`, `pi`) for agent runs and workspace `agent` nodes, and may be overridden per team, organization or workflow template. Like `workspace.gitHelperImage`, `workspace.memory` and
`workspace.cpus` put workspace infrastructure in the registry, because one team's runs may need more than the
deployment's default: memory as a Docker value from `512m` to `64g`, CPUs from `0.5` to `16`. Both are ADMIN-only,
run-pinned and overridable at workflow template, team and organization scope. They default to unset (an empty string
and `0`), which means the deployment's `WORKSPACE_MEMORY` and `WORKSPACE_CPUS` apply; the environment value is the
default and the deployer's authority, and a set value replaces it for every new workspace of the runs it covers. A
value the schema refuses, or a failed read, also falls back to the environment value. The PID cap and storage limit
stay environment-only. `workspace.nulAllowedPaths` (ADMIN-only, GLOBAL scope only, empty
by default) lists path globs whose files may hold a NUL byte although their name does not say binary:
the post-diff security gate reduces them to their printable strings instead of refusing the step
([agents.md](./agents.md#11-limitations)).

The `assistant` group holds `assistant.enabled` (ADMIN-only, default off), the switch for the in-app
assistant: off, the gateway refuses every request made with an assistant token, including the next
call of a conversation already under way, and the dashboard does not offer the panel. It is read per
request through the settings cache. `assistant.maxStepsPerTurn` (default 12) bounds the model steps
one reply may take, each tool call being one; a reply that reaches it ends with what it has and says
so. `assistant.generateTitles` (default on) lets the `assistantTitler` agent name each conversation
(its model is set in the agent library); off, a conversation keeps the start of its first message as its title
until the user renames it.

The assistant's tools in the worker call the gateway at `API_INTERNAL_URL` (default
`http://localhost:8080`; both compose files set `http://gateway:8080`), the same variable the web
server reads for its own fetches.

The `mcp` group holds the switches and bounds of the MCP server: `mcp.enabled`,
`mcp.deviceFlowEnabled` (default false; enables browser-approved RFC 8628 sign-in for headless clients),
`mcp.writeToolsEnabled`, `mcp.writeCallsPerMinute`, `mcp.maxConcurrentRuns`,
`mcp.agentRunAllowedDeliverModes` (default `['none', 'draft_pr']`), and `mcp.templateRunsEnabled`
(default false; authored workflows may push branches and trigger CI), all ADMIN-only, GLOBAL-only and read
per request, so they take effect within the settings cache's ~30 s with no restart; see
[mcp-server.md](./mcp-server.md#settings).

The `prEvaluation` group holds the risk thresholds, approver counts, sensitive-path globs and the
auto-merge gate for the pull requests the platform opens: `prEvaluation.enabled` (default off, the
kill switch), `prEvaluation.defaultMode`, `prEvaluation.autoMergeAllowed` (default off), `prEvaluation.botApprovalAllowed` (default off), `prEvaluation.botApprovalPaths`,
`prEvaluation.botApprovalMaxLines`, `prEvaluation.botApprovalMaxFiles`,
`prEvaluation.autoMinEvidence`, `prEvaluation.autoMinRepoEvidence`,
`prEvaluation.autoMinDistinctRequesters`, `prEvaluation.autoEvidenceMinChangedLines`,
`prEvaluation.postReviewFindings` (default off), `prEvaluation.requiredStatusContext`, the size thresholds and the
approver counts. All are ADMIN-only; the switches, the bot approval paths and caps, the four evidence
settings and the context are GLOBAL only, the rest overridable at team and organization. Turning
`prEvaluation.enabled`, `prEvaluation.autoMergeAllowed` or `prEvaluation.botApprovalAllowed` off also
starts the disarm sweep described in
[pr-evaluation.md](./pr-evaluation.md#8-when-auto-merge-is-armed); so does any change to, or clearing of,
`prEvaluation.botApprovalPaths`, `prEvaluation.botApprovalMaxLines` or `prEvaluation.botApprovalMaxFiles`.

The `uiValidation` group holds the bounds and switches of run UI evidence: all ADMIN-only and GLOBAL
only, read where they are used rather than pinned to a run.
`uiValidation.agentRecordVideo` (default on) decides whether an agent's browser session records video;
`uiValidation.agentScreenshotImages` (default on) sends screenshot pixels to the agent's model;
`uiValidation.evidenceRetentionDays` (default 90) is how long the daily sweep keeps evidence; and
`uiValidation.maxScreenshotBytes` (5,000,000), `uiValidation.maxVideoBytes` (50,000,000) and
`uiValidation.maxEvidencePerRun` (200) bound what is kept. `uiValidation.prInlineImages` (default off)
allows the PR body to inline screenshots, which requires `UI_EVIDENCE_PUBLIC_BUCKET` and
`UI_EVIDENCE_PUBLIC_BASE_URL` in the worker's environment as well. See
[ui-validation.md](./ui-validation.md).

The `runPlans` group holds the kill switch and the per-user limits of launch-time plan generation, all
ADMIN-only, overridable per team and organization, and read where they are used rather than pinned to a
run. `runPlans.enabled` (default on) switches generating, ranking and approving plans; with it off, plans
already launched keep running. `runPlans.createPerUserPerHour` (default 10; 0 disables generation) counts
generation jobs a person has started in the last hour, whether or not a job produced a plan;
`runPlans.maxPendingPerUser` (default 5) caps the plans a person holds waiting for approval;
`runPlans.generationMaxAttempts` (default 3, 1 to 5) caps the author-model rounds one generation may spend, the first draft
plus repairs, so it bounds what a single goal can cost; and
`runPlans.routePerUserPerHour` (default 30; 0 disables ranking) bounds template-ranking requests. The
three per-user limits (`runPlans.createPerUserPerHour`, `runPlans.maxPendingPerUser` and
`runPlans.routePerUserPerHour`) apply to a person across every team, so each is resolved at the
repository's team and organization and at every active team and organization the person belongs to
(at most 50 scopes, in a fixed order), and the smallest value wins: choosing a repository of a more
generous team does not raise a person's limit, and a 0 set by any one of their teams or organizations
disables the feature for them. The counts come from the audit log and the plan table, so they hold
across gateway replicas. Plans nobody
approved in time are expired by a scheduled sweep, `RUN_PLAN_SWEEP_ENABLED` (default `true`) and
`RUN_PLAN_SWEEP_CRON` (default `*/15 * * * *`), which also deletes expired and rejected plans after a
week; approval refuses an expired plan on its own, so the sweep is housekeeping. `runPlans.launchWindowMinutes`
(default 10, 1 to 240) is how long after approval a worker may still start the plan's run, resolved at the
plan's team and organization when the plan is approved. `runPlans.launchedRetentionDays` (default 90, 0 to
3650; `0` keeps launched plans forever) is how long a launched plan keeps its goal and plan body before the
sweep scrubs the plan record; the run's own records follow run retention. See [run-plans.md](./run-plans.md#retention-of-launched-plans).

The `models` group holds `models.privateNetworkHosts` (ADMIN-only, GLOBAL only, default empty): hosts a
provider credential's `apiBase` may name even though they are, or resolve to, a private address. It lifts
the private-address refusal everywhere the host is checked. Saving a credential checks the `apiBase` as
text only; the **Test** button, model discovery, the catalog refresh and run-time inference, embedding
and Claude Code model-proxy calls resolve the name and pin the connection to a checked address, and
run-time calls also refuse redirects. Loopback, link-local / cloud-metadata, unspecified, multicast and
reserved addresses stay refused whatever is listed, an unreadable setting lists no host, and a Claude Code harness run without the model proxy is outside the guard. See
[model-configuration.md](./model-configuration.md#troubleshooting).

It also holds `models.priceListUrl` (ADMIN-only, GLOBAL only, sensitive): the community price list, in
LiteLLM's `model_prices_and_context_window.json` format, that suggests a new model's prices to the
catalog's **Add** form and bulk add, and gives the scheduled catalog refresh figures to cross-check.
It defaults to LiteLLM's file on GitHub; an empty value turns the lookup
off, and a mirror on a private network needs its host in `models.privateNetworkHosts`. See
[model-configuration.md](./model-configuration.md#model-catalog).

It also holds `models.selectableAllowlist` (ADMIN-only, overridable at TEAM and ORGANIZATION, default
empty): the `<provider>/<model-id>` specs a launch may choose for an agent run's worker model and
adversary model, and for a review preset's reviewer model. Empty means no launch-time choice. The list
refuses duplicates and holds at most 50 specs. Every listed model receives repository code, and a listed
model still needs a usable credential and, under a USD cap, a catalog price.

The `skills` group holds two settings, both ADMIN-only and GLOBAL only. `skills.import.privateNetworkHosts`
(default empty) names hosts a skill source may live on even though they are, or are spelled as, a private
address; a host qualifies only if it is also an approved repository host, and cloud metadata and loopback
addresses stay refused whatever is listed. `skills.import.blockOnScanWarnings` is default on. While
it is on, importing skills from an external source refuses any chosen skill whose description or text
draws a scanner warning (an incomplete scan included) and names it in the response; off, such a skill is
installed unverified with the warnings recorded on its first revision. It is read on each import, so a
change applies within the settings cache's ~30 s; see
[agents.md](./agents.md#66-external-skill-sources). The same setting decides the projection of skills
from a plugin: with it on, a projected skill with a warning is refused and nothing is written for it
([harness-profiles.md §13](./harness-profiles.md#13-skill-projection-for-other-runtimes)).

The `tracker` group (labelled Issue tracker) holds `tracker.allowedProjectKeys` (ADMIN-only, overridable at
`TEAM` and `ORGANIZATION`, default empty): the Jira project keys and Linear team keys a run may read,
comment on or move. Empty is unrestricted; a non-empty list refuses any ticket whose key it does not name.
It was previously `tracker.allowedProjectKeys`, and a migration moves stored values and permission
grants to the new key. The rules, and the Jira and Linear project allowlist, are in section 9.

The check that flags a moved ref on a tracked skill source is a scheduled sweep like the other gateway
sweeps, so it is environment-only and applied once at gateway startup (a change needs a restart):
`SKILL_SOURCE_SYNC_ENABLED` (default `true`; it spends one API request per source and changes no skill)
and `SKILL_SOURCE_SYNC_CRON` (five-field cron, UTC, default `41 5 * * *`). The gateway refuses to start on
a value it cannot use. See [agents.md](./agents.md#66-external-skill-sources).

The same sync also checks the ref of each non-disabled approved harness profile, so
`SKILL_SOURCE_SYNC_ENABLED=false` stops those checks too.

The check that flags a moved commit on a tracked plugin marketplace is a scheduled sweep of the same kind,
environment-only and applied at gateway startup: `MARKETPLACE_SYNC_ENABLED` (default `true`; one cheap
request per tracked marketplace, and it only flags: it never moves a pin or changes a profile) and
`MARKETPLACE_SYNC_CRON` (five-field cron, UTC, default `53 5 * * *`). See
[harness-profiles.md](./harness-profiles.md#11-marketplaces).

### Knowledge-base synchronization

Repository-backed KB synchronization is environment-only and applied at gateway startup:
`KNOWLEDGE_BASE_SYNC_ENABLED` defaults to `true`; `KNOWLEDGE_BASE_SYNC_CRON` defaults to
`*/30 * * * *` (UTC). The gateway synchronizes the Temporal schedule, and the worker indexes
active KBs at their configured default ref. Restart the gateway after changing these values.
Disabling the sweep does not disable explicit reindexing, push-triggered indexing or synchronous
run-start indexing. See [knowledge-bases.md](./knowledge-bases.md) and
[.env.example](../.env.example) for the environment template.

### Other scheduled sweeps

The outcome report ([outcome-metrics.md](./outcome-metrics.md)) is regenerated by a sweep of the same
kind: `OUTCOME_REPORT_ENABLED` (default `true`; it reads run data and stores one snapshot) and
`OUTCOME_REPORT_CRON` (five-field cron, UTC, default `37 2 * * 1`), applied at gateway startup.

The Slack channel sync, which re-checks each channel's privacy and records who is in each private
one, is a sweep too: `SLACK_CHANNEL_SYNC_ENABLED` (default `false`: it needs the bot's `channels:read`
and `groups:read` scopes, and its member lists show a private channel's content to its members),
`SLACK_CHANNEL_SYNC_CRON` (default `29 * * * *`) and `SLACK_CHANNEL_SYNC_STALE_HOURS` (default `6`, a
whole number from 1 to 9999), how old a channel's member list may be and still count. See
[channel-assistant.md](./channel-assistant.md#6-memory).

The automation ledger's retention sweep is environment-only too: `AUTOMATION_DECISION_PRUNE_ENABLED`
(default `true`) and `AUTOMATION_DECISION_PRUNE_CRON` (default `37 4 * * *`). How long it keeps decisions
is the registry setting `workflow.automationDecisionRetentionDays` (ADMIN, GLOBAL only, default 90 days,
at least 7), read on each sweep. See [automations.md](./automations.md#the-ledger).

The run-callback sweeps are environment-only for the same reason: `CALLBACK_DELIVERY_ENABLED` (default
`true`) and `CALLBACK_DELIVERY_CRON` (default `* * * * *`) send due deliveries;
`CALLBACK_DELIVERY_PRUNE_ENABLED` (default `true`) and `CALLBACK_DELIVERY_PRUNE_CRON` (default
`47 4 * * *`) delete old ones, keeping them for `workflow.callbackDeliveryRetentionDays` (ADMIN, GLOBAL
only, default 30 days). See [run-callbacks.md](./run-callbacks.md#5-delivery).

The agent-transcript retention sweep is environment-only for the same reason: `AGENT_TRANSCRIPT_PRUNE_ENABLED`
(default `true`) and `AGENT_TRANSCRIPT_PRUNE_CRON` (default `57 4 * * *`). How long transcripts keep
is a setting (`workflow.transcriptRetentionDays`), read on each sweep; so is how long the transcript
access log keeps (`workflow.transcriptAccessLogRetentionDays`, ADMIN, GLOBAL only, default 2555 days,
365 to 3650). The same sweep deletes artifacts left `pending` by an object-store upload that never
completed. See [transcripts.md](./transcripts.md).

The usage rollup sweep is environment-only as well: `AGENT_TRACE_ROLLUP_ENABLED` (default `true`) and
`AGENT_TRACE_ROLLUP_CRON` (default `13 1 * * *`) build the daily summaries the usage report reads
for completed days, and `AGENT_TRACE_ROLLUP_BACKFILL_DAYS` (default `0`, at most 9999; set it on the
worker) also builds days that have none, back that many days or to the oldest trace, ten days
per sweep. With the sweep off the report is slower on long windows and otherwise the same, up to floating-point tolerance and the two cases listed under Limitations in architecture.md (spend of deleted runs, traces committed late). See
[architecture.md](./architecture.md#8-observability--cost).
The run-history retention sweep is environment-only as well: `RUN_HISTORY_PRUNE_ENABLED` (default `true`)
and `RUN_HISTORY_PRUNE_CRON` (default `17 5 * * *`). Runs are kept until `workflow.runRetentionDays` is
set (ADMIN, GLOBAL only, default `0` = forever, otherwise at least 30 days). See
[architecture.md](./architecture.md#8-observability--cost).
The audit and activity retention sweep is environment-only too: `AUDIT_ACTIVITY_PRUNE_ENABLED` (default
`true`) and `AUDIT_ACTIVITY_PRUNE_CRON` (default `7 5 * * *`). Audit rows are kept until
`audit.configLogRetentionDays` is set (ADMIN, GLOBAL only, default `0` = forever, otherwise at least 365
days); activity events are kept for `analytics.activityRetentionDays` (ADMIN, GLOBAL only, default 90 days,
at least 7); run-effect rows ([audit-log.md](./audit-log.md#5-run-effects)) are kept until
`audit.runEffectRetentionDays` is set (ADMIN, GLOBAL only, default `0` = forever, otherwise at least 30
days). See [audit-log.md](./audit-log.md#4-retention) and [user-activity.md](./user-activity.md).
The failed-sign-in alert threshold and window are registry settings too: `analytics.failedSignInAlertThreshold`
(ADMIN, GLOBAL only, default 5 failures, 2 to 100) and `analytics.failedSignInAlertWindowMinutes` (ADMIN, GLOBAL
only, default 15 minutes, 1 to 1440). See [user-activity.md](./user-activity.md#9-failed-sign-in-alerts).
Organization-wide reports and organization-scope digests are disabled by default; a platform ADMIN
enables them for each organization with the organization override `analytics.orgWideReports`.
Changes take up to `CONFIG_CACHE_TTL_MS` (30 seconds by default) to apply on other gateway
replicas and the worker.

This doc covers the third tier. For integration credentials see
[model-configuration.md](./model-configuration.md) and the admin pages themselves; for the
environment see [deployment.md](./deployment.md).

---

## 1. Settings are declared, not stored ad hoc

A setting is one declaration in `packages/shared/src/config/registry.ts`:

```ts
'channel.reactiveCooldownMinutes': defineSetting({
  group: 'channel',
  label: 'Interjection cooldown',
  description: 'Minimum gap between unprompted interjections in one channel…',
  schema: z.number().int().positive().max(10_080),
  defaultValue: 10,
  overridableAt: ['TEAM', 'ORGANIZATION'],
  writeAccess: 'grantable',
  runPinned: false,
  restartRequired: false,
  unit: 'minutes',
}),
```

That one declaration is what validates a write, resolves a read, decides who may change it, and
renders the admin form. There is no migration, no request schema, and no form field to write — which
is the point: a knob that costs five files to add stays a `const` instead.

`defaultValue` is always the constant the setting replaced, so a deployment that configures nothing
behaves exactly as it did before the setting existed.

A setting's identity is the property it is stored under — `channel.reactiveCooldownMinutes`
above. That key is the storage key and the subject of permission grants, so renaming one orphans
every row and grant that referenced it.

| Field | Meaning |
|---|---|
| `schema` | Zod schema. Validates writes *and* values read back out of the database. |
| `overridableAt` | Scopes below GLOBAL where an override may be set. Empty means platform-wide only. |
| `writeAccess` | `'admin'`: only a platform admin may write the key, and no grant reaches it. `'grantable'`: a platform admin, or an actor a grant covers. |
| `runPinned` | Frozen into a run's snapshot at start; see §4. |
| `restartRequired` | Surfaced in the UI. The resolver does not enforce it. |

---

## 2. Resolution order

`resolveSetting(key, ctx)` in `packages/shared/src/config/resolveSetting.ts` is the only read path:

```
run pin  →  WORKFLOW_TEMPLATE  →  CHANNEL  →  TEAM  →  ORGANIZATION  →  GLOBAL  →  default
```

The five scope tiers are the same cascade agents and provider credentials resolve through
(see [architecture.md](./architecture.md)). A tier only participates when the context carries its id,
so a deployment with no organizations behaves exactly like a three-level cascade.

Two properties worth knowing:

- **Every candidate override for one context is fetched in a single query** and cached under one key,
  so resolving twenty settings for a run costs one round trip. The cache is the same ~30 s TTL the
  agent and credential resolvers use.
- **A stored value that no longer parses is ignored, not thrown.** A row written before a schema
  tightened degrades that one key to the next tier down, rather than failing every activity that
  reads configuration. The rejection is logged, so a saved value cannot vanish without a trace.
- **A row at a scope the definition forbids is ignored too.** `overridableAt` is enforced on the way
  out as well as on the way in — a platform-wide security control that a stray row can switch off
  would not be a control.

Where a knob also has its own column on the entity it belongs to — `SlackChannel` carries the
per-channel interjection cooldown, for instance — that column is the narrow override and always
wins. Those keys deliberately do **not** offer a `CHANNEL` scope in the registry, because a row
there would be stored and never read, and the effective-config view would report it as winning.

`resolveEffectiveSettings(ctx)` returns every setting with the tier that supplied it. That is the
effective-config view behind `/admin/platform-settings`, and the answer to "why is this run behaving that
way". The page's scope picker views and edits platform-wide, organization, team, Slack channel and
workflow-template scope; a key whose definition does not list the chosen scope in `overridableAt` is
shown read-only there.

---

## 3. Who may change what

Two independent gates, both of which must pass.

**The definition's `writeAccess` is a ceiling on delegation.** A key marked `admin` is writable only
by a platform admin (a denial answers `ROLE_TOO_LOW`); no grant reaches it. A key marked `grantable`
is writable by a platform admin or by an actor a grant covers.

**A grant must authorise the actor.** Grants are rows in `config_permissions`, not a map in code, so
widening who configures what is an admin action rather than a deploy:

| Column | Meaning |
|---|---|
| `keyPattern` | An exact key, a `group.*` prefix, or `*`. Deliberately not a glob library — an operator reading a grant should know what it covers without learning a syntax. |
| `userId` *or* `role` | Exactly one, enforced by a CHECK constraint. A role grant covers the members who hold that role **or any role above it** (`MEMBER` < `LEAD` < `ADMIN`) **in the grant's own team** (a `LEAD` grant covers the team's `ADMIN`s too, a `MEMBER` grant every member), not a platform role, so it is valid only with `scope = TEAM` and a `teamId`; the API refuses anything else with `400 ROLE_GRANT_REQUIRES_TEAM_SCOPE`. |
| `scope` + `teamId`/`orgId` | The authority's reach. A TEAM grant covers that team and the channels and templates beneath it; an ORGANIZATION grant covers anything inside the org but never the GLOBAL row. |

A write is authorised against the tenant it actually lands in, not the ids in the request: a CHANNEL
override is checked against the team that owns the channel.

Platform admins bypass grants — they can already write every singleton config table, so requiring
them to grant themselves access would be ceremony. Managing grants is itself admin-only: a
permission model whose holders can mint further grants widens itself.

Every write, and every grant and revocation, lands in `ConfigAuditLog` with its before-state.

### The audit log

`/admin/audit` (ADMIN only) lists the log newest first, 50 per page, filtered by action, actor,
entity type and a UTC date range. Free-text search matches a person's email or name (as their actor
ids), the entity type as a substring, and an entity or actor id only when the whole UUID is typed —
both id columns are `uuid`, which a substring match cannot reach. The table shortens ids, so a
copied prefix finds nothing.

`GET /api/v1/platform/audit-log/export` returns the same filter as a streamed CSV
(`time,action,actor,entity_type,entity_id,before,after,ip,via,request_id`; the last three come from the row's `context`), newest first, one row per entry. It holds
at most 50,000 rows. `X-Export-Row-Limit` carries that cap and `X-Export-Truncated` is `true` only
when more entries matched than the cap, in which case the file is the newest part of the result and
the page says so with the limit. A cell starting with `=`, `+`, `-`, `@`, tab or carriage return is
prefixed with `'` so a spreadsheet does not run it.

---

## 4. Run-pinned settings

Some values a run makes a structural decision on. If `workflow.maxTransitions` changed halfway
through a run, the second half would disagree with the first, and — because the interpreter's path
is recorded in Temporal history — a replay could diverge from the code that produced it.

Settings marked `runPinned` are therefore resolved once, when the `WorkflowRun` row is created,
and stored on `WorkflowRun.pinnedSettings` alongside the existing agent-version pin. A channel
assistant turn's row is created by `startChannelRun` and pins at the scope the turn's own reads use:
the channel template, the channel, and the channel's team and organization. For the life of
that run, `resolveSetting` reads the snapshot instead of the live cascade, and the effective-config
view reports the value's source as `PINNED`.

Everything else re-resolves on every call. That is what lets a model or credential edit land inside
an already-running workflow rather than waiting for a fresh run.

A snapshot that lacks a key — the row was created before the column existed, or before the setting
was marked `runPinned` — is completed on the run's first read of its context. `currentRequestContext()`
in the worker, which activities resolve their settings through, adds each missing key at the value
that context resolves it to now, so the read that triggered it and every later one see the same
value. `createWorkflowRun` does the same when it runs against an existing row (a retry, or a reused
workflow id). A value already pinned is never changed, and the write is a compare-and-set on the
stored snapshot, so concurrent activities of one run converge on a single pin rather than
overwriting each other. A pin that cannot be written — the database errors, or the row keeps
changing for three attempts — is logged, and the read falls back to the live value; the next
context lookup, after the ~30 s cache window, tries again. A channel turn's missing keys are pinned
at its channel's scope, the same one `startChannelRun` uses.

---

## 5. Storage

`config_settings` holds one JSON value per `(key, scope)`. Uniqueness is a *partial* index per scope
— `WHERE scope = 'GLOBAL'`, `WHERE scope = 'TEAM'`, and so on — which Prisma cannot express in an
`upsert`, so writes use `findFirst` then create. This is the same constraint `Agent` and
`ProviderCredential` live with.

A CHECK constraint enforces that a row carries exactly the id for its own scope, so a TEAM row can
never also name an organization.

A team's monthly budget is **not** a registry setting. `Team.monthlyBudgetUsdCents` and
`Team.budgetAlertThresholdPercent` are columns on the team's own row, like the organization's
equivalents, read by the launch gate and the mid-run guard directly and managed at
`/api/v1/teams/:id/budget` ([teams.md](./teams.md#5-team-budgets)).

Both tables are registered with the tenant guard. The settings read is a deliberate exception — its
GLOBAL branch selects rows that belong to no tenant by definition — so it is wrapped in
`runUnscoped` with the reason attached.

The singleton integration tables are **not** absorbed into the registry. Their shape is genuinely
relational, their secrets use the AES-256-GCM envelope, and they work; the registry covers what had
no home.

**Clearing a stored secret.** A save can only replace a secret, so
`DELETE /api/v1/platform/config/:integration/secrets/:field` removes one. It accepts the secret
fields of `github` (`token`, `webhookSecret`, `appClientSecret`, `appPrivateKey`), `slack`
(`botToken`, `clientSecret`, `signingSecret`), `issue-tracker` (`apiToken`, `webhookSecret`),
`knowledge-base` and `figma` (`apiToken`); any other field is refused with `NOT_A_SECRET`, and a
field with nothing stored returns `NOT_STORED`. Clearing hands the value back to its environment
variable when one is set, and to "not configured" when it is not. The call is audited.

**Test connection with unsaved values.** The `github`, `slack`, `issue-tracker`, `knowledge-base`
and `figma` `/test` routes accept an optional draft body (the tracker test also takes its
`ticketId`). A field left out, or a secret left blank, uses the stored value. Each test has a host
guard: a stored secret is valid on the stored host only, so a draft that changes the GitHub API
URL, or the tracker or knowledge-base provider or base URL, must carry the secret typed alongside
it. Figma's host is fixed, so a typed token can only reach Figma. A typed URL goes through the same
guard the connector applies at run time: GitHub needs a public address, and the tracker and
knowledge base honour the `allowPrivateNetwork` value on the form. Failures report fixed wording
per status class and never echo the remote response body.

The same holds for the other tests: `POST /api/v1/platform/github-host-credentials/:id/test`,
`POST /api/v1/integrations/github-approver-app/test` and
`POST /api/v1/admin/package-registries/:id/test` (all ADMIN) answer `200` with
`{ ok, detail, checks[], durationMs }`, and a missing row is the only `404`. They read nothing
from the request: the stored secrets are decrypted for the call and never returned. None is
available to the in-app assistant.

**Testing every connection at once.** `POST /api/v1/platform/connections/test` (ADMIN) runs the
check each connection's own "Test connection" button runs and answers with one entry per
connection: `ok`, `failed`, or `skipped` when it is not configured. It covers the five
integrations, the approver App, each per-host GitHub credential, each active package registry and
each model-provider key. The issue tracker is fetched only when the body carries a real
`trackerTicketId`; without one it is `skipped`. A check that throws is a `failed` entry with fixed
wording, never a failed request, so one broken connection does not hide the rest. The dashboard
shows the answer on **Admin → Integrations → Connection health**, and the CLI as
`auto-swe connections test`, which exits 1 when any connection fails.

A GitHub App configuration is tested end to end: the App's id and private key must belong
together, GitHub must issue an installation token for the configured installation, and that token
must list repositories. A GitHub App test with an unsaved API URL is refused ("Save the API URL
before testing the GitHub App"), because minting the token sends the App's JWT to that URL.

**Outbound URL guard.** Every request to an operator-supplied URL (connector base URLs, MCP
servers, bundle URLs, provider `apiBase` probes, skill sources, CI log links) is checked twice. The
text check (`shared/lib/ssrfGuard.ts`) refuses a bad scheme and a host written as a loopback,
private, link-local or metadata name or address, and is the early error at save time. At
connection time `createGuardedFetch` (`shared/lib/guardedDispatcher.ts`) resolves the host name
once, classifies every address it returns with the same rules (plus multicast and reserved ranges),
and refuses the request if any one is refused, so a public name such as `10.1.1.17.nip.io` or a
rebinding name does not reach an internal host. The connection is then made to an address from that
checked answer (the check is the dispatcher's `lookup`), while TLS server name and `Host` stay the
hostname, so certificate validation is unchanged. A private address is allowed only where the call
site's opt-in (`allowPrivateNetwork`, or an opted-in skill-source host) allows it; loopback,
link-local, unspecified, multicast, reserved and cloud-metadata addresses are refused regardless.
A DNS failure or timeout (5 s) refuses with a fixed message and never echoes resolver detail.
Redirects are followed by hand or refused, so each hop passes through the same guard.
Where one call talks to a single trusted host and may be redirected elsewhere (the CI log download,
an MCP server), the private-network allowance is scoped to that host's origin and every other
origin is checked strictly. The exception is a CI log download for a repository on a GitHub
Enterprise host (not github.com): its log storage lives on the same internal network, so every hop
may resolve to a private address, while loopback, link-local, unspecified, reserved and metadata
addresses stay refused on every hop. The check classifies one source of truth for addresses: besides
loopback, link-local and cloud metadata (including GCP's `fd20:ce::254` and OCI's legacy
`192.0.0.192`), the IETF protocol, documentation, 6to4 relay, Teredo and discard ranges are
refused. The benchmarking block `198.18.0.0/15` is classed with the private networks, because
fake-IP proxy tools (Clash, Surge, sing-box) answer every DNS name with an address in it: it is
refused by default and allowed with the private-network opt-in, so a deployment behind such a tool
needs the opt-in on every connector it uses. Connections use HTTP/1.1 and try the checked addresses IPv4 first. Production
always drives the dispatcher with undici's own `fetch`; only tests substitute one.
`yarn invariants:check` fails a bare `fetch` (a call, a `= fetch` default or `fetch` passed as a
value) in the modules whose requests are all operator-supplied: the bundle, credential-probe, MCP
probe, model-discovery, Atlassian, GitHub Issues, skill-source, MCP tool and GitHub SCM modules.
Octokit and GitHub Enterprise API calls, an aliased `fetch`, and another HTTP client are not seen.

---

## 6. Adding a setting

1. Add a definition to `packages/shared/src/config/registry.ts`, with the current constant as
   `defaultValue`.
2. Replace the constant at its call site with `resolveSetting(key, ctx)` — or `resolveSettings` when
   a caller needs several, which costs the same single query.
3. Pass the fullest scope context available. A lookup with a missing `teamId` silently resolves a
   broader value than intended.

There is no step 4. Storage, validation, the API, the admin form, and the audit trail all follow
from the definition.

---

## 7. Git commit identity

Every commit the platform makes in a workspace carries an identity, and three registry settings choose
it. They are in the `git` group, overridable at `WORKFLOW_TEMPLATE`, `TEAM` and `ORGANIZATION`, and
a team lead can change them for their own team.

| Setting | Default | Meaning |
|---|---|---|
| `git.authorName` | `auto-swe` | Name on the commit (ADMIN to change). 1–100 characters, no control characters, no `<` or `>`, and at least one character that is not whitespace or one of `. , : ; " ' \`, because git refuses to commit under a name made only of those. |
| `git.authorEmail` | `auto-swe@localhost` | Address on the commit (ADMIN to change). Up to 254 characters, one `@`, no whitespace. |
| `git.launcherAttribution` | `none` | Whether the person who launched the run is credited: `none`, `co-author-trailer` or `author`. |

The defaults give the identity commits carried before these settings existed, so a deployment that
sets nothing changes nothing. The address `auto-swe@localhost` is not a real address, so GitHub links
the commits to no account. Set a real address, such as a bot account's no-reply address, to have
GitHub attribute them.

The identity resolves once, when a workspace is created, from the run's workflow template, the
repository's team and that team's organization. A run that has no team, such as an eval or a
standalone gate run, resolves from the global value.

`git.launcherAttribution` changes who is credited:

| Mode | Author | Committer | Message |
|---|---|---|---|
| `none` | configured identity | configured identity | unchanged |
| `co-author-trailer` | configured identity | configured identity | ends with `Co-authored-by: <name> <email>` for the launcher |
| `author` | the launcher | configured identity | unchanged |

The launcher is credited only when two things hold. Their account email is verified, because GitHub
credits a commit to the account that owns the author address. And they are a member of the team that
owns the repository, so a person who reaches a repository only through a team it is shared with does
not have their email written into another team's history. A run with no launcher, such as one started
by a webhook or a schedule, a launcher who fails either test, and a run whose repository has no team
all use the configured identity in every mode. The launcher's name is capped at 100 characters, and a
name that git would refuse, such as one made only of punctuation, is replaced by their email address.
Both credited modes write the launcher's account email into the target repository's history, where
it stays, so the default is `none`.

## 8. Support contact

Three optional environment variables on the web container show a way to reach whoever runs the
deployment. They are read on each request and passed to the browser with the rest of
`window.__APP_CONFIG__`, so changing one needs a restart of the web container and no rebuild.

| Variable | Shown as | Rule |
|---|---|---|
| `NEXT_PUBLIC_SUPPORT_URL` | a link | Must parse as an `https:` URL with no embedded username or password. |
| `NEXT_PUBLIC_SUPPORT_EMAIL` | a `mailto:` link | One `@`, no whitespace, no `<`, `>` or quotes. |
| `NEXT_PUBLIC_SUPPORT_SLACK` | text, or a link when it is an `https:` URL | Up to 80 characters. A URL with embedded credentials is dropped. |

A value that fails its rule is dropped, and the web container logs one warning per process for
each distinct message. The rest still show. With none set, nothing is rendered. The contact appears on the sign-in screen, including
the awaiting-approval screen, on the error and not-found pages, and in the expanded sidebar footer
or the collapsed sidebar's user menu. The
compose files pass the three variables through, because the web container does not receive `.env`.

## 9. Extra issue-tracker repositories

With the GitHub issue tracker, a run reads and writes tickets only in the repositories it targets.
A deployment that keeps its tickets in a separate issues repository lists that repository in one
setting, in the `github` group:

| Setting | Default | Meaning |
|---|---|---|
| `github.trackerIssueRepositories` | `[]` | `owner/repo` entries on the tracker's own host, up to 50. A ticket that names one of them (`acme/issues#5`) is read and written for a run on any other repository, for example `acme/app`. |

Only an ADMIN can change it, at `TEAM`, `ORGANIZATION` or globally: every entry widens what the
platform's tracker token can read and write for the runs it covers, so a team lead cannot add one.
A launcher cannot supply or override it. It resolves at the team and organization of the run's own
repository (the repository the launcher selected, at submit time), so a `TEAM` or `ORGANIZATION`
value applies to every run on that team's repositories, including runs by members of other teams on
a repository shared with it (`ConnectionTeamShare`). The team's lead controls that audience through
shares and membership. A run with no git repository connection resolves no list. The value names
internal repositories, so it is sensitive: a reader below ADMIN sees the setting but not its value.

An entry is trimmed and must be ASCII letters, digits, `_`, `.` and `-` on each side of one `/`,
with no `.` or `..` segment. A repeat that differs only in case is dropped, and comparison with a
ticket is case-insensitive. A bare issue number (`5`) still means the run's own repository and never
a listed one. Entries are taken to be on the tracker's host, so the host comparison applied to a run
repository is not applied to them, but the tracker is only ever called at its configured base URL:
an entry cannot reach another host. An unreadable value is treated as an empty list. How the scope
applies to reads and writes is in [`work-views.md`](./work-views.md).

### Jira and Linear project allowlist

Jira and Linear ticket ids name no repository, so the extra-repositories setting above does not
cover them. `tracker.allowedProjectKeys` limits which Jira project keys and Linear team keys
a launcher's ticket reads may use:

| Setting | Default | Meaning |
|---|---|---|
| `tracker.allowedProjectKeys` | `[]` | Jira project keys or Linear team keys (`PAY`, `ENG`), up to 100, compared case-insensitively. Empty is unrestricted: any ticket the platform's tracker credential can see may be read. |

Only an ADMIN can change it, at `TEAM`, `ORGANIZATION` or globally. The key is parsed from the
ticket id (`PAY-12` names `PAY`); a ticket id with no parseable key is refused when a list is set,
and so is a key that is not listed. A refused ticket reads as not found. Resolution follows the repositories a request targets: each repository's team and organization is read, and the lists are unioned, so a key is allowed when any non-empty list names it. The request is unrestricted only when every list is empty.

A launch with no git repository resolves the setting at the launching template's team and organization. A template with no team resolves it at the contexts the launch records on the run (`RunInput.trackerScopeContexts`), which the launch computes once when it starts: each active team the launcher belongs to (in an active organization), plus each active organization the launcher belongs to where none of those teams is of that organization, so an organization member with no team of their own resolves at that organization. A service principal's launch records its own team when that team and its organization are active. Each recorded context's list overrides `GLOBAL` where it sets one; `GLOBAL` is not unioned in, so a person on team `T` listing `PAY` while `GLOBAL` lists `ENG` is held to `PAY`. A recorded empty list resolves at `GLOBAL`. The worker reads the same recorded value, so a launcher who later leaves a team does not change a running run's decision. A recorded value that cannot be read refuses the read or write, and a launch whose own lookup fails is refused with `503 LAUNCH_SCOPE_UNAVAILABLE` rather than recording nothing. The launch contexts are loaded only when no targeted repository supplies a team of its own; a lookup that is needed and fails refuses the read or write. If a list cannot be read, or a stored `TEAM`, `ORGANIZATION` or `GLOBAL` value no longer
satisfies the setting's schema, the read is refused, so the check fails closed (the generic resolver
would otherwise fall through to the next, wider tier).

The check applies to the launch-time ticket brief, `GET /api/v1/tickets/preview`, the worker's
ticket read for a run, the ticket read made when a submission is enriched, and Jira and Linear
writes: a run's lifecycle comment or status transition, and the worker's `postTicketComment`. A write
to a ticket outside the list is skipped (`out_of_scope`, or `posted: false`) and the run continues.
The PRD flow's creation of epics and stories is checked too. Its target project key is the key in the PRD input, else the configured default, else `BACKLOG`. A key the list does not name is refused before anything is created: the `createTrackerItems` step fails with `TRACKER_PROJECT_NOT_ALLOWED`, and the run continues without the issues. Add the PRD target project keys to the list before a PRD run creates issues. It does not apply to the Jira poller automations, which carry their own project allowlist, nor to the GitHub issue tracker, which keeps its own rules above. Reads and writes are described in
[`work-views.md`](./work-views.md).

---

## 10. Pull request titles

The title of a pull request the platform opens comes from one of two formats.

| Format | Title |
|---|---|
| `template` | The title template, expanded with `{{ticketId}}` and `{{description}}`. The default is `[auto-swe] {{ticketId}}`. |
| `conventional` | A [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) title, `type: summary`, at most 72 characters. |

Three registry settings choose the behaviour, each overridable per workflow template, team and
organization: `workflow.prTitleFormat`, `workflow.prTitleTemplate` and `workflow.prTitleType`. A
repository can set its own format and template as well, in the repository edit form (see
[pull request titles](./repositories.md#pull-request-titles)); those two columns win over every
registry scope. The resolution order for the format and the template is

1. the repository's own value,
2. the registry cascade: workflow template, team, organization, global,
3. for the template only, the template set at `/admin/workflow-defaults` (or `PR_TITLE_TEMPLATE`),
   which is what a deployment that sets none of the above keeps using.

`workflow.prTitleTemplate` is empty by default, which means "use the Workflow defaults template".

**Choosing the type.** In `conventional` format the type is the registry's `workflow.prTitleType`
when it names one of `feat`, `fix`, `refactor`, `perf`, `docs`, `test`, `build`, `ci`, `chore`,
`revert` or `style`. The summary is then the first line of the request. With the type on `auto`
(the default) the `prTitler` agent chooses both the type and a summary from the request text and the
list of changed files; see [`agents.md`](./agents.md). A fixed type skips that model call, which
suits a workflow template that always does one kind of work.

The title is built by fixed code, never taken verbatim from a model: an unknown type becomes
`chore`, the summary is reduced to one lower-case line, cut at a word boundary to fit the cap, and
an empty one falls back to the request's first line, then to the ticket id. A run is never failed
over its title. The `prTitler` call is best-effort: a missing credential, a refusal or a malformed
answer produces `chore: <first line of the request>`.

**Agent runs.** A draft pull request opened by an agent run uses the same resolution, with one
difference: while no template is set for the repository or in the registry, it keeps its own title,
`[auto-swe] agent run: <the first 80 characters of the prompt>`, instead of the global defaults
template. The `prTitler` agent is resolved for an agent run at global and organization scope only,
like the run's own agent, never at the owning team's.

Titles of pull requests that already exist are not rewritten, and a feedback or CI-fix push does not
touch them.

---

## Repository onboarding

`onboarding.autoRunOnConnect` is an ADMIN-only boolean, default `false`, overridable at TEAM and
ORGANIZATION scope. It is live, not run-pinned. When enabled, Git connection creation starts the
builtin onboarding workflow best-effort after the dependency scan kick-off, attributed to the
creating user. Normal repository permissions and budgets still apply. A deterministic key per
connection prevents retry duplicates; launch failure is logged and audited without failing creation.

`onboarding.draftEgressHosts` is an ADMIN-only hostname list, overridable at ORGANIZATION and
TEAM scope. It is live rather than run-pinned; a workspace uses the value resolved at provisioning.
The defaults cover npm/Yarn, PyPI, Go modules, Maven, crates.io, RubyGems and GitHub download
hosts. The worker unions these with applicable active registry upstreams and non-revoked tool
download hosts. Entries are plain hostnames, not URLs, wildcard patterns or host:port pairs.

Widening applies only to workspace nodes using `repo-onboarder` in an execution-verified seeded
version of the global `repo-onboarding` template, and only when the agent definition that
resolved has the seed's content: GLOBAL scope with no owner, and the seeded system prompt, tool
list (as sets), skill refs, MCP binding, runtime, harness profile and model inheritance (model and
reasoning may differ), and the node's loop is the default one (a runtime pinned at
run start refuses). A team, organization, channel or template override, or a
global version with a different prompt, tools or bindings, does not widen. The model's credential
must be GLOBAL scope, or TEAM or ORGANIZATION scope with no custom `apiBase`; a non-GLOBAL credential
with a custom `apiBase` refuses the widening, so a custom openai-compatible provider qualifies at
GLOBAL scope only. A restricted draft
retains the team allowlist;
a blocked draft does not add the team allowlist. Existing Git/platform access is preserved.
The egress proxy is required; without it the worker warns and retains normal policy enforcement.
Each workspace registration is released on destruction. Onboarding trials retain the real run
policy and never use this host list. See [Onboarding agent](./repositories.md#onboarding-agent).

## Run activity and container egress

The container egress proxy is configured by worker bootstrap env: `EGRESS_PROXY_PORT`,
`EGRESS_PROXY_URL`, and `EGRESS_PROXY_BIND`. Its networking, authentication and cooperative-proxy
boundaries are described in [run activity](./run-activity.md#container-egress-proxy). HTTP capture
and retention use `workflow.httpCaptureEnabled`, `workflow.httpCaptureBodyMaxBytes`, and
`workflow.httpCaptureRetentionDays` in the setting registry; HTTP pruning shares the transcript sweep.

`workspace.egressPolicy` (`open`, `restricted` or `blocked`; ADMIN-only, run-pinned, overridable at
workflow template, team and organization scope) sets how much outbound network access a run's
containers get. The default is `restricted`. A launch can only narrow it. See
[run egress policy](./run-activity.md#run-egress-policy).

`workspace.egressBaselineAllowlist` is an ADMIN-only, GLOBAL setting overridable at ORGANIZATION
scope, not run-pinned. It uses the team's hostname / `*.example.com` syntax and is seeded with exact
GitHub, npm/Yarn, PyPI, Rust, Maven/Gradle, Go, Docker Hub, RubyGems and NuGet dependency hosts.
Under `restricted`, the effective list is baseline union team; under `open`, they merge only when
the team list is non-empty. `open` with an empty team list remains unrestricted. The team settings
editor displays the baseline read-only. Compose and Helm enable port 8792 by default. A worker
refuses boot if GLOBAL policy is `restricted` without a proxy: configure the proxy or set GLOBAL
`workspace.egressPolicy` to `open`. Scoped overrides retain runtime enforcement checks.

`workspace.setupEgressPolicy` (`inherit`, `open`, `restricted`; default `inherit`) has the same
admin-only write access, override scopes and run pinning. A looser value applies only to agent-workspace
setup; a stricter or equal value behaves as `inherit`. `open` keeps the private-range/metadata network
baseline; `restricted` uses the effective baseline/team allowlist and proxy/lock enforcement. The worker terminates and verifies setup
processes before replacing the rules with the agent lock. The settings UI reads its enum directly from
the registry. It is not a launch override and does not change shell/containerStep networking. See
[setup and agent network phases](./run-activity.md#setup-and-agent-network-phases) for secrets and service
lifetime boundaries. Agent-run `effective` output records both configured policies.

The `uiValidation` group contains ADMIN-only, GLOBAL-only settings for run evidence:
`uiValidation.maxScreenshotBytes` (5,000,000 bytes), `uiValidation.maxVideoBytes` (50,000,000
bytes), `uiValidation.maxEvidencePerRun` (200 items), `uiValidation.evidenceRetentionDays` (90
days), `uiValidation.prInlineImages` (off), `uiValidation.agentRecordVideo` (on), and
`uiValidation.agentScreenshotImages` (on). They are not
run-pinned and apply through the settings cache. Public PR screenshot copies require both
`UI_EVIDENCE_PUBLIC_BUCKET` and `UI_EVIDENCE_PUBLIC_BASE_URL` in the worker environment in addition
to enabling `uiValidation.prInlineImages`. The public bucket policy is operator-managed.

## Team directory and join requests

The `teams` group holds the settings that govern the team directory, join requests, their
notifications and self-service team creation. A platform ADMIN writes them, and none is run-pinned.

| Key | Default | Scopes | Meaning |
|---|---|---|---|
| `teams.directoryScope` | `platform` | GLOBAL, ORGANIZATION | `platform` lists every active team to every signed-in user and accepts a join request to any listed team; `organization` lists only the teams of organizations the viewer belongs to. Resolved per organization: a team's own organization's value decides whether it is listed, and an organization with no value of its own uses the GLOBAL value. |
| `teams.selfServiceCreation` | `false` | GLOBAL, ORGANIZATION | Whether any member of an organization may create a team in it. The creator becomes the team ADMIN. |
| `teams.maxCreatedPerUser` | `3` | GLOBAL, ORGANIZATION | Active teams one user may have created through self-service creation, counted across all organizations (1 to 100). Does not limit an organization or platform admin. |
| `teams.maxOpenJoinRequests` | `5` | GLOBAL | Open join requests one user may hold at once (1 to 50). |
| `teams.joinRequestCooldownHours` | `72` | GLOBAL | Hours after a rejection before the same team accepts a new request from that user (0 to 720). |
| `teams.withdrawCooldownHours` | `1` | GLOBAL | Hours after a person withdraws a request before that team accepts a new one from them (0 to 720). `0` disables the wait. |
| `teams.joinRequestNotifications` | `true` | GLOBAL | Whether join-request notifications are sent: the requester's decision email, the Slack post to the team's channel on a new request, the team reviewers' email, and the organization admins' email on a request awaiting the organization step. `false` stops every one, and rows already queued are skipped. Email needs an SMTP or Resend transport. |
| `teams.joinRequestReviewerEmail` | `true` | GLOBAL | Whether a new join request emails the team's active `LEAD` and `ADMIN` members (at most 20) when the team has no usable Slack channel: no `slackNotifyChannel`, or no Slack bot token that resolves for it. A team with a usable channel gets the Slack post and no email. `false` stops the reviewer email only; `teams.joinRequestNotifications` still stops everything. |
| `teams.joinRequestNotificationRetentionDays` | `30` | GLOBAL | Days a delivered, skipped or failed notification row is kept before the gateway deletes it (1 to 3650). A pending row is never deleted. |

The default `teams.directoryScope` exposes each active team's name, slug, description, organization and
member count to every signed-in user; set it to `organization`, at GLOBAL scope or for an organization, to
keep teams private to their organization. Notifications are queued and retried by the gateway, and a
platform ADMIN can list and retry failed ones; behaviour is in
[teams.md](./teams.md#team-directory-and-join-requests).

### Email transport

Sign-in email and the join-request notification emails share one transport, chosen from SMTP
(`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, plus `AUTH_FROM_EMAIL`; `SMTP_PASS` is the deprecated old name of `SMTP_PASSWORD`, still read while it is unset or empty) or Resend
(`RESEND_API_KEY` plus `AUTH_FROM_EMAIL`); see [deployment.md](./deployment.md). SMTP is used first, and Resend
only after an SMTP failure.

- **Modes.** Plain SMTP; implicit TLS on port 465; STARTTLS on any other port; AUTH PLAIN and LOGIN. Certificate
  chain and hostname verification are on, and SNI is sent for host names. A private CA is trusted only through
  the `NODE_EXTRA_CA_CERTS` environment variable of the gateway process.
- **`SMTP_REQUIRE_TLS`.** Environment-only, off by default; `true`, `1`, `yes` or `on` turn it on, `false`,
  `0`, `no`, `off` or an empty value leave it off, and any other value counts as on, so a typo never leaves a
  plaintext path open. Off, STARTTLS is opportunistic: on a port other than 465 a relay that does not offer it
  is used in plaintext, AUTH included, and an attacker who strips STARTTLS can downgrade the connection. On,
  port 465 stays implicit TLS, and any other port must upgrade with STARTTLS (the client sends STARTTLS
  whether or not the relay advertises it) or the send is refused before AUTH or any message is written,
  with nothing sent in plaintext. A refused join-request email is a failed attempt, retried with the usual
  backoff. The switch applies to every SMTP send: sign-in and password-reset links, join-request
  notifications and report digests. A plain-SMTP relay (a local MTA on port 25 without TLS) stops working
  when it is on. The Resend fallback is HTTPS and is unaffected. Changing it needs a gateway and worker restart.
- **Timeouts.** Join-request notifications use a bounded profile: 15 s to connect, 15 s for the greeting, 30 s
  of socket silence, and a 90 s deadline per message; Resend requests are aborted after 30 s. Sign-in email
  keeps nodemailer's defaults.

## Orchestration

The `orchestration` group bounds orchestrated agent runs (see the orchestration design in
`docs/specs/`). All keys are ADMIN-only and GLOBAL only, except `orchestration.defaultAllowlist`, which an organization may override. None is run-pinned, because an
orchestration has no workflow run to pin on. The gateway reads the five bounds once, when an
orchestration is launched, and freezes them into the workflow input: the orchestration workflow
decides on them inside a V8 isolate that cannot read the database, and a replay must take the same
path as the first execution. An edit therefore reaches only orchestrations launched after it.
`orchestration.enabled` is read by the gateway when an orchestration is launched and by the worker
before each child is started; `orchestration.approvalTimeoutSeconds` is read by the worker each time
an MCP write is held for the launcher's decision.

| Key | Default | Bounds | Read | Meaning |
|---|---|---|---|---|
| `orchestration.enabled` | off | boolean | per launch and per child | Kill switch for launching an orchestration and for spawning a child. |
| `orchestration.defaultAllowlist` | `implementer`, `reviewer`, `planner`, `securityReviewer`, `domainLogicReviewer`, `performanceReviewer` | list of launchable agent keys, at most 20 | per launch | Agents an orchestration may start when its launcher names none, filtered to those that exist and are launchable at the launch scope. Never the orchestrator or a platform-mechanism agent. |
| `orchestration.maxChildren` | 12 | 1 to 100 | once, at launch | Children one orchestration may start over its lifetime. |
| `orchestration.maxConcurrentChildren` | 4 | 1 to 20 | once, at launch | Children running at once in one orchestration. |
| `orchestration.maxWriterChildren` | 4 | 0 to 50 | once, at launch | Writer children (branch or draft pull request) per orchestration. |
| `orchestration.maxTurns` | 200 | 1 to 2000 | once, at launch | Orchestrator turns per orchestration. |
| `orchestration.maxWallClockSeconds` | 14400 | 60 to 14400 | once, at launch | Lifetime of one orchestration. |
| `orchestration.approvalTimeoutSeconds` | 600 | 30 to 3600 | per approval | How long an MCP write waits for the launcher; a timeout is a denial. |

## Limitations

- The onboarding draft's wider egress list is not a strong boundary against a team admin: the
  draft workspace runs repository code under the wider list by design, and the check narrows who
  receives the list. See [Onboarding agent](./repositories.md#onboarding-agent).
- Egress allowlists, including the platform baseline, are read live through the settings cache,
  not frozen per run. Template-code audit snapshots include baseline and team entries at sign-off;
  those snapshots do not pin execution. A later edit can affect a retry or newly created workspace
  or step in an existing run. Existing proxy registrations retain their registered list until teardown.
- **A run with no recorded launch contexts falls back to the earlier lookup.** A launch with no
  repository and no template team records its contexts on the run, and the run reads that record. A
  run launched before the record existed, or through a launch path that records none (a webhook or a
  schedule, for example), resolves `tracker.allowedProjectKeys` at the launching template's team, or at
  the launcher's own active teams when the template has none. A run with no launcher on such a path
  resolves at `GLOBAL` only, so a list set only at `TEAM` or `ORGANIZATION` does not reach it. Set the
  list globally to cover such runs.


- **Conventional titles carry no scope and no breaking-change marker.** The title is `type: summary`.
  A scope such as `fix(gateway):` or a `!` would come from model or ticket text and change what
  downstream release tooling reads, so neither is produced; a repository that needs them sets its own
  template.
- **The type is the model's judgement.** With `workflow.prTitleType` on `auto`, the `prTitler` agent
  sees the request text and the changed file paths, not the diff, so it can call a fix a feature. A
  fixed type, or a repository that pins its own template, removes the guess.
- **`workflow.prTitleTemplate` and the Workflow defaults template are two places for one value.** An
  empty registry value defers to the defaults template, and a non-empty one at any scope wins over
  it, so the template an admin sees at `/admin/workflow-defaults` is not always the one in effect.
  The effective-config view shows which registry scope supplied the value.
- **Git identity is not pinned to a run.** The identity resolves when each workspace is created. A
  setting edited during a long run can give one pull request commits from two identities.
- **There is no per-agent git identity.** Agents never run `git commit`; platform code does, so the
  identity follows the workflow template, team and organization, not the agent. A run that wants to
  show which agent produced a change has no identity to carry that.
- **Launcher attribution uses the account email.** There is no GitHub no-reply address option, and an
  account whose email is not verified is never credited. Only members of the repository's owning team
  are credited. Members of a team the repository is shared with get the configured identity.
- **`author` mode needs git 2.22 or newer in the workspace image.** Older git ignores the
  `author.name` and `author.email` keys, so the commit carries the configured identity and the
  launcher is not credited, with no error. The co-author trailer is part of the message and needs no
  particular git version.
- **The support contact is global.** It does not vary by team or organization. The fallback screen
  that replaces the whole page after a fatal error shows it only when the page's config script had
  already loaded, and it checks the values less strictly than the server does.

- **The audit log's entity-id search is exact.** Only a complete UUID matches an entity or actor id;
  a prefix or fragment returns nothing. The CSV export stops at 50,000 rows, newest first, and the
  rest of a larger result is reachable only by narrowing the filters or date range and exporting
  again. The browser holds the whole file in memory before saving it.
- **Pinning needs a direct connection.** With a process-wide proxy (`NODE_USE_ENV_PROXY`,
  `--use-env-proxy` on the command line or in `NODE_OPTIONS`) the proxy resolves the target, so the
  host is resolved and checked beforehand but the connection cannot be pinned to that answer. The
  check still needs local DNS: a network that only resolves through its proxy fails closed, with the
  fixed "could not be resolved" refusal. A literal IP address is classified as written. The guard does not cover the
  Okta issuer's discovery fetch (made by the sign-in library at start-up), a Claude Code harness run
  without the model proxy (the harness calls the provider from inside the workspace), the GitHub
  Enterprise and Octokit calls (those hosts are governed
  by `github.repositoryHosts`, and a private host is legitimate there), or fixed public hosts such
  as Slack, Linear, Notion and Figma.
- **The draft GitHub test cannot reach a private address.** A GitHub Enterprise host that is written
  as a private address, or whose name resolves to one, is refused when its URL is typed but
  unsaved; the stored configuration is not re-checked by that guard, so save it and test the
  saved values.
- **Workspace sizing is not checked against capacity.** `workspace.memory` and `workspace.cpus` are range-checked
  when written, not against the nodes or quota behind them. Under Kubernetes a pod larger than the namespace quota
  or any node stays Pending until the ready timeout and the run fails then; under Docker the daemon or broker
  rejects an oversize request when the container is created.
- **A memory kill is recognised only by its exit status.** A captured command that exits 137 is annotated as most likely
  out of memory (see the Resources row in [architecture.md](./architecture.md)). A child killed while the shell survives and
  exits 0 or 1, a runner that catches the death and reports its own failure, and a SIGKILL from another cause (`kill -9`)
  are not told apart; the backend's `OOMKilled` state is not consulted, and a gate that was OOM-killed still fails and is
  retried by its fix step like any other failure.
- **The registry does not yet cover every compiled-in constant.** Temporal retry and timeout
  profiles (`packages/worker/src/workflows/proxyOptions.ts`), the context-spill budgets in
  `runnableContext.ts`, the model price table in `costTracking.ts`, and several agent loop caps are still
  code. Each is a definition away, but they are not done.
- **`WorkflowDefaults` is platform-wide.** Branch prefix, PR templates, budget tiers,
  and the TDD/eval iteration caps resolve from one global row and do not cascade to a team.
  Moving them into the registry would give them the cascade; until then `/admin/workflow-defaults` edits them
  for the whole deployment.
- **Cache invalidation is per process.** A write invalidates the writing process's cache
  immediately; the other service picks the change up when its ~30 s TTL expires. Gateway and worker
  are separate processes and there is no cross-process invalidation, the same limitation the scanner
  pattern cache carries.
- **`restartRequired` is advisory.** The UI says a restart is needed; nothing enforces or performs
  it.
- **Grants are not scoped below a team.** Authority is expressed at GLOBAL, ORGANIZATION, or TEAM.
  There is no way to grant someone control of one channel's settings without granting the team.
- **No config export or import.** Bundles cover agents, skills, templates, and container steps;
  settings and grants are not part of a bundle, so promoting a configuration between environments is
  still manual.
