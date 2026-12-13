import { REVIEW_HARD_MAX_DIFF_CHARS, REVIEW_MAX_DIFF_CHARS } from '@auto-swe/shared/lib/codeReview';
import type { ReviewVerdict } from '@auto-swe/shared/types/workflow';
import { ApplicationFailure } from '@temporalio/activity';

/**
 * A unified diff split for review into parts of at most `bound` characters: by file, then by hunk,
 * then by line, packing small pieces together. A diff over `hardMax` is refused
 * (`REVIEW_DIFF_TOO_LARGE`). Code review keeps the fixed {@link REVIEW_HARD_MAX_DIFF_CHARS}; an agent
 * run passes its `agentRun.maxReviewedDiffChars`.
 */
export function reviewChunks(
  diff: string,
  bound = REVIEW_MAX_DIFF_CHARS,
  hardMax = REVIEW_HARD_MAX_DIFF_CHARS
): string[] {
  if (diff.length > hardMax) {
    throw ApplicationFailure.nonRetryable(
      'Review diff exceeds the hard cap',
      'REVIEW_DIFF_TOO_LARGE'
    );
  }
  if (diff.length <= bound) {
    return [diff];
  }
  const pieces: string[] = [];
  for (const file of splitAtLineStarts(diff, FILE_HEADER)) {
    if (file.length <= bound) {
      pieces.push(file);
      continue;
    }
    const offset = lineStartIndexOf(file, HUNK_HEADER);
    const header = offset >= 0 ? file.slice(0, offset) : '';
    const prefix = header.length < bound / 2 ? header : '';
    const body = prefix ? file.slice(offset) : file;
    const capacity = bound - prefix.length;
    for (const hunk of splitAtLineStarts(body, HUNK_HEADER)) {
      for (let start = 0; start < hunk.length; ) {
        const end = Math.min(start + capacity, hunk.length);
        const newline = hunk.lastIndexOf('\n', end - 1) + 1;
        const stop = end < hunk.length && newline > start ? newline : end;
        pieces.push(prefix + hunk.slice(start, stop));
        start = stop;
      }
    }
  }
  const chunks: string[] = [];
  for (const piece of pieces) {
    const last = chunks.length - 1;
    if (last >= 0 && (chunks[last]?.length ?? 0) + piece.length <= bound) {
      chunks[last] += piece;
    } else {
      chunks.push(piece);
    }
  }
  return chunks;
}

const FILE_HEADER = 'diff --git ';
const HUNK_HEADER = '@@ ';

/**
 * Where `prefix` starts a line: at offset 0 or right after a `\n`, and nowhere else. Never a
 * regex `^` with the `m` flag, which also matches after `\r`, U+2028 and U+2029: a content line
 * such as `+x\rdiff --git a/y b/y` would otherwise read as a file boundary an agent can forge.
 */
function lineStartIndexOf(text: string, prefix: string, from = 0): number {
  if (from === 0 && text.startsWith(prefix)) {
    return 0;
  }
  const at = text.indexOf(`\n${prefix}`, Math.max(0, from - 1));
  return at < 0 ? -1 : at + 1;
}

/** `text` split before every real line start of `prefix` (see {@link lineStartIndexOf}); no empty pieces. */
function splitAtLineStarts(text: string, prefix: string): string[] {
  const out: string[] = [];
  let piece = 0;
  for (
    let at = lineStartIndexOf(text, prefix, 1);
    at > 0;
    at = lineStartIndexOf(text, prefix, at + 1)
  ) {
    out.push(text.slice(piece, at));
    piece = at;
  }
  out.push(text.slice(piece));
  return out.filter(Boolean);
}

/** A git C-quoted path (`"a/x\ty"`) read from `s` at 0: the unescaped text and where it ended. */
function readQuoted(s: string): { text: string; end: number } | null {
  if (s[0] !== '"') {
    return null;
  }
  const bytes: number[] = [];
  const escapes: Record<string, number> = {
    '"': 34,
    '\\': 92,
    a: 7,
    b: 8,
    f: 12,
    n: 10,
    r: 13,
    t: 9,
    v: 11,
  };
  for (let i = 1; i < s.length; i++) {
    const c = s[i] as string;
    if (c === '"') {
      return { end: i + 1, text: Buffer.from(bytes).toString('utf8') };
    }
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'));
      continue;
    }
    const next = s[i + 1] ?? '';
    const octal = /^[0-7]{3}/.exec(s.slice(i + 1, i + 4));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
    } else if (next in escapes) {
      bytes.push(escapes[next] as number);
      i += 1;
    } else {
      return null;
    }
  }
  return null;
}

/**
 * The new-side path of a `diff --git` header line (the old side for a deletion reads the same
 * here), with either side plain or git C-quoted. `null` for a line that is not a header.
 */
export function diffHeaderPath(line: string): string | null {
  if (!line.startsWith(FILE_HEADER)) {
    return null;
  }
  const rest = line.slice(FILE_HEADER.length);
  let aEnd: number;
  let aPath: string;
  const qa = readQuoted(rest);
  if (qa) {
    aPath = qa.text;
    aEnd = qa.end;
  } else {
    // Unquoted: the new side starts at the first ` b/` (or ` "b/` when only it is quoted).
    const plain = rest.indexOf(' b/');
    const quoted = rest.indexOf(' "b/');
    aEnd = quoted >= 0 && (plain < 0 || quoted < plain) ? quoted : plain;
    if (aEnd < 0) {
      return null;
    }
    aPath = rest.slice(0, aEnd);
  }
  if (!aPath.startsWith('a/') || rest[aEnd] !== ' ') {
    return null;
  }
  const bRaw = rest.slice(aEnd + 1);
  const qb = readQuoted(bRaw);
  const bPath = qb ? (qb.end === bRaw.length ? qb.text : null) : bRaw;
  if (bPath === null || !bPath.startsWith('b/')) {
    return null;
  }
  return bPath.slice(2) || aPath.slice(2) || null;
}

/** Each file section of a diff with its header's path; sections without a real header are skipped. */
function diffFiles(diff: string): Array<{ path: string; section: string }> {
  const files: Array<{ path: string; section: string }> = [];
  for (const section of splitAtLineStarts(diff, FILE_HEADER)) {
    const eol = section.indexOf('\n');
    const path = diffHeaderPath(eol < 0 ? section : section.slice(0, eol));
    if (path) {
      files.push({ path, section });
    }
  }
  return files;
}

/** Every path a unified diff names, in order, once each. */
export function diffFilePaths(diff: string): string[] {
  return [...new Set(diffFiles(diff).map((f) => f.path))];
}

/**
 * One `path | +added -removed` line per file of a unified diff, in order: what a cross-part review
 * sees of the whole change besides the parts' findings. Only lines after the first hunk header
 * count. Paths are agent-controlled; the caller fences the result.
 */
export function diffStat(diff: string): string {
  return diffFiles(diff)
    .map(({ path, section }) => {
      const hunks = lineStartIndexOf(section, HUNK_HEADER);
      let added = 0;
      let removed = 0;
      if (hunks >= 0) {
        for (const line of section.slice(hunks).split('\n')) {
          if (line.startsWith('+')) {
            added += 1;
          } else if (line.startsWith('-')) {
            removed += 1;
          }
        }
      }
      return `${path} | +${added} -${removed}`;
    })
    .join('\n');
}

export function mergeChunkVerdicts(verdicts: ReviewVerdict[]): ReviewVerdict[] {
  const order = ['PASS', 'INFO', 'WARNING', 'CRITICAL'];
  const merged = new Map<ReviewVerdict['reviewer'], ReviewVerdict>();
  for (const verdict of verdicts) {
    const current = merged.get(verdict.reviewer);
    const findings = [...(current?.findings ?? []), ...verdict.findings];
    const unique = new Map(
      findings.map((finding) => [
        JSON.stringify([
          finding.file,
          finding.line,
          finding.category,
          finding.description,
          finding.suggestedFix,
        ]),
        finding,
      ])
    );
    merged.set(verdict.reviewer, {
      ...verdict,
      approved: verdict.approved && (current?.approved ?? true),
      findings: [...unique.values()],
      severity:
        current && order.indexOf(current.severity) > order.indexOf(verdict.severity)
          ? current.severity
          : verdict.severity,
    });
  }
  return [...merged.values()];
}
