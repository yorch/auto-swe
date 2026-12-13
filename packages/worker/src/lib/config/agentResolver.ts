import { createHash } from 'node:crypto';
import type { Prisma } from '@auto-swe/shared';
import { configCacheTtlMs, fallThroughCacheTtlMs, withCache } from '@auto-swe/shared/config/cache';
import { prisma } from '@auto-swe/shared/db';
import { ModelSpecSchema } from '@auto-swe/shared/lib/agentRun';
import { parseProviderModelSpec } from '@auto-swe/shared/lib/modelSpec';
import {
  type ImplementerRuntimeKind,
  type ReasoningLevel,
  toImplementerRuntime,
  toReasoningLevel,
} from '@auto-swe/shared/types/api';
import { asyncLocalStorage } from '@temporalio/activity';
import { persistActivityTrace } from '../activityContext.js';
import { logWarn } from '../activityLog.js';
import { AgentTracer } from '../agentTracer.js';
import { type AgentResolution, recordAgentResolution } from './agentResolutions.js';
import { bindingNeedsEnablement, enabledProfileIds, enablementTeamId } from './pluginEnablement.js';
import {
  ConfigMissingError,
  resolvePinnedCredential,
  resolveProviderCredential,
} from './resolver.js';
import { parseToolKeys } from './toolKeys.js';
import type { ResolveCtx, ResolvedModelConfig, ResolvedSkill } from './types.js';

/**
 * The effective configuration of an Agent, resolved from the first-class `Agent`
 * entity — the single source of truth (P1.5). Shape matches the raw pieces
 * `resolveAgentSpec` composes: a resolved model (spec + credential + optional
 * base prompt override), ordered skills, and the enabled tool keys (`null` = no
 * override → all candidate tools).
 */
export interface ResolvedAgent {
  /** The resolved `Agent` row's id: version numbers count per lineage, so a version is only meaningful beside it. */
  id: string;
  key: string;
  version: number;
  isVerified: boolean;
  origin: string | null;
  model: ResolvedModelConfig;
  skills: ResolvedSkill[];
  toolKeys: string[] | null;
  /** P2/WS3: the `mcp` Connection whose tools to bind when `toolKeys` includes 'mcp'. */
  mcpConnectionId: string | null;
  /**
   * The loop this version asks to be driven by where it works in a workspace,
   * read along the same `inheritsModelFrom` chain as the model: a persona with
   * no runtime of its own takes its parent's. `null` = no opinion (see
   * `resolveAgentRuntime`).
   */
  runtime: ImplementerRuntimeKind | null;
  /**
   * The NAMES of the harness profiles this version is bound to (`Agent.harnessProfiles`),
   * in binding order; empty when none. Read from the resolved version ITSELF: unlike the runtime it is not
   * inherited along `inheritsModelFrom`, so a persona never silently picks up its
   * parent's instructions and plugins. See `resolveHarnessProfile`.
   */
  harnessProfiles: string[];
  /**
   * The scope of the resolved Agent row. A plugin binding on a version that is not
   * GLOBAL needs the run's team to have enabled the plugin (`PluginEnablement`).
   */
  scope: ResolvedModelConfig['scope'];
  /** The owning team of a TEAM-scoped row; null otherwise. */
  teamId: string | null;
  /**
   * The credential pin the model chain carries (`Agent.credentialId` on the agent, else on the
   * row its model was inherited from), whether or not it was usable for the resolved model; null
   * when neither row pins one. {@link withModelOverride} reads it to keep a pin whose provider
   * matches the override. Optional so a hand-built value (tests, fixtures) need not name it.
   */
  credentialPinId?: string | null;
  /**
   * The adversary paired with this version (`Agent.adversaryKey`): the key of the agent that
   * reviews an agent run's output, or null for none. Read from the resolved version ITSELF, like
   * `harnessProfiles`: a persona never inherits its parent's pairing. Optional so a hand-built
   * value need not name it; absent reads as null.
   */
  adversaryKey?: string | null;
  /** The number of adversary reviews the pairing allows (`Agent.adversaryRounds`); null = the default. */
  adversaryRounds?: number | null;
  /**
   * The pairing's opt-in grounding (`Agent.adversaryRunTests`, `adversaryTools`, `adversaryVerify`),
   * read from the resolved version itself like the pairing. Optional; absent reads as off.
   */
  adversaryRunTests?: boolean;
  adversaryTools?: boolean;
  adversaryVerify?: boolean;
  /**
   * The agent the verifier pass runs instead of the adversary (`Agent.adversaryVerifierKey`), read
   * from the resolved version like the pairing; null = the adversary verifies.
   */
  adversaryVerifierKey?: string | null;
  /**
   * The rows the model chain walked past this agent (`inheritsModelFrom`), nearest parent first:
   * each one's key, id, scope and version. Recorded beside the agent's own row for follow-ups
   * (`WorkflowRun.agentResolutions`). Empty or absent when the agent carries its own model.
   */
  modelChain?: Array<{ key: string } & AgentResolution>;
}

export type AgentRow = NonNullable<Awaited<ReturnType<typeof fetchActiveAgent>>>;

/**
 * Most-specific active Agent row for `key`: WORKFLOW_TEMPLATE → CHANNEL → TEAM →
 * ORGANIZATION → GLOBAL, highest `version` at the first scope that has a row.
 * Returns null when no Agent row exists for the key. The CHANNEL tier only fires
 * when `ctx.channelId` is set, and the ORGANIZATION tier only when `ctx.orgId` is
 * present, so existing TEAM/GLOBAL behavior is intact.
 *
 * When the run carries a version pin for `key` (`ctx.agentVersions`), the pin
 * applies to the GLOBAL row only: it was snapshotted from the GLOBAL lineage at
 * run start (`createWorkflowRun`), and a version number is meaningless across
 * lineages — TEAM v1 is not "older" than GLOBAL v2. Applying it at every tier
 * silently defeated every scoped override whose version happened to differ. So
 * a scoped override still wins and resolves its latest active version; a run
 * that falls through to GLOBAL is frozen at the pinned version.
 *
 * A row named by id (`ctx.agentRowIds`, a follow-up reproducing its original run's record)
 * comes before every tier, when it is still active and at a scope the ctx reaches.
 *
 * Exported so the skill/tool shims can read an Agent row without forcing model
 * + credential resolution.
 */
export async function fetchActiveAgent(key: string, ctx?: ResolveCtx) {
  const include = {
    skillRefs: {
      include: { skill: { include: { source: { select: { owner: true, repo: true } } } } },
      orderBy: { sortOrder: 'asc' as const },
    },
  };
  for (const where of cascadeWheres(key, ctx)) {
    const row = await prisma.agent.findFirst({ include, orderBy: { version: 'desc' }, where });
    if (row) {
      return row;
    }
  }
  return null;
}

/**
 * The cascade {@link fetchActiveAgent} walks, as the `where` clause of each tier
 * it consults, most specific first: the first tier with an active row wins, at
 * its highest version. The one definition of the cascade, so a lookup that
 * needs only the row's scalars ({@link resolveAgentRuntimeChoice}) cannot drift
 * from the full one.
 */
function cascadeWheres(key: string, ctx?: ResolveCtx) {
  const pinnedVersion = ctx?.agentVersions?.[key];
  const tiers: Prisma.AgentWhereInput[] = [];
  const rowId = ctx?.agentRowIds?.[key];
  if (rowId) {
    // A row named by id comes first, but only an active row of this key at a scope this ctx
    // reaches: a recorded row of another organization, team, channel or template never
    // resolves, and one that does not falls through to the cascade below.
    tiers.push({ id: rowId, isActive: true, key, OR: reachableScopes(ctx) });
  }
  if (ctx?.workflowTemplateId) {
    tiers.push({
      isActive: true,
      key,
      scope: 'WORKFLOW_TEMPLATE' as const,
      workflowTemplateId: ctx.workflowTemplateId,
    });
  }
  if (ctx?.channelId) {
    tiers.push({ channelId: ctx.channelId, isActive: true, key, scope: 'CHANNEL' as const });
  }
  if (ctx?.teamId) {
    tiers.push({ isActive: true, key, scope: 'TEAM' as const, teamId: ctx.teamId });
  }
  if (ctx?.orgId) {
    tiers.push({ isActive: true, key, orgId: ctx.orgId, scope: 'ORGANIZATION' as const });
  }
  tiers.push({
    isActive: true,
    key,
    scope: 'GLOBAL' as const,
    ...(pinnedVersion !== undefined ? { version: pinnedVersion } : {}),
  });
  return tiers;
}

/** The scopes a row named by id may have under `ctx`: GLOBAL, and the ctx's own tenancy. */
function reachableScopes(ctx: ResolveCtx): Prisma.AgentWhereInput[] {
  const scopes: Prisma.AgentWhereInput[] = [{ scope: 'GLOBAL' }];
  if (ctx.workflowTemplateId) {
    scopes.push({ scope: 'WORKFLOW_TEMPLATE', workflowTemplateId: ctx.workflowTemplateId });
  }
  if (ctx.channelId) {
    scopes.push({ channelId: ctx.channelId, scope: 'CHANNEL' });
  }
  if (ctx.teamId) {
    scopes.push({ scope: 'TEAM', teamId: ctx.teamId });
  }
  if (ctx.orgId) {
    scopes.push({ orgId: ctx.orgId, scope: 'ORGANIZATION' });
  }
  return scopes;
}

/**
 * Map an Agent row's skillRefs to ResolvedSkills (ordered by sortOrder).
 *
 * A run that pinned a skill revision at start (`ctx.skillRevisions`) reads that
 * revision's text and description, so editing the skill mid-run changes nothing
 * the run sees — across retries and replays too. A skill with no pin, or no
 * ctx, resolves its current revision. `isActive` is read live on purpose: it is
 * the admin's off-switch for a skill that turns out to be harmful, and a run
 * already under way should honour it. `isVerified` describes the current text,
 * so a pinned older revision never reports as verified.
 *
 * A pin whose revision row is missing (a skill that pre-dates revisions)
 * falls back to the live text rather than failing the run.
 */
export async function skillsFromAgent(agent: AgentRow, ctx?: ResolveCtx): Promise<ResolvedSkill[]> {
  const refs = await withoutUnavailablePluginSkills(
    agent,
    agent.skillRefs.filter((ref) => ref.skill.isActive),
    ctx
  );
  const stale = refs.filter((ref) => {
    const pinned = ctx?.skillRevisions?.[ref.skill.id];
    return pinned !== undefined && pinned !== ref.skill.currentRevision;
  });
  const pinnedRows =
    stale.length > 0
      ? await prisma.skillRevision.findMany({
          select: { description: true, promptText: true, revision: true, skillId: true },
          where: {
            OR: stale.map((ref) => ({
              revision: ctx?.skillRevisions?.[ref.skill.id] as number,
              skillId: ref.skill.id,
            })),
          },
        })
      : [];
  const pinnedBySkill = new Map(pinnedRows.map((r) => [r.skillId, r]));
  const missing = stale
    .filter((ref) => !pinnedBySkill.has(ref.skill.id))
    .map((ref) => ({
      currentRevision: ref.skill.currentRevision,
      pinnedRevision: ctx?.skillRevisions?.[ref.skill.id] as number,
      skillId: ref.skill.id,
    }));
  if (missing.length > 0) {
    await reportMissingPinnedRevisions(missing);
  }

  const provenance = await skillProvenance(refs, ctx);

  return refs.map((ref) => {
    const pinned = pinnedBySkill.get(ref.skill.id);
    return {
      description: (pinned ? pinned.description : ref.skill.description) ?? '',
      id: ref.skill.id,
      isVerified: ref.skill.isVerified && !pinned,
      name: ref.skill.name,
      promptText: pinned ? pinned.promptText : ref.skill.promptText,
      provenance: provenance.get(ref.skill.id),
      sortOrder: ref.sortOrder,
    };
  });
}

/** Fixed reasons on `agent.plugin_skill_excluded`; never free text. */
export const PLUGIN_SKILL_EXCLUDED_DISABLED = 'plugin is disabled';
export const PLUGIN_SKILL_EXCLUDED_NOT_ENABLED = 'plugin is not enabled for the run’s team';

/**
 * Drops from `refs` a skill projected from a plugin (`Skill.pluginProfileId`) when
 * the plugin is no longer usable: its profile is not OK, or the agent version is
 * TEAM-scoped and the team has no `PluginEnablement` for it (no team to check
 * fails closed). An agent version that is not TEAM-scoped was written by a
 * platform ADMIN and needs no enablement (`bindingNeedsEnablement`); the profile
 * status still applies. Skills are advisory text, so an exclusion is an
 * `agent.plugin_skill_excluded` event, never a failure. Nothing is cached here
 * beyond the resolver's own config-cache window.
 */
async function withoutUnavailablePluginSkills(
  agent: AgentRow,
  refs: AgentRow['skillRefs'],
  ctx?: ResolveCtx
): Promise<AgentRow['skillRefs']> {
  const projected = refs.filter((ref) => ref.skill.pluginProfileId);
  if (projected.length === 0) {
    return refs;
  }
  const ids = [...new Set(projected.map((ref) => ref.skill.pluginProfileId as string))];
  const profiles = await prisma.harnessProfile.findMany({
    select: { id: true, status: true },
    where: { id: { in: ids } },
  });
  const usable = new Set(profiles.filter((p) => p.status === 'OK').map((p) => p.id));
  let enabled: Set<string> | undefined;
  if (bindingNeedsEnablement(agent.scope)) {
    const teamId = enablementTeamId(ctx, agent);
    enabled = teamId ? await enabledProfileIds([...usable], teamId) : new Set();
  }
  const excluded: Array<{ skill: string; reason: string }> = [];
  const kept = refs.filter((ref) => {
    const profileId = ref.skill.pluginProfileId;
    if (!profileId) {
      return true;
    }
    if (!usable.has(profileId)) {
      excluded.push({ reason: PLUGIN_SKILL_EXCLUDED_DISABLED, skill: ref.skill.name });
      return false;
    }
    if (enabled && !enabled.has(profileId)) {
      excluded.push({ reason: PLUGIN_SKILL_EXCLUDED_NOT_ENABLED, skill: ref.skill.name });
      return false;
    }
    return true;
  });
  if (excluded.length > 0) {
    await reportExcludedPluginSkills(agent.key, excluded);
  }
  return kept;
}

/** One `agent.plugin_skill_excluded` event per skill; inside an activity only; never throws. */
async function reportExcludedPluginSkills(
  agentKey: string,
  excluded: Array<{ skill: string; reason: string }>
): Promise<void> {
  if (!asyncLocalStorage.getStore()) {
    return;
  }
  try {
    const tracer = new AgentTracer();
    for (const { skill, reason } of excluded) {
      tracer.addActivityEvent({
        name: 'agent.plugin_skill_excluded',
        outputJson: { agentKey, reason, skill },
      });
    }
    await persistActivityTrace(tracer, 'skillResolver');
  } catch {
    // Observability must never fail a resolution.
  }
}

/**
 * `external: owner/repo@sha7` for each skill whose revision-in-use was imported
 * from a git source, so the skill menu tells the agent (and anyone reading the
 * trace) that the text is third-party. Read off the revision the run uses (its
 * pin, else the current one): a skill an admin has since edited by hand carries
 * no source sha on that revision and is no longer labelled. A skill whose
 * source was deleted keeps the label, without the repository name.
 */
async function skillProvenance(
  refs: AgentRow['skillRefs'],
  ctx?: ResolveCtx
): Promise<Map<string, string>> {
  const imported = refs.filter((ref) => typeof ref.skill.sourcePath === 'string');
  if (imported.length === 0) {
    return new Map();
  }
  const rows = await prisma.skillRevision.findMany({
    select: { skillId: true, sourceSha: true },
    where: {
      OR: imported.map((ref) => ({
        revision: ctx?.skillRevisions?.[ref.skill.id] ?? ref.skill.currentRevision,
        skillId: ref.skill.id,
      })),
    },
  });
  const shaBySkill = new Map(rows.map((r) => [r.skillId, r.sourceSha]));
  const out = new Map<string, string>();
  for (const ref of imported) {
    const sha = shaBySkill.get(ref.skill.id);
    if (sha) {
      const short = sha.slice(0, 7);
      out.set(
        ref.skill.id,
        ref.skill.source
          ? `external: ${ref.skill.source.owner}/${ref.skill.source.repo}@${short}`
          : `external@${short}`
      );
    }
  }
  return out;
}

/**
 * A pinned revision whose row is gone resolves the live text, which is the swap
 * pinning exists to prevent — so it is loud: a warning in the activity log and
 * a `skill.pinned_revision_missing` event on the run's trace. Only inside an
 * activity (there is no run to attribute it to elsewhere); never throws.
 */
async function reportMissingPinnedRevisions(
  missing: Array<{ skillId: string; pinnedRevision: number; currentRevision: number }>
): Promise<void> {
  logWarn('pinned skill revision missing; using the live text', { missing });
  if (!asyncLocalStorage.getStore()) {
    return;
  }
  try {
    const tracer = new AgentTracer();
    tracer.addActivityEvent({ name: 'skill.pinned_revision_missing', outputJson: { missing } });
    await persistActivityTrace(tracer, 'skillResolver');
  } catch {
    // Observability must never fail a resolution.
  }
}

/**
 * Resolve the model + credential for an Agent. Follows `inheritsModelFrom` to
 * the ancestor Agent that actually carries a `modelSpec` (sub-reviewer/decomposer
 * personas inherit their model from a parent role). Throws `ConfigMissingError`
 * when no `modelSpec` is reachable.
 */
async function resolveModelForAgent(
  agent: AgentRow,
  ctx?: ResolveCtx
): Promise<{
  credentialPinId: string | null;
  model: ResolvedModelConfig;
  modelChain: Array<{ key: string } & AgentResolution>;
  runtime: ImplementerRuntimeKind | null;
}> {
  const { parents, reasoning, runtime, source } = await walkModelChain(agent, (key) =>
    fetchActiveAgent(key, ctx)
  );
  if (!source.modelSpec) {
    throw new ConfigMissingError(
      `Agent '${agent.key}' has no model: set a modelSpec (or an inheritsModelFrom chain that resolves one) at /agents.`
    );
  }
  const spec = source.modelSpec;
  const { provider } = parseProviderModelSpec(spec);
  const cred = await credentialForModel(agent, source, provider, ctx);
  return {
    credentialPinId: agent.credentialId ?? source.credentialId ?? null,
    model: {
      apiBase: cred.apiBase,
      apiKey: cred.apiKey,
      credentialFellThrough: cred.fellThrough,
      credentialScope: cred.scope,
      reasoning,
      scope: agent.scope,
      spec,
      systemPrompt: agent.systemPrompt ?? undefined,
    },
    modelChain: parents.map((p) => ({ id: p.id, key: p.key, scope: p.scope, version: p.version })),
    runtime,
  };
}

/**
 * The credential a resolved model is called with. A pin (`Agent.credentialId`)
 * wins over the provider-name cascade: the agent's own pin first, then the pin
 * on the row its model was inherited from — the credential travels with the
 * model, as the runtime does. A pin that cannot be used here (deleted, another
 * provider, or a scope this run cannot reach) falls back to the cascade with a
 * warning, the same outcome as a pin cleared by `ON DELETE SET NULL`.
 */
async function credentialForModel(
  agent: AgentRow,
  source: AgentRow,
  provider: string,
  ctx?: ResolveCtx
): Promise<{
  apiBase?: string;
  apiKey: string;
  fellThrough: boolean;
  scope: 'TEAM' | 'ORGANIZATION' | 'GLOBAL';
}> {
  const pinned = agent.credentialId ?? source.credentialId;
  if (pinned) {
    const result = await resolvePinnedCredential(pinned, provider, ctx);
    if (result.ok) {
      return {
        apiBase: result.apiBase,
        apiKey: result.apiKey,
        fellThrough: false,
        scope: result.scope,
      };
    }
    logWarn('agent credential pin not usable; using the provider credential cascade', {
      agentKey: agent.key,
      credentialId: pinned,
      provider,
      reason: result.reason,
      version: agent.version,
    });
  }
  return resolveProviderCredential(provider, ctx);
}

/** The scalars the model chain reads off each row it visits. */
interface ChainRow {
  inheritsModelFrom: string | null;
  key: string;
  modelSpec: string | null;
  /** Absent where a lookup reads only what the runtime needs. */
  reasoning?: string | null;
  runtime: string | null;
  version: number;
}

/**
 * Follow `inheritsModelFrom` from `agent` to the row that carries the model, and
 * read the runtime and the reasoning level along the same chain. Both travel
 * with the model: the harness can only drive the model the chain resolves, and
 * a reasoning level is a setting of that model, so for each the first row on
 * the chain with an opinion decides. Throws `ConfigMissingError` for a parent
 * key with no active row. The one walk both the full resolution and the
 * run-start runtime snapshot use.
 */
async function walkModelChain<Row extends ChainRow>(
  agent: Row,
  fetch: (key: string) => Promise<Row | null>
): Promise<{
  /** The rows walked past `agent`, nearest parent first; `source` is the last when non-empty. */
  parents: Row[];
  reasoning: ReasoningLevel | null;
  runtime: ImplementerRuntimeKind | null;
  source: Row;
}> {
  const parents: Row[] = [];
  let source = agent;
  let runtime = runtimeOf(agent);
  let reasoning = reasoningOf(agent);
  const seen = new Set<string>();
  while (!source.modelSpec && source.inheritsModelFrom) {
    if (seen.has(source.key)) {
      break; // cycle guard
    }
    seen.add(source.key);
    const parent = await fetch(source.inheritsModelFrom);
    if (!parent) {
      throw new ConfigMissingError(
        `Agent '${source.key}' inherits its model from '${source.inheritsModelFrom}', but no active agent with that key exists.`
      );
    }
    source = parent;
    parents.push(parent);
    runtime ??= runtimeOf(parent);
    reasoning ??= reasoningOf(parent);
  }
  return { parents, reasoning, runtime, source };
}

/**
 * The runtime an agent's resolved version asks for (`Agent.runtime`, inherited
 * along `inheritsModelFrom`), or null for no opinion — the runtime part of
 * {@link resolveAgent}, through the same cascade, pins and chain, without
 * binding a model or decrypting a credential. For the run-start snapshot, which
 * asks it of every agent. Throws `ConfigMissingError` as `resolveAgent` would.
 */
export async function resolveAgentRuntimeChoice(
  key: string,
  ctx?: ResolveCtx
): Promise<ImplementerRuntimeKind | null> {
  const select = {
    inheritsModelFrom: true,
    key: true,
    modelSpec: true,
    runtime: true,
    version: true,
  };
  const fetch = async (k: string): Promise<ChainRow | null> => {
    for (const where of cascadeWheres(k, ctx)) {
      const row = await prisma.agent.findFirst({ orderBy: { version: 'desc' }, select, where });
      if (row) {
        return row;
      }
    }
    return null;
  };
  const agent = await fetch(key);
  if (!agent) {
    throw new ConfigMissingError(`No active Agent found for key '${key}' at any scope.`);
  }
  return (await walkModelChain(agent, fetch)).runtime;
}

/**
 * The harness profile names the resolved version of `key` is bound to, in binding
 * order, with the row's scope and team — the profile part of {@link resolveAgent},
 * through the same cascade and version pin, without binding a model or decrypting
 * a credential. For the run-start snapshot. Throws `ConfigMissingError` when no
 * active row exists.
 */
export async function resolveAgentProfileBinding(
  key: string,
  ctx?: ResolveCtx
): Promise<Pick<ResolvedAgent, 'harnessProfiles' | 'scope' | 'teamId' | 'version'>> {
  const agent = await fetchActiveAgent(key, ctx);
  if (!agent) {
    throw new ConfigMissingError(`No active Agent found for key '${key}' at any scope.`);
  }
  return {
    harnessProfiles: agent.harnessProfiles,
    scope: agent.scope,
    teamId: agent.teamId ?? null,
    version: agent.version,
  };
}

/**
 * A row's runtime. The column is CHECK-constrained, so anything else is a row
 * written around the API; it reads as no opinion, loudly, rather than failing
 * every run that resolves the agent.
 */
function runtimeOf(agent: ChainRow): ImplementerRuntimeKind | null {
  const known = toImplementerRuntime(agent.runtime);
  if (agent.runtime === null || known) {
    return known;
  }
  logWarn('agent has an unknown runtime; ignoring it', {
    agentKey: agent.key,
    runtime: agent.runtime,
    version: agent.version,
  });
  return null;
}

/**
 * A row's reasoning level. The column is CHECK-constrained, so anything else is
 * a row written around the API; it reads as no opinion, loudly, as an unknown
 * runtime does.
 */
function reasoningOf(agent: ChainRow): ReasoningLevel | null {
  const known = toReasoningLevel(agent.reasoning);
  if (agent.reasoning == null || known) {
    return known;
  }
  logWarn('agent has an unknown reasoning level; ignoring it', {
    agentKey: agent.key,
    reasoning: agent.reasoning,
    version: agent.version,
  });
  return null;
}

/**
 * Resolve an Agent by key into its effective configuration. The `Agent` entity
 * is the sole source of truth (P1.5) — model from `modelSpec`/`inheritsModelFrom`,
 * skills from `skillRefs`, tools from `toolKeys`. Throws `ConfigMissingError`
 * when the agent (or its model) is absent.
 */
export async function resolveAgent(key: string, ctx?: ResolveCtx): Promise<ResolvedAgent> {
  // The whole version-pin map is part of the cache key, not just this key's
  // pin: an `inheritsModelFrom` chain resolves the PARENT under the same ctx,
  // so two canary arms pinning different parent versions would otherwise share
  // one entry for the child within the TTL.
  const pins = stablePins(ctx?.agentVersions);
  // Rows named by id belong in it too, for the same reason: the parent of a chain resolves
  // under the same ctx.
  const rowIds = ctx?.agentRowIds ? JSON.stringify(sortedEntries(ctx.agentRowIds)) : '';
  const cacheKey = `agent:${key}:${ctx?.workflowTemplateId ?? ''}:${ctx?.channelId ?? ''}:${ctx?.teamId ?? ''}:${ctx?.orgId ?? ''}:${pins}:${rowIds}:${skillPinsDigest(ctx?.skillRevisions)}`;
  // A lookup that fell through to a broader scope than it asked for (a team run
  // with no team override) is the common case, so it stays cached — but under
  // the shorter fall-through TTL, so a row inserted at the requested scope is
  // seen within seconds rather than after the full TTL (same rule as
  // resolveProviderCredential).
  const resolved = await withCache(
    cacheKey,
    // The entry embeds the decrypted credential, so it also lives no longer than
    // the credential's own fall-through bound: a TEAM agent row over a GLOBAL
    // credential must still notice a newly added TEAM credential quickly.
    (r) =>
      SCOPE_RANK[r.model.scope] > mostSpecificRequestedRank(ctx) || r.model.credentialFellThrough
        ? fallThroughCacheTtlMs()
        : configCacheTtlMs(),
    () => resolveAgentUncached(key, ctx)
  );
  // Outside the cache fill, so a run whose resolution was a cache hit records it too. Inside a
  // run this records the row the key resolved to the first time; it never throws. The parents its
  // model was inherited from are recorded too, so a follow-up reproduces the whole chain.
  await recordAgentResolution(key, {
    id: resolved.id,
    scope: resolved.scope,
    version: resolved.version,
  });
  for (const parent of resolved.modelChain ?? []) {
    await recordAgentResolution(parent.key, {
      id: parent.id,
      scope: parent.scope,
      version: parent.version,
    });
  }
  return resolved;
}

/** Cascade order, most specific first. */
const SCOPE_RANK: Record<ResolvedModelConfig['scope'], number> = {
  CHANNEL: 1,
  GLOBAL: 4,
  ORGANIZATION: 3,
  TEAM: 2,
  WORKFLOW_TEMPLATE: 0,
};

/** The rank of the most specific tier the ctx asked the cascade to consult. */
function mostSpecificRequestedRank(ctx: ResolveCtx | undefined): number {
  if (ctx?.workflowTemplateId) {
    return SCOPE_RANK.WORKFLOW_TEMPLATE;
  }
  if (ctx?.channelId) {
    return SCOPE_RANK.CHANNEL;
  }
  if (ctx?.teamId) {
    return SCOPE_RANK.TEAM;
  }
  if (ctx?.orgId) {
    return SCOPE_RANK.ORGANIZATION;
  }
  return SCOPE_RANK.GLOBAL;
}

/** Key-sorted JSON of the pin map, so insertion order cannot split the cache. */
function stablePins(pins: Record<string, number> | undefined): string {
  if (!pins) {
    return '';
  }
  return JSON.stringify(sortedEntries(pins));
}

function sortedEntries<V>(map: Record<string, V>): Array<[string, V]> {
  return Object.keys(map)
    .sort()
    .map((k) => [k, map[k] as V]);
}

/**
 * Skill pins belong in the cache key for the same reason agent pins do: the
 * resolved skills carry the pinned text. A run's map names every skill its
 * agents use, so it is digested rather than spelled out.
 */
function skillPinsDigest(pins: Record<string, number> | undefined): string {
  if (!pins) {
    return '';
  }
  return createHash('sha1').update(stablePins(pins)).digest('hex').slice(0, 16);
}

async function resolveAgentUncached(key: string, ctx?: ResolveCtx): Promise<ResolvedAgent> {
  const agent = await fetchActiveAgent(key, ctx);
  if (!agent) {
    throw new ConfigMissingError(
      `No active Agent found for key '${key}' at any scope. Create it at /agents.`
    );
  }

  const { credentialPinId, model, modelChain, runtime } = await resolveModelForAgent(agent, ctx);

  return {
    adversaryKey: agent.adversaryKey ?? null,
    adversaryRounds: agent.adversaryRounds ?? null,
    adversaryRunTests: agent.adversaryRunTests === true,
    adversaryTools: agent.adversaryTools === true,
    adversaryVerifierKey: agent.adversaryVerifierKey ?? null,
    adversaryVerify: agent.adversaryVerify === true,
    credentialPinId,
    harnessProfiles: agent.harnessProfiles,
    id: agent.id,
    isVerified: agent.isVerified,
    key,
    mcpConnectionId: agent.mcpConnectionId ?? null,
    model,
    modelChain,
    origin: agent.origin ?? null,
    runtime,
    scope: agent.scope,
    skills: await skillsFromAgent(agent, ctx),
    teamId: agent.teamId ?? null,
    toolKeys: parseToolKeys(agent.toolKeys),
    version: agent.version,
  };
}

/**
 * `resolved` with its model replaced by `spec`: the spec, and the credential that model is
 * called with, change; the reasoning level, the scope and the system prompt stay the agent's.
 * Used where the launcher chooses a model for one run — the worker and adversary models of an
 * agent run, the reviewer model of a review preset. Whether `spec` may be chosen at all
 * (`models.selectableAllowlist`) is decided at the call site; this helper does not check it.
 *
 * It runs AFTER {@link resolveAgent} and is deliberately outside its cache: the override is not
 * part of the cache key, and the returned value is a new object, so `resolved` (which may be the
 * cached entry) is never mutated and another caller resolving the same key never sees an
 * overridden model. The skills and tool keys are shared by reference and must not be mutated.
 *
 * The credential: the chain's pin (`credentialPinId`) when it is a credential of the override's
 * provider and reachable from `ctx`, otherwise the provider-name cascade. A pin for another
 * provider is the expected case for an override and falls through silently; a pin that is
 * missing or out of scope is warned about, as resolution does. No reachable credential throws
 * `ConfigMissingError`, as resolution does. An unchanged spec returns `resolved` itself, with no
 * credential lookup. Throws a plain `Error` on a malformed spec.
 */
export async function withModelOverride(
  resolved: ResolvedAgent,
  spec: string,
  ctx?: ResolveCtx
): Promise<ResolvedAgent> {
  if (spec === resolved.model.spec) {
    return resolved;
  }
  const parsed = ModelSpecSchema.safeParse(spec);
  if (!parsed.success) {
    throw new Error(
      `Invalid model override '${spec}' for agent '${resolved.key}': ${parsed.error.issues
        .map((issue) => issue.message)
        .join('; ')}`
    );
  }
  const { provider } = parseProviderModelSpec(spec);
  const cred = await overrideCredential(resolved, provider, ctx);
  return {
    ...resolved,
    model: {
      ...resolved.model,
      apiBase: cred.apiBase,
      apiKey: cred.apiKey,
      credentialFellThrough: cred.fellThrough,
      credentialScope: cred.scope,
      spec,
    },
  };
}

/** The credential for an overridden model; see {@link withModelOverride}. */
async function overrideCredential(
  resolved: ResolvedAgent,
  provider: string,
  ctx?: ResolveCtx
): Promise<{
  apiBase?: string;
  apiKey: string;
  fellThrough: boolean;
  scope: 'TEAM' | 'ORGANIZATION' | 'GLOBAL';
}> {
  const pinned = resolved.credentialPinId;
  if (pinned) {
    const result = await resolvePinnedCredential(pinned, provider, ctx);
    if (result.ok) {
      return {
        apiBase: result.apiBase,
        apiKey: result.apiKey,
        fellThrough: false,
        scope: result.scope,
      };
    }
    if (result.reason !== 'provider-mismatch') {
      logWarn('agent credential pin not usable; using the provider credential cascade', {
        agentKey: resolved.key,
        credentialId: pinned,
        provider,
        reason: result.reason,
        version: resolved.version,
      });
    }
  }
  return resolveProviderCredential(provider, ctx);
}
