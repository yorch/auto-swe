'use client';

import type { TemplateApprovalRule } from '@auto-swe/shared/types/api';
import { ReviewList } from '@/components/requests/LaunchSteps';
import { QueryBoundary } from '@/components/ui/QueryBoundary';
import { useTemplateApprovalRules } from '@/hooks/useTemplates';
import { useWorkflowProcess } from '@/hooks/useWorkflowProcess';
import { humanizeWorkflowKey } from '@/lib/workflowLabels';

/** One policy-gated step as the policy resolves it: "Approve write: automatic (platform default)". */
export function approvalRuleText(rule: TemplateApprovalRule | undefined): string {
  if (!rule) {
    return '';
  }
  const source = rule.policyName ? `policy ${rule.policyName}` : 'platform default';
  if (rule.action === 'auto') {
    return `automatic (${source})`;
  }
  const count = rule.approverCount ?? 1;
  return `needs ${count} approver${count === 1 ? '' : 's'} (${source})`;
}

export function WorkflowLaunchSummary({
  teamId,
  templateId,
}: {
  templateId: string;
  /** The team the run is launched for; the policy it resolves to depends on it. */
  teamId?: string | null;
}) {
  const { query, summary } = useWorkflowProcess(templateId);
  const hasGatedStep = summary?.humanStepDetails.some((step) => step.riskClass !== null) ?? false;
  const approvalRules = useTemplateApprovalRules(templateId, teamId, { enabled: hasGatedStep });
  const ruleFor = (riskClass: string) =>
    approvalRules.data?.rules.find((rule) => rule.riskClass === riskClass);
  const stepText = (step: { label: string; riskClass: string | null }) => {
    if (step.riskClass === null) {
      return step.label;
    }
    const rule = ruleFor(step.riskClass);
    if (rule) {
      return `${step.label} — ${approvalRuleText(rule)}`;
    }
    return approvalRules.isError || !approvalRules.isLoading
      ? `${step.label} — if your approval policy requires it`
      : `${step.label} — checking policy…`;
  };
  return (
    <QueryBoundary
      error={query.error}
      isError={query.isError}
      isFetching={query.isFetching}
      isLoading={query.isLoading}
      label="workflow process"
      onRetry={() => void query.refetch()}
      shape="detail"
    >
      {summary ? (
        <ReviewList
          items={[
            ...(summary.phases.length > 0
              ? [{ label: 'Phases', value: summary.phases.join(' · ') }]
              : []),
            {
              label: 'Declared outputs',
              value: summary.outputs.length ? (
                summary.outputs.map(humanizeWorkflowKey).join(', ')
              ) : (
                <span className="text-paper-400">
                  This workflow does not declare a structured result.
                </span>
              ),
            },
            {
              label: 'Human steps',
              value: summary.humanStepDetails.length ? (
                summary.humanStepDetails.map(stepText).join('; ')
              ) : (
                <span className="text-paper-400">
                  No explicit human steps. Platform policies may still require approval.
                </span>
              ),
            },
            ...(summary.signals.length > 0
              ? [
                  {
                    label: 'Waits for external events',
                    value: summary.signals
                      .map((signal) => humanizeWorkflowKey(signal).replace(/ signal$/i, ''))
                      .join(', '),
                  },
                ]
              : []),
          ]}
        />
      ) : (
        <p className="text-sm text-paper-400">
          The process summary is unavailable. Open the workflow in the library to review its steps.
        </p>
      )}
    </QueryBoundary>
  );
}
