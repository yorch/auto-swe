import {
  CredentialUnreadableError,
  resolveUserCredential,
  resolveUserCredentialPolicy,
} from '@auto-swe/shared/lib/connectionCredential';
import { resolvePlatformCredential } from '@auto-swe/shared/lib/githubHostCredential';
import { hostKey, isGitHubRepository } from '@auto-swe/shared/lib/githubHostScope';
import { isSeedPlaceholderRepository } from '@auto-swe/shared/lib/seedPlaceholder';
import { type ResolvedGitHubConfig, resolveGitHubConfig } from '@auto-swe/shared/lib/systemConfig';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { can } from './authz.js';
import { sendError } from './httpErrors.js';

/**
 * Launch preflight: refuse a run that is certain to fail before it starts, instead of letting it
 * fail minutes later inside the worker.
 *
 * Only certainties block. A condition the gateway cannot settle (a saved token it cannot read, a
 * credential lookup that errored) is at most a warning, and a launch with only warnings goes ahead.
 * A run that does not touch a repository is never judged on repository conditions.
 *
 * {@link evaluateLaunchPreflight} is the pure decision over facts; {@link loadLaunchPreflight}
 * gathers the facts the same way the worker will meet them (`resolvePlatformCredential`, the
 * launcher's saved token through `resolveUserCredential`).
 */

/** Stable codes: clients branch on these, never on the message. */
export const PREFLIGHT_CODES = [
  /** The repository is the sample `db:seed` creates; there is nothing to clone. */
  'PLACEHOLDER_REPOSITORY',
  /** No GitHub credential the run could use exists for the repository's host. */
  'NO_GIT_CREDENTIAL',
  /** Whether a credential is usable could not be settled now; the run may still fail. */
  'GIT_CREDENTIAL_UNVERIFIED',
] as const;
export type PreflightCode = (typeof PREFLIGHT_CODES)[number];

export interface PreflightIssue {
  code: PreflightCode;
  /** What is wrong, in plain words. */
  message: string;
  /**
   * What to do about it, worded for the caller: someone who can fix the configuration is told
   * where, anyone else whom to ask.
   */
  action: string;
  /** The dashboard page that fixes it, set only for a caller who can open that page. */
  href?: string;
}

export interface PreflightResult {
  blocking: PreflightIssue[];
  warnings: PreflightIssue[];
}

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

/** Who reads the issues: the fixer of the configuration, or someone who has to ask one. */
export type PreflightAudience = 'integrations-admin' | 'member';

export interface PreflightFacts {
  /**
   * Whether the run clones the repository: a work request, an agent run, or a template run on a
   * git workspace with a `git_repo` target. False skips every repository check.
   */
  needsRepository: boolean;
  repository: Pick<PreflightRepository, 'organizationName' | 'repoName' | 'type'> | null;
  /** Null when not looked up (no repository, or the repository is already refused). */
  credential: GitCredentialState | null;
  audience: PreflightAudience;
}

const INTEGRATIONS_PAGE = '/admin/integrations';

function credentialIssue(
  state: Extract<GitCredentialState, { kind: 'missing' }>,
  audience: PreflightAudience
): PreflightIssue {
  const message = {
    'host-misconfigured':
      "The repository's web URL and API URL are on different hosts, so no GitHub credential can be attached to it.",
    'host-without-credential': `No GitHub credential is configured for ${state.host}, the host this repository is on.`,
    'installation-host-mismatch': `The repository's GitHub App installation is recorded for a different host than ${state.host}.`,
    'not-configured': `No GitHub token or GitHub App installation is configured for ${state.host}, so the run could not clone the repository.`,
  }[state.reason];
  // A saved personal token is no way round a repository whose own URLs are inconsistent: the
  // worker refuses it before looking at any token.
  const ownToken = state.userCredentialsEnabled && state.reason !== 'host-misconfigured';
  if (audience === 'integrations-admin') {
    const fix = {
      'host-misconfigured':
        "Set the repository's web and API URL overrides to the same host, or clear both.",
      'host-without-credential': `Add a PAT or GitHub App for ${state.host} under Admin > Integrations > GitHub > Per-host credentials.`,
      'installation-host-mismatch':
        'Point the repository at a GitHub App installation recorded for its own host.',
      'not-configured': 'Add a token or GitHub App under Admin > Integrations > GitHub.',
    }[state.reason];
    return {
      action: ownToken
        ? `${fix} Or save your own token for this repository on the Connections page.`
        : fix,
      code: 'NO_GIT_CREDENTIAL',
      ...(state.reason === 'host-misconfigured' ? {} : { href: INTEGRATIONS_PAGE }),
      message,
    };
  }
  const ask =
    state.reason === 'host-misconfigured'
      ? "Ask a lead of the repository's team, or a platform admin, to correct the repository's URLs."
      : 'Ask a platform admin to configure GitHub access for this repository.';
  return {
    action: ownToken
      ? `${ask} Or save your own GitHub token for this repository on the Connections page.`
      : ask,
    code: 'NO_GIT_CREDENTIAL',
    message,
  };
}

/** The pure decision: facts in, issues out. */
export function evaluateLaunchPreflight(facts: PreflightFacts): PreflightResult {
  const result: PreflightResult = { blocking: [], warnings: [] };
  if (!facts.needsRepository || !facts.repository) {
    return result;
  }
  if (isSeedPlaceholderRepository(facts.repository)) {
    result.blocking.push({
      action:
        facts.audience === 'integrations-admin'
          ? 'Choose another repository, or connect a real one on the Connections page.'
          : 'Choose another repository. If none is listed, ask a lead of your team or a platform admin to connect one.',
      code: 'PLACEHOLDER_REPOSITORY',
      message: `${facts.repository.organizationName}/${facts.repository.repoName} is the sample repository created by the database seed, not a real repository, so a run on it cannot clone anything.`,
    });
    // Nothing else about a repository that does not exist is worth saying.
    return result;
  }
  const credential = facts.credential;
  if (credential?.kind === 'missing') {
    result.blocking.push(credentialIssue(credential, facts.audience));
  } else if (credential?.kind === 'unknown') {
    result.warnings.push({
      action:
        credential.reason === 'launcher-token-unreadable'
          ? 'Save your GitHub token for this repository again on the Connections page.'
          : 'The run may still fail if no GitHub credential is usable when it starts.',
      code: 'GIT_CREDENTIAL_UNVERIFIED',
      message:
        credential.reason === 'launcher-token-unreadable'
          ? 'Your saved GitHub token for this repository could not be read.'
          : "The repository's GitHub credential could not be checked right now.",
    });
  }
  return result;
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
  prisma: FastifyInstance['prisma'],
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

/**
 * Whether a template run clones its target, and the target if so: a template on the git
 * workspace (`git_repo`, or none declared, which is the git workspace) whose `connectionId` is a
 * `git_repo` connection. A document, tracker, record or API-only run, and a run with no
 * connection, touch no repository and are never judged on one.
 */
export async function templateRunPreflightTarget(
  prisma: FastifyInstance['prisma'],
  input: { connectionId: string | null; workspaceProvider: string | null }
): Promise<{ needsRepository: boolean; repository: PreflightRepository | null }> {
  const provider = input.workspaceProvider ?? 'git_repo';
  const gitWorkspace = provider === 'git_repo';
  if (!(gitWorkspace && input.connectionId)) {
    return { needsRepository: false, repository: null };
  }
  const repository = await prisma.connection.findUnique({
    select: PREFLIGHT_REPOSITORY_SELECT,
    where: { id: input.connectionId },
  });
  if (repository?.type !== 'git_repo') {
    return { needsRepository: false, repository: null };
  }
  return { needsRepository: true, repository };
}

/**
 * Gather the facts for a launch and decide. `audience` is asked only when there is something to
 * say, so a clean launch costs no permission lookup.
 */
export async function loadLaunchPreflight(
  prisma: FastifyInstance['prisma'],
  input: {
    needsRepository: boolean;
    repository: PreflightRepository | null;
    /** The person the run acts as (`launchedById`); null for a service principal or webhook. */
    launcherId: string | null;
    audience: () => Promise<PreflightAudience>;
  }
): Promise<PreflightResult> {
  const { repository } = input;
  if (!(input.needsRepository && repository)) {
    return { blocking: [], warnings: [] };
  }
  const credential = isSeedPlaceholderRepository(repository)
    ? null
    : await resolveGitCredentialState(prisma, repository, input.launcherId);
  const facts = { credential, needsRepository: true, repository };
  const first = evaluateLaunchPreflight({ ...facts, audience: 'member' });
  if (first.blocking.length === 0 && first.warnings.length === 0) {
    return first;
  }
  const audience = await input.audience();
  return audience === 'member' ? first : evaluateLaunchPreflight({ ...facts, audience });
}

/** The audience for a request: whoever holds `platform.integrations.manage` can fix GitHub access. */
export function preflightAudienceFor(request: FastifyRequest): () => Promise<PreflightAudience> {
  return async () => {
    if (!request.user) {
      return 'member';
    }
    try {
      const decision = await can(request, 'platform.integrations.manage');
      return decision.allowed ? 'integrations-admin' : 'member';
    } catch {
      return 'member';
    }
  };
}

/**
 * Answer a launch refused by preflight: `422 PREFLIGHT_FAILED`, the blocking issues and any
 * warnings under `error.details`. Returns true when it sent the refusal.
 */
export function refuseFailedPreflight(reply: FastifyReply, result: PreflightResult): boolean {
  if (result.blocking.length === 0) {
    return false;
  }
  const [first] = result.blocking;
  sendError(
    reply,
    422,
    'PREFLIGHT_FAILED',
    result.blocking.length === 1
      ? `This run cannot succeed: ${first.message}`
      : `This run cannot succeed: ${result.blocking.map((issue) => issue.message).join(' ')}`,
    { issues: result.blocking, warnings: result.warnings }
  );
  return true;
}
