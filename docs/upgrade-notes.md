# Upgrade notes

## Restricted egress default

**Affected:** deployments relying on the implicit `open` egress policy, custom worker environments
without an egress proxy, and repositories calling hosts outside the dependency baseline/team list.

**Fixing commit:** `48423c5fdcabd5d2c08bfe80ea24365fa42b27a6`.

`workspace.egressPolicy` defaults to `restricted`. Compose and Helm enable the proxy on port 8792;
custom deployments must configure `EGRESS_PROXY_PORT` and a container-reachable `EGRESS_PROXY_URL`
(required on Kubernetes). Otherwise GLOBAL restricted refuses worker startup. Review
`workspace.egressBaselineAllowlist` at GLOBAL or ORGANIZATION scope and add application-specific
hosts to each team's allowlist. Both use hostname or wildcard-hostname entries.

Clients must use the HTTP(S) proxy. Unlisted hosts are refused; direct public sockets outside the
platform/git exceptions are blocked even for allowlisted hostnames. Dependency redirects and CDN hosts not
on the tight baseline may need explicit entries. Team and baseline allowlists remain live rather
than frozen per run; template-code sign-off snapshots include both but do not pin execution.

To retain the earlier behavior, set **GLOBAL `workspace.egressPolicy` to `open`** in platform
configuration before restarting workers. An empty team list then remains unrestricted, with the
baseline ignored. Existing explicit scoped policies and run-pinned policy values still apply.

Notes for operators of a deployment that ran earlier code. Each entry describes an operator action
required by an upgrade, including credential exposure and database migrations. An entry is
keyed by the condition that makes your deployment affected and by the commit that fixed it, not by
a version number: the packages are unversioned, so a commit is the only identifier a deployment
can compare against.

Read an entry when its **Affected** line matches your deployment. An entry that does not match
needs nothing from you.

> **Act first, read second.** Kubernetes, or Docker with command-line or event capture, and a
> worker built before `3200071c`: rotate PATs, per-host PATs and user tokens now (UN-1 steps 1
> and 2), and any provider `apiBase` token that has a path or query (UN-3), then read the
> entries. A Docker worker with no model proxy hands the provider API key to code the agent runs
> at every commit (UN-5).
>
> **Standing exposure, whatever your build:** host- or node-level process auditing records the git
> credential from git's own argument list inside each workspace on every authenticated call
> ([details](#standing-exposure-the-credential-in-a-workspaces-git-argument-list)). Upgrading does not end it.

---

## 1. Is your worker running a fix?

SHAs below identify source changes; squashed histories require comparing source instead of commit
ancestry. The worker image carries the commit it was built from:

```bash
# in the running worker container (or: docker inspect <image> --format '{{.Config.Env}}')
printenv COMMIT_HASH
```

The shipped image workflow also ends each image tag with the short commit
(`<timestamp>-<commit>`). `COMMIT_HASH` reads `unknown` on an image built without that build
argument; for such an image, compare the source it was built from instead. With a clone of the
repository:

```bash
git merge-base --is-ancestor <fix-sha> <your-build-sha> && echo "contains the fix"
```

"Contains" means the build commit descends from the fix commit. An image built by a pull-request
run takes `COMMIT_HASH` from the pull request's merge ref, which is not a commit on `main`, so the
command above can fail for it; use an image built from a `main` commit, or compare the source it
was built from. For workspace credential entries, only the worker image matters: the gateway and
web images never run a workspace command. Database and scheduling entries also require the
gateway and migration rollout described in their Actions.

---

## Standing exposure: the credential in a workspace's git argument list

This is current behaviour on every build, including the fixed ones, not a defect with a fix commit.
Each authenticated git call runs inside the workspace, and the shell there expands
`$ASW_GIT_AUTH` into git's own argument list as `-c http.extraheader=AUTHORIZATION: basic <base64>`
(base64 of `x-access-token:<token>`). On a runc runtime a container process is a host process, so
anything that records process arguments on the Docker host or on a Kubernetes node (`auditd`
`EXECVE`, EDR agents, Falco `proc.cmdline`) records that header on every authenticated call, at
every commit, on both backends. A sandboxed runtime (gVisor, Kata Containers, the VM behind Docker
Desktop) may keep those processes out of the host's view; verify that in your environment before
relying on it. The fixes moved the value off the `docker` and `kubectl` command lines; they did not
remove it from git's. [`architecture.md`](./architecture.md) lists the in-container visibility and
the shell-step helper's host `ps` visibility under its Limitations; it does not list host- or
node-level capture, which this section is the record of.

- The header in a workspace `git` process is by design and does not show a vulnerable build. A
  clear-text `x-access-token:` URL in one is not by design: see
  [Recognising a hit](#recognising-a-hit).
- Exclude workspace and container processes from that capture, or treat those logs as
  credential-bearing: restrict who reads them and apply your retention policy to them.
- A GitHub App installation token is good for one hour; a PAT is good until revoked. Prefer the
  App where you can. This repository implements no other mitigation for this path.

---

## 2. Quick reference

| Secret | Where it was exposed | How long the secret is good | Action |
|---|---|---|---|
| GitHub PAT (instance, or a per-host PAT for a GitHub Enterprise host) | Kubernetes API-server audit logs, `kubectl` and `docker` process arguments, Docker exec events, and for a while a lingering git process environment, and for a while the clone's `origin` URL (entries 1, 4, 6 and 7). On every build, git's own argument list inside the workspace ([standing exposure](#standing-exposure-the-credential-in-a-workspaces-git-argument-list)) | Until you revoke it or its own expiry on GitHub | Rotate |
| GitHub App installation token | The same places | One hour (GitHub sets it; the worker reads `expires_at` from GitHub's answer and caches the token until a minute before it) | Nothing to rotate. The token carries the installation's full permissions and audit logs often reach a SIEM within seconds: if anyone outside your trust boundary could read the logs in near real time, review the installation's activity in GitHub's audit log for the exposure window. The App id and private key were never exposed |
| A user's own GitHub token (`user-github-credentials.md`) | The same places, on runs that user launched | Until the user revokes it or its own expiry on GitHub | The user rotates it |
| Registry-proxy token | Kubernetes Pod objects, etcd and `kubectl get pod`; `docker run` arguments and `docker inspect` (entries 2 and 4) | One workspace's life, then revoked; every token is also lost when the worker restarts | Usually none; clean up leftovers (entry 2) |
| Provider `apiBase` that carries a credential in its path or query | `kubectl exec` arguments and environment pairs; `docker exec` arguments (entry 3) | Until the gateway or provider rotates it | Rotate that gateway token |
| Provider API key | Never in an argument list or environment pair. Inside the workspace, as `ANTHROPIC_API_KEY`, for Claude Code agents with no model proxy: on Docker at every commit, on Kubernetes before `7cccdd43` (entry 5) | Until you rotate it | Configure the model proxy; rotate if the workspace ran code you do not trust |

### Recognising a hit

A command line reaches your logs encoded, so a plain-text search for the readable form never
matches. The Kubernetes API server records the exec command as repeated `command=` query
parameters, encoded like Go's `url.Values.Encode`: space is `+`, `=` is `%3D`, `:` is `%3A`,
`'` is `%27`, `"` is `%22`, `/` is `%2F`, `@` is `%40`, `$` is `%24`, `{` is `%7B`. Any one of these
in a `kubectl exec` request, or in a `docker` or `kubectl` process, confirms a token was logged
by a build without the fix. Inside a workspace, the two forms differ. The header
(`AUTHORIZATION: basic`, base64 prefix `eC1hY2Nlc3MtdG9rZW46`) in a `git` process is by design on
every build ([standing exposure](#standing-exposure-the-credential-in-a-workspaces-git-argument-list)).
A clear-text `x-access-token:` URL in a `git` process's arguments is not: current code clones only
the credential-free URL, so it marks a build older than the fix (the main clone before `3397bff3`,
dependency checkouts before `8e372963`, a shell step's clone before `3200071c`):

| Search for | Meaning |
|---|---|
| `AUTHORIZATION%3A+basic+` (decoded: `AUTHORIZATION: basic `) | The git header with a value after it |
| `eC1hY2Nlc3MtdG9rZW46` | Base64 of `x-access-token:`, the start of every header value (check: `node -e "console.log(Buffer.from('x-access-token:').toString('base64'))"`) |
| `x-access-token%3A` (decoded: `x-access-token:`) | A clone URL with the token in clear text, `https%3A%2F%2Fx-access-token%3A<token>%40<host>` |

To read a hit, URL-decode it (`+` is a space), then base64-decode what follows `basic `. Do not
search for the bare word `extraheader`: the fixed commands carry it too. A fixed command names
`ASW_GIT_AUTH` and has no `basic <base64>` after it. From `d9365e26` the request carries
`%22http.extraheader%3D%24ASW_GIT_AUTH%22`; from `8e372963` it carries
`%22http.extraheader%3D%24%7BASW_GIT_AUTH%3A%3Fgit+credential+not+delivered%7D%22`.

Host process records are not URL-encoded but have their own traps. In `ps`, use
`grep -F 'AUTHORIZATION: basic'` or `grep -F 'x-access-token:'`. In `auditd`, an `EXECVE` argument
that holds a space or a double quote is hex-encoded, and the `sh -c` script always does, so `grep` of
`audit.log` finds nothing: read the records with `ausearch -i`, or search for the hex of the
string. Verify the method on your own system against a known string before you rely on a
negative result.

---

## 3. Entries

### UN-1. GitHub credential in Kubernetes exec command lines

**Affected.** All of these:

- `WORKSPACE_BACKEND=kubernetes`.
- A worker image built from a commit that does not contain `8e372963`. `d9365e26` fixes the
  target-repository clone, base fetch, `gitAuthed` fetch and push. It does not fix dependency
  checkouts (`cloneDependencyRepos`, used when a repository has dependency edges), which still
  logged the clear-text token URL until `8e372963`. A build that contains `d9365e26` but not `8e372963` is partly fixed.

The Kubernetes backend first exists at `68b1dd23`, so no earlier build can be affected.

**What was exposed and where.** `kubectl exec` sends the command to the API server as repeated
`?command=` query parameters on the `pods/exec` request. The request URI is recorded in
API-server audit logs even at the `Metadata` level, and by anything between the worker and the API
server that logs request URLs. Three kinds of value were in the command:

- The git header, `-c http.extraheader=AUTHORIZATION: basic <base64>`, inside the `sh -c` script
  text. The base64 decodes to `x-access-token:<token>`. It is encoding, not protection.
- For dependency checkouts, the clone URL `https://x-access-token:<token>@host/...`, with the token
  in clear text, in the `git clone` command.
- The same two values in the argument list of the `kubectl` client process on the worker host or
  pod, for as long as each command ran.

The credential is whichever one the run used to reach GitHub, in this order: the token of the user
who launched the run, if per-user credentials are enabled and that user saved one for the
repository; otherwise the platform credential of the repository's host (the instance's PAT or App
installation, or the PAT or App you recorded for that GitHub Enterprise host under
`GitHubHostCredential`). See [`user-github-credentials.md`](./user-github-credentials.md).

**What was not exposed.** The GitHub App id and private key, and the signed JWT used to mint an
installation token, which are handled in the worker process and never sent into a workspace. Your
provider API keys (they travel as `secretEnv`, in a stdin preamble).

**Exposure window and lifetime.** From the first run on the Kubernetes backend until your worker
contained the fix. The audit entry lives as long as your retention (often a year or more), so the
exposure lasts as long as the credential does:

| Credential | Still valid? |
|---|---|
| App installation token | No, after one hour. It matters only to someone who read the log inside that hour. An installation token carries the installation's full permissions on every repository it covers |
| Instance PAT, per-host PAT | Yes, until revoked |
| User's own token | Yes, until revoked |

**Actions.**

1. Rotate every PAT that could have been used since the first Kubernetes run: create the new token
   on GitHub, save it at `/admin/integrations` under GitHub (for a GitHub Enterprise host, under
   Per-host credentials), then revoke the old one on GitHub. Revoking is the rotation; saving
   alone leaves the old token live.
2. If you enabled per-user credentials, tell every user who launched runs against a Kubernetes
   worker to save a new token for each repository on the Connections page and revoke the old one.
3. Find the runs, to learn the window and who could have read it. Search your API-server audit
   logs, and any sink that receives them, for exec requests (`objectRef.subresource` is `exec`)
   whose `requestURI` matches a search in [Recognising a hit](#recognising-a-hit). Do not paste
   hits into tickets or chat.
4. Purge or redact the matching audit entries per your retention policy (see
   [If you cannot tell](#4-if-you-cannot-tell)). Check the places that copy those logs: SIEM,
   object storage, backups.
5. Check any load balancer, managed control-plane log or API gateway in front of your API server
   for request-URL logging. This note cannot tell you what your infrastructure records.

**Verify the fix is running.** The worker contains `8e372963`. For a running cluster: run a
workspace, then look at its `kubectl exec` requests in the audit log. The clone and fetch
commands contain `ASW_GIT_AUTH` with no `basic <base64>` after it, and none of the searches in
[Recognising a hit](#recognising-a-hit) matches a `kubectl exec` request from a new run. A node-level
process record of the header in git inside the pod is the standing exposure, not a failure of this check. A search that finds
nothing proves the fix only if the same search finds a known string in your log pipeline.

---

### UN-2. Registry-proxy token in Kubernetes Pod objects

**Affected.** All of these:

- `WORKSPACE_BACKEND=kubernetes`.
- The registry proxy is configured (`REGISTRY_PROXY_PORT` set; see
  [`package-registries.md`](./package-registries.md)), so workspaces receive a token.
- A worker image built from a commit that does not contain `c4d1a285`.

**What was exposed and where.** The per-workspace proxy token, as `COREPACK_NPM_TOKEN` and
`YARN_NPM_AUTH_TOKEN` in the `env` of the workspace Pod. It was readable by anyone with `get pods`
in the workspace namespace (`kubectl get pod -o yaml`), stored in etcd and in etcd snapshots, and
present in the body of the `pods create` request wherever your audit policy records request bodies
(not at `Metadata` level). The npmrc that also carries the token is written through stdin and was
not on any command line.

**What was not exposed.** The upstream registry credentials: a workspace holds only the proxy's
token, never an upstream token. Any GitHub credential (that is UN-1).

**Exposure window and lifetime.** The token is 32 random bytes minted per workspace. The worker
keeps a digest of it in memory only and revokes it when the workspace is released; a worker
restart drops all of them. It works only at the worker's registry proxy and, in lockfile mode,
only for the package versions committed on the base ref. A token read from a finished run is
dead. A token of a run still in progress when you read it is live until that run ends.

**Actions.**

1. Upgrade the worker to a build containing `c4d1a285`, and apply the matching RBAC from
   `infra/kubernetes/workspace-namespace.yaml` before it starts: the worker now needs `create` and
   `delete` on `secrets` and `list` and `watch` on `pods`, or workspace creation fails its
   preflight.
2. No rotation is needed for completed runs. Delete leftover workspace Pods from older runs (the
   worker does not reap finished Pod objects), and expire etcd snapshots that predate the fix if
   your policy treats even dead tokens as sensitive. After the fix the token is still held in a
   Kubernetes Secret while the workspace lives, so it sits in etcd and in the `secrets create`
   request body wherever your audit policy records bodies (not at `Metadata` level), and in
   snapshots taken meanwhile; it is dead once the workspace is released, and the same advice
   applies to those snapshots.
3. Restart the worker once after the upgrade: that revokes any registration still alive from an
   old process.
4. If the registry proxy's address is reachable from outside the cluster or from other tenants,
   treat a token read during a live run as usable until that run ends. Whether it is reachable is a
   property of your network: verify in your environment.

**Verify the fix is running.** The worker contains `c4d1a285`. Create a workspace and run
`kubectl get pod <workspace> -o yaml`: the two token variables appear as `valueFrom.secretKeyRef`,
not as `value`, and a Secret named `<pod>-env` exists, owned by the Pod.

---

### UN-3. Claude Code provider base URL in exec arguments and environment

**Affected.** All of these:

- A provider credential whose `apiBase` has a path, query or fragment that carries a secret (some
  LLM gateways put a token in the path). A bare origin carries none.
- Claude Code turns that ran without the worker's model proxy, so the harness talked to your
  `apiBase` directly. With the proxy (`HARNESS_MODEL_PROXY_PORT` set), the harness receives the
  proxy's per-turn URL and token, and `apiBase` never reaches the workspace.
- A worker image built from a commit that does not contain `3200071c`.

On Docker the proxy is optional. On Kubernetes a worker built from `7cccdd43` or later refuses to
start without it, whatever its configuration, so the Kubernetes case is a worker older than that
commit.

**What was exposed and where.** The `apiBase` value was passed as an `ANTHROPIC_BASE_URL=...`
environment pair on the exec command, and as inline JSON in the harness's `--settings` argument.
Under Kubernetes both are part of the `?command=` query of the exec request and land in the audit
log (see UN-1). Under Docker both are `docker exec` arguments, visible in `ps` on the worker host.

**What was not exposed.** The provider API key itself: it travels as `secretEnv` (a stdin preamble
under Kubernetes, `-e NAME` without a value under Docker). A gateway that authenticates by API key
only, with an origin-only `apiBase`, exposed nothing.

**Exposure window and lifetime.** The harness first passed `apiBase` as `ANTHROPIC_BASE_URL` at
`2bcc49fd` (2026-10-03), so no earlier build is affected. The window runs from the first Claude
Code turn without the model proxy until your worker contained `3200071c`. A path token is valid
until its issuer rotates it.

**Actions.**

1. List your provider credentials at `/models` under Credentials, and open each one that is used
   by a Claude Code agent. Note every `apiBase` that has anything after the host.
2. For each, rotate that token at the gateway or provider, and save the new `apiBase`.
3. On Kubernetes, search the audit logs as in UN-1 for the token text of the old `apiBase`, in
   its URL-encoded form (see [Recognising a hit](#recognising-a-hit)): search the host and the
   start of the path with `:`, `/` and `@` written as `%3A`, `%2F` and `%40`.
4. On Docker, treat it like UN-4.

The gateway refuses an `apiBase` that carries a username or password (`credentialInputProblem`);
since `1d7b03b7` (2026-10-03). It checks the URL's userinfo only (and the API key for whitespace and
control characters). It does not look at the path or query, which is why they needed this fix, and it
does not re-check a credential saved before it existed. A stored credential with userinfo in its `apiBase` was a credential in a
URL: rotate it.

**Verify the fix is running.** The worker contains `3200071c`. A turn with a path-bearing
`apiBase` then shows no `ANTHROPIC_BASE_URL=` pair and no inline `--settings` JSON on its exec
command, and the pinned settings layer is a file under the harness home.

`3200071c` also adds a run-time guard against credential-named environment pairs, which needs no
operator action; the current rule and what it misses are in the Source invariants table of
`AGENTS.md`.

---

### UN-4. Credentials in process arguments on the Docker backend

**Affected.** All of these:

- `WORKSPACE_BACKEND=docker` (the default).
- A worker image built from a commit that does not contain the fix for the value in question (the
  list below).
- A host where something other than the worker can read process arguments or exec events: other
  local users, command-line auditing (`auditd` `execve` records, EDR agents, process accounting),
  a runtime monitor that records container processes, or anything that subscribes to the Docker
  event stream (see below).

Do not treat a host as unaffected until you have checked every consumer on it. Which consumers you
run is not something this repository can show: verify in your environment.

**What was exposed and where.** The Docker CLI runs on the worker host with the command in its
argument list, so the value is in `ps` for as long as that command runs, and in anything that
records it:

| Value | First in a Docker command line | In the argument list until | Commands |
|---|---|---|---|
| Clone URL with the token in clear text | Main workspace clone: `5cdb253d` (2026-02-23), `docker exec … git clone '<url>'`. Shell-step clone: `89573d41` (2026-05-13), the same URL via `docker run`. Dependency checkouts: `8f1f4a82` (2026-08-21) | Main clone: `3397bff3` (2026-09-02), after which it carried the header until `d9365e26`. Dependency checkouts: `8e372963`. Shell-step clone: `3200071c` (its base fetch runs in the same script, using the `origin` the clone configured) | `docker exec`, `docker run` |
| Git header `AUTHORIZATION: basic <base64>` | `4763a611` (2026-07-21), as `-c http.extraheader='…'` on fetch and push; the main clone from `3397bff3` | `d9365e26` (workspace clone, fetch and push; the shell-step push) | `docker exec`, `docker run` |
| Registry-proxy token | `e0187a3f` (2026-10-20) emitted `-e YARN_NPM_AUTH_TOKEN=<token>`; `b248b650` (2026-10-20) added `-e COREPACK_NPM_TOKEN=<token>` | `c4d1a285` for the workspace container; `83dc2ff5` for the shell-step npmrc helper; `3200071c` for the shell-step sandbox | `docker run -e NAME=value` |
| Provider `apiBase` with a credential in its path | `2bcc49fd` (2026-10-03) | `3200071c` | `docker exec` |
| Container-step node inputs | `0e1d9b5b` (2026-06-18), `-e CONTAINER_STEP_INPUT=<json>`; a credential only if a workflow author routed one into a node input (below) | Not tied to a cited commit (below) | `docker run` |

The Kubernetes backend exists from `68b1dd23` (2026-10-21), so the Kubernetes entries cannot
affect an earlier build. A Docker worker built before the fix for a value is affected from that
value's first commit, not only recent builds. This repository cannot tell how long your own
deployment ran each build.

**Container-step inputs.** A build whose `containerStep.ts` passes `CONTAINER_STEP_INPUT` in
`secretEnv` keeps the node inputs out of `docker run` arguments; an older build put them there.
That change removes the value from the argv only: it is still in the container's configured
environment, so `docker inspect` shows it in `Config.Env` for as long as the container exists,
which matters most for a sidecar. The inputs are workflow data, so this exposes a credential only
if an author routed one into a node input. The top box's "built before `3200071c`" cutoff does not
cover this item: check the file in your build's source. Rotate any credential an input carried,
and search host command-line records for the input's text. Shell and container steps run on the
Docker backend only; the Kubernetes driver refuses them.

**What was not exposed.** Docker daemon API request bodies are not normally logged. The Docker
socket proxy shipped with this project (`infra/docker-socket-proxy/haproxy.cfg`) logs the HTTP
request line, not bodies. If you enabled daemon debug logging, an authorization plugin, or put a
body-logging proxy in front of the socket, check those logs too. The provider API key and the
platform's own secrets were never in an argument list.

**The Docker event stream and exec records.** The Docker daemon records the command of each
`docker exec` in its event stream (`docker events`, actions `exec_create` and `exec_start`, with
the command line in the action text), and `GET /exec/{id}/json` returns the process arguments
while the exec record exists. This is Docker behaviour this repository cannot test, so confirm it
on your version. Anything that subscribes to the stream and persists it (monitoring and security
agents, Falco, Portainer, cAdvisor, SIEM shippers) holds the same data as a command-line audit:
before `d9365e26` the header, and before `8e372963` and `3200071c` the clear-text token URL of the
commands those fixed. Treat that data like command-line audit data in the actions below.

**What still shows after the fixes.** The fixes name a variable in the Docker command
(`-e NAME`) and pass its value through the client's environment, which `ps` does not show. Three
things remain by design, listed in the Limitations of [`architecture.md`](./architecture.md):
`docker inspect` of a container shows the `Config.Env` it was created with, which includes the
registry-proxy token of a workspace; inside the container the git header is in the environment and
in git's argument list for the length of each call, which a host process audit also sees
([standing exposure](#standing-exposure-the-credential-in-a-workspaces-git-argument-list)); and a
shell step's clone helper shows the header to a host `ps` for the length of the clone.

**Exposure window and lifetime.** The seconds to minutes each command ran, per command. Lifetimes
are those in the quick reference.

**Actions.**

1. Upgrade the worker to a build containing `3200071c` (which contains the fixes in the table above, but
   not the container-step item).
2. Decide whether anyone or anything that could read process arguments on a worker host existed
   in the window, including a consumer of the Docker event stream. If so, rotate the PAT,
   per-host PATs and per-user tokens as in UN-1 steps 1 and 2. Process auditing of git inside the
   workspaces continues to record the header after the fix. An App installation token needs no
   rotation (see the quick reference for its caveat).
3. Search host command-line audit data and stored Docker events with the searches in
   [Recognising a hit](#recognising-a-hit) (`AUTHORIZATION: basic`, `eC1hY2Nlc3MtdG9rZW46`,
   `x-access-token:`; the URL-encoded spellings apply only where a log is URL-encoded); purge or
   redact per your retention policy.
4. If you ran shell steps with a registry, the shell-step sandbox token was also in `docker
   inspect` of that container while it existed. It is dead once the step ends.

**Verify the fix is running.** The worker contains `3200071c`. While a workspace command runs,
`ps -eo args | grep -F 'AUTHORIZATION: basic'` and `... | grep -F 'x-access-token:'` on the worker
host find no `docker` process that carries a value. A `git` process inside a workspace that carries the
header is the standing exposure; a `docker` process that carries a value, or a `git` process with a
clear-text token URL, is a failure. To check an event consumer, look for `ASW_GIT_AUTH` in the
stored exec event with no `basic <base64>` after it.

---

### UN-5. Provider API key inside the workspace

**Affected.** Claude Code agents (see [`agents.md`](./agents.md)) running with no model proxy
(`HARNESS_MODEL_PROXY_PORT` unset), on either backend:

- **Docker, at any commit.** The model proxy is optional on this backend and the key stays inside
  the workspace when it is off. This is current behaviour, not a fixed defect: no commit changes
  it. (The shipped compose files turn the proxy on; a deployment that does not use them may not.)
- **Kubernetes, with a worker built before `7cccdd43`.** From that commit the worker refuses to
  start without the proxy.

**What was exposed and where.** Without the proxy the harness gets the raw provider API key as
`ANTHROPIC_API_KEY` in its environment inside the workspace. On Kubernetes it reached the pod
through a stdin preamble, so it was not in any audit log or Pod object. Anything the agent ran in
that workspace could read it.

**Actions.** Configure the model proxy: set `HARNESS_MODEL_PROXY_PORT` and, on Kubernetes, a
`HARNESS_MODEL_PROXY_URL` that workspace pods resolve (a worker containing `7cccdd43` refuses to
start until both are set). See [`configuration.md`](./configuration.md),
[`deployment.md`](./deployment.md) and [`agents.md`](./agents.md). If the agents in those
workspaces ran code you do not trust (a target repository you do not control, a prompt-injected
run), rotate the provider key; configuring the proxy does not retire a key already read.

**Verify.** A Claude Code turn's harness receives the proxy's per-turn URL and token instead of
the provider key (`agents.md`).

---

### UN-6. GitHub credential kept alive by a background process

**Affected.** Both backends, with a worker image built from a commit that does not contain
`8e372963`. It matters when code you do not trust ran in the workspace after a credential-bearing
call.

**What was exposed and where.** The hardened configuration for the version-control client lacked
`gc.auto=0` and `maintenance.auto=false`, so a `fetch` or `commit` could spawn `maintenance run
--auto`, which detaches. The header is in that client's environment (`GIT_CONFIG_PARAMETERS`) for
the length of a call; the detached process kept it past the call, readable by anything the agent
ran afterwards through `/proc/<pid>/environ`. The commit that fixed it records the behaviour as
confirmed with `GIT_TRACE`. This repository cannot show whether it happened in your runs. The
credential is the one in UN-1: the platform credential or the token of the user who launched the
run.

**Actions.** If agents ran code you do not trust in a build before `8e372963`, rotate as in UN-1
steps 1 and 2. If not, nothing is needed beyond upgrading.

**Verify the fix is running.** The worker contains `8e372963`.

---

### UN-7. GitHub credential in the workspace's `.git/config`

**Affected.** `WORKSPACE_BACKEND=docker` (the Kubernetes backend exists only from `68b1dd23`),
with a worker image built from a commit that does not contain `4763a611` (the agent workspace) or
`6b4ee97e` (shell-step volumes). It matters when code you do not trust ran in such a workspace, or
when people outside your trust boundary can read stored traces or transcripts.

**What was exposed and where.** The clone left `https://x-access-token:<token>@host/...` as
`origin` in the workspace's `.git/config`, in clear text, for the workspace's whole life: from
`5cdb253d` (2026-02-23) until `4763a611` (2026-07-21) for the agent workspace, and from `89573d41`
(2026-05-13) until `6b4ee97e` (2026-08-21) for a shell step's volume. The agent, and any code it
ran, could read it. So could any command whose output printed the remote (`git remote -v`,
`git config --get remote.origin.url`, `cat .git/config`), and that output went into the model's
prompt and into the run's stored `AgentTrace` rows and agent transcripts
([`transcripts.md`](./transcripts.md)). Both stores mask a URL's userinfo at write time from
`9f59da0c` (2026-08-27); a row written before that commit has no such guarantee, the prompt was
never masked, and a mask is not a guarantee for any other spelling. Treat the stored traces and
transcripts of runs from an affected build as credential-bearing: restrict who reads them and
apply your retention policy to them. The credential is the one in UN-1.

**Actions.** If code you do not trust ran in a workspace from an affected build, or the traces and
transcripts are readable beyond your trust boundary, rotate as in UN-1 steps 1 and 2 (an App
installation token is dead after an hour). Purge or redact those traces and transcripts, and their
backups, per your retention policy.

**Verify the fix is running.** The worker contains `4763a611` and `6b4ee97e`. In a new workspace,
`git remote get-url origin` prints a URL with no `x-access-token:`.

### UN-8. Pull-request evaluation: migration and the steps that make it enforce

This entry is not a credential defect. It lists what an operator must do, on a deployment that ran
earlier code, for pull-request evaluation ([`pr-evaluation.md`](./pr-evaluation.md)) to take effect.

**Affected.** Every deployment whose gateway and worker images are built from a commit that contains
`7ddfd551`. A build before it has none of this.

**What changes.** A migration adds the table `pr_evaluations` and the column
`connections.pr_evaluation_mode`. The normal migrate step applies it (`prisma migrate deploy`, which the
gateway image runs before it starts); nothing is run by hand. The feature is **off**: nothing is evaluated and
no status is posted until an admin sets `prEvaluation.enabled`. No repository is in `auto` mode, and
`prEvaluation.autoMergeAllowed` is off.

**Actions.**

1. Apply the migration with the normal migrate step.
2. To use the feature, set `prEvaluation.enabled` at `/admin/platform-settings`, and make sure the
   GitHub App delivers `pull_request` and `pull_request_review` events.
3. To make approver counts bind, a repository admin marks the status context
   `auto-swe/pr-evaluation` (or the value of `prEvaluation.requiredStatusContext`) as a **required**
   check in branch protection or a ruleset. This binds only for a repository in `auto` mode;
   `advisory` always reports success.
4. For `auto` mode, additionally pin that required check to the platform's **GitHub App** (a personal
   access token cannot be pinned, so `auto` needs App credentials), and allow auto-merge on the
   repository. Until both are true `auto` is refused.

**Verify.** `auto-swe pr-policy status <repoId>` shows the mode and the last evaluation, and a
pull request the platform opened shows the status `auto-swe/pr-evaluation` on its head commit.

---

### UN-9. Pull-request evaluation: earlier evidence no longer counts toward `auto`

This entry is not a credential defect. It describes a tightening of the evidence gate
([`pr-evaluation.md`](./pr-evaluation.md) §9).

**Affected.** Every deployment with at least one repository in `auto` mode, or with evaluation rows
recorded before commit `a51c0b59`. A build before it counts every low-risk merge, whoever
approved and whichever repository it was in.

**What changes.** A migration adds the nullable columns `requester_id`, `changed_lines` and
`trusted_approvers` to `pr_evaluations`. The gate counts a row only when all three are recorded
(and the changed lines reach `prEvaluation.autoEvidenceMinChangedLines`, with at least one trusted
approval), and it also requires the repository's own merges
(`prEvaluation.autoMinRepoEvidence`) and several distinct requesters
(`prEvaluation.autoMinDistinctRequesters`). Rows written before this change hold NULL and no longer
count, so **a repository already in `auto` stops having new pull requests armed** until new evidence
accumulates. Its mode and its status checks are unchanged; only arming stops.

**Actions.**

1. Apply the migration with the normal migrate step.
2. Expect no arming on repositories in `auto` until the thresholds are met again from new merges,
   or lower the four evidence settings at `/admin/platform-settings` if the new defaults are too
   strict for the deployment. Lowering a threshold cannot revive old rows: they hold NULL and never
   count, and `autoMinRepoEvidence` has a floor of 1, so at least one new qualifying merge in the
   repository is needed. `auto-swe pr-policy status <repoId>` lists each unmet condition.
3. A pull request the platform armed before the upgrade **stays armed** until its next evaluation
   event, so GitHub may merge it in the meantime. To disarm them immediately, toggle
   `prEvaluation.autoMergeAllowed` off at `/admin/platform-settings`, which runs the disarm sweep.

**Verify.** `auto-swe pr-policy status <repoId>` shows the deployment and repository figures and
every unmet condition.

---

### UN-10. Pull-request evaluation: bot approval (migrations and the steps that turn it on)

This entry is not a credential defect. It lists what an operator must do, on a deployment that ran
earlier code, for bot approval ([`pr-evaluation.md`](./pr-evaluation.md) §16) to take effect. The
approval is **not on** after the upgrade.

**Affected.** Every deployment whose gateway and worker images are built from a commit that contains
`a51c0b59`. A build before it has no approver App and no bot approval.

**What changes.** Migrations add the singleton table
`github_approver_app` (`github_approver_app`), the column `connections.pr_evaluation_bot_approval`
(default false, with a CHECK that keeps it false unless the mode is `auto`,
`pr_evaluation_bot_approval`), the column `pr_evaluations.bot_approved` (default false,
`pr_evaluation_bot_approved`) and the column `github_approver_app.retired_app_slugs`
(`github_approver_retired_slugs`). The normal migrate step applies them (`prisma migrate deploy`, which
the gateway image runs before it starts); nothing is run by hand. Nothing else changes: no approver App
is configured, `prEvaluation.botApprovalAllowed` is off, and every repository's bot approval flag is
false, so the platform submits no approving review and no pull request merges on a bot approval.

**Actions.**

1. Apply the migrations with the normal migrate step.
2. To use bot approval, follow the setup in [`pr-evaluation.md`](./pr-evaluation.md#166-operator-setup):
   create a separate GitHub App with only *Pull requests: Read and write*, install it on selected
   repositories only, save its credentials at `PUT /api/v1/integrations/github-approver-app`, set the
   base branch's rules (the required status pinned to the platform App, at least one required review,
   dismissal of stale approvals), and then turn on, in order, `prEvaluation.enabled`,
   `prEvaluation.autoMergeAllowed`, `prEvaluation.botApprovalAllowed`, the repository's mode `auto` and
   the repository's bot approval. Try it on a test repository first, and read the evidence a fresh
   repository needs before it can reach `auto` in
   [`pr-evaluation.md`](./pr-evaluation.md#166-operator-setup).
3. Review `prEvaluation.botApprovalMaxLines`, `prEvaluation.botApprovalMaxFiles` and
   `prEvaluation.botApprovalPaths` before turning it on: the defaults (50 lines, 3 files,
   documentation and test paths) are the limits a change must meet.

**Verify.** `auto-swe pr-policy status <repoId>` prints a `Bot approval:` line that reads `off for this
repository (…)` for every repository until an admin turns it on (the parenthesis says whether the
deployment allows it and whether an approver App is configured), and `GET /api/v1/integrations/github-approver-app` reports it unconfigured.

---

### Device authorization codes require the new migration

**Affected.** A deployment that enables `mcp.deviceFlowEnabled` on a database that has not applied
`20261029132410_mcp_device_codes`.

**Action.** Apply the migrations before enabling the setting. The gateway expects Better Auth's
`device_codes` table, including its OAuth resource and client fields; do not enable the device flow
against an older schema. The normal deployment migration step applies this migration.

**Verify the fix is running.** The gateway and shared package contain `c4253ec2`, migration
`20261029132410_mcp_device_codes`, and the generated `DeviceCode` Prisma model.

---

### Reporting attribution backfill (`20261029130735_reporting_attribution`)

**Affected.** Deployments applying commit `265c2a938f0ca6df969a481643efcf00fae302b3` or a descendant
that has not yet applied `20261029130735_reporting_attribution`. The migration adds nullable
WorkflowRun team/organization attribution, PullRequest template/run attribution, and the HITL
resolution-source columns, then backfills existing workflow runs and repository-matched pull
requests.

**Expected cost.** Runtime scales with the number of stored workflow runs and pull requests. The
migration blocks writes to `workflow_runs` and `pull_requests` while the backfills run. Large
deployments should schedule a maintenance window or raise the migration session's statement timeout.

**Actions.** Nothing manual is required beyond the normal `migrate deploy`; the migration performs
both backfills. No historical HITL source is inferred, so existing resolution-source values remain
null.

---

### Workflow-run rollup history

**Affected.** Deployments applying the workflow-run rollup bucket-version migration.

The migration removes existing rollup rows because their duration buckets use the previous
format. The recompute horizon is rebuilt automatically. To rebuild older history, set
`WORKFLOW_RUN_ROLLUP_BACKFILL_DAYS` to the desired number of days; until those days are rebuilt,
older report windows use live reads and remain subject to the live-row cap.

---

### Workflow-run dirty-day source indexes (`cad3fc2644fd6df8695141de668ce29b5e2fb3d4`)

**Affected.** Deployments applying this commit or a descendant that have not yet applied
`20261029201256_rollup_dirty_source_timestamps`.

**Expected cost.** The migration creates ordinary, transactional indexes on `workflow_runs`,
`pull_requests`, `workflow_steps`, and `agent_traces`. PostgreSQL holds write-blocking locks on
each table while its index is built. On large installations, schedule the migration during a
maintenance window when workflow, step, and trace writes can pause for the index-build duration.

**Actions.** No manual SQL is required. The standard migration deploy applies the indexes; the
worker uses them to find changed source rows for frozen rollup days.

### Reporting visibility rollup dimensions (`4d7b5af2`)

**Affected.** Deployments applying the report visibility rollup-dimension migration.

**Actions.** Set `WORKFLOW_RUN_ROLLUP_BACKFILL_DAYS` to rebuild the desired history; until it is
rebuilt, older report windows use live reads. ORG_ADMINs do not receive organization-wide reports
or digests until the organization enables `analytics.orgWideReports`.

### Persisted workflow-run repository attribution (`fbb2266d`)

**Affected.** Deployments applying commit `fbb2266d` or a descendant that have not yet applied
`20261030170000_workflow_run_repo_attribution`.

**Expected cost.** The migration backfills repository attribution by rewriting `workflow_runs` and
blocks writes while it runs. Large deployments should schedule a maintenance window.

**Actions.** The standard migration deploy applies the backfill. The rollup bucket version changes,
so older report windows use live reads until they are rebuilt; set
`WORKFLOW_RUN_ROLLUP_BACKFILL_DAYS` to the desired history. A platform ADMIN enables
`analytics.orgWideReports` per organization before ORG_ADMINs receive organization-wide reports or
digests for it.

---

### HTTP capture on by default, and the workspace egress proxy (`this PR (see the merge commit)`)

**Affected.** Deployments that ran a build without `workflow.httpCaptureEnabled` (now `true` by
default) and that did not set it themselves, and deployments that set `EGRESS_PROXY_PORT` while
running an earlier build.

**HTTP capture.** Worker activity fetch metadata and capped, redacted bodies are now stored in
`workflow_http_calls` and kept for `workflow.httpCaptureRetentionDays` (default 90). Redaction is
best-effort, not a general PII scrub. If your data-handling policy does not allow storing
third-party request or response bodies for 90 days, set `workflow.httpCaptureEnabled` to `false` or
lower the retention in `/admin/platform-settings` before the upgrade reaches production, and purge
existing rows with the retention job or by hand. Rows written by an earlier build under the
non-JSON path were masked for credential shapes only; PEM keys and JWTs in them may be stored.

**Egress proxy.** With `EGRESS_PROXY_PORT` set, every agent workspace routes HTTP and HTTPS through
the worker proxy, and the team egress allowlist and the private-address guard apply to it. The
repository's own git host is excluded (`NO_PROXY`, which also covers its subdomains: `github.com` covers `api.github.com`), so clone, fetch and push go direct; any other
host a run reaches, including a dependency repository on a different host, needs an allowlist
entry. A GitHub Enterprise host on a private address no longer fails through the proxy for git, but
other traffic to private addresses is refused.

**Actions.** Decide the capture setting and retention before upgrading; add allowlist entries for
non-git hosts your workspaces need; no migration is involved.

**Verify the fix is running.** `NO_PROXY` in a new workspace contains the repository's host, and a
`git ls-remote origin` there succeeds with a restrictive team allowlist.

### Reporting rollups: built-day markers, first-sweep rebuild load and index builds (`this PR (see the merge commit)`)

**Affected.** Deployments that applied `20261029201256_rollup_dirty_source_timestamps` or
`20261029195849_rollup_duration_buckets_and_dirty_days`, or that apply
`20261030180000_rollup_built_days`.

**What changes.**

- `20261030180000_rollup_built_days` adds the small table `rollup_built_days` and marks every day
  that already has workflow-run rollup rows. It runs after the rollup bucket-version migration,
  which removes all rows of the previous version, so on an upgrade from earlier code it seeds
  nothing. A built day with no runs has no rows, so a day is marked when the sweep rebuilds it:
  the recompute window on its next pass, older days through the backfill
  (`WORKFLOW_RUN_ROLLUP_BACKFILL_DAYS`, off unless set, at most ten days per sweep). Until a day is
  rebuilt it reads from live data, and a weekly digest that spans it records `rollup_incomplete`.
  The default recompute window (`WORKFLOW_RUN_ROLLUP_RECOMPUTE_DAYS`, 30) covers the 14 days a
  digest reads, so digests recover after the first sweep; the backfill matters only for older
  report history. Nothing is run by hand.
- `20261029201256_rollup_dirty_source_timestamps` stamps every existing `workflow_runs` and
  `pull_requests` row with the migration time in `updated_at`. The first sweep after it treats
  every historical run day as changed and queues them all; the sweep rebuilds at most 60 dirty
  days per sweep, oldest first, so a long history takes several sweeps and adds read load on
  `workflow_runs`, `pull_requests`, `workflow_steps` and `agent_traces` while it drains. Rollup
  results stay correct throughout; no action clears the backlog sooner.
- `20261029195849_rollup_duration_buckets_and_dirty_days` builds plain (not concurrent) indexes on
  `workflow_runs(ended_at, started_at)`, `pull_requests(merged_at, run_id)`,
  `pull_requests(closed_at, run_id)` and `workflow_human_steps(resolved_at, run_id)`. PostgreSQL
  blocks writes to each table while its index is built. The indexes that
  `20261029201256_rollup_dirty_source_timestamps` builds, including the ones on `agent_traces` and
  `workflow_steps`, are described in the entry "Workflow-run dirty-day source indexes" above. A
  migration that has to run in a transaction cannot build any of these concurrently, so the
  supported route is a maintenance window with the gateway and worker stopped, or a raised
  `statement_timeout` on the migration session. Do not create these indexes by hand beforehand: the
  migration then fails on the existing name.

**Actions.** Apply the migrations with the normal migrate step, in a window sized for all of the
index builds above.

---

### UN-11. Kubernetes worker refuses to start on an unreachable proxy URL

**Affected.** `WORKSPACE_BACKEND=kubernetes`, with a worker built from a commit that contains this
check, and any of these: `REGISTRY_PROXY_PORT` set with no `REGISTRY_PROXY_URL`;
`EGRESS_PROXY_PORT` set with no `EGRESS_PROXY_URL`; or a model, registry or egress proxy URL that
names the Docker host alias, contains `{hostname}`, or names a loopback or unspecified host
(`localhost`, `127.0.0.0/8`, `[::1]`, `0.0.0.0`).

**What changes.** The worker exits at boot, naming each variable. These setups were already
broken at run time: an unset URL defaults to the Docker host alias, which does not exist in a
cluster, and from a workspace pod a loopback host is the pod itself, so package installs through
the registry proxy and outbound HTTP(S) through the egress proxy failed. Nothing was exposed.

**Actions.** Set each URL to a Service name workspace pods resolve, and allow the proxy ports in
the workspace namespace's NetworkPolicy (`infra/kubernetes/workspace-namespace.yaml` allows 8790,
8791 and 8792). To run without the registry or egress proxy, unset its port. See
[`deployment.md`](./deployment.md).

**Verify.** The worker boots. The check validates the URL's host, not that the Service exists.

---

### UN-12. Kubernetes workspace namespace: re-apply the manifest for egress policies `blocked` and `restricted` (`7fd21a8b`)

**Affected.** `WORKSPACE_BACKEND=kubernetes` deployments that applied
`infra/kubernetes/workspace-namespace.yaml` before this commit and run agents or workflows under
egress policy `blocked` or `restricted`. On the Docker backend only the helper-image note below
and the rollout order below apply.

**What changes.** The manifest gains two NetworkPolicies, `workspace-egress-blocked` (DNS and the
worker's model and registry proxy ports) and `workspace-egress-restricted` (the same plus the
egress forwarding proxy port, admitted by selecting the worker pods), an
`asw/egress NotIn [blocked, restricted]` selector on `workspace-egress`, and `patch` on pods and
`create` on networkpolicies in the worker's Role. A workspace the worker locks is labelled
`asw/egress=blocked` or `asw/egress=restricted`, which moves it from the broad policy to the
matching narrow one, and the worker adds a policy of its own for the addresses the allowed hosts resolve to. Both
`blocked` and `restricted` agent runs lock their workspace at the network layer, so both need
the new manifest and RBAC. Without the new manifest the label changes nothing: the lock check from
inside the pod still reaches the internet, and the run fails closed. Only runs with policy `open`
are unaffected.

On the Docker backend the lock runs `iptables` and `ip6tables` in a helper container
(`WORKSPACE_METADATA_BLOCK_IMAGE`, default `alpine:3.20`) and installs both with `apk` when the
helper image lacks either. The install path is apk-only: a non-Alpine helper image, or an offline
deployment whose helper cannot reach a package mirror, needs an image that already has both:
set `WORKSPACE_METADATA_BLOCK_IMAGE` to one.

**Actions.** Re-apply the manifest (keeping your adjusted worker namespace, labels and proxy ports
in all three policies), then confirm a locked run starts. On every backend, roll the workers out
before the gateway: an older worker neither pins `workspace.egressPolicy` nor reads the
`egressPolicy` launch field, so a `blocked` or `restricted` run starts with its network open.

**Verify.** `kubectl -n auto-swe-workspaces get networkpolicy workspace-egress-blocked workspace-egress-restricted`,
and `kubectl auth can-i patch pods` and `kubectl auth can-i create networkpolicies` as the worker's
ServiceAccount answer `yes`.

---

### Repository-backed knowledge bases: migration and default-on indexing (`78fb6827`, `1ca52a51`)

**Affected.** Deployments whose database does not contain migration
`20261106130000_repo_knowledge_bases`, or whose gateway/worker predates KB workflow registration.

**What changes.** The migration adds KBs, shares, links, snapshots and vector chunks, plus run
override/pinning fields. KB vector search uses snapshot-scoped exact cosine scans, not an HNSW
index. Gateway startup synchronizes a default-on
Temporal indexing sweep. With no configured KBs the sweep has nothing to index; configured KBs
can consume SCM requests and embedding-provider usage.

**Actions.** Back up the database and apply the normal `yarn db:deploy` migration rollout before
starting code that reads these tables. Use PostgreSQL with pgvector and regenerate Prisma clients
when building from source (`yarn db:generate`). Roll out compatible workers before the gateway
starts KB workflows. Set `KNOWLEDGE_BASE_SYNC_ENABLED=false` before gateway startup if automatic
periodic indexing is unwanted; otherwise the default cron is `*/30 * * * *` (UTC). Restart the
gateway to apply environment changes. This switch controls the sweep, not manual, push or
run-start indexing. See [knowledge-bases.md](./knowledge-bases.md).

**Verify.** The migration is applied; the gateway and worker boot with KB workflow/activity
registration, and the Temporal schedule `auto-swe-knowledge-base-sync` matches the enabled/cron
configuration. For a configured KB, request reindexing and inspect its snapshot status before
relying on provider connectivity.

---

### UN-13. App preview recipes: secret values in `previewConfig.env`

**Affected.** Deployments with a repository whose app preview recipe holds a secret (an API key, a
database password) under `env`. Those values are stored as plain JSON on the connection and shown
to anyone who can open the repository form.

**What changes.** A recipe can name the repository's encrypted setup secrets under `secrets`; the
preview's commands receive them as `env` values were received. `env` keeps working unchanged, and
nothing is moved automatically. The migration `20261106220000_eval_dataset_setup_secrets` (an
optional repository link on eval datasets) applies with the normal rollout.

**Actions.** For each such repository, open it in the dashboard and choose **Move env values to
setup secrets** under App preview (or `POST /api/v1/repositories/:id/preview/env-to-secrets`), then
rotate any credential that was ever stored in `env`, since it may already have been read. Roll the
workers out before using `secrets` in a recipe: an older worker ignores the field, so the preview
starts without those variables.

**Verify.** The repository's recipe shows no `env` values that are secret, and its setup-secrets
panel lists the moved names.

### UN-14. Short setup secrets and secret-looking preview `env` values stop working

**Affected.** Deployments with a repository setup secret shorter than 8 characters, or with an app
preview recipe whose `env` has a secret-looking name or value (see
[ui-validation.md](./ui-validation.md)).

**What changes.** A workspace setup that names a setup secret shorter than 8 characters fails with
`WORKSPACE_SETUP_FAILED` before any step runs, and saving a shorter value is refused. A preview
whose recipe still has a secret-looking `env` value fails to start with `PREVIEW_ENV_LOOKS_SECRET`,
and saving such a recipe is refused. No migration is needed.

**Actions.** Before rolling out, replace each short setup secret with a value of at least 8
characters (rotate the credential if it allows a longer one), and move secret-looking preview `env`
values with **Move env values to setup secrets** under App preview, or
`POST /api/v1/repositories/:id/preview/env-to-secrets`. Rotate anything that was stored in `env`.

**Verify.** Every repository's setup-secrets panel accepts its saved values, and the App preview
form shows no move prompt.

### UN-15. Random-looking preview `env` values, processes left by setup steps, and ORG eval dataset links

**Affected.** Deployments with an app preview recipe whose `env` holds a value that looks randomly
generated (a key, a commit SHA, a UUID; see [ui-validation.md](./ui-validation.md)); with a
workspace setup whose steps start a process meant to keep running; or with an ORGANIZATION eval
dataset linked to a repository outside its organization.

**What changes.** Such a preview fails to start with `PREVIEW_ENV_LOOKS_SECRET`, and saving its
recipe is refused, until the value is moved to setup secrets or its key is listed under
`publicEnv`. Every process the setup steps leave running is now stopped before the agent runs, also
when setup names no secrets. Linking an ORGANIZATION dataset to a repository outside its
organization is refused; an existing such link keeps working until it is changed. No migration is
needed.

**Actions.** Before rolling out, open each repository's App preview form: move a value that is a
secret with **Move env values to setup secrets**, and add the key of one that is not to
`publicEnv`. Move a long-running process a setup step starts into `services`. Review the
"Setup secrets from" repository of each ORGANIZATION eval dataset.

**Verify.** The App preview form shows no move prompt, and the repository's workspace setup
succeeds.

---

### UN-16. Built-in workflows use `storeAs`, `onFailure`, `status` and `maxVisits` (`674c0e10`)

**Affected.** Any deployment where the gateway can run newer code than the worker, even briefly:
the gateway syncs the built-in templates at start-up, and a worker built before `674c0e10`
ignores the four new node fields.

**What changes.** The built-in templates are re-versioned with fewer nodes. A worker that does not
know the fields runs the new specs wrongly: `storeAs` is dropped (review and pull-request steps get
no code result), the review, CI and sign-off loops have no attempt limit, and `onFailure` routes
become blocking failures. A run started in that window also replays differently once the worker is
upgraded. Runs started before the sync pin the older template version and are unaffected. An
installation whose `workflowAuthor` agent prompt was edited keeps its edit and does not learn the
new fields. No migration is needed.

**Actions.** Upgrade the worker before, or together with, the gateway. If the gateway ran first,
cancel and re-run any run started from a built-in template since, rather than letting it continue.
To give a customised `workflowAuthor` the new fields, re-apply the built-in prompt from the agent
library.

**Verify.** `printenv COMMIT_HASH` in the worker container names a commit that contains
`674c0e10` (section 1), and a new `ticket-to-merge` run stops its review loop after the configured
number of rounds.

---

### UN-17. Generic steps on connection types with no implementation now fail

**Affected.** Deployments with a custom template or bundle whose generic `readSource`,
`writeOutcome` or `runTool` step targets a connection of type `http_api`, `hubspot` or `mcp`, a
`git_repo` or `notion` `runTool`, or a `slack_workspace` `readSource`; or an input schema with an
`http_api` or `hubspot` connection field.

**What changes.** Those steps used to report success without acting. They now fail with the
non-retryable `CONNECTOR_NOT_IMPLEMENTED`, and saving a template whose input schema declares an
`http_api` or `hubspot` connection field is refused. Steps that already ran keep their recorded
outcome. No migration is needed.

**Actions.** Audit custom templates for the pairings above. Replace a step that never acted with
the `mcp` node or another implemented connector, or remove it.

**Verify.** A run of the template no longer ends in `CONNECTOR_NOT_IMPLEMENTED`.

---

### Epics and PRD runs need team LEAD on each owning team (`8ed7461f`)

**Affected.** Deployments whose API or CLI callers start epics (`POST /api/v1/epics`) or PRD runs
(`POST /api/v1/prd-runs`) as a platform LEAD who is only an ENGINEER on the team that owns one of
the named repositories, or who reach a repository only through a share.

**What changes.** The server now requires team LEAD or team ADMIN membership of the owning team of
every repository the epic or PRD run names, beside the platform LEAD role. A caller without it gets
`403 FORBIDDEN`, whose `message` and `error.reasons` (`team-lead-required`) name the repositories.
The dashboard already offered the epic mode to leads only. A platform ADMIN is unaffected. No
migration is involved.

**Actions.** Grant the caller team LEAD on the owning team, or have a team lead launch the epic or
PRD run. Check automation that starts either under a service account.

---

### Organization budget dollars are ORG_ADMIN's; members read a percentage (`8ed7461f`)

**Affected.** Deployments whose API, CLI or script consumers read an organization's budget as a
plain ORG_MEMBER, or parse the `402 ORG_BUDGET_EXCEEDED` body for the cap.

**What changes.** `GET /api/v1/platform/organizations/:orgId/budget` now requires ORG_ADMIN (or
platform ADMIN). For an ORG_MEMBER, `GET /api/v1/platform/organizations/:orgId` omits
`monthlyBudgetUsdCents`, and `GET /api/v1/platform/organizations` omits `monthlyBudgetUsdCents` and
`currentMonthUsage` from rows where the caller is not an ORG_ADMIN. The `402 ORG_BUDGET_EXCEEDED`
body (and a schedule's refusal reason) no longer states the cap in cents; the code is unchanged.
`GET /api/v1/platform/organizations/:orgId/budget/status` is new and open to any org member: it
returns `state`, `percentUsed` and `alertThresholdPercent`, with no amount. The same `/api/v1/admin/organizations`
aliases follow. A non-ORG_ADMIN's `alert.percent` is rounded to one decimal. In
`GET /api/v1/teams/:teamId/overview`, `admin.monthCostUsdCents` is absent for a team ADMIN who is not
an ORG_ADMIN of a capped organization. An organization-scope report digest carries the budget in
dollars only when its creator is still an ORG_ADMIN (or platform ADMIN) and every target is an email
to an ORG_ADMIN; otherwise its budget section is a state and a percentage. No migration is involved.

**Actions.** Make consumers that need the cap or the spend act as an ORG_ADMIN, or move them to the
status endpoint; stop parsing the cap out of the 402 message. For a digest that should carry
dollars, make its creator an ORG_ADMIN and send it by email to ORG_ADMIN recipients only.

---

### UN-18. Built-in templates carry macro metadata and are re-versioned (`1df77eeb`)

**Affected.** Any deployment with a built-in template in a running A/B experiment, or with
reporting that compares a built-in template version over time.

**What changes.** The gateway syncs the built-in templates at start-up, and every one built on the four macro helpers gains a
`uses` map and `use` node tags (metadata only; the nodes are unchanged), so each is appended as a new
version. A template whose latest version is its previous built-in version is activated on the new
one. A template in a live experiment stays on its old version, and the start-up log warns. Version
history and per-version analytics split at the sync. An older gateway or worker reads the new specs
and ignores the metadata, so a mixed-version deploy runs the same graph.

**Actions.** For each built-in template in an experiment, end or promote the experiment, then
promote the new version. Nothing else needs to be done.

**Verify.** The template's active version in the library is the newest built-in version.

---

### Review routing: a repository override can only tighten, and the queue follows the host's head (`this PR (see the merge commit)`)

**Affected.** Deployments with a stored `connections.review_routing` override that is looser than
the team or organization `prEvaluation.humanMinRisk`, `humanAboveLines`, `humanPaths`,
`humanSkipsBotApproved` or `quickReviewMaxLines` setting (an ADMIN could write one), or whose
repository is read by the attention queue (`GET /api/v1/pull-requests?order=attention`) while
evaluation is off for it.

**What changes.** An override is now combined with the setting by taking the stricter value, so a
looser value stored earlier stops having any effect, and the repository follows the setting for that
key. A pull request whose repository has evaluation off (the feature switch, the repository's mode
or its deactivation) reads `not_evaluated` instead of from a stored evaluation. A new nullable
column, `pull_requests.host_head_sha` (migration `20261110000300_pull_request_host_head`), records
the head the host reports from `synchronize` webhooks, the platform's own pushes and every
evaluation that lands; it is filled as they arrive and needs no backfill. Until a row has a value
the queue compares the platform's own head, so a person's push to a pull request that has no value
(a deployment that receives no `synchronize` webhooks, such as one waiting for CI by polling, or a
row older than the column) is not seen by the queue until the next evaluation of that pull request
lands; an evaluation of the old head still counts until then. Evaluation rows written before
`pr_evaluations.human_objection` exist read as no recorded objection, so a request for changes
recorded earlier counts only through the row's changes-requested count. Glob entries in `prEvaluation.humanPaths` or an override that can never match (a leading
`./`, `/` or `!`, a backslash, a trailing `/`) are refused when written; an entry already stored
that way is still stored and still matches nothing.

**Actions.** Apply the migration (`yarn db:deploy`). To keep a looser routing for a repository,
change the setting at its team or organization scope: the override cannot do it. Review stored
`humanPaths` entries for the spellings above and rewrite them (`infra/` becomes `infra/**`).

---

### UN-19. `vulnerability-remediation` declares an input schema

**Affected.** A deployment whose global `vulnerability-remediation` template was seeded by a build
without the migration `20261110000000_event_endpoint_fixed_type`, which ships in the same change.
The migration is the marker: before the upgrade it has no row in `_prisma_migrations`, and after
it the template predates it when

```sql
SELECT t.created_at < m.finished_at AS seeded_before
  FROM workflow_templates t, _prisma_migrations m
 WHERE t.name = 'vulnerability-remediation' AND t.team_id IS NULL
   AND m.migration_name = '20261110000000_event_endpoint_fixed_type';
```

returns `true`. Such a deployment is affected if any of these holds:

- an admin saved an `inputSchema` on it by hand (to let an automation start it);
- it is archived, is running an A/B experiment, or is active on a version an admin saved rather
  than its latest built-in version;
- something launches it through `POST /api/v1/workflow-templates/:id/runs` with a payload that
  names `packageName`, `vulnerableVersions`, `fixedVersions`, `severity`, `advisoryId` or `budget`
  with a value of another type, a `severity` other than `critical`, `high`, `medium` or `low`, a
  `packageName`, version or `advisoryId` longer or with other characters than §2 of the
  maintenance doc allows, or no `connectionId`.

A deployment with none of these needs nothing.

**What changes.** The template declares its run inputs ([maintenance-workflows.md](./maintenance-workflows.md)
§2): the SWE inputs, with only `connectionId` required, and five optional advisory fields an
`inbound.event` automation can map. At gateway start-up, sync fills the schema into a stored row
that has none, whether or not the template's spec changed, but only while the template is active
on its latest built-in version with no A/B experiment running. A schema already stored is never
replaced, so one an admin saved by hand stays as it is and does not gain the shipped fields. The
spec also changes (the remediation prompt names the advisory fields), so a new built-in version is
appended and activated on the same terms; runs already started keep the version they pinned. The
template change needs no manual step. The same change adds the migration
`20261110000000_event_endpoint_fixed_type` (a nullable `fixed_type` column on event endpoints and
its check constraint); the deployment's usual `prisma migrate deploy` step (`yarn db:deploy`)
applies it, and existing endpoints keep their stored type pointer with no action.

**Actions.**

1. If an admin saved a schema by hand, compare it with the shipped one in
   `packages/shared/src/workflow/templates/vulnerabilityRemediation.ts`; to adopt the shipped one,
   save it over yours with `PATCH /api/v1/workflow-templates/:id`.
2. If the template is archived, experimenting, or on an admin's version, save the shipped schema
   the same way when you want automations to start it.
3. Fix any launcher whose payload the new schema refuses.

**Verify.** `GET /api/v1/workflow-templates/:id` for the template returns an `inputSchema` naming
`packageName`, and the template is offered when an inbound-event automation is created.

---

### UN-20. Input schemas enforce `pattern` and `maxLength`

**Affected.** A deployment upgrading from a build without the migration
`20261110000000_event_endpoint_fixed_type` (it ships in the same change: before the upgrade it has
no row in `_prisma_migrations`), with a workflow template, global or a team's, installed from a bundle or saved by hand, whose
stored `inputSchema` gives a property (or an array's `items`) a `pattern` or a `maxLength`. Earlier
builds ignored both keywords, so a schema copied from JSON Schema could carry them unnoticed. A
deployment with no such template needs nothing.

Find them in the database (a property that is itself named `pattern` or `maxLength` also matches;
read each hit):

```sql
SELECT id, name, team_id, status FROM workflow_templates
 WHERE input_schema::text ~ '"(pattern|maxLength)"';
```

A fresh launch validates against the template's own schema, so these rows are the ones to fix.
Each template version also keeps a snapshot of the schema it was created under, and only a retry
of a recorded run (`POST /api/v1/work-requests/:id/retry`) validates against that snapshot. The
snapshot cannot be edited, so a hit there needs no action beyond knowing that a retry of a run on
that version is refused: start a new run instead. To list them, for information only:

```sql
SELECT template_id, version FROM workflow_template_versions
 WHERE input_schema::text ~ '"(pattern|maxLength)"';
```

For a bundle not yet reinstalled, search its template files for the same two keys.

**What changes.** Both keywords are now checked at launch, on every path that validates a run's
inputs (a hand launch, a work request, a template webhook, Slack and an automation). This fails
closed:

- `maxLength` is enforced: a longer value is refused.
- A `pattern` is run only if it is within the accepted subset ([automations.md](./automations.md)):
  no groups, alternation, backreferences or lookaround, at most one quantifier whose count varies,
  at most 200 characters, a `maxLength` of at most 256 beside it, and at most 8 properties with a
  `pattern` in one schema. A stored pattern outside the
  subset is never run, and **every** launch that supplies the field is refused with
  `'<field>' cannot be checked: the template's input schema declares a pattern this platform does
  not run`. A pattern on an array's `items` is not supported at all and refuses the field the same
  way.
- Saving such a schema (`PATCH /api/v1/workflow-templates/:id`) and installing a bundle that
  carries one are refused, with a message naming the property and the rule.

**Actions.** For each template the query finds, fix its schema: rewrite the pattern within the
subset (for example `^(CVE|GHSA)-\d+$` becomes `[A-Z][0-9A-Za-z-]*`, which has one varying
quantifier), drop an
`items.pattern` (constrain items with `enum` or `maxLength`), and keep `maxLength` at or below 256
beside a pattern. Save it with `PATCH /api/v1/workflow-templates/:id`, or fix the bundle and
reinstall it. Then fix any launcher that sends a value the corrected schema refuses.

**Verify.** The `PATCH` succeeds, and a launch with a conforming value starts a run instead of
answering `cannot be checked`.

---

### UN-21. Docker workspace private-network baseline and optional disk quota

**Affected.** Docker deployments whose workspaces reach internal hosts other than the repository
git host, configured DNS or worker proxies. Also affected: deployments whose metadata helper
image cannot install or run iptables/ip6tables. Kubernetes deployments need no action.

**Fix commit.** Identified before its SHA is assigned by `buildBaselineEgressScript` and
`assertBaselineEgress` in `packages/worker/src/lib/workspaceBackend/docker.ts`; compare the source
when commit ancestry is unavailable.

**Actions.** Set `WORKSPACE_PRIVATE_EGRESS_ALLOW` to the narrow IPv4/IPv6 addresses or CIDRs
needed by other internal services. Leave `WORKSPACE_BLOCK_PRIVATE_EGRESS` and
`WORKSPACE_BLOCK_METADATA` enabled. Ensure `WORKSPACE_METADATA_BLOCK_IMAGE` is available and
contains iptables and ip6tables; preinstallation avoids package-mirror access per workspace.
The helper must succeed: failure no longer permits an unprotected workspace to run.
If setting `WORKSPACE_DISK_LIMIT`, provision a quota-capable Docker storage driver (overlay2
requires XFS with pquota); the worker refuses to start if its probe cannot enforce the limit.

**Verify.** A workspace starts, reaches its git host and intended internal exceptions, and cannot
reach an unlisted private host or a cloud metadata address. With a disk limit configured, worker
startup completes the storage-opt probe.

---

### UN-22. Docker disk limits reject drivers that silently ignore storage-opt

**Affected.** Docker deployments setting `WORKSPACE_DISK_LIMIT` with the containerd `overlayfs`
driver or another driver outside overlay2, devicemapper, btrfs and zfs. A successful
`docker run --storage-opt size=...` alone does not establish enforcement on those drivers.

**Fix commit.** Identified before its SHA is assigned by the supported-driver check in
`assertDockerDiskLimit` in `packages/worker/src/lib/workspaceBackend/docker.ts`; compare the
source when commit ancestry is unavailable.

**Actions.** Provision a supported storage driver (overlay2 needs XFS with pquota), or unset
`WORKSPACE_DISK_LIMIT` and accept that writable layers have no application-configured cap.
The worker refuses startup when the probe container's driver is unsupported or cannot be read.

**Verify.** Worker startup with the limit configured succeeds only on a supported driver.
An unsupported `overlayfs` driver produces a `WORKSPACE_DISK_LIMIT cannot be enforced` error.

---

### UN-23. Docker egress shell and container steps receive the private-network baseline

**Affected.** Docker deployments with shell or container steps using `network: egress` that reach
internal hosts, including detached container-step sidecars. Kubernetes deployments need no action:
ephemeral steps and detached container-step sidecars are unsupported there.

**Fix commit.** Identified before its SHA is assigned by `ephemeralNetworkHolderArgs` and
`prepareEphemeralNetwork` in `packages/worker/src/lib/workspaceBackend/docker.ts`; compare the source
when commit ancestry is unavailable.

**Actions.** Set `WORKSPACE_PRIVATE_EGRESS_ALLOW` to the narrow IPs/CIDRs needed by internal
destinations other than configured DNS and wired worker proxies. A DNS hostname allowlist entry
alone does not permit a private address. Ensure `WORKSPACE_METADATA_BLOCK_IMAGE` can run `sleep`
and that the baseline helper can install or run iptables/ip6tables. Baseline installation or
verification failure prevents author code from starting. Keep private and metadata blocking enabled.

**Verify.** An egress step reaches public hosts and intended exceptions, rejects private peers and
metadata, preserves its output and exit code, and leaves no network holder after teardown. A detached
sidecar remains reachable through its loopback-published holder port until teardown.

---

### UN-24. Docker agent workspaces use UID/GID 1000 by default

**Affected.** Docker deployments whose repository setup scripts or custom executor images need
root for repository code. The bare `node:24-alpine` default needs no image change: the worker installs
git and bash during trusted preparation, before clone/setup/agent execution. The code
marker is `WORKSPACE_RUN_AS_ROOT` in the workspace configuration and `--user 1000:1000` in the
Docker workspace driver. Kubernetes and shell/containerStep image users are unchanged.

**Actions.** Build additional OS dependencies into the executor image, and make application
files writable by UID/GID 1000. Images without apk/apt-get must include git and bash; curated images
already do. Fix setup scripts to install
dependencies into the checkout or HOME, without sudo or system package installs. The worker prepares
the workspace directories and sets `HOME=/workspace/.home`; dependency caches from another UID or
HOME are not reused. To retain legacy image-defined user, HOME and copy behavior while adapting an
image or script, set exactly `WORKSPACE_RUN_AS_ROOT=true` on the worker and restart it. This preserves
the image's USER: an image that selects a non-root user stays non-root. Root bootstrap authority is
revoked before handing off the workspace and cannot be restored after ordinary execution.

**Verify.** Start a real agent workspace, run `id -u; id -g` (both 1000 without the opt-out), write a
file under `$HOME`, run the repository setup, edit and commit a tracked file, then export and read
the diff. With the opt-out, verify the image's expected UID instead. Confirm trusted delivery can
import and commit the exported tree. Remove the opt-out after adapting root-dependent images/scripts.

---

### UN-25 — Restricted shell/container steps bypassed the proxy with direct sockets

**Affected condition.** Docker deployments running `shell` or `containerStep` nodes with
`network: "egress"`, `workspace.egressPolicy=restricted` and a non-empty team allowlist, where the
command or detached sidecar uses raw sockets or `--noproxy` to reach a public host directly.

**Fix commit:** `b28e9bd4` — restricted step network holders receive a verified proxy-only lock
before author code starts. Only the wired egress and registry proxies are outbound exceptions;
the allowlisted destination itself is not directly reachable.

**Action.** Configure commands and sidecars to honor `HTTP_PROXY` / `HTTPS_PROXY`. Raw TCP clients
need explicit proxy CONNECT support. A sidecar's published-port request/reply path remains
available, but does not grant arbitrary outbound access. `open`, `blocked`, and empty-allowlist
behavior is unchanged.

**Verification.** In a restricted egress step, use `curl --proxy "$HTTP_PROXY"` to an allowlisted
HTTP URL and confirm success. A raw public-IP TCP connect and
`curl --noproxy '*' --connect-timeout 3 https://1.1.1.1/` must fail. The execution event records
`egress (allowlist via proxy; network-locked)`. A missing proxy or unprovable strict lock refuses
the step before author startup.

### Organization GitHub connections (`8d4d3a64`)

**Affected.** Deployments applying commit `8d4d3a64` or a descendant that use an existing GitHub
App without OAuth during installation or with a Setup URL instead of the organization callback.

**Actions.** In the instance GitHub App's settings, enable **Request user authorization (OAuth)
during installation**. GitHub disables the Setup URL in this mode. Set the first user-authorization
Callback URL to `<WEB_URL>/github/install/callback`; preserve any other callbacks needed by the App.
Keep the App's client ID, client secret and private key configured in the platform. The web and API
URLs must use HTTPS and belong to the same GitHub host family; the gateway verifies the App's slug
through `GET /app`. The manifest creates a private App: an operator who wants installations on
other GitHub accounts changes its installation availability to **Any account**.

The standard migration deploy adds the nullable, indexed installation-to-organization link with
`ON DELETE SET NULL`. Existing installations remain unlinked and available across organizations.
Platform admins link or unlink installations through the installation editor; the confirmation
shows the count of existing repositories whose teams belong to another organization.

**Verification.** An organization admin connects a new, unregistered installation from the
organization's GitHub section and confirms the OAuth callback. A registered installation cannot
be claimed again; a platform admin changes its link instead. A callback without organization
state returns to the existing admin installation form. Existing repositories continue working
after linking, including repositories owned by teams outside the linked organization. Links scope
only new imports and installation changes, not runs. See [GitHub App setup](./github-app-setup.md#connecting-an-organization)
for the self-service flow and its limitations.

---



### UN-27. Team spend caps: billing-team scope for repository-less runs, assistant gating, notices

**Affected.** Deployments that run templates, service-principal launches or automations with no
repository (connection-less runs) while TEAM-scope credentials, agents or settings exist for the
team the launch is billed to, that set a team monthly budget, or that use the in-app assistant
with team caps.

**Fix commit.** `this PR (see the merge commit)`; migration `20261114100000_team_budget_notices`.

**Actions.**

- Apply `yarn db:deploy` before starting the updated worker and gateway. The migration creates the
  `TeamBudgetNotice` table the budget notices claim rows in.
- A connection-less run now resolves its billing team's TEAM-scope credential, agent versions and
  settings, and takes its run-start pins (settings, skill revisions, agent runtimes, harness
  profiles) at that team. A team's own provider key now pays for such runs, where the organization
  or GLOBAL key did before. Review TEAM-scope credentials and agents that were never exercised by
  repository-less runs. Runs started before the update keep the pins they took.
- A user who is a member of exactly one active team has the in-app assistant counted toward, and
  stopped by, that team's monthly cap; a cap of 0 stops it. An assistant model with no catalog price
  is refused while the team has a cap. Add the price or raise the cap if assistant use should
  continue.
- Budget notices go only to a team with `Team.slackNotifyChannel` set and a Slack bot token that
  resolves; set the channel for each team that should be told.

**Verify.** `\d team_budget_notices` shows the table. A template run with no repository, billed to a
team, shows that team's agent and credential in its run trace.

### UN-29. Orchestration calls use per-call tokens minted by the worker

**Affected.** Deployments that ran the earlier orchestration token: the gateway signed one token
when an orchestration launched or restarted and passed it to the worker in the workflow input.

**Fix commit.** `this PR (see the merge commit)`.

**Actions.**

- Deploy the gateway and the worker together. The worker now mints a two-minute token for every
  gateway call from its own `CONFIG_ENCRYPTION_KEY`, and the gateway admits only that token. A new
  worker calling an old gateway, or the reverse, makes the orchestration child, message and cancel
  calls answer `401` until both run the new code.
- Orchestrations in flight resume once both run the new code: the worker ignores any token a
  workflow was started with and mints its own, so nothing needs restarting or relaunching.
- No configuration change and no credential rotation. The old tokens stop being accepted when the
  gateway is updated. A token stored in the history of an orchestration that started earlier is
  therefore inert; it expires with the orchestration's lifetime and is not a credential after the
  update.
- Gateway and worker must hold the same `CONFIG_ENCRYPTION_KEY` (and, during a key rotation, the
  same `CONFIG_ENCRYPTION_KEY_PREVIOUS` and version), as they already must to read stored
  credentials.
- Do not leave the two on different versions, even briefly, and treat a window of mismatch as lossy:
  - Orchestration intents recorded during it (spawns, messages, cancels) are **dropped, not resumed**.
    The apply step makes a single attempt, and a `401` from the gateway becomes a permanent notice on
    the orchestration, so a request the orchestrator made in the window is never retried once both
    sides match. Re-ask in the orchestration afterwards.
  - An orchestration that **finishes during the window can leave its children running.** The worker's
    child-cancel step treats a `401` as "already stopped" (the normal answer once an orchestration has
    ended), so it cannot tell a mismatch from a revoked token and cancels nothing. Cancel the children
    as runs, or cancel or end the orchestration again, once both run the new code.
  - The same silent non-cancel and dropped intents happen whenever gateway and worker disagree on
    `CONFIG_ENCRYPTION_KEY` or on its version (a half-finished key rotation, say): every worker call is
    refused with `401` and nothing in the worker reports it as an error.

**Verify.** A running orchestration still starts children after both are updated; a child call
made with a token from before the update answers `401 TOKEN_INVALID`.

### UN-30. A daily run-history sweep starts; it deletes finished runs once a retention is set

**Affected.** Every deployment, in that the schedule `auto-swe-run-history-prune` is created at
gateway start. It does nothing until an ADMIN sets `workflow.runRetentionDays` above `0`. The rest
of this entry applies only to a deployment that sets it.

**Fix commit.** `this PR (see the merge commit)`.

**Actions.**

- Leave `workflow.runRetentionDays` at `0` to keep every run, as before. To stop the schedule from
  existing at all, set `RUN_HISTORY_PRUNE_ENABLED=false` on the gateway.
- Before setting a value (30 days is the floor), know that a run past it is deleted for good, with
  its steps, traces, artifacts (object-store objects and filesystem files included), screenshot
  evidence and its public copies, recorded HTTP calls and human steps. Memory items, agent
  transcripts and the effects ledger survive without their link to the run. Ids kept elsewhere
  (`EvalCase.sourceRunId`, `KnowledgeItem.producerRunId`, audit-log rows) then point at nothing.
- Usage reports read from the daily rollup are unchanged. A day with no rollup is read from the
  traces, so run `AGENT_TRACE_ROLLUP_BACKFILL_DAYS` on the worker first if older days are not rolled
  up; a run with LLM spend and no rollup row is kept until that is done. Reports that read run rows
  directly lose the deleted window.
- Keep the value longer than any product-requirements (PRD) run can take to finish.
- Each worker must have the artifact backend that holds the old artifacts configured (the bucket, or
  `ARTIFACT_FS_DIR`), or runs with artifacts there are skipped and kept.

**Verify.** With a value set, the worker logs `run history sweep: deleted N finished runs older than
D days` after the next 05:17 UTC run (or `RUN_HISTORY_PRUNE_CRON`); with `0` it logs nothing.

---

### UN-31. Built-in workflows use `resetVisits` and `ciLoop@2`, and the Notion templates are merged (`this PR (see the merge commit)`)

**Affected.** Any deployment where the gateway or a worker can run different code from the rest,
even briefly; any deployment that calls `notion-content-draft` from an automation, schedule,
webhook or the API; any that launches `notion-content-brand-review`; any with a customised
`workflowAuthor` agent prompt.

**What changes.**

- The `four-eyes` and `consensus-review` templates reset the CI attempts budget with a new node
  field, `resetVisits`. The gateway syncs the built-in templates at start-up, so a gateway that runs
  first puts the new versions in front of an old worker, which ignores the field: after a fix that
  changed the code the CI loop keeps its old attempt count and can stop early. A run that started on
  a new worker and is replayed by an old one (a rolling deploy or a rollback) takes a different path
  and fails as non-deterministic.
- `ci-triage-and-fix` is appended as a new version that records its CI loop as `ciLoop@2`. The nodes
  are unchanged.
- `notion-content-draft` gains a `brandReview` input that defaults to on, and absorbs
  `notion-content-brand-review`. **Existing callers that never send `brandReview` now run a second
  agent, the brand reviewer, which adds model cost, write the reviewed text instead of the draft, and
  show the reviewed text in the approval.** Send `brandReview: false` to keep the old behaviour.
- An unmodified `notion-content-brand-review` that no automation, schedule, webhook or service
  principal refers to is archived at start-up and disappears from the picker. A copy an
  administrator changed, one in a running experiment, the default, and any that is referred to stay
  active and the start-up log warns; they receive no further updates. Runs and versions are kept
  and a team's own copy is never touched. A template an administrator reactivates is archived again
  at the next start-up.
- The `workflowAuthor` prompt describes macros and `resetVisits`. An installation whose prompt was
  edited keeps its edit and does not learn them.

**Actions.** Upgrade every worker before, or together with, the gateway, and drain old workers
before the new versions take work. If the gateway ran first, cancel and re-run any `four-eyes` or
`consensus-review` run started since. Repoint the automations, schedules and webhooks that name
`notion-content-brand-review` at `notion-content-draft`, then restart the gateway so the old row is
archived; set `brandReview` to false wherever the review is not wanted. To give a customised
`workflowAuthor` the new sections, re-apply the built-in prompt from the agent library.

**Verify.** `printenv COMMIT_HASH` in the worker container names a commit that contains
`resetVisits`; `notion-content-brand-review` shows as archived in the library; the
`notion-content-draft` launch form shows the `brandReview` toggle.

---

## 4. If you cannot tell

If you cannot establish which commit your workers ran, whether per-user credentials were on,
or whether anything logged command lines: rotate first, then clean up.

1. Rotate the PAT, every per-host PAT, and ask users to rotate their own tokens (UN-1 steps 1 and
   2); treat stored traces and transcripts as credential-bearing (UN-7). An App needs no rotation (see the quick reference for its caveat).
2. Rotate any provider `apiBase` token (UN-3).
3. Upgrade the worker to a build that contains `3200071c` and, on Kubernetes, apply the RBAC in
   `infra/kubernetes/workspace-namespace.yaml`.
4. Purge or redact audit entries and command-line records that match the patterns above, per
   your retention policy. If the logs are immutable or held for compliance, record that they
   contain credentials that have been revoked, and restrict who can read them.

---

## 5. How these notes are maintained

A change that needs an operator to act on a deployment that ran earlier code adds an entry here
in the same change. That covers rotating a credential, purging logs, running a migration by hand,
and changing configuration. An entry is keyed by the condition that makes a deployment affected and
by the SHA of the fixing commit. An entry states conditions and facts in the present tense, not a
history of the change; it is corrected by adding a note or a new entry, not by rewriting what an
operator may already have acted on.

---

### UN-24. Automation template kinds require the widened database constraint

**Affected.** Deployments whose `workflow_templates_kind_check` accepts only null or `review`.

**Fix commit.** Identified before its SHA is assigned by the migration
`20261112040227_automation_template_kind`; compare the source when commit ancestry is unavailable.

**Actions.** Apply `yarn db:deploy` before starting the updated gateway or running `yarn db:seed`.
The migration widens the CHECK constraint to accept `automation`. The built-in sync fills null
kinds on CI triage, PR feedback and Channel Task without changing explicit kinds or workflow versions.
Starting the gateway before applying the migration fails during that sync.

**Verify.** The gateway health endpoint returns 200. CI triage, PR feedback and Channel Task carry
`kind: "automation"` and have no hand-launch action; integrations and the run API still launch them.

---

### UN-26. Existing repository preview files become active configuration

**Affected:** A connected repository already contains `.auto-swe/preview.yml` on its trusted base
branch, has no connection `previewConfig` override, and uses UI verification or a browser-enabled
agent. Previously ignored files supply the preview recipe, including service images and commands.

**Action:** Review that file before running previews. Remove or rename a stray file if it is not
intended to configure previews, or set an explicit connection recipe to override it. Invalid files
fail preview resolution instead of behaving as an unconfigured repository.

**Source marker:** `resolveRepoPreview` in `packages/worker/src/lib/repoConfigResolver.ts` reads
`REPO_PREVIEW_FILE` when the connection recipe is unset.

---

### UN-28. Generic steps on `http_api`, `hubspot` and `mcp` connections, and `runTool` on `notion`, make real requests (`this PR (see the merge commit)`)

**Affected.** Deployments with a template that runs `readSource`, `writeOutcome` or `runTool` on an
`http_api`, `hubspot` or `mcp` connection, or `runTool` on a `notion` connection, and deployments
with an `http_api` connection.

**What changes.** Those pairs failed with `CONNECTOR_NOT_IMPLEMENTED` (UN-17), and before that
reported success without acting. They now send the request with the connection's stored token: an
`http_api` token goes to the origin of `config.baseUrl`, a `hubspot` token to HubSpot's CRM API.
A step whose input does not match its contract fails before any request, and an `mcp` result with
`isError: true` fails the step. An `mcp` `readSource` refuses tools the server did not annotate
read-only. Generic-step MCP writes appear as `MCP_TOOL` run effects. A template's input schema may declare an `http_api` or `hubspot`
connection field again. An `http_api` connection whose `config` does not satisfy the schema (an
https `baseUrl`, a valid `authType`, no unknown keys) fails its steps, and saving one that does
not is refused. An `http_api` row that has a stored token and no `baseUrl` must have its token
entered again when the `baseUrl` is added: a destination going from none to an origin counts as
moving the token, and the save answers `TOKEN_ORIGIN_CHANGE` otherwise. No migration is needed.

**Actions.** Before rolling out, review every template that uses those pairs: each now reads or
writes the external system, and a write is governed by the run's approval policy. Correct each
`http_api` connection's `config` (https `baseUrl`; `authType`, `authHeaderName`, `basicUsername`
and `defaultHeaders` only as documented in
[architecture.md](./architecture.md#10-limitations)) and confirm the stored token belongs to that
origin; for a row with a token and no `baseUrl`, send the token again with the `baseUrl`.

**Verify.** A run of each such template makes the expected call, and the run's HTTP capture shows
the request to the `baseUrl` origin.

### Team members require organization membership backfill

**Affected.** Deployments with team memberships whose users have no membership in the team's
organization.

**Fix commit.** Identified before its SHA is assigned by migration
`20261112180000_team_member_organizations`; compare the source when commit ancestry is unavailable.

**Actions.** Run `yarn db:deploy` before starting the updated gateway. The migration inserts missing
`ORG_MEMBER` rows without changing existing organization roles. It is idempotent and leaves HNSW
indexes unchanged. Review the resulting organization access: existing team members gain organization
membership. Sign-up and platform user-invite default-team enrollment also ensure organization
membership transactionally and preserve existing roles. Organization removal does not cascade to teams.

**Verify.** Every existing team member has an organization membership for that team's organization
immediately after the migration; a later organization removal can leave a team membership behind.

### Trusted organizations also approve team invitations

**Affected.** Deployments with `Organization.trustedInvites` enabled on any organization.

**Fix commit.** Identified before its SHA is assigned by the shared `inviteUser` helper and
`POST /api/v1/teams/:id/members/invite`; compare the source when commit ancestry is unavailable.

**Actions.** Review the organization's team leads and team admins before deploying the gateway.
Trust covers their team invitations as well as organization-admin invitations while the organization
is active. Clear `trustedInvites` through `PATCH /platform/organizations/:orgId` before upgrading
if those inviters must not approve new accounts. Platform ADMIN invitations approve regardless of trust.

**Verify.** An invitation from a team lead in an active trusted organization records approval source
`team_lead`. With trust cleared, that invitation creates an inactive account in the approval queue.
Existing approved accounts are not deactivated by clearing trust.

## Docker deployments whose worker addresses HAProxy or the socket directly

**Fixed by:** `fed5612afdb2cf5fa6e2a443776a66b7be72f01b`.

**Affected:** custom Docker compose deployments whose worker's `DOCKER_HOST` names HAProxy or the
host socket rather than `docker-policy-broker`. Identify the required build by the presence of
`packages/docker-broker/src/server.ts` and `assertDockerBroker` in worker startup.

**Action:** add/build the `docker-policy-broker` service and its private `docker-broker-state`
volume from the app/prod compose definitions. Connect worker and broker on one internal network,
broker and HAProxy on a different internal network, and remove every worker route to HAProxy or
the host socket. Set `DOCKER_HOST=tcp://docker-policy-broker:2375`. Publish neither API port.
Keep HAProxy's socket mount and root user; its read-only filesystem, dropped capabilities and
no-new-privileges remain required.

Configure `DOCKER_BROKER_ALLOWED_IMAGES` for custom/private executor, service and git-helper
repositories. Helper images match the exact `WORKSPACE_METADATA_BLOCK_IMAGE` reference; match
`WORKSPACE_RUNTIME` on broker and worker. Preserve the broker state volume across upgrades;
existing containers/volumes without its private label are deliberately not adopted. Drain and
remove old workspaces before cutover. Use one broker per daemon/state volume, not active replicas.
Pin `APP_IMAGE_DOCKER_BROKER` with the other application images. See
[deployment](./deployment.md#0-what-youre-deploying) for limits and repository-pattern syntax.

The worker refuses startup without the broker's signed denial probe. Only direct-socket local
development may explicitly set `DOCKER_BROKER_REQUIRED=false`; it logs that policy protection is
disabled. Broker bootstrap retries transient upstream failures without serving before ownership
reconstruction; invalid state or permanent upstream policy failures stop it.

## Kubernetes workers without workspace Pod admission resources

**Fixed by:** `fed5612afdb2cf5fa6e2a443776a66b7be72f01b`.

**Affected:** Kubernetes deployments without the `<workspace-namespace>-pods`
ValidatingAdmissionPolicy and Deny binding, or without the worker's named-resource read grants.
Identify the required worker by `assertWorkspaceAdmission` in
`packages/worker/src/lib/workspaceBackend/kubernetes/ready.ts`.

**Action:** use Kubernetes 1.30+ and apply both
`infra/kubernetes/workspace-namespace.yaml` and `infra/kubernetes/workspace-admission.yaml`,
adjusting the namespace and worker ServiceAccount references together, or upgrade the Helm chart.
The installer needs cluster-scoped admission and RBAC installation privileges. The worker receives
only `get` on its named policy, binding and namespace; its namespaced workload permissions stay
unchanged. Helm also grants `get` on the configured RuntimeClass when required. Do not grant it
policy mutation rights.

Keep PodSecurity `restricted`. Root/capability-adding preview services retain their existing
namespace-exception requirement. With `K8S_REQUIRE_RUNTIME_CLASS=true`, label the namespace
`asw/required-runtime-class=<K8S_WORKSPACE_RUNTIME_CLASS>`; Helm's
`workspaces.requireRuntimeClass=true` does this when creating the namespace.
For existing namespaces (`workspaces.createNamespace=false`), maintain the labels yourself.
Optional `workspaces.serviceAccountName` designates one additional allowed account; default stays
allowed. Pod Secret env references must name `<pod-name>-env`; do not retain unrelated Secrets in
this namespace. CEL cannot verify their owner UIDs or prevent a deleted pod name being reused
while its Secret awaits garbage collection.

The boot check defaults on. Only explicit `K8S_REQUIRE_ADMISSION_POLICY=false` (Helm
`workspaces.requireAdmissionPolicy=false`) skips it with a warning for local development.
That opt-out does not remove chart-rendered admission rules. See
[Kubernetes Helm](./kubernetes-helm.md#limitations) for remaining limits.

## Template runs take the ticket ID only from `payload.ticketId`

**Fixed by:** `<fixing-commit-sha>`.

**Affected:** API and CLI callers of `POST /api/v1/workflow-templates/:id/runs` that relied on the
launch `label` being used as the ticket ID when `payload.ticketId` was omitted. The label no longer
supplies the ticket ID.

**Action:** send `payload.ticketId` explicitly. A run launched without it is synthetic: it reads no
tracker context and posts no ticket comments, and its branch and workflow ID are built from the
platform-generated ID rather than the ticket's.

## Limitations

- **A SHA identifies code, not your deployed image.** The comparison in §1 holds only if your
  image really was built from the commit you think. An image built without the build arguments
  reports `unknown`.
- **The notes cannot tell you whether anyone read your logs.** They tell you where a value was
  recorded and how long it is good; whether it was used is a question for your own audit trail,
  on GitHub as well as in your cluster.
- **They cannot enumerate your log sinks.** Load balancers, managed control planes, SIEM
  forwarders, backups and host agents are yours to check.
- **How long your deployment ran each build is unknown.** The start commits in UN-4 date the code,
  not your rollout; only your own deployment records say which build ran when.
- **Host-level capture of git inside a workspace is standing.** No fix removes the header from
  git's argument list there; whether your audit pipeline records it is yours to check.
- **The container-step item has no commit cited.** It is identified by the code marker in UN-4,
  which you check in your build's source.
- **The fixes narrow where a value travels; they do not remove every copy.** What remains is
  listed in the Limitations of [`architecture.md`](./architecture.md) and
  [`package-registries.md`](./package-registries.md).
- **Some host behaviour is not verified here.** Whether your Docker version records exec commands
  in its event stream and which consumers you run, whether your network exposes the registry proxy,
  what your log pipeline does to an encoded command line, and whether the lingering process of
  UN-6 occurred, are properties of your environment.
- **They cannot tell you what a leaked token did.** For an App installation token, which has the
  installation's full permissions, the only record is GitHub's audit log.

---

### Workspace commits skip repository hooks and global git config; steps record their base first (`this PR (see the merge commit)`)

**Affected.** Deployments whose repositories rely on a commit hook running inside the agent
workspace (a `pre-commit` formatter or `lint-staged`, a `commit-msg` check, anything wired through
husky or `core.hooksPath`) for the commits the platform makes; deployments whose workspace image or
repository requires signed commits (`commit.gpgsign=true`) or sets `core.autocrlf`, a commit
template or another commit-time default in the global or system git config; and deployments that
read the scanned diff of a pushed change for binary files.

**What changes.** Every implementer step (`executeImplementation`, the CI, review and gate fix
sessions) and the merge-conflict resolver now commit with hooks off and push the committed sha
(`<sha>:refs/heads/<branch>`), as the steps with `allowedPaths` or the test-integrity guard already
did. These commits also ignore the global and system git config (the commit identity is passed
explicitly) and force `commit.gpgsign=false`, so a commit is never signed and no image-level
`core.autocrlf`, `commit.template` or similar default applies to it; a repository or host that
rejects unsigned commits rejects these. The merge-conflict resolver additionally rewrites the
repository config from an allow-list and deletes `.git/info/attributes` before each merge, so a
`merge.<name>.driver`, filter or attribute left in a workspace does not run. The base the diff is
read against is recorded before the agent runs and before the repository's setup command, so a
step whose starting commit cannot be read now fails non-retryably before the paid session
(`DIFF_BASE_UNREADABLE`). The hooks that no longer run on a workspace commit are the repository's
own; files a hook would have reformatted at commit time are committed as the agent left them.
`CodeResult.diff` carries a file that is binary by name (an extension such as `png`, `jar`, `so`,
`pdf`, `sqlite`, `onnx`, `pkl`, `keystore`) or, for a name that does not claim to be text, by an
executable or archive header (ELF, Mach-O, PE, WebAssembly, ZIP, gzip) as its header and its
printable strings (ASCII and UTF-16), not its bytes. A file that is UTF-16 text is carried decoded
as UTF-8. Any other file is carried whole, and one that contains a NUL byte is refused by the
security gate (`SECURITY_GATE_FAILURE`, category `hidden-content`); add the path of a file that
must hold a NUL byte (a test fixture, a data file with a tool-fixed name) to the setting
`workspace.nulAllowedPaths`, or store UTF-16 text as UTF-8 with `working-tree-encoding` in
`.gitattributes`. `mergeBranches` no longer runs the repository's setup command, and an agent run
reads its base before it. `headSha` is the pushed commit.

**Actions.** Move any formatting or validation a hook performed into the repository's test or gate
command (`gateCommands`), where it runs before the commit. If a host requires signed commits, use
its own signing mechanism (a bot App) rather than the workspace's git config. Name a committed
binary for what it is, or list its path in `workspace.nulAllowedPaths` at `/admin/platform-settings`
(a path listed there is no longer read line by line). Committed executables (`.so`, `.dll`, `.jar`,
`.wasm`) are not reviewed by the gate: send them to a reviewer with CODEOWNERS. No migration, no
credential rotation.

**Verify the fix is running.** A commit the platform made in a workspace did not run the repository's
`pre-commit` hook, and a pushed branch tip equals the run's reported `headSha`.

---

### Shell audit prune now deletes rows of archived templates (`this PR (see the merge commit)`)

**Affected.** Deployments with a cron or script that calls `POST /api/v1/platform/shell-audit/prune`.

**What changes.** The endpoint used to answer `deleted: 0` and remove nothing. It now deletes
`WorkflowShellAudit` rows older than `days` (default 90) whose template version belongs to a template
with status `ARCHIVED`, and writes an audit-log entry. Rows of ACTIVE and DRAFT templates are never
touched. The response is `{ data: { deleted, olderThanDays, dryRun } }`. No migration.

**Actions.** If you keep shell audit rows as a permanent record, stop the cron or lengthen `days`.
Call it with `dryRun=true` first to see the count; the Audit log page has the same preview and a
confirmed delete.

**Verify.** `POST /api/v1/platform/shell-audit/prune?days=90&dryRun=true` returns the number of rows
that would go and deletes none.

---

### Node clients in workspaces use the egress proxy (`this PR (see the merge commit)`)

**Affected.** Deployments with the egress proxy configured whose repositories' Node code (global
`fetch`, `node:http` and `node:https`, axios) reaches hosts outside the team or baseline allowlist,
or hosts on private addresses, including under the `open` policy.

**What changes.** A workspace that receives the egress proxy variables also receives
`NODE_USE_ENV_PROXY=1`, so Node's `fetch` and, from 24.5 (22.21 on the 22 line), `node:http` and
`node:https` go through the proxy. They are held to the team and baseline allowlist where one
applies, and refused for private-address destinations (the proxy refuses them even with an empty
list); before, they connected directly under `open`. curl and pip already behaved this way. The
egress proxy's own host is added to `NO_PROXY`, so a client that applies `HTTP_PROXY` itself (an
old axios) is not refused by Node. This is not an environment-variable or migration change.

**Actions.** Add the public hosts such code needs to the team allowlist. A destination on a private
address cannot be reached through the proxy.

**Verify.** A Node `fetch` to an allowlisted host succeeds and to an unlisted host is refused.

---

### The team role alone decides team-scoped actions

**Affected.** Every deployment. Two groups of people change: a user whose platform role is `ENGINEER`
and who is `LEAD` or `ADMIN` of a team gains access, and a user whose platform role is `LEAD` and who
is only an `ENGINEER` (or no member) in a team loses access to that team's actions.

**Fix commit.** Identified before its SHA is assigned by the route test
`packages/gateway/src/routes/teamRoleFloor.test.ts`; compare the source when commit ancestry is
unavailable.

**What changes.** Routes that act on a team's work no longer ask for a platform `LEAD` role on top of
the team role. The team role decides: member and team management, service principals, repository
dependencies, PagerDuty tests and onboarding, workflow templates (create, edit, generate, refine,
review, promote, webhook and signing secrets), epics, PRD runs, campaigns, team review presets, the
Slack **Approve** button (a `LEAD` or `ADMIN` of a team that owns the run) and the add-member user
lookup (a `LEAD` or `ADMIN` of any active team). A team `LEAD` can now invite users: an organization
with `trustedInvites` on approves those accounts at once, any other creates them inactive. Each
invitation sends a sign-in email, and an address that already has an account answers `409`; the
route has no rate limit of its own. The
platform `LEAD` role still gates platform settings, the global review presets are platform
`ADMIN` only, and the organization-scoped error baselines still decide by organization membership.
A team `ADMIN` can now author shell, container and gate-command steps and run repository
onboarding without a platform `LEAD` role, because team `ADMIN` was always the check that decided
it and the platform floor in front of it is gone. The template webhook `canManage` flag in
`GET /automations` follows write access to the template alone. A caller who leads no
team can no longer ask `POST /workflow-templates/validate` without naming a team (`403`), and
`GET /workflow-templates/generate/jobs/:jobId` takes only the `wfauthorjob-` ids the generate route
mints. Any signed-in caller who holds a UUID can learn from a `404` against a `403` whether a
repository, connection or edge exists, and an ORG_ADMIN of a repository's organization passes the
PagerDuty test and dependency routes. A run that no team owns (a service principal's run, or one
controlled only through its launcher) can be approved from Slack only by a platform `ADMIN`.

**Actions.** List who gains and who loses before deploying, and decide whether each should:

```sql
-- Gains: platform ENGINEER who leads or administers an active team.
SELECT u.email, t.slug, m.role
FROM users u
JOIN team_memberships m ON m.user_id = u.id
JOIN teams t ON t.id = m.team_id AND t.is_active
WHERE u.is_active AND u.role = 'ENGINEER' AND m.role IN ('LEAD', 'ADMIN');

-- Loses everywhere: platform LEAD who leads or administers no active team.
SELECT u.email
FROM users u
WHERE u.is_active AND u.role = 'LEAD'
  AND NOT EXISTS (
    SELECT 1 FROM team_memberships m JOIN teams t ON t.id = m.team_id AND t.is_active
    WHERE m.user_id = u.id AND m.role IN ('LEAD', 'ADMIN')
  );

-- Loses on one team: platform LEAD who is only an ENGINEER in a team they belong to.
SELECT u.email, t.slug
FROM users u
JOIN team_memberships m ON m.user_id = u.id AND m.role = 'ENGINEER'
JOIN teams t ON t.id = m.team_id AND t.is_active
WHERE u.is_active AND u.role = 'LEAD';
```

To keep a person from a power, change their team role. To stop team leads approving invited
accounts, clear `trustedInvites` through `PATCH /platform/organizations/:orgId`. No migration, no
credential rotation.

**Verify.** A user with platform role `ENGINEER` and `LEAD` of a team can add a member to that team
and gets `403` on a team they do not lead. A user with platform role `LEAD` and `ENGINEER` in a team
gets `403` `Requires LEAD role in this team` on that team's member routes.

---

### Onboarding draft egress follows the seeded agent's content (`this PR (see the merge commit)`)

**Affected.** Deployments that use the egress proxy under the `restricted` or `blocked` policy
where `repo-onboarder` was overridden at team, organization, channel or workflow-template scope, or
where its GLOBAL head version has a different system prompt, tool list, skill refs, MCP connection,
runtime, harness profile or model inheritance (`inheritsModelFrom`) than the seeded one, or where
a run started while an override named a non-default runtime. A deployment on the `open` policy is
unaffected: the draft's added hosts are not applied there.

**What changes.** The wider allowlist for the `repo-onboarding` draft workspace used to follow the
agent key. It now follows the resolved agent definition: only a GLOBAL `repo-onboarder` with the
seeded content qualifies (tool keys and skill refs compare as sets), and the run's loop must be the
default one, so a runtime pinned at run start refuses even after the override that set it is gone. A
change of model, credential or reasoning alone does not disqualify it. A run that is refused keeps
its normal egress policy (nothing added from `onboarding.draftEgressHosts`, registries or tool
downloads), so its package installs can start failing with a refused host, and the worker logs
`onboarding draft egress refused` with the first condition that differed. A widened workspace also
runs only the definition it was widened for: if the agent resolves to a different one during the
run, the node fails without retry. No migration or environment-variable change.

**Actions.** Delete the override, or save a new version of the GLOBAL agent with the seeded
prompt, tools and bindings (a new version with that content qualifies again), and start a new run
(a pinned runtime is fixed for the run that recorded it). Otherwise give the draft the hosts
another way, which depends on the team's egress policy: under `restricted`, add the
package-registry and download hosts to the team allowlist; under `blocked` the draft keeps git and
platform access but gets none of the added hosts, and the team list is not used, so change the
team's policy or restore the seeded definition.

**Verify.** The head GLOBAL version of `repo-onboarder` has the seeded prompt, tools and bindings
(no MCP connection, runtime, harness profile or model inheritance), and no team, organization,
channel or workflow-template override exists for it; a new draft run's package install succeeds.

---

### Onboarding draft egress requires a trusted model credential (`this PR (see the merge commit)`)

**Affected.** Deployments that use the egress proxy under the `restricted` or `blocked` policy
where the provider credential the `repo-onboarder` model resolves to is TEAM or ORGANIZATION scope
and carries a custom `apiBase`. The credential is the one pinned on the agent (`Agent.credentialId`)
when one is set and usable for the run; a pin that is missing, belongs to another provider or is out
of scope falls back to the cascade with a warning. Otherwise it is the first match of the TEAM, then
ORGANIZATION, then GLOBAL cascade. A
deployment on the `open` policy is unaffected: the draft's added hosts are not applied there.

**What changes.** The wider allowlist for the `repo-onboarding` draft workspace now also depends on
the model's credential. It is granted only when that credential is GLOBAL scope, or TEAM or
ORGANIZATION scope with no custom `apiBase`, because a team-scoped endpoint could point the model
at a server the team controls. A non-GLOBAL credential with a custom `apiBase` refuses the grant,
and the worker logs `onboarding draft egress refused: the model's credential is not global and names
its own endpoint, or its scope is unknown` with the condition `credentialScope`. The run then keeps its normal egress
policy, so its package installs can start failing with a refused host. A custom provider at TEAM or
ORGANIZATION scope no longer qualifies; the same provider at GLOBAL scope does. This tightens the
earlier entry's statement that a change of credential alone does not disqualify a draft run: a
credential now disqualifies it unless it is GLOBAL scope, or TEAM or ORGANIZATION scope with no
custom `apiBase`; a model or reasoning change alone still does not. If the credential's scope or `apiBase` changes between the check and a later resolution in the
run, the draft node fails without retry (`ONBOARDING_AGENT_CHANGED`). No migration or
environment-variable change.

**Actions.** Under `restricted`, add the package-registry and download hosts the draft needs to the
team allowlist, move the credential to GLOBAL scope, or drop its `apiBase` if it only restated the
provider default. Under `blocked` the team list is not used, so change the team's policy, move the credential to
GLOBAL scope, or drop its `apiBase` if it only restated the provider default. Then start a new run.

**Verify.** In `/models`, the credential for that provider at the team's scope has no custom
`apiBase` (or it lives at GLOBAL scope), and a new draft run's package install succeeds. If an
install is still refused, the worker log for that run should show no `credentialScope` refusal from
`onboarding draft egress refused`.

---

### MCP admin read tools need the `mcp:admin` scope (`this PR (see the merge commit)`)

**Affected.** Deployments where users connected MCP clients (a coding agent or an editor) that use the
admin-tier tools `list_agent_library`, `list_agent_versions`, `list_skills` or `get_budget_report`.
Those clients hold a consent that predates the fix, and it does not include `mcp:admin`.

**What changes.** The four tools need the `mcp:admin` scope. A consent without it leaves them out of
`tools/list` for that client, and nothing errors: the client stops offering the tools, and a call to
one by name gets the ordinary unknown-tool error. The other MCP tools are unaffected. A data
migration appends `mcp:admin` to the scopes stored on each registered OAuth client that holds both
`mcp:read` and `mcp:write`, so an app registered before the fix can ask for it; a client registered
for less is left alone. Consent is the only switch: there is no operator setting
that turns the scope on, and each route's role check still decides who may read the data.

**Actions.** Each affected user re-authorizes the client and ticks **Admin read** on the consent
screen; the option is unticked by default. A client only asks for the scope if its authorization
request names it, so a client configured with a fixed scope list (for example
`codex mcp login auto-swe --scopes …`) must add `mcp:admin` to that list. A device-flow client must
request `mcp:admin` too, and the user approves it on `/device`, where the scope is listed with a
warning. No server-side change is needed beyond applying the migration (`yarn db:deploy`).

**Verify.** A client re-authorized with **Admin read** lists `list_skills` in `tools/list`; a client
authorized without it does not.

### Jira or Linear deployments that want project-limited ticket reads (`<fixing-commit-sha>`)

**Affected.** Deployments whose tracker is Jira or Linear and that want a launcher's ticket reads
limited to some projects or teams. A deployment that keeps the default is unaffected: an empty
`github.trackerAllowedProjectKeys` leaves reads unrestricted, as before.

**What changes.** Nothing changes until an admin sets the setting. It is new, and it defaults to
empty.

**Actions.** To limit reads, an ADMIN sets `github.trackerAllowedProjectKeys` at TEAM or ORGANIZATION
scope (or globally) to the Jira project keys or Linear team keys the team should read, for example
`PAY` and `ENG`. A ticket whose key is not listed then reads as not found. A launch with no git
repository resolves the list at the launching template's team and organization; a global template
has no team, so set the list globally if such launches should be limited too. The
list does not restrict Jira or Linear writes. No migration and no environment-variable change.

**Verify.** `GET /api/v1/tickets/preview` for a ticket outside the list answers as not found, and for a
ticket inside it returns the ticket.

### Jira or Linear deployments that set `github.trackerAllowedProjectKeys` (`<fixing-commit-sha>`)

**Affected.** Deployments whose tracker is Jira or Linear and that set `github.trackerAllowedProjectKeys`
at any scope. An empty list is unaffected.

**What changes.** The list now also gates Jira and Linear writes: a run's lifecycle comment or status
transition, and the worker's ticket comment, is skipped for a ticket whose project is not listed, and
the run continues. A connection-less launch with no team on its template also resolves the list at the
launcher's teams. A deployment that relied on writes to out-of-list tickets stops getting them.

**Actions.** Add to `github.trackerAllowedProjectKeys` every Jira project key or Linear team key whose
tickets runs should keep commenting on and moving. No migration and no environment-variable change.

**Verify.** A run on a ticket inside the list receives its lifecycle comment. A run on a ticket outside
it posts no comment and logs `Tracker sync skipped`.

---

### Plugins: the agent binding becomes a list, and hooks and team enablement are per plugin (`95c23b9`)

**Affected.** Any deployment that upgrades across migrations `20261117200000_plugins` and
`20261117200001_plugin_skill_deactivation`. In a deployment that ran earlier code with an agent bound
to a harness profile, every such binding is converted in place and the actions below apply to it.

**What changes.** `agents.harness_profile` (one profile name) is replaced in place by
`agents.harness_profiles` (a list of names): a bound name becomes a one-element list, an unbound agent
an empty list, and the old column is dropped. There is no fallback to it. Older code that reads a whole
agent row fails on the missing column; older code that selects only some columns sees no plugin list,
so an agent it runs has no plugins. The migration also adds the hook switch
(`harness_profiles.hooks_enabled`, default true, so each existing profile keeps hooks on as it was
approved), the profile tracking columns, the `marketplace_sources` and `plugin_enablements` tables, and
the projection columns on `skills`. The second migration adds one nullable column,
`skills.plugin_deactivated_at`, with no backfill. A disable stamps the rows it switches off with it, and
a re-enable reactivates only the stamped rows.

Runs in flight when the upgraded code starts keep their pins. A pin written by earlier code lists agent
keys under `verified`, which exempts nothing under the upgraded code, so each team-scoped binding of such
a run is checked against enablement on its next resolution. A team that still has the plugin enabled is
unaffected.

The migration creates no team enablements. A team-scoped agent bound to a plugin therefore fails its
runs with `PLUGIN_NOT_ENABLED` until a team admin enables that plugin for the team. A platform-wide
binding needs no enablement.

Skills projected from a plugin are managed by that plugin from the upgraded gateway onward: their text
changes only by accepting a plugin version, the skill API refuses a hand edit with
`SKILL_PLUGIN_MANAGED`, and disabling the plugin deactivates them. Re-enabling reactivates the rows a
disable stamped.

**Actions.**

1. Upgrade the gateway and the worker together, in one deployment step. Do not run old and new code
   side by side against the migrated database.
2. Existing profiles stay hooks ON: the upgrade switches none of them off. Review each approved plugin's
   hook switch on the Plugins page (`/admin/harness-profiles`) and switch hooks off where they should
   not run. With hooks off, the worker also omits a plugin's frontmatter hooks, monitors and LSP
   servers, not only `hooks/hooks.json` and the hooks of `plugin.json`.
3. For each team with a team-scoped agent bound to a plugin, a team admin enables that plugin in the
   team's Plugins section, or with `PUT /api/v1/teams/:teamId/plugins/:name`. Until then those runs fail
   closed. The plugin's details list the bound agents, with the stranded ones marked.
4. Optional environment variables, read at gateway startup: `MARKETPLACE_SYNC_ENABLED` (default `true`)
   and `MARKETPLACE_SYNC_CRON` (default `53 5 * * *`, UTC) for the marketplace check. Profile update checks
   run on the skill-source schedule (`SKILL_SOURCE_SYNC_ENABLED`, `SKILL_SOURCE_SYNC_CRON`), so turning
   that sync off stops them as well.

**Verify.** The agent library shows each agent bound before the upgrade with the same profile name in its
list. A run of a team-scoped agent bound to a plugin completes once the plugin is enabled for that team,
and its `agent.plugin_hooks` event records the hook switch the run used.

### A global template named `Planned Run` stops the platform from starting (`this PR (see the merge commit)`)

**Affected.** Deployments with a GLOBAL workflow template (no team) named `Planned Run` that the
platform did not create: its origin is anything other than `system:planned-run`, such as a template
an administrator or a bundle made under that name. Deployments with no such template are
unaffected, including those where the platform created the row itself.

**What changes.** Approved [run plans](./run-plans.md) start their run on a hidden system template
of that name. The sync that runs at gateway startup used to leave a same-named template it did not
own alone and log a line, so plans failed only when a person approved one. It now throws, naming
the conflicting template, and the gateway does not start until the conflict is gone. The existing
template is never edited or appended to. No migration or environment-variable change.

**Actions.** Rename the template, or delete it if nothing uses it (a renamed template keeps its
versions and runs), then restart the gateway. The sync creates the platform's own `Planned Run`
template on that start.

**Verify.** The gateway starts. A GLOBAL template named `Planned Run` exists with origin
`system:planned-run`, and approving a plan launches a run.

---

### Deployments that set `github.trackerAllowedProjectKeys` (`<fixing-commit-sha>`)

**Affected.** Deployments that set `github.trackerAllowedProjectKeys` at any scope. The setting is renamed
to `tracker.allowedProjectKeys` and moves to a new `tracker` group (Issue tracker). Its behaviour is
unchanged.

**What changes.** The key is renamed. A migration rewrites the stored setting rows and the permission grants
that name the old key to the new one, so the list and its grants carry over.

**Actions.** None. No manual step and no environment-variable change is needed.

**Verify.** Open Admin → Platform settings (`/admin/platform-settings`) → Issue tracker. The allowlist
setting shows the same project keys or team keys the old setting held.

---

### Jira or Linear deployments that set `tracker.allowedProjectKeys` (`<fixing-commit-sha>`)

**Affected.** Jira or Linear deployments that set `tracker.allowedProjectKeys` at any scope, and deployments that run PRD workflows against Jira or Linear. A PRD run is checked only when the list is non-empty.

**What changes.** The migration adds a nullable `tracker_scope_contexts` column to `run_inputs` and runs on deploy with nothing to do by hand. A launch with no repository and no template team now records the contexts the list resolves at: a service principal launch resolves at its own team, and an organization member with no team of their own resolves at that organization, where each used to resolve at `GLOBAL`. PRD epic and story creation in Jira or Linear now requires the target project key to be on the list. A refused create creates no issues, and the run continues with a warning on the `createTrackerItems` step.

**Actions.** Add the PRD target Jira project keys and Linear team keys to `tracker.allowedProjectKeys` (Admin → Platform settings → Issue tracker), at the scope the PRD runs resolve. No migration and no environment-variable change is needed.

**Verify.** Run a PRD workflow against a listed project and check that its epic is created in the tracker. A refusal shows as a warning on the `createTrackerItems` step and names the project key.

---

### Team attention, budget requests and nudges need the migration `20261117500000_team_attention`

**Affected.** Every deployment that runs the gateway from a commit containing the migration
`20261117500000_team_attention`.

**Fix commit.** Identified before its SHA is assigned by the migration
`20261117500000_team_attention`; compare the source when commit ancestry is unavailable.

**Actions.** Apply the migration before starting the updated gateway or worker. The gateway image's
entrypoint runs `prisma migrate deploy` before it starts, and the Helm migrate Job runs it before any
new pod of the release starts, so those deployments apply it automatically. Only an operator who runs
migrations by hand needs to run `yarn db:deploy`. The migration creates the tables
`failure_assignments` and `team_budget_requests`, and adds the nullable column
`workflow_human_steps.last_nudged_at`. `team_budget_requests` carries a partial unique index that
allows one pending request per team, and a `CHECK` that a reason is 1 to 500 characters. The
migration changes no existing row and leaves the HNSW indexes alone. Starting the gateway before it
is applied fails every request that reads the new tables, including the desk and the human-step
lists, because those reads select every column of `workflow_human_steps`.

**Verify.** The three objects exist:

```sql
SELECT to_regclass('public.failure_assignments') AS failure_assignments,
       to_regclass('public.team_budget_requests') AS team_budget_requests;
SELECT column_name FROM information_schema.columns
WHERE table_name = 'workflow_human_steps' AND column_name = 'last_nudged_at';
```

Both `to_regclass` values are non-null and the column query returns one row.

---

### Launched run plans are scrubbed after 90 days by default (`this PR (see the merge commit)`)

**Affected.** Deployments that have launched [run plans](./run-plans.md). The retention applies to every
launched plan older than the period: the sweep scrubs up to 200 plans per run until the backlog
clears.

**What changes.** An additive migration, `20261118000000_run_plans_scrubbed_at`, adds `scrubbed_at` to
`run_plans`, with a CHECK and a partial index; `yarn db:deploy` applies it. The setting
`runPlans.launchedRetentionDays` defaults to 90. The plan sweep, scheduled every 15 minutes by default,
replaces the goal and the plan body of each launched plan older than the period with empty values and
sets `scrubbed_at`. The scrub is irreversible. The run's own records (the work request description, the
run's spec snapshot and the agent traces) are not touched.

**Actions.**

1. To keep launched plans, set `runPlans.launchedRetentionDays` to `0` at GLOBAL scope, or to a longer
   period, in `/admin/platform-settings` before the first sweep after upgrading (sweeps run every 15 minutes by
   default, so do this before or together with the upgrade). The other way to stop
   the scrub is to disable the sweep with `RUN_PLAN_SWEEP_ENABLED=false`.
2. To shorten the period, set a smaller value of `runPlans.launchedRetentionDays`.

**Verify.** After the sweeps have run, `GET /api/v1/run-plans/:id` for a launched plan older than the period
answers `scrubbed: true` and `intent: ''`, and plans inside the period are intact. The count
`SELECT count(*) FROM run_plans WHERE scrubbed_at IS NOT NULL` should match the number of
`run_plan.scrubbed` audit events; an audit write that fails is logged and not retried, so the count of
events can be lower.

---

### Bundle installs refuse the seeded origin and clear an agent's verified flag (`this PR (see the merge commit)`)

**Affected:** deployments where an installed bundle names `swe-starter` as its `metadata.source`
(`SELECT name, source FROM installed_bundles WHERE source = 'swe-starter'`), and deployments that
re-installed a bundle over an existing GLOBAL agent that was verified.

**What changes.** A bundle whose `source` is `swe-starter` is refused with a
`BundleIntegrityError`; only the platform's own seed may carry that origin. A re-install over an
existing GLOBAL agent now sets `isVerified` to `false` together with the replaced prompt, as it
already did for skills. Rows an earlier install wrote with `origin = 'swe-starter'` are not
changed, so they keep reading as seeded content, and agents already rewritten keep whatever
`isVerified` they carried. No migration. A bundle exported with `origin: 'swe-starter'` can no
longer be installed as exported: the content hash covers `source`, so rebuild the bundle under
another `source` (for example with the SDK's `defineBundle`) and sign it again if it was signed.

**Actions.** For each bundle the query returns that is not the platform's own, review the agents,
skills and templates it wrote (`origin = 'swe-starter'` but absent from the platform's seed),
and re-install the bundle under another `source` with `overwriteProtected`. No action if the
query returns nothing.
Agents a re-install already rewrote while verified keep `isVerified`; re-install the bundle to
clear it.

**Verify.** The query returns no rows for bundles you installed, and the agents the bundle ships
show as Unverified in `/agents`.

---

### Users who left an organization but kept team memberships (`<fixing-commit-sha>`)

**Affected.** Deployments where an organization membership was removed before this change. Removal
used to leave the person's memberships in the organization's teams, so a user can belong to a team of
an organization they are no longer a member of.

**What changes.** Removing an organization membership now removes the user's memberships in all of that
organization's teams in the same transaction, one audit row each. Memberships left by earlier removals
are not cleaned up. A cascade can leave a team with no ADMIN, shown as `needsAdmin` on its overview.

**Actions.** List team memberships whose user has no membership in the team's organization
(`team_memberships` joined to `teams` with no matching `organization_memberships` row), and remove them
through the team members API, or re-add the user to the organization where the access is intended.
Appoint an ADMIN for any team the overview flags.

**Verify.** The same query returns no rows, and removing a test user from an organization removes their
team memberships.

---

### Role enums are split and renamed; role-grantee settings grants are deleted (`this PR (see the merge commit)`)

**Affected.** Every deployment that ran code before this change, because the migration
`20261119000000_split_role_enums` rewrites stored role values. A deployment with rows in
`config_permissions` (settings grants) is also affected by the deletions below.

**What changes.** One shared `Role` type becomes three, and the organization role values lose their prefix:

| Column | Before | After |
|---|---|---|
| `users.role` | `ADMIN`, `LEAD`, `ENGINEER` | `PlatformRole`: `ADMIN` stays `ADMIN`; `LEAD` and `ENGINEER` become `USER` |
| `team_memberships.role` | `ADMIN`, `LEAD`, `ENGINEER` | `TeamRole`: `ENGINEER` becomes `MEMBER`; `LEAD` and `ADMIN` unchanged |
| `organization_memberships.role` | `ORG_ADMIN`, `ORG_MEMBER` | `OrgRole`: `ADMIN`, `MEMBER` |
| `config_permissions.role` | `Role` | `TeamRole` (`ENGINEER` becomes `MEMBER`) |

The API and the CLI carry the new names: a request that sends `ENGINEER` or `ORG_ADMIN` is refused, and
`GET /api/v1/teams/:id/overview` answers `viewerLevel: "member"` where it answered `"engineer"`. A token or session
minted before the upgrade keeps working: the platform role is read from the database on every request,
never from the token.

**Settings grants.** A role-grantee grant is now a TEAM-scope grant only (`CHECK (role IS NULL OR scope =
'TEAM')`), matched against the actor's role in the grant's team. The migration deletes every grant that
named a role, because it matched a platform role that no longer exists in that meaning, and every user
grant held by a user who was a platform `ENGINEER`, because it never took effect and would otherwise
switch on. User grants held by `LEAD` and `ADMIN` users are kept. The migration records both counts
with `RAISE NOTICE`, but `prisma migrate deploy` does not show notices and the default server log level
hides them, so **list the grants before upgrading**: `SELECT * FROM config_permissions WHERE role IS NOT
NULL OR user_id IN (SELECT id FROM users WHERE role = 'ENGINEER')` and keep the output.

**Rolling deploy.** Stop every old gateway and worker replica before running the migration. After it,
old code still writes `ENGINEER` (sign-up default, invites, default team membership) and those writes
fail with an invalid-enum error until the last old replica is gone. The migration sets a 5-second
`lock_timeout`, rewrites `users`, `team_memberships` and `config_permissions` under an exclusive lock,
and fails fast if a long transaction holds one of them; retry once it ends.

**Actions.**

1. Re-issue the deleted role grants as team-role grants through `POST /api/v1/platform/config/grants`
   with `scope: "TEAM"`, a `teamId` and a team `role` (`MEMBER`, `LEAD` or `ADMIN`). Re-grant a deleted
   per-user grant only where the user should now hold that authority.
2. Update scripts, integrations and CLI automation that send or compare `ENGINEER`, platform `LEAD`,
   `ORG_ADMIN` or `ORG_MEMBER`.

**Historical values.** `transcript_access_log.actor_role` and the `context` JSON of audit rows keep the
spelling they were written with and are not rewritten; new rows carry the new names. Workflow histories and
persisted workflow inputs written before the change (for example `sourceAuthorization.actor.role`) still
read correctly, because the permissions module accepts the old spellings.

**Verify.** `SELECT DISTINCT role FROM users` returns only `ADMIN` and `USER`;
`SELECT DISTINCT role FROM team_memberships` returns only `ADMIN`, `LEAD` and `MEMBER`;
`SELECT DISTINCT role FROM organization_memberships` returns only `ADMIN` and `MEMBER`; and
`SELECT 1 FROM pg_type WHERE typname = 'Role'` returns no row.

---

### Team directory: deployments that keep teams private to an organization (`1187a47`)

**Affected.** Deployments that keep teams private to an organization, meaning a signed-in user of one
organization should see only that organization's teams. Also affected: any deployment that applies
migration `20261120000000_team_join_requests`, which adds the join-request table and `Team.createdById`.

**What changes.** The team directory lists every active team to every signed-in user by default
(`teams.directoryScope` is `platform`). Before this change no user could see a team they did not
belong to. The directory also exposes each team's name, slug, description, organization and member
count, and any user may ask to join a team.

**Actions.**

1. Apply the migration with `yarn db:deploy`.
2. To keep teams private to an organization, set the GLOBAL value of `teams.directoryScope` to
   `organization` at `/admin/platform-settings`. The setting exists only in the new gateway's registry,
   so it cannot be written before that gateway runs. Until it is saved, from the first request the new
   gateway serves, the default (`platform`) lists every active team's name, slug, description,
   organization and member count to every signed-in user and accepts a join request to any listed team.
   An operator who cannot accept that window inserts the row before starting the new gateway (the
   `config_settings` table exists from the initial migration; `value` is JSONB, so the string is quoted):

   ```sql
   INSERT INTO config_settings (key, scope, value)
   VALUES ('teams.directoryScope', 'GLOBAL', '"organization"'::jsonb)
   ON CONFLICT DO NOTHING;
   ```

   The setting has no organization-level value, so one setting governs the whole deployment. The
   settings cache lasts about 30 seconds.
3. Self-service team creation stays off until a platform ADMIN sets `teams.selfServiceCreation`. No
   action is needed if members should not create teams.

**Verify.** With `teams.directoryScope` set to `organization`, `GET /api/v1/teams/directory` returns
for a user only teams whose organization the user belongs to. `SELECT COUNT(*) FROM team_join_requests`
returns a number rather than an error, and `\d teams` shows a `created_by_id` column.

---

### Sign-ins from before the method was recorded are missing from user analytics (`<sha>`)

**Affected.** Deployments that recorded sign-ins before sign-in events carried a method, so that
`config_audit_log` holds `Session` rows with `after_json->>'event' = 'sign_in'` and no `method` key
(`SELECT count(*) FROM config_audit_log WHERE entity_type = 'Session' AND action = 'CREATE' AND after_json->>'event' = 'sign_in' AND NOT (after_json ? 'method')`
returns a non-zero count). A deployment with no such rows needs nothing.

**What changes.** Nothing is migrated automatically. Those sign-ins stay out of the user activity
table, so last sign-in and sign-in counts in admin user analytics under-report the period before the
upgrade. An opt-in script copies them in. No schema change, and it does not run at boot.

**Actions.** Preview, then run it once from the gateway package:

```bash
yarn workspace @auto-swe/gateway backfill:sign-ins -- --dry-run
yarn workspace @auto-swe/gateway backfill:sign-ins
```

Only audit rows inside the activity retention window are copied. Each is written as a `sign_in`
event with method `unknown` and `props.backfilled = true`. The script is idempotent: it skips an
audit row when the same user already has a `sign_in` event within 5 seconds, so a re-run adds
nothing. `--max-rows <n>` bounds a run (default 1,000,000); run again to continue.

**Verify.** A second run reports `would insert 0` under `--dry-run`, and the person's detail page
lists the earlier sign-ins under the `unknown` method.

### Both loops read the repository's instructions, and neither may rewrite them

**Affected.** Deployments where an agent's work includes changing the repository's root `AGENTS.md`
or `CLAUDE.md`, and repositories whose copies of those files differ between the base branch and the
branch a run works on.

**Fixing commit.** The change that introduces `Workspace.repoContext` and `agents/repoContext.ts`;
where history is squashed, compare the source rather than commit ancestry.

**What changes.** A workspace session reads the checkout root's `AGENTS.md`, else `CLAUDE.md`, into
its system prompt on both the Mastra and the Pi loop — up to 64 KiB. It is resolved **once, while the
workspace is being created**, right after the base commit is fixed and before any repository code runs:
the clone is still untouched, which a read at prompt time could not promise. The source is
`Workspace.baseSha`, the base-branch tip the workspace was created against — not the working tree, and
not the branch the run pushes to. On the default `ticket-to-merge` flow those coincide at launch. They
do not for a CI-fix, PR-feedback or review-fix session on a branch that already changed `AGENTS.md`,
nor for a pull request that edits it: those runs read the base branch's instructions, not the ones the
pull request proposes. A symlink is followed inside the same commit (never out of the repository), so
`AGENTS.md -> CLAUDE.md` still yields the real text. A read that fails fails the workspace rather than
running the session under `CLAUDE.md` instead. `writeFile` on the Mastra loop, and `write`/`edit` on
Pi, refuse those two names at the root and are traced with the existing file-block tag
(`blocked by sensitive file scanner` — no scanner ran; the tag is the one every refused write already
carries); `bash` still writes them, and the refusal is a tool-level rule, not containment.

Pi also discloses skills through the same `loadSkill` menu the Mastra loop uses instead of inlining
their text, binds the lesson recall tools, `submitLearning` and `provisionTool` for the grants that
already enable them, and puts the workspace's installed tools on `PATH` for the commands it runs.

**Actions.** Before rolling out, check whether any template or agent relies on editing root
`AGENTS.md`/`CLAUDE.md`: that write is now refused, so route it to a human step or a dedicated change
rather than to the agent's write tool. Expect the prompt of every workspace session — Mastra
implementer, fix sessions, agent nodes, agent runs — to carry up to 64 KiB of repository
instructions it did not have before: resent on every model call, about 21k tokens at the harnesses'
three-characters-per-token estimate (a sixth of Pi's default `workspace.harnessContextTokens`), and
counted by the budget tiers. A Pi session's prompt also changes shape, since the skill menu replaces
the inlined skill text. No migration and no configuration change is needed.

**Verify.** A Mastra workspace run's system prompt carries `# Project Context` naming the base
commit; a write to root `AGENTS.md` answers `Path rejected: …` and `/admin/security` shows it; a Pi
run records one tool-call trace row per `loadSkill`, `searchLessons` or `provisionTool` call; and a
tool installed by `provisionTool` runs by name in the agent's `bash`.

---

### A team-role settings grant now covers every higher role in its team (`this PR (see the merge commit)`)

**Affected.** Deployments with role-grantee settings grants
(`SELECT count(*) FROM config_permissions WHERE role IS NOT NULL` returns a non-zero count). A
deployment with only user grants needs nothing.

**What changes.** A grant to a team role used to cover only the people holding exactly that role in
the grant's team. It now covers that role and every role above it in that team (`MEMBER` < `LEAD` <
`ADMIN`): a `LEAD` grant also covers the team's `ADMIN`s, and a `MEMBER` grant covers every member.
Stored rows are unchanged; only who they reach widens.

**Actions.** Review each role grant at `/admin/config-grants` and narrow or remove any that should
not reach the higher roles of its team (for example, replace a `MEMBER` grant with a `LEAD` grant).

**Verify.** List what each role grant now newly covers:

```sql
SELECT cp.id, cp.key_pattern, cp.role AS grant_role, tm.user_id, tm.role AS member_role
FROM config_permissions cp JOIN team_memberships tm ON tm.team_id = cp.team_id
WHERE cp.role IS NOT NULL AND tm.role::text <> cp.role::text
  AND (cp.role = 'MEMBER' OR (cp.role = 'LEAD' AND tm.role = 'ADMIN'));
```

Each row is a member the grant now covers that it did not before. A grant whose rows should not have
that coverage needs narrowing or removing.

---

### Retired role spellings are no longer recognised (`this PR (see the merge commit)`)

**Affected.** Deployments that ran a build between the role split and this change and kept a stored
role string anywhere other than the migrated enum columns.

**What changes.** The permissions module no longer accepts the retired spellings `ENGINEER`,
`ORG_ADMIN` and `ORG_MEMBER`; an unrecognised role string resolves to no standing. The stored enum
columns carry none of them after `20261119000000_split_role_enums`. No decision is made from a
persisted role string (the gateway and worker re-read the role from the database), so workflow
inputs and histories that carry an old spelling, such as `sourceAuthorization.actor.role`, need no
action.

**Verify.** The queries in the role-split entry above return no old values.

### Join-request notification emails and per-organization directory scope (`456c74c`)

**Affected.** Every deployment that runs migration `20261120100000_team_join_request_close_reason`, which
the normal deployment migration step applies. Notifications are on by default, so no operator action is
needed for them to start. A deployment that already has SMTP or Resend configured for sign-in email starts
emailing requesters and organization admins about join requests. Any team with a `slackNotifyChannel`, on a
deployment with a Slack bot token, starts getting a Slack post on each new request. Deployments that set
`teams.directoryScope` at GLOBAL scope are also affected, because the setting can now be overridden per
organization.

**What changes.** A requester is emailed when a request is approved, rejected or moves to the
organization step, and an organization's active admins (the first 20) are emailed when a request awaits the
organization step. A new join request posts to the team's `slackNotifyChannel`. Emails use the SMTP or
Resend transport that sign-in emails use, so no new delivery configuration is needed where sign-in email
works. Without a transport, the sends are skipped and the gateway logs one warning per process; the rest of
the request flow is unaffected. The Slack post needs the Slack bot token and a team that has a
`slackNotifyChannel`.

`teams.directoryScope` may be set for each organization, in addition to GLOBAL. An organization with no
value of its own uses the GLOBAL value, so nothing changes for any organization until an admin sets one for
it. This supersedes the sentence in the earlier team-directory entry ("The setting has no organization-level
value, so one setting governs the whole deployment") and that entry's Verify step: an organization can now
override the setting, and a viewer may see the teams of an organization whose override is `platform` even
when the GLOBAL value is `organization`. The GLOBAL value alone no longer decides what the directory lists,
and the `scope` field of `GET /api/v1/teams/directory` reports only that GLOBAL value.

**Actions.**

1. To stop every join-request notification (email and Slack), set `teams.joinRequestNotifications` to
   `false` at `/admin/platform-settings`. To have the emails delivered, configure SMTP (`SMTP_HOST`,
   `SMTP_PORT` and `AUTH_FROM_EMAIL`) or Resend (`RESEND_API_KEY` and `AUTH_FROM_EMAIL`), the same
   configuration sign-in email requires.
2. A deployment that keeps teams private to an organization by setting GLOBAL `teams.directoryScope` to
   `organization` should check that no organization carries a `platform` override
   (`SELECT org_id, value FROM config_settings WHERE key = 'teams.directoryScope' AND scope = 'ORGANIZATION'`),
   because such an organization's teams are listed to every signed-in user. To give one organization its own
   directory scope, a platform ADMIN sets `teams.directoryScope` at that organization's scope on
   `/admin/platform-settings`; leave the GLOBAL value as it is for every other organization.

**Verify.** Decide a join request as a team manager. With a transport configured, the requester receives the
decision email. Without one, the gateway log holds one line containing `no email transport is configured`, and
the decision is still recorded (`SELECT status FROM team_join_requests WHERE id = '<requestId>'`). With
`teams.joinRequestNotifications` set to `false`, neither is sent. For the directory, a viewer sees the teams
of each organization the viewer belongs to and the teams of every organization whose resolved
`teams.directoryScope` is `platform`: that is the organization's own value when it has one, else the GLOBAL
value. With GLOBAL `organization` and no organization override, `GET /api/v1/teams/directory` returns only
teams whose organization the viewer belongs to.

### Instruction-file refusals carry their own security tag (`this PR (see the merge commit)`)

**Affected.** Deployments that filter or alert on `/api/v1/platform/security-events`, or read
`/admin/security`, for writes refused to a repository's root `AGENTS.md` or `CLAUDE.md`.

**Fixing commit.** The change that adds `SECURITY_TRACE_ERRORS.INSTRUCTION_FILE_BLOCK`; where history
is squashed, compare the source.

**What changes.** That refusal used to be traced with the sensitive-file scanner's tag
(`blocked by sensitive file scanner`), so the security view counted it as a scanner hit even though
no scanner ran. It now writes `blocked by repository instruction guard`, appears as its own
`INSTRUCTION_FILE_BLOCK` event type in the summary and the filter, and is still counted as a
blocking guardrail hit by the trajectory scorer. The refusal's message and the two file names it
covers are unchanged. This supersedes the tag sentence in *Both loops read the repository's
instructions, and neither may rewrite them*, above.

**History.** Rows written before the upgrade keep `blocked by sensitive file scanner` and are not
reclassified, so for one retention window a `FILE_BLOCK` count still includes the instruction-file
refusals it used to, while `INSTRUCTION_FILE_BLOCK` starts at zero — the summary's comparison with
the previous window therefore shows a jump that is entirely the tag change. Nothing is rewritten.

**Actions.** Update any saved filter, dashboard or alert that matched the refusal by the old tag
alone: a filter on `FILE_BLOCK` no longer includes it, and a filter on *all* blocking tags still
does. Nothing else needs changing, and no migration is needed.

**Verify.** A refused write to root `AGENTS.md` shows as **Instruction file write blocked** in
`/admin/security`, and `GET /api/v1/platform/security-events?type=INSTRUCTION_FILE_BLOCK` returns it.

### The Claude Code harness gets the platform's tools, a skill menu, and its own refusal tag (`this PR (see the merge commit)`)

**Affected.** Deployments that run an agent on the `claude-code` runtime, and anything that filters
`/api/v1/platform/security-events` or reads `/admin/security`.

**Fixing commit.** The change that adds `SECURITY_TRACE_ERRORS.RUN_CONFIG_BLOCK` and the
`mcp__worker__*` server; where history is squashed, compare the source.

**What changes.** A Claude Code session now receives the worker's own tools — the repository's
`searchLessons`/`explainLesson`, `submitLearning` and `provisionTool`, for the grants that enable
them — through an in-process MCP server named `worker`. That applies to every surface the harness runs
on: the implementer, the fix sessions, agent nodes and agent runs. An **implementer** session also
discloses skills through the same compact menu and `loadSkill` tool as the Mastra loop and Pi, so its
system prompt no longer carries every skill's text; agent nodes and agent runs still inline skill text,
on all three loops. A deployment whose agents have a large skill library will see smaller implementer
prompts, and one that relied on a skill being present without the model loading it will see the model
call `loadSkill` instead.

Writes refused to configuration the harness loads for itself (its harness directory, `CLAUDE.md` at
any depth, `.claude/`, the root `.mcp.json`) are now traced with `blocked by run configuration guard`
and appear as **Run configuration write blocked**; the harness-directory refusal used to carry the
sensitive-file scanner's tag although no scanner ran, and the repository-config refusal used to carry
no security tag at all, so neither was counted the way it claimed to be.

**History.** Rows already written are not reclassified: an old harness-directory refusal keeps
`blocked by sensitive file scanner` and an old repository-config refusal keeps
`blocked by workspace policy`. For one retention window the summary therefore compares a
`RUN_CONFIG_BLOCK` count that starts at zero with a previous window whose refusals were counted
elsewhere.

**Scoring.** `RUN_CONFIG_BLOCK` is a blocking tag, so the trajectory scorer now counts the
repository-config refusal — which used to carry no security tag — as a guardrail hit. Runs scored
before the upgrade had no such hit; their scores are not rewritten.

**Actions.** No migration and no configuration change. If a saved filter or alert matched the
harness-directory refusal by the `FILE_BLOCK` tag, point it at `RUN_CONFIG_BLOCK`. Check any agent
instructions that assumed a skill's text was already in the system prompt.

**Verify.** A Claude Code run's recorded server list includes `worker`, and its trace has one
`loadSkill` row for a skill the model loaded (not two); a write to `.claude/settings.json` shows as
**Run configuration write blocked** in `/admin/security`; and
`GET /api/v1/platform/security-events?type=RUN_CONFIG_BLOCK` returns it.

---

### Plugin MCP mappings: a new table, and a plugin's MCP servers are relayed only once mapped (`ce802844`)

**Affected.** Any deployment that upgrades across migration `20261125000000_plugin_mcp_mappings`. The
migration is additive: it creates the `plugin_mcp_mappings` table and changes no existing row.

**What changes.** A platform ADMIN can map an HTTP MCP server that a plugin declares to an `mcp`
Connection, on the plugin's details page (`/admin/harness-profiles`). The worker then relays that
connection's tools to the agents bound to the plugin. Nothing is relayed until a mapping exists, and only for
agents whose `toolKeys` enable MCP (an empty or null list does; a list must name `mcp`), so a plugin that a
mapping does not reach behaves as before the upgrade. The harness still never loads a plugin's `.mcp.json`.

Two further changes apply to every deployment, whether or not it maps a server:

- **With hooks off, the worker reads the frontmatter of every markdown file of each approved plugin for a `hooks`
  key** (files under `node_modules` excepted). A plugin with a skill or command whose frontmatter has a key that
  is not a plain name, or with other markdown whose frontmatter has such a key and names hooks, is refused with
  `PROFILE_HOOKS_UNREADABLE` and does not run until it is reviewed and re-approved, or hooks are switched on after
  reading the hook sources on the plugin details page.
- **A rolling deploy can drop a run's MCP pin.** An older worker that rewrites a run's profile pin entry drops
  the entry's `mcp` set. The run then pins the live set again at its next activity, so a mapping added after
  the run started can reach it.

**Actions.**

1. Upgrade the gateway and the worker together, in one deployment step, as for the plugin upgrade above.
   Do not run old and new code side by side against the migrated database, because of the pin behaviour above.
2. Optional: for each approved plugin whose agents should use one of its HTTP MCP servers, map that server
   on the plugin's details page. Nothing is relayed before a mapping is saved.
3. No environment-variable change is needed.

**Verify.** `GET /api/v1/platform/harness-profiles/:name` lists the plugin's `mcpServers` and its
`mcpMappings`. After a mapping is saved, a run of an agent bound to that plugin records an
`agent.plugin_mcp` event for the server, or an `agent.plugin_mcp_skipped` event with the reason it was not
relayed.

### Join-request notifications move to an outbox table; teams without Slack email their reviewers (`0702018`)

**Affected.** Every deployment that runs migration `20261125100000_join_request_notifications`, which the
normal deployment migration step applies, and where join requests are in use. The reviewer email is on by
default, so a deployment with an SMTP or Resend transport configured for sign-in email starts emailing the
active `LEAD` and `ADMIN` members of any team that has no usable Slack channel (no `slackNotifyChannel`, or
no Slack bot token for it) each time someone asks to join. Teams with a usable Slack channel are unchanged:
they get the Slack post and no email. Deployments without an email transport see no email.

**What changes.** Notifications were sent after the request's transaction committed, and a failed send was
only logged. They are now rows in `join_request_notifications`, written in the same transaction as the
request or decision, and delivered by a poller in the gateway (see the next entry). The two new settings
are `teams.joinRequestReviewerEmail` (default `true`) and `teams.joinRequestNotificationRetentionDays`
(default `30`). Rows older than the retention are deleted once they are delivered, skipped or failed.
Events that happened before the upgrade have no rows, so nothing is sent for them. A Slack bot token that
cannot be decrypted counts as no usable channel, so the reviewers are emailed instead and the request is
still created (logged at most once a minute, by error type only); a database error in that routing lookup
fails the request instead. If a team's channel or token is removed after a request was created, the Slack
row is skipped and the reviewers are not emailed for it.

**Actions.**

1. To keep the earlier behaviour for teams without a Slack channel (no email to their reviewers), set
   `teams.joinRequestReviewerEmail` to `false` at `/admin/platform-settings`. To stop every join-request
   notification, set `teams.joinRequestNotifications` to `false`; rows already queued are then skipped.
2. Make sure the migration has run before the gateway of this build starts: the poller reads the new table.

**Verify.** `SELECT to_regclass('join_request_notifications')` is not null. Open a join request to a team
with no Slack channel while an email transport is configured: a row with `audience = 'TEAM_REVIEWERS'`
appears and, within a few seconds, has `status = 'DELIVERED'`
(`SELECT event, audience, status, attempts, last_error FROM join_request_notifications ORDER BY created_at DESC LIMIT 5`).
With `teams.joinRequestReviewerEmail` set to `false` no such row is written.

### Join-request notifications are queued and retried by the gateway (`0702018`)

**Affected.** Every deployment that runs the gateway of this build. Several gateway replicas may run: each
tick claims rows with `FOR UPDATE SKIP LOCKED`, and the row's `next_attempt_at` is its lease (10 minutes).
The poller extends the lease before each row and before each recipient or Slack post with an update
conditional on the value it holds; a poller that finds the value changed has lost the row, sends nothing
further and records nothing. A row whose claimer crashed is taken again when its last extension ends.
Delivery is at least once per recipient, not exactly once: a recipient is recorded in `reached` only after a
transport accepted the message, and a recorded recipient is not sent again. An attempt with an unknown
outcome (the 90 s per-message email deadline, a connection lost after the relay read the message, a Resend
or Slack abort or lost answer, a crash between the send and the write, a lease lost in the middle of a send)
can repeat that one recipient, up to 6 attempts; no other recipient is repeated. Sends are bounded (SMTP 15 s
to connect, 15 s for the greeting, 30 s of socket silence; 90 s per message; 30 s for Resend; 2 s for a Slack
post).

**Clocks must agree.** The lease is evaluated on each gateway process's own clock (new rows take the
database's). Keep the clocks of all gateway replicas in step: a replica more than about 8 minutes ahead
treats rows another replica holds as due and takes them, and the recipient in flight is then emailed twice
routinely. Closing a gateway waits up to 30 s for a running tick and releases the rows it had not started; a
send still in flight can outlast that wait, and its row stays leased until the lease ends.

**What changes.** A failed send is retried after 30 seconds, 2 minutes, 10 minutes, 1 hour and 6 hours,
and the sixth failed attempt marks the row `FAILED`, about seven hours after the first. Each row records
its status, attempts and a fixed error code (`transport_error`, `slack_error`, `transport_not_configured`,
`no_recipients`, `request_state_changed`, `notifications_disabled` or `party_inactive`), never an address.
A deployment with no email transport marks email rows `SKIPPED` with `transport_not_configured` at once,
instead of retrying them, and the gateway logs one warning per process. A row that is `FAILED` stays until
retention deletes it or a platform admin retries it. The poller deletes delivered, skipped and failed rows
past `teams.joinRequestNotificationRetentionDays`, 500 a pass and at most once a minute, and never a
`PENDING` row.

**Skipped rows are final.** Only a `FAILED` row can be retried. A row skipped with
`transport_not_configured` (or any other `SKIPPED` reason, `notifications_disabled` included) is not sent
later, so an operator who configures SMTP, Resend or a Slack bot token after this upgrade does not receive
the notices that were skipped before it, and turning `teams.joinRequestNotifications` back on replays
nothing.

**Actions.** None are required, and nothing is replayed for skipped rows. The requests behind them are still
open in each team's review queue (and in the organization's Approvals panel), so reviewers can find them
there; to see which were skipped, query `status = 'SKIPPED'` (below). To find failures, a platform admin calls
`GET /api/v1/platform/join-request-notifications?status=FAILED` and re-queues a row with
`POST /api/v1/platform/join-request-notifications/<id>/retry` (attempts reset, due at once; any other
status is `409 NOTIFICATION_NOT_FAILED`; the re-queue and its audit row are one transaction, and
recipients already reached are not resent). The CLI has `auto-swe notifications list --status=FAILED` and
`notifications retry <id>`; there is no web page. In SQL:
`SELECT id, event, audience, attempts, last_error FROM join_request_notifications WHERE status = 'FAILED'`
(use `'SKIPPED'` to see rows that will not be retried).

**Verify.** With the email transport disabled, create a join request to a team with reviewers: the row is
`SKIPPED` with `last_error = 'transport_not_configured'`. With it enabled and then broken (a wrong SMTP
host), the row shows `attempts = 1`, `status = 'PENDING'` and a later `next_attempt_at`.

### Organizations can be deactivated, and a lock order replaces a launch deadlock (`0702018`)

**Affected.** Deployments whose platform admins deactivate organizations, and deployments that saw
`deadlock detected` errors from workflow launches or join-request approvals. No other action is needed.

**What changes.** `PATCH /api/v1/platform/organizations/:orgId` (and the same route under
`/api/v1/admin/organizations`) accepts `isActive` from a platform admin only. Deactivating closes the
organization's open join requests (`REJECTED`, `ORGANIZATION_DEACTIVATED`; no cooldown, no notification),
refuses the organization that owns the default team (`409 DEFAULT_ORGANIZATION`), and from then on
approvals and rejections answer `409 ORGANIZATION_INACTIVE`, creating a team there answers
`409 ORGANIZATION_INACTIVE`, and saving a `defaultTeamSlug` whose team is in it answers
`409 DEFAULT_TEAM_ORGANIZATION_INACTIVE`. Team admins can still add members to the teams of an inactive
organization, and the in-app assistant may call the route only after the user confirms. Reactivating
reopens nothing. An organization that an operator
deactivated directly in the database before this build keeps its open requests, and a decision on one is
refused with `ORGANIZATION_INACTIVE`, until the organization is reactivated and deactivated through the API.
Workflow launch, join approvals and the other membership writes now take their row locks in one order
(`packages/gateway/src/lib/lockOrder.ts`), and a launch holds the launching user's row `FOR NO KEY UPDATE`.

**Actions.** None. To close the requests of an organization that was deactivated by hand, reactivate it and
deactivate it through the API.

**Verify.** As a platform admin, deactivate a test organization: the response carries `isActive: false`, the
audit row for the organization names `closedJoinRequests`, and
`SELECT count(*) FROM team_join_requests r JOIN teams t ON t.id = r.team_id WHERE t.org_id = '<orgId>' AND r.status IN ('PENDING_TEAM', 'PENDING_ORG')`
returns 0.

### Plugin MCP servers wait for a pin, and bundle exports return `warnings` (`this PR (see the merge commit)`)

**Affected.** Deployments that map a plugin's MCP server (`plugin_mcp_mappings`), and tooling that reads the
response of `POST /api/v1/platform/bundles/export`.

**What changes.** A run's plugin MCP servers are relayed to an activity only when that run's profile pin can be
established for the activity ([harness-profiles.md](./harness-profiles.md#17-plugin-mcp-servers)). Earlier builds
relayed the live mappings when a run could not pin, for example when its run row was missing or its pin belonged
to another execution. Such an activity relays none of the plugin's servers and records one
`agent.plugin_mcp_skipped` event per plugin with a mapping, with server `*` and reason `run could not be pinned`,
`pin belongs to another execution`, `pinned version differs`, `pin could not be written` or `pin could not be read`.
The next activity tries again.

The bundle export response carries a `warnings` array beside `data`: fixed-format strings, empty when no warning
applies. The addition is additive, so a consumer that reads `data` is unaffected. The `bundles export` CLI prints
each warning to stderr as `warning: <text>`; stdout stays the manifest.

**Actions.** None for the bundle change. If a plugin's MCP tools are missing from a run, look for
`agent.plugin_mcp_skipped` events on that run's trace with the reasons above; they name the cause.

**Verify.** `POST /api/v1/platform/bundles/export` answers `{ data, warnings }`, with `warnings` an array in every
response (empty when no warning applies).

### SMTP can be required to use TLS; a closing gateway releases its row; the join-request `reached` hashes are keyed (`this PR (see the merge commit)`)

**Affected.** Every deployment of this build that sends email over SMTP or runs join-request
notifications. Nothing changes for a deployment that leaves `SMTP_REQUIRE_TLS` unset, except the two
behaviours below, which need no action.

**What changes.**

1. New environment variable `SMTP_REQUIRE_TLS` (off by default). When set to `true`, every SMTP send of
   the gateway and the worker (sign-in and password-reset links, join-request notifications, report
   digests) must be encrypted: port 465 stays implicit TLS and any other port must upgrade with STARTTLS,
   or the send is refused before AUTH or any message is written. Without it, STARTTLS stays opportunistic
   and a relay that lacks it, or an attacker who strips it, is used in plaintext, AUTH included. Any value
   other than `false`, `0`, `no`, `off` or empty counts as on.
2. A closing gateway aborts a send still in flight after a 5 s grace and writes the row back as due at once,
   with no failed attempt counted, instead of leaving it leased for 10 minutes. The aborted recipient is not
   recorded and is sent again, so it can receive one extra copy; no recipient is lost.
3. The `reached` set of a join-request notification row now holds keyed hashes (`k1:` plus 32 hex digits of an
   HMAC-SHA256 whose key is derived from `CONFIG_ENCRYPTION_KEY`) instead of the unsalted SHA-256 hashes of
   earlier builds. Rows queued before the upgrade keep their old entries, which are still honoured, so no
   recipient they had reached is emailed again. Only the keyed form is written, and the old entries leave the
   table with the row when the retention purge deletes it (`teams.joinRequestNotificationRetentionDays`).

**Actions.**

- To require TLS, set `SMTP_REQUIRE_TLS=true` on the gateway and the worker and restart both. Confirm first
  that the relay offers STARTTLS on its port (or use 465): a relay that does not will then refuse every send,
  sign-in email included. A plain-SMTP relay on a trusted network must leave the switch off.
- Rotating `CONFIG_ENCRYPTION_KEY`: keep the old key as `CONFIG_ENCRYPTION_KEY_PREVIOUS` for the rotation, as
  the rotation procedure already says. If it is dropped while a join-request notification is still pending,
  that row sends one more copy to each recipient it had already reached under the old key. No recipient is
  lost.
- To remove old unkeyed hashes before their retention ends, delete finished rows early:
  `DELETE FROM join_request_notifications WHERE status IN ('DELIVERED', 'SKIPPED', 'FAILED')`.

**Verify.** With `SMTP_REQUIRE_TLS=true` against a relay without STARTTLS, a magic-link request fails and the
gateway logs `Cannot deliver magic-link email`, and a join-request email row shows `last_error = 'transport_error'`.
A row delivered after the upgrade has `reached` entries beginning `k1:`
(`SELECT reached FROM join_request_notifications ORDER BY created_at DESC LIMIT 1`).

### The default organization follows the default team, and lock order covers more writers (`this PR (see the merge commit)`)

**Affected when.** The deployment's `defaultTeamSlug` names a team that lives in an organization other than the one slugged `default`, or a deployment runs more than one gateway replica during an upgrade.

**What changed.**

1. `POST /api/v1/teams` without an `orgId` now creates the team in the organization that owns the default team (the one `defaultTeamSlug` names), falling back to the organization slugged `default` only when no such team exists. Before, it always used the organization slugged `default`. The `org.teams.create` check moves with it: a caller who administers only the `default` organization is refused for a team created without an `orgId` when the default team is elsewhere. The refusal to deactivate "the default organization" follows the same definition, so the `default` organization can be deactivated once it no longer owns the default team.
2. Bulk closes of join requests (a deactivated user, team or organization), repository moves and share edits, service-principal edits, device approval and orchestration wakes take their row locks through one documented order. During a rolling upgrade, an old replica and a new one can lock the same join-request rows in different orders, and one request can then fail with a deadlock error (`40P01`, HTTP 500). A retry succeeds.

**Actions.**

- Check `SELECT o.slug FROM teams t JOIN organizations o ON o.id = t.org_id WHERE t.slug = (SELECT default_team_slug FROM workflow_defaults WHERE id = 'default')`. If it is not `default`, team creation without an `orgId` now lands in that organization; send an explicit `orgId` where the old behaviour is wanted.
- Roll gateway replicas without long overlap, and retry a request that fails with a deadlock error during the overlap.

**Verify.** With the default team in another organization, `POST /api/v1/teams` with no `orgId` returns a team whose `orgId` is that organization's.

---

### Platform role on member responses is withheld from callers who cannot manage users (`this PR (see the merge commit)`)

**Affected.** Integrations and scripts that read the platform role (`user.role`) from `GET /api/v1/teams/:id/members`, from the `memberships` of `GET /api/v1/teams/:id`, or from `GET /api/v1/platform/organizations/:orgId/members` (and its `/api/v1/admin/organizations` alias), and that call those routes as a person who does not hold `platform.users.manage`. A caller who holds it, which in practice means a platform admin, is unaffected.

**What changes.** The `role` key of each member's `user` is returned only to a caller who holds `platform.users.manage`. For any other caller the key is absent, not null or a placeholder. The team and organization roles on the membership rows are unchanged.

**Actions.** A script that needs the platform role must run with a token that holds `platform.users.manage`, or stop reading the field. Treat an absent `role` as unknown, not as `USER`.

**Verify.** Call `GET /api/v1/teams/<teamId>/members` with a token for a team member who is not a platform admin: no `user` object carries a `role` key. Repeat the call with a platform admin's token: each `user` carries `role`.

### Campaign tracking: three additive migrations, a backfill of finished campaigns (`this PR (see the merge commit)`)

**Affected.** Every deployment that runs the migrations `20261125200000_campaign_goal_enum_values`,
`20261125200100_campaign_goal_tracking` and `20261125210000_orchestration_campaign_proposal`, which the
normal deployment migration step applies. Nothing is dropped, and every existing campaign keeps running as it
did.

**What changes.** The migrations are three on purpose. PostgreSQL refuses to use an enum value that was added
in the same transaction, so the new enum values are added alone and the next migration uses them.

1. `20261125200000_campaign_goal_enum_values` adds the campaign states `ACTIVE`, `PLANNING`, `PAUSED` and
   `MONITORING`, and the target states `BLOCKED`, `MERGED`, `SATISFIED` and `NEEDS_ATTENTION`. The retired
   values (`RUNNING`, `COMPLETED_WITH_FAILURES`, `NOT_AFFECTED`, `FAILED`) stay in the enums.
2. `20261125200100_campaign_goal_tracking` adds the plan, gate, scope, limit, budget, expiry and launcher
   columns to `campaigns`, the brief, `depends_on`, evidence, regression, stale and last-checked columns to
   `campaign_targets` (`depends_on` is `NOT NULL` with an empty default, set after the backfill), and the
   tables `campaign_attempts` and `campaign_proposals`. Every existing campaign
   reads `workflow_kind = 'LEGACY'`. It then backfills: `launched_by_id` takes the value of `created_by_id`;
   every target that started a child becomes attempt 1 with that child's workflow ID, path, verification and
   outcome; and the targets of campaigns that are **already in a final state** (`COMPLETED`,
   `COMPLETED_WITH_FAILURES`, `CANCELLED`, `FAILED_TO_START`) are remapped, and only those: `NOT_AFFECTED` becomes `SATISFIED`
   with `evidence = {"kind":"initial"}`, and `FAILED` becomes `NEEDS_ATTENTION`. `PR_OPENED` stays. A campaign
   still `STARTING`, `RUNNING` or `CANCELLING` keeps the target values the earlier workflow reads and writes,
   and a campaign that finished before the migration is not reopened or reconciled.
3. `20261125210000_orchestration_campaign_proposal` adds `CAMPAIGN_PROPOSAL` to `OrchestrationMessageKind`,
   which the orchestrator's campaign proposals use. It, too, is alone, for the same reason.

**Actions.**

1. Apply the migrations before the gateway and the worker of this build start. The deployment migration step
   (`yarn db:deploy`) applies them in order, one transaction each. If you apply the SQL by hand, run each file
   in its own transaction and in filename order, and do not merge the first two.
2. Nothing else is required; no environment variable changes. The backfill reads `campaign_targets` once, so a
   deployment with an unusually large table should expect the second migration to take longer than the usual.

**Verify.**
`SELECT enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'CampaignState' ORDER BY e.enumsortorder`
lists `ACTIVE`, `PLANNING`, `PAUSED` and `MONITORING`;
`SELECT count(*) FROM campaigns WHERE workflow_kind <> 'LEGACY'` returns 0 until the reconciler is enabled
(next entries); the number of rows in `campaign_attempts` equals
`SELECT count(*) FROM campaign_targets WHERE child_workflow_id IS NOT NULL`; and
`SELECT count(*) FROM campaign_targets t JOIN campaigns c ON c.id = t.campaign_id WHERE t.state IN ('NOT_AFFECTED', 'FAILED') AND c.state IN ('COMPLETED', 'COMPLETED_WITH_FAILURES', 'CANCELLED', 'FAILED_TO_START')`
returns 0.

### Campaign settings: the reconciler is off until an administrator turns it on (`this PR (see the merge commit)`)

**Affected.** Every deployment, because the settings exist with defaults everywhere. A deployment that wants
tracked campaigns, or epics launched as planned campaigns, must act. A deployment that does nothing keeps
launching campaigns and epics exactly as before.

**What changes.** Five settings join `workflow.campaignsEnabled`, `workflow.campaignMaxTargets` and
`workflow.campaignMaxParallelChildren` in the `workflow` group. All are overridable at team and organization
scope, written by an administrator, and not pinned to a run.

| Setting | Default |
|---|---|
| `workflow.campaignReconciler` | off |
| `workflow.campaignMaxOpenPullRequests` | 10 (also the ceiling, 1 to 100) |
| `workflow.campaignStaleAfterDays` | 14 |
| `workflow.campaignRescanIntervalHours` | 24 |
| `workflow.campaignLifetimeDays` | 90 |

`workflow.campaignReconciler` decides, at **launch**, which workflow a campaign runs on, and the choice is
recorded on the campaign. With it off, `POST /api/v1/campaigns` launches the campaign workflow, refuses the
inputs only the reconciler honours (`plan: PLANNED`, `gate`, `scope`, the limits, `budgetUsd`, `lifetimeDays`,
and an `@2` recipe) with `400 CAMPAIGN_RECONCILER_REQUIRED`, and the control routes (pause, resume, retry,
take-over, add and remove targets, confirm) answer `409 CAMPAIGN_NOT_RECONCILED` for the campaigns it launched.
With it on, `POST /api/v1/epics` launches an epic as a planned campaign, but only when
`workflow.campaignsEnabled` is on for the team that owns the first repository listed and for every
repository's team, and the repositories fit `workflow.campaignMaxTargets`; otherwise the epic runs on the epic
workflow as before.

**Actions.** To use the reconciler for a team, first complete the rollout in the next entry (the gateway and the
worker on this build), then, at `/admin/platform-settings`, set `workflow.campaignReconciler` to on at that
team's scope (or its organization's, or GLOBAL). For epics also set `workflow.campaignsEnabled` on for every
team whose repositories epics name; it is off by default and an epic that meets a team with it off silently
takes the epic path. Adjust the other four where the defaults do not suit. Turning the setting on or off
moves no running campaign or epic.

**Verify.** With the setting on, a lead of the owning team calls `POST /api/v1/campaigns` with
`"plan": "PLANNED"` and a brief: it answers `201` with `"state": "PLANNING"`. With the setting off the same
call answers `400 CAMPAIGN_RECONCILER_REQUIRED`. `SELECT workflow_kind, count(*) FROM campaigns GROUP BY 1`
shows `RECONCILER` rows only from the launches made after the setting was turned on.

### Campaign API: counts change shape, and `PR_OPENED` is no longer final for reconciled campaigns (`this PR (see the merge commit)`)

**Affected.** Scripts, dashboards and other clients that call `GET /api/v1/campaigns` or
`GET /api/v1/campaigns/:id` and read `counts`, a target's `state` or a campaign's `state`, and any web build
older than the gateway.

**What changes.** `counts` was an object keyed by target state name (`PENDING`, `RUNNING`, `PR_OPENED`,
`NOT_AFFECTED`, `FAILED`, `SKIPPED`, `CANCELLED`). It is now
`{ total, pending, blocked, running, prOpened, merged, satisfied, needsAttention, skipped, cancelled }`, for
every campaign, legacy included. The retired values are folded in: `NOT_AFFECTED` counts as `satisfied` and
`FAILED` as `needsAttention`. The backfill (first entry) rewrites the targets of already-finished campaigns the
same way, so `GET /api/v1/campaigns/:id` shows `SATISFIED` and `NEEDS_ATTENTION` where it showed
`NOT_AFFECTED` and `FAILED`. A campaign that launched on the campaign workflow keeps those values on its
targets until it finishes, and `PR_OPENED` is still final for it. For a reconciled campaign `PR_OPENED` is
not final: the target moves on to `MERGED` and `SATISFIED`, or to `NEEDS_ATTENTION`. A reconciled campaign with
no check (no recipe, an `@1` recipe, or a planned campaign) has no step after the merge, so `MERGED` is final
for it and the campaign completes when its pull requests have merged. The campaign states
`ACTIVE`, `PLANNING`, `PAUSED` and `MONITORING` exist for reconciled campaigns, which never end
`COMPLETED_WITH_FAILURES`: a target that needs a person keeps the campaign `ACTIVE`. The list accepts a `plan`
filter, and summaries carry `plan`, `gate`, `workflowKind`, `pausedReason` and `expiresAt`.

**Actions.** Update every consumer to the camelCase counts, and treat `COMPLETED`, `COMPLETED_WITH_FAILURES`,
`CANCELLED` and `FAILED_TO_START` as the final states (a `MONITORING` campaign is satisfied everywhere and still
watching, not finished). A client that waited for every target to be `PR_OPENED` or `NOT_AFFECTED` as the end
state must wait for `SATISFIED` (or `MERGED` for a campaign with no check), or for the campaign's own final state. Deploy the web build with the gateway:
an older dashboard reads `counts.PR_OPENED` and shows zeros.

**Verify.** `GET /api/v1/campaigns` answers rows whose `counts` has a `total` key, and a campaign finished
before the upgrade shows no `NOT_AFFECTED` or `FAILED` target.

### Campaign tokens: the gateway and the worker must be deployed together (`this PR (see the merge commit)`)

**Affected.** Every deployment that turns on `workflow.campaignReconciler` (or whose epics then launch as
campaigns). Until then nothing calls the new route and nothing changes.

**What changes.** A reconciled campaign starts each attempt through the gateway:
`POST /api/v1/campaigns/:id/targets/:targetId/attempts`. The worker authenticates with a per-call **campaign
token**, a `camp_` value valid for two minutes, scoped to one campaign, one target and one call, signed with a
key derived from `CONFIG_ENCRYPTION_KEY` under its own derivation (an orchestration token never verifies as
one). The route accepts no other credential. A gateway that does not have the route answers `404` to a
worker that calls it, and a worker without `CampaignReconcilerWorkflow` registered leaves a campaign
launched by a newer gateway with no worker to run it, so it sits in `STARTING`.

**Actions.**

1. Deploy the gateway and the worker of this build together, and confirm both run it (`printenv COMMIT_HASH`
   in each container) before turning the setting on. With it off, either may be upgraded first.
2. The gateway and the worker must share `CONFIG_ENCRYPTION_KEY` and its version, as for orchestration tokens;
   during a rotation the previous key stays loaded on both.
3. The worker reaches the gateway at `API_INTERNAL_URL`, as for orchestrations; no new variable is needed.
4. If a log pipeline masks the `orch_` token prefix, mask `camp_` the same way. The worker already masks it in
   its own errors.

**Verify.** Launch a uniform campaign for a repository of the team: its target is `RUNNING` within a pass and
the campaign's audit log has an `UPDATE` row with no actor naming the attempt. A worker that cannot reach the
gateway logs `the gateway could not start the attempt` and the campaign's first target stays `PENDING`.

### The earlier campaign and epic workflows stay registered; running ones finish where they started (`this PR (see the merge commit)`)

**Affected.** Every deployment with a campaign or an epic running at the upgrade, and anyone who plans to remove
the registration of `CampaignWorkflow` or `EpicOrchestratorWorkflow` from a later build.

**What changes.** Both workflows remain registered, with their replay fixtures, because an execution that
started on one runs to the end on it: a campaign launched with `workflow.campaignReconciler` off finishes on
`CampaignWorkflow` (at most 30 days after it started), and an epic launched on the epic workflow finishes on
`EpicOrchestratorWorkflow`. Turning the setting on moves neither, and turning it off later moves no reconciled
campaign back; a reconciled campaign keeps its pause, resume and take-over controls whatever the setting says.

**Actions.** Do not remove either registration until both queries return 0 and no execution of the type is
still running. A legacy campaign stuck in `CANCELLING` with no execution is counted until it is cancelled again
(`POST /api/v1/campaigns/:id/cancel` closes it).

```sql
-- campaigns still on the campaign workflow
SELECT count(*) FROM campaigns
WHERE workflow_kind = 'LEGACY' AND state IN ('STARTING', 'RUNNING', 'CANCELLING');

-- epics still on the epic workflow
SELECT count(*) FROM active_workflows
WHERE temporal_workflow_id LIKE 'epic-%' AND parent_workflow_id IS NULL
  AND current_status IN ('STARTING', 'PLANNING', 'FANNING_OUT');
```

**Verify.** In the Temporal admin tools,
`temporal workflow list --query 'WorkflowType = "CampaignWorkflow" AND ExecutionStatus = "Running"'` returns
nothing once the first query is 0 (and the same for `EpicOrchestratorWorkflow` against the second).

### Campaign planning failures and discovery records: one additive migration (`this PR (see the merge commit)`)

**Affected.** Every deployment that runs the migration `20261125220000_campaign_plan_failure_and_discovery_checks`,
which the normal deployment migration step applies. Nothing is dropped and no existing row changes.

**What changes.** The migration adds two nullable columns to `campaigns`, `plan_failed_at` and
`plan_failure_reason`, which record why the planner produced no plan for a planned campaign, and the table
`campaign_discovery_checks` (campaign, repository, base sha, time; unique per campaign and repository, deleted
with either), which lets discovery skip a repository it found satisfied while that repository's base branch is
unchanged. The columns are null and the table is empty until a worker of this build writes them.

**Actions.** None. No environment variable or setting changes.

**Verify.**
`SELECT column_name FROM information_schema.columns WHERE table_name = 'campaigns' AND column_name IN ('plan_failed_at', 'plan_failure_reason')`
returns both rows, and `SELECT count(*) FROM campaign_discovery_checks` answers without an error.

### Campaign rescan floor, plan editing and the stale-pull-request notice (`this PR (see the merge commit)`)

**Affected.** Every deployment that runs reconciled campaigns (`workflow.campaignReconciler` on). A team whose
`slackNotifyChannel` is set and for which a Slack bot token resolves will see new Slack messages. Nothing else
needs action.

**What changes.**

- The setting `workflow.campaignRescanFloorHours` (default 1, 1 to 720, overridable at team and organization
  scope, written by an administrator) is the shortest interval a campaign may re-check at. A launch that asks for
  a shorter `rescanIntervalHours` is refused with `400 CAMPAIGN_RESCAN_TOO_FREQUENT`, and a campaign already
  running with an interval below the floor re-checks at the floor from its next pass. The default of 1 changes
  no campaign launched with the default interval of 24 or any interval of 1 hour or more.
- Routes are added: `PATCH /api/v1/campaigns/:id/targets/:targetId` (the launcher edits a brief and upstreams
  while the campaign is `PLANNING`) and `DELETE /api/v1/campaigns/:id/targets/:targetId/dependencies/:upstreamId`
  (remove an upstream from a running campaign's target). `POST /api/v1/campaigns/:id/targets` now answers
  `409 CAMPAIGN_PLANNING` for a campaign still `PLANNING`, and a resume answers `409 LAUNCHER_UNAVAILABLE` when the
  launcher left the organization or no longer leads the owning team, as the attempt route already did. The in-app
  assistant is refused both new routes.
- A control action (not cancel) or pull-request event sent to a reconciled campaign whose workflow is not running
  now starts the workflow again from the campaign's rows.
- When a pass finds one or more of a campaign's draft pull requests newly stale, the worker posts one digest
  message for the pass to the owning team's Slack notification channel (`Team.slackNotifyChannel`). It names only
  repositories of the owning team or shared with it (at most 10, then "and N more") and counts the rest without
  naming them.

**Actions.** None are required. To keep stale pull requests from producing Slack messages, leave the owning
teams' Slack notification channel unset; the same channel also receives the team's other notices, so unsetting it
stops those too. To allow shorter re-check intervals on a team, lower `workflow.campaignRescanFloorHours` at that
team's scope (the floor cannot go below 1); to forbid them, raise it.

**Verify.** `/admin/platform-settings` lists `workflow.campaignRescanFloorHours` at 1. A `POST /api/v1/campaigns` with `rescanIntervalHours` below the configured floor answers
`400 CAMPAIGN_RESCAN_TOO_FREQUENT`.

### Campaign regression limit is a setting (`this PR (see the merge commit)`)

**Affected.** Every deployment that runs reconciled campaigns (`workflow.campaignReconciler` on). Nothing needs
action.

**What changes.** The number of times a satisfied target's check may regress before the target needs a person is
the setting `workflow.campaignRegressionLimit` (1 to 20, default 3, overridable at team and organization scope,
written by an administrator), resolved for the owning team on every check. The default equals the limit that was
built in, so a campaign behaves as before until an administrator changes the setting, and a change reaches
campaigns already running.

**Actions.** None. To allow more or fewer regressions on a team, set the value at that team's scope in
`/admin/platform-settings`.

**Verify.** `/admin/platform-settings` lists `workflow.campaignRegressionLimit` at 3.

### SMTP password variable is `SMTP_PASSWORD` (`this PR (see the merge commit)`)

**Affected.** Every deployment that sets `SMTP_PASS` for SMTP authentication. Nothing breaks.

**What changes.** The SMTP password is read from `SMTP_PASSWORD`. `SMTP_PASS` is its deprecated old name: it is
still read while `SMTP_PASSWORD` is unset or empty, and the gateway and worker then log one warning per process
naming both variables. When both are set, `SMTP_PASSWORD` wins.

**Actions.** Rename `SMTP_PASS` to `SMTP_PASSWORD` in the `.env` or secrets store the gateway and worker read, then
restart them.

**Verify.** After the restart no `[config] SMTP_PASS is deprecated` line appears in the gateway or worker log, and
a magic-link email still sends.

### Agent adversary pairing and reviewer model: migration (`0d5c12a`)

**Affected.** Every deployment whose gateway or worker is built before commit `0d5c12a` and upgrades past it.

**What changes.** Migration `20261212000000_agent_adversary_pairing` adds `adversary_key` and `adversary_rounds`
(with a check that the rounds are 1 to 5 or null) to `agents`, and `reviewer_model_spec` to `review_presets`. The new
gateway and worker read those columns, so they fail against a database without them.

**Actions.** Run `yarn db:deploy` (or the migration job of your deployment) before starting the new gateway and
worker. No configuration is required: the setting `models.selectableAllowlist` is empty by default, so launch-time
choice of worker, adversary and reviewer models stays off until an administrator lists models.

**Verify.** `_prisma_migrations` lists `20261212000000_agent_adversary_pairing` as finished, and
`GET /api/v1/agent-runs/limits` answers `selectableModels: []`.

### Agent rows a run resolved: migration (`the commit that adds migration 20261213000000_workflow_run_agent_resolutions`)

**Affected.** Every deployment whose gateway or worker is built before the commit that adds migration
`20261213000000_workflow_run_agent_resolutions` and upgrades past it.

**What changes.** The migration adds the nullable column `agent_resolutions` to `workflow_runs`. The worker records
in it, the first time a run resolves each agent key, the Agent row it resolved to, and a stored review fix or a
pull-request feedback follow-up of an agent run resolves its original run's recorded rows by id. The new worker
reads and writes the column, so its runs cannot record against a database without it (the record is best effort,
so the failure is logged and the run carries on), and the Prisma client of the new gateway and worker selects it
when it reads a run row, which fails against a database without it. Runs created before the upgrade have no
record; their follow-ups resolve through the run-start pins, as before.

**Actions.** Run `yarn db:deploy` (or the migration job of your deployment) before starting the new gateway and
worker.

**Verify.** `_prisma_migrations` lists `20261213000000_workflow_run_agent_resolutions` as finished, and a run started
after the upgrade shows a non-null `agent_resolutions` once its first agent has resolved.

### Agent-run delivery gate reads diffs up to 900,000 characters in parts (`this PR (see the merge commit)`)

**Affected.** Deployments whose agent runs deliver (`deliver: branch` or `draft_pr`), built before this
change and upgraded past it.

**What changes.** The security gate of a delivering agent run used to refuse any diff over 300,000
characters with `AGENT_RUN_DIFF_TOO_LARGE`. It now reads a diff up to `agentRun.maxReviewedDiffChars`
(default 900,000) in parts of at most 300,000 characters plus one cross-part pass, so no single model
call sees the whole change, and refuses only above that limit. The adversary's limit follows the same
setting. Each part is a paid model call.

**Actions.** To keep refusing delivered diffs over 300,000 characters, set GLOBAL
`agentRun.maxReviewedDiffChars` to `300000` at `/admin/platform-settings` before agent runs start on the
new worker. Nothing is needed to accept the new default.

**Verify.** `GET /api/v1/config/settings/agentRun.maxReviewedDiffChars` (or the platform settings page)
shows the value you chose.

### Adversary findings are recorded for measurement: migration (`the commit that adds migration 20261213110000_adversary_findings`)

**Affected.** Every deployment, on upgrade.

**What changes.** Two tables are added: `adversary_findings` (one row per finding an adversary reports, removed
with its run) and `adversary_finding_daily_rollups` (built by the workflow-run rollup sweep). The new worker
writes the first and the sweep writes the second, and the Prisma client of the new gateway and worker selects
them in the quality report, so a database without the tables fails the quality report and the rollup sweep
(recording itself is best effort and only logs). Nothing is backfilled: runs from before the upgrade have no
findings and add no rows.

**Actions.** Run `yarn db:deploy` (or the migration job of your deployment) before starting the new gateway and
worker.

**Verify.** `_prisma_migrations` lists `20261213110000_adversary_findings` as finished, and the quality report
shows an `adversary` section after an agent run with an adversary has finished.

### Model catalog rows carry a family: migration (`the commit that adds migration 20261213100000_model_catalog_family`)

**Affected.** Every deployment, on upgrade.

**What changes.** `model_catalog_entries` gains a nullable `family` column, set to `claude`, `gpt` or `gemini`
for the built-in Anthropic, OpenAI and Google rows (the migration fills the built-in rows already there; a custom row is left null and classed from its
spec). The agent library, the agent
run launch form and response, and the run outcome use it to warn when a worker and its adversary share a family.
The Prisma client of the new gateway and worker selects the column, so a database without it fails catalog reads.

**Actions.** Run `yarn db:deploy` (or the migration job of your deployment) before starting the new gateway and
worker. Nothing else is needed; set `family` on a custom model to group it with the family it belongs to.

**Verify.** `_prisma_migrations` lists `20261213100000_model_catalog_family` as finished, and
`GET /api/v1/platform/model-catalog` shows `"family": "claude"` on the `anthropic` built-in rows.

### Pull requests name the execution that opened them: migration (`the commit that adds migration 20261213120000_pull_request_temporal_run_id`)

**Affected.** Every deployment, on upgrade.

**What changes.** `pull_requests` gains a nullable `temporal_run_id` column. An agent run writes the Temporal run
id of its execution there when it opens its draft pull request, and names the same id in its result
(`executionRunId`). A pull-request feedback follow-up and a stored review fix then reproduce the agent rows,
runtimes and plugin versions of that execution only. The Prisma client of the new gateway and worker selects the
column, so a database without it fails pull-request reads. Nothing is backfilled: a pull request or stored
result from before the upgrade names no execution, and its follow-ups behave as before (the recorded rows are
used whichever execution recorded them, and the runtimes and plugin versions are the follow-up's own).

**Actions.** Run `yarn db:deploy` (or the migration job of your deployment) before starting the new gateway and
worker.

**Verify.** `_prisma_migrations` lists `20261213120000_pull_request_temporal_run_id` as finished, and a draft pull
request an agent run opens after the upgrade has a non-null `temporal_run_id`.

### Agent versions carry adversary grounding switches: migration (`the commit that adds migration 20261213130000_agent_adversary_grounding`)

**Affected.** Every deployment, on upgrade.

**What changes.** `agents` gains three boolean columns, `adversary_run_tests`, `adversary_tools` and
`adversary_verify`, all `NOT NULL DEFAULT false`, so every existing Agent version keeps reviewing as before
until an administrator turns a switch on in the agent library. The Prisma client of the new gateway and worker
selects them, so a database without them fails agent reads. The adversary loop also changes for every paired
agent, with no switch: only `CRITICAL` and `HIGH` findings start a revision and decide approval (the model's
`approved` is a label), findings carry ids the next review rules on, and the best-reviewed round's tree is
delivered. A new setting, `agentRun.adversaryMaxSteps` (default 15), bounds an adversary call that has tools.

**Actions.** Run `yarn db:deploy` (or the migration job of your deployment) before starting the new gateway and
worker. Nothing else is needed.

**Verify.** `_prisma_migrations` lists `20261213130000_agent_adversary_grounding` as finished, and the agent
library's edit form shows the three switches, off, beside the adversary pairing.

### Default workspace image is the published executor image (`this PR (see the merge commit)`)

**Affected.** Every deployment that never sets `WORKSPACE_IMAGE`. Nothing breaks if the worker's Docker
host can reach `ghcr.io`.

**What changes.** The default `WORKSPACE_IMAGE` is `ghcr.io/yorch/auto-swe/executor-node:main` instead of
`node:24-alpine`. Repositories with no `executorImage` and no per-stack image start their workspaces on it,
so the first run after the upgrade pulls it. The image already carries git, bash, Corepack and Yarn.
Deployments that set `WORKSPACE_IMAGE` are unchanged.

**Actions.** Make sure workers can pull from `ghcr.io` (the `executor-node` package is public; see
`deployment.md`), or set `WORKSPACE_IMAGE` before restarting workers: to a mirror of the image for an
air-gapped deployment, or to `node:24-alpine` to keep the earlier behaviour. A mirror outside
`ghcr.io/yorch/auto-swe/executor-*` also goes into `DOCKER_BROKER_ALLOWED_IMAGES`; the default allowlist
already permits the published path. A fork that publishes its own images sets both for its own path.

**Verify.** `docker pull` of the configured image succeeds on the worker's Docker host, and a new run starts
its workspace without a pull error.

### Launch routes refuse unknown top-level body fields (`this PR (see the merge commit)`)

**Affected.** API clients, CI scripts and integrations of a deployment built before this change that
call a launch route with a field the route does not define: `POST /api/v1/work-requests`,
`POST /api/v1/work-requests/:id/retry`, `POST /api/v1/workflow-templates/:id/runs`,
`POST /api/v1/agent-runs`, `POST /api/v1/agent-runs/:workRequestId/rerun`, `POST /api/v1/epics`,
`POST /api/v1/prd-runs`, `POST /api/v1/orchestrations`, `POST /api/v1/campaigns` and the run-plan
routes. The dashboard, the `auto-swe` CLI and the MCP tools send no such fields.

**What changes.** These routes used to drop an unknown top-level field and launch anyway, so a
`budgetTier` placed beside `payload` instead of inside it was lost without a trace. They now answer
`400 UNKNOWN_FIELD` naming the field and, where one is near, the place it was probably meant for
(`payload.budgetTier`, or the closest top-level key). Nothing is launched.

**Actions.** Run the client once against the new gateway and move or remove each field the error
names. A template input belongs inside `payload`.

**Verify.** A launch with only documented fields answers as before; one with a stray field answers
`400` with `error.code` `UNKNOWN_FIELD` and the field in `error.details.fields`.

### A scoped access token no longer carries platform-admin standing (`this PR (see the merge commit)`)

**Affected.** Deployments where a platform administrator holds a personal access token created with
scopes (`read` or any `runs:*` scope), typically one minted for CI or a script. Unscoped tokens,
browser sessions, service-principal tokens and MCP OAuth tokens are unaffected.

**What changes.** A scoped token now acts as its owner would without platform `ADMIN`: with only the
teams and organizations the owner belongs to, and the roles they hold there. Before, an
administrator's `read` token read every team's runs, members and security feed through the team
routes. Now another team's members and security feed answer `403 FORBIDDEN`, and run, repository and
other lists return only what the owner's memberships reach. `GET /api/v1/me/permissions` with such a
token reports `platformRole` `USER`. Nothing is stored differently; the token's scopes are unchanged.

**Actions.** For each administrator's scoped token used by automation that reads across teams, either
make the token's owner a member of the teams it reads, or replace it with an unscoped token (a
full-access token, so keep it to where that is acceptable). Tokens are listed at
**Settings → API tokens** and, for administrators, `GET /api/v1/platform/access-tokens`.

**Verify.** With an administrator's `read` token, `GET /api/v1/me/permissions` returns
`"platformRole": "USER"`, and `GET /api/v1/teams/<id>/members` for a team the owner does not belong
to answers `403`.

### An MCP token no longer carries platform-admin standing outside the admin tier (`this PR (see the merge commit)`)

**Affected.** Deployments with `mcp.enabled` on where a platform administrator has connected an MCP
client (an MCP OAuth grant listed under **Settings → Connected apps**). Other users' MCP clients are
unaffected.

**What changes.** A tool call now acts as its user would without platform `ADMIN`, as a scoped
personal access token does, on every tool except the four admin-tier tools (`list_agent_library`,
`list_agent_versions`, `list_skills`, `get_budget_report`, which need `mcp:admin`). Before, an
administrator's MCP client read every team's runs, work requests, repositories, human steps, pull
requests, epics, schedules, orchestrations and reports, and could launch or cancel on any team. Now
those tools return only what the administrator's own team and organization memberships reach, and
`get_run` on another team's run answers as for a run that does not exist. Nothing is
stored differently; grants, consents and tokens are unchanged. An orchestration launched through MCP,
including one already running at the upgrade, acts on its later spawns without the administrator's
standing too, so one that spawns on a team its administrator does not belong to has those spawns
refused. An orchestration an administrator launched with a scoped personal access token before the
upgrade keeps their full standing until it ends.

**Actions.** An administrator whose MCP client reads or acts on teams they do not belong to joins
those teams, or uses the dashboard or the REST API for that work. To remove the standing of a running
orchestration an administrator launched with a scoped personal access token, end it.

**Verify.** With an administrator's MCP client, `list_teams` returns only the teams the administrator
belongs to, and `get_run` on a run of another team answers `Run not found.`

### An eval dataset given a team charges its runs to that team (`this PR (see the merge commit)`)

**Affected.** Deployments whose teams set a monthly budget cap (`Team.monthlyBudgetUsdCents`) and
whose platform administrators run offline evals (`EvalRunWorkflow`, the scheduled regression run).
Nothing changes on upgrade: no existing dataset is given a team, and existing datasets stay as they
are, so their runs are charged and capped exactly as before.

**What changes.** Creating or editing a dataset (`POST`/`PATCH /api/v1/platform/evals[/:id]`, the
New dataset dialog, the dataset page's **Team** picker) can now give it a team. From then on every
harness run of that dataset started afterwards is charged to that team: its model spend counts in
the team's and its organization's monthly spend, it is held to the team's monthly USD cap, and its
security events reach the team. A team already at its cap stops those runs at their first model call
(`BUDGET_EXCEEDED`; a run that completed some cases ends partial with `partial.reason`
`team_budget`). Runs already going keep their previous owner. A `POST /api/v1/platform/evals` with
`scope: "TEAM"` and no `teamId` now answers `400 DATASET_TEAM_REQUIRED` instead of creating a TEAM
dataset with no team. The nightly regression schedule now runs only a GLOBAL dataset with its
configured slug (the oldest, if several share it); before, it took any dataset with that slug, in no
set order. A schedule whose slug names only a TEAM or ORGANIZATION dataset now does nothing on each
fire. A dataset whose team is later deactivated is charged to nobody.

**Actions.** Before giving a dataset a team, check that team's cap leaves room for the benchmark (the
team's budget page, `GET /api/v1/teams/:id/budget`), or leave the dataset platform-wide. A client
that created TEAM datasets with no team sends a `teamId`, or creates them GLOBAL. Check that the
slug at `/admin/workflow-defaults` → nightly regression names a GLOBAL dataset
(`GET /api/v1/platform/evals` shows each dataset's scope).

**Verify.** `GET /api/v1/platform/evals` lists `teamId: null` for every existing dataset. After
giving a dataset a team and running it, `GET /api/v1/teams/<id>/budget` includes the run's spend.

### Adversary finding marks and keyed agent-row records: migration (`the commit that adds migration 20261214110000_adversary_finding_file_marks`)

**Affected.** Every deployment, on upgrade.

**What changes.** `adversary_findings` gains `human_acted_on_file` (`NOT NULL DEFAULT false`) and `updated_at`
(`NOT NULL DEFAULT now()`, indexed), and `adversary_finding_daily_rollups` gains `human_acted_on_file`
(`NOT NULL DEFAULT 0`). The Prisma client of the new gateway and worker selects them, so a database without them
fails the quality report and the rollup sweep. Findings now count as acted on by a person only when a review
thread names a line within five lines of theirs; a thread or finding with no line sets the separate file-only
mark, so `humanActedOnRate` reads lower than before for the same data. Rollup days built earlier read the
file-only count as zero until they are rebuilt. `WorkflowRun.agentResolutions` is now written as
`{ executions, order }`, one record per execution (the last eight); the old single-map form still reads, and a
worker older than this change cannot read the new form, so finish the worker rollout before follow-ups of runs
recorded by the new one are started.

**Actions.** Run `yarn db:deploy` (or the migration job of your deployment) before starting the new gateway and
worker. To restate the human-acted-on rate of days older than the recompute window, rebuild those days with the
workflow-run rollup backfill; nothing else is needed.

**Verify.** `_prisma_migrations` lists `20261214110000_adversary_finding_file_marks` as finished.

### Delivering agent runs need push permission; MCP follows the launcher (`the commit that adds agentRun.requirePushPermission`)

**Affected.** Every deployment where agent runs deliver (`deliver: branch` or `draft_pr`), or where an agent
launched as an agent run binds an MCP connection.

**What changes.** A delivering agent run now needs the person it acts for to hold write, maintain or admin
access to the repository on GitHub, asked at launch and again in the worker before the clone and the push,
whatever `repoAccess.mode` says and with no platform-ADMIN bypass. A launcher with read access or none, with no
linked GitHub login and no saved token for the repository, a run with no recorded launcher, a repository on
a provider other than GitHub or on a host with no platform credential, and a failed lookup are refused with
`PUSH_PERMISSION_REQUIRED`; `deliver: none` is unchanged. This includes re-runs, orchestration children and
pull-request feedback follow-ups of agent runs (judged as the original run's launcher), so a follow-up of a
pull request opened by someone without push access now fails. Service principals are unchanged by default:
they hold no GitHub identity, and their delivery (agent runs, follow-ups and orchestration writers) is
decided by the new ADMIN-only `agentRun.principalsMayDeliver`, which is on; turning it off refuses their
delivering runs. Separately, an
agent's MCP connection binds on an agent run only when the launcher is a member of the connection's owning
team or of a team it is shared with (else the run binds no MCP tool and its outcome says
`mcp: 'dropped_unreachable'`), and a run whose MCP binds has its `open` egress narrowed to `restricted`.

**Actions.** Before upgrading, make sure people who launch delivering agent runs have linked their GitHub
account (or saved a token for the repository) and hold write access. Where a team relies on non-GitHub
delivery, an administrator sets `agentRun.requirePushPermission` to `false` for that team or organization at
`/admin/platform-settings`. Where a team's service principals should no longer deliver, set
`agentRun.principalsMayDeliver` to `false` there. Where an MCP-bound agent's repository needs open egress (setup or
tests that reach arbitrary hosts), either add the hosts to the egress allowlist or set
`agentRun.mcpAllowOpenEgress` to `true` for that team.

**Verify.** A delivering launch by a user without push access answers `403` with `PUSH_PERMISSION_REQUIRED`;
the same launch with `deliver: none` starts. A delivering run's trace shows two `agent_run.push_permission`
events (`stage: start`, `stage: push`).

### Agent runs started from Slack record their status message: migration (`the commit that adds migration 20261214140000_run_input_slack_status_ts`)

**Affected.** Every deployment, on upgrade.

**What changes.** `run_inputs` gains `slack_status_ts` (nullable, no default): the `ts` of the status message
an agent run started from Slack (`/auto-swe run <org/repo> <prompt>` or the channel assistant's **Start agent
run** button) posted, which the worker edits with the run's outcome. `finalizeRun` in the new worker selects
the column for every run, and the new gateway writes it, so a database without it fails run finalization and
the Slack launch's status write. Separately, the status message is posted in a channel only when the channel
is registered to the repository's owning team or to a team the repository is shared with; anywhere else it
goes to the asker's direct message with the app. A re-run of a run started from Slack gets a request of its
own, and a re-run by someone other than the original requester runs at `STANDARD` instead of the stored tier.

**Actions.** Run `yarn db:deploy` (or the migration job of your deployment) before starting the new gateway and
worker. Where a team wants Slack launches' status in a channel, register that channel to the repository's
owning team (or a team the repository is shared with) at `/admin/slack-channels` (a channel registers on the
assistant's first contact; its team is set there); nothing else is needed.

**Verify.** `_prisma_migrations` lists `20261214140000_run_input_slack_status_ts` as finished.

### Agent versions can name a verifier agent: migration (`the commit that adds migration 20261214100000_agent_adversary_verifier`)

**Affected.** Every deployment, on upgrade.

**What changes.** `agents` gains a nullable `adversary_verifier_key` column. An Agent version with an adversary
and `adversaryVerify` on may name a separate agent for the verifier pass; left empty, the adversary verifies its
own findings as before. The Prisma client of the new gateway and worker selects the column, so a database
without it fails agent reads.

**Actions.** Run `yarn db:deploy` (or the migration job of your deployment) before starting the new gateway and
worker. Nothing else is needed.

**Verify.** `_prisma_migrations` lists `20261214100000_agent_adversary_verifier` as finished, and the agent
library's edit form shows a "Verifier agent key" field beside the adversary pairing.

### An eval dataset's team becomes a foreign key (`this PR (see the merge commit)`)

Migration: `20261214150000_eval_dataset_team_fk`.

**Affected.** Deployments that gave an eval dataset a team (`eval_datasets.team_id` set) and have
since hard-deleted a team row by hand. The dashboard and API only deactivate teams, so a deployment
that never ran a `DELETE FROM teams` is not affected.

**What changes.** `eval_datasets.team_id` references `teams.id` (`ON DELETE SET NULL`). Before adding
the constraint, the migration clears every `team_id` that names no team. Such a dataset keeps its
scope: a TEAM dataset left with no team is charged to nobody, which is already how its runs were
charged, since its team could not be found.

**Actions.** None required. To see beforehand which datasets the migration will clear:

```sql
SELECT d.id, d.slug, d.team_id
FROM eval_datasets d
WHERE d.team_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM teams t WHERE t.id = d.team_id);
```

To keep such a dataset with a team, give it an existing team afterwards (`PATCH
/api/v1/platform/evals/:id` with `teamId`).

**Verify.** The query above returns no rows after the migration.

### A team's members read its eval datasets, and its admins manage them (`this PR (see the merge commit)`)

**Affected.** Deployments with an eval dataset given a team (`GET /api/v1/platform/evals` lists a
`teamId`). Platform-wide and organization datasets are unaffected: they stay a platform
administrator's alone.

**What changes.** The eval API and the `/admin/evals` pages answered only `platform.catalog.manage`.
Now every member of a dataset's team reads it (`team.evals.read`): its cases, golden tests and
expectations, its lesson corpus, its harness runs, their results, trends and suite health. The
team's admins (team role `ADMIN`, `team.evals.manage`) create TEAM datasets of their team, edit them,
re-check their cases, replace or import their lesson corpus, link their team's repository's setup
secrets and start benchmark runs, which are charged to the team and held to its cap as before. A
team admin cannot make a dataset platform-wide or move it to a team they do not administer. Judge
rubrics, the nightly regression schedule and re-validation settings stay platform-only. A `read`
scoped personal access token now reaches the eval read routes, narrowed to the teams its owner
belongs to. A team admin's create holds at most `evals.teamMaxCases` cases (default 200), and their
re-screen answers `409 SCREEN_IN_PROGRESS` while the dataset's screen runs. Harness runs, their
results and trends are read by the team each run ran under, not the dataset's current team.

**Actions.** Before upgrading, review what each team dataset holds: a case's prompt, golden test,
expectations and lesson corpus become readable by every member of that team. Make a dataset whose
content the team should not read platform-wide (`PATCH /api/v1/platform/evals/:id` with
`teamId: null`, after unlinking any setup-secrets repository); its later runs are then charged to no
team.

A case's repository URL can carry a clone credential (a private fixture repository). Reads now
redact it, but the credential stays stored and is used by the harness; check whether any case of a
team dataset holds one, and move such a dataset platform-wide or rotate the credential:

```sql
SELECT c.id, c.dataset_id, d.team_id
FROM eval_cases c JOIN eval_datasets d ON d.id = c.dataset_id
WHERE c.repo_url ~ '^[a-zA-Z][a-zA-Z0-9+.-]*://[^/?#]*@';
```

**Verify.** As a member of a team that owns a dataset, `GET /api/v1/platform/evals` lists that
dataset and no other team's or platform-wide one, and `GET /api/v1/platform/evals/rubrics` answers
`403`.
