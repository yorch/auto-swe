import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  binding: vi.fn(),
  decide: vi.fn(),
  mappingCount: vi.fn(),
  principal: vi.fn(),
  settings: vi.fn(),
}));

vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    pluginMcpMapping: { count: h.mappingCount },
    servicePrincipal: { findUnique: h.principal },
  },
}));
vi.mock('@auto-swe/shared/config', () => ({ resolveSettings: h.settings }));
vi.mock('@auto-swe/shared/lib/repoAccessGate', () => ({
  decidePushPermission: h.decide,
  PUSH_PERMISSION_REQUIRED: 'PUSH_PERMISSION_REQUIRED',
}));
vi.mock('./config/mcpConnection.js', () => ({ resolveAgentMcpBinding: h.binding }));
vi.mock('./activityLog.js', () => ({ logWarn: vi.fn() }));

import {
  agentRunLauncherOf,
  assertAgentRunMayPush,
  planAgentRunMcp,
} from './agentRunLauncherGuards.js';

const REPO = {
  githubApiUrl: null,
  githubUrl: null,
  id: 'repo-1',
  installation: null,
  organizationName: 'acme',
  repoName: 'api',
  scmProvider: 'github',
};
const tracer = () => ({ addActivityEvent: vi.fn() });

beforeEach(() => {
  vi.clearAllMocks();
  h.settings.mockResolvedValue({ 'agentRun.mcpAllowOpenEgress': false });
  h.mappingCount.mockResolvedValue(0);
});

describe('agentRunLauncherOf', () => {
  it('prefers the person, then the principal’s team, else nobody', async () => {
    await expect(
      agentRunLauncherOf({ launchedById: 'u1', requestedByServiceId: 'sp1' })
    ).resolves.toEqual({ kind: 'user', userId: 'u1' });
    h.principal.mockResolvedValueOnce({ teamId: 'team-1' });
    await expect(
      agentRunLauncherOf({ launchedById: null, requestedByServiceId: 'sp1' })
    ).resolves.toEqual({ kind: 'team', teamId: 'team-1' });
    h.principal.mockResolvedValueOnce(null);
    await expect(
      agentRunLauncherOf({ launchedById: null, requestedByServiceId: 'sp1' })
    ).resolves.toEqual({ kind: 'none' });
    await expect(
      agentRunLauncherOf({ launchedById: undefined, requestedByServiceId: undefined })
    ).resolves.toEqual({ kind: 'none' });
  });
});

describe('assertAgentRunMayPush', () => {
  it('passes a permitted person and records it', async () => {
    h.decide.mockResolvedValue({ allowed: true, reason: 'permitted' });
    const t = tracer();
    await assertAgentRunMayPush({
      launcher: { kind: 'user', userId: 'u1' },
      repo: REPO,
      settingsCtx: { orgId: 'org-1', teamId: 'team-1' },
      stage: 'push',
      tracer: t,
    });
    expect(h.decide).toHaveBeenCalledWith(expect.anything(), {
      actor: { kind: 'user', userId: 'u1' },
      repo: REPO,
      settingsCtx: { orgId: 'org-1', teamId: 'team-1' },
    });
    expect(t.addActivityEvent).toHaveBeenCalledWith({
      name: 'agent_run.push_permission',
      outputJson: { allowed: true, reason: 'permitted', stage: 'push' },
    });
  });

  it('asks about a principal for a principal’s run, and refuses non-retryably', async () => {
    h.decide.mockResolvedValue({
      allowed: false,
      message: 'principals may not deliver',
      refusal: 'principal-not-allowed',
    });
    await expect(
      assertAgentRunMayPush({
        launcher: { kind: 'team', teamId: 'team-1' },
        repo: REPO,
        settingsCtx: { teamId: 'team-1' },
        stage: 'start',
        tracer: tracer(),
      })
    ).rejects.toMatchObject({
      message: 'principals may not deliver',
      nonRetryable: true,
      type: 'PUSH_PERMISSION_REQUIRED',
    });
    expect(h.decide.mock.calls[0]?.[1]).toMatchObject({ actor: { kind: 'principal' } });
  });

  it('asks about nobody for a run with no launcher', async () => {
    h.decide.mockResolvedValue({ allowed: false, message: 'no person', refusal: 'no-person' });
    await expect(
      assertAgentRunMayPush({
        launcher: { kind: 'none' },
        repo: REPO,
        settingsCtx: {},
        stage: 'start',
        tracer: tracer(),
      })
    ).rejects.toMatchObject({ type: 'PUSH_PERMISSION_REQUIRED' });
    expect(h.decide.mock.calls[0]?.[1]).toMatchObject({ actor: { kind: 'none' } });
  });
});

describe('planAgentRunMcp', () => {
  const plan = (over: Record<string, unknown> = {}) =>
    planAgentRunMcp({
      agentCtx: { orgId: 'org-1' },
      egressPolicy: 'open',
      key: 'contentWriter',
      profiles: undefined,
      settingsCtx: { orgId: 'org-1', teamId: 'team-1' },
      tenant: { launcher: { kind: 'user', userId: 'u1' }, teamId: 'team-1' },
      toolKeys: ['mcp'],
      tracer: tracer(),
      withhold: false,
      ...over,
    } as never);

  it('narrows open egress to restricted when the agent’s connection binds', async () => {
    h.binding.mockResolvedValue({ kind: 'bound', target: { url: 'https://m' } });
    await expect(plan()).resolves.toEqual({
      egressPolicy: 'restricted',
      egressRestrictedForMcp: true,
      mcp: 'bound',
      target: { url: 'https://m' },
    });
    expect(h.binding.mock.calls[0]?.[2]).toMatchObject({
      tenant: { launcher: { kind: 'user', userId: 'u1' }, teamId: 'team-1' },
    });
  });

  it('keeps open egress when an admin allows it, and never widens a stricter policy', async () => {
    h.binding.mockResolvedValue({ kind: 'bound', target: { url: 'https://m' } });
    h.settings.mockResolvedValueOnce({ 'agentRun.mcpAllowOpenEgress': true });
    await expect(plan()).resolves.toMatchObject({ egressPolicy: 'open', mcp: 'bound' });
    await expect(plan({ egressPolicy: 'blocked' })).resolves.toMatchObject({
      egressPolicy: 'blocked',
      egressRestrictedForMcp: false,
    });
  });

  it('keeps egress restricted when the waiver cannot be read', async () => {
    h.binding.mockResolvedValue({ kind: 'bound', target: { url: 'https://m' } });
    h.settings.mockRejectedValueOnce(new Error('db down'));
    await expect(plan()).resolves.toMatchObject({ egressPolicy: 'restricted' });
  });

  it('drops a connection the launcher cannot reach, records it, and leaves egress alone', async () => {
    h.binding.mockResolvedValue({
      connectionId: 'c1',
      kind: 'refused',
      reason: 'launcher_unreachable',
    });
    const t = tracer();
    await expect(plan({ tracer: t })).resolves.toEqual({
      egressPolicy: 'open',
      egressRestrictedForMcp: false,
      mcp: 'dropped_unreachable',
      target: null,
    });
    expect(t.addActivityEvent).toHaveBeenCalledWith({
      name: 'agent_run.mcp_dropped',
      outputJson: { connectionId: 'c1', reason: 'launcher_unreachable' },
    });
  });

  it('counts a plugin’s mapped servers as binding, and an unreadable count too', async () => {
    h.binding.mockResolvedValue({ kind: 'none' });
    const profiles = [{ name: 'p1' }];
    h.mappingCount.mockResolvedValueOnce(2);
    await expect(plan({ profiles })).resolves.toMatchObject({
      egressPolicy: 'restricted',
      mcp: 'none',
    });
    h.mappingCount.mockRejectedValueOnce(new Error('db'));
    await expect(plan({ profiles })).resolves.toMatchObject({ egressPolicy: 'restricted' });
    // MCP not granted: plugin servers do not bind.
    await expect(plan({ profiles, toolKeys: ['readFile'] })).resolves.toMatchObject({
      egressPolicy: 'open',
    });
  });

  it('binds nothing when the check refused or failed, so the loops have no target', async () => {
    h.binding.mockResolvedValue({ connectionId: 'c1', kind: 'refused', reason: 'check_failed' });
    await expect(plan()).resolves.toEqual({
      egressPolicy: 'open',
      egressRestrictedForMcp: false,
      mcp: 'none',
      target: null,
    });
  });

  it('does nothing for a run that withholds MCP anyway', async () => {
    await expect(plan({ withhold: true })).resolves.toEqual({
      egressPolicy: 'open',
      egressRestrictedForMcp: false,
      mcp: 'none',
      target: null,
    });
    expect(h.binding).not.toHaveBeenCalled();
  });
});
