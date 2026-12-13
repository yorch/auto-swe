'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

export type ReadinessItemId = 'credentials' | 'embeddings' | 'github' | 'connections' | 'egress';

export interface ReadinessItem {
  informational?: boolean;
  id: ReadinessItemId;
  label: string;
  ok: boolean;
  /** The raw text; show it behind a "Details" disclosure. */
  detail: string;
  /** A plain reading of `detail` when the item failed on an infrastructure error. */
  hint?: { kind: string; message: string; nextStep: string };
  /** The studio page (and tab) that fixes this item. */
  href: string;
}

export interface ReadinessProvider {
  provider: string;
  usedBy: string[];
  present: boolean;
  /** Whether an agent the worker needs at boot, or the embedding model, calls it. */
  required: boolean;
}

/** An agent (or `embeddings`) with no credential it can use. */
export interface ReadinessGap {
  subject: string;
  scope: string;
  teamId: string | null;
  orgId: string | null;
  provider: string | null;
  problem: string;
  detail: string;
  /** True when it fails readiness — the worker cannot start — rather than being advisory. */
  blocking: boolean;
}

export interface Readiness {
  ready: boolean;
  items: ReadinessItem[];
  providers: ReadinessProvider[];
  gaps: ReadinessGap[];
}

export const READINESS_KEY = ['platform-readiness'] as const;

/** What a first run needs, derived from real configuration. ADMIN-only on the gateway. */
export function useReadiness(enabled = true) {
  return useQuery({
    enabled,
    queryFn: () => api.get<{ data: Readiness }>('/api/v1/platform/readiness').then((r) => r.data),
    queryKey: READINESS_KEY,
    staleTime: 15_000,
  });
}
