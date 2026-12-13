import { beforeEach, describe, expect, it, vi } from 'vitest';

const github = vi.hoisted(() => ({
  config: {
    apiUrl: 'https://api.github.com',
    appClientId: null,
    appClientSecret: null,
    appId: null as string | null,
    appInstallationId: null as string | null,
    appPrivateKey: null as string | null,
    authMode: null as string | null,
    baseUrl: 'https://github.com',
    oauthClientId: null,
    oauthClientSecret: null,
    token: 'ghp_platform' as string | null,
    webhookSecret: null,
  },
  fail: false,
}));
vi.mock('@auto-swe/shared/lib/systemConfig', () => ({
  resolveGitHubConfig: vi.fn(async () => {
    if (github.fail) {
      throw new Error('database unavailable');
    }
    return github.config;
  }),
}));

const userCredential = vi.hoisted(() => ({
  enabled: false,
  result: null as unknown,
  throws: null as Error | null,
}));
vi.mock('@auto-swe/shared/lib/connectionCredential', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@auto-swe/shared/lib/connectionCredential')>();
  return {
    ...original,
    resolveUserCredential: vi.fn(async () => {
      if (userCredential.throws) {
        throw userCredential.throws;
      }
      return userCredential.result;
    }),
    resolveUserCredentialPolicy: vi.fn(async () => ({
      enabled: userCredential.enabled,
      hosts: [],
    })),
  };
});

// Another host's stored credential: none unless a test sets one.
const hostCredential = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('@auto-swe/shared/lib/githubHostCredential', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@auto-swe/shared/lib/githubHostCredential')>();
  return {
    ...original,
    resolvePlatformCredential: (
      repo: Parameters<typeof original.platformCredentialFor>[0],
      config: Parameters<typeof original.platformCredentialFor>[1]
    ) => original.platformCredentialFor(repo, config, async () => hostCredential.value as never),
  };
});

import { CredentialUnreadableError } from '@auto-swe/shared/lib/connectionCredential';
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  evaluateLaunchPreflight,
  type GitCredentialState,
  loadLaunchPreflight,
  loadRepositoriesPreflight,
  type PreflightRepository,
  platformTokenConfigured,
  preflightSkipReason,
  refuseFailedPreflight,
  resolveGitCredentialState,
  templateRunPreflightTarget,
} from './launchPreflight.js';

// Running workers' heartbeat rows, filtered the way the database would filter them.
interface HeartbeatRow {
  githubApiHost: string | null;
  githubEnvApp: boolean;
  githubEnvAppInstallation: boolean;
  githubEnvToken: boolean;
  reportedAt: Date;
}
const heartbeats = vi.hoisted(() => ({ fail: false, rows: [] as HeartbeatRow[] }));
const prisma = {
  workerEgressCapability: {
    findMany: vi.fn(
      async (args: { where: { githubApiHost: string; reportedAt: { gte: Date } } }) => {
        if (heartbeats.fail) {
          throw new Error('database unavailable');
        }
        return heartbeats.rows.filter(
          (r) =>
            r.githubApiHost === args.where.githubApiHost &&
            r.reportedAt.getTime() >= args.where.reportedAt.gte.getTime()
        );
      }
    ),
  },
} as unknown as FastifyInstance['prisma'];

function heartbeat(overrides: Partial<HeartbeatRow> = {}): HeartbeatRow {
  return {
    githubApiHost: 'api.github.com',
    githubEnvApp: false,
    githubEnvAppInstallation: false,
    githubEnvToken: true,
    reportedAt: new Date(),
    ...overrides,
  };
}

function repo(overrides: Partial<PreflightRepository> = {}): PreflightRepository {
  return {
    githubApiUrl: null,
    githubUrl: null,
    id: 'repo-1',
    installation: null,
    organizationName: 'acme',
    repoName: 'payments',
    scmProvider: 'github',
    type: 'git_repo',
    ...overrides,
  };
}

const placeholder = { organizationName: 'your-org', repoName: 'your-repo', type: 'git_repo' };
const missing: GitCredentialState = {
  host: 'github.com',
  kind: 'missing',
  reason: 'not-configured',
  userCredentialsEnabled: false,
};

beforeEach(() => {
  github.config = {
    ...github.config,
    appId: null,
    appInstallationId: null,
    appPrivateKey: null,
    authMode: null,
    token: 'ghp_platform',
  };
  github.fail = false;
  userCredential.enabled = false;
  userCredential.result = null;
  userCredential.throws = null;
  hostCredential.value = null;
  heartbeats.fail = false;
  heartbeats.rows = [];
});

describe('evaluateLaunchPreflight', () => {
  it('blocks the seeded placeholder repository and says nothing else about it', () => {
    const result = evaluateLaunchPreflight({
      audience: 'member',
      credential: missing,
      needsRepository: true,
      repository: placeholder,
    });
    expect(result.blocking.map((i) => i.code)).toEqual(['PLACEHOLDER_REPOSITORY']);
    expect(result.warnings).toEqual([]);
    expect(result.blocking[0].message).toContain('your-org/your-repo');
  });

  it('does not take a repository that only shares the owner or the name for the placeholder', () => {
    for (const repository of [
      { ...placeholder, repoName: 'payments' },
      { ...placeholder, organizationName: 'acme' },
      { ...placeholder, type: 'mcp' },
    ]) {
      const result = evaluateLaunchPreflight({
        audience: 'member',
        credential: { kind: 'available', source: 'platform' },
        needsRepository: true,
        repository,
      });
      expect(result.blocking).toEqual([]);
    }
  });

  it('judges nothing for a run that does not touch a repository', () => {
    expect(
      evaluateLaunchPreflight({
        audience: 'member',
        credential: missing,
        needsRepository: false,
        repository: placeholder,
      })
    ).toEqual({ blocking: [], warnings: [] });
  });

  it('blocks a missing credential and sends a member to an admin, not to an admin page', () => {
    const result = evaluateLaunchPreflight({
      audience: 'member',
      credential: missing,
      needsRepository: true,
      repository: repo(),
    });
    expect(result.blocking).toHaveLength(1);
    const [issue] = result.blocking;
    expect(issue.code).toBe('NO_GIT_CREDENTIAL');
    expect(issue.action).toMatch(/Ask a platform admin/);
    expect(issue.href).toBeUndefined();
    expect(issue.action).not.toMatch(/\/admin/);
  });

  it('tells someone who manages integrations where to fix it', () => {
    const [issue] = evaluateLaunchPreflight({
      audience: 'integrations-admin',
      credential: { ...missing, host: 'ghe.example.com', reason: 'host-without-credential' },
      needsRepository: true,
      repository: repo(),
    }).blocking;
    expect(issue.href).toBe('/admin/integrations');
    expect(issue.message).toContain('ghe.example.com');
    expect(issue.action).toMatch(/Per-host credentials/);
  });

  it('offers a personal token only where per-user credentials are enabled', () => {
    const withOwn = evaluateLaunchPreflight({
      audience: 'member',
      credential: { ...missing, userCredentialsEnabled: true },
      needsRepository: true,
      repository: repo(),
    }).blocking[0];
    expect(withOwn.action).toMatch(/save your own GitHub token/);
    const misconfigured = evaluateLaunchPreflight({
      audience: 'member',
      credential: { ...missing, reason: 'host-misconfigured', userCredentialsEnabled: true },
      needsRepository: true,
      repository: repo(),
    }).blocking[0];
    expect(misconfigured.action).not.toMatch(/own GitHub token/);
  });

  it('only warns when the credential could not be checked', () => {
    const result = evaluateLaunchPreflight({
      audience: 'member',
      credential: { kind: 'unknown', reason: 'lookup-failed' },
      needsRepository: true,
      repository: repo(),
    });
    expect(result.blocking).toEqual([]);
    expect(result.warnings.map((i) => i.code)).toEqual(['GIT_CREDENTIAL_UNVERIFIED']);
  });

  it('passes a usable credential and a repository on another provider', () => {
    for (const credential of [
      { kind: 'available', source: 'platform' },
      { kind: 'available', source: 'launcher' },
      { kind: 'not-applicable' },
    ] as const) {
      expect(
        evaluateLaunchPreflight({
          audience: 'member',
          credential,
          needsRepository: true,
          repository: repo(),
        })
      ).toEqual({ blocking: [], warnings: [] });
    }
  });
});

describe('platformTokenConfigured', () => {
  const none = { appId: null, appInstallationId: null, appPrivateKey: null, authMode: null };
  it('follows the token branch resolveGitHubToken takes', () => {
    expect(platformTokenConfigured({ ...none, token: 'ghp' }, null)).toBe(true);
    expect(platformTokenConfigured({ ...none, token: null }, null)).toBe(false);
    // A complete App with an installation, the repository's own or the singleton's.
    const app = { ...none, appId: '1', appPrivateKey: 'pem', token: null };
    expect(platformTokenConfigured(app, '42')).toBe(true);
    expect(platformTokenConfigured({ ...app, appInstallationId: '7' }, null)).toBe(true);
    // An App with no installation anywhere falls back to the PAT in auto mode...
    expect(platformTokenConfigured(app, null)).toBe(false);
    expect(platformTokenConfigured({ ...app, token: 'ghp' }, null)).toBe(true);
    // ...but not when the App is forced.
    expect(platformTokenConfigured({ ...app, authMode: 'app', token: 'ghp' }, null)).toBe(false);
    // A forced PAT ignores a configured App.
    expect(platformTokenConfigured({ ...app, authMode: 'pat', token: null }, '42')).toBe(false);
  });
});

describe('resolveGitCredentialState', () => {
  it('is available with the instance PAT', async () => {
    expect(await resolveGitCredentialState(prisma, repo(), 'user-1')).toEqual({
      kind: 'available',
      source: 'platform',
    });
  });

  it('is missing with no platform credential and no saved token', async () => {
    github.config.token = null;
    expect(await resolveGitCredentialState(prisma, repo(), 'user-1')).toEqual({
      host: 'github.com',
      kind: 'missing',
      reason: 'not-configured',
      userCredentialsEnabled: false,
    });
  });

  it("is available through the launcher's own saved token", async () => {
    github.config.token = null;
    userCredential.result = { apiUrl: 'x', baseUrl: 'y', token: 'mine' };
    expect(await resolveGitCredentialState(prisma, repo(), 'user-1')).toEqual({
      kind: 'available',
      source: 'launcher',
    });
    // A run with no launcher (a service principal) never uses a person's token.
    expect((await resolveGitCredentialState(prisma, repo(), null)).kind).toBe('missing');
  });

  it('is missing for a host with no credential of its own', async () => {
    const state = await resolveGitCredentialState(
      prisma,
      repo({
        githubApiUrl: 'https://ghe.example.com/api/v3',
        githubUrl: 'https://ghe.example.com',
      }),
      null
    );
    expect(state).toMatchObject({ host: 'ghe.example.com', reason: 'host-without-credential' });
  });

  it('is missing when the web and API URLs are on different hosts', async () => {
    userCredential.result = { apiUrl: 'x', baseUrl: 'y', token: 'mine' };
    const state = await resolveGitCredentialState(
      prisma,
      repo({
        githubApiUrl: 'https://other.example.com/api/v3',
        githubUrl: 'https://ghe.example.com',
      }),
      'user-1'
    );
    expect(state).toMatchObject({ kind: 'missing', reason: 'host-misconfigured' });
  });

  it('is unknown, never missing, when a lookup fails', async () => {
    github.fail = true;
    expect(await resolveGitCredentialState(prisma, repo(), 'user-1')).toEqual({
      kind: 'unknown',
      reason: 'lookup-failed',
    });
    github.fail = false;
    github.config.token = null;
    userCredential.throws = new CredentialUnreadableError(new Error('bad key'));
    expect(await resolveGitCredentialState(prisma, repo(), 'user-1')).toEqual({
      kind: 'unknown',
      reason: 'launcher-token-unreadable',
    });
  });

  it("counts a running worker's fresh report of an environment PAT for the instance host", async () => {
    github.config.token = null;
    heartbeats.rows = [heartbeat()];
    expect(await resolveGitCredentialState(prisma, repo(), null)).toEqual({
      kind: 'available',
      source: 'worker-environment',
    });
  });

  it('is available when any one of several workers reports the credential', async () => {
    github.config.token = null;
    heartbeats.rows = [heartbeat({ githubApiHost: null, githubEnvToken: false }), heartbeat()];
    expect((await resolveGitCredentialState(prisma, repo(), null)).kind).toBe('available');
  });

  it('ignores a stale report, a report for another host, and a report of nothing', async () => {
    github.config.token = null;
    heartbeats.rows = [
      heartbeat({ reportedAt: new Date(Date.now() - 31 * 60_000) }),
      heartbeat({ githubApiHost: 'ghe.example.com' }),
      heartbeat({ githubEnvToken: false }),
    ];
    expect(await resolveGitCredentialState(prisma, repo(), null)).toMatchObject({
      kind: 'missing',
      reason: 'not-configured',
    });
  });

  it('completes an App credential from the worker environment the way the worker would', async () => {
    github.config.token = null;
    heartbeats.rows = [heartbeat({ githubEnvApp: true, githubEnvToken: false })];
    // App id and key, but no installation id anywhere: still no usable credential.
    expect((await resolveGitCredentialState(prisma, repo(), null)).kind).toBe('missing');
    // The repository's own installation completes it.
    expect(
      (
        await resolveGitCredentialState(
          prisma,
          repo({ installation: { host: '', installationId: '42' } }),
          null
        )
      ).kind
    ).toBe('available');
    // So does an installation id the gateway's own configuration stores.
    github.config.appInstallationId = '7';
    expect((await resolveGitCredentialState(prisma, repo(), null)).kind).toBe('available');
  });

  it('never counts a worker report for another host family', async () => {
    heartbeats.rows = [heartbeat({ githubApiHost: 'ghe.example.com' })];
    const state = await resolveGitCredentialState(
      prisma,
      repo({
        githubApiUrl: 'https://ghe.example.com/api/v3',
        githubUrl: 'https://ghe.example.com',
      }),
      null
    );
    expect(state).toMatchObject({ kind: 'missing', reason: 'host-without-credential' });
  });

  it('is unknown, not missing, when the worker reports cannot be read', async () => {
    github.config.token = null;
    heartbeats.fail = true;
    expect(await resolveGitCredentialState(prisma, repo(), null)).toEqual({
      kind: 'unknown',
      reason: 'lookup-failed',
    });
  });

  it('does not judge a repository on another source-control provider', async () => {
    github.config.token = null;
    expect(await resolveGitCredentialState(prisma, repo({ scmProvider: 'gitlab' }), null)).toEqual({
      kind: 'not-applicable',
    });
  });
});

describe('loadLaunchPreflight', () => {
  it('asks for the audience only when there is something to say', async () => {
    const audience = vi.fn(async () => 'integrations-admin' as const);
    const clean = await loadLaunchPreflight(prisma, {
      audience,
      launcherId: 'user-1',
      needsRepository: true,
      repository: repo(),
    });
    expect(clean).toEqual({ blocking: [], warnings: [] });
    expect(audience).not.toHaveBeenCalled();

    github.config.token = null;
    const refused = await loadLaunchPreflight(prisma, {
      audience,
      launcherId: 'user-1',
      needsRepository: true,
      repository: repo(),
    });
    expect(audience).toHaveBeenCalledOnce();
    expect(refused.blocking[0]).toMatchObject({
      code: 'NO_GIT_CREDENTIAL',
      href: '/admin/integrations',
    });
  });

  it('refuses the placeholder without looking up a credential', async () => {
    github.fail = true;
    const result = await loadLaunchPreflight(prisma, {
      audience: async () => 'member',
      launcherId: null,
      needsRepository: true,
      repository: repo({ organizationName: 'your-org', repoName: 'your-repo' }),
    });
    expect(result.blocking.map((i) => i.code)).toEqual(['PLACEHOLDER_REPOSITORY']);
  });
});

describe('loadRepositoriesPreflight', () => {
  it('judges every repository and names each one in its issues', async () => {
    const audience = vi.fn(async () => 'member' as const);
    const result = await loadRepositoriesPreflight(prisma, {
      audience,
      launcherId: 'user-1',
      repositories: [
        repo({ id: 'repo-ok' }),
        repo({ id: 'repo-seed', organizationName: 'your-org', repoName: 'your-repo' }),
        repo({
          githubApiUrl: 'https://ghe.example.com/api/v3',
          githubUrl: 'https://ghe.example.com',
          id: 'repo-ghe',
          repoName: 'ledger',
        }),
      ],
    });
    expect(result.blocking.map((i) => [i.code, i.repositoryId])).toEqual([
      ['PLACEHOLDER_REPOSITORY', 'repo-seed'],
      ['NO_GIT_CREDENTIAL', 'repo-ghe'],
    ]);
    expect(result.blocking[1].message).toMatch(/^acme\/ledger: No GitHub credential/);
    // The audience is asked once for the whole launch, not once per repository.
    expect(audience).toHaveBeenCalledOnce();
  });

  it('is clean when every repository is', async () => {
    const result = await loadRepositoriesPreflight(prisma, {
      audience: async () => 'member',
      launcherId: null,
      repositories: [repo(), repo({ id: 'repo-2' })],
    });
    expect(result).toEqual({ blocking: [], warnings: [] });
  });
});

describe('preflightSkipReason', () => {
  const issue = (message: string) => ({ action: 'a', code: 'NO_GIT_CREDENTIAL' as const, message });

  it('names every blocking issue and ignores warnings', () => {
    expect(
      preflightSkipReason({ blocking: [issue('One.'), issue('Two.')], warnings: [issue('W.')] })
    ).toBe('launch preflight: One. Two.');
    expect(preflightSkipReason({ blocking: [], warnings: [issue('W.')] })).toBeNull();
  });
});

describe('templateRunPreflightTarget', () => {
  const row = repo();
  const findUnique = vi.fn(async () => row as PreflightRepository | null);
  const db = { connection: { findUnique } } as unknown as FastifyInstance['prisma'];

  it('needs the repository on a git workspace with a git_repo target', async () => {
    for (const workspaceProvider of [null, 'git_repo']) {
      expect(
        await templateRunPreflightTarget(db, { connectionId: 'repo-1', workspaceProvider })
      ).toEqual({ needsRepository: true, repository: row });
    }
  });

  it('needs nothing for another workspace, no connection, or a non-git connection', async () => {
    const none = { needsRepository: false, repository: null };
    expect(
      await templateRunPreflightTarget(db, {
        connectionId: 'repo-1',
        workspaceProvider: 'api_only',
      })
    ).toEqual(none);
    expect(
      await templateRunPreflightTarget(db, { connectionId: null, workspaceProvider: null })
    ).toEqual(none);
    findUnique.mockResolvedValueOnce({ ...row, type: 'notion' });
    expect(
      await templateRunPreflightTarget(db, { connectionId: 'repo-1', workspaceProvider: null })
    ).toEqual(none);
  });
});

describe('refuseFailedPreflight', () => {
  function fakeReply() {
    const sent: { status?: number; body?: unknown } = {};
    const reply = {
      send(body: unknown) {
        sent.body = body;
        return reply;
      },
      status(code: number) {
        sent.status = code;
        return reply;
      },
    };
    return { reply: reply as unknown as FastifyReply, sent };
  }

  it('sends nothing for a launch with only warnings', () => {
    const { reply, sent } = fakeReply();
    const warning = { action: 'a', code: 'GIT_CREDENTIAL_UNVERIFIED' as const, message: 'm' };
    expect(refuseFailedPreflight(reply, { blocking: [], warnings: [warning] })).toBe(false);
    expect(sent.status).toBeUndefined();
  });

  it('answers 422 PREFLIGHT_FAILED with the issues under error.details', () => {
    const { reply, sent } = fakeReply();
    const issue = { action: 'a', code: 'PLACEHOLDER_REPOSITORY' as const, message: 'It is fake.' };
    expect(refuseFailedPreflight(reply, { blocking: [issue], warnings: [] })).toBe(true);
    expect(sent.status).toBe(422);
    expect(sent.body).toEqual({
      error: {
        code: 'PREFLIGHT_FAILED',
        details: { issues: [issue], warnings: [] },
        message: 'This run cannot succeed: It is fake.',
      },
    });
  });
});
