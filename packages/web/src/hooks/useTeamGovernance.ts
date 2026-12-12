'use client';

import type { AutonomyDecisionDto } from '@auto-swe/shared/types/api';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { SecurityEvent } from '@/hooks/useAdmin';
import { api } from '@/lib/api';

/** A policy as a team's read-only view lists it. */
export interface TeamAutonomyPolicy {
  description: string | null;
  id: string;
  name: string;
  /** As stored; null when the stored rules no longer parse (the effective view fails closed). */
  rules: Record<string, { action: 'auto' | 'require_approval'; approverCount?: number }> | null;
  /** Set on a template override; `teamOwned` false for a platform-wide template. */
  template: { id: string; name: string; teamOwned: boolean } | null;
  updatedAt: string;
}

export interface EffectiveRiskRule {
  action: 'auto' | 'require_approval';
  /** Distinct approvers a `require_approval` rule asks for; null for `auto`. */
  approverCount: number | null;
  /** False when no policy names the class, so it requires approval by default. */
  named: boolean;
  riskClass: string;
}

export interface TeamAutonomyPolicyView {
  effective: {
    name: string;
    policyId: string | null;
    rules: EffectiveRiskRule[];
    source: 'team' | 'global' | 'fallback' | 'ambiguous';
  };
  globalPolicies: TeamAutonomyPolicy[];
  teamPolicies: TeamAutonomyPolicy[];
  templatePolicies: TeamAutonomyPolicy[];
}

interface Page<T> {
  data: T[];
  meta: { limit: number; offset: number; total: number };
}

/** The autonomy policies that govern a team's runs, read-only. */
export function useTeamAutonomyPolicy(teamId: string, options: { enabled?: boolean } = {}) {
  return useQuery({
    enabled: options.enabled ?? true,
    queryFn: () =>
      api
        .get<{ data: TeamAutonomyPolicyView }>(`/api/v1/teams/${teamId}/autonomy-policy`)
        .then((r) => r.data),
    queryKey: ['team-autonomy-policy', teamId],
  });
}

/** The approval and auto decisions recorded on a team's runs, newest first. */
export function useTeamAutonomyDecisions(
  teamId: string,
  page: { limit: number; offset: number },
  options: { enabled?: boolean } = {}
) {
  const qs = new URLSearchParams({ limit: String(page.limit), offset: String(page.offset) });
  return useQuery({
    enabled: options.enabled ?? true,
    placeholderData: keepPreviousData,
    queryFn: () =>
      api.get<Page<AutonomyDecisionDto>>(`/api/v1/teams/${teamId}/autonomy-decisions?${qs}`),
    queryKey: ['team-autonomy-decisions', teamId, page],
  });
}

/** The security events of a team's runs, newest first. */
export function useTeamSecurityEvents(
  teamId: string,
  page: { limit: number; offset: number },
  options: { enabled?: boolean } = {}
) {
  const qs = new URLSearchParams({ limit: String(page.limit), offset: String(page.offset) });
  return useQuery({
    enabled: options.enabled ?? true,
    placeholderData: keepPreviousData,
    queryFn: () => api.get<Page<SecurityEvent>>(`/api/v1/teams/${teamId}/security-events?${qs}`),
    queryKey: ['team-security-events', teamId, page],
  });
}
