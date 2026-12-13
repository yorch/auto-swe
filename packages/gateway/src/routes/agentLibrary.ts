import type { PrismaClient } from '@auto-swe/shared';
import { ADVERSARY_MAX_ROUNDS, ADVERSARY_MIN_ROUNDS } from '@auto-swe/shared/lib/agentRun';
import { normalizeModelSpec } from '@auto-swe/shared/lib/modelSpec';
import { runUnscoped } from '@auto-swe/shared/lib/tenantGuard';
import { isPlatformAdmin, userActor } from '@auto-swe/shared/permissions';
import { IMPLEMENTER_RUNTIMES, REASONING_LEVELS } from '@auto-swe/shared/types/api';
import { AGENT_TOOL_KEYS } from '@auto-swe/shared/workflow';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { advisoryWarnings } from '../lib/advisoryWarnings.js';
import {
  AgentInactiveError,
  AgentLineageExistsError,
  type AgentRow,
  type AgentScope,
  type AgentScopeKey,
  AgentVersionConflictError,
  adversarySaveError,
  bulkUpdateAgentModels,
  createAgent,
  deactivateAgentLineage,
  defaultOverrideRuntime,
  inheritingHarnessWarnings,
  listAgents,
  mergedRuntimeAndModel,
  modelRequiredError,
  profileSaveError,
  runtimeSaveError,
  startingOverrideProfiles,
  updateAgent,
  validateAgentScopeRefs,
  validateCredentialRef,
  validateMcpConnectionRef,
  writesModel,
} from '../lib/agentLibraryService.js';
import { writeAuditLog } from '../lib/auditLog.js';
import { can } from '../lib/authz.js';
import { sendError } from '../lib/httpErrors.js';
import { ModelSpecSchema } from '../lib/modelSpecSchema.js';
import { skillAttachError } from '../lib/pluginSkillPolicy.js';
import { booleanQueryParam } from '../lib/queryParams.js';
import { requireAuth, requireUser } from '../plugins/auth.js';

const AGENT_SCOPES = ['GLOBAL', 'ORGANIZATION', 'TEAM', 'CHANNEL', 'WORKFLOW_TEMPLATE'] as const;

// REMAP source labels match case-insensitively; target model ids retain endpoint-specific spelling.
const MappingKeySchema = z
  .string()
  .min(1)
  .transform((value, ctx) => {
    if (value === '*') {
      return value;
    }
    try {
      return normalizeModelSpec(value).toLowerCase();
    } catch {
      ctx.addIssue({ code: 'custom', message: 'must be <provider>/<model-id> or *' });
      return z.NEVER;
    }
  });

const BulkModelRequestSchema = z
  .object({
    adaptRuntime: z.boolean().optional(),
    clearMismatchedCredentials: z.boolean().optional(),
    ids: z.array(z.string().uuid()).min(1).max(200),
    mapping: z.record(MappingKeySchema, ModelSpecSchema).optional(),
    mode: z.enum(['SET', 'REMAP']),
    modelSpec: ModelSpecSchema.optional(),
  })
  .refine(
    (body) =>
      body.mode === 'SET'
        ? body.modelSpec !== undefined && body.mapping === undefined
        : body.modelSpec === undefined &&
          body.mapping !== undefined &&
          Object.keys(body.mapping).length > 0,
    'SET requires modelSpec only; REMAP requires a non-empty mapping only'
  );

const ListQuery = z.object({
  all: booleanQueryParam(false),
  channelId: z.string().uuid().optional(),
  orgId: z.string().uuid().optional(),
  scope: z.enum(AGENT_SCOPES).optional(),
  teamId: z.string().uuid().optional(),
  workflowTemplateId: z.string().uuid().optional(),
});

const AgentBaseFields = {
  // The adversary paired with this version and its round count; ADMIN-only, see adversarySaveError.
  adversaryKey: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9_.-]+$/, 'invalid key')
    .nullable()
    .optional(),
  adversaryRounds: z
    .number()
    .int()
    .min(ADVERSARY_MIN_ROUNDS)
    .max(ADVERSARY_MAX_ROUNDS)
    .nullable()
    .optional(),
  // The pairing's opt-in grounding; ADMIN-only and each needs adversaryKey (adversarySaveError).
  adversaryRunTests: z.boolean().optional(),
  adversaryTools: z.boolean().optional(),
  // The agent the verifier pass runs; ADMIN-only, needs adversaryKey and adversaryVerify.
  adversaryVerifierKey: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9_.-]+$/, 'invalid key')
    .nullable()
    .optional(),
  adversaryVerify: z.boolean().optional(),
  credentialId: z.string().uuid().nullable().optional(),
  description: z.string().max(2_000).nullable().optional(),
  // The NAME of an approved harness profile; ADMIN-only, claude-code runtime only.
  harnessProfiles: z.array(z.string().min(1).max(64)).max(32).optional(),
  inheritsModelFrom: z.string().max(100).nullable().optional(),
  /**
   * Reactivates a deactivated lineage. `false` is not accepted: deactivating is the DELETE route,
   * which switches off the whole lineage rather than one version of it.
   */
  isActive: z.literal(true).optional(),
  mcpConnectionId: z.string().uuid().nullable().optional(),
  // An empty string clears the model, as null does.
  modelSpec: z
    .union([z.literal('').transform(() => null), ModelSpecSchema])
    .nullable()
    .optional(),
  name: z.string().min(1).max(200),
  reasoning: z.enum(REASONING_LEVELS).nullable().optional(),
  runtime: z.enum(IMPLEMENTER_RUNTIMES).nullable().optional(),
  // A skill listed twice would hit the (agent, skill) unique index, which the
  // write reports as a conflicting edit; refuse it here as the bad input it is.
  skillRefs: z
    .array(z.object({ skillId: z.string().uuid(), sortOrder: z.number().int().min(0) }))
    .refine((refs) => new Set(refs.map((r) => r.skillId)).size === refs.length, {
      message: 'a skill may be listed only once',
    })
    .nullable()
    .optional(),
  systemPrompt: z.string().max(50_000).nullable().optional(),
  toolKeys: z.array(z.enum(AGENT_TOOL_KEYS)).nullable().optional(),
};

/**
 * The runtime decides what runs inside the trust boundary and which credential
 * enters the workspace, so changing it takes a platform ADMIN, the same floor as
 * the `workspace.implementerRuntime` setting. A team admin's write that leaves
 * it out (or restates the current value) keeps whatever an ADMIN chose.
 */
async function runtimeChangeForbidden(
  request: FastifyRequest,
  requested: string | null | undefined,
  current: string | null
): Promise<boolean> {
  if (requested === undefined || requested === current) {
    return false;
  }
  return !(await can(request, 'platform.agents.runtime.set')).allowed;
}

/**
 * Pairing an adversary decides who critiques an agent's output, so it takes a platform ADMIN, the
 * same floor as the runtime. A team admin's write that leaves it out (or restates it) keeps it.
 */
async function adversaryChangeForbidden(
  request: FastifyRequest,
  requested: {
    adversaryKey?: string | null;
    adversaryRounds?: number | null;
    adversaryRunTests?: boolean;
    adversaryTools?: boolean;
    adversaryVerify?: boolean;
    adversaryVerifierKey?: string | null;
  },
  current: {
    adversaryKey: string | null;
    adversaryRounds: number | null;
    adversaryRunTests?: boolean;
    adversaryTools?: boolean;
    adversaryVerify?: boolean;
    adversaryVerifierKey?: string | null;
  } | null
): Promise<boolean> {
  const flagChanged = (flag: 'adversaryRunTests' | 'adversaryTools' | 'adversaryVerify') =>
    requested[flag] !== undefined && requested[flag] !== (current?.[flag] ?? false);
  const changes =
    (requested.adversaryKey !== undefined &&
      requested.adversaryKey !== (current?.adversaryKey ?? null)) ||
    (requested.adversaryRounds !== undefined &&
      requested.adversaryRounds !== (current?.adversaryRounds ?? null)) ||
    flagChanged('adversaryRunTests') ||
    flagChanged('adversaryTools') ||
    flagChanged('adversaryVerify') ||
    (requested.adversaryVerifierKey !== undefined &&
      requested.adversaryVerifierKey !== (current?.adversaryVerifierKey ?? null));
  return changes && !(await can(request, 'platform.agents.runtime.set')).allowed;
}

const ADVERSARY_ADMIN_ONLY = {
  error: {
    code: 'FORBIDDEN',
    message: "Only a platform admin can change an agent's adversary.",
  },
} as const;

/** Whether `requested` names a different ordered list than `current` (undefined = keep). */
function profilesChanged(requested: string[] | undefined, current: string[]): boolean {
  return (
    requested !== undefined &&
    (requested.length !== current.length || requested.some((name, i) => name !== current[i]))
  );
}

/** A stale edit, or one that lost a race to another: the editor must reload first. */
function agentChanged(err: AgentVersionConflictError) {
  return { error: { code: 'AGENT_CHANGED', message: err.message } };
}

/** A deactivated lineage: switching it on is a separate, deliberate act. */
function agentInactive(err: AgentInactiveError) {
  return { error: { code: 'AGENT_INACTIVE', message: err.message } };
}

/** The adversary check for an edit: the pairing the new version would carry, merged over `current`. */
function adversaryEditError(
  prisma: PrismaClient,
  current: AgentRow,
  body: {
    adversaryKey?: string | null;
    adversaryRounds?: number | null;
    adversaryRunTests?: boolean;
    adversaryTools?: boolean;
    adversaryVerify?: boolean;
    adversaryVerifierKey?: string | null;
  }
) {
  return adversarySaveError(
    prisma,
    {
      adversaryKey: body.adversaryKey === undefined ? current.adversaryKey : body.adversaryKey,
      adversaryRounds:
        body.adversaryRounds === undefined ? current.adversaryRounds : body.adversaryRounds,
      adversaryRunTests: body.adversaryRunTests ?? current.adversaryRunTests,
      adversaryTools: body.adversaryTools ?? current.adversaryTools,
      adversaryVerifierKey:
        body.adversaryVerifierKey === undefined
          ? current.adversaryVerifierKey
          : body.adversaryVerifierKey,
      adversaryVerify: body.adversaryVerify ?? current.adversaryVerify,
    },
    {
      channelId: current.channelId,
      key: current.key,
      orgId: current.orgId,
      scope: current.scope as AgentScope,
      teamId: current.teamId,
      workflowTemplateId: current.workflowTemplateId,
    },
    body.adversaryKey !== undefined && body.adversaryKey !== current.adversaryKey,
    body.adversaryVerifierKey !== undefined &&
      body.adversaryVerifierKey !== current.adversaryVerifierKey
  );
}

const RUNTIME_ADMIN_ONLY = {
  error: {
    code: 'FORBIDDEN',
    message: "Only a platform admin can change an agent's runtime.",
  },
} as const;

function runtimeModelMismatch(message: string) {
  return { error: { code: 'RUNTIME_MODEL_MISMATCH', message } };
}

/**
 * The credential-pin check for an edit. Only an edit that touches the pin or the
 * model is checked: a pin a version already carries is not re-litigated when
 * someone changes only its prompt, and the worker skips an unusable pin at run
 * time anyway.
 */
async function pinnedCredentialError(
  prisma: PrismaClient,
  current: {
    credentialId: string | null;
    orgId: string | null;
    scope: string;
    teamId: string | null;
  },
  body: { credentialId?: string | null; modelSpec?: string | null },
  modelSpec: string | null
): Promise<string | null> {
  if (body.credentialId === undefined && body.modelSpec === undefined) {
    return null;
  }
  const credentialId = body.credentialId === undefined ? current.credentialId : body.credentialId;
  return validateCredentialRef(prisma, credentialId, modelSpec, {
    orgId: current.orgId,
    scope: current.scope as AgentScope,
    teamId: current.teamId,
  });
}

const CreateAgentSchema = z
  .object({
    ...AgentBaseFields,
    channelId: z.string().uuid().optional(),
    key: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9_.-]+$/, 'key may contain letters, digits, dot, dash, underscore'),
    orgId: z.string().uuid().optional(),
    scope: z.enum(AGENT_SCOPES),
    teamId: z.string().uuid().optional(),
    workflowTemplateId: z.string().uuid().optional(),
  })
  .refine(
    (v) =>
      (v.scope === 'GLOBAL' && !v.teamId && !v.orgId && !v.channelId && !v.workflowTemplateId) ||
      (v.scope === 'ORGANIZATION' &&
        !!v.orgId &&
        !v.teamId &&
        !v.channelId &&
        !v.workflowTemplateId) ||
      (v.scope === 'TEAM' && !!v.teamId && !v.orgId && !v.channelId && !v.workflowTemplateId) ||
      (v.scope === 'CHANNEL' && !!v.channelId && !v.teamId && !v.orgId && !v.workflowTemplateId) ||
      (v.scope === 'WORKFLOW_TEMPLATE' &&
        !v.teamId &&
        !v.orgId &&
        !v.channelId &&
        !!v.workflowTemplateId),
    {
      message:
        'scope=TEAM requires teamId only; scope=ORGANIZATION requires orgId only; scope=CHANNEL requires channelId only; scope=WORKFLOW_TEMPLATE requires workflowTemplateId only; scope=GLOBAL forbids all',
    }
  );

const UpdateAgentSchema = z.object({ ...AgentBaseFields, name: AgentBaseFields.name.optional() });

const IdParams = z.object({ id: z.string().uuid() });

/** Admin-only Agent library: create/version/list/delete across all scopes. */
export const agentLibraryRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const adminOnly = requireAuth({ capability: 'platform.catalog.manage' });

  for (const dryRun of [true, false]) {
    app.post(
      dryRun ? '/agent-library/bulk-model/preview' : '/agent-library/bulk-model',
      { onRequest: adminOnly, schema: { body: BulkModelRequestSchema } },
      async (request) => {
        const actor = requireUser(request);
        const plan = await bulkUpdateAgentModels(fastify.prisma, request.body, actor.sub, {
          dryRun,
        });
        // Every write above has committed, so nothing here may cost the operator the report of
        // what happened — nor the audit trail of the changes that did land.
        const auditWarnings: string[] = [];
        if (!dryRun) {
          for (const change of plan.changes) {
            if (change.status !== 'OK' || change.newVersion === null) {
              continue;
            }
            try {
              // The old row remains immutable, so its runtime is safe to read after versioning.
              const current = await fastify.prisma.agent.findUnique({ where: { id: change.id } });
              await writeAuditLog(fastify, {
                action: 'UPDATE',
                actor,
                after: {
                  modelSpec: change.to,
                  // This operation never touches the reasoning level; the payload mirrors what a
                  // single edit records, so a reader of the audit log sees the same shape.
                  reasoning: current?.reasoning ?? null,
                  runtime: change.runtimeChange?.to ?? current?.runtime ?? null,
                  version: change.newVersion,
                },
                before: {
                  modelSpec: change.from,
                  reasoning: current?.reasoning ?? null,
                  runtime: change.runtimeChange?.from ?? current?.runtime ?? null,
                  version: change.version,
                },
                // Anchor to the version this change created, as a single edit does: the before-state
                // belongs to the row it replaced, but the after-state lives on the new one.
                entityId: change.newId ?? change.id,
                entityType: 'Agent',
              });
            } catch (err) {
              // Say so rather than fail the request: the change is live either way, and an
              // operator who is told nothing would believe every entry was written.
              auditWarnings.push(
                `${change.key}: ${err instanceof Error ? err.message : String(err)}`
              );
            }
          }
        }
        return { data: plan, ...(auditWarnings.length > 0 ? { auditWarnings } : {}) };
      }
    );
  }

  app.get(
    '/agent-library',
    {
      config: { mcpScope: 'admin' },
      onRequest: adminOnly,
      schema: { querystring: ListQuery },
    },
    async (request) => {
      // Every filter here is an optional query parameter, so the unfiltered
      // call — the admin library view with nothing selected — is the normal
      // case, not an oversight.
      const rows = await runUnscoped(
        "admin lists the Agent library across every team's scopes",
        ['Agent'],
        () =>
          listAgents(fastify.prisma, {
            channelId: request.query.channelId,
            latestOnly: !request.query.all,
            orgId: request.query.orgId,
            scope: request.query.scope,
            teamId: request.query.teamId,
            workflowTemplateId: request.query.workflowTemplateId,
          })
      );
      return { data: rows };
    }
  );

  app.get(
    '/agent-library/:id',
    { onRequest: adminOnly, schema: { params: IdParams } },
    async (request, reply) => {
      const agent = await fastify.prisma.agent.findUnique({
        include: { skillRefs: { include: { skill: { select: { id: true, name: true } } } } },
        where: { id: request.params.id },
      });
      if (!agent) {
        return sendError(reply, 404, 'NOT_FOUND', 'Agent not found');
      }
      // Include the full version history of this lineage.
      const versions = await fastify.prisma.agent.findMany({
        orderBy: { version: 'desc' },
        select: { createdAt: true, id: true, isActive: true, isVerified: true, version: true },
        where: {
          key: agent.key,
          orgId: agent.orgId,
          scope: agent.scope,
          teamId: agent.teamId,
          workflowTemplateId: agent.workflowTemplateId,
        },
      });
      return { data: { ...agent, versions } };
    }
  );

  app.post(
    '/agent-library',
    { onRequest: adminOnly, schema: { body: CreateAgentSchema } },
    async (request, reply) => {
      const actor = requireUser(request);
      const body = request.body;
      const refError = await validateAgentScopeRefs(fastify.prisma, {
        channelId: body.channelId,
        orgId: body.orgId,
        teamId: body.teamId,
        workflowTemplateId: body.workflowTemplateId,
      });
      if (refError) {
        return sendError(reply, 400, 'NOT_FOUND', refError);
      }
      const mcpError = await validateMcpConnectionRef(fastify.prisma, body.mcpConnectionId, {
        scope: body.scope,
        teamId: body.teamId,
      });
      if (mcpError) {
        return sendError(reply, 400, 'INVALID_MCP_CONNECTION', mcpError);
      }
      const credentialError = await validateCredentialRef(
        fastify.prisma,
        body.credentialId,
        body.modelSpec,
        { orgId: body.orgId, scope: body.scope, teamId: body.teamId }
      );
      if (credentialError) {
        return sendError(reply, 400, 'INVALID_CREDENTIAL', credentialError);
      }
      const named = {
        inheritsModelFrom: body.inheritsModelFrom ?? null,
        modelSpec: body.modelSpec ?? null,
      };
      const modelError = modelRequiredError(named, true);
      if (modelError) {
        return sendError(reply, 400, 'MODEL_REQUIRED', modelError);
      }
      const adversaryError = await adversarySaveError(
        fastify.prisma,
        {
          adversaryKey: body.adversaryKey ?? null,
          adversaryRounds: body.adversaryRounds ?? null,
          adversaryRunTests: body.adversaryRunTests,
          adversaryTools: body.adversaryTools,
          adversaryVerifierKey: body.adversaryVerifierKey ?? null,
          adversaryVerify: body.adversaryVerify,
        },
        {
          channelId: body.channelId,
          key: body.key,
          orgId: body.orgId,
          scope: body.scope,
          teamId: body.teamId,
          workflowTemplateId: body.workflowTemplateId,
        },
        body.adversaryKey !== undefined,
        body.adversaryVerifierKey !== undefined
      );
      if (adversaryError) {
        return sendError(reply, 400, adversaryError.code, adversaryError.message);
      }
      const runtime =
        body.runtime !== undefined
          ? body.runtime
          : await defaultOverrideRuntime(fastify.prisma, body, named);
      const runtimeError = await runtimeSaveError(fastify.prisma, { ...named, runtime });
      if (runtimeError) {
        return reply.status(400).send(runtimeModelMismatch(runtimeError));
      }
      const starting =
        body.harnessProfiles !== undefined
          ? null
          : await startingOverrideProfiles(fastify.prisma, body, runtime);
      const harnessProfiles = body.harnessProfiles ?? starting?.harnessProfiles ?? [];
      const profileError = await profileSaveError(
        fastify.prisma,
        { ...named, harnessProfiles, runtime },
        body.harnessProfiles !== undefined,
        { current: [], scope: body.scope, teamId: body.teamId }
      );
      if (profileError) {
        return sendError(reply, 400, profileError.code, profileError.message);
      }
      const skillError = await skillAttachError(fastify.prisma, body.skillRefs, {
        scope: body.scope,
        teamId: body.teamId,
      });
      if (skillError) {
        return sendError(reply, 400, skillError.code, skillError.message);
      }
      const key: AgentScopeKey = {
        channelId: body.channelId,
        key: body.key,
        orgId: body.orgId,
        scope: body.scope,
        teamId: body.teamId,
        workflowTemplateId: body.workflowTemplateId,
      };
      try {
        const { agent, catalogWarnings, credentialWarnings, pairingWarnings, scanWarnings } =
          await createAgent(fastify.prisma, key, { ...body, harnessProfiles, runtime }, actor.sub);
        await writeAuditLog(fastify, {
          action: 'CREATE',
          actor,
          after: { key: agent.key, name: agent.name, scope: agent.scope },
          entityId: agent.id,
          entityType: 'Agent',
        });
        return reply.status(201).send({
          data: agent,
          ...(scanWarnings.length > 0 ? { scanWarnings } : {}),
          ...(catalogWarnings.length > 0 ? { catalogWarnings } : {}),
          ...(credentialWarnings.length > 0 ? { credentialWarnings } : {}),
          ...(pairingWarnings.length > 0 ? { pairingWarnings } : {}),
          ...(starting ? { profileCarried: starting.carried } : {}),
          ...(starting?.notes.length ? { profileNotes: starting.notes } : {}),
        });
      } catch (err) {
        if (err instanceof AgentLineageExistsError) {
          return sendError(reply, 409, 'CONFLICT', err.message);
        }
        throw err;
      }
    }
  );

  app.put(
    '/agent-library/:id',
    { onRequest: adminOnly, schema: { body: UpdateAgentSchema, params: IdParams } },
    async (request, reply) => {
      const actor = requireUser(request);
      const current = await fastify.prisma.agent.findUnique({ where: { id: request.params.id } });
      if (!current) {
        return sendError(reply, 404, 'NOT_FOUND', 'Agent not found');
      }
      const mcpError = await validateMcpConnectionRef(
        fastify.prisma,
        request.body.mcpConnectionId,
        {
          scope: current.scope as AgentScope,
          teamId: current.teamId,
        }
      );
      if (mcpError) {
        return sendError(reply, 400, 'INVALID_MCP_CONNECTION', mcpError);
      }
      const merged = mergedRuntimeAndModel(current, request.body);
      const modelError = modelRequiredError(merged, writesModel(request.body));
      if (modelError) {
        return sendError(reply, 400, 'MODEL_REQUIRED', modelError);
      }
      const adversaryError = await adversaryEditError(fastify.prisma, current, request.body);
      if (adversaryError) {
        return sendError(reply, 400, adversaryError.code, adversaryError.message);
      }
      const runtimeError = await runtimeSaveError(fastify.prisma, merged);
      if (runtimeError) {
        return reply.status(400).send(runtimeModelMismatch(runtimeError));
      }
      const profileError = await profileSaveError(
        fastify.prisma,
        {
          ...merged,
          harnessProfiles: request.body.harnessProfiles ?? current.harnessProfiles,
        },
        profilesChanged(request.body.harnessProfiles, current.harnessProfiles),
        {
          current: current.harnessProfiles,
          scope: current.scope as AgentScope,
          teamId: current.teamId,
        }
      );
      if (profileError) {
        return sendError(reply, 400, profileError.code, profileError.message);
      }
      const skillError = await skillAttachError(fastify.prisma, request.body.skillRefs, {
        currentAgentId: current.id,
        scope: current.scope,
        teamId: current.teamId,
      });
      if (skillError) {
        return sendError(reply, 400, skillError.code, skillError.message);
      }
      const credentialError = await pinnedCredentialError(
        fastify.prisma,
        current,
        request.body,
        merged.modelSpec
      );
      if (credentialError) {
        return sendError(reply, 400, 'INVALID_CREDENTIAL', credentialError);
      }
      let saved: Awaited<ReturnType<typeof updateAgent>>;
      try {
        saved = await updateAgent(fastify.prisma, current, request.body, actor.sub);
      } catch (err) {
        if (err instanceof AgentVersionConflictError) {
          return reply.status(409).send(agentChanged(err));
        }
        if (err instanceof AgentInactiveError) {
          return reply.status(409).send(agentInactive(err));
        }
        throw err;
      }
      const {
        agent,
        catalogWarnings,
        credentialWarnings,
        pairingWarnings,
        scanWarnings,
        wasActive,
      } = saved;
      // A new model can strand harness agents that inherit it: say so, refuse nothing.
      const runtimeWarnings =
        request.body.modelSpec !== undefined
          ? await advisoryWarnings(
              'harness inheritance',
              () => inheritingHarnessWarnings(fastify.prisma, agent.key, agent.modelSpec),
              []
            )
          : [];
      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor,
        after: {
          adversaryKey: agent.adversaryKey ?? null,
          adversaryRounds: agent.adversaryRounds ?? null,
          adversaryRunTests: agent.adversaryRunTests,
          adversaryTools: agent.adversaryTools,
          adversaryVerifierKey: agent.adversaryVerifierKey ?? null,
          adversaryVerify: agent.adversaryVerify,
          harnessProfiles: agent.harnessProfiles,
          isActive: agent.isActive,
          modelSpec: agent.modelSpec,
          reasoning: agent.reasoning ?? null,
          runtime: agent.runtime,
          version: agent.version,
        },
        before: {
          adversaryKey: current.adversaryKey ?? null,
          adversaryRounds: current.adversaryRounds ?? null,
          adversaryRunTests: current.adversaryRunTests,
          adversaryTools: current.adversaryTools,
          adversaryVerifierKey: current.adversaryVerifierKey ?? null,
          adversaryVerify: current.adversaryVerify,
          harnessProfiles: current.harnessProfiles,
          isActive: wasActive,
          modelSpec: current.modelSpec,
          reasoning: current.reasoning ?? null,
          runtime: current.runtime,
          version: current.version,
        },
        entityId: agent.id,
        entityType: 'Agent',
      });
      return reply.send({
        data: agent,
        ...(scanWarnings.length > 0 ? { scanWarnings } : {}),
        ...(catalogWarnings.length > 0 ? { catalogWarnings } : {}),
        ...(credentialWarnings.length > 0 ? { credentialWarnings } : {}),
        ...(pairingWarnings.length > 0 ? { pairingWarnings } : {}),
        ...(runtimeWarnings.length > 0 ? { runtimeWarnings } : {}),
      });
    }
  );

  app.delete(
    '/agent-library/:id',
    {
      onRequest: adminOnly,
      schema: { params: IdParams, querystring: z.object({ force: booleanQueryParam(false) }) },
    },
    async (request, reply) => {
      const actor = requireUser(request);
      const current = await fastify.prisma.agent.findUnique({ where: { id: request.params.id } });
      if (!current) {
        return sendError(reply, 404, 'NOT_FOUND', 'Agent not found');
      }
      // A GLOBAL row is the last tier of the cascade: with no fallback past it, runs that need the
      // key fail and the worker refuses to start. That is allowed, but only on purpose.
      if (current.scope === 'GLOBAL' && current.isBuiltIn && !request.query.force) {
        return sendError(
          reply,
          409,
          'BUILTIN_AGENT_REQUIRES_FORCE',
          `'${current.key}' is a built-in agent with no fallback. Runs that need it will fail and the worker will refuse to start if it is required. Repeat the request with force=true to deactivate it anyway.`
        );
      }
      const count = await deactivateAgentLineage(fastify.prisma, {
        channelId: current.channelId,
        key: current.key,
        orgId: current.orgId,
        scope: current.scope as AgentScope,
        teamId: current.teamId,
        workflowTemplateId: current.workflowTemplateId,
      });
      await writeAuditLog(fastify, {
        action: 'DELETE',
        actor,
        after: { force: request.query.force === true, isBuiltIn: current.isBuiltIn },
        before: { key: current.key, scope: current.scope },
        entityId: current.id,
        entityType: 'Agent',
      });
      return reply.send({ data: { deactivated: count } });
    }
  );
};

/** Team-owner Agent library: TEAM-scope agents for a single team. */
export const teamAgentLibraryRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const teamAdmin = requireAuth({ capability: 'team.agents.manage', team: { param: 'id' } });
  const TeamParams = z.object({ id: z.string().uuid() });
  const TeamAgentParams = z.object({ agentId: z.string().uuid(), id: z.string().uuid() });
  const TeamCreate = z.object(AgentBaseFields).extend({
    key: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9_.-]+$/, 'invalid key'),
  });

  // Any team member may read the agent keys an override can name — key, display name and model
  // only, never a prompt, tool list or connection. The full library stays team-admin / ADMIN.
  const teamMember = requireAuth({ capability: 'team.agents.read', team: { param: 'id' } });

  app.get(
    '/:id/agent-library/options',
    { onRequest: teamMember, schema: { params: TeamParams } },
    async (request) => {
      const rows = await fastify.prisma.agent.findMany({
        orderBy: [{ key: 'asc' }, { version: 'desc' }],
        select: { harnessProfiles: true, key: true, modelSpec: true, name: true, scope: true },
        where: {
          isActive: true,
          OR: [{ scope: 'GLOBAL' }, { scope: 'TEAM', teamId: request.params.id }],
        },
      });
      // One entry per key; a team's own agent shadows the GLOBAL one it overrides.
      const byKey = new Map<string, (typeof rows)[number]>();
      for (const r of rows) {
        const seen = byKey.get(r.key);
        if (!seen || (seen.scope === 'GLOBAL' && r.scope === 'TEAM')) {
          byKey.set(r.key, r);
        }
      }
      return {
        // `harnessProfiles` is the plugin names the listed row binds (names only), so a team
        // admin's create form shows what a new override would carry over from the platform row.
        data: [...byKey.values()].map(({ harnessProfiles, key, modelSpec, name }) => ({
          harnessProfiles,
          key,
          modelSpec,
          name,
        })),
      };
    }
  );

  app.get(
    '/:id/agent-library',
    { onRequest: teamAdmin, schema: { params: TeamParams } },
    async (request) => {
      const rows = await listAgents(fastify.prisma, { scope: 'TEAM', teamId: request.params.id });
      return { data: rows };
    }
  );

  app.post(
    '/:id/agent-library',
    { onRequest: teamAdmin, schema: { body: TeamCreate, params: TeamParams } },
    async (request, reply) => {
      const actor = requireUser(request);
      const named = {
        inheritsModelFrom: request.body.inheritsModelFrom ?? null,
        modelSpec: request.body.modelSpec ?? null,
      };
      // A new TEAM override starts on the platform-wide row's runtime; only an
      // ADMIN may name another.
      const inherited = await defaultOverrideRuntime(
        fastify.prisma,
        { key: request.body.key, scope: 'TEAM' },
        named
      );
      if (await runtimeChangeForbidden(request, request.body.runtime, inherited)) {
        return reply.status(403).send(RUNTIME_ADMIN_ONLY);
      }
      if (await adversaryChangeForbidden(request, request.body, null)) {
        return reply.status(403).send(ADVERSARY_ADMIN_ONLY);
      }
      const adversaryError = await adversarySaveError(
        fastify.prisma,
        {
          adversaryKey: request.body.adversaryKey ?? null,
          adversaryRounds: request.body.adversaryRounds ?? null,
          adversaryRunTests: request.body.adversaryRunTests,
          adversaryTools: request.body.adversaryTools,
          adversaryVerifierKey: request.body.adversaryVerifierKey ?? null,
          adversaryVerify: request.body.adversaryVerify,
        },
        { key: request.body.key, scope: 'TEAM', teamId: request.params.id },
        request.body.adversaryKey !== undefined,
        request.body.adversaryVerifierKey !== undefined
      );
      if (adversaryError) {
        return sendError(reply, 400, adversaryError.code, adversaryError.message);
      }
      const modelError = modelRequiredError(named, true);
      if (modelError) {
        return sendError(reply, 400, 'MODEL_REQUIRED', modelError);
      }
      const runtime = request.body.runtime !== undefined ? request.body.runtime : inherited;
      const runtimeError = await runtimeSaveError(fastify.prisma, { ...named, runtime });
      if (runtimeError) {
        return reply.status(400).send(runtimeModelMismatch(runtimeError));
      }
      // A new override starts on the platform-wide row's profiles that this team has enabled; a
      // team admin may bind (only) plugins the team has enabled, and remove bindings freely.
      const starting =
        request.body.harnessProfiles !== undefined
          ? null
          : await startingOverrideProfiles(
              fastify.prisma,
              { key: request.body.key, scope: 'TEAM', teamId: request.params.id },
              runtime
            );
      const harnessProfiles = request.body.harnessProfiles ?? starting?.harnessProfiles ?? [];
      const profileError = await profileSaveError(
        fastify.prisma,
        { ...named, harnessProfiles, runtime },
        request.body.harnessProfiles !== undefined,
        { current: [], scope: 'TEAM', teamId: request.params.id }
      );
      if (profileError) {
        return sendError(reply, 400, profileError.code, profileError.message);
      }
      const skillError = await skillAttachError(fastify.prisma, request.body.skillRefs, {
        scope: 'TEAM',
        teamId: request.params.id,
      });
      if (skillError) {
        return sendError(reply, 400, skillError.code, skillError.message);
      }
      const mcpError = await validateMcpConnectionRef(
        fastify.prisma,
        request.body.mcpConnectionId,
        {
          scope: 'TEAM',
          teamId: request.params.id,
        }
      );
      if (mcpError) {
        return sendError(reply, 400, 'INVALID_MCP_CONNECTION', mcpError);
      }
      const credentialError = await validateCredentialRef(
        fastify.prisma,
        request.body.credentialId,
        request.body.modelSpec,
        { scope: 'TEAM', teamId: request.params.id }
      );
      if (credentialError) {
        return sendError(reply, 400, 'INVALID_CREDENTIAL', credentialError);
      }
      const key: AgentScopeKey = {
        key: request.body.key,
        scope: 'TEAM',
        teamId: request.params.id,
      };
      try {
        const { agent, catalogWarnings, credentialWarnings, pairingWarnings, scanWarnings } =
          await createAgent(
            fastify.prisma,
            key,
            { ...request.body, harnessProfiles, runtime },
            actor.sub
          );
        await writeAuditLog(fastify, {
          action: 'CREATE',
          actor,
          after: { key: agent.key, name: agent.name, scope: 'TEAM', teamId: request.params.id },
          entityId: agent.id,
          entityType: 'Agent',
        });
        return reply.status(201).send({
          data: agent,
          ...(scanWarnings.length > 0 ? { scanWarnings } : {}),
          ...(catalogWarnings.length > 0 ? { catalogWarnings } : {}),
          ...(credentialWarnings.length > 0 ? { credentialWarnings } : {}),
          ...(pairingWarnings.length > 0 ? { pairingWarnings } : {}),
          ...(starting ? { profileCarried: starting.carried } : {}),
          ...(starting?.notes.length ? { profileNotes: starting.notes } : {}),
        });
      } catch (err) {
        if (err instanceof AgentLineageExistsError) {
          return sendError(reply, 409, 'CONFLICT', err.message);
        }
        throw err;
      }
    }
  );

  app.put(
    '/:id/agent-library/:agentId',
    {
      onRequest: teamAdmin,
      schema: { body: z.object(AgentBaseFields).partial(), params: TeamAgentParams },
    },
    async (request, reply) => {
      const actor = requireUser(request);
      const current = await fastify.prisma.agent.findUnique({
        where: { id: request.params.agentId },
      });
      // Confine team owners to their own team's TEAM-scope agents.
      if (current?.scope !== 'TEAM' || current.teamId !== request.params.id) {
        return sendError(reply, 404, 'NOT_FOUND', 'Agent not found');
      }
      if (await adversaryChangeForbidden(request, request.body, current)) {
        return reply.status(403).send(ADVERSARY_ADMIN_ONLY);
      }
      if (await runtimeChangeForbidden(request, request.body.runtime, current.runtime)) {
        return reply.status(403).send(RUNTIME_ADMIN_ONLY);
      }
      const merged = mergedRuntimeAndModel(current, request.body);
      const modelError = modelRequiredError(merged, writesModel(request.body));
      if (modelError) {
        return sendError(reply, 400, 'MODEL_REQUIRED', modelError);
      }
      const adversaryError = await adversaryEditError(fastify.prisma, current, request.body);
      if (adversaryError) {
        return sendError(reply, 400, adversaryError.code, adversaryError.message);
      }
      const runtimeError = await runtimeSaveError(fastify.prisma, merged);
      if (runtimeError) {
        return reply.status(400).send(runtimeModelMismatch(runtimeError));
      }
      const profileError = await profileSaveError(
        fastify.prisma,
        {
          ...merged,
          harnessProfiles: request.body.harnessProfiles ?? current.harnessProfiles,
        },
        profilesChanged(request.body.harnessProfiles, current.harnessProfiles),
        {
          current: current.harnessProfiles,
          scope: current.scope as AgentScope,
          teamId: current.teamId,
        }
      );
      if (profileError) {
        return sendError(reply, 400, profileError.code, profileError.message);
      }
      const skillError = await skillAttachError(fastify.prisma, request.body.skillRefs, {
        currentAgentId: current.id,
        scope: current.scope,
        teamId: current.teamId,
      });
      if (skillError) {
        return sendError(reply, 400, skillError.code, skillError.message);
      }
      const credentialError = await pinnedCredentialError(
        fastify.prisma,
        current,
        request.body,
        merged.modelSpec
      );
      if (credentialError) {
        return sendError(reply, 400, 'INVALID_CREDENTIAL', credentialError);
      }
      const mcpError = await validateMcpConnectionRef(
        fastify.prisma,
        request.body.mcpConnectionId,
        {
          scope: 'TEAM',
          teamId: request.params.id,
        }
      );
      if (mcpError) {
        return sendError(reply, 400, 'INVALID_MCP_CONNECTION', mcpError);
      }
      let saved: Awaited<ReturnType<typeof updateAgent>>;
      try {
        saved = await updateAgent(fastify.prisma, current, request.body, actor.sub);
      } catch (err) {
        if (err instanceof AgentVersionConflictError) {
          return reply.status(409).send(agentChanged(err));
        }
        if (err instanceof AgentInactiveError) {
          return reply.status(409).send(agentInactive(err));
        }
        throw err;
      }
      const {
        agent,
        catalogWarnings,
        credentialWarnings,
        pairingWarnings,
        scanWarnings,
        wasActive,
      } = saved;
      // A new model can strand harness agents that inherit it: say so, refuse nothing.
      const runtimeWarnings =
        request.body.modelSpec !== undefined
          ? await advisoryWarnings(
              'harness inheritance',
              () =>
                inheritingHarnessWarnings(
                  fastify.prisma,
                  agent.key,
                  agent.modelSpec,
                  // A team admin is not told about other teams' agents.
                  isPlatformAdmin(userActor(actor)) ? undefined : request.params.id
                ),
              []
            )
          : [];
      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor,
        after: {
          adversaryKey: agent.adversaryKey ?? null,
          adversaryRounds: agent.adversaryRounds ?? null,
          adversaryRunTests: agent.adversaryRunTests,
          adversaryTools: agent.adversaryTools,
          adversaryVerifierKey: agent.adversaryVerifierKey ?? null,
          adversaryVerify: agent.adversaryVerify,
          harnessProfiles: agent.harnessProfiles,
          isActive: agent.isActive,
          modelSpec: agent.modelSpec,
          reasoning: agent.reasoning ?? null,
          runtime: agent.runtime,
          version: agent.version,
        },
        before: {
          adversaryKey: current.adversaryKey ?? null,
          adversaryRounds: current.adversaryRounds ?? null,
          adversaryRunTests: current.adversaryRunTests,
          adversaryTools: current.adversaryTools,
          adversaryVerifierKey: current.adversaryVerifierKey ?? null,
          adversaryVerify: current.adversaryVerify,
          harnessProfiles: current.harnessProfiles,
          isActive: wasActive,
          key: current.key,
          modelSpec: current.modelSpec,
          reasoning: current.reasoning ?? null,
          runtime: current.runtime,
          scope: 'TEAM',
          teamId: current.teamId,
          version: current.version,
        },
        entityId: agent.id,
        entityType: 'Agent',
      });
      return reply.send({
        data: agent,
        ...(scanWarnings.length > 0 ? { scanWarnings } : {}),
        ...(catalogWarnings.length > 0 ? { catalogWarnings } : {}),
        ...(credentialWarnings.length > 0 ? { credentialWarnings } : {}),
        ...(pairingWarnings.length > 0 ? { pairingWarnings } : {}),
        ...(runtimeWarnings.length > 0 ? { runtimeWarnings } : {}),
      });
    }
  );

  app.delete(
    '/:id/agent-library/:agentId',
    { onRequest: teamAdmin, schema: { params: TeamAgentParams } },
    async (request, reply) => {
      const actor = requireUser(request);
      const current = await fastify.prisma.agent.findUnique({
        where: { id: request.params.agentId },
      });
      if (current?.scope !== 'TEAM' || current.teamId !== request.params.id) {
        return sendError(reply, 404, 'NOT_FOUND', 'Agent not found');
      }
      const count = await deactivateAgentLineage(fastify.prisma, {
        key: current.key,
        scope: 'TEAM',
        teamId: current.teamId,
      });
      await writeAuditLog(fastify, {
        action: 'DELETE',
        actor,
        before: { key: current.key, scope: 'TEAM', teamId: current.teamId },
        entityId: current.id,
        entityType: 'Agent',
      });
      return reply.send({ data: { deactivated: count } });
    }
  );
};
