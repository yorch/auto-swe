import { describe, expect, it } from 'vitest';
import { MAX_RUN_TITLE_CHARS, normalizeRunTitle, runTitleWorkflowId } from './runTitle.js';

describe('normalizeRunTitle', () => {
  it('collapses whitespace and strips wrapping quotes and a closing full stop', () => {
    expect(normalizeRunTitle('  "Trial the\n  install."  ')).toBe('Trial the install');
    expect(normalizeRunTitle('“Add a health endpoint”')).toBe('Add a health endpoint');
  });

  it('keeps punctuation inside the title', () => {
    expect(normalizeRunTitle('Fix v1.2 build')).toBe('Fix v1.2 build');
  });

  it('cuts a long title with an ellipsis within the limit', () => {
    const title = normalizeRunTitle(`${'word '.repeat(60)}`);
    expect(title.length).toBeLessThanOrEqual(MAX_RUN_TITLE_CHARS);
    expect(title.endsWith('…')).toBe(true);
  });

  it('is empty for text with none', () => {
    expect(normalizeRunTitle('  ')).toBe('');
    expect(normalizeRunTitle('""')).toBe('');
  });
});

describe('runTitleWorkflowId', () => {
  it('is one id per request', () => {
    expect(runTitleWorkflowId('abc')).toBe('run-title-abc');
  });
});
