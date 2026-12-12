import type {
  AggregatedReviewResult,
  CodeResult,
  ReviewVerdict,
} from '@auto-swe/shared/types/workflow';
import { Agent } from '@mastra/core/agent';
import { trace } from '@opentelemetry/api';
import { ApplicationFailure } from '@temporalio/activity';
import { z } from 'zod';
import { currentWorkflowId } from '../lib/activityContext.js';
import type { AgentTracer } from '../lib/agentTracer.js';
import { currentActivityId } from '../lib/attemptTrace.js';
import { formatCodeSecurityFindings } from '../lib/codeSecurityScanner.js';
import { ConfigMissingError } from '../lib/config/resolver.js';
import { splitSuccessCriteria } from '../lib/contextAmbiguity.js';
import { assertBudgetAvailable, type LlmAttribution, recordLlmUsage } from '../lib/costTracking.js';
import { line as criterionLine } from '../lib/criteriaContext.js';
import { failedCallAttribution } from '../lib/llmAttribution.js';
import { getBoundModel, getBoundModelWithOverride } from '../lib/models.js';
import { assertRolePricedForUsdCap } from '../lib/usdCapGuard.js';
import {
  DOMAIN_LOGIC_REVIEWER_PROMPT,
  PERFORMANCE_REVIEWER_PROMPT,
  SECURITY_AUDITOR_PROMPT,
} from './prompts.js';

const otelTracer = trace.getTracer('auto-swe-worker');

// ── Zod schemas for structured output ──

const ReviewFindingSchema = z.object({
  category: z.string(),
  description: z.string(),
  file: z.string(),
  line: z.number().optional(),
  suggestedFix: z.string(),
});

const ReviewVerdictSchema = z.object({
  approved: z.boolean(),
  findings: z.array(ReviewFindingSchema),
  reviewer: z.enum(['SECURITY', 'DOMAIN_LOGIC', 'PERFORMANCE']),
  severity: z.enum(['PASS', 'INFO', 'WARNING', 'CRITICAL']),
});

// ── Individual Reviewer Agents ──

/**
 * The Agent row each reviewer persona runs as. Each carries its own prompt and
 * skills, and binds the `reviewer` model through `inheritsModelFrom` unless the
 * row sets a `modelSpec` of its own.
 */
export const REVIEWER_AGENT_KEYS: Record<ReviewVerdict['reviewer'], string> = {
  DOMAIN_LOGIC: 'domainLogicReviewer',
  PERFORMANCE: 'performanceReviewer',
  SECURITY: 'securityReviewer',
};

/** A reviewer persona's model, resolved once and used for the price check, the call and the cost. */
type BoundReviewer = Awaited<ReturnType<typeof getBoundModel>>;

async function runReviewerAgent(
  prompt: string,
  reviewerType: ReviewVerdict['reviewer'],
  codeResult: CodeResult,
  bound: BoundReviewer,
  tracer?: AgentTracer
): Promise<ReviewVerdict> {
  const agentKey = REVIEWER_AGENT_KEYS[reviewerType];
  return otelTracer.startActiveSpan(
    `llm.review.${reviewerType}`,
    { attributes: { 'llm.reviewer_type': reviewerType } },
    async (span) => {
      const start = Date.now();
      let llmUserMessage = '';
      let modelSpec: string | undefined;
      let recorded: LlmAttribution | undefined;
      try {
        const { model, spec } = bound;
        modelSpec = spec;
        span.setAttribute('llm.model', modelSpec);
        const agent = new Agent({
          id: `${reviewerType.toLowerCase()}-reviewer`,
          instructions: prompt,
          model,
          name: `${reviewerType.toLowerCase()}-reviewer`,
        });

        llmUserMessage = JSON.stringify({
          diff: codeResult.diff,
          filesChanged: codeResult.filesChanged,
          implementationNotes: codeResult.implementationNotes,
          testResults: codeResult.testResults,
        });
        const result = await agent.generate([{ content: llmUserMessage, role: 'user' }], {
          structuredOutput: { schema: ReviewVerdictSchema },
        });

        let attribution = { costUsd: 0, inputTokens: 0, modelSpec: '', outputTokens: 0 };
        if (result.usage) {
          attribution = recorded = await recordLlmUsage(
            currentWorkflowId(),
            agentKey,
            result.usage,
            `llm.review.${reviewerType.toLowerCase()}`,
            spec
          );
        }

        // Validate rather than cast: an object that does not match the schema
        // (a missing `findings`, an unknown severity) is no verdict at all.
        const parsed = ReviewVerdictSchema.safeParse(result.object);
        if (!parsed.success) {
          throw new Error(`${reviewerType} reviewer agent did not return valid structured output`);
        }
        const verdict = parsed.data;
        const verdictWithType = {
          ...verdict,
          // A CRITICAL verdict is a rejection whatever `approved` says: the
          // two fields disagreeing must not let a critical finding through.
          approved: verdict.approved && verdict.severity !== 'CRITICAL',
          reviewer: reviewerType,
        };

        tracer?.addLlmResponse({
          agent: bound.agent,
          costUsd: attribution.costUsd,
          durationMs: Date.now() - start,
          inputJson: { systemPrompt: prompt, userMessage: llmUserMessage },
          inputTokens: attribution.inputTokens,
          model: attribution.modelSpec || undefined,
          // The activity id groups this dispatch's verdicts, across Temporal retries, for a
          // lesson's attempt history (`lib/lessonAttemptHistory.ts`).
          outputJson: { ...verdictWithType, ...activityIdField() },
          outputTokens: attribution.outputTokens,
          role: reviewerType,
        });

        return verdictWithType;
      } catch (e) {
        tracer?.addLlmResponse({
          ...failedCallAttribution(e, modelSpec, recorded),
          agent: bound.agent,
          durationMs: Date.now() - start,
          error: (e as Error).message,
          inputJson: { systemPrompt: prompt, userMessage: llmUserMessage },
          ...(currentActivityId() ? { outputJson: activityIdField() } : {}),
          role: reviewerType,
        });
        span.recordException(e as Error);
        throw e;
      } finally {
        span.end();
      }
    }
  );
}

/** `{ activityId }` inside an activity, else nothing. */
function activityIdField(): { activityId?: string } {
  const activityId = currentActivityId();
  return activityId ? { activityId } : {};
}

// ── Review Network Orchestrator ──

/**
 * Everything the reviewers need beyond the diff itself. An options object
 * rather than positional parameters: these are five same-typed optional
 * strings, and callers were already threading `undefined, undefined, …` past
 * the ones they did not set to reach the ones they did.
 */
export interface ReviewNetworkOptions {
  /**
   * Cross-repo dependency block (repo dependency graph, P2) — appended to every
   * reviewer's system prompt. All three benefit: a breaking-change judgement
   * needs the consumer list, a security judgement needs to know who is exposed,
   * and a performance judgement needs to know who calls this code.
   */
  crossRepoContext?: string;
  /**
   * Fenced lessons from past runs on this repository, recalled by the change
   * under review — appended to every reviewer's system prompt, so a reviewer
   * knows what earlier reviews of similar changes caught.
   */
  lessonsContext?: string;
  domainSkillSuffix?: string;
  performanceSkillSuffix?: string;
  securitySkillSuffix?: string;
  /**
   * Each persona's base prompt, as the activity chose it
   * (`reviewerPersonaPrompt` in `activities/runReviewNetwork.ts`): the
   * persona's own customised row, else a customised parent `reviewer` row,
   * else the persona's seeded text. Unset falls back to the built-in prompt
   * for that persona. The parent row's seeded text is never used — it is the
   * domain-logic prompt, and handing it to all three made every reviewer
   * review domain logic.
   */
  domainLogicPrompt?: string;
  performancePrompt?: string;
  securityPrompt?: string;
  /**
   * A review preset's reviewer model, already checked against `models.selectableAllowlist` by
   * the activity. Every persona runs on it with its own prompt and skills, and is priced at it.
   * Unset: each persona binds its own model.
   */
  reviewerModelSpec?: string;
  successCriteria?: string[];
  /**
   * A step-level prompt set by the template author on the review node. It
   * replaces all three personas' base prompts — the author asked for exactly
   * that text — while each keeps its own skills and context suffixes.
   */
  systemPromptOverride?: string;
  tracer?: AgentTracer;
}

export async function runReviewNetwork(
  codeResult: CodeResult,
  options: ReviewNetworkOptions = {}
): Promise<AggregatedReviewResult> {
  const {
    crossRepoContext,
    lessonsContext,
    domainSkillSuffix,
    performanceSkillSuffix,
    reviewerModelSpec,
    securitySkillSuffix,
    successCriteria,
    systemPromptOverride,
    tracer,
  } = options;
  // Append success criteria to the domain logic prompt so it validates against original intent
  let domainLogicPrompt =
    systemPromptOverride || options.domainLogicPrompt || DOMAIN_LOGIC_REVIEWER_PROMPT;
  if (successCriteria && successCriteria.length > 0) {
    // An `AMBIGUOUS:` entry is an open question, not a requirement: no diff can satisfy it, so
    // only the concrete criteria are numbered as ones the code must meet. The entries are model
    // output derived from ticket text, so each is one bounded line without an angle bracket.
    const { ambiguities, concrete } = splitSuccessCriteria(successCriteria);
    const criteria = concrete.map(criterionLine).filter(Boolean);
    const questions = ambiguities.map(criterionLine).filter(Boolean);
    if (criteria.length > 0) {
      domainLogicPrompt += `\n\nSUCCESS CRITERIA FROM ORIGINAL REQUEST:\nThe implementation must satisfy these criteria extracted from the work request:\n${criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}\n\nFor each criterion, verify whether the diff satisfies it. Report unmet criteria as findings with category "UNMET_SUCCESS_CRITERION".`;
    }
    if (questions.length > 0) {
      domainLogicPrompt += `\n\nOPEN QUESTIONS FROM ORIGINAL REQUEST:\nThe request left these points unresolved. They are open questions, not requirements: do not reject the change, and do not set approved to false, because the code does not resolve them. Where the implementation visibly assumed an answer, you may mention that assumption in a non-blocking note.\n${questions.map((q) => `- ${q}`).join('\n')}`;
    }
  }

  // Append per-reviewer skill fragments to each reviewer's prompt.
  if (domainSkillSuffix) {
    domainLogicPrompt += `\n\n${domainSkillSuffix}`;
  }

  // The dependency block already carries its own `\n\n## …` heading (see
  // `lib/repoDependencyContext.ts`); normalize anyway so a hand-built block
  // cannot run into the preceding paragraph.
  const crossRepoSuffix =
    (crossRepoContext
      ? crossRepoContext.startsWith('\n')
        ? crossRepoContext
        : `\n\n${crossRepoContext}`
      : '') + (lessonsContext ?? '');
  domainLogicPrompt += crossRepoSuffix;

  const staticScanSuffix = formatCodeSecurityFindings(codeResult.codeSecurityFindings ?? []);
  const securityPrompt =
    (systemPromptOverride || options.securityPrompt || SECURITY_AUDITOR_PROMPT) +
    (securitySkillSuffix ? `\n\n${securitySkillSuffix}` : '') +
    (staticScanSuffix ? `\n\n${staticScanSuffix}` : '') +
    crossRepoSuffix;
  const performancePrompt =
    (systemPromptOverride || options.performancePrompt || PERFORMANCE_REVIEWER_PROMPT) +
    (performanceSkillSuffix ? `\n\n${performanceSkillSuffix}` : '') +
    crossRepoSuffix;

  // Run all three reviewers in parallel
  // One gate for the fan-out, not one per reviewer. All three start at the same
  // instant, before any has recorded usage, so three concurrent reads of the
  // same row reach the same verdict — the check that matters is the one before
  // the fan-out begins.
  // Before the fan-out, for the same reason: refuse an unpriced reviewer model
  // under a USD cap once, not three times concurrently.
  // Each persona is resolved here, once, and that binding is what the reviewer
  // calls and what its cost is recorded against: the price checked is the model
  // called even if the config is edited while the reviewers run. A preset's reviewer model
  // replaces every persona's model here, so the price check covers the model that runs.
  const bound = new Map<string, BoundReviewer>();
  for (const agentKey of new Set(Object.values(REVIEWER_AGENT_KEYS))) {
    const binding = reviewerModelSpec
      ? await getBoundModelWithOverride(agentKey, reviewerModelSpec)
      : await getBoundModel(agentKey);
    await assertRolePricedForUsdCap(agentKey, binding.spec);
    bound.set(agentKey, binding);
  }
  const boundFor = (type: ReviewVerdict['reviewer']): BoundReviewer => {
    const binding = bound.get(REVIEWER_AGENT_KEYS[type]);
    if (!binding) {
      throw new Error(`No bound model for the ${type} reviewer`);
    }
    return binding;
  };
  await assertBudgetAvailable('review');

  const results = await Promise.allSettled([
    runReviewerAgent(securityPrompt, 'SECURITY', codeResult, boundFor('SECURITY'), tracer),
    runReviewerAgent(
      domainLogicPrompt,
      'DOMAIN_LOGIC',
      codeResult,
      boundFor('DOMAIN_LOGIC'),
      tracer
    ),
    runReviewerAgent(performancePrompt, 'PERFORMANCE', codeResult, boundFor('PERFORMANCE'), tracer),
  ]);

  // A failure the reviewer cannot recover from on its own is not a verdict on
  // the code: an exhausted budget, a missing config row, an unpriced model.
  // Turning it into a REVIEWER_CRASH rejection would send the change back to
  // the implementer for a review-fix session that changes nothing about the
  // cause, up to the retry limit. Surface it as the activity's failure instead.
  for (const result of results) {
    if (result.status === 'rejected' && isUnrecoverableReviewerFailure(result.reason)) {
      throw result.reason;
    }
  }
  // Every persona failed (a provider outage, typically): there is no review to
  // aggregate. Throw a retryable failure so Temporal retries the activity
  // rather than reporting three synthetic rejections as a review.
  if (results.every((r) => r.status === 'rejected')) {
    const reasons = results.map(
      (r) => (r as PromiseRejectedResult).reason?.message ?? 'Unknown error'
    );
    throw ApplicationFailure.retryable(
      `All reviewers failed: ${reasons.join('; ')}`,
      'REVIEW_NETWORK_UNAVAILABLE'
    );
  }

  const verdicts: ReviewVerdict[] = results.map((result, index) => {
    const reviewerTypes: ReviewVerdict['reviewer'][] = ['SECURITY', 'DOMAIN_LOGIC', 'PERFORMANCE'];
    if (result.status === 'fulfilled') {
      return result.value;
    }
    // Some (not all) reviewers crashed: the rest gave a verdict, so the review
    // stands, and the missing one is a critical finding requiring manual review.
    return {
      approved: false,
      findings: [
        {
          category: 'REVIEWER_CRASH',
          description: `Reviewer agent failed: ${(result as PromiseRejectedResult).reason?.message ?? 'Unknown error'}`,
          file: '',
          suggestedFix: 'Manual review required',
        },
      ],
      reviewer: reviewerTypes[index],
      severity: 'CRITICAL' as const,
    };
  });

  const approved = verdicts.every((v) => v.approved);

  const rejectionSummary = approved ? undefined : summarizeRejections(verdicts);
  const rejectionFingerprint = approved ? undefined : fingerprintRejections(verdicts);

  return {
    approved,
    codeResult,
    rejectionFingerprint,
    rejectionSummary,
    verdicts,
  };
}

/**
 * A reviewer failure that retrying the review (or fixing the code) cannot
 * cure: a non-retryable `ApplicationFailure` (`BUDGET_EXCEEDED`,
 * `MODEL_UNPRICED`, …) or a missing configuration row.
 */
function isUnrecoverableReviewerFailure(err: unknown): boolean {
  if (err instanceof ConfigMissingError) {
    return true;
  }
  return err instanceof ApplicationFailure && err.nonRetryable === true;
}

/**
 * A coarse identity for a rejection, so two consecutive rounds can be compared: every finding of a
 * rejecting verdict counted under its `reviewer|category|file`, written `key×count`, sorted and
 * joined with `;`. The count is part of the identity, so a fixer that clears one of two findings
 * under the same key is a different rejection. It names where the reviewers object, not the finding
 * text, which a fixer's rewording would change. A `REVIEWER_CRASH` is left out: a transient crash
 * is not a repeated finding. `undefined` when nothing is left to compare.
 */
export function fingerprintRejections(verdicts: ReviewVerdict[]): string | undefined {
  const counts = new Map<string, number>();
  for (const v of verdicts) {
    if (v.approved) {
      continue;
    }
    for (const f of v.findings) {
      if (f.category !== 'REVIEWER_CRASH') {
        const key = `${v.reviewer}|${f.category}|${f.file}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  return counts.size === 0
    ? undefined
    : [...counts]
        .map(([key, count]) => `${key}×${count}`)
        .sort()
        .join(';');
}

/**
 * The feedback a review-fix session starts from: every rejecting reviewer's
 * findings, each with its severity, the problem, and the suggested fix. A
 * rejection with no findings still gets a line, so the fixer is not handed an
 * empty summary for a review that failed.
 */
export function summarizeRejections(verdicts: ReviewVerdict[]): string {
  const lines: string[] = [];
  for (const v of verdicts) {
    if (v.approved) {
      continue;
    }
    if (v.findings.length === 0) {
      lines.push(`[${v.reviewer}/${v.severity}] rejected without findings: ${v.reviewer}`);
      continue;
    }
    for (const f of v.findings) {
      const where = `${f.file}${f.line ? `:${f.line}` : ''}`;
      lines.push(
        `[${v.reviewer}/${v.severity}] [${f.category}] ${where} — ${f.description}` +
          ` — Suggested fix: ${f.suggestedFix}`
      );
    }
  }
  return lines.join('\n');
}
