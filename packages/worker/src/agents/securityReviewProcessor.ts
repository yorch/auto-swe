import { Agent } from '@mastra/core/agent';
import { trace } from '@opentelemetry/api';
import { z } from 'zod';
import { currentWorkflowId, persistActivityTrace } from '../lib/activityContext.js';
import { AgentTracer, type TracedAgent } from '../lib/agentTracer.js';
import { loadAgentSkills } from '../lib/config/agentSkills.js';
import { currentRequestContext } from '../lib/config/contextLookup.js';
import { joinSkillPrompts } from '../lib/config/skillPrompt.js';
import { assertBudgetAvailable, type LlmAttribution, recordLlmUsage } from '../lib/costTracking.js';
import { failedCallAttribution } from '../lib/llmAttribution.js';
import { getBoundModel } from '../lib/models.js';
import { assertRolePricedForUsdCap } from '../lib/usdCapGuard.js';
import { SECURITY_REVIEW_PROMPT } from './prompts.js';

const otelTracer = trace.getTracer('auto-swe-worker');

// ── Zod schemas for structured output ──

const SecurityFindingSchema = z.object({
  category: z.string(),
  description: z.string(),
  file: z.string(),
  line: z.number().optional(),
  severity: z.enum(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']),
  suggestedFix: z.string(),
});

const SecurityScanResultSchema = z.object({
  findings: z.array(SecurityFindingSchema),
  passed: z.boolean(),
});

export type SecurityFinding = z.infer<typeof SecurityFindingSchema>;
export type SecurityScanResult = z.infer<typeof SecurityScanResultSchema>;

// ── Security Review Agent ──

/** How one gate call frames what it reads; absent, the call reads the diff alone, as it always has. */
export interface SecurityScanOptions {
  /**
   * The user message to send in place of the bare diff: one part of a split diff with its framing,
   * or the cross-part pass (see `securityGate.ts`). The caller fences what it embeds.
   */
  message?: string;
}

export async function scanDiffForSecurityIssues(
  diff: string,
  opts: SecurityScanOptions = {}
): Promise<SecurityScanResult> {
  const userMessage = opts.message ?? diff;
  const activityCtx = await currentRequestContext();
  const skills = await loadAgentSkills('securityReview', activityCtx);
  const skillSuffix = joinSkillPrompts(skills);
  const instructions = skillSuffix
    ? `${SECURITY_REVIEW_PROMPT}\n\n${skillSuffix}`
    : SECURITY_REVIEW_PROMPT;

  return otelTracer.startActiveSpan('llm.security_scan', async (span) => {
    const tracer = new AgentTracer();
    const start = Date.now();
    let modelSpec: string | undefined;
    let recorded: LlmAttribution | undefined;
    let tracedAgent: TracedAgent | null = null;
    try {
      // Resolved once: the model called, the price checked and the cost recorded
      // all come from this one resolution.
      const { agent: resolvedAgent, model, spec } = await getBoundModel('securityReview');
      tracedAgent = resolvedAgent;
      modelSpec = spec;
      span.setAttribute('llm.model', modelSpec);
      const agent = new Agent({
        id: 'security-review-gate',
        instructions,
        model,
        name: 'security-review-gate',
      });

      await assertRolePricedForUsdCap('securityReview', spec);
      await assertBudgetAvailable('securityReview');
      const result = await agent.generate(
        [
          {
            content: userMessage,
            role: 'user',
          },
        ],
        { structuredOutput: { schema: SecurityScanResultSchema } }
      );

      let attribution = { costUsd: 0, inputTokens: 0, modelSpec: '', outputTokens: 0 };
      if (result.usage) {
        attribution = recorded = await recordLlmUsage(
          currentWorkflowId(),
          'securityReview',
          result.usage,
          'llm.security_scan',
          spec
        );
      }

      if (!result.object) {
        throw new Error('Security review agent did not return structured output');
      }
      const scanResult = result.object as SecurityScanResult;

      // Enforce invariant: passed must be false if any CRITICAL finding exists
      const hasCritical = scanResult.findings.some((f) => f.severity === 'CRITICAL');
      const finalResult = {
        ...scanResult,
        passed: hasCritical ? false : scanResult.passed,
      };

      tracer.addLlmResponse({
        agent: tracedAgent,
        costUsd: attribution.costUsd,
        durationMs: Date.now() - start,
        inputJson: { systemPrompt: instructions, userMessage },
        inputTokens: attribution.inputTokens,
        model: attribution.modelSpec || undefined,
        outputJson: {
          findings: finalResult.findings,
          findingsCount: finalResult.findings.length,
          passed: finalResult.passed,
        },
        outputTokens: attribution.outputTokens,
        role: 'securityReview',
      });

      return finalResult;
    } catch (e) {
      tracer.addLlmResponse({
        ...failedCallAttribution(e, modelSpec, recorded),
        agent: tracedAgent,
        durationMs: Date.now() - start,
        error: (e as Error).message,
        inputJson: { systemPrompt: instructions, userMessage },
        role: 'securityReview',
      });
      span.recordException(e as Error);
      throw e;
    } finally {
      span.end();
      // Same persist path as every other activity, so the rows carry the OTel
      // trace/span ids and any future change to run/attempt resolution lands here.
      await persistActivityTrace(tracer, 'securityReview');
    }
  });
}
