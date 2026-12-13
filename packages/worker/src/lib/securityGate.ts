import { AGENT_RUN_MAX_GATED_DIFF_CHARS } from '@auto-swe/shared/lib/agentRun';
import type { CodeSecurityFinding } from '@auto-swe/shared/types/workflow';
import { ApplicationFailure } from '@temporalio/activity';
import { nulNoticePaths } from '../activities/scanDiffText.js';
import type { SecurityScanResult } from '../agents/securityReviewProcessor.js';
import type { AgentTracer } from './agentTracer.js';
import { isSpendRefusal } from './usdCapGuard.js';

/**
 * The longest diff the post-diff gate reads. `scanDiffForSecurityIssues` reads the whole diff in
 * one model call, and the diff also travels in `CodeResult` through Temporal (2 MB payload
 * limit), so one bound serves every caller: the same one the agent-run delivery gate enforces.
 */
export const SECURITY_GATE_MAX_DIFF_CHARS = AGENT_RUN_MAX_GATED_DIFF_CHARS;

/**
 * Refuse, non-retryably, a diff the gate cannot read in one pass. A truncated or partial scan
 * would be a bypass (put the payload past the cut), so a change that is too large is refused,
 * never shortened. Deterministic and model-free, so a caller that pushes runs it on the committed
 * diff *before* the push: nothing is published that the gate was always going to refuse.
 */
export function assertDiffWithinGateLimit(
  diff: string,
  tracer: AgentTracer,
  limit: number = SECURITY_GATE_MAX_DIFF_CHARS
): void {
  if (diff.length <= limit) {
    return;
  }
  tracer.addActivityEvent({
    name: 'security_gate.diff_too_large',
    outputJson: { chars: diff.length, limit },
  });
  throw ApplicationFailure.nonRetryable(
    `The diff is ${diff.length} characters, over the ${limit} the security gate can scan. ` +
      'Nothing was scanned; split the change into smaller steps.',
    'SECURITY_GATE_DIFF_TOO_LARGE',
    { chars: diff.length, limit }
  );
}

/** The two scanners the post-diff gate runs; injected so each caller keeps its own seam. */
export interface SecurityGateScanners {
  scanDiffForCodeIssues: (diff: string) => Promise<CodeSecurityFinding[]>;
  scanDiffForSecurityIssues: (diff: string) => Promise<SecurityScanResult>;
}

/**
 * The post-diff security gate every implementation, fix, merge-resolution and
 * agent-run path runs on the change it produced.
 *
 *  1. The advisory code scanner. A scanner that cannot run degrades to no
 *     findings — it costs findings, never the run.
 *  2. The LLM gate. Every failure is non-retryable and fails closed:
 *     - gate cannot complete -> SECURITY_GATE_UNAVAILABLE. A retry would re-run
 *       the whole paid session (and, after a push, leave the pushed commit
 *       unscanned in the meantime), so a gate that errors is never retried.
 *       A budget stop keeps its own BUDGET_EXCEEDED type: it is the more
 *       specific truth.
 *     - CRITICAL finding     -> SECURITY_GATE_FAILURE, with the findings as details.
 *
 * First, the size bound ({@link assertDiffWithinGateLimit}): a diff over
 * {@link SECURITY_GATE_MAX_DIFF_CHARS} fails SECURITY_GATE_DIFF_TOO_LARGE before anything reads
 * it. Callers that push check it before their push as well; this check is what keeps a caller
 * that forgets fail-closed.
 *
 * Then, before either scanner, one deterministic check that needs no model: a NUL byte inside a file
 * that is not binary by name (see `scanDiffText.ts`) is a CRITICAL finding of its own. The only
 * thing a NUL does in a source file is change how a tool reads it, so it is refused, not weighed.
 *
 * Returns the advisory findings for the caller's result.
 */
export async function runPostDiffSecurityGate(
  diff: string,
  tracer: AgentTracer,
  scanners: SecurityGateScanners
): Promise<CodeSecurityFinding[]> {
  assertDiffWithinGateLimit(diff, tracer);
  const nulFiles = [...new Set(nulNoticePaths(diff))];
  if (nulFiles.length > 0) {
    const findings: SecurityScanResult['findings'] = nulFiles.map((file) => ({
      category: 'hidden-content',
      description:
        'A NUL byte inside a file that is not binary by name. It changes how tools read the ' +
        'file and can hide lines from a reviewer or a scanner.',
      file,
      severity: 'CRITICAL',
      suggestedFix: 'Remove the NUL byte, or name the file for what it is if it is binary.',
    }));
    tracer.addActivityEvent({
      name: 'security_gate.hidden_content',
      outputJson: { files: nulFiles },
    });
    throw ApplicationFailure.nonRetryable(
      `Security scan failed with critical findings:\n${findings
        .map((f) => `[${f.severity}] ${f.file} — ${f.category}: ${f.description}`)
        .join('\n')}`,
      'SECURITY_GATE_FAILURE',
      { findings }
    );
  }
  let codeSecurityFindings: CodeSecurityFinding[] = [];
  try {
    codeSecurityFindings = await scanners.scanDiffForCodeIssues(diff);
  } catch (err) {
    tracer.addActivityEvent({
      error: err instanceof Error ? err.message : String(err),
      name: 'code_security.scan',
      outputJson: { degraded: true },
    });
  }
  if (codeSecurityFindings.length > 0) {
    tracer.addActivityEvent({
      name: 'code_security.scan',
      outputJson: { count: codeSecurityFindings.length, findings: codeSecurityFindings },
    });
  }

  let securityResult: SecurityScanResult;
  try {
    securityResult = await scanners.scanDiffForSecurityIssues(diff);
  } catch (err) {
    // A refusal to spend keeps its own type: a budget stop, an unpriced model, or a
    // price lookup that failed and is retryable on purpose (a database blip must
    // not fail a run for good).
    if (isSpendRefusal(err)) {
      throw err;
    }
    throw ApplicationFailure.nonRetryable(
      `Security gate could not complete: ${err instanceof Error ? err.message : String(err)}`,
      'SECURITY_GATE_UNAVAILABLE'
    );
  }
  if (!securityResult.passed) {
    const findingsSummary = securityResult.findings
      .map(
        (f) =>
          `[${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''} — ${f.category}: ${f.description}`
      )
      .join('\n');
    throw ApplicationFailure.nonRetryable(
      `Security scan failed with critical findings:\n${findingsSummary}`,
      'SECURITY_GATE_FAILURE',
      { findings: securityResult.findings }
    );
  }
  return codeSecurityFindings;
}
