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

/** How many executions' records the column keeps; recording a new one evicts the oldest. */
export const MAX_RECORDED_EXECUTIONS = 8;

/** The key a record of unknown execution (no Temporal run id in the activity) is kept under. */
const UNATTRIBUTED = '';

/**
 * The column as it is stored: `{ executions: { <temporalRunId>: { <agentKey>: entry } }, order:
 * [<temporalRunId>, oldest first] }`. A record written before executions were keyed is one flat
 * `{ __execution?: <temporalRunId>, <agentKey>: entry }` map; it reads as the single execution it
 * names (or as unattributed) and is rewritten in the keyed form on the next write.
 */
interface ExecutionRecords {
  executions: Record<string, Record<string, unknown>>;
  order: string[];
}

/**
 * Whether `map` is the keyed form: an `executions` object whose every value is an object, and an
 * `order` array of strings. A legacy flat map may hold an agent literally keyed `executions` (an
 * entry object) but never an `order` array, so it is not misread as the keyed form.
 */
function isKeyedForm(
  map: Record<string, unknown>
): map is { executions: Record<string, unknown>; order: string[] } {
  const executions = asObject(map.executions);
  return (
    executions !== null &&
    Object.values(executions).every((value) => asObject(value) !== null) &&
    Array.isArray(map.order) &&
    map.order.every((id) => typeof id === 'string')
  );
}

/** JSON `null`, an array or a scalar is no record at all, as a missing column is. */
function executionRecordsOf(raw: unknown): ExecutionRecords {
  const map = asObject(raw);
  if (!map) {
    return { executions: {}, order: [] };
  }
  if (isKeyedForm(map)) {
    const keyed = map.executions;
    const executions: Record<string, Record<string, unknown>> = {};
    for (const [id, value] of Object.entries(keyed)) {
      const entries = asObject(value);
      if (entries) {
        executions[id] = entries;
      }
    }
    const listed = map.order.filter((id) => id in executions);
    // An execution the order forgot is older than every listed one.
    const unlisted = Object.keys(executions).filter((id) => !listed.includes(id));
    return { executions, order: [...unlisted, ...new Set(listed)] };
  }
  const { [PIN_EXECUTION_KEY]: owner, ...entries } = map;
  const id = typeof owner === 'string' && owner ? owner : UNATTRIBUTED;
  return Object.keys(entries).length === 0
    ? { executions: {}, order: [] }
    : { executions: { [id]: entries }, order: [id] };
}

/** One execution's flat map, keeping only well-formed entries. */
function wellFormed(map: Record<string, unknown> | undefined): Record<string, AgentResolution> {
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
 * A run's `agentResolutions` column as a map of its most recent execution's record, keeping only
 * well-formed entries; anything unreadable is no entry (and its follow-up falls back to the
 * `agentVersions` pins).
 */
export function resolutionsOf(raw: unknown): Record<string, AgentResolution> {
  const { executions, order } = executionRecordsOf(raw);
  const latest = order.at(-1);
  return latest === undefined ? {} : wellFormed(executions[latest]);
}

/**
 * A run's `agentResolutions` for the follow-up of one execution of it (`sourceExecution`, the
 * Temporal run id the follow-up's source names). The column keeps the records of the last
 * `MAX_RECORDED_EXECUTIONS` executions, so the source's own record is read even after a later
 * execution (a re-run reusing the workflow id) recorded its own. A source that names an execution
 * with no record (evicted, or one that recorded nothing) gets none, and `mismatch` says records of
 * other executions exist. With no `sourceExecution` (a source written before it was recorded) the
 * most recent record is used, as before.
 */
export function resolutionsForExecution(
  raw: unknown,
  sourceExecution: string | null | undefined
): { resolutions: Record<string, AgentResolution>; mismatch: boolean } {
  if (!sourceExecution) {
    return { mismatch: false, resolutions: resolutionsOf(raw) };
  }
  const { executions } = executionRecordsOf(raw);
  if (sourceExecution in executions) {
    return { mismatch: false, resolutions: wellFormed(executions[sourceExecution]) };
  }
  return {
    mismatch: Object.values(executions).some((map) => Object.keys(wellFormed(map)).length > 0),
    resolutions: {},
  };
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
 * The column keeps one record per Temporal execution (`executionRecordsOf`), the last
 * `MAX_RECORDED_EXECUTIONS` of them: a later execution that reuses the workflow id (the run row is
 * created once) starts its own record rather than inheriting the earlier execution's first uses,
 * and does not erase it, so a follow-up of the earlier execution still reproduces it. Outside an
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
 * The CAS loop: `recorded` once the key holds a record for this execution, `no-run` when the
 * workflow has no run row (not memoized: a row may be created later), `gave-up` when the map
 * never settled (logged).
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
    const records = executionRecordsOf(row.agentResolutions);
    const id = execution.runId ?? UNATTRIBUTED;
    const mine = records.executions[id];
    if (mine && agentKey in mine) {
      return 'recorded';
    }
    const entry = { id: resolution.id, scope: resolution.scope, version: resolution.version };
    // This execution moves to the newest end; the oldest beyond the cap are dropped.
    const order = [...records.order.filter((other) => other !== id), id];
    const executions = { ...records.executions, [id]: { ...mine, [agentKey]: entry } };
    for (const evicted of order.splice(0, Math.max(0, order.length - MAX_RECORDED_EXECUTIONS))) {
      delete executions[evicted];
    }
    const { count } = await prisma.workflowRun.updateMany({
      data: { agentResolutions: { executions, order } as Prisma.InputJsonObject },
      where: {
        // The column as it was READ, whatever its shape: a lost race re-reads. A null read is
        // either a database NULL or a JSON `null`, so it matches both; an array or a scalar (no
        // record, overwritten here) is matched as itself, so the write lands instead of failing
        // every attempt and giving up.
        agentResolutions:
          row.agentResolutions === null || row.agentResolutions === undefined
            ? { equals: Prisma.AnyNull }
            : { equals: row.agentResolutions as Prisma.InputJsonValue },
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
