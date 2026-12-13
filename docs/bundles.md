# Bundles

> A bundle is a versioned, self-describing export of a tagged set of library entities (agents,
> skills, scanner patterns, and templates). It is the portable unit for moving reusable content
> between auto-swe deployments or between an author's local workspace and the platform.

---

## What a bundle carries

Only secret-free, deployment-portable library content is exported:

| Entity | Included |
|---|---|
| `Agent` | Global definitions with `modelSpec` or `inheritsModelFrom`, `systemPrompt`, `skillRefs`, `toolKeys`, and `runtime`, `reasoning` and the adversary pairing (`adversaryKey`, `adversaryRounds`) when the agent has them |
| `Skill` | Name, description, prompt text, `origin`, `isVerified` |
| `ScannerPattern` | Label, type, pattern, flags (safe subset only), `origin` |
| `WorkflowTemplate` | Active version's `WorkflowSpec`, `name`, `description`, `inputSchema`, `origin` |
| Plugin reference | A Claude Code plugin by reference: profile name, source coordinates, exact commit, expected content hash and the agents it is bound to. The plugin's files never travel; an export writes one for each harness profile an exported GLOBAL agent is bound to |

Connection **instances** (URLs, credentials, team bindings, `mcpConnectionId`) are **never**
exported. A bundle only *declares* the connection types its templates require through
`dependencies`, so an installer can re-wire them to local `Connection` rows.

## Manifest format (v3 and v4)

`packages/shared/src/bundle/index.ts` owns the schema and the hashing rules. The manifest looks
like:

```json
{
  "bundleSchemaVersion": 3,
  "metadata": {
    "name": "acme-support-pack",
    "version": "1.0.0",
    "createdAt": "...",
    "contentHash": "sha256-hex",
    "signature": "base64-ed25519",
    "signedBy": "acme-release-key"
  },
  "entities": { "agents": [], "skills": [], "scannerPatterns": [], "templates": [], "plugins": [] },
  "dependencies": [{ "connectionType": "git_repo" }, { "connectionType": "mcp" }]
}
```

The `contentHash` is a sha256 over the canonicalized manifest **minus** `metadata.contentHash`,
`metadata.signature`, and `metadata.signedBy`. Because the hash covers `metadata.name`,
`metadata.version`, `createdAt`, `source`, and `description`, a bundle's identity is bound to its
content: relabeling or re-versioning a signed bundle invalidates the hash and the signature.
Schema v1 bundles (which signed only entities and dependencies) are rejected outright. Schema v2,
v3 and v4 bundles are accepted, each hashing exactly as it was signed. A field a later version added
is refused in a manifest that declares an earlier one: `plugins` needs v3, and an agent's
`adversaryKey`, `adversaryRounds`, `adversaryRunTests`, `adversaryTools`, `adversaryVerify` or `adversaryVerifierKey` needs v4. The platform and the SDK write the lowest version the
content needs: v4 when some agent carries an adversary pairing field, v3 otherwise, so a bundle with
no pairing is byte-for-byte, and hash-for-hash, what it was before v4 existed. `entities.plugins` is
left out of the manifest when empty, so a bundle with no plugins has one spelling and one hash.

### Adversary pairing

An agent entry may carry the pairing of a multi-model agent run
([agent-runs.md §5](./agent-runs.md#5-worker-and-adversary-models)): `adversaryKey`, the agent whose model reviews
the agent's runs, and `adversaryRounds`, how many critique rounds it gets. An export writes each only
when the agent has a value, never `null`. On install the fields follow the `runtime` rule: absent
leaves the installed agent's value as it is, and `null` clears it. Both halves are checked with the
agent library's save rules. Rounds must be a whole number from 1 to 5 and need a key, and the key must
be a well-formed key of a launchable agent; these are checked before any write, and by `validateBundle`
in the SDK. Once the install has written every agent the bundle carries, each key the bundle sets must
name an active GLOBAL agent, one in the bundle or one already installed; otherwise the whole install is
refused (`400`) and nothing is written. A preview names a key that names neither in its `warnings`.

The three grounding switches, `adversaryRunTests`, `adversaryTools` and `adversaryVerify`, ride with the
pairing. An export writes each only when it is on; on install an absent switch leaves the installed agent's
value as it is and `false` turns it off. A switch that is on needs a key, as rounds do.
`adversaryVerifierKey`, the agent that makes the verifier call, is written only when set; on install an
absent field leaves the installed value and `null` clears it. It needs a key and `adversaryVerify`, and is
checked as the adversary key is.

### Plugin references

`entities.plugins` lists Claude Code plugins to install by reference:

```json
{
  "name": "acme-pack",
  "source": { "host": "github.com", "owner": "acme", "repo": "tools", "path": "plugins/pack" },
  "sha": "<40-hex commit>",
  "ref": "release/1.x",
  "contentHash": "<64-hex profile content hash>",
  "bindings": [{ "agentKey": "implementer" }]
}
```

`name` is the harness profile name (`profile.json`). `host` defaults to `github.com` and `path` to the
repository root. `sha` is the exact commit the folder is read at and `contentHash` the profile content
hash that read must reproduce ([harness-profiles.md](./harness-profiles.md)). `bindings` name GLOBAL
agents by key; a key may name an agent the bundle carries or one already installed. `ref` is
optional: a branch or tag name (1 to 255 characters; no control characters, space, DEL, `~ ^ : ? * [`,
backslash, `..`, `//`, a `.` path component, a trailing `/` or `.lock`, no leading `-` or `/`; and no
`@{`, leading `refs/` or `#`, and not a 40- or 64-hex commit id) that the created profile follows for
update checks. It never selects content: the install reads exactly `sha`. A bundle with no `ref` is
byte-for-byte what it was without the field, and hashes the same; the schema version stays 3. An
installation that predates the field does not read `ref`, so a bundle carrying one needs this version
for its profile to follow that ref. An export writes `ref` only for a profile whose ref is not `HEAD` and passes this rule; a ref that does not pass is left out and named in the export's `warnings` (see [Exporting a bundle](#exporting-a-bundle)). The
hash covers these entries, so a signature binds the commit and the expected content.

## Trust model

Bundles can be signed offline with an ed25519 private key. On install, the gateway re-derives the
content hash and verifies the detached signature against the deployment's trust anchors.

| Verification | Meaning |
|---|---|
| `VERIFIED` | Signature validates against a key in `BUNDLE_TRUSTED_KEYS` and the content hash matches |
| `UNVERIFIED` | No signature, or no matching trusted key; install is still allowed but flagged |

A bundle whose content hash does not match its manifest is not installed as unverified: the install is
refused with `400`. Likewise a bundle that declares a dependency on a connection type with no
connector behind it is refused, and `validateBundle` in the SDK reports both before shipping.

`BUNDLE_TRUSTED_KEYS` is env-only (a JSON array of `{ id, publicKeyPem }`) so that DB write access
does not let an attacker mark arbitrary content as verified. `BUNDLE_MAX_BYTES` caps the size of a
bundle, whether fetched from a URL or sent inline by a file upload (default 5 MB; the inline routes
accept a request body of that size plus a small envelope). `GET /api/v1/platform/bundles/limits`
(ADMIN) returns the effective cap as `{ data: { maxBytes } }`, which the Bundles page's file picker checks
against.

## Authoring a bundle

Use `@auto-swe/sdk` (`definePlugin` writes a plugin reference; `validateBundle` checks its shape: a
40-hex commit, a 64-hex content hash, unique names, no agent bound twice) in scripts or the `auto-swe bundle` CLI subcommand (no token required):

```typescript
import { defineAgent, defineBundle, signBundle, validateBundle } from '@auto-swe/sdk';

const manifest = defineBundle({
  name: 'acme-support-pack',
  version: '1.0.0',
  description: 'Support reply agents and skills for Acme',
  agents: [defineAgent({ key: 'acme.supportResponder', name: 'Support Responder', /* ... */ })],
  skills: [defineSkill({ name: 'support-kb-retrieval', promptText: '...' })],
  dependencies: [{ connectionType: 'mcp' }],
});

const signed = signBundle(manifest, privateKeyPem, 'acme-release-key');
const { ok, errors } = validateBundle(signed);
```

`validateBundle` checks the schema, re-derives the content hash, refuses a dependency on a connection
type outside the supported list, and runs the same scanner-pattern safety gate the server applies. It is intentionally pure and synchronous so it runs in CI.

The CLI also scaffolds, validates, and signs:

```bash
auto-swe bundle init ./support-pack --name acme-support-pack --version 1.0.0
auto-swe bundle validate ./support-pack/manifest.json
auto-swe bundle sign ./support-pack/manifest.json --key=release-key.pem
```

`@auto-swe/sdk` is a private workspace package that is never published, so the scaffold's
`package.json` links it from the auto-swe checkout the CLI runs from
(`"@auto-swe/sdk": "link:<checkout>/packages/sdk"`) rather than naming a registry version. Build
that checkout once, and install the scaffold with Yarn or pnpm, which understand `link:`. The
starter agent's key is namespaced by the bundle name (`<name>.reviewer`) so installing the starter
cannot replace the platform's own `reviewer`.

## Exporting a bundle

A platform ADMIN exports the GLOBAL library with `POST /api/v1/platform/bundles/export`, body `{ name, version,
origin? }`. `origin` selects the content with one provenance tag, such as `swe-starter`; omitted, the export takes
all GLOBAL content. The CLI runs the same export: `auto-swe bundles export <name> <version> [--origin=TAG]
[-o <path>]`.

The response is `{ data, warnings }`. `data` is the manifest. `warnings` is an array of fixed-format strings and
is always present, empty when no warning applies. The CLI prints each warning to stderr as `warning: <text>` and
keeps stdout to the manifest, so a redirect captures the manifest alone.

A warning says what the export could not carry faithfully. A plugin reference whose profile ref is not exportable
(a commit id, a name under `refs/`, one with `#` or `@{`, or one outside the rule under Plugin references) is
exported without a `ref`, so the imported profile follows `HEAD`. The warning names the plugin and the reason, and
never the ref.

## Installing a bundle

Admin-only routes under `/api/v1/platform/bundles` support install from a file or a URL:

```bash
auto-swe bundles install ./support-pack/manifest.json
auto-swe bundles install-from-url https://releases.acme.example/support-pack/1.0.0/manifest.json
auto-swe bundles list
```

On install the gateway:

1. Parses and validates the manifest schema.
2. Re-derives the content hash and verifies the signature against `BUNDLE_TRUSTED_KEYS`.
3. Validates every scanner pattern for unsafe flags, compile errors, and length limits, and scans
   every skill's text with the injection and exfiltration patterns. The skill scan is advisory:
   findings are returned in the response's `warnings` and recorded on the skill's revision, and
   never refuse the install. Every agent's `runtime` is checked against its own model with the
   agent library's rule: `claude-code` on a version that names a non-Anthropic model refuses the
   install (and fails `validateBundle` in the SDK). An agent the bundle puts on a harness adds an
   advisory warning naming the harness — for `claude-code`, that it holds a model credential inside
   the workspace container ([agents.md §3.7](./agents.md#37-runtimes-mastra-and-the-harnesses)).
   Every agent's adversary pairing is checked with the agent library's rules (see
   [Adversary pairing](#adversary-pairing)).
   An agent a bundle creates or rewrites installs unverified: re-installing over an existing
   GLOBAL agent replaces its prompt in place and clears `isVerified`, whatever the bundle's trust
   state. A bundle's `metadata.source` becomes the `origin` of every row it writes, so the install
   refuses a source that is the seeded content's origin (`swe-starter`) or that starts with
   `system:`: provenance checks read those origins as the platform's own, and a bundle must not
   be able to claim one.
4. Refuses, with `409 PROTECTED_CONTENT_OVERWRITE`, any bundle entry that would replace GLOBAL
   content the deployment owns — a seeded built-in (`origin = 'swe-starter'`, or a core row with a
   null origin) or an admin-authored row (`origin` null): an agent by key, a skill by name, a
   scanner pattern by label, a workflow template by name. The response's `conflicts` names every
   one, by kind. The check runs inside the install transaction, immediately before the writes, so
   it decides on the rows the writes then act on. A bundle may replace its own earlier content
   freely. Passing `overwriteProtected: true` (CLI: `--overwrite-protected`) replaces protected
   content deliberately. Both outcomes are audited against the `Bundle` entity: a refusal records
   the conflicts, and a forced install records exactly which protected keys it replaced
   (`replacedProtected`), not only that the flag was set.
5. Installs a template without rewriting history. A new template is created at v1, ACTIVE, and is
   never made the global default. For an existing template a changed spec is appended as a new
   version — no existing version is rewritten, since runs pin their version — and it becomes active
   only while the template is still ACTIVE on the version the previous install wrote (the newest
   version with no author). A version an admin promoted, or an archived template, is left as it is;
   `isDefault` and `status` are never written on an existing template.
   A skill whose text or description changed gets a new immutable revision (runs that already
   started keep the text they pinned); an unchanged one does not.
6. Strips deployment-local IDs and re-establishes `Agent`/`Skill`/template ownership in the target
   deployment.
7. Records the result as an `InstalledBundle` row, marking it `VERIFIED` or `UNVERIFIED`.
8. Installs plugin references (see below), after the bundle's agents exist and before the
   registry row is written.

### Installing plugin references

For each plugin the gateway reads the folder at the pinned `sha` with the guarded fetcher (host
policy, SSRF guard, no redirect left unchecked), validates and scans it as an approval does, and
requires the computed content hash to equal the bundle's. All of that happens before any write:

- A hash that differs answers `400 BUNDLE_PLUGIN_HASH_MISMATCH` naming the plugin; a folder that is
  not a valid profile (or names a different profile) answers `400 BUNDLE_PLUGIN_INVALID`; a refused
  or failed fetch answers `BUNDLE_PLUGIN_FETCH_FAILED` with a fixed message. Nothing is written.
- A profile of that name is created with `hooksEnabled: false` and its first version approved by the
  installing admin. Only a platform admin switches hooks on, separately, and that switch needs the
  latest version the admin reviewed ([harness-profiles.md §7](./harness-profiles.md#7-the-hook-switch)).
  The profile's `ref` is the reference's `ref`, or `HEAD` when it has none, so its update check
  follows that branch or tag, or the repository's default branch. A reused profile keeps the ref it
  has. The preview shows the ref.
- A profile of that name that already holds a version with the same content hash is reused, and its
  hook switch is not touched. A name approved with different content answers
  `409 PROTECTED_CONTENT_OVERWRITE` with the name under `conflicts.plugins`; `overwriteProtected`
  does not lift it, because a bundle cannot replace an approved snapshot.
- The approval warnings (structure and scanner findings) of every profile the install would create
  come back in `warnings`, and the install answers `409 WARNINGS_UNACKNOWLEDGED` with them until the
  request carries `acknowledgeWarnings: true` (CLI: `--acknowledge-warnings`). A reused profile was
  approved earlier and needs no acknowledgement.
- Each binding cuts a new version of the named GLOBAL agent with the plugin name appended to
  `harnessProfiles`; older versions are never changed. It applies only when the agent runs on the
  `claude-code` runtime (the bundle's own agent entry counts); an agent that is missing, on another
  runtime, or already bound is reported in `warnings` or skipped. A binding that would give the agent
  two plugins of one name, or name one profile twice, fails the install with `PROFILE_NAME_COLLISION`
  or `PROFILE_DUPLICATE`, and the whole install is rolled back.
- A reused profile is bound at its latest version. When the bundle's referenced version is not the
  latest, the install warns with both numbers and projects no skills for that plugin.
- After the transaction commits, the plugin's skills are projected into `<plugin>:<skill>` rows for
  runtimes other than `claude-code` ([harness-profiles.md §13](./harness-profiles.md#13-skill-projection-for-other-runtimes)).
  The outcome, including every skill refused by `skills.import.blockOnScanWarnings` or a hand edit, is
  part of `warnings`; a projection failure never undoes the install. A bundle that names a projected
  skill as a plain GLOBAL skill is refused with `409 SKILL_PLUGIN_MANAGED`, and one whose agent
  references a skill of a disabled plugin with `400 SKILL_PLUGIN_DISABLED`; nothing is installed.

The response carries `plugins: { bound, created, reused }` and `counts.plugins` when the bundle has
plugin references. `bound` lists each plugin with the `boundVersion` its agents run.

### Previewing before install

`POST /api/v1/platform/bundles/preview` (a `bundle` inline, or a `url` to fetch) runs the same
checks as an install through one shared validation, and returns the bundle's trust state and
signer, the version already installed under its name, each entry it would create or replace (with a
flag on every entry that replaces protected content), the advisory scan findings in its skills, the
`plugins` it would create (hooks off), reuse or refuse as a conflict (each with its approval warnings
and the outcome of every binding; the preview reads the pinned commits, so it fails on a hash
mismatch as an install does), and
a `blockedReason` when this deployment would refuse it (an unverified bundle while unverified
installs are off). It writes nothing. The Bundles page always previews first; the install
dialog needs a ticked box to replace protected content, and an unverified bundle needs a second
"Install unverified bundle" confirmation. `install-from-url` takes the previewed `expectedContentHash`
and answers `409 BUNDLE_CHANGED` when the URL now serves different content, so what is installed is
what was reviewed. The inline `POST /api/v1/platform/bundles/install` takes the same
`expectedContentHash` and answers `409 BUNDLE_CHANGED` when the bundle sent differs from the one
previewed.

### Installing from a file on the Bundles page

The Bundles page also installs from a local `.json` file, picked or dropped onto the page. The
browser reads and parses the file (invalid JSON, a non-object, or a file over the server's cap
(5 MB unless `BUNDLE_MAX_BYTES` says otherwise) is reported without sending anything), sends the parsed bundle to `preview`, and shows the same dialog as a URL
install: trust state, what is created or replaced, the protected-content checkbox, and the second
"Install unverified bundle" confirmation. The install then posts the bundle to `bundles/install`
with the previewed content hash, under the same validation, trust, scan and protected-replace rules
as every other install path. Skills from a bundle always install unverified, whatever the bundle's trust state.

Exported templates may embed local connection references (e.g. an `mcp` node's `connectionRef`); the
installer preserves the spec but those references only resolve if a matching `Connection` is created
separately.

## Limitations

- **Protection is by origin, and `overwriteProtected` is all-or-nothing.** A row counts as the
  deployment's when its origin is null or `swe-starter`; content another bundle installed can be
  replaced by any later bundle that ships the same key, name or label. A forced install replaces
  every conflict it names — there is no per-entry opt-in.
- **The protected check is not a lock.** It reads inside the install transaction, but a row created
  concurrently by another transaction after that read — a `syncBuiltins` on another gateway booting
  at the same moment — can still be overwritten.
- **A bundle-written template version can carry the seeded origin.** A forced install appends its
  version but rewrites the template's `origin` only while the template is active on the previous
  author-less version. If an admin had moved the template or archived it, the origin stays
  `swe-starter`, and activating that version later leaves a bundle-written spec under the seeded
  origin.
- **A bundle's template versions are indistinguishable from built-in ones.** Both are authorless, so
  "the version the previous install wrote" is the newest authorless version. After a forced install
  over a built-in template, the next built-in sync and the next bundle install each see the other's
  version as the previous one.
- **An install warns about container images; it does not refuse them.** Every template version an
  install writes — a new template's v1, or the version an upgrade appends and may make active — gets
  the `WorkflowShellAudit` rows a canvas save would write for its container code and authored gate
  commands, with the installing platform admin as author and no team. A `shell` or `containerStep`
  node (or `runContainerStep` step) naming an image that is not a built-in shell image is installed,
  and the install and its preview each return a warning naming the template, node and image. A
  container step is checked when it runs against the allowlist of the team that owns the run's
  repository, so the step fails on every repository whose team has not added that image.
- **Bundles do not export connection instances.** A template that needs a repository, an issue
  tracker, a document store or an MCP server only declares `dependencies[].connectionType` — one of
  the types in a fixed allowlist (`git_repo`, `mcp`, `issue_tracker`, `notion`, `confluence`,
  `zendesk`, `slack_workspace`). Install creates no `Connection` row and maps nothing; it only
  refuses a bundle that declares a type outside the list, and the operator creates the rows. A
  bundle cannot declare a dependency on `http_api` or `hubspot`, because neither is on the
  allowlist; nothing in the install code treats them differently, so this is a current limitation
  and not a technical constraint.
- **No central registry.** There is no auto-swe marketplace or hosted registry; distribution is
  file/URL based and trust is pinned to ed25519 public keys.
- **MCP connection IDs are not portable.** A template spec referencing an `mcp` connection will
  carry a local UUID; another deployment must create an `mcp` `Connection` and update the template
  or the node will fail at run time. A connection's tool allowlist, result screening and
  `integration` marker are connection config too, so a bundle does not carry them: the installing
  deployment sets them on its own connection.
- **Template versions are exported as a single spec.** The active version is frozen into the bundle;
  experiment versions and version history are not carried.
- **A bundle without a `runtime`, `reasoning` or adversary pairing leaves an installed agent's value as it is.** Absent
  is not the same as `null`: a manifest written before the field existed must not clear an admin's
  choice, so only an explicit `null` clears it on re-install, and a new agent starts with none. An
  export writes each field only for an agent that has a value, so a bundle of agents with none
  hashes as it did before the fields existed.
- **Only the deployment knows whether an adversary key exists.** `validateBundle` checks a pairing's
  shape and that its key is launchable; whether the key names an active agent is known only at
  install. A pairing the bundle leaves absent is the installed one, and the install re-checks only its
  shape, as an edit of another field in the agent library does.
- **A plugin reference's `ref` only sets a created profile's ref.** It does not change the commit
  read (always `sha`), and a reused profile keeps its own ref, so installing a bundle never moves
  an existing profile onto a branch. The bytes are read from the source host at install time, so
  an install needs that host to be reachable and approved (`github.repositoryHosts`).
- **An export skips a plugin with no usable approved commit, and does not say so.** A profile an exported agent
  is bound to is left out of the plugin references when it has no version, or when its newest version's commit is
  not a full 40-character sha. No warning names it, and the bindings it would have carried are not exported
  either, so an import does not bind those agents to that plugin.
- **Plugins are exported only for bound agents.** An export writes a plugin reference for each
  profile that the head version of an exported GLOBAL agent is bound to, at its newest approved
  commit; a profile no exported agent uses is not exported, and neither are enablements or hook
  switches. A plugin's projected skills are left out of the export's `skills`; they come back from the
  plugin.
- **A reused older plugin version is not the one that runs.** A bundle that references a version older
  than the profile's latest binds the agents to the latest version and says so in `warnings`.
- **Skill/tool bindings are resolved at install time, not at export.** If a bundle references a tool
  or skill key that does not exist in the target, the install succeeds but the agent may fail when
  the workflow reaches that node.
