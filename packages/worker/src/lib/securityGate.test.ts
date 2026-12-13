import { ApplicationFailure } from '@temporalio/activity';
import { describe, expect, it, vi } from 'vitest';
import type { AgentTracer } from './agentTracer.js';
import {
  assertDiffWithinGateLimit,
  runPostDiffSecurityGate,
  runPostDiffSecurityGateInParts,
  SECURITY_GATE_MAX_DIFF_CHARS,
  type SecurityGateScanners,
} from './securityGate.js';

function tracer() {
  const addActivityEvent = vi.fn();
  return { addActivityEvent, tracer: { addActivityEvent } as unknown as AgentTracer };
}

function scanners() {
  return {
    scanDiffForCodeIssues: vi.fn<SecurityGateScanners['scanDiffForCodeIssues']>(async () => []),
    scanDiffForSecurityIssues: vi.fn<SecurityGateScanners['scanDiffForSecurityIssues']>(
      async () => ({ findings: [], passed: true })
    ),
  };
}

async function failureOf(p: Promise<unknown>): Promise<ApplicationFailure> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ApplicationFailure) {
      return err;
    }
    throw err;
  }
  throw new Error('expected the gate to fail');
}

describe('runPostDiffSecurityGate', () => {
  it('refuses a diff over the bound without reading it or asking a model', async () => {
    const s = scanners();
    const t = tracer();
    const diff = `diff --git a/a b/a\n+${'x'.repeat(SECURITY_GATE_MAX_DIFF_CHARS)}`;
    const failure = await failureOf(runPostDiffSecurityGate(diff, t.tracer, s));
    expect(failure).toMatchObject({ nonRetryable: true, type: 'SECURITY_GATE_DIFF_TOO_LARGE' });
    expect(failure.details?.[0]).toEqual({
      chars: diff.length,
      limit: SECURITY_GATE_MAX_DIFF_CHARS,
    });
    expect(s.scanDiffForCodeIssues).not.toHaveBeenCalled();
    expect(s.scanDiffForSecurityIssues).not.toHaveBeenCalled();
    expect(t.addActivityEvent).toHaveBeenCalledWith({
      name: 'security_gate.diff_too_large',
      outputJson: { chars: diff.length, limit: SECURITY_GATE_MAX_DIFF_CHARS },
    });
  });

  it('gates a diff exactly at the bound', async () => {
    const s = scanners();
    const diff = 'x'.repeat(SECURITY_GATE_MAX_DIFF_CHARS);
    await expect(runPostDiffSecurityGate(diff, tracer().tracer, s)).resolves.toEqual([]);
    expect(s.scanDiffForSecurityIssues).toHaveBeenCalledWith(diff);
  });

  it('takes a caller-supplied bound for the pre-push check', () => {
    const t = tracer();
    expect(() => assertDiffWithinGateLimit('abc', t.tracer, 3)).not.toThrow();
    expect(() => assertDiffWithinGateLimit('abcd', t.tracer, 3)).toThrow(/over the 3/);
  });

  it('refuses a NUL byte in a text file without asking a model', async () => {
    const s = scanners();
    const t = tracer();
    const diff =
      '[NUL byte in text file src/evil.js]\ndiff --git a/src/evil.js b/src/evil.js\n+// \\0\n';
    const failure = await failureOf(runPostDiffSecurityGate(diff, t.tracer, s));
    expect(failure).toMatchObject({ nonRetryable: true, type: 'SECURITY_GATE_FAILURE' });
    expect(failure.message).toContain('src/evil.js');
    expect(failure.details?.[0]).toMatchObject({
      findings: [expect.objectContaining({ file: 'src/evil.js', severity: 'CRITICAL' })],
    });
    expect(s.scanDiffForSecurityIssues).not.toHaveBeenCalled();
    expect(s.scanDiffForCodeIssues).not.toHaveBeenCalled();
  });

  it('does not take a content line for a NUL notice', async () => {
    const s = scanners();
    const diff = 'diff --git a/a b/a\n+[NUL byte in text file a]\n';
    await expect(runPostDiffSecurityGate(diff, tracer().tracer, s)).resolves.toEqual([]);
  });

  it('returns the advisory findings when the gate passes', async () => {
    const s = scanners();
    const finding = { file: 'a.ts', label: 'code-eval', line: 1, match: 'x' };
    s.scanDiffForCodeIssues.mockResolvedValue([finding]);
    const t = tracer();
    await expect(runPostDiffSecurityGate('diff', t.tracer, s)).resolves.toEqual([finding]);
    expect(s.scanDiffForSecurityIssues).toHaveBeenCalledWith('diff');
    expect(t.addActivityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'code_security.scan', outputJson: expect.anything() })
    );
  });

  it('degrades, rather than aborts, when the advisory code scanner throws', async () => {
    const s = scanners();
    s.scanDiffForCodeIssues.mockRejectedValue(new Error('pattern db down'));
    const t = tracer();
    await expect(runPostDiffSecurityGate('diff', t.tracer, s)).resolves.toEqual([]);
    expect(t.addActivityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'pattern db down', outputJson: { degraded: true } })
    );
    expect(s.scanDiffForSecurityIssues).toHaveBeenCalled();
  });

  it('turns a gate that throws into non-retryable SECURITY_GATE_UNAVAILABLE', async () => {
    const s = scanners();
    s.scanDiffForSecurityIssues.mockRejectedValue(new Error('provider 500'));
    const f = await failureOf(runPostDiffSecurityGate('diff', tracer().tracer, s));
    expect(f.type).toBe('SECURITY_GATE_UNAVAILABLE');
    expect(f.nonRetryable).toBe(true);
    expect(f.message).toBe('Security gate could not complete: provider 500');
  });

  it('passes a budget stop through as BUDGET_EXCEEDED', async () => {
    const s = scanners();
    const budget = ApplicationFailure.nonRetryable('over', 'BUDGET_EXCEEDED');
    s.scanDiffForSecurityIssues.mockRejectedValue(budget);
    expect(await failureOf(runPostDiffSecurityGate('diff', tracer().tracer, s))).toBe(budget);
  });

  it('passes a retryable price-lookup failure through unchanged', async () => {
    const s = scanners();
    const unavailable = ApplicationFailure.retryable(
      'catalog unreachable',
      'MODEL_PRICE_UNAVAILABLE'
    );
    s.scanDiffForSecurityIssues.mockRejectedValue(unavailable);
    expect(await failureOf(runPostDiffSecurityGate('diff', tracer().tracer, s))).toBe(unavailable);
  });

  it('turns a critical finding into SECURITY_GATE_FAILURE with the findings', async () => {
    const s = scanners();
    const findings = [
      {
        category: 'secrets',
        description: 'hardcoded key',
        file: 'src/a.ts',
        line: 3,
        severity: 'CRITICAL' as const,
        suggestedFix: 'remove',
      },
    ];
    s.scanDiffForSecurityIssues.mockResolvedValue({ findings, passed: false });
    const f = await failureOf(runPostDiffSecurityGate('diff', tracer().tracer, s));
    expect(f.type).toBe('SECURITY_GATE_FAILURE');
    expect(f.nonRetryable).toBe(true);
    expect(f.message).toBe(
      'Security scan failed with critical findings:\n[CRITICAL] src/a.ts:3 — secrets: hardcoded key'
    );
    expect(f.details).toEqual([{ findings }]);
  });
});

describe('callers that do not opt in to parts', () => {
  it('read a diff up to the one-call bound in one call, whole and unframed', async () => {
    const s = scanners();
    const half = Math.floor(SECURITY_GATE_MAX_DIFF_CHARS / 2) - 40;
    const diff = `diff --git a/a b/a\n+${'a'.repeat(half)}\ndiff --git a/b b/b\n+${'b'.repeat(half)}\n`;
    expect(diff.length).toBeLessThanOrEqual(SECURITY_GATE_MAX_DIFF_CHARS);
    await runPostDiffSecurityGate(diff, tracer().tracer, s);
    expect(s.scanDiffForSecurityIssues).toHaveBeenCalledTimes(1);
    expect(s.scanDiffForSecurityIssues).toHaveBeenCalledWith(diff);
  });

  it('refuse a larger diff, unread, even through the parts entry point without a limit', async () => {
    const s = scanners();
    const diff = `diff --git a/a b/a\n+${'a'.repeat(SECURITY_GATE_MAX_DIFF_CHARS)}\n`;
    await expect(runPostDiffSecurityGate(diff, tracer().tracer, s)).rejects.toMatchObject({
      type: 'SECURITY_GATE_DIFF_TOO_LARGE',
    });
    await expect(
      runPostDiffSecurityGateInParts(diff, tracer().tracer, s, { partChars: 300_000 })
    ).rejects.toMatchObject({ type: 'SECURITY_GATE_DIFF_TOO_LARGE' });
    expect(s.scanDiffForCodeIssues).not.toHaveBeenCalled();
    expect(s.scanDiffForSecurityIssues).not.toHaveBeenCalled();
  });
});
