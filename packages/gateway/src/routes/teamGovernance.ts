import type { Prisma } from '@auto-swe/shared';
import { AutonomyRulesSchema, KNOWN_RISK_CLASSES } from '@auto-swe/shared/lib/autonomyPolicy';
import { resolveAutonomyPolicyWith } from '@auto-swe/shared/lib/resolveAutonomyPolicy';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { sendError } from '../lib/httpErrors.js';
import { paginationQuery } from '../lib/pagination.js';
import { runMetricsTeamScope } from '../lib/runTeamScope.js';
import { buildWorkflowRunVisibilityFilter } from '../lib/runVisibility.js';
import { requireAuth, requireUser } from '../plugins/auth.js';
import { listSecurityEvents, SecurityEventListQuery } from './securityEvents.js';
import {
  AutonomyDecisionSchema,
  PaginationMetaSchema,
  projectAutonomyDecision,
} from './workflowProjections.js';

const TeamParams = z.object({ id: z.string().uuid() });

const ErrorResponseSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

const TeamPolicySchema = z.object({
  description: z.string().nullable(),
  id: z.string().uuid(),
  name: z.string(),
  rules: z.unknown(),
  template: z
    .object({
      id: z.string().uuid(),
      name: z.string(),
      /** False for a platform-wide template, which every team may run. */
      teamOwned: z.boolean(),
    })
    .nullable(),
  updatedAt: z.string(),
});

const EffectiveRuleSchema = z.object({
  action: z.enum(['auto', 'require_approval']),
  /** Distinct approvers a `require_approval` rule asks for; null for `auto`. */
  approverCount: z.number().int().nullable(),
  /** False when no policy names the class, so it requires approval by default. */
  named: z.boolean(),
  riskClass: z.string(),
});

const TeamAutonomyPolicyResponseSchema = z.object({
  data: z.object({
    /** What a run governed by this team is held to when its template has no override. */
    effective: z.object({
      name: z.string(),
      policyId: z.string().uuid().nullable(),
      rules: z.array(EffectiveRuleSchema),
      source: z.enum(['team', 'global', 'fallback', 'ambiguous']),
    }),
    globalPolicies: z.array(TeamPolicySchema),
    teamPolicies: z.array(TeamPolicySchema),
    /** Overrides on the team's own templates and on platform-wide templates. */
    templatePolicies: z.array(TeamPolicySchema),
  }),
});

const DecisionsQuery = paginationQuery({ defaultLimit: 50, maxLimit: 200 }).extend({
  riskClass: z.string().max(200).optional(),
  runId: z.string().uuid().optional(),
});

const DecisionListResponseSchema = z.object({
  data: z.array(AutonomyDecisionSchema),
  meta: PaginationMetaSchema,
});

const POLICY_SELECT = {
  description: true,
  id: true,
  name: true,
  rules: true,
  template: { select: { id: true, name: true, teamId: true } },
  updatedAt: true,
} as const satisfies Prisma.AutonomyPolicySelect;

type PolicyRow = Prisma.AutonomyPolicyGetPayload<{ select: typeof POLICY_SELECT }>;

function toPolicyDto(row: PolicyRow): z.infer<typeof TeamPolicySchema> {
  return {
    description: row.description,
    id: row.id,
    name: row.name,
    // As stored: the effective block is what reads them safely.
    rules: AutonomyRulesSchema.safeParse(row.rules).success ? row.rules : null,
    template: row.template
      ? { id: row.template.id, name: row.template.name, teamOwned: row.template.teamId !== null }
      : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * A team's governance, read-only: the autonomy policies that govern its runs, the decisions they
 * recorded, and the security events of its runs and of the runless work attributed to it. Changing
 * a policy stays on the platform routes (`platform.catalog.manage`); nothing here writes.
 *
 * A run belongs to a team here by its attribution (`runMetricsTeamScope`): one team per run, the
 * same team the run's spend counts against. The run list's broader scope, which adds repositories
 * shared to the team, is deliberately not used: another team's work on a shared repository is
 * governed by that team.
 */
export const teamGovernanceRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const readPolicy = requireAuth({
    capability: 'team.autonomy-policy.read',
    team: { param: 'id' },
  });
  const readEvents = requireAuth({
    capability: 'team.security-events.read',
    team: { param: 'id' },
  });

  // GET /api/v1/teams/:id/autonomy-policy
  app.get(
    '/:id/autonomy-policy',
    {
      onRequest: readPolicy,
      schema: {
        params: TeamParams,
        response: { 200: TeamAutonomyPolicyResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (request, reply) => {
      const teamId = request.params.id;
      const team = await fastify.prisma.team.findUnique({
        select: { id: true },
        where: { id: teamId },
      });
      if (!team) {
        return sendError(reply, 404, 'TEAM_NOT_FOUND', 'Team not found');
      }
      const [teamPolicies, globalPolicies, templatePolicies, effective] = await Promise.all([
        fastify.prisma.autonomyPolicy.findMany({
          orderBy: { name: 'asc' },
          select: POLICY_SELECT,
          where: { isDefault: true, teamId, templateId: null },
        }),
        fastify.prisma.autonomyPolicy.findMany({
          orderBy: { name: 'asc' },
          select: POLICY_SELECT,
          where: { isDefault: true, teamId: null, templateId: null },
        }),
        // A template override governs every run of that template. The team's runs use its own
        // templates and the platform-wide ones; another team's template is that team's to govern.
        fastify.prisma.autonomyPolicy.findMany({
          orderBy: { name: 'asc' },
          select: POLICY_SELECT,
          where: {
            isDefault: false,
            teamId: null,
            template: { OR: [{ teamId }, { teamId: null }] },
          },
        }),
        // The worker's own cascade, without the template level: what a run governed by this team
        // is held to when its template carries no override.
        resolveAutonomyPolicyWith(fastify.prisma, null, teamId),
      ]);

      const classes = [
        ...new Set([...KNOWN_RISK_CLASSES.map((c) => c.key), ...Object.keys(effective.rules)]),
      ];
      const rules = classes.map((riskClass) => {
        const rule = effective.rules[riskClass];
        // A class no rule names requires approval, exactly as `publishOutcome` reads it.
        const action = rule?.action ?? 'require_approval';
        return {
          action,
          approverCount: action === 'auto' ? null : (rule?.approverCount ?? 1),
          named: rule !== undefined,
          riskClass,
        };
      });

      return {
        data: {
          effective: {
            name: effective.name,
            policyId: effective.policyId,
            rules,
            // The template level is skipped above, so it cannot be the answer.
            source: effective.source === 'template' ? 'ambiguous' : effective.source,
          },
          globalPolicies: globalPolicies.map(toPolicyDto),
          teamPolicies: teamPolicies.map(toPolicyDto),
          templatePolicies: templatePolicies.map(toPolicyDto),
        },
      };
    }
  );

  // GET /api/v1/teams/:id/autonomy-decisions
  app.get(
    '/:id/autonomy-decisions',
    {
      onRequest: readPolicy,
      schema: {
        params: TeamParams,
        querystring: DecisionsQuery,
        response: { 200: DecisionListResponseSchema },
      },
    },
    async (request) => {
      const user = requireUser(request);
      const { limit, offset, riskClass, runId } = request.query;
      const where: Prisma.AutonomyDecisionWhereInput = {
        run: {
          AND: [
            runMetricsTeamScope(request.params.id),
            buildWorkflowRunVisibilityFilter(user, request.repoAccessGate),
          ],
        },
        ...(riskClass ? { riskClass: { contains: riskClass, mode: 'insensitive' } } : {}),
        ...(runId ? { runId } : {}),
      };
      const [rows, total] = await Promise.all([
        fastify.prisma.autonomyDecision.findMany({
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: offset,
          take: limit,
          where,
        }),
        fastify.prisma.autonomyDecision.count({ where }),
      ]);
      return { data: rows.map(projectAutonomyDecision), meta: { limit, offset, total } };
    }
  );

  // GET /api/v1/teams/:id/security-events
  app.get(
    '/:id/security-events',
    {
      onRequest: readEvents,
      schema: { params: TeamParams, querystring: SecurityEventListQuery },
    },
    async (request) => {
      const user = requireUser(request);
      const teamId = request.params.id;
      // The team's runs, as the caller may see them, and the runless work attributed to it. A
      // workflow that keeps no WorkflowRun reaches the team through its own row: an offline eval
      // through `evalRun.attributedTeamId`, any other runless work (the in-app assistant, workflow
      // authoring, dependency inference, …) through `AgentTrace.attributedTeamId`, stamped when
      // the row was written. Only a runless row can: a row with a run is the run's.
      const scope: Prisma.AgentTraceWhereInput = {
        OR: [
          {
            run: {
              AND: [
                runMetricsTeamScope(teamId),
                buildWorkflowRunVisibilityFilter(user, request.repoAccessGate),
              ],
            },
          },
          { evalRun: { attributedTeamId: teamId }, runId: null },
          { attributedTeamId: teamId, runId: null },
        ],
      };
      return listSecurityEvents(fastify.prisma, request.query, {
        reason:
          'a team’s security feed is narrowed to its runs through run.attributedTeamId, its eval runs through evalRun.attributedTeamId and its other runless rows through attributedTeamId',
        scope,
      });
    }
  );
};
