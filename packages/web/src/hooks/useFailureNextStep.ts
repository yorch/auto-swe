'use client';

import { type FailureNextStep, failureNextStep } from '@auto-swe/shared/lib/agentRunFailure';
import { isCapabilityKey } from '@auto-swe/shared/permissions/client';
import { useCallback } from 'react';
import { holdsCapability } from '@/lib/capabilities';
import { useEffectivePermissions } from './useEffectivePermissions';

/**
 * Whether the signed-in person holds a capability named by a string, as `GET /me/permissions`
 * said. Unknown (not loaded, not a catalog key) is `false`, so a reader is told whom to ask
 * rather than linked to a page they cannot open.
 */
export function useHoldsCapability(): (capability: string) => boolean {
  const { data } = useEffectivePermissions();
  return useCallback(
    (capability: string) => isCapabilityKey(capability) && holdsCapability(data, capability),
    [data]
  );
}

/** The next step after a configuration failure, worded for the person looking at it. */
export function useFailureNextStep(error: string | null | undefined): FailureNextStep | null {
  return failureNextStep(error, useHoldsCapability());
}
