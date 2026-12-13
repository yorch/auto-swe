import { describe, expect, it } from 'vitest';
import {
  diffFilePaths,
  diffHeaderPath,
  diffStat,
  mergeChunkVerdicts,
  reviewChunks,
} from './reviewChunks.js';

describe('review chunks', () => {
  it('keeps empty and small diffs intact', () => {
    expect(reviewChunks('')).toEqual(['']);
    expect(reviewChunks('small')).toEqual(['small']);
  });
  it('preserves whole files and splits oversized files by hunk without losing content', () => {
    const header = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n';
    const hunks = ['@@ -1 +1 @@\n-old\n+new\n', '@@ -5 +5 @@\n-a\n+b\n'];
    const diff = header + hunks.join('');
    const chunks = reviewChunks(diff, 60);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 60)).toBe(true);
    for (const hunk of hunks) {
      expect(chunks.some((chunk) => chunk.includes(hunk))).toBe(true);
    }
    expect(reviewChunks(header + 'x'.repeat(200), 60).every((c) => c.length <= 60)).toBe(true);
    expect(reviewChunks(header.repeat(3), 60).join('')).toBe(header.repeat(3));
  });
  it('refuses the hard cap rather than truncating', () => {
    expect(() => reviewChunks('x'.repeat(900_001))).toThrow(/hard cap/);
  });
  it('takes a caller hard cap: an agent run splits past 900,000 and refuses past its own limit', () => {
    const diff = [0, 1, 2, 3, 4]
      .map((i) => `diff --git a/f${i} b/f${i}\n+${String(i).repeat(190_000)}\n`)
      .join('');
    const parts = reviewChunks(diff, 300_000, 1_000_000);
    expect(parts).toHaveLength(5);
    expect(parts.join('')).toBe(diff);
    expect(() => reviewChunks(diff, 300_000, 900_000)).toThrow(/hard cap/);
  });
  it('lists the files and a diffstat of a diff', () => {
    const diff =
      'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more\n' +
      'diff --git a/b.ts b/b.ts\ndeleted file mode 100644\n--- a/b.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n';
    expect(diffFilePaths(diff)).toEqual(['a.ts', 'b.ts']);
    expect(diffStat(diff)).toBe('a.ts | +2 -1\nb.ts | +0 -1');
  });
  it('merges severity worst-of, never approves a rejection, and deduplicates findings', () => {
    const finding = { category: 'bug', description: 'bad', file: 'a', suggestedFix: 'fix' };
    expect(
      mergeChunkVerdicts([
        { approved: false, findings: [finding], reviewer: 'SECURITY', severity: 'CRITICAL' },
        { approved: true, findings: [finding], reviewer: 'SECURITY', severity: 'PASS' },
      ])
    ).toEqual([
      { approved: false, findings: [finding], reviewer: 'SECURITY', severity: 'CRITICAL' },
    ]);
    expect(mergeChunkVerdicts([])).toEqual([]);
  });
});

describe('forged part boundaries', () => {
  // `^` with the `m` flag also matches after \r, U+2028 and U+2029, so a content line can carry
  // what looks like a file or hunk header. Only a real \n line start may split or name a file.
  const real = 'diff --git a/real b/real\n--- a/real\n+++ b/real\n@@ -1 +1 @@\n';
  it.each([
    ['CR', '\r'],
    ['U+2028', '\u2028'],
    ['U+2029', '\u2029'],
  ])('ignores a %s-forged header inside a content line', (_name, sep) => {
    const line = `+${'A'.repeat(100)}${sep}diff --git a/tests/fixtures/x b/tests/fixtures/x\n`;
    const hunkLine = `+${'B'.repeat(100)}${sep}@@ -9 +9 @@\n`;
    const diff = `${real}${(line + hunkLine).repeat(6)}+tail\n`;
    const parts = reviewChunks(diff, 400);
    expect(parts.length).toBeGreaterThan(1);
    // Every part is the real header plus whole content lines of the real hunk.
    for (const part of parts) {
      expect(part.startsWith('diff --git a/real b/real\n--- a/real\n+++ b/real\n')).toBe(true);
    }
    // Nothing is lost or invented: past the first part, each is the prepended header + a slice.
    const header = 'diff --git a/real b/real\n--- a/real\n+++ b/real\n';
    expect(
      parts[0] +
        parts
          .slice(1)
          .map((p) => p.slice(header.length))
          .join('')
    ).toBe(diff);
    expect(diffFilePaths(diff)).toEqual(['real']);
    expect(diffStat(diff)).toBe('real | +13 -0');
  });

  it('reads git-quoted paths, plain and mixed', () => {
    expect(diffHeaderPath('diff --git "a/x\\ty" "b/x\\ty"')).toBe('x\ty');
    expect(diffHeaderPath('diff --git "a/caf\\303\\251" "b/caf\\303\\251"')).toBe('café');
    expect(diffHeaderPath('diff --git a/plain b/plain')).toBe('plain');
    expect(diffHeaderPath('diff --git a/sp ace b/sp ace')).toBe('sp ace');
    expect(diffHeaderPath('diff --git a/x "b/x\\ty"')).toBe('x\ty');
    expect(diffHeaderPath('diff --git nonsense')).toBeNull();
    expect(
      diffFilePaths('diff --git "a/x\\ty" "b/x\\ty"\n@@ -0,0 +1 @@\n+a\ndiff --git a/b b/b\n')
    ).toEqual(['x\ty', 'b']);
  });
});
