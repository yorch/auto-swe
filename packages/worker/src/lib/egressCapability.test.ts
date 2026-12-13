import type { PrismaClient } from '@auto-swe/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';

const github = vi.hoisted(() => ({ apiUrl: 'https://api.github.com', fail: false }));
vi.mock('@auto-swe/shared/lib/systemConfig', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@auto-swe/shared/lib/systemConfig')>()),
  resolveGitHubConfig: vi.fn(async () => {
    if (github.fail) {
      throw new Error('database unavailable');
    }
    return { apiUrl: github.apiUrl };
  }),
}));

import {
  probeEgressCapability,
  probeGitHubEnvCredential,
  startEgressReporting,
} from './egressCapability.js';
import type { WorkspaceBackend } from './workspaceBackend/types.js';

afterEach(() => {
  github.apiUrl = 'https://api.github.com';
  github.fail = false;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const NO_GITHUB = {
  githubApiHost: null,
  githubEnvApp: false,
  githubEnvAppInstallation: false,
  githubEnvToken: false,
};
const capability = {
  backend: 'docker',
  detail: '',
  egressProxy: false,
  networkLock: true,
  registryProxy: true,
};

describe('worker egress reporting', () => {
  it.each(['stderr', 'empty', 'long', 'cleanup'])(
    'stores a bounded reason, retaining full logs: %s',
    async (mode) => {
      vi.stubEnv('WORKSPACE_BACKEND', 'docker');
      const diagnostic =
        mode === 'long'
          ? 'failed '.repeat(100)
          : 'sh: apk: not found\negress lock: helper image has no iptables';
      const error = Object.assign(
        new Error(`Command failed: docker run sh -c '${'iptables script;'.repeat(100)}'`),
        { stderr: mode === 'empty' ? '' : diagnostic }
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const backend = {
        create: vi.fn().mockRejectedValue(error),
        remove:
          mode === 'cleanup'
            ? vi.fn().mockRejectedValue(error)
            : vi.fn().mockResolvedValue(undefined),
      } as unknown as WorkspaceBackend;
      const result = await probeEgressCapability(backend);
      expect(result.networkLock).toBe(false);
      expect(result.detail.length).toBeLessThanOrEqual(300);
      expect(result.detail).not.toContain('iptables script');
      expect(warn).toHaveBeenCalledWith('Worker cannot enforce egress network locks:', error);
      if (mode === 'stderr') {
        expect(result.detail).toBe('sh: apk: not found egress lock: helper image has no iptables');
      }
      if (mode === 'empty') {
        expect(result.detail).toBe('Probe command failed without diagnostic output.');
      }
      if (mode === 'cleanup') {
        expect(result.detail).toContain('Probe cleanup failed: sh: apk: not found');
      }
    }
  );
  it.each(['ok', 'create', 'lock'])(
    'probes through real backend operations and cleans up: %s',
    async (failure) => {
      vi.stubEnv('WORKSPACE_BACKEND', 'docker');
      const events: string[] = [];
      const backend = {
        create: vi.fn(async () => {
          events.push('baseline');
          if (failure === 'create') {
            throw new Error('no iptables');
          }
          return { id: 'probe', keeperPid: 1 };
        }),
        lockEgress: vi.fn(async () => {
          events.push('strict');
          if (failure === 'lock') {
            throw new Error('strict verification failed');
          }
        }),
        remove: vi.fn(async () => {
          events.push('remove');
        }),
      } as unknown as WorkspaceBackend;
      const result = await probeEgressCapability(backend);
      expect(result.networkLock).toBe(failure === 'ok');
      expect(events).toEqual(
        failure === 'create' ? ['baseline', 'remove'] : ['baseline', 'strict', 'remove']
      );
      if (failure !== 'ok') {
        expect(result.detail).toContain(
          failure === 'create' ? 'no iptables' : 'strict verification failed'
        );
      }
      if (failure === 'ok') {
        expect(backend.lockEgress).toHaveBeenCalledWith({ id: 'probe', keeperPid: 1 }, [], {
          mode: 'blocked',
        });
      }
    }
  );
  it('uses the Kubernetes startup gate without creating a Docker probe', async () => {
    vi.stubEnv('WORKSPACE_BACKEND', 'kubernetes');
    vi.stubEnv('K8S_REQUIRE_NETWORK_POLICY', 'true');
    const backend = { create: vi.fn() } as unknown as WorkspaceBackend;
    expect((await probeEgressCapability(backend)).networkLock).toBe(true);
    expect(backend.create).not.toHaveBeenCalled();
    vi.stubEnv('K8S_REQUIRE_NETWORK_POLICY', 'false');
    expect(await probeEgressCapability(backend)).toMatchObject({
      detail: expect.stringContaining('disabled'),
      networkLock: false,
    });
  });
  it('upserts once, refreshes only its timestamp, and removes its row after stopping', async () => {
    vi.useFakeTimers();
    const prisma = {
      workerEgressCapability: {
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        upsert: vi.fn().mockResolvedValue({}),
      },
    };
    const capability = {
      backend: 'docker',
      detail: '',
      egressProxy: false,
      networkLock: true,
      registryProxy: true,
    };
    const stop = await startEgressReporting(prisma as unknown as PrismaClient, capability, 'queue');
    expect(prisma.workerEgressCapability.upsert).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(prisma.workerEgressCapability.upsert).toHaveBeenCalledTimes(2);
    const args = prisma.workerEgressCapability.upsert.mock.calls[1][0];
    expect(args.update).toEqual({ ...NO_GITHUB, reportedAt: expect.any(Date) });
    await stop();
    expect(prisma.workerEgressCapability.deleteMany).toHaveBeenCalledWith({ where: args.where });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(prisma.workerEgressCapability.upsert).toHaveBeenCalledTimes(2);
  });

  it('reports and refreshes the environment GitHub credential, and clears earlier reports of its host', async () => {
    vi.useFakeTimers();
    const prisma = {
      workerEgressCapability: {
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        upsert: vi.fn().mockResolvedValue({}),
      },
    };
    const report = {
      githubApiHost: 'api.github.com',
      githubEnvApp: false,
      githubEnvAppInstallation: false,
      githubEnvToken: true,
    };
    const stop = await startEgressReporting(
      prisma as unknown as PrismaClient,
      capability,
      'queue',
      report
    );
    const first = prisma.workerEgressCapability.upsert.mock.calls[0][0];
    expect(first.create).toMatchObject(report);
    const id: string = first.where.id;
    // Earlier rows of this host and queue lose their report; this worker's own row is kept.
    expect(prisma.workerEgressCapability.updateMany).toHaveBeenCalledWith({
      data: NO_GITHUB,
      where: { id: { not: id, startsWith: id.slice(0, id.indexOf('queue:') + 'queue:'.length) } },
    });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(prisma.workerEgressCapability.upsert.mock.calls[1][0].update).toEqual({
      ...report,
      reportedAt: expect.any(Date),
    });
    await stop();
  });

  it('keeps reporting when clearing earlier reports fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const prisma = {
      workerEgressCapability: {
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        updateMany: vi.fn().mockRejectedValue(new Error('db down')),
        upsert: vi.fn().mockResolvedValue({}),
      },
    };
    const stop = await startEgressReporting(prisma as unknown as PrismaClient, capability, 'q');
    expect(prisma.workerEgressCapability.upsert).toHaveBeenCalledTimes(1);
    await stop();
  });
});

describe('probeGitHubEnvCredential', () => {
  it('reports presence flags and the API host, never a value', async () => {
    const report = await probeGitHubEnvCredential({
      GITHUB_APP_ID: '12',
      GITHUB_APP_PRIVATE_KEY: '-----BEGIN KEY-----',
      GITHUB_TOKEN: 'ghp_secret_value',
    });
    expect(report).toEqual({
      githubApiHost: 'api.github.com',
      githubEnvApp: true,
      githubEnvAppInstallation: false,
      githubEnvToken: true,
    });
    expect(JSON.stringify(report)).not.toContain('ghp_secret_value');
    expect(JSON.stringify(report)).not.toContain('BEGIN');
  });

  it('reports nothing, and no host, for an environment without a credential', async () => {
    expect(await probeGitHubEnvCredential({ GITHUB_TOKEN: '  ' })).toEqual(NO_GITHUB);
  });

  it('reports the GitHub Enterprise host the worker resolves', async () => {
    github.apiUrl = 'https://ghe.example.com/api/v3';
    expect(await probeGitHubEnvCredential({ GITHUB_TOKEN: 't' })).toMatchObject({
      githubApiHost: 'ghe.example.com',
    });
  });

  it('reports nothing when the API URL cannot be resolved', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    github.fail = true;
    expect(await probeGitHubEnvCredential({ GITHUB_TOKEN: 't' })).toEqual(NO_GITHUB);
  });
});
