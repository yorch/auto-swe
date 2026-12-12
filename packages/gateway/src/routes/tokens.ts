import crypto from 'node:crypto';
import { PERSONAL_TOKEN_SCOPES } from '@auto-swe/shared/types/api';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { writeAuditLog } from '../lib/auditLog.js';
import { sendError } from '../lib/httpErrors.js';
import { safePatAuditFields } from '../lib/patAuditFields.js';
import { PAT_PREFIX, requireAuth, requireUser } from '../plugins/auth.js';

/**
 * Phase-8 personal access tokens.
 *
 * Tokens are `ats_<base64url-32B>` strings. We never store the plaintext;
 * the sha-256 hash + a non-secret 12-char `prefix` (`ats_` + 8 chars) are
 * persisted so the admin UI can disambiguate without re-issuing.
 *
 * Lifecycle:
 *   POST   /api/v1/auth/tokens         — issue (returns plaintext exactly once)
 *   GET    /api/v1/auth/tokens         — list own (no plaintext)
 *   DELETE /api/v1/auth/tokens/:id     — revoke
 *
 * A token issued with `scopes` is admitted only to the routes one of them covers, as its owner
 * (`lib/patScopes.ts`); none, or an empty list, is the owner's full access. No scope admits these
 * routes, so a scoped token can neither list, issue nor revoke tokens.
 */

const PAT_BYTES = 32;

const CreateTokenBody = z.object({
  /** Days until expiry. Omit for non-expiring (max 365). */
  expiresInDays: z.number().int().min(1).max(365).optional(),
  name: z.string().min(1).max(120),
  /** Narrow the token to these scopes. Omit, or send `[]`, for its owner's full access. */
  scopes: z.array(z.enum(PERSONAL_TOKEN_SCOPES)).max(16).optional(),
});

const TokenIdParam = z.object({ id: z.string().uuid() });

/** A new `ats_` token. One generator for a person's tokens and a service principal's. */
export function generateToken(): string {
  return `${PAT_PREFIX}${crypto.randomBytes(PAT_BYTES).toString('base64url')}`;
}

/** The token's non-secret prefix, as stored and listed: `ats_` + 8 chars. */
export function tokenPrefix(plaintext: string): string {
  return plaintext.slice(0, 12);
}

export const tokenRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // ── List own tokens ──
  app.get('/', { onRequest: requireAuth() }, async (request) => {
    const user = requireUser(request);
    const rows = await fastify.prisma.apiToken.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        createdAt: true,
        expiresAt: true,
        id: true,
        lastUsedAt: true,
        name: true,
        prefix: true,
        revokedAt: true,
        scopes: true,
      },
      where: { userId: user.sub },
    });
    return { data: rows };
  });

  // ── Issue a new token (plaintext returned exactly once) ──
  app.post(
    '/',
    {
      onRequest: requireAuth(),
      schema: { body: CreateTokenBody },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const { name, expiresInDays } = request.body;
      // Stored in the catalog's order, once each, so the same choice always reads the same.
      const scopes = PERSONAL_TOKEN_SCOPES.filter((s) => request.body.scopes?.includes(s));
      const plaintext = generateToken();
      const tokenHash = fastify.auth.hashToken(plaintext);
      const prefix = tokenPrefix(plaintext);
      const expiresAt = expiresInDays
        ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000)
        : null;
      const created = await fastify.prisma.apiToken.create({
        data: {
          expiresAt,
          name,
          prefix,
          scopes,
          tokenHash,
          userId: user.sub,
        },
      });
      await writeAuditLog(fastify, {
        action: 'CREATE',
        actor: user,
        after: safePatAuditFields({
          expiresAt: created.expiresAt,
          id: created.id,
          name: created.name,
          prefix: created.prefix,
          scopes: created.scopes,
          userId: created.userId,
        }),
        entityId: created.id,
        entityType: 'PersonalAccessToken',
      });

      // Plaintext appears in this response and NEVER again. Clients must
      // capture it now or revoke + re-issue.
      return reply.status(201).send({
        data: {
          createdAt: created.createdAt,
          expiresAt: created.expiresAt,
          id: created.id,
          name: created.name,
          prefix: created.prefix,
          scopes: created.scopes,
          token: plaintext,
        },
      });
    }
  );

  // ── Revoke ──
  app.delete(
    '/:id',
    {
      onRequest: requireAuth(),
      schema: { params: TokenIdParam },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const existing = await fastify.prisma.apiToken.findUnique({
        where: { id: request.params.id },
      });
      if (!existing || existing.userId !== user.sub) {
        // Hide the row's existence from non-owners. Platform admins can
        // already see all tokens via list+select in a future admin UI; we
        // don't surface them here to keep the route boundary tight.
        return sendError(reply, 404, 'TOKEN_NOT_FOUND', 'Token not found');
      }
      if (existing.revokedAt) {
        return { data: { id: existing.id, revokedAt: existing.revokedAt } };
      }
      const updated = await fastify.prisma.apiToken.update({
        data: { revokedAt: new Date() },
        where: { id: existing.id },
      });
      await writeAuditLog(fastify, {
        action: 'UPDATE',
        actor: user,
        after: safePatAuditFields({
          expiresAt: updated.expiresAt,
          id: updated.id,
          name: updated.name,
          prefix: updated.prefix,
          revokedAt: updated.revokedAt,
          scopes: updated.scopes,
          userId: updated.userId,
        }),
        before: safePatAuditFields({
          expiresAt: existing.expiresAt,
          id: existing.id,
          name: existing.name,
          prefix: existing.prefix,
          revokedAt: existing.revokedAt,
          scopes: existing.scopes,
          userId: existing.userId,
        }),
        entityId: updated.id,
        entityType: 'PersonalAccessToken',
      });
      return { data: { id: updated.id, revokedAt: updated.revokedAt } };
    }
  );
};
