import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { prisma } from '@auto-swe/shared/db';
import {
  ADVERSARY_MAX_FINDINGS,
  ADVERSARY_SEVERITIES,
  type AdversaryFinding,
  type AdversaryRuling,
  type AgentRunAdversaryOutcome,
  type AgentRunAdversaryRound,
  type AgentRunAdversaryTests,
} from '@auto-swe/shared/lib/agentRun';
import { putArtifact } from '@auto-swe/shared/lib/artifactStore';
import { executorImageFor } from '@auto-swe/shared/lib/executorImage';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { ADVERSARY_TOOL_IDS, buildAdversaryTools } from '../agents/adversaryTools.js';
import { currentRunningWorkflowRunId } from '../lib/activityContext.js';
import { logWarn } from '../lib/activityLog.js';
import { recordAdversaryFindings } from '../lib/adversaryFindings.js';
import type { AgentTracer } from '../lib/agentTracer.js';
import { ciLogInjectionMatches, redactCiLog } from '../lib/ciLogGuard.js';
import type { ResolvedAgent } from '../lib/config/agentResolver.js';
import type { AgentTools } from '../lib/config/agentSpec.js';
import type { ResolveCtx } from '../lib/config/types.js';
import { throwIfActivityCancelled, withHeartbeat } from '../lib/execUtils.js';
import { readTreePatch, TreePatchTooLargeError } from '../lib/pauseSnapshot.js';
import { maskCredentialShapes } from '../lib/redactToken.js';
import { resolveRepoGateCommands, workspaceConfigReader } from '../lib/repoConfigResolver.js';
import { shellQuote } from '../lib/shellQuote.js';
import {
  type AdversaryGrounding,
  type AdversaryReview,
  type AdversaryToolGrant,
  keepMostSevere,
  outcomeRulings,
  type ReviewExtras,
  reviewDiffWithAdversary,
  verifyWithAdversary,
} from './agentRunAdversary.js';
import {
  ARCHIVE_MIN_TIME_MS,
  archiveSetup,
  offlineInstall,
  restoreSetupArchive,
  SETUP_MARKER,
  type SetupArchive,
} from './agentRunSetupArchive.js';
import { gateCommandFor } from './gateCommand.js';
import { restoreProtectedTests } from './protectedTests.js';
import { createWorkspace, type Workspace } from './workspace.js';

/**
 * The review loop's grounding and bookkeeping for an agent run's adversary, one round at a time:
 *
 * - each reviewed round's tree is captured as a binary patch against the run's base commit (and
 *   stored as an `agent_run.adversary_round` artifact), so the best round can be delivered;
 * - with `adversaryRunTests`, the repository's test command (resolved from trusted configuration:
 *   the connection's and the base commit's) runs on a fresh review copy of the round's change, set
 *   up at the base and with its test files restored to the base, and the redacted, screened output
 *   grounds the review; a failure adds a HIGH finding;
 * - with `adversaryTools`, the review calls and the verifier get read-only tools over another
 *   review copy of the change, one no code ever runs in;
 * - every finding gets a stable id, the next review rules on the blocking ones it carried, and with
 *   `adversaryVerify` one more call must confirm each new CRITICAL or HIGH finding;
 * - each round is recorded for measurement (`recordAdversaryFindings`).
 *
 * Review copies are ordinary (untrusted) workspaces: the test copy runs the change's code, so it
 * keeps the deployment's sandbox runtime, and only the delivery workspace is ever `trusted`. Both are
 * cloned at the base commit with egress `blocked` (the test copy's setup runs at the base, under
 * `workspace.setupEgressPolicy`, before the lock), and the agent's container is never read except
 * for its patch. Extra work
 * starts only while the activity has the time for it and is otherwise skipped and labelled.
 */

/** Bytes of one round's patch the loop keeps; a larger tree is reviewed but not kept or copied. */
const ROUND_PATCH_MAX_BYTES = 20 * 1024 * 1024;
/** Where the round's patch is staged in the agent's container, beside the checkout. */
const ROUND_STAGING_DIR = '/workspace/.adversary-round';
/** Characters of test output the review sees: the head and the tail. */
export const TEST_OUTPUT_CHARS = 10_000;
/** Longest test run. */
const TEST_MAX_MS = 10 * 60_000;
/** Time kept, past any extra work, for the reviews, the delivery gate and the push. */
const DELIVERY_RESERVE_MS = 20 * 60_000;
/** Least time a test run is started with: its copy is set up first, which can take minutes. */
const TEST_MIN_MS = 5 * 60_000;
/** Least time a test run's command is started with, once its copy is set up. */
const TEST_RUN_MIN_MS = 60_000;
/** Characters of a failed run's output kept for the next revision prompt. */
const REVISION_TEST_OUTPUT_CHARS = 6_000;
/** Least time tool-using calls or the verifier are started with. */
const CALL_MIN_MS = 2 * 60_000;
/** Severities as a finding sorts: most severe first. */
const RANK: Record<AdversaryFinding['severity'], number> = {
  CRITICAL: 0,
  HIGH: 1,
  LOW: 3,
  MEDIUM: 2,
};

const HARDENED_GIT =
  'GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git ' +
  '-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null ' +
  '-c core.autocrlf=false -c commit.gpgsign=false';

function isBlocking(f: Pick<AdversaryFinding, 'severity'>): boolean {
  return f.severity === 'CRITICAL' || f.severity === 'HIGH';
}

/**
 * Milliseconds the activity has left for extra work, after {@link DELIVERY_RESERVE_MS}; undefined
 * outside an activity or without a start-to-close timeout (no limit known).
 */
export function extraWorkTimeLeftMs(now: number = Date.now()): number | undefined {
  try {
    const info = Context.current().info;
    if (!info.startToCloseTimeoutMs) {
      return undefined;
    }
    return (
      info.currentAttemptScheduledTimestampMs +
      info.startToCloseTimeoutMs -
      DELIVERY_RESERVE_MS -
      now
    );
  } catch {
    return undefined;
  }
}

/** One round's tree, as a patch against the base. */
export interface RoundPatch {
  body: Buffer;
  sha256: string;
}

/**
 * The agent container's working tree as a binary patch against `baseSha`, or null when it could
 * not be read whole (too large, git failed). Best effort: the review does not depend on it.
 */
export async function captureRoundPatch(
  agentWs: Workspace,
  baseSha: string
): Promise<{ patch: RoundPatch | null; reason?: string }> {
  try {
    const body = await readTreePatch(agentWs, baseSha, {
      maxBytes: ROUND_PATCH_MAX_BYTES,
      stagingDir: ROUND_STAGING_DIR,
    });
    return { patch: { body, sha256: createHash('sha256').update(body).digest('hex') } };
  } catch (err) {
    return {
      patch: null,
      reason: err instanceof TreePatchTooLargeError ? 'too_large' : 'unreadable',
    };
  }
}

/**
 * Apply `patch` to a checkout that is exactly at `baseSha` (a review copy, or the agent's
 * container after a reset). Hardened git: no hooks, no fsmonitor, no attributes, no system or
 * global config. `git apply` itself refuses a path under `.git` or beyond a symbolic link.
 */
export async function applyRoundPatch(
  ws: Pick<Workspace, 'exec' | 'execStdin'>,
  baseSha: string,
  patch: RoundPatch
): Promise<void> {
  const head = (await ws.exec(`${HARDENED_GIT} rev-parse HEAD`)).trim();
  if (head !== baseSha) {
    throw new Error('The checkout is not at the base commit of the round’s change.');
  }
  if (patch.body.length > 0) {
    await ws.execStdin(`${HARDENED_GIT} apply --binary --index --whitespace=nowarn -`, patch.body);
  }
}

/**
 * Put round `patch` back into the agent's container before delivery: stray processes stopped, the
 * checkout reset to the base, the patch applied, and the tree read back and compared with it by
 * digest. Delivery then imports and gates this tree exactly as it would the last one. Throws a
 * non-retryable `AGENT_RUN_ROUND_RESTORE_FAILED` when the tree cannot be made to match: the
 * container then holds neither round reliably, so nothing is delivered from it.
 */
export async function restoreRoundTree(
  agentWs: Workspace,
  baseSha: string,
  patch: RoundPatch
): Promise<void> {
  try {
    await agentWs.killStrays?.();
    await agentWs.exec(
      `${HARDENED_GIT} reset -q --hard ${shellQuote(baseSha)} && ${HARDENED_GIT} clean -fdq`,
      { timeoutMs: 300_000 }
    );
    await applyRoundPatch(agentWs, baseSha, patch);
    const back = await readTreePatch(agentWs, baseSha, {
      maxBytes: ROUND_PATCH_MAX_BYTES,
      stagingDir: ROUND_STAGING_DIR,
    });
    if (createHash('sha256').update(back).digest('hex') !== patch.sha256) {
      throw new Error('digest mismatch');
    }
  } catch {
    throwIfActivityCancelled();
    throw ApplicationFailure.nonRetryable(
      'The tree of the best-reviewed round could not be restored for delivery.',
      'AGENT_RUN_ROUND_RESTORE_FAILED'
    );
  }
}

/** The order of two rounds by how they reviewed: negative when `a` is better. Later wins ties. */
export function compareRoundScores(
  a: { round: number; findings: AdversaryFinding[]; testsFailed: boolean },
  b: { round: number; findings: AdversaryFinding[]; testsFailed: boolean }
): number {
  const key = (r: typeof a) => [
    r.findings.filter((f) => f.severity === 'CRITICAL').length,
    r.findings.filter((f) => f.severity === 'HIGH').length,
    r.testsFailed ? 1 : 0,
    r.findings.filter((f) => f.severity === 'MEDIUM').length,
  ];
  const ka = key(a);
  const kb = key(b);
  for (let i = 0; i < ka.length; i++) {
    const d = (ka[i] ?? 0) - (kb[i] ?? 0);
    if (d !== 0) {
      return d;
    }
  }
  return b.round - a.round;
}

/**
 * The review's findings after the rulings on what it carried: a carried finding ruled `fixed`, or
 * `withdrawn` with a reason, is dropped; any other (`not_fixed`, a withdrawal without a reason, no
 * ruling at all) stays, marked not new. The test finding is dropped only on a withdrawal with a
 * reason. Returns the kept findings and the effective ruling on every id that needed one.
 */
export function applyRulings(args: {
  carried: AdversaryFinding[];
  testFinding?: AdversaryFinding;
  rulings: AdversaryRuling[];
}): { kept: AdversaryFinding[]; rulings: AdversaryRuling[] } {
  const given = new Map(args.rulings.map((r) => [r.id, r]));
  const kept: AdversaryFinding[] = [];
  const effective: AdversaryRuling[] = [];
  const rule = (f: AdversaryFinding, carried: boolean) => {
    const r = f.id ? given.get(f.id) : undefined;
    const withdrawn = r?.ruling === 'withdrawn' && Boolean(r.reason?.trim());
    const fixed = carried && r?.ruling === 'fixed';
    if (f.id) {
      effective.push(
        withdrawn || fixed
          ? (r as AdversaryRuling)
          : {
              id: f.id,
              ruling: 'not_fixed',
              ...(r?.reason ? { reason: r.reason } : !r ? { reason: 'no ruling given' } : {}),
            }
      );
    }
    if (!withdrawn && !fixed) {
      kept.push(carried ? { ...f, isNew: false } : f);
    }
  };
  for (const f of args.carried) {
    rule(f, true);
  }
  if (args.testFinding) {
    rule(args.testFinding, false);
  }
  return { kept, rulings: effective };
}

/** Everything one review round decided. */
export interface RoundResult {
  /** CRITICAL and HIGH findings left: what the next revision gets, and what approval refuses. */
  blocking: AdversaryFinding[];
  costUsd: number;
  chunks: number;
  /** The round's findings, most severe first, bounded, with ids. */
  findings: AdversaryFinding[];
  modelApproved: boolean;
  record: AgentRunAdversaryRound;
  rulings: AdversaryRuling[];
  summary: string;
  /** The worker's final text this round reviewed (already redacted and capped by the caller). */
  text: string;
  /** A failed test run's screened output, for the next revision prompt beside its finding. */
  testOutput?: { findingId: string; command: string; output: string };
  truncatedFindings?: number;
  truncatedBlockingFindings?: number;
}

export interface ReviewSessionArgs {
  adversary: ResolvedAgent;
  /** The agent that runs the verifier pass, when the version names one; else the adversary. */
  verifier?: ResolvedAgent;
  grounding?: AdversaryGrounding;
  /** Reviews the plan allows; the trees are captured only when there can be more than one. */
  rounds: number;
  ctx: ResolveCtx;
  tracer: AgentTracer;
  task: string;
  baseSha: string;
  baseBranch: string;
  branch: string;
  authedCloneUrl: string;
  repo: Parameters<typeof executorImageFor>[0] & {
    id: string;
    detectedStack?: unknown;
    teamId: string | null;
    /** `Connection.setup`, which overrides the base commit's `.auto-swe/setup.yml`. */
    setup?: unknown;
  };
  maxReviewedDiffChars: number;
  maxToolOutputChars: number;
  /** `agentRun.adversaryMaxSteps`. */
  adversaryMaxSteps: number;
  /** The worker agent, its version and model, for measurement. */
  workerKey: string;
  workerVersion?: number;
  workerModelSpec: string;
  /**
   * Blocking findings carried into the first review here (a run resumed in revision round
   * `startRound`). One saved before findings had ids is given `f<startRound − 1>-<n>`.
   */
  carried?: AdversaryFinding[];
  startRound?: number;
  /** Milliseconds left for extra work; defaults to the activity's ({@link extraWorkTimeLeftMs}). */
  timeLeftMs?: () => number | undefined;
}

/** The adversary review of one agent run, round by round. {@link destroy} it in a `finally`. */
export class AdversaryReviewSession {
  private carried: AdversaryFinding[];
  private readCopy: Workspace | undefined;
  private readonly results = new Map<number, RoundResult>();
  /** The best-scored round so far; a null patch is a round whose tree could not be kept. */
  private best: { round: number; patch: RoundPatch | null; testsFailed: boolean } | undefined;
  /** The round whose tree was delivered, once {@link chooseDelivery} decided. */
  private delivered: number | undefined;
  private lastReviewed: number | undefined;
  private readonly records: AgentRunAdversaryRound[] = [];
  private runId: string | undefined | null = null;
  /**
   * What setup installed at the base, archived on the first test copy when more than one review
   * may run: `ready` for the later rounds to extract, or why each round sets up instead.
   */
  private setupArchive:
    | { state: 'ready'; archive: SetupArchive }
    | { state: 'unavailable'; note: string }
    | undefined;
  /** A failure on an extracted copy was confirmed by a fresh setup once; later ones are trusted. */
  private archiveConfirmed = false;

  constructor(private readonly a: ReviewSessionArgs) {
    const prior = Math.max(1, (a.startRound ?? 2) - 1);
    this.carried = (a.carried ?? [])
      .filter(isBlocking)
      .map((f, i) => (f.id ? f : { ...f, id: `f${prior}-${i + 1}` }));
  }

  private timeLeft(): number {
    return (this.a.timeLeftMs ?? extraWorkTimeLeftMs)() ?? Number.POSITIVE_INFINITY;
  }

  private async currentRunId(): Promise<string | undefined> {
    if (this.runId === null) {
      try {
        this.runId = await currentRunningWorkflowRunId();
      } catch {
        this.runId = undefined;
      }
    }
    return this.runId;
  }

  /**
   * A fresh review copy: a checkout of the base commit with egress `blocked`, not `trusted` (the
   * test copy runs the change's code, so it keeps the sandbox runtime). `setup`: `run`, the
   * repository's setup runs first, at the base, under `workspace.setupEgressPolicy`; `archive`, the
   * same, and what it wrote is then archived for the later rounds ({@link archiveSetup}); `reuse`,
   * no setup, the archive is extracted instead. The round's change is applied only after any of
   * them, so nothing of the change runs during setup.
   */
  private async reviewCopy(
    patch: RoundPatch,
    opts: { commit: boolean; setup: 'none' | 'run' | 'archive' | 'reuse' }
  ): Promise<Workspace> {
    const runsSetup = opts.setup === 'run' || opts.setup === 'archive';
    const ws = await createWorkspace(
      this.a.authedCloneUrl,
      this.a.branch,
      this.a.baseBranch,
      executorImageFor(this.a.repo),
      this.a.baseSha,
      undefined,
      {
        detectedStack: this.a.repo.detectedStack,
        egressPolicy: 'blocked',
        teamId: this.a.repo.teamId,
        ...(runsSetup
          ? {
              repoSetup: {
                connectionId: this.a.repo.id,
                ...(opts.setup === 'archive' ? { defer: true } : {}),
                field: this.a.repo.setup ?? null,
                recordBlockers: false,
              },
            }
          : {}),
      }
    );
    try {
      if (opts.setup === 'archive') {
        // The marker first: everything setup writes after it is what the archive carries.
        await ws.exec(`touch ${SETUP_MARKER}`);
        await ws.runSetup?.();
        await ws.finishSetup?.();
        await this.archiveFrom(ws);
      } else if (opts.setup === 'reuse' && this.setupArchive?.state === 'ready') {
        await restoreSetupArchive(ws, this.setupArchive.archive, { timeLeftMs: this.timeLeft() });
      }
      await applyRoundPatch(ws, this.a.baseSha, patch);
      if (opts.commit) {
        await ws.exec(
          `${HARDENED_GIT} -c user.name=auto-swe -c user.email=review@auto-swe.invalid commit --allow-empty --no-verify -q -m 'adversary review copy'`
        );
      }
      return ws;
    } catch (err) {
      await ws.destroy();
      throw err;
    }
  }

  /** Archive what setup wrote in `ws`, once per session; a failure leaves per-round setup. */
  private async archiveFrom(ws: Workspace): Promise<void> {
    if (this.timeLeft() < ARCHIVE_MIN_TIME_MS + TEST_MIN_MS) {
      // Too little time for a later round to use it: no archive, and each round sets up.
      this.setupArchive = { note: 'archive_time', state: 'unavailable' };
      this.a.tracer.addActivityEvent({
        name: 'agent_run.adversary_setup_archive',
        outputJson: { status: 'archive_time' },
      });
      return;
    }
    try {
      const archived = await archiveSetup(ws, { timeLeftMs: this.timeLeft() });
      this.setupArchive =
        'tooLarge' in archived
          ? { note: 'archive_too_large', state: 'unavailable' }
          : { archive: archived, state: 'ready' };
    } catch (err) {
      throwIfActivityCancelled();
      logWarn('agent run adversary setup archive unavailable; setting up each round', {
        error: err instanceof Error ? err.message : String(err),
      });
      this.setupArchive = { note: 'archive_unavailable', state: 'unavailable' };
    }
    this.a.tracer.addActivityEvent({
      name: 'agent_run.adversary_setup_archive',
      outputJson:
        this.setupArchive.state === 'ready'
          ? { bytes: this.setupArchive.archive.bytes, status: 'ready' }
          : { status: this.setupArchive.note },
    });
  }

  /** The archive no longer stands for setup: drop it, and set up every later round. */
  private async dropArchive(note: string): Promise<void> {
    if (this.setupArchive?.state === 'ready') {
      await rm(this.setupArchive.archive.dir, { force: true, recursive: true }).catch(
        () => undefined
      );
    }
    this.setupArchive = { note, state: 'unavailable' };
  }

  /**
   * The repository's test command on a fresh review copy, set up at the base, whose test files
   * are the base's. With more than one review, setup runs once, on the first copy, and later copies
   * extract its archive instead; a run that fails on an extracted copy is run again on a copy set up
   * afresh (time allowing), and when that one passes the archive is dropped for the rest of the run.
   */
  private async runTests(
    patch: RoundPatch,
    round: number
  ): Promise<{ tests: AgentRunAdversaryTests; output?: string }> {
    const first = await this.runTestsOnce(patch, false, round);
    if (
      first.tests.setup !== 'reused' ||
      first.tests.status !== 'failed' ||
      first.tests.deps?.status === 'deps_missing' ||
      this.archiveConfirmed ||
      this.timeLeft() < TEST_MIN_MS
    ) {
      return first;
    }
    const again = await this.runTestsOnce(patch, true, round);
    if (again.tests.status === 'passed') {
      await this.dropArchive('archive_distrusted');
      return { ...again, tests: { ...again.tests, setupNote: 'archive_distrusted' } };
    }
    if (again.tests.status === 'failed') {
      // A fresh setup fails as the extracted copy did: the archive stands for setup, and a later
      // round's failure on it is not run twice.
      this.archiveConfirmed = true;
      return again;
    }
    return first;
  }

  /**
   * One test run: the command from trusted configuration (`gateCommandFor` with the connection's
   * commands and the base's `.auto-swe/gates.yml`), a changed manifest installed offline first,
   * the output redacted and cut to its head and tail. Setup time counts against the extra-work
   * budget: a copy whose setup leaves too little time runs nothing. The copy runs the change's
   * code, so it is destroyed as soon as the command returns.
   */
  private async runTestsOnce(
    patch: RoundPatch,
    freshSetup: boolean,
    round: number
  ): Promise<{ tests: AgentRunAdversaryTests; output?: string }> {
    let ws: Workspace | undefined;
    let setup: NonNullable<AgentRunAdversaryTests['setup']> = 'per_round';
    try {
      if (!freshSetup && this.setupArchive?.state === 'ready') {
        try {
          ws = await this.reviewCopy(patch, { commit: true, setup: 'reuse' });
          setup = 'reused';
        } catch (err) {
          throwIfActivityCancelled();
          logWarn('agent run adversary setup archive not restored; setting up this round', {
            error: err instanceof Error ? err.message : String(err),
          });
          await this.dropArchive('archive_unavailable');
        }
      }
      ws ??= await this.reviewCopy(patch, {
        commit: true,
        // Archived only when a later round can still extract it.
        setup:
          !freshSetup && round < this.a.rounds && this.setupArchive === undefined
            ? 'archive'
            : 'run',
      });
      const setupNote =
        setup === 'per_round' && this.setupArchive?.state === 'unavailable'
          ? this.setupArchive.note
          : undefined;
      const labels = { setup, ...(setupNote ? { setupNote } : {}) };
      const head = (await ws.exec(`${HARDENED_GIT} rev-parse HEAD`)).trim();
      await restoreProtectedTests(ws, {
        baseBranch: this.a.baseBranch,
        baseSha: this.a.baseSha,
        branch: this.a.branch,
        headSha: head,
      });
      // A changed manifest or lockfile, installed with the network already blocked. After the
      // restore: a build file or package-manager plugin is the change's code, and runs here.
      const deps = await offlineInstall(ws, {
        baseSha: this.a.baseSha,
        detectedStack: this.a.repo.detectedStack,
        git: HARDENED_GIT,
        timeLeftMs: this.timeLeft() - TEST_RUN_MIN_MS,
      });
      // Nothing the install left running may touch the tree while the tests run.
      await ws.killStrays?.();
      const fileCommands = await resolveRepoGateCommands(workspaceConfigReader(ws));
      const row = await prisma.connection.findUnique({
        select: { gateCommands: true },
        where: { id: this.a.repo.id },
      });
      const command = gateCommandFor(
        'runTests',
        undefined,
        { detectedStack: this.a.repo.detectedStack, gateCommands: row?.gateCommands },
        fileCommands
      );
      if (!command) {
        return { tests: { status: 'no_command', ...labels } };
      }
      // Setup took its share of the budget; what is left bounds the command.
      const timeLeft = this.timeLeft();
      if (timeLeft < TEST_RUN_MIN_MS) {
        return {
          tests: { command: command.slice(0, 500), reason: 'time', status: 'skipped', ...labels },
        };
      }
      const started = Date.now();
      const timeoutMs = Math.max(30_000, Math.min(TEST_MAX_MS, timeLeft - TEST_RUN_MIN_MS / 2));
      const r = await ws.execCapture(command, { timeoutMs });
      const durationMs = Date.now() - started;
      const passed = r.exitCode === 0 && !r.signal;
      const raw = `${r.stdout}\n${r.stderr}${r.signal ? `\nStopped by ${r.signal}` : ''}`;
      // A reused copy holds what setup wrote with secrets its own workspace never saw: the
      // archiving workspace's redaction scrubs those.
      const archiveRedact =
        setup === 'reused' && this.setupArchive?.state === 'ready'
          ? this.setupArchive.archive.redact
          : undefined;
      const own = ws.redact ? ws.redact(raw) : raw;
      const output = capHeadTail(
        maskCredentialShapes(redactCiLog(archiveRedact ? archiveRedact(own) : own)),
        TEST_OUTPUT_CHARS
      );
      return {
        output,
        tests: {
          command: command.slice(0, 500),
          durationMs,
          status: passed ? 'passed' : 'failed',
          ...labels,
          ...(deps ? { deps } : {}),
        },
      };
    } catch (err) {
      if (err instanceof ApplicationFailure && err.type === 'BUDGET_EXCEEDED') {
        throw err;
      }
      throwIfActivityCancelled();
      logWarn('agent run adversary test run unavailable', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { tests: { reason: 'unavailable', status: 'skipped' } };
    } finally {
      await ws?.destroy();
    }
  }

  /** The read-only copy for tools, reset to the base and given this round's change. */
  private async readCopyFor(patch: RoundPatch): Promise<Workspace> {
    if (this.readCopy) {
      try {
        await this.readCopy.exec(
          `${HARDENED_GIT} reset -q --hard ${shellQuote(this.a.baseSha)} && ${HARDENED_GIT} clean -fdqx`
        );
        await applyRoundPatch(this.readCopy, this.a.baseSha, patch);
        return this.readCopy;
      } catch {
        await this.readCopy.destroy().catch(() => undefined);
        this.readCopy = undefined;
      }
    }
    this.readCopy = await this.reviewCopy(patch, { commit: false, setup: 'none' });
    return this.readCopy;
  }

  /**
   * One review round of the worker's current tree: capture it, ground the review, review, rule,
   * verify, record. A refusal (`ApplicationFailure`) from a review call is thrown as is; any other
   * failure of the review itself is thrown for the caller to treat as `adversary_error`.
   */
  async review(args: {
    round: number;
    agentWs: Workspace;
    diff: string;
    text: string;
  }): Promise<RoundResult> {
    const { round } = args;
    const g = this.a.grounding;
    const skipped: string[] = [];
    let costUsd = 0;

    // The round's tree, when a later choice or a review copy needs it.
    const needPatch = this.a.rounds > 1 || g?.runTests === true || g?.tools === true;
    const captured = needPatch
      ? await captureRoundPatch(args.agentWs, this.a.baseSha)
      : { patch: null as RoundPatch | null };
    const patch = captured.patch;
    let artifactId: string | undefined;
    if (patch && this.a.rounds > 1) {
      artifactId = await this.storePatch(patch, round);
    }

    // Tests on a review copy.
    let tests: AgentRunAdversaryTests | undefined;
    let testsExtra: ReviewExtras['tests'];
    let testFinding: AdversaryFinding | undefined;
    if (g?.runTests) {
      const left = this.timeLeft();
      if (!patch) {
        tests = { reason: 'unavailable', status: 'skipped' };
      } else if (left < TEST_MIN_MS) {
        tests = { reason: 'time', status: 'skipped' };
      } else {
        const ran = await this.runTests(patch, round);
        tests = ran.tests;
        if (ran.tests.status === 'passed' || ran.tests.status === 'failed') {
          const depsMissing = ran.tests.deps?.status === 'deps_missing';
          const screened = await screenTestOutput(ran.output ?? '');
          // The adversary is told the run lacked what the change added, so it can tell a missing
          // package from broken code.
          const output = depsMissing
            ? `[platform note: the change touches a manifest or lockfile and its dependencies could not be installed offline from what setup cached, so a failure may come from a missing package]\n${screened}`
            : screened;
          const findingId = `f${round}-t`;
          testsExtra = {
            command: ran.tests.command ?? '',
            output,
            status: ran.tests.status,
            ...(ran.tests.status === 'failed'
              ? { findingId, ...(depsMissing ? { severity: 'MEDIUM' as const } : {}) }
              : {}),
          };
          if (ran.tests.status === 'failed') {
            testFinding = {
              category: 'tests',
              detail: `The repository’s test command, run by the platform on a copy of this change set up at the base commit and with the base commit’s test files, failed${ran.tests.durationMs !== undefined ? ` after ${Math.round(ran.tests.durationMs / 1000)} s` : ''}.`,
              id: findingId,
              isNew: true,
              // A run that lacked the change's own dependencies says less about the change.
              ...(depsMissing
                ? {
                    note: 'The change’s dependencies could not be installed offline (deps_missing), so this failure counts as MEDIUM.',
                    severity: 'MEDIUM' as const,
                  }
                : { severity: 'HIGH' as const }),
              title: 'The repository’s tests fail with this change',
            };
          }
        }
      }
      this.a.tracer.addActivityEvent({
        name: 'agent_run.adversary_tests',
        outputJson: { round, ...tests },
      });
      if (tests.status === 'skipped') {
        skipped.push(`tests: ${tests.reason}`);
      }
    }

    // Read-only tools over another review copy, no code ever run in it.
    let grant: AdversaryToolGrant | undefined;
    if (g?.tools) {
      if (!patch) {
        skipped.push('tools: unavailable');
      } else if (this.timeLeft() < CALL_MIN_MS) {
        skipped.push('tools: time');
      } else {
        try {
          const copy = await this.readCopyFor(patch);
          grant = {
            maxSteps: this.a.adversaryMaxSteps,
            selfRecording: new Set(ADVERSARY_TOOL_IDS),
            tools: buildAdversaryTools(
              copy,
              this.a.tracer,
              this.a.maxToolOutputChars
            ) as unknown as AgentTools,
          };
        } catch (err) {
          throwIfActivityCancelled();
          logWarn('agent run adversary tools unavailable', {
            error: err instanceof Error ? err.message : String(err),
          });
          skipped.push('tools: unavailable');
        }
      }
    }

    // An earlier round's test finding is settled by this round's own test run, not by a ruling.
    const testsRan = tests?.status === 'passed' || tests?.status === 'failed';
    const carried = this.carried.filter(
      (c) => !(testsRan && c.category === 'tests' && c.id?.endsWith('-t'))
    );
    let review: AdversaryReview;
    try {
      review = await reviewDiffWithAdversary({
        adversary: this.a.adversary,
        ctx: this.a.ctx,
        diff: args.diff,
        extras: {
          ...(carried.length ? { carried } : {}),
          ...(testsExtra ? { tests: testsExtra } : {}),
        },
        ...(grant ? { grant } : {}),
        hardMaxChars: this.a.maxReviewedDiffChars,
        round,
        task: this.a.task,
        text: args.text,
        tracer: this.a.tracer,
      });
    } finally {
      this.lastReviewed = undefined;
    }
    costUsd += review.costUsd;

    // Ids, then the rulings on what was carried and on the test finding.
    const fresh: AdversaryFinding[] = review.verdict.findings.map((f, i) => ({
      ...f,
      id: `f${round}-${i + 1}`,
      isNew: true,
    }));
    const ruled = applyRulings({
      carried,
      rulings: review.verdict.rulings ?? [],
      ...(testFinding ? { testFinding } : {}),
    });

    // The verifier: one more call must confirm each new CRITICAL or HIGH finding.
    let verify: AgentRunAdversaryRound['verify'];
    let verifySteps = 0;
    const toVerify = fresh.filter(isBlocking);
    if (g?.verify && toVerify.length > 0) {
      if (this.timeLeft() < CALL_MIN_MS) {
        verify = { skipped: 'time' };
        skipped.push('verify: time');
      } else {
        try {
          const v = await verifyWithAdversary({
            adversary: this.a.verifier ?? this.a.adversary,
            ctx: this.a.ctx,
            diff: args.diff,
            extras: testsExtra ? { tests: testsExtra } : undefined,
            findings: toVerify,
            ...(grant ? { grant } : {}),
            round,
            task: this.a.task,
            text: args.text,
            tracer: this.a.tracer,
          });
          costUsd += v.costUsd;
          verifySteps = v.steps ?? 0;
          let downgraded = 0;
          let confirmed = 0;
          for (let i = 0; i < fresh.length; i++) {
            const f = fresh[i] as AdversaryFinding;
            if (!isBlocking(f) || !f.id) {
              continue;
            }
            const answer = v.confirmed.get(f.id);
            if (answer === false) {
              downgraded += 1;
              fresh[i] = {
                ...f,
                note: `Reported as ${f.severity}; the verifier did not confirm it.`,
                severity: 'MEDIUM',
                verified: false,
              };
            } else if (answer === true) {
              confirmed += 1;
              fresh[i] = { ...f, verified: true };
            }
            // An id the verifier left out keeps its severity and stays unverified.
          }
          verify = { confirmed, downgraded };
        } catch (err) {
          if (err instanceof ApplicationFailure) {
            throw err;
          }
          throwIfActivityCancelled();
          // A verifier that failed keeps every finding as reported.
          logWarn('agent run adversary verifier failed; keeping the findings', {
            error: err instanceof Error ? err.message : String(err),
            round,
          });
          this.a.tracer.addActivityEvent({
            error: err instanceof Error ? err.message : String(err),
            name: 'agent_run.adversary_verify',
            outputJson: { round },
          });
          verify = { skipped: 'error' };
        }
      }
    }

    const all = [...ruled.kept, ...fresh].sort((x, y) => RANK[x.severity] - RANK[y.severity]);
    const bounded = keepMostSevere(all, ADVERSARY_MAX_FINDINGS);
    const findings = bounded.kept;
    const blocking = findings.filter(isBlocking);
    const counts = Object.fromEntries(ADVERSARY_SEVERITIES.map((s) => [s, 0])) as Record<
      AdversaryFinding['severity'],
      number
    >;
    for (const f of findings) {
      counts[f.severity] += 1;
    }
    const toolSteps = grant ? (review.steps ?? 0) + verifySteps : undefined;
    const record: AgentRunAdversaryRound = {
      blocking: blocking.length,
      counts,
      modelApproved: review.verdict.approved,
      round,
      ...(tests ? { tests } : {}),
      ...(toolSteps !== undefined ? { toolSteps } : {}),
      ...(verify ? { verify } : {}),
      ...(skipped.length ? { skipped } : {}),
    };
    const truncatedFindings = (review.verdict.truncatedFindings ?? 0) + bounded.dropped;
    const truncatedBlocking =
      (review.verdict.truncatedBlockingFindings ?? 0) + bounded.droppedBlocking;
    const result: RoundResult = {
      blocking,
      chunks: review.chunks ?? 1,
      costUsd,
      findings,
      modelApproved: review.verdict.approved,
      record,
      rulings: ruled.rulings,
      summary: review.verdict.summary,
      text: args.text,
      ...(testFinding && testsExtra && blocking.some((f) => f.id === testFinding?.id)
        ? {
            testOutput: {
              command: testsExtra.command,
              findingId: testFinding.id as string,
              output: capHeadTail(testsExtra.output, REVISION_TEST_OUTPUT_CHARS),
            },
          }
        : {}),
      ...(truncatedFindings > 0 ? { truncatedFindings } : {}),
      ...(truncatedBlocking > 0 ? { truncatedBlockingFindings: truncatedBlocking } : {}),
    };
    this.results.set(round, result);
    this.records.push(record);
    this.carried = blocking;
    this.lastReviewed = round;
    // Every round is scored, kept tree or not: one whose tree could not be kept can still be the
    // best, and then the tree in the agent's container (the last) is delivered, never an earlier
    // round that scored worse.
    const candidate = {
      findings,
      round,
      // A failure counts however it is labelled: the change decides whether its install misses.
      testsFailed: tests?.status === 'failed',
    };
    const prior = this.best ? this.results.get(this.best.round) : undefined;
    if (
      !this.best ||
      !prior ||
      compareRoundScores(candidate, {
        findings: prior.findings,
        round: this.best.round,
        testsFailed: this.best.testsFailed,
      }) <= 0
    ) {
      this.best = { patch, round, testsFailed: candidate.testsFailed };
    }
    this.a.tracer.addActivityEvent({
      name: 'agent_run.adversary_round',
      outputJson: {
        ...record,
        ...(artifactId ? { artifactId } : {}),
        ...(patch
          ? { patchBytes: patch.body.length }
          : captured.reason
            ? { patch: captured.reason }
            : {}),
        rulings: ruled.rulings.map((r) => ({ id: r.id, ruling: r.ruling })),
      },
    });
    await recordAdversaryFindings({
      adversaryModelSpec: this.a.adversary.model.spec,
      agentKey: this.a.workerKey,
      ...(this.a.workerVersion !== undefined ? { agentVersion: this.a.workerVersion } : {}),
      findings: findings
        .filter((f) => f.isNew !== false && f.id)
        .map((f) => ({
          findingId: f.id as string,
          isNew: true,
          path: f.path ?? '',
          ...(f.line !== undefined ? { line: f.line } : {}),
          severity: f.severity,
          title: f.title,
          ...(f.category ? { category: f.category } : {}),
          verified: f.verified ?? null,
        })),
      round,
      rulings: ruled.rulings.map((r) => ({
        findingId: r.id,
        ruling: r.ruling,
        ...(r.reason ? { reason: r.reason } : {}),
      })),
      workerModelSpec: this.a.workerModelSpec,
    });
    return result;
  }

  /** The worker changed the tree since the last review: no round is the current tree any more. */
  treeChanged(): void {
    this.lastReviewed = undefined;
  }

  /** Store a round's patch as an artifact of the run; best effort. */
  private async storePatch(patch: RoundPatch, round: number): Promise<string | undefined> {
    const runId = await this.currentRunId();
    if (!runId || patch.body.length === 0) {
      return undefined;
    }
    try {
      const ref = await withHeartbeat(
        'agent run: storing the reviewed tree',
        putArtifact({
          body: patch.body,
          contentType: 'application/octet-stream',
          kind: 'agent_run.adversary_round',
          runId,
        })
      );
      return ref.id;
    } catch (err) {
      logWarn('agent run round tree not stored', {
        error: err instanceof Error ? err.message : String(err),
        round,
      });
      return undefined;
    }
  }

  /**
   * Before delivery: when the agent's tree is the last reviewed round and an earlier round whose
   * tree was kept reviewed better, restore that round's tree into the agent's container (delivery
   * then imports and gates it as usual) and return it. The last tree is read first, to fall back
   * on: when it cannot be read, nothing is restored; when the restore fails, the last tree is put
   * back and delivered, labelled (`fallback`); only when that fails too does the run fail
   * (`AGENT_RUN_ROUND_RESTORE_FAILED`). Returns undefined when the tree was not reviewed as it is
   * (the worker stopped mid-revision).
   */
  async chooseDelivery(agentWs: Workspace): Promise<
    | (RoundResult & {
        round: number;
        fallback?: NonNullable<AgentRunAdversaryOutcome['deliveryFallback']>;
      })
    | undefined
  > {
    const last = this.lastReviewed;
    if (last === undefined) {
      return undefined;
    }
    const lastResult = { ...(this.results.get(last) as RoundResult), round: last };
    const best = this.best;
    if (!best?.patch || best.round === last) {
      this.delivered = last;
      return lastResult;
    }
    throwIfActivityCancelled();
    const current = await captureRoundPatch(agentWs, this.a.baseSha);
    const fallBack = (
      fallback: NonNullable<AgentRunAdversaryOutcome['deliveryFallback']>
    ): typeof lastResult & { fallback: typeof fallback } => {
      this.delivered = last;
      this.a.tracer.addActivityEvent({
        name: 'agent_run.adversary_delivered_round',
        outputJson: { bestRound: best.round, deliveredRound: last, fallback, lastRound: last },
      });
      return { ...lastResult, fallback };
    };
    if (!current.patch) {
      return fallBack('tree_unavailable');
    }
    try {
      await restoreRoundTree(agentWs, this.a.baseSha, best.patch);
    } catch (err) {
      if (!(err instanceof ApplicationFailure && err.type === 'AGENT_RUN_ROUND_RESTORE_FAILED')) {
        throw err;
      }
      logWarn('agent run best round not restored; putting the last round back', {
        bestRound: best.round,
        lastRound: last,
      });
      await restoreRoundTree(agentWs, this.a.baseSha, current.patch);
      return fallBack('restore_failed');
    }
    this.delivered = best.round;
    const result = this.results.get(best.round) as RoundResult;
    this.a.tracer.addActivityEvent({
      name: 'agent_run.adversary_delivered_round',
      outputJson: { deliveredRound: best.round, lastRound: last },
    });
    return { ...result, round: best.round };
  }

  /**
   * The outcome fields this session adds: the rounds, the grounding, and the rulings of the
   * delivered round (of the last reviewed one before delivery is decided), redacted.
   */
  outcomeFields(): Pick<AgentRunAdversaryOutcome, 'grounding' | 'rounds' | 'rulings'> {
    const g = this.a.grounding;
    const round = this.delivered ?? this.records.at(-1)?.round;
    const rulings = round !== undefined ? (this.results.get(round)?.rulings ?? []) : [];
    return {
      ...(g ? { grounding: { runTests: g.runTests, tools: g.tools, verify: g.verify } } : {}),
      ...(this.records.length ? { rounds: [...this.records] } : {}),
      ...(rulings.length ? { rulings: outcomeRulings(rulings) } : {}),
    };
  }

  async destroy(): Promise<void> {
    await this.readCopy?.destroy().catch(() => undefined);
    this.readCopy = undefined;
    if (this.setupArchive?.state === 'ready') {
      await rm(this.setupArchive.archive.dir, { force: true, recursive: true }).catch(
        () => undefined
      );
      this.setupArchive = undefined;
    }
  }
}

/** `text` cut to `max` characters: its head and its tail, the cut marked. */
export function capHeadTail(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const head = Math.floor(max * 0.4);
  const tail = max - head;
  return `${text.slice(0, head)}\n[… ${text.length - max} characters of test output left out …]\n${text.slice(text.length - tail)}`;
}

/**
 * Test output as the review may read it: screened like a CI log for prompt-injection phrasing. A
 * match, or a scan that could not complete, withholds the output (the status still counts).
 */
export async function screenTestOutput(output: string): Promise<string> {
  try {
    const scan = await ciLogInjectionMatches(output);
    if (scan.matches.length === 0 && !scan.incomplete) {
      return output;
    }
  } catch {
    // fall through: a scan that cannot run cannot say the output is clean
  }
  return '(The test output is withheld: it matched a prompt-injection pattern, or could not be screened.)';
}
