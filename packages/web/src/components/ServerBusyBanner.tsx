'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Alert } from '@/components/ui/Alert';
import { isRateLimited } from '@/lib/queryRetry';
import { useServerBusy } from '@/lib/serverBusy';

/** True while some query is waiting between retries of a rate-limited request. */
function useRateLimitedQueries(): boolean {
  const client = useQueryClient();
  const [limited, setLimited] = useState(false);
  useEffect(() => {
    const cache = client.getQueryCache();
    const check = () =>
      setLimited(
        cache
          .getAll()
          .some(
            (q) => q.state.fetchStatus === 'fetching' && isRateLimited(q.state.fetchFailureReason)
          )
      );
    check();
    return cache.subscribe(check);
  }, [client]);
  return limited;
}

/**
 * Shown while the gateway is rate limiting this browser and requests are being retried, so the
 * page reads as waiting rather than empty or signed out.
 */
export function ServerBusyBanner() {
  const waiting = useServerBusy();
  const queryLimited = useRateLimitedQueries();
  if (!waiting && !queryLimited) {
    return null;
  }
  return (
    <div className="fixed inset-x-0 top-2 z-50 mx-auto w-fit max-w-[92vw]">
      <Alert announce variant="warning">
        The server is busy — retrying…
      </Alert>
    </div>
  );
}
