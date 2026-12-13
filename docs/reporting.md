# Reporting

The admin Reports page summarizes delivery, quality, budget, automation, and human-approval
activity. The selected UTC date range applies to delivery, quality, automation, and approval
reports. Budget reports always use the current UTC calendar month. Each report tab exports its
displayed sections as a client-generated CSV. The Digests tab manages scheduled weekly reports.

Platform analytics time saved is the sum of each successful run's estimate, snapshotted from the
template when the run started.

Workflow runs store nullable reporting-only team and organization attribution. The team resolver
uses the run connection, work-request connection, channel, requesting service, then template, in
that order; the selected team's organization wins, with the work request's billing organization as
  the fallback when no team is available. Reporting visibility combines persisted attribution
with organization opt-in, reachable repository, and launcher ownership.

Pull requests store their template id, template version and associated run id. Writers and the
historical backfill associate a PR only through an active workflow in the same repository.
`WorkflowRun.workflowId` is unique, so the associated run is resolved by that exact workflow id,
not by recency. Outcomes, per-version template analytics and report cohorts read these persisted
fields instead of dynamically joining recent runs.

## Delivery

Delivery cohorts are workflow runs whose `startedAt` falls inside the selected window. The funnel
counts runs started, successful runs, and runs linked to at least one pull request. CI-passed and
merged values count pull requests, not runs. Cost per merged pull request divides the cost of all
cohort runs by the number of merged pull requests; it is unavailable when no pull request merged.
Median time to merge measures from the cohort run's start to each linked pull request's merge.

Template and repository slices use the same funnel. Repository health also includes spend and run
success rate from visible cohort runs grouped by repository. Delivery spend uses each run's
`WorkflowRun.costUsdAccrued`; when that value is zero, the matching `ActiveWorkflow.costUsdAccrued`
is used as the legacy fallback. Totals, template and repository slices, and cost per merged pull
request use that same run-level amount. Pull requests whose repository does not match their linked
workflow are not attributed to a run.
Delivery also groups the cohort by persisted team attribution, including an `Unattributed` row.
The optional `teamId` filter applies to both the daily rollup and live slices. Delivery labels
repository, template, and team slices; inaccessible repository names appear as `Inaccessible
repository`, and templates hidden by the workflow-template visibility rule appear as `Private
template`, without dropping their counts.

The [outcome report](./outcome-metrics.md) groups retries of the same ticket into one work item and
adds merge rate over settled work, review rounds and the cost of work that never merged. Its
[CI healing by repository](./outcome-metrics.md#ci-healing-by-repository) table puts each repository's
CI-heal rate beside the trips of the CI-fix test-integrity guard.

## Quality

Gate metrics are grouped per `(run, gate)` pair. The first-attempt pass rate is the share of pairs
with a `PASSED` row and no `FAILED` row; the final pass rate is the share with any `PASSED` row.
Attempt counts sum `PASSED` and `FAILED` rows. Fix-loop attempts count terminal `PASSED` and
`FAILED` rows and report both runs with a fix and average attempts per such run. CI self-heal rate
is the share of runs with a CI fix that have a linked pull request with passed CI or a merge. The
self-heal and merge-rate cohorts combine rollup and live rows using persisted run/PR attribution.

Review verdicts are parsed defensively from reviewer trace output. The stored trace agent key is
`reviewer`; the individual persona is recorded in the verdict's `reviewer` field (`SECURITY`,
`DOMAIN_LOGIC`, or `PERFORMANCE`). Traces are restricted to cohort run ids, exclude records with
an error and records without an `approved` key, and do not use a separate trace timestamp window.
Remaining malformed verdict payloads are excluded from reviewer statistics and counted as
`nonVerdictRows`. The merge comparison groups cohort runs with pull requests by whether any parsed
verdict rejects the run.

Where agents run with an [adversary](./agent-runs.md#measuring-a-pairing), the quality report also
carries an `adversary` section, one row per worker agent key, adversary model and worker model:
`findings`, `ruled`, `fixed`, `withdrawn`, `verifiedTrue`, `verifiedFalse`, `humanActedOn`, `humanActedOnFile` and
`delivered`, and the rates `resolutionRate` (fixed over ruled), `withdrawnRate` (withdrawn over ruled),
`unconfirmedRate` (not confirmed over verified), `humanActedOnRate` (a person raised a line within five lines
of the finding, over findings) and `humanActedOnFileRate` (the same file only, where the finding or the thread
names no line and no line matched, over findings; the two rates are disjoint). The rows come
from `adversary_finding_daily_rollups` for rolled-up days and from `adversary_findings` for live days,
under the same attribution predicate as the review verdicts.

## Budget

Each authorized organization shows its monthly budget, alert threshold, month-to-date spend,
elapsed UTC days, month length, and projected spend. Projection uses fractional elapsed days. A
projection from less than one elapsed day is still shown and marked low confidence. The status
prioritizes actual overspend, projected overspend, an alert threshold, and then an in-budget state.
Organizations without a cap show `no_cap`. The report carries the cap and the spend in dollars, so it lists only organizations the caller is organization ADMIN of (every organization for a platform ADMIN); an engineer's percentage-only view of the same state is the budget meter in [teams.md](./teams.md#the-budget-meter). The report lists the five highest-cost runs started in
the current month for each organization, selected by the run's persisted organization attribution
(`WorkflowRun.attributedOrgId`), the same field the other reports scope by. An organization ADMIN sees
those runs across the whole organization only when a platform ADMIN has enabled
`analytics.orgWideReports` for it; otherwise the list is limited to the runs the caller can see
through their teams, reachable repositories or own launches, as in the other reports. A platform
ADMIN sees every run. Month-to-date spend
keeps its own billing ownership precedence, so the two can differ for a run whose attribution and
billing disagree.

## Automations

Automation activity counts fires and their outcomes and reasons, last fire time, starts, failed
starts, and suppression categories. An automation is noisy when it has at least ten fires and more
than half are suppressed. It is broken when a start fails or when at least three starts have no
successful produced workflow run.

## Approvals

Approval reporting counts human steps by kind and status, resolution waits for resolved steps,
timeouts, currently pending steps, and the oldest pending age. Approvers are grouped by the
resolving user with interactive (`web`, `slack`) and automated (`api_token`, `mcp`, `assistant`)
counts. Resolved steps are also split by `resolvedVia`; null or unrecognized historical values are
reported as `unknown`. Autonomy decisions are counted by event and risk class.

## Reviewer time

Reviewer time answers how long pull requests wait for a person and how many review rounds they take.
`GET /api/v1/pull-requests/review-time` takes `window` (1 to 365 days, default 30) or a custom
range, `scope` (`TEAM` by default, or `MINE`), `teamId` and `repoId`. Its cohort is the pull requests
opened in the window that are not drafts now, in the caller's repository scope. It reports an overall
summary, a summary per repository (the ten with most pull requests), a summary per team and the open
queue at the time of the read. It is a live read of at most 10,000 pull requests and 50,000
evaluations, with `truncated` set when either cut the cohort, and it does not use the rollups. The
evaluations are read as exact (repository, pull request number) pairs of the cohort. When the
evaluation cap cuts, the oldest evaluations go first, so a pull request's ready time can read later
than it was and its waits shorter: treat a `truncated` read as understated. The open queue carries
`truncated` too (more open pull requests than the 1,000 it orders, or its 20,000-row evaluation read
was cut) and `evaluationsTruncated` for the second case alone. The dashboard shows it as the
**Review time** card on **Platform analytics** (`/insights/analytics`), under the pull request outcomes
card, following the page's date range.

Every figure is built from timestamps the platform stores, in `packages/shared/src/lib/prEvaluation/reviewerTime.ts`:

| Figure | Definition |
|---|---|
| Ready | The creation time of the pull request's `pull_request.ready_for_review` evaluation, else of its earliest evaluation. A pull request with no evaluation has no ready time and is counted in `unmeasured`. |
| First human review | The earliest first review by a person other than the author, a bot or the platform, over the pull request's evaluations ([pr-evaluation.md](./pr-evaluation.md#whether-reviewers-act-on-the-brief)). |
| `timeToFirstReview` | Ready to first human review, over reviewed pull requests. |
| `timeToFirstView` | Ready to the earliest first visit to the platform's review page by anyone. It says when a reviewer began, not that they reviewed. |
| `reviewToMerge` | First human review to the merge, over merged pull requests with a recorded review. It includes CI, the author's fixes and any wait after the last review. |
| `reviewRounds` | Distinct heads a person reviewed: mean, median and maximum over reviewed pull requests. |
| `changeRequestRate` | The share of reviewed pull requests with at least one review asking for changes. |

Each duration reports `count`, `p50` and `p90` in milliseconds. A span whose end precedes its start
reads as no wait, so a review recorded before the ready time (a review that arrived before the
evaluation row, say) counts as zero rather than negative. A summary with fewer than 30 reviewed pull requests is marked `lowSample`; treat its
percentiles as anecdote. A visit to the review page by anyone counts as the
first view, including the person who requested the work, so `timeToFirstView` can measure the
requester looking at their own pull request. The cohort
excludes pull requests that are drafts now, judged by the current draft flag: one opened as a draft
and marked ready later is in it, and one converted back to a draft is not. Team attribution is the run's persisted `attributedTeamId`, owner-only like
the other metrics; a team the caller does not belong to is `Other team` and a pull request with no
attribution is `Unattributed`.

The queue figures count the open pull requests in scope now, whatever the window: the open count,
how many need a person under each repository's [review routing](./pr-evaluation.md#121-review-routing-and-the-attention-queue),
the batch counts, and the oldest and median wait of those that need one.

Team scoping differs between the two views of the open queue. The attention order
(`GET /api/v1/pull-requests?order=attention&teamId=`) scopes by repository: pull requests of
repositories the team owns or that are shared to it, because it lists work to open. The review-time
report (cohort and open queue alike) scopes by the run's owner-only attribution, because it reports
a rate per team and a shared repository must not be counted by both teams. For a team with a shared
repository the two open counts therefore differ.

## Data bounds

Report live reads are capped at 10,000 rows and responses include a `truncated` flag when any
bounded live source exceeds that bound, alongside a per-source truncation flag. Quality
workflow-step metrics use an uncapped `groupBy` over the bounded run cohort. Budget top-run lists
intentionally show at most five runs per organization; each organization indicates when more
ranked runs exist.

## Weekly digests

Digest subscriptions target exactly one organization or team and deliver weekly summaries by email,
Slack, or both. They compare the last seven completed UTC days with the seven days before them,
including delivery metrics, top templates, the worst gate when at least ten run/gate pairs exist,
pending approval age, and budget status. Organization subscriptions include a budget section with the
organization's status. Team subscriptions include a short budget line when a cap is set: the state and
the percent used of the cap that binds the team, the team's own or its organization's, whichever has
used the larger share, with the line naming whose it is (the meter's rule, defined once in
`shared/src/lib/budgetStatus.ts`). It is a percentage for every reader and never carries an amount;
with no cap set there is no line. The organization section carries month-to-date and projected spend in
dollars only when the subscription's creator is currently an organization ADMIN (or platform ADMIN) and every
target is an email to an organization ADMIN of the organization (or platform ADMIN); a Slack channel or any
other recipient makes it a state and a percentage. Send-test delivers immediately without changing the scheduled
last-sent timestamp.

The weekly sweep runs Mondays at 13:00 UTC when `REPORT_DIGEST_ENABLED` is true. Configure
`REPORT_DIGEST_CRON` to change the schedule. Each workflow anchors one reporting period to its
start time: the previous ISO week, Monday 00:00 through Sunday 23:59:59 UTC. Retries and schedule
catch-up reuse that period. Digests require workflow-run rollups to be enabled;
`REPORT_DIGEST_CRON` must run after `WORKFLOW_RUN_ROLLUP_CRON`. If any of the 14 required completed
UTC days is not marked built, the workflow retries the coverage check up to six times, sleeping 15
minutes between passes, and records `rollup_incomplete` if coverage remains unavailable. Each
email address and Slack channel has its own durable delivery row for a reporting period. Failed
targets are retried after 15 minutes, for at most three attempts; targets already sent are not sent
again. Activity-level retries are disabled so the workflow owns the retry policy. The activity
refuses to create rows for a period less than six days after the last fully delivered period, or
earlier than any existing delivery period.

Email targets opted out on the subscription are excluded. At send time each remaining recipient
is checked again: one who is no longer an active user belonging to the subscription's organization
or team is skipped and counted in the worker log, and a subscription left with no target records
`recipients_out_of_scope`. The email includes a table-based HTML
report, a plain-text alternative, and `List-Unsubscribe` plus RFC 8058
`List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers. Opening the public unsubscribe URL
only renders a confirmation form; the form and one-click mail-client POST both opt out through
POST to that URL. Both methods are rate limited. The recipient-bound link uses a purpose-specific
HMAC key derived from the existing `CONFIG_ENCRYPTION_KEY`; no separate unsubscribe secret is
configured. Keep the previous encryption key in `CONFIG_ENCRYPTION_KEY_PREVIOUS` while links
signed by it need to remain valid. Removing that old key invalidates its outstanding unsubscribe
links. Plus-address variants (for example, `reports+weekly@example.test`) are separate recipient
targets and must be managed as distinct addresses.

Managers can see opted-out addresses in the Digests tab. Re-adding one requires confirmation and
records the manager in the audit log. `lastPeriodStart` is retained as the last fully delivered
period for display and as a guard against near-duplicate periods; the migration clears legacy
claim-era values so the displayed date has consistent meaning. Only a period whose active targets
all succeed is recorded. Send-test bypasses delivery-row persistence, records failures separately
from scheduled delivery status, and does not change the scheduled last-sent timestamp; its
one-minute limit is stored in Postgres. Email uses the platform SMTP configuration when available,
otherwise the configured Resend transport.

## Limitations

- CLI and MCP report commands are not available.
- A digest drops recipients at send time who are no longer active members of the subscription's
  scope. The skip is logged with a count only, and the subscription records an error
  (`recipients_out_of_scope`) only when no recipient remains; a partly delivered digest shows no
  sign in the admin UI that some addresses were skipped.
- Non-ADMIN reporting visibility includes runs attributed to the caller's teams, runs attributed
  to an organization where the caller is organization ADMIN and `analytics.orgWideReports` is enabled, runs
  on repositories reachable through the caller's teams and GitHub permission gate, and runs
  launched by the caller. The four predicates form one OR, so a run matching multiple predicates
  contributes once. ADMIN sees all rows, including null-attribution rows. A `teamId` filter remains
  team-only and is allowed for a member team or a team in an organization with the opt-in enabled;
  otherwise the route returns 403. Live and rollup report slices use the same run-to-repository
  mapping. HITL uses this same scope for live and historical rows.
- The automations report lists fires of automations the caller can reach (an ADMIN with a `teamId`
  filter sees that team's automations); it reads at most 10,000 automations and flags
  `automationsTruncated` when more exist, and fires of automations beyond that cap are omitted.
- Organization-wide digest creation, updates, test sends, and scheduled delivery require
  `analytics.orgWideReports`, which only a platform ADMIN can enable per organization; disabled
  subscriptions remain stored but scheduled delivery records `org_wide_reports_disabled` and
  skips them without creating delivery rows. Setting changes take up to `CONFIG_CACHE_TTL_MS`
  (30 seconds by default) to apply on other gateway replicas and the worker.
- Template names hidden by the workflow-template visibility rule, channel names hidden by channel
  access, and repository names blocked by the repository-access gate are masked as `Private
  template`, `Private channel`, and `Inaccessible repository`; the corresponding counts remain.
  Foreign team and approver names are masked as `Other team` and `Other approver`. Non-ADMIN
  approver names are visible only for the caller, users sharing a caller team, and users in an
  enabled organization. ADMIN reports use `Unknown approver` when the account no longer exists.
- Run and merge duration percentiles are approximate. Duration buckets use sub-second bounds,
  then grow logarithmically; percentile ranks are interpolated inside each bucket (linearly from
  zero in the first bucket, logarithmically thereafter). When the entire requested window is live,
  run and HITL wait percentiles use the exact values already read for the response; mixed and
  rollup-backed windows use bucket interpolation. CI-fix p95 and average use an exact attempt-count
  histogram for 0–19; its 20+ overflow bucket is represented as 20.
- Rollups are rebuilt daily and recomputed over the shared
  `WORKFLOW_RUN_ROLLUP_RECOMPUTE_DAYS` horizon to include recent outcomes. Older run days are
  dirtied by `WorkflowRun.updatedAt`, `PullRequest.updatedAt`, completion of a CI-fix
  `WorkflowStep`, or creation of a reviewer `AgentTrace`; human-step requested days are dirtied
  separately by `resolvedAt` for the approval rollup. Run deletions are not detected. Detection
  uses a fixed one-hour overlap and advances its watermark to the current sweep time only after
  that sweep's selected days rebuild successfully. At most 60 dirty days are rebuilt per sweep,
  oldest first; the durable backlog carries remaining days to later sweeps. A day with no runs
  writes no rollup rows, so each rebuild also writes a built-day marker (`RollupBuiltDay`) in the
  same transaction; coverage, the digest's 14-day check and the backfill budget read that marker,
  so quiet days count as built and use the backfill budget once. `rollupDays` and
  `liveDays` show which dates came from each source; days marked at an obsolete bucket version
  count as uncovered, and truncation flags apply only to
  live reads. Global analytics daily series and duration percentiles, template per-version
  duration/PR statistics, delivery metrics, and the HITL and reviewer report slices use these
  hybrid readers. Set `WORKFLOW_RUN_ROLLUP_BACKFILL_DAYS` to populate older history; the default
  of zero leaves older history on the live path.
- Launcher and repository rollup dimensions increase rows per day in proportion to distinct
  launchers multiplied by distinct repositories.
- The not-actionable re-launch guard (`409 UNCHANGED_AFTER_NOT_ACTIONABLE`) compares the newest
  200 stopped runs of the same template version, repository and ticket inside its 24-hour window;
  a matching stop older than the 200th is not seen and the launch proceeds.
- Approval source counts use `resolvedVia`; historical rows with no source are reported as
  `unknown`.
- HITL approval rollups use the UTC day of `requestedAt` and retain kind, status, resolution source,
  approver, timeout, and resolved-wait histogram measures. Reviewer rollups use the UTC day of
  `WorkflowRun.startedAt` and retain reviewer, severity, approval, findings, category, and
  malformed-verdict measures. Both carry a bucket version and persisted organization/team
  attribution. Pending approvals remain an uncapped live count plus the oldest `findFirst` row.
- User records do not expose a service-principal or API-token approver flag, so approval counts
  cannot separate people from machine identities. The human-step HTTP route requires a user
  principal and does not admit service-principal tokens.
- Historical pull requests without a repository-matched active workflow and run remain unattributed.
- Historical human-step and approval records do not have a resolution source and remain null.
- Historical runs whose workspace connection (`runConnectionId`) differs from their repository
  may be attributed differently by the backfill than by runtime attribution.
- Reviewer time is not measured where no timestamp exists. The platform does not store when a person
  approved, so there is no review-to-approve span; `reviewToMerge` is the nearest figure and includes
  everything between the first review and the merge. It stores no time spent reading, and no instant
  the host marked a pull request ready, so the ready time is the evaluation that followed it and lags
  the host by the evaluation's latency. A pull request opened as a draft whose conversion to ready was
  not evaluated measures from its first evaluation. A review is credited by the platform on receipt of
  the host's delivery, so a missed delivery reads as unreviewed. Reviewer time covers pull requests the
  platform opened and evaluated; it has no view for a pull request it did not open.
- Reviewer time is a live read, not a rollup, and has no CSV export or web view.
