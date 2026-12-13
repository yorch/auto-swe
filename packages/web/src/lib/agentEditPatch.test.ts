import { describe, expect, it } from 'vitest';
import type { AgentRow } from '@/hooks/useAgentLibrary';
import { buildAgentUpdate, normaliseAdversaryCreate } from './agentEditPatch';

const BASE: AgentRow = {
  createdAt: '2026-01-01T00:00:00.000Z',
  credentialId: null,
  description: 'Reviews diffs',
  id: 'a1',
  inheritsModelFrom: null,
  isActive: true,
  isBuiltIn: true,
  isVerified: true,
  key: 'reviewer',
  mcpConnectionId: null,
  modelSpec: 'anthropic/claude-opus-4-8',
  name: 'Reviewer',
  orgId: null,
  origin: 'builtin',
  scope: 'GLOBAL',
  skillRefs: [{ id: 'r1', skill: { id: 's1', name: 'S1' }, skillId: 's1', sortOrder: 0 }],
  systemPrompt: 'You review code.',
  teamId: null,
  toolKeys: null,
  version: 3,
  workflowTemplateId: null,
};

describe('buildAgentUpdate', () => {
  it('sends only the name on a rename — never the unchanged prompt', () => {
    expect(buildAgentUpdate(BASE, { ...BASE, name: 'Code Reviewer' })).toEqual({
      name: 'Code Reviewer',
    });
  });

  it('sends the adversary pairing only when it changed, and clears it with null', () => {
    const paired: AgentRow = { ...BASE, adversaryKey: 'adversarialReviewer', adversaryRounds: 3 };
    expect(buildAgentUpdate(paired, { ...paired, name: 'R2' })).toEqual({ name: 'R2' });
    expect(buildAgentUpdate(paired, { ...paired, adversaryRounds: 2 })).toEqual({
      adversaryRounds: 2,
    });
    expect(
      buildAgentUpdate(BASE, { ...BASE, adversaryKey: ' other ', adversaryRounds: 1 })
    ).toEqual({ adversaryKey: 'other', adversaryRounds: 1 });
    expect(
      buildAgentUpdate(paired, { ...paired, adversaryKey: '', adversaryRounds: null })
    ).toEqual({ adversaryKey: null, adversaryRounds: null });
  });

  it('turns the grounding switches off with the key, and sends them only when changed', () => {
    const grounded: AgentRow = {
      ...BASE,
      adversaryKey: 'adversarialReviewer',
      adversaryRunTests: true,
      adversaryTools: false,
      adversaryVerify: true,
    };
    expect(buildAgentUpdate(grounded, { ...grounded, adversaryTools: true })).toEqual({
      adversaryTools: true,
    });
    expect(buildAgentUpdate(grounded, { ...grounded, adversaryKey: '' })).toEqual({
      adversaryKey: null,
      adversaryRunTests: false,
      adversaryVerify: false,
    });
  });

  it('sends the verifier agent only with the verifier pass on, and clears it with it', () => {
    const verified: AgentRow = {
      ...BASE,
      adversaryKey: 'adversarialReviewer',
      adversaryVerifierKey: 'reviewer',
      adversaryVerify: true,
    };
    expect(
      buildAgentUpdate(verified, { ...verified, adversaryVerifierKey: ' securityReviewer ' })
    ).toEqual({ adversaryVerifierKey: 'securityReviewer' });
    expect(buildAgentUpdate(verified, { ...verified, adversaryVerify: false })).toEqual({
      adversaryVerifierKey: null,
      adversaryVerify: false,
    });
    expect(buildAgentUpdate(verified, { ...verified, adversaryVerifierKey: '' })).toEqual({
      adversaryVerifierKey: null,
    });
  });

  it('sends the harness profile only when it changed, and clears it with an empty list', () => {
    const bound: AgentRow = { ...BASE, harnessProfiles: ['review-kit'], runtime: 'claude-code' };
    expect(buildAgentUpdate(bound, { ...bound, name: 'R2' })).toEqual({ name: 'R2' });
    expect(buildAgentUpdate(bound, { ...bound, harnessProfiles: ['other-kit'] })).toEqual({
      harnessProfiles: ['other-kit'],
    });
    expect(buildAgentUpdate(bound, { ...bound, harnessProfiles: [] })).toEqual({
      harnessProfiles: [],
    });
  });

  it('sends the runtime only when it changed, and clears it with null', () => {
    const onHarness: AgentRow = { ...BASE, runtime: 'claude-code' };
    expect(buildAgentUpdate(onHarness, { ...onHarness, name: 'R2' })).toEqual({ name: 'R2' });
    expect(buildAgentUpdate(BASE, onHarness)).toEqual({ runtime: 'claude-code' });
    expect(buildAgentUpdate(onHarness, { ...onHarness, runtime: null })).toEqual({ runtime: null });
  });

  it('sends the reasoning level only when it changed, and clears it with null', () => {
    const thinking: AgentRow = { ...BASE, reasoning: 'medium' };
    expect(buildAgentUpdate(thinking, { ...thinking, name: 'R2' })).toEqual({ name: 'R2' });
    expect(buildAgentUpdate(BASE, thinking)).toEqual({ reasoning: 'medium' });
    expect(buildAgentUpdate(thinking, { ...thinking, reasoning: null })).toEqual({
      reasoning: null,
    });
  });

  it('sends nothing when nothing changed', () => {
    expect(buildAgentUpdate(BASE, { ...BASE })).toEqual({});
  });

  it('clears an emptied optional field with null', () => {
    expect(buildAgentUpdate(BASE, { ...BASE, modelSpec: '  ' })).toEqual({ modelSpec: null });
  });

  it('sends a changed prompt, tool list and skill order', () => {
    const draft: AgentRow = {
      ...BASE,
      skillRefs: [
        { id: 'x', skill: { id: 's2', name: 'S2' }, skillId: 's2', sortOrder: 0 },
        ...BASE.skillRefs,
      ],
      systemPrompt: 'You review code carefully.',
      toolKeys: ['bash'],
    };
    expect(buildAgentUpdate(BASE, draft)).toEqual({
      skillRefs: [
        { skillId: 's2', sortOrder: 0 },
        { skillId: 's1', sortOrder: 1 },
      ],
      systemPrompt: 'You review code carefully.',
      toolKeys: ['bash'],
    });
  });
});

describe('normaliseAdversaryCreate', () => {
  it('trims the verifier key and drops it without an adversary key or the verifier switch', () => {
    expect(
      normaliseAdversaryCreate({
        adversaryKey: ' reviewer ',
        adversaryVerifierKey: ' securityReviewer ',
        adversaryVerify: true,
        name: 'n',
      })
    ).toEqual({
      adversaryKey: 'reviewer',
      adversaryVerifierKey: 'securityReviewer',
      adversaryVerify: true,
      name: 'n',
    });
    expect(
      normaliseAdversaryCreate({
        adversaryKey: 'reviewer',
        adversaryVerifierKey: 'securityReviewer',
        adversaryVerify: false,
      })
    ).not.toHaveProperty('adversaryVerifierKey');
    expect(
      normaliseAdversaryCreate({
        adversaryKey: '  ',
        adversaryVerifierKey: 'securityReviewer',
        adversaryVerify: true,
      })
    ).toEqual({ adversaryKey: '', adversaryVerify: true });
    expect(normaliseAdversaryCreate({ adversaryVerifierKey: '  ', name: 'n' })).toEqual({
      name: 'n',
    });
  });
});
