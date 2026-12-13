import { describe, expect, it } from 'vitest';
import {
  type SlackAgentRunClaims,
  signSlackAgentRunToken,
  slackAgentRunPromptHash,
  verifySlackAgentRunToken,
} from './slackAgentRunToken.js';
import { signSlackRunPlanToken, slackRunPlanIntentHash } from './slackRunPlanToken.js';

const SECRET = 'signing-secret';

function claims(overrides: Partial<SlackAgentRunClaims> = {}): SlackAgentRunClaims {
  const prompt = overrides.prompt ?? 'fix the flaky test';
  return {
    agent: 'implementer',
    channelId: 'C123',
    deliver: 'draft_pr',
    exp: Date.now() + 60_000,
    jti: 'ab'.repeat(12),
    prompt,
    promptHash: slackAgentRunPromptHash(prompt),
    repoId: '11111111-1111-4111-8111-111111111111',
    slackUserId: 'U1',
    threadTs: '111.222',
    ...overrides,
  };
}

describe('slack agent-run token', () => {
  it('round-trips the claims it signed', () => {
    const c = claims();
    expect(verifySlackAgentRunToken(signSlackAgentRunToken(c, SECRET), SECRET)).toEqual({
      claims: c,
      ok: true,
    });
  });

  it('refuses another secret, a tampered body and a missing token', () => {
    const token = signSlackAgentRunToken(claims(), SECRET);
    expect(verifySlackAgentRunToken(token, 'other')).toEqual({ issue: 'bad-signature', ok: false });
    const [body, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...claims(), deliver: 'branch' })).toString(
      'base64url'
    );
    expect(verifySlackAgentRunToken(`${forged}.${sig}`, SECRET)).toEqual({
      issue: 'bad-signature',
      ok: false,
    });
    expect(body).toBeTruthy();
    expect(verifySlackAgentRunToken(undefined, SECRET)).toEqual({ issue: 'malformed', ok: false });
  });

  it('refuses an expired token', () => {
    const token = signSlackAgentRunToken(claims({ exp: Date.now() - 1 }), SECRET);
    expect(verifySlackAgentRunToken(token, SECRET)).toEqual({ issue: 'expired', ok: false });
  });

  it('refuses a prompt the hash does not name, and claims outside the launch grammar', () => {
    for (const bad of [
      claims({ promptHash: slackAgentRunPromptHash('something else') }),
      claims({ agent: 'not a key' }),
      claims({ deliver: 'merge' as never }),
      claims({ repoId: 'not-a-uuid' }),
    ]) {
      expect(verifySlackAgentRunToken(signSlackAgentRunToken(bad, SECRET), SECRET)).toEqual({
        issue: 'malformed',
        ok: false,
      });
    }
  });

  it('does not accept a plan-button token signed with the same secret', () => {
    const intent = 'fix the flaky test';
    const planToken = signSlackRunPlanToken(
      {
        agentKey: null,
        channelId: 'C123',
        exp: Date.now() + 60_000,
        intent,
        intentHash: slackRunPlanIntentHash(intent),
        jti: 'ab'.repeat(12),
        mode: 'delivering',
        repoId: '11111111-1111-4111-8111-111111111111',
        slackUserId: 'U1',
        threadTs: '111.222',
      },
      SECRET
    );
    expect(verifySlackAgentRunToken(planToken, SECRET)).toEqual({
      issue: 'bad-signature',
      ok: false,
    });
  });
});
