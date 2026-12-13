import type { EvalMemoryMode } from '@auto-swe/shared';
import {
  type EvalMemoryContext,
  evalLessonRecall,
  loadEvalCorpus,
  verifyEvalCorpus,
} from '../lib/evalLessonRecall.js';
/**
 * Offline eval harness (docs/evals.md §3).
 *
 * Orchestrates a candidate-vs-baseline comparison over a frozen benchmark:
 * for each case it obtains a binary floor outcome (golden test pass/fail) under
 * both arms, persists per-case `EvalResult` rows, and computes the paired,
 * error-barred regression verdict (evalStats). It writes the `EvalRun` summary
 * and marks the run SUCCESS / REGRESSION, or INCONCLUSIVE when no case was
 * flake-screened and so none could be scored.
 *
 * The per-case execution (provision a fixture at its pinned SHA, run the
 * candidate/baseline implementer, run the golden test) is the expensive
 * Docker + LLM boundary — it is injected as `deps.runCase` so this orchestration
 * is deterministic and unit-testable. `runCaseDefault` (the real path) provisions
 * the fixture, runs the version-pinned implementer in a TDD loop, and scores the
 * golden test; infrastructure errors throw (marking the run FAILED) rather than
 * scoring a false 0.
 */

import { prisma } from '@auto-swe/shared/db';
import { resolveWorkflowDefaults } from '@auto-swe/shared/lib/systemConfig';
import type { ImplementerRuntimeKind } from '@auto-swe/shared/types/api';
import { ApplicationFailure } from '@temporalio/activity';
import { runImplementerTurn } from '../agents/implementerRuntime.js';
import {
  buildImplementerTurnRunner,
  type ImplementerTurnRunner,
} from '../agents/implementerRuntimeSelect.js';
import { IMPLEMENTER_SYSTEM_PROMPT } from '../agents/prompts.js';
import { persistActivityTrace, withEvalRunTraces } from '../lib/activityContext.js';
import { logWarn } from '../lib/activityLog.js';
import { AgentTracer } from '../lib/agentTracer.js';
import { parseAgentRef } from '../lib/config/agentRef.js';
import { resolveAgent } from '../lib/config/agentResolver.js';
import type { ResolveCtx } from '../lib/config/types.js';
import { assertBudgetAvailable } from '../lib/costTracking.js';
import { recordEvalResult } from '../lib/evalCapture.js';
import { startDatasetScreen } from '../lib/evalScreenStart.js';
import { type PairedOutcome, regressionVerdict } from '../lib/evalStats.js';
import { recordRunFinalized } from '../lib/metrics.js';
import { withRunlessCapScale } from '../lib/runlessBudget.js';
import { evalRunAttributedTeamId, ownerOfDataset, withSpendOwner } from '../lib/spendOwner.js';
import { evalWorkspaceImageFor } from './evalWorkspaceImage.js';
import { createWorkspace, type Workspace } from './workspace.js';

export interface EvalCaseRow {
  id: string;
  repoUrl: string;
  baselineSha: string;
  goldenTest: string;
  /** The toolchain the case runs on (`EvalCase.stack`); absent or null is node. */
  stack?: string | null;
  tags: string[];
  input: unknown; // EvalCase.input (Json) — task/prompt payload for the implementer
  /** The owning dataset's team; null for a GLOBAL dataset. */
  teamId?: string | null;
  /** The repository whose setup secrets the case's setup reads (`EvalDataset.setupSecretsConnectionId`). */
  setupSecretsConnectionId?: string | null;
}

/** A case as the harness loads it: with its flake-screen state, which decides whether it is scored. */
export interface HarnessCaseRow extends EvalCaseRow {
  /** The reference passed every run of its flake screen. */
  flakeScreened: boolean;
  /** Runs of the last flake screen; 0 when the case was never screened. */
  flakeRuns: number;
}

/**
 * Set on every run's summary: the cases the harness did not score because they
 * are not flake-screened — never screened yet, or screened and failed (a flaky
 * or never-passing reference).
 */
export interface UnscreenedCasesSummary {
  neverScreened: number;
  neverScreenedCaseIds: string[];
  screenFailed: number;
  screenFailedCaseIds: string[];
}

export interface HarnessInput {
  candidateMemoryMode?: EvalMemoryMode;
  baselineMemoryMode?: EvalMemoryMode;
  corpusHash?: string | null;
  evalRunId: string;
  datasetId: string;
  candidateRef: string;
  baselineRef: string;
  /**
   * Per-side implementer runtime override. Absent or null, the side runs on
   * what its agent resolves to in the dataset's scope: the Agent's own
   * `runtime`, else `workspace.implementerRuntime`.
   */
  candidateRuntime?: ImplementerRuntimeKind | null;
  baselineRuntime?: ImplementerRuntimeKind | null;
}

/** One arm of one case: its floor outcome and the runtime that produced it. */
export interface CaseOutcome {
  lessonExposureCount?: number;
  /** 1 when the golden test passed, 0 when it did not. */
  score: 0 | 1;
  /** The implementer runtime the arm actually ran on. */
  runtime: ImplementerRuntimeKind;
}

export interface HarnessDeps {
  /** Resolve the dataset's cases; only the flake-screened ones are scored. */
  loadCases: (datasetId: string) => Promise<HarnessCaseRow[]>;
  /** Run one case under one arm (agent ref, optional runtime override). */
  runCase: (
    caseRow: EvalCaseRow,
    ref: string,
    runtime?: ImplementerRuntimeKind,
    memoryMode?: EvalMemoryMode
  ) => Promise<CaseOutcome>;
  /** Persist one normalized signal (defaults to the real capture writer). */
  record?: typeof recordEvalResult;
  /** Finalize the EvalRun row. */
  finalize?: (evalRunId: string, status: string, summary: unknown) => Promise<void>;
  /**
   * Start (or join) the dataset's flake screen. Called when the run finds
   * never-screened cases, so a dataset whose screen never started — cases that
   * predate screening, a start lost to a Temporal outage — screens itself.
   */
  startScreen?: (datasetId: string) => Promise<void>;
}

async function defaultLoadCases(datasetId: string): Promise<HarnessCaseRow[]> {
  // Quarantined cases (stale references — see re-validation in docs/evals.md) are excluded from the
  // gate so a dataset that has rotted doesn't fail candidates for non-agent reasons. Unscreened
  // cases are loaded so the run can report them; `runEvalHarness` skips them.
  return prisma.evalCase
    .findMany({
      select: {
        baselineSha: true,
        dataset: { select: { setupSecretsConnectionId: true, teamId: true } },
        flakeRuns: true,
        flakeScreened: true,
        goldenTest: true,
        id: true,
        input: true,
        repoUrl: true,
        stack: true,
        tags: true,
      },
      where: { datasetId, quarantined: false },
    })
    .then((rows) =>
      rows.map(({ dataset, ...r }) => ({
        ...r,
        setupSecretsConnectionId: dataset?.setupSecretsConnectionId ?? null,
        teamId: dataset?.teamId ?? null,
      }))
    );
}

/** Split loaded cases into the scored (flake-screened) ones and the report of the rest. */
function partitionScreened(loaded: HarnessCaseRow[]): {
  cases: HarnessCaseRow[];
  unscreened: UnscreenedCasesSummary;
} {
  const neverScreenedCaseIds: string[] = [];
  const screenFailedCaseIds: string[] = [];
  const cases: HarnessCaseRow[] = [];
  for (const c of loaded) {
    if (c.flakeScreened) {
      cases.push(c);
    } else if (c.flakeRuns === 0) {
      neverScreenedCaseIds.push(c.id);
    } else {
      screenFailedCaseIds.push(c.id);
    }
  }
  return {
    cases,
    unscreened: {
      neverScreened: neverScreenedCaseIds.length,
      neverScreenedCaseIds,
      screenFailed: screenFailedCaseIds.length,
      screenFailedCaseIds,
    },
  };
}

async function defaultFinalize(evalRunId: string, status: string, summary: unknown): Promise<void> {
  // `endedAt: null`: a run is finalized once, so the verdict is counted once.
  const { count } = await prisma.evalRun
    .updateMany({
      data: { endedAt: new Date(), status, summary: summary as object },
      where: { endedAt: null, id: evalRunId },
    })
    .catch(() => ({ count: 0 }));
  if (count > 0) {
    recordRunFinalized(status, 'eval');
  }
}

/**
 * Runs the implementer at the agent version specified by `ref` against the
 * frozen fixture, then checks `goldenTest`. Scores 1 when the golden test
 * passes within the workflow-defaults eval-iteration cap, 0 when it
 * consistently fails, and reports the implementer runtime the arm ran on.
 *
 * A `0` means a genuine floor failure (the agent's code did not make the golden
 * test pass). Infrastructure/config errors — Docker provisioning, agent/model
 * resolution, MCP, LLM transport — are NOT scored as 0: they THROW so the
 * harness marks the whole EvalRun FAILED rather than silently recording a false
 * regression (or, if both arms fail symmetrically, a false "no regression").
 * This is the RFC §9 rule: report infra failures separately from quality
 * failures, never let them poison the headline metric.
 *
 * `ref` format: `"<agentKey>"` (float to latest active) or
 * `"<agentKey>@<version>"` (pin exact version). The version pin flows into
 * model, system prompt, skills, and tool selection via `resolveAgent`.
 *
 * `scope` is the dataset's tenant (its team and organization). Every setting and
 * Agent row resolves in it, so a TEAM or ORGANIZATION override — the runtime,
 * the step budget, the agent version itself — is what the eval grades, as it
 * is what that tenant's production runs get. Omitted, the case resolves at
 * GLOBAL scope, which is right only for a GLOBAL dataset.
 *
 * `runtime` is the eval run's override for this side. It enters as pins, the
 * tiers a production run's own pins occupy: the agent's per-run runtime pin
 * (`ctx.agentRuntimes`), which wins over the Agent version's own `runtime`, and
 * the run pin of `workspace.implementerRuntime`. `buildImplementerTurnRunner`
 * still chooses through `resolveAgentRuntime`; nothing skips it. Omitted, the arm
 * runs on what the dataset's scope resolves: the Agent's own runtime, else the
 * setting.
 */
export async function runCaseDefault(
  caseRow: EvalCaseRow,
  ref: string,
  scope: Pick<ResolveCtx, 'orgId' | 'teamId'> = {},
  runtime?: ImplementerRuntimeKind,
  memory?: EvalMemoryContext
): Promise<CaseOutcome> {
  const parsed = parseAgentRef(ref);
  const ctx: ResolveCtx = {
    ...(scope.teamId ? { teamId: scope.teamId } : {}),
    ...(scope.orgId ? { orgId: scope.orgId } : {}),
    ...(parsed.version !== undefined ? { agentVersions: { [parsed.key]: parsed.version } } : {}),
    ...(runtime
      ? {
          agentRuntimes: { [parsed.key]: runtime },
          pinnedSettings: { 'workspace.implementerRuntime': runtime },
        }
      : {}),
  };

  // Attempt cap comes from the DB-backed workflow defaults (falls back to 3).
  // Resolved once per case-arm — not a hot path (each iteration is a Docker +
  // LLM boundary).
  const maxEvalIterations = (await resolveWorkflowDefaults()).maxEvalIterations;

  // Every implementer run in the harness is traced like any other (tool calls,
  // responses, test runs) and goes through `assertBudgetAvailable` /
  // `recordLlmUsage`. An eval workflow has no `ActiveWorkflow` ledger row and no
  // run, so both hold it to the runless cap (`workflow.runlessMax*Tokens`, scaled
  // by the dataset's case count in `runEvalHarness`), summed over the whole eval
  // execution from its trace rows.
  const tracer = new AgentTracer();
  const recall = memory ? evalLessonRecall(memory, caseRow.id, ref, tracer) : undefined;
  let workspace: Workspace | undefined;
  let turns: ImplementerTurnRunner | undefined;
  try {
    workspace = await createWorkspace(
      caseRow.repoUrl,
      'eval-candidate',
      'main',
      evalWorkspaceImageFor(caseRow.stack),
      caseRow.baselineSha,
      undefined,
      {
        // allowTeamSecrets is false: a dataset's `setupSecretsConnectionId` is set by whoever can
        // edit the dataset (an ORG_ADMIN may link a repository of another team), so an eval run
        // must read only that repository's own setup secrets, never the team's granted ones.
        repoSetup: {
          allowTeamSecrets: false,
          connectionId: caseRow.setupSecretsConnectionId ?? null,
          field: null,
        },
        teamId: scope.teamId ?? caseRow.teamId ?? null,
      }
    );

    // Built exactly as production builds it (`buildImplementerTurnRunner`), so the
    // eval grades what a run gets: the runtime the setting chooses, the tool keys
    // with persona narrowing, the skills, the MCP binding with its headers and
    // private-network opt-in (for a case whose dataset names a team; a GLOBAL dataset has no team
    // to own the connection, so it binds none), and the step and tool-output budgets — an eval run
    // under different conditions than production is not measuring production.
    // Chosen once for the whole case: a runtime that resumes its session across
    // iterations must not be rebuilt per iteration.
    const lessonBlock = recall
      ? await recall.prompt(
          typeof caseRow.input === 'string' ? caseRow.input : JSON.stringify(caseRow.input)
        )
      : '';
    turns = await buildImplementerTurnRunner({
      agentKey: parsed.key,
      ctx,
      tracer,
      workspace,
      ...(recall?.tools.length ? { evalLessonTools: recall.tools } : {}),
    });
    // A pin the resolver did not honour would grade the wrong runtime under the
    // requested one's name.
    if (runtime && turns.kind !== runtime) {
      throw ApplicationFailure.nonRetryable(
        `Eval asked for the '${runtime}' implementer runtime, but '${turns.kind}' was built.`,
        'EVAL_RUNTIME_MISMATCH'
      );
    }
    // The model spec the turn is priced at and the version's own system prompt.
    const resolved = await resolveAgent(parsed.key, ctx);

    const systemPrompt =
      turns.systemPrompt(resolved.model.systemPrompt ?? IMPLEMENTER_SYSTEM_PROMPT) + lessonBlock;
    const taskDescription =
      typeof caseRow.input === 'string' ? caseRow.input : JSON.stringify(caseRow.input);

    let lastTestOutput = '';
    for (let i = 0; i < maxEvalIterations; i++) {
      const userMessage = JSON.stringify({
        description: taskDescription,
        iteration: i,
        ...(i > 0 ? { previousTestOutput: lastTestOutput.slice(-4000) } : {}),
      });
      const usageEvent = `llm.eval.${parsed.key}.iteration_${i}`;
      await assertBudgetAvailable(usageEvent);
      await runImplementerTurn({
        agent: turns.agent,
        boundModelSpec: turns.boundModelSpec,
        context: { caseId: caseRow.id, iteration: i, ref, runtime: turns.kind },
        role: parsed.key,
        runtime: turns.runtime,
        system: systemPrompt,
        tracer,
        usageEvent,
        user: userMessage,
      });

      const testStart = Date.now();
      const gt = await workspace.execCapture(caseRow.goldenTest);
      tracer.addActivityEvent({
        durationMs: Date.now() - testStart,
        inputJson: { caseId: caseRow.id, iteration: i, ref, runtime: turns.kind },
        name: 'eval.golden_test',
        outputJson: { exitCode: gt.exitCode, passed: gt.exitCode === 0 },
      });
      // Feed both streams back — test/lint runners print failure detail (stack
      // traces, assertion diffs, compiler errors) to stderr, so stdout alone
      // gives the next iteration an empty repair signal.
      lastTestOutput = [gt.stdout, gt.stderr].filter(Boolean).join('\n');
      if (gt.exitCode === 0) {
        return {
          runtime: turns.kind,
          score: 1,
          ...(recall ? { lessonExposureCount: Number(recall.exposed) } : {}),
        };
      }
    }
    return {
      runtime: turns.kind,
      score: 0,
      ...(recall ? { lessonExposureCount: Number(recall.exposed) } : {}),
    };
  } finally {
    await turns?.close();
    // Always — a case that threw is exactly the one whose trace is needed.
    await persistActivityTrace(tracer, parsed.key);
    await workspace?.destroy();
  }
}

/**
 * Set on a run's summary when a budget stopped it before every case ran: the
 * verdict covers only the `completedCases` that did. `reason` is `budget` for
 * the runless cap, `org_budget` when the organization's monthly USD cap refused
 * the next call, and `team_budget` when the dataset's team's monthly cap did.
 */
export interface PartialRunSummary {
  reason: 'budget' | 'org_budget' | 'team_budget';
  /** The `BUDGET_EXCEEDED` message that stopped the run. */
  error: string;
  completedCases: number;
  totalCases: number;
  /** Cases with no paired outcome — the one the budget stopped, and every one after it. */
  notRunCaseIds: string[];
}

/**
 * Set on the summary of an INCONCLUSIVE run: the dataset had cases, but none
 * flake-screened, so no case was scored and there is no verdict.
 */
export interface InconclusiveRunSummary {
  reason: 'unscreened';
  /** Cases never screened: a screen is running or due, and they count once it passes. */
  awaitingScreen: number;
  /** Cases whose screen failed: they count only after an admin re-screen passes. */
  screenFailed: number;
}

const isBudgetExceeded = (err: unknown) =>
  err instanceof ApplicationFailure && err.type === 'BUDGET_EXCEEDED';

/** Which monthly USD cap raised a `BUDGET_EXCEEDED`; undefined for the runless cap. */
const budgetCapOf = (err: unknown) =>
  err instanceof ApplicationFailure
    ? (err.details?.[0] as { cap?: unknown } | undefined)?.cap
    : undefined;

const partialReason = (err: unknown): PartialRunSummary['reason'] => {
  const cap = budgetCapOf(err);
  return cap === 'organization' ? 'org_budget' : cap === 'team' ? 'team_budget' : 'budget';
};

/**
 * Run the harness. Persists per-case rows + the run verdict; returns the
 * RegressionVerdict for the caller (CLI exit code / nightly gate).
 *
 * The whole execution shares one runless cap, scaled by the case count. When it
 * runs out part-way, the cases already paired still carry a verdict: the run
 * finishes over them with `summary.partial` set, rather than failing and
 * discarding paid-for work. Once the cap is spent no later case could run, so
 * the harness stops there. A budget stop before any case completed, and any
 * other error, still fails the run.
 */
export async function runEvalHarness(input: HarnessInput, deps: HarnessDeps) {
  const record = deps.record ?? recordEvalResult;
  const finalize = deps.finalize ?? defaultFinalize;
  const memorySummary = {
    baselineMode: input.baselineMemoryMode ?? 'OFF',
    candidateMode: input.candidateMemoryMode ?? 'OFF',
    corpusHash: input.corpusHash ?? null,
    exposureCounts: { baseline: 0, candidate: 0 },
  };
  // A case whose reference was never screened, or failed its screen, is not
  // scored: a flaky floor would move the verdict for reasons that are not the agent's.
  const { cases, unscreened } = partitionScreened(await deps.loadCases(input.datasetId));
  if (unscreened.neverScreened > 0 && deps.startScreen) {
    // Best-effort: the run scores what is screened now either way, and the
    // re-validation sweep screens what this start misses.
    await deps.startScreen(input.datasetId).catch((err: unknown) => {
      logWarn('eval: could not start the flake screen of unscreened cases', {
        datasetId: input.datasetId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  const unscored = unscreened.neverScreened + unscreened.screenFailed;
  if (cases.length === 0 && unscored > 0) {
    // Nothing is screened yet, so there is nothing to compare: neither a pass nor a
    // failure of the candidate. Typically a new dataset, or one whose screen has not finished.
    const inconclusive: InconclusiveRunSummary = {
      awaitingScreen: unscreened.neverScreened,
      reason: 'unscreened',
      screenFailed: unscreened.screenFailed,
    };
    await finalize(input.evalRunId, 'INCONCLUSIVE', {
      inconclusive,
      memory: memorySummary,
      summary: `inconclusive: no case is flake-screened yet — ${inconclusive.awaitingScreen} await screening, ${inconclusive.screenFailed} failed their screen`,
      unscreened,
    });
    return regressionVerdict([]);
  }

  return withRunlessCapScale(cases.length, async () => {
    const pairs: PairedOutcome[] = [];
    // Every runtime each side actually ran on: one, unless the setting changed
    // between cases of a side that has no override.
    const runtimes = { baseline: new Set<string>(), candidate: new Set<string>() };
    let partial: PartialRunSummary | undefined;
    for (const [index, c] of cases.entries()) {
      // Settled, not `all`: an arm that fails must not leave the other running
      // (and spending) unobserved.
      const [baselineArm, candidateArm] = await Promise.allSettled([
        deps.runCase(
          c,
          input.baselineRef,
          input.baselineRuntime ?? undefined,
          input.baselineMemoryMode
        ),
        deps.runCase(
          c,
          input.candidateRef,
          input.candidateRuntime ?? undefined,
          input.candidateMemoryMode
        ),
      ]);
      if (baselineArm.status === 'rejected' || candidateArm.status === 'rejected') {
        const reasons = [baselineArm, candidateArm].flatMap((a) =>
          a.status === 'rejected' ? [a.reason] : []
        );
        // An infrastructure error outranks a budget stop: it is not a budget fact.
        const failure = reasons.find((r) => !isBudgetExceeded(r)) ?? reasons[0];
        if (!isBudgetExceeded(failure) || pairs.length === 0) {
          throw failure;
        }
        partial = {
          completedCases: pairs.length,
          error: failure instanceof Error ? failure.message : String(failure),
          notRunCaseIds: cases.slice(index).map((r) => r.id),
          reason: partialReason(failure),
          totalCases: cases.length,
        };
        break;
      }
      const baseline = baselineArm.value;
      const candidate = candidateArm.value;
      memorySummary.exposureCounts.baseline += baseline.lessonExposureCount ?? 0;
      memorySummary.exposureCounts.candidate += candidate.lessonExposureCount ?? 0;
      pairs.push({
        baseline: baseline.score,
        candidate: candidate.score,
        caseId: c.id,
        tags: c.tags,
      });
      runtimes.baseline.add(baseline.runtime);
      runtimes.candidate.add(candidate.runtime);

      // Record the candidate's floor outcome as the gate signal for this run, with
      // the runtime each arm ran on: the candidate's in its own column, the
      // baseline's beside it so a paired case reads whole from one row.
      await record({
        caseId: c.id,
        evalRunId: input.evalRunId,
        metadata: { baselineRuntime: baseline.runtime, tags: c.tags },
        passed: candidate.score === 1,
        runtime: candidate.runtime,
        scorer: 'gate:runTests',
        scoreType: 'BOOLEAN',
        source: 'GATE',
        value: candidate.score,
      });
    }

    const verdict = regressionVerdict(pairs);
    await finalize(input.evalRunId, verdict.regression ? 'REGRESSION' : 'SUCCESS', {
      byTag: verdict.byTag,
      memory: memorySummary,
      overall: verdict.overall,
      runtimes: { baseline: [...runtimes.baseline], candidate: [...runtimes.candidate] },
      summary: verdict.summary,
      unscreened,
      ...(partial ? { partial } : {}),
    });
    return verdict;
  });
}

export const _defaults = { defaultFinalize, defaultLoadCases };

/**
 * Write the run's governance team once, before any case runs, so every security event its cases
 * record reaches that team's Governance tab. A run that already carries a team keeps it. Best
 * effort: a failed lookup leaves the run unattributed (visible in the platform feed only) rather
 * than failing a benchmark.
 */
export async function attributeEvalRun(run: {
  id: string;
  datasetId: string;
  attributedTeamId: string | null;
}): Promise<void> {
  if (run.attributedTeamId) {
    return;
  }
  try {
    const teamId = await evalRunAttributedTeamId(run.datasetId);
    if (teamId) {
      await prisma.evalRun.updateMany({
        data: { attributedTeamId: teamId },
        where: { attributedTeamId: null, id: run.id },
      });
    }
  } catch (err) {
    logWarn('eval run team attribution failed', {
      error: err instanceof Error ? err.message : String(err),
      evalRunId: run.id,
    });
  }
}

/**
 * Temporal activity entry: run the harness with the real DB + Docker deps. The
 * durable `EvalRunWorkflow` proxies this; the per-case execution (workspace at
 * the pinned SHA + golden test) happens here, not in the workflow isolate.
 */
export async function runEvalHarnessActivity(input: HarnessInput): Promise<void> {
  try {
    // No run row: the spend is the dataset's owner's, and the dataset's tenant is
    // the scope every case resolves its settings and Agent rows in.
    const owner = ownerOfDataset(input.datasetId);
    await withSpendOwner(owner, () =>
      withEvalRunTraces(input.evalRunId, async () => {
        const scope = await owner;
        const run = await prisma.evalRun.findUniqueOrThrow({ where: { id: input.evalRunId } });
        await attributeEvalRun(run);
        const corpus = await loadEvalCorpus(run.datasetId);
        verifyEvalCorpus(corpus, run.corpusHash, [run.candidateMemoryMode, run.baselineMemoryMode]);
        const pinnedInput = {
          ...input,
          baselineMemoryMode: run.baselineMemoryMode,
          candidateMemoryMode: run.candidateMemoryMode,
          corpusHash: run.corpusHash,
          datasetId: run.datasetId,
        };
        return runEvalHarness(pinnedInput, {
          loadCases: defaultLoadCases,
          runCase: (caseRow, ref, runtime, mode) =>
            runCaseDefault(caseRow, ref, scope, runtime, { corpus, mode: mode ?? 'OFF' }),
          startScreen: startDatasetScreen,
        });
      })
    );
  } catch (err) {
    // Mark the run FAILED (not stuck RUNNING / not a false SUCCESS) and re-throw
    // so Temporal records the failure.
    await defaultFinalize(input.evalRunId, 'FAILED', {
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
