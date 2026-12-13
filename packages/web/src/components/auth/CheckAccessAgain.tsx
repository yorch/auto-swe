'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { PERMISSIONS_KEY } from '@/hooks/useEffectivePermissions';

/**
 * Asks the server again what the person holds: the effective permissions every `useCan` reads, and
 * the team lists a team tab takes the person's role from. Runs once when a refusal view mounts, so
 * a grant made since the answer was cached shows without a reload, and again on each "Check again".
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
    void recheck();
  }, [recheck]);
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
