/**
 * Split prose into its first sentence and the remainder, for a "More"
 * disclosure. A sentence ends at `.`, `!` or `?` followed by whitespace and an
 * upper-case letter, digit or opening quote/backtick, so "e.g. foo" and
 * "v1.2 is" do not end it. Text with a single sentence has no remainder.
 */
export function splitFirstSentence(text: string): { first: string; rest: string } {
  const trimmed = text.trim();
  const re = /[.!?](?=\s+[A-Z0-9"'`(])/g;
  let match = re.exec(trimmed);
  while (match) {
    const end = match.index + 1;
    const head = trimmed.slice(0, end);
    // "e.g." / "i.e." / "etc." style abbreviations do not end a sentence.
    if (!/(?:\be\.g|\bi\.e|\betc|\bvs)\.$/i.test(head)) {
      return { first: head, rest: trimmed.slice(end).trim() };
    }
    match = re.exec(trimmed);
  }
  return { first: trimmed, rest: '' };
}
