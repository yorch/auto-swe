import { CATALOG, type CapabilityKey } from '@auto-swe/shared/permissions';
import { PERSONAL_TOKEN_SCOPES } from '@auto-swe/shared/types/api';
import { assistantAccess, policyKey } from './assistantPolicy.js';

/**
 * Admission of a scoped personal access token to one route.
 *
 * A person's token with no scopes acts with its owner's full access and never reaches this. A token
 * with any scope is admitted only where one of them applies, and is refused everywhere else, so a
 * route that never opted in stays closed to it:
 *
 * - a `runs:*` scope admits a route whose `config.serviceScopes` it covers — every scope the route
 *   declares, as for a service principal's token;
 * - `read` admits a GET (or HEAD) that `assistantPolicy.ts` marks `read` — a GET the in-app
 *   assistant may call freely; token and secret listings, event streams, bulk exports and OAuth
 *   redirects are `never` there — and that a regular member could call (`readScopeAdmits`).
 *   A route gated by a platform-scoped capability is an administrator's, so `read` refuses it.
 *
 * Admission only narrows: the route's capability check and the handler's own checks still run on
 * the owner afterwards, and a scoped token never exercises a platform-scoped capability there either
 * (`lib/authz.ts`). A stored scope this build does not know grants nothing, but still makes the
 * token scoped — it never falls back to full access.
 */

const KNOWN: ReadonlySet<string> = new Set(PERSONAL_TOKEN_SCOPES);

export type ScopedPatVerdict =
  | { ok: true }
  | {
      ok: false;
      code: 'INSUFFICIENT_SCOPE' | 'SCOPED_TOKEN_NOT_ALLOWED';
      message: string;
      /** What would admit the call: any one entry, e.g. `runs:read` or `read`. Empty when nothing would. */
      acceptedScopes: string[];
    };

/** The capabilities a route's `requireAuth` declares: its own options. */
export interface RouteGate {
  capability?: CapabilityKey;
  handlerChecked?: readonly CapabilityKey[];
}

/**
 * GET routes that declare no capability (a bare `requireAuth()`, or `serviceScopes` alone) and that
 * `read` admits. Such a route carries no metadata saying whether its handler serves only
 * administrators, so it is closed to `read` until it is listed here: each entry was reviewed as a
 * route a regular member may call, whose handler narrows what it returns to the caller's own teams,
 * repositories or runs. A new route without a capability is therefore refused to `read` by
 * default. `patScopes.test.ts` fails on an entry that names no such route.
 */
export const READ_SCOPE_MEMBER_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/v1/agent-runs/agents',
  'GET /api/v1/agent-runs/limits',
  'GET /api/v1/assistant/actions/:id',
  'GET /api/v1/assistant/api-catalog',
  'GET /api/v1/assistant/status',
  'GET /api/v1/automations',
  'GET /api/v1/automations/events',
  'GET /api/v1/automations/events/:id/fires',
  'GET /api/v1/campaigns',
  'GET /api/v1/campaigns/:id',
  'GET /api/v1/epics',
  'GET /api/v1/epics/:workflowId',
  'GET /api/v1/human-steps',
  'GET /api/v1/human-steps/:id',
  'GET /api/v1/knowledge',
  'GET /api/v1/knowledge-bases',
  'GET /api/v1/knowledge-bases/:id',
  'GET /api/v1/knowledge/:id',
  'GET /api/v1/knowledge/permissions',
  'GET /api/v1/knowledge/search',
  'GET /api/v1/lessons',
  'GET /api/v1/lessons/search',
  'GET /api/v1/me/join-requests',
  'GET /api/v1/me/permissions',
  'GET /api/v1/me/preferences',
  'GET /api/v1/me/summary',
  'GET /api/v1/orchestrations',
  'GET /api/v1/orchestrations/:id',
  'GET /api/v1/orchestrations/:id/messages',
  'GET /api/v1/orchestrations/connections',
  'GET /api/v1/orchestrations/defaults',
  'GET /api/v1/platform/config/settings',
  'GET /api/v1/platform/model-catalog',
  'GET /api/v1/platform/model-catalog/role-pricing',
  'GET /api/v1/platform/organizations',
  'GET /api/v1/platform/slack-channels',
  'GET /api/v1/platform/slack-channels/:id',
  'GET /api/v1/platform/slack-channels/:id/audit',
  'GET /api/v1/platform/slack-channels/:id/budget',
  'GET /api/v1/platform/slack-channels/:id/memory',
  'GET /api/v1/platform/slack-channels/:id/open-items',
  'GET /api/v1/platform/tool-catalog',
  'GET /api/v1/platform/usage/scopes',
  'GET /api/v1/pr-evaluations',
  'GET /api/v1/pr-evaluations/:id',
  'GET /api/v1/pr-evaluations/engagement',
  'GET /api/v1/pull-requests',
  'GET /api/v1/pull-requests/:id/cockpit',
  'GET /api/v1/pull-requests/outcomes',
  'GET /api/v1/pull-requests/review-time',
  'GET /api/v1/reports/automations',
  'GET /api/v1/reports/delivery',
  'GET /api/v1/reports/hitl',
  'GET /api/v1/reports/quality',
  'GET /api/v1/repositories',
  'GET /api/v1/repositories/:id',
  'GET /api/v1/repositories/:id/dependencies',
  'GET /api/v1/repositories/:id/knowledge-bases/effective',
  'GET /api/v1/repositories/:id/onboarding-pr/:workflowId',
  'GET /api/v1/repositories/:id/pr-evaluation',
  'GET /api/v1/repositories/:id/review-routing',
  'GET /api/v1/repositories/:id/setup/eval-datasets',
  'GET /api/v1/repositories/dependencies/unresolved',
  'GET /api/v1/repositories/github/available',
  'GET /api/v1/review-presets',
  'GET /api/v1/run-plans',
  'GET /api/v1/run-plans/:id',
  'GET /api/v1/run-plans/jobs/:jobId',
  'GET /api/v1/scheduled-work-requests',
  'GET /api/v1/teams',
  'GET /api/v1/teams/:id/knowledge-bases/effective',
  'GET /api/v1/teams/:id/overview',
  'GET /api/v1/teams/:teamId/event-endpoints',
  'GET /api/v1/teams/directory',
  'GET /api/v1/teams/directory/organizations',
  'GET /api/v1/tickets',
  'GET /api/v1/work-requests',
  'GET /api/v1/workflow-runs',
  'GET /api/v1/workflow-runs/:id',
  'GET /api/v1/workflow-runs/:id/activity',
  'GET /api/v1/workflow-runs/:id/artifacts/:artifactId',
  'GET /api/v1/workflow-runs/:id/autonomy-decisions',
  'GET /api/v1/workflow-runs/:id/callback-deliveries',
  'GET /api/v1/workflow-runs/:id/effects',
  'GET /api/v1/workflow-runs/:id/eval-results',
  'GET /api/v1/workflow-runs/:id/evidence',
  'GET /api/v1/workflow-runs/:id/lessons',
  'GET /api/v1/workflow-runs/:id/traces',
  'GET /api/v1/workflow-runs/requests',
  'GET /api/v1/workflow-steps/registry',
  'GET /api/v1/workflow-templates',
  'GET /api/v1/workflow-templates/:id',
  'GET /api/v1/workflow-templates/:id/analytics',
  'GET /api/v1/workflow-templates/:id/approval-rules',
  'GET /api/v1/workflow-templates/:id/diff',
  'GET /api/v1/workflow-templates/:id/preflight',
  'GET /api/v1/workflow-templates/:id/runs',
  'GET /api/v1/workflow-templates/:id/versions/:version',
  'GET /api/v1/workflow-templates/analytics',
  'GET /api/v1/workflows',
  'GET /api/v1/workflows/:id',
]);

const isPlatformCapability = (key: CapabilityKey): boolean => CATALOG[key].scope === 'platform';

/**
 * Whether the `read` scope admits this route. The route must be a GET (or HEAD) the assistant
 * policy marks `read`, and a regular member's:
 *
 * - a route-level capability admits it only when the capability is not platform-scoped;
 * - a handler-checked route is admitted when at least one capability it checks is not
 *   platform-scoped (a route that serves a team, an organization or the whole platform by query);
 *   the platform-scoped checks inside it then refuse a scoped token (`lib/authz.ts`);
 * - a route with no capability is admitted only when `READ_SCOPE_MEMBER_ROUTES` lists it.
 *
 * Fail-closed by construction: a new route gated by a platform capability is refused because of
 * the capability, and a new route with none is refused until it is reviewed into the list.
 */
export function readScopeAdmits(
  method: string,
  url: string | undefined,
  gate: RouteGate = {}
): boolean {
  const upper = method.toUpperCase();
  if (!url || (upper !== 'GET' && upper !== 'HEAD') || assistantAccess(upper, url) !== 'read') {
    return false;
  }
  if (gate.capability) {
    return !isPlatformCapability(gate.capability);
  }
  if (gate.handlerChecked?.length) {
    return gate.handlerChecked.some((key) => !isPlatformCapability(key));
  }
  return READ_SCOPE_MEMBER_ROUTES.has(policyKey('GET', url));
}

/** A read the assistant may make that `read` still refuses: an administrator's, or an unreviewed one. */
function beyondReadScope(method: string, url: string | undefined): boolean {
  const upper = method.toUpperCase();
  return (upper === 'GET' || upper === 'HEAD') && assistantAccess(upper, url) === 'read';
}

export function admitScopedPat(
  tokenScopes: readonly string[],
  route: {
    method: string;
    url: string | undefined;
    serviceScopes?: readonly string[];
    gate?: RouteGate;
  }
): ScopedPatVerdict {
  const held = new Set(tokenScopes.filter((s) => KNOWN.has(s)));
  const declared = route.serviceScopes ?? [];
  if (declared.length > 0 && declared.every((s) => held.has(s))) {
    return { ok: true };
  }
  const readable = readScopeAdmits(route.method, route.url, route.gate);
  if (readable && held.has('read')) {
    return { ok: true };
  }
  const alternatives: string[] = [];
  if (declared.length > 0) {
    alternatives.push(declared.join(' and '));
  }
  if (readable) {
    alternatives.push('read');
  }
  if (alternatives.length === 0) {
    return {
      acceptedScopes: [],
      code: 'SCOPED_TOKEN_NOT_ALLOWED',
      message: beyondReadScope(route.method, route.url)
        ? 'The read scope covers only what a regular member can read, and this route is not one of those; use a token with full access'
        : 'This route does not accept a scoped personal access token; use a token with full access',
      ok: false,
    };
  }
  return {
    acceptedScopes: alternatives,
    code: 'INSUFFICIENT_SCOPE',
    message: `This call needs the ${alternatives.join(' or ')} scope, which this token does not carry`,
    ok: false,
  };
}
