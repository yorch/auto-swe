/**
 * Shared helpers for the workflow-templates + workflow-runs routes.
 *
 * Both routes return the same `WorkflowRunSummary` shape (one as paginated
 * runs for a template, the other as the global runs list), and both define
 * the same list-pagination querystring. Keep the projection here so the
 * wire shape stays in lockstep.
 */
import { isRunTrigger, type RunTrigger } from '@auto-swe/shared/lib/runTrigger';
import {
  type AutonomyDecisionDto,
  type EvalResultDto,
  isDeclinedWriteResult,
  toImplementerRuntime,
} from '@auto-swe/shared/types/api';
import { z } from 'zod';
import { paginationQuery } from '../lib/pagination.js';

export const RunListPaginationQuery = paginationQuery({ defaultLimit: 50, maxLimit: 100 });

export const PaginationMetaSchema = z.object({
  limit: z.number(),
  offset: z.number(),
  total: z.number(),
});

export const AutonomyDecisionSchema = z.object({
  actorId: z.string().uuid().nullable(),
  createdAt: z.string(),
  event: z.string(),
  id: z.string().uuid(),
  payload: z.unknown().nullable(),
  policyName: z.string().nullable(),
  requiredApprovers: z.number().int().nullable(),
  riskClass: z.string().nullable(),
  runId: z.string().uuid(),
});

/** The `include` that every query feeding `projectRunSummary` adds: the initiator, minimally. */
export const RUN_INITIATOR_INCLUDE = {
  initiatedBy: { select: { email: true, id: true, name: true } },
  initiatedByService: { select: { id: true, name: true } },
} as const;

/** Provenance columns plus the initiator relations, as the run list and detail project them. */
export interface RunProvenanceFields {
  trigger?: string | null;
  triggerRefId?: string | null;
  initiatedBy?: { id: string; name: string | null; email: string } | null;
  initiatedByService?: { id: string; name: string } | null;
  rerunOfRunId?: string | null;
}

/**
 * The provenance fields of a run's wire shape. `launchedById` is a credential key and is never
 * part of this: the initiator is `initiatedBy`.
 */
export function projectRunProvenance(r: RunProvenanceFields): {
  trigger: RunTrigger | null;
  triggerRefId: string | null;
  initiatedBy: { id: string; name: string | null; email: string } | null;
  initiatedByService: { id: string; name: string } | null;
  rerunOfRunId: string | null;
} {
  return {
    initiatedBy: r.initiatedBy
      ? { email: r.initiatedBy.email, id: r.initiatedBy.id, name: r.initiatedBy.name }
      : null,
    initiatedByService: r.initiatedByService
      ? { id: r.initiatedByService.id, name: r.initiatedByService.name }
      : null,
    rerunOfRunId: r.rerunOfRunId ?? null,
    trigger: isRunTrigger(r.trigger) ? r.trigger : null,
    triggerRefId: r.triggerRefId ?? null,
  };
}

export interface RunWithWorkRequest extends RunProvenanceFields {
  id: string;
  workflowId: string;
  templateId: string;
  templateVersion: number;
  status: string;
  startedAt: Date;
  endedAt: Date | null;
  costUsdAccrued: number;
  launchedById?: string | null;
  /** When the query read it, the run's `result` is looked at for a declined write. */
  contextSnapshot?: unknown;
  outcomeDomain: string | null;
  outcomeType: string | null;
  template?: { name: string; workspaceProvider: string | null } | null;
  workRequest: {
    id: string;
    externalTicketId: string;
    description: string;
    requestPayload?: string;
    /** The `RunInput.title` column. Optional: a query that does not select it falls back to the payload. */
    title?: string | null;
  } | null;
}

/** The launch label, read from the payload. Legacy payloads are not necessarily JSON. */
function titleFromPayload(requestPayload: string | undefined): string | undefined {
  try {
    const body: unknown = JSON.parse(requestPayload ?? '{}');
    if (body && typeof body === 'object' && 'label' in body && typeof body.label === 'string') {
      return body.label.trim().slice(0, 200) || undefined;
    }
  } catch {
    /* Legacy request payloads are not necessarily JSON. */
  }
  return undefined;
}

/**
 * A launch label is presentation data; never return the raw launch body. The `title` column wins
 * when it is a non-blank string; otherwise the label is read from `requestPayload`.
 */
export function projectWorkRequest(wr: RunWithWorkRequest['workRequest']) {
  if (!wr) {
    return null;
  }
  // The column is already capped by its database trigger (by code point), so it is not cut again.
  const column = typeof wr.title === 'string' ? wr.title.trim() : '';
  const title = column || titleFromPayload(wr.requestPayload);
  return {
    description: wr.description,
    externalTicketId: wr.externalTicketId,
    id: wr.id,
    ...(title ? { title } : {}),
  };
}

/**
 * Whether a succeeded run ended at a rejected approval with nothing written. `contextSnapshot` is
 * the column the run's terminate-node result is parsed from; only a SUCCESS run can be declined.
 */
export function runDeclinedWrite(status: string, contextSnapshot: unknown): boolean {
  if (status !== 'SUCCESS' || typeof contextSnapshot !== 'object' || contextSnapshot === null) {
    return false;
  }
  return isDeclinedWriteResult((contextSnapshot as { result?: unknown }).result);
}

/** `viewerId` makes the summary caller-relative: `isMine` is whether the viewer launched the run. */
export function projectRunSummary(r: RunWithWorkRequest, viewerId?: string) {
  return {
    costUsdAccrued: r.costUsdAccrued,
    // Only when the query read the snapshot: absent means unknown, not false.
    ...(r.contextSnapshot !== undefined
      ? { declinedWrite: runDeclinedWrite(r.status, r.contextSnapshot) }
      : {}),
    domain: r.template?.workspaceProvider ?? null,
    endedAt: r.endedAt,
    id: r.id,
    isMine: viewerId !== undefined && r.launchedById != null && r.launchedById === viewerId,
    ...projectRunProvenance(r),
    outcomeDomain: r.outcomeDomain,
    outcomeType: r.outcomeType,
    startedAt: r.startedAt,
    status: r.status,
    templateId: r.templateId,
    templateName: r.template?.name ?? null,
    templateVersion: r.templateVersion,
    workflowId: r.workflowId,
    workRequest: projectWorkRequest(r.workRequest),
  };
}

/** Shared projection: a captured eval signal row → its wire DTO. Used by both
 *  the per-run endpoint (workflowRuns) and the admin results query (evals). */
export function projectEvalResult(r: {
  id: string;
  runId: string | null;
  evalRunId: string | null;
  caseId: string | null;
  nodeId: string | null;
  agentKey: string | null;
  source: EvalResultDto['source'];
  scorer: string;
  scoreType: EvalResultDto['scoreType'];
  value: number;
  passed: boolean | null;
  rationale: string | null;
  runtime?: string | null;
  metadata: unknown;
  createdAt: Date;
}): EvalResultDto {
  return {
    agentKey: r.agentKey,
    caseId: r.caseId,
    createdAt: r.createdAt.toISOString(),
    evalRunId: r.evalRunId,
    id: r.id,
    metadata: r.metadata,
    nodeId: r.nodeId,
    passed: r.passed,
    rationale: r.rationale,
    runId: r.runId,
    runtime: toImplementerRuntime(r.runtime),
    scorer: r.scorer,
    scoreType: r.scoreType,
    source: r.source,
    value: r.value,
  };
}

/** Shared projection: an autonomy decision row → its wire DTO. Used by the
 *  per-run governance audit endpoint. */
export function projectAutonomyDecision(r: {
  id: string;
  runId: string;
  actorId: string | null;
  event: string;
  policyName: string | null;
  riskClass: string | null;
  requiredApprovers: number | null;
  payload: unknown;
  createdAt: Date;
}): AutonomyDecisionDto {
  return {
    actorId: r.actorId,
    createdAt: r.createdAt.toISOString(),
    event: r.event,
    id: r.id,
    payload: r.payload,
    policyName: r.policyName,
    requiredApprovers: r.requiredApprovers,
    riskClass: r.riskClass,
    runId: r.runId,
  };
}
