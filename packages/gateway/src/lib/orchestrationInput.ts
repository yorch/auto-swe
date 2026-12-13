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
 * What an orchestration's root work-request payload records about the credential that launched it.
 *
 * - `withheld`: the launch carried no platform-admin standing, so its orchestration token acts with
 *   the launcher's role less `ADMIN`. Two markers count: `launchedWithoutPlatformAdmin`, written at
 *   launch for an MCP token outside the admin tier or a scoped personal access token, and
 *   `mcpLaunched`, written on every MCP launch since before the flag existed (an MCP launch never
 *   runs at the admin tier), so an orchestration an MCP client started before the flag also loses
 *   the standing.
 * - `mcpLaunched`: the launch came through MCP, so every child spawn stays inside the MCP delivery
 *   policy and counts against the launcher's MCP concurrency cap.
 *
 * A payload with neither marker reads both as `false`. A missing root work request (the relation is
 * `SetNull` on delete) leaves nothing that says how the orchestration was launched, so it fails
 * closed: both `true`.
 */
export function launchMarkers(workRequest: { payload: unknown } | null | undefined): {
  withheld: boolean;
  mcpLaunched: boolean;
} {
  if (!workRequest) {
    return { mcpLaunched: true, withheld: true };
  }
  const payload = workRequest.payload;
  if (typeof payload !== 'object' || payload === null) {
    return { mcpLaunched: false, withheld: false };
  }
  const p = payload as { launchedWithoutPlatformAdmin?: unknown; mcpLaunched?: unknown };
  const mcpLaunched = p.mcpLaunched === true;
  return { mcpLaunched, withheld: p.launchedWithoutPlatformAdmin === true || mcpLaunched };
}
