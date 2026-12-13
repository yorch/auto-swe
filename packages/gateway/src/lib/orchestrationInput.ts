/** Temporal workflow type of an orchestration (`worker/src/workflows`). */
export const ORCHESTRATION_WORKFLOW_TYPE = 'OrchestrationWorkflow';

/** The run-pinned bounds the workflow decides on, resolved once when the orchestration launches. */
export interface OrchestrationPins {
  maxChildren: number;
  maxConcurrentChildren: number;
  maxTurns: number;
  maxWallClockSeconds: number;
  maxWriterChildren: number;
}

/**
 * The input `OrchestrationWorkflow` starts with (via `signalWithStart`, so it is used only when
 * the workflow is not already running). `userId` is the launching person, null when a service
 * principal launched it (`serviceId`).
 */
export interface OrchestrationWorkflowInput {
  orchestrationId: string;
  pinned: OrchestrationPins;
  serviceId: string | null;
  teamId: string;
  userId: string | null;
}

/**
 * Whether an orchestration's root work-request payload records that a credential without
 * platform-admin standing launched it (`launchedWithoutPlatformAdmin`, written at launch). Its
 * orchestration token then acts with the launcher's role less `ADMIN`. A payload from before the
 * flag existed carries nothing, and reads as `false`.
 */
export function launchedWithoutPlatformAdmin(payload: unknown): boolean {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as { launchedWithoutPlatformAdmin?: unknown }).launchedWithoutPlatformAdmin === true
  );
}
