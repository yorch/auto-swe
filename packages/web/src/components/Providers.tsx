'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ServerBusyBanner } from '@/components/ServerBusyBanner';
import { queryRetryDelay, shouldRetryQuery } from '@/lib/queryRetry';
import { buildCaches } from '@/lib/refusalRefresh';
import { useAuthStore } from '@/stores/authStore';

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => {
    const holder: { client: QueryClient | null } = { client: null };
    const client = new QueryClient({
      ...buildCaches(() => holder.client),
      defaultOptions: {
        queries: {
          retry: shouldRetryQuery,
          retryDelay: queryRetryDelay,
          staleTime: 30_000,
        },
      },
    });
    holder.client = client;
    return client;
  });

  const checkAuth = useAuthStore((s) => s.checkAuth);

  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  return (
    <QueryClientProvider client={queryClient}>
      <ServerBusyBanner />
      {children}
    </QueryClientProvider>
  );
}
