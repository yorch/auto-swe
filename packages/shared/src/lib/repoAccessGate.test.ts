import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../index.js';

const lookupRepoPermission = vi.fn();
const lookupPermissionViaUserCredential = vi.fn();
const githubLoginFor = vi.fn();
const recordRepoPermission = vi.fn();

vi.mock('./repoPermission.js', () => ({
  githubLoginFor: (...a: unknown[]) => githubLoginFor(...a),
  lookupPermissionViaUserCredential: (...a: unknown[]) => lookupPermissionViaUserCredential(...a),
  lookupRepoPermission: (...a: unknown[]) => lookupRepoPermission(...a),
  // The launch path resolves a VERIFIED login now: reading the stored one was
  // enough for the sweep to be the only writer that checks ownership, which
  // meant this path kept re-populating rows under a re-registered login.
  verifiedGithubLoginFor: (...a: unknown[]) => githubLoginFor(...a),
}));

vi.mock('@auto-swe/shared/lib/repoAccessProjection', () => ({
  recordRepoPermission: (...a: unknown[]) => recordRepoPermission(...a),
}));

const resolveSettings = vi.fn();
vi.mock('../config/index.js', () => ({
  resolveSettings: (...a: unknown[]) => resolveSettings(...a),
}));

const { decidePushPermission, decideRepoLaunch, LAUNCH_REFUSAL_MESSAGE } = await import(
  './repoAccessGate.js'
);

const prisma = {} as PrismaClient;
const REPO = {
  githubApiUrl: null,
  githubUrl: null,
  id: 'conn-1',
  installation: null,
  organizationName: 'acme',
  repoName: 'payments',
  scmProvider: 'github',
};
const engineer = { exp: 0, iat: 0, role: 'USER' as const, sub: 'user-1' };
const admin = { ...engineer, role: 'ADMIN' as const, sub: 'user-admin' };
const log = { warn: vi.fn() } as never;

const ENFORCE = { mode: 'enforce' as const, staleAfterHours: 72 };
const ADVISORY = { mode: 'advisory' as const, staleAfterHours: 72 };
const OFF = { mode: 'off' as const, staleAfterHours: 72 };

beforeEach(() => {
  vi.clearAllMocks();
  githubLoginFor.mockResolvedValue('octocat');
  recordRepoPermission.mockResolvedValue({ written: true });
  // No saved credential unless a test says otherwise.
  lookupPermissionViaUserCredential.mockResolvedValue(null);
});

describe('decideRepoLaunch for a run that acts as the platform', () => {
  it('never consults a saved token, by default', async () => {
    // A Slack or scheduled launch uses the platform credential whatever the
    // caller saved. Judging it by their token would refuse for a token the run
    // never touches, or admit someone on an identity the run does not act as.
    lookupPermissionViaUserCredential.mockResolvedValue({
      failure: 'credential-rejected',
      ok: false,
    });
    lookupRepoPermission.mockResolvedValue({ ok: true, permission: 'write' });
    await expect(decideRepoLaunch(prisma, engineer, REPO, ENFORCE, log)).resolves.toEqual({
      allowed: true,
      reason: 'permitted',
    });
    expect(lookupPermissionViaUserCredential).not.toHaveBeenCalled();
    expect(lookupRepoPermission).toHaveBeenCalledWith(REPO, 'octocat');
  });
});

describe('decideRepoLaunch with a saved user credential', () => {
  it("decides on the user's own token and never needs a login", async () => {
    lookupPermissionViaUserCredential.mockResolvedValue({ ok: true, permission: 'write' });
    githubLoginFor.mockResolvedValue(null);
    await expect(decideRepoLaunch(prisma, engineer, REPO, ENFORCE, log, 'caller')).resolves.toEqual(
      {
        allowed: true,
        reason: 'permitted',
      }
    );
    expect(lookupPermissionViaUserCredential).toHaveBeenCalledWith(prisma, REPO, 'user-1');
    expect(githubLoginFor).not.toHaveBeenCalled();
    expect(lookupRepoPermission).not.toHaveBeenCalled();
    expect(recordRepoPermission).toHaveBeenCalledWith(prisma, {
      connectionId: 'conn-1',
      lookup: { ok: true, permission: 'write' },
      userId: 'user-1',
    });
  });

  it('refuses read access through the token as it would through the login', async () => {
    lookupPermissionViaUserCredential.mockResolvedValue({ ok: true, permission: 'read' });
    await expect(decideRepoLaunch(prisma, engineer, REPO, ENFORCE, log, 'caller')).resolves.toEqual(
      {
        allowed: false,
        reason: 'insufficient-permission',
      }
    );
  });

  it('says the token is the problem when GitHub rejects it or it cannot see the repo', async () => {
    for (const failure of ['credential-rejected', 'repo-not-found'] as const) {
      lookupPermissionViaUserCredential.mockResolvedValue({ failure, ok: false });
      await expect(
        decideRepoLaunch(prisma, engineer, REPO, ENFORCE, log, 'caller')
      ).resolves.toEqual({
        allowed: false,
        reason: 'user-credential-rejected',
      });
    }
    // Not a silent fallback to the login: the run would use this token and fail.
    expect(lookupRepoPermission).not.toHaveBeenCalled();
  });

  it('fails closed, retryably, when GitHub could not be asked', async () => {
    lookupPermissionViaUserCredential.mockResolvedValue({ failure: 'rate-limited', ok: false });
    await expect(decideRepoLaunch(prisma, engineer, REPO, ENFORCE, log, 'caller')).resolves.toEqual(
      {
        allowed: false,
        reason: 'lookup-unavailable',
      }
    );
  });

  it('falls back to the login when no credential is usable', async () => {
    lookupRepoPermission.mockResolvedValue({ ok: true, permission: 'write' });
    await expect(decideRepoLaunch(prisma, engineer, REPO, ENFORCE, log, 'caller')).resolves.toEqual(
      {
        allowed: true,
        reason: 'permitted',
      }
    );
    expect(lookupRepoPermission).toHaveBeenCalledWith(REPO, 'octocat');
  });
});

describe('decideRepoLaunch', () => {
  it('asks nothing at all when the gate is off', async () => {
    await expect(decideRepoLaunch(prisma, engineer, REPO, OFF, log)).resolves.toEqual({
      allowed: true,
      reason: 'gate-off',
    });
    expect(githubLoginFor).not.toHaveBeenCalled();
    expect(lookupRepoPermission).not.toHaveBeenCalled();
  });

  it('lets a platform admin through without a lookup', async () => {
    await expect(decideRepoLaunch(prisma, admin, REPO, ENFORCE, log)).resolves.toEqual({
      allowed: true,
      reason: 'admin',
    });
    expect(lookupRepoPermission).not.toHaveBeenCalled();
  });

  it('allows write and admin, refuses read and none', async () => {
    // Starting a run pushes a branch and opens a pull request, so read access
    // is not enough to launch even though it is enough to look.
    for (const [permission, allowed] of [
      ['admin', true],
      ['write', true],
      ['read', false],
      ['none', false],
    ] as const) {
      lookupRepoPermission.mockResolvedValue({ ok: true, permission });
      const decision = await decideRepoLaunch(prisma, engineer, REPO, ENFORCE, log);
      expect(decision.allowed, permission).toBe(allowed);
      if (!decision.allowed) {
        expect(decision.reason).toBe('insufficient-permission');
      }
    }
  });

  it('fails closed when the lookup cannot be made', async () => {
    // An unanswered question is not a yes. Safe here because the failure is
    // loud, immediate and retryable by the person in front of it.
    for (const failure of [
      'unavailable',
      'rate-limited',
      'credential-rejected',
      'repo-not-found',
    ]) {
      lookupRepoPermission.mockResolvedValue({ failure, ok: false });
      await expect(decideRepoLaunch(prisma, engineer, REPO, ENFORCE, log)).resolves.toEqual({
        allowed: false,
        reason: 'lookup-unavailable',
      });
    }
  });

  it('refuses a host mismatch with a distinct, non-retryable reason that names the remedy', async () => {
    lookupRepoPermission.mockResolvedValue({ failure: 'host-mismatch', ok: false });
    await expect(decideRepoLaunch(prisma, engineer, REPO, ENFORCE, log)).resolves.toEqual({
      allowed: false,
      reason: 'host-mismatch',
    });
    expect(LAUNCH_REFUSAL_MESSAGE['host-mismatch']).toContain('web and API URLs');
    expect(LAUNCH_REFUSAL_MESSAGE['host-mismatch']).toContain('your own token');
    expect(LAUNCH_REFUSAL_MESSAGE['host-mismatch']).not.toContain('Try again');
    // The projection writes nothing on any failure (repoAccessProjection).
    expect(recordRepoPermission).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ lookup: { failure: 'host-mismatch', ok: false } })
    );
  });

  it('still allows a host mismatch in advisory mode, logging it', async () => {
    lookupRepoPermission.mockResolvedValue({ failure: 'host-mismatch', ok: false });
    const warn = vi.fn();
    await expect(
      decideRepoLaunch(prisma, engineer, REPO, ADVISORY, { warn } as never)
    ).resolves.toEqual({ allowed: true, reason: 'advisory-would-refuse' });
    expect(warn).toHaveBeenCalled();
  });

  it('refuses a user whose login is missing or no longer theirs', async () => {
    // `verifiedGithubLoginFor` returns null for both, having already cleared a
    // login that turned out to name somebody else. The launch path cannot tell
    // them apart and does not need to: neither is an identity to ask about.
    githubLoginFor.mockResolvedValue(null);
    await expect(decideRepoLaunch(prisma, engineer, REPO, ENFORCE, log)).resolves.toEqual({
      allowed: false,
      reason: 'no-github-identity',
    });
    expect(lookupRepoPermission).not.toHaveBeenCalled();
  });

  it('records the answer so listings benefit from the live lookup', async () => {
    lookupRepoPermission.mockResolvedValue({ ok: true, permission: 'write' });
    await decideRepoLaunch(prisma, engineer, REPO, ENFORCE, log);
    expect(recordRepoPermission).toHaveBeenCalledWith(prisma, {
      connectionId: 'conn-1',
      lookup: { ok: true, permission: 'write' },
      userId: 'user-1',
    });
  });

  it('allows and logs in advisory mode what enforcement would refuse', async () => {
    lookupRepoPermission.mockResolvedValue({ ok: true, permission: 'none' });
    const warn = vi.fn();
    await expect(
      decideRepoLaunch(prisma, engineer, REPO, ADVISORY, { warn } as never)
    ).resolves.toEqual({ allowed: true, reason: 'advisory-would-refuse' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatchObject({
      connectionId: 'conn-1',
      refusal: 'insufficient-permission',
      userId: 'user-1',
    });
  });

  it.each(['caller', 'platform'] as const)(
    'refuses a gitlab repository before any login or token is consulted (%s identity)',
    async (identity) => {
      lookupRepoPermission.mockResolvedValue({ ok: true, permission: 'write' });
      lookupPermissionViaUserCredential.mockResolvedValue({ ok: true, permission: 'write' });
      await expect(
        decideRepoLaunch(
          prisma,
          engineer,
          { ...REPO, scmProvider: 'gitlab' },
          ENFORCE,
          log,
          identity
        )
      ).resolves.toEqual({ allowed: false, reason: 'host-mismatch' });
      expect(githubLoginFor).not.toHaveBeenCalled();
      expect(lookupRepoPermission).not.toHaveBeenCalled();
      expect(lookupPermissionViaUserCredential).not.toHaveBeenCalled();
    }
  );

  it('logs nothing in advisory mode when the launch would be permitted', async () => {
    lookupRepoPermission.mockResolvedValue({ ok: true, permission: 'write' });
    const warn = vi.fn();
    await decideRepoLaunch(prisma, engineer, REPO, ADVISORY, { warn } as never);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('decidePushPermission', () => {
  const user = { kind: 'user' as const, userId: 'user-1' };
  const ctx = { orgId: 'org-1', teamId: 'team-1' };
  const decide = (actor: Parameters<typeof decidePushPermission>[1]['actor'] = user) =>
    decidePushPermission(prisma, { actor, repo: REPO, settingsCtx: ctx });

  beforeEach(() => {
    resolveSettings.mockResolvedValue({
      'agentRun.principalsMayDeliver': true,
      'agentRun.requirePushPermission': true,
    });
  });

  it('permits write, and admin, asked with the identity the run acts as', async () => {
    lookupRepoPermission.mockResolvedValue({ ok: true, permission: 'write' });
    await expect(decide()).resolves.toEqual({ allowed: true, reason: 'permitted' });
    expect(lookupPermissionViaUserCredential).toHaveBeenCalledWith(prisma, REPO, 'user-1');
    expect(lookupRepoPermission).toHaveBeenCalledWith(REPO, 'octocat');
    expect(resolveSettings).toHaveBeenCalledWith(
      ['agentRun.requirePushPermission', 'agentRun.principalsMayDeliver'],
      ctx
    );
    lookupRepoPermission.mockResolvedValue({ ok: true, permission: 'admin' });
    await expect(decide()).resolves.toMatchObject({ allowed: true });
  });

  it('decides on a saved token when the launcher has one', async () => {
    lookupPermissionViaUserCredential.mockResolvedValue({ ok: true, permission: 'read' });
    await expect(decide()).resolves.toMatchObject({
      allowed: false,
      refusal: 'insufficient-permission',
    });
    expect(lookupRepoPermission).not.toHaveBeenCalled();
  });

  it.each([
    ['read', { ok: true, permission: 'read' }, 'insufficient-permission'],
    ['none', { ok: true, permission: 'none' }, 'insufficient-permission'],
    ['an outage', { failure: 'unavailable', ok: false }, 'lookup-unavailable'],
    ['another host', { failure: 'host-mismatch', ok: false }, 'host-mismatch'],
  ])('refuses %s', async (_what, lookup, refusal) => {
    lookupRepoPermission.mockResolvedValue(lookup);
    const decision = await decide();
    expect(decision).toMatchObject({ allowed: false, refusal });
    expect(decision.allowed ? '' : decision.message).toMatch(/deliver/);
  });

  it('refuses a launcher with no linked GitHub identity', async () => {
    githubLoginFor.mockResolvedValue(null);
    await expect(decide()).resolves.toMatchObject({
      allowed: false,
      refusal: 'no-github-identity',
    });
  });

  it('refuses a run that acts for no person, without asking GitHub', async () => {
    await expect(decide({ kind: 'none' })).resolves.toMatchObject({
      allowed: false,
      refusal: 'no-person',
    });
    expect(lookupRepoPermission).not.toHaveBeenCalled();
  });

  it('lets a service principal deliver while the switch is on, without asking GitHub', async () => {
    await expect(decide({ kind: 'principal' })).resolves.toEqual({
      allowed: true,
      reason: 'principal',
    });
    expect(lookupRepoPermission).not.toHaveBeenCalled();
    expect(lookupPermissionViaUserCredential).not.toHaveBeenCalled();
  });

  it('refuses a service principal when the switch is off, naming the switch', async () => {
    resolveSettings.mockResolvedValue({
      'agentRun.principalsMayDeliver': false,
      'agentRun.requirePushPermission': true,
    });
    const decision = await decide({ kind: 'principal' });
    expect(decision).toMatchObject({ allowed: false, refusal: 'principal-not-allowed' });
    expect(decision.allowed ? '' : decision.message).toMatch(/agentRun\.principalsMayDeliver/);
  });

  it('refuses a service principal when the settings cannot be read', async () => {
    resolveSettings.mockRejectedValue(new Error('db down'));
    await expect(decide({ kind: 'principal' })).resolves.toMatchObject({
      allowed: false,
      refusal: 'principal-not-allowed',
    });
  });

  it('still asks GitHub about a person while principals may deliver', async () => {
    lookupRepoPermission.mockResolvedValue({ ok: true, permission: 'read' });
    await expect(decide()).resolves.toMatchObject({
      allowed: false,
      refusal: 'insufficient-permission',
    });
  });

  it('refuses a repository another provider serves', async () => {
    await expect(
      decidePushPermission(prisma, {
        actor: user,
        repo: { ...REPO, scmProvider: 'gitlab' },
        settingsCtx: ctx,
      })
    ).resolves.toMatchObject({ allowed: false, refusal: 'host-mismatch' });
  });

  it('fails closed when the lookup throws', async () => {
    lookupRepoPermission.mockRejectedValue(new Error('boom'));
    await expect(decide()).resolves.toMatchObject({
      allowed: false,
      refusal: 'lookup-unavailable',
    });
  });

  it('lets everything through when an admin waived it, and keeps it when the read fails', async () => {
    resolveSettings.mockResolvedValue({
      'agentRun.principalsMayDeliver': false,
      'agentRun.requirePushPermission': false,
    });
    await expect(decide({ kind: 'none' })).resolves.toEqual({ allowed: true, reason: 'waived' });
    await expect(decide({ kind: 'principal' })).resolves.toEqual({
      allowed: true,
      reason: 'waived',
    });
    resolveSettings.mockRejectedValue(new Error('db down'));
    await expect(decide({ kind: 'none' })).resolves.toMatchObject({ allowed: false });
  });
});
