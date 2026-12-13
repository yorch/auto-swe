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
 * platform-admin standing launched it. Its orchestration token then acts with the launcher's role
 * less `ADMIN`. Two markers count: `launchedWithoutPlatformAdmin`, written at launch for an MCP
 * token outside the admin tier or a scoped personal access token, and `mcpLaunched`, written on
 * every MCP launch since before the flag existed (an MCP launch never runs at the admin tier), so an
 * orchestration an MCP client started before the flag also loses the standing. A payload with
 * neither reads as `false`. A missing root work request is the caller's to decide: orchestration
 * token admission reads it as withheld, since nothing then records how the orchestration launched.
 */
export function launchedWithoutPlatformAdmin(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) {
    return false;
  }
  const p = payload as { launchedWithoutPlatformAdmin?: unknown; mcpLaunched?: unknown };
  return p.launchedWithoutPlatformAdmin === true || p.mcpLaunched === true;
}
