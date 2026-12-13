import { describe, expect, it } from 'vitest';
import type { InputSchema } from './inputSchema.js';
import { defaultTaskName } from './taskName.js';

describe('defaultTaskName', () => {
  const prd: InputSchema = {
    properties: {
      brief: { title: 'Brief', type: 'string' },
      budget: { enum: ['STANDARD', 'LARGE'], type: 'string' },
      instructions: { type: 'string' },
      targetPageId: { type: 'string' },
    },
    required: ['budget', 'brief', 'targetPageId'],
    type: 'object',
  };

  it('names the request by the first line of the first required text field', () => {
    expect(
      defaultTaskName(prd, {
        brief: '  Dark mode for billing\nMore detail',
        budget: 'LARGE',
        targetPageId: 'abc',
      })
    ).toBe('Dark mode for billing');
  });

  it('skips an empty field and falls to the next required one', () => {
    expect(defaultTaskName(prd, { brief: '  ', targetPageId: 'page-1' })).toBe('page-1');
  });

  it('leaves the name to the description or the ticket when either is given', () => {
    expect(defaultTaskName(prd, { brief: 'x', description: 'Add a page' })).toBeNull();
    expect(defaultTaskName(prd, { brief: 'x', ticketId: 'PAY-1' })).toBeNull();
  });

  it('caps the name at 200 characters', () => {
    expect(defaultTaskName(prd, { brief: 'a'.repeat(300) })?.length).toBe(200);
  });
});
