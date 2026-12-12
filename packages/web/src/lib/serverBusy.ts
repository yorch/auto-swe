import { useSyncExternalStore } from 'react';

/** The longest a request waits in place for a rate limit to lift before it hands the 429 on. */
export const MAX_INLINE_RETRY_WAIT_MS = 15_000;
/** How many times one request is replayed after a 429 that names a short wait. */
export const MAX_INLINE_RETRIES = 2;
/** The longest the query layer waits between retries of a rate-limited query. */
export const MAX_QUERY_RETRY_WAIT_MS = 30_000;
/** Wait used when a 429 names no `Retry-After`. */
export const DEFAULT_RETRY_WAIT_MS = 5_000;

/**
 * Milliseconds the response's `Retry-After` header asks for (delta-seconds or an HTTP date), or
 * null when it is absent or unreadable.
 */
export function parseRetryAfterMs(
  value: string | null | undefined,
  now = Date.now()
): number | null {
  const raw = value?.trim();
  if (!raw) {
    return null;
  }
  if (/^\d+(\.\d+)?$/.test(raw)) {
    return Math.round(Number(raw) * 1000);
  }
  const at = Date.parse(raw);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

// How many requests are currently waiting out a 429. Read by the "server is busy" banner.
let waiting = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) {
    l();
  }
}

/** Marks a wait for the length of `fn`, so the banner shows while a request sits out a 429. */
export async function whileServerBusy<T>(fn: () => Promise<T>): Promise<T> {
  waiting++;
  emit();
  try {
    return await fn();
  } finally {
    waiting--;
    emit();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True while any request is waiting out a rate-limit response. */
export function useServerBusy(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => waiting > 0,
    () => false
  );
}

/** Test seam. */
export function _resetServerBusyForTests() {
  waiting = 0;
  emit();
}
