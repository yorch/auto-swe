import { describe, expect, it } from 'vitest';
import { MAX_TITLE_CHARS, summarizeTitle } from './runTitle';

describe('summarizeTitle', () => {
  it('leaves a short single line alone', () => {
    expect(summarizeTitle('Add a health endpoint')).toBe('Add a health endpoint');
  });

  it('keeps only the first non-empty line', () => {
    expect(summarizeTitle('\n\n  Fix the build \nthen do more')).toBe('Fix the build');
  });

  it('cuts a long prompt at a word boundary and adds an ellipsis', () => {
    const prompt = `Read-only trial of the repository's dependency install: ${'word '.repeat(60)}`;
    const title = summarizeTitle(prompt);
    expect(title.length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
    expect(title.endsWith('…')).toBe(true);
    expect(title).not.toMatch(/\s…$/);
    expect(prompt.startsWith(title.slice(0, -1))).toBe(true);
  });

  it('hard-cuts a long text with no spaces', () => {
    const title = summarizeTitle('x'.repeat(500));
    expect(title).toHaveLength(MAX_TITLE_CHARS);
    expect(title.endsWith('…')).toBe(true);
  });

  it('returns an empty string for blank input', () => {
    expect(summarizeTitle('  \n ')).toBe('');
    expect(summarizeTitle(null)).toBe('');
  });
});
