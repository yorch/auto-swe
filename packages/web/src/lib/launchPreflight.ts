import { ApiError } from '@/lib/api';

/**
 * The gateway's launch preflight (`GET /workflow-templates/:id/preflight`, and the
 * `422 PREFLIGHT_FAILED` a launch answers with): what would make a run certain to fail, and what
 * merely might. Codes are stable; the text is the gateway's, already worded for the caller.
 */
export interface PreflightIssue {
  code: string;
  message: string;
  action: string;
  /** A dashboard page that fixes it; the gateway sends one only to a caller who can open it. */
  href?: string;
}

export interface PreflightResult {
  blocking: PreflightIssue[];
  warnings: PreflightIssue[];
}

/** One issue from untrusted JSON, or null. An `href` is kept only as an in-app path. */
function parseIssue(value: unknown): PreflightIssue | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const { action, code, href, message } = value as Record<string, unknown>;
  if (typeof code !== 'string' || typeof message !== 'string') {
    return null;
  }
  return {
    action: typeof action === 'string' ? action : '',
    code,
    message,
    ...(typeof href === 'string' && href.startsWith('/') && !href.startsWith('//') ? { href } : {}),
  };
}

function parseIssues(value: unknown): PreflightIssue[] {
  return Array.isArray(value)
    ? value.map(parseIssue).filter((issue): issue is PreflightIssue => issue !== null)
    : [];
}

/** A preflight answer from untrusted JSON; missing lists read as empty. */
export function parsePreflightResult(value: unknown): PreflightResult {
  const record =
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  return { blocking: parseIssues(record.blocking), warnings: parseIssues(record.warnings) };
}

/**
 * The issues a launch refused with (`422 PREFLIGHT_FAILED`, under `error.details.issues`), or
 * null for any other failure.
 */
export function preflightRefusal(err: unknown): PreflightResult | null {
  if (!(err instanceof ApiError) || err.code !== 'PREFLIGHT_FAILED') {
    return null;
  }
  const details =
    typeof err.details === 'object' && err.details !== null
      ? (err.details as Record<string, unknown>)
      : {};
  const result = { blocking: parseIssues(details.issues), warnings: parseIssues(details.warnings) };
  // A refusal with nothing parseable still refused: say so with the gateway's own message.
  return result.blocking.length > 0
    ? result
    : {
        blocking: [{ action: '', code: 'PREFLIGHT_FAILED', message: err.message }],
        warnings: result.warnings,
      };
}
