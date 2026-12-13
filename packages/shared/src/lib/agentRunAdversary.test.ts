import { describe, expect, it } from 'vitest';
import {
  ADVERSARY_MAX_KEPT_FINDINGS,
  AdversaryVerdictSchema,
  AgentRunAdversaryRequestSchema,
  AgentRunPayloadSchema,
  isAdversaryApproved,
  isSelectableModel,
  ModelSpecSchema,
} from './agentRun.js';

describe('adversary contract', () => {
  it('approves only when the model says so and nothing CRITICAL or HIGH remains', () => {
    const base = { findings: [], summary: 's' };
    expect(isAdversaryApproved({ ...base, approved: true })).toBe(true);
    expect(isAdversaryApproved({ ...base, approved: false })).toBe(false);
    for (const severity of ['CRITICAL', 'HIGH'] as const) {
      expect(
        isAdversaryApproved({
          ...base,
          approved: true,
          findings: [{ detail: 'd', severity, title: 't' }],
        })
      ).toBe(false);
    }
    expect(
      isAdversaryApproved({
        ...base,
        approved: true,
        findings: [{ detail: 'd', severity: 'LOW', title: 't' }],
      })
    ).toBe(true);
  });

  it('bounds the verdict', () => {
    const finding = { detail: 'd', severity: 'LOW', title: 't' };
    expect(
      AdversaryVerdictSchema.safeParse({
        approved: true,
        findings: Array.from({ length: ADVERSARY_MAX_KEPT_FINDINGS + 1 }, () => finding),
        summary: 's',
      }).success
    ).toBe(false);
  });

  it('accepts provider/model specs and refuses malformed ones', () => {
    expect(ModelSpecSchema.safeParse('deepseek/deepseek-v4.1-flash').success).toBe(true);
    expect(ModelSpecSchema.safeParse('no-slash').success).toBe(false);
  });

  it('matches the allowlist exactly', () => {
    expect(isSelectableModel('anthropic/claude-opus-5-5', ['anthropic/claude-opus-5-5'])).toBe(
      true
    );
    expect(isSelectableModel('anthropic/claude-opus-5', ['anthropic/claude-opus-5-5'])).toBe(false);
  });

  it('bounds launch rounds and refuses unknown keys', () => {
    expect(AgentRunAdversaryRequestSchema.safeParse({ rounds: 0 }).success).toBe(false);
    expect(AgentRunAdversaryRequestSchema.safeParse({ rounds: 6 }).success).toBe(false);
    expect(AgentRunAdversaryRequestSchema.safeParse({ enabled: false }).success).toBe(false);
  });

  it('carries model and adversary on the payload', () => {
    const parsed = AgentRunPayloadSchema.parse({
      adversary: { model: 'anthropic/claude-opus-5-5', rounds: 1 },
      agentRef: 'implementer',
      model: 'deepseek/deepseek-v4.1-flash',
    });
    expect(parsed.model).toBe('deepseek/deepseek-v4.1-flash');
    expect(parsed.adversary).toEqual({ model: 'anthropic/claude-opus-5-5', rounds: 1 });
  });
});

describe('seeded adversary persona', () => {
  it('is seeded under ADVERSARY_AGENT_KEY', async () => {
    const { SWE_AGENTS } = await import('./syncBuiltins.js');
    const { ADVERSARY_AGENT_KEY } = await import('./agentRun.js');
    expect(SWE_AGENTS.some((def) => def.key === ADVERSARY_AGENT_KEY)).toBe(true);
  });
});
