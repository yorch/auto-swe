import { prisma } from '@auto-swe/shared/db';
import { currentRunningWorkflowRunId, currentTemporalRunId } from './activityContext.js';
import { logWarn } from './activityLog.js';
import { maskCredentialShapes } from './redactToken.js';

/**
 * Persistence of what an adversary reported, for measurement (`AdversaryFinding`). Recording is
 * best-effort telemetry: a failure is logged and swallowed, because a run must never fail, retry or
 * change its outcome over a statistic.
 */

export type AdversaryRuling = 'fixed' | 'not_fixed' | 'withdrawn';

export interface RecordedAdversaryFinding {
  findingId: string;
  severity: string;
  path: string;
  /** Present when the adversary named a line; lets a human-action match be as narrow as the thread. */
  line?: number | null;
  title: string;
  category?: string;
  isNew: boolean;
  verified?: boolean | null;
}

export interface RecordedAdversaryRuling {
  findingId: string;
  ruling: AdversaryRuling;
  reason?: string;
}

export interface RecordAdversaryFindingsInput {
  runId?: string;
  temporalRunId?: string;
  round: number;
  agentKey: string;
  agentVersion?: number;
  adversaryModelSpec: string;
  workerModelSpec: string;
  findings: RecordedAdversaryFinding[];
  rulings?: RecordedAdversaryRuling[];
}

export interface MarkDeliveredFindingsInput {
  runId?: string;
  temporalRunId?: string;
  deliveredRound: number;
  /**
   * Ids of findings reported in an earlier round that were still open in the delivered tree
   * (carried, ruled not fixed): their rows belong to the round that first reported them.
   */
  carriedFindingIds?: string[];
}

const MAX_TEXT = 500;
const MAX_REASON = 1_000;
const MAX_FINDINGS_PER_CALL = 200;
const RULINGS: readonly string[] = ['fixed', 'not_fixed', 'withdrawn'];

function clip(text: string, max: number): string {
  const masked = maskCredentialShapes(text);
  return masked.length > max ? `${masked.slice(0, max - 1)}…` : masked;
}

/**
 * The run row and execution a call belongs to: the ids given, else the current activity's. Null when
 * neither names both (a run with no `WorkflowRun` row, or a call outside an activity).
 */
async function resolveTarget(input: {
  runId?: string;
  temporalRunId?: string;
}): Promise<{ runId: string; temporalRunId: string } | null> {
  const temporalRunId = input.temporalRunId ?? currentTemporalRunId();
  const runId = input.runId ?? (await currentRunningWorkflowRunId());
  return runId && temporalRunId ? { runId, temporalRunId } : null;
}

/**
 * Record one review round's findings and the rulings the adversary made on the previous round's.
 * Idempotent per `(run, execution, findingId)`: a retried activity records nothing twice. Never throws.
 */
export async function recordAdversaryFindings(input: RecordAdversaryFindingsInput): Promise<void> {
  try {
    if (input.findings.length === 0 && !input.rulings?.length) {
      return;
    }
    const target = await resolveTarget(input);
    if (!target) {
      return;
    }
    const rows = input.findings.slice(0, MAX_FINDINGS_PER_CALL).map((finding) => ({
      adversaryModelSpec: input.adversaryModelSpec,
      agentKey: input.agentKey,
      agentVersion: input.agentVersion ?? null,
      category: finding.category ? clip(finding.category, 100) : null,
      findingId: finding.findingId,
      isNew: finding.isNew,
      line:
        Number.isInteger(finding.line) && (finding.line ?? 0) > 0 ? (finding.line ?? null) : null,
      path: clip(finding.path, MAX_TEXT),
      round: input.round,
      runId: target.runId,
      severity: finding.severity,
      temporalRunId: target.temporalRunId,
      title: clip(finding.title, MAX_TEXT),
      verified: finding.verified ?? null,
      workerModelSpec: input.workerModelSpec,
    }));
    if (rows.length > 0) {
      await prisma.adversaryFinding.createMany({ data: rows, skipDuplicates: true });
    }
    for (const ruling of input.rulings ?? []) {
      if (!RULINGS.includes(ruling.ruling)) {
        continue;
      }
      await prisma.adversaryFinding.updateMany({
        data: {
          ruling: ruling.ruling,
          rulingReason: ruling.reason ? clip(ruling.reason, MAX_REASON) : null,
        },
        where: {
          findingId: ruling.findingId,
          runId: target.runId,
          temporalRunId: target.temporalRunId,
        },
      });
    }
  } catch (error) {
    logWarn('adversary findings were not recorded', {
      error: error instanceof Error ? error.message : String(error),
      round: input.round,
    });
  }
}

/**
 * Mark the findings of the round whose tree the run delivered, and those carried into it still
 * open, and clear the mark on every other finding of the same execution. Never throws.
 */
export async function markDeliveredFindings(input: MarkDeliveredFindingsInput): Promise<void> {
  try {
    const target = await resolveTarget(input);
    if (!target) {
      return;
    }
    const where = { runId: target.runId, temporalRunId: target.temporalRunId };
    const carried = (input.carriedFindingIds ?? []).slice(0, MAX_FINDINGS_PER_CALL);
    await prisma.adversaryFinding.updateMany({
      data: { delivered: false },
      where: {
        ...where,
        delivered: true,
        round: { not: input.deliveredRound },
        ...(carried.length ? { findingId: { notIn: carried } } : {}),
      },
    });
    await prisma.adversaryFinding.updateMany({
      data: { delivered: true },
      where: carried.length
        ? { ...where, OR: [{ round: input.deliveredRound }, { findingId: { in: carried } }] }
        : { ...where, round: input.deliveredRound },
    });
  } catch (error) {
    logWarn('delivered adversary findings were not marked', {
      deliveredRound: input.deliveredRound,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export interface HumanReviewThreadRef {
  path: string;
  line?: number | null;
}

const MAX_THREAD_REFS = 100;

/** A finding and a thread that both name a line match when the lines are this close. */
export const HUMAN_ACTED_ON_LINE_WINDOW = 5;

/**
 * Mark the open findings (not ruled fixed or withdrawn) of one run that a person raised again in a
 * pull-request review thread. When the finding and the thread both name a line, `humanActedOn`
 * is set only within `HUMAN_ACTED_ON_LINE_WINDOW` lines; when either names none, the weaker
 * `humanActedOnFile` is set instead (the path is all there is to match). The two are disjoint
 * ("file only"): setting `humanActedOn` clears `humanActedOnFile`. The caller is a later
 * run (the feedback run), so the originating run is given by id. Idempotent; never throws.
 */
export async function markHumanActedOnFindings(input: {
  runId: string;
  /** Limits the marks to the findings one execution recorded (the pull request's run). */
  temporalRunId?: string | null;
  threads: readonly HumanReviewThreadRef[];
}): Promise<void> {
  try {
    const threads = input.threads.slice(0, MAX_THREAD_REFS);
    if (threads.length === 0) {
      return;
    }
    const candidates = await prisma.adversaryFinding.findMany({
      select: { humanActedOnFile: true, id: true, line: true, path: true },
      where: {
        humanActedOn: false,
        // A finding already fixed or withdrawn was not what the person is asking about.
        OR: [{ ruling: null }, { ruling: 'not_fixed' }],
        path: { in: [...new Set(threads.map((thread) => clip(thread.path, MAX_TEXT)))] },
        runId: input.runId,
        ...(input.temporalRunId ? { temporalRunId: input.temporalRunId } : {}),
      },
    });
    const lineIds: string[] = [];
    const fileIds: string[] = [];
    for (const finding of candidates) {
      let near = false;
      let fileOnly = false;
      for (const thread of threads) {
        if (clip(thread.path, MAX_TEXT) !== finding.path) {
          continue;
        }
        if (finding.line === null || thread.line == null) {
          fileOnly = true;
        } else if (Math.abs(finding.line - thread.line) <= HUMAN_ACTED_ON_LINE_WINDOW) {
          near = true;
        }
      }
      if (near) {
        lineIds.push(finding.id);
      } else if (fileOnly && !finding.humanActedOnFile) {
        fileIds.push(finding.id);
      }
    }
    if (lineIds.length > 0) {
      await prisma.adversaryFinding.updateMany({
        // The two marks are disjoint: `humanActedOnFile` means "the file only", so a finding the
        // line match now covers drops a file mark an earlier, line-less thread gave it.
        data: { humanActedOn: true, humanActedOnFile: false },
        where: { id: { in: lineIds } },
      });
    }
    if (fileIds.length > 0) {
      await prisma.adversaryFinding.updateMany({
        data: { humanActedOnFile: true },
        where: { id: { in: fileIds } },
      });
    }
  } catch (error) {
    logWarn('adversary findings were not linked to the human review threads', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
