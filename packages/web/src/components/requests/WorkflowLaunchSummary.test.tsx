// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupFetchMock, withQuery } from '@/test/rtl-helpers';
import { approvalRuleText, WorkflowLaunchSummary } from './WorkflowLaunchSummary';

const TEAM = '22222222-2222-4222-8222-222222222222';

const spec = {
  entry: 'publishOutcome',
  name: 'Gated',
  nodes: {
    done: {
      result: { text: { literal: 'x' } },
      status: 'SUCCESS',
      title: 'Done',
      type: 'terminate',
    },
    humanApproval: {
      approverCount: { from: 'nodes.publishOutcome.output.approverCount' },
      onApprove: 'done',
      onReject: 'done',
      onTimeout: 'done',
      timeout: '24h',
      title: 'Approve write',
      type: 'humanApproval',
    },
    publishOutcome: {
      config: { action: 'internal_write' },
      next: 'humanApproval',
      step: 'publishOutcome',
      title: 'Check the autonomy policy',
      type: 'step',
    },
  },
  schemaVersion: 1,
};

afterEach(() => vi.unstubAllGlobals());

function gateway(rulesFor: (teamId: string | null) => unknown, nodes = spec) {
  return setupFetchMock({
    'GET /api/v1/workflow-templates/template-1': () => ({
      data: { activeVersionSpec: { spec: nodes }, id: 'template-1' },
    }),
    'GET /api/v1/workflow-templates/template-1/approval-rules': () => ({
      data: { rules: rulesFor(null), teamId: null, templateId: 'template-1' },
    }),
  });
}

describe('approvalRuleText', () => {
  it.each([
    [{ action: 'auto', policyName: null, riskClass: 'x' }, 'automatic (platform default)'],
    [
      { action: 'require_approval', approverCount: 1, policyName: 'Strict', riskClass: 'x' },
      'needs 1 approver (policy Strict)',
    ],
    [
      { action: 'require_approval', approverCount: 2, policyName: null, riskClass: 'x' },
      'needs 2 approvers (platform default)',
    ],
  ] as const)('words %j', (rule, text) => {
    expect(approvalRuleText(rule)).toBe(text);
  });
});

describe('WorkflowLaunchSummary human steps', () => {
  it('shows an automatic platform default for a policy-gated write', async () => {
    gateway(() => [{ action: 'auto', policyName: null, riskClass: 'internal_write' }]);
    render(withQuery(<WorkflowLaunchSummary templateId="template-1" />));
    expect(await screen.findByText('Approve write — automatic (platform default)')).toBeTruthy();
  });

  it('shows the approvers a team policy requires and asks for that team', async () => {
    const fetchSpy = gateway(() => [
      {
        action: 'require_approval',
        approverCount: 1,
        policyName: 'Payments',
        riskClass: 'internal_write',
      },
    ]);
    render(withQuery(<WorkflowLaunchSummary teamId={TEAM} templateId="template-1" />));
    expect(
      await screen.findByText('Approve write — needs 1 approver (policy Payments)')
    ).toBeTruthy();
    const urls = fetchSpy.mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.endsWith(`/approval-rules?teamId=${TEAM}`))).toBe(true);
  });

  it('does not ask for rules when no step is policy-gated', async () => {
    const fetchSpy = gateway(() => [], {
      ...spec,
      entry: 'humanApproval',
      nodes: {
        done: spec.nodes.done,
        humanApproval: { ...spec.nodes.humanApproval, approverCount: undefined },
      },
    } as never);
    render(withQuery(<WorkflowLaunchSummary templateId="template-1" />));
    expect(await screen.findByText('Approve write')).toBeTruthy();
    await waitFor(() =>
      expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('approval-rules'))).toBe(
        false
      )
    );
  });
});
