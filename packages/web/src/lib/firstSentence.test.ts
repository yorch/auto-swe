import { describe, expect, it } from 'vitest';
import { splitFirstSentence } from './firstSentence';

describe('splitFirstSentence', () => {
  it('splits after the first sentence', () => {
    expect(splitFirstSentence('One thing. Another thing. A third.')).toEqual({
      first: 'One thing.',
      rest: 'Another thing. A third.',
    });
  });

  it('returns no remainder for a single sentence', () => {
    expect(splitFirstSentence('Just one sentence.')).toEqual({
      first: 'Just one sentence.',
      rest: '',
    });
  });

  it('does not split on abbreviations or versions', () => {
    expect(splitFirstSentence('Use a tier, e.g. Large, for v1.2 runs. Then more.')).toEqual({
      first: 'Use a tier, e.g. Large, for v1.2 runs.',
      rest: 'Then more.',
    });
  });

  it('handles empty text', () => {
    expect(splitFirstSentence('  ')).toEqual({ first: '', rest: '' });
  });
});
