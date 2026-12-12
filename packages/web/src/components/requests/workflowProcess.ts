import type { TemplateApprovalRule } from '@auto-swe/shared/types/api';
import { parseWorkflowSpec, policyGatedApprovals } from '@auto-swe/shared/workflow';
import { nodeDisplayName } from '@/components/workflow/nodeDisplay';
import { phasesOf } from '@/components/workflow/workflowPhases';
import { humanizeWorkflowKey } from '@/lib/workflowLabels';

export function summarizeWorkflow(raw: unknown) {
  try {
    const spec = parseWorkflowSpec(raw);
    const gated = new Map(policyGatedApprovals(spec).map((g) => [g.nodeId, g.riskClass]));
    const humanNodes = Object.entries(spec.nodes).filter(([, node]) =>
      node.type.startsWith('human')
    );
    return {
      humanStepDetails: humanNodes.map(([id, node]) => ({
        label: nodeDisplayName(node, id),
        // Set when the autonomy policy, not the template, decides whether this step asks anyone.
        riskClass: gated.get(id) ?? null,
      })),
      humanSteps: humanNodes.map(([id, node]) => nodeDisplayName(node, id)),
      outputs: [
        ...new Set(
          Object.values(spec.nodes).flatMap((node) =>
            node.type === 'terminate' && node.result ? Object.keys(node.result) : []
          )
        ),
      ],
      phases: phasesOf(spec),
      signals: Object.values(spec.nodes)
        .filter((node) => node.type === 'signal')
        .map((node) => node.name),
    };
  } catch {
    return null;
  }
}

/**
 * How a policy-gated human step reads in the guide. A step the autonomy policy gates asks nobody
 * unless the policy says so, so it is only ever "may ask for approval" until the rule is known.
 */
function gatedStepQualifier(rule: TemplateApprovalRule | undefined): string {
  if (!rule) {
    return 'may ask for approval';
  }
  if (rule.action === 'auto') {
    return 'automatic under your policy';
  }
  const count = rule.approverCount ?? 1;
  return `needs ${count} approver${count === 1 ? '' : 's'}`;
}

export function workflowGuide(
  summary: ReturnType<typeof summarizeWorkflow>,
  workspaceProvider: string | null | undefined,
  /** The resolved approval rules for the team the run is attributed to; absent while unknown. */
  approvalRules?: readonly TemplateApprovalRule[]
) {
  const producesPr =
    summary !== null &&
    [...summary.outputs, ...summary.phases].some((key) =>
      /\b(pr|pull request)\b/i.test(humanizeWorkflowKey(key))
    );
  return {
    points: [
      'The workflow runs its configured steps and checks.',
      ...(summary?.humanSteps.length
        ? [
            `Human steps: ${summary.humanSteps
              .map((label, index) => {
                const riskClass = summary.humanStepDetails[index]?.riskClass;
                return riskClass
                  ? `${label} (${gatedStepQualifier(approvalRules?.find((rule) => rule.riskClass === riskClass))})`
                  : label;
              })
              .join(', ')}. You are asked when your input is needed.`,
          ]
        : ['Platform policies may still require approval.']),
      producesPr
        ? 'The workflow opens a pull request for you to review.'
        : workspaceProvider && workspaceProvider !== 'git_repo'
          ? 'The workflow updates its configured record or document.'
          : 'Review the declared results when the workflow finishes.',
    ],
    producesPr,
    title: 'Running a workflow',
  };
}
