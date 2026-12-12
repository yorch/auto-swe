/**
 * `runEvalNode` activity — P2 of the evals feature (docs/evals-p2.md WS1).
 *
 * Executes an `eval` workflow node's scorers against a target value, combines
 * them via the tested floor→rank→per-axis model (scorerCombination), records a
 * per-scorer EvalResult row, and returns an aggregate for `cond` branching.
 *
 * Verification status: the COMBINATION + decision + persistence + `assert` +
 * `trajectory` paths are unit-tested (combineScores/decideGate/scoreTrajectory).
 * The `judge` path makes a real LLM call (unverifiable without keys) and the
 * `gate` path needs a workspace+diff (the node-level execution seam) — both are
 * wired but marked. Pure assembly is split into `assembleScores` so the wiring
 * is testable with injected scorer outcomes.
 */

import { prisma } from '@auto-swe/shared/db';
import { executorImageFor } from '@auto-swe/shared/lib/executorImage';
import {
  type RegexTarget,
  resolveRegexBudgetMs,
  runRegexBatch,
  toRegexSpecs,
} from '@auto-swe/shared/lib/regexExec';
import { resolveWorkflowDefaults } from '@auto-swe/shared/lib/systemConfig';
import { runUnscoped } from '@auto-swe/shared/lib/tenantGuard';
import {
  type Context,
  EVAL_SCORER_ERROR_PREFIX,
  type EvalScorer,
  evalBoolean,
} from '@auto-swe/shared/workflow';
import { ApplicationFailure } from '@temporalio/activity';
import { z } from 'zod';
import { currentWorkflowRunId } from '../lib/activityContext.js';
import { resolveAgentSpec } from '../lib/config/agentSpec.js';
import { currentRequestContext } from '../lib/config/contextLookup.js';
import type { ModelBackedAgentKey } from '../lib/config/types.js';
import { recordEvalResult } from '../lib/evalCapture.js';
import { throwIfActivityCancelled, withHeartbeat } from '../lib/execUtils.js';
import { buildJudgePrompt } from '../lib/judgePrompt.js';
import { failedCallAttribution } from '../lib/llmAttribution.js';
import { resolveAutonomyPolicy } from '../lib/resolveAutonomyPolicy.js';
import { withRunDetection } from '../lib/runDetection.js';
import { getScmProvider, toRepoRef } from '../lib/scm/index.js';
import {
  combineScores,
  decideGate,
  evaluateFloor,
  type ScoreInput,
} from '../lib/scorerCombination.js';
import { scoreTrajectory, type TraceLike } from '../lib/trajectoryScorer.js';
import { gateCommandFor } from './gateCommand.js';
import type { GateName } from './qualityGates.js';
import { runAgent } from './runAgent.js';
import { runGateStandalone } from './standaloneGateRunner.js';

/** Scorer kind → the EvalResult source it records under. */
const SCORER_KIND_SOURCE: Record<
  EvalScorer['kind'],
  'GATE' | 'ASSERT' | 'JUDGE' | 'TRAJECTORY' | 'POLICY' | 'PII'
> = {
  assert: 'ASSERT',
  gate: 'GATE',
  judge: 'JUDGE',
  pii: 'PII',
  policy: 'POLICY',
  trajectory: 'TRAJECTORY',
};

export interface RunEvalNodeInput {
  targetValue: unknown;
  /**
   * Branch holding the candidate's code, for a `gate` scorer. Defaults to the
   * run's own work branch (`<branchPrefix>/<ticketId>`), which is wrong for a
   * per-branch fan-out subtask or a run that named a `baseBranch`.
   */
  candidateRef?: string;
  scorers: EvalScorer[];
  judgeAdvisory?: boolean;
  spanName?: string;
  /**
   * The dispatch key of the eval node (its recording id), stamped on every
   * EvalResult row so results trace back to the node that produced them.
   */
  nodeId?: string;
}

export interface RunEvalNodeResult {
  score: number;
  floorPassed: boolean;
  perAxis: Record<string, number>;
  /** Scorers that could not score, mapped to the reason; left out of `score` and `perAxis`. */
  errors: Record<string, string>;
  decision: { blocked: boolean; reason: string };
  /**
   * `!decision.blocked`. The interpreter treats `passed: false` as a gate
   * failure, so a blocked eval goes through the node's `onFail` policy
   * (`warn` / `block` / `{ retry: N }`) like any other gate-style step.
   */
  passed: boolean;
  /** The step's failure message when blocked (`eval blocked: <reason>`), else the reason. */
  summary: string;
}

/** A score plus, for a judge, the call that produced it. */
type EvaluatedScore = ScoreInput & { costUsd?: number; judgeModel?: string };

/** Evaluate one scorer against the target → a normalized ScoreInput. */
async function evaluateScorer(
  scorer: EvalScorer,
  targetValue: unknown,
  runId: string | undefined,
  /** Branch holding the candidate, for `gate`; defaults to the run's work branch. */
  candidateRef?: string
): Promise<EvaluatedScore> {
  switch (scorer.kind) {
    case 'assert': {
      const passed = evalAssert(scorer.expr, targetValue);
      return { kind: 'assert', passed, scorer: `assert:${scorer.expr}`, value: passed ? 1 : 0 };
    }
    case 'trajectory': {
      const traces = runId
        ? ((await runUnscoped('scoped by the current run', ['AgentTrace'], () =>
            prisma.agentTrace.findMany({
              select: { error: true, toolName: true, type: true },
              where: { runId },
            })
          )) as TraceLike[])
        : [];
      const m = scoreTrajectory(traces);
      return { kind: 'trajectory', scorer: 'trajectory:toolCorrectness', value: m.toolCorrectness };
    }
    case 'judge': {
      const judged = await runJudge(scorer.rubricRef, targetValue);
      return { kind: 'judge', scorer: `judge:${scorer.rubricRef}`, ...judged };
    }
    case 'policy': {
      if (!runId) {
        return { kind: 'policy', passed: false, scorer: `policy:${scorer.riskClass}`, value: 0 };
      }
      const run = await prisma.workflowRun.findUnique({
        include: { template: { select: { teamId: true } } },
        where: { id: runId },
      });
      const policy = await resolveAutonomyPolicy(
        run?.templateId ?? '',
        // The same team publishOutcome asks: the template's, else the run's own.
        run?.template?.teamId ?? run?.attributedTeamId ?? null,
        scorer.riskClass
      );
      const rule = policy.rules[scorer.riskClass] ?? { action: 'require_approval' };
      const passed = rule.action === 'auto';
      return {
        kind: 'policy',
        passed,
        scorer: `policy:${scorer.riskClass}`,
        value: passed ? 1 : 0,
      };
    }
    case 'pii': {
      const text = typeof targetValue === 'string' ? targetValue : JSON.stringify(targetValue);
      const rows = await prisma.scannerPattern.findMany({
        orderBy: { label: 'asc' },
        where: { isActive: true, type: 'PII' },
      });
      const entries = [] as { flags: string; label: string; source: string }[];
      for (const r of rows) {
        try {
          new RegExp(r.pattern, r.flags);
        } catch {
          console.error(`[pii] skipping invalid pattern '${r.label}': invalid regex`);
          continue;
        }
        entries.push({ flags: r.flags, label: r.label, source: r.pattern });
      }
      const specs = toRegexSpecs(entries, 'pii:');
      const target: RegexTarget = { key: 'target', text };
      const budgetMs = resolveRegexBudgetMs();
      const result = await runRegexBatch(specs, [target], { budgetMs, label: 'piiScan' });
      // A floor scorer fails closed: a scan that did not finish, or that skipped
      // a quarantined pattern, cannot say the target is free of PII.
      const passed =
        result.hits.length === 0 &&
        !result.incomplete &&
        result.quarantinedPatternKeys.length === 0;
      return { kind: 'pii', passed, scorer: 'pii:pii', value: passed ? 1 : 0 };
    }
    case 'gate': {
      // A `gate` is a floor scorer: it must PASS for the candidate to be
      // accepted. When the gate cannot actually verify the candidate (no linked
      // run, missing connection/ticket, clone/exec failure) it must FAIL SAFE —
      // recording it as a pass would silently green-light unverified code, the
      // exact false-confidence failure mode the eval system exists to prevent
      // (RFC §9). So every non-executable path returns passed:false.
      const gateFailed: ScoreInput = {
        kind: 'gate',
        passed: false,
        scorer: `gate:${scorer.gate}`,
        value: 0,
      };
      if (!runId) {
        return gateFailed;
      }
      try {
        const run = await prisma.workflowRun.findUnique({
          select: {
            workRequest: {
              select: { connectionId: true, externalTicketId: true, workBranch: true },
            },
          },
          where: { id: runId },
        });
        const { connectionId, externalTicketId, workBranch } = run?.workRequest ?? {};
        if (!connectionId || !externalTicketId) {
          return gateFailed;
        }
        const repo = await withRunDetection(
          await prisma.connection.findUniqueOrThrow({
            include: { installation: { select: { host: true, installationId: true } } },
            where: { id: connectionId },
          })
        );
        const defaults = await resolveWorkflowDefaults();
        // The run's own work branch unless the node named the candidate's ref —
        // a per-branch fan-out subtask does not live on `<prefix>/<ticketId>`,
        // and scoring the wrong branch fails safe, which reads as the change
        // breaking a gate it never touched.
        const branch = candidateRef ?? workBranch ?? `${defaults.branchPrefix}/${externalTicketId}`;
        const repoRef = toRepoRef(repo);
        const { authedCloneUrl } = await getScmProvider(repoRef).cloneCredentials(repoRef);
        // The command the run's own gate would have used (step → repo → stack → built-in),
        // so a Python or JVM repository is scored by its own gate, not by `yarn`.
        const command = gateCommandFor(scorer.gate as GateName, scorer.command, repo);
        if (!command) {
          return gateFailed;
        }
        const result = await runGateStandalone({
          authedRepoUrl: authedCloneUrl,
          branch,
          command,
          connectionId: repo.id,
          defaultBranch: repo.defaultBranch,
          // Score the candidate's already-pushed branch (not a fresh branch cut
          // from defaultBranch), on the repo's configured toolchain image.
          existingBranch: true,
          gate: scorer.gate as GateName,
          image: executorImageFor(repo),
          teamId: repo.teamId,
        });
        return {
          kind: 'gate',
          passed: result.passed,
          scorer: `gate:${scorer.gate}`,
          value: result.passed ? 1 : 0,
        };
      } catch {
        return gateFailed;
      }
    }
  }
}

/**
 * Evaluate an assert expression against the target. Reuses the interpreter's
 * expression engine (`evalBoolean`, the same grammar `cond` nodes use) rather
 * than a second hand-rolled evaluator — so `$.linesChanged < 500`, boolean
 * logic, nested paths, etc. all behave identically. Malformed expressions
 * evaluate to `false` (a failed assert) rather than throwing.
 */
export function evalAssert(expr: string, target: unknown): boolean {
  try {
    // Eval-node asserts use a `$.`-prefixed path convention (e.g.
    // `$.linesChanged < 500`); the shared engine uses bare dotted paths, so
    // strip the prefix before delegating.
    return evalBoolean(expr.replace(/\$\./g, ''), (target ?? {}) as Context);
  } catch {
    return false;
  }
}

const JudgeOutput = z.object({
  rationale: z.string().optional(),
  score: z.number().min(0).max(1),
});

/** Fixed reasons a judge could not score; never an error's own text. */
const JUDGE_ERROR = {
  budget: 'judge budget exhausted',
  callFailed: 'judge call failed',
  noRubric: 'rubric not found',
  noScore: 'judge returned no score',
} as const;

/**
 * Run the LLM judge for a rubric against the target via the `evalJudge` agent.
 * Returns a normalized 0..1. On any failure (missing rubric, agent error,
 * output with no score) it returns a neutral 0.5 placeholder plus an `error`:
 * an advisory judge's error never blocks, while a blocking judge
 * (`judgeAdvisory: false`) fails closed on it in `decideGate`. Makes a real
 * model call; the model resolution is verified by `assertConfigReady` at worker
 * boot, but the call itself is only exercised end-to-end against a provider.
 *
 * Also returns what the call cost and the model it was priced at — the same
 * attribution `recordLlmUsage` debited — so the EvalResult row carries it. A
 * call that failed after it was paid for (a budget stop) still reports its cost;
 * one that never reached a model reports none.
 */
async function runJudge(
  rubricRef: string,
  targetValue: unknown
): Promise<{ value: number; costUsd?: number; error?: string; judgeModel?: string }> {
  let modelSpec: string | undefined;
  try {
    const rubric = await prisma.evalRubric.findFirst({
      orderBy: { version: 'desc' },
      where: { slug: rubricRef },
    });
    if (!rubric) {
      return { error: JUDGE_ERROR.noRubric, value: 0.5 };
    }
    const prompt = buildJudgePrompt({
      candidate: typeof targetValue === 'string' ? targetValue : JSON.stringify(targetValue),
      rubric: rubric.promptText,
    });
    const ctx = await currentRequestContext();
    const spec = await resolveAgentSpec(
      {
        agentKey: 'evalJudge' as ModelBackedAgentKey,
        basePrompt: '',
        outputSchema: JudgeOutput,
        promptOverride: prompt.system,
      },
      ctx
    );
    modelSpec = spec.modelSpec;
    const result = await runAgent<z.infer<typeof JudgeOutput>>(spec, prompt.user, {
      spanName: 'llm.eval_judge',
    });
    const score = result.object?.score;
    if (typeof score !== 'number') {
      return {
        costUsd: result.costUsd,
        error: JUDGE_ERROR.noScore,
        judgeModel: modelSpec,
        value: 0.5,
      };
    }
    return {
      costUsd: result.costUsd,
      judgeModel: modelSpec,
      value: Math.max(0, Math.min(1, score)),
    };
  } catch (err) {
    // A spent budget is its own reason: it is fixed by raising the cap, not by
    // looking at the judge or its provider.
    const error =
      err instanceof ApplicationFailure && err.type === 'BUDGET_EXCEEDED'
        ? JUDGE_ERROR.budget
        : JUDGE_ERROR.callFailed;
    if (modelSpec === undefined) {
      return { error, value: 0.5 };
    }
    const paid = failedCallAttribution(err, modelSpec);
    // Only a call that was paid for names a model: a refusal before the call
    // (the pre-call budget gate) or a transport failure scored nothing.
    return paid.costUsd === undefined
      ? { error, value: 0.5 }
      : { costUsd: paid.costUsd, error, judgeModel: paid.model, value: 0.5 };
  }
}

/** Pure assembly (tested): combine score inputs into the node result. */
export function assembleScores(
  scoreInputs: ScoreInput[],
  judgeAdvisory: boolean,
  judgeThreshold?: number
): RunEvalNodeResult {
  const combined = combineScores(scoreInputs);
  const decision = decideGate(scoreInputs, { judgeAdvisory, judgeThreshold });
  return {
    decision: { blocked: decision.blocked, reason: decision.reason },
    errors: combined.errors,
    floorPassed: combined.floorPassed,
    passed: !decision.blocked,
    perAxis: combined.perAxis,
    score: combined.aggregate,
    summary: decision.blocked ? `eval blocked: ${decision.reason}` : decision.reason,
  };
}

export async function runEvalNode(input: RunEvalNodeInput): Promise<RunEvalNodeResult> {
  // Heartbeats while the whole activity runs: its LLM call can outlast the
  // heartbeat timeout, and a heartbeat is how a cancellation reaches it.
  return withHeartbeat('runEvalNode', runEvalNodeImpl(input));
}

async function runEvalNodeImpl(input: RunEvalNodeInput): Promise<RunEvalNodeResult> {
  const runId = await currentWorkflowRunId();
  const judgeAdvisory = input.judgeAdvisory ?? true;

  // Floor scorers first; short-circuit the judge if the floor fails (saves the
  // LLM call). Evaluate non-judge scorers, then judge only when the floor holds.
  const nonJudge = input.scorers.filter((s) => s.kind !== 'judge');
  const judges = input.scorers.filter((s) => s.kind === 'judge');
  const baseInputs = await Promise.all(
    nonJudge.map((s) => evaluateScorer(s, input.targetValue, runId, input.candidateRef))
  );
  const floorOk = evaluateFloor(baseInputs);
  const judgeInputs = floorOk
    ? await Promise.all(
        judges.map((s) => evaluateScorer(s, input.targetValue, runId, input.candidateRef))
      )
    : [];
  const scoreInputs = [...baseInputs, ...judgeInputs];

  // `runJudge` and the gate scorer swallow every error into a neutral/failed
  // score, a cancellation's abort included. Without this a cancelled run would
  // carry on to record eval results as though the scorers had completed.
  throwIfActivityCancelled();

  // DB-backed judge threshold (workflow_defaults) drives the blocking-judge
  // gate; `assembleScores`/`decideGate` keep 0.5 as the last-resort fallback.
  const { evalJudgeThreshold } = await resolveWorkflowDefaults();
  const result = assembleScores(scoreInputs, judgeAdvisory, evalJudgeThreshold);

  // Record one decomposable EvalResult row per scorer (best-effort).
  await Promise.all(
    scoreInputs.map((s) =>
      recordEvalResult({
        costUsd: s.costUsd,
        judgeModel: s.judgeModel,
        // A scorer that could not score says so on its row: its `value` is a
        // placeholder, and trend readers must be able to tell it apart.
        ...(s.error !== undefined
          ? { metadata: { error: s.error }, rationale: `${EVAL_SCORER_ERROR_PREFIX}${s.error}` }
          : {}),
        nodeId: input.nodeId,
        passed: s.passed,
        runId,
        scorer: s.scorer,
        scoreType: s.kind === 'judge' || s.kind === 'trajectory' ? 'NUMERIC' : 'BOOLEAN',
        source: SCORER_KIND_SOURCE[s.kind],
        value: s.value,
      })
    )
  );

  return result;
}
