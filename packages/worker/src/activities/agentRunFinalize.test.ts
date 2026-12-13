import fs from 'node:fs/promises';
import os from 'node:os';
import { ApplicationFailure } from '@temporalio/activity';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@auto-swe/shared/db', () => ({ prisma: {} }));
vi.mock('../agents/securityReviewProcessor.js', () => ({ scanDiffForSecurityIssues: vi.fn() }));
vi.mock('../lib/codeSecurityScanner.js', () => ({ scanDiffForCodeIssues: vi.fn(async () => []) }));
vi.mock('../lib/sensitiveFileScanner.js', () => ({
  checkSensitiveFilePath: vi.fn(async () => null),
}));

const { shell } = vi.hoisted(() => ({
  shell: { archiveBytes: 100, commands: [] as string[], written: [] as string[] },
}));
vi.mock('../lib/execUtils.js', () => ({
  execShellAsync: vi.fn(async (cmd: string) => {
    shell.commands.push(cmd);
    return '';
  }),
  // The streaming export: leaves an archive of a chosen size, stopping at the
  // cap the way the real helper does.
  spawnToFileCapped: vi.fn(
    async (file: string, args: string[], dest: string, opts: { maxBytes: number }) => {
      shell.commands.push(`${file} ${args.join(' ')}`);
      const exceeded = shell.archiveBytes > opts.maxBytes;
      const bytes = exceeded ? opts.maxBytes + 1 : shell.archiveBytes;
      await fs.writeFile(dest, Buffer.alloc(bytes));
      shell.written.push(dest);
      return { bytes, exceeded, exitCode: 0, stderr: '' };
    }
  ),
  throwIfActivityCancelled: vi.fn(),
}));

const pushEffect = vi.hoisted(() =>
  vi.fn(async (_b: string, _s: unknown, push: () => unknown) => push())
);
vi.mock('../lib/effectLedger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/effectLedger.js')>()),
  recordGitPush: pushEffect,
}));

import { AgentTracer } from '../lib/agentTracer.js';
import {
  commitTrustedTree,
  enforcePathScopes,
  type GateDeps,
  type GatedCommit,
  gateTrustedCommit,
  importAgentTree,
  nulProbeScript,
  pushGatedCommit,
} from './agentRunFinalize.js';
import type { Workspace } from './workspace.js';

const BASE = 'a'.repeat(40);
const SHA = 'b'.repeat(40);
const BLOB = 'c'.repeat(40);

interface FakeOpts {
  /** raw diff output (NUL separated) */
  raw?: string;
  diff?: string;
  binaryShas?: string[];
  sizes?: Record<string, number>;
  head?: string;
  stagedExit?: number;
}

function fakeWorkspace(id: string, opts: FakeOpts = {}) {
  const log: string[] = [];
  const ws = {
    containerId: id,
    destroy: vi.fn(),
    exec: vi.fn(async (cmd: string) => {
      log.push(cmd);
      if (cmd.includes('diff --raw')) {
        return opts.raw ?? `:000000 100644 ${'0'.repeat(40)} ${BLOB} A\0src/a.ts\0`;
      }
      if (cmd.includes('diff-tree')) {
        // The pinned read ends with a line carrying a nonce; a read without it is cut short.
        const nonce = /printf '\\n%s\\n' ([0-9a-f]+)/.exec(cmd)?.[1] ?? '';
        return `${opts.diff ?? 'diff --git a/src/a.ts b/src/a.ts\nnew file mode 100644\n@@ -0,0 +1 @@\n+hello\n'}\n${nonce}\n`;
      }
      if (cmd.endsWith('rev-parse HEAD')) {
        return `${opts.head ?? BASE}\n`;
      }
      return '';
    }),
    execCapture: vi.fn(async (cmd: string) => {
      log.push(cmd);
      return { exitCode: opts.stagedExit ?? 1, stderr: '', stdout: '' };
    }),
    execStdin: vi.fn(async (cmd: string) => {
      log.push(cmd);
      if (cmd.includes('batch-check')) {
        return `${BLOB} ${opts.sizes?.[BLOB] ?? 10}\n`;
      }
      return `${(opts.binaryShas ?? []).join('\n')}\n`;
    }),
    gitAuthed: vi.fn(async (cmd: string) => {
      log.push(cmd);
      return '';
    }),
    gitIdentity: {
      author: { email: 'auto-swe@localhost', name: 'auto-swe' },
      committer: { email: 'auto-swe@localhost', name: 'auto-swe' },
    },
  };
  return { log, ws: ws as unknown as Workspace & typeof ws };
}

const passDeps = () => ({
  checkSensitivePath: vi.fn<GateDeps['checkSensitivePath']>(async () => null),
  scanDiffForCodeIssues: vi.fn<GateDeps['scanDiffForCodeIssues']>(async () => []),
  scanDiffForSecurityIssues: vi.fn<GateDeps['scanDiffForSecurityIssues']>(async () => ({
    findings: [],
    passed: true,
  })),
});

const args = () => ({
  allowWorkflowChanges: false,
  baseSha: BASE,
  sha: SHA,
  tracer: new AgentTracer(),
});

async function failureOf(p: Promise<unknown>): Promise<ApplicationFailure> {
  try {
    await p;
  } catch (e) {
    return e as ApplicationFailure;
  }
  throw new Error('expected a failure');
}

beforeEach(() => {
  shell.commands = [];
  shell.archiveBytes = 100;
  pushEffect.mockClear();
});

describe('gateTrustedCommit', () => {
  it('reads the change from the trusted container with the hardened diff flags and scans that diff', async () => {
    const { ws, log } = fakeWorkspace('trusted-1');
    const deps = passDeps();
    const gated = await gateTrustedCommit(ws, args(), deps);

    const diffCmd = log.find((c) => c.includes('diff-tree')) as string;
    expect(diffCmd).toContain('-p --text');
    expect(diffCmd).toContain('--no-textconv');
    expect(diffCmd).toContain('--no-ext-diff');
    expect(diffCmd).toContain('GIT_NO_REPLACE_OBJECTS=1');
    expect(diffCmd).toContain(`'${BASE}' '${SHA}'`);
    expect(deps.scanDiffForSecurityIssues).toHaveBeenCalledWith(expect.stringContaining('+hello'));
    expect(gated.sha).toBe(SHA);
    expect(gated.workspaceId).toBe('trusted-1');
    expect(gated.filesChanged.map((f) => f.path)).toEqual(['src/a.ts']);
  });

  it('refuses on a policy violation and never reaches the LLM gate', async () => {
    const { ws } = fakeWorkspace('t', {
      raw: `:000000 120000 ${'0'.repeat(40)} ${BLOB} A\0link\0`,
    });
    const deps = passDeps();
    const f = await failureOf(gateTrustedCommit(ws, args(), deps));
    expect(f.type).toBe('AGENT_RUN_PUSH_POLICY');
    expect(f.nonRetryable).toBe(true);
    expect(f.message).toContain('[symlink] link');
    expect(deps.scanDiffForSecurityIssues).not.toHaveBeenCalled();
  });

  it('refuses a sensitive path through the deterministic check, not the model', async () => {
    const { ws } = fakeWorkspace('t', {
      raw: `:000000 100644 ${'0'.repeat(40)} ${BLOB} A\0.env\0`,
    });
    const deps = passDeps();
    deps.checkSensitivePath.mockResolvedValue('blocked by sensitive-file policy');
    const f = await failureOf(gateTrustedCommit(ws, args(), deps));
    expect(f.type).toBe('AGENT_RUN_PUSH_POLICY');
    expect(deps.scanDiffForSecurityIssues).not.toHaveBeenCalled();
  });

  it('refuses a binary file even when its path looks fine', async () => {
    const { ws } = fakeWorkspace('t', { binaryShas: [BLOB] });
    const f = await failureOf(gateTrustedCommit(ws, args(), passDeps()));
    expect(f.type).toBe('AGENT_RUN_PUSH_POLICY');
    expect(f.message).toContain('[binary]');
  });

  it('refuses a change it cannot classify (fails closed)', async () => {
    const { ws } = fakeWorkspace('t', { raw: 'not a raw diff\0x\0' });
    const f = await failureOf(gateTrustedCommit(ws, args(), passDeps()));
    expect(f.type).toBe('AGENT_RUN_PUSH_POLICY');
  });

  it('turns a gate error into SECURITY_GATE_UNAVAILABLE (non-retryable, fail closed)', async () => {
    const { ws } = fakeWorkspace('t');
    const deps = passDeps();
    deps.scanDiffForSecurityIssues.mockRejectedValue(new Error('provider 500'));
    const f = await failureOf(gateTrustedCommit(ws, args(), deps));
    expect(f.type).toBe('SECURITY_GATE_UNAVAILABLE');
    expect(f.nonRetryable).toBe(true);
    expect(f.message).toContain('provider 500');
  });

  it('keeps a budget stop as BUDGET_EXCEEDED instead of relabelling it', async () => {
    const { ws } = fakeWorkspace('t');
    const deps = passDeps();
    deps.scanDiffForSecurityIssues.mockRejectedValue(
      ApplicationFailure.nonRetryable('over', 'BUDGET_EXCEEDED')
    );
    expect((await failureOf(gateTrustedCommit(ws, args(), deps))).type).toBe('BUDGET_EXCEEDED');
  });

  it('turns a critical finding into SECURITY_GATE_FAILURE with the implementer gate text', async () => {
    const { ws } = fakeWorkspace('t');
    const deps = passDeps();
    deps.scanDiffForSecurityIssues.mockResolvedValue({
      findings: [
        {
          category: 'secrets',
          description: 'hardcoded key',
          file: 'src/a.ts',
          line: 3,
          severity: 'CRITICAL',
          suggestedFix: 'remove',
        },
      ],
      passed: false,
    });
    const f = await failureOf(gateTrustedCommit(ws, args(), deps));
    expect(f.type).toBe('SECURITY_GATE_FAILURE');
    expect(f.nonRetryable).toBe(true);
    expect(f.message).toBe(
      'Security scan failed with critical findings:\n[CRITICAL] src/a.ts:3 — secrets: hardcoded key'
    );
  });

  it('refuses a NUL byte in a file that is not binary by name, before any scanner reads it', async () => {
    const { ws } = fakeWorkspace('t', {
      diff: 'diff --git a/src/a.ts b/src/a.ts\nnew file mode 100644\n@@ -0,0 +1 @@\n+a\0b\n',
    });
    const deps = passDeps();
    const f = await failureOf(gateTrustedCommit(ws, args(), deps));
    expect(f.type).toBe('SECURITY_GATE_FAILURE');
    expect(f.message).toContain('hidden-content');
    expect(deps.scanDiffForSecurityIssues).not.toHaveBeenCalled();
  });

  it('hands the scanners a binary file as its strings, never as raw bytes', async () => {
    const { ws } = fakeWorkspace('t', {
      diff:
        'diff --git a/assets/logo.png b/assets/logo.png\nnew file mode 100644\n@@ -0,0 +1 @@\n' +
        '+\x89PNG\0\0\0 the-embedded-string \0\0\n',
    });
    const deps = passDeps();
    await gateTrustedCommit(ws, args(), deps);
    const seen = deps.scanDiffForSecurityIssues.mock.calls[0]?.[0] as string;
    expect(seen).toContain('Binary content of assets/logo.png');
    expect(seen).toContain('the-embedded-string');
    expect(seen).not.toContain('\0');
  });

  it('refuses a diff over agentRun.maxReviewedDiffChars instead of scanning a truncation', async () => {
    const { ws } = fakeWorkspace('t', { diff: 'x'.repeat(900_001) });
    const deps = passDeps();
    const f = await failureOf(gateTrustedCommit(ws, args(), deps));
    expect(f.type).toBe('AGENT_RUN_DIFF_TOO_LARGE');
    expect(f.message).toContain('over the 900000 the security gate is set to scan');
    expect(deps.scanDiffForSecurityIssues).not.toHaveBeenCalled();

    const small = fakeWorkspace('t', { diff: 'x'.repeat(300_001) });
    const g = await failureOf(
      gateTrustedCommit(small.ws, { ...args(), maxDiffChars: 300_000 }, deps)
    );
    expect(g.type).toBe('AGENT_RUN_DIFF_TOO_LARGE');
    expect(g.message).toContain('over the 300000');
    expect(deps.scanDiffForSecurityIssues).not.toHaveBeenCalled();
  });

  it('degrades, rather than aborts, when the advisory code scanner fails', async () => {
    const { ws } = fakeWorkspace('t');
    const deps = passDeps();
    deps.scanDiffForCodeIssues.mockRejectedValue(new Error('patterns'));
    const gated = await gateTrustedCommit(ws, args(), deps);
    expect(gated.codeSecurityFindings).toEqual([]);
  });
});

/** Two files of 200,000 characters each: two parts for a gate that reads 300,000 at once. */
const twoFileDiff = () =>
  `diff --git a/a.ts b/a.ts\n@@ -0,0 +1 @@\n+${'a'.repeat(200_000)}\ndiff --git a/b.ts b/b.ts\n@@ -0,0 +1 @@\n+${'b'.repeat(200_000)}\n`;

/** A gate result: passed unless it carries a CRITICAL finding. */
const scan = (severity?: 'CRITICAL' | 'HIGH', file = 'a.ts') => ({
  findings: severity
    ? [{ category: 'secrets', description: 'd', file, severity, suggestedFix: 'f' }]
    : [],
  passed: severity !== 'CRITICAL',
});

describe('gateTrustedCommit on a diff over one call', () => {
  it('reads a diff of at most 300,000 characters in one call, as before', async () => {
    const { ws } = fakeWorkspace('t', {
      diff: `diff --git a/a.ts b/a.ts\n+${'a'.repeat(299_000)}\n`,
    });
    const deps = passDeps();
    const gated = await gateTrustedCommit(ws, { ...args(), maxDiffChars: 1_000_000 }, deps);
    expect(deps.scanDiffForSecurityIssues).toHaveBeenCalledTimes(1);
    expect(deps.scanDiffForSecurityIssues.mock.calls[0]).toHaveLength(1);
    expect(gated.gateParts).toBe(1);
  });

  it('reads it in parts, each told which part it sees, then one cross-part pass', async () => {
    const { ws } = fakeWorkspace('t', { diff: twoFileDiff() });
    const deps = passDeps();
    deps.scanDiffForSecurityIssues
      .mockResolvedValueOnce(scan())
      .mockResolvedValueOnce(scan('HIGH', 'b.ts'))
      .mockResolvedValueOnce(scan());
    const tracer = new AgentTracer();
    const gated = await gateTrustedCommit(ws, { ...args(), tracer }, deps);
    const calls = deps.scanDiffForSecurityIssues.mock.calls;
    expect(calls).toHaveLength(3);
    const first = calls[0]?.[1]?.message ?? '';
    expect(first).toContain('You are scanning part 1 of 2');
    expect(first).toContain('<untrusted_changed_files>\na.ts\nb.ts\n</untrusted_changed_files>');
    expect(first).toContain('a'.repeat(1000));
    expect(first).not.toContain('b'.repeat(1000));
    expect(calls[1]?.[1]?.message).toContain('You are scanning part 2 of 2');
    // The cross-part pass sees the diffstat and the parts' findings, not the diff.
    const cross = calls[2]?.[1]?.message ?? '';
    expect(cross).toContain(
      '<untrusted_diffstat>\na.ts | +1 -0\nb.ts | +1 -0\n</untrusted_diffstat>'
    );
    expect(cross).toContain('Part 2 of 2: passed\nFiles: b.ts\n- [HIGH] b.ts secrets: d');
    expect(cross).not.toContain('a'.repeat(1000));
    expect(gated.gateParts).toBe(2);
    const events = (
      tracer as unknown as { records: Array<{ toolName: string; outputJson: unknown }> }
    ).records.filter(
      (r) =>
        r.toolName.startsWith('agent_run.security_gate') || r.toolName === 'security_gate.split'
    );
    expect(events.map((e) => [e.toolName, e.outputJson])).toEqual([
      ['security_gate.split', { diffChars: twoFileDiff().length, partChars: 300_000, parts: 2 }],
      [
        'agent_run.security_gate',
        {
          crossPass: true,
          diffChars: twoFileDiff().length,
          maxDiffChars: 900_000,
          parts: 2,
          passed: true,
        },
      ],
    ]);
  });

  it('refuses when any part carries a CRITICAL finding, without the cross-part pass', async () => {
    const { ws } = fakeWorkspace('t', { diff: twoFileDiff() });
    const deps = passDeps();
    deps.scanDiffForSecurityIssues
      .mockResolvedValueOnce(scan())
      .mockResolvedValueOnce(scan('CRITICAL', 'b.ts'));
    const f = await failureOf(gateTrustedCommit(ws, args(), deps));
    expect(f.type).toBe('SECURITY_GATE_FAILURE');
    expect(f.message).toBe(
      'Security scan failed with critical findings:\n[CRITICAL] b.ts — secrets: d'
    );
    expect(deps.scanDiffForSecurityIssues).toHaveBeenCalledTimes(2);
  });

  it('refuses when a part says it did not pass, whatever its findings', async () => {
    const { ws } = fakeWorkspace('t', { diff: twoFileDiff() });
    const deps = passDeps();
    deps.scanDiffForSecurityIssues
      .mockResolvedValueOnce({ findings: [], passed: false })
      .mockResolvedValueOnce(scan());
    const f = await failureOf(gateTrustedCommit(ws, args(), deps));
    expect(f.type).toBe('SECURITY_GATE_FAILURE');
  });

  it('fails closed as SECURITY_GATE_UNAVAILABLE when any part errors', async () => {
    const { ws } = fakeWorkspace('t', { diff: twoFileDiff() });
    const deps = passDeps();
    deps.scanDiffForSecurityIssues
      .mockResolvedValueOnce(scan())
      .mockRejectedValueOnce(new Error('provider 500'));
    const f = await failureOf(gateTrustedCommit(ws, args(), deps));
    expect(f.type).toBe('SECURITY_GATE_UNAVAILABLE');
    expect(f.nonRetryable).toBe(true);
    expect(f.message).toContain('(part 2 of 2): provider 500');
  });

  it('keeps a spend refusal from a part as it is', async () => {
    const { ws } = fakeWorkspace('t', { diff: twoFileDiff() });
    const deps = passDeps();
    deps.scanDiffForSecurityIssues
      .mockResolvedValueOnce(scan())
      .mockRejectedValueOnce(ApplicationFailure.nonRetryable('over budget', 'BUDGET_EXCEEDED'));
    const f = await failureOf(gateTrustedCommit(ws, args(), deps));
    expect(f.type).toBe('BUDGET_EXCEEDED');
  });

  it('refuses when the cross-part pass finds a CRITICAL issue across parts', async () => {
    const { ws } = fakeWorkspace('t', { diff: twoFileDiff() });
    const deps = passDeps();
    deps.scanDiffForSecurityIssues
      .mockResolvedValueOnce(scan())
      .mockResolvedValueOnce(scan())
      .mockResolvedValueOnce(scan('CRITICAL', 'b.ts'));
    const f = await failureOf(gateTrustedCommit(ws, args(), deps));
    expect(f.type).toBe('SECURITY_GATE_FAILURE');
    expect(deps.scanDiffForSecurityIssues).toHaveBeenCalledTimes(3);
  });

  it('fails closed when the cross-part pass errors', async () => {
    const { ws } = fakeWorkspace('t', { diff: twoFileDiff() });
    const deps = passDeps();
    deps.scanDiffForSecurityIssues
      .mockResolvedValueOnce(scan())
      .mockResolvedValueOnce(scan())
      .mockRejectedValueOnce(new Error('timeout'));
    const f = await failureOf(gateTrustedCommit(ws, args(), deps));
    expect(f.type).toBe('SECURITY_GATE_UNAVAILABLE');
    expect(f.message).toContain('(cross-part pass): timeout');
  });

  it('still refuses a NUL byte anywhere in the change before any part is read', async () => {
    const { ws } = fakeWorkspace('t', {
      diff: `${twoFileDiff()}diff --git a/c.ts b/c.ts\nnew file mode 100644\n@@ -0,0 +1 @@\n+a\0b\n`,
    });
    const deps = passDeps();
    const f = await failureOf(gateTrustedCommit(ws, args(), deps));
    expect(f.type).toBe('SECURITY_GATE_FAILURE');
    expect(f.message).toContain('hidden-content');
    expect(deps.scanDiffForSecurityIssues).not.toHaveBeenCalled();
  });

  it('starts no part with too little activity time left, failing closed', async () => {
    const { ws } = fakeWorkspace('t', { diff: twoFileDiff() });
    const deps = passDeps();
    const f = await failureOf(
      gateTrustedCommit(ws, { ...args(), deadlineMs: Date.now() + 5 * 60_000 }, deps)
    );
    expect(f.type).toBe('SECURITY_GATE_UNAVAILABLE');
    expect(f.message).toContain('(part 1 of 2): too little of the activity');
    expect(deps.scanDiffForSecurityIssues).not.toHaveBeenCalled();
  });

  it('starts no cross-part pass with too little time left after the parts', async () => {
    const { ws } = fakeWorkspace('t', { diff: twoFileDiff() });
    const deps = passDeps();
    vi.useFakeTimers({ toFake: ['Date'] });
    // Each part takes two minutes: the second starts with 10.5 left, the cross pass with 8.5.
    const deadlineMs = Date.now() + 12.5 * 60_000;
    deps.scanDiffForSecurityIssues.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 2 * 60_000);
      return scan();
    });
    try {
      const f = await failureOf(gateTrustedCommit(ws, { ...args(), deadlineMs }, deps));
      expect(f.type).toBe('SECURITY_GATE_UNAVAILABLE');
      expect(f.message).toContain('(cross-part pass): too little');
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not held to a deadline a one-call gate does not need', async () => {
    const { ws } = fakeWorkspace('t');
    const deps = passDeps();
    await gateTrustedCommit(ws, { ...args(), deadlineMs: Date.now() }, deps);
    expect(deps.scanDiffForSecurityIssues).toHaveBeenCalledTimes(1);
  });

  it('makes at most two part calls at once', async () => {
    const diff = [0, 1, 2, 3]
      .map((i) => `diff --git a/f${i} b/f${i}\n+${String(i).repeat(200_000)}\n`)
      .join('');
    const { ws } = fakeWorkspace('t', { diff });
    const deps = passDeps();
    let running = 0;
    let peak = 0;
    deps.scanDiffForSecurityIssues.mockImplementation(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return scan();
    });
    const gated = await gateTrustedCommit(ws, args(), deps);
    expect(deps.scanDiffForSecurityIssues).toHaveBeenCalledTimes(5);
    expect(peak).toBe(2);
    expect(gated.gateParts).toBe(4);
  });
});

describe('pushGatedCommit', () => {
  async function gatedIn(ws: Workspace): Promise<GatedCommit> {
    return gateTrustedCommit(ws, args(), passDeps());
  }

  it('pushes the immutable SHA to the branch, from the trusted container only', async () => {
    const { ws, log } = fakeWorkspace('trusted-1');
    const gated = await gatedIn(ws);
    await pushGatedCommit(ws, gated, 'auto/agent-0a1b2c3d');
    expect(ws.gitAuthed).toHaveBeenCalledTimes(1);
    expect(log.at(-1)).toBe(`push origin '${SHA}:refs/heads/auto/agent-0a1b2c3d'`);
    expect(pushEffect).toHaveBeenCalledWith('auto/agent-0a1b2c3d', SHA, expect.any(Function));
  });

  it('refuses a commit gated in a different container', async () => {
    const a = fakeWorkspace('trusted-a');
    const b = fakeWorkspace('trusted-b');
    const gated = await gatedIn(a.ws);
    const f = await failureOf(pushGatedCommit(b.ws, gated, 'auto/x'));
    expect(f.type).toBe('AGENT_RUN_PUSH_POLICY');
    expect(b.ws.gitAuthed).not.toHaveBeenCalled();
    // A refusal before the push is a policy decision, not an effect.
    expect(pushEffect).not.toHaveBeenCalled();
  });

  it.each(['-evil', 'a..b', 'a b', "a'b", ''])('refuses the branch name %j', async (branch) => {
    const { ws } = fakeWorkspace('t');
    const gated = await gatedIn(ws);
    await expect(pushGatedCommit(ws, gated, branch)).rejects.toBeInstanceOf(ApplicationFailure);
    expect(ws.gitAuthed).not.toHaveBeenCalled();
  });

  it('cannot be called with an unchecked commit (compile-time guarantee)', async () => {
    const { ws } = fakeWorkspace('t');
    const forged = { sha: SHA, workspaceId: 't' };
    // @ts-expect-error a plain object is not a GatedCommit; only gateTrustedCommit mints one
    await pushGatedCommit(ws, forged, 'auto/x').catch(() => undefined);
  });
});

describe('commitTrustedTree', () => {
  it('reports an empty change without committing', async () => {
    const { ws, log } = fakeWorkspace('t', { stagedExit: 0 });
    expect(await commitTrustedTree(ws, BASE, 'msg')).toEqual({ empty: true });
    expect(log.some((c) => c.includes('commit -q'))).toBe(false);
  });

  it('commits one engine-authored commit with hooks off, on the base', async () => {
    const { ws, log } = fakeWorkspace('t', { stagedExit: 1 });
    ws.exec.mockImplementation(async (cmd: string) => {
      log.push(cmd);
      if (cmd.endsWith('rev-parse HEAD')) {
        return log.some((c) => c.includes('commit -q')) ? `${SHA}\n` : `${BASE}\n`;
      }
      return '';
    });
    expect(await commitTrustedTree(ws, BASE, "auto: it's a run")).toEqual({
      empty: false,
      sha: SHA,
    });
    const commit = log.find((c) => c.includes('commit -q')) as string;
    expect(commit).toContain('core.hooksPath=/dev/null');
    expect(commit).toContain('--no-verify');
    expect(commit).toContain(`'auto: it'\\''s a run'`);
  });

  describe('the committed message', () => {
    const bot = { email: 'auto-swe@localhost', name: 'auto-swe' };
    const commitFor = async (gitIdentity: Workspace['gitIdentity']): Promise<string> => {
      const { ws, log } = fakeWorkspace('t', { stagedExit: 1 });
      ws.gitIdentity = gitIdentity;
      ws.exec.mockImplementation(async (cmd: string) => {
        log.push(cmd);
        if (cmd.endsWith('rev-parse HEAD')) {
          return log.some((c) => c.includes('commit -q')) ? `${SHA}\n` : `${BASE}\n`;
        }
        return '';
      });
      await commitTrustedTree(ws, BASE, 'auto: run');
      return log.find((c) => c.includes('commit -q')) as string;
    };

    it('ends with the co-author trailer in co-author-trailer mode', async () => {
      const commit = await commitFor({
        author: bot,
        coAuthorTrailer: 'Co-authored-by: Ada Lovelace <ada@example.com>',
        committer: bot,
      });
      expect(commit).toContain(" -m 'auto: run\n\nCo-authored-by: Ada Lovelace <ada@example.com>'");
    });

    it('is the bare message when the identity carries no trailer', async () => {
      const commit = await commitFor({ author: bot, committer: bot });
      expect(commit).toMatch(/ -m 'auto: run'$/);
    });
  });

  it('refuses when the trusted checkout is not at the agent’s base commit', async () => {
    const { ws } = fakeWorkspace('t', { head: 'd'.repeat(40) });
    const f = await failureOf(commitTrustedTree(ws, BASE, 'msg'));
    expect(f.type).toBe('AGENT_RUN_BASE_MISMATCH');
  });
});

describe('importAgentTree', () => {
  it('copies the tree with the daemon, and never gives the agent container a credential path', async () => {
    const agent = fakeWorkspace('agent-1');
    const trusted = fakeWorkspace('trusted-1');
    await importAgentTree(agent.ws, trusted.ws);
    expect(shell.commands[0]).toBe("docker pause 'agent-1'");
    expect(shell.commands[1]).toBe('docker cp agent-1:/workspace/target-repo/. -');
    expect(shell.commands[2]).toContain("docker cp -a - 'trusted-1:/workspace/.agent-stage'");
    expect(agent.ws.gitAuthed).not.toHaveBeenCalled();
    // The trusted tree is replaced and the copied .git is dropped.
    const replace = trusted.log.find((c) =>
      c.includes('cp -a /workspace/.agent-stage/. .')
    ) as string;
    expect(replace).toContain('rm -rf /workspace/.agent-stage/.git');
  });

  it('refuses an archive over the size limit, measured on the host', async () => {
    shell.archiveBytes = 5_000;
    const f = await failureOf(
      importAgentTree(fakeWorkspace('a').ws, fakeWorkspace('t').ws, { maxBytes: 1_000 })
    );
    expect(f.type).toBe('AGENT_RUN_EXPORT_TOO_LARGE');
    // Nothing was imported into the trusted container.
    expect(shell.commands.some((c) => c.startsWith('docker cp -a - '))).toBe(false);
  });

  it('hands the cap to the streaming copy and removes the partial archive', async () => {
    shell.archiveBytes = 5_000;
    shell.written = [];
    const f = await failureOf(
      importAgentTree(fakeWorkspace('a').ws, fakeWorkspace('t').ws, { maxBytes: 1_000 })
    );
    expect(f.type).toBe('AGENT_RUN_EXPORT_TOO_LARGE');
    expect(shell.written).toHaveLength(1);
    await expect(fs.stat(shell.written[0] as string)).rejects.toThrow();
  });
});

describe('nulProbeScript (run under a real sh, against a real object store)', () => {
  const run = async (blobs: Buffer[], extra: string[] = []) => {
    const { execFileSync, spawnSync } = await import('node:child_process');
    const dir = await fs.mkdtemp(`${os.tmpdir()}/nul-probe-`);
    try {
      execFileSync('git', ['init', '-q', dir]);
      const lines = blobs.map((body) => {
        const sha = execFileSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], {
          encoding: 'utf-8',
          input: body,
        }).trim();
        return `${sha} ${body.length}`;
      });
      const r = spawnSync('sh', ['-c', nulProbeScript(`git -C '${dir}'`)], {
        encoding: 'utf-8',
        input: `${[...lines, ...extra].join('\n')}\n`,
      });
      return { flagged: r.stdout.split('\n').filter(Boolean), lines };
    } finally {
      await fs.rm(dir, { force: true, recursive: true });
    }
  };

  it('reports blobs with a NUL byte, and not text blobs', async () => {
    const { flagged, lines } = await run([Buffer.from('hello'), Buffer.from('he\0llo')]);
    expect(flagged).toEqual([lines[1]?.split(' ')[0]]);
  });

  it('fails closed on a blob that cannot be read back (treated as binary)', async () => {
    const missing = 'd'.repeat(40);
    const { flagged } = await run([Buffer.from('hello')], [`${missing} 9`]);
    // Both counts are 0 for an unreadable blob, which used to read as "no NUL".
    expect(flagged).toEqual([missing]);
  });
});

describe('gateTrustedCommit path scopes', () => {
  const Z = '0'.repeat(40);
  const entry = (status: string, p: string, oldMode = '100644', newMode = '100644') =>
    `:${status === 'A' ? '000000' : oldMode} ${status === 'D' ? '000000' : newMode} ${Z} ${status === 'D' ? Z : BLOB} ${status}\0${p}\0`;
  const run = (raw: string, extra: Record<string, unknown> = {}) => {
    const { ws } = fakeWorkspace('t', { raw });
    return gateTrustedCommit(ws, { ...args(), ...extra }, passDeps());
  };
  const scopes = ['src/lib/**', 'docs/*.md', 'README.md'];

  it('passes tree, dir-glob and exact-file matches', async () => {
    const raw = entry('A', 'src/lib/deep/x.ts') + entry('M', 'docs/a.md') + entry('M', 'README.md');
    await expect(run(raw, { pathScopes: scopes })).resolves.toBeTruthy();
  });

  it.each([
    ['sibling dir', entry('A', 'src/other/x.ts')],
    ['dir-glob subdirectory', entry('A', 'docs/sub/a.md')],
    ['dir-glob wrong extension', entry('A', 'docs/a.txt')],
    ['deletion', entry('D', 'src/app.ts')],
    ['case variant', entry('A', 'SRC/lib/x.ts')],
    ['non-NFC path', entry('A', 'src/lib/cafe\u0301.ts').replace('src/lib/', 'docs/')],
    ['mode change outside', entry('M', 'bin/run.sh', '100644', '100755')],
  ])('refuses %s with AGENT_RUN_PATH_OUT_OF_SCOPE', async (_n, raw) => {
    const f = await failureOf(run(raw, { pathScopes: scopes }));
    expect(f.type).toBe('AGENT_RUN_PATH_OUT_OF_SCOPE');
    expect(f.nonRetryable).toBe(true);
  });

  it('refuses symlink and traversal paths whichever rule sees them first', async () => {
    for (const raw of [entry('M', 'link', '100644', '120000'), entry('A', 'src/lib/../../x.ts')]) {
      const f = await failureOf(run(raw, { pathScopes: scopes }));
      expect(['AGENT_RUN_PUSH_POLICY', 'AGENT_RUN_PATH_OUT_OF_SCOPE']).toContain(f.type);
    }
    const t = [{ newMode: '120000', newSha: BLOB, oldMode: '100644', path: 'link', status: 'T' }];
    expect(() => enforcePathScopes(t, scopes, false)).toThrow(/outside the paths/);
    const d = [
      { newMode: '100644', newSha: BLOB, oldMode: '100644', path: 'src/lib/../../x', status: 'A' },
    ];
    expect(() => enforcePathScopes(d, scopes, false)).toThrow(/outside the paths/);
  });

  it('checks both sides of a rename (a delete plus an add)', async () => {
    const raw = entry('D', 'src/app.ts') + entry('A', 'src/lib/app.ts');
    const f = await failureOf(run(raw, { pathScopes: scopes }));
    expect(f.message).toContain('src/app.ts');
    expect(f.message).not.toContain('src/lib/app.ts');
  });

  it('lists at most 10 offenders, with the count, and no control characters', async () => {
    const raw = Array.from({ length: 12 }, (_, i) => entry('A', `out/f${i}.ts`)).join('');
    const f = await failureOf(run(raw, { pathScopes: scopes }));
    expect(f.message).toContain('12 changed path');
    expect(f.message).toContain('out/f9.ts');
    expect(f.message).not.toContain('out/f10.ts');
    // The classifier refuses such names first; the scope rule still never echoes them raw.
    const changes = [
      {
        newMode: '100644',
        newSha: BLOB,
        oldMode: '100644',
        path: 'out/bad\u202e\u0007name',
        status: 'A',
      },
    ];
    let msg = '';
    try {
      enforcePathScopes(changes, scopes, false);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('out/bad??name');
  });

  it('fails closed on unparseable scopes', async () => {
    for (const bad of [['../x'], [], 'src/**', [42], ['a/**/b']]) {
      const f = await failureOf(run(entry('A', 'src/lib/x.ts'), { pathScopes: bad }));
      expect(f.type).toBe('AGENT_RUN_PATH_OUT_OF_SCOPE');
    }
  });

  it('fails closed for an orchestrated run with no scopes', async () => {
    const f = await failureOf(run(entry('A', 'a.ts'), { orchestrated: true }));
    expect(f.type).toBe('AGENT_RUN_PATH_OUT_OF_SCOPE');
  });

  it('runs before the gate and the diff-size bound, and pushes nothing', async () => {
    const deps = passDeps();
    const { ws } = fakeWorkspace('t', { raw: entry('A', 'out/x.ts') });
    await failureOf(gateTrustedCommit(ws, { ...args(), pathScopes: scopes }, deps));
    expect(deps.scanDiffForSecurityIssues).not.toHaveBeenCalled();
    expect(ws.gitAuthed).not.toHaveBeenCalled();
  });

  it('a push-policy violation still reports AGENT_RUN_PUSH_POLICY first', async () => {
    const f = await failureOf(
      run(entry('A', 'src/lib/l', '100644', '120000'), { pathScopes: scopes })
    );
    expect(f.type).toBe('AGENT_RUN_PUSH_POLICY');
  });

  it('without pathScopes the outcome is unchanged', async () => {
    const wide = entry('A', 'anywhere/at/all.ts') + entry('D', 'x/y.ts');
    const a = await run(wide);
    const b = await run(wide, { orchestrated: false, pathScopes: undefined });
    expect(b.sha).toBe(a.sha);
    expect(b.filesChanged).toEqual(a.filesChanged);
    expect(b.diff).toBe(a.diff);
  });
});
