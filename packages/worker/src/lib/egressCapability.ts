import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { PrismaClient } from '@auto-swe/shared';
import type { WorkerEgressReport } from '@auto-swe/shared/lib/egressPolicy';
import {
  type WorkerGitHubEnvReport,
  workerGitHubEnvReport,
} from '@auto-swe/shared/lib/gitCredentialState';
import { resolveGitHubConfig, resolveWorkspaceInfra } from '@auto-swe/shared/lib/systemConfig';
import { workspaceBackend } from './workspaceBackend/index.js';
import type { WorkspaceBackend } from './workspaceBackend/types.js';

function probeFailureReason(error: unknown): string {
  const stderr = error && typeof error === 'object' && 'stderr' in error ? error.stderr : '';
  const message = error instanceof Error ? error.message : String(error);
  const diagnostic = typeof stderr === 'string' ? stderr.trim() : '';
  const reason =
    diagnostic ||
    (message.startsWith('Command failed:')
      ? 'Probe command failed without diagnostic output.'
      : message);
  return reason.replace(/\s+/g, ' ').trim().slice(0, 300);
}

export async function probeEgressCapability(
  backend: WorkspaceBackend = workspaceBackend()
): Promise<Omit<WorkerEgressReport, 'id' | 'reportedAt'>> {
  const infra = resolveWorkspaceInfra();
  const result = {
    backend: infra.backend,
    detail: '',
    egressProxy: !!infra.egressProxy,
    networkLock: false,
    registryProxy: !!infra.registryProxy,
  };
  if (infra.backend === 'kubernetes') {
    return {
      ...result,
      detail: infra.kubernetes.requireNetworkPolicy
        ? ''
        : 'NetworkPolicy enforcement probe is disabled (K8S_REQUIRE_NETWORK_POLICY=false).',
      networkLock: infra.kubernetes.requireNetworkPolicy,
    };
  }
  const name = `workspace-egress-probe-${randomUUID()}`;
  try {
    const handle = await backend.create({
      cpus: infra.cpus,
      dns: infra.dns,
      image: infra.metadataBlockImage,
      memory: infra.memory,
      name,
      pidsLimit: infra.pidsLimit,
      ...(infra.network ? { network: infra.network } : {}),
      reachWorker: true,
    });
    await backend.lockEgress(handle, [], { mode: 'blocked' });
    result.networkLock = true;
  } catch (error) {
    result.detail = probeFailureReason(error);
    console.warn('Worker cannot enforce egress network locks:', error);
  } finally {
    try {
      await backend.remove(name);
    } catch (error) {
      result.networkLock = false;
      result.detail = `Probe cleanup failed: ${probeFailureReason(error)}`.slice(0, 300);
      console.warn('Probe cleanup failed:', error);
    }
  }
  return result;
}

/** A worker whose environment supplies no GitHub credential. */
const NO_GITHUB_ENV: WorkerGitHubEnvReport = {
  githubApiHost: null,
  githubEnvApp: false,
  githubEnvAppInstallation: false,
  githubEnvToken: false,
};

/**
 * Which GitHub credential this worker's environment supplies, for the gateway's launch
 * preflight: presence flags and the instance API host, never the credential itself.
 */
export async function probeGitHubEnvCredential(
  env: Record<string, string | undefined> = process.env
): Promise<WorkerGitHubEnvReport> {
  try {
    const { apiUrl } = await resolveGitHubConfig();
    return workerGitHubEnvReport(env, apiUrl);
  } catch (error) {
    // Advisory: without a report the gateway judges only its own configuration.
    console.warn(
      'Could not resolve the GitHub API URL to report the environment credential:',
      error
    );
    return NO_GITHUB_ENV;
  }
}

/**
 * The worker's heartbeat row: written at start-up, refreshed every 10 minutes, deleted on a clean
 * shutdown. It carries the egress capability and the environment GitHub credential report, both
 * rewritten on every refresh. On start-up the worker also clears the GitHub report of every
 * earlier row of its own host and task queue: a restarted worker without the credential must not
 * leave its predecessor's report counting until it ages out. A live peer on the same host and
 * queue restores its own report at its next refresh.
 */
export async function startEgressReporting(
  prisma: PrismaClient,
  capability: Awaited<ReturnType<typeof probeEgressCapability>>,
  taskQueue: string,
  github: WorkerGitHubEnvReport = NO_GITHUB_ENV
) {
  const prefix = `${hostname()}:${taskQueue}:`;
  const id = `${prefix}${process.pid}:${randomUUID()}`;
  const report = async () => {
    const reportedAt = new Date();
    await prisma.workerEgressCapability.upsert({
      create: { id, ...capability, ...github, reportedAt },
      update: { ...github, reportedAt },
      where: { id },
    });
  };
  await report();
  try {
    await prisma.workerEgressCapability.updateMany({
      data: NO_GITHUB_ENV,
      where: { id: { not: id, startsWith: prefix } },
    });
  } catch (error) {
    console.warn('Could not clear earlier GitHub credential reports of this host:', error);
  }
  let pending = Promise.resolve();
  const timer = setInterval(() => {
    pending = pending
      .then(report)
      .catch((error) => console.warn('Egress capability refresh failed:', error));
  }, 10 * 60_000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await pending;
    await prisma.workerEgressCapability.deleteMany({ where: { id } });
  };
}
