import { PERSONAL_TOKEN_SCOPES } from '@auto-swe/shared/types/api';
import { assistantAccess } from './assistantPolicy.js';

/**
 * Admission of a scoped personal access token to one route.
 *
 * A person's token with no scopes acts with its owner's full access and never reaches this. A token
 * with any scope is admitted only where one of them applies, and is refused everywhere else, so a
 * route that never opted in stays closed to it:
 *
 * - a `runs:*` scope admits a route whose `config.serviceScopes` it covers — every scope the route
 *   declares, as for a service principal's token;
 * - `read` admits a GET (or HEAD) that `assistantPolicy.ts` marks `read`: a GET the in-app
 *   assistant may call freely. Token and secret listings, event streams, bulk exports and OAuth
 *   redirects are `never` there, so `read` refuses them.
 *
 * Admission only narrows: the route's capability check and the handler's own checks still run on
 * the owner afterwards. A stored scope this build does not know grants nothing, but still makes the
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

function readableByScope(method: string, url: string | undefined): boolean {
  const upper = method.toUpperCase();
  return (upper === 'GET' || upper === 'HEAD') && assistantAccess(upper, url) === 'read';
}

export function admitScopedPat(
  tokenScopes: readonly string[],
  route: { method: string; url: string | undefined; serviceScopes?: readonly string[] }
): ScopedPatVerdict {
  const held = new Set(tokenScopes.filter((s) => KNOWN.has(s)));
  const declared = route.serviceScopes ?? [];
  if (declared.length > 0 && declared.every((s) => held.has(s))) {
    return { ok: true };
  }
  const readable = readableByScope(route.method, route.url);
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
      message:
        'This route does not accept a scoped personal access token; use a token with full access',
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
