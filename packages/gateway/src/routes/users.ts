import crypto from 'node:crypto';
import { resolveWorkflowDefaults } from '@auto-swe/shared/lib/systemConfig';
import { isPlatformAdminRole, notSelf, PLATFORM_ROLES } from '@auto-swe/shared/permissions';
import bcrypt from 'bcrypt';
import { hashPassword } from 'better-auth/crypto';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { auditContextOf } from '../lib/auditContext.js';
import { writeAuditLog } from '../lib/auditLog.js';
import { enrollDefaultTeam } from '../lib/defaultTeamMembership.js';
import { getDefaultClientOrigin } from '../lib/env.js';
import { sendError } from '../lib/httpErrors.js';
import { lockUser } from '../lib/lockOrder.js';
import { revokeMcpGrants } from '../lib/mcpGrants.js';
import { isUniqueConstraintError } from '../lib/prismaErrors.js';
import { closeOpenJoinRequests, joinRequestLockKey } from '../lib/teamJoinRequests.js';
import { invalidateUserAuthCache, requireAuth, requireUser } from '../plugins/auth.js';

// better-auth looks accounts up by lower-cased email, so every stored address is too.
const NormalisedEmail = z.string().trim().toLowerCase().email();

const CreateUserSchema = z.object({
  email: NormalisedEmail,
  // 128 is better-auth's default maximum password length.
  password: z.string().min(8).max(128).optional(), // Auto-generated if not provided
  role: z.enum(PLATFORM_ROLES).default('USER'),
  // Non-empty so the truthiness guards on slackId can't be bypassed with "".
  slackId: z.string().min(1).optional(),
});

const UserParamsSchema = z.object({ id: z.string().uuid() });

const UserLookupQuery = z.object({ email: z.string().trim().email() });

const UpdateUserSchema = z.object({
  email: NormalisedEmail.optional(),
  isActive: z.boolean().optional(),
  role: z.enum(PLATFORM_ROLES).optional(),
  // Non-empty when present; null explicitly unlinks. "" can't slip past the
  // truthiness guard on the uniqueness pre-check.
  slackId: z.string().min(1).nullable().optional(),
});

/**
 * If `err` is a Prisma unique-constraint violation (P2002) on the user table,
 * send the matching 409 and return the reply; otherwise return null so the
 * caller rethrows. This maps a race that slips past the application-level
 * pre-check into the right 409 rather than a generic 500 — the DB `@unique`
 * constraints on email + slackId are the real guarantee. Shared by the create
 * and update handlers so the mapping lives in one place.
 */
type UserRow = {
  createdAt: Date;
  email: string;
  id: string;
  isActive: boolean;
  role: string;
  slackId: string | null;
};

type UserAuditRow = UserRow & { emailVerified?: boolean };

/// Auditable subset of a user row. Password hashes and other credential
/// material are intentionally omitted — the audit log answers "who changed what
/// about this account", not "what is the hash".
function safeUserAuditFields(row: Partial<UserAuditRow>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ['id', 'email', 'emailVerified', 'isActive', 'role', 'slackId'] as const) {
    if (row[key] !== undefined) {
      out[key] = row[key];
    }
  }
  return out;
}

function replyOnUserUniqueViolation(err: unknown, reply: FastifyReply): FastifyReply | null {
  if (typeof err !== 'object' || err === null) {
    return null;
  }
  if (!isUniqueConstraintError(err)) {
    return null;
  }
  const e = err as { meta?: { target?: unknown } };
  const t = e.meta?.target;
  const target = Array.isArray(t) ? t.join(',') : typeof t === 'string' ? t : '';
  const isSlack = target.includes('slack');
  return sendError(
    reply,
    409,
    isSlack ? 'SLACK_ID_TAKEN' : 'USER_EXISTS',
    isSlack ? 'This Slack ID is linked to another user' : 'User with this email already exists'
  );
}

export const userRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // GET /api/v1/users — List users (ADMIN only)
  app.get(
    '/',
    {
      onRequest: requireAuth({ capability: 'platform.users.manage' }),
    },
    async () => {
      const users = await fastify.prisma.user.findMany({
        orderBy: { email: 'asc' },
        select: {
          createdAt: true,
          email: true,
          id: true,
          isActive: true,
          memberships: {
            select: { role: true, team: { select: { id: true, name: true, slug: true } } },
          },
          role: true,
          slackId: true,
        },
      });
      return { data: users };
    }
  );

  // GET /api/v1/users/lookup?email= — resolve one active user by exact email
  // (a LEAD or ADMIN of at least one active team, or a platform ADMIN). The "add member"
  // pickers on the team and organization pages are reachable by team leads, who cannot list
  // every user; an exact-match lookup lets them add someone they can name without exposing
  // the directory.
  //
  // It answers "does this address belong to an active user" and nothing more:
  // no platform role (that would tell a LEAD which addresses are platform
  // admins — a target list) and no memberships. The lookup is platform-wide by
  // necessity, since the person being added is by definition not yet on the
  // caller's team, so it is rate-limited per caller to keep it from doubling as
  // a directory enumeration oracle.
  app.get(
    '/lookup',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      onRequest: requireAuth({ capability: 'platform.users.directory.read' }),
      schema: { querystring: UserLookupQuery },
    },
    async (request, reply) => {
      // The capability is held by a lead of at least one active team, or a platform admin. Someone
      // who leads no team has no one to add, so answering them would only make this a directory
      // oracle.

      // A case-insensitive `equals` can compile to ILIKE on Postgres, where `_`
      // (legal in an email) is a one-character wildcard — so the candidates are
      // re-checked for an exact, case-folded match here rather than trusting
      // the database to have compared literally.
      const wanted = request.query.email.toLowerCase();
      const candidates = await fastify.prisma.user.findMany({
        select: { email: true, id: true, name: true },
        take: 50,
        where: { email: { equals: request.query.email, mode: 'insensitive' }, isActive: true },
      });
      const user = candidates.find((u) => u.email.toLowerCase() === wanted);
      if (!user) {
        return sendError(reply, 404, 'USER_NOT_FOUND', 'No active user with that email');
      }
      return { data: user };
    }
  );

  // POST /api/v1/users — Create user (ADMIN only)
  app.post(
    '/',
    {
      onRequest: requireAuth({ capability: 'platform.users.manage' }),
      schema: { body: CreateUserSchema },
    },
    async (request, reply) => {
      const { email, password, role, slackId } = request.body;

      const existing = await fastify.prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
      });
      if (existing) {
        return sendError(reply, 409, 'USER_EXISTS', 'User with this email already exists');
      }

      // slackId must be unique — a collision would make the Slack webhook/slash
      // handlers (which resolve users by slackId) ambiguous.
      if (slackId) {
        const slackTaken = await fastify.prisma.user.findFirst({ where: { slackId } });
        if (slackTaken) {
          return sendError(reply, 409, 'SLACK_ID_TAKEN', 'This Slack ID is linked to another user');
        }
      }

      const plainPassword = password ?? crypto.randomBytes(16).toString('base64url');
      const passwordHash = await bcrypt.hash(plainPassword, 12);
      // better-auth signs users in from its own credential Account (scrypt), never from the
      // legacy bcrypt column, so the account needs that row or the temporary password cannot sign
      // in at all. Same hash helper the seeded admin is provisioned with.
      const credentialHash = await hashPassword(plainPassword);

      let user: UserRow;
      try {
        user = await fastify.prisma.$transaction(async (tx) => {
          const created = await tx.user.create({
            data: {
              email,
              // An administrator vouched for this address, and sign-in refuses an unverified
              // email (requireEmailVerification), so a directly created account would otherwise
              // be unusable. Matches /invite.
              emailVerified: true,
              passwordHash,
              role,
              slackId,
            },
            select: {
              createdAt: true,
              email: true,
              id: true,
              isActive: true,
              role: true,
              slackId: true,
            },
          });
          await tx.account.create({
            data: {
              accountId: created.id,
              password: credentialHash,
              providerId: 'credential',
              userId: created.id,
            },
          });
          return created;
        });
      } catch (err) {
        // The pre-checks above cover the common case; this maps a concurrent
        // collision (caught by the DB @unique constraints) to the right 409.
        const conflict = replyOnUserUniqueViolation(err, reply);
        if (conflict) {
          return conflict;
        }
        throw err;
      }

      const actor = requireUser(request);
      await writeAuditLog(fastify, {
        action: 'CREATE',
        actor,
        after: safeUserAuditFields(user),
        entityId: user.id,
        entityType: 'User',
      });

      // The same default-team enrolment /invite does, which the form promises: without it the
      // account signs in to an empty dashboard with no team to submit work under. Soft-fails if
      // the team does not exist.
      const { defaultTeamSlug } = await resolveWorkflowDefaults();
      const defaultTeam = await fastify.prisma.team.findUnique({
        where: { slug: defaultTeamSlug },
      });
      if (defaultTeam) {
        await enrollDefaultTeam(fastify.prisma, defaultTeam, user.id, actor.sub).catch(
          (err: unknown) => {
            request.log.warn({ err, userId: user.id }, 'default-team enrolment failed (non-fatal)');
          }
        );
      }

      return reply.status(201).send({
        data: {
          ...user,
          // Only return the generated password on creation
          ...(password ? {} : { temporaryPassword: plainPassword }),
        },
      });
    }
  );

  // POST /api/v1/users/invite — Admin invites a new user by email.
  // The user lands pre-active (skip the approval queue — admin vouched)
  // and pre-membered to the default team. We immediately fire a magic-link
  // so the invitee can sign in by clicking the email. They never see a
  // password screen.
  app.post(
    '/invite',
    {
      onRequest: requireAuth({ capability: 'platform.users.manage' }),
      schema: {
        body: z.object({
          email: NormalisedEmail,
          role: z.enum(PLATFORM_ROLES).default('USER'),
        }),
      },
    },
    async (request, reply) => {
      const { email, role } = request.body;
      const existing = await fastify.prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
      });
      if (existing) {
        return sendError(reply, 409, 'USER_EXISTS', 'User with this email already exists');
      }

      const user = await fastify.prisma.user.create({
        data: {
          approvalSource: 'admin',
          approvedAt: new Date(),
          email,
          emailVerified: true, // Admin vouched for this email
          isActive: true, // Admin-invited → skip the approval queue
          role,
        },
        select: { email: true, emailVerified: true, id: true, isActive: true, role: true },
      });

      const actor = requireUser(request);
      await writeAuditLog(fastify, {
        action: 'CREATE',
        actor,
        after: safeUserAuditFields(user),
        entityId: user.id,
        entityType: 'User',
      });

      // Pre-attach to the default team so the new user sees something on
      // first sign-in. Soft-fails if the team doesn't exist (seed missing).
      const { defaultTeamSlug } = await resolveWorkflowDefaults();
      const defaultTeam = await fastify.prisma.team.findUnique({
        where: { slug: defaultTeamSlug },
      });
      if (defaultTeam) {
        await enrollDefaultTeam(fastify.prisma, defaultTeam, user.id, actor.sub).catch(
          (err: unknown) => {
            request.log.warn({ err, userId: user.id }, 'default-team enrolment failed (non-fatal)');
          }
        );
      }

      // Send a magic-link via better-auth so the invitee can sign in
      // without ever choosing a password. Lazy-load betterAuth to avoid
      // a circular import (routes/users → lib/betterAuth → adapter →
      // PrismaClient already in scope here).
      try {
        const { getAuth } = await import('../lib/betterAuth.js');
        const clientOrigin = getDefaultClientOrigin();
        await getAuth().api.signInMagicLink({
          body: { callbackURL: `${clientOrigin}/login?bridge=1`, email },
          // better-auth's typing requires a Headers object even for purely
          // server-side invocations (no real browser headers to forward here).
          headers: new Headers(),
        });
      } catch (err) {
        fastify.log.warn({ err }, 'invite magic-link send failed — user row was created');
      }

      return reply.status(201).send({ data: user });
    }
  );

  // PATCH /api/v1/users/:id — Update user (ADMIN only)
  app.patch(
    '/:id',
    {
      onRequest: requireAuth({ capability: 'platform.users.manage' }),
      schema: { body: UpdateUserSchema, params: UserParamsSchema },
    },
    async (request, reply) => {
      const user = await fastify.prisma.user.findUnique({
        where: { id: request.params.id },
      });
      if (!user) {
        return sendError(reply, 404, 'USER_NOT_FOUND', 'User not found');
      }

      // Prevent an admin from locking themselves (and potentially every
      // admin) out: self-deactivation and self-demotion are blocked, but
      // other self-edits (email, slackId) and edits to other users pass
      // through unaffected.
      const actor = requireUser(request);
      if (!notSelf(actor.sub, request.params.id)) {
        if (request.body.isActive === false) {
          return sendError(
            reply,
            400,
            'CANNOT_SELF_DEACTIVATE',
            'You cannot deactivate your own account.'
          );
        }
        if (request.body.role !== undefined && !isPlatformAdminRole(request.body.role)) {
          return sendError(
            reply,
            400,
            'CANNOT_SELF_DEMOTE',
            'You cannot remove your own admin role.'
          );
        }
      }

      // Guard slackId uniqueness on reassignment (see POST handler note).
      if (request.body.slackId) {
        const slackTaken = await fastify.prisma.user.findFirst({
          where: { id: { not: request.params.id }, slackId: request.body.slackId },
        });
        if (slackTaken) {
          return sendError(reply, 409, 'SLACK_ID_TAKEN', 'This Slack ID is linked to another user');
        }
      }

      try {
        // Any admin decision about whether the account is active counts as the account
        // having been reviewed: it stamps `approvedAt` the first time, so a deactivated
        // account can never be mistaken for one still waiting for the GitHub org rule.
        const stampApproval = request.body.isActive !== undefined && !user.approvedAt;
        const updateArgs = {
          data: stampApproval
            ? { ...request.body, approvalSource: 'admin', approvedAt: new Date() }
            : request.body,
          select: { email: true, id: true, isActive: true, role: true, slackId: true },
          where: { id: request.params.id },
        } as const;
        // Deactivation and the revocation of the account's MCP grants commit together, and
        // any request that sets `isActive: false` revokes (it is idempotent), so a failure
        // cannot leave an inactive account holding refresh tokens that reactivation would
        // bring back to life.
        const updated =
          request.body.isActive === false
            ? await fastify.prisma.$transaction(async (tx) => {
                // The account's open join requests close with it: a request nobody can act on
                // for a person who cannot sign in would sit in a team's queue until it was noticed.
                // The lock order (`lib/lockOrder.ts`) puts the account's own row before the
                // request rows: a workflow launch by this account holds the row while it waits for
                // a team that an approval of one of these requests holds, and the approval waits
                // for the request row this closes. Taking the row last would put this update in
                // the middle of that cycle; taking it first, it waits holding nothing.
                // The per-person lock a join request's creation takes comes first of all, held
                // before anything is closed: a request created concurrently either commits first
                // (and is closed here) or waits, and then finds the account inactive and is refused.
                // CLAUDE.md §7 exception: Prisma cannot express a transaction-scoped advisory lock.
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${joinRequestLockKey(user.id)}, 0))`;
                await lockUser(tx, user.id);
                await closeOpenJoinRequests(fastify, tx, {
                  actor,
                  context: auditContextOf(request),
                  scope: { reason: 'REQUESTER_DEACTIVATED', userId: request.params.id },
                });
                const row = await tx.user.update(updateArgs);
                await revokeMcpGrants(tx, { actorId: actor.sub, userId: row.id });
                return row;
              })
            : await fastify.prisma.user.update(updateArgs);
        // A demotion or deactivation must take effect now, not after a cache
        // TTL — drop every cached session and the cached bearer-token state for
        // the user. Keyed by user id: the session cache is keyed by the signed
        // cookie value, which the database never sees.
        const privilegeChanged =
          (request.body.role !== undefined && request.body.role !== user.role) ||
          (request.body.isActive !== undefined && request.body.isActive !== user.isActive);
        if (privilegeChanged) {
          invalidateUserAuthCache(updated.id);
        }
        await writeAuditLog(fastify, {
          action: 'UPDATE',
          actor,
          after: safeUserAuditFields(updated),
          before: safeUserAuditFields({
            email: user.email,
            id: user.id,
            isActive: user.isActive,
            role: user.role,
            slackId: user.slackId,
          }),
          entityId: updated.id,
          entityType: 'User',
        });
        return { data: updated };
      } catch (err) {
        const conflict = replyOnUserUniqueViolation(err, reply);
        if (conflict) {
          return conflict;
        }
        throw err;
      }
    }
  );
};
