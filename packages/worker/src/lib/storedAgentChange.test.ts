import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  feedback: vi.fn(),
  profiles: vi.fn(),
  profileVersions: vi.fn(),
  source: vi.fn(),
}));
vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    harnessProfile: { findMany: m.profiles },
    harnessProfileVersion: { findMany: m.profileVersions },
    workflowRun: { findUnique: m.source },
  },
}));
vi.mock('./reviewFeedback.js', () => ({ readReviewFeedback: m.feedback }));

import {
  loadStoredAgentChange,
  originalAgentVersion,
  storedFixInput,
} from './storedAgentChange.js';

const baseSha = 'a'.repeat(40);
const reviewed = () => ({
  approved: false,
  origin: 'agent_run',
  sourceRunId: 'source',
  status: 'SUCCESS',
  storedChange: { baseSha, diff: 'stored diff' },
});
beforeEach(() => {
  vi.resetAllMocks();
  m.source.mockResolvedValue({
    connectionId: 'repo',
    contextSnapshot: { result: { baseSha, deliver: 'none', diff: 'stored diff' } },
    endedAt: new Date(),
    steps: [],
    template: { origin: 'system:agent-run', teamId: null },
    workRequest: {
      description: 'original',
      payload: { agentRef: 'docsMaintainer', deliver: 'none' },
    },
  });
  m.feedback.mockResolvedValue(reviewed());
});
afterEach(() => vi.useRealTimers());
describe('stored source evidence', () => {
  it('loads the recorded base and agent, then binds a fix to precisely that reviewed change', async () => {
    expect(await loadStoredAgentChange('source', 'repo')).toMatchObject({
      agentPayload: { agentRef: 'docsMaintainer', deliver: 'none' },
      baseSha,
      diff: 'stored diff',
    });
    expect(await storedFixInput('review', 'repo', 'docsMaintainer')).toEqual({
      baseSha,
      diff: 'stored diff',
      sourcePins: {},
      sourceResolutions: {},
      sourceRunPins: { pinFallbacks: [], resolutionsMismatch: false },
    });
  });
  it('keeps orchestrationId and pathScopes of the source payload', async () => {
    const orchestrationId = '0b1c2d3e-0000-4000-8000-000000000001';
    m.source.mockResolvedValueOnce({
      ...(await m.source()),
      workRequest: {
        description: 'original',
        payload: {
          agentRef: 'docsMaintainer',
          deliver: 'none',
          orchestrationId,
          pathScopes: ['docs/**'],
        },
      },
    });
    const loaded = await loadStoredAgentChange('source', 'repo');
    expect(loaded.agentPayload).toMatchObject({ orchestrationId, pathScopes: ['docs/**'] });
  });
  it('rejects missing/empty source evidence and different-agent or changed-patch follow-ups', async () => {
    m.source.mockResolvedValueOnce(null);
    await expect(loadStoredAgentChange('source', 'repo')).rejects.toThrow(
      'not a finished agent run'
    );
    await expect(storedFixInput('review', 'repo', 'differentAgent')).rejects.toThrow(
      'does not match'
    );
    m.feedback.mockResolvedValueOnce({
      ...reviewed(),
      storedChange: { baseSha, diff: 'different patch' },
    });
    await expect(storedFixInput('review', 'repo', 'docsMaintainer')).rejects.toThrow(
      'does not match'
    );
  });
  it.each([{ status: 'FAILED' }, { approved: true }, { origin: 'workflow' }])(
    'never fixes an ineligible review',
    async (override) => {
      m.feedback.mockResolvedValueOnce({ ...reviewed(), ...override });
      await expect(storedFixInput('review', 'repo', 'docsMaintainer')).rejects.toThrow(
        'did not succeed'
      );
    }
  );
  it('waits for publication to complete before starting an agent session', async () => {
    vi.useFakeTimers();
    m.feedback.mockResolvedValueOnce({ ...reviewed(), status: 'RUNNING' });
    const result = storedFixInput('review', 'repo', 'docsMaintainer');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toEqual({
      baseSha,
      diff: 'stored diff',
      sourcePins: {},
      sourceResolutions: {},
      sourceRunPins: { pinFallbacks: [], resolutionsMismatch: false },
    });
    expect(m.feedback).toHaveBeenCalledTimes(2);
  });
});

describe('the version a source run used', () => {
  it('is its key@version ref, else its run-start pin for the key', () => {
    expect(originalAgentVersion('docsMaintainer@2', { docsMaintainer: 5 })).toBe(2);
    expect(originalAgentVersion('docsMaintainer', { docsMaintainer: 5, other: 1 })).toBe(5);
    expect(originalAgentVersion('docsMaintainer', { other: 1 })).toBeUndefined();
    expect(originalAgentVersion('docsMaintainer', { docsMaintainer: 'x' })).toBeUndefined();
    expect(originalAgentVersion('docsMaintainer', null)).toBeUndefined();
  });

  it('is returned with a stored fix input, from the source run’s pins', async () => {
    m.source.mockResolvedValue({
      ...(await m.source()),
      agentVersions: { docsMaintainer: 4 },
    });
    expect(await storedFixInput('review', 'repo', 'docsMaintainer')).toEqual({
      baseSha,
      diff: 'stored diff',
      sourcePins: { docsMaintainer: 4 },
      sourceResolutions: {},
      sourceRunPins: { pinFallbacks: [], resolutionsMismatch: false },
      sourceVersion: 4,
    });
  });

  it('carries the source run’s recorded Agent rows, dropping malformed entries', async () => {
    m.source.mockResolvedValue({
      ...(await m.source()),
      agentResolutions: {
        adversarialReviewer: {
          id: '0b1c2d3e-0000-4000-8000-0000000000a2',
          scope: 'GLOBAL',
          version: 5,
        },
        broken: { id: '', scope: 'GLOBAL', version: 1 },
        docsMaintainer: {
          id: '0b1c2d3e-0000-4000-8000-0000000000a1',
          scope: 'ORGANIZATION',
          version: 2,
        },
        odd: { id: 'x', scope: 'NOWHERE', version: 1 },
      },
      agentVersions: { docsMaintainer: 4 },
    });
    expect(await storedFixInput('review', 'repo', 'docsMaintainer')).toMatchObject({
      sourceResolutions: {
        adversarialReviewer: {
          id: '0b1c2d3e-0000-4000-8000-0000000000a2',
          scope: 'GLOBAL',
          version: 5,
        },
        docsMaintainer: {
          id: '0b1c2d3e-0000-4000-8000-0000000000a1',
          scope: 'ORGANIZATION',
          version: 2,
        },
      },
      sourceVersion: 4,
    });
    const { sourceResolutions } = await storedFixInput('review', 'repo', 'docsMaintainer');
    expect(Object.keys(sourceResolutions).sort()).toEqual([
      'adversarialReviewer',
      'docsMaintainer',
    ]);
  });
});

describe('the execution a stored result came from', () => {
  const ORG_ROW = { id: '0b1c2d3e-0000-4000-8000-0000000000a1', scope: 'ORGANIZATION', version: 2 };
  const recorded = (execution: string) => ({
    __execution: execution,
    docsMaintainer: ORG_ROW,
  });
  const withSource = async (over: Record<string, unknown>) =>
    m.source.mockResolvedValue({ ...(await m.source()), ...over });

  it('uses the record, runtimes and plugin versions of the execution that produced the result', async () => {
    await withSource({
      agentResolutions: recorded('exec-1'),
      agentRuntimes: { docsMaintainer: 'claude-code', other: null },
      harnessProfileVersions: { __execution: 'exec-1', lint: { verified: ['t:k:1'], version: 3 } },
      pinnedSettings: { 'workspace.agentRunRuntime': 'pi' },
      steps: [{ outputs: { executionRunId: 'exec-1' } }],
      temporalRunId: 'exec-1',
    });
    m.profiles.mockResolvedValue([{ id: 'p-1', name: 'lint', status: 'OK' }]);
    m.profileVersions.mockResolvedValue([{ profileId: 'p-1', version: 3 }]);
    const fix = await storedFixInput('review', 'repo', 'docsMaintainer');
    expect(fix.sourceResolutions).toEqual({ docsMaintainer: ORG_ROW });
    expect(fix.sourceRunPins).toEqual({
      agentRuntimes: { docsMaintainer: 'claude-code', other: 'pi' },
      harnessProfileVersions: { lint: 3 },
      pinFallbacks: [],
      resolutionsMismatch: false,
    });
  });

  it('drops a record of another execution and says so; runtimes and plugins too', async () => {
    await withSource({
      agentResolutions: recorded('exec-2'),
      agentRuntimes: { docsMaintainer: 'claude-code' },
      harnessProfileVersions: { __execution: 'exec-2', lint: 3 },
      steps: [{ outputs: { executionRunId: 'exec-1' } }],
      temporalRunId: 'exec-0',
    });
    const fix = await storedFixInput('review', 'repo', 'docsMaintainer');
    expect(fix.sourceResolutions).toEqual({});
    expect(fix.sourceRunPins).toEqual({
      pinFallbacks: [
        { pins: 'agentRuntimes', reason: 'execution_mismatch' },
        { pins: 'harnessProfileVersions', reason: 'execution_mismatch' },
      ],
      resolutionsMismatch: true,
    });
    expect(m.profiles).not.toHaveBeenCalled();
  });

  it('treats a record that names no execution as a mismatch once the result names one', async () => {
    await withSource({
      agentResolutions: { docsMaintainer: ORG_ROW },
      steps: [{ outputs: { executionRunId: 'exec-1' } }],
    });
    const fix = await storedFixInput('review', 'repo', 'docsMaintainer');
    expect(fix.sourceResolutions).toEqual({});
    expect(fix.sourceRunPins.resolutionsMismatch).toBe(true);
  });

  it('keeps today’s behaviour for a result written before the execution was recorded', async () => {
    await withSource({
      agentResolutions: recorded('exec-2'),
      agentRuntimes: { docsMaintainer: 'claude-code' },
      temporalRunId: 'exec-0',
    });
    const fix = await storedFixInput('review', 'repo', 'docsMaintainer');
    expect(fix.sourceResolutions).toEqual({ docsMaintainer: ORG_ROW });
    expect(fix.sourceRunPins).toEqual({ pinFallbacks: [], resolutionsMismatch: false });
  });

  it('does not reproduce a plugin that is no longer approved or whose version is gone', async () => {
    await withSource({
      agentResolutions: recorded('exec-1'),
      harnessProfileVersions: { __execution: 'exec-1', gone: 1, lint: 3, off: 2 },
      steps: [{ outputs: { executionRunId: 'exec-1' } }],
      temporalRunId: 'exec-1',
    });
    m.profiles.mockResolvedValue([
      { id: 'p-1', name: 'lint', status: 'OK' },
      { id: 'p-2', name: 'off', status: 'DISABLED' },
      { id: 'p-3', name: 'gone', status: 'OK' },
    ]);
    m.profileVersions.mockResolvedValue([{ profileId: 'p-1', version: 3 }]);
    const fix = await storedFixInput('review', 'repo', 'docsMaintainer');
    expect(fix.sourceRunPins.harnessProfileVersions).toEqual({ lint: 3 });
    expect(fix.sourceRunPins.pinFallbacks).toEqual([
      { pins: 'harnessProfileVersions', profile: 'gone', reason: 'profile_unavailable' },
      { pins: 'harnessProfileVersions', profile: 'off', reason: 'profile_unavailable' },
    ]);
  });
});
