import type { CodeResult, ReviewVerdict } from '@auto-swe/shared/types/workflow';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@auto-swe/shared/db', () => ({ prisma: {} }));

const generateMock = vi.fn();
vi.mock('@mastra/core/agent', () => ({
  Agent: vi.fn().mockImplementation(function (this: Record<string, unknown>, config: unknown) {
    this.config = config;
    this.generate = generateMock;
  }),
}));

vi.mock('../lib/activityContext.js', () => ({
  currentWorkflowId: vi.fn().mockReturnValue('wf-1'),
}));

const { activityIdMock } = vi.hoisted(() => ({ activityIdMock: vi.fn((): string | null => null) }));
vi.mock('../lib/attemptTrace.js', () => ({ currentActivityId: activityIdMock }));

vi.mock('../lib/codeSecurityScanner.js', () => ({
  formatCodeSecurityFindings: vi.fn(() => ''),
}));

const { assertRolePricedMock } = vi.hoisted(() => ({
  assertRolePricedMock: vi.fn(async (_role: string, _spec?: string) => {}),
}));
vi.mock('../lib/usdCapGuard.js', () => ({ assertRolePricedForUsdCap: assertRolePricedMock }));
const unpriced = () =>
  Object.assign(new Error('Model has no price in the model catalog'), { type: 'MODEL_UNPRICED' });

vi.mock('../lib/costTracking.js', () => ({
  assertBudgetAvailable: vi.fn(async () => {}),
  recordLlmUsage: vi
    .fn()
    .mockResolvedValue({ costUsd: 0, inputTokens: 0, modelSpec: '', outputTokens: 0 }),
}));

vi.mock('../lib/models.js', () => ({
  getBoundModel: vi.fn(async (key: string) => ({
    agent: { id: `${key}-row`, version: 3 },
    model: { sentinel: 'model' },
    spec: `anthropic/${key}-model`,
    systemPrompt: null,
  })),
  getBoundModelWithOverride: vi.fn(async (key: string, override: string) => ({
    agent: { id: `${key}-row`, version: 3 },
    model: { sentinel: 'override-model' },
    spec: override,
    systemPrompt: null,
  })),
}));

import { Agent } from '@mastra/core/agent';
import { ApplicationFailure } from '@temporalio/activity';
import { AgentTracer } from '../lib/agentTracer.js';
import { ConfigMissingError } from '../lib/config/resolver.js';
import { recordLlmUsage } from '../lib/costTracking.js';
import { getBoundModel, getBoundModelWithOverride } from '../lib/models.js';
import { fingerprintRejections, runReviewNetwork } from './reviewNetwork.js';

const MockedAgent = vi.mocked(Agent);

const CODE_RESULT: CodeResult = {
  branch: 'auto/JIRA-1',
  diff: 'diff --git a/a.ts b/a.ts',
  filesChanged: [],
  headSha: 'abc',
  implementationNotes: 'notes',
  repoId: 'repo-1',
  testResults: { duration_ms: 1, failing: 0, passed: true, passing: 1, stdout: '', total: 1 },
};

/** System prompt each reviewer agent was constructed with, keyed by agent id. */
function instructionsById(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const call of MockedAgent.mock.calls) {
    const cfg = call[0] as unknown as { id: string; instructions: string };
    out[cfg.id] = cfg.instructions;
  }
  return out;
}

beforeEach(() => {
  vi.clearAllMocks();
  generateMock.mockImplementation(async () => ({
    object: { approved: true, findings: [], reviewer: 'SECURITY', severity: 'PASS' },
    usage: { inputTokens: 1, outputTokens: 1 },
  }));
});

describe('runReviewNetwork USD-cap guard', () => {
  it('refuses an unpriced reviewer model before any reviewer runs', async () => {
    assertRolePricedMock.mockRejectedValueOnce(unpriced());
    await expect(runReviewNetwork(CODE_RESULT)).rejects.toMatchObject({ type: 'MODEL_UNPRICED' });
    expect(generateMock).not.toHaveBeenCalled();
  });

  it('checks each reviewer persona once, and proceeds when priced', async () => {
    await runReviewNetwork(CODE_RESULT);
    expect(assertRolePricedMock.mock.calls.map((c) => c[0]).sort()).toEqual([
      'domainLogicReviewer',
      'performanceReviewer',
      'securityReviewer',
    ]);
    expect(generateMock).toHaveBeenCalledTimes(3);
  });
});

describe('runReviewNetwork single resolution', () => {
  it('prices and bills each persona at the model it resolved once', async () => {
    await runReviewNetwork(CODE_RESULT);
    // One resolution per persona, shared by the price check, the call and the cost record.
    expect(getBoundModel).toHaveBeenCalledTimes(3);
    for (const key of ['securityReviewer', 'domainLogicReviewer', 'performanceReviewer']) {
      expect(assertRolePricedMock).toHaveBeenCalledWith(key, `anthropic/${key}-model`);
      expect(recordLlmUsage).toHaveBeenCalledWith(
        expect.anything(),
        key,
        expect.anything(),
        expect.anything(),
        `anthropic/${key}-model`
      );
    }
  });
});

describe('runReviewNetwork trace rows', () => {
  it("stamps each reviewer's row with the activity id, verdict or crash", async () => {
    activityIdMock.mockReturnValue('5');
    generateMock
      .mockImplementationOnce(async () => ({
        object: { approved: true, findings: [], reviewer: 'SECURITY', severity: 'PASS' },
        usage: { inputTokens: 1, outputTokens: 1 },
      }))
      .mockRejectedValueOnce(new Error('provider timeout'));
    const tracer = new AgentTracer();
    await runReviewNetwork(CODE_RESULT, { tracer });
    const rows = (tracer as unknown as { records: Array<{ outputJson?: unknown }> }).records;
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.outputJson).toMatchObject({ activityId: '5' });
    }
    activityIdMock.mockReturnValue(null);
  });
});

describe('runReviewNetwork agent attribution', () => {
  it("stamps each persona's own Agent row on its row, leaving the persona in toolName", async () => {
    const tracer = new AgentTracer();
    await runReviewNetwork(CODE_RESULT, { tracer });
    const rows = (
      tracer as unknown as {
        records: Array<{ agent?: unknown; toolName?: string }>;
      }
    ).records;
    expect(rows.map((r) => [r.toolName, r.agent]).sort()).toEqual([
      ['DOMAIN_LOGIC', { id: 'domainLogicReviewer-row', version: 3 }],
      ['PERFORMANCE', { id: 'performanceReviewer-row', version: 3 }],
      ['SECURITY', { id: 'securityReviewer-row', version: 3 }],
    ]);
  });
});

describe('runReviewNetwork recalled lessons', () => {
  it('appends the lessons to all three reviewer system prompts, after the cross-repo block', async () => {
    const LESSONS =
      '\n\n## Lessons from Previous Workflows\n<recalled_memory>\n- x\n</recalled_memory>';
    await runReviewNetwork(CODE_RESULT, {
      crossRepoContext: '\n\n## Cross-Repo Dependency Context',
      lessonsContext: LESSONS,
    });
    for (const prompt of Object.values(instructionsById())) {
      expect(prompt.endsWith(LESSONS)).toBe(true);
      expect(prompt).toContain('## Cross-Repo Dependency Context');
    }
  });
});

describe('runReviewNetwork cross-repo context', () => {
  const BLOCK = '\n\n## Cross-Repo Dependency Context\n- acme/api — kinds: code';

  it('appends the block to all three reviewer system prompts', async () => {
    await runReviewNetwork(CODE_RESULT, { crossRepoContext: BLOCK });

    const prompts = instructionsById();
    expect(Object.keys(prompts).sort()).toEqual([
      'domain_logic-reviewer',
      'performance-reviewer',
      'security-reviewer',
    ]);
    for (const prompt of Object.values(prompts)) {
      expect(prompt).toContain('## Cross-Repo Dependency Context');
      expect(prompt).toContain('- acme/api — kinds: code');
    }
  });

  it('leaves the prompts untouched when no block is supplied', async () => {
    await runReviewNetwork(CODE_RESULT);
    for (const prompt of Object.values(instructionsById())) {
      expect(prompt).not.toContain('Cross-Repo Dependency Context');
    }
  });

  it('keeps the block after the success criteria and skill suffixes', async () => {
    await runReviewNetwork(CODE_RESULT, {
      crossRepoContext: BLOCK,
      domainSkillSuffix: 'DOMAIN_SKILL',
      performanceSkillSuffix: 'PERF_SKILL',
      securitySkillSuffix: 'SEC_SKILL',
      successCriteria: ['criterion one'],
    });

    const prompts = instructionsById();
    const domain = prompts['domain_logic-reviewer'];
    expect(domain).toContain('criterion one');
    expect(domain.indexOf('DOMAIN_SKILL')).toBeLessThan(domain.indexOf('Cross-Repo'));
    expect(prompts['security-reviewer'].indexOf('SEC_SKILL')).toBeLessThan(
      prompts['security-reviewer'].indexOf('Cross-Repo')
    );
    expect(prompts['performance-reviewer'].indexOf('PERF_SKILL')).toBeLessThan(
      prompts['performance-reviewer'].indexOf('Cross-Repo')
    );
  });

  it('numbers only the concrete criteria and lists ambiguities as open questions', async () => {
    await runReviewNetwork(CODE_RESULT, {
      successCriteria: ['first criterion', 'AMBIGUOUS: the exact allowed hostnames', 'second one'],
    });
    const domain = instructionsById()['domain_logic-reviewer'];
    expect(domain).toContain('1. first criterion\n2. second one');
    expect(domain).not.toContain('3. second one');
    expect(domain).not.toContain('2. AMBIGUOUS');
    expect(domain).not.toContain('AMBIGUOUS');
    expect(domain).toContain('OPEN QUESTIONS FROM ORIGINAL REQUEST');
    expect(domain).toContain('open questions, not requirements');
    expect(domain).toContain('- the exact allowed hostnames');
    expect(domain.indexOf('For each criterion')).toBeLessThan(domain.indexOf('OPEN QUESTIONS'));
  });

  it('emits no must-satisfy list when every entry is an ambiguity', async () => {
    await runReviewNetwork(CODE_RESULT, { successCriteria: ['AMBIGUOUS: which hosts?'] });
    const domain = instructionsById()['domain_logic-reviewer'];
    expect(domain).not.toContain('must satisfy');
    expect(domain).not.toContain('SUCCESS CRITERIA FROM ORIGINAL REQUEST');
    expect(domain).toContain('- which hosts?');
  });

  it('adds no criteria or question block for an empty or missing list', async () => {
    await runReviewNetwork(CODE_RESULT, { successCriteria: [] });
    await runReviewNetwork(CODE_RESULT);
    for (const call of MockedAgent.mock.calls) {
      const { instructions } = call[0] as unknown as { instructions: string };
      expect(instructions).not.toContain('SUCCESS CRITERIA');
      expect(instructions).not.toContain('OPEN QUESTIONS');
    }
  });

  it('separates a block that carries no leading blank line', async () => {
    await runReviewNetwork(CODE_RESULT, {
      crossRepoContext: '## Cross-Repo Dependency Context',
    });
    for (const prompt of Object.values(instructionsById())) {
      expect(prompt).toContain('\n\n## Cross-Repo Dependency Context');
    }
  });
});

describe('runReviewNetwork per-persona configuration', () => {
  it("builds each reviewer from its own persona's prompt", async () => {
    await runReviewNetwork(CODE_RESULT, {
      domainLogicPrompt: 'DOMAIN ROW',
      performancePrompt: 'PERF ROW',
      securityPrompt: 'SECURITY ROW',
    });
    const prompts = instructionsById();
    expect(prompts['security-reviewer']?.startsWith('SECURITY ROW')).toBe(true);
    expect(prompts['domain_logic-reviewer']?.startsWith('DOMAIN ROW')).toBe(true);
    expect(prompts['performance-reviewer']?.startsWith('PERF ROW')).toBe(true);
  });

  it('falls back to the built-in persona prompts, which differ from one another', async () => {
    await runReviewNetwork(CODE_RESULT);
    const prompts = Object.values(instructionsById());
    expect(new Set(prompts).size).toBe(3);
  });

  it('lets a step-level override replace every persona prompt', async () => {
    await runReviewNetwork(CODE_RESULT, {
      securityPrompt: 'SECURITY ROW',
      systemPromptOverride: 'STEP PROMPT',
    });
    for (const prompt of Object.values(instructionsById())) {
      expect(prompt.startsWith('STEP PROMPT')).toBe(true);
    }
  });

  it("binds each reviewer's model and cost through its own persona key", async () => {
    await runReviewNetwork(CODE_RESULT);
    const modelKeys = vi.mocked(getBoundModel).mock.calls.map((c) => c[0]);
    expect(modelKeys.sort()).toEqual([
      'domainLogicReviewer',
      'performanceReviewer',
      'securityReviewer',
    ]);
    const usageKeys = vi.mocked(recordLlmUsage).mock.calls.map((c) => c[1]);
    expect(usageKeys.sort()).toEqual([
      'domainLogicReviewer',
      'performanceReviewer',
      'securityReviewer',
    ]);
  });
});

describe("runReviewNetwork with a preset's reviewer model", () => {
  const PERSONAS = ['domainLogicReviewer', 'performanceReviewer', 'securityReviewer'];

  it('binds, prices and bills all three personas at the override, keeping their own prompts', async () => {
    await runReviewNetwork(CODE_RESULT, {
      domainLogicPrompt: 'DOMAIN ROW',
      performancePrompt: 'PERFORMANCE ROW',
      reviewerModelSpec: 'openai/gpt-6.1-sol',
      securityPrompt: 'SECURITY ROW',
    });
    expect(getBoundModel).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(getBoundModelWithOverride)
        .mock.calls.map((c) => c[0])
        .sort()
    ).toEqual(PERSONAS);
    for (const call of vi.mocked(getBoundModelWithOverride).mock.calls) {
      expect(call[1]).toBe('openai/gpt-6.1-sol');
    }
    for (const key of PERSONAS) {
      expect(assertRolePricedMock).toHaveBeenCalledWith(key, 'openai/gpt-6.1-sol');
      expect(recordLlmUsage).toHaveBeenCalledWith(
        expect.anything(),
        key,
        expect.anything(),
        expect.anything(),
        'openai/gpt-6.1-sol'
      );
    }
    for (const call of MockedAgent.mock.calls) {
      expect((call[0] as unknown as { model: unknown }).model).toEqual({
        sentinel: 'override-model',
      });
    }
    const prompts = instructionsById();
    expect(prompts['security-reviewer']?.startsWith('SECURITY ROW')).toBe(true);
    expect(prompts['domain_logic-reviewer']?.startsWith('DOMAIN ROW')).toBe(true);
    expect(prompts['performance-reviewer']?.startsWith('PERFORMANCE ROW')).toBe(true);
  });

  it('refuses an unpriced override under a USD cap before any reviewer runs', async () => {
    assertRolePricedMock.mockRejectedValueOnce(unpriced());
    await expect(
      runReviewNetwork(CODE_RESULT, { reviewerModelSpec: 'openai/gpt-6.1-sol' })
    ).rejects.toMatchObject({ type: 'MODEL_UNPRICED' });
    expect(generateMock).not.toHaveBeenCalled();
  });

  it('never uses the override path without a reviewer model', async () => {
    await runReviewNetwork(CODE_RESULT);
    expect(getBoundModelWithOverride).not.toHaveBeenCalled();
  });
});

describe('runReviewNetwork reviewer failures', () => {
  const ok = (severity = 'PASS', approved = true, findings: unknown[] = []) => ({
    object: { approved, findings, reviewer: 'SECURITY', severity },
    usage: { inputTokens: 1, outputTokens: 1 },
  });

  it('rethrows a non-retryable failure (budget) instead of a REVIEWER_CRASH verdict', async () => {
    generateMock
      .mockImplementationOnce(async () => ok())
      .mockImplementationOnce(async () => {
        throw ApplicationFailure.nonRetryable('Budget exhausted', 'BUDGET_EXCEEDED');
      })
      .mockImplementationOnce(async () => ok());
    await expect(runReviewNetwork(CODE_RESULT)).rejects.toMatchObject({
      nonRetryable: true,
      type: 'BUDGET_EXCEEDED',
    });
  });

  it('rethrows ConfigMissingError', async () => {
    vi.mocked(getBoundModel).mockRejectedValueOnce(new ConfigMissingError('no reviewer row'));
    await expect(runReviewNetwork(CODE_RESULT)).rejects.toBeInstanceOf(ConfigMissingError);
  });

  it('fails the review when a persona model cannot be built, not a REVIEWER_CRASH verdict', async () => {
    // The second persona bound (domain logic) cannot be built.
    vi.mocked(getBoundModel)
      .mockResolvedValueOnce({
        model: { sentinel: 'model' },
        spec: 'anthropic/a',
        systemPrompt: null,
      } as never)
      .mockRejectedValueOnce(
        ApplicationFailure.nonRetryable(
          "Provider 'acme' is not built-in and requires an apiBase on its credential.",
          'MODEL_CONFIG_INVALID'
        )
      );
    await expect(runReviewNetwork(CODE_RESULT)).rejects.toMatchObject({
      nonRetryable: true,
      type: 'MODEL_CONFIG_INVALID',
    });
    expect(generateMock).not.toHaveBeenCalled();
  });

  it('throws a retryable failure when every reviewer crashed', async () => {
    generateMock.mockImplementation(async () => {
      throw new Error('provider 503');
    });
    const err = await runReviewNetwork(CODE_RESULT).catch((e) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect(err).toMatchObject({ nonRetryable: false, type: 'REVIEW_NETWORK_UNAVAILABLE' });
    expect(err.message).toContain('provider 503');
  });

  it('keeps the synthetic REVIEWER_CRASH verdict when only some reviewers crashed', async () => {
    generateMock
      .mockImplementationOnce(async () => ok())
      .mockImplementationOnce(async () => {
        throw new Error('provider 503');
      })
      .mockImplementationOnce(async () => ok());
    const result = await runReviewNetwork(CODE_RESULT);
    expect(result.approved).toBe(false);
    const crashed = result.verdicts.find((v) => v.reviewer === 'DOMAIN_LOGIC');
    expect(crashed?.findings[0]?.category).toBe('REVIEWER_CRASH');
    expect(result.rejectionSummary).toContain('provider 503');
  });

  it('treats a structured output that fails the schema as a reviewer failure', async () => {
    generateMock
      .mockImplementationOnce(async () => ok())
      .mockImplementationOnce(async () => ({ object: { approved: true }, usage: undefined }))
      .mockImplementationOnce(async () => ok());
    const result = await runReviewNetwork(CODE_RESULT);
    expect(result.approved).toBe(false);
    expect(result.rejectionSummary).toContain('did not return valid structured output');
  });
});

describe('runReviewNetwork verdict consistency and summary', () => {
  it('treats a CRITICAL verdict as a rejection even when approved is true', async () => {
    generateMock.mockImplementationOnce(async () => ({
      object: {
        approved: true,
        findings: [
          {
            category: 'INJECTION',
            description: 'SQL built by concatenation',
            file: 'a.ts',
            line: 3,
            suggestedFix: 'Use a parameterised query',
          },
        ],
        reviewer: 'SECURITY',
        severity: 'CRITICAL',
      },
      usage: undefined,
    }));
    const result = await runReviewNetwork(CODE_RESULT);
    expect(result.approved).toBe(false);
    expect(result.verdicts.find((v) => v.reviewer === 'SECURITY')?.approved).toBe(false);
    // The fixer sees the problem and its severity, not only the fix.
    expect(result.rejectionSummary).toBe(
      '[SECURITY/CRITICAL] [INJECTION] a.ts:3 — SQL built by concatenation — Suggested fix: Use a parameterised query'
    );
  });

  it('names a reviewer that rejected without findings', async () => {
    generateMock.mockImplementationOnce(async () => ({
      object: { approved: false, findings: [], reviewer: 'SECURITY', severity: 'WARNING' },
      usage: undefined,
    }));
    const result = await runReviewNetwork(CODE_RESULT);
    expect(result.approved).toBe(false);
    expect(result.rejectionSummary).toContain('rejected without findings: SECURITY');
  });
});

describe('rejection fingerprint', () => {
  const finding = (category: string, file: string) => ({
    category,
    description: 'd',
    file,
    suggestedFix: 'f',
  });

  it('is sorted and counted, and names only rejecting verdicts', () => {
    expect(
      fingerprintRejections([
        {
          approved: false,
          findings: [finding('B', 'z.ts'), finding('A', 'a.ts'), finding('A', 'a.ts')],
          reviewer: 'DOMAIN_LOGIC',
          severity: 'WARNING',
        },
        {
          approved: true,
          findings: [finding('NIT', 'n.ts')],
          reviewer: 'SECURITY',
          severity: 'PASS',
        },
      ])
    ).toBe('DOMAIN_LOGIC|A|a.ts×2;DOMAIN_LOGIC|B|z.ts×1');
  });

  it('differs when a count falls, though the keys are the same', () => {
    const rejection = (n: number): ReviewVerdict[] => [
      {
        approved: false,
        findings: Array.from({ length: n }, () => finding('A', 'a.ts')),
        reviewer: 'DOMAIN_LOGIC',
        severity: 'WARNING',
      },
    ];
    expect(fingerprintRejections(rejection(2))).not.toBe(fingerprintRejections(rejection(1)));
    expect(fingerprintRejections(rejection(2))).toBe(fingerprintRejections(rejection(2)));
  });

  it('leaves out a reviewer crash, and is undefined when nothing else is left', () => {
    expect(
      fingerprintRejections([
        {
          approved: false,
          findings: [finding('REVIEWER_CRASH', '')],
          reviewer: 'SECURITY',
          severity: 'CRITICAL',
        },
      ])
    ).toBeUndefined();
  });

  it('is on a rejected result and absent from an approval', async () => {
    generateMock.mockImplementationOnce(async () => ({
      object: {
        approved: false,
        findings: [finding('UNMET_SUCCESS_CRITERION', 'a.ts')],
        reviewer: 'DOMAIN_LOGIC',
        severity: 'WARNING',
      },
      usage: undefined,
    }));
    const rejected = await runReviewNetwork(CODE_RESULT);
    expect(rejected.rejectionFingerprint).toBeDefined();
    const approved = await runReviewNetwork(CODE_RESULT);
    expect(approved.rejectionFingerprint).toBeUndefined();
  });
});
