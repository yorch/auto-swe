import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import { queryRetryDelay, shouldRetryQuery } from './queryRetry';
import { parseRetryAfterMs } from './serverBusy';

const limited = (retryAfterMs: number | null) => {
  const e = new ApiError('slow down', 429, null);
  e.retryAfterMs = retryAfterMs;
  return e;
};

describe('query retry policy', () => {
  it('retries a rate-limited query three times and anything else once', () => {
    expect(shouldRetryQuery(2, limited(1000))).toBe(true);
    expect(shouldRetryQuery(3, limited(1000))).toBe(false);
    expect(shouldRetryQuery(0, new ApiError('x', 500, null))).toBe(true);
    expect(shouldRetryQuery(1, new ApiError('x', 500, null))).toBe(false);
  });

  it('waits for Retry-After, bounded, and falls back to a default', () => {
    expect(queryRetryDelay(0, limited(7_000))).toBe(7_000);
    expect(queryRetryDelay(0, limited(600_000))).toBe(30_000);
    expect(queryRetryDelay(0, limited(null))).toBe(5_000);
  });
});

describe('parseRetryAfterMs', () => {
  it('reads seconds and HTTP dates and rejects junk', () => {
    expect(parseRetryAfterMs('3')).toBe(3000);
    expect(
      parseRetryAfterMs('Wed, 21 Oct 2026 07:28:10 GMT', Date.parse('2026-10-21T07:28:00Z'))
    ).toBe(10_000);
    expect(parseRetryAfterMs('soon')).toBeNull();
    expect(parseRetryAfterMs(null)).toBeNull();
  });
});
