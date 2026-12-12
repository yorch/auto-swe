import type { WorkflowSpec } from './spec.js';

/** A human approval whose need is decided by the autonomy policy, and the risk class it is judged as. */
export interface PolicyGatedApproval {
  /** The `humanApproval` node's id. */
  nodeId: string;
  riskClass: string;
}

/**
 * The `humanApproval` nodes a spec asks only when the autonomy policy says so: those whose
 * `approverCount` is read from a `publishOutcome` node's output (what `policyGatedWrite` emits), with
 * that node's declared `config.action` as the risk class. An approval not wired this way always asks.
 * A `publishOutcome` with no literal `config.action` has no class to resolve, so it is left out.
 */
export function policyGatedApprovals(spec: WorkflowSpec): PolicyGatedApproval[] {
  const out: PolicyGatedApproval[] = [];
  for (const [nodeId, node] of Object.entries(spec.nodes)) {
    if (node.type !== 'humanApproval' || !node.approverCount || !('from' in node.approverCount)) {
      continue;
    }
    const match = /^nodes\.([^.]+)\.output\.approverCount$/.exec(node.approverCount.from);
    const source = match ? spec.nodes[match[1] as string] : undefined;
    if (source?.type !== 'step' || source.step !== 'publishOutcome') {
      continue;
    }
    const action = (source.config as Record<string, unknown> | undefined)?.action;
    if (typeof action === 'string' && action.length > 0) {
      out.push({ nodeId, riskClass: action });
    }
  }
  return out;
}
