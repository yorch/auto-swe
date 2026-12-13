/// The six seeded SWE model-backed agent keys + their canonical iteration
/// order. Re-exported from the shared single source (`@auto-swe/shared/agentKeys`)
/// so the worker and web dashboard agree. Since the platform pivot (P0) there is
/// no `AgentRole` *enum* — agent identity is a free-form string (`AnySkillRole`
/// below); `ModelBackedAgentKey` is just the narrow convenience set of agents
/// that carry their own `modelSpec` (so they need a GLOBAL `Agent` at worker boot,
/// drive cost pricing, and get a model-config UI label).
import type { SettingResolveCtx } from '@auto-swe/shared/config/types';
import type { ReasoningLevel } from '@auto-swe/shared/types/api';

export { MODEL_BACKED_AGENT_KEYS, type ModelBackedAgentKey } from '@auto-swe/shared/agentKeys';

/// Any agent key that can have skill/tool assignments. Free-form since the
/// platform pivot: sub-reviewer and decomposer personas (formerly the
/// `SkillOnlyRole` union — `securityReviewer`, `domainLogicReviewer`,
/// `performanceReviewer`, `decomposer`) are now ordinary Agents resolved by
/// key, inheriting their model from a parent role via the Agent's
/// `inheritsModelFrom` pointer (P1/WS2). New personas are data, not a union.
export type AnySkillRole = string;

/// Optional scoping context for config resolution. When unset, only the
/// GLOBAL row is consulted.
///
/// Extends the shared `SettingResolveCtx` rather than restating it: activities
/// pass this straight into `resolveSettings()`, and before the two were related
/// by declaration that only compiled by structural luck. The agent-version pin
/// is the one field the settings resolver has no use for.
export interface ResolveCtx extends SettingResolveCtx {
  teamId?: string;
  /// P5: the owning Organization (derived from the team's org). Inserts an
  /// ORGANIZATION tier between TEAM and GLOBAL in every config cascade. The tier
  /// only fires when set, so GLOBAL/TEAM-only deployments behave unchanged.
  orgId?: string;
  /// Channel assistant: the SlackChannel a channel-resident assistant is running in.
  /// Inserts a CHANNEL tier between WORKFLOW_TEMPLATE and TEAM in the agent
  /// cascade. Only fires when set, so non-Slack runs behave unchanged.
  channelId?: string;
  workflowTemplateId?: string;
  /// P1/WS3 run-start Agent-version pins (`{ agentKey: version }`). When present
  /// for a key, `resolveAgent` resolves that exact Agent version instead of the
  /// latest active one, freezing the run against later Agent edits.
  agentVersions?: Record<string, number>;
  /// Agent rows to resolve by id (`{ agentKey: agentId }`): a follow-up's original
  /// run's record (`WorkflowRun.agentResolutions`). Consulted before every cascade
  /// tier, and only for an active row of that key whose scope this ctx reaches
  /// (GLOBAL, or the ctx's own org, team, channel or template), so a row of
  /// another tenant is never resolved. A row that fails that falls through to
  /// the ordinary cascade.
  agentRowIds?: Record<string, string>;
  /// Run-start snapshot of the skill revisions the run's agents reference
  /// (`WorkflowRun.skillRevisions`, `{ skillId: revision }`). Skill resolution
  /// reads the pinned revision's text instead of the live skill, so editing a
  /// skill mid-run cannot change a retry or replay. Undefined outside a run and
  /// for runs created before the column existed (they resolve the current text).
  skillRevisions?: Record<string, number>;
  /// Run-start snapshot of every `runPinned` registry setting
  /// (`WorkflowRun.pinnedSettings`). `resolveSetting` reads these instead of the
  /// live cascade, so a knob a run has already made a structural decision on —
  /// fan-out width, transition ceiling — cannot change underneath it. Undefined
  /// outside a run, and for runs created before the column existed.
  pinnedSettings?: Record<string, unknown>;
  /// Per-agent runtime pins supplied by the caller (`{ agentKey: runtime }`),
  /// consulted by `resolveAgentRuntime` before the run's own
  /// `WorkflowRun.agentRuntimes` pin and the Agent's `runtime`. An eval case sets
  /// it from its run's per-side override. A production run's pin is read from
  /// the row, not carried here.
  agentRuntimes?: Record<string, string>;
  /// Caller-supplied harness profile version pins (`{ profileName: version }`),
  /// consulted by `resolveHarnessProfile` before the run's own
  /// `WorkflowRun.harnessProfileVersions` pin and the profile's latest version.
  /// Never written back; a production run's pin is read from the row, not carried here.
  harnessProfileVersions?: Record<string, number>;
}

/// Resolved model + credential for a single role lookup. Returned by
/// `resolveAgent`. `apiKey` is the decrypted plaintext; callers should
/// pass it straight into the provider client and not log it.
export interface ResolvedModelConfig {
  /** `<provider>/<model-id>` spec the agent should bind to. */
  spec: string;
  /** Which scope row supplied the spec — for OTel attribution. */
  scope: 'WORKFLOW_TEMPLATE' | 'CHANNEL' | 'TEAM' | 'ORGANIZATION' | 'GLOBAL';
  /** Plaintext API key from the resolved credential. */
  apiKey: string;
  /** Base URL override from the resolved credential. */
  apiBase?: string;
  /**
   * Scope of the credential row `apiKey` came from (a pin's own scope, or the cascade tier that
   * answered). Absent means unknown, which a trust decision must read as untrusted.
   */
  credentialScope?: 'TEAM' | 'ORGANIZATION' | 'GLOBAL';
  /**
   * The credential came from a broader scope than the run asked for, so the
   * entry caching this config uses the short fall-through TTL.
   */
  credentialFellThrough?: boolean;
  /**
   * How hard the model reasons (`Agent.reasoning`), read along the same
   * `inheritsModelFrom` chain as the spec: a persona with no level of its own
   * takes its parent's. `null`/absent = no opinion, so the provider's default
   * applies. Bound into the model by `lib/models.ts`.
   */
  reasoning?: ReasoningLevel | null;
  /**
   * Optional system prompt override. `undefined` means use the hardcoded
   * constant in prompts.ts. Set on the `Agent` row via the admin UI.
   */
  systemPrompt?: string;
}

/// A skill (prompt fragment) resolved for an agent, with ordering. Lives here
/// (rather than in agentSkills.ts) so the resolver layers can share the type
/// without an import cycle.
export interface ResolvedSkill {
  id: string;
  name: string;
  description: string;
  promptText: string;
  sortOrder: number;
  isVerified: boolean;
  /// Set when the text in use was imported from an external git source, e.g.
  /// `external: acme/skills@1a2b3c4`; shown in front of the skill's menu entry.
  provenance?: string;
}
