import {
  type GitCredentialState,
  missingGitCredentialMessage,
  PREFLIGHT_REPOSITORY_SELECT,
  type PreflightRepository,
  platformTokenConfigured,
  resolveGitCredentialState,
} from '@auto-swe/shared/lib/gitCredentialState';
import { isSeedPlaceholderRepository } from '@auto-swe/shared/lib/seedPlaceholder';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { can } from './authz.js';
import { sendError } from './httpErrors.js';

// The credential lookup lives in shared so the worker's scheduled-fire check reads it the same way.
export type { GitCredentialState, PreflightRepository };
export { PREFLIGHT_REPOSITORY_SELECT, platformTokenConfigured, resolveGitCredentialState };

/**
 * Launch preflight: refuse a run that is certain to fail before it starts, instead of letting it
 * fail minutes later inside the worker.
 *
 * Only certainties block. A condition the gateway cannot settle (a saved token it cannot read, a
 * credential lookup that errored) is at most a warning, and a launch with only warnings goes ahead.
 * A run that does not touch a repository is never judged on repository conditions.
 *
 * {@link evaluateLaunchPreflight} is the pure decision over facts; {@link loadLaunchPreflight}
 * gathers the facts the same way the worker will meet them (`resolveGitCredentialState` in
 * `@auto-swe/shared/lib/gitCredentialState`: `resolvePlatformCredential`, then the launcher's saved
 * token through `resolveUserCredential`).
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
  /** The repository the issue is about, set when one launch names several. */
  repositoryId?: string;
}

export interface PreflightResult {
  blocking: PreflightIssue[];
  warnings: PreflightIssue[];
}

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
  const message = missingGitCredentialMessage(state);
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

/**
 * The preflight of a launch that starts one run on each of several repositories (an epic, a
 * campaign): every repository is judged as its own run would be, and each issue names its
 * repository, in its message and in `repositoryId`, so one answer lists every repository to fix.
 */
export async function loadRepositoriesPreflight(
  prisma: FastifyInstance['prisma'],
  input: {
    repositories: PreflightRepository[];
    launcherId: string | null;
    audience: () => Promise<PreflightAudience>;
  }
): Promise<PreflightResult> {
  let asked: Promise<PreflightAudience> | null = null;
  const audience = () => {
    asked ??= input.audience();
    return asked;
  };
  const merged: PreflightResult = { blocking: [], warnings: [] };
  for (const repository of input.repositories) {
    const result = await loadLaunchPreflight(prisma, {
      audience,
      launcherId: input.launcherId,
      needsRepository: true,
      repository,
    });
    const label = `${repository.organizationName ?? '?'}/${repository.repoName ?? repository.id}`;
    const named = (issue: PreflightIssue): PreflightIssue => ({
      ...issue,
      message: `${label}: ${issue.message}`,
      repositoryId: repository.id,
    });
    merged.blocking.push(...result.blocking.map(named));
    merged.warnings.push(...result.warnings.map(named));
  }
  return merged;
}

/**
 * Why an unattended launch (a schedule's fire, an automation, a campaign's child) is skipped, in
 * one line for the record a person reads later; null when nothing blocks it. Warnings never skip.
 */
export function preflightSkipReason(result: PreflightResult): string | null {
  if (result.blocking.length === 0) {
    return null;
  }
  return `launch preflight: ${result.blocking.map((issue) => issue.message).join(' ')}`;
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
