import crypto from 'node:crypto';
import type { Prisma } from '@auto-swe/shared';
import { resolveSettings } from '@auto-swe/shared/config';
import {
  ADVERSARY_AGENT_KEY,
  ADVERSARY_DEFAULT_ROUNDS,
  AGENT_REF_RE,
  AGENT_RUN_DELIVERIES,
  AGENT_RUN_MAX_PROMPT_CHARS,
  AGENT_RUN_TEMPLATE_NAME,
  AGENT_RUN_TEMPLATE_ORIGIN,
  type AgentRunAdversaryRequest,
  AgentRunAdversaryRequestSchema,
  type AgentRunPayload,
  AgentRunPayloadSchema,
  agentRunTicketId,
  isLaunchableAgentKey,
  isSelectableModel,
  ModelSpecSchema,
  MULTI_MODEL_ERROR_CODES,
} from '@auto-swe/shared/lib/agentRun';
import {
  closeAgentRunLedgerRows,
  loadAgentRunSlots,
  reconcileAgentRunSlots,
  wouldAdmitNewRun,
} from '@auto-swe/shared/lib/agentRunAdmission';
import { repositoryHostsAllowed } from '@auto-swe/shared/lib/connectionCredential';
import { isGitRepoConnection } from '@auto-swe/shared/lib/connectionGuards';
import { type EgressPolicy, egressPolicySchema } from '@auto-swe/shared/lib/egressPolicy';
import { BaseBranchSchema, isPlatformWorkBranch } from '@auto-swe/shared/lib/gitRef';
import { modelFamily, sameFamilyWarning } from '@auto-swe/shared/lib/modelFamily';
import { isAnthropicSpec } from '@auto-swe/shared/lib/modelSpec';
import { isOrchestrationRefusalCode } from '@auto-swe/shared/lib/orchestration';
import {
  decidePushPermission,
  PUSH_PERMISSION_REQUIRED,
} from '@auto-swe/shared/lib/repoAccessGate';
import { type CallbackRequest, CallbackRequestSchema } from '@auto-swe/shared/lib/runCallbacks';
import { resolveWorkflowDefaults } from '@auto-swe/shared/lib/systemConfig';
import { runUnscoped } from '@auto-swe/shared/lib/tenantGuard';
import { generateBranchName } from '@auto-swe/shared/lib/workflowId';
import {
  BUDGET_TIERS,
  type BudgetTier,
  type RepoWorkRequest,
} from '@auto-swe/shared/types/workflow';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteCaller } from '../plugins/auth.js';
import { planLaunchMcp } from './agentRunMcpPlan.js';
import { egressPolicyForRerun, refuseWideningEgressPolicy } from './egressPolicyLaunch.js';
import { sendError } from './httpErrors.js';
import { workflowIdFromIdempotencyKey } from './idempotency.js';
import { KnowledgeBaseOverridesSchema, validateKnowledgeBaseOverrides } from './knowledgeBases.js';
import {
  loadLaunchPreflight,
  preflightAudienceFor,
  refuseFailedPreflight,
} from './launchPreflight.js';
import { assertMcpWriteAllowed, sendRunCapRefusal } from './mcpWriteGuard.js';
import { familyCatalogFor } from './modelCatalogService.js';
import { authorizeTeamLaunch } from './orchestrationAccess.js';
import {
  callbackScopeForCaller,
  resolveLaunchCallback,
  sendCallbackRefusal,
} from './runCallbackLaunch.js';
import { validateRunConnection } from './runConnection.js';
import { latestRunIdForWorkRequest, runProvenance } from './runProvenance.js';
import {
  idempotencyCallerScope,
  sendServiceLaunchRefusal,
  servicePrincipalLaunchGuard,
} from './servicePrincipals.js';
import { type LaunchGuard, launchTrackedWorkflow } from './workflowLaunch.js';

/**
 * The agent-run launch pipeline, shared by `POST /api/v1/agent-runs`, its re-run route and the
 * orchestration child-launch route (`routes/orchestrations.ts`).
 *
 * A launch is a `WorkflowRun` of the hidden "Agent Run" system template. What this pipeline
 * checks is for good error messages; the WORKER re-checks every bound that matters (template
 * identity, payload, non-launchable agents, ceilings, concurrency), because the template is
 * reachable from other launch paths and nothing here can be assumed to have run.
 */

export const CreateAgentRunBody = z.object({
  /**
   * The adversary that reviews the worker's output: its model (on `models.selectableAllowlist`)
   * and how many reviews, which can only lower the default. Unset: the Agent version's pairing.
   */
  adversary: AgentRunAdversaryRequestSchema.optional(),
  /** Library agent: `<key>` (float) or `<key>@<version>` (pin the GLOBAL version). */
  agent: z.string().min(1).max(130).regex(AGENT_REF_RE),
  /** Branch to cut the checkout from and open a draft PR into. Unset: the default branch. */
  baseBranch: BaseBranchSchema.optional(),
  budgetTier: z.enum(BUDGET_TIERS).default('STANDARD'),
  /** Where to report the run's outcome (docs/run-callbacks.md). */
  callback: CallbackRequestSchema.optional(),
  /** `none` shows the diff, `branch` pushes a branch, `draft_pr` also opens a DRAFT pull request. */
  deliver: z.enum(AGENT_RUN_DELIVERIES).default('none'),
  /** Network egress for this run's containers; can only be stricter than the configured policy. */
  egressPolicy: egressPolicySchema.optional(),
  knowledgeBases: KnowledgeBaseOverridesSchema.optional(),
  /** Can only lower the platform ceiling. */
  maxSteps: z.number().int().min(1).max(500).optional(),
  maxWallClockSeconds: z.number().int().min(60).max(14_400).optional(),
  /** Worker model override, on `models.selectableAllowlist`. Unset: the Agent's own model. */
  model: ModelSpecSchema.optional(),
  prompt: z.string().min(1).max(AGENT_RUN_MAX_PROMPT_CHARS),
  repoId: z.string().uuid(),
});
export type CreateAgentRunBody = z.infer<typeof CreateAgentRunBody>;
const AgentRunReplayInput = CreateAgentRunBody.omit({ callback: true }).partial({ repoId: true });

/**
 * The agent rows an agent run may resolve: GLOBAL, and the repository's
 * ORGANIZATION. One definition for the launch check and the picker, so the
 * list never offers an agent the launch would then refuse to find.
 */
export function agentScopeBranches(orgId: string | null) {
  return [
    { channelId: null, scope: 'GLOBAL' as const, teamId: null, workflowTemplateId: null },
    { orgId, scope: 'ORGANIZATION' as const },
  ];
}

export function splitRef(ref: string): { key: string; version: number | undefined } {
  const at = ref.lastIndexOf('@');
  return at === -1
    ? { key: ref, version: undefined }
    : { key: ref.slice(0, at), version: Number(ref.slice(at + 1)) };
}

/**
 * The deterministic workflow id of an agent run launched with an `Idempotency-Key`. One definition
 * for the launch and for the orchestration spawn route's own replay lookup, so the lookup cannot
 * drift from the id the launch derives.
 */
export function agentRunWorkflowId(
  scopeId: string,
  caller: RouteCaller,
  idempotencyKey: string
): string {
  return workflowIdFromIdempotencyKey(
    'agent',
    `${scopeId.replace(/-/g, '').slice(0, 8)}-${idempotencyCallerScope(caller)}`,
    idempotencyKey
  );
}

function error(reply: FastifyReply, status: number, code: string, message: string) {
  return sendError(reply, status, code, message);
}

/** The columns of the target repository the launch and the push-permission lookup read. */
export interface LaunchRepoRow {
  githubApiUrl: string | null;
  githubUrl: string | null;
  id: string;
  installation: { host: string; installationId: string } | null;
  organizationName: string | null;
  repoName: string | null;
  scmProvider: string;
  team: { orgId: string };
  teamId: string;
  type: string;
}

/** A refusal a seam hook returns; sent as the launch's error, with orchestration codes as 409. */
export interface SeamRefusal {
  code: string;
  message: string;
  status?: number;
}

/**
 * What an orchestration adds to a launch of one of its children. Every hook is optional except
 * the ones that write the child's row; a direct agent run passes none of this.
 */
export interface OrchestrationChildSeam {
  orchestrationId: string;
  /** The orchestrator's workflow id, stored as the child ledger row's parent. */
  parentWorkflowId: string;
  /** Validated path scopes of a writer; empty for a reader. They also travel in the run payload. */
  pathScopes: string[];
  /**
   * A child of a repo-less orchestration: no repository, charged to this team. The launcher must
   * belong to the team (checked here, as a repository launch checks membership).
   */
  repoless?: { teamId: string };
  /** Runs once the target repository is authorized, before the agent is resolved. */
  checkRepo?: (repo: LaunchRepoRow) => Promise<SeamRefusal | null>;
  /**
   * Writes the child's row inside the ledger transaction (after the work request and ledger row).
   * Throws to abort the whole launch; the throw reaches the caller of the launcher.
   */
  inTransaction: (
    tx: Prisma.TransactionClient,
    ids: { temporalWorkflowId: string; workRequestId: string }
  ) => Promise<void>;
  /** An existing child already launched under this deterministic workflow id (a retried spawn). */
  existing: (temporalWorkflowId: string) => Promise<Record<string, unknown> | null>;
  /**
   * A transactional launch guard run with the ledger rows (the MCP concurrency cap, for an
   * orchestration launched through the MCP bridge). A refusal answers 409
   * `AGENT_RUN_CONCURRENCY_EXCEEDED`.
   */
  guard?: LaunchGuard;
  /** Removes the child row when the workflow never started, ahead of the ledger compensation. */
  onStartFailed: (workRequestId: string) => Promise<void>;
  /**
   * Runs once the workflow has started. A refusal means the orchestration ended while the start
   * was in flight: the hook has cancelled the just-started workflow and marked the child, and the
   * launch answers with the refusal instead of a success.
   */
  afterStart?: (launched: {
    temporalWorkflowId: string;
    workRequestId: string;
  }) => Promise<SeamRefusal | null>;
  /**
   * The success body, in place of the agent-run launch response. `clamped` is set when the
   * requested `maxSteps` was above the platform ceiling and was lowered to it.
   */
  respond: (launched: {
    clamped?: { maxSteps: number };
    temporalWorkflowId: string;
    workRequestId: string;
  }) => unknown;
}

export interface LaunchInput {
  knowledgeBases?: z.infer<typeof KnowledgeBaseOverridesSchema>;
  /** Launch-time adversary request. Ignored for an orchestration child, which takes the pairing. */
  adversary?: AgentRunAdversaryRequest;
  agent: string;
  baseBranch?: string;
  budgetTier: BudgetTier;
  /** A fresh launch only; a re-run reuses its request and reports nowhere. */
  callback?: CallbackRequest;
  deliver: AgentRunPayload['deliver'];
  egressPolicy?: EgressPolicy;
  /** A re-run: the stored `egressPolicy` is held to today's cascade value instead of refused. */
  egressPolicyIsRerun?: boolean;
  idempotencyKey: string | undefined;
  maxSteps?: number;
  maxWallClockSeconds?: number;
  /** Worker model override. Ignored for an orchestration child, which runs the Agent's model. */
  model?: string;
  /** Set only by the orchestration child-launch route. */
  orchestration?: OrchestrationChildSeam;
  prompt: string;
  /** Required unless `orchestration.repoless` names the team instead. */
  repoId?: string;
  /**
   * Who launches: a person, whom the run acts as (`launchedById`), or a service principal, whose
   * run uses the platform credential and is attributed to it (`requestedByServiceId`).
   */
  caller: RouteCaller;
  /** Re-runs keep their request identity while allocating a fresh delivery branch. */
  workRequestId?: string;
  /**
   * The orchestration whose child this run re-runs, noted on the run. The run is standalone and
   * belongs to no orchestration.
   */
  rerunOfOrchestrationId?: string;
  /**
   * A re-run of an orchestration's child gets its own work request (the child's belongs to the
   * orchestration); this names the request it repeats, for provenance only.
   */
  rerunOfWorkRequestId?: string;
}

/** The settings both the early refusal and the launch read for an agent run's team. */
const ADMISSION_SETTING_KEYS = [
  'workspace.agentRunMaxSteps',
  'workspace.agentRunMaxWallClockSeconds',
  'workspace.agentRunMaxConcurrentGlobal',
  'workspace.agentRunMaxConcurrentPerTeam',
] as const;

/**
 * Authorize a caller against a repository for an agent run: the launch decision every agent run
 * takes (membership in the owning or a shared team, GitHub permission under the access gate, the
 * organization's monthly cap, a service principal's allowlist), then that the connection is a git
 * repository on an approved host. Returns the repository row, or null after sending the refusal.
 */
export async function authorizeAgentRunRepo(
  fastify: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
  input: { caller: RouteCaller; repoId: string }
): Promise<LaunchRepoRow | null> {
  const { caller } = input;
  const user = caller.kind === 'user' ? caller.user : null;
  const service = caller.kind === 'service' ? caller.principal : undefined;
  const connection = await validateRunConnection(
    {
      connectionId: input.repoId,
      gate: request.repoAccessGate,
      log: request.log,
      prisma: fastify.prisma,
      providerMeta: null,
      ...(service ? { service } : {}),
      templateTeamId: null,
      user,
    },
    reply
  );
  if (!connection.ok) {
    return null;
  }

  const repo = await fastify.prisma.connection.findUnique({
    select: {
      githubApiUrl: true,
      githubUrl: true,
      id: true,
      installation: { select: { host: true, installationId: true } },
      organizationName: true,
      repoName: true,
      scmProvider: true,
      team: { select: { orgId: true } },
      teamId: true,
      type: true,
    },
    where: { id: input.repoId },
  });
  if (!repo) {
    error(reply, 404, 'CONNECTION_NOT_FOUND', 'Connection not found or inactive');
    return null;
  }
  if (!isGitRepoConnection(repo)) {
    error(reply, 400, 'NOT_A_GIT_REPO', 'Agent runs need a git repository');
    return null;
  }
  // Every credential is sent to these URLs; refuse early and clearly. The
  // worker's SCM layer checks again at the point of sending.
  const hosts = await repositoryHostsAllowed({
    githubApiUrl: repo.githubApiUrl,
    githubUrl: repo.githubUrl,
  });
  if (!hosts.ok) {
    error(
      reply,
      422,
      'REPO_HOST_NOT_ALLOWED',
      `This repository's host is not on the approved repository hosts (${hosts.url})`
    );
    return null;
  }
  // An agent run always clones its repository: one that is certain to fail (the seeded
  // placeholder, no usable GitHub credential) is refused here rather than in the worker.
  const preflight = await loadLaunchPreflight(fastify.prisma, {
    audience: preflightAudienceFor(request),
    launcherId: user?.sub ?? null,
    needsRepository: true,
    repository: repo,
  });
  if (refuseFailedPreflight(reply, preflight)) {
    return null;
  }
  return repo as LaunchRepoRow;
}

/** The Agent columns the launch reads to resolve a version, its loop, its model and its pairing. */
const AGENT_VERSION_SELECT = {
  adversaryKey: true,
  adversaryRounds: true,
  inheritsModelFrom: true,
  modelSpec: true,
  runtime: true,
  scope: true,
  version: true,
} as const;

export interface LaunchAgentRow {
  adversaryKey?: string | null;
  adversaryRounds?: number | null;
  inheritsModelFrom?: string | null;
  modelSpec?: string | null;
  runtime?: string | null;
  scope: string;
  version: number;
}

/**
 * The version an agent run of `key` executes, as the worker resolves it: the newest active
 * ORGANIZATION row, else the pinned GLOBAL version (`version`), else the newest GLOBAL one.
 */
export function pickLaunchVersion<T extends { scope: string; version: number }>(
  rows: T[],
  version: number | undefined
): T | null {
  const newest = (scope: string) =>
    rows.filter((r) => r.scope === scope).sort((a, b) => b.version - a.version)[0] ?? null;
  if (version !== undefined) {
    return rows.find((r) => r.scope === 'GLOBAL' && r.version === version) ?? null;
  }
  return newest('ORGANIZATION') ?? newest('GLOBAL');
}

/** How far the launch follows `inheritsModelFrom` before it stops looking (cycles stop sooner). */
const MAX_MODEL_CHAIN = 10;

/** The effective model choices of a launch, echoed in the response's `effective`. */
export interface LaunchModelPlan {
  adversary: {
    key: string;
    model?: string;
    rounds: number;
    /** Set when the adversary's model is of the same family as the worker's; advisory. */
    sameFamily?: true;
    warning?: string;
  } | null;
  model?: string;
}

/**
 * The model checks of an agent-run launch: the worker and adversary overrides against
 * `models.selectableAllowlist`, the adversary's key, the rounds (only lower), and whether the
 * run's loop can drive the worker's model. The worker re-checks all of it; this is the clear
 * early refusal. Returns the plan, or the refusal to send.
 */
async function planLaunchModels(
  fastify: FastifyInstance,
  input: {
    adversary: AgentRunAdversaryRequest | undefined;
    model: string | undefined;
    orgId: string | null;
    teamId: string;
    templateId: string;
    version: LaunchAgentRow;
  }
): Promise<{ ok: true; plan: LaunchModelPlan } | { ok: false; code: string; message: string }> {
  const { adversary, model, orgId, version } = input;
  const readRows = (key: string) =>
    runUnscoped(
      'an agent run resolves its agent at GLOBAL and ORGANIZATION scope only',
      ['Agent'],
      () =>
        fastify.prisma.agent.findMany({
          orderBy: { version: 'desc' },
          select: AGENT_VERSION_SELECT,
          where: { isActive: true, key, OR: agentScopeBranches(orgId) },
        })
    ) as Promise<LaunchAgentRow[]>;
  // Read with the repository's owning team, as `workspace.agentRunRuntime` is: the run's team.
  const settings = await resolveSettings(
    ['models.selectableAllowlist', 'workspace.agentRunRuntime'],
    {
      ...(orgId ? { orgId } : {}),
      teamId: input.teamId,
      workflowTemplateId: input.templateId,
    }
  );
  const allowlist: readonly string[] = settings['models.selectableAllowlist'] ?? [];
  for (const spec of [model, adversary?.model]) {
    if (spec !== undefined && !isSelectableModel(spec, allowlist)) {
      return {
        code: MULTI_MODEL_ERROR_CODES.MODEL_NOT_ALLOWED,
        message: `Model '${spec}' is not selectable for this repository; an admin can add it to models.selectableAllowlist`,
        ok: false,
      };
    }
  }

  let plannedAdversary: LaunchModelPlan['adversary'] = null;
  const key = version.adversaryKey ?? (adversary?.model ? ADVERSARY_AGENT_KEY : null);
  if (adversary && !key) {
    return {
      code: MULTI_MODEL_ERROR_CODES.ADVERSARY_NOT_LAUNCHABLE,
      message: 'This agent has no adversary; name an adversary model',
      ok: false,
    };
  }
  if (key) {
    const reachable =
      isLaunchableAgentKey(key) && AGENT_REF_RE.test(key) && (await readRows(key)).length > 0;
    if (!reachable) {
      return {
        code: MULTI_MODEL_ERROR_CODES.ADVERSARY_NOT_LAUNCHABLE,
        message: `Adversary '${key}' is not an active launchable agent at global or organization scope`,
        ok: false,
      };
    }
    const defaultRounds = version.adversaryRounds ?? ADVERSARY_DEFAULT_ROUNDS;
    if (adversary?.rounds !== undefined && adversary.rounds > defaultRounds) {
      return {
        code: MULTI_MODEL_ERROR_CODES.ROUNDS_EXCEED_DEFAULT,
        message: `adversary.rounds ${adversary.rounds} is above this agent's default of ${defaultRounds}; a launch can only lower it`,
        ok: false,
      };
    }
    plannedAdversary = {
      key,
      ...(adversary?.model ? { model: adversary.model } : {}),
      rounds: adversary?.rounds ?? defaultRounds,
    };
  }

  // The loop: the version's own runtime, inherited along `inheritsModelFrom` up to the row that
  // names a model (the worker's `walkModelChain`), else the agent-run runtime setting.
  const lineage: LaunchAgentRow[] = [version];
  const seen = new Set<string>();
  let row: LaunchAgentRow | null = version;
  while (row && !row.modelSpec && row.inheritsModelFrom && lineage.length < MAX_MODEL_CHAIN) {
    const parentKey: string = row.inheritsModelFrom;
    if (seen.has(parentKey)) {
      break;
    }
    seen.add(parentKey);
    row = pickLaunchVersion(await readRows(parentKey), undefined);
    if (row) {
      lineage.push(row);
    }
  }
  const loop =
    lineage.find((r) => r.runtime)?.runtime ?? settings['workspace.agentRunRuntime'] ?? 'mastra';
  const workerSpec = model ?? lineage[lineage.length - 1]?.modelSpec ?? null;
  if (loop === 'claude-code' && workerSpec && !isAnthropicSpec(workerSpec)) {
    return {
      code: MULTI_MODEL_ERROR_CODES.MODEL_RUNTIME_UNSUPPORTED,
      message: `This run's loop is claude-code, which needs an Anthropic model, but the worker model is '${workerSpec}'`,
      ok: false,
    };
  }
  if (plannedAdversary && workerSpec) {
    const adversarySpec =
      adversary?.model ??
      (await chainModelSpec(
        readRows,
        pickLaunchVersion(await readRows(plannedAdversary.key), undefined)
      ));
    const warning = await sameFamilyNote(fastify, workerSpec, adversarySpec);
    if (warning) {
      plannedAdversary = { ...plannedAdversary, sameFamily: true, warning };
    }
  }
  return { ok: true, plan: { adversary: plannedAdversary, ...(model ? { model } : {}) } };
}

/** The model a launchable agent runs: its own, else the one it inherits (the worker's chain walk). */
async function chainModelSpec(
  readRows: (key: string) => Promise<LaunchAgentRow[]>,
  start: LaunchAgentRow | null | undefined
): Promise<string | null> {
  const seen = new Set<string>();
  let row = start ?? null;
  for (let depth = 0; row && depth < MAX_MODEL_CHAIN; depth++) {
    if (row.modelSpec) {
      return row.modelSpec;
    }
    const parentKey: string | null = row.inheritsModelFrom ?? null;
    if (!parentKey || seen.has(parentKey)) {
      return null;
    }
    seen.add(parentKey);
    row = pickLaunchVersion(await readRows(parentKey), undefined);
  }
  return null;
}

/**
 * The advisory sentence when the worker and the adversary share a model family, else null. Never
 * throws: a launch is not refused over a pairing it can still run.
 */
async function sameFamilyNote(
  fastify: FastifyInstance,
  workerSpec: string,
  adversarySpec: string | null
): Promise<string | null> {
  if (!adversarySpec) {
    return null;
  }
  try {
    const catalog = await familyCatalogFor(fastify.prisma, [workerSpec, adversarySpec]);
    const family = modelFamily(workerSpec, catalog);
    return family && family === modelFamily(adversarySpec, catalog)
      ? sameFamilyWarning(family, workerSpec, adversarySpec)
      : null;
  } catch (err) {
    fastify.log.warn({ err }, 'could not compare the worker and adversary model families');
    return null;
  }
}

export function createAgentRunLauncher(fastify: FastifyInstance) {
  /**
   * The launch pipeline shared by a fresh launch and a re-run, so a re-run
   * re-validates everything (the agent may have been deactivated, a ceiling
   * lowered, the caller's access revoked) instead of replaying a stored decision.
   */
  return async function launch(request: FastifyRequest, reply: FastifyReply, input: LaunchInput) {
    const orch = input.orchestration;
    // An orchestration's refusals use its own vocabulary and status (409); everything else keeps
    // the agent-run launch's status.
    const refuse = (status: number, code: string, message: string) => {
      if (orch && isOrchestrationRefusalCode(code)) {
        return reply.status(409).send({ code, error: { code, message }, message });
      }
      return error(reply, status, code, message);
    };
    const mcpWrite = await assertMcpWriteAllowed(request, reply, {
      submit: { budgetTier: input.budgetTier, idempotencyKey: input.idempotencyKey },
      tool: 'start_agent_run',
    });
    if (mcpWrite.refused) {
      return mcpWrite.refused;
    }
    if (request.mcpBridge) {
      const settings = await resolveSettings(['mcp.agentRunAllowedDeliverModes']);
      if (!settings['mcp.agentRunAllowedDeliverModes'].includes(input.deliver)) {
        return error(
          reply,
          403,
          'MCP_DELIVER_MODE_NOT_ALLOWED',
          'This delivery mode is not allowed through MCP'
        );
      }
    }
    const { caller } = input;
    const user = caller.kind === 'user' ? caller.user : null;
    const service = caller.kind === 'service' ? caller.principal : undefined;
    const { key, version } = splitRef(input.agent);
    // An orchestration child takes its Agent's pairing and model: the seam never carries a
    // launch-time choice, whatever reaches this input.
    const requestedModel = orch ? undefined : input.model;
    const requestedAdversary = orch ? undefined : input.adversary;

    if (!isLaunchableAgentKey(key)) {
      return error(
        reply,
        400,
        'AGENT_NOT_LAUNCHABLE',
        `Agent '${key}' backs a platform mechanism and cannot be launched as an agent run`
      );
    }

    // Authorisation: repository access (owning OR shared team), GitHub
    // permission, the caller as the run's identity, the org's monthly cap. A
    // service principal instead needs the repository on its allowlist and
    // reachable by its team, and the org under its cap. A repo-less child of an
    // orchestration is held to the named team instead.
    let repo: LaunchRepoRow | null = null;
    let target: { orgId: string; teamId: string };
    if (orch?.repoless) {
      if (!user) {
        return refuse(403, 'REPO_REQUIRED', 'A service principal cannot run a repo-less child');
      }
      const team = await authorizeTeamLaunch(fastify.prisma, reply, {
        gate: request.repoAccessGate,
        log: request.log,
        teamId: orch.repoless.teamId,
        user,
      });
      if (!team) {
        return;
      }
      target = team;
    } else {
      if (!input.repoId) {
        return error(reply, 400, 'REPO_REQUIRED', 'A repository is required');
      }
      repo = await authorizeAgentRunRepo(fastify, request, reply, {
        caller,
        repoId: input.repoId,
      });
      if (!repo) {
        return;
      }
      target = { orgId: repo.team.orgId, teamId: repo.teamId };
      const refusal = orch?.checkRepo ? await orch.checkRepo(repo) : null;
      if (refusal) {
        return refuse(refusal.status ?? 403, refusal.code, refusal.message);
      }
      // A delivering run needs its launcher's push permission on GitHub (unless an admin waived
      // it). Every launch path reaches this: the REST route, a re-run, an orchestration child and
      // the Slack entry point. The worker asks again before the push.
      if (input.deliver !== 'none') {
        const push = await decidePushPermission(fastify.prisma, {
          // A service principal holds no GitHub identity: `agentRun.principalsMayDeliver` decides.
          actor: user
            ? { kind: 'user', userId: user.sub }
            : service
              ? { kind: 'principal' }
              : { kind: 'none' },
          repo,
          settingsCtx: { orgId: repo.team.orgId, teamId: repo.teamId },
        });
        if (!push.allowed) {
          request.log.info(
            { connectionId: repo.id, refusal: push.refusal },
            'agent run delivery refused: the launcher may not push'
          );
          return refuse(403, PUSH_PERMISSION_REQUIRED, push.message);
        }
      }
    }
    const orgId = target.orgId;

    // The agent must exist where this run can resolve it. A shared-team member
    // launches here, so the owning team's TEAM-scope agents do not apply:
    // GLOBAL and the repository's ORGANIZATION only (the worker resolves the same way).
    const agents = (await runUnscoped(
      'an agent run resolves its agent at GLOBAL and ORGANIZATION scope only',
      ['Agent'],
      () =>
        fastify.prisma.agent.findMany({
          orderBy: { version: 'desc' },
          select: AGENT_VERSION_SELECT,
          where: { isActive: true, key, OR: agentScopeBranches(orgId) },
        })
    )) as LaunchAgentRow[];
    const found =
      version === undefined
        ? agents.length > 0
        : // A pin applies to the GLOBAL lineage only.
          agents.some((a) => a.scope === 'GLOBAL' && a.version === version);
    if (!found) {
      return error(
        reply,
        404,
        'AGENT_NOT_FOUND',
        version === undefined
          ? `No active agent '${key}' at global or organization scope`
          : `No active global agent '${key}' at version ${version}`
      );
    }

    // The worker resolves ORGANIZATION before GLOBAL, and a version pin only
    // applies to GLOBAL, so with an active ORG override the run would execute
    // the org's latest version, not the one the caller named. Refuse rather
    // than run a different agent than the one asked for.
    if (version !== undefined && agents.some((a) => a.scope === 'ORGANIZATION')) {
      return error(
        reply,
        400,
        'AGENT_PIN_SHADOWED',
        `'${key}' has an active organization-scope override, which a version pin cannot select; ` +
          'launch it without @version to run the override'
      );
    }

    // Ceilings and the kill switch. A launch can only lower a ceiling.
    const settings = await resolveSettings([...ADMISSION_SETTING_KEYS], {
      orgId,
      teamId: target.teamId,
    });
    const ceilings = {
      maxSteps: settings['workspace.agentRunMaxSteps'],
      maxWallClockSeconds: settings['workspace.agentRunMaxWallClockSeconds'],
    };
    // An orchestrator that asks for more steps than the ceiling allows gets the ceiling, and the
    // response says so; a direct launch still refuses.
    let maxSteps = input.maxSteps;
    let clamped: { maxSteps: number } | undefined;
    if (orch && maxSteps !== undefined && maxSteps > ceilings.maxSteps) {
      clamped = { maxSteps: ceilings.maxSteps };
      maxSteps = ceilings.maxSteps;
    }
    if (maxSteps !== undefined && maxSteps > ceilings.maxSteps) {
      return error(
        reply,
        400,
        'CAP_EXCEEDS_CEILING',
        `maxSteps ${maxSteps} is above the platform ceiling of ${ceilings.maxSteps}`
      );
    }
    if (
      input.maxWallClockSeconds !== undefined &&
      input.maxWallClockSeconds > ceilings.maxWallClockSeconds
    ) {
      return error(
        reply,
        400,
        'CAP_EXCEEDS_CEILING',
        `maxWallClockSeconds ${input.maxWallClockSeconds} is above the platform ceiling of ${ceilings.maxWallClockSeconds}`
      );
    }

    const template = await fastify.prisma.workflowTemplate.findFirst({
      select: { activeVersion: true, id: true },
      where: {
        name: AGENT_RUN_TEMPLATE_NAME,
        origin: AGENT_RUN_TEMPLATE_ORIGIN,
        status: 'ACTIVE',
        teamId: null,
      },
    });
    if (!template?.activeVersion) {
      return error(
        reply,
        503,
        'AGENT_RUN_TEMPLATE_MISSING',
        'The Agent Run system template is not installed; run the database seed'
      );
    }

    // Worker and adversary models, against the version this run executes.
    const resolvedVersion = pickLaunchVersion(agents, version) as LaunchAgentRow;
    const models = await planLaunchModels(fastify, {
      adversary: requestedAdversary,
      model: requestedModel,
      orgId,
      teamId: target.teamId,
      templateId: template.id,
      version: resolvedVersion,
    });
    if (!models.ok) {
      return error(reply, 400, models.code, models.message);
    }

    const knowledgeBaseOverrides = repo
      ? await validateKnowledgeBaseOverrides(
          fastify.prisma,
          reply,
          { orgId, repoId: repo.id, teamId: target.teamId, templateId: template.id },
          input.knowledgeBases
        )
      : undefined;
    if (knowledgeBaseOverrides === false) {
      return;
    }
    const requestPayload = JSON.stringify(
      AgentRunReplayInput.parse({ ...input, adversary: requestedAdversary, model: requestedModel })
    );
    // The key's scope: the repository, or for a repo-less child the named team.
    const scope8 = (repo?.id ?? target.teamId).replace(/-/g, '').slice(0, 8);
    const temporalWorkflowId = input.idempotencyKey
      ? agentRunWorkflowId(repo?.id ?? target.teamId, caller, input.idempotencyKey)
      : `agent-${scope8}-${crypto.randomUUID().replace(/-/g, '')}`;
    const replay = async () => {
      if (orch) {
        // A retried spawn: the child the first attempt launched is the answer.
        const existing = await orch.existing(temporalWorkflowId);
        return existing ? { reply: reply.status(200).send(existing) } : null;
      }
      if (!request.mcpBridge) {
        return null;
      }
      const previous = await fastify.prisma.activeWorkflow.findUnique({
        select: {
          workRequest: { select: { requestedById: true, requestPayload: true } },
          workRequestId: true,
        },
        where: { temporalWorkflowId },
      });
      if (!previous?.workRequest || previous.workRequest.requestedById !== user?.sub) {
        return null;
      }
      let storedInput: unknown;
      try {
        storedInput = JSON.parse(previous.workRequest.requestPayload);
      } catch {
        storedInput = null;
      }
      const prior = AgentRunReplayInput.safeParse(storedInput);
      if (!prior.success || JSON.stringify(prior.data) !== requestPayload) {
        return {
          reply: error(
            reply,
            422,
            'IDEMPOTENCY_KEY_MISMATCH',
            'This Idempotency-Key was already used for a different request. Use a new key for different agent-run inputs.'
          ),
        };
      }
      return {
        reply: reply.send({ data: { deduplicated: true, workRequestId: previous.workRequestId } }),
      };
    };
    const previous = await replay();
    if (previous) {
      return previous.reply;
    }

    // A launch may narrow the network egress policy for its run, never widen it. The worker pins
    // the narrowed value; this is the early, readable refusal.
    const egressScope = { orgId, teamId: target.teamId, workflowTemplateId: template.id };
    let egressPolicy = input.egressPolicy;
    if (input.egressPolicyIsRerun) {
      // A re-run keeps the original's choice but never loosens a cascade tightened since: the
      // stricter of the two runs, rather than a refusal the launcher cannot act on.
      egressPolicy = await egressPolicyForRerun(input.egressPolicy, egressScope);
    } else if (await refuseWideningEgressPolicy(reply, input.egressPolicy, egressScope)) {
      return reply;
    }
    const networkPolicies = await resolveSettings(
      ['workspace.egressPolicy', 'workspace.setupEgressPolicy'],
      {
        orgId: orgId ?? undefined,
        teamId: target.teamId ?? undefined,
        workflowTemplateId: template.id,
      }
    );

    // Concurrency. Friendly early refusal; the worker admits by rank and is the authority.
    // A ledger row only holds a slot while its workflow is still running in
    // Temporal; one whose workflow is gone is closed here (bounded, and kept
    // counting when Temporal cannot be asked). Charged to the repository's owning team, or the
    // named team for a repo-less child.
    const liveSlots = await reconcileAgentRunSlots(
      await loadAgentRunSlots(fastify.prisma, template.id),
      {
        close: closeAgentRunLedgerRows(fastify.prisma),
        isRunning: async (workflowId) => !(await fastify.temporal.isWorkflowGone(workflowId)),
        onClosed: (workflowIds) =>
          fastify.log.warn(
            { workflowIds },
            'closed agent run ledger rows whose workflow is no longer running'
          ),
        onUnreachable: (workflowId, err) =>
          fastify.log.warn(
            { err, workflowId },
            'could not confirm an agent run is finished; it keeps its concurrency slot'
          ),
      }
    );
    const admission = wouldAdmitNewRun(liveSlots, target.teamId, {
      global: settings['workspace.agentRunMaxConcurrentGlobal'],
      perTeam: settings['workspace.agentRunMaxConcurrentPerTeam'],
    });
    if (!admission.admitted) {
      return admission.reason === 'disabled'
        ? error(reply, 403, 'AGENT_RUNS_DISABLED', 'Agent runs are disabled for this team')
        : orch
          ? refuse(
              429,
              'AGENT_RUN_CONCURRENCY_EXCEEDED',
              admission.reason === 'team_limit'
                ? "This team's agent runs are at their concurrency limit; try again when one finishes"
                : 'Agent runs are at the platform concurrency limit; try again when one finishes'
            )
          : error(
              reply,
              429,
              'AGENT_RUN_CONCURRENCY_EXCEEDED',
              admission.reason === 'team_limit'
                ? "This team's agent runs are at their concurrency limit; try again when one finishes"
                : 'Agent runs are at the platform concurrency limit; try again when one finishes'
            );
    }

    // Launch parameters travel in RunInput.payload; the worker re-parses them.
    const payload: AgentRunPayload = AgentRunPayloadSchema.parse({
      ...(requestedAdversary ? { adversary: requestedAdversary } : {}),
      agentRef: input.agent,
      ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
      deliver: input.deliver,
      ...(egressPolicy ? { egressPolicy } : {}),
      maxSteps,
      maxWallClockSeconds: input.maxWallClockSeconds,
      ...(requestedModel ? { model: requestedModel } : {}),
      ...(orch
        ? {
            orchestrationId: orch.orchestrationId,
            ...(orch.pathScopes.length > 0 ? { pathScopes: orch.pathScopes } : {}),
          }
        : {}),
      ...(input.rerunOfOrchestrationId
        ? { rerunOfOrchestrationId: input.rerunOfOrchestrationId }
        : {}),
    });
    const attemptId = crypto.randomUUID();
    const workRequestId = input.workRequestId ?? attemptId;
    const externalTicketId = agentRunTicketId(attemptId);
    // The key is scoped to the caller as well as the repo: two callers who pick the
    // same key on one repo must not collide, and a 409 must not reveal the other's run.
    const { branchPrefix } = await resolveWorkflowDefaults();
    if (input.baseBranch && isPlatformWorkBranch(input.baseBranch, branchPrefix)) {
      return error(
        reply,
        400,
        'INVALID_BASE_BRANCH',
        `baseBranch '${input.baseBranch}' is a platform work branch; a run may not be based on one`
      );
    }
    // The callback is checked before anything is written; it is stored sealed beside the
    // request, never in `requestPayload` (its query may carry the receiver's token).
    const callback = await resolveLaunchCallback(fastify.prisma, {
      callback: input.callback,
      ...callbackScopeForCaller(fastify.prisma, input.caller),
      workflowId: temporalWorkflowId,
    });
    if (!callback.ok) {
      return sendCallbackRefusal(reply, callback);
    }
    const repeated = input.workRequestId ?? input.rerunOfWorkRequestId;
    const repoWorkRequest: RepoWorkRequest = {
      budgetTier: input.budgetTier,
      ...(repo ? { connectionId: repo.id } : {}),
      description: input.prompt,
      ...(egressPolicy ? { egressPolicy } : {}),
      externalTicketId,
      // A person's run acts as, and uses the saved GitHub credential of, its
      // launcher. A service principal's uses the platform credential.
      ...(user ? { launchedById: user.sub } : {}),
      payload,
      ...(orch ? { parentWorkflowId: orch.parentWorkflowId } : {}),
      repoId: repo?.id ?? null,
      requestPayload,
      workRequestId,
      workspaceProvider: 'git_repo',
      ...(knowledgeBaseOverrides ? { knowledgeBaseOverrides } : {}),
      ...runProvenance({
        actor: user,
        // A re-run names the work request it repeats; the run it repeats is that request's latest.
        rerunOfRunId: repeated
          ? await latestRunIdForWorkRequest(fastify.prisma, repeated, fastify.log)
          : undefined,
        serviceId: service?.servicePrincipalId,
        trigger: service ? 'service-token' : 'agent-run',
        ...(orch ? { triggerRefId: orch.orchestrationId } : {}),
      }),
    };

    // Ledger rows first, workflow second, rolled back if the start fails. The
    // ActiveWorkflow row is mandatory: the worker derives the run's team and
    // org (settings, concurrency, budget) from it.
    const result = await launchTrackedWorkflow(
      fastify.prisma,
      {
        activeWorkflow: {
          assignedBranch:
            input.deliver === 'none' ? null : generateBranchName(externalTicketId, branchPrefix),
          budgetTier: input.budgetTier,
          currentStatus: 'IMPLEMENTING',
          ...(orch ? { parentWorkflowId: orch.parentWorkflowId } : {}),
          repoId: repo?.id ?? null,
          temporalWorkflowId,
          workRequestId,
        },
        ...(repo
          ? {
              knowledgeSourceRepo: {
                orgId: repo.team.orgId,
                repoId: repo.id,
                teamId: repo.teamId,
              },
            }
          : { knowledgeSourceTeam: { orgId: target.orgId, teamId: target.teamId } }),
        ...(input.workRequestId
          ? {}
          : {
              runInput: {
                // A repo-less child is charged to the named team, as a connection-less run is.
                ...(repo
                  ? { connectionId: repo.id }
                  : { billingOrgId: target.orgId, billingTeamId: target.teamId }),
                description: input.prompt,
                externalTicketId,
                id: workRequestId,
                payload: payload as object,
                requestedById: user?.sub ?? null,
                requestedByServiceId: service?.servicePrincipalId ?? null,
                requestPayload,
                templateId: template.id,
                templateVersion: template.activeVersion,
                // `agent-<id>` is generated here, not a tracker ticket.
                ticketIsSynthetic: true,
                ...(callback.create ? { callback: { create: callback.create } } : {}),
              },
            }),
      },
      async () => {
        try {
          await fastify.temporal.startRunnableWorkflow(temporalWorkflowId, {
            request: repoWorkRequest,
            templateId: template.id,
            templateVersion: template.activeVersion as number,
          });
        } catch (err) {
          // The child row points at the work request the compensation is about to delete.
          if (orch) {
            await orch.onStartFailed(workRequestId).catch((cleanupErr: unknown) => {
              fastify.log.error(
                { cleanupErr, workRequestId },
                'orchestration child cleanup failed'
              );
            });
          }
          throw err;
        }
      },
      {
        ...(service
          ? {
              guard: servicePrincipalLaunchGuard(service.servicePrincipalId, {
                ...(user ? { actorId: user.sub } : {}),
                connectionId: repo?.id ?? null,
              }),
            }
          : { guard: orch?.guard ?? mcpWrite.launchGuard }),
        audit: {
          actor: user ?? null,
          ...(egressPolicy ? { egressPolicy } : {}),
          source: orch ? 'orchestration-child' : service ? 'service-token' : 'agent-run',
        },
        ...(orch
          ? {
              inTransaction: (tx: Prisma.TransactionClient) =>
                orch.inTransaction(tx, { temporalWorkflowId, workRequestId }),
            }
          : {}),
        log: fastify.log,
        sourceAuthorization: user ? { actor: user } : {},
      }
    );
    if (!result.ok) {
      const raced = await replay();
      if (raced) {
        return raced.reply;
      }
      if (result.reason === 'GUARD_REFUSED') {
        if (orch?.guard) {
          return refuse(
            409,
            'AGENT_RUN_CONCURRENCY_EXCEEDED',
            'You already have the maximum number of runs in flight; wait for one to finish'
          );
        }
        if (request.mcpBridge) {
          return sendRunCapRefusal(reply);
        }
        return sendServiceLaunchRefusal(reply, result.refusal);
      }
      return error(reply, 409, 'RUN_CONFLICT', 'A run with this idempotency key already exists');
    }
    if (!input.workRequestId) {
      // A new request only: a re-run reuses a request that has its title already. Best-effort and
      // off the launch's path: a run never fails, or waits, over its title.
      void (async () => {
        try {
          await fastify.temporal.nameAgentRun({ workRequestId });
        } catch (err) {
          fastify.log.warn({ err, workRequestId }, 'could not start the run-title workflow');
        }
      })();
    }
    if (orch) {
      if (orch.afterStart) {
        const late = await orch.afterStart({ temporalWorkflowId, workRequestId });
        if (late) {
          return refuse(late.status ?? 409, late.code, late.message);
        }
      }
      return reply
        .status(201)
        .send(orch.respond({ ...(clamped ? { clamped } : {}), temporalWorkflowId, workRequestId }));
    }
    // The agent's MCP binding for this launcher, and the egress it implies (the worker decides).
    const configuredEgress = egressPolicy ?? networkPolicies['workspace.egressPolicy'];
    const mcpPlan = repo
      ? await planLaunchMcp(fastify, {
          agent: { key, scope: resolvedVersion.scope, version: resolvedVersion.version },
          caller,
          egressPolicy: configuredEgress,
          orgId,
          repo,
        })
      : { egressPolicy: configuredEgress };
    return reply.status(201).send({
      data: {
        // Where the outcome will be reported: origin and path, never the query.
        ...(callback.target ? { callback: { target: callback.target } } : {}),
        effective: {
          adversary: models.plan.adversary,
          deliver: payload.deliver,
          egressPolicy: mcpPlan.egressPolicy,
          ...(mcpPlan.mcp ? { mcp: mcpPlan.mcp } : {}),
          ...(mcpPlan.mcpEgress ? { mcpEgress: mcpPlan.mcpEgress } : {}),
          maxSteps: Math.min(payload.maxSteps ?? ceilings.maxSteps, ceilings.maxSteps),
          maxWallClockSeconds: Math.min(
            payload.maxWallClockSeconds ?? ceilings.maxWallClockSeconds,
            ceilings.maxWallClockSeconds
          ),
          ...(models.plan.model ? { model: models.plan.model } : {}),
          setupEgressPolicy: networkPolicies['workspace.setupEgressPolicy'],
        },
        temporalWorkflowId,
        workflowId: result.activeWorkflowId,
        workRequestId,
      },
    });
  };
}
