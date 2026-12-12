import { describe, expect, it } from 'vitest';
import { tryParseSpec } from './useWorkflowDetailState';

describe('tryParseSpec', () => {
  it('tells text that is not JSON apart from JSON that is not a workflow', () => {
    expect(tryParseSpec('{ nope')).toMatchObject({ kind: 'syntax', ok: false });
    expect(tryParseSpec('{}')).toMatchObject({ kind: 'schema', ok: false });
  });

  // "expected string, received undefined" alone does not say which of a spec's fields is wrong.
  it('names the field each schema issue is about', () => {
    const spec = {
      entry: 'approve',
      name: 'x',
      nodes: {
        approve: { onApprove: 'done', onReject: 'done', title: 'Approve', type: 'humanApproval' },
        done: { status: 'SUCCESS', type: 'terminate' },
      },
      schemaVersion: 1,
    };
    const result = tryParseSpec(JSON.stringify(spec));
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/^nodes\.approve\.onTimeout: /m);
  });
});
