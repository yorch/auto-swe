import {
  type PatCreated,
  type PatSummary,
  PERSONAL_TOKEN_SCOPES,
  type PersonalTokenScope,
} from '@auto-swe/shared/types/api';
import { apiRequest, runWithExitCodes, UNKNOWN_SUBCOMMAND } from '../lib/api.js';
import type { CliEnv } from '../lib/env.js';
import { FLAG_PRESENT, parseFlags } from '../lib/flags.js';
import { pad, parseOptionalPositiveInt } from '../lib/format.js';

/**
 * `auto-swe tokens` — issue / list / revoke personal access tokens.
 *
 * Issuing emits the plaintext token on stdout exactly once; subsequent calls
 * can only see the prefix. The CLI prints to stdout (not stderr) so a CI
 * pipeline can capture it via `auto-swe tokens create ... > token.txt`.
 */

const SUB_HELP = `auto-swe tokens — manage personal access tokens

  tokens list                                 List your tokens
  tokens create <name> [--expires-in-days=N] [--scopes=a,b]
                                              Issue a token (plaintext printed once)
  tokens revoke <id>                          Revoke a token

  Without --scopes a token can do everything you can. --scopes narrows it to
  ${PERSONAL_TOKEN_SCOPES.join(', ')}
  (never beyond your own permissions); use a scoped token for CI.
`;

export async function runTokensCommand(args: string[], env: CliEnv): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || sub === '-h' || sub === '--help') {
    process.stdout.write(SUB_HELP);
    return 0;
  }
  const handled = await runWithExitCodes(async () => {
    if (sub === 'list') {
      return await cmdList(env);
    }
    if (sub === 'create') {
      return await cmdCreate(rest, env);
    }
    if (sub === 'revoke') {
      return await cmdRevoke(rest, env);
    }
    return UNKNOWN_SUBCOMMAND;
  });
  if (handled !== UNKNOWN_SUBCOMMAND) {
    return handled;
  }
  process.stderr.write(`Unknown subcommand: tokens ${sub}\n${SUB_HELP}`);
  return 1;
}

async function cmdList(env: CliEnv): Promise<number> {
  const rows = await apiRequest<PatSummary[]>(env, 'GET', '/api/v1/auth/tokens');
  if (rows.length === 0) {
    process.stdout.write('No tokens.\n');
    return 0;
  }
  process.stdout.write(
    `${pad('ID', 38) + pad('NAME', 22) + pad('PREFIX', 16) + pad('LAST USED', 26) + pad('STATUS', 10)}SCOPES\n`
  );
  for (const r of rows) {
    const status = r.revokedAt ? 'revoked' : isExpired(r.expiresAt) ? 'expired' : 'active';
    process.stdout.write(
      pad(r.id, 38) +
        pad(r.name, 22) +
        pad(r.prefix, 16) +
        pad(r.lastUsedAt ?? '-', 26) +
        pad(status, 10) +
        `${r.scopes?.length ? r.scopes.join(',') : 'full access'}\n`
    );
  }
  return 0;
}

async function cmdCreate(args: string[], env: CliEnv): Promise<number> {
  const { positional, flags } = parseFlags(args);
  const name = positional[0];
  if (!name) {
    process.stderr.write('Usage: tokens create <name> [--expires-in-days=N] [--scopes=a,b]\n');
    return 1;
  }
  const scopes = parseScopes(flags.scopes);
  if (typeof scopes === 'string') {
    process.stderr.write(`${scopes}\n`);
    return 1;
  }
  // parseOptionalPositiveInt rejects '' (from `--expires-in-days=`) and 'true'
  // (from `--expires-in-days` with no value) — both used to silently create a
  // non-expiring token under the old truthy check.
  const expiresInDays = parseOptionalPositiveInt(flags['expires-in-days']);
  if (expiresInDays === 'invalid') {
    process.stderr.write('--expires-in-days must be a positive integer\n');
    return 1;
  }
  const body: { name: string; expiresInDays?: number; scopes?: PersonalTokenScope[] } = { name };
  if (expiresInDays !== undefined) {
    body.expiresInDays = expiresInDays;
  }
  if (scopes) {
    body.scopes = scopes;
  }
  const issued = await apiRequest<PatCreated>(env, 'POST', '/api/v1/auth/tokens', body);
  process.stdout.write(`${issued.token}\n`);
  process.stderr.write(
    `Created token "${issued.name}" (id ${issued.id}, prefix ${issued.prefix}, ` +
      `${issued.scopes?.length ? `scopes ${issued.scopes.join(',')}` : 'full access'}).\n` +
      `This plaintext will NOT appear again — capture it now.\n`
  );
  return 0;
}

async function cmdRevoke(args: string[], env: CliEnv): Promise<number> {
  const { positional } = parseFlags(args);
  const id = positional[0];
  if (!id) {
    process.stderr.write('Usage: tokens revoke <id>\n');
    return 1;
  }
  await apiRequest<{ id: string; revokedAt: string }>(env, 'DELETE', `/api/v1/auth/tokens/${id}`);
  process.stdout.write(`Revoked ${id}\n`);
  return 0;
}

/**
 * `--scopes=a,b` as a list, `undefined` when the flag is absent (full access), or the message to
 * print when it is empty or names a scope the gateway does not know.
 */
function parseScopes(raw: string | undefined): PersonalTokenScope[] | undefined | string {
  if (raw === undefined) {
    return undefined;
  }
  const known = `Known scopes: ${PERSONAL_TOKEN_SCOPES.join(', ')}`;
  const names =
    raw === FLAG_PRESENT
      ? []
      : raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
  if (names.length === 0) {
    return `--scopes needs at least one scope; omit it for a token with full access. ${known}`;
  }
  const unknown = names.filter((s) => !(PERSONAL_TOKEN_SCOPES as readonly string[]).includes(s));
  if (unknown.length > 0) {
    return `Unknown scope: ${unknown.join(', ')}. ${known}`;
  }
  return PERSONAL_TOKEN_SCOPES.filter((s) => names.includes(s));
}

function isExpired(expiresAt: string | null): boolean {
  if (!expiresAt) {
    return false;
  }
  return new Date(expiresAt) < new Date();
}
