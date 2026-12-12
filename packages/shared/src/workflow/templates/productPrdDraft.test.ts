import { describe, expect, it } from 'vitest';
import { evalBoolean } from '../expr.js';
import { WorkflowSpecSchema } from '../spec.js';
import { PRODUCT_PRD_DRAFT_SPEC } from './productPrdDraft.js';

describe('PRODUCT_PRD_DRAFT_SPEC', () => {
  it('parses as a valid WorkflowSpec', () => {
    const result = WorkflowSpecSchema.safeParse(PRODUCT_PRD_DRAFT_SPEC);
    expect(result.success).toBe(true);
  });

  // The launch form sends an untouched optional text field as '', not as an
  // absent key; reading a page with an empty id fails the run at readSource.
  it.each([
    ['absent', {}, true],
    ['null', { sourcePageId: null }, true],
    ['empty', { sourcePageId: '' }, true],
    ['set', { sourcePageId: 'abc123' }, false],
  ])('skips the source read when the source page is %s', (_label, payload, skip) => {
    const node = PRODUCT_PRD_DRAFT_SPEC.nodes.checkSource;
    if (node?.type !== 'cond') {
      throw new Error('checkSource is not a cond node');
    }
    expect(evalBoolean(node.expr, { request: { payload } })).toBe(skip);
  });
});
