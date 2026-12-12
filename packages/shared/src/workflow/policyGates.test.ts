import { describe, expect, it } from 'vitest';
import { policyGatedApprovals } from './policyGates.js';
import { parseWorkflowSpec } from './spec.js';
import { NOTION_CONTENT_DRAFT_SPEC } from './templates/notionContentDraft.js';

describe('policyGatedApprovals', () => {
  it('finds the approval of a policy-gated write and its risk class', () => {
    expect(policyGatedApprovals(NOTION_CONTENT_DRAFT_SPEC)).toEqual([
      { nodeId: 'humanApproval', riskClass: 'internal_write' },
    ]);
  });

  it('ignores an approval that always asks', () => {
    const spec = parseWorkflowSpec({
      entry: 'ask',
      name: 'always-asks',
      nodes: {
        ask: {
          onApprove: 'done',
          onReject: 'done',
          onTimeout: 'done',
          timeout: '1h',
          title: 'Ask',
          type: 'humanApproval',
        },
        done: { status: 'SUCCESS', title: 'Done', type: 'terminate' },
      },
      schemaVersion: 1,
    });
    expect(policyGatedApprovals(spec)).toEqual([]);
  });
});
