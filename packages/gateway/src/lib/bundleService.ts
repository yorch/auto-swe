import { Prisma, type PrismaClient } from '@auto-swe/shared';
import {
  type BundleAgent,
  type BundleDependency,
  type BundleEntities,
  type BundleInstallResult,
  type BundleManifest,
  type BundlePlugin,
  type BundleScannerPattern,
  BundleSchemaVersionError,
  type BundleSkill,
  type BundleTemplate,
  buildBundleManifest,
  bundleAgentRuntimeWarnings,
  bundleContainerImageWarnings,
  type InstalledBundleRow,
  materializeBundleSpec,
  parseBundle,
  pluginRefProblem,
  type TrustedKey,
  unsupportedBundleDependencies,
  validateBundleAgents,
  validateBundlePlugins,
  validateBundleScannerPatterns,
  validateBundleTemplates,
  verifyBundleSignature,
  verifyContentHash,
} from '@auto-swe/shared/bundle';
import { isReservedTemplateOrigin } from '@auto-swe/shared/lib/agentRun';
import { normalizeModelSpec } from '@auto-swe/shared/lib/modelSpec';
import { recordShellAudit } from '@auto-swe/shared/lib/shellAudit';
import {
  initialRevision,
  isRevisionConflict,
  nextRevision,
  skillContentChanged,
} from '@auto-swe/shared/lib/skillRevision';
import { runUnscoped } from '@auto-swe/shared/lib/tenantGuard';
import { toImplementerRuntime, toReasoningLevel } from '@auto-swe/shared/types/api';
import { collectAuthoredCode, materializeUses, type WorkflowSpec } from '@auto-swe/shared/workflow';
import { adversarySaveError } from './agentLibraryService.js';
import {
  applyPlugins,
  BundlePluginWarningsError,
  bindingCollision,
  bindingOutcome,
  bindingWarning,
  boundVersionOf,
  decidePlugins,
  HOOKS_OFF_NOTE,
  type PluginDecision,
  type PluginReader,
  pluginConflicts,
  projectInstalledPlugins,
  readBundlePlugins,
  reuseVersionWarning,
  warningsToAcknowledge,
} from './pluginBundleInstall.js';
import { scanSkillAdvisory } from './skillScan.js';

export {
  BundlePluginCollisionError,
  BundlePluginFetchError,
  BundlePluginHashMismatchError,
  BundlePluginInvalidError,
  BundlePluginWarningsError,
} from './pluginBundleInstall.js';

/**
 * Bundle export/install service (P4/WS1+WS2). A bundle is a versioned, secret-free
 * export of GLOBAL library content (Agents, Skills, scanner patterns, Templates).
 * Install seeds it as a **managed base layer** (idempotent — same coherence model
 * as `syncBuiltins`); per-team / per-template user overrides via the P1 cascade
 * sit on top and are never touched. Connection *instances* never travel in a
 * bundle — content only declares the connection *types* it needs (`dependencies`).
 */

export class BundleIntegrityError extends Error {}
export class BundleDependencyError extends Error {}

/** The deployment-owned rows an install names, by entity kind. */
export interface ProtectedConflicts {
  agents: string[];
  skills: string[];
  scannerPatterns: string[];
  templates: string[];
  /**
   * Plugin references whose profile name is already approved with different content. Unlike the
   * rest, `overwriteProtected` does not lift these: a bundle cannot replace an approved snapshot.
   */
  plugins?: string[];
}

function emptyConflicts(): ProtectedConflicts {
  return { agents: [], scannerPatterns: [], skills: [], templates: [] };
}

function hasConflicts(c: ProtectedConflicts): boolean {
  return (
    c.agents.length + c.skills.length + c.scannerPatterns.length + c.templates.length > 0 ||
    (c.plugins?.length ?? 0) > 0
  );
}

/**
 * The bundle would overwrite GLOBAL content the deployment itself owns — a
 * seeded built-in (`origin = 'swe-starter'` or a core `null`-origin row) or
 * one an admin authored (`origin = null`): an agent by key, a skill by name, a
 * scanner pattern by label, a GLOBAL workflow template by name. Refused unless
 * the install passes `overwriteProtected`.
 *
 * Skills and scanner patterns are protected for the same reason agents are. A
 * skill's `promptText` is injected into every agent that references it, and a
 * built-in `SHELL_COMMAND` pattern is a blocking rule — a bundle that could
 * rewrite `curl … | sh` detection to a regex that never matches would have
 * switched off a control by shipping content.
 */
export class BundleProtectedContentError extends Error {
  readonly conflicts: ProtectedConflicts;
  /** The refused bundle's manifest name, for the audit record. */
  readonly bundleName: string;
  constructor(conflicts: ProtectedConflicts, bundleName: string) {
    const parts = [
      conflicts.agents.length > 0 ? `agent(s) ${conflicts.agents.join(', ')}` : null,
      conflicts.skills.length > 0 ? `skill(s) ${conflicts.skills.join(', ')}` : null,
      conflicts.scannerPatterns.length > 0
        ? `scanner pattern(s) ${conflicts.scannerPatterns.join(', ')}`
        : null,
      conflicts.templates.length > 0 ? `template(s) ${conflicts.templates.join(', ')}` : null,
      conflicts.plugins?.length ? `plugin(s) ${conflicts.plugins.join(', ')}` : null,
    ].filter((x): x is string => x !== null);
    super(
      `bundle would overwrite protected GLOBAL content: ${parts.join('; ')}. ` +
        'These are platform built-ins or admin-authored; rename the bundle entries ' +
        '(e.g. a namespaced key such as "my-bundle.reviewer") or reinstall with ' +
        'overwriteProtected to replace them deliberately.' +
        (conflicts.plugins?.length
          ? ' A plugin whose name is already approved with different content is never replaced by a bundle; update it from the plugin page.'
          : '')
    );
    this.conflicts = conflicts;
    this.bundleName = bundleName;
  }
}

/** Origin of the SWE starter content seeded by `syncBuiltins`. */
const SWE_STARTER_ORIGIN = 'swe-starter';

/**
 * Whether a GLOBAL row belongs to the deployment rather than to a bundle.
 * Bundles tag everything they write with a non-null origin other than the
 * starter's, so only those rows are a bundle's to replace.
 */
function isDeploymentOwned(origin: string | null): boolean {
  // `system:` rows are the platform's: protected like the starter's, and unlike it
  // never overridable (the install refuses a reserved name before it gets here).
  return origin === null || origin === SWE_STARTER_ORIGIN || isReservedTemplateOrigin(origin);
}

type InstallTx = Prisma.TransactionClient;

/**
 * Every deployment-owned row the manifest would overwrite.
 *
 * Read inside the install transaction, immediately before the writes, so the
 * decision is taken on the rows the writes then act on rather than on a
 * snapshot from before the transaction opened — a `syncBuiltins` that seeds a
 * built-in between the two would otherwise be overwritten unchecked.
 */
async function findProtectedConflicts(
  tx: InstallTx,
  manifest: BundleManifest
): Promise<ProtectedConflicts> {
  const conflicts = emptyConflicts();
  for (const a of manifest.entities.agents) {
    const head = await tx.agent.findFirst({
      orderBy: { version: 'desc' },
      select: { origin: true },
      where: { key: a.key, scope: 'GLOBAL', teamId: null, workflowTemplateId: null },
    });
    if (head && isDeploymentOwned(head.origin)) {
      conflicts.agents.push(a.key);
    }
  }
  for (const sk of manifest.entities.skills) {
    const row = await tx.skill.findFirst({
      select: { origin: true },
      where: { name: sk.name, scope: 'GLOBAL' },
    });
    if (row && isDeploymentOwned(row.origin)) {
      conflicts.skills.push(sk.name);
    }
  }
  for (const pat of manifest.entities.scannerPatterns) {
    const row = await tx.scannerPattern.findUnique({
      select: { origin: true },
      where: { label: pat.label },
    });
    if (row && isDeploymentOwned(row.origin)) {
      conflicts.scannerPatterns.push(pat.label);
    }
  }
  for (const tpl of manifest.entities.templates) {
    const row = await tx.workflowTemplate.findFirst({
      select: { origin: true },
      where: { name: tpl.name, teamId: null },
    });
    if (row && isDeploymentOwned(row.origin)) {
      conflicts.templates.push(tpl.name);
    }
  }
  return conflicts;
}

/** Key-sorted JSON, so two specs that differ only in key order compare equal. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
        )
      : v
  );
}

/**
 * Install one GLOBAL workflow template without rewriting history or an
 * admin's choices — the same rules `syncBuiltins` follows for built-ins.
 *
 * - **Missing** → create it at v1, ACTIVE, owned by this bundle. Never the
 *   global default: `isDefault` is not a bundle's to set.
 * - **Present** → no existing version is rewritten. A run pins its template
 *   version, so rewriting v1 in place changed the graph under every run that
 *   had pinned it. A changed spec is appended as a NEW version.
 * - **Activation** → the new version becomes active only while the template is
 *   still ACTIVE on the version the previous install wrote (the newest version
 *   with no author: every version a user or the author agent saves carries
 *   one). An admin who promoted their own version, or archived the template,
 *   keeps that choice; the new version waits in the history for them.
 * - `isDefault` and `status` are never written on an existing template.
 */
async function installBundleTemplate(
  tx: InstallTx,
  t: BundleManifest['entities']['templates'][number],
  origin: string,
  installedById: string | null
): Promise<void> {
  // The stored form is the flat one; a bundle spec authored as `uses` is expanded here (the
  // manifest keeps the authored spec for its hash). Install validated it, so this cannot throw.
  const spec = materializeUses(t.spec) as object;
  // The install may make this version active, so its authored code is put on record with the
  // installer — a platform admin, the only role the install routes admit — as its author, the
  // same `WorkflowShellAudit` rows a canvas save writes. A bundle template is global, so there
  // is no team and no team egress allowlist to snapshot.
  const { authoredNodes } = collectAuthoredCode(spec as WorkflowSpec);
  const audit = (templateVersionId: string) =>
    recordShellAudit(tx, templateVersionId, null, installedById, authoredNodes, []);
  const inputSchema = t.inputSchema ? { inputSchema: t.inputSchema as object } : {};
  const existing = await tx.workflowTemplate.findFirst({
    select: { activeVersion: true, id: true, status: true },
    where: { name: t.name, teamId: null },
  });
  if (!existing) {
    const created = await tx.workflowTemplate.create({
      data: {
        activeVersion: 1,
        description: t.description ?? '',
        ...inputSchema,
        name: t.name,
        origin,
        status: 'ACTIVE',
        teamId: null,
        versions: { create: { spec, version: 1 } },
      },
      select: { versions: { select: { id: true } } },
    });
    const [initial] = created.versions;
    if (initial) {
      await audit(initial.id);
    }
    return;
  }

  const versions = await tx.workflowTemplateVersion.findMany({
    orderBy: { version: 'asc' },
    select: { createdBy: true, generatedBy: true, spec: true, version: true },
    where: { templateId: existing.id },
  });
  const previous = versions.filter((v) => v.createdBy == null && v.generatedBy == null).at(-1);
  if (previous && canonicalJson(previous.spec) === canonicalJson(spec)) {
    return; // Re-install of the same content: nothing to append or activate.
  }

  const next = (versions.at(-1)?.version ?? 0) + 1;
  const appended = await tx.workflowTemplateVersion.create({
    data: { spec, templateId: existing.id, version: next },
    select: { id: true },
  });
  await audit(appended.id);

  const onPrevious =
    previous !== undefined &&
    existing.status === 'ACTIVE' &&
    existing.activeVersion === previous.version;
  if (onPrevious) {
    // Conditional on the row still pointing where it was read.
    await tx.workflowTemplate.updateMany({
      data: { activeVersion: next, ...inputSchema, origin },
      where: { activeVersion: previous.version, id: existing.id, teamId: null },
    });
  }
}

/** A skill was edited while a bundle install was rewriting it; the install rolled back whole. */
export class SkillChangedError extends Error {
  constructor(readonly skillName: string) {
    super(`skill '${skillName}' changed while the bundle installed`);
    this.name = 'SkillChangedError';
  }
}

/** The bundle names a skill that a plugin projects: the plugin owns that row. */
export class SkillPluginManagedError extends Error {
  constructor(readonly skillName: string) {
    super(`skill '${skillName}' is projected from a plugin and cannot be installed over`);
    this.name = 'SkillPluginManagedError';
  }
}

/** An agent in the bundle references a skill of a disabled plugin. */
export class SkillPluginDisabledError extends Error {
  constructor(readonly skillName: string) {
    super(`skill '${skillName}' belongs to a disabled plugin and cannot be attached`);
    this.name = 'SkillPluginDisabledError';
  }
}

export interface InstallResult extends BundleInstallResult {
  /**
   * Deployment-owned rows this install replaced. Empty unless the install
   * passed `overwriteProtected`; recorded in the audit row so a forced install
   * says what it overwrote, not only that it was allowed to.
   */
  replacedProtected: ProtectedConflicts;
  /** The `InstalledBundle` registry row this install wrote — the audit entity. */
  installedBundleId: string;
}

export interface InstallOptions {
  /** Deployment trust anchors; a signature matching one yields trustState=VERIFIED. */
  trustedKeys?: TrustedKey[];
  installedById?: string | null;
  /** Permit an UNVERIFIED bundle to install; defaults to false (deny by default). */
  allowUnverified?: boolean;
  /**
   * Permit the bundle to overwrite protected GLOBAL content — a seeded built-in
   * or admin-authored agent, skill or scanner pattern. Defaults to false: a
   * bundle agent keyed `reviewer` must not silently replace the platform's
   * reviewer, nor a pattern labelled like a built-in neuter its rule.
   */
  overwriteProtected?: boolean;
  /**
   * Acknowledge the approval warnings (structure and scanner findings) of every plugin profile this
   * install would create. Required when there are any; reused profiles were approved earlier.
   */
  acknowledgeWarnings?: boolean;
  /** Test seam: how a plugin commit is read. Production uses the guarded profile reader. */
  pluginReader?: PluginReader;
}

/** Installed-bundle registry (P4/WS3), most-recent first. */
export async function listInstalledBundles(
  prisma: PrismaClient
): Promise<Array<InstalledBundleRow<Date>>> {
  return prisma.installedBundle.findMany({
    orderBy: { updatedAt: 'desc' },
    select: {
      createdAt: true,
      name: true,
      signedBy: true,
      source: true,
      trustState: true,
      updatedAt: true,
      version: true,
    },
  });
}

function toStringArray(value: unknown): string[] | null {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : null;
}

/** The connection types the bundle's content requires (derived, conservative). */
function deriveDependencies(entities: BundleEntities): BundleDependency[] {
  const types = new Set<string>();
  for (const a of entities.agents) {
    if (a.toolKeys?.includes('mcp')) {
      types.add('mcp');
    }
  }
  for (const t of entities.templates) {
    const flat = materializeBundleSpec(t.spec);
    const nodes =
      ((flat.ok ? flat.spec : t.spec) as { nodes?: Record<string, { type?: string }> } | null)
        ?.nodes ?? {};
    for (const node of Object.values(nodes)) {
      if (node?.type === 'mcp') {
        types.add('mcp');
      }
    }
  }
  return [...types].sort().map((connectionType) => ({ connectionType }));
}

/**
 * What {@link exportBundle} produces: the manifest, and one fixed-format warning for each thing
 * the export could not carry faithfully (always present, empty when nothing was lost).
 */
export interface BundleExport {
  manifest: BundleManifest;
  warnings: string[];
}

/**
 * Serialize a tagged set of GLOBAL library entities into a {@link BundleManifest}.
 * `origin` selects the set (e.g. 'swe-starter'); omit to export all GLOBAL content.
 * Deployment-local fields (ids, team/credential/mcp bindings, versions, timestamps)
 * are stripped; only the active version of each Agent/Template is exported.
 */
export async function exportBundle(
  prisma: PrismaClient,
  opts: { name: string; version: string; origin?: string }
): Promise<BundleExport> {
  const originWhere = opts.origin !== undefined ? { origin: opts.origin } : {};

  const agentRows = await prisma.agent.findMany({
    include: {
      skillRefs: {
        include: { skill: { select: { name: true } } },
        orderBy: { sortOrder: 'asc' },
      },
    },
    orderBy: [{ key: 'asc' }, { version: 'desc' }],
    where: {
      isActive: true,
      scope: 'GLOBAL',
      teamId: null,
      workflowTemplateId: null,
      ...originWhere,
    },
  });
  const seenAgentKeys = new Set<string>();
  const agents: BundleAgent[] = [];
  for (const a of agentRows) {
    if (seenAgentKeys.has(a.key)) {
      continue; // keep only the highest active version per key
    }
    seenAgentKeys.add(a.key);
    agents.push({
      // The pairing only when set: an export with no pairing is written as v3 and hashes as before.
      ...(a.adversaryKey ? { adversaryKey: a.adversaryKey } : {}),
      ...(a.adversaryRounds != null ? { adversaryRounds: a.adversaryRounds } : {}),
      // The grounding flags only when on, for the same reason.
      ...(a.adversaryRunTests ? { adversaryRunTests: true } : {}),
      ...(a.adversaryTools ? { adversaryTools: true } : {}),
      ...(a.adversaryVerify ? { adversaryVerify: true } : {}),
      ...(a.adversaryVerifierKey ? { adversaryVerifierKey: a.adversaryVerifierKey } : {}),
      description: a.description,
      inheritsModelFrom: a.inheritsModelFrom,
      isVerified: a.isVerified,
      key: a.key,
      modelSpec: a.modelSpec,
      name: a.name,
      origin: a.origin,
      // Each only when set, so a bundle of agents with no opinion hashes as it always has.
      ...(toReasoningLevel(a.reasoning) ? { reasoning: toReasoningLevel(a.reasoning) } : {}),
      ...(toImplementerRuntime(a.runtime) ? { runtime: toImplementerRuntime(a.runtime) } : {}),
      skills: a.skillRefs.map((r) => ({ skill: r.skill.name, sortOrder: r.sortOrder })),
      systemPrompt: a.systemPrompt,
      toolKeys: toStringArray(a.toolKeys),
    });
  }

  // Bundle export is an admin operation and selects by `origin`, not tenant.
  const skillRows = await runUnscoped(
    'bundle export selects by origin, not tenant',
    ['Skill'],
    () =>
      prisma.skill.findMany({
        orderBy: { name: 'asc' },
        // A plugin's projected skills are derived from its commit and come back with the plugin.
        where: { isActive: true, pluginProfileId: null, ...originWhere },
      })
  );
  const skills: BundleSkill[] = skillRows.map((s) => ({
    description: s.description,
    isVerified: s.isVerified,
    name: s.name,
    origin: s.origin,
    promptText: s.promptText,
  }));

  const patternRows = await prisma.scannerPattern.findMany({
    orderBy: { label: 'asc' },
    where: { isActive: true, ...originWhere },
  });
  const scannerPatterns: BundleScannerPattern[] = patternRows.map((p) => ({
    flags: p.flags,
    label: p.label,
    origin: p.origin,
    pattern: p.pattern,
    type: p.type,
  }));

  const templateRows = await prisma.workflowTemplate.findMany({
    orderBy: { name: 'asc' },
    // System templates are not content: an export must never carry one out.
    where: {
      AND: [{ OR: [{ origin: null }, { NOT: { origin: { startsWith: 'system:' } } }] }],
      teamId: null,
      ...originWhere,
    },
  });
  const specs = await activeTemplateSpecs(prisma, templateRows);
  const templates: BundleTemplate[] = [];
  for (const t of templateRows) {
    const active = specs.get(t.id);
    if (!active) {
      continue;
    }
    templates.push({
      description: t.description,
      inputSchema: t.inputSchema ?? null,
      name: t.name,
      origin: t.origin,
      spec: active.spec,
    });
  }

  const { plugins, warnings } = await exportPlugins(prisma, agents);
  const entities: BundleEntities = {
    agents,
    ...(plugins.length > 0 ? { plugins } : {}),
    scannerPatterns,
    skills,
    templates,
  };
  // Assembly + hashing live in `@auto-swe/shared/bundle` (`buildBundleManifest`)
  // so this and the SDK's `defineBundle` cannot drift over what the v2 hash
  // covers — identity included.
  const manifest = buildBundleManifest({
    dependencies: deriveDependencies(entities),
    entities,
    name: opts.name,
    version: opts.version,
    ...(opts.origin !== undefined ? { source: opts.origin } : {}),
  });
  return { manifest, warnings };
}

/**
 * The plugin references for the exported agents: every profile an exported GLOBAL agent is bound
 * to, at its newest approved commit, with the exported agents it is bound on. Hooks and the other
 * deployment decisions about a profile are not exported; the importing admin makes them.
 */
async function exportPlugins(
  prisma: PrismaClient,
  agents: BundleAgent[]
): Promise<{ plugins: BundlePlugin[]; warnings: string[] }> {
  const warnings: string[] = [];
  const exported = new Set(agents.map((a) => a.key));
  if (exported.size === 0) {
    return { plugins: [], warnings };
  }
  const bound = await prisma.agent.findMany({
    orderBy: [{ key: 'asc' }, { version: 'desc' }],
    select: { harnessProfiles: true, key: true },
    where: {
      isActive: true,
      key: { in: [...exported] },
      scope: 'GLOBAL',
      teamId: null,
      workflowTemplateId: null,
    },
  });
  const seen = new Set<string>();
  const bindings = new Map<string, string[]>();
  for (const row of bound) {
    if (seen.has(row.key)) {
      continue; // the head version of each key only
    }
    seen.add(row.key);
    for (const name of row.harnessProfiles ?? []) {
      bindings.set(name, [...(bindings.get(name) ?? []), row.key]);
    }
  }
  if (bindings.size === 0) {
    return { plugins: [], warnings };
  }
  const profiles = await prisma.harnessProfile.findMany({
    orderBy: { name: 'asc' },
    select: {
      host: true,
      name: true,
      owner: true,
      path: true,
      ref: true,
      repo: true,
      versions: {
        orderBy: { version: 'desc' },
        select: { commitSha: true, contentHash: true },
        take: 1,
      },
    },
    where: { name: { in: [...bindings.keys()] } },
  });
  const plugins: BundlePlugin[] = [];
  for (const p of profiles) {
    const latest = p.versions[0];
    if (!latest || !/^[0-9a-f]{40}$/.test(latest.commitSha)) {
      continue;
    }
    // Only a profile that follows a branch or tag carries a ref; `HEAD` is what absent means.
    // A ref the bundle cannot express is dropped and reported by name and fixed reason only: the
    // ref is operator data and is never echoed.
    const hasRef = typeof p.ref === 'string' && p.ref !== 'HEAD';
    const refProblem = hasRef ? pluginRefProblem(p.ref as string) : null;
    if (refProblem !== null) {
      warnings.push(
        `plugin "${p.name}": the profile's ref is not exportable (${refProblem}); the imported profile follows HEAD`
      );
    }
    plugins.push({
      bindings: (bindings.get(p.name) ?? []).sort().map((agentKey) => ({ agentKey })),
      contentHash: latest.contentHash,
      name: p.name,
      ...(hasRef && refProblem === null ? { ref: p.ref as string } : {}),
      sha: latest.commitSha,
      source: {
        host: p.host,
        owner: p.owner,
        ...(p.path !== '' ? { path: p.path } : {}),
        repo: p.repo,
      },
    });
  }
  return { plugins, warnings };
}

/**
 * Each template's active version spec — the pinned `activeVersion` if set, else
 * the highest — in two queries however many templates there are, loading no
 * other version's spec. A pinned version that does not exist yields no entry.
 */
async function activeTemplateSpecs(
  prisma: PrismaClient,
  templates: { activeVersion: number | null; id: string }[]
): Promise<Map<string, { spec: Prisma.JsonValue }>> {
  const specs = new Map<string, { spec: Prisma.JsonValue }>();
  if (templates.length === 0) {
    return specs;
  }
  const wanted = templates.flatMap((t) =>
    t.activeVersion != null ? [{ templateId: t.id, version: t.activeVersion }] : []
  );
  const unpinned = templates.filter((t) => t.activeVersion == null).map((t) => t.id);
  if (unpinned.length > 0) {
    const heads = await prisma.workflowTemplateVersion.groupBy({
      _max: { version: true },
      by: ['templateId'],
      where: { templateId: { in: unpinned } },
    });
    for (const h of heads) {
      if (h._max.version != null) {
        wanted.push({ templateId: h.templateId, version: h._max.version });
      }
    }
  }
  if (wanted.length === 0) {
    return specs;
  }
  const rows = await prisma.workflowTemplateVersion.findMany({
    select: { spec: true, templateId: true },
    where: { OR: wanted },
  });
  for (const row of rows) {
    specs.set(row.templateId, { spec: row.spec });
  }
  return specs;
}

/** What an install or preview works from once the bundle has passed every pre-write check. */
interface ValidatedBundle {
  manifest: BundleManifest;
  origin: string;
  trust: ReturnType<typeof verifyBundleSignature>;
  trustState: 'VERIFIED' | 'UNVERIFIED';
}

/**
 * Every check an install makes before it writes anything: schema, content hash, scanner pattern
 * safety, template runnability, dependency types, trust and origin. Shared by install and preview
 * so a preview cannot say "fine" about a bundle the install would refuse. Throws
 * {@link BundleIntegrityError} / {@link BundleDependencyError} / a ZodError.
 */
function validateBundleForInstall(raw: unknown, opts: InstallOptions): ValidatedBundle {
  let manifest: BundleManifest;
  try {
    manifest = parseBundle(raw); // throws ZodError on malformed input
  } catch (err) {
    // A bundle built under an older trust format (v1 signed only entities +
    // dependencies, leaving name/version unsigned) is rejected outright rather
    // than reinterpreted — surfaced as a 400 with the re-sign instructions.
    if (err instanceof BundleSchemaVersionError) {
      throw new BundleIntegrityError(err.message);
    }
    throw err;
  }

  // Covers the manifest's identity (name/version) as well as its content, so a
  // relabelled copy of a signed bundle fails here before trust is evaluated.
  const hash = verifyContentHash(manifest);
  if (!hash.ok) {
    throw new BundleIntegrityError(
      `bundle content hash mismatch (declared ${manifest.metadata.contentHash}, computed ${hash.expected})`
    );
  }

  // Scanner patterns are executable content: apply the same ReDoS/compile gate
  // the admin API applies, BEFORE any write and regardless of trust state — an
  // UNVERIFIED bundle is installable, so this is the only thing standing between
  // a bundle-supplied `(a+)+$` and the worker's scan loop.
  const patternErrors = validateBundleScannerPatterns(manifest);
  if (patternErrors.length > 0) {
    throw new BundleIntegrityError(
      `bundle contains unsafe scanner pattern(s):\n  - ${patternErrors.join('\n  - ')}`
    );
  }

  // Templates install as ACTIVE, so a spec that cannot run — no reachable
  // `terminate`, an expression that does not parse — must be refused here
  // rather than by the first run that loads it. Same advisory/error split as
  // the template save path: only `errors` block.
  // An agent version the agent library would refuse (the harness runtime on a
  // non-Anthropic model) is refused here too, before any write.
  const agentErrors = validateBundleAgents(manifest);
  if (agentErrors.length > 0) {
    throw new BundleIntegrityError(
      `bundle contains invalid agent(s):\n  - ${agentErrors.join('\n  - ')}`
    );
  }

  const pluginErrors = validateBundlePlugins(manifest);
  if (pluginErrors.length > 0) {
    throw new BundleIntegrityError(
      `bundle contains invalid plugin reference(s):\n  - ${pluginErrors.join('\n  - ')}`
    );
  }

  const templateErrors = validateBundleTemplates(manifest);
  if (templateErrors.length > 0) {
    throw new BundleIntegrityError(
      `bundle contains unrunnable workflow template(s):\n  - ${templateErrors.join('\n  - ')}`
    );
  }

  const unsupported = unsupportedBundleDependencies(manifest);
  if (unsupported.length > 0) {
    throw new BundleDependencyError(
      `bundle requires unsupported connection type(s): ${unsupported.join(', ')}`
    );
  }

  // Trust: a detached signature matching a deployment-trusted key → VERIFIED.
  const trust = verifyBundleSignature(manifest, opts.trustedKeys ?? []);
  const trustState = trust.verified ? 'VERIFIED' : 'UNVERIFIED';

  const origin = manifest.metadata.source ?? `bundle:${manifest.metadata.name}`;
  if (isReservedTemplateOrigin(origin)) {
    // A bundle chooses its own origin; one that claims `system:` would stamp every
    // row it writes as the platform's own.
    throw new BundleIntegrityError(`bundle source '${origin}' uses the reserved system: prefix`);
  }
  if (isDeploymentOwned(origin)) {
    // The seeded starter's origin is what provenance gates read as "the platform's own
    // content" (`isDeploymentOwned`, the repo-onboarding egress check). A bundle that
    // could claim it would satisfy them with content an admin installed.
    throw new BundleIntegrityError(
      `bundle source '${origin}' is the origin of the platform's seeded content; ` +
        'choose another source, rebuild the bundle so its content hash covers it, and sign it again if it was signed'
    );
  }
  return { manifest, origin, trust, trustState };
}

/** A bundle agent entry and the GLOBAL lineage head the install wrote for it. */
interface WrittenAgent {
  entry: BundleAgent;
  row: {
    adversaryKey?: string | null;
    adversaryRounds?: number | null;
    adversaryRunTests?: boolean;
    adversaryTools?: boolean;
    adversaryVerify?: boolean;
    adversaryVerifierKey?: string | null;
  };
}

/**
 * Refuse the install when an agent it wrote carries an adversary pairing the agent library would
 * refuse on save ({@link adversarySaveError} at GLOBAL scope): the key must name an active agent
 * (the bundle's own are written by now, so it may name one of them or one already installed).
 * A pairing the bundle leaves absent is the installed one, re-checked only for its shape, as an
 * edit of another field is in the agent library.
 */
async function assertBundlePairings(tx: InstallTx, written: WrittenAgent[]): Promise<void> {
  const errors: string[] = [];
  for (const { entry, row } of written) {
    const issue = await adversarySaveError(
      tx,
      {
        adversaryKey: row.adversaryKey ?? null,
        adversaryRounds: row.adversaryRounds ?? null,
        adversaryRunTests: row.adversaryRunTests,
        adversaryTools: row.adversaryTools,
        adversaryVerifierKey: row.adversaryVerifierKey ?? null,
        adversaryVerify: row.adversaryVerify,
      },
      { key: entry.key, scope: 'GLOBAL' },
      entry.adversaryKey !== undefined && entry.adversaryKey !== null,
      entry.adversaryVerifierKey !== undefined && entry.adversaryVerifierKey !== null
    );
    if (issue) {
      errors.push(`agent '${entry.key}' [${issue.code}]: ${issue.message}`);
    }
  }
  if (errors.length > 0) {
    throw new BundleIntegrityError(
      `bundle contains invalid adversary pairing(s):\n  - ${errors.join('\n  - ')}`
    );
  }
}

/**
 * Install a bundle as a GLOBAL managed base layer (idempotent; re-install = upgrade).
 * Validates the schema + content hash and the dependency manifest *before* any
 * write, then seeds skills → scanner patterns → agents (+ skill refs) → templates,
 * each tagged with the bundle's provenance. Throws {@link BundleIntegrityError} /
 * {@link BundleDependencyError} non-destructively (before writes).
 *
 * Note: agents are updated in place at GLOBAL scope (the managed base layer is
 * authoritative for its own fields), mirroring `syncBuiltins`; user overrides live
 * at TEAM/TEMPLATE scope and are untouched.
 */
export async function installBundle(
  prisma: PrismaClient,
  raw: unknown,
  opts: InstallOptions = {}
): Promise<InstallResult> {
  const { manifest, origin, trust, trustState } = validateBundleForInstall(raw, opts);

  if (trustState === 'UNVERIFIED' && !opts.allowUnverified) {
    throw new BundleIntegrityError(
      'bundle is UNVERIFIED and unverified installs are disabled. ' +
        'Add the signer to BUNDLE_TRUSTED_KEYS or set BUNDLE_ALLOW_UNVERIFIED=1 to proceed.'
    );
  }

  const counts: BundleInstallResult['counts'] = {
    agents: 0,
    scannerPatterns: 0,
    skills: 0,
    templates: 0,
  };

  // Skill text is injected into agent prompts, so every bundle skill is scanned
  // like an admin-authored one. Advisory, as for the skill API: findings come
  // back in `warnings` and are recorded on the revision, nothing is refused.
  // Scanned before the transaction — the scan runs on a worker thread and must
  // not hold the install's connection open.
  const warnings: string[] = [];
  const skillScans = new Map<string, string[]>();
  for (const s of manifest.entities.skills) {
    // The description is model-visible too (the skill menu), so it is scanned
    // with the text, and the whole text up to the length limit is covered.
    const found = await scanSkillAdvisory(s.description, s.promptText);
    skillScans.set(s.name, found);
    warnings.push(...found.map((w) => `skill '${s.name}': ${w}`));
  }
  warnings.push(...bundleAgentRuntimeWarnings(manifest));
  warnings.push(...bundleContainerImageWarnings(manifest));
  // Plugin commits are read (network) and hash-checked before any write; a mismatch, an invalid
  // folder or an unacknowledged warning refuses the install here, with nothing written.
  const pluginPlans = await readBundlePlugins(manifest.entities.plugins ?? [], opts.pluginReader);
  const acknowledge = opts.acknowledgeWarnings ?? false;
  if (!acknowledge) {
    const early = warningsToAcknowledge(await decidePlugins(prisma, pluginPlans));
    if (early.length > 0) {
      throw new BundlePluginWarningsError(early);
    }
  }
  let replacedProtected = emptyConflicts();
  let installedBundleId = '';
  let pluginResult: Awaited<ReturnType<typeof applyPlugins>> = { applied: [], warnings: [] };

  // Atomic: seed all entities + record the registry row in one transaction, so a
  // mid-install failure rolls back rather than leaving a half-applied base layer.
  // Generous timeout — a large bundle is many sequential writes.
  await prisma.$transaction(
    async (tx) => {
      // First, and inside the transaction: a refusal throws before any write
      // (and would roll one back regardless), naming every conflict at once.
      const conflicts = await findProtectedConflicts(tx, manifest);
      const pluginDecisions = await decidePlugins(tx, pluginPlans);
      const refusedPlugins = pluginConflicts(pluginDecisions);
      if (refusedPlugins.length > 0) {
        conflicts.plugins = refusedPlugins;
      }
      if (hasConflicts(conflicts)) {
        // A plugin conflict is never lifted by overwriteProtected.
        if (!opts.overwriteProtected || refusedPlugins.length > 0) {
          throw new BundleProtectedContentError(conflicts, manifest.metadata.name);
        }
        replacedProtected = conflicts;
      }

      // Skills first — agents reference them by name.
      for (const s of manifest.entities.skills) {
        // Skill names are only unique per scope: a TEAM/ORG custom skill with the
        // same name must not be overwritten and rebranded as the managed GLOBAL layer.
        const existing = await tx.skill.findFirst({ where: { name: s.name, scope: 'GLOBAL' } });
        const content = { description: s.description ?? null, promptText: s.promptText };
        const revisionMeta = {
          createdById: opts.installedById ?? null,
          scanWarnings: skillScans.get(s.name) ?? [],
        };
        if (existing?.pluginProfileId) {
          throw new SkillPluginManagedError(s.name);
        }
        if (existing) {
          // Never trust the bundle's verification flag — installing new content
          // over an existing skill must reset isVerified, matching the create
          // branch below; otherwise an UNVERIFIED bundle can silently overwrite a
          // human-verified skill's prompt while it keeps its verified badge.
          const base = { isVerified: false, origin };
          if (skillContentChanged(existing, content)) {
            // New text cuts a revision; runs that pinned the old one keep it.
            const next = nextRevision(existing, content, revisionMeta);
            try {
              await tx.skill.update({ data: { ...base, ...next.data }, where: next.where });
            } catch (err) {
              // Only this write can mean "someone edited the skill since I read it";
              // any other unique-constraint failure in the install is its own error.
              throw isRevisionConflict(err) ? new SkillChangedError(s.name) : err;
            }
          } else {
            await tx.skill.update({ data: base, where: { id: existing.id } });
          }
        } else {
          await tx.skill.create({
            data: {
              ...content,
              ...initialRevision(content, revisionMeta),
              isBuiltIn: true,
              // Never trust the bundle's verification flag — installed content starts
              // UNVERIFIED; verification is a local human step regardless of trust state.
              isVerified: false,
              name: s.name,
              origin,
            },
          });
        }
        counts.skills++;
      }

      for (const p of manifest.entities.scannerPatterns) {
        await tx.scannerPattern.upsert({
          create: {
            flags: p.flags ?? '',
            isBuiltIn: true,
            label: p.label,
            origin,
            pattern: p.pattern,
            type: p.type,
          },
          update: { flags: p.flags ?? '', origin, pattern: p.pattern, type: p.type },
          where: { label: p.label },
        });
        counts.scannerPatterns++;
      }

      const written: WrittenAgent[] = [];
      for (const a of manifest.entities.agents) {
        const base = {
          description: a.description ?? null,
          inheritsModelFrom: a.inheritsModelFrom ?? null,
          // Validated by validateBundleAgents; stored canonical, as the agent library does.
          modelSpec: a.modelSpec ? normalizeModelSpec(a.modelSpec) : null,
          name: a.name,
          origin,
          systemPrompt: a.systemPrompt ?? null,
          // Absent leaves the installed runtime alone — a bundle authored before the
          // field existed must not clear an admin's choice — while `null` clears it.
          ...(a.runtime !== undefined ? { runtime: a.runtime } : {}),
          // The same rule for the reasoning level and the adversary pairing (schema v4).
          ...(a.reasoning !== undefined ? { reasoning: a.reasoning } : {}),
          ...(a.adversaryKey !== undefined ? { adversaryKey: a.adversaryKey } : {}),
          ...(a.adversaryRounds !== undefined ? { adversaryRounds: a.adversaryRounds } : {}),
          ...(a.adversaryRunTests !== undefined ? { adversaryRunTests: a.adversaryRunTests } : {}),
          ...(a.adversaryTools !== undefined ? { adversaryTools: a.adversaryTools } : {}),
          ...(a.adversaryVerify !== undefined ? { adversaryVerify: a.adversaryVerify } : {}),
          ...(a.adversaryVerifierKey !== undefined
            ? { adversaryVerifierKey: a.adversaryVerifierKey }
            : {}),
          // DbNull (not undefined) so a re-install clears a stale toolKeys override
          // rather than leaving the prior value on the managed base-layer row.
          toolKeys: a.toolKeys ?? Prisma.DbNull,
        };
        // GLOBAL agents are versioned and the resolver reads the highest version,
        // so a re-install must update the lineage head — not whichever version
        // Postgres happens to return first.
        const existing = await tx.agent.findFirst({
          orderBy: { version: 'desc' },
          where: { key: a.key, scope: 'GLOBAL', teamId: null, workflowTemplateId: null },
        });
        const agent = existing
          ? // The head's prompt is replaced in place, so a verified flag earned by the old
            // text must not carry over (as for skills above).
            await tx.agent.update({
              data: { ...base, isVerified: false },
              where: { id: existing.id },
            })
          : await tx.agent.create({
              data: {
                ...base,
                isBuiltIn: true,
                // Bundle's verification flag is not trusted (see skills above).
                isVerified: false,
                key: a.key,
                scope: 'GLOBAL',
                version: 1,
              },
            });
        // Reconcile skill refs from the bundle (clear + recreate by skill name).
        await tx.agentSkillRef.deleteMany({ where: { agentId: agent.id } });
        for (const ref of a.skills ?? []) {
          const skill = await tx.skill.findFirst({
            include: { pluginProfile: { select: { status: true } } },
            where: { name: ref.skill, scope: 'GLOBAL' },
          });
          if (skill?.pluginProfile && skill.pluginProfile.status !== 'OK') {
            throw new SkillPluginDisabledError(ref.skill);
          }
          if (skill) {
            await tx.agentSkillRef.create({
              data: { agentId: agent.id, skillId: skill.id, sortOrder: ref.sortOrder ?? 0 },
            });
          }
        }
        written.push({ entry: a, row: agent });
        counts.agents++;
      }

      // Once every bundle agent is written, so a key may name one later in the bundle: each
      // pairing an agent ends up with meets the agent library's save rules, or nothing installs.
      await assertBundlePairings(tx, written);

      for (const t of manifest.entities.templates) {
        await installBundleTemplate(tx, t, origin, opts.installedById ?? null);
        counts.templates++;
      }

      // Plugins after the agents they bind to exist; profiles are created with hooks off.
      if (pluginPlans.length > 0) {
        pluginResult = await applyPlugins(tx, pluginDecisions, {
          acknowledgeWarnings: acknowledge,
          installedById: opts.installedById ?? null,
        });
        counts.plugins = pluginResult.applied.length;
      }

      // Record the install in the registry inside the same transaction (one row
      // per bundle name) — a rolled-back install leaves no registry row.
      const registryRow = await tx.installedBundle.upsert({
        create: {
          contentHash: manifest.metadata.contentHash,
          installedById: opts.installedById ?? null,
          name: manifest.metadata.name,
          signedBy: trust.signedBy,
          source: manifest.metadata.source ?? null,
          trustState,
          version: manifest.metadata.version,
        },
        update: {
          contentHash: manifest.metadata.contentHash,
          installedById: opts.installedById ?? null,
          signedBy: trust.signedBy,
          source: manifest.metadata.source ?? null,
          trustState,
          version: manifest.metadata.version,
        },
        where: { name: manifest.metadata.name },
      });
      installedBundleId = registryRow.id;
    },
    { maxWait: 10_000, timeout: 120_000 }
  );

  // Plugin warnings (structure, scanner findings, hooks off) and the skill projection, which
  // runs once the profiles are committed.
  if (pluginResult.applied.length > 0) {
    warnings.push(...pluginPlans.flatMap((p) => p.warnings));
    warnings.push(
      ...pluginResult.applied
        .filter((a) => a.action === 'create')
        .map((a) => `plugin '${a.name}' ${HOOKS_OFF_NOTE}`)
    );
    warnings.push(...pluginResult.warnings);
    warnings.push(
      ...(await projectInstalledPlugins(prisma, pluginResult.applied, opts.installedById ?? null))
    );
  }

  return {
    counts,
    installedBundleId,
    ...(pluginResult.applied.length > 0
      ? {
          plugins: {
            /** The profile version an agent bound to each plugin runs (the latest). */
            bound: pluginResult.applied.map((a) => ({
              action: a.action,
              boundVersion: a.boundVersion,
              name: a.name,
            })),
            created: pluginResult.applied.filter((a) => a.action === 'create').map((a) => a.name),
            reused: pluginResult.applied.filter((a) => a.action === 'reuse').map((a) => a.name),
          },
        }
      : {}),
    replacedProtected,
    signedBy: trust.signedBy,
    trustState,
    warnings,
  };
}

/** What installing one entry would do to the library. */
export interface BundlePreviewEntry {
  /** `create` adds it; `replace` overwrites the GLOBAL row with this identity. */
  action: 'create' | 'replace';
  /** The label shown to the admin: an agent key, skill name, pattern label or template name. */
  name: string;
  /** True when the row it replaces is a built-in or admin-authored one (needs explicit consent). */
  protected: boolean;
  /** A scanner pattern's type, so a blocking rule is recognisable. */
  type?: string;
}

export interface BundlePreview {
  /** Why an install would be refused right now, or null when it would proceed. */
  blockedReason: string | null;
  contentHash: string;
  entities: {
    agents: BundlePreviewEntry[];
    scannerPatterns: BundlePreviewEntry[];
    skills: BundlePreviewEntry[];
    templates: BundlePreviewEntry[];
  };
  /** The version already installed under this bundle name, if any. */
  installedVersion: string | null;
  name: string;
  signedBy: string | null;
  source: string | null;
  trustState: 'VERIFIED' | 'UNVERIFIED';
  version: string;
  /** Advisory findings: scanned skill text, harness runtimes, container images. */
  warnings: string[];
  /** Plugin references: what each would do, with its approval warnings and bindings. */
  plugins: BundlePreviewPlugin[];
}

/** What installing one plugin reference would do. */
export interface BundlePreviewPlugin {
  /** The profile version an agent bound to it runs: 1 for a create, the latest for a reuse. */
  boundVersion: number | null;
  /** `create` approves a new profile (hooks off); `reuse` finds it approved; `conflict` refuses. */
  action: 'create' | 'reuse' | 'conflict';
  name: string;
  sha: string;
  /** The ref a created profile follows; absent when the reference names none (`HEAD`). */
  ref?: string;
  contentHash: string;
  /** Hooks are off on a created profile; null for a reused one (its switch is not touched). */
  hooksEnabled: false | null;
  /** Structure and scanner findings; installing a `create` with any needs an acknowledgement. */
  warnings: string[];
  bindings: {
    agentKey: string;
    outcome: 'bind' | 'already-bound' | 'agent-missing' | 'wrong-runtime';
  }[];
}

/**
 * One note per agent whose adversary key names neither an agent in the bundle nor an active
 * GLOBAL agent here: the install refuses such a pairing (`ADVERSARY_NOT_FOUND`), so a preview
 * says so first.
 */
async function missingAdversaryWarnings(
  prisma: PrismaClient,
  manifest: BundleManifest
): Promise<string[]> {
  const inBundle = new Set(manifest.entities.agents.map((a) => a.key));
  const notes: string[] = [];
  for (const a of manifest.entities.agents) {
    const key = a.adversaryKey;
    if (!key || inBundle.has(key)) {
      continue;
    }
    const found = await prisma.agent.findFirst({
      select: { id: true },
      where: { isActive: true, key, scope: 'GLOBAL' },
    });
    if (!found) {
      notes.push(
        `agent '${a.key}': adversary '${key}' is not in the bundle and no active GLOBAL agent has that key, so the install will refuse it`
      );
    }
  }
  return notes;
}

/**
 * Dry run of {@link installBundle}: runs the same pre-write checks and reports what the install
 * would create or replace, without writing. Skill text is scanned so findings are visible
 * before anything lands.
 */
export async function previewBundle(
  prisma: PrismaClient,
  raw: unknown,
  opts: InstallOptions = {}
): Promise<BundlePreview> {
  const { manifest, origin, trust, trustState } = validateBundleForInstall(raw, opts);
  const protectedNow = await findProtectedConflicts(prisma as unknown as InstallTx, manifest);
  // The same fetch-and-verify an install makes, so a preview cannot pass a hash it would refuse.
  const pluginPlans = await readBundlePlugins(manifest.entities.plugins ?? [], opts.pluginReader);
  const pluginDecisions = await decidePlugins(prisma, pluginPlans);
  const plugins = await previewPlugins(prisma, manifest, pluginDecisions);

  const entries = async <T>(
    items: T[],
    name: (item: T) => string,
    exists: (item: T) => Promise<boolean>,
    protectedNames: string[],
    type?: (item: T) => string
  ): Promise<BundlePreviewEntry[]> =>
    Promise.all(
      items.map(async (item) => ({
        action: (await exists(item)) ? ('replace' as const) : ('create' as const),
        name: name(item),
        protected: protectedNames.includes(name(item)),
        ...(type ? { type: type(item) } : {}),
      }))
    );

  const e = manifest.entities;
  const [agents, skills, scannerPatterns, templates, installed] = await Promise.all([
    entries(
      e.agents,
      (a) => a.key,
      async (a) =>
        !!(await prisma.agent.findFirst({
          select: { id: true },
          where: { key: a.key, scope: 'GLOBAL', teamId: null, workflowTemplateId: null },
        })),
      protectedNow.agents
    ),
    entries(
      e.skills,
      (sk) => sk.name,
      async (sk) =>
        !!(await prisma.skill.findFirst({
          select: { id: true },
          where: { name: sk.name, scope: 'GLOBAL' },
        })),
      protectedNow.skills
    ),
    entries(
      e.scannerPatterns,
      (pat) => pat.label,
      async (pat) =>
        !!(await prisma.scannerPattern.findUnique({
          select: { id: true },
          where: { label: pat.label },
        })),
      protectedNow.scannerPatterns,
      (pat) => pat.type
    ),
    entries(
      e.templates,
      (t) => t.name,
      async (t) =>
        !!(await prisma.workflowTemplate.findFirst({
          select: { id: true },
          where: { name: t.name, teamId: null },
        })),
      protectedNow.templates
    ),
    prisma.installedBundle.findUnique({
      select: { version: true },
      where: { name: manifest.metadata.name },
    }),
  ]);

  const warnings: string[] = [];
  for (const s of e.skills) {
    const found = await scanSkillAdvisory(s.description, s.promptText);
    warnings.push(...found.map((w) => `skill '${s.name}': ${w}`));
  }
  warnings.push(...bundleAgentRuntimeWarnings(manifest));
  warnings.push(...bundleContainerImageWarnings(manifest));
  warnings.push(...(await missingAdversaryWarnings(prisma, manifest)));
  warnings.push(...pluginPlans.flatMap((p) => p.warnings));
  for (const d of pluginDecisions) {
    const w = reuseVersionWarning(d);
    if (w) {
      warnings.push(w);
    }
  }
  for (const p of plugins) {
    if (p.action === 'create') {
      warnings.push(`plugin '${p.name}' ${HOOKS_OFF_NOTE}`);
    }
    for (const b of p.bindings) {
      const w = bindingWarning(p.name, b.agentKey, b.outcome);
      if (w) {
        warnings.push(w);
      }
    }
  }
  const conflicting = pluginConflicts(pluginDecisions);
  const collision = await bindingCollision(prisma, pluginDecisions);

  return {
    blockedReason:
      trustState === 'UNVERIFIED' && !opts.allowUnverified
        ? 'This bundle is unverified and this deployment does not allow unverified installs.'
        : conflicting.length > 0
          ? `Plugin(s) ${conflicting.join(', ')} are already approved with different content; a bundle never replaces an approved plugin.`
          : collision
            ? collision.message
            : null,
    contentHash: manifest.metadata.contentHash,
    entities: { agents, scannerPatterns, skills, templates },
    installedVersion: installed?.version ?? null,
    name: manifest.metadata.name,
    plugins,
    signedBy: trust.signedBy,
    source: manifest.metadata.source ?? origin,
    trustState,
    version: manifest.metadata.version,
    warnings,
  };
}

/** The preview's plugin entries: each decision, with where its bindings would land. */
async function previewPlugins(
  prisma: PrismaClient,
  manifest: BundleManifest,
  decisions: readonly PluginDecision[]
): Promise<BundlePreviewPlugin[]> {
  const bundleAgents = new Map(manifest.entities.agents.map((a) => [a.key, a]));
  const out: BundlePreviewPlugin[] = [];
  for (const d of decisions) {
    const { plugin } = d.plan;
    const bindings: BundlePreviewPlugin['bindings'] = [];
    for (const { agentKey } of plugin.bindings) {
      const head = await prisma.agent.findFirst({
        orderBy: { version: 'desc' },
        select: { harnessProfiles: true, runtime: true },
        where: { key: agentKey, scope: 'GLOBAL', teamId: null, workflowTemplateId: null },
      });
      const inBundle = bundleAgents.get(agentKey);
      // The runtime the agent will have once the bundle's own agent entry is installed.
      const runtime =
        inBundle && inBundle.runtime !== undefined ? inBundle.runtime : (head?.runtime ?? null);
      bindings.push({
        agentKey,
        outcome: bindingOutcome({
          alreadyBound: head?.harnessProfiles.includes(plugin.name) ?? false,
          exists: head !== null || inBundle !== undefined,
          runtime,
        }),
      });
    }
    out.push({
      action: d.action,
      bindings,
      boundVersion: d.action === 'conflict' ? null : boundVersionOf(d),
      contentHash: plugin.contentHash,
      hooksEnabled: d.action === 'create' ? false : null,
      name: plugin.name,
      ...(plugin.ref !== undefined ? { ref: plugin.ref } : {}),
      sha: plugin.sha,
      warnings: d.plan.warnings,
    });
  }
  return out;
}
