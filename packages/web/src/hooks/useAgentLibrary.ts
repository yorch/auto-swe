import type { ImplementerRuntimeKind, ReasoningLevel } from '@auto-swe/shared/types/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';

export type AgentScope = 'GLOBAL' | 'ORGANIZATION' | 'TEAM' | 'CHANNEL' | 'WORKFLOW_TEMPLATE';

export interface AgentSkillRef {
  id: string;
  skillId: string;
  sortOrder: number;
  skill: { id: string; name: string };
}

export interface AgentRow {
  id: string;
  key: string;
  scope: AgentScope;
  teamId: string | null;
  orgId: string | null;
  channelId?: string | null;
  workflowTemplateId: string | null;
  version: number;
  name: string;
  description: string | null;
  modelSpec: string | null;
  systemPrompt: string | null;
  inheritsModelFrom: string | null;
  toolKeys: string[] | null;
  mcpConnectionId: string | null;
  credentialId: string | null;
  /** The loop that drives the agent in a workspace; null = no opinion. */
  runtime?: ImplementerRuntimeKind | null;
  /** The approved harness profiles (by name, in binding order) the version runs with; [] = none. */
  harnessProfiles?: string[];
  /** How hard the model reasons; null = no opinion (provider default, or the parent's). */
  reasoning?: ReasoningLevel | null;
  /** The agent that reviews this one's runs; null = none. */
  adversaryKey?: string | null;
  /** Reviews per run, 1-5; null when there is no adversary. */
  adversaryRounds?: number | null;
  /** The pairing's grounding: tests on a review copy, read-only tools, a verifier. */
  adversaryRunTests?: boolean;
  adversaryTools?: boolean;
  adversaryVerify?: boolean;
  /** The agent that runs the verifier pass; null = the adversary itself. */
  adversaryVerifierKey?: string | null;
  origin: string | null;
  isBuiltIn: boolean;
  isVerified: boolean;
  isActive: boolean;
  createdAt: string;
  skillRefs: AgentSkillRef[];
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
  /** The id of the version the change created; null until it is applied. */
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

/** The outcome of an apply: the plan as it landed, and any audit entry that could not be written. */
export interface BulkModelResult {
  data: BulkModelPlan;
  /**
   * The changes are live; these audit entries are not. A governance record that silently failed to
   * write is worse than one the operator knows is missing.
   */
  auditWarnings?: string[];
}

export interface BulkModelRequest {
  ids: string[];
  mode: 'SET' | 'REMAP';
  modelSpec?: string;
  mapping?: Record<string, string>;
  adaptRuntime?: boolean;
  clearMismatchedCredentials?: boolean;
}

export interface SkillRefInput {
  skillId: string;
  sortOrder: number;
}

export interface CreateAgentBody {
  key: string;
  scope: AgentScope;
  teamId?: string;
  orgId?: string;
  channelId?: string;
  workflowTemplateId?: string;
  name: string;
  description?: string | null;
  modelSpec?: string | null;
  systemPrompt?: string | null;
  inheritsModelFrom?: string | null;
  toolKeys?: string[] | null;
  mcpConnectionId?: string | null;
  skillRefs?: SkillRefInput[] | null;
  credentialId?: string | null;
  /** Platform-admin only. */
  runtime?: ImplementerRuntimeKind | null;
  /** The plugins to bind, in order. Platform admins: any enabled plugin; team admins: those their team enabled, on a team override. */
  harnessProfiles?: string[];
  reasoning?: ReasoningLevel | null;
  /** Platform-admin only. */
  adversaryKey?: string | null;
  adversaryRounds?: number | null;
  /** Platform-admin only; each needs `adversaryKey`. */
  adversaryRunTests?: boolean;
  adversaryTools?: boolean;
  adversaryVerify?: boolean;
  /** Platform-admin only; needs `adversaryKey` and `adversaryVerify`. */
  adversaryVerifierKey?: string | null;
}

// Activation is an update-only operation; creating an agent always starts it active.
export type UpdateAgentBody = Partial<Omit<CreateAgentBody, 'key' | 'scope'>> & {
  isActive?: boolean;
};

/**
 * Advisory findings on a save. The agent is saved either way; each list is absent when empty.
 * `catalogWarnings` are about the model's catalog entry (unpriced, deprecated, wrong kind);
 * `runtimeWarnings` name harness agents that would inherit a model the harness cannot drive;
 * `credentialWarnings` say no credential is reachable for its provider, or that a custom
 * provider's credential has no `apiBase`.
 */
export interface AgentSaveWarnings {
  scanWarnings?: string[];
  catalogWarnings?: string[];
  credentialWarnings?: string[];
  /** The adversary runs on the same model family as the agent it checks (advisory). */
  pairingWarnings?: string[];
  /** Harness agents that inherit a newly saved model and cannot run on it. */
  runtimeWarnings?: string[];
  /** A new team override only: plugins left out of its starting value because the team has not enabled them. */
  profileNotes?: string[];
  /** A create that sent no list: plugins inherited from the platform agent of the same key. */
  profileCarried?: string[];
}

/** A create / update / restore response. */
export interface AgentSaveResult extends AgentSaveWarnings {
  data: AgentRow;
  skillWarnings?: string[];
}

const KEY = ['admin-agent-library'];

/** List Agents from the library (latest version per lineage by default). */
export function useAgentLibrary(filter?: { scope?: AgentScope; all?: boolean }) {
  const qs = new URLSearchParams();
  if (filter?.scope) {
    qs.set('scope', filter.scope);
  }
  if (filter?.all) {
    qs.set('all', 'true');
  }
  const query = qs.toString();
  return useQuery({
    queryFn: () =>
      api
        .get<{ data: AgentRow[] }>(`/api/v1/platform/agent-library${query ? `?${query}` : ''}`)
        .then((r) => r.data),
    queryKey: [...KEY, filter?.scope ?? null, filter?.all ?? false],
  });
}

export function useCreateAgent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateAgentBody) =>
      api.post<AgentSaveResult>('/api/v1/platform/agent-library', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useUpdateAgent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateAgentBody }) =>
      api.put<AgentSaveResult>(`/api/v1/platform/agent-library/${id}`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useDeleteAgent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ force = false, id }: { force?: boolean; id: string }) =>
      api.delete<{ data: { deactivated: number } }>(
        `/api/v1/platform/agent-library/${id}${force ? '?force=true' : ''}`
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function usePreviewBulkModel() {
  return useMutation({
    mutationFn: (body: BulkModelRequest) =>
      api
        .post<{ data: BulkModelPlan }>('/api/v1/platform/agent-library/bulk-model/preview', body)
        .then((r) => r.data),
  });
}

export function useApplyBulkModel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: BulkModelRequest) =>
      api.post<BulkModelResult>('/api/v1/platform/agent-library/bulk-model', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

// ── Team-scoped Agent library (team owners manage TEAM-scope agents) ──────────

const teamKey = (teamId: string) => ['team-agent-library', teamId];

/** List a team's TEAM-scope agents. */
export function useTeamAgents(teamId: string) {
  return useQuery({
    queryFn: () =>
      api.get<{ data: AgentRow[] }>(`/api/v1/teams/${teamId}/agent-library`).then((r) => r.data),
    queryKey: teamKey(teamId),
  });
}

/** Agent keys a team override may name as a model parent; readable by any team member. */
export function useTeamAgentOptions(teamId: string) {
  return useQuery({
    queryFn: () =>
      api
        .get<{
          data: {
            key: string;
            name: string;
            modelSpec: string | null;
            /** The platform agent's bound plugins, when the gateway sends them. */
            harnessProfiles?: string[];
          }[];
        }>(`/api/v1/teams/${teamId}/agent-library/options`)
        .then((r) => r.data),
    queryKey: ['team-agent-options', teamId],
  });
}

export type CreateTeamAgentBody = Omit<CreateAgentBody, 'scope' | 'teamId' | 'workflowTemplateId'>;

export function useCreateTeamAgent(teamId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateTeamAgentBody) =>
      api.post<AgentSaveResult>(`/api/v1/teams/${teamId}/agent-library`, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: teamKey(teamId) });
      // The admin library view lists every scope, so a team change shows up there too.
      qc.invalidateQueries({ queryKey: KEY });
    },
  });
}

export function useUpdateTeamAgent(teamId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateAgentBody }) =>
      api.put<AgentSaveResult>(`/api/v1/teams/${teamId}/agent-library/${id}`, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: teamKey(teamId) });
      // The admin library view lists every scope, so a team change shows up there too.
      qc.invalidateQueries({ queryKey: KEY });
    },
  });
}

export function useDeleteTeamAgent(teamId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api.delete<{ data: { deactivated: number } }>(`/api/v1/teams/${teamId}/agent-library/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: teamKey(teamId) });
      // The admin library view lists every scope, so a team change shows up there too.
      qc.invalidateQueries({ queryKey: KEY });
    },
  });
}

// ── Version history ───────────────────────────────────────────────────────────

/** One version of an agent, with who saved it. */
export interface AgentVersionRow extends AgentRow {
  createdByEmail: string | null;
}

/** Every version of the lineage `id` belongs to, newest first. */
export function useAgentVersions(id: string | null) {
  return useQuery({
    enabled: id !== null,
    queryFn: () =>
      api
        .get<{ data: AgentVersionRow[] }>(`/api/v1/platform/agent-library/${id}/versions`)
        .then((r) => r.data),
    queryKey: [...KEY, 'versions', id],
  });
}

/** LLM usage of one (version, model) of an agent lineage over a window. */
export interface AgentVersionStatsRow {
  /** Null for the unrecorded bucket. */
  agentId: string | null;
  agentVersion: number | null;
  scope: AgentScope | null;
  model: string | null;
  calls: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Mean duration of the calls that did not fail. */
  avgDurationMs: number | null;
  distinctRuns: number;
}

export interface AgentVersionStats {
  key: string;
  scope: AgentScope;
  /** Inclusive UTC days. */
  since: string;
  until: string;
  windowDays: number;
  rows: AgentVersionStatsRow[];
  /** Calls with no recorded agent row: before the column existed, or from a site with none. */
  unrecorded: AgentVersionStatsRow[];
  /** A read hit its cap (either flag below). */
  isTruncated: boolean;
  /** The (version, model) list was cut: some groups, and so some calls and cost, are missing. */
  groupsTruncated: boolean;
  /** Only the distinct-run counts are lower bounds; calls, errors, tokens and cost are complete. */
  runsTruncated: boolean;
}

export const VERSION_STATS_WINDOWS = [7, 30, 90] as const;

/** Usage per (version, model) of the lineage `id` belongs to, over the last `days` UTC days. */
export function useAgentVersionStats(id: string | null, days: number) {
  return useQuery({
    enabled: id !== null,
    queryFn: () =>
      api
        .get<{ data: AgentVersionStats }>(
          `/api/v1/platform/agent-library/${id}/version-stats?window=${days}`
        )
        .then((r) => r.data),
    queryKey: [...KEY, 'version-stats', id, days],
    staleTime: 60_000,
  });
}

/** Cut a new version carrying the settings of an older one. */
export function useRestoreAgentVersion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, versionId }: { id: string; versionId: string }) =>
      api.post<AgentSaveResult>(`/api/v1/platform/agent-library/${id}/restore`, { versionId }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}
