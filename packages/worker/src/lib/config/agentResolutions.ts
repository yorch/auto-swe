import { Prisma } from '@auto-swe/shared';
import { prisma } from '@auto-swe/shared/db';
import { activityInfo, asyncLocalStorage } from '@temporalio/activity';
import { logWarn } from '../activityLog.js';
import { PIN_EXECUTION_KEY } from './pluginEnablement.js';
import type { ResolvedModelConfig } from './types.js';

/**
 * The Agent row one agent key resolved to in a run: the row's id (its identity — version numbers
 * count per lineage), the scope that won the cascade, and the row's version.
 */
export interface AgentResolution {
  id: string;
  scope: ResolvedModelConfig['scope'];
  version: number;
}

/** `Agent.id` is a UUID; anything else would make the by-id lookup throw rather than miss. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SCOPES: ReadonlySet<string> = new Set<ResolvedModelConfig['scope']>([
  'WORKFLOW_TEMPLATE',
  'CHANNEL',
  'TEAM',
  'ORGANIZATION',
  'GLOBAL',
]);

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * A run's `agentResolutions` column as a map, keeping only well-formed entries; anything
 * unreadable is no entry (and its follow-up falls back to the `agentVersions` pins).
 */
export function resolutionsOf(raw: unknown): Record<string, AgentResolution> {
  const map = asObject(raw);
  const out: Record<string, AgentResolution> = {};
  for (const [key, value] of Object.entries(map ?? {})) {
    if (key === PIN_EXECUTION_KEY) {
      continue;
    }
    const entry = asObject(value);
    if (
      entry &&
      typeof entry.id === 'string' &&
      UUID.test(entry.id) &&
      typeof entry.scope === 'string' &&
      SCOPES.has(entry.scope) &&
      Number.isInteger(entry.version) &&
      (entry.version as number) > 0
    ) {
      out[key] = {
        id: entry.id,
        scope: entry.scope as AgentResolution['scope'],
        version: entry.version as number,
      };
    }
  }
  return out;
}

/**
 * A run's `agentResolutions` for the follow-up of one execution of it (`sourceExecution`, the
 * Temporal run id the follow-up's source names). The record is used only when it names that
 * execution (`PIN_EXECUTION_KEY`); a record of another execution, or one that names none, is no
 * record, and `mismatch` says one was dropped. With no `sourceExecution` (a source written before
 * it was recorded) the record is used whatever it names, as before.
 */
export function resolutionsForExecution(
  raw: unknown,
  sourceExecution: string | null | undefined
): { resolutions: Record<string, AgentResolution>; mismatch: boolean } {
  const resolutions = resolutionsOf(raw);
  if (!sourceExecution) {
    return { mismatch: false, resolutions };
  }
  if (asObject(raw)?.[PIN_EXECUTION_KEY] === sourceExecution) {
    return { mismatch: false, resolutions };
  }
  return { mismatch: Object.keys(resolutions).length > 0, resolutions: {} };
}

/**
 * `(execution, key)` pairs this process has already seen recorded, so a run's later resolutions
 * of the same key (every LLM call resolves its agent) cost no database read. Bounded: cleared
 * wholesale when it grows past the cap, which costs at most one extra read per pair.
 */
const recorded = new Set<string>();
const RECORDED_CAP = 10_000;

/**
 * Compare-and-set attempts per record. Each lost race means another first use committed, so with
 * N keys recorded at once (a review network resolves four in parallel) every one lands within N
 * attempts; the bound only stops a map that never settles.
 */
const MAX_ATTEMPTS = 10;

/** For tests: forget which pairs were recorded. */
export function resetRecordedAgentResolutions(): void {
  recorded.clear();
}

/**
 * Record `resolution` as `agentKey`'s row for the run execution this activity belongs to, unless
 * that execution has already recorded one: the first resolution of a key in an execution is the
 * one a follow-up reproduces. A compare-and-set on the whole map, like `pinAgentRuntime`, so
 * activities recording different keys at once cannot drop each other's entry and two recording
 * the same key agree on the first.
 *
 * The map names the Temporal execution it was recorded for (`PIN_EXECUTION_KEY`), as the harness
 * profile pins do: a later execution that reuses the workflow id (the run row is created once)
 * starts the map afresh rather than inheriting the earlier execution's first uses. Outside an
 * activity, or in a workflow with no run row (an eval, a preview), nothing is recorded.
 *
 * Never throws: the record serves follow-ups, and a failure to write it (a database error, a map
 * that never settled) is logged and leaves the run to carry on; its follow-ups then fall back to
 * the `agentVersions` pins.
 */
export async function recordAgentResolution(
  agentKey: string,
  resolution: AgentResolution
): Promise<void> {
  const execution = ambientExecution();
  if (!execution) {
    return;
  }
  const memo = `${execution.workflowId}\u0000${execution.runId ?? ''}\u0000${agentKey}`;
  if (recorded.has(memo)) {
    return;
  }
  try {
    if ((await writeResolution(execution, agentKey, resolution)) === 'recorded') {
      if (recorded.size >= RECORDED_CAP) {
        recorded.clear();
      }
      recorded.add(memo);
    }
  } catch (err) {
    logWarn('could not record the agent row a run resolved; its follow-ups use the version pins', {
      agentKey,
      error: err instanceof Error ? err.message : String(err),
      workflowId: execution.workflowId,
    });
  }
}

/**
 * The CAS loop: `recorded` once the key holds a record for this execution (this one or an earlier
 * one), `no-run` when the workflow has no run row (not memoized: a row may be created later),
 * `gave-up` when the map never settled (logged).
 */
async function writeResolution(
  execution: { workflowId: string; runId?: string },
  agentKey: string,
  resolution: AgentResolution
): Promise<'recorded' | 'no-run' | 'gave-up'> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const row = await prisma.workflowRun.findUnique({
      select: { agentResolutions: true, id: true },
      where: { workflowId: execution.workflowId },
    });
    if (!row) {
      return 'no-run';
    }
    const stored = asObject(row.agentResolutions);
    // Another execution's map is that execution's record: this one starts its own.
    const foreign =
      execution.runId !== undefined &&
      stored !== null &&
      stored[PIN_EXECUTION_KEY] !== execution.runId;
    const current = foreign ? null : stored;
    if (current && agentKey in current) {
      return 'recorded';
    }
    const entry = { id: resolution.id, scope: resolution.scope, version: resolution.version };
    const { count } = await prisma.workflowRun.updateMany({
      data: {
        agentResolutions: {
          ...current,
          ...(execution.runId !== undefined ? { [PIN_EXECUTION_KEY]: execution.runId } : {}),
          [agentKey]: entry,
        } as Prisma.InputJsonObject,
      },
      where: {
        // The map as it was READ (the other execution's, when starting afresh): a lost race re-reads.
        agentResolutions: stored
          ? { equals: stored as Prisma.InputJsonObject }
          : { equals: Prisma.DbNull },
        id: row.id,
      },
    });
    if (count > 0) {
      return 'recorded';
    }
  }
  logWarn('agent resolution record kept changing underneath; not recorded', {
    agentKey,
    workflowId: execution.workflowId,
  });
  return 'gave-up';
}

/** The workflow (and Temporal run) id of the activity this runs in; undefined outside one. */
function ambientExecution(): { workflowId: string; runId?: string } | undefined {
  try {
    if (!asyncLocalStorage.getStore()) {
      return undefined;
    }
    const { workflowId, runId } = activityInfo().workflowExecution ?? {};
    if (!workflowId) {
      return undefined;
    }
    return { workflowId, ...(runId ? { runId } : {}) };
  } catch {
    return undefined;
  }
}
