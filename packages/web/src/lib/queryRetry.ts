import { ApiError } from './api';
import { DEFAULT_RETRY_WAIT_MS, MAX_QUERY_RETRY_WAIT_MS } from './serverBusy';

/** How many times a rate-limited query is retried; any other failure is retried once. */
export const RATE_LIMITED_QUERY_RETRIES = 3;

export function isRateLimited(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 429;
}

/** TanStack `retry`: ride out a rate limit for a few attempts, keep the old single retry otherwise. */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  return failureCount < (isRateLimited(error) ? RATE_LIMITED_QUERY_RETRIES : 1);
}

/** TanStack `retryDelay`: honour a 429's `Retry-After` (bounded), else the library's backoff. */
export function queryRetryDelay(failureCount: number, error: unknown): number {
  if (isRateLimited(error)) {
    return Math.min(error.retryAfterMs ?? DEFAULT_RETRY_WAIT_MS, MAX_QUERY_RETRY_WAIT_MS);
  }
  return Math.min(1000 * 2 ** failureCount, 30_000);
}
