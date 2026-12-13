/**
 * The event-automation engine (docs/automations.md): one occurrence of an event source on an
 * owner (a repository, or a team for a source whose automations target one) → the first
 * matching automation → one decision, recorded in the ledger (`AutomationFire`, by its owner
 * key) → at most one run.
 *
 * Everything decided here is decided from the signed webhook alone — no call to the host — and
 * a source's worker step decides again from the host's own record before anything is changed.
 * This side's job is to start at most one run per occurrence, and none when the limits say so:
 * the source's own exclusions, a subject already handled or produced by the platform, a scope
 * cooling down or still being worked on, the automation's daily cap, the organization's budget,
 * and the source's kill switch.
 */
import crypto from 'node:crypto';
import type { Prisma, PrismaClient } from '@auto-swe/shared';
import {
  type AutomationOutcome,
  buildAutomationPayload,
  decideUnderLock,
  type EventSource,
  isRepositoryOwnerKey,
  ownerKeyHost,
  repositoryOwnerKey,
} from '@auto-swe/shared/automation';
import { resolveSetting } from '@auto-swe/shared/config';
import type { AccessLog } from '@auto-swe/shared/lib/accessActor';
import { linkedGithubAccountIds } from '@auto-swe/shared/lib/githubAccountId';
import { type InputSchema, isInputSchema } from '@auto-swe/shared/lib/inputSchema';
import { isInstallationRetired } from '@auto-swe/shared/lib/repoAccessDecision';
import { resolveRepoAccessGateOrLastKnown } from '@auto-swe/shared/lib/repoAccessGate';
import { isRepoMember } from '@auto-swe/shared/lib/repoMembership';
import { resolveWorkflowDefaults } from '@auto-swe/shared/lib/systemConfig';
import { runUnscoped } from '@auto-swe/shared/lib/tenantGuard';
import {
  isWorkspaceProviderType,
  type WorkspaceProviderType,
} from '@auto-swe/shared/lib/workspaceProviders';
import type { RepoWorkRequest } from '@auto-swe/shared/types/workflow';
import type { FastifyInstance } from 'fastify';
import { getErrorName } from '../../plugins/auth.js';
import { authorizeLaunch } from '../launchAuthorization.js';
import { loadLaunchPreflight, preflightSkipReason } from '../launchPreflight.js';
import { isOrgOverBudget, isTeamOverBudget } from '../orgAccess.js';
import { webhookRepositoryWhere } from '../repositoryHost.js';
import { runProvenance } from '../runProvenance.js';
import { EXCLUDE_SYSTEM_TEMPLATES } from '../systemTemplate.js';
import { isValidTicketId } from '../ticketId.js';
import { launchTrackedWorkflow } from '../workflowLaunch.js';
import { findLaunchRepo } from './access.js';
import { declaredConnectionProblem } from './declaredConnections.js';

/** Attempts at starting the workflow before the decision is given up. */
const START_ATTEMPTS = 3;

/** One occurrence of a source on a repository, from a verified webhook. */
export interface Occurrence<Facts> {
  org: string;
  repoName: string;
  repoFullName: string;
  repoHtmlUrl?: string;
  facts: Facts;
}

export type AutomationResult =
  | { ignored: true; reason: string }
  | { duplicate: true }
  | {
      automationId: string;
      outcome: AutomationOutcome;
      reason?: string;
      temporalWorkflowId?: string;
      workRequestId?: string;
    };

/** A start that failed after the decision was recorded. The fire row is removed for a retry. */
export class AutomationStartError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AutomationStartError';
  }
}

/** The fields of an automation the engine reads. */
export interface AutomationRow {
  id: string;
  enabled: boolean;
  source: string;
  filters: Prisma.JsonValue;
  inputs: Prisma.JsonValue;
  cooldownMinutes: number;
  maxRunsPerDay: number;
  templateId: string | null;
}

/**
 * An automation's filters as its source reads them, or null when they do not parse — and then
 * the automation matches nothing: a row that cannot be read fails closed.
 */
export function parseFilters<F>(source: EventSource<F, unknown>, raw: unknown): F | null {
  const parsed = source.filters.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Whether `automation` reacts to the occurrence. */
export function automationMatches<F, X>(
  source: EventSource<F, X>,
  automation: Pick<AutomationRow, 'enabled' | 'source' | 'filters'>,
  facts: X
): boolean {
  if (!automation.enabled || automation.source !== source.key) {
    return false;
  }
  const filters = parseFilters(source as EventSource<F, unknown>, automation.filters);
  return filters !== null && source.mismatch(filters, facts) === null;
}

function hostOf(url: string | undefined): string | null {
  if (!url) {
    return null;
  }
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The advisory lock one owner's decisions are taken under. A repository's is
 * `automation-repo:<key>`, byte for byte as it always was: during a rolling deploy old and new
 * gateways decide side by side and must serialise on the same lock. Every other owner's is
 * `automation-owner:<key>`.
 */
export function ownerLockKey(ownerKey: string): string {
  return isRepositoryOwnerKey(ownerKey)
    ? `automation-repo:${ownerKey}`
    : `automation-owner:${ownerKey}`;
}

/** What the engine loads of a repository row. */
export const connectionInclude = {
  automations: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  // `host` and `installationId` are what launch preflight resolves the run's credential from.
  installation: { select: { host: true, installationId: true, isActive: true } },
  // Whether the team an automation acts for may START work through its share.
  shares: { select: { canLaunch: true, teamId: true } },
  team: {
    select: {
      id: true,
      monthlyBudgetUsdCents: true,
      organization: { select: { id: true, monthlyBudgetUsdCents: true } },
      orgId: true,
    },
  },
} satisfies Prisma.ConnectionInclude;

/**
 * Act on one occurrence: find the first matching automation on the repository (oldest
 * repository row first, oldest automation first), decide, and start its run. At most one run
 * per occurrence, however many automations or repository rows match it.
 */
export async function handleOccurrence<F, X>(
  fastify: FastifyInstance,
  source: EventSource<F, X>,
  occurrence: Occurrence<X>,
  verifiedHost: string | null,
  now: Date = new Date(),
  startRetryDelayMs = 1_000
): Promise<AutomationResult> {
  const prisma = fastify.prisma;
  const { facts } = occurrence;
  const { branchPrefix } = await resolveWorkflowDefaults();
  const ignored = source.ignore?.(facts, { branchPrefix });
  if (ignored) {
    return { ignored: true, reason: ignored };
  }

  const repositoryWhere = await webhookRepositoryWhere(
    prisma,
    occurrence.org,
    occurrence.repoName,
    occurrence.repoHtmlUrl,
    verifiedHost
  );
  const connections = await runUnscoped(
    'a webhook names a host repository, not a team',
    ['Connection'],
    () =>
      prisma.connection.findMany({
        include: connectionInclude,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        where: { ...repositoryWhere, isActive: true, type: 'git_repo' },
      })
  );

  let match: { connection: (typeof connections)[number]; automation: AutomationRow } | null = null;
  for (const connection of connections) {
    if (isInstallationRetired(connection)) {
      continue;
    }
    const automation = connection.automations.find((a) => automationMatches(source, a, facts));
    if (automation) {
      match = { automation, connection };
      break;
    }
  }
  if (!match) {
    return { ignored: true, reason: 'no matching automation' };
  }
  const host = verifiedHost ?? hostOf(occurrence.repoHtmlUrl) ?? 'github';
  return decideAndStart(fastify, source, {
    ...match,
    facts,
    now,
    ownerKey: repositoryOwnerKey(host, occurrence.repoFullName),
    // A redelivery takes a failed start again; any other earlier decision stands.
    retry: { kind: 'redelivery' },
    startRetryDelayMs,
    team: match.connection.team,
  });
}

/** A repository row as the engine reads it: its automations, installation and team. */
export type EngineConnection = Prisma.ConnectionGetPayload<{ include: typeof connectionInclude }>;

/**
 * The team a decision is made for: the repository's owning team, or a team automation's own.
 * Its organization is what the run spends against, and its settings switch the source off.
 */
export type EngineTeam = EngineConnection['team'];

/** What a team automation's decision reads of its team (the shape of `EngineTeam`). */
export const engineTeamSelect = {
  id: true,
  monthlyBudgetUsdCents: true,
  organization: { select: { id: true, monthlyBudgetUsdCents: true } },
  orgId: true,
} satisfies Prisma.TeamSelect;

/** Which earlier decision of the same occurrence a new one may replace. */
export type RetryScope =
  /** A redelivered webhook: only a `FAILED_TO_START` decision is taken again. */
  | { kind: 'redelivery' }
  /**
   * A manager's retry of one recorded decision that did not start a run. `by` is the person who
   * clicked retry: provenance names them as the initiator, not the original event's actor.
   */
  | { kind: 'manual'; fireId: string; by?: string };

/**
 * Decide one occurrence for one matched automation and start its run. Shared by the webhook
 * path and a manager's retry, so a retry passes every limit a delivery does.
 *
 * A repository automation passes its repository row (`connection`) and that row's team; a team
 * automation passes `connection: null` and its own team, and its run acts on no repository.
 */
export async function decideAndStart<F, X>(
  fastify: FastifyInstance,
  source: EventSource<F, X>,
  args: {
    connection: EngineConnection | null;
    /** The repository's owning team, or the team automation's own. */
    team: EngineTeam;
    automation: AutomationRow;
    facts: X;
    /** Who the decision belongs to in the ledger (`@auto-swe/shared/automation` owner keys). */
    ownerKey: string;
    now: Date;
    retry: RetryScope;
    startRetryDelayMs: number;
    /**
     * Why the repository a team automation's runs act on cannot be used (inactive, or no longer
     * the team's), recorded as `FAILED_TO_START`. Absent when there is none or it is usable.
     */
    targetUnavailable?: string;
    /**
     * A reason the occurrence is the platform's own doing, found by the caller from data the
     * engine does not read (a Jira transition the platform's sync made). Asked once the
     * occurrence is past the source's own early exits; a reason is recorded as
     * `SUPPRESSED_OWN_OUTPUT`, so a person sees it in the history.
     */
    ownOutput?: () => Promise<string | null>;
  }
): Promise<AutomationResult> {
  const prisma = fastify.prisma;
  const { connection, team, automation, facts, ownerKey, now, startRetryDelayMs } = args;
  const { branchPrefix } = await resolveWorkflowDefaults();
  // Asked again here, not only by the webhook path: a retry of a decision recorded before the
  // rule changed (a new branch prefix) must still never act on the platform's own work.
  const ignored = source.ignore?.(facts, { branchPrefix });
  if (ignored) {
    return { ignored: true, reason: ignored };
  }
  const orgId = team?.orgId ?? undefined;
  const enabled = await resolveSetting(source.killSwitch, {
    ...(orgId ? { orgId } : {}),
    teamId: team.id,
  });
  if (enabled !== true) {
    return { ignored: true, reason: `${source.label} automations are switched off` };
  }

  const keys = source.keys(facts);
  const fireBase = {
    automationId: automation.id,
    connectionId: connection?.id ?? null,
    dedupeKey: source.dedupeKey(ownerKey, facts),
    facts: facts as Prisma.InputJsonObject,
    ownerKey,
    scopeKey: keys.scope,
    source: source.key,
    subjectKey: keys.subject,
  };

  // Taking an earlier decision again: it keeps its row, marked retried, and gives up the
  // dedupe key so the new decision can be recorded under it. Exactly one taker wins.
  const released = await releaseDecision(prisma, fireBase.dedupeKey, args.retry, now);
  if (!released.ok) {
    return { duplicate: true };
  }
  // Whatever ends this without a decision under the key (an ignored occurrence, a database
  // error) gives the earlier decision back, so it can be taken again later.
  let result: AutomationResult;
  try {
    result = await decide();
  } catch (err) {
    await released
      .restore()
      .catch((restoreErr: unknown) =>
        fastify.log.error({ err: restoreErr }, 'could not restore a released automation decision')
      );
    throw err;
  }
  if ('ignored' in result) {
    await released.restore();
  }
  return result;

  async function decide(): Promise<AutomationResult> {
    // Decisions that need no lock: recorded once, by the dedupe key.
    const unmet = source.precondition?.(facts);
    if (unmet) {
      return recordDecision(prisma, fireBase, 'SUPPRESSED_PRECONDITION', unmet);
    }
    if (args.targetUnavailable) {
      return recordDecision(prisma, fireBase, 'FAILED_TO_START', args.targetUnavailable);
    }
    const own = await args.ownOutput?.();
    if (own) {
      return recordDecision(prisma, fireBase, 'SUPPRESSED_OWN_OUTPUT', own);
    }
    // A run certain to fail (the seeded placeholder, no usable GitHub credential for the
    // repository's host) is not started. Recorded once, under the occurrence's own key, as a
    // precondition: a redelivery answers duplicate rather than failing again, and once the
    // configuration is fixed a manager takes the decision again with Decide again. The run would
    // carry no launcher, so only the platform credential is judged; an uncertain lookup proceeds.
    if (connection) {
      const skip = preflightSkipReason(
        await loadLaunchPreflight(prisma, {
          audience: async () => 'member',
          launcherId: null,
          needsRepository: true,
          repository: connection,
        })
      );
      if (skip) {
        return recordDecision(prisma, fireBase, 'SUPPRESSED_PRECONDITION', skip.slice(0, 500));
      }
    }
    // A team automation acting on a repository another team owns (shared with it): the
    // repository's own team must allow the source too, and its organization must have budget.
    // Unlike the automation team's own switch above (off: ignored, nothing recorded, so a
    // redelivery after switching it on is decided afresh), this one is RECORDED as
    // SUPPRESSED_PRECONDITION: the owning team sees why. A redelivery then answers duplicate;
    // after that team switches it on, a manager takes the decision again with Decide again.
    const foreignTarget = connection && connection.team.id !== team.id ? connection.team : null;
    if (foreignTarget) {
      const allowed = await resolveSetting(source.killSwitch, {
        ...(foreignTarget.orgId ? { orgId: foreignTarget.orgId } : {}),
        teamId: foreignTarget.id,
      });
      if (allowed !== true) {
        return recordDecision(
          prisma,
          fireBase,
          'SUPPRESSED_PRECONDITION',
          `${source.label} automations are switched off for the repository’s team`
        );
      }
    }
    // A repository shared view-only to the automation's team can be read by it, not started on.
    if (
      foreignTarget &&
      connection?.shares.some((s) => s.teamId === team.id && s.canLaunch === false)
    ) {
      return recordDecision(
        prisma,
        fireBase,
        'SUPPRESSED_PRECONDITION',
        'the repository is shared with this team to view only'
      );
    }
    // A source that acts only for a platform member: the account on the host must be one.
    let requestedById: string | null = null;
    const actor = source.actor?.(facts) ?? null;
    if (actor) {
      // Only a repository's members act through a source with an actor; a team automation
      // has no repository to be a member of.
      const decided = connection
        ? await actorLaunchDecision(prisma, ownerKey, actor.id, connection.id, fastify.log)
        : ACTOR_NEEDS_REPOSITORY;
      if ('refused' in decided) {
        return recordDecision(
          prisma,
          fireBase,
          'SUPPRESSED_PRECONDITION',
          `${actor.login.slice(0, 100)} ${decided.refused}`.slice(0, 500)
        );
      }
      requestedById = decided.userId;
    }
    const org = team?.organization;
    if (org && (await isOrgOverBudget(prisma, org.id, org.monthlyBudgetUsdCents))) {
      return recordDecision(
        prisma,
        fireBase,
        'SUPPRESSED_BUDGET',
        'the organization is over its monthly budget'
      );
    }
    const targetOrg = foreignTarget?.organization;
    if (
      targetOrg &&
      targetOrg.id !== org?.id &&
      (await isOrgOverBudget(prisma, targetOrg.id, targetOrg.monthlyBudgetUsdCents))
    ) {
      return recordDecision(
        prisma,
        fireBase,
        'SUPPRESSED_BUDGET',
        'the repository’s organization is over its monthly budget'
      );
    }
    // The team whose spend the run joins: the OWNER of the repository it acts on (also when the
    // automation belongs to a team the repository is shared with), else the automation's own team.
    // The same team `resolveWorkflowRunAttribution` attributes the run to.
    const capTeam = connection ? connection.team : team;
    if (capTeam && (await isTeamOverBudget(prisma, capTeam.id, capTeam.monthlyBudgetUsdCents))) {
      return recordDecision(
        prisma,
        fireBase,
        'SUPPRESSED_BUDGET',
        'the team that owns the work is over its monthly budget'
      );
    }
    const template = await resolveAutomationTemplate(
      prisma,
      source,
      automation.templateId,
      team.id
    );
    if (!template) {
      fastify.log.warn(
        { automationId: automation.id },
        'automation has no active template to start; nothing started'
      );
      return recordDecision(
        prisma,
        fireBase,
        'FAILED_TO_START',
        'the automation template is not installed or not active'
      );
    }

    // Built and checked again at fire time: the template may have changed since the automation
    // was saved, and a payload the run would refuse must not spend one.
    const built = buildAutomationPayload(
      source,
      template.inputSchema,
      automation.inputs,
      connection?.id ?? null,
      facts
    );
    if (!built.ok) {
      return recordDecision(
        prisma,
        fireBase,
        'FAILED_TO_START',
        `the automation's options do not fit its template: ${built.errors.join('; ').slice(0, 300)}`
      );
    }
    // Re-checked here for the same reason the payload is: the template may have changed since
    // the automation was saved. `templateProblem` refuses a mapping onto a `connection`-typed
    // input, so a field the mapping was stored against and the template *later* retyped would
    // otherwise let the event's own sender choose which of the team's connections the run uses.
    const filters = parseFilters(source, automation.filters);
    const mapping = filters ? source.templateProblem?.(filters, template.inputSchema) : null;
    if (mapping) {
      return recordDecision(prisma, fireBase, 'FAILED_TO_START', mapping.slice(0, 300));
    }
    // And every connection the payload names, decided before the run exists: nothing downstream
    // can, because the pin is derived from this same payload. A fire has no user, so the rule is
    // the acting team's reach. The target repository's type is passed so that a field repeating it
    // is checked for its declared type, exactly as a launch checks it against the row it loaded.
    const unusable = await declaredConnectionProblem({
      inputSchema: template.inputSchema,
      payload: built.payload,
      primaryConnectionId: connection?.id ?? null,
      primaryConnectionType: connection?.type ?? null,
      prisma,
      teamId: team.id,
    });
    if (unusable) {
      return recordDecision(prisma, fireBase, 'FAILED_TO_START', unusable);
    }
    const run = source.run(facts);
    if (!isValidTicketId(run.ticketId)) {
      return { ignored: true, reason: 'the occurrence does not form a ticket id' };
    }
    const payload = built.payload;
    // Decided here, once: a source that can start several runs on a ticket names a branch of its
    // own, which the request, the run input and the active workflow all carry.
    const suffix = source.branchSuffix?.(facts);
    const workBranch = suffix ? `${branchPrefix}/${run.ticketId}${suffix}` : undefined;
    const workRequestId = crypto.randomUUID();
    const temporalWorkflowId = `${source.workflowId.prefix}-${automation.id.replace(/-/g, '').slice(0, 8)}-${source.workflowId.part(facts)}`;
    const request: RepoWorkRequest = {
      ...(workBranch ? { branchName: workBranch } : {}),
      budgetTier: 'STANDARD',
      connectionId: connection?.id ?? null,
      description: run.description,
      externalTicketId: run.ticketId,
      payload,
      repoId: connection?.id ?? null,
      requestPayload: JSON.stringify(payload),
      workRequestId,
      // A run with no repository takes the workspace its template declares, as any template
      // run without a connection does.
      workspaceProvider: connection ? 'git_repo' : workspaceProviderOf(template.workspaceProvider),
      // The user the source names (the same as `requestedById` below), or for a manual retry the
      // person who retried it, who is the one who acted; provenance only.
      ...runProvenance({
        actor:
          args.retry.kind === 'manual' && args.retry.by
            ? { sub: args.retry.by }
            : requestedById
              ? { sub: requestedById }
              : null,
        trigger: 'automation',
        triggerRefId: automation.id,
      }),
    };

    let decided: { outcome: AutomationOutcome; reason: string } | null = null;
    let startAttempted = false;
    let launch: Awaited<ReturnType<typeof launchTrackedWorkflow>>;
    try {
      launch = await launchTrackedWorkflow(
        prisma,
        {
          // A run with no repository is the team's: its knowledge source is the team.
          ...(connection ? {} : { knowledgeSourceTeam: { orgId: team.orgId, teamId: team.id } }),
          activeWorkflow: {
            assignedBranch: workBranch ?? `${branchPrefix}/${run.ticketId}`,
            budgetTier: 'STANDARD',
            currentStatus: 'IMPLEMENTING',
            repoId: connection?.id ?? null,
            temporalWorkflowId,
            workRequestId,
          },
          runInput: {
            // A run with no repository spends its team's org, the one gated above: stamped so
            // it is billed, counted in flight and capped mid-run against that org.
            billingOrgId: connection ? null : team.orgId,
            // And its team, the one whose cap `capTeam` held it to: a global template names no
            // team of its own, so without this the run's spend would count against none.
            billingTeamId: connection ? null : team.id,
            connectionId: connection?.id ?? null,
            description: run.description,
            externalTicketId: run.ticketId,
            id: workRequestId,
            payload: payload as object,
            // Who asked, for a source that acts for a person; attribution only. The run still
            // uses the platform credential: it carries no `launchedById`.
            requestedById,
            requestPayload: JSON.stringify(payload),
            templateId: template.id,
            templateVersion: template.activeVersion,
            ticketIsSynthetic: run.ticketIsSynthetic,
            ...(workBranch ? { workBranch } : {}),
          },
        },
        async () => {
          startAttempted = true;
          // A host does not redeliver a failed webhook by itself, so a transient Temporal error
          // is retried here. A retry that finds the execution already started means an earlier
          // attempt did start it (its reply was lost): that is success, not a duplicate.
          for (let attempt = 1; ; attempt++) {
            try {
              await fastify.temporal.startRunnableWorkflow(temporalWorkflowId, {
                request,
                templateId: template.id,
                templateVersion: template.activeVersion,
              });
              return;
            } catch (err) {
              if (attempt > 1 && getErrorName(err) === 'WorkflowExecutionAlreadyStartedError') {
                return;
              }
              if (
                attempt >= START_ATTEMPTS ||
                getErrorName(err) === 'WorkflowExecutionAlreadyStartedError'
              ) {
                throw err;
              }
              await new Promise((r) => setTimeout(r, startRetryDelayMs * attempt));
            }
          }
        },
        {
          audit: { source: 'automation' },
          guard: async (tx) => {
            decided = await decideUnderLock(tx, { automation, ownerKey }, source, keys, now, (id) =>
              fastify.temporal.isWorkflowGone(id)
            );
            await tx.automationFire.create({
              data: {
                ...fireBase,
                outcome: decided?.outcome ?? 'STARTED',
                reason: decided?.reason ?? null,
                ...(decided ? {} : { temporalWorkflowId, workRequestId }),
              },
            });
            return decided ? decided.outcome : null;
          },
          log: fastify.log,
        }
      );
    } catch (err) {
      if (!startAttempted) {
        // The decision itself failed (the database): nothing was committed.
        throw err;
      }
      // The decision was STARTED and committed, but the workflow did not start (the ledger
      // rows were rolled back). Record it as a failed start: it no longer counts against later
      // occurrences, it shows in the history, and a redelivery or a retry takes it again. The
      // caller answers non-2xx.
      await prisma.automationFire
        .updateMany({
          data: {
            outcome: 'FAILED_TO_START',
            reason: 'the workflow could not be started; redeliver the event or retry the decision',
            temporalWorkflowId: null,
            workRequestId: null,
          },
          where: { dedupeKey: fireBase.dedupeKey, outcome: 'STARTED' },
        })
        .catch((cleanupErr: unknown) =>
          fastify.log.error(
            { dedupeKey: fireBase.dedupeKey, err: cleanupErr },
            'could not record an unstarted automation fire as failed'
          )
        );
      throw new AutomationStartError('The automation run could not be started', { cause: err });
    }
    if (launch.ok) {
      return { automationId: automation.id, outcome: 'STARTED', temporalWorkflowId, workRequestId };
    }
    if (launch.reason === 'GUARD_REFUSED') {
      const outcome = decided as { outcome: AutomationOutcome; reason: string } | null;
      return {
        automationId: automation.id,
        outcome: outcome?.outcome ?? 'FAILED_TO_START',
        reason: outcome?.reason,
      };
    }
    // The dedupe key (or the workflow id) was taken: another delivery already decided this one.
    return { duplicate: true };
  }
}

/**
 * The checks that must see every earlier decision on the same owner, under a transaction lock
 * on the owner, so two deliveries cannot both pass them — however many automations or
 * repository rows they matched. Null: start the run.
 *
 * Every check reads only the occurrence's own source. Same subject, cooldown and in-flight are
 * judged across the owner's whole ledger (`ownerKey`), which outlives any automation and
 * connection row: two automations matching two workflows that fail on one push must not open two
 * fixes, and deleting and recreating an automation must not forget what was done. For a
 * repository, own output matches the subject alone (`producedKey`), so it survives a repository
 * rename; for any other owner it matches within the owner, so one team's output never
 * suppresses another's occurrence. The daily cap is the automation's own.
 */
export { decideUnderLock } from '@auto-swe/shared/automation';

/**
 * The platform user behind a host account, when they may start work on the repository: the
 * account (GitHub's numeric id, on the repository's host) is the one linked to an active user,
 * that user is a member of the repository (owning team or a team it is shared with), and the
 * same launch decision every other launch path takes allows them now — the access gate's
 * GitHub permission check, organization membership, the organization's cap. Otherwise why not.
 */
export async function actorLaunchDecision(
  prisma: PrismaClient,
  ownerKey: string,
  accountId: string,
  connectionId: string,
  log?: AccessLog
): Promise<{ userId: string } | { refused: string }> {
  const notLinked = {
    refused: 'is not an active platform user with this GitHub account',
  };
  if (!/^\d{1,20}$/.test(accountId)) {
    return notLinked;
  }
  // The account is matched on the repository's host, which only a repository key names.
  const host = ownerKeyHost(ownerKey);
  if (host === null) {
    return ACTOR_NEEDS_REPOSITORY;
  }
  // How a linked account is recorded: a bare id on github.com, `<host>:<id>` elsewhere.
  const linked = linkedGithubAccountIds(host, accountId);
  const user = await prisma.user.findFirst({
    select: { id: true, role: true },
    where: { githubLoginAccountId: { in: linked }, isActive: true },
  });
  if (!user) {
    return notLinked;
  }
  const repo = await runUnscoped(
    'the repository an occurrence names, for the person behind it',
    ['Connection'],
    () => findLaunchRepo(prisma, connectionId, user.id)
  );
  if (!repo || !isRepoMember(repo, user.id)) {
    return { refused: 'is not a member of the repository' };
  }
  const decision = await authorizeLaunch(
    prisma,
    { role: user.role, sub: user.id },
    {
      gate: (await resolveRepoAccessGateOrLastKnown()) ?? undefined,
      ...(log ? { log } : {}),
      repos: [repo],
      runIdentity: 'platform',
    }
  );
  if (!decision.ok) {
    return { refused: `may not start work here (${decision.refusal.body.error.message})` };
  }
  return { userId: user.id };
}

/** The workspace a template declares, when it is one this build knows. */
function workspaceProviderOf(declared: string | null): WorkspaceProviderType | null {
  return declared && isWorkspaceProviderType(declared) ? declared : null;
}

/** Why a person's action cannot start a run where there is no repository to be a member of. */
const ACTOR_NEEDS_REPOSITORY = {
  refused: 'cannot start work here: only a repository’s members act through this source',
} as const;

/**
 * Free the occurrence's dedupe key for a new decision, when the earlier one may be taken again.
 * True when the caller may decide: nothing recorded yet, or the earlier decision was released
 * by this call. False when another taker got there first (or, for a manual retry, the decision
 * is gone, started a run, or was already retried).
 */
async function releaseDecision(
  prisma: PrismaClient,
  dedupeKey: string,
  retry: RetryScope,
  now: Date
): Promise<{ ok: boolean; restore: () => Promise<void> }> {
  const nothing = async () => {};
  const where: Prisma.AutomationFireWhereInput =
    retry.kind === 'manual'
      ? { dedupeKey, id: retry.fireId, outcome: { not: 'STARTED' } }
      : { dedupeKey, outcome: 'FAILED_TO_START' };
  const earlier = await prisma.automationFire.findFirst({ select: { id: true }, where });
  if (!earlier) {
    // A redelivery of something never decided, or decided otherwise: the dedupe key decides.
    return { ok: retry.kind === 'redelivery', restore: nothing };
  }
  // Moved aside under its own id, so the key is unique again and the row stays in the history.
  const aside = `${dedupeKey}~${earlier.id}`;
  const { count } = await prisma.automationFire.updateMany({
    data: { dedupeKey: aside, retriedAt: now },
    where: { ...where, id: earlier.id },
  });
  if (count !== 1) {
    return { ok: false, restore: nothing };
  }
  return {
    ok: true,
    // Back under the key, unless a new decision holds it after all (the unique key decides).
    restore: async () => {
      try {
        await prisma.automationFire.updateMany({
          data: { dedupeKey, retriedAt: null },
          where: { dedupeKey: aside, id: earlier.id },
        });
      } catch (err) {
        if ((err as { code?: string }).code !== 'P2002') {
          throw err;
        }
      }
    },
  };
}

async function recordDecision(
  prisma: PrismaClient,
  fire: Omit<Prisma.AutomationFireUncheckedCreateInput, 'outcome' | 'reason'>,
  outcome: AutomationOutcome,
  reason: string
): Promise<AutomationResult> {
  try {
    await prisma.automationFire.create({ data: { ...fire, outcome, reason } });
  } catch (err) {
    if ((err as { code?: string }).code === 'P2002') {
      return { duplicate: true };
    }
    throw err;
  }
  return { automationId: fire.automationId as string, outcome, reason };
}

/**
 * The template an automation starts: its own, when it names one that is active, global or its
 * team's (the repository's owning team, or a team automation's own), not a system template, and that its source can start; otherwise the
 * source's default. Null when there is none to start.
 */
export async function resolveAutomationTemplate<F, X>(
  prisma: PrismaClient,
  source: Pick<EventSource<F, X>, 'defaultTemplate' | 'templateCompatible'>,
  templateId: string | null,
  teamId: string
): Promise<{
  id: string;
  activeVersion: number;
  /**
   * Narrowed, not `unknown`: the guard below returns null rather than a template whose schema
   * cannot be read, and every consumer of this (a payload build, a mapping check) needs the
   * schema type to ask anything of it.
   */
  inputSchema: InputSchema;
  workspaceProvider: string | null;
} | null> {
  const select = {
    activeVersion: true,
    id: true,
    inputSchema: true,
    workspaceProvider: true,
  } as const;
  if (!templateId && !source.defaultTemplate) {
    // A source with no default template: an automation must name its own.
    return null;
  }
  const row = templateId
    ? await prisma.workflowTemplate.findFirst({
        select,
        where: {
          AND: [
            { id: templateId, OR: [{ teamId: null }, { teamId }], status: 'ACTIVE' },
            EXCLUDE_SYSTEM_TEMPLATES,
          ],
        },
      })
    : await prisma.workflowTemplate.findFirst({
        orderBy: [{ updatedAt: 'desc' }],
        select,
        where: { name: source.defaultTemplate?.name, status: 'ACTIVE', teamId: null },
      });
  if (
    !row ||
    row.activeVersion === null ||
    !isInputSchema(row.inputSchema) ||
    !source.templateCompatible(row.inputSchema)
  ) {
    return null;
  }
  return {
    activeVersion: row.activeVersion,
    id: row.id,
    inputSchema: row.inputSchema,
    workspaceProvider: row.workspaceProvider,
  };
}
