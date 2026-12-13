import { prisma } from '@auto-swe/shared/db';
import type { AgentRunVersionFallback } from '@auto-swe/shared/lib/agentRun';
import { toImplementerRuntime } from '@auto-swe/shared/types/api';
import { type AgentResolution, resolutionsForExecution } from './config/agentResolutions.js';
import type { ResolvedAgent } from './config/agentResolver.js';
import { PIN_EXECUTION_KEY, parsePinEntry, pinMapOwner } from './config/pluginEnablement.js';
import type { ResolveCtx } from './config/types.js';

/**
 * A pin map of the original run a follow-up did not reproduce, and why: the map belongs to another
 * execution than the follow-up's source (`execution_mismatch`), a pinned plugin version is no
 * longer usable (`profile_unavailable`: the profile is gone or not approved, or the version row is
 * gone), or the worker's own agent row did not reproduce, so neither did the loop and plugins it
 * ran with (`version_fallback`). Recorded as an `agent_run.pin_fallback` event; the follow-up
 * resolves those pins as any run does.
 */
export interface PinFallback {
  pins: 'agentRuntimes' | 'harnessProfileVersions';
  reason: 'execution_mismatch' | 'profile_unavailable' | 'version_fallback';
  /** The plugin, for `profile_unavailable`. */
  profile?: string;
}

/** What a follow-up reproduces of its original run beside the agent rows themselves. */
export interface OriginalRunPins {
  /** The original run's row record belongs to another execution, so it was not used. */
  resolutionsMismatch: boolean;
  /** `{ agentKey: runtime }`: the loop each agent ran on (`WorkflowRun.agentRuntimes`). */
  agentRuntimes?: Record<string, string>;
  /** `{ profileName: version }`: the plugin versions it ran with (`harnessProfileVersions`). */
  harnessProfileVersions?: Record<string, number>;
  pinFallbacks: PinFallback[];
}

export interface FollowUpReproduction extends OriginalRunPins {
  /** The Agent rows the original execution resolved, by key; empty when there is no usable record. */
  resolutions: Record<string, AgentResolution>;
}

/** The columns of the original run a follow-up reads. */
export interface OriginalRunRow {
  agentResolutions: unknown;
  agentRuntimes: unknown;
  harnessProfileVersions: unknown;
  pinnedSettings: unknown;
  temporalRunId: string | null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * What a follow-up of `run` reproduces, given the Temporal run id of the execution it continues
 * (`sourceExecution`: the stored result's `executionRunId`, or the pull request row's
 * `temporalRunId`).
 *
 * - The agent rows (`agentResolutions`) only when their record names that execution; a record of
 *   another execution is dropped (`resolutionsMismatch`) and the follow-up resolves through the
 *   version pins.
 * - The runtimes (`agentRuntimes`), which the run row's first execution (`temporalRunId`) snapshots
 *   at its start, only when that is the source execution. An agent the original run pinned as "no
 *   opinion" (`null`) reproduces the agent-run default the original run pinned
 *   (`workspace.agentRunRuntime` in `pinnedSettings`), else resolves afresh.
 * - The plugin versions (`harnessProfileVersions`) only when the pin map's owner
 *   (`pinMapOwner`) is the source execution, and only those whose profile is still approved and
 *   whose version row still exists. Only the version is carried: the original run's `verified`
 *   bindings are not, so a plugin bound on a team's agent version is checked against the team's
 *   enablement as at any run.
 *
 * With no `sourceExecution` (a source written before it was recorded) the row record is used
 * whatever execution it names and nothing else is reproduced, exactly as before.
 */
export async function followUpReproduction(
  run: OriginalRunRow | null | undefined,
  sourceExecution: string | null | undefined
): Promise<FollowUpReproduction> {
  const { mismatch, resolutions } = resolutionsForExecution(run?.agentResolutions, sourceExecution);
  const out: FollowUpReproduction = {
    pinFallbacks: [],
    resolutions,
    resolutionsMismatch: mismatch,
  };
  if (!run || !sourceExecution) {
    return out;
  }

  const runtimes = asObject(run.agentRuntimes);
  if (runtimes && Object.keys(runtimes).length > 0) {
    if (run.temporalRunId === sourceExecution) {
      const fallback = toImplementerRuntime(
        asObject(run.pinnedSettings)?.['workspace.agentRunRuntime']
      );
      const map: Record<string, string> = {};
      for (const [key, value] of Object.entries(runtimes)) {
        const runtime = value === null ? fallback : toImplementerRuntime(value);
        if (runtime) {
          map[key] = runtime;
        }
      }
      if (Object.keys(map).length > 0) {
        out.agentRuntimes = map;
      }
    } else {
      out.pinFallbacks.push({ pins: 'agentRuntimes', reason: 'execution_mismatch' });
    }
  }

  const pinMap = asObject(run.harnessProfileVersions);
  const pinned = Object.entries(pinMap ?? {}).flatMap(([name, value]) => {
    const pin = name === PIN_EXECUTION_KEY ? undefined : parsePinEntry(value);
    return pin ? [{ name, version: pin.version }] : [];
  });
  if (pinned.length > 0) {
    if (pinMapOwner(pinMap, run.temporalRunId) === sourceExecution) {
      out.harnessProfileVersions = await usableProfileVersions(pinned, out.pinFallbacks);
    } else {
      out.pinFallbacks.push({ pins: 'harnessProfileVersions', reason: 'execution_mismatch' });
    }
  }
  return out;
}

/** The pins whose profile is approved and whose version row exists; the rest become fallbacks. */
async function usableProfileVersions(
  pinned: Array<{ name: string; version: number }>,
  fallbacks: PinFallback[]
): Promise<Record<string, number> | undefined> {
  const profiles = await prisma.harnessProfile.findMany({
    select: { id: true, name: true, status: true },
    where: { name: { in: pinned.map((p) => p.name) } },
  });
  const byName = new Map(profiles.map((p) => [p.name, p]));
  const candidates = pinned.flatMap((p) => {
    const profile = byName.get(p.name);
    return profile?.status === 'OK' ? [{ ...p, profileId: profile.id }] : [];
  });
  const rows =
    candidates.length > 0
      ? await prisma.harnessProfileVersion.findMany({
          select: { profileId: true, version: true },
          where: {
            OR: candidates.map((c) => ({ profileId: c.profileId, version: c.version })),
          },
        })
      : [];
  const present = new Set(rows.map((r) => `${r.profileId}:${r.version}`));
  const out: Record<string, number> = {};
  for (const p of pinned) {
    const c = candidates.find((candidate) => candidate.name === p.name);
    if (c && present.has(`${c.profileId}:${c.version}`)) {
      out[p.name] = p.version;
    } else {
      fallbacks.push({
        pins: 'harnessProfileVersions',
        profile: p.name,
        reason: 'profile_unavailable',
      });
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The ctx fields that reproduce the original run's runtimes and plugin versions
 * (`ResolveCtx.agentRuntimes`, `harnessProfileVersions`: caller-supplied pins, consulted first
 * and never written back). Nothing when the worker's own row did not reproduce: the loop and
 * plugins belonged to that row, so the follow-up resolves them as any run does, recorded.
 */
export function reproducedRunPins(
  pins: OriginalRunPins | undefined,
  workerFellBack: boolean
): { ctx: Pick<ResolveCtx, 'agentRuntimes' | 'harnessProfileVersions'>; fallbacks: PinFallback[] } {
  if (!pins) {
    return { ctx: {}, fallbacks: [] };
  }
  if (workerFellBack) {
    return {
      ctx: {},
      fallbacks: [
        ...pins.pinFallbacks,
        ...(pins.agentRuntimes
          ? [{ pins: 'agentRuntimes' as const, reason: 'version_fallback' as const }]
          : []),
        ...(pins.harnessProfileVersions
          ? [{ pins: 'harnessProfileVersions' as const, reason: 'version_fallback' as const }]
          : []),
      ],
    };
  }
  return {
    ctx: {
      ...(pins.agentRuntimes ? { agentRuntimes: pins.agentRuntimes } : {}),
      ...(pins.harnessProfileVersions
        ? { harnessProfileVersions: pins.harnessProfileVersions }
        : {}),
    },
    fallbacks: pins.pinFallbacks,
  };
}

/** `{ agentKey: rowId }` for every recorded row: the worker, the adversary and their parents. */
export function recordedRowIds(
  recorded: Record<string, AgentResolution> | undefined
): Record<string, string> {
  return Object.fromEntries(Object.entries(recorded ?? {}).map(([key, row]) => [key, row.id]));
}

/**
 * The parents `resolved`'s model chain walked whose recorded row (the original run's) did not
 * resolve here, as version fallbacks of `side`. A parent the original run did not record (a run
 * from before parents were recorded) resolved through the cascade, as before, and is not listed.
 */
export function inheritedFallbacks(
  resolved: Pick<ResolvedAgent, 'key' | 'modelChain'>,
  recorded: Record<string, AgentResolution> | undefined,
  side: AgentRunVersionFallback['side']
): AgentRunVersionFallback[] {
  return (resolved.modelChain ?? []).flatMap((parent) => {
    const row = recorded?.[parent.key];
    return row && row.id !== parent.id
      ? [
          {
            inheritedBy: resolved.key,
            key: parent.key,
            requested: row.version,
            resolved: parent.version,
            side,
          },
        ]
      : [];
  });
}
