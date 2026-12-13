import {
  type CoverageGap,
  credentialGaps,
  loadCoverageInput,
} from '@auto-swe/shared/lib/credentialCoverage';
import { deploymentAgentRequirements } from '@auto-swe/shared/lib/deploymentAgents';
import { type InfraErrorHint, classifyInfraError } from '@auto-swe/shared/lib/infraErrorHint';
import { SEED_PLACEHOLDER_REPO } from '@auto-swe/shared/lib/seedPlaceholder';
import { resolveGitHubConfig } from '@auto-swe/shared/lib/systemConfig';
import { runUnscoped } from '@auto-swe/shared/lib/tenantGuard';
import type { FastifyPluginAsync } from 'fastify';
import { loadEgressReadiness } from '../lib/egressReadiness.js';
import { requireAuth } from '../plugins/auth.js';

/**
 * `GET /api/v1/platform/readiness` — whether the platform has what a first run needs.
 *
 * Derived from real state, not a checklist a person ticks: every agent the worker's boot gate
 * resolves (`deploymentAgentRequirements`) and the embedding model must have a credential it can
 * use — judged by `credentialGaps`, the same rules the credential delete guard applies — GitHub
 * must have a token or an App, and at least one real repository connection must exist (the
 * seeded sample repository does not count). Gaps outside the boot gate (agents no installed
 * template runs, team and organization overrides) are returned in `gaps` without failing
 * readiness. Each item carries the studio page that fixes it.
 */

export interface ReadinessProvider {
  provider: string;
  /** Agent keys (and `embeddings`) that call this provider. */
  usedBy: string[];
  /** False when one of those is left without a credential it can use (a mispinned embedding does not count). */
  present: boolean;
  /** Whether a caller the worker needs at boot (or the embedding model) uses it. */
  required: boolean;
}

export interface ReadinessItem {
  informational?: boolean;
  id: 'credentials' | 'embeddings' | 'github' | 'connections' | 'egress';
  label: string;
  ok: boolean;
  /** The raw text; pages show it behind a "Details" disclosure. */
  detail: string;
  /** A plain-language reading of `detail` when the item failed on an infrastructure error. */
  hint?: InfraErrorHint;
  href: string;
}

function providerOf(spec: string | null | undefined): string | null {
  const provider = spec?.split('/')[0]?.trim().toLowerCase();
  return provider ? provider : null;
}

export const readinessRoutes: FastifyPluginAsync = async (fastify) => {
  const adminOnly = requireAuth({ capability: 'platform.catalog.manage' });

  fastify.get('/readiness', { onRequest: adminOnly }, async () => {
    const [egress, coverage, required, connectionCount] = await Promise.all([
      loadEgressReadiness(fastify.prisma),
      loadCoverageInput(fastify.prisma),
      deploymentAgentRequirements(fastify.prisma),
      runUnscoped('setup readiness spans every team', ['Connection'], () =>
        fastify.prisma.connection.count({
          // The seeded sample repository is a placeholder, so it never satisfies this item.
          where: { isActive: true, NOT: { ...SEED_PLACEHOLDER_REPO }, type: 'git_repo' },
        })
      ),
    ]);

    // The same agents the worker's boot gate resolves, under the same coverage rules: a gap
    // there keeps the worker from starting, so it is what fails readiness. Every other gap —
    // an agent no installed template runs, a team or organization override — is reported, not
    // failed on, because the worker starts without it.
    const requiredKeys = new Set(required.keys);
    const gaps = credentialGaps(coverage);
    const globalAgents = coverage.agents.filter((a) => a.scope === 'GLOBAL');
    const globalKeys = new Set(globalAgents.map((a) => a.key));
    const isBlocking = (gap: CoverageGap) =>
      gap.subject !== 'embeddings' && gap.scope === 'GLOBAL' && requiredKeys.has(gap.subject);
    const blocking = gaps.filter(isBlocking);
    const missingAgents = [...requiredKeys].filter((key) => !globalKeys.has(key)).sort();
    const embeddingGap = gaps.find((g) => g.subject === 'embeddings') ?? null;

    // Per provider, which GLOBAL agents (and the embedding model) call it, and whether any of
    // them is left without a usable credential.
    const usedBy = new Map<string, Set<string>>();
    const uncovered = new Set<string>();
    // A persona that inherits its model calls the provider of the agent it inherits from, so it
    // counts here too; otherwise this card names fewer agents than the credential it rests on.
    const globalByKey = new Map(globalAgents.map((a) => [a.key, a]));
    const specOf = (agent: (typeof globalAgents)[number]): string | null => {
      let source: (typeof globalAgents)[number] | undefined = agent;
      const seen = new Set<string>();
      while (source && !source.modelSpec && source.inheritsModelFrom && !seen.has(source.key)) {
        seen.add(source.key);
        source = globalByKey.get(source.inheritsModelFrom);
      }
      return source?.modelSpec ?? null;
    };
    for (const agent of globalAgents) {
      const provider = providerOf(specOf(agent));
      if (provider) {
        usedBy.set(provider, (usedBy.get(provider) ?? new Set()).add(agent.key));
      }
    }
    // The embedding model counts toward its provider only when the provider is what is wrong:
    // a spec the platform cannot embed with, or a credential pinned to another provider (or
    // pinned and lacking an apiBase), is the embedding config's fault. Agents use the
    // credential cascade, so their provider may be fully covered.
    const embeddingFault =
      embeddingGap &&
      (embeddingGap.problem === 'no-credential' ||
        (embeddingGap.problem === 'no-api-base' && !coverage.embedding?.credentialId))
        ? 'provider'
        : embeddingGap
          ? 'config'
          : null;
    const embeddingProvider =
      embeddingFault === 'config' ? null : providerOf(coverage.embedding?.modelSpec);
    if (embeddingProvider) {
      usedBy.set(embeddingProvider, (usedBy.get(embeddingProvider) ?? new Set()).add('embeddings'));
    }
    for (const gap of gaps) {
      if (gap.subject === 'embeddings' && embeddingFault !== 'provider') {
        continue;
      }
      if (gap.scope === 'GLOBAL' && gap.provider && usedBy.has(gap.provider)) {
        uncovered.add(gap.provider);
      }
    }
    const providers: ReadinessProvider[] = [...usedBy.entries()]
      .map(([provider, users]) => ({
        present: !uncovered.has(provider),
        provider,
        required: [...users].some((u) => u === 'embeddings' || requiredKeys.has(u)),
        usedBy: [...users].sort(),
      }))
      .sort((a, b) => a.provider.localeCompare(b.provider));
    const credentialsOk = blocking.length === 0 && missingAgents.length === 0;
    const embeddingOk = embeddingGap === null;

    const gh = await resolveGitHubConfig();
    const githubOk = Boolean(gh.token) || Boolean(gh.appId && gh.appPrivateKey);

    const items: ReadinessItem[] = [
      {
        detail: egress.detail,
        ...(!egress.ok && classifyInfraError(egress.detail)
          ? { hint: classifyInfraError(egress.detail) as InfraErrorHint }
          : {}),
        href: '/admin/platform-settings#group-workspace',
        id: 'egress',
        informational: egress.reports.length === 0,
        label: 'Workspace egress enforcement',
        ok: egress.ok,
      },
      {
        detail: credentialsOk
          ? 'Every agent this deployment runs has a credential it can use.'
          : [
              ...(blocking.length > 0
                ? [
                    `No usable credential for ${blocking.map((g) => (g.provider ? `${g.subject} (${g.provider})` : g.subject)).join(', ')}. The worker does not start until these are fixed.`,
                  ]
                : []),
              ...(missingAgents.length > 0
                ? [`No platform-wide agent for ${missingAgents.join(', ')}.`]
                : []),
            ].join(' '),
        href: '/models?tab=credentials',
        id: 'credentials',
        label: 'Model provider credentials',
        ok: credentialsOk,
      },
      {
        detail: embeddingOk
          ? 'The embedding model has a credential.'
          : embeddingGap?.problem === 'no-embedding-config'
            ? 'No embedding model is chosen. Memory and lesson search cannot work without one.'
            : (embeddingGap?.detail ?? ''),
        href: '/models?tab=embeddings',
        id: 'embeddings',
        label: 'Embedding model',
        ok: embeddingOk,
      },
      {
        detail: githubOk
          ? 'GitHub access is configured.'
          : 'Add a personal access token or a GitHub App so runs can clone and open pull requests.',
        href: '/admin/integrations?tab=github',
        id: 'github',
        label: 'GitHub access',
        ok: githubOk,
      },
      {
        detail:
          connectionCount > 0
            ? `${connectionCount} ${connectionCount === 1 ? 'repository is' : 'repositories are'} connected.`
            : 'Connect at least one repository so work has somewhere to run.',
        href: '/connections',
        id: 'connections',
        label: 'Repository connection',
        ok: connectionCount > 0,
      },
    ];

    return {
      data: {
        egress,
        // Every gap, the ones that fail readiness flagged, so a page can show what is advisory.
        gaps: gaps.map((gap) => ({
          ...gap,
          blocking: isBlocking(gap) || gap.subject === 'embeddings',
        })),
        items,
        providers,
        ready: items.every((i) => i.ok),
      },
    };
  });
};
