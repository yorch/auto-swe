import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { z } from 'zod';
import {
  adversaryPairingError,
  isReservedTemplateName,
  isReservedTemplateOrigin,
} from '../lib/agentRun.js';
import { validRef } from '../lib/gitRefName.js';
import { ProfileNameSchema } from '../lib/harnessProfile/manifest.js';
import { inputSchemaProblems } from '../lib/inputSchema.js';
import { parseProviderModelSpec } from '../lib/modelSpec.js';
import {
  checkRegexSafety,
  MAX_PATTERN_SOURCE_LENGTH,
  MAX_SKILL_PROMPT_TEXT_LENGTH,
  SAFE_FLAGS_MESSAGE,
  SAFE_FLAGS_RE,
} from '../lib/regexSafety.js';
import { SCANNER_PATTERN_TYPES } from '../lib/scannerPatternTypes.js';
import { stableStringify } from '../lib/stableJson.js';
import { IMPLEMENTER_RUNTIMES, REASONING_LEVELS, runtimeModelError } from '../types/api.js';
import { collectShellNodes } from '../workflow/containerCode.js';
import { MacroUseError, materializeUses } from '../workflow/macros.js';
import { isShellImageAllowed } from '../workflow/shellImageAllowlist.js';
import { type WorkflowSpec, WorkflowSpecSchema } from '../workflow/spec.js';
import { formatValidationIssue, validateSpec } from '../workflow/validateSpec.js';

/**
 * Bundle format (P4/WS1) — a versioned, self-describing export of a *tagged set*
 * of library entities, portable across deployments.
 *
 * Only secret-free, deployment-portable library content travels in a bundle:
 * Agents, Skills, scanner patterns, and Templates. Connection **instances**
 * (which hold URLs/credentials and team bindings) are NEVER exported — a bundle
 * only *declares* the connection types its content requires, via `dependencies`.
 * Deployment-local fields (ids, team/credential/mcp bindings, timestamps,
 * versions) are stripped on export and re-established on install.
 *
 * ## Schema version history
 *
 * - **v1** — `contentHash` covered `{ entities, dependencies }` ONLY. The bundle's
 *   *identity* (`metadata.name`, `metadata.version`, `createdAt`, `source`) was
 *   outside the signed payload, so a vendor-signed bundle could be relabelled to
 *   any name/version and still install as VERIFIED (and `InstalledBundle` upserts
 *   by name, so signed content could shadow another bundle's identity), and an old
 *   signed release could be replayed under a bumped version string.
 * - **v2** — `contentHash` covers the WHOLE manifest minus the three fields that
 *   cannot be self-referential (`metadata.contentHash`, `metadata.signature`,
 *   `metadata.signedBy`). Identity is therefore signed.
 *
 * - **v3** — adds `entities.plugins`: references to Claude Code plugins (a profile name, the
 *   source coordinates, an exact commit, the expected profile `contentHash` and agent bindings by
 *   key). The hash rule is unchanged; the entries are part of `entities`, so they are signed. The
 *   plugin's bytes never travel: install reads the commit and refuses a content hash that differs.
 *
 * - **v4** — adds `adversaryKey` / `adversaryRounds` on an agent: the adversary pairing of a
 *   multi-model agent run, and the pairing's optional grounding flags `adversaryRunTests`,
 *   `adversaryTools` and `adversaryVerify`, and the verifier's agent `adversaryVerifierKey`. The
 *   hash rule is unchanged. A producer writes v4 only
 *   when some agent carries one of these fields ({@link bundleSchemaVersionFor}), so a bundle
 *   without a pairing is still written as v3 and hashes exactly as it did before v4 existed.
 *
 * **v1 bundles are rejected, not silently re-interpreted.** {@link parseBundle}
 * throws {@link BundleSchemaVersionError} for any schema version it does not accept, so a
 * v1 bundle can never verify under the v2 rules (its hash would simply mismatch,
 * but failing early gives an actionable error instead of "content hash mismatch").
 * Publishers must re-emit and re-sign with a current toolchain. **v2 and v3 bundles are still
 * accepted** (they hash exactly as they were signed); a field a later version added is refused in
 * a manifest that declares an earlier one. This build writes v3, or v4 when an agent carries an
 * adversary pairing field.
 */
export const BUNDLE_SCHEMA_VERSION = 4 as const;

/** The version a bundle with no v4-only field is written as (plugins need v3). */
export const BASE_BUNDLE_SCHEMA_VERSION = 3 as const;

/** The schema versions {@link parseBundle} accepts. */
export const ACCEPTED_BUNDLE_SCHEMA_VERSIONS: readonly number[] = [2, 3, 4];

export { SCANNER_PATTERN_TYPES } from '../lib/scannerPatternTypes.js';

export const BundleSkillSchema = z.object({
  // Same cap as the admin API: the description is model-visible (the skill menu).
  description: z.string().max(1000).nullable().optional(),
  isVerified: z.boolean().optional(),
  name: z.string().min(1),
  origin: z.string().nullable().optional(),
  // Same length cap as the admin API (`POST /admin/skills`): a bundle must not
  // be a way to smuggle in a promptText the API would refuse.
  promptText: z.string().max(MAX_SKILL_PROMPT_TEXT_LENGTH),
});

/** A skill attachment on an exported Agent, referenced by skill name. */
export const BundleAgentSkillSchema = z.object({
  skill: z.string().min(1),
  sortOrder: z.number().int().optional(),
});

export const BundleAgentSchema = z.object({
  /**
   * The adversary pairing (schema v4): the agent key whose model reviews this agent's runs, and how
   * many critique rounds it gets. Absent leaves an installed agent's value as it is; `null` clears
   * it. Export writes each only when set. Install refuses a pairing the agent library would refuse
   * on save (`adversaryPairingError`, and a key that names no active GLOBAL agent once the bundle's
   * own agents are written).
   */
  adversaryKey: z.string().nullable().optional(),
  adversaryRounds: z.number().nullable().optional(),
  /**
   * The pairing's opt-in grounding (schema v4): tests on a review copy, read-only tools, a
   * verifier. Absent leaves an installed agent's value as it is. Export writes each only when true;
   * install refuses one without an adversary key, as the agent library does.
   */
  adversaryRunTests: z.boolean().optional(),
  adversaryTools: z.boolean().optional(),
  /**
   * The agent that runs the verifier pass instead of the adversary (schema v4). Absent leaves an
   * installed agent's value as it is; `null` clears it. Export writes it only when set; install
   * refuses one without an adversary key and `adversaryVerify`, as the agent library does.
   */
  adversaryVerifierKey: z.string().nullable().optional(),
  adversaryVerify: z.boolean().optional(),
  description: z.string().nullable().optional(),
  inheritsModelFrom: z.string().nullable().optional(),
  isVerified: z.boolean().optional(),
  key: z.string().min(1),
  modelSpec: z.string().nullable().optional(),
  name: z.string().min(1),
  origin: z.string().nullable().optional(),
  /**
   * The loop that drives the agent in a workspace (`mastra` | `claude-code`).
   * Absent leaves an installed agent's runtime as it is; `null` clears it (no
   * opinion). The same field the agent library sets, and the same ADMIN floor:
   * only an admin installs a bundle.
   */
  /**
   * How hard the agent's model reasons (`off` | `low` | `medium` | `high`).
   * Absent leaves an installed agent's level as it is; `null` clears it (no
   * opinion). Export writes it only when set, so a bundle of agents with no
   * level hashes as it did before the field existed.
   */
  reasoning: z.enum(REASONING_LEVELS).nullable().optional(),
  runtime: z.enum(IMPLEMENTER_RUNTIMES).nullable().optional(),
  skills: z.array(BundleAgentSkillSchema).optional(),
  systemPrompt: z.string().nullable().optional(),
  toolKeys: z.array(z.string()).nullable().optional(),
});

export const BundleScannerPatternSchema = z.object({
  // Safe flag subset only (i,m,s,u,v) — `g`/`y` are rejected to prevent the
  // stateful-lastIndex bug in cached RegExps. Policy lives in `regexSafety` and
  // is imported, not restated: this schema, the scanner-pattern API schema, and
  // `checkRegexSafety` must never be able to disagree about which flags are legal.
  flags: z.string().regex(SAFE_FLAGS_RE, SAFE_FLAGS_MESSAGE).optional(),
  label: z.string().min(1).max(200),
  origin: z.string().nullable().optional(),
  // Same length cap as the admin API (`POST /admin/scanner-patterns`): a bundle
  // must not be a way to smuggle in a pattern the API would refuse.
  pattern: z.string().min(1).max(MAX_PATTERN_SOURCE_LENGTH),
  type: z.enum(SCANNER_PATTERN_TYPES),
});

/**
 * A bundle template's spec with any `uses` expanded into flat nodes, or the
 * message of the {@link MacroUseError} that stopped it. The manifest keeps the
 * authored spec (it is inside the content hash and the signature); everything
 * that checks or installs a template reads this flat form.
 */
export function materializeBundleSpec(
  raw: unknown
): { ok: true; spec: unknown } | { ok: false; message: string } {
  try {
    return { ok: true, spec: materializeUses(raw) };
  } catch (err) {
    if (err instanceof MacroUseError) {
      return { message: err.message, ok: false };
    }
    throw err;
  }
}

export const BundleTemplateSchema = z.object({
  description: z.string().optional(),
  /**
   * Run-input contract, validated against the same `InputSchema` subset the
   * template API accepts. Checked but NOT transformed — the value is inside the
   * content hash, so the schema must never rewrite it.
   */
  inputSchema: z
    .unknown()
    .nullable()
    .optional()
    // Typed as a plain boolean predicate on purpose: a type-guard refine would
    // narrow the field to `InputSchema`, and the exporter feeds it a Prisma Json.
    .superRefine((v, ctx) => {
      for (const message of v == null ? [] : inputSchemaProblems(v)) {
        ctx.addIssue({ code: 'custom', message });
      }
    }),
  name: z.string().min(1),
  origin: z.string().nullable().optional(),
  /**
   * The active version's WorkflowSpec, exported verbatim. NOTE: a spec may embed
   * deployment-local references — e.g. an `mcp` node's `connectionRef` (a local
   * Connection id) — which won't resolve on another deployment; the `dependencies`
   * manifest flags the required connection types so the installer can re-wire them.
   *
   * Shape-checked against `WorkflowSpecSchema` but kept as the raw value: the
   * spec is inside the content hash, and a parse that applied defaults would
   * make a manifest hash differently from the bytes its author signed. A bundle
   * installs a template as ACTIVE, so an unparseable spec must be refused here
   * rather than discovered by the first run that tries to load it.
   */
  spec: z.unknown().superRefine((v, ctx) => {
    const materialized = materializeBundleSpec(v);
    if (!materialized.ok) {
      ctx.addIssue({ code: 'custom', message: materialized.message, path: [] });
      return;
    }
    const parsed = WorkflowSpecSchema.safeParse(materialized.spec);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path });
      }
    }
  }),
});

/** Where a plugin's commit is read from. `host` defaults to github.com, `path` to the repository root. */
export const BundlePluginSourceSchema = z.object({
  host: z.string().min(1).max(253).optional(),
  owner: z.string().min(1).max(100),
  path: z.string().max(1000).optional(),
  repo: z.string().min(1).max(100),
});

/**
 * A plugin the bundle installs by reference: the bytes never travel. Install reads `source` at the
 * exact commit `sha` with the guarded fetcher and requires the folder's profile content hash to
 * equal `contentHash`. `bindings` append the plugin to the named GLOBAL agents.
 *
 * `bindings` is required (an empty list is explicit) and nothing here has a default: the parsed
 * value is what the content hash covers, and a default would hash differently from the bytes the
 * author signed.
 */
export const BundlePluginSchema = z.object({
  bindings: z.array(z.object({ agentKey: z.string().min(1).max(200) })),
  /** sha256 of the profile snapshot (`computeContentHash` of the harness profile), 64 hex digits. */
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** The profile name (`profile.json` `name`). */
  name: ProfileNameSchema,
  /**
   * A branch or tag name the created profile follows for later update checks. Optional with no
   * default (absent hashes as before; the profile's ref is then `HEAD`). The install still reads
   * exactly `sha`; the ref never selects content. See `pluginRefProblem` for what a ref may be.
   */
  ref: z.string().min(1).max(255).optional(),
  /** The 40-hex commit the folder is read at. */
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  source: BundlePluginSourceSchema,
});

export const BundleEntitiesSchema = z.object({
  agents: z.array(BundleAgentSchema).default([]),
  // Optional with no default: a v2 bundle (no plugins) must hash as it was signed.
  plugins: z.array(BundlePluginSchema).optional(),
  scannerPatterns: z.array(BundleScannerPatternSchema).default([]),
  skills: z.array(BundleSkillSchema).default([]),
  templates: z.array(BundleTemplateSchema).default([]),
});

/** A connector/connection type the bundle's content needs present in the target. */
export const BundleDependencySchema = z.object({ connectionType: z.string().min(1) });

export const BundleMetadataSchema = z.object({
  /**
   * sha256 over the canonicalized manifest minus `contentHash`/`signature`/`signedBy`
   * — integrity check on install. Covers `name` and `version`, so the bundle's
   * identity is bound to its content (see the schema-version history above).
   */
  contentHash: z.string(),
  createdAt: z.string(),
  description: z.string().optional(),
  name: z.string().min(1),
  /** Detached base64 signature over `contentHash`; absent = unsigned. */
  signature: z.string().optional(),
  /** Label/id of the key that signed it (informational; verified against trusted keys). */
  signedBy: z.string().optional(),
  /** Free-form provenance, e.g. the origin tag or source deployment. */
  source: z.string().optional(),
  version: z.string().min(1),
});

export const BundleManifestSchema = z.object({
  bundleSchemaVersion: z.union([z.literal(2), z.literal(3), z.literal(4)]),
  dependencies: z.array(BundleDependencySchema).default([]),
  entities: BundleEntitiesSchema,
  metadata: BundleMetadataSchema,
});

export type BundleSkill = z.infer<typeof BundleSkillSchema>;
export type BundleAgent = z.infer<typeof BundleAgentSchema>;
export type BundlePlugin = z.infer<typeof BundlePluginSchema>;
export type BundlePluginSource = z.infer<typeof BundlePluginSourceSchema>;
export type BundleScannerPattern = z.infer<typeof BundleScannerPatternSchema>;
export type BundleTemplate = z.infer<typeof BundleTemplateSchema>;
export type BundleEntities = z.infer<typeof BundleEntitiesSchema>;
export type BundleDependency = z.infer<typeof BundleDependencySchema>;
export type BundleMetadata = z.infer<typeof BundleMetadataSchema>;
export type BundleManifest = z.infer<typeof BundleManifestSchema>;

// ── Response shapes of `/api/v1/platform/bundles` (gateway, web and CLI share them) ──

export type BundleTrustState = 'VERIFIED' | 'UNVERIFIED';

/** An installed-bundle registry row; `TDate` is `Date` in the gateway, a string on the wire. */
export interface InstalledBundleRow<TDate = string> {
  name: string;
  version: string;
  source: string | null;
  trustState: string;
  signedBy: string | null;
  createdAt: TDate;
  updatedAt: TDate;
}

export interface BundleInstallCounts {
  agents: number;
  skills: number;
  scannerPatterns: number;
  templates: number;
  /** Present only when the bundle carries plugins. */
  plugins?: number;
}

/** What an install tells its caller (the gateway adds audit-only fields beside these). */
export interface BundleInstallResult {
  counts: BundleInstallCounts;
  /** VERIFIED when the bundle's signature matched a trusted key, else UNVERIFIED. */
  trustState: BundleTrustState;
  signedBy: string | null;
  warnings: string[];
  /** Plugins the install created a profile for, and ones it found already approved. */
  plugins?: {
    created: string[];
    reused: string[];
    /** The profile version an agent bound to each plugin runs (always the latest approved). */
    bound: { name: string; action: 'create' | 'reuse'; boundVersion: number }[];
  };
}

/** Thrown when a manifest declares a bundle schema version this build cannot trust. */
export class BundleSchemaVersionError extends Error {}

/**
 * Everything the content hash covers: the whole manifest except the three
 * metadata fields that cannot be inside their own input.
 */
export interface ContentHashInput {
  bundleSchemaVersion: number;
  dependencies: BundleDependency[];
  entities: BundleEntities;
  metadata: Omit<BundleMetadata, 'contentHash' | 'signature' | 'signedBy'> &
    Partial<Pick<BundleMetadata, 'contentHash' | 'signature' | 'signedBy'>>;
}

/**
 * sha256 over the canonicalized manifest, excluding only `metadata.contentHash`
 * (self-referential) and `metadata.signature` / `metadata.signedBy` (applied
 * *over* the hash). Stable across key ordering, so the same manifest always
 * hashes identically regardless of export iteration order.
 *
 * Identity (`name`, `version`, `createdAt`, `source`, `description`) is inside the
 * hash — a signature over the hash therefore binds content to identity, and a
 * relabelled or version-bumped copy of a signed bundle fails the integrity gate
 * before the signature is even considered. Taking the whole manifest rather than
 * an explicit field list means a metadata field added later is signed by default.
 */
export function computeContentHash(input: ContentHashInput): string {
  const { contentHash: _hash, signature: _sig, signedBy: _by, ...signedMetadata } = input.metadata;
  return createHash('sha256')
    .update(
      stableStringify({
        bundleSchemaVersion: input.bundleSchemaVersion,
        dependencies: input.dependencies,
        entities: input.entities,
        metadata: signedMetadata,
      })
    )
    .digest('hex');
}

/** Everything a caller supplies to assemble a manifest; the rest is derived. */
export interface BuildBundleManifestInput {
  entities: BundleEntities;
  dependencies?: BundleDependency[];
  name: string;
  version: string;
  /** Defaults to now. Inside the hash, so a re-export is a distinct artifact. */
  createdAt?: string;
  description?: string;
  source?: string;
}

/** Whether an agent entry carries a v4-only field (the adversary pairing or its grounding). */
function hasAdversaryField(a: BundleAgent): boolean {
  return (
    a.adversaryKey !== undefined ||
    a.adversaryRounds !== undefined ||
    a.adversaryRunTests !== undefined ||
    a.adversaryTools !== undefined ||
    a.adversaryVerify !== undefined ||
    a.adversaryVerifierKey !== undefined
  );
}

/**
 * The lowest schema version that can carry `entities`: v4 when an agent carries an adversary
 * pairing field, else {@link BASE_BUNDLE_SCHEMA_VERSION}. Writing the lowest keeps a bundle that
 * uses no v4 field byte-for-byte (and hash-for-hash) what an earlier build wrote.
 */
export function bundleSchemaVersionFor(entities: BundleEntities): 3 | 4 {
  return entities.agents.some(hasAdversaryField)
    ? BUNDLE_SCHEMA_VERSION
    : BASE_BUNDLE_SCHEMA_VERSION;
}

/**
 * Assemble a hash-consistent {@link BundleManifest}. The ONE place the v2
 * ordering is expressed — metadata is built first, hashed, and only then does
 * `contentHash` join it — shared by every producer (the SDK's `defineBundle`,
 * the gateway's `exportBundle`) so no producer can drift into hashing a
 * different payload than the others and emit a bundle that installs UNVERIFIED.
 *
 * Since v2 the hash covers metadata, so the bundle's identity (`name`,
 * `version`) is bound to its content and a signature over the hash binds both.
 * Optional metadata fields are omitted entirely when not supplied rather than
 * emitted as `undefined`, so an in-memory manifest hashes identically to its
 * JSON round-trip (`stableStringify` drops undefined keys for the same reason).
 */
export function buildBundleManifest(input: BuildBundleManifestInput): BundleManifest {
  const bundleSchemaVersion = bundleSchemaVersionFor(input.entities);
  // An empty plugin list is absent, so a bundle of no plugins has one spelling (and one hash).
  const { plugins, ...rest } = input.entities;
  const entities: BundleEntities = plugins && plugins.length > 0 ? { ...rest, plugins } : rest;
  const dependencies = input.dependencies ?? [];
  const metadata = {
    createdAt: input.createdAt ?? new Date().toISOString(),
    ...(input.description !== undefined ? { description: input.description } : {}),
    name: input.name,
    ...(input.source !== undefined ? { source: input.source } : {}),
    version: input.version,
  };
  return {
    bundleSchemaVersion,
    dependencies,
    entities,
    metadata: {
      ...metadata,
      contentHash: computeContentHash({
        bundleSchemaVersion,
        dependencies,
        entities,
        metadata,
      }),
    },
  };
}

/**
 * Parse + validate a raw object into a BundleManifest (throws on malformed input).
 * A recognisably-older schema version gets a dedicated, actionable error rather
 * than a generic Zod literal mismatch — see the schema-version history above.
 */
export function parseBundle(input: unknown): BundleManifest {
  const declared = (input as { bundleSchemaVersion?: unknown } | null)?.bundleSchemaVersion;
  if (typeof declared === 'number' && !ACCEPTED_BUNDLE_SCHEMA_VERSIONS.includes(declared)) {
    throw new BundleSchemaVersionError(
      `unsupported bundleSchemaVersion ${declared} (this deployment accepts ${ACCEPTED_BUNDLE_SCHEMA_VERSIONS.join(', ')}). ` +
        'Schema v1 signed only entities+dependencies, leaving metadata.name/version unsigned; ' +
        'such bundles are not accepted. Re-export and re-sign the bundle with a current toolchain.'
    );
  }
  const manifest = BundleManifestSchema.parse(input);
  if (manifest.bundleSchemaVersion < 3 && manifest.entities.plugins !== undefined) {
    throw new BundleSchemaVersionError(
      `bundleSchemaVersion ${manifest.bundleSchemaVersion} cannot carry plugins; plugin references need schema 3. ` +
        'Re-export and re-sign the bundle with a current toolchain.'
    );
  }
  if (manifest.bundleSchemaVersion < 4) {
    const paired = manifest.entities.agents.filter(hasAdversaryField).map((a) => `'${a.key}'`);
    if (paired.length > 0) {
      throw new BundleSchemaVersionError(
        `bundleSchemaVersion ${manifest.bundleSchemaVersion} cannot carry an adversary pairing ` +
          `(agent ${paired.join(', ')}); the adversary fields need schema 4. ` +
          'Re-export and re-sign the bundle with a current toolchain.'
      );
    }
  }
  return manifest;
}

/**
 * Re-derive the content hash and compare it to the manifest's declared
 * `metadata.contentHash`. The single integrity gate shared by `installBundle`
 * (server) and the SDK's `validateBundle` (authoring) so they can't drift.
 */
export function verifyContentHash(manifest: BundleManifest): {
  ok: boolean;
  expected: string;
} {
  const expected = computeContentHash(manifest);
  return { expected, ok: expected === manifest.metadata.contentHash };
}

/**
 * Connection types a bundle may declare as dependencies: the ones the platform can run
 * at the code level. The server refuses an install naming any other, and the SDK validator
 * applies the same list so an author learns it before shipping.
 *
 * Install only checks a declared type against this list; it creates and maps no connection.
 * `http_api` and `hubspot` are not on it, which is a current limitation: nothing in the
 * install path treats them differently. Without the listed types a bundle could not ship any
 * of the non-engineering templates the platform already runs, which is exactly what a
 * repository-free workflow pack is made of.
 */
export const SUPPORTED_BUNDLE_CONNECTION_TYPES: readonly string[] = [
  'git_repo',
  'mcp',
  'issue_tracker',
  'notion',
  'confluence',
  'zendesk',
  'slack_workspace',
  'pagerduty',
];

/** The declared dependency types this deployment cannot satisfy; empty means all are supported. */
export function unsupportedBundleDependencies(manifest: BundleManifest): string[] {
  return manifest.dependencies
    .map((d) => d.connectionType)
    .filter((t) => !SUPPORTED_BUNDLE_CONNECTION_TYPES.includes(t));
}

/**
 * Check every scanner pattern the bundle carries for compile errors, unsafe
 * flags, and over-long bodies — the same syntax-and-size gate the admin API
 * applies at `POST /admin/scanner-patterns`, shared here so install cannot be a
 * back door around it. Bundle install is reachable with an UNVERIFIED bundle, so
 * this must run regardless of trust state.
 *
 * It makes NO claim about execution cost. A bundle can carry a pattern that
 * backtracks catastrophically; what stops that from wedging a process is the
 * wall-clock budget every scanner runs patterns under (`lib/regexExec.ts`), not
 * this function. Bundle validation is pure and synchronous by contract (the SDK
 * depends on it), and the empirical probe the admin API layers on top needs a
 * worker thread, so it does not run here.
 *
 * Returns one message per offending pattern; empty means all are acceptable.
 */
export function validateBundleScannerPatterns(manifest: BundleManifest): string[] {
  const errors: string[] = [];
  for (const p of manifest.entities.scannerPatterns) {
    const issue = checkRegexSafety(p.pattern, p.flags ?? '');
    if (issue) {
      errors.push(`scanner pattern '${p.label}' [${issue.code}]: ${issue.message}`);
    }
  }
  return errors;
}

/**
 * Check every agent's model spec is `<provider>/<model-id>`, its runtime
 * against that model with the rule the agent library applies on save
 * (`runtimeModelError`), and its adversary pairing with the agent library's
 * database-free rules (`adversaryPairingError`): rounds 1 to 5 and only with a
 * key, a well-formed, launchable key. A bundle must not install a version the
 * API would refuse. Whether the key names an active agent needs the target
 * deployment, so install checks that after it writes the bundle's agents. Pure
 * and synchronous, so the SDK shares it.
 *
 * Returns one message per offending agent; empty means all are acceptable.
 */
export function validateBundleAgents(manifest: BundleManifest): string[] {
  const errors: string[] = [];
  for (const a of manifest.entities.agents) {
    if (a.modelSpec) {
      try {
        parseProviderModelSpec(a.modelSpec);
      } catch (err) {
        errors.push(`agent '${a.key}': ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
    }
    const issue = runtimeModelError(a.runtime, a.modelSpec);
    if (issue) {
      errors.push(`agent '${a.key}': ${issue}`);
    }
    const pairing = adversaryPairingError(a, true);
    if (pairing) {
      errors.push(`agent '${a.key}' [${pairing.code}]: ${pairing.message}`);
    }
  }
  return errors;
}

const OWNER_REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * Why a plugin `ref` is not a usable branch or tag name; null when it is. The skill-source read
 * path's rule (`validRef`) plus: no `@{`, no leading `refs/`, no `#`, and not a bare
 * 40- or 64-hex commit id (a ref names a moving branch or tag, `sha` pins the commit).
 */
export function pluginRefProblem(ref: string): string | null {
  if (ref.length < 1 || ref.length > 255) {
    return 'ref must be 1 to 255 characters';
  }
  // The same rule the install reads the ref under, so a ref that validates here also installs.
  if (!validRef(ref)) {
    return 'ref is not a valid branch or tag name';
  }
  // Stricter than the read path on purpose: a bundle is signed, shared content, and a ref that
  // git reads as a revision expression (`x@{1}`), a fully qualified name or a URL fragment is
  // never what an author means by "the branch or tag to follow".
  if (ref.includes('@{') || ref.startsWith('refs/') || ref.includes('#')) {
    return "ref must be a plain branch or tag name (no '@{', leading 'refs/' or '#')";
  }
  if (/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(ref)) {
    return 'ref is a commit id; name a branch or tag (the sha field pins the commit)';
  }
  return null;
}

/** Why a plugin's source coordinates cannot name a repository folder; null when they can. */
function pluginSourceProblem(src: BundlePluginSource): string | null {
  if (!OWNER_REPO_RE.test(src.owner) || src.owner === '.' || src.owner === '..') {
    return 'source.owner is not a valid owner name';
  }
  if (!OWNER_REPO_RE.test(src.repo) || src.repo === '.' || src.repo === '..') {
    return 'source.repo is not a valid repository name';
  }
  const path = (src.path ?? '').trim().replace(/\/+$/, '');
  if (
    path !== '' &&
    (path.startsWith('/') ||
      path.includes('\\') ||
      path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..'))
  ) {
    return 'source.path is not a safe relative directory';
  }
  return null;
}

/**
 * Check the plugin references: unique names (case-insensitively, as profile names are) and no
 * agent bound twice by one plugin, with a usable source. A binding's `agentKey` may name an agent
 * the bundle carries or one already installed, so it is not required to be in the bundle. Pure
 * and synchronous, shared with the SDK. One message per problem; empty means all are acceptable.
 */
export function validateBundlePlugins(manifest: BundleManifest): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const p of manifest.entities.plugins ?? []) {
    const key = p.name.toLowerCase();
    if (seen.has(key)) {
      errors.push(`plugin '${p.name}': listed more than once`);
    }
    seen.add(key);
    const problem = pluginSourceProblem(p.source);
    if (problem) {
      errors.push(`plugin '${p.name}': ${problem}`);
    }
    const refProblem = p.ref === undefined ? null : pluginRefProblem(p.ref);
    if (refProblem) {
      errors.push(`plugin '${p.name}': ${refProblem}`);
    }
    const keys = new Set<string>();
    for (const b of p.bindings) {
      if (keys.has(b.agentKey)) {
        errors.push(`plugin '${p.name}': agent '${b.agentKey}' is bound twice`);
      }
      keys.add(b.agentKey);
    }
  }
  return errors;
}

/** What an admin should know about each harness before a bundle moves an agent onto it. */
const HARNESS_RUNTIME_NOTES: Record<string, string> = {
  'claude-code': 'which holds a model credential inside the workspace container',
  pi: "Pi's agent loop in the worker, whose file tools are Pi's own",
};

/**
 * Advisory notes on the agents a bundle would put on a harness. A harness is a
 * different loop with different tools — and Claude Code runs with a model
 * credential inside the workspace container — so an admin should see which
 * agents a bundle moves onto one before it installs; nothing is refused for it.
 */
export function bundleAgentRuntimeWarnings(manifest: BundleManifest): string[] {
  return manifest.entities.agents
    .filter((a) => a.runtime && a.runtime !== 'mastra')
    .map(
      (a) =>
        `agent '${a.key}': runs on the ${a.runtime} runtime, ${HARNESS_RUNTIME_NOTES[a.runtime ?? ''] ?? 'a harness'} (docs/agents.md §3.7)`
    );
}

/**
 * One warning per container node (`shell`, `containerStep`, or a `runContainerStep` step) in the
 * bundle's templates whose image is not a built-in shell image. Bundle templates are global, and
 * a container step is checked when it runs against the allowlist of the team that owns the run's
 * repository — the built-in images plus that team's additions — so such a step fails on every
 * repository whose team has not added its image. Advisory, like the runtime warnings above: the
 * install proceeds, and an admin can extend a team's allowlist before the step is needed.
 */
export function bundleContainerImageWarnings(manifest: BundleManifest): string[] {
  return manifest.entities.templates.flatMap((t) => {
    const materialized = materializeBundleSpec(t.spec);
    const parsed = materialized.ok ? WorkflowSpecSchema.safeParse(materialized.spec) : null;
    if (!parsed?.success) {
      return []; // validateBundleTemplates reports it
    }
    return collectShellNodes(parsed.data as WorkflowSpec)
      .filter(({ node }) => !isShellImageAllowed(node.image, []))
      .map(
        ({ id, node }) =>
          `template '${t.name}' node '${id}': image '${node.image}' is not a built-in shell image, so the step fails on any repository whose team has not added it to its shell-image allowlist`
      );
  });
}

/**
 * Check every template the bundle carries with `validateSpec` — the graph-level
 * lint (unparseable expressions, no reachable `terminate`) that the schema
 * cannot see. Only `errors` are reported; warnings (unknown steps, unreachable
 * nodes) are advisory, exactly as on the template save path. Install activates
 * a template immediately, so an unrunnable spec must be refused before any
 * write rather than fail its first run. Pure and synchronous, like the scanner
 * pattern gate above, so the SDK can share it.
 *
 * Returns one message per offending template; empty means all are runnable.
 */
export function validateBundleTemplates(manifest: BundleManifest): string[] {
  const errors: string[] = [];
  for (const t of manifest.entities.templates) {
    // The system template is the platform's. A bundle template with its name
    // would be matched to it by name and given the bundle's spec, and one that
    // claims a `system:` origin would be mistaken for it. No overwrite flag
    // lifts this: it is checked before any conflict handling.
    if (isReservedTemplateName(t.name) || isReservedTemplateOrigin(t.origin)) {
      errors.push(
        `template '${t.name}': the name and the system: origin are reserved for platform templates`
      );
      continue;
    }
    const materialized = materializeBundleSpec(t.spec);
    if (!materialized.ok) {
      errors.push(`template '${t.name}': ${materialized.message}`);
      continue;
    }
    const parsed = WorkflowSpecSchema.safeParse(materialized.spec);
    if (!parsed.success) {
      errors.push(
        `template '${t.name}': ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
      );
      continue;
    }
    for (const issue of validateSpec(parsed.data).errors) {
      errors.push(`template '${t.name}' [${issue.code}]: ${formatValidationIssue(issue)}`);
    }
  }
  return errors;
}

/** A deployment-trusted signing key (the trust anchor for VERIFIED bundles). */
export interface TrustedKey {
  id: string;
  publicKeyPem: string;
}

/**
 * Produce a detached base64 signature over a bundle's `contentHash`.
 * ed25519 (algorithm `null` per Node's API for Ed25519). Used by signing tooling
 * and tests; the platform only ever *verifies*.
 *
 * Since v2 the hash covers the manifest's identity as well as its content, so
 * this signature binds `name`/`version` too.
 */
export function signContentHash(privateKeyPem: string, contentHash: string): string {
  return cryptoSign(
    null,
    Buffer.from(contentHash, 'utf8'),
    createPrivateKey(privateKeyPem)
  ).toString('base64');
}

/**
 * Verify a bundle's detached signature against the deployment's trusted keys.
 * Returns `{ verified: true, signedBy }` for the first trusted key whose public
 * half validates the signature over `contentHash`; otherwise `{ verified: false }`.
 * Unsigned bundles and bad keys never throw — they're simply not verified.
 *
 * The declared `contentHash` is re-derived first: a signature is only ever
 * meaningful for a manifest whose hash actually matches its own content and
 * identity, so a relabelled bundle carrying an authentic (name-free) signature
 * can never come back VERIFIED, even if a caller skips the integrity gate.
 */
export function verifyBundleSignature(
  manifest: BundleManifest,
  trustedKeys: TrustedKey[]
): { verified: boolean; signedBy: string | null } {
  const sig = manifest.metadata.signature;
  if (!sig || !verifyContentHash(manifest).ok) {
    return { signedBy: null, verified: false };
  }
  let signature: Buffer;
  try {
    signature = Buffer.from(sig, 'base64');
  } catch {
    return { signedBy: null, verified: false };
  }
  const data = Buffer.from(manifest.metadata.contentHash, 'utf8');
  for (const key of trustedKeys) {
    try {
      if (cryptoVerify(null, data, createPublicKey(key.publicKeyPem), signature)) {
        return { signedBy: key.id, verified: true };
      }
    } catch {
      // ignore malformed trusted key; try the next
    }
  }
  return { signedBy: null, verified: false };
}
