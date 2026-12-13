/**
 * Whether a run on a repository will hold a GitHub credential it can clone and push with, decided
 * from configuration alone (no call to GitHub). Shared by the gateway's launch preflight and the
 * worker's scheduled-fire check, so an interactive launch and an unattended one judge a repository
 * the same way the worker's `runToken` will meet it.
 */
import type { PrismaClient } from '../index.js';
import {
  CredentialUnreadableError,
  resolveUserCredential,
  resolveUserCredentialPolicy,
} from './connectionCredential.js';
import { resolvePlatformCredential } from './githubHostCredential.js';
import { hostKey, isGitHubRepository } from './githubHostScope.js';
import { type ResolvedGitHubConfig, resolveGitHubConfig } from './systemConfig.js';

/** The columns of the target connection the preflight reads. */
export interface PreflightRepository {
  id: string;
  type: string;
  organizationName: string | null;
  repoName: string | null;
  scmProvider: string;
  githubUrl: string | null;
  githubApiUrl: string | null;
  installation: { host: string; installationId: string } | null;
}

/** Whether a run on the repository will hold a credential it can clone and push with. */
export type GitCredentialState =
  /** The platform credential for the host, or the launcher's own saved token, is usable. */
  | { kind: 'available'; source: 'platform' | 'launcher' }
  /** Nothing the run could use: the worker would fail at its first git or GitHub call. */
  | {
      kind: 'missing';
      reason:
        | 'not-configured'
        | 'host-without-credential'
        | 'host-misconfigured'
        | 'installation-host-mismatch';
      /** The repository's host, for the message. */
      host: string;
      /** Whether the launcher could instead save their own token (`github.userCredentialsEnabled`). */
      userCredentialsEnabled: boolean;
    }
  /** The lookup could not be completed; nothing certain can be said. */
  | { kind: 'unknown'; reason: 'launcher-token-unreadable' | 'lookup-failed' }
  /**
   * Not a GitHub repository (`scmProvider`): GitHub credentials do not apply, and this check
   * does not judge another provider's.
   */
  | { kind: 'not-applicable' };

/** What is wrong when no credential is usable, in plain words: the same text every path shows. */
export function missingGitCredentialMessage(
  state: Pick<Extract<GitCredentialState, { kind: 'missing' }>, 'host' | 'reason'>
): string {
  return {
    'host-misconfigured':
      "The repository's web URL and API URL are on different hosts, so no GitHub credential can be attached to it.",
    'host-without-credential': `No GitHub credential is configured for ${state.host}, the host this repository is on.`,
    'installation-host-mismatch': `The repository's GitHub App installation is recorded for a different host than ${state.host}.`,
    'not-configured': `No GitHub token or GitHub App installation is configured for ${state.host}, so the run could not clone the repository.`,
  }[state.reason];
}

/**
 * Whether the platform credential set can produce a token without asking GitHub: the same
 * branch `resolveGitHubToken` takes (`authMode`, App fully configured, an installation id),
 * minus the network call. A configured App whose mint later fails is not judged here.
 */
export function platformTokenConfigured(
  config: Pick<
    ResolvedGitHubConfig,
    'appId' | 'appInstallationId' | 'appPrivateKey' | 'authMode' | 'token'
  >,
  repoInstallationId: string | null
): boolean {
  const mode = config.authMode ?? 'auto';
  const installationId = repoInstallationId ?? config.appInstallationId;
  const appConfigured =
    Boolean(config.appId) && Boolean(config.appPrivateKey) && Boolean(installationId);
  const useApp = mode === 'app' || (mode === 'auto' && appConfigured);
  return useApp ? Boolean(installationId) : Boolean(config.token);
}

/**
 * The credential a run on `repo` would hold, decided in the worker's order (`runToken` in the
 * worker's GitHub SCM client): inconsistent URLs refuse everything; the launcher's own saved token
 * wins; otherwise the platform credential for the repository's host. Never throws: a failed lookup
 * is `unknown`.
 */
export async function resolveGitCredentialState(
  prisma: PrismaClient,
  repo: PreflightRepository,
  launcherId: string | null
): Promise<GitCredentialState> {
  if (!isGitHubRepository(repo)) {
    return { kind: 'not-applicable' };
  }
  try {
    const ghConfig = await resolveGitHubConfig();
    const credential = await resolvePlatformCredential(
      {
        apiUrl: repo.githubApiUrl,
        baseUrl: repo.githubUrl,
        installationHost: repo.installation?.host ?? null,
        installationId: repo.installation?.installationId ?? null,
        scmProvider: repo.scmProvider,
      },
      ghConfig
    );
    if (credential.scope === 'scm-provider') {
      return { kind: 'not-applicable' };
    }
    const host = hostKey(repo.githubUrl ?? repo.githubApiUrl ?? ghConfig.baseUrl);
    if (credential.scope === 'misconfigured') {
      return { host, kind: 'missing', reason: 'host-misconfigured', userCredentialsEnabled: false };
    }
    if (
      (credential.scope === 'instance' || credential.scope === 'host') &&
      platformTokenConfigured(credential.config, repo.installation?.installationId ?? null)
    ) {
      return { kind: 'available', source: 'platform' };
    }
    if (launcherId) {
      try {
        if (await resolveUserCredential(prisma, { connectionId: repo.id, userId: launcherId })) {
          return { kind: 'available', source: 'launcher' };
        }
      } catch (err) {
        return {
          kind: 'unknown',
          reason:
            err instanceof CredentialUnreadableError
              ? 'launcher-token-unreadable'
              : 'lookup-failed',
        };
      }
    }
    const { enabled } = await resolveUserCredentialPolicy();
    return {
      host,
      kind: 'missing',
      reason:
        credential.scope === 'mismatch'
          ? 'host-without-credential'
          : credential.scope === 'installation-mismatch'
            ? 'installation-host-mismatch'
            : 'not-configured',
      userCredentialsEnabled: enabled,
    };
  } catch {
    return { kind: 'unknown', reason: 'lookup-failed' };
  }
}

/** The connection columns {@link PreflightRepository} names, as a Prisma `select`. */
export const PREFLIGHT_REPOSITORY_SELECT = {
  githubApiUrl: true,
  githubUrl: true,
  id: true,
  installation: { select: { host: true, installationId: true } },
  organizationName: true,
  repoName: true,
  scmProvider: true,
  type: true,
} as const;
