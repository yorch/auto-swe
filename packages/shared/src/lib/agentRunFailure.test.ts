import { describe, expect, it } from 'vitest';
import {
  classifyAgentRunFailure,
  failureNextStep,
  failureTypeCode,
  retryAdvice,
  retryCannotHelpReason,
} from './agentRunFailure.js';

const none = () => false;
const all = () => true;

describe('failureTypeCode', () => {
  it('reads the leading TYPE token only', () => {
    expect(failureTypeCode('CONFIG_MISSING: no token')).toBe('CONFIG_MISSING');
    expect(failureTypeCode('boom CONFIG_MISSING: no token')).toBeNull();
    expect(failureTypeCode(null)).toBeNull();
  });
});

describe('failureNextStep', () => {
  it('gives someone who holds the capability the page that fixes it', () => {
    const next = failureNextStep(
      'CONFIG_MISSING: no token',
      (c) => c === 'platform.integrations.manage'
    );
    expect(next).toMatchObject({ href: '/admin/integrations', linkLabel: 'Open Integrations' });
    expect(next?.text).toContain('Admin > Integrations');
  });

  it('tells anyone else whom to ask, with no link and no admin path', () => {
    const next = failureNextStep('CONFIG_MISSING: no token', none);
    expect(next?.href).toBeUndefined();
    expect(next?.text).toContain('Ask a platform admin');
    expect(next?.text).not.toContain('/admin');
    expect(next?.capability).toBe('platform.integrations.manage');
  });

  it('asks for the capability the fixing page needs, not any admin capability', () => {
    const next = failureNextStep('MODEL_UNPRICED: x', (c) => c === 'platform.integrations.manage');
    expect(next?.href).toBeUndefined();
    expect(failureNextStep('MODEL_UNPRICED: x', all)?.href).toBe('/models?tab=catalog');
  });

  it('says nothing for a failure that is not configuration', () => {
    expect(failureNextStep('AGENT_RUN_PUSH_POLICY: x', all)).toBeNull();
    expect(failureNextStep('tests failed', all)).toBeNull();
  });

  it('keys on the TYPE token, not on wording an agent could influence', () => {
    expect(failureNextStep('TEST_FAILED: CONFIG_MISSING: x', all)).toBeNull();
  });
});

describe('explanations', () => {
  it('do not point every reader at an admin page', () => {
    for (const code of ['CONFIG_MISSING', 'MODEL_UNPRICED']) {
      const view = classifyAgentRunFailure(`${code}: x`);
      expect(view?.explanation).not.toMatch(/\/admin|platform admin adds|Add the model's price/);
    }
  });
});

describe('retryCannotHelpReason', () => {
  it.each([
    'CONFIG_MISSING',
    'CREDENTIAL_UNREADABLE',
    'REPO_CREDENTIAL_HOST_MISMATCH',
    'AGENT_RUNS_DISABLED',
    'EGRESS_POLICY_UNENFORCEABLE',
    'MODEL_UNPRICED',
  ])('names why a retry of %s cannot help', (code) => {
    expect(retryCannotHelpReason(`${code}: x`)).toMatch(/another attempt/);
  });

  it.each([
    'AGENT_RUN_PUSH_POLICY: x',
    'SECURITY_GATE_FAILURE: x',
    'BUDGET_EXCEEDED: x',
    'TEST_INTEGRITY_GUARD: x',
    'tests failed',
    null,
  ])('keeps retry for %s', (error) => {
    expect(retryCannotHelpReason(error)).toBeNull();
  });

  // Instructions to the agent can change what a push or path-scope refusal does, so these two
  // keep "Retry with instructions" and are never in the withheld list.
  it.each(['AGENT_RUN_PUSH_POLICY', 'AGENT_RUN_PATH_OUT_OF_SCOPE'])(
    'never withholds the retry with instructions for %s',
    (code) => {
      expect(retryCannotHelpReason(`${code}: x`)).toBeNull();
      expect(retryCannotHelpReason(code)).toBeNull();
    }
  );
});

describe('retryAdvice', () => {
  const PERMANENT = ['AGENT_NOT_LAUNCHABLE', 'SCM_PROVIDER_UNSUPPORTED'];
  const UP_FRONT = [
    'AGENT_NOT_LAUNCHABLE',
    'CONFIG_MISSING',
    'REPO_CREDENTIAL_HOST_MISMATCH',
    'REPO_HOST_MISCONFIGURED',
    'REPO_INSTALLATION_HOST_MISMATCH',
  ];
  const UP_FRONT_FOR_AGENT_RUNS = [
    'AGENT_RUNS_DISABLED',
    'PUSH_PERMISSION_REQUIRED',
    'REPO_HOST_NOT_ALLOWED',
  ];
  const ALL = [
    'AGENT_NOT_LAUNCHABLE',
    'AGENT_RUNS_DISABLED',
    'CONFIG_MISSING',
    'CREDENTIAL_UNREADABLE',
    'EGRESS_POLICY_UNENFORCEABLE',
    'HARNESS_POLICY_UNENFORCEABLE',
    'HARNESS_UNSUPPORTED_MODEL',
    'MODEL_CONFIG_INVALID',
    'MODEL_UNPRICED',
    'PLUGIN_NOT_ENABLED',
    'PUSH_PERMISSION_REQUIRED',
    'REPO_CREDENTIAL_HOST_MISMATCH',
    'REPO_HOST_MISCONFIGURED',
    'REPO_HOST_NOT_ALLOWED',
    'REPO_INSTALLATION_HOST_MISMATCH',
    'REPO_NOT_VISIBLE_TO_INSTALLATION',
    'SCM_PROVIDER_UNSUPPORTED',
    'WORKSPACE_BACKEND_UNSUPPORTED',
  ];

  it.each(ALL)('classifies %s', (code) => {
    const advice = retryAdvice(`${code}: x`);
    expect(advice?.reason).toBe(retryCannotHelpReason(`${code}: x`));
    expect(advice?.permanent).toBe(PERMANENT.includes(code));
    expect(advice?.refusedUpFront).toBe(UP_FRONT.includes(code));
  });

  it.each(ALL)('classifies %s on the agent-run path', (code) => {
    const advice = retryAdvice(`${code}: x`, { isAgentRun: true });
    expect(advice?.refusedUpFront).toBe(
      UP_FRONT.includes(code) || UP_FRONT_FOR_AGENT_RUNS.includes(code)
    );
  });

  it('knows exactly the withheld codes', () => {
    expect(ALL).toHaveLength(18);
    expect(retryAdvice('AGENT_RUN_PUSH_POLICY: x')).toBeNull();
    expect(retryAdvice('AGENT_RUN_PATH_OUT_OF_SCOPE: x')).toBeNull();
  });

  // The launcher's GitHub access or an administrator's waiver fixes it, not instructions; the agent
  // re-run's launch asks GitHub again before the attempt starts.
  it('offers a plain Retry for a push-permission refusal, refused up front on an agent re-run', () => {
    const agentRun = retryAdvice('PUSH_PERMISSION_REQUIRED: no push', { isAgentRun: true });
    expect(agentRun).toMatchObject({ permanent: false, refusedUpFront: true });
    expect(agentRun?.reason).toMatch(/push permission/);
    expect(agentRun?.reason).toMatch(/administrator waives/);
    expect(retryAdvice('PUSH_PERMISSION_REQUIRED: no push')?.refusedUpFront).toBe(false);
  });

  // A best-round restore failing is the container, not the configuration: another attempt can
  // succeed, so the retry with instructions stays.
  it('keeps the retry with instructions for a round-restore failure', () => {
    expect(retryAdvice('AGENT_RUN_ROUND_RESTORE_FAILED: x', { isAgentRun: true })).toBeNull();
  });
});
