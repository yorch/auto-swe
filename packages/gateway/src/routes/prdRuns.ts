import crypto from 'node:crypto';
import { repoMembersSelect } from '@auto-swe/shared/lib/repoMembership';
import { runUnscoped } from '@auto-swe/shared/lib/tenantGuard';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { can } from '../lib/authz.js';
import { sendError } from '../lib/httpErrors.js';
import { IdempotencyHeaderSchema, workflowIdFromIdempotencyKey } from '../lib/idempotency.js';
import { allOfTeams, authorizeLaunch, sendLaunchRefusal } from '../lib/launchAuthorization.js';
import { runProvenance } from '../lib/runProvenance.js';
import { rejectUnknownFields } from '../lib/unknownFields.js';
import { launchTrackedWorkflow } from '../lib/workflowLaunch.js';
import { requireAuth, requireUser } from '../plugins/auth.js';

const CreatePrdRunSchema = z
  .object({
    /** Full content of the PRD document (copied from Confluence / Google Docs). */
    prdContent: z.string().min(1, 'prdContent is required'),
    /** Title of the PRD. */
    prdTitle: z.string().min(1, 'prdTitle is required'),
    /**
     * Jira project key, Linear team id, or GitHub "owner/repo" string used when
     * creating tracker items. Optional — omit if the tracker is not configured.
     */
    projectKey: z.string().optional(),
    /**
     * IDs of the git_repo Connections that the PRD spans. Used by
     * `submitPrdWorkRequests` to route stories to the correct repository.
     */
    repoIds: z.array(z.string().uuid()).min(1, 'at least one repoId is required'),
  })
  .strict();

const PRD_WORKFLOW_ID_PREFIX = 'prd-';

export const prdRunRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  /**
   * POST /api/v1/prd-runs
   *
   * Starts a PRD decomposition workflow: the agent analyses the PRD, a PM
   * reviews the analysis, the agent decomposes it into epics + stories, an
   * engineer approves the breakdown, and the system creates tracker tickets and
   * submits each story as an implementation work request.
   */
  app.post(
    '/',
    {
      onRequest: requireAuth({ handlerChecked: ['team.launch.multi-repo'] }),
      preValidation: rejectUnknownFields(CreatePrdRunSchema),
      schema: { body: CreatePrdRunSchema, headers: IdempotencyHeaderSchema },
    },
    async (request, reply) => {
      const { prdTitle, prdContent, repoIds, projectKey } = request.body;
      const user = requireUser(request);

      // Validate all repos exist, are active git_repo connections, and the user
      // has access (mirrors the epic-submission route).
      // Unscoped by design, same as the epic route: the memberships selected
      // here are the access decision, so filtering by team up front would turn
      // "you cannot see this repo" into "no such repo".
      const repos = await runUnscoped(
        'access is decided from the memberships selected here, not by the where clause',
        ['Connection'],
        () =>
          fastify.prisma.connection.findMany({
            select: {
              githubApiUrl: true,
              githubUrl: true,
              id: true,
              installation: { select: { host: true, installationId: true, isActive: true } },
              organizationName: true,
              repoName: true,
              scmProvider: true,
              shares: repoMembersSelect({ userId: true }, { userId: user.sub }).shares,
              team: {
                select: {
                  id: true,
                  memberships: {
                    select: { userId: true },
                    where: { userId: user.sub },
                  },
                  monthlyBudgetUsdCents: true,
                  name: true,
                  organization: { select: { id: true, monthlyBudgetUsdCents: true } },
                  orgId: true,
                },
              },
              teamId: true,
              type: true,
            },
            where: { id: { in: repoIds }, isActive: true, type: 'git_repo' },
          })
      );

      const foundIds = new Set(repos.map((r) => r.id));
      const missingIds = repoIds.filter((id) => !foundIds.has(id));
      if (missingIds.length > 0) {
        return sendError(
          reply,
          404,
          'REPOS_NOT_FOUND',
          `Repositories not found or inactive: ${missingIds.join(', ')}`
        );
      }

      // A PRD run decomposes into work requests that push and open pull
      // requests on each repository it names, and spends against each of their
      // orgs, so it takes the same launch decision as an epic, owning-team LEAD
      // requirement included. Every repository refusal is collected so the
      // response names all of them.
      // The `can()` below is the recorded check that satisfies the `handler-checked` backstop and
      // its answer is deliberately not used. The refusal is `authorizeLaunch` with
      // `requireOwningTeamLead: true`, which also names the repositories it refuses; a test pins
      // that flag, so dropping it fails the build instead of leaving this route unguarded.
      await can(request, 'team.launch.multi-repo', allOfTeams(repos.map((repo) => repo.team.id)));
      const authorization = await authorizeLaunch(fastify.prisma, user, {
        gate: request.repoAccessGate,
        log: request.log,
        refusalShape: 'multi',
        repos,
        // A PRD run writes to every repository it names: LEAD on each owning team is the authority.
        requireOwningTeamLead: true,
        // Every story run is launched as the caller (`launchedById`).
        runIdentity: 'caller',
      });
      if (!authorization.ok) {
        return sendLaunchRefusal(reply, authorization.refusal);
      }

      // Find the prd-decomposition workflow template.
      const template = await fastify.prisma.workflowTemplate.findFirst({
        orderBy: { activeVersion: 'desc' },
        select: { activeVersion: true, id: true },
        where: { name: 'prd-decomposition', status: 'ACTIVE' },
      });
      if (!template?.activeVersion) {
        return sendError(
          reply,
          503,
          'TEMPLATE_NOT_FOUND',
          'prd-decomposition workflow template not found. Run `yarn db:seed` to seed built-in templates.'
        );
      }

      const workRequestId = crypto.randomUUID();
      // The title slug is for humans reading the Temporal UI; the suffix is what
      // makes the id unique. It used to be a slice of a fresh UUID, which meant
      // the PRD_RUN_ALREADY_EXISTS branch below could never actually fire —
      // every submission minted a new id, so a double-clicked PRD started two
      // decompositions. With an Idempotency-Key the suffix is a function of the
      // key, so the unique index on ActiveWorkflow.temporalWorkflowId becomes a
      // real gate; without one, behaviour is unchanged.
      const titleSlug = prdTitle
        .slice(0, 40)
        .replace(/[^a-z0-9-]/gi, '-')
        .toLowerCase();
      const idempotencyKey = request.headers['idempotency-key'];
      //
      // Scoped by the title slug rather than a constant, so reusing a key across
      // two genuinely different PRDs starts two runs instead of silently merging
      // them; a real retry carries the same title and collapses as intended.
      const prdWorkflowId = idempotencyKey
        ? workflowIdFromIdempotencyKey('prd', titleSlug, idempotencyKey)
        : `${PRD_WORKFLOW_ID_PREFIX}${titleSlug}-${workRequestId.slice(0, 8)}`;
      const requestPayload = JSON.stringify({
        prdContent,
        prdTitle,
        ...(projectKey ? { projectKey } : {}),
        repoIds,
      });

      // Use the first repo as the RepoWorkRequest.repoId placeholder (the PRD
      // activities look up the full repoIds from RunInput.requestPayload).
      // Safety: repoIds is validated min(1) by the Zod schema above.
      const primaryRepoId = repoIds[0] as string;

      const workflowInput = {
        request: {
          description: prdTitle,
          externalTicketId: `PRD-${workRequestId.slice(0, 8).toUpperCase()}`,
          launchedById: user.sub,
          repoId: primaryRepoId,
          requestPayload,
          workRequestId,
          ...runProvenance({ actor: user, trigger: 'prd-run' }),
        },
        templateId: template.id,
        templateVersion: template.activeVersion,
      };

      // Ledger row first, workflow second, rolled back if the start fails — see
      // `launchTrackedWorkflow`. A PRD run keeps no `ActiveWorkflow` ledger (its
      // spend is summed from `AgentTrace` at finalize, and the per-repo children
      // it submits carry their own rows), so there is no unique index to dedup
      // on — the DUPLICATE branch below fires on Temporal's own already-started
      // error, which a deterministic id above makes reachable.
      const launch = await launchTrackedWorkflow(
        fastify.prisma,
        {
          knowledgeSourceRepos: repos.map((repo) => ({
            orgId: repo.team.orgId,
            repoId: repo.id,
            teamId: repo.teamId,
          })),
          runInput: {
            // The primary repository is the run's relational target: run
            // visibility reaches a run through its work request's connection,
            // and with none a PRD run was visible to its requester and ADMINs
            // only — not to the team whose repository it decomposes against.
            // The full repo set still travels in `requestPayload`.
            connectionId: primaryRepoId,
            description: prdTitle,
            externalTicketId: workflowInput.request.externalTicketId,
            id: workRequestId,
            isCrossRepo: true,
            requestedById: user.sub,
            requestPayload,
            templateId: template.id,
            templateVersion: template.activeVersion,
            // `PRD-<id>` is generated here, not a tracker ticket.
            ticketIsSynthetic: true,
          },
          temporalWorkflowId: prdWorkflowId,
        },
        () => fastify.temporal.startRunnableWorkflow(prdWorkflowId, workflowInput),
        {
          audit: { actor: user, source: 'prd-run' },
          log: fastify.log,
          sourceAuthorization: { actor: user },
        }
      );
      if (!launch.ok) {
        return sendError(
          reply,
          409,
          'PRD_RUN_ALREADY_EXISTS',
          `A PRD run workflow is already running for this ID: ${prdWorkflowId}`
        );
      }

      return reply.status(201).send({
        data: {
          prdWorkflowId,
          workRequestId,
        },
      });
    }
  );
};
