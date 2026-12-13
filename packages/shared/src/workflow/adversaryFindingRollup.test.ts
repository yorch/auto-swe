import { describe, expect, it } from 'vitest';
import {
  buildAdversaryFindingDailyRollups,
  WORKFLOW_RUN_ROLLUP_BUCKET_VERSION,
} from './workflowRunRollup.js';
import { qualityAdversaryFromRollups } from './workflowRunRollupReports.js';

const run = {
  attributedOrgId: 'org',
  attributedTeamId: 'team',
  id: 'run-1',
  launchedById: 'user',
  repoId: 'repo',
  startedAt: new Date('2026-12-01T13:00:00.000Z'),
};

const finding = {
  adversaryModelSpec: 'openai/gpt-6.1-sol',
  agentKey: 'implementer',
  delivered: false,
  humanActedOn: false,
  ruling: null as string | null,
  runId: 'run-1',
  verified: null as boolean | null,
  workerModelSpec: 'anthropic/claude-opus-5-5',
};

describe('buildAdversaryFindingDailyRollups', () => {
  it('counts findings, rulings, verification, human action and delivery per model pair and day', () => {
    const rows = buildAdversaryFindingDailyRollups({
      findings: [
        { ...finding, delivered: true, ruling: 'fixed', verified: true },
        { ...finding, ruling: 'withdrawn', verified: false },
        // A row written with both marks (before they were kept disjoint) counts as a line match.
        { ...finding, humanActedOn: true, humanActedOnFile: true, ruling: 'not_fixed' },
        { ...finding, humanActedOnFile: true },
        { ...finding },
        { ...finding, adversaryModelSpec: 'google/gemini-3.8-flash' },
        { ...finding, runId: 'unknown-run' },
      ],
      runs: [run],
    });
    expect(rows).toHaveLength(2);
    const main = rows.find((row) => row.adversaryModelSpec === 'openai/gpt-6.1-sol');
    expect(main).toMatchObject({
      bucketVersion: WORKFLOW_RUN_ROLLUP_BUCKET_VERSION,
      day: new Date('2026-12-01T00:00:00.000Z'),
      delivered: 1,
      findings: 5,
      fixed: 1,
      humanActedOn: 1,
      humanActedOnFile: 1,
      orgId: 'org',
      repoId: 'repo',
      ruled: 3,
      teamId: 'team',
      verifiedFalse: 1,
      verifiedTrue: 1,
      withdrawn: 1,
    });
  });

  it('does not count an unknown ruling as ruled', () => {
    const [row] = buildAdversaryFindingDailyRollups({
      findings: [{ ...finding, ruling: 'maybe' }],
      runs: [run],
    });
    expect(row).toMatchObject({ findings: 1, ruled: 0 });
  });
});

describe('qualityAdversaryFromRollups', () => {
  it('merges rows per agent and model pair and derives the rates', () => {
    const base = {
      adversaryModelSpec: 'openai/gpt-6.1-sol',
      agentKey: 'implementer',
      delivered: 0,
      findings: 0,
      fixed: 0,
      humanActedOn: 0,
      humanActedOnFile: 0,
      ruled: 0,
      verifiedFalse: 0,
      verifiedTrue: 0,
      withdrawn: 0,
      workerModelSpec: 'anthropic/claude-opus-5-5',
    };
    const report = qualityAdversaryFromRollups([
      { ...base, findings: 4, fixed: 2, ruled: 3, verifiedFalse: 1, verifiedTrue: 3, withdrawn: 1 },
      { ...base, findings: 4, fixed: 2, humanActedOn: 2, humanActedOnFile: 4, ruled: 3 },
      { ...base, agentKey: 'other', findings: 1 },
    ]);
    expect(report.byAdversary).toHaveLength(2);
    expect(report.byAdversary[0]).toMatchObject({
      agentKey: 'implementer',
      findings: 8,
      humanActedOnFileRate: 0.5,
      humanActedOnRate: 0.25,
      resolutionRate: 4 / 6,
      unconfirmedRate: 0.25,
      withdrawnRate: 1 / 6,
    });
    expect(report.byAdversary[1]).toMatchObject({
      agentKey: 'other',
      resolutionRate: null,
      unconfirmedRate: null,
      withdrawnRate: null,
    });
  });

  it('is empty without rows', () => {
    expect(qualityAdversaryFromRollups([])).toEqual({ byAdversary: [] });
  });
});
