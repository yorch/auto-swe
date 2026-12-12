'use client';

import { useSyncExternalStore } from 'react';

const noopSubscribe = () => () => {};

/**
 * False on the server and during hydration, true on every render after it.
 *
 * Gate anything a client component draws from data the server render could not have: a query
 * another component on the page (the app shell, say) started first can already be in the cache
 * when this boundary hydrates, so its first client render would differ from the HTML the server
 * sent and React would throw the tree away.
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false
  );
}
