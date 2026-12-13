// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentRunFailureNote, AgentRunOutcomeCard } from './AgentRunOutcomeCard';
import { RunOutcomeCard } from './RunOutcomeCard';

afterEach(cleanup);

const DELIVERED = {
  branch: 'auto/agent-abc',
  deliver: 'draft_pr',
  diff: 'diff --git a/a.md b/a.md\n+hello',
  diffTruncated: false,
  diffVerified: true,
  filesChanged: [{ linesAdded: 1, linesRemoved: 0, operation: 'CREATE', path: 'a.md' }],
  gate: 'passed',
  headSha: 'abc123',
  prNumber: 7,
  prUrl: 'https://github.com/acme/api/pull/7',
  text: 'Added a.md',
};

const ADVERSARY = {
  agentKey: 'adversarialReviewer',
  findings: [
    {
      detail: 'The loop never checks the bound.',
      path: 'src/a.ts',
      severity: 'HIGH',
      title: 'Off by one',
    },
    { detail: '', severity: 'LOW', title: 'Naming' },
  ],
  modelSpec: 'openai/gpt-6-astra',
  roundsAllowed: 3,
  roundsRun: 2,
  status: 'not_approved',
  summary: 'Two problems remain.',
  workerModelSpec: 'anthropic/claude-opus-5-5',
};

describe('AgentRunOutcomeCard adversary', () => {
  it('shows both models, rounds and the findings of a not approved run', () => {
    render(<AgentRunOutcomeCard result={{ ...DELIVERED, adversary: ADVERSARY }} runId="run-1" />);
    expect(screen.getByText('Not approved after 2 reviews')).toBeTruthy();
    expect(screen.getByText('anthropic/claude-opus-5-5')).toBeTruthy();
    expect(screen.getByText('openai/gpt-6-astra')).toBeTruthy();
    expect(screen.getByText('2 of 3 allowed')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Severity' })).toBeTruthy();
    expect(screen.getByText('HIGH')).toBeTruthy();
    expect(screen.getByText('src/a.ts')).toBeTruthy();
    expect(screen.getByText('Off by one')).toBeTruthy();
    expect(screen.getByText('The loop never checks the bound.')).toBeTruthy();
  });

  it.each([
    [{ roundsRun: 1, status: 'approved' }, 'Approved in review 1'],
    [{ roundsRun: 1, status: 'not_approved' }, 'Not approved after 1 review'],
    [{ reason: 'diff_too_large', status: 'incomplete' }, 'Adversary incomplete (diff too large)'],
    [{ reason: 'max_steps', status: 'skipped' }, 'Adversary skipped (max steps)'],
  ])('badges %j as %s', (patch, label) => {
    render(
      <AgentRunOutcomeCard
        result={{ ...DELIVERED, adversary: { ...ADVERSARY, findings: [], ...patch } }}
        runId="run-1"
      />
    );
    expect(screen.getByText(label)).toBeTruthy();
  });

  it('labels a review made in parts, with its cross-part pass, and counts findings left out', () => {
    render(
      <AgentRunOutcomeCard
        result={{ ...DELIVERED, adversary: { ...ADVERSARY, chunks: 3, truncatedFindings: 4 } }}
        runId="run-1"
      />
    );
    expect(
      screen.getByText('2 of 3 allowed (the last one in 3 parts + a cross-part pass)')
    ).toBeTruthy();
    expect(
      screen.getByText(
        'Reviewed in 3 parts (+ a cross-part pass): the diff was too large for one review, so no single review call saw the whole change.'
      )
    ).toBeTruthy();
    expect(screen.getByText('4 less severe findings left out of this list.')).toBeTruthy();
  });

  it('names the CRITICAL or HIGH findings among those left out', () => {
    render(
      <AgentRunOutcomeCard
        result={{
          ...DELIVERED,
          adversary: {
            ...ADVERSARY,
            chunks: 9,
            truncatedBlockingFindings: 2,
            truncatedFindings: 5,
          },
        }}
        runId="run-1"
      />
    );
    expect(
      screen.getByText('5 findings left out of this list, 2 of them CRITICAL or HIGH.')
    ).toBeTruthy();
  });

  it('says when a deliver:none diff could not be read', () => {
    render(
      <AgentRunOutcomeCard
        result={{
          ...DELIVERED,
          deliver: 'none',
          diff: '',
          diffUnreadable: true,
          diffVerified: false,
          gate: 'not_applicable',
        }}
        runId="run-1"
      />
    );
    expect(screen.getByText('Diff could not be read')).toBeTruthy();
  });

  it('labels a security gate that read the diff in parts', () => {
    render(<AgentRunOutcomeCard result={{ ...DELIVERED, gateParts: 3 }} runId="run-1" />);
    expect(
      screen.getByText('Passed the security gate in 3 parts (+ a cross-part pass)')
    ).toBeTruthy();
  });

  it('renders nothing about an adversary when the run had none or the field is unreadable', () => {
    render(
      <AgentRunOutcomeCard result={{ ...DELIVERED, adversary: { status: 'bogus' } }} runId="r" />
    );
    expect(screen.queryByText('Adversary review')).toBeNull();
  });
});

describe('AgentRunOutcomeCard', () => {
  it('shows the summary, files, branch, draft PR link and the verified/gate badges', () => {
    render(<AgentRunOutcomeCard result={DELIVERED} runId="run-1" />);
    expect(screen.getByText('Added a.md')).toBeTruthy();
    expect(screen.getByText('a.md')).toBeTruthy();
    expect(screen.getByText('auto/agent-abc')).toBeTruthy();
    expect(screen.getByText('Diff verified')).toBeTruthy();
    expect(screen.getByText('Passed the security gate')).toBeTruthy();
    const link = screen.getByRole('link', { name: /#7/ });
    expect(link.getAttribute('href')).toBe('https://github.com/acme/api/pull/7');
    expect(link.getAttribute('rel')).toContain('noopener');
  });

  it('names each file operation and its line counts for a screen reader', () => {
    render(
      <AgentRunOutcomeCard
        result={{
          ...DELIVERED,
          filesChanged: [
            { linesAdded: 1, linesRemoved: 0, operation: 'CREATE', path: 'a.md' },
            { linesAdded: 3, linesRemoved: 1, operation: 'MODIFY', path: 'b.md' },
            { linesAdded: 0, linesRemoved: 2, operation: 'DELETE', path: 'c.md' },
          ],
        }}
        runId="run-1"
      />
    );
    expect(screen.getByText('added')).toBeTruthy();
    expect(screen.getByText('modified')).toBeTruthy();
    expect(screen.getByText('removed')).toBeTruthy();
    expect(screen.getByText('1 line added')).toBeTruthy();
    expect(screen.getByText('3 lines added')).toBeTruthy();
    expect(screen.getByText('2 lines removed')).toBeTruthy();
  });

  it('labels a deliver:none diff as the agent’s own, unverified, and shows no branch or PR', () => {
    render(
      <AgentRunOutcomeCard
        result={{
          deliver: 'none',
          diff: '+x',
          diffVerified: false,
          gate: 'not_applicable',
          text: 'ok',
        }}
        runId="run-1"
      />
    );
    expect(screen.getByText('Diff unverified')).toBeTruthy();
    expect(screen.getByText(/for reading, not for trust/)).toBeTruthy();
    expect(screen.queryByText('Branch')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('never links a non-https PR URL', () => {
    render(
      <AgentRunOutcomeCard result={{ ...DELIVERED, prUrl: 'javascript:alert(1)' }} runId="run-1" />
    );
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('says when a run stopped at a cap and when the diff was cut', () => {
    render(
      <AgentRunOutcomeCard
        result={{ ...DELIVERED, diffTruncated: true, stoppedReason: 'wall_clock' }}
        runId="run-1"
      />
    );
    expect(screen.getByText('Stopped at its time limit')).toBeTruthy();
    expect(screen.getByText(/Show diff \(truncated\)/)).toBeTruthy();
  });

  it('renders agent text as text, not markup', () => {
    const { container } = render(
      <AgentRunOutcomeCard result={{ text: '<img src=x onerror=alert(1)>' }} runId="run-1" />
    );
    expect(container.querySelector('img')).toBeNull();
  });

  it('is what the generic outcome card renders for a run the gateway flags, never by name', () => {
    const { container, rerender } = render(
      <RunOutcomeCard isAgentRun result={DELIVERED} runId="run-1" templateName="Agent Run" />
    );
    expect(container.textContent).toContain('Agent run outcome');
    rerender(<RunOutcomeCard result={DELIVERED} runId="run-1" templateName="Agent Run" />);
    expect(container.textContent).not.toContain('Agent run outcome');
    expect(container.textContent).toContain('Review PR #7');
  });
});

describe('AgentRunFailureNote', () => {
  it('names the refusal and its code', () => {
    render(
      <AgentRunFailureNote
        failure={{
          code: 'AGENT_RUN_PUSH_POLICY',
          explanation: 'Nothing was pushed.',
          title: 'Refused by the push policy',
        }}
      />
    );
    expect(screen.getByText('Refused by the push policy')).toBeTruthy();
    expect(screen.getByText('AGENT_RUN_PUSH_POLICY')).toBeTruthy();
    expect(screen.getByRole('note')).toBeTruthy();
  });
});

describe('a spilled agent result', () => {
  it('turns the stored-artifact placeholder into a button to read the full text', () => {
    const id = '7a9619ff-8b86-4a08-8b86-3e6f9619ffd2';
    render(
      <AgentRunOutcomeCard
        result={{ text: `[stored as artifact ${id} — 9000 bytes]` }}
        runId="run-1"
      />
    );
    expect(screen.getByRole('button', { name: 'View full text (9,000 bytes)' })).toBeTruthy();
  });

  it('offers the full diff when the diff itself was spilled', () => {
    const id = '8b9619ff-8b86-4a08-8b86-3e6f9619ffd3';
    const { container } = render(
      <AgentRunOutcomeCard
        result={{ ...DELIVERED, diff: `[stored as artifact ${id} \u2014 60000 bytes]` }}
        runId="run-1"
      />
    );
    expect(screen.getByRole('button', { name: 'View full text (60,000 bytes)' })).toBeTruthy();
    expect(container.querySelector('pre')?.textContent).toContain('View full text');
  });
});
