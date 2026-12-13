import type { PrismaClient } from '@auto-swe/shared';
import { lockAgentLineage } from '@auto-swe/shared/lib/agentLineageLock';
import { type AdversaryPairingError, adversaryPairingError } from '@auto-swe/shared/lib/agentRun';
import { unpackFiles } from '@auto-swe/shared/lib/harnessProfile';
import {
  isAnthropicSpec,
  normalizeModelSpec,
  parseProviderModelSpec,
} from '@auto-swe/shared/lib/modelSpec';
import { isRepoTeam } from '@auto-swe/shared/lib/repoMembership';
import { runUnscoped } from '@auto-swe/shared/lib/tenantGuard';
import {
  type ImplementerRuntimeKind,
  type ReasoningLevel,
  runtimeModelError,
  toImplementerRuntime,
} from '@auto-swe/shared/types/api';
import { advisoryWarnings } from './advisoryWarnings.js';
import { BUILTIN_PROVIDERS } from './credentialService.js';
import { catalogWarnings, pairingFamilyWarnings } from './modelCatalogService.js';
import { pluginNamesOf } from './pluginSnapshot.js';
import { isUniqueConstraintError } from './prismaErrors.js';
import { scanSkillAdvisory } from './skillScan.js';

/**
 * Agent-library service (P1): create / version / list the first-class Agent
 * entity, with the same injection/exfiltration prompt scan + isVerified reset
 * as the skill library. Editing a base field cuts a NEW version row (prior
 * versions stay active so run-start pins keep resolving them); the active
 * Agent for a key+scope is the highest version. RBAC + audit-log writes stay
 * with the routes; this layer is scope-key parameterized.
 */

export type AgentRow = NonNullable<Awaited<ReturnType<PrismaClient['agent']['findFirst']>>>;

export type AgentScope = 'GLOBAL' | 'ORGANIZATION' | 'TEAM' | 'CHANNEL' | 'WORKFLOW_TEMPLATE';

/** Identifies one Agent lineage: a key at a scope. Versions live underneath. */
export interface AgentScopeKey {
  key: string;
  scope: AgentScope;
  teamId?: string | null;
  orgId?: string | null;
  channelId?: string | null;
  workflowTemplateId?: string | null;
}

export interface SkillRefInput {
  skillId: string;
  sortOrder: number;
}

export interface AgentBaseInput {
  name?: string;
  description?: string | null;
  modelSpec?: string | null;
  systemPrompt?: string | null;
  inheritsModelFrom?: string | null;
  /** null = no tool override (use AgentToolConfig); [] = explicitly no tools. */
  toolKeys?: string[] | null;
  credentialId?: string | null;
  /** P2/WS3: the `mcp` Connection whose tools bind when toolKeys includes 'mcp'. */
  mcpConnectionId?: string | null;
  /** Ordered list of skills to attach. undefined = keep current; null/[] = clear. */
  skillRefs?: SkillRefInput[] | null;
  /**
   * The loop that drives this agent where it works in a workspace. null = no
   * opinion (the run-wide `workspace.implementerRuntime` for the implementer
   * family, `workspace.agentRunRuntime` for agent runs). Platform-ADMIN only: the routes enforce it.
   */
  runtime?: ImplementerRuntimeKind | null;
  /**
   * The approved harness profiles (plugins, by name, in binding order) this version runs with
   * on the `claude-code` runtime. undefined = keep, [] = none. Set on the version itself:
   * never inherited along `inheritsModelFrom`. Platform-ADMIN only: the routes enforce it.
   */
  harnessProfiles?: string[];
  /**
   * How hard the model reasons before it answers. null = no opinion: the
   * provider's default, or the parent's level for a persona that inherits its
   * model.
   */
  reasoning?: ReasoningLevel | null;
  /**
   * The key of the agent that critiques this version's output. null = none. Set on the version
   * itself: never inherited along `inheritsModelFrom`. Platform-ADMIN only: the routes enforce it.
   */
  adversaryKey?: string | null;
  /** How many critique rounds the adversary gets; null = the default. Needs `adversaryKey`. */
  adversaryRounds?: number | null;
  /**
   * The pairing's opt-in grounding: run the tests on a review copy before each review, give the
   * adversary read-only tools over it, confirm its CRITICAL/HIGH findings. Each needs
   * `adversaryKey`; platform-ADMIN only, like the pairing.
   */
  adversaryRunTests?: boolean;
  adversaryTools?: boolean;
  adversaryVerify?: boolean;
  /**
   * The agent the verifier pass runs instead of the adversary, on its own model. null = the
   * adversary verifies. Needs `adversaryKey` and `adversaryVerify`; platform-ADMIN only.
   */
  adversaryVerifierKey?: string | null;
  /**
   * Activation belongs to the lineage, not to a version: it is preserved, not set, unless the
   * caller asks for it back. `true` reactivates a deactivated lineage deliberately — what a restore
   * refuses to do as a side effect. There is no `false`: deactivating is `deactivateAgentLineage`,
   * which does the whole lineage rather than one version of it.
   */
  isActive?: boolean;
}

export { runtimeModelError };

export type AdversarySaveError = AdversaryPairingError;

/**
 * Why a version may not be saved with this adversary pairing, or `null`. Rounds need a key; the key
 * must be well formed, launchable, and name an active agent a run of this version could resolve
 * (a GLOBAL one, or one at the version's own scope). `keyChanged` limits the existence check to a
 * write that sets the key: a pairing a version already carries is not re-litigated when someone
 * edits another field. Bundle install applies the same function to each agent it writes.
 */
export async function adversarySaveError(
  prisma: AgentReader,
  merged: {
    adversaryKey?: string | null;
    adversaryRounds?: number | null;
    adversaryRunTests?: boolean;
    adversaryTools?: boolean;
    adversaryVerify?: boolean;
    adversaryVerifierKey?: string | null;
  },
  scopeKey: AgentScopeKey,
  keyChanged: boolean,
  verifierChanged = false
): Promise<AdversarySaveError | null> {
  const local = adversaryPairingError(merged, keyChanged, verifierChanged);
  if (local) {
    return local;
  }
  const scoped = scopeWhere(scopeKey);
  const reachable = async (key: string) =>
    prisma.agent.findFirst({
      select: { id: true },
      where: {
        isActive: true,
        key,
        OR: [{ scope: 'GLOBAL' }, { ...scoped, key }],
      },
    });
  const key = merged.adversaryKey ?? null;
  if (key !== null && keyChanged && !(await reachable(key))) {
    return {
      code: 'ADVERSARY_NOT_FOUND',
      message: `No active agent '${key}' is reachable from this agent's scope.`,
    };
  }
  const verifierKey = merged.adversaryVerifierKey ?? null;
  if (verifierKey !== null && verifierChanged && !(await reachable(verifierKey))) {
    return {
      code: 'ADVERSARY_NOT_FOUND',
      message: `No active agent '${verifierKey}' is reachable from this agent's scope, so it cannot be the verifier.`,
    };
  }
  return null;
}

/** The runtime and model a version would end up with after merging `base` over `current`. */
export function mergedRuntimeAndModel(
  current: {
    inheritsModelFrom?: string | null;
    modelSpec: string | null;
    runtime: string | null;
  } | null,
  base: Pick<AgentBaseInput, 'inheritsModelFrom' | 'modelSpec' | 'runtime'>
): { inheritsModelFrom: string | null; modelSpec: string | null; runtime: string | null } {
  return {
    inheritsModelFrom:
      base.inheritsModelFrom === undefined
        ? (current?.inheritsModelFrom ?? null)
        : base.inheritsModelFrom,
    modelSpec: base.modelSpec === undefined ? (current?.modelSpec ?? null) : base.modelSpec,
    runtime: base.runtime === undefined ? (current?.runtime ?? null) : base.runtime,
  };
}

/**
 * Why a version may not be saved without a model, or null. `resolveAgent` binds
 * the model of the most specific row it finds, and a row that names neither a
 * `modelSpec` nor an `inheritsModelFrom` parent throws `ConfigMissingError` for
 * every run that resolves it — at any scope, since an override replaces the
 * platform-wide row rather than filling in its gaps. Checked on create, and on
 * an edit that changes either field, so an older row that already lacks both
 * can still have its other fields edited.
 */
export function modelRequiredError(
  merged: { inheritsModelFrom: string | null; modelSpec: string | null },
  changesModel: boolean
): string | null {
  if (!changesModel || merged.modelSpec?.trim() || merged.inheritsModelFrom?.trim()) {
    return null;
  }
  return 'An agent needs a model: set a model spec, or an agent to inherit the model from.';
}

/** Whether a write names either model field. */
export function writesModel(
  base: Pick<AgentBaseInput, 'inheritsModelFrom' | 'modelSpec'>
): boolean {
  return base.modelSpec !== undefined || base.inheritsModelFrom !== undefined;
}

type AgentReader = Pick<PrismaClient, 'agent'>;

/**
 * The model an agent that names none resolves to platform-wide: the active
 * GLOBAL rows along `inheritsModelFrom`, from `from`. `null` when the chain is
 * broken or loops — a run fails on that where it resolves the agent.
 */
export async function inheritedModelSpec(
  prisma: AgentReader,
  from: string | null
): Promise<string | null> {
  const seen = new Set<string>();
  let key = from;
  while (key && !seen.has(key)) {
    seen.add(key);
    const row = await prisma.agent.findFirst({
      orderBy: { version: 'desc' },
      select: { inheritsModelFrom: true, modelSpec: true },
      where: { isActive: true, key, scope: 'GLOBAL' },
    });
    if (!row) {
      return null;
    }
    if (row.modelSpec) {
      return row.modelSpec;
    }
    key = row.inheritsModelFrom;
  }
  return null;
}

/**
 * Why a version may not be saved with its runtime, or `null`: the harness
 * drives only an Anthropic model, so its own model must be one — and when it
 * names none, the model it inherits along the platform-wide chain. A scoped
 * override of the parent, which only a run's scope selects, is checked when a
 * run resolves it (`HARNESS_UNSUPPORTED_MODEL`).
 */
export async function runtimeSaveError(
  prisma: AgentReader,
  version: { inheritsModelFrom: string | null; modelSpec: string | null; runtime: string | null }
): Promise<string | null> {
  const own = runtimeModelError(version.runtime, version.modelSpec);
  if (own || version.runtime !== 'claude-code' || version.modelSpec || !version.inheritsModelFrom) {
    return own;
  }
  const inherited = await inheritedModelSpec(prisma, version.inheritsModelFrom);
  if (!inherited || isAnthropicSpec(inherited)) {
    return null;
  }
  return `The claude-code runtime needs an Anthropic model, but this agent inherits '${inherited}' from '${version.inheritsModelFrom}'. Give it an anthropic/<model> of its own, or set the runtime to mastra.`;
}

/**
 * The runtime a new scoped override starts with when its writer names none:
 * the platform-wide row's, so an override of an agent an ADMIN put on the
 * harness stays on it — a team admin, who cannot set a runtime, would
 * otherwise move it back to the default without meaning to. An override whose
 * own model the harness cannot drive starts with none instead.
 */
export async function defaultOverrideRuntime(
  prisma: AgentReader,
  key: Pick<AgentScopeKey, 'key' | 'scope'>,
  version: { inheritsModelFrom: string | null; modelSpec: string | null }
): Promise<ImplementerRuntimeKind | null> {
  if (key.scope === 'GLOBAL') {
    return null;
  }
  const global = await prisma.agent.findFirst({
    orderBy: { version: 'desc' },
    select: { runtime: true },
    where: { isActive: true, key: key.key, scope: 'GLOBAL' },
  });
  const runtime = toImplementerRuntime(global?.runtime);
  if (!runtime || (await runtimeSaveError(prisma, { ...version, runtime }))) {
    return null;
  }
  return runtime;
}

/**
 * The runtime a version effectively runs on: its own, else the first one found
 * along the platform-wide `inheritsModelFrom` chain (as `resolveAgent` reads it).
 */
async function effectiveRuntime(
  prisma: AgentReader,
  version: { inheritsModelFrom: string | null; runtime: string | null }
): Promise<string | null> {
  if (version.runtime) {
    return version.runtime;
  }
  const seen = new Set<string>();
  let key = version.inheritsModelFrom;
  while (key && !seen.has(key)) {
    seen.add(key);
    const row = await prisma.agent.findFirst({
      orderBy: { version: 'desc' },
      select: { inheritsModelFrom: true, runtime: true },
      where: { isActive: true, key, scope: 'GLOBAL' },
    });
    if (!row) {
      return null;
    }
    if (row.runtime) {
      return row.runtime;
    }
    key = row.inheritsModelFrom;
  }
  return null;
}

export interface ProfileSaveError {
  code:
    | 'PROFILE_RUNTIME_MISMATCH'
    | 'PROFILE_NOT_FOUND'
    | 'PROFILE_DISABLED'
    | 'PROFILE_DUPLICATE'
    | 'PROFILE_NAME_COLLISION'
    | 'PROFILE_NOT_ENABLED';
  message: string;
}

/** Where a version is being saved, for the team enablement rule. */
export interface ProfileSaveContext {
  scope?: AgentScope;
  teamId?: string | null;
  /** The list the lineage carries now; names already on it are not re-checked for enablement. */
  current?: readonly string[];
}

/**
 * Why a version may not be saved with these harness profiles, or `null`. Profiles are only applied
 * by the `claude-code` runtime, so the version's effective runtime must be that one; a name may be
 * listed once; and when the list is being set or changed (`changed`) every profile must exist and be
 * OK, no two may hold a plugin of the same name, and a TEAM override may add only profiles the team
 * has enabled (a name it already carries, or one it removes, is never re-checked: removal is free
 * and a revoked enablement is signalled by the run failing closed). A profile a version already
 * carries is not re-litigated for its status when someone edits another field: a disabled profile
 * fails the run closed, which is the signal, and must not lock the rest of the agent.
 */
export async function profileSaveError(
  prisma: AgentReader &
    Pick<PrismaClient, 'harnessProfile'> &
    Partial<Pick<PrismaClient, 'harnessProfileVersion' | 'pluginEnablement'>>,
  version: {
    harnessProfiles: string[];
    inheritsModelFrom: string | null;
    runtime: string | null;
  },
  changed: boolean,
  ctx: ProfileSaveContext = {}
): Promise<ProfileSaveError | null> {
  const names = version.harnessProfiles;
  if (names.length === 0) {
    return null;
  }
  const duplicate = names.find((n, i) => names.indexOf(n) !== i);
  if (duplicate !== undefined) {
    return {
      code: 'PROFILE_DUPLICATE',
      message: `Harness profile '${duplicate}' is listed more than once.`,
    };
  }
  const runtime = await effectiveRuntime(prisma, version);
  if (runtime !== 'claude-code') {
    return {
      code: 'PROFILE_RUNTIME_MISMATCH',
      message: `A harness profile applies only on the claude-code runtime, but this agent's runtime is '${runtime ?? 'the default'}'. Set the runtime to claude-code, or clear the profile.`,
    };
  }
  if (!changed) {
    return null;
  }
  const found: { id: string; latestVersion: number; name: string }[] = [];
  for (const name of names) {
    const profile = await prisma.harnessProfile.findUnique({
      select: { id: true, latestVersion: true, status: true },
      where: { name },
    });
    if (!profile) {
      return { code: 'PROFILE_NOT_FOUND', message: `No harness profile named '${name}'.` };
    }
    if (profile.status !== 'OK') {
      return { code: 'PROFILE_DISABLED', message: `Harness profile '${name}' is disabled.` };
    }
    found.push({ id: profile.id, latestVersion: profile.latestVersion, name });
  }
  const collision = await profileNameCollision(prisma, found);
  if (collision) {
    return collision;
  }
  // Enablement is a TEAM-only rule: it is how a team admin is allowed to bind a plugin. The other
  // scopes (platform-wide, organization, channel, workflow template) are written by a platform
  // ADMIN, who has already approved the plugin, so they need none.
  if (ctx.scope === 'TEAM' && ctx.teamId && prisma.pluginEnablement) {
    const carried = new Set(ctx.current ?? []);
    const added = found.filter((f) => !carried.has(f.name));
    if (added.length > 0) {
      const enabled = await prisma.pluginEnablement.findMany({
        select: { profileId: true },
        where: { profileId: { in: added.map((a) => a.id) }, teamId: ctx.teamId },
      });
      const have = new Set(enabled.map((e) => e.profileId));
      const missing = added.filter((a) => !have.has(a.id)).map((a) => a.name);
      if (missing.length > 0) {
        return {
          code: 'PROFILE_NOT_ENABLED',
          message: `Not enabled for this team: ${missing.map((m) => `'${m}'`).join(', ')}. A team admin enables a plugin before an agent can use it.`,
        };
      }
    }
  }
  return null;
}

/**
 * Two profiles that each hold a plugin of the same name cannot be bound together: the harness
 * knows plugins by name. Computed from each profile's latest snapshot, read afresh every time.
 */
async function profileNameCollision(
  prisma: Partial<Pick<PrismaClient, 'harnessProfileVersion'>>,
  profiles: { id: string; latestVersion: number; name: string }[]
): Promise<ProfileSaveError | null> {
  if (profiles.length < 2 || !prisma.harnessProfileVersion) {
    return null;
  }
  const rows = await prisma.harnessProfileVersion.findMany({
    select: { files: true, manifest: true, profileId: true },
    where: { OR: profiles.map((p) => ({ profileId: p.id, version: p.latestVersion })) },
  });
  const owner = new Map<string, string>();
  for (const p of profiles) {
    const row = rows.find((r) => r.profileId === p.id);
    if (!row) {
      continue;
    }
    let names: string[];
    try {
      names = pluginNamesOf(unpackFiles(row.files), row.manifest as { plugins?: string[] });
    } catch {
      // An unreadable snapshot fails the run closed where it is applied.
      continue;
    }
    for (const plugin of new Set(names)) {
      const other = owner.get(plugin);
      if (other !== undefined && other !== p.name) {
        return {
          code: 'PROFILE_NAME_COLLISION',
          message: `Harness profiles '${other}' and '${p.name}' both hold a plugin named '${plugin}'; bind only one of them.`,
        };
      }
      owner.set(plugin, p.name);
    }
  }
  return null;
}

/**
 * The profiles a new scoped override starts with when its writer names none: the platform-wide
 * row's, like the runtime — only while the override still resolves to the harness, since a profile
 * is meaningless elsewhere.
 */
export async function defaultOverrideProfile(
  prisma: AgentReader,
  key: Pick<AgentScopeKey, 'key' | 'scope'>,
  runtime: string | null
): Promise<string[]> {
  if (key.scope === 'GLOBAL' || runtime !== 'claude-code') {
    return [];
  }
  const global = await prisma.agent.findFirst({
    orderBy: { version: 'desc' },
    select: { harnessProfiles: true },
    where: { isActive: true, key: key.key, scope: 'GLOBAL' },
  });
  return global?.harnessProfiles ?? [];
}

/**
 * {@link defaultOverrideProfile} for a new TEAM override: the platform-wide row's profiles the
 * team has not enabled are left out of the starting value (the worker would fail the override's
 * runs closed on them), and `notes` says so for the response.
 */
export async function startingOverrideProfiles(
  prisma: AgentReader & Pick<PrismaClient, 'pluginEnablement' | 'harnessProfile'>,
  key: Pick<AgentScopeKey, 'key' | 'scope'> & { teamId?: string | null },
  runtime: string | null
): Promise<{ carried: string[]; harnessProfiles: string[]; notes: string[] }> {
  const inherited = await defaultOverrideProfile(prisma, key, runtime);
  if (key.scope !== 'TEAM' || !key.teamId || inherited.length === 0) {
    return { carried: inherited, harnessProfiles: inherited, notes: [] };
  }
  const enabled = await prisma.pluginEnablement.findMany({
    select: { profile: { select: { name: true } } },
    where: { profile: { name: { in: inherited } }, teamId: key.teamId },
  });
  const have = new Set(enabled.map((e) => e.profile.name));
  const dropped = inherited.filter((n) => !have.has(n));
  const carried = inherited.filter((n) => have.has(n));
  return {
    carried,
    harnessProfiles: carried,
    notes:
      dropped.length > 0
        ? [
            `Not carried over from the platform-wide agent because the team has not enabled them: ${dropped.map((d) => `'${d}'`).join(', ')}.`,
          ]
        : [],
  };
}

/**
 * Advisory notes for saving `key` with `modelSpec`: the active agents, at any
 * scope, that run on the harness and would inherit that model through it
 * (directly, or through agents that name no model of their own). A model the
 * harness cannot drive breaks them where a run resolves them; nothing is
 * refused here, because the agent being saved is valid on its own.
 */
export async function inheritingHarnessWarnings(
  prisma: AgentReader,
  key: string,
  modelSpec: string | null,
  /**
   * Whose agents the caller may see named: a team admin's save lists only the
   * platform-wide agents and their own team's. Omitted for a platform ADMIN.
   */
  visibleToTeam?: string
): Promise<string[]> {
  if (!modelSpec || isAnthropicSpec(modelSpec)) {
    return [];
  }
  const warnings: string[] = [];
  const seen = new Set<string>([key]);
  let frontier = [key];
  while (frontier.length > 0) {
    const heirs = await runUnscoped(
      'heirs at every scope inherit the model; a team admin sees only GLOBAL rows and their own team’s',
      ['Agent'],
      () =>
        prisma.agent.findMany({
          select: { key: true, runtime: true, scope: true },
          where: {
            inheritsModelFrom: { in: frontier },
            isActive: true,
            modelSpec: null,
            ...(visibleToTeam
              ? {
                  OR: [
                    { scope: 'GLOBAL' as const },
                    { scope: 'TEAM' as const, teamId: visibleToTeam },
                  ],
                }
              : {}),
          },
        })
    );
    frontier = [];
    for (const heir of heirs) {
      if (heir.runtime === 'claude-code') {
        warnings.push(
          `agent '${heir.key}' (${heir.scope}) runs on claude-code and would inherit '${modelSpec}' from '${key}', which the harness cannot drive.`
        );
      }
      if (!seen.has(heir.key)) {
        seen.add(heir.key);
        frontier.push(heir.key);
      }
    }
  }
  return warnings;
}

function scopeWhere(key: AgentScopeKey) {
  return {
    channelId: key.scope === 'CHANNEL' ? (key.channelId ?? null) : null,
    key: key.key,
    orgId: key.scope === 'ORGANIZATION' ? (key.orgId ?? null) : null,
    scope: key.scope,
    teamId: key.scope === 'TEAM' ? (key.teamId ?? null) : null,
    workflowTemplateId: key.scope === 'WORKFLOW_TEMPLATE' ? (key.workflowTemplateId ?? null) : null,
  };
}

/** Highest existing version for a key+scope (0 when the lineage is new). */
async function maxVersion(prisma: PrismaClient, key: AgentScopeKey): Promise<number> {
  const top = await prisma.agent.findFirst({
    orderBy: { version: 'desc' },
    select: { version: true },
    where: scopeWhere(key),
  });
  return top?.version ?? 0;
}

/** Validate that referenced scope rows (team / template) exist. */
export async function validateAgentScopeRefs(
  prisma: PrismaClient,
  args: {
    teamId?: string | null;
    orgId?: string | null;
    channelId?: string | null;
    workflowTemplateId?: string | null;
  }
): Promise<string | null> {
  if (args.channelId) {
    const channel = await prisma.slackChannel.findUnique({
      select: { id: true },
      where: { id: args.channelId },
    });
    if (!channel) {
      return 'Slack channel not found';
    }
  }
  if (args.teamId) {
    const team = await prisma.team.findUnique({ select: { id: true }, where: { id: args.teamId } });
    if (!team) {
      return 'Team not found';
    }
  }
  if (args.orgId) {
    const org = await prisma.organization.findUnique({
      select: { id: true },
      where: { id: args.orgId },
    });
    if (!org) {
      return 'Organization not found';
    }
  }
  if (args.workflowTemplateId) {
    const tpl = await prisma.workflowTemplate.findUnique({
      select: { id: true },
      where: { id: args.workflowTemplateId },
    });
    if (!tpl) {
      return 'Workflow template not found';
    }
  }
  return null;
}

/**
 * Validate an Agent's `mcpConnectionId` reference: it must point at an active
 * `mcp`-type Connection. A TEAM-scoped agent may reference only a connection its
 * team owns (`isRepoTeam`; MCP connections cannot be shared, so ownership is the
 * only way in); other scopes are admin-owned and may save any — the worker decides
 * per run whether the run's team owns it (`agentMayUseConnection`). Returns an error message or null.
 */
export async function validateMcpConnectionRef(
  prisma: PrismaClient,
  mcpConnectionId: string | null | undefined,
  scopeKey: { scope: AgentScope; teamId?: string | null }
): Promise<string | null> {
  if (!mcpConnectionId) {
    return null;
  }
  const conn = await prisma.connection.findUnique({
    select: {
      id: true,
      isActive: true,
      shares: { select: { teamId: true } },
      teamId: true,
      type: true,
    },
    where: { id: mcpConnectionId },
  });
  if (!conn?.isActive) {
    return 'MCP connection not found or inactive';
  }
  if (conn.type !== 'mcp') {
    return 'Referenced connection is not an mcp connection';
  }
  if (scopeKey.scope === 'TEAM' && scopeKey.teamId && !isRepoTeam(conn, scopeKey.teamId)) {
    return "MCP connection is not owned by this agent's team";
  }
  return null;
}
/**
 * Validate an Agent's `credentialId` pin: the credential must exist, belong to
 * the provider the agent's model spec routes to (when the agent carries its own
 * spec — an inheriting persona's provider is only known at run time), and be
 * one the agent's scope may spend. TEAM agents may pin GLOBAL credentials, their
 * own team's, or their team's organization's; ORGANIZATION agents GLOBAL or
 * their own org's. GLOBAL / CHANNEL / WORKFLOW_TEMPLATE agents are admin-owned
 * and may pin any — the worker still uses a pin only where the run's own team
 * or org can reach it. Returns an error message or null.
 */
export async function validateCredentialRef(
  prisma: PrismaClient,
  credentialId: string | null | undefined,
  modelSpec: string | null | undefined,
  scopeKey: { scope: AgentScope; teamId?: string | null; orgId?: string | null }
): Promise<string | null> {
  if (!credentialId) {
    return null;
  }
  const cred = await prisma.providerCredential.findUnique({
    select: { orgId: true, provider: true, scope: true, teamId: true },
    where: { id: credentialId },
  });
  if (!cred) {
    return 'Credential not found';
  }
  const provider = modelSpec ? providerOfSpec(modelSpec) : null;
  if (provider && cred.provider.toLowerCase() !== provider) {
    return `Credential is for provider '${cred.provider}', but the model spec routes to '${provider}'`;
  }
  if (cred.scope === 'GLOBAL') {
    return null;
  }
  if (scopeKey.scope === 'TEAM') {
    if (cred.scope === 'TEAM') {
      return cred.teamId === scopeKey.teamId ? null : 'Credential belongs to a different team';
    }
    const team = scopeKey.teamId
      ? await prisma.team.findUnique({ select: { orgId: true }, where: { id: scopeKey.teamId } })
      : null;
    return team?.orgId && team.orgId === cred.orgId
      ? null
      : 'Credential belongs to an organization this team is not in';
  }
  if (scopeKey.scope === 'ORGANIZATION') {
    return cred.scope === 'ORGANIZATION' && cred.orgId === scopeKey.orgId
      ? null
      : 'Credential belongs to a different organization or team';
  }
  return null;
}

/** The provider a spec routes to, as the worker parses it; null for a malformed spec. */
function providerOfSpec(spec: string): string | null {
  try {
    return parseProviderModelSpec(spec).provider;
  } catch {
    return null;
  }
}

export async function listAgents(
  prisma: PrismaClient,
  filter: {
    scope?: AgentScope;
    teamId?: string;
    orgId?: string;
    channelId?: string;
    workflowTemplateId?: string;
    latestOnly?: boolean;
  }
): Promise<AgentRow[]> {
  const rows = await prisma.agent.findMany({
    include: { skillRefs: { include: { skill: { select: { id: true, name: true } } } } },
    orderBy: [{ key: 'asc' }, { version: 'desc' }],
    where: {
      ...(filter.scope && { scope: filter.scope }),
      ...(filter.teamId && { teamId: filter.teamId }),
      ...(filter.orgId && { orgId: filter.orgId }),
      ...(filter.channelId && { channelId: filter.channelId }),
      ...(filter.workflowTemplateId && { workflowTemplateId: filter.workflowTemplateId }),
    },
  });
  if (filter.latestOnly === false) {
    return rows;
  }
  // Keep the first (highest-version) row per key+scope lineage.
  const seen = new Set<string>();
  const latest: AgentRow[] = [];
  for (const r of rows) {
    const lineage = `${r.key}:${r.scope}:${r.teamId ?? ''}:${r.orgId ?? ''}:${r.channelId ?? ''}:${r.workflowTemplateId ?? ''}`;
    if (!seen.has(lineage)) {
      seen.add(lineage);
      latest.push(r);
    }
  }
  return latest;
}

/**
 * Catalog warnings for the model an agent version runs. An agent that inherits
 * its model from a parent names none, so it has nothing to warn about.
 */
async function agentCatalogWarnings(
  prisma: PrismaClient,
  agent: { modelSpec: string | null }
): Promise<string[]> {
  return agent.modelSpec ? catalogWarnings(prisma, agent.modelSpec, 'CHAT') : [];
}

/**
 * The model a version runs: its own, else the one it inherits along the platform-wide chain.
 * `null` when it has none or the chain is broken.
 */
async function effectiveModelSpec(
  prisma: AgentReader,
  version: { inheritsModelFrom: string | null; modelSpec: string | null }
): Promise<string | null> {
  return version.modelSpec ?? (await inheritedModelSpec(prisma, version.inheritsModelFrom));
}

/**
 * Advisory: the paired adversary, or the verifier the version names, runs on the same model family
 * as the agent. Each is the latest active agent of its key at the version's own scope, then a
 * team's organization, then GLOBAL (the order a run resolves it in); each side's model follows
 * `inheritsModelFrom`. Empty with no pairing.
 */
export async function adversaryFamilyWarnings(
  prisma: PrismaClient,
  agent: AgentRow
): Promise<string[]> {
  if (!agent.adversaryKey) {
    return [];
  }
  const select = { inheritsModelFrom: true, modelSpec: true } as const;
  let orgId: string | null | undefined;
  const paired = async (pairedKey: string) => {
    // The order a run resolves it in: the version's own scope, a team's organization, then GLOBAL.
    const candidates: AgentScopeKey[] = [];
    if (agent.scope !== 'GLOBAL') {
      candidates.push({ ...agent, key: pairedKey });
    }
    if (agent.scope === 'TEAM' && agent.teamId) {
      if (orgId === undefined) {
        const team = await prisma.team.findUnique({
          select: { orgId: true },
          where: { id: agent.teamId },
        });
        orgId = team?.orgId ?? null;
      }
      if (orgId) {
        candidates.push({ key: pairedKey, orgId, scope: 'ORGANIZATION' });
      }
    }
    candidates.push({ key: pairedKey, scope: 'GLOBAL' });
    for (const candidate of candidates) {
      const row = await prisma.agent.findFirst({
        orderBy: { version: 'desc' },
        select,
        where: { ...scopeWhere(candidate), isActive: true },
      });
      if (row) {
        return row;
      }
    }
    return null;
  };
  const adversary = await paired(agent.adversaryKey);
  const verifier =
    agent.adversaryVerify && agent.adversaryVerifierKey
      ? await paired(agent.adversaryVerifierKey)
      : null;
  if (!adversary && !verifier) {
    return [];
  }
  const workerSpec = await effectiveModelSpec(prisma, agent);
  return [
    ...(adversary
      ? await pairingFamilyWarnings(prisma, workerSpec, await effectiveModelSpec(prisma, adversary))
      : []),
    ...(verifier
      ? await pairingFamilyWarnings(
          prisma,
          workerSpec,
          await effectiveModelSpec(prisma, verifier),
          'verifier'
        )
      : []),
  ];
}

/**
 * Advisory warnings for an agent version whose own model no run could call: no
 * credential for its provider is reachable from the agent's scope, or the only
 * ones there lack the apiBase a non-built-in provider needs. Without them the
 * save succeeds and every run fails at its first model call, after retries.
 * Never blocks the save — the credential may be added next. A pinned agent is
 * covered by the pin check; an inheriting one names no provider of its own.
 *
 * Reachable is what the worker's cascade could reach: GLOBAL, plus the team's
 * own and its organization's for a TEAM agent, plus the org's own for an
 * ORGANIZATION agent. CHANNEL and WORKFLOW_TEMPLATE agents run for whichever
 * team owns the run, so any credential for the provider counts.
 */
export async function agentCredentialWarnings(
  prisma: PrismaClient,
  agent: {
    credentialId: string | null;
    modelSpec: string | null;
    orgId: string | null;
    scope: string;
    teamId: string | null;
  }
): Promise<string[]> {
  if (!agent.modelSpec || agent.credentialId) {
    return [];
  }
  let provider: string;
  try {
    provider = parseProviderModelSpec(agent.modelSpec).provider;
  } catch {
    return [];
  }
  const reachable: Array<Record<string, unknown>> = [{ scope: 'GLOBAL' }];
  if (agent.scope === 'TEAM' && agent.teamId) {
    reachable.push({ scope: 'TEAM', teamId: agent.teamId });
    const team = await prisma.team.findUnique({
      select: { orgId: true },
      where: { id: agent.teamId },
    });
    if (team?.orgId) {
      reachable.push({ orgId: team.orgId, scope: 'ORGANIZATION' });
    }
  } else if (agent.scope === 'ORGANIZATION' && agent.orgId) {
    reachable.push({ orgId: agent.orgId, scope: 'ORGANIZATION' });
  }
  const anyScope = agent.scope === 'CHANNEL' || agent.scope === 'WORKFLOW_TEMPLATE';
  const creds = await runUnscoped(
    'checks which credentials an agent version could be run with, across the scopes it may reach',
    ['ProviderCredential'],
    () =>
      prisma.providerCredential.findMany({
        select: { apiBase: true },
        where: { provider, ...(anyScope ? {} : { OR: reachable }) },
      })
  );
  if (creds.length === 0) {
    return [
      agent.scope === 'GLOBAL'
        ? `No GLOBAL credential exists for provider '${provider}', so '${agent.modelSpec}' runs only for teams or organizations with their own. Add one at /models.`
        : `No credential for provider '${provider}' is reachable from this agent's scope, so runs of '${agent.modelSpec}' will fail until one is added at /models.`,
    ];
  }
  if (!BUILTIN_PROVIDERS.includes(provider) && creds.every((c) => !c.apiBase)) {
    return [
      `Provider '${provider}' is not built in, so its credential needs an apiBase (the OpenAI-compatible endpoint), and none reachable here has one.`,
    ];
  }
  return [];
}

/**
 * Create the first version of a new Agent lineage. Scans the system prompt
 * (custom content) and starts unverified. Throws if the lineage already exists
 * (the caller should 409) — overriding an existing lineage is {@link updateAgent}.
 */
export async function createAgent(
  prisma: PrismaClient,
  key: AgentScopeKey,
  base: AgentBaseInput & { name: string },
  actorId: string
): Promise<{
  agent: AgentRow;
  catalogWarnings: string[];
  credentialWarnings: string[];
  pairingWarnings: string[];
  scanWarnings: string[];
}> {
  if ((await maxVersion(prisma, key)) > 0) {
    throw new AgentLineageExistsError(key.key, key.scope);
  }
  const scanWarnings = base.systemPrompt ? await scanSkillAdvisory(null, base.systemPrompt) : [];
  // Create the row and its skill refs atomically so a failure mid-way cannot
  // leave a partial agent behind. A concurrent create of the same lineage loses
  // on the (key, scope, version) unique index and reads as the lineage existing.
  const agent = await onUniqueViolation(
    prisma.$transaction(async (tx) => {
      const agentBase = await tx.agent.create({
        data: {
          adversaryKey: base.adversaryKey ?? null,
          adversaryRounds: base.adversaryRounds ?? null,
          adversaryRunTests: base.adversaryRunTests ?? false,
          adversaryTools: base.adversaryTools ?? false,
          adversaryVerifierKey: base.adversaryVerifierKey ?? null,
          adversaryVerify: base.adversaryVerify ?? false,
          channelId: scopeWhere(key).channelId,
          createdById: actorId,
          credentialId: base.credentialId ?? null,
          description: base.description ?? null,
          harnessProfiles: base.harnessProfiles ?? [],
          inheritsModelFrom: base.inheritsModelFrom ?? null,
          isActive: true,
          isBuiltIn: false,
          isVerified: false,
          key: key.key,
          mcpConnectionId: base.mcpConnectionId ?? null,
          modelSpec: base.modelSpec ?? null,
          name: base.name,
          orgId: scopeWhere(key).orgId,
          origin: null,
          reasoning: base.reasoning ?? null,
          runtime: base.runtime ?? null,
          scope: key.scope,
          systemPrompt: base.systemPrompt ?? null,
          teamId: scopeWhere(key).teamId,
          toolKeys: base.toolKeys ?? undefined,
          version: 1,
          workflowTemplateId: scopeWhere(key).workflowTemplateId,
        },
      });
      if ((base.skillRefs ?? []).length > 0) {
        await tx.agentSkillRef.createMany({
          data: (base.skillRefs ?? []).map((ref) => ({
            agentId: agentBase.id,
            skillId: ref.skillId,
            sortOrder: ref.sortOrder,
          })),
        });
      }
      return tx.agent.findUniqueOrThrow({
        include: { skillRefs: { include: { skill: { select: { id: true, name: true } } } } },
        where: { id: agentBase.id },
      });
    }),
    () => new AgentLineageExistsError(key.key, key.scope)
  );
  const catalogWarnings = await advisoryWarnings(
    'agent catalog',
    () => agentCatalogWarnings(prisma, agent),
    []
  );
  const credentialWarnings = await advisoryWarnings(
    'agent credentials',
    () => agentCredentialWarnings(prisma, agent),
    []
  );
  const pairingWarnings = await advisoryWarnings(
    'adversary pairing',
    () => adversaryFamilyWarnings(prisma, agent),
    []
  );
  return { agent, catalogWarnings, credentialWarnings, pairingWarnings, scanWarnings };
}

/**
 * Cut a new version of an existing Agent, merging `base` over the current row.
 * Prior versions are retained (run-start pins keep resolving them). Re-scans the
 * system prompt and resets isVerified when the prompt is provided.
 */
export async function updateAgent(
  prisma: PrismaClient,
  current: AgentRow,
  base: AgentBaseInput,
  actorId: string
): Promise<{
  agent: AgentRow;
  catalogWarnings: string[];
  credentialWarnings: string[];
  pairingWarnings: string[];
  scanWarnings: string[];
  /**
   * The activation the write observed under the lineage's lock. A caller that audits the change
   * records this rather than the activation it read before locking, which a concurrent
   * deactivation may since have changed.
   */
  wasActive: boolean;
}> {
  const key: AgentScopeKey = {
    channelId: current.channelId,
    key: current.key,
    orgId: current.orgId,
    scope: current.scope as AgentScope,
    teamId: current.teamId,
    workflowTemplateId: current.workflowTemplateId,
  };
  // `current` is the version the editor read. Merging over anything but the
  // lineage head would silently undo every edit cut since, so it is checked
  // against the head under the lineage's lock, inside the write below.
  const promptChanged = base.systemPrompt !== undefined;
  const scanWarnings =
    promptChanged && base.systemPrompt ? await scanSkillAdvisory(null, base.systemPrompt) : [];

  const pick = <T>(next: T | undefined, prev: T): T => (next === undefined ? prev : next);

  // Determine skill refs for the new version: caller-supplied list, or copy from current.
  let refsToCreate: SkillRefInput[];
  if (base.skillRefs !== undefined) {
    refsToCreate = base.skillRefs ?? [];
  } else {
    const currentRefs = await prisma.agentSkillRef.findMany({
      orderBy: { sortOrder: 'asc' },
      select: { skillId: true, sortOrder: true },
      where: { agentId: current.id },
    });
    refsToCreate = currentRefs;
  }

  // A concurrent edit that cut this version number first wins; this one is stale.
  const { savedAgent: agent, wasActive } = await onUniqueViolation(
    prisma.$transaction(async (tx) => {
      // The check above ran outside this transaction, and a deactivation writes no version at all,
      // so under it alone an edit could pass the check, lose to a deactivation, and still switch
      // the lineage back on. Re-checking under the lineage's lock makes the two one step.
      await lockAgentLineage(tx, key);
      const head = await tx.agent.findFirst({
        orderBy: { version: 'desc' },
        where: scopeWhere(key),
      });
      if (!head || head.version !== current.version) {
        throw new AgentVersionConflictError(current.key, current.version);
      }
      // Switching an agent on is a decision of its own — the reason a restore refuses to do it as
      // a side effect — so an edit keeps the lineage's activation unless it is asked for.
      if (!head.isActive && base.isActive !== true) {
        throw new AgentInactiveError(current.key);
      }
      const agentBase = await tx.agent.create({
        data: {
          adversaryKey: pick(base.adversaryKey, current.adversaryKey),
          adversaryRounds: pick(base.adversaryRounds, current.adversaryRounds),
          adversaryRunTests: pick(base.adversaryRunTests, current.adversaryRunTests),
          adversaryTools: pick(base.adversaryTools, current.adversaryTools),
          adversaryVerifierKey: pick(base.adversaryVerifierKey, current.adversaryVerifierKey),
          adversaryVerify: pick(base.adversaryVerify, current.adversaryVerify),
          channelId: current.channelId,
          createdById: actorId,
          credentialId: pick(base.credentialId, current.credentialId),
          description: pick(base.description, current.description),
          harnessProfiles: base.harnessProfiles ?? current.harnessProfiles,
          inheritsModelFrom: pick(base.inheritsModelFrom, current.inheritsModelFrom),
          // Active, because the guard above admits only a lineage that is already active or a
          // deliberate reactivation: no version decides its lineage's activation.
          isActive: true,
          isBuiltIn: current.isBuiltIn,
          // A prompt edit drops verification (mirrors the skill library); an
          // unchanged prompt keeps the prior verification state.
          isVerified: promptChanged ? false : current.isVerified,
          key: current.key,
          mcpConnectionId: pick(base.mcpConnectionId, current.mcpConnectionId),
          modelSpec: pick(base.modelSpec, current.modelSpec),
          name: pick(base.name, current.name),
          orgId: current.orgId,
          origin: current.origin,
          reasoning: pick(base.reasoning, current.reasoning),
          runtime: pick(base.runtime, current.runtime),
          scope: current.scope,
          systemPrompt: pick(base.systemPrompt, current.systemPrompt),
          teamId: current.teamId,
          toolKeys:
            base.toolKeys === undefined
              ? (current.toolKeys ?? undefined)
              : (base.toolKeys ?? undefined),
          version: head.version + 1,
          workflowTemplateId: current.workflowTemplateId,
        },
      });
      if (refsToCreate.length > 0) {
        await tx.agentSkillRef.createMany({
          data: refsToCreate.map((ref) => ({
            agentId: agentBase.id,
            skillId: ref.skillId,
            sortOrder: ref.sortOrder,
          })),
        });
      }
      return {
        savedAgent: await tx.agent.findUniqueOrThrow({
          include: { skillRefs: { include: { skill: { select: { id: true, name: true } } } } },
          where: { id: agentBase.id },
        }),
        wasActive: head.isActive,
      };
    }),
    () => new AgentVersionConflictError(current.key, current.version)
  );
  const catalogWarnings = await advisoryWarnings(
    'agent catalog',
    () => agentCatalogWarnings(prisma, agent),
    []
  );
  const credentialWarnings = await advisoryWarnings(
    'agent credentials',
    () => agentCredentialWarnings(prisma, agent),
    []
  );
  const pairingWarnings = await advisoryWarnings(
    'adversary pairing',
    () => adversaryFamilyWarnings(prisma, agent),
    []
  );
  return { agent, catalogWarnings, credentialWarnings, pairingWarnings, scanWarnings, wasActive };
}

/**
 * Soft-delete an Agent lineage: deactivate every version at the key+scope so
 * resolveAgent stops finding it and falls through to the legacy config cascade.
 * Takes the lineage's lock, so a concurrent edit either commits first (and this
 * switches its new version off) or sees this and refuses.
 */
export async function deactivateAgentLineage(
  prisma: PrismaClient,
  key: AgentScopeKey
): Promise<number> {
  return prisma.$transaction(async (tx) => {
    await lockAgentLineage(tx, key);
    const res = await tx.agent.updateMany({
      data: { isActive: false },
      where: scopeWhere(key),
    });
    return res.count;
  });
}

/**
 * Thrown by {@link updateAgent} when the lineage is deactivated and the caller did not ask for it
 * back. An edit that revives an agent by accident is worse than one that refuses and says so.
 */
export class AgentInactiveError extends Error {
  constructor(key: string) {
    super(`Agent '${key}' is deactivated. Reactivate it before changing it.`);
    this.name = 'AgentInactiveError';
  }
}

/**
 * Thrown by {@link updateAgent} when the version being edited is no longer the
 * newest of its lineage — another edit landed since it was read.
 */
export class AgentVersionConflictError extends Error {
  constructor(key: string, version: number) {
    super(`Agent '${key}' changed since version ${version} was read; reload it and try again.`);
    this.name = 'AgentVersionConflictError';
  }
}

/** Run `write`, turning a lost race on a unique index into `conflict()`. */
async function onUniqueViolation<T>(write: Promise<T>, conflict: () => Error): Promise<T> {
  try {
    return await write;
  } catch (err) {
    throw isUniqueConstraintError(err) ? conflict() : err;
  }
}

/** Thrown by {@link createAgent} when the key+scope lineage already exists. */
export class AgentLineageExistsError extends Error {
  constructor(key: string, scope: string) {
    super(`An agent with key '${key}' already exists at scope ${scope}`);
    this.name = 'AgentLineageExistsError';
  }
}

export interface BulkModelRequest {
  ids: string[];
  mode: 'SET' | 'REMAP';
  modelSpec?: string;
  mapping?: Record<string, string>;
  adaptRuntime?: boolean;
  clearMismatchedCredentials?: boolean;
}

export type BulkModelStatus =
  | 'OK'
  | 'NOOP'
  | 'UNMATCHED'
  | 'INHERITS'
  | 'BLOCKED'
  | 'CONFLICT'
  | 'ERROR';

export interface BulkModelChange {
  id: string;
  key: string;
  name: string;
  /** The id of the version this change created; null until it is applied. */
  newId: string | null;
  /** Null when the agent's row could not be read, so its scope is not known. */
  scope: AgentScope | null;
  version: number;
  from: string | null;
  to: string | null;
  status: BulkModelStatus;
  blockers: string[];
  warnings: string[];
  shadowedBy: string[];
  inheritedFrom: string | null;
  runtimeChange: { from: string | null; to: string | null } | null;
  credentialCleared: boolean;
  newVersion: number | null;
}

export interface BulkModelPlan {
  changes: BulkModelChange[];
  summary: {
    total: number;
    ok: number;
    noop: number;
    unmatched: number;
    inherits: number;
    blocked: number;
    conflict: number;
    error: number;
  };
}

/**
 * The key a REMAP entry is looked up under: the canonical spelling of the agent's
 * current model, lowercased so the operator's spelling need not match the stored one
 * byte for byte. Null for a stored spec that no longer parses, which then only the
 * `'*'` entry can match. The target keeps whatever spelling the operator wrote, since
 * some endpoints are case-sensitive about a model id.
 */
function remapKeyFor(spec: string): string | null {
  try {
    return normalizeModelSpec(spec).toLowerCase();
  } catch {
    return null;
  }
}

/** The message to show an operator for a thrown value. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The scope cascade, most specific first — the order `resolveAgent` walks it. */
const AGENT_SCOPE_RANK: readonly AgentScope[] = [
  'WORKFLOW_TEMPLATE',
  'CHANNEL',
  'TEAM',
  'ORGANIZATION',
  'GLOBAL',
];

/**
 * Whether an active row at `candidate` takes a run away from the selected row.
 *
 * Each run walks the cascade most-specific-first over its own context, so a narrower row wins
 * whenever that context reaches it. A team row is reached by runs of that team, so it wins over a
 * platform-wide row, and over an organization row when the team is inside that organization —
 * `cascadeWheres` checks the team tier before the organization one. An organization row is reached
 * by runs of teams inside it. Neither wins over a row at the other tenant scope, whose runs do not
 * carry its id at all. A channel or workflow-template row is reached by its own context whatever it
 * sits above, and every run reaches a GLOBAL row.
 */
function shadowsScope(
  candidate: { scope: AgentScope; teamId: string | null },
  selected: AgentScope,
  teamsInSelectedOrg: ReadonlySet<string>
): boolean {
  if (AGENT_SCOPE_RANK.indexOf(candidate.scope) >= AGENT_SCOPE_RANK.indexOf(selected)) {
    return false;
  }
  if (candidate.scope === 'ORGANIZATION') {
    return selected === 'GLOBAL';
  }
  if (candidate.scope === 'TEAM') {
    if (selected === 'GLOBAL') {
      return true;
    }
    return (
      selected === 'ORGANIZATION' &&
      candidate.teamId !== null &&
      teamsInSelectedOrg.has(candidate.teamId)
    );
  }
  return true;
}

/** Each lineage fails independently; updateAgent remains the sole version-writing boundary. */
export async function bulkUpdateAgentModels(
  prisma: PrismaClient,
  request: BulkModelRequest,
  actorId: string,
  opts: { dryRun: boolean }
): Promise<BulkModelPlan> {
  const rows: Array<{ error?: string; id: string; row: AgentRow | null }> = [];
  for (const id of new Set(request.ids)) {
    try {
      rows.push({ id, row: await prisma.agent.findUnique({ where: { id } }) });
    } catch (err) {
      // A read that fails is this agent's outcome; it is no reason to abandon the others, whose
      // rows may read perfectly well.
      rows.push({ error: errorText(err), id, row: null });
    }
  }
  // Deliberately cross-tenant: which narrower scopes hold a row for a key is a fact about the whole
  // deployment, and naming them is the point of the warning. The caller is a platform admin. The
  // read is advisory, so a failure reports no shadowing rather than refusing the batch.
  let shadowing: Array<{ key: string; scope: string; teamId: string | null }> = [];
  try {
    shadowing = await runUnscoped(
      'which narrower scopes hold an active row for a key is a deployment-wide fact; a platform admin edits rows at any scope',
      ['Agent'],
      () =>
        prisma.agent.findMany({
          select: { key: true, scope: true, teamId: true },
          where: {
            isActive: true,
            key: { in: [...new Set(rows.flatMap(({ row }) => (row ? [row.key] : [])))] },
          },
        })
    );
  } catch {
    // Advisory only: the plan is still accurate about what it will change.
  }
  // Ownership is only ever consulted for a team row over an organization row, so nothing is looked
  // up unless an organization-scoped agent is actually selected — and then in one query, rather
  // than one per candidate team, which a GLOBAL selection never needs and the request cap does not
  // bound.
  const selectedOrgIds = [
    ...new Set(
      rows
        .filter(({ row }) => row?.scope === 'ORGANIZATION' && row.orgId)
        .map(({ row }) => row?.orgId as string)
    ),
  ];
  const teamsByOrg = new Map<string, Set<string>>();
  if (selectedOrgIds.length > 0) {
    try {
      const teams = await runUnscoped(
        'which teams belong to the organizations a selected agent is scoped to; a platform admin edits rows at any scope',
        ['Team'],
        () =>
          prisma.team.findMany({
            select: { id: true, orgId: true },
            where: { orgId: { in: selectedOrgIds } },
          })
      );
      for (const team of teams) {
        const ids = teamsByOrg.get(team.orgId) ?? new Set<string>();
        ids.add(team.id);
        teamsByOrg.set(team.orgId, ids);
      }
    } catch {
      // Unknown ownership: report no shadowing for it rather than fail the batch.
    }
  }
  const changes: BulkModelChange[] = [];
  for (const { error, id, row } of rows) {
    const change: BulkModelChange = {
      blockers: [],
      credentialCleared: false,
      from: row?.modelSpec ?? null,
      id,
      inheritedFrom: null,
      key: row?.key ?? '',
      name: row?.name ?? '',
      newId: null,
      newVersion: null,
      runtimeChange: null,
      // Unknown for an id whose row could not be read: say so rather than invent one.
      scope: row ? (row.scope as AgentScope) : null,
      shadowedBy: [],
      status: 'ERROR',
      to: null,
      version: row?.version ?? 0,
      warnings: [],
    };
    changes.push(change);
    if (error) {
      change.blockers.push(`Could not read this agent: ${error}`);
      continue;
    }
    if (!row) {
      change.blockers.push('Agent not found');
      continue;
    }
    // Only the write further down is expected to fail per agent; anything else that throws
    // here must not abandon the agents queued behind this one.
    try {
      const teamsInSelectedOrg =
        row.scope === 'ORGANIZATION' && row.orgId
          ? (teamsByOrg.get(row.orgId) ?? new Set<string>())
          : new Set<string>();
      change.shadowedBy = AGENT_SCOPE_RANK.filter((scope) =>
        shadowing.some(
          (candidate) =>
            candidate.key === row.key &&
            candidate.scope === scope &&
            shadowsScope(
              { scope, teamId: candidate.teamId },
              row.scope as AgentScope,
              teamsInSelectedOrg
            )
        )
      );
      const lineage: AgentScopeKey = { ...row, scope: row.scope as AgentScope };
      const head = await prisma.agent.findFirst({
        orderBy: { version: 'desc' },
        where: scopeWhere(lineage),
      });
      if (!head || head.version !== row.version) {
        change.status = 'CONFLICT';
        change.blockers.push('changed since it was listed; reload the library');
        continue;
      }
      // `updateAgent` writes `isActive: true`, so saving here would revive a lineage someone has
      // since deactivated — and a deactivation changes no version, so the check above cannot see it.
      if (!head.isActive) {
        change.status = 'BLOCKED';
        change.blockers.push('This agent is deactivated; reactivate it before changing its model.');
        continue;
      }
      if (head.inheritsModelFrom && !head.modelSpec) {
        change.status = 'INHERITS';
        change.inheritedFrom = head.inheritsModelFrom;
        continue;
      }
      // A row written before specs were validated can hold a spec that no longer parses. It
      // matches no key of its own, but a catch-all entry still applies, so one malformed row
      // cannot fail the batch it was selected in.
      const currentKey = head.modelSpec ? remapKeyFor(head.modelSpec) : null;
      const target =
        request.mode === 'SET'
          ? request.modelSpec
          : ((currentKey ? request.mapping?.[currentKey] : undefined) ?? request.mapping?.['*']);
      if (!target) {
        change.status = 'UNMATCHED';
        continue;
      }
      change.to = target;
      if (target === head.modelSpec) {
        change.status = 'NOOP';
        continue;
      }
      const runtimeError = await runtimeSaveError(
        prisma,
        mergedRuntimeAndModel(head, { modelSpec: target })
      );
      if (runtimeError) {
        if (request.adaptRuntime && head.runtime === 'claude-code' && !isAnthropicSpec(target)) {
          change.runtimeChange = { from: head.runtime, to: 'mastra' };
        } else {
          change.blockers.push(runtimeError);
        }
      }
      const credentialError = await validateCredentialRef(
        prisma,
        head.credentialId,
        target,
        lineage
      );
      if (credentialError) {
        if (request.clearMismatchedCredentials) {
          change.credentialCleared = true;
        } else {
          change.blockers.push(credentialError);
        }
      }
      change.warnings = [
        ...new Set(
          [
            ...(await agentCatalogWarnings(prisma, { modelSpec: target })),
            ...(await agentCredentialWarnings(prisma, {
              ...head,
              credentialId: change.credentialCleared ? null : head.credentialId,
              modelSpec: target,
            })),
            ...(!isAnthropicSpec(target)
              ? await inheritingHarnessWarnings(prisma, head.key, target)
              : []),
          ].filter(Boolean)
        ),
      ];
      if (change.blockers.length) {
        change.status = 'BLOCKED';
        continue;
      }
      change.status = 'OK';
      if (opts.dryRun) {
        continue;
      }
      try {
        const base: AgentBaseInput = {
          modelSpec: target,
          // A profile only means something on the harness: leaving it behind would make the
          // version unsavable (PROFILE_RUNTIME_MISMATCH) and fail its runs closed.
          ...(change.runtimeChange ? { harnessProfiles: [], runtime: 'mastra' as const } : {}),
          ...(change.credentialCleared ? { credentialId: null } : {}),
        };
        const saved = await updateAgent(prisma, head, base, actorId);
        change.newId = saved.agent.id;
        change.newVersion = saved.agent.version;
      } catch (err) {
        if (err instanceof AgentInactiveError) {
          // Deactivated between the check above and the write. The lineage's lock is what makes
          // this reliable rather than a guess, and the report says which rule refused it.
          change.status = 'BLOCKED';
        } else {
          change.status = err instanceof AgentVersionConflictError ? 'CONFLICT' : 'ERROR';
        }
        change.blockers.push(errorText(err));
      }
    } catch (err) {
      change.status = 'ERROR';
      change.blockers.push(errorText(err));
    }
  }
  const count = (status: BulkModelStatus) =>
    changes.filter((change) => change.status === status).length;
  return {
    changes,
    summary: {
      blocked: count('BLOCKED'),
      conflict: count('CONFLICT'),
      error: count('ERROR'),
      inherits: count('INHERITS'),
      noop: count('NOOP'),
      ok: count('OK'),
      total: changes.length,
      unmatched: count('UNMATCHED'),
    },
  };
}
