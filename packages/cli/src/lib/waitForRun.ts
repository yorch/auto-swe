import {
  isTerminalWorkflowRunStatus,
  type WorkflowRunDetail,
  type WorkflowRunSummary,
} from '@auto-swe/shared/types/api';
import { apiRequest } from './api.js';
import type { CliEnv } from './env.js';
import { sleep } from './time.js';

/** Exit codes of `workflows run --wait`. 0 and 1 keep their usual meaning; 2 is the code
 * `runs tail` already uses for a run that ended in failure. */
export const WAIT_EXIT = {
  cancelled: 3,
  failed: 2,
  noWrite: 4,
  success: 0,
  timedOut: 1,
} as const;

export const DEFAULT_WAIT_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * Parse a duration such as `90`, `90s`, `15m` or `2h` to milliseconds. A bare number is seconds,
 * like the other `--timeout` flags. Returns `'invalid'` for anything else or a value of zero.
 */
export function parseDuration(raw: string): number | 'invalid' {
  const m = /^(\d+)(s|m|h)?$/.exec(raw.trim());
  if (!m) {
    return 'invalid';
  }
  const n = Number(m[1]);
  const unit = m[2] ?? 's';
  const ms = n * (unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : 1000);
  return ms > 0 && Number.isSafeInteger(ms) ? ms : 'invalid';
}

export interface WaitOptions {
  /** Test seam: the clock. */
  now?: () => number;
  /** First poll delay; it grows by half each poll up to `maxIntervalMs`. */
  intervalMs?: number;
  maxIntervalMs?: number;
  timeoutMs: number;
}

/** A run that finished SUCCESS but whose policy-gated write was declined or not performed. */
export function finishedWithoutWriting(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) {
    return false;
  }
  const r = result as Record<string, unknown>;
  return r.written === false && r.approved === false;
}

/**
 * Poll until the work request's run row exists, then until that run is terminal, printing one
 * line per status change to stdout. Returns the process exit code (see {@link WAIT_EXIT}).
 *
 * The row is written once the worker picks the launch up, so it is matched on the Temporal
 * workflow id the launch returned: a re-run reuses the work request, and until its own row
 * appears the newest row for the request is the previous run.
 */
export async function waitForWorkRequestRun(
  env: CliEnv,
  launch: { temporalWorkflowId: string; workRequestId: string },
  opts: WaitOptions
): Promise<number> {
  const now = opts.now ?? Date.now;
  const deadline = now() + opts.timeoutMs;
  const maxInterval = opts.maxIntervalMs ?? 10_000;
  let interval = opts.intervalMs ?? 2000;
  const timedOut = (what: string, runId?: string): number => {
    process.stderr.write(
      `workflows run: timed out waiting for ${what}.` +
        (runId ? ` The run keeps going; follow it with: auto-swe runs tail ${runId}\n` : '\n')
    );
    return WAIT_EXIT.timedOut;
  };

  let runId: string | undefined;
  while (!runId) {
    const rows = await apiRequest<WorkflowRunSummary[]>(
      env,
      'GET',
      `/api/v1/workflow-runs?limit=20&workRequestId=${launch.workRequestId}`
    );
    runId = rows.find((r) => r.workflowId === launch.temporalWorkflowId)?.id;
    if (runId) {
      break;
    }
    if (now() >= deadline) {
      return timedOut(
        `the run to start; check: auto-swe runs list --work-request-id=${launch.workRequestId}`
      );
    }
    await sleep(interval);
    interval = Math.min(maxInterval, Math.round(interval * 1.5));
  }
  process.stdout.write(`Run ${runId} started.\n`);

  let last = '';
  for (;;) {
    const detail = await apiRequest<WorkflowRunDetail>(
      env,
      'GET',
      `/api/v1/workflow-runs/${runId}`
    );
    if (detail.status !== last) {
      last = detail.status;
      process.stdout.write(`[${detail.status}]\n`);
    }
    if (isTerminalWorkflowRunStatus(detail.status)) {
      return outcome(detail);
    }
    if (now() >= deadline) {
      return timedOut('the run to finish', runId);
    }
    await sleep(interval);
    interval = Math.min(maxInterval, Math.round(interval * 1.5));
  }
}

function outcome(detail: WorkflowRunDetail): number {
  if (detail.status === 'SUCCESS') {
    if (finishedWithoutWriting(detail.result)) {
      process.stdout.write(
        'Finished without writing: the write was declined, so nothing was changed.\n'
      );
      return WAIT_EXIT.noWrite;
    }
    return WAIT_EXIT.success;
  }
  if (detail.status === 'SKIPPED') {
    process.stdout.write('Run skipped: there was nothing to do.\n');
    return WAIT_EXIT.success;
  }
  const failed = [...detail.steps].reverse().find((s) => s.error);
  process.stderr.write(`Run ${detail.status}${failed?.error ? `:\n${failed.error}\n` : '\n'}`);
  return detail.status === 'CANCELLED' ? WAIT_EXIT.cancelled : WAIT_EXIT.failed;
}
