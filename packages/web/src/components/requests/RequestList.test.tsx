// @vitest-environment jsdom

import type { WorkspaceRequestSummary } from '@auto-swe/shared/types/api';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RequestList } from './RequestList';

const REQUEST: WorkspaceRequestSummary = {
  attemptCount: 2,
  costUsdAccrued: 0.4,
  domain: null,
  endedAt: '2026-01-01T00:05:00Z',
  failedExecutionCount: 0,
  id: 'run-1',
  initiatedBy: null,
  initiatedByService: null,
  isCrossRepo: false,
  outcomeDomain: null,
  outcomeType: null,
  pendingStepCount: 1,
  rerunOfRunId: null,
  reviewUrl: 'https://example.test/pr/1',
  stage: null,
  startedAt: '2026-01-01T00:00:00Z',
  status: 'RUNNING',
  target: 'acme/payments',
  teams: [{ id: 'team-1', name: 'Payments' }],
  templateId: 't1',
  templateName: 'Ship a fix',
  templateVersion: 1,
  trigger: null,
  triggerRefId: null,
  visibleExecutionCount: 2,
  workflowId: 'wf-1',
  workRequest: { description: 'Fix login', externalTicketId: 'JIRA-1', id: 'wr-1' },
};

describe('RequestList', () => {
  it('reads a succeeded request that was rejected at approval as Not written, not Success', () => {
    render(
      <RequestList
        requests={[{ ...REQUEST, declinedWrite: true, pendingStepCount: 0, status: 'SUCCESS' }]}
      />
    );
    expect(screen.getByText('not written')).toBeTruthy();
    expect(screen.queryByText('success')).toBeNull();
  });

  it('still reads a written success as Success', () => {
    render(
      <RequestList
        requests={[{ ...REQUEST, declinedWrite: false, pendingStepCount: 0, status: 'SUCCESS' }]}
      />
    );
    expect(screen.getByText('success')).toBeTruthy();
  });

  it('uses the run history column order', () => {
    render(<RequestList requests={[REQUEST]} />);
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent?.trim())).toEqual([
      'Status',
      'Title',
      'Workflow',
      'Duration',
      'Cost',
      'Updated',
      'Review',
    ]);
  });

  it('keeps ticket, progress, attention, target, attempts and the review link', () => {
    render(<RequestList requests={[REQUEST]} />);
    expect(screen.getByRole('link', { name: 'Fix login' }).getAttribute('href')).toBe(
      '/requests?request=wr-1'
    );
    expect(screen.getByText('JIRA-1')).toBeTruthy();
    expect(screen.getByText('Waiting for a response')).toBeTruthy();
    expect(screen.getByText('Awaiting approval')).toBeTruthy();
    expect(screen.getByText('acme/payments')).toBeTruthy();
    // The owning team, as a neutral label beside the target.
    expect(screen.getByTestId('team-label').textContent).toBe('Payments');
    expect(screen.getByText('2 attempts')).toBeTruthy();
    const review = screen.getByRole('link', { name: /Review pull request/ });
    expect(review.classList.contains('whitespace-nowrap')).toBe(true);
    expect(review.getAttribute('href')).toBe('https://example.test/pr/1');
    expect(review.parentElement?.className).not.toContain('opacity-0');
  });

  it('builds each row link with hrefFor', () => {
    render(<RequestList hrefFor={(id) => `/x?request=${id}`} requests={[REQUEST]} />);
    expect(screen.getByRole('link', { name: 'Fix login' }).getAttribute('href')).toBe(
      '/x?request=wr-1'
    );
  });

  it('tightens the rows in compact density', () => {
    render(<RequestList density="compact" requests={[REQUEST]} />);
    expect(screen.getByText('Ship a fix').closest('td')?.className).toContain('py-2');
  });
});
