'use client';

import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { PERMISSIONS_KEY } from '@/hooks/useEffectivePermissions';

/**
 * How long after one refusal view's automatic recheck another mounting view skips its own. The
 * refetch can briefly put the page in a loading state that unmounts the view; when it remounts it
 * must not ask again, or a refusal that stands would refetch without end.
 */
export const MOUNT_RECHECK_COOLDOWN_MS = 30_000;

/** When each query client last ran a refusal view's automatic recheck. */
const lastMountRecheck = new WeakMap<QueryClient, number>();

/**
 * Asks the server again what the person holds: the effective permissions every `useCan` reads, and
 * the team lists a team tab takes the person's role from. Runs when a refusal view mounts, at most
 * once per {@link MOUNT_RECHECK_COOLDOWN_MS} across views and remounts, so a grant made since the
 * answer was cached shows without a reload; and again on each "Check again", which is not limited.
 */
function useRecheckAccess(): () => Promise<void> {
  const qc = useQueryClient();
  const recheck = useCallback(async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: PERMISSIONS_KEY }),
      qc.invalidateQueries({ queryKey: ['teams'] }),
    ]);
  }, [qc]);
  useEffect(() => {
    const now = Date.now();
    const last = lastMountRecheck.get(qc);
    if (last !== undefined && now - last < MOUNT_RECHECK_COOLDOWN_MS) {
      return;
    }
    lastMountRecheck.set(qc, now);
    void recheck();
  }, [qc, recheck]);
  return recheck;
}

function CheckAgainButton({ onCheck }: { onCheck: () => Promise<void> }) {
  const [checking, setChecking] = useState(false);
  return (
    <Button
      disabled={checking}
      onClick={async () => {
        setChecking(true);
        try {
          await onCheck();
        } finally {
          setChecking(false);
        }
      }}
      size="sm"
      variant="ghost"
    >
      <Icon name="refresh" size={14} />
      {checking ? 'Checking…' : 'Check again'}
    </Button>
  );
}

/**
 * For a refusal the browser decided (a team tab): re-reads the cached permissions, so the view
 * gives way to the page as soon as the answer says the person holds it.
 */
export function CheckAccessAgain() {
  return <CheckAgainButton onCheck={useRecheckAccess()} />;
}

/**
 * For a refusal the server rendered (`forbidden.tsx`): re-reads the cached permissions and
 * re-renders the route on the server, whose access check reads the gateway afresh.
 */
export function CheckPageAccessAgain() {
  const recheck = useRecheckAccess();
  const router = useRouter();
  return (
    <CheckAgainButton
      onCheck={async () => {
        await recheck();
        router.refresh();
      }}
    />
  );
}
