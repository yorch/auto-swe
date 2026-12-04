/** Longest title a run or request shows before it is cut with an ellipsis. */
export const MAX_TITLE_CHARS = 100;

/**
 * A short title from free text: the first non-empty line, cut at a word boundary. An agent run
 * has no title of its own, so its prompt stands in, and a prompt can run to paragraphs.
 */
export function summarizeTitle(text: string | null | undefined): string {
  const line =
    (text ?? '')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? '';
  if (line.length <= MAX_TITLE_CHARS) {
    return line;
  }
  const head = line.slice(0, MAX_TITLE_CHARS - 1);
  const lastSpace = head.lastIndexOf(' ');
  const cut = lastSpace > MAX_TITLE_CHARS / 2 ? head.slice(0, lastSpace) : head;
  return `${cut.trimEnd()}…`;
}
