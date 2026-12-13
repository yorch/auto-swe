import { describe, expect, it } from 'vitest';
import { classifyAgentRunFailure, failureNextStep, failureTypeCode } from './agentRunFailure.js';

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
