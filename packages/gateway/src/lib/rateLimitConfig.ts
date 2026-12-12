/**
 * The per-client request limit, read once at boot from the environment.
 *
 * - `RATE_LIMIT_MAX` — requests allowed per window (default 600)
 * - `RATE_LIMIT_WINDOW_SECONDS` — window length in seconds (default 60)
 * - `WEBHOOK_RATE_LIMIT_MAX` — requests allowed per window, per client address, on the
 *   GitHub-signed webhook routes (default 6000); the window is the one above
 *
 * Raise them for an end-to-end suite that drives one signed-in user through
 * many page loads. A value that is not a positive integer is a failed boot:
 * silently falling back to the default would leave an operator who raised the
 * limit still being throttled, with nothing pointing at the cause.
 */
/**
 * 600 per minute per verified user. One dashboard page load fires 13-23 API
 * calls and a person clicking through pages (each also revalidating on focus
 * and refetch intervals) reached the former 200 within a minute of ordinary
 * browsing. 600 is about 10 calls a second sustained: comfortably above any
 * interactive use, while a script hammering the API still hits it. The strict
 * brute-force limits on sign-in and the other credential routes are separate
 * per-route limits and are not affected.
 */
export const DEFAULT_RATE_LIMIT_MAX = 600;
/**
 * The session reads (`GET /api/auth/get-session`, `POST /api/v1/auth/session-token`) are cheap
 * and made on every full page load; a 429 on them looks like being signed out. They get their
 * own bucket this many times the general ceiling, so page traffic cannot starve them.
 */
export const SESSION_READ_RATE_LIMIT_FACTOR = 5;
export const DEFAULT_RATE_LIMIT_WINDOW_SECONDS = 60;
export const DEFAULT_WEBHOOK_RATE_LIMIT_MAX = 6000;

function positiveInteger(name: string, raw: string | undefined, fallback: number): number {
  const value = raw?.trim() ?? '';
  if (value === '') {
    return fallback;
  }
  if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) {
    throw new Error(`${name}=${value}: expected a positive integer`);
  }
  return Number(value);
}

export function parseRateLimitConfig(env: Record<string, string | undefined>): {
  max: number;
  sessionMax: number;
  timeWindowMs: number;
  webhookMax: number;
} {
  const max = positiveInteger('RATE_LIMIT_MAX', env.RATE_LIMIT_MAX, DEFAULT_RATE_LIMIT_MAX);
  return {
    max,
    sessionMax: max * SESSION_READ_RATE_LIMIT_FACTOR,
    timeWindowMs:
      positiveInteger(
        'RATE_LIMIT_WINDOW_SECONDS',
        env.RATE_LIMIT_WINDOW_SECONDS,
        DEFAULT_RATE_LIMIT_WINDOW_SECONDS
      ) * 1000,
    webhookMax: positiveInteger(
      'WEBHOOK_RATE_LIMIT_MAX',
      env.WEBHOOK_RATE_LIMIT_MAX,
      DEFAULT_WEBHOOK_RATE_LIMIT_MAX
    ),
  };
}
