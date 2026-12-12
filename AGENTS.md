# AGENTS.md — Project Guidelines for AI Agents

> Guidelines for any AI agent (Claude Code, Codex, Copilot, Cursor, etc.) working on this codebase.
>
> **This file holds rules, not status.** It describes how to work in this repo — conventions,
> constraints, and the gotchas that cause real bugs. What shipped when lives in git history;
> what the system does lives in [`docs/`](./docs/README.md).

---

## 1. Project Overview

**auto-swe** is a durable, governed multi-agent workflow orchestration platform, built as a Yarn 4
TypeScript monorepo. Workflows are versioned JSON DAGs executed on Temporal; agents run inside
isolated Docker workspaces. Autonomous software engineering — ticket in, reviewed draft pull
request out — is the flagship use case, seeded as ordinary library content rather than privileged
runtime code.

The platform provides human-in-the-loop governance, a multi-agent review network, layered runtime
security scanning, semantic memory (pgvector), sandboxed container steps, and cost/budget control.
For the product framing see [`docs/product-overview.md`](./docs/product-overview.md); for how the
system is put together see [`docs/architecture.md`](./docs/architecture.md).

---

## 2. Documentation Map

| Location | Contains |
|---|---|
| [`docs/`](./docs/README.md) | **Living references** — how the system works now. Start at `docs/README.md`. |
| [`.claude/skills/`](./.claude/skills/) | **Load-on-demand gotchas** — narrow, high-cost traps that only matter while touching one thing. Read the matching skill before editing a Dockerfile or a Prisma migration. |
| [`docs/history/`](./docs/history/) | **Frozen** — completed roadmaps, closed build plans, point-in-time reviews, research. Preserved for rationale; the code wins wherever they diverge. |

Do not consult `docs/history/` to learn current behaviour, and do not update it.

Skills exist so this file does not have to carry every trap: a gotcha that costs a rebuild but only
applies to one file belongs in a skill, not in the context of every session.

| Skill | Read it before |
|---|---|
| [`prisma-docker-migrations`](./.claude/skills/prisma-docker-migrations/SKILL.md) | Editing `packages/*/Dockerfile`, or when a built image fails at boot on a missing Prisma dependency |
| [`prisma-pgvector-hnsw`](./.claude/skills/prisma-pgvector-hnsw/SKILL.md) | Changing `schema.prisma`, or running any `prisma migrate` command |
| [`platform-explorer`](./.claude/skills/platform-explorer/SKILL.md) | Refreshing the public interactive explorer, changing its extraction/publication, or resolving narrative drift after code changes |

---

## 3. Tech Stack

| Component             | Technology                             | Version                |
| --------------------- | -------------------------------------- | ---------------------- |
| Runtime               | Node.js                                | >=26.0.0               |
| Package Manager       | Yarn 4 (Berry, via corepack from npm)  | 4.18.0                 |
| Language              | TypeScript                             | 7.0.2                  |
| HTTP Framework        | Fastify                                | 5.12.7                 |
| Orchestration server  | Temporal (Docker images)               | temporalio/server:1.31.2 + admin-tools 1.31 + ui 2.53.3 |
| Orchestration SDK     | @temporalio/{client,worker,workflow}   | 1.24.0                 |
| Agent Framework       | Mastra                                 | 1.79.0                 |
| LLM SDK               | Vercel AI SDK + provider adapters      | ai 7.x; @ai-sdk/{anthropic,openai,google,openai-compatible} |
| ORM                   | Prisma                                 | 7.10.1                  |
| Database              | PostgreSQL 18 + pgvector               | pgvector/pgvector:pg18 |
| Web Dashboard         | Next.js + React + Tailwind CSS         | 16.4.5 / 19.3.1 / 4.3.3 |
| Public docs site      | Astro + Starlight                      | 7.4.2 / 0.42.6        |
| Server State          | TanStack Query                         | 5.104.5                |
| Client State          | Zustand                                | 5.0.16                 |
| Validation            | Zod                                    | 4.6.7                  |
| Testing               | Vitest                                 | 5.0.5                  |
| Lint / Format         | Biome                                  | 2.6.2                 |
| Observability         | OpenTelemetry + Grafana LGTM (local)   | grafana/otel-lgtm:0.34.0 |

---

## 4. Package Map

Run `ls packages/<name>/src` for the actual layout — only non-obvious rules live here.

| Package            | Purpose                                              | Critical conventions                                                                                                                                                                          |
| ------------------ | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/shared`  | Prisma schema, DB client, shared types, workflow spec + interpreter, config registry | Singleton `PrismaClient` exported from `db.ts`; types re-exported via the `index.ts` barrel; `src/prisma/` holds `schema.prisma`, `seed.ts`, migrations; `skills/` holds built-in skill definitions (one file per skill); `config/` holds the setting registry + its resolver and permission rules |
| `packages/gateway` | Fastify 5 HTTP API (auth, RBAC, routes, webhooks)    | All extensions use `fastify-plugin`; Zod validation via `fastify-type-provider-zod`; no Octokit here — `lib/github.ts` is webhook HMAC + a `fetch`-based repo listing, and the one Octokit client is the worker's `lib/scm/github.ts`; entry point `src/index.ts`, with `/api/v1` route plugins registered in `routes/register.ts`. **Every route needs an entry in `lib/assistantPolicy.ts`** saying whether the in-app assistant may call it (`read`, `confirm`, `never`); `assistantPolicy.test.ts` walks the registered routes and fails on a route without one |
| `packages/worker`  | Temporal worker + Mastra agents                      | **`src/workflows/*` runs in a V8 isolate — `import type` only for external packages.** Activities are the deterministic boundary; agents/embeddings/models are imported FROM activities, never from workflows |
| `packages/web`     | Next.js 16 dashboard (App Router)                    | TanStack Query for server state, Zustand for client state; `app/page.tsx` is the dashboard home                                                                                               |
| `packages/cli`     | `auto-swe` CLI                                       | ESM Node 26+; auth via `AUTO_SWE_TOKEN` (personal access token from Settings → API tokens); thin fetch wrapper over the gateway REST API. `bundle init/validate/sign` is token-free local authoring over `@auto-swe/sdk`; `bundles list/export/install` hits the admin API |
| `packages/sdk`     | `@auto-swe/sdk` — bundle authoring SDK               | Pure, I/O-free helpers over `@auto-swe/shared/bundle`: `defineAgent`/`defineSkill`/`defineTemplate`/`defineContainerStep`, `defineBundle` (+ content hash), `signBundle` (ed25519), `validateBundle` |
| `site`             | Public docs site (Astro + Starlight), published to GitHub Pages | **A workspace, not a package** — the only one outside `packages/*`. Does not own the living documentation: `site/scripts/syncDocs.mjs` copies `docs/`, the root `README.md`, and `packages/cli/README.md` into `site/src/content/docs/` at build time, and that output is gitignored. `site/scripts/manifest.mjs` is the single source of what is published and where; a doc missing from its `SIDEBAR` fails the build. It also generates `/use-cases/` from `BUILTIN_TEMPLATES` (so `sync` runs under `tsx`): **adding or removing a built-in template fails the site build until `site/scripts/useCases.mjs` has a matching entry** |

The public `/platform-explorer/` is standalone HTML generated by `site/scripts/platformExplorer.mjs`
during site sync. Inventories and anchored excerpts derive from code; narrative lives in
`site/src/explorer/analysis.json` and the HTML shell beside it. A code-fingerprint warning separates
fresh structural data from prose awaiting review. Do not commit its generated `site/public/` output;
use the `platform-explorer` skill for maintenance.

Top-level files that matter:

- `docker-compose.infra.yml` — postgres + postgres-temporal + temporal (server + admin-tools + ui, the UI behind the `temporal-ui` profile) + Garage (`objectstore` profile) + setup containers
- `docker-compose.app.yml` — gateway + worker + web + otel-lgtm (overlay; not runnable standalone)
- `infra/` — helper scripts and Temporal dynamic config mounted into the temporal-setup containers
- `tsconfig.base.json` — shared TS config inherited by every package
- `vitest.config.ts` — root test runner; subpath aliases for `@auto-swe/shared/*` use array form (Vite prefix matching is order-sensitive)
- `biome.json` — single source of truth for lint + format
- `scripts/check-doc-drift.mjs` — CI doc-drift check (see §5)
- `.env.example` — environment variable template; `scripts/env-setup.mjs` (`yarn env:setup`) turns it into a `.env`. A new empty required key in it needs an entry in that script's `SECRETS` table (a test enforces this)

---

## 5. Conventions

### Code Style

- TypeScript strict mode everywhere (`"strict": true` in tsconfig)
- Use `import type` for type-only imports — **critical** for Temporal workflow files (V8 isolate)
- Fastify plugin pattern (`fastify-plugin`) for all gateway extensions
- Zod schemas for request validation via `fastify-type-provider-zod`
- Boolean query params go through `booleanQueryParam()` (`gateway/src/lib/queryParams.ts`), never
  `z.coerce.boolean()` — coercion is `Boolean(input)`, so the string `false` arrives as `true` and
  the parameter silently means its opposite
- Prisma for all DB access — raw SQL (`$queryRawUnsafe`) only for pgvector operations (embeddings),
  plus the row/advisory-lock exception in §7
- Prefer explicit error handling over silent failures
- **Biome** is the single source of truth for lint + format — config at root `biome.json` (single quotes, lineWidth 100, indent 2, organizeImports on). Run `yarn lint:fix` before committing.
- **In a git worktree under `.claude/worktrees/`, `yarn lint` checks ZERO files and exits 0.**
  `yarn lint` is `biome check .`, and `biome.json` ignores `**/.claude`, so the worktree's own root
  resolves into an ignored path: Biome prints "No files were processed in the specified paths" and
  succeeds. CI checks out at an ordinary path, so it catches what the worktree hid. Pass explicit
  directories instead, and confirm the file count it reports matches the one in the CI log:

  ```bash
  yarn biome check defaults deploy docs infra packages scripts site \
    biome.json package.json tsconfig.base.json vitest.config.ts
  ```

  Fewer arguments silently narrow the scope; `packages` alone misses the root-level files. And
  **never verify with `--write`** — it reports what it fixed, not what it cannot fix, so a rule with
  no autofix (`noUnsafeOptionalChaining`, say) reads as success. Run the plain `check` before
  pushing, `--write` only to apply.

### Naming Conventions

| Thing                         | Pattern                           | Example                                   |
| ----------------------------- | --------------------------------- | ----------------------------------------- |
| Temporal workflow ID          | `eng-<org>-<repoName>-<ticketId>` | `eng-acme-payments-api-JIRA-1234`         |
| Git branch                    | `<BRANCH_PREFIX>/<ticketId>`      | `auto/JIRA-1234` (default prefix: `auto`) |
| Agent-run workflow ID / branch | `agent-<repo8>-<hex8>` (with an `Idempotency-Key`: `agent-<repo8>-<user8>-<digest>`) / `<BRANCH_PREFIX>/agent-<id8>` | `agent-1a2b3c4d-9f8e7d6c` / `auto/agent-0a1b2c3d` |
| In-app assistant conversation workflow ID | `assistant-<conversationId>` | `assistant-0b1c2d3e-…` |
| Code-review workflow ID / branch | `review-<repo8>-<hex8>` / no branch | `review-1a2b3c4d-9f8e7d6c` / — |
| CI-failure automation workflow ID / branch | `ci-<automation8>-<runId12>-<attempt>` / `<BRANCH_PREFIX>/ci-<runId>-<attempt>` | `ci-1a2b3c4d-123456789012-1` / `auto/ci-123456789012-1` |
| PR-feedback automation workflow ID / branch | `prfb-<automation8>-<pr>-<eventId>` / `<BRANCH_PREFIX>/prfb-<pr>-<eventId>` | `prfb-1a2b3c4d-9-777` / `auto/prfb-9-777` |
| Jira status-change automation workflow ID / branch | `jirapoll-<automation8>-<ticket>-<status8>` / `<BRANCH_PREFIX>/<ticketId>-<status8>` (`<status8>`: 8 hex digits of the lower-cased status) | `jirapoll-1a2b3c4d-pay-12-3fa2c1d9` / `auto/PAY-12-3fa2c1d9` |
| Run-plan generation / routing workflow ID | `runplan-<key>` / `runplan-route-<key>` (`<key>`: a caller-unique token; request/response workflows, no branch) | `runplan-0b1c2d3e-…` / `runplan-route-0b1c2d3e-…` |
| Campaign workflow ID / child workflow ID / branch | `campaign-<campaignId>` / `campaign-<campaignId>-<connectionId>` / `<BRANCH_PREFIX>/CAMPAIGN-<id12>` (`<id12>`: the first 12 hex digits of the campaign id; the children's ticket id is `CAMPAIGN-<id12>`; the first attempt of a target pushes `<BRANCH_PREFIX>/CAMPAIGN-<id12>` in its own repository, and a retry (attempt `n` above 1) runs as `campaign-<campaignId>-<connectionId>-<n>` on `<BRANCH_PREFIX>/CAMPAIGN-<id12>-<n>`; with an `Idempotency-Key`, `<campaignId>` is a version-8 UUID derived from SHA-256 of the caller, the owning team and the key instead of a random one) | `campaign-0b1c2d3e-…` / `campaign-0b1c2d3e-…-9f8e7d6c-…` / `auto/CAMPAIGN-0b1c2d3e4f5a` |
| Planned-run workflow ID / branch | `plan-<plan8>-<hex16>` (`<plan8>`: the first 8 hex digits of the plan id, `<hex16>` 16 random hex digits) / `<BRANCH_PREFIX>/plan-<32hex>` (the whole plan id without dashes; the run's ticket id is `plan-<32hex>`; an output-only plan has no branch) | `plan-1a2b3c4d-9f8e7d6c5b4a3f2e` / `auto/plan-1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6` |
| Run-plan generation / routing workflow ID | `runplan-<user8>-<hex16>` / `runplan-route-<key>` (with an `Idempotency-Key`, the key part is derived from the caller and the key) | `runplan-0a1b2c3d-9f8e7d6c5b4a3f2e` / `runplan-route-…` |
| Run-title workflow ID | `run-title-<workRequestId>` (request/response; no branch) | `run-title-0b1c2d3e-…` |
| Docker workspace container    | `workspace-<random-hex>`          | `workspace-a1b2c3d4`                      |
| Prisma table mapping          | `snake_case` via `@@map`          | `active_workflows`                        |
| Team slug                     | `lowercase-kebab-case`            | `payments`, `platform-eng`                |
| Team membership composite key | `(user_id, team_id)` unique       | —                                         |
| TypeScript interfaces         | `PascalCase`                      | `RepoWorkRequest`                         |
| Activity functions            | `camelCase`, verb-first           | `executeImplementation`                   |

### Documentation

Docs describe the system **in present tense, as it is now**. This is a hard convention, because
prose has no compiler and status prose rots silently.

- **Never** write shipped-status, PR numbers, phase labels (`P2/WS3`), or "now shipped" narration
  into a living doc. That belongs in git history and the pull request.
- A roadmap or build-plan doc moves to `docs/history/` the day its work lands. It is frozen there,
  not maintained.
- **Before freezing a doc, sweep it for facts that are still true** — open gaps, items that never
  shipped, known limitations — and promote those into a living doc first. A roadmap is history; the
  fact that one of its items was never built is current state, and it must not be buried in a file
  nobody is supposed to read.
- **Known gaps live next to the feature**, in that doc's `## Limitations` section — never in a
  central list, which is what drifted before. Product-level boundaries and overall maturity are the
  exception and belong in `docs/product-overview.md` §7 and §8.
- **A change that needs an operator to act on a deployment that ran earlier code adds an entry to
  [`docs/upgrade-notes.md`](./docs/upgrade-notes.md) in the same change.** That covers rotating a
  credential, purging logs, running a migration by hand and changing configuration. Entries are
  keyed by the condition that makes a deployment affected and by the SHA of the fixing commit, and
  are append-only.
- **`yarn docs:check` is the compiler for the rules above.** Prose has no type system, so the
  checkable parts of these conventions are enforced in CI as their own job. It fails on:

  | Check | Source of truth |
  |---|---|
  | Dependency versions in the tech-stack tables | every `package.json` (a truncated claim passes when it prefixes the real version) |
  | Forbidden status prose — phase labels, PR numbers, "now shipped", roadmap promises | the rules above (backticks and quotes are stripped first, so this file may quote what it bans) |
  | A capability doc with no `## Limitations` section | the gap-locality rule above |
  | A setting key named in prose that the registry does not define | `config/registry.ts` (a key carries its own group as a prefix, so regrouping a knob renames it) |
  | Broken relative `.md` links, `docs/history/` included | the filesystem |
  | An agent roster that omits a seeded agent (`AGENTS.md`, `docs/agents.md`) | `syncBuiltins.ts` |

  Counts of what the schema, the workflow spec, the skill set or the scanner patterns contain are
  deliberately not stated in prose, and so not checked: they churn on every change, carry almost no
  information, and the source is authoritative.

  Run it after changing the seeded agents, a setting key, or any dependency that a doc names by
  version.
- `docs/history/` is exempt from the check and from edits.

### Source invariants

`yarn invariants:check` is the same idea aimed at code instead of prose: rules the type checker
cannot state and the test suite does not execute. It runs in CI beside the doc check, needs no
install, and every rule in it is there because that bug already shipped past a green suite.

| Invariant | Why a type or a test cannot catch it |
|---|---|
| No `createWorkspace(…)` call writes its image argument as a string literal, or reads `executorImage` instead of `executorImageFor(repo)` | A literal wins `image ?? infra.image`, so the operator's configured image is silently never read. Both types are `string`; a wrong image is a working image. A named constant is allowed — it forces somewhere to write down why (`EVAL_WORKSPACE_IMAGE`). `repo.executorImage ?? undefined` type-checks and runs but skips the deployer's per-stack image (`WORKSPACE_IMAGE_PYTHON`, `_JVM`, `_GO`), so every Python, JVM and Go repository silently gets the default image again |
| Every Dockerfile stage that runs `yarn` provisions one first — and no other stage does | `node:26` ships no Corepack and no `yarn`, so the stage exits 127 at build time. Nothing else runs inside an image, so tests, typecheck, lint and the doc check all stay green while no image can be built |
| The root layout renders per request (`dynamic = 'force-dynamic'`) while it reads `NEXT_PUBLIC_*` | Otherwise Next prerenders it at `next build`, where the variable is unset, and bakes the `localhost` fallback into every page; the env var on the running container is never read. The page renders and the gateway is healthy — sign-in just fails in the browser. Invisible locally, because the fallback is the dev gateway's address |
| Every `fetch(…)` under `shared/lib/integrations/**`, `worker/src/connectors/**` and the SCM seam directory `worker/src/lib/scm/` (every `.ts .tsx .mts .cts .js .jsx .mjs .cjs` file there at any depth except tests and the two top-level files `scm/types.ts` and `scm/index.ts`, named by full path, so `scm/gitlab/index.ts` is covered; globbed by directory so a future provider file is covered) writes a `redirect` option | `fetch` follows redirects by default, so a credentialed request to a checked host can be bounced to an unchecked one and still succeed. A call that says nothing type-checks and returns data; only reading the call shows the policy is missing. A tripwire, not a proof: it matches `fetch(` and `globalThis.fetch(` in source text, so an aliased or injected fetch is not seen |
| No bare `fetch` — a call, a `= fetch` default parameter, or `fetch` passed as a value — in the modules whose every request goes to an operator-supplied URL (`bundleFetch`, `credentialService`, `mcpProbe`, `modelDiscovery`, the model price-list fetcher `modelPriceList`, `atlassianClient`, the GitHub Issues provider, the skill-source fetcher, `mcpTools`, the Claude Code model proxy, the run-callback sender `callbackSender`, the reviewer-token GitHub review reads and writes (`githubReviewRead`, `githubReviewWrite`), the repository permission lookup (`githubPermission`), and every file in `worker/src/lib/scm/` as above, which today means `scm/github.ts`), and the generic `http_api` connector `connectors/httpApi.ts`) | The text guard does not resolve DNS, so `fetch` there type-checks and passes tests against a stubbed fetch while a public name that resolves to an internal address reaches the internal host. Use `createGuardedFetch()` (or `createOriginScopedFetch()`). A tripwire over source text, scoped to files that make no fixed-host calls: Octokit and GitHub Enterprise calls, an aliased fetch, another HTTP client, and modules that mix fixed and operator hosts are not seen |
| MCP code (`lib/mcp/**`, `routes/mcp.ts`) imports only an allowlist of modules (`node:*`, the MCP SDK, Fastify, Zod, and two pure gateway files) and never names `prisma`; `import()`, `require()` and re-exports count as imports | A tool reaches data only through a REST route, called in-process, so the route's role check, visibility filter, tenant guard and audit apply to it. A tool that queried the database itself would type-check and pass its own tests while ignoring a visibility rule the route enforces. Unlike the rules above this one is a standing constraint on a new surface, not a past incident |
| Every `*.pg.test.ts` and `*.docker.test.ts` under `packages/` is named on a `yarn test` line of a `ci.yml` step that sets every `process.env.X === '1'` flag the suite gates on, with no `if:` or `continue-on-error:` on that step | These suites are opt-in (`describe.skipIf(!enabled)`) because the unit-test job has no database and no Docker daemon. A suite no step lists never runs anywhere, one listed under the wrong flag has every test skipped by its own gate, and a conditional or non-failing step can skip or swallow it — CI is green in each case. A suite whose gate is not that form is refused rather than guessed at. Like the MCP rule this is a standing constraint, not a past incident |
| Every `*.live.test.ts` under `packages/` is named on a `yarn test` line of a `live-e2e.yml` step that sets its flag, with no `if:` or `continue-on-error:` on that step; and `live-e2e.yml` has `schedule` and `workflow_dispatch` triggers and none of `pull_request`, `pull_request_target`, `push`, `workflow_call` | Live suites use real credentials and spend real money, so they run from their own workflow and never from `ci.yml`. A suite no step lists never runs, and a pull-request trigger would hand secrets to a run an outsider can shape; both leave CI green. Same text-tripwire caveats as the rule above, and a standing constraint rather than a past incident (see [`docs/live-checks.md`](./docs/live-checks.md)) |
| The root `package.json` scripts and the `Justfile` pass `--profile` only as `'*'`; a recipe that needs a profile adds it with `node scripts/compose.mjs --add-profile <name>` | Compose's `--profile` replaces `COMPOSE_PROFILES` instead of adding to it, so the `objectstore` switch in `.env` is dropped and the bundled Garage store never starts. The rest of the stack comes up healthy, so nothing reports the missing service — and a teardown naming one profile leaves the others running |
| In worker source, an `env: [ … ]` list names no credential (TOKEN, SECRET, PASSWORD, PASSPHRASE, API_KEY, PRIVATE/ACCESS/SSH/DEPLOY/SIGNING_KEY, AUTH, CREDENTIAL, BEARER, COOKIE, NPMRC, YARNRC, or PAT/PASS/PWD as a whole word); a credential goes in `secretEnv` | Under Kubernetes a `kubectl exec` command is sent as `?command=` query parameters and `env` is rendered into it, so the pair lands in the apiserver audit log (kept for as long as the operator keeps them); under Docker it is `docker run -e NAME=value` argv, visible in `ps`. Both are `string`s and the command runs, so nothing fails — the git `http.extraheader` shipped this way. A tripwire over the `env:` array literal: an `env` built elsewhere, an object-valued `env`, an innocuously named secret, and a credential interpolated into a script's own text are not seen. The Docker and Kubernetes backends also refuse, at run time, a credential-named `NAME=value` env pair, a value that carries URL userinfo (`user:password@` on any scheme, `HTTPS_PROXY=http://u:p@…`, or a username-only token on http, https and ftp, `https://ghp_x@host`), and a value with the shape of a well-known credential (GitHub, provider API, Slack, AWS and Google keys, JWTs, PEM private-key headers, `Bearer`/`Basic` values, the git auth header) (`workspaceBackend/credentialEnv.ts`); a credential carried in any other form of value, and a secret under an innocuous name (`SERVICE_LOGIN`) are not seen |
| No source file under `packages/*/src` (tests excluded; any of `.ts .tsx .mts .cts .js .jsx .mjs .cjs`) calls `pulls.merge(` or `repos.merge(` (also in bracket form), the REST `…/pulls/N/merge` or `POST …/merges` route, the `mergePullRequest`, `mergeBranch` or `enqueuePullRequest` GraphQL mutations, the GitLab and Bitbucket equivalents (the REST routes `…/merge_requests/<id>/merge` and `…/pullrequests/<id>/merge`, also `pull-requests`, in literal, `{id}` or `${id}` forms; `merge_when_pipeline_succeeds` / `mergeWhenPipelineSucceeds`; `accept_merge_request`, `acceptMergeRequest`, `mergeMergeRequest`, `mergeRequestAccept`; a `mergeRequests` / `mergeRequest` / `pullrequests` client's `.merge(` or `.accept(`; Gerrit `…/changes/<id>/submit` and `…/revisions/<rev>/submit`; Azure DevOps `PullRequestStatus.Completed`, a `pullrequests/<id>` body with `status` `completed`, and `updatePullRequest` only within 400 characters of `completionOptions`, `PullRequestStatus.Completed` or a completed status), or pushes a default branch (`push <remote> … main|master|trunk|develop|development`, `<src>:<those>` with or without `refs/heads/`, an interpolated default or base branch, written as `push` inside ANY string or template literal: `git push`, `git -C dir push`, `git -c … push`, a bare `ws.gitAuthed(\`push origin HEAD:main\`)`, read with shell quotes removed (`'HEAD':'main'`) and ending at a shell separator `;`, `&`, `|` or the line end, so `git push origin x && git checkout main` is clean; and the same as an argv array `['push', 'origin', 'HEAD:main']`). The work-branch and sha-pinned pushes (`HEAD:refs/heads/${branch}`, `${sha}:refs/heads/${branch}`, `--force-with-lease=${b}:${baseSha}`) are not pushes of a default branch. A `${…}` that wraps across lines is read as one. Read-only lookalikes are not flagged: `…/merge-base`, `…/merge_ref`, Bitbucket `…/merge/task-status/…`, and, for the non-GitHub routes only, a route whose call shows it is a GET: the literal opens with `GET `, the enclosing call has exactly one top-level `method` key and it is `'GET'` (a `method` nested in `headers` or `meta`, `x-orig-method`, or a second `method` key does not count), or the enclosing call is `.get(…)` not wrapped in a write-verb string. The GitHub REST routes are never exempt, not even for `GET` | Humans merge. The one merge-capable path the platform uses is `enableAutoMerge` in the SCM provider (`enablePullRequestAutoMerge` with `expectedHeadOid`), which the host completes only once its own branch protection is satisfied, and only for the evaluated head. An immediate merge type-checks, authenticates and works, so no other gate objects. A tripwire over source text with comments removed by a lexer (a `'packages/*'` glob string does not open a comment): it matches those spellings only, so an aliased client, a route or refspec assembled from pieces (`base + '/merge'`, `.join('/')`), a method held in a variable, a push whose branch is a variable not named like a default or base branch (`HEAD:${target}`), a `.get(` on an object that is not an HTTP client, prose such as a log line `push to main` (flagged), a method call on a merge-request object (`mr.merge()`) and any other merge mechanism are not seen, and a read of GitLab's `merge_when_pipeline_succeeds` response field is flagged. The non-GitHub spellings (GitLab, Bitbucket, Gerrit, Azure DevOps) have an explicit allowlist, `IMMEDIATE_MERGE_PROVIDER_ALLOWLIST` in `scripts/check-invariants.mjs`, which is empty and honoured only for files under `scm/`: a future provider that implements opt-in auto-merge adds its one file deliberately, mirroring `enableAutoMerge` in `scm/github.ts`. The GitHub spellings and the default-branch push forms are never exempt. A standing constraint on a new surface, not a past incident. The same rule also fails any source file outside `worker/src/lib/scm/github.ts`, `worker/src/lib/scm/types.ts` and `worker/src/activities/evaluatePullRequest.ts` that names `enableAutoMerge` or `enablePullRequestAutoMerge`, so no new caller can arm auto-merge without the evaluation's gates; likewise a text match, blind to a name built from pieces or reached through an alias |
| Only the known Slack writers (`worker/src/lib/slackNotify.ts`, `worker/src/connectors/slack.ts`, `gateway/src/lib/slack.ts`, `gateway/src/lib/hitlSlackSync.ts`) name `chat.postMessage` or `chat.update`, and every send in `slackNotify.ts` is matched by a `neutralizeSlackBroadcasts(` call | Text a model writes goes to Slack as written, and a prompt-injected channel message can make it carry `<!channel>`; the worker's writer defuses broadcast mentions at each send, so every caller is covered without remembering to ask. A new file that posts to Slack itself type-checks, authenticates and posts fine, so nothing else fails. A tripwire over source text with comments removed: an endpoint path assembled from pieces, an aliased URL constant in another file and a count satisfied by an unrelated call are not seen. A standing constraint on a new surface, not a past incident |
| No source file under `packages/*/src` (tests and generated code excluded) outside `worker/src/lib/scm/` names another SCM provider's API: `/api/v4/`, `/2.0/repositories`, `/rest/api/1.0`, `gitbeaker`, a `bitbucket` package import, `merge_requests`, `api.bitbucket.org`, `dev.azure.com`, `_apis/git`, `azure-devops-node-api`, the Gitea `/api/v1/repos/` and Gerrit `/a/changes/` routes | The seam's rules (guarded fetch, redirect policy, merge spellings, file globbing) are scoped to `scm/`; a GitLab or Bitbucket client written in a gateway route or a shared helper type-checks and works, and escapes all of them. A tripwire over source text with comments removed: a base path assembled from pieces, another HTTP client and a token spelled some other way are not seen. `PROVIDER_CODE_ALLOWLIST` in `scripts/check-invariants.mjs` is empty; a file goes on it only with a stated reason. A standing constraint on a new surface, not a past incident |
| No source file under `packages/*/src` (tests, `test/` and `__tests__/` directories, `generated/` and `shared/src/permissions/` excluded) decides authorization by role value: a `role`/`*Role` expression compared (`===`, `!==`, `==`, `!=`, a `switch` case, an inline `[…].includes(` / `.has(`) with a role literal (`'ADMIN'`, `'LEAD'`, `'MEMBER'`, `'USER'`, `'ENGINEER'`, `'ORG_ADMIN'`, `'ORG_MEMBER'`) or a `PlatformRole`/`TeamRole`/`OrgRole`/`Role` member; a call to `hasRole(`, `roleMeets(`, `isOrgAdmin(`, `hasOrgRole(`; the names `LEAD_ROLES`/`TEAM_LEAD_ROLES`; a Prisma filter (`where`, `some`, `every`, `none`, `is`) on `role` with a literal or `{ in: […] }`; a `z.enum([…])` of role literals only | Roles are strings on both sides, so `membership.role === 'ADMIN'` type-checks, passes its own test and works, and nothing fails when a new feature re-decides who counts as an administrator beside the capability catalog. Ask `can()` / `useCan` / `isPlatformAdmin` / `actingRank`, a filter through `teamRolesAtLeast` / `orgRolesAtLeast`, a schema through `PLATFORM_ROLES` / `TEAM_ROLES` / `ORG_ROLES`. A role written in `data` / `create` / `update` is a write, not a decision, and is allowed. A tripwire over source text with comments removed: a role list held in a variable, an object built apart from the `where` that uses it, and a role compared under a name with no "role" in it are not seen. The few files that compare a chat message's author (`USER` vs `ASSISTANT`) are named by file and count in `ROLE_DECISION_ALLOWLIST` in `scripts/check-invariants.mjs`, each with its reason; a stale count fails too. A standing constraint, see [`docs/permissions.md`](./docs/permissions.md) |

Add a rule only when its violation is **silent** under the existing gates and **decidable** by
reading the source. A rule the type system can enforce belongs in the type system; a rule a unit
test can reach belongs in a unit test.

### Testing

- **Framework:** Vitest (`vitest.config.ts` at root)
- **Gateway routes:** Fastify's built-in `light-my-request` via `app.inject()`
- **Temporal workflows:** `@temporalio/testing` TestWorkflowEnvironment (time-skipping) with fake activities — see `packages/worker/src/workflows/runnable.workflow.test.ts`. The shared interpreter is additionally unit-tested directly. First run downloads the test-server binary.
- **Workflow determinism:** `runnable.replay.test.ts` replays committed history fixtures — one per control-flow shape (linear, fan-out, signal, HITL) — against current workflow code via `Worker.runReplayHistory`; `orchestration.replay.test.ts` does the same for the epic orchestrator and the channel workflows. `campaignReconciler.replay.test.ts` does it for the campaign reconciler, with one fixture per control-flow shape under `__fixtures__/campaign-reconciler/`. Fixtures replay under the `replay-fixture-<name>` workflow ID they were recorded with, because a workflow that derives a child ID from its own diverges under the replayer's default. Replay only guards paths a recorded history walked, so a new control-flow shape needs a new fixture. Running forward against fakes cannot catch a change that takes a *different path on replay* — the failure that strands a production workflow. **If it fails, do not re-record the fixture to make it pass**; re-record (`packages/worker/scripts/recordReplayHistory.ts`) only when the workflow's structure changed intentionally.
- **Live suites:** `*.live.test.ts` under `packages/worker/src/live/` run real services with real credentials, are gated by `liveGate()`, and run only from `.github/workflows/live-e2e.yml`; they skip in `yarn test`. See [`docs/live-checks.md`](./docs/live-checks.md)
- **Activities:** Mock Prisma client + mock Docker exec calls
- **Pattern:** Co-locate test files next to source (e.g., `workRequests.test.ts`)

### Monorepo Commands

```bash
yarn install              # Install all dependencies
yarn build                # Build all packages
yarn typecheck            # Type-check all packages (no emit)
yarn dev:gateway          # Start gateway in dev mode (tsx watch)
yarn dev:worker           # Start worker in dev mode (tsx watch)
yarn dev:web              # Start Next.js dashboard (port 3000)
yarn dev:site             # Start the public docs site (port 4321, syncs docs/ first)
yarn db:migrate           # Create + apply a migration (dev)
yarn db:deploy            # Apply existing migrations (production)
yarn db:generate          # Generate Prisma client
yarn db:seed              # Seed admin user + sample repository
yarn db:studio            # Open Prisma Studio
yarn test                 # Run all tests (vitest)
yarn test:watch           # Vitest in watch mode
yarn lint                 # Lint + format check (biome check)
yarn lint:fix             # Auto-fix safe lint issues + format (biome check --write)
yarn format               # Format only (biome format --write)
yarn docs:check           # Fail on stale versions, status prose, setting keys, paths and links in the living docs
yarn invariants:check     # Fail on source rules the types and tests cannot reach (§5)
yarn env:setup <init|sync|check>  # Create / update / validate .env from .env.example (zero-dependency script)

# Docker (infra = postgres + postgres-temporal + temporal + temporal-ui [profile, local only] + garage; app = gateway + worker + web + otel-lgtm)
yarn docker:infra:up      # Start infra services only
yarn docker:infra:down    # Stop infra services
yarn docker:app:up        # Start everything (infra + app)
yarn docker:app:down      # Stop everything
yarn docker:app:logs      # Tail logs (infra + app)
yarn docker:app:build     # Rebuild app images
```

`just` equivalents (optional; same compose files): `just infra-up|infra-down`, `just dev-up|dev-down|dev-logs|dev-build`, `just prod-*`. Run `just --list`.

### Quality Gates

**Every quality gate must pass before you make a commit — not just before you open a pull
request.** A commit that breaks a gate is not "work in progress"; it is a broken commit, and
because each one is pushed (below) it is a broken remote. Run them all, in this order, from the
repository root:

```bash
yarn install --immutable        # lockfile in sync — CI refuses a drifted yarn.lock
yarn typecheck                  # tsc across every workspace
yarn lint                       # biome check (see the worktree caveat in Code Style)
yarn test                       # vitest — the full suite, not only the files you touched
yarn build                      # every workspace builds
yarn docs:check                 # living-doc drift
yarn invariants:check           # source invariants
docker build -f packages/gateway/Dockerfile .   # each image CI builds
docker build -f packages/worker/Dockerfile .
docker build -f packages/web/Dockerfile .
```

- **All of them, every time.** A change you believe is docs-only or test-only still runs the
  whole set: the doc check counts things in code, the site build reads `docs/`, and the Docker
  builds fail on dependency changes nothing else executes.
- **The Docker builds are part of the gate.** `.github/workflows/docker.yml` builds all three
  images on every pull request, and an image that fails to build is invisible to typecheck, lint,
  test and `yarn build` (§5 Source invariants, and the `prisma-docker-migrations` skill). If Docker
  is genuinely unavailable in your environment, say so explicitly in the commit hand-off and the
  pull request — never imply the images were built.
- Also run `yarn workspace @auto-swe/site build` when you touch `docs/`, `site/`, the root or CLI
  `README.md`, or `BUILTIN_TEMPLATES`, and the matching `*.pg.test.ts` suites (with Postgres up and
  their flag set, as `ci.yml` does) when you touch code they cover.
- **A failing gate is fixed, not bypassed.** Never commit with `--no-verify`, never skip, `.only`
  or delete a test to get green, never add a `biome-ignore` or `@ts-expect-error` to silence a
  real finding, and never re-record a replay fixture to make it pass (§5 Testing). If a gate fails
  for a reason unrelated to your change, stop and report it rather than committing over it.
- Report the outcome faithfully: name each gate you ran and its result. "Tests pass" means you ran
  them and saw them pass.

### Git Workflow

- **Commit each logical change separately** — don't batch unrelated changes into one commit
- **Push after each commit** — keep the remote up to date as you work
- Write concise commit messages that describe the "why", not just the "what"
- **The PR description is the permanent commit message.** Only squash merges are enabled,
  and GitHub composes the squash body from the pull request description — branch commit
  messages never reach `main`. Rationale written in a commit body is therefore discarded at
  merge. When a pull request's scope changes during review or a rebase, update the
  **description**, or the permanent history will describe work that was never merged.
- **Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):**
  `<type>[optional scope][!]: <description>`, e.g. `fix(gateway): refuse a stale approval token`.
  - `type` is one of `feat`, `fix`, `refactor`, `perf`, `docs`, `test`, `build`, `ci`, `chore`,
    `revert`, `style`
  - `scope` is optional and names the package or area (`gateway`, `worker`, `web`, `shared`,
    `cli`, `sdk`, `site`)
  - the description is lowercase-imperative, has no trailing period, and keeps the subject line
    within 72 characters; a body, if any, follows a blank line
  - a breaking change takes `!` after the type/scope and a `BREAKING CHANGE:` footer
- **Pull request titles follow the same Conventional Commits format.** Because only squash merges
  are enabled, the PR title becomes the commit subject on `main` — a non-conforming title produces
  a non-conforming commit no matter how clean the branch commits were. When a PR's scope changes,
  update its title along with its description.
- Never commit `.env`, credentials, or secrets
- Never force-push to `main`

---

## 6. Critical Implementation Notes

### Mastra API

The project uses `@mastra/core` with the Vercel AI SDK for model binding:

- `Agent` constructor requires both `id` and `name` fields
- `createTool()` requires `outputSchema` on all tools (structured output)
- Tool execute functions return structured objects matching `outputSchema`
- Model binding: **always use `getModel(key, ctx)` from `packages/worker/src/lib/models.ts`** — never call `anthropic('...')` / `openai('...')` directly in agent code. Provider selection is config-driven.
- Structured generation: `agent.generate(messages, { output: zodSchema })`

### System Config (Integrations)

GitHub, Slack, issue-tracker and knowledge-base connectors, Figma, and workflow defaults are
stored encrypted in the DB and managed via the admin UI. Code uses `resolveXxxConfig()` from
`packages/shared/src/lib/systemConfig.ts` — DB-primary with env-var fallback. **Never read these
from `process.env` directly in new code.**

**Environment-only configuration** is the other half of the same file, and it has no admin form on
purpose: Google, Okta and GitHub OAuth sign-in credentials (`resolveGoogleOAuthConfig()`,
`resolveOktaOAuthConfig()`, and `oauthClientId`/`oauthClientSecret` on `resolveGitHubConfig()`),
artifact storage (`resolveStorageConfig()`), and workspace sizing, images and worker/scanner bounds
(`resolveWorkspaceInfra()`). They are read from `process.env` inside those resolvers — never
elsewhere — and none of them touches the database. Do not add a column or a form for any of them:
the rule is that what a process needs at start-up, or what only a deployer should be able to
change, stays in the environment ([`docs/configuration.md`](./docs/configuration.md)). The one
exception is workspace memory and CPUs: the environment value is the default and the deployer's
authority, and an ADMIN may lower or raise it per team, organization or workflow template through the
registry settings `workspace.memory` and `workspace.cpus` (read by `resolveRunWorkspaceSize()`, run-pinned),
as `workspace.gitHelperImage` already puts workspace infrastructure in the registry.

| Admin page | Manages | Resolver |
|---|---|---|
| `/admin/integrations → GitHub` | PAT, webhook secret, GHE URLs, GitHub App creds; per-host GHE webhook secrets (`GitHubHostWebhookSecret`) | `resolveGitHubConfig()`; `resolveWebhookSecret()` for a delivery naming a GHE host |
| `/admin/integrations → GitHub → Per-host credentials` | PAT and/or GitHub App (id + private key) for each approved host that is not the instance's (`GitHubHostCredential`) | `resolvePlatformCredential()` (`shared/lib/githubHostCredential.ts`) |
| `PUT /api/v1/integrations/github-approver-app` (ADMIN; API only, no admin page) | `appId`, slug, private key (a second App identity; DB-only, no env fallback) | `resolveGitHubApproverAppConfig()`; `resolveApproverBotSlugs()` for the slugs (active and retired) its reviews are recognised by |
| `/admin/integrations → Slack` | bot token, client ID/secret, signing secret | `resolveSlackConfig()` |
| `/admin/integrations → Tracker` | issue tracker (Jira / Linear / GitHub Issues) | `resolveIssueTrackerConfig()` |
| `/admin/integrations → Knowledge Base` | Confluence / Notion connector | `resolveKnowledgeBaseConfig()` |
| `/admin/integrations → Figma` | read-only Figma design connector | `resolveFigmaConfig()` |
| `/admin/workflow-defaults` | branch prefix, PR templates, default team slug, consolidation + eval schedules, CI wait strategy, Tier-2 defaults | `resolveWorkflowDefaults()` and friends |

Every config table is a singleton: one row, `id = 'default'`, enforced by a `CHECK` constraint.
Encrypted fields use the same AES-256-GCM envelope as `ProviderCredential`, so
`CONFIG_ENCRYPTION_KEY` is required to start either service.

**Tracker, knowledge-base, and Figma connectors** are fetched server-side at work-request submit
time and seed `ContextSnapshot`. They are best-effort: a failure never blocks submission. The
tracker ticket reaches the agents through the `gatherTicketContext` step of the workflow (a typed
digest by the `ticketContextGatherer` persona), or, behind the off-by-default
`workflow.ticketContextFallback` setting, a plain fetch in the validate and implement steps (see
[`docs/agents.md` §3.8](./docs/agents.md#38-tracker-ticket-context-gatherticketcontext)). The
tracker and knowledge-base configs carry an `allowPrivateNetwork` flag — an explicit opt-in
required before the SSRF guard will accept a self-hosted base URL on a private address. The opt-in
waives only that refusal (`checkProbeUrl` in `shared/lib/ssrfGuard.ts`): loopback, unspecified,
IPv4 and IPv6 link-local (`169.254.0.0/16`, `fe80::/10`) and cloud-metadata addresses and names
(including the bare host `metadata`), malformed URLs and non-http(s) schemes are refused whatever
the flag says. The admin save endpoints answer `400 BASE_URL_REFUSED` for a stored target that would be
refused at run time (a write that only removes the opt-in is never blocked; the environment-variable
fallbacks are not validated at save and are still checked when the connector runs). Figma has no such flag: its API host is a fixed constant and is still
checked by the guard.

The guard checks the host text early and again at connection time: `createGuardedFetch`
(`shared/lib/guardedDispatcher.ts`) resolves the host, refuses the request if ANY returned address
is refused (the same classification as the text check, plus multicast and reserved ranges; private
only with the call site's opt-in), and connects only to an address from that checked answer through
an undici dispatcher whose `connect.lookup` is the check — the connection cannot use a second, different
resolution. Resolution failure refuses. A new fetch to an operator-supplied URL uses it, with that
call site's existing `allowPrivate` semantics. Under a process-wide proxy (`NODE_USE_ENV_PROXY`) the host is
checked but the connection cannot be pinned.

Connector requests never follow a redirect unchecked. Most set `redirect: 'error'`; GitHub Issues
answers a renamed repository or transferred issue with a same-origin redirect, so it follows
redirects through `fetchGuarded` (`shared/lib/guardedFetch.ts`): at most 3 hops, the guard re-run
on every hop, the credential sent only to the configured origin (any other origin gets an allowlist of benign
headers, and only for GET/HEAD), and the method and body kept on 307/308. `yarn invariants:check` fails a connector `fetch` that states no `redirect` policy.

**Tier-2 resource & tuning defaults** live on the `WorkflowDefaults` singleton with a
`row?.x ?? default` fallback, so an unconfigured deployment keeps the built-in constants. They are
**GLOBAL-scope only** — not part of the per-team/-template cascade — and are edited at
`/admin/workflow-defaults`:

| Field(s) | Default | Consumed by |
|---|---|---|
| `budgetTiers` (6 columns → nested `{ tier: { inputTokens, outputTokens } }`) | STANDARD / LARGE / EPIC caps | `costTracking.ts` (`resolveBudgetTiers()`, falls back to `BUDGET_LIMITS`) |
| `maxTddIterations` / `maxEvalIterations` | 5 / 3 | `executeImplementation.ts` TDD loop / `evalHarness.ts` |
| `lessonRetrievalLimit` / `lessonRetrievalThreshold` | 5 / 0.7 | `executeImplementation.ts` `retrieveSimilarLessons` |
| `evalHealthMaxFlakeRate` / `evalHealthMaxStaleRate` / `evalHealthMinKappa` / `evalJudgeThreshold` | 0.1 / 0.1 / 0.4 / 0.5 | eval health gates / `runEvalNode.ts` judge scorer |
| `ciWaitMode` / `ciPollIntervalSec` / `ciPollGraceSec` / `ciPollDeadlineSec` | `signal` / 15 / 60 / 14400 | CI wait strategy. **Nullable** — a null column falls back to `CI_WAIT_MODE` / `CI_POLL_*`, so a deployment driving these from the environment keeps working until an admin saves |

The hot-path budget read is memoized behind the ~30 s config cache; coarser consumers
(`workspace.ts`, `evalHarness.ts`, `runEvalNode.ts`) call the resolver directly once per invocation
because they already sit behind a Docker or eval boundary.

**Per-entity knobs live on their own rows, not in the GLOBAL tier:** channel proactivity cooldowns
are nullable columns on `SlackChannel` (null = the worker's built-in default), and MCP per-connection
timeouts live on the `mcp` `Connection.config` JSON bag (`listTimeoutMs` / `callTimeoutMs`;
null = 15 s / 60 s).

**Restart required:** `initAuth()` in `betterAuth.ts` reads OAuth credentials once at startup.
They are environment variables, so changing GitHub, Google, or Okta OAuth credentials means
restarting the gateway. Okta is registered
through better-auth's `genericOAuth` plugin, whose `init` fetches the OIDC discovery document once
at startup — so the issuer is read at boot too, not per sign-in. The same goes for the OAuth
authorization server MCP clients use (`jwt` + `oauthProvider` in `buildAuth`): its issuer, resource,
scopes and token lifetimes derive from `BETTER_AUTH_URL` / `CORS_ORIGIN` at boot. Its operator switches
(`mcp.enabled`, `mcp.writeToolsEnabled`) are registry settings read per request by
`lib/mcpOAuthGate.ts`, so those need no restart. That gate is the only place that decides which
`/api/auth/oauth2/*` endpoints exist; a new better-auth OAuth endpoint is 404 until it is allowlisted there.

**Per-user GitHub credentials** (`ConnectionCredential`, off unless `github.userCredentialsEnabled`)
let a user's own token stand in for the platform credential on runs **they launched**. Two rules
keep that true, and both have already been gotten wrong once:

- A run's identity is `WorkflowRun.launchedById` read through `currentRunLauncherId()`
  (`worker/src/lib/runLauncher.ts`), which also requires the row's `temporalRunId` to be the current
  execution's. **Never** key a credential on `RunInput.requestedById`: a re-run reuses the request,
  so the requester is whoever first asked, not whoever is acting now.
- Resolve a user token only through `resolveUserCredential()` (`shared/lib/connectionCredential.ts`),
  which loads the repository's URLs itself and applies the host allowlist and the verified-origin
  binding. A new launch path that should act as its caller sets `launchedById` on the request;
  leaving it out is the safe default — the run uses the platform credential.

See [`docs/user-github-credentials.md`](./docs/user-github-credentials.md).

**Platform credentials never leave their host.** The instance's PAT and App (`GitHubConfig`) are valid
on the instance's host family only; another approved host has its own set in `GitHubHostCredential`
(`docs/user-github-credentials.md` §6). Every place that sends a platform credential to a repository's
host asks `resolvePlatformCredential()` and uses the `config` it returns — never `resolveGitHubConfig()`
directly — and passes that same config to `resolveGitHubToken`, whose guard compares the token's API host
with the set it was minted from. A host's config is built from its row alone and inherits nothing of the
instance's (token, App, singleton installation id). A `GitHubInstallation` carries its `host` (empty for
the instance's); the pair `(host, installationId)` is the identity, and a repository may only point at an
installation of its own host.

**Repository membership and URLs** ([`docs/repositories.md`](./docs/repositories.md)):

- "May this user reach this repository" means a member of the owning team **or of a team it is
  shared with** (`ConnectionTeamShare`). Ask it through `@auto-swe/shared/lib/repoMembership`
  (`repoMembersSelect`, `isRepoMember`, `repoMemberWhere`) or `reachableConnections`, never by
  reading `repo.team.memberships` alone — that silently locks shared-team members out of one path.
  Management (edit, share, schedules, dependency edges) stays owning-team only.
- A repository's `githubUrl`/`githubApiUrl` are base URLs and every credential is sent to them. Any
  path that writes them goes through `normaliseRepositoryUrls` in `routes/repositories.ts`, which
  enforces `github.repositoryHosts`; any path that sends a credential to them checks
  `repositoryHostsAllowed` first.

### Setting Registry (operator policy)

Knobs that are neither an integration credential nor bootstrap live in the **setting registry**:
one declaration per knob in `packages/shared/src/config/registry.ts` carrying its Zod schema,
default, the scopes it may be overridden at, who may change it (`writeAccess`), and whether it pins to
a run. That declaration is what validates a write, resolves a read, drives the `/admin/platform-settings`
form, and gates permission — **adding a knob is a definition, not a migration plus a route plus a
form field.**

- Read with `resolveSetting(key, ctx)` / `resolveSettings(keys, ctx)` from
  `@auto-swe/shared/config`. **Never re-introduce a module-scope `const` for an operator-tunable
  value.** Pass the fullest scope context available — a lookup missing `teamId` silently resolves a
  broader value.
- A setting's identity is the property it is stored under in `SETTING_DEFINITIONS`; there is no
  `key` field to keep in sync.
- Where the knob also has a nullable column on its own entity (`SlackChannel.reactiveCooldownMinutes`),
  that column wins and the definition must **not** list that scope in `overridableAt` — otherwise the
  effective-config view reports an override the worker never reads.
- Resolution is `run pin → WORKFLOW_TEMPLATE → CHANNEL → TEAM → ORGANIZATION → GLOBAL →
  default`, behind the same ~30 s cache as the agent resolver. A stored value that fails its schema
  degrades to the next tier rather than throwing.
- `runPinned: true` freezes the value into `WorkflowRun.pinnedSettings` at run start. Use it for
  anything a run makes a structural decision on — the interpreter bounds are pinned because the
  workflow isolate cannot read the DB and a replay must not take a different path.
- Storage is `config_settings`, one JSON value per `(key, scope)`, with **partial** unique indexes
  per scope — so writes use `findFirst` + conditional create, never `upsert`, exactly like `Agent`.
- Permissions are `config_permissions` rows, not code. A definition's `writeAccess` is `'admin'`
  (platform ADMIN only; no grant applies) or `'grantable'` (platform ADMIN, or a grant that covers
  the key and scope). A role grant names a TEAM role, matched against the actor's role in the
  grant's own team, so it is valid only at TEAM scope; ADMINs bypass grants; managing grants is
  ADMIN-only.

The singleton integration tables above are **not** absorbed into the registry — their shape is
relational and their secrets use the AES-GCM envelope. Full reference:
[`docs/configuration.md`](./docs/configuration.md).

### Agents, Skills, and Tool Access

**`Agent` is the single source of truth** for per-key model, prompt, skills, and tools. It is a
first-class, versioned entity; there are no separate role/skill/tool config tables.
`resolveAgent(key, ctx)` (`lib/config/agentResolver.ts`) is the **sole** resolver: it picks the
most-specific active version (cascade below, plus the run-start `WorkflowRun.agentVersions` pin or
an explicit `key@version` ref), binds the model via `modelSpec` or `inheritsModelFrom`, and loads
skills via `skillRefs` and tools via `toolKeys`. `getModel` / `getModelSpec` / `loadAgentSkills` /
`loadAgentToolConfig` are thin shims over it. `resolveAgentSpec` composes the result into an
`AgentSpec`, which the generic `runAgent` activity executes.

**Agent identity is a free-form `string`** (`AnySkillRole = string`) — there is no enum. New agents
are added as data, not code. Seeded built-ins split by how they bind a model:

- **Model-backed** (own `modelSpec`). The engineering set is `implementer`, `reviewer`,
  `planner`, `securityReview`, `validateContext`, `commitToMemory`, `channelAssistant`, `evalJudge`,
  `workflowAuthor`, `workflowExplainer`, `repoDependencyInferrer`. `appAssistant` answers in the
  dashboard's assistant panel, acting as the signed-in user, and `assistantTitler` names its
  conversations. `runTitler` gives a new agent run a short title from its prompt. `prTitler` picks the type and summary of a Conventional Commits pull request title. `orchestrator` records intents that start sub-agent runs. `runPlanRouter` ranks the templates a requester may launch for a stated goal. The rest exist because the
  platform is not only for engineering teams: `contentWriter`, `brandReviewer` (content and comms),
  `supportResponder` (support and ops), `productAnalyst`, `prdWriter`, `issueDrafter` (product),
  `docsMaintainer`, `docReviewer`, `ticketPlanner` (documentation and document review), and
  `repo-onboarder` (repository setup, gate commands and preview proposals).
- **Sub-role personas** (`inheritsModelFrom`): `securityReviewer` /
  `domainLogicReviewer` / `performanceReviewer` / `adversarialReviewer` (← `reviewer`); `decomposer` / `prdAnalyst` /
  `prdDecomposer` / `ciTriager` / `incidentTriager` / `incidentPostmortemWriter` /
  `ticketContextGatherer` / `prFeedbackResponder` (← `planner`); `ciFixer` / `reviewFixer` /
  `gateFixer` / `mergeConflictResolver` (← `implementer`); `lessonConsolidator` (← `commitToMemory`).

Both lists are complete as written, and `yarn docs:check` fails if one stops being — see
[`docs/agents.md`](./docs/agents.md) for what calls each agent and its default model.

`securityReview` is **not** legacy, despite what it used to say here. It backs
`scanDiffForSecurityIssues`, the post-diff gate that runs on `executeImplementation` and on all
three fix paths and throws a non-retryable `SECURITY_GATE_FAILURE` on any CRITICAL finding. It is a
different mechanism from `runReviewNetwork`: the review network gives three personas an opinion on
the whole change and routes on their verdicts; this scans the diff alone and fails the activity
outright. Removing the Agent row breaks every implementation run — `assertConfigReady` requires it
wherever those steps are installed.

`MODEL_BACKED_AGENT_KEYS` in `@auto-swe/shared/agentKeys` is a narrow convenience set used for
cost pricing and the model-config UI labels — it is **not** the agent universe.

**Skill** = a named prompt fragment (`promptText`) injected into the agent system message; it
controls *how* an agent reasons. Built-ins live one-per-file in `packages/shared/src/skills/` and
seed as `isBuiltIn` + `isVerified`. Custom skills seed as `isVerified: false`, and the flag resets
to `false` whenever `promptText` is edited. Custom text is scanned by `scanSkillContent`
(non-blocking; returns warnings), and so is every skill in an installed bundle. Every text or
description change writes an immutable `SkillRevision` (build the write with `initialRevision` /
`nextRevision` from `@auto-swe/shared/lib/skillRevision`, never a bare `skill.update` of
`promptText`), and a run pins the revisions it started with in `WorkflowRun.skillRevisions`.
Skills imported from a GitHub repository come from `@auto-swe/shared/lib/skillSource` and a
`SkillSource` row; that fetcher is the only code that talks to the external host (host policy before any
request, platform credential only, manual redirects, fixed error strings — never put `fetch` error text
or a response body in a message), and nothing from a source is ever executed. See
[`docs/agents.md` §6.6](./docs/agents.md#66-external-skill-sources).

**Tool** = an executable Mastra `createTool()` function. The implementer has configurable
workspace tools (`readFile`, `writeFile`, `listDirectory`, `bash`) listed in `IMPLEMENTER_TOOL_IDS`
and gated by the resolved Agent's `toolKeys`; `null` means all of them are enabled. A further tool,
`loadSkill`, is added automatically when skills are present and is **not** configurable via
`toolKeys`; so are the read-only memory tools `searchLessons` and `explainLesson`, bound in code to
the session's repository. An `'mcp'` pseudo-key (in `AGENT_TOOL_KEYS`, not in `IMPLEMENTER_TOOL_IDS`) gates
MCP tool loading: when an Agent lists `'mcp'` **and** references an active `mcp` Connection via
`Agent.mcpConnectionId`, that server's tools bind at run time for the implementer activities and
the generic agent node. A `'browser'` key is the one grant `null` never implies: naming it binds the
browser toolset (screenshots become run evidence) for the implementer path on every runtime and for
agent runs — see [`docs/ui-validation.md`](./docs/ui-validation.md).

> **Gotcha:** `packages/worker` declares `@modelcontextprotocol/sdk` directly even though it only
> ever imports `@mastra/mcp`. `@mastra/mcp` moved to the MCP SDK 2.x packages but still depends on
> `@modelcontextprotocol/ext-apps`, which statically imports `@modelcontextprotocol/sdk/types.js`
> and only declares it as a peer. Nothing else in the tree provides it, so without the direct
> dependency every `import '@mastra/mcp'` throws `Cannot find package` — at worker boot, not just
> in tests. Drop it only once `@mastra/mcp` ships a release whose `ext-apps` no longer needs it.

**Progressive disclosure (implementer only):** the implementer receives a compact menu of skill
names + descriptions and calls `loadSkill` to fetch full text on demand, so unused skills cost no
tokens. Reviewer sub-agents, planner, and decomposer receive their fragments inline instead — they
have no tools.

**Large tool output offload:** `bash`, `readFile`, and `listDirectory` write output over
`workspace.maxToolOutputChars` (setting registry, default 20,000 chars) to
`/workspace/.tool-output/` — outside `/workspace/target-repo`, so it can never be swept into
`git add -A` — and return a head+tail excerpt plus the file path and elided-character count instead
of the full blob. `readFile` cannot retrieve an offloaded file back (`safePath()` rejects the
absolute path); only `bash` can. See [`docs/agents.md` §3.6](./docs/agents.md#36-large-tool-output-offload)
for the full behaviour and its limitations.

**Scope cascade** — every per-key config resolves through five levels, most specific first:

```
WORKFLOW_TEMPLATE  →  CHANNEL  →  TEAM  →  ORGANIZATION  →  GLOBAL
```

`CHANNEL` applies only when `ctx.channelId` is set (channel-resident runs); `ORGANIZATION` only
when the run's team belongs to an org (`ctx.orgId` derives transitively from `Team.orgId`). A
deployment with neither behaves exactly like the three-level cascade. There is **no fallback past
GLOBAL** — a missing row throws `ConfigMissingError`, and `assertConfigReady()` walks every
required row at worker boot before the Temporal poller starts.

> **Gotcha:** `Agent` and `ProviderCredential` use *partial* unique indexes per scope. Prisma cannot
> express `WHERE scope = …` in an upsert, so use `findFirst` + conditional `create` — never
> `upsert` — for GLOBAL-scope rows.

Key files: `lib/config/agentResolver.ts` (`resolveAgent`), `lib/config/agentSpec.ts`,
`lib/config/agentRef.ts`, `lib/config/agentSkills.ts`, `lib/config/resolver.ts`,
`lib/config/mcpConnection.ts`, `agents/mcpTools.ts`, `activities/runAgent.ts` +
`runAgentNode.ts`, gateway `lib/agentLibraryService.ts`, `shared/lib/skillScanner.ts`.
Full reference: [`docs/agents.md`](./docs/agents.md).

### Sub-Agent Delegation Boundary

All multi-agent fan-out in this codebase is **workflow-driven with structured results**: the
interpreter (not an LLM) decides to run the review network or a channel-assistant composite run,
and each sub-agent it spawns returns a typed result (`CodeResult`, `ReviewVerdict`, `Subtask[]`)
that fixed code consumes. One place a model's choice starts work is the channel assistant:
its `delegateTask`, `generateWorkflow` and `refineWorkflow` tools only **record an intent**, and
after the turn fixed workflow code validates it and applies it — a thread-bound child run started
with `startChild` under `REJECT_DUPLICATE` (one task per thread), or a draft template. The child's
transcript never flows back into the assistant's context; the thread sees its outcome, not its
reasoning. No agent spawns another agent itself, mid-turn.

This is a standing constraint on any mechanism that changes that, not a description of one that
exists: **if an agent is ever allowed to dynamically delegate to a sub-agent, that sub-agent is
stateless and returns exactly one structured final result to its caller.** Its tool calls, retries,
and intermediate reasoning are never spliced into the parent's context — only the one result
crosses the boundary. Getting this wrong is cheap to avoid up front and expensive to retrofit once
callers depend on seeing a sub-agent's raw transcript.

Orchestrated agent runs ([`docs/orchestrations.md`](./docs/orchestrations.md)) are the other mechanism
where a model's choice starts agent runs. The orchestrator's tools only record intents; fixed gateway
code validates them and applies them as the launcher. Each sub-agent is an ordinary agent run that
returns exactly one structured result, and only that result, fenced and screened, enters the
orchestrator's context. A message from the launcher, a person, to a running sub-agent is a
human-originated steer, not a splice of a sub-agent transcript into its parent. The standing constraint
above is about agent-to-parent leakage, not human-to-child steering.

### Runtime Security Scanners

Seven scanners run during agent execution, each independently advisory or blocking:

| Scanner | Stage | Behaviour | Source |
|---|---|---|---|
| **Sensitive file** | Pre-write of every `writeFile` | **Hard-block** | `SENSITIVE_FILE` patterns via `sensitiveFileScanner.ts` |
| **Pre-write content** | Pre-write of every `writeFile` | **Soft-block** (CRITICAL hard-blocks) | Static rules in `preWriteSecurityCheck.ts`; the tool result the agent sees starts `SECURITY_CHECK_FAILED_PREFIX` / `SECURITY_WARNINGS_PREFIX` |
| **Shell command** | Pre-exec of every `bash` call | **Soft-block** (returns an error string to the agent) | `SHELL_COMMAND` patterns via `shellCommandScanner.ts` |
| **Code security** | Post-commit diff scan | Advisory | `CODE_SECURITY` patterns via `codeSecurityScanner.ts`; findings reach the security reviewer through `CodeResult.codeSecurityFindings` |
| **Skill content** | Skill save + LLM output per TDD iteration | Advisory | `INJECTION` / `EXFILTRATION` patterns via `skillScanner.ts` |
| **LLM output** | Post-generate per TDD iteration | Advisory | `scanSkillContent`; wrapped in try/catch — a DB failure must never abort the activity |
| **Memory content** | Every `memory_items` write + every recall into a prompt | **Hard-block** (refuses the write / drops the item; fails closed) | `INJECTION` patterns only, via `memoryGuard.ts` — memory is replayed into every later run that recalls it |

**Built-in patterns:** `packages/shared/src/scannerPatterns/index.ts`, grouped by type — INJECTION,
EXFILTRATION, SHELL_COMMAND, CODE_SECURITY, SENSITIVE_FILE, PII. Synced idempotently by
`syncBuiltins()` at gateway startup and admin-extensible at `/admin/scanner`.

`EXFILTRATION` patterns are written for **prose** — skill text and LLM output — and several are far
too broad for a shell (`https?://\S+` matches most build commands). Shell-context exfiltration is
covered by dedicated `SHELL_COMMAND` rules that target outbound movement of *local data* (upload
flags, request-capture sinks, metadata endpoints, netcat egress, remote copy, credential-file reads,
encode-then-pipe) rather than network access as such. **Do not wire the EXFILTRATION set into the
shell scanner** — it would soft-block routine `curl`/`git clone` and drive the agent into retry
loops.

**The shell scanner also enforces the sensitive-file policy.** `scanShellCommand` extracts write
targets from a command (redirects, `tee`, `dd of=`, `cp`/`mv` destinations) and runs each through
`checkSensitiveFilePath`, so a `SENSITIVE_FILE` pattern added at `/admin/scanner` covers `bash` as
well as the `writeFile` tool. Extraction is a heuristic over command text, not a shell parser — it
raises the floor and is not a containment boundary.

**Pattern cache:** `shellCommandScanner`, `codeSecurityScanner`, and `sensitiveFileScanner` share
`makePatternLoader()` — a per-instance 60 s TTL cache. Gateway and worker are separate processes,
so a pattern edit propagates only via TTL expiry; there is no cross-process invalidation. The
loader's only filter is "does it compile" — it makes **no** judgement about how expensive a row is
to run, because a wrong guess silently stops an admin's block rule from applying.

**Safe regex flag subset:** `i`, `m`, `s`, `u`, `v`. `g` and `y` are rejected at the API to prevent
stateful `lastIndex` bugs in cached RegExp objects. `SAFE_FLAGS_RE` in
`shared/lib/regexSafety.ts` is the one definition; the gateway's Zod schema imports it.

**Scanner patterns are DATA, so their execution is bounded, not analysed.** Admin- and
bundle-supplied bodies run in-process against agent text on every `bash` call, every `writeFile`
path, every skill save and every TDD iteration. JavaScript's backtracking engine has no execution
budget and a running regex cannot be interrupted from the thread executing it, so containment is
structural in the runtime sense: `shared/lib/regexExec.ts` owns a single pooled `worker_thread`
that executes every scanner pattern and is `terminate()`d when a batch overruns its wall-clock
budget. That budget is the `SCANNER_REGEX_BUDGET_MS` environment variable (default 250 ms,
deployment-wide, clamped to 10 ms – 60 s) resolved once per scan call by `resolveRegexBudgetMs()`
and passed through `runRegexBatch`'s `opts.budgetMs`. It is a plain environment read, so it cannot
fail — a scan must never abort its caller. The budget is **per target**: each window
a blocking scanner passes gets the full budget against every pattern, so a long command is bounded
by `windows × budget`, not held to one budget for all of them. On an overrun the batch is bisected
against a fresh thread to attribute the hang to a specific pattern; the well-behaved patterns'
results are kept. An isolated overrun is then **confirmed** — the lone pattern is re-run by itself
on a fresh thread — and only a second overrun blames the pattern; a pattern that completes on the
re-run is treated as evaluated. Warm round trips cost ~0.1 ms.

Built-in `SHELL_COMMAND` patterns of the form `\bword\b … tail` bound the scan after the word to
the next occurrence of the same word set (`restOfSegment` in `scannerPatterns/index.ts`), so their
cost stays linear in a 20k window; `regexExec.test.ts` times the whole built-in set against
adversarial windows. A plain `[^;&|]*` there is quadratic — attempted at every occurrence of the
word, each attempt scanning to the end of the segment — and 20k of `curl curl curl …` costs more
than the entire budget for one pattern.

- **Blocking scanners fail closed.** `scanShellCommand` and `checkSensitiveFilePath` return a block
  message when the scan cannot complete — they cannot say the input is clean, so they do not.
- **Advisory scanners degrade.** `scanSkillContent` returns `incomplete: true` alongside whatever
  it did find; `scanDiffForCodeIssues` logs and returns partial findings. No scanner throws — per
  the observability rules a scan must never abort the calling activity.
- **Blocking scanners never truncate.** Truncation in a blocking scanner is a bypass (20k of
  leading `# ` comment pushes a real command past a cap). The file-path scanner uses
  `chunkScanText`, which covers the whole input in overlapping windows. The shell scanner uses
  `shellScanTargets` instead: fixed windows miss any match longer than their overlap, and the
  built-in shell rules run unbounded from the command word to the flag — so its windows start on
  `;`/`&`/`|` boundaries, hold whole segments, and are also taken over the whitespace-collapsed,
  continuation-joined spelling of the command. `capScanText` (20 k) remains, restricted to the
  advisory scanners where a missed match past the cap costs only a warning.
- **Write time is empirical, not structural.** `POST`/`PUT /admin/scanner-patterns` runs the
  candidate through `probeRegexBacktracking`, which executes it under the same budget against
  repetition-heavy input built from its own alphabet, and rejects with `REDOS_RISK` if it overruns.
  This is sound but incomplete — it misses polynomial blow-ups and blow-ups needing input it cannot
  synthesise (`\p{Script=Greek}`) — and it is an early error for the admin, not the containment.
  `checkRegexSafety`, which bundle install and the SDK share, is pure and synchronous: compile,
  flags, and length only, with **no** claim about execution cost.

Limitations of this arrangement, stated so nothing above reads as more than it is:

- A pattern that overruns twice in isolation is **quarantined per process for
  `REGEX_QUARANTINE_TTL_MS`** (10 min) and skipped by scans inside that window. The executor
  reports the skipped keys in `quarantinedPatternKeys` and does not mark those scans `incomplete`,
  so the caller decides: `scanShellCommand` and `checkSensitiveFilePath` block on a non-empty
  list (a rule they never ran cannot clear the input), while the advisory scanners proceed without
  the rule and the memory write gate (INJECTION rules only) refuses the write instead. For a blocking scanner the quarantine therefore turns "two burned budgets per scan" into
  an immediate block, and an admin must fix or disable the row at `/admin/scanner` to restore
  agent `bash` access; it does not silently drop the rule. It is logged loudly on every skip; the
  quarantine is per-process, so gateway and worker quarantine independently and both forget on
  restart. When the TTL lapses the pattern runs again, and a still-bad one costs another two
  budgets before it is re-quarantined.
- The scan during which a pattern overran fails closed, so an agent can see one spurious block
  before the quarantine takes effect.
- N distinct pathological patterns cost N × two budgets per target before they are all
  quarantined. The budget bounds a hang; it does not make scanning free.

**Security events:** a scanner that refuses (or warns on) an implementer tool call tags that call's
`AgentTrace.error` with one of the `SECURITY_TRACE_ERRORS` strings in
`packages/shared/src/lib/securityTraceTags.ts` (imported through
`@auto-swe/shared/lib/scannerCache`) — `'blocked by content security check'`,
`'content security warning'`, `'blocked by sensitive file scanner'`,
`'blocked by shell command scanner'`, `'blocked by repository instruction guard'` (a write refused to
the repository's root `AGENTS.md`/`CLAUDE.md` — a path rule, not a scanner) and `'blocked by run
configuration guard'` (a write refused to configuration a harness loads for itself: its harness
directory, or the `CLAUDE.md`/`.claude`/`.mcp.json` it reads) — the one definition the worker writes
and the gateway and trajectory scorer read. Advisory events write named `activity_event` rows (`'code_security.scan'`, `'llm.suspicious_output'`). The
`GET /api/v1/platform/security-events` endpoint derives each `SecurityEventType` with DB-level
predicates so pagination stays correct.

### Multi-Model Support

Model selection and provider credentials are fully DB-driven — there are **no model or credential
env vars**, and the worker refuses to start until every required row exists.

**Spec format** is `<provider>/<model-id>`. Built-in providers: `anthropic`, `openai`, `google`.
Any other provider name routes through `@ai-sdk/openai-compatible` and requires an `apiBase` on the
credential row — this covers OpenRouter, Ollama, vLLM, Groq, Cerebras, and similar.

**Credentials** are AES-256-GCM encrypted in `provider_credentials.api_key_ciphertext`.
`CONFIG_ENCRYPTION_KEY` (base64, 32 bytes) is required to start the gateway or worker — both call
`assertEncryptionKeyConfigured()` first thing and exit on a missing or wrong-length key. Rotation
is a two-key dance (`CONFIG_ENCRYPTION_KEY_VERSION` + `CONFIG_ENCRYPTION_KEY_PREVIOUS`, then
`yarn keys:rotate`); see [`docs/model-configuration.md`](./docs/model-configuration.md).

**Mid-run config changes:** activities re-resolve their model on every call, so an edit lands on the
next LLM call inside an already-running workflow rather than waiting for a fresh run.

Seeded model defaults (applied to the GLOBAL Agents by `syncBuiltins`):

| Agent | Default |
| ----- | ------- |
| `implementer`, `reviewer`, `commitToMemory`, `channelAssistant`, `workflowAuthor` | `anthropic/claude-opus-5-5` |
| `planner`, `securityReview`, `validateContext`, `workflowExplainer` | `anthropic/claude-sonnet-5-5` |
| `evalJudge`, `assistantTitler`, `prTitler`, `runPlanRouter` | `anthropic/claude-haiku-4-5-20251001` |
| (embedding) | `openai/text-embedding-3-large` |

When a default changes, `syncAgents` moves a GLOBAL built-in Agent forward **only** if its latest
version still carries the previous default (`PREVIOUS_DEFAULT_MODEL_SPECS`), and it does so by
cutting a new version — never by editing the old one, which a run may have pinned via
`WorkflowRun.agentVersions`. Any admin-chosen value is left alone. Add the outgoing default to that
map whenever you change a `modelSpec` in `SWE_AGENTS`.

Current model IDs — override defaults from the dashboard; pricing for these lives in `BUILTIN_MODELS`:

| Provider  | Reasoning / heavy            | Balanced                    | Fast / cheap                            |
| --------- | ---------------------------- | --------------------------- | --------------------------------------- |
| Anthropic | `claude-fable-5-1` / `claude-opus-5-5` | `claude-sonnet-5-5` | `claude-haiku-4-5-20251001`             |
| OpenAI    | `gpt-6-astra`                | `gpt-6.1-sol`               | `gpt-6-luna`                            |
| Google    | `gemini-3.1-pro-preview`     | `gemini-3.8-flash`          | `gemini-3.5-flash-lite`                 |

`claude-fable-5-1` sits above the Opus tier and is selectable, not a seeded default.

> **Deprecation:** `claude-sonnet-4-20250514` retired on **2026-06-15**. Any custom override still
> pinned to that ID must migrate to `claude-sonnet-5-5`.

Bootstrap for a fresh deployment is in [`docs/model-configuration.md`](./docs/model-configuration.md)
and §8 below.

### Cost Tracking

`packages/worker/src/lib/costTracking.ts` prices each call (USD per MTok) from the **model
catalog** (`model_catalog_entries`), falling back to `BUILTIN_MODELS` in
`packages/shared/src/lib/builtinModels.ts`; the span's `llm.cost_price_source` says which. Unknown
models fall back to zero cost and emit `llm.cost_pricing_known=false` — usage is still recorded, so
runs are never lost to a missing price. The catalog is read once per config-cache window, and
pricing **never throws**: an unreadable catalog serves the last good read, else the built-in table,
and is not queried again for one window. Add a model to `BUILTIN_MODELS` as agents are routed to it
— `builtinModels.test.ts` fails the build when a seeded agent default, either side of a
`PREVIOUS_DEFAULT_MODEL_SPECS` pair, or the seeded embedding default has none.

`MODEL_PRICE_*` environment overrides are **not read**; the worker names any it finds at startup.
Admins set prices through `/api/v1/platform/model-catalog` (`routes/modelCatalog.ts`); saving an
agent version or the embedding config with an unpriced, deprecated, retired or wrong-kind model
returns `catalogWarnings` — advisory, never a refusal.
Pricing logs go through `logWarn`/`logError` (`lib/activityLog.ts`), never `log` directly:
embedding usage is priced outside an activity too, where `log` throws.

Pricing keys off the resolved `provider/model` spec only — it is decoupled from agent identity,
which is retained purely for attribution and telemetry.

### Embeddings

`packages/worker/src/lib/embeddings.ts` resolves its spec, API key, and (for OpenAI-compatible
providers) `apiBase` from the DB-backed `EmbeddingConfig` singleton. Built-in: `openai`; any other
provider name is treated as an OpenAI-compatible endpoint and requires an `apiBase`.

Output **must** be 1536-dimensional — `memory_items.embedding` is fixed at `vector(1536)` and the
helper throws if the model returns a different shape.

### Agent Observability (AgentTracer)

Every LLM-calling activity must use `AgentTracer` to record tool calls, LLM responses, and activity
events. These persist as `AgentTrace` rows and power the `/runs/[id]` viewer.

```typescript
const tracer = new AgentTracer();
try {
  tracer.addToolCall({ toolName, inputJson, outputJson, durationMs, error? });
  tracer.addLlmResponse({ agent, role, inputJson: { systemPrompt, userMessage }, outputJson, durationMs });
  // `agent` is `{ id, version }` of the resolved Agent row (from getBoundModel / AgentSpec / the
  // turn runner), or null where no Agent row ran — it is required so each site decides.
  tracer.addActivityEvent({ name, outputJson, durationMs?, error? });
  return result;
} finally {
  // Always runs — even if the LLM call throws:
  await persistActivityTrace(tracer, 'implementer');
}
```

`persistActivityTrace` (from `lib/activityContext.ts`) auto-resolves `runId` and `attempt` from
Temporal context. **Always call it in a `finally` block.** Calling it only on the success path
silently drops every trace record when the activity fails — exactly when you need them.

### Temporal Workflow Constraints

- Workflow files run in a **V8 isolate**, not Node.js
- Only `import type` is allowed for external packages
- All runtime imports must come from `@temporalio/workflow`
- Activities are the boundary between deterministic replay and the non-deterministic outside world (LLM calls, Docker, GitHub API, DB)

### Docker-in-Docker Workspace

- The worker reaches the Docker daemon through `docker-socket-proxy` (`DOCKER_HOST=tcp://docker-socket-proxy:2375`), not a mounted socket; the proxy alone mounts `/var/run/docker.sock`. The proxy is haproxy with a path allowlist in `infra/docker-socket-proxy/haproxy.cfg`, shared by both compose files and the CI proxy step; a new Docker CLI/API operation in worker code needs its API path allowed there, or it fails with a 403 only when it runs through the proxy
- Containers are created with `docker run`, commands executed with `docker exec`
- **Always** clean up containers in a `finally` block — a leaked labelled container lingers until the age-bounded orphan sweep (`WORKSPACE_REAPER_*`) removes it, and helpers and volumes are never swept (see `docs/architecture.md`, Orphaned workspaces)
- Shell escaping: `shellQuote()` in `activities/workspace.ts` wraps every `docker exec … sh -c` and every clone/checkout argument. It is the injection boundary for agent-generated commands — treat any change to it, or any caller that bypasses it, as security-critical.

### Yarn 4 Docker Builds

- Dockerfiles use a **3-stage build** (builder → prod-deps → runtime)
- `yarn workspaces focus <pkg> --production` strips devDependencies in the prod-deps stage
- Dependencies are hoisted to root `node_modules/`; per-workspace `node_modules/` may be empty

Every way this build breaks fails *after* the image is built, not during it — a missing transitive
dependency, a generated client at the wrong path, a layer that stores `node_modules` twice. Read
[`prisma-docker-migrations`](./.claude/skills/prisma-docker-migrations/SKILL.md) before editing any
Dockerfile; it has the specific rules and what has already been tried and does not work.

---

## 7. Forbidden Actions

- Do **NOT** use Express.js — the project uses **Fastify 5.x**
- Do **NOT** use K8s APIs — workspaces use Docker-in-Docker for isolation
- Do **NOT** merge PRs on target repositories — by default humans merge, and nothing the platform runs calls an immediate-merge API. The one sanctioned path is opt-in `auto` mode of pull-request evaluation (per repository, admin-set, off by default): it only asks GitHub to auto-merge later through `enablePullRequestAutoMerge`, and `yarn invariants:check` fails any other merge call. With the approver App configured and a repository's bot-approval switch on, a `LOW` change within strict size and path limits can merge with no human approval; that is off by default and sits behind four ADMIN-controlled switches (`prEvaluation.autoMergeAllowed`, `prEvaluation.botApprovalAllowed`, the repository's `auto` mode and its bot-approval flag, beneath the `prEvaluation.enabled` kill switch). See [`docs/pr-evaluation.md`](./docs/pr-evaluation.md)
- Do **NOT** store secrets in code or commit `.env` files
- Do **NOT** modify the Temporal server or its configuration. The one sanctioned difference is
  `infra/dynamicconfig/production-sql.yaml`, which `docker-compose.prod.yml` mounts instead of
  `development-sql.yaml`: the same file minus the development-only search-attribute cache setting.
  Keep the two identical otherwise
- Do **NOT** use raw SQL except for pgvector operations — use the Prisma client for everything else.
  The one other exception is a lock Prisma cannot express — `SELECT … FOR UPDATE` on a row or
  `pg_advisory_xact_lock` inside a transaction — and each such call is marked with a
  `// CLAUDE.md §7 exception:` comment so a grep finds every one
- Do **NOT** add dependencies without checking whether an existing one covers the need
- Do **NOT** write status prose, PR numbers, or phase labels into a living doc (§5)

---

## 8. Local Development Quickstart

`ANTHROPIC_API_KEY=… OPENAI_API_KEY=… yarn quickstart` (`scripts/quickstart.mjs`; `--check` previews)
does steps 1–3 below, stores the model credentials and the embedding config the worker's boot gate
needs, and starts the gateway, web and worker; see [`docs/quickstart.md`](./docs/quickstart.md). The manual
steps:

```bash
# 1. Install
npm install -g corepack && corepack enable && yarn install

# 2. Start infrastructure (postgres + postgres-temporal + temporal + garage)
yarn env:setup init     # Creates .env from .env.example and generates the required secrets
                        # (CONFIG_ENCRYPTION_KEY, BETTER_AUTH_SECRET, JWT_SECRET,
                        # SEED_ADMIN_PASSWORD, GARAGE_RPC_SECRET). After pulling a change to
                        # .env.example run `yarn env:setup sync` (keeps your values, backs up
                        # first); `yarn env:setup check` validates. Optionally add GITHUB_TOKEN /
                        # GITHUB_WEBHOOK_SECRET as bootstrap fallbacks
yarn docker:infra:up

# 3. Database setup — db:deploy, never db:migrate, on a fresh database: `migrate dev`
#    reads the hand-written HNSW/CHECK DDL as drift (see the prisma-pgvector-hnsw skill)
yarn db:deploy && yarn db:generate && yarn db:seed
#  ↳ seeds the admin user, default team, sample connection, default workflow template,
#    built-in skills + scanner patterns, and the GLOBAL Agent rows. The seed refuses to
#    run without SEED_ADMIN_PASSWORD and BETTER_AUTH_SECRET: its better-auth step runs
#    without NODE_ENV, which the gateway treats as production.

# 4. Start gateway + web first (the worker needs GitHub config in the DB before it starts)
yarn dev:gateway         # Terminal 1 — http://localhost:8080
yarn dev:web             # Terminal 2 — http://localhost:3000

# 5. Configure integrations in the admin UI
#    Sign in at http://localhost:3000 with admin@auto-swe.local + SEED_ADMIN_PASSWORD
#    → /models → Credentials → add a provider credential
#    → /admin/integrations → GitHub → enter the PAT + webhook secret → Save
#      (or skip if GITHUB_TOKEN is set in .env — the env fallback still works)

# 6. Start the worker
DOCKER_BROKER_REQUIRED=false yarn dev:worker   # Terminal 3 — no Docker broker runs locally

# 7. Drive it from the dashboard, or headlessly with a PAT from Settings → API tokens:
TOKEN=<paste-PAT>
curl -X POST http://localhost:8080/api/v1/work-requests \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"externalTicketId":"JIRA-1","description":"Add GET /health endpoint","repoIds":["<connection-uuid>"]}'
```

Monitor at `http://localhost:3000` (dashboard), `/runs` (history), and `http://localhost:8233`
(Temporal UI). To start over locally,
`yarn workspace @auto-swe/shared exec prisma migrate reset` is the cleanest path — a generated
`20260618000000_init` baseline plus one hand-written migration (`20260618000001_custom_constraints_and_indexes`) for DDL the
Prisma DSL cannot express (CHECK constraints, partial unique indexes, the pgvector HNSW index,
array `NOT NULL`). The `0_`/`1_` prefixes are what keeps the pair ahead of every content migration
in `migrate deploy`'s lexicographic order — see the `prisma-pgvector-hnsw` skill before renaming
them.

Full production runbook: [`docs/deployment.md`](./docs/deployment.md).

---

## 9. Reference: Key Design Decisions

| Decision                     | Choice                                                    | Rationale                                                         |
| ---------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------- |
| HTTP framework               | Fastify 5.x over Express                                  | ~3x throughput, built-in schema validation, plugin architecture   |
| Auth                         | better-auth sessions (browser) + PATs (CLI/CI); short-lived JWTs via the session-token bridge | One identity store; PATs survive restarts |
| DinD over K8s                | `docker run` / `exec`                                     | No cluster needed; same isolation model, zero infra beyond Docker |
| PAT or GitHub App            | PAT for simplicity; GitHub App for production             | GitHub App gives short-lived tokens, per-installation scope, and a full audit trail |
| pgvector for memory          | Vector embeddings on `MemoryItem`                         | Semantic similarity search for agent context enrichment           |
| Yarn 4 `node-modules` linker | Not PnP                                                   | Maximum tool compatibility with Prisma, Temporal, Docker          |
| Agent identity as a string   | No enum; agents are data                                  | New agents ship as seed content, not code changes                 |
| Human-governed merges        | By default nothing merges a PR; the opt-in paths are `auto` mode's native auto-merge and, with the approver App and a repository's bot-approval switch on, a `LOW` change within strict limits merging with no human approval | A human merges unless an admin opted a repository in (four ADMIN switches, off by default) and GitHub's own rules hold |
