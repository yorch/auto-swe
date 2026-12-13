import crypto from 'node:crypto';
import fs from 'node:fs';
import type { PlatformRole } from '@auto-swe/shared';
import { resolveSetting } from '@auto-swe/shared/config';
import {
  ASSISTANT_ACTION_HEADER,
  ASSISTANT_TOKEN_PREFIX,
  ASSISTANT_TOKEN_TTL_SECONDS,
  assistantActionDigest,
} from '@auto-swe/shared/lib/assistantAction';
import {
  CAMPAIGN_TOKEN_PREFIX,
  campaignTokenMatches,
  verifyCampaignToken,
} from '@auto-swe/shared/lib/campaignTokenKey';
import {
  ORCHESTRATION_TOKEN_PREFIX,
  verifyOrchestrationToken,
} from '@auto-swe/shared/lib/orchestrationTokenKey';
import type { RepoAccessGate } from '@auto-swe/shared/lib/repoAccessGate';
import { resolveRepoAccessGateOrLastKnown } from '@auto-swe/shared/lib/repoAccessGate';
import {
  type Authority,
  type CapabilityKey,
  isCapabilityKey,
  PLATFORM_ROLES,
  withoutPlatformAdmin,
} from '@auto-swe/shared/permissions';
import { SERVICE_TOKEN_SCOPES, type ServiceTokenScope } from '@auto-swe/shared/types/api';
import { normalizeIP } from '@fastify/rate-limit';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import jwt from 'jsonwebtoken';
import {
  type AssistantAccess,
  assistantAccess,
  assistantRefusedBodyFields,
  assistantRefusedFieldsMessage,
} from '../lib/assistantPolicy.js';
import { assertHandlerChecked, enforceCapability } from '../lib/authz.js';
import { MCP_BRIDGE_HEADER } from '../lib/mcp/bridge.js';
import { MCP_SCOPE_ADMIN, MCP_SCOPE_READ, MCP_SCOPE_WRITE } from '../lib/mcpOAuth.js';
import { launchedWithoutPlatformAdmin } from '../lib/orchestrationInput.js';
import { admitScopedPat } from '../lib/patScopes.js';

// ── JWT Configuration ──

/** The credential path `requireAuth` admitted a request through. */
export type AuthMethod =
  | 'mcp'
  | 'assistant'
  | 'orchestration'
  | 'campaign'
  | 'pat'
  | 'jwt'
  | 'session'
  | 'service';

export interface JwtPayload {
  sub: string; // User UUID
  role: PlatformRole;
  slackId?: string;
  iat: number;
  exp: number;
}

declare module 'fastify' {
  interface FastifyInstance {
    auth: {
      signAccessToken: (payload: Omit<JwtPayload, 'iat' | 'exp'>) => string;
      /**
       * Verify an access JWT and re-read its subject from the database.
       *
       * The signature only proves what the user's role was when the token was
       * minted, up to {@link ACCESS_TOKEN_TTL_SECONDS} ago. The returned payload
       * carries the user's *current* role, and the call rejects a token whose
       * user has since been deactivated or deleted.
       */
      verifyAccessToken: (token: string) => Promise<JwtPayload>;
      /**
       * Signature, expiry and audience only — no database read, so the claims
       * are NOT authorization. For callers that need a cheap, unforgeable
       * identity before routing (the rate limiter's bucket key).
       */
      verifyAccessTokenClaims: (token: string) => JwtPayload;
      hashToken: (token: string) => string;
      /** Sign a single-purpose, short-lived token for OAuth `state`. Audience-
       *  scoped so it can never be replayed as an API bearer (and vice versa).
       *  `nonce`, when given, is carried for a flow that binds the state to the
       *  browser that started it. */
      signOAuthState: (sub: string, purpose: OAuthStatePurpose, nonce?: string) => string;
      verifyOAuthState: (
        token: string,
        purpose: OAuthStatePurpose
      ) => { sub: string; nonce?: string };
      /**
       * Mint the token the in-app assistant acts with for one conversation: the user's identity,
       * bound to that conversation, for {@link ASSISTANT_TOKEN_TTL_SECONDS}. Only `requireAuth`'s
       * assistant path accepts it, and only on routes `assistantPolicy.ts` admits.
       */
      signAssistantToken: (claims: { userId: string; conversationId: string }) => string;
      /** Signature, expiry, audience and shape only — no database read, so not authorization. */
      verifyAssistantTokenClaims: (token: string) => { sub: string; conversationId: string };
    };
  }
  interface FastifyRequest {
    user?: JwtPayload;
    /**
     * Set when the caller is the in-app assistant acting for `user`. Absent on every other request,
     * so a handler can tell an action the person took from one their assistant took.
     */
    assistant?: AssistantCaller;
    /**
     * The digest of this request (`assistantActionDigest`), taken once the body is parsed. Set only
     * on a request that presents an assistant token.
     */
    assistantBodyDigest?: string;
    teamRole?: string;
    /**
     * The ground on which the most recent capability check allowed this request: `team-role`,
     * `org-member`, `org-admin` or `platform-admin`. Absent until a check allows. The audit log
     * records it so a use of org or platform authority is distinguishable.
     */
    authority?: Authority;
    /**
     * How the GitHub permission gate is configured for this request.
     *
     * Resolved once here rather than in each handler: the visibility filters
     * are pure synchronous functions called inside `where` literals, so making
     * them resolve their own config would mean awaiting mid-expression at
     * around twenty call sites. Behind the setting registry's ~30s cache, so
     * this is a memory read in the steady state.
     */
    repoAccessGate?: RepoAccessGate;
    /**
     * Set when the request is an MCP tool call bridged in-process: which client, under which
     * consent, with which effective scopes. Absent on every other request.
     */
    mcpBridge?: { clientId: string; consentId: string; scopes: string[] };
    /**
     * Set, instead of `user`, when the caller authenticated with a service principal's token.
     * A service token never becomes `request.user`: every handler that reads the user is closed
     * to it, and only a route that declares `config.serviceScopes` is reached at all.
     */
    principal?: ServicePrincipalCaller;
    /**
     * Set when the caller presented a person's token that carries scopes: those scopes. Absent on
     * a full-access token and every other credential. A scoped token never exercises a
     * platform-scoped capability (`lib/authz.ts`), and its `user.role` never carries platform
     * `ADMIN`: an administrator's scoped token acts with their team and organization memberships
     * alone (`verifyPatPayload`).
     */
    patScopes?: readonly string[];
    /**
     * Set when the credential acts without the person's platform-admin standing
     * (`withoutPlatformAdmin`): a scoped personal access token, an MCP token on a route outside the
     * admin tier, or an orchestration token of an orchestration such a credential launched. A
     * launch that outlives the request (an orchestration) records it, so the authority it later
     * acts with is never more than the request that created it had.
     */
    platformAdminWithheld?: true;
    /**
     * How `requireAuth` admitted this request, for the audit log's `context.via`. Absent on a
     * route that never ran `requireAuth`, and on a request authenticated some other way (a signed
     * transcript link).
     */
    authMethod?: AuthMethod;
    /**
     * Set when the caller presented an orchestration token: the one orchestration it is bound to.
     * `user` (or `principal`) is the orchestration's launcher.
     */
    orchestration?: { orchestrationId: string };
    /**
     * Set, instead of `user`, when the caller presented a campaign token: the one campaign, target
     * and call it was minted for. The token carries no identity; the route derives the acting
     * launcher from the campaign's own row.
     */
    campaignCall?: { campaignId: string; targetId: string; call: 'startAttempt' };
  }
  interface FastifyContextConfig {
    /**
     * How the route is authorized, set at registration from the route's `requireAuth` options
     * (see `authzKindOf`). A route with no `requireAuth` hook declares `'public'` here itself.
     */
    authz?: AuthzKind;
    /** Required with `authz: 'public'`: what authenticates the route, or why nothing needs to. */
    publicReason?: string;
    /**
     * The capabilities a `handler-checked` route's handler checks, copied from `requireAuth` at
     * registration. Only an allowed check of one of these satisfies the backstop.
     */
    handlerChecked?: readonly CapabilityKey[];
    /**
     * Opt a route in to the orchestration token. `caller`: a person or the service principal that
     * launched the orchestration acts. A route that does not declare this refuses the token with
     * 403 `ORCHESTRATION_TOKEN_NOT_ALLOWED`, and the route's `:id` must be the orchestration the
     * token names.
     */
    orchestrationToken?: 'caller';
    /**
     * Opt a route in to the campaign token, naming the one call the token must be scoped to. A route
     * that does not declare this refuses the token with 403 `CAMPAIGN_TOKEN_NOT_ALLOWED`; a route
     * that does is reached by the token alone (no `request.user`), and its `:id` and `:targetId`
     * must be the campaign and target the token names.
     */
    campaignToken?: 'startAttempt';
    /**
     * Record a successful `GET` of this route as a user-activity event (`read` or `export`). A tag
     * on the route covers every mount of it, deprecated aliases included; see `activityEvents.ts`.
     */
    activity?: 'read' | 'export';
    /**
     * Opt a route in to MCP tool calls. A bridged call is refused on a route that does not
     * declare this, and on one whose scope the token does not hold (`read` needs `mcp:read`,
     * `write` needs `mcp:write`, `admin` needs `mcp:admin`: the admin-tier read tools).
     */
    mcpScope?: 'read' | 'write' | 'admin';
    /**
     * Opt a route in to service principal tokens: the scopes a service token must carry to call
     * it. A route that does not declare this answers a service token with 401
     * `SERVICE_TOKEN_NOT_ALLOWED`, so a new route is closed to machines until someone decides
     * otherwise. A personal access token created with scopes is admitted by the same declaration
     * (`lib/patScopes.ts`), still as its owner; an unscoped user token and a session ignore it.
     */
    serviceScopes?: readonly ServiceTokenScope[];
  }
}

/**
 * The caller behind a service principal's token, as `requireAuth` loaded it at the start of the
 * request. The allowlists and limits here are for early refusals only; a launch re-reads them
 * under the principal's row lock (`servicePrincipalLaunchGuard`).
 */
export interface ServicePrincipalCaller {
  kind: 'service';
  servicePrincipalId: string;
  name: string;
  teamId: string;
  /** The token's scopes. */
  scopes: ServiceTokenScope[];
  tokenId: string;
  connectionIds: string[];
  templateIds: string[];
}

/** The in-app assistant, as `requireAuth` admitted it. */
export interface AssistantCaller {
  conversationId: string;
  /** What `assistantPolicy.ts` allows on this route: never `never`, which is refused. */
  access: Exclude<AssistantAccess, 'never'>;
  /** The confirmed `AssistantAction` this request spent, on a `confirm` route. */
  actionId?: string;
}

/** Who is calling a route that admits both people and service principals. */
export type RouteCaller =
  | { kind: 'user'; user: JwtPayload }
  | { kind: 'service'; principal: ServicePrincipalCaller };

/**
 * Asserts that requireAuth middleware ran and narrows request.user to JwtPayload.
 * Use inside route handlers that include requireAuth() in their onRequest hook.
 */
export function requireUser(request: FastifyRequest): JwtPayload {
  if (!request.user) {
    throw new Error('requireUser called without requireAuth middleware');
  }
  return request.user;
}

/**
 * The caller of a route that declares `config.serviceScopes`: a person, or a service principal.
 * Use instead of {@link requireUser} on exactly those routes; everywhere else a service token
 * never reaches the handler.
 */
export function requireCaller(request: FastifyRequest): RouteCaller {
  if (request.principal) {
    return { kind: 'service', principal: request.principal };
  }
  return { kind: 'user', user: requireUser(request) };
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function getErrorName(err: unknown): string | undefined {
  return err instanceof Error ? err.name : undefined;
}

export { getErrorMessage, getErrorName };

/** Access-token lifetime, exported so the session-token bridge reports the same value. */
export const ACCESS_TOKEN_TTL_SECONDS = 3600;
const ACCESS_TOKEN_TTL = ACCESS_TOKEN_TTL_SECONDS;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Audience claims keep token classes from being swapped: an API access token
// can't be presented as OAuth `state`, and an OAuth-state token can't be used
// as an API bearer. Both are enforced at verify time.
const ACCESS_TOKEN_AUDIENCE = 'auto-swe:api';
const OAUTH_STATE_AUDIENCE = 'auto-swe:oauth-state';
// The assistant's token is a JWT of its own audience behind a prefix, so it is never mistaken for an
// API access token (whose audience it lacks) and `requireAuth` can route it before verifying.
const ASSISTANT_AUDIENCE = 'auto-swe:assistant';
/**
 * Each OAuth flow mints its own state purpose so a token minted by the
 * user-level link flow can never complete the ADMIN-only bot
 * install (or vice versa). Verified as an exact match at the callback.
 */
export type OAuthStatePurpose = 'slack-link' | 'slack-install' | 'github-app-manifest';
const OAUTH_STATE_TTL = '10m';

const JWT_DEV_FALLBACK = 'dev-secret-change-me';

// The dev fallback is acceptable only when NODE_ENV explicitly opts into a
// non-production environment. Treating "unset" as production means a deploy
// that forgets to set NODE_ENV fails fast instead of silently signing tokens
// with a publicly known string.
function devSecretAllowed(): boolean {
  return process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
}

/**
 * `JWT_SECRET`, with an empty or whitespace-only value treated as unset.
 * `.env.example` ships a blank `JWT_SECRET=` line and both dotenv and Compose
 * pass it through as `''`; `??` alone would keep that empty string, which
 * slips past the dev-fallback guard below and leaves HS256 with no key.
 */
function jwtSecretOrFallback(): string {
  const raw = process.env.JWT_SECRET;
  return raw?.trim() ? raw : JWT_DEV_FALLBACK;
}

function getPrivateKey(): string {
  const keyPath = process.env.JWT_PRIVATE_KEY_PATH;
  if (keyPath) {
    return fs.readFileSync(keyPath, 'utf-8');
  }
  // Fallback for development: use a shared secret (HS256).
  const secret = jwtSecretOrFallback();
  if (!devSecretAllowed() && secret === JWT_DEV_FALLBACK) {
    throw new Error(
      'JWT_SECRET (or JWT_PRIVATE_KEY_PATH) must be set outside development/test — refusing to sign with the dev fallback.'
    );
  }
  return secret;
}

function getPublicKey(): string {
  const keyPath = process.env.JWT_PUBLIC_KEY_PATH;
  if (keyPath) {
    return fs.readFileSync(keyPath, 'utf-8');
  }
  // Fallback for development: same shared secret (HS256). Apply the same
  // guard as getPrivateKey() so a misconfigured prod deployment can't
  // silently verify tokens signed with the dev fallback.
  const secret = jwtSecretOrFallback();
  if (!devSecretAllowed() && secret === JWT_DEV_FALLBACK) {
    throw new Error(
      'JWT_SECRET (or JWT_PUBLIC_KEY_PATH) must be set outside development/test — refusing to verify with the dev fallback.'
    );
  }
  return secret;
}

function getAlgorithm(): jwt.Algorithm {
  // Use RS256 if key files are provided, otherwise HS256 for dev
  return process.env.JWT_PRIVATE_KEY_PATH ? 'RS256' : 'HS256';
}

/** A validly signed access token whose user is inactive or gone. */
class TokenUserRevokedError extends Error {
  constructor() {
    super('The user this token was issued to is inactive or no longer exists');
    this.name = 'TokenUserRevokedError';
  }
}

/** The user lookup behind a token check failed — the database, not the token. */
class TokenUserLookupError extends Error {
  constructor(cause: unknown) {
    super('Could not load the user for this access token', { cause });
    this.name = 'TokenUserLookupError';
  }
}

/**
 * The `api_tokens` lookup behind a PAT check failed — an outage, a pool
 * timeout, or a relation missing mid-deploy. Like {@link TokenUserLookupError}
 * it says nothing about the token, so the hook rethrows it as a server error
 * rather than answering 401 (and its cause, which is database text, is logged,
 * never sent).
 */
class ApiTokenLookupError extends Error {
  constructor(cause: unknown) {
    super('Could not load this access token', { cause });
    this.name = 'ApiTokenLookupError';
  }
}

/**
 * The fixed 401 message for a bearer token that failed verification. Only the
 * platform's own errors carry text meant for the caller; anything else — a
 * library error, an unexpected throw — gets a fixed message, so a 401 never
 * echoes internal error text.
 */
function bearerRejectionMessage(err: unknown): string {
  if (err instanceof TokenUserRevokedError) {
    return err.message;
  }
  if (err instanceof jwt.TokenExpiredError) {
    return 'Access token expired';
  }
  if (err instanceof jwt.JsonWebTokenError) {
    return 'Invalid access token';
  }
  return 'Invalid token';
}

/** The live user fields an access token's claims are re-checked against. */
export interface TokenUserState {
  isActive: boolean;
  role: PlatformRole;
  slackId: string | null;
}

/**
 * Short-lived cache of {@link TokenUserState} by user id, so a bearer-token
 * request does not cost a users-table read in the steady state. The TTL bounds
 * how long a demotion or deactivation can lag on a node that was not the one
 * the change was made on; the node that made it drops the entry at once
 * through {@link invalidateUserAuthCache}.
 */
const TOKEN_USER_CACHE_TTL_MS = 30_000;
const TOKEN_USER_CACHE_MAX = 2000;
const tokenUserCache = new Map<string, { state: TokenUserState | null; expiresAt: number }>();

export async function loadTokenUser(
  prisma: FastifyInstance['prisma'],
  userId: string
): Promise<TokenUserState | null> {
  const hit = tokenUserCache.get(userId);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.state;
  }
  const row = await prisma.user.findUnique({
    select: { isActive: true, role: true, slackId: true },
    where: { id: userId },
  });
  if (!hit && tokenUserCache.size >= TOKEN_USER_CACHE_MAX) {
    const firstKey = tokenUserCache.keys().next().value;
    if (firstKey !== undefined) {
      tokenUserCache.delete(firstKey);
    }
  }
  tokenUserCache.set(userId, { expiresAt: Date.now() + TOKEN_USER_CACHE_TTL_MS, state: row });
  return row;
}

const authPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('onRoute', assertServiceScopesAdmissible);
  fastify.addHook('onRoute', annotateAuthz);
  fastify.addHook('onRoute', appendHandlerCheckedBackstop);
  fastify.addHook('onRoute', appendAssistantBackstop);
  fastify.addHook('preValidation', checkAssistantGrantOnceParsed);
  const privateKey = getPrivateKey();
  const publicKey = getPublicKey();
  const algorithm = getAlgorithm();

  fastify.decorate('auth', {
    hashToken(token: string): string {
      return crypto.createHash('sha256').update(token).digest('hex');
    },
    signAccessToken(payload: Omit<JwtPayload, 'iat' | 'exp'>): string {
      return jwt.sign(payload, privateKey, {
        algorithm,
        audience: ACCESS_TOKEN_AUDIENCE,
        expiresIn: ACCESS_TOKEN_TTL,
      });
    },

    signAssistantToken({ userId, conversationId }) {
      const signed = jwt.sign({ cid: conversationId }, privateKey, {
        algorithm,
        audience: ASSISTANT_AUDIENCE,
        expiresIn: ASSISTANT_TOKEN_TTL_SECONDS,
        subject: userId,
      });
      return `${ASSISTANT_TOKEN_PREFIX}${signed}`;
    },

    signOAuthState(sub: string, purpose: OAuthStatePurpose, nonce?: string): string {
      return jwt.sign({ ...(nonce ? { nonce } : {}), purpose, sub }, privateKey, {
        algorithm,
        audience: OAUTH_STATE_AUDIENCE,
        expiresIn: OAUTH_STATE_TTL,
      });
    },

    async verifyAccessToken(token: string): Promise<JwtPayload> {
      const claims = fastify.auth.verifyAccessTokenClaims(token);
      // The role claim is a snapshot from mint time. Authorize on the user as
      // they are now: a demoted user must not keep the old role for the rest of
      // the token's lifetime, and a deactivated one must not keep access at all.
      const user = await loadTokenUser(fastify.prisma, claims.sub).catch((err: unknown) => {
        throw new TokenUserLookupError(err);
      });
      if (!user?.isActive) {
        throw new TokenUserRevokedError();
      }
      const { slackId: _staleSlackId, ...rest } = claims;
      return {
        ...rest,
        role: user.role,
        ...(user.slackId ? { slackId: user.slackId } : {}),
      };
    },

    verifyAccessTokenClaims(token: string): JwtPayload {
      return jwt.verify(token, publicKey, {
        algorithms: [algorithm],
        audience: ACCESS_TOKEN_AUDIENCE,
      }) as JwtPayload;
    },

    verifyAssistantTokenClaims(token) {
      if (!token.startsWith(ASSISTANT_TOKEN_PREFIX)) {
        throw new jwt.JsonWebTokenError('not an assistant token');
      }
      const decoded = jwt.verify(token.slice(ASSISTANT_TOKEN_PREFIX.length), publicKey, {
        algorithms: [algorithm],
        audience: ASSISTANT_AUDIENCE,
      }) as { sub?: unknown; cid?: unknown };
      if (
        typeof decoded.sub !== 'string' ||
        !UUID_RE.test(decoded.sub) ||
        typeof decoded.cid !== 'string' ||
        !UUID_RE.test(decoded.cid)
      ) {
        throw new jwt.JsonWebTokenError('malformed assistant token');
      }
      return { conversationId: decoded.cid, sub: decoded.sub };
    },

    verifyOAuthState(token: string, purpose: OAuthStatePurpose): { sub: string; nonce?: string } {
      const decoded = jwt.verify(token, publicKey, {
        algorithms: [algorithm],
        audience: OAUTH_STATE_AUDIENCE,
      }) as { sub: string; purpose?: string; nonce?: unknown };
      if (decoded.purpose !== purpose) {
        throw new Error('OAuth state was minted for a different flow');
      }
      return {
        sub: decoded.sub,
        ...(typeof decoded.nonce === 'string' ? { nonce: decoded.nonce } : {}),
      };
    },
  });
};

export { authPlugin };
export default fp(authPlugin, { fastify: '5.x', name: 'auth' });

// ── RBAC Hook Factory ──

export interface RBACOptions {
  /**
   * The capability the route needs, decided after authentication by `can()`. A refusal is 403
   * `FORBIDDEN` with `error.missing`. A platform-scoped capability needs no resource; a team-scoped
   * one reads the team id from `team.param` (default `id`); an org-scoped one reads the org id from
   * `org.param` (default `orgId`), or the org of the team named by `team.param`.
   */
  capability?: CapabilityKey;
  team?: { param?: string };
  org?: { param?: string };
  /**
   * The capabilities the handler checks itself with `can()` from `lib/authz.ts`, because its
   * resource comes from the body or a lookup. A 2xx answer with no check fails a test and logs
   * `authz.unchecked` elsewhere.
   */
  handlerChecked?: readonly CapabilityKey[];
  /** Answer a capability refusal as `404 NOT_FOUND`, for a route that hides existence. */
  hideAs404?: boolean;
}

/** How a route is authorized, as `config.authz` records it. */
export type AuthzKind = 'capability' | 'handler-checked' | 'service' | 'authenticated' | 'public';

/** Phase-8 personal access tokens are prefixed with `ats_`. The remainder is
 * 32 bytes of base64url entropy (~43 chars). Anything starting with this
 * prefix bypasses JWT verification and hashes through ApiToken
 * instead. JWTs continue to round-trip the existing RS256/HS256 path.
 *
 * Canonical home for this constant — `routes/tokens.ts` (which mints the
 * tokens) imports it from here so the mint and verify paths can never drift. */
export const PAT_PREFIX = 'ats_';

class PatAuthError extends Error {
  readonly code: 'TOKEN_INVALID' | 'TOKEN_EXPIRED';
  constructor(code: 'TOKEN_INVALID' | 'TOKEN_EXPIRED', message: string) {
    super(message);
    this.code = code;
  }
}

const SCOPE_SET: ReadonlySet<string> = new Set(SERVICE_TOKEN_SCOPES);

/**
 * Resolve a `ats_*` token. A personal access token becomes a synthesized `JwtPayload`, so
 * downstream RBAC behaves identically to JWT auth; a service principal's token becomes a
 * {@link ServicePrincipalCaller}, never a user. Throws {@link PatAuthError} with a typed code on
 * rejection; the caller maps it to a 401 response. A person's token comes back with its stored
 * scopes: empty is its owner's full access, anything else is judged by `admitScopedPat`.
 *
 * A service token is refused when it is revoked or expired (every service token has an expiry),
 * or when its principal is disabled, its team inactive or its team's organization inactive.
 */
async function verifyPatPayload(
  request: FastifyRequest,
  token: string
): Promise<{ user: JwtPayload; scopes: string[] } | { principal: ServicePrincipalCaller }> {
  const hash = request.server.auth.hashToken(token);
  const pat = await request.server.prisma.apiToken
    .findUnique({
      include: {
        servicePrincipal: {
          select: {
            connectionIds: true,
            disabledAt: true,
            id: true,
            name: true,
            team: { select: { isActive: true, organization: { select: { isActive: true } } } },
            teamId: true,
            templateIds: true,
          },
        },
        user: true,
      },
      where: { tokenHash: hash },
    })
    .catch((err: unknown) => {
      throw new ApiTokenLookupError(err);
    });
  if (!pat || pat.revokedAt) {
    throw new PatAuthError('TOKEN_INVALID', 'Invalid or revoked access token');
  }
  const sp = pat.servicePrincipal;
  if (pat.user ? !pat.user.isActive : !sp || sp.disabledAt || !sp.team.isActive) {
    throw new PatAuthError('TOKEN_INVALID', 'Invalid or revoked access token');
  }
  if (sp && !sp.team.organization.isActive) {
    throw new PatAuthError('TOKEN_INVALID', 'Invalid or revoked access token');
  }
  // A service token without an expiry cannot be minted; one that somehow has none is refused
  // rather than treated as eternal.
  if ((pat.expiresAt && pat.expiresAt < new Date()) || (sp && !pat.expiresAt)) {
    throw new PatAuthError('TOKEN_EXPIRED', 'Access token expired');
  }
  // Fire-and-forget `lastUsedAt` update so a slow write can't add latency.
  request.server.prisma.apiToken
    .update({ data: { lastUsedAt: new Date() }, where: { id: pat.id } })
    .catch(() => {});
  if (sp) {
    return {
      principal: {
        connectionIds: sp.connectionIds,
        kind: 'service',
        name: sp.name,
        // Only the scopes this build knows; an unknown stored value grants nothing.
        scopes: pat.scopes.filter((s): s is ServiceTokenScope => SCOPE_SET.has(s)),
        servicePrincipalId: sp.id,
        teamId: sp.teamId,
        templateIds: sp.templateIds,
        tokenId: pat.id,
      },
    };
  }
  if (!pat.user) {
    throw new PatAuthError('TOKEN_INVALID', 'Invalid or revoked access token');
  }
  const now = Math.floor(Date.now() / 1000);
  return {
    // As stored: a non-empty list makes the token scoped even when no entry is one this build
    // knows, so an unknown value narrows to nothing rather than widening to full access.
    scopes: pat.scopes,
    user: {
      exp: now + 60,
      iat: now,
      // A scoped token never carries platform-admin standing: it acts as its owner would without
      // it, with only the team and organization memberships they hold. This is the role every
      // downstream decision reads (`isPlatformAdmin`, `can`, the visibility filters), so a leaked
      // read token of an administrator reaches what a member of the same teams would, no more.
      // Only an unscoped token and a session carry the stored role.
      role: pat.scopes.length > 0 ? withoutPlatformAdmin(pat.user.role) : pat.user.role,
      ...(pat.user.slackId ? { slackId: pat.user.slackId } : {}),
      sub: pat.user.id,
    },
  };
}

/** In-memory cache for session validation results. Keyed by the raw session
 *  cookie value; entries live for SESSION_CACHE_TTL_MS. This eliminates the
 *  per-request Postgres roundtrip for steady-state browser traffic — a typical
 *  page render fires 5-15 API calls, and without the cache each would hit the
 *  sessions + users tables via better-auth's getSession.
 *
 *  Memory bound: SESSION_CACHE_MAX entries, evicted FIFO when full. At ~150
 *  bytes per entry this caps the cache at well under 1 MB. */
// Session-revocation lag window: a revoked session can still authenticate for
// up to this long. Env-overridable (deploy-time knob); defaults unchanged at
// 60s. `Number(x) || default` also falls through on NaN, which is fine here.
const SESSION_CACHE_TTL_MS = Number(process.env.SESSION_CACHE_TTL_MS) || 60_000;
const SESSION_CACHE_MAX = 2000;
// Keyed by the cookie value as the browser sends it, which better-auth signs:
// `<session token>.<signature>`. The database stores only the unsigned token,
// so invalidation by token has to match on the prefix — see
// `invalidateSessionCache`.
const sessionPayloadCache = new Map<string, { payload: JwtPayload; expiresAt: number }>();

/** Extract the better-auth session token from a cookie header string.
 *  Quick scan for the one cookie name we care about — no full parse.
 *  Exported so index.ts shares this instead of keeping its own copy. */
export function extractSessionCookieValue(headers: FastifyRequest['headers']): string | null {
  const raw = headers.cookie;
  if (typeof raw !== 'string') {
    return null;
  }
  // Quick scan for the better-auth session cookie name. We don't bother
  // parsing the full cookie string — just the one value we care about.
  const idx = raw.indexOf('better-auth.session_token=');
  if (idx === -1) {
    return null;
  }
  const start = idx + 'better-auth.session_token='.length;
  const end = raw.indexOf(';', start);
  return decodeURIComponent(raw.slice(start, end === -1 ? undefined : end));
}

/** Resolve a better-auth browser session cookie into a synthesized JwtPayload.
 *  Returns null when no session is present so the caller can fall through to
 *  the unauthorized response. */
async function verifyBetterAuthSession(request: FastifyRequest): Promise<JwtPayload | null> {
  // Fast path: cache hit by session-cookie value. Stale entries are dropped
  // here so the lazy expiry doesn't grow the map unbounded over time.
  const sessionToken = extractSessionCookieValue(request.headers);
  if (sessionToken) {
    const hit = sessionPayloadCache.get(sessionToken);
    if (hit && hit.expiresAt > Date.now()) {
      return hit.payload;
    }
    if (hit) {
      sessionPayloadCache.delete(sessionToken);
    }
  }

  // Lazy-load to avoid pulling the better-auth module graph into the auth
  // plugin's hot startup path (and to avoid a cycle if betterAuth.ts ever
  // imports from this file).
  const [{ getAuth }, { fromNodeHeaders }] = await Promise.all([
    import('../lib/betterAuth.js'),
    import('better-auth/node'),
  ]);
  const session = await getAuth().api.getSession({
    headers: fromNodeHeaders(request.headers),
  });
  if (!session) {
    return null;
  }
  // `session.user` carries the additionalFields we declared in betterAuth.ts
  // (role, isActive, slackId), so we no longer need a second Prisma roundtrip
  // to the users table. Type the relevant subset to satisfy TS without `any`.
  const u = session.user as {
    id: string;
    role: PlatformRole;
    isActive: boolean;
    slackId?: string | null;
  };
  if (!u.isActive) {
    return null;
  }
  const now = Math.floor(Date.now() / 1000);
  const payload: JwtPayload = {
    exp: now + 60,
    iat: now,
    role: u.role,
    ...(u.slackId ? { slackId: u.slackId } : {}),
    sub: u.id,
  };

  // Stash in the cache for follow-up requests on the same session.
  if (sessionToken) {
    if (sessionPayloadCache.size >= SESSION_CACHE_MAX) {
      // FIFO eviction — Map iteration order is insertion order.
      const firstKey = sessionPayloadCache.keys().next().value;
      if (firstKey !== undefined) {
        sessionPayloadCache.delete(firstKey);
      }
    }
    sessionPayloadCache.set(sessionToken, {
      expiresAt: Date.now() + SESSION_CACHE_TTL_MS,
      payload,
    });
  }
  return payload;
}

/**
 * Drop a session from the in-memory cache, so a signed-out or revoked session
 * stops authenticating now instead of after the TTL.
 *
 * Accepts either form of the token: the signed cookie value (`<token>.<sig>`,
 * what sign-out has in hand) or the bare token as stored in `sessions.token`
 * (what an admin revocation reads from the database). The cache is keyed by
 * the signed form, so a bare token matches every entry it is the signed prefix
 * of — an exact-key delete alone would never match it.
 */
export function invalidateSessionCache(sessionToken: string): void {
  sessionPayloadCache.delete(sessionToken);
  const signedPrefix = `${sessionToken}.`;
  for (const key of sessionPayloadCache.keys()) {
    if (key.startsWith(signedPrefix)) {
      sessionPayloadCache.delete(key);
    }
  }
}

/**
 * Drop everything this process has cached about a user's authentication —
 * every cached browser session and the bearer-token user state — so a role
 * change or deactivation applies to the next request rather than after a TTL.
 */
export function invalidateUserAuthCache(userId: string): void {
  tokenUserCache.delete(userId);
  for (const [key, entry] of sessionPayloadCache) {
    if (entry.payload.sub === userId) {
      sessionPayloadCache.delete(key);
    }
  }
}

/**
 * The IP half of {@link rateLimitKey}, and the whole key for the credential
 * routes. Normalised exactly as the plugin's default key generator does: an
 * IPv6 client is bucketed by its /64, not its full address. Supplying any
 * custom `keyGenerator` switches that normalisation off, and a raw IPv6 key
 * lets one client rotate through its /64 for a fresh bucket per request.
 */
export function ipRateLimitKey(request: FastifyRequest): string {
  return `ip:${normalizeIP(request.ip)}`;
}

/**
 * The rate-limit bucket for a request: the caller's user id when this process
 * can prove who they are without a database read, otherwise their IP.
 *
 * Only an identity that has already been verified may pick a bucket. A key
 * taken from an unverified header would let a client mint a fresh bucket per
 * request by sending a new random token each time, which is the same as having
 * no limit. So: a Bearer JWT counts once its signature verifies, and a session
 * cookie counts once it is in the session cache (which only holds sessions
 * better-auth has confirmed). A PAT, an unknown cookie, or anything invalid
 * falls back to the IP — the authentication hook rejects the bad ones anyway.
 *
 * Without this, every server-side render from the web app shares the web
 * server's IP, and one busy dashboard exhausts the limit for every user.
 */
export function rateLimitKey(request: FastifyRequest): string {
  const authHeader = request.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    // Every assistant call comes from the worker's address, so an IP bucket would make every
    // user's assistant share one limit.
    if (token.startsWith(ASSISTANT_TOKEN_PREFIX)) {
      try {
        return `user:${request.server.auth.verifyAssistantTokenClaims(token).sub}`;
      } catch {
        return ipRateLimitKey(request);
      }
    }
    if (token.startsWith(ORCHESTRATION_TOKEN_PREFIX)) {
      const verified = verifyOrchestrationToken(token);
      return verified.ok ? `orch:${verified.orchestrationId}` : ipRateLimitKey(request);
    }
    if (token.startsWith(CAMPAIGN_TOKEN_PREFIX)) {
      const verified = verifyCampaignToken(token);
      return verified.ok ? `camp:${verified.campaignId}` : ipRateLimitKey(request);
    }
    if (!token.startsWith(PAT_PREFIX)) {
      try {
        return `user:${request.server.auth.verifyAccessTokenClaims(token).sub}`;
      } catch {
        // Invalid token: fall through to the IP.
      }
    }
    return ipRateLimitKey(request);
  }
  const cookie = extractSessionCookieValue(request.headers);
  if (cookie) {
    const hit = sessionPayloadCache.get(cookie);
    if (hit && hit.expiresAt > Date.now()) {
      return `user:${hit.payload.sub}`;
    }
  }
  return ipRateLimitKey(request);
}

/** Test seam: seed a session-cache entry as a verified session would. */
export function _cacheSessionForTests(cookieValue: string, payload: JwtPayload): void {
  sessionPayloadCache.set(cookieValue, { expiresAt: Date.now() + 60_000, payload });
}

/** Test seam: empty both authentication caches. */
export function _resetAuthCachesForTests(): void {
  sessionPayloadCache.clear();
  tokenUserCache.clear();
}

/** Test seam: whether a session-cache entry is present. */
export function _hasCachedSessionForTests(cookieValue: string): boolean {
  return sessionPayloadCache.has(cookieValue);
}

type BridgeOutcome = { payload: JwtPayload } | { status: 401 | 403; code: string; message: string };

const MCP_ROLES: readonly string[] = PLATFORM_ROLES;

/**
 * Authenticate an MCP tool call that the bridge made in-process (`lib/mcp/bridge.ts`).
 *
 * Reached only when the request carries the bridge header, in whatever form, and from there it
 * never falls through to the PAT, API-JWT or session paths: a call that claims to be bridged is
 * either a good bridged call or refused. In order:
 *
 * 1. the header must be exactly this process's per-boot secret (else 403);
 * 2. the route must declare `config.mcpScope` (else 403);
 * 3. the credential must be an `Authorization: Bearer` MCP access token, not a PAT (else 401);
 * 4. the shared MCP verifier must accept it, which re-reads consent, client and user (else 401);
 * 5. its effective scopes must cover the route's `mcpScope` (else 403 `INSUFFICIENT_SCOPE`).
 *
 * The caller is the verified token's user, with their current role, less platform `ADMIN` on every
 * route outside the admin tier (`withoutPlatformAdmin`, as for a scoped personal access token).
 */
async function authenticateBridgedCall(
  request: FastifyRequest,
  headerValue: unknown
): Promise<BridgeOutcome> {
  const bridge = request.server.mcpBridge;
  if (!bridge?.accepts(headerValue)) {
    return { code: 'FORBIDDEN', message: 'Invalid bridge credentials', status: 403 };
  }
  const mcpScope = request.routeOptions.config.mcpScope;
  if (mcpScope !== 'read' && mcpScope !== 'write' && mcpScope !== 'admin') {
    return { code: 'FORBIDDEN', message: 'This route is not available to MCP', status: 403 };
  }
  const authHeader = request.headers.authorization;
  const token =
    typeof authHeader === 'string' ? authHeader.match(/^Bearer (\S+)$/)?.[1] : undefined;
  if (!token || token.startsWith(PAT_PREFIX)) {
    return { code: 'TOKEN_INVALID', message: 'Invalid token', status: 401 };
  }
  const authInfo = await bridge.verify(token);
  const { userId, role, consentId } = authInfo?.extra ?? {};
  if (
    !authInfo ||
    typeof userId !== 'string' ||
    typeof consentId !== 'string' ||
    typeof role !== 'string' ||
    !MCP_ROLES.includes(role)
  ) {
    return { code: 'TOKEN_INVALID', message: 'Invalid token', status: 401 };
  }
  const needed =
    mcpScope === 'write'
      ? MCP_SCOPE_WRITE
      : mcpScope === 'admin'
        ? MCP_SCOPE_ADMIN
        : MCP_SCOPE_READ;
  if (!authInfo.scopes.includes(needed)) {
    return {
      code: 'INSUFFICIENT_SCOPE',
      message: `This call needs the ${needed} scope`,
      status: 403,
    };
  }
  request.mcpBridge = { clientId: authInfo.clientId, consentId, scopes: authInfo.scopes };
  if (mcpScope !== 'admin') {
    request.platformAdminWithheld = true;
  }
  const now = Math.floor(Date.now() / 1000);
  return {
    payload: {
      exp: authInfo.expiresAt ?? now + 60,
      iat: now,
      // Like a scoped personal access token, an MCP token carries no platform-admin standing: a
      // leaked token of an administrator reads and writes only what a member of the same teams
      // could. The one exception is the admin tier (`mcpScope: 'admin'`), which a token reaches
      // only with `mcp:admin`, consented to separately, and whose routes are the operator's.
      role: (mcpScope === 'admin' ? role : withoutPlatformAdmin(role)) as PlatformRole,
      sub: userId,
    },
  };
}

/**
 * Whether a route guarded by these options may admit a service principal at all. A principal
 * holds no role and passes no capability, so only a route that declares neither a capability nor
 * a handler check can opt in.
 */
export function serviceAdmissible(options: RBACOptions): boolean {
  return !options.capability && !options.handlerChecked?.length;
}

/**
 * The options a `requireAuth` hook was built with, so route registration can read them. A hook
 * that wraps `requireAuth` must carry the options it falls back to under this key too, or the
 * registration check below cannot see the role it enforces.
 */
export const RBAC_OPTIONS = Symbol('requireAuth options');

/**
 * Refuse, at registration, a route that opts in to service tokens behind a role a principal
 * cannot hold. Without this the route would register and answer every service call with 403,
 * which reads as a working opt-in in review.
 */
export function assertServiceScopesAdmissible(routeOptions: {
  url?: string;
  config?: {
    serviceScopes?: readonly string[];
    orchestrationToken?: string;
    campaignToken?: string;
  };
  onRequest?: unknown;
  preValidation?: unknown;
  preHandler?: unknown;
}): void {
  const url = routeOptions.url ?? '?';
  const serviceScopes = !!routeOptions.config?.serviceScopes?.length;
  const campaignToken = !!routeOptions.config?.campaignToken;
  const orchestrationToken = !!routeOptions.config?.orchestrationToken || campaignToken;
  if (!serviceScopes && !orchestrationToken) {
    return;
  }
  const hooks = [
    routeOptions.onRequest,
    routeOptions.preValidation,
    routeOptions.preHandler,
  ].flatMap((phase) => (Array.isArray(phase) ? phase : phase ? [phase] : []));
  for (const hook of hooks) {
    const options = (hook as { [RBAC_OPTIONS]?: RBACOptions })[RBAC_OPTIONS];
    // A service principal, and the principal an orchestration token resolves to, is admitted
    // before any capability runs and can never pass `can()`. A route that names a capability
    // beside either would look guarded and be closed to the machine, or worse, open to it.
    const named = options?.capability ?? options?.handlerChecked?.[0];
    if (named) {
      throw new Error(
        `Route ${url} declares ${serviceScopes ? 'serviceScopes' : campaignToken ? 'a campaign token' : 'an orchestration token'} and the capability ${named}: a principal is judged by its scopes, never by a capability`
      );
    }
    if (serviceScopes && options && !serviceAdmissible(options)) {
      throw new Error(
        `Route ${url} declares serviceScopes behind a role a service principal cannot hold`
      );
    }
  }
}

const AUTHZ_PRIORITY: readonly AuthzKind[] = [
  'capability',
  'handler-checked',
  'service',
  'authenticated',
];

/**
 * How a route is authorized, from its `requireAuth` options: `capability` (declares one),
 * `handler-checked` (the handler checks), `service` (declares `serviceScopes`),
 * `authenticated` (a bare `requireAuth()`). `undefined` when the route has
 * no `requireAuth` hook; such a route is `public` only if it says so in `config.authz`.
 */
export function authzKindOf(routeOptions: {
  config?: { authz?: AuthzKind; serviceScopes?: readonly string[] };
  onRequest?: unknown;
  preHandler?: unknown;
  preValidation?: unknown;
}): AuthzKind | undefined {
  const hooks = [
    routeOptions.onRequest,
    routeOptions.preValidation,
    routeOptions.preHandler,
  ].flatMap((phase) => (Array.isArray(phase) ? phase : phase ? [phase] : []));
  const kinds = new Set<AuthzKind>();
  for (const hook of hooks) {
    const options = (hook as { [RBAC_OPTIONS]?: RBACOptions })[RBAC_OPTIONS];
    if (!options) {
      continue;
    }
    if (options.capability) {
      kinds.add('capability');
    } else if (options.handlerChecked?.length) {
      kinds.add('handler-checked');
    } else if (routeOptions.config?.serviceScopes?.length) {
      kinds.add('service');
    } else {
      kinds.add('authenticated');
    }
  }
  return AUTHZ_PRIORITY.find((kind) => kinds.has(kind));
}

/**
 * `onRoute` hook: record `config.authz` from the route's hooks. A route with no `requireAuth` hook
 * keeps whatever it declared, which is `'public'` or nothing.
 */
export function annotateAuthz(routeOptions: {
  config?: {
    authz?: AuthzKind;
    handlerChecked?: readonly CapabilityKey[];
    serviceScopes?: readonly string[];
  };
  onRequest?: unknown;
  preHandler?: unknown;
  preValidation?: unknown;
}): void {
  const kind = authzKindOf(routeOptions);
  if (kind) {
    const handlerChecked = [
      routeOptions.onRequest,
      routeOptions.preValidation,
      routeOptions.preHandler,
    ]
      .flatMap((phase) => (Array.isArray(phase) ? phase : phase ? [phase] : []))
      .flatMap(
        (hook) => (hook as { [RBAC_OPTIONS]?: RBACOptions })[RBAC_OPTIONS]?.handlerChecked ?? []
      );
    routeOptions.config = {
      ...routeOptions.config,
      authz: kind,
      ...(handlerChecked.length ? { handlerChecked } : {}),
    };
  }
}

/** `onRoute` hook: a `handler-checked` route gets the `onSend` backstop. */
export function appendHandlerCheckedBackstop(routeOptions: {
  config?: { authz?: AuthzKind };
  onSend?: unknown;
}): void {
  if (routeOptions.config?.authz !== 'handler-checked') {
    return;
  }
  const own = routeOptions.onSend;
  routeOptions.onSend = [...(Array.isArray(own) ? own : own ? [own] : []), assertHandlerChecked];
}

/**
 * Admit a service principal's token to this route, or refuse it. Secure by default: a route that
 * declares no `config.serviceScopes` answers 401 `SERVICE_TOKEN_NOT_ALLOWED`, whatever the token
 * carries — so a new route is closed to machines until it opts in. A route that does declare them
 * needs every one on the token (else 403 `INSUFFICIENT_SCOPE`). Platform `ADMIN`,
 * or any team or organization role, refuses a principal outright: it holds no role to check
 * (and `assertServiceScopesAdmissible` refuses such a route at registration).
 *
 * The principal is set on `request.principal` and `request.user` stays unset, so a handler that
 * reads the user cannot mistake a machine for a person.
 */
async function admitServicePrincipal(
  request: FastifyRequest,
  reply: FastifyReply,
  principal: ServicePrincipalCaller,
  options: RBACOptions
) {
  const required = request.routeOptions.config?.serviceScopes;
  if (!required || required.length === 0) {
    return reply.status(401).send({
      error: {
        code: 'SERVICE_TOKEN_NOT_ALLOWED',
        message: 'This route does not accept service principal tokens',
      },
    });
  }
  const missing = required.filter((scope) => !principal.scopes.includes(scope));
  if (missing.length > 0) {
    return reply.status(403).send({
      error: {
        code: 'INSUFFICIENT_SCOPE',
        message: `This call needs the ${missing.join(', ')} scope`,
      },
    });
  }
  if (!serviceAdmissible(options)) {
    return reply.status(403).send({
      error: {
        code: 'FORBIDDEN',
        message: 'This route needs a role a service principal cannot hold',
      },
    });
  }
  request.principal = principal;
  request.authMethod = 'service';
  // A principal's runs use the platform credential, so the gate has nothing of its own to judge;
  // it is resolved anyway so a handler shared with people reads the same value it would for them.
  const gate = await resolveRepoAccessGateOrLastKnown();
  request.repoAccessGate = gate ?? { mode: 'off', staleAfterHours: 0 };
}

type AssistantRefusal = { status: 400 | 401 | 403 | 503; code: string; message: string };

/**
 * Authenticate the in-app assistant, acting for the user its token names. In order:
 *
 * 1. the token's signature, audience, expiry and shape (else 401);
 * 2. its user is active, and the payload carries the user's current role (else 401);
 * 2a. its conversation is still open and is that user's (else 401), so closing a conversation
 *    revokes every token minted for it;
 * 3. `assistant.enabled` is on (else 403 `ASSISTANT_DISABLED`; 503 if it cannot be read, so the
 *    switch fails closed);
 * 4. `assistantPolicy.ts` admits this route (else 403 `ASSISTANT_NOT_ALLOWED`).
 *
 * Then the route's own role checks run on the user as for any other credential. A `confirm` route
 * also needs the user's confirmation of this exact request, which can only be checked once the body
 * is parsed: here if `requireAuth` runs that late, else in {@link checkAssistantGrantOnceParsed}.
 */
async function admitAssistant(
  request: FastifyRequest,
  token: string
): Promise<{ payload: JwtPayload } | AssistantRefusal> {
  let claims: { sub: string; conversationId: string };
  try {
    claims = request.server.auth.verifyAssistantTokenClaims(token);
  } catch (err: unknown) {
    return { code: 'TOKEN_INVALID', message: bearerRejectionMessage(err), status: 401 };
  }
  const user = await loadTokenUser(request.server.prisma, claims.sub).catch((err: unknown) => {
    throw new TokenUserLookupError(err);
  });
  if (!user?.isActive) {
    return { code: 'TOKEN_INVALID', message: new TokenUserRevokedError().message, status: 401 };
  }
  const conversation = await request.server.prisma.assistantConversation
    .findFirst({
      select: { id: true },
      where: { closedAt: null, id: claims.conversationId, userId: claims.sub },
    })
    .catch((err: unknown) => {
      throw new TokenUserLookupError(err);
    });
  if (!conversation) {
    return {
      code: 'TOKEN_INVALID',
      message: 'The conversation this assistant token was issued for is closed',
      status: 401,
    };
  }
  let enabled: boolean;
  try {
    enabled = await resolveSetting('assistant.enabled');
  } catch (err: unknown) {
    request.log.error({ err }, 'assistant.enabled could not be read; refusing the assistant');
    return { code: 'ASSISTANT_UNAVAILABLE', message: 'The assistant is unavailable', status: 503 };
  }
  if (!enabled) {
    return {
      code: 'ASSISTANT_DISABLED',
      message: 'The in-app assistant is turned off',
      status: 403,
    };
  }
  const access = assistantAccess(request.method, request.routeOptions.url);
  if (access === 'never') {
    return {
      code: 'ASSISTANT_NOT_ALLOWED',
      message: 'The assistant may not call this route',
      status: 403,
    };
  }
  const now = Math.floor(Date.now() / 1000);
  const payload: JwtPayload = {
    exp: now + 60,
    iat: now,
    role: user.role,
    ...(user.slackId ? { slackId: user.slackId } : {}),
    sub: claims.sub,
  };
  // `requireAuth` can run twice on one request (a plugin-wide hook and the route's own). The first
  // admission stands, so a confirmation it already spent is not looked for again.
  request.assistant ??= { access, conversationId: claims.conversationId };
  if (
    request.assistant.access === 'confirm' &&
    request.assistantBodyDigest !== undefined &&
    !request.assistant.actionId
  ) {
    const refusal = await spendConfirmation(request, request.assistant, payload.sub);
    if (refusal) {
      return refusal;
    }
  }
  return { payload };
}

/**
 * The last `preHandler` on every route: an assistant admitted to a `confirm` route must have spent a
 * confirmation by now, whichever hook admitted it. The spend itself happens earlier
 * ({@link checkAssistantGrantOnceParsed}, or `admitAssistant` when `requireAuth` runs after parsing);
 * this guarantees no handler runs an unconfirmed write if that wiring is ever changed.
 */
async function refuseUnspentAssistantWrite(request: FastifyRequest, reply: FastifyReply) {
  if (request.assistant?.access === 'confirm' && !request.assistant.actionId) {
    return reply.status(403).send({
      error: {
        code: 'ASSISTANT_CONFIRMATION_REQUIRED',
        message: "This change needs the user's confirmation first",
      },
    });
  }
}

/** Append {@link refuseUnspentAssistantWrite} after a route's own `preHandler`s. */
export function appendAssistantBackstop(routeOptions: { preHandler?: unknown }): void {
  const own = routeOptions.preHandler;
  routeOptions.preHandler = [
    ...(Array.isArray(own) ? own : own ? [own] : []),
    refuseUnspentAssistantWrite,
  ];
}

/** Never equal to a digest, so a body that cannot be canonicalized matches no confirmation. */
const UNREADABLE_BODY = 'unreadable';

/**
 * Global `preValidation` hook: the first point at which the body is parsed and not yet rewritten by
 * the route's schema. Records the request's digest for any request carrying an assistant token, and
 * spends the confirmation when `requireAuth` has already admitted the assistant to a `confirm` route.
 */
async function checkAssistantGrantOnceParsed(request: FastifyRequest, reply: FastifyReply) {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith(`Bearer ${ASSISTANT_TOKEN_PREFIX}`)) {
    return;
  }
  try {
    request.assistantBodyDigest = assistantActionDigest({
      body: request.body,
      method: request.method,
      url: request.url,
    });
  } catch {
    request.assistantBodyDigest = UNREADABLE_BODY;
  }
  // Before any confirmation is spent: a refused field is refused whatever the user confirmed.
  const refusedFields = assistantRefusedBodyFields(
    request.method,
    request.routeOptions.url,
    request.body
  );
  if (refusedFields.length > 0) {
    return reply.status(403).send({
      error: {
        code: 'ASSISTANT_NOT_ALLOWED',
        message: assistantRefusedFieldsMessage(refusedFields),
      },
    });
  }
  const assistant = request.assistant;
  if (assistant?.access !== 'confirm' || assistant.actionId || !request.user) {
    return;
  }
  const refusal = await spendConfirmation(request, assistant, request.user.sub);
  if (refusal) {
    return reply
      .status(refusal.status)
      .send({ error: { code: refusal.code, message: refusal.message } });
  }
}

/**
 * Spend the confirmed action named by the `x-assistant-action` header on this request. The row must
 * be the user's, from this conversation, confirmed and unexpired; it is marked `EXECUTED` in the same
 * statement that checks that, so two requests cannot both spend it. A request whose digest differs
 * from the confirmed one still spends it and is refused: a confirmation authorizes one attempt.
 */
async function spendConfirmation(
  request: FastifyRequest,
  assistant: AssistantCaller,
  userId: string
): Promise<AssistantRefusal | null> {
  const actionId = request.headers[ASSISTANT_ACTION_HEADER];
  if (typeof actionId !== 'string' || !UUID_RE.test(actionId)) {
    return {
      code: 'ASSISTANT_CONFIRMATION_REQUIRED',
      message: "This change needs the user's confirmation first",
      status: 403,
    };
  }
  const now = new Date();
  const prisma = request.server.prisma;
  const spent = await prisma.assistantAction.updateMany({
    data: { executedAt: now, status: 'EXECUTED' },
    where: {
      conversationId: assistant.conversationId,
      expiresAt: { gt: now },
      id: actionId,
      status: 'CONFIRMED',
      userId,
    },
  });
  if (spent.count !== 1) {
    return {
      code: 'ASSISTANT_CONFIRMATION_INVALID',
      message: 'No confirmed, unexpired action matches this request',
      status: 403,
    };
  }
  const row = await prisma.assistantAction.findUnique({
    select: { digest: true },
    where: { id: actionId },
  });
  if (row?.digest !== request.assistantBodyDigest) {
    return {
      code: 'ASSISTANT_CONFIRMATION_MISMATCH',
      message: 'This request differs from the change the user confirmed',
      status: 403,
    };
  }
  assistant.actionId = actionId;
  return null;
}

type OrchestrationRefusal = { status: 401 | 403 | 503; code: string; message: string };

/**
 * Admit an orchestration token (`@auto-swe/shared/lib/orchestrationTokenKey`: HMAC, key version,
 * claim and lifetime checks, else 401). The token names only an orchestration; who acts is read
 * from the orchestration's row. In order: the route declares `config.orchestrationToken` (else
 * 403); the route's `:id` is the orchestration the token names (else 403); the orchestration is
 * ACTIVE or WAITING (else 401, so ending an orchestration revokes its tokens); its launcher is
 * still active (a person) or enabled and still holding `runs:agent` (a principal). The request
 * then acts as the launcher, with their current role, like any other credential, less platform
 * `ADMIN` when the orchestration was launched without it (`launchedWithoutPlatformAdmin`) or its
 * root work request, which records that, is missing.
 */
async function admitOrchestrationToken(
  request: FastifyRequest,
  token: string
): Promise<{ payload: JwtPayload } | { principal: ServicePrincipalCaller } | OrchestrationRefusal> {
  const verified = verifyOrchestrationToken(token);
  if (!verified.ok) {
    return {
      code: 'TOKEN_INVALID',
      message: verified.reason === 'expired' ? 'Orchestration token expired' : 'Invalid token',
      status: 401,
    };
  }
  const claims = { orchestrationId: verified.orchestrationId };
  const mode = request.routeOptions.config?.orchestrationToken;
  if (!mode) {
    return {
      code: 'ORCHESTRATION_TOKEN_NOT_ALLOWED',
      message: 'This route does not accept an orchestration token',
      status: 403,
    };
  }
  const routeId = (request.params as Record<string, string> | undefined)?.id;
  if (routeId !== claims.orchestrationId) {
    return {
      code: 'ORCHESTRATION_TOKEN_NOT_ALLOWED',
      message: 'This token was issued for a different orchestration',
      status: 403,
    };
  }
  const prisma = request.server.prisma;
  const orchestration = await prisma.orchestration
    .findFirst({
      select: {
        launchedById: true,
        serviceId: true,
        status: true,
        workRequest: { select: { payload: true } },
      },
      where: { id: claims.orchestrationId },
    })
    .catch((err: unknown) => {
      throw new TokenUserLookupError(err);
    });
  if (
    !orchestration ||
    (orchestration.status !== 'ACTIVE' && orchestration.status !== 'WAITING') ||
    (!orchestration.serviceId && !orchestration.launchedById)
  ) {
    return {
      code: 'TOKEN_INVALID',
      message: 'The orchestration this token was issued for has ended',
      status: 401,
    };
  }
  request.orchestration = { orchestrationId: claims.orchestrationId };
  const serviceId = orchestration.serviceId;
  if (serviceId) {
    const sp = await prisma.servicePrincipal
      .findUnique({
        select: {
          connectionIds: true,
          disabledAt: true,
          id: true,
          name: true,
          team: { select: { isActive: true, organization: { select: { isActive: true } } } },
          teamId: true,
          templateIds: true,
        },
        where: { id: serviceId },
      })
      .catch((err: unknown) => {
        throw new TokenUserLookupError(err);
      });
    // The same standing PAT admission requires: principal enabled, team and organization active.
    if (!sp || sp.disabledAt || !sp.team.isActive || !sp.team.organization.isActive) {
      return { code: 'TOKEN_INVALID', message: 'The launching principal is disabled', status: 401 };
    }
    // Re-checked at every admission: the orchestration token carries no scope of its own, so the
    // principal must still hold a live token with `runs:agent` (a revoked or expired one, or one
    // whose scope was dropped, ends the orchestration's authority to act). The token must be
    // unrevoked, unexpired and carry an expiry, as PAT admission requires (a service token with
    // none is refused, never treated as eternal). The model stores no token id, so ANY of the
    // principal's runs:agent tokens that satisfies this keeps the orchestration alive, not
    // necessarily the one that launched it.
    const holdsScope = await prisma.apiToken
      .findFirst({
        select: { id: true },
        where: {
          expiresAt: { gt: new Date() },
          revokedAt: null,
          scopes: { has: 'runs:agent' },
          servicePrincipalId: serviceId,
        },
      })
      .catch((err: unknown) => {
        throw new TokenUserLookupError(err);
      });
    if (!holdsScope) {
      return {
        code: 'TOKEN_INVALID',
        message: 'The launching principal no longer holds the runs:agent scope',
        status: 401,
      };
    }
    return {
      principal: {
        connectionIds: sp.connectionIds,
        kind: 'service',
        name: sp.name,
        scopes: ['runs:agent'],
        servicePrincipalId: sp.id,
        teamId: sp.teamId,
        templateIds: sp.templateIds,
        tokenId: `orchestration:${claims.orchestrationId}`,
      },
    };
  }
  const user = await loadTokenUser(prisma, orchestration.launchedById as string).catch(
    (err: unknown) => {
      throw new TokenUserLookupError(err);
    }
  );
  if (!user?.isActive) {
    return { code: 'TOKEN_INVALID', message: new TokenUserRevokedError().message, status: 401 };
  }
  // An orchestration launched by a credential without platform-admin standing (an MCP token, a
  // scoped personal access token) never acts with it: the launcher's current role, less `ADMIN`.
  // Without the flag (a session or full-access token launched it) the current role stands. The
  // flag lives on the root work request; with that row gone nothing says how the orchestration
  // was launched, so it fails closed and acts without the standing too.
  const withheld =
    !orchestration.workRequest || launchedWithoutPlatformAdmin(orchestration.workRequest.payload);
  if (withheld) {
    request.platformAdminWithheld = true;
  }
  const now = Math.floor(Date.now() / 1000);
  return {
    payload: {
      exp: now + 60,
      iat: now,
      role: withheld ? withoutPlatformAdmin(user.role) : user.role,
      ...(user.slackId ? { slackId: user.slackId } : {}),
      sub: orchestration.launchedById as string,
    },
  };
}

type CampaignRefusal = { status: 401 | 403; code: string; message: string };

/**
 * Admit a campaign token (`@auto-swe/shared/lib/campaignTokenKey`: HMAC, key version, claim and
 * lifetime checks, else 401). The token names a campaign, a target and one call, and nothing about
 * who acts: the route reads the launcher from the campaign's row. In order: the route declares
 * `config.campaignToken` for exactly the token's call (else 403); the route's `:id` and `:targetId`
 * are the campaign and target the token names (else 403). No database read: whether the campaign is
 * still active is the route's decision, which answers with a coded refusal the worker can act on.
 */
function admitCampaignToken(
  request: FastifyRequest,
  token: string
): { campaignCall: NonNullable<FastifyRequest['campaignCall']> } | CampaignRefusal {
  const verified = verifyCampaignToken(token);
  if (!verified.ok) {
    return {
      code: 'TOKEN_INVALID',
      message: verified.reason === 'expired' ? 'Campaign token expired' : 'Invalid token',
      status: 401,
    };
  }
  const declared = request.routeOptions.config?.campaignToken;
  if (!declared || declared !== verified.call) {
    return {
      code: 'CAMPAIGN_TOKEN_NOT_ALLOWED',
      message: 'This route does not accept this campaign token',
      status: 403,
    };
  }
  const params = (request.params as Record<string, string> | undefined) ?? {};
  if (
    !params.id ||
    !params.targetId ||
    !campaignTokenMatches(verified, {
      call: declared,
      campaignId: params.id,
      targetId: params.targetId,
    })
  ) {
    return {
      code: 'CAMPAIGN_TOKEN_NOT_ALLOWED',
      message: 'This token was issued for a different campaign target',
      status: 403,
    };
  }
  return {
    campaignCall: {
      call: verified.call,
      campaignId: verified.campaignId,
      targetId: verified.targetId,
    },
  };
}

export function requireAuth(options: RBACOptions = {}) {
  for (const key of [options.capability, ...(options.handlerChecked ?? [])]) {
    if (key !== undefined && !isCapabilityKey(key)) {
      throw new Error(`requireAuth names the unknown capability '${key}'`);
    }
  }
  if (options.capability && options.handlerChecked?.length) {
    throw new Error('requireAuth takes a capability or handlerChecked, not both');
  }
  const hook = async (request: FastifyRequest, reply: FastifyReply) => {
    const authHeader = request.headers.authorization;
    let payload: JwtPayload | null = null;
    let method: AuthMethod = 'session';

    // Path 0: an MCP tool call made in-process by the bridge. Checked first, and by presence of
    // the header rather than by its value, so no malformed or wrong value can fall through to
    // the paths below.
    const bridgeHeader = request.headers[MCP_BRIDGE_HEADER];
    if (bridgeHeader !== undefined) {
      const outcome = await authenticateBridgedCall(request, bridgeHeader);
      if ('status' in outcome) {
        return reply
          .status(outcome.status)
          .send({ error: { code: outcome.code, message: outcome.message } });
      }
      payload = outcome.payload;
      method = 'mcp';
    }
    // Path 1: Authorization: Bearer <assistant token, PAT or JWT>
    else if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      if (token.startsWith(CAMPAIGN_TOKEN_PREFIX)) {
        const outcome = admitCampaignToken(request, token);
        if ('status' in outcome) {
          return reply
            .status(outcome.status)
            .send({ error: { code: outcome.code, message: outcome.message } });
        }
        // Like a service principal: no `request.user`, so every handler that reads the user is
        // closed to it and only a route that declares `config.campaignToken` is reached at all.
        request.campaignCall = outcome.campaignCall;
        request.authMethod = 'campaign';
        // The worker has no request token for the GitHub permission gate to judge; the attempt
        // route asks GitHub for the launcher's push permission live instead.
        request.repoAccessGate = { mode: 'off', staleAfterHours: 0 };
        return;
      }
      if (token.startsWith(ORCHESTRATION_TOKEN_PREFIX)) {
        const outcome = await admitOrchestrationToken(request, token);
        if ('status' in outcome) {
          return reply
            .status(outcome.status)
            .send({ error: { code: outcome.code, message: outcome.message } });
        }
        if ('principal' in outcome) {
          request.principal = outcome.principal;
          request.authMethod = 'orchestration';
          const gate = await resolveRepoAccessGateOrLastKnown();
          request.repoAccessGate = gate ?? { mode: 'off', staleAfterHours: 0 };
          return;
        }
        payload = outcome.payload;
        method = 'orchestration';
      } else if (token.startsWith(ASSISTANT_TOKEN_PREFIX)) {
        const outcome = await admitAssistant(request, token);
        if ('status' in outcome) {
          return reply
            .status(outcome.status)
            .send({ error: { code: outcome.code, message: outcome.message } });
        }
        payload = outcome.payload;
        method = 'assistant';
      } else {
        try {
          if (token.startsWith(PAT_PREFIX)) {
            const resolved = await verifyPatPayload(request, token);
            if ('principal' in resolved) {
              return admitServicePrincipal(request, reply, resolved.principal, options);
            }
            if (resolved.scopes.length > 0) {
              const verdict = admitScopedPat(resolved.scopes, {
                gate: options,
                method: request.method,
                serviceScopes: request.routeOptions.config?.serviceScopes,
                url: request.routeOptions.url,
              });
              if (!verdict.ok) {
                return reply.status(403).send({
                  error: {
                    code: verdict.code,
                    details: { acceptedScopes: verdict.acceptedScopes },
                    message: verdict.message,
                  },
                });
              }
            }
            if (resolved.scopes.length > 0) {
              request.patScopes = resolved.scopes;
              request.platformAdminWithheld = true;
            }
            payload = resolved.user;
            method = 'pat';
          } else {
            payload = await request.server.auth.verifyAccessToken(token);
            method = 'jwt';
          }
        } catch (err: unknown) {
          if (err instanceof PatAuthError) {
            return reply.status(401).send({ error: { code: err.code, message: err.message } });
          }
          // A failed user or token lookup is an outage, not a verdict on the
          // caller, and its message is internal: surface it as a server error,
          // not a 401 a client would treat as "sign in again".
          if (err instanceof TokenUserLookupError || err instanceof ApiTokenLookupError) {
            throw err;
          }
          if (!(err instanceof jwt.JsonWebTokenError || err instanceof TokenUserRevokedError)) {
            request.log.warn({ err }, 'bearer token rejected by an unexpected error');
          }
          return reply.status(401).send({
            error: { code: 'TOKEN_INVALID', message: bearerRejectionMessage(err) },
          });
        }
      }
    } else {
      // Path 2: better-auth session cookie — browser path that doesn't carry
      // an Authorization header. Letting requests authenticate purely on the
      // session cookie removes the need for the /api/v1/auth/session-token
      // JWT bridge in the long run.
      try {
        payload = await verifyBetterAuthSession(request);
      } catch (err) {
        request.log.warn({ err }, 'better-auth session check failed');
      }
    }

    if (!payload) {
      return reply.status(401).send({
        error: { code: 'UNAUTHORIZED', message: 'Missing or invalid credentials' },
      });
    }
    request.user = payload;
    request.authMethod = method;

    // A failure to read the gate must not fail the request, but it must not
    // silently disable enforcement either — that would allow launches that were
    // being refused a second earlier, invisibly to the person it lets through.
    // The resolver falls back to the last value this process read; only a
    // process that has never managed to read it falls all the way to `off`,
    // and such a process has nothing to enforce yet.
    const gate = await resolveRepoAccessGateOrLastKnown();
    if (!gate) {
      request.log.warn('repo access gate config has never been readable; treating as off');
    }
    request.repoAccessGate = gate ?? { mode: 'off', staleAfterHours: 0 };

    // Capability check, when the route declares one.
    const refused = await enforceCapability(request, reply, payload, options);
    if (refused) {
      return refused;
    }
  };
  return Object.assign(hook, { [RBAC_OPTIONS]: options });
}
