import type { AgentRunLimits } from '@auto-swe/shared/types/api';
import { describe, expect, it } from 'vitest';
import {
  AGENT_RUN_MAX_PROMPT_CHARS,
  type AgentRunFormValues,
  buildAgentRef,
  buildLaunchBody,
  classifyAgentRunFailure,
  describeLaunchError,
  idempotencyFor,
  parseAgentRunOutcome,
  validateAgentRunForm,
} from './agentRun';
import { ApiError } from './api';

const LIMITS: AgentRunLimits = {
  concurrency: { global: 4, perTeam: 2 },
  enabled: true,
  maxSteps: { ceiling: 50, max: 500, min: 1 },
  maxWallClockSeconds: { ceiling: 1800, max: 14400, min: 60 },
};

const OK: AgentRunFormValues = {
  agentKey: 'contentWriter',
  deliver: 'none',
  maxSteps: '',
  maxWallClockSeconds: '',
  pinnedVersion: null,
  prompt: 'fix the typo',
  repoId: 'repo-1',
};

describe('buildAgentRef', () => {
  it('floats without a pin and pins with one', () => {
    expect(buildAgentRef('contentWriter', null)).toBe('contentWriter');
    expect(buildAgentRef('contentWriter', 3)).toBe('contentWriter@3');
  });
});

describe('validateAgentRunForm', () => {
  it('accepts a minimal form', () => {
    expect(validateAgentRunForm(OK, LIMITS)).toEqual({});
  });

  it('requires an agent, a repository and a prompt', () => {
    const e = validateAgentRunForm({ ...OK, agentKey: '', prompt: '  ', repoId: '' }, LIMITS);
    expect(Object.keys(e).sort()).toEqual(['agentKey', 'prompt', 'repoId']);
  });

  it('bounds the prompt length', () => {
    const long = 'x'.repeat(AGENT_RUN_MAX_PROMPT_CHARS + 1);
    expect(validateAgentRunForm({ ...OK, prompt: long }, LIMITS).prompt).toMatch(/at most/);
    expect(
      validateAgentRunForm({ ...OK, prompt: 'x'.repeat(AGENT_RUN_MAX_PROMPT_CHARS) }, LIMITS)
    ).toEqual({});
  });

  it('lets a cap lower the ceiling, equal it, and refuses one above it', () => {
    expect(validateAgentRunForm({ ...OK, maxSteps: '10' }, LIMITS)).toEqual({});
    expect(validateAgentRunForm({ ...OK, maxSteps: '50' }, LIMITS)).toEqual({});
    expect(validateAgentRunForm({ ...OK, maxSteps: '51' }, LIMITS).maxSteps).toMatch(
      /ceiling of 50/
    );
    expect(
      validateAgentRunForm({ ...OK, maxWallClockSeconds: '1801' }, LIMITS).maxWallClockSeconds
    ).toMatch(/ceiling of 1800/);
  });

  it('enforces the minimum wall clock', () => {
    expect(
      validateAgentRunForm({ ...OK, maxWallClockSeconds: '59' }, LIMITS).maxWallClockSeconds
    ).toMatch(/at least 60/);
  });

  it.each(['0', '-3', '1.5', '1e3', 'abc', '07'])('refuses %s as a cap', (raw) => {
    expect(validateAgentRunForm({ ...OK, maxSteps: raw }, LIMITS).maxSteps).toBeDefined();
  });

  it('falls back to the hard bounds when the limits did not load', () => {
    expect(validateAgentRunForm({ ...OK, maxSteps: '500' }, undefined)).toEqual({});
    expect(validateAgentRunForm({ ...OK, maxSteps: '501' }, undefined).maxSteps).toBeDefined();
  });
});

describe('buildLaunchBody model overrides', () => {
  it('omits model and adversary unless something was changed', () => {
    const body = buildLaunchBody({ ...OK, adversaryModel: 'default', workerModel: 'default' });
    expect(body).not.toHaveProperty('model');
    expect(body).not.toHaveProperty('adversary');
    expect(buildLaunchBody({ ...OK, adversaryRounds: '' })).not.toHaveProperty('adversary');
  });

  it('sends only the changed fields', () => {
    expect(buildLaunchBody({ ...OK, workerModel: 'openai/gpt-6-astra' })).toMatchObject({
      model: 'openai/gpt-6-astra',
    });
    expect(buildLaunchBody({ ...OK, adversaryRounds: '1' }).adversary).toEqual({ rounds: 1 });
    expect(
      buildLaunchBody({ ...OK, adversaryModel: 'google/gemini-3.1-pro-preview' }).adversary
    ).toEqual({ model: 'google/gemini-3.1-pro-preview' });
  });
});

describe('parseAgentRunOutcome adversary', () => {
  it('reads a known status tolerantly and ignores an unknown one', () => {
    expect(parseAgentRunOutcome({ adversary: { status: 'bogus' } })?.adversary).toBeNull();
    const a = parseAgentRunOutcome({
      adversary: {
        findings: [{ severity: 'nope', title: 't' }, 3],
        roundsRun: 1,
        status: 'skipped',
      },
    })?.adversary;
    expect(a?.status).toBe('skipped');
    expect(a?.findings).toEqual([{ detail: '', severity: 'LOW', title: 't' }]);
  });

  it('reads version fallbacks: a parent, an execution mismatch, and drops a malformed one', () => {
    const a = parseAgentRunOutcome({
      adversary: {
        roundsRun: 1,
        status: 'approved',
        versionFallbacks: [
          { inheritedBy: 'sec', key: 'reviewer', requested: 2, resolved: 4, side: 'worker' },
          { key: 'sec', reason: 'execution_mismatch', resolved: 3, side: 'worker' },
          { key: 'adv', resolved: 3, side: 'adversary' },
        ],
      },
    })?.adversary;
    expect(a?.versionFallbacks).toEqual([
      { inheritedBy: 'sec', key: 'reviewer', requested: 2, resolved: 4, side: 'worker' },
      { key: 'sec', reason: 'execution_mismatch', resolved: 3, side: 'worker' },
    ]);
  });
});

describe('buildLaunchBody', () => {
  it('omits blank caps and builds the ref', () => {
    expect(buildLaunchBody({ ...OK, pinnedVersion: 2 })).toEqual({
      agent: 'contentWriter@2',
      deliver: 'none',
      maxSteps: undefined,
      maxWallClockSeconds: undefined,
      prompt: 'fix the typo',
      repoId: 'repo-1',
    });
  });

  it('sends a network choice only when one is made', () => {
    expect(buildLaunchBody(OK)).not.toHaveProperty('egressPolicy');
    expect(buildLaunchBody({ ...OK, networkAccess: 'team' })).not.toHaveProperty('egressPolicy');
    expect(buildLaunchBody({ ...OK, networkAccess: 'blocked' }).egressPolicy).toBe('blocked');
  });

  it('sends caps as numbers', () => {
    const b = buildLaunchBody({ ...OK, maxSteps: ' 12 ', maxWallClockSeconds: '300' });
    expect(b.maxSteps).toBe(12);
    expect(b.maxWallClockSeconds).toBe(300);
  });
});

describe('idempotencyFor', () => {
  it('reuses the key for an identical resubmission and mints a new one when anything changes', () => {
    let n = 0;
    const mint = () => `k${++n}`;
    const a = idempotencyFor(null, { p: 1 }, mint);
    const again = idempotencyFor(a, { p: 1 }, mint);
    expect(again).toBe(a);
    const changed = idempotencyFor(a, { p: 2 }, mint);
    expect(changed.key).toBe('k2');
  });
});

describe('describeLaunchError', () => {
  const e = (status: number, code: string | null, message = 'm') =>
    new ApiError(message, status, code);

  it.each([
    ['AGENT_RUN_CONCURRENCY_EXCEEDED', 429, /in flight/, true],
    ['AGENT_RUNS_DISABLED', 403, /turned off/, false],
    ['CAP_EXCEEDS_CEILING', 400, /ceiling/, false],
    ['AGENT_PIN_SHADOWED', 400, /cannot be pinned/, false],
    ['AGENT_NOT_LAUNCHABLE', 400, /cannot be launched/, false],
    ['AGENT_NOT_FOUND', 404, /not found/i, false],
    ['REPO_HOST_NOT_ALLOWED', 422, /host/i, false],
    ['EGRESS_POLICY_WIDENS', 400, /looser/, false],
    ['MODEL_NOT_ALLOWED', 400, /model is not allowed/, false],
    ['MODEL_RUNTIME_UNSUPPORTED', 400, /runtime cannot use that model/, false],
    ['ADVERSARY_NOT_LAUNCHABLE', 400, /adversary agent cannot be launched/, false],
    ['ROUNDS_EXCEED_DEFAULT', 400, /More reviews than the agent allows/, false],
  ])('explains %s', (code, status, title, retryable) => {
    const v = describeLaunchError(e(status, code));
    expect(v.title).toMatch(title);
    expect(v.retryable).toBe(retryable);
    expect(v.message).toBe('m');
  });

  it.each([
    ['ORG_BUDGET_EXCEEDED', /organization budget/, /organization administrator/],
    ['TEAM_BUDGET_EXCEEDED', /team budget/, /team admin or an organization admin/],
  ])('explains %s without an amount and names who can change the limit', (code, title, who) => {
    const v = describeLaunchError(e(402, code, 'Budget exceeded: $1234.50 of $1000'));
    expect(v.title).toMatch(title);
    expect(v.message).not.toMatch(/\$|1234/);
    expect(v.hint).toMatch(who);
    expect(v.retryable).toBe(false);
  });

  it('never prints the server message of an uncoded 402, which could carry an amount', () => {
    const v = describeLaunchError(e(402, null, 'Budget exceeded: $1234.50 of $1000'));
    expect(v.message).not.toMatch(/\$|1234/);
    expect(v.hint).toMatch(/organization administrator/);
  });

  it.each(['REPOSITORY_VIEW_ONLY'])(
    'explains the view-only refusal %s with fixed wording',
    (code) => {
      const v = describeLaunchError(e(403, code, 'server says: team t-123 cannot launch ($5)'));
      expect(v.title).toBe('View only');
      expect(v.message).toBe('This repository is view only for your team.');
      expect(JSON.stringify(v)).not.toMatch(/t-123|\$5|server says/);
      expect(v.retryable).toBe(false);
    }
  );

  it('does not guess view only from the text of another 403', () => {
    const v = describeLaunchError(e(403, 'FORBIDDEN', 'This repository is view-only for team x'));
    expect(v.title).toBe('Not allowed');
  });

  it('marks RUN_CONFLICT as a possible duplicate, not a failure to retry', () => {
    const v = describeLaunchError(e(409, 'RUN_CONFLICT'));
    expect(v.duplicate).toBe(true);
    expect(v.retryable).toBe(false);
  });

  it('falls back on the status for uncoded errors and on a retry for a plain Error', () => {
    expect(describeLaunchError(e(402, null)).title).toMatch(/budget/i);
    expect(describeLaunchError(e(403, 'FORBIDDEN')).title).toBe('Not allowed');
    expect(describeLaunchError(new Error('Failed to fetch'))).toMatchObject({
      message: 'Failed to fetch',
      retryable: true,
    });
  });
});

describe('parseAgentRunOutcome', () => {
  it('reads the terminate result', () => {
    const o = parseAgentRunOutcome({
      branch: 'auto/agent-1',
      deliver: 'draft_pr',
      diff: 'diff --git a b',
      diffTruncated: true,
      diffVerified: true,
      filesChanged: [{ linesAdded: 2, linesRemoved: 1, operation: 'MODIFY', path: 'a.md' }],
      gate: 'passed',
      headSha: 'abc',
      prNumber: 7,
      prUrl: 'https://github.com/o/r/pull/7',
      stoppedReason: 'max_steps',
      text: 'done',
    });
    expect(o).toMatchObject({
      branch: 'auto/agent-1',
      deliver: 'draft_pr',
      diffTruncated: true,
      diffVerified: true,
      gate: 'passed',
      prNumber: 7,
      stoppedReason: 'max_steps',
    });
    expect(o?.filesChanged).toEqual([
      { linesAdded: 2, linesRemoved: 1, operation: 'MODIFY', path: 'a.md' },
    ]);
  });

  it('treats an absent diffVerified as unverified and tolerates a sparse result', () => {
    const o = parseAgentRunOutcome({ text: 'hi' });
    expect(o).toMatchObject({
      deliver: 'none',
      diff: '',
      diffVerified: false,
      filesChanged: [],
      gate: null,
      prUrl: null,
    });
    expect(parseAgentRunOutcome(null)).toBeNull();
    expect(parseAgentRunOutcome('x')).toBeNull();
  });

  it('reads what became of the MCP connection, ignoring anything else', () => {
    expect(parseAgentRunOutcome({ mcp: 'dropped_unreachable' })).toMatchObject({
      mcp: 'dropped_unreachable',
      mcpEgressRestricted: false,
    });
    expect(parseAgentRunOutcome({ mcp: 'bound', mcpEgress: 'restricted' })).toMatchObject({
      mcp: 'bound',
      mcpEgressRestricted: true,
    });
    expect(parseAgentRunOutcome({ mcp: 'bogus' })).toMatchObject({ mcp: null });
  });
});

describe('classifyAgentRunFailure', () => {
  it.each([
    'SECURITY_GATE_FAILURE',
    'SECURITY_GATE_UNAVAILABLE',
    'AGENT_RUN_PUSH_POLICY',
    'AGENT_RUN_PATH_OUT_OF_SCOPE',
    'AGENT_RUN_DIFF_TOO_LARGE',
    'AGENT_RUN_EXPORT_TOO_LARGE',
    'DRAFT_PR_UNSUPPORTED',
    'PR_CREATE_FAILED',
    'AGENT_RUN_CONCURRENCY_EXCEEDED',
    'AGENT_RUNS_DISABLED',
    'BUDGET_EXCEEDED',
    'MODEL_UNPRICED',
    'PUSH_PERMISSION_REQUIRED',
  ])('recognises the %s type the interpreter records', (code) => {
    expect(classifyAgentRunFailure(`${code}: whatever the message says`)?.code).toBe(code);
  });

  it('keys on the type, so agent-chosen text in the message cannot change the verdict', () => {
    const spoof =
      'AGENT_RUN_PUSH_POLICY: Push policy refused this change:\n- SECURITY_GATE_FAILURE: x.md';
    expect(classifyAgentRunFailure(spoof)?.code).toBe('AGENT_RUN_PUSH_POLICY');
    // Wording alone, with no recorded type, says nothing.
    expect(classifyAgentRunFailure('Security scan failed with critical findings')).toBeNull();
    expect(classifyAgentRunFailure('mentions SECURITY_GATE_FAILURE: mid-text')).toBeNull();
  });

  it('says nothing about an unrecognised or missing error', () => {
    expect(classifyAgentRunFailure('socket hang up')).toBeNull();
    expect(classifyAgentRunFailure('SOMETHING_ELSE: x')).toBeNull();
    expect(classifyAgentRunFailure(null)).toBeNull();
  });
});

describe('buildLaunchBody budget tier', () => {
  it('sends a tier above STANDARD and leaves the default out', () => {
    expect(buildLaunchBody({ ...OK, budgetTier: 'LARGE' })).toMatchObject({ budgetTier: 'LARGE' });
    expect(buildLaunchBody({ ...OK, budgetTier: 'STANDARD' })).not.toHaveProperty('budgetTier');
    expect(buildLaunchBody(OK)).not.toHaveProperty('budgetTier');
  });
});
