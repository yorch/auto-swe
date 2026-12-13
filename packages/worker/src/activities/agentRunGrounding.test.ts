import type { AdversaryFinding } from '@auto-swe/shared/lib/agentRun';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  artifacts: [] as unknown[],
  copies: [] as Array<{ destroy: ReturnType<typeof vi.fn>; scripts: string[] }>,
  copyOptions: [] as Array<Record<string, unknown>>,
  gateCommand: 'npm test' as string | undefined,
  /** Called when a copy is created (after its setup). */
  onCopy: undefined as (() => void) | undefined,
  patches: [] as string[],
  recorded: [] as Array<Record<string, unknown>>,
  restored: vi.fn(async () => {}),
  reviewArgs: [] as Array<Record<string, unknown>>,
  reviews: [] as unknown[],
  screenMatches: [] as string[],
  testExit: 1,
  verify: vi.fn(),
}));

vi.mock('@auto-swe/shared/db', () => ({
  prisma: { connection: { findUnique: vi.fn(async () => ({ gateCommands: null })) } },
}));
vi.mock('@auto-swe/shared/lib/artifactStore', () => ({
  putArtifact: vi.fn(async (a: unknown) => {
    m.artifacts.push(a);
    return { id: `art-${m.artifacts.length}` };
  }),
}));
vi.mock('../lib/activityContext.js', () => ({
  currentRunningWorkflowRunId: vi.fn(async () => 'run-1'),
}));
vi.mock('../lib/activityLog.js', () => ({ logWarn: vi.fn() }));
vi.mock('../lib/adversaryFindings.js', () => ({
  recordAdversaryFindings: vi.fn(async (input: Record<string, unknown>) => {
    m.recorded.push(input);
  }),
}));
vi.mock('../lib/execUtils.js', () => ({
  throwIfActivityCancelled: vi.fn(),
  withHeartbeat: vi.fn(async (_l: string, p: Promise<unknown>) => p),
}));
vi.mock('../lib/pauseSnapshot.js', () => ({
  readTreePatch: vi.fn(async () => {
    const next = m.patches.shift() ?? 'patch';
    if (next === 'UNREADABLE') {
      throw new Error('git failed');
    }
    return Buffer.from(next);
  }),
  TreePatchTooLargeError: class extends Error {},
}));
vi.mock('../lib/repoConfigResolver.js', () => ({
  resolveRepoGateCommands: vi.fn(async () => ({})),
  workspaceConfigReader: vi.fn(() => ({})),
}));
vi.mock('../lib/ciLogGuard.js', () => ({
  ciLogInjectionMatches: vi.fn(async () => ({ incomplete: false, matches: m.screenMatches })),
  redactCiLog: (s: string) => s,
}));
vi.mock('./gateCommand.js', () => ({ gateCommandFor: vi.fn(() => m.gateCommand) }));
vi.mock('./protectedTests.js', () => ({ restoreProtectedTests: m.restored }));
vi.mock('./workspace.js', () => ({
  createWorkspace: vi.fn(async (...args: unknown[]) => {
    m.copyOptions.push(args[6] as Record<string, unknown>);
    m.onCopy?.();
    const scripts: string[] = [];
    const copy = {
      destroy: vi.fn(async () => {}),
      exec: vi.fn(async (s: string) => {
        scripts.push(s);
        return s.includes('rev-parse HEAD') ? 'base-sha\n' : '';
      }),
      execCapture: vi.fn(async (s: string) => {
        scripts.push(s);
        return { exitCode: m.testExit, stderr: '', stdout: 'FAIL src/a.test.ts' };
      }),
      execStdin: vi.fn(async () => ''),
      scripts,
    };
    m.copies.push(copy);
    return copy;
  }),
}));
vi.mock('./agentRunAdversary.js', async (importOriginal) => ({
  keepMostSevere: (all: AdversaryFinding[], max: number) => ({
    dropped: Math.max(0, all.length - max),
    droppedBlocking: 0,
    kept: all.slice(0, max),
  }),
  outcomeRulings: (await importOriginal<typeof import('./agentRunAdversary.js')>()).outcomeRulings,
  reviewDiffWithAdversary: vi.fn(async (args: Record<string, unknown>) => {
    m.reviewArgs.push(args);
    return m.reviews.shift();
  }),
  verifyWithAdversary: m.verify,
}));

import {
  AdversaryReviewSession,
  applyRulings,
  capHeadTail,
  compareRoundScores,
  extraWorkTimeLeftMs,
} from './agentRunGrounding.js';

const f = (severity: AdversaryFinding['severity'], title: string = severity): AdversaryFinding => ({
  detail: 'd',
  severity,
  title,
});

function verdict(findings: AdversaryFinding[], rulings: unknown[] = [], approved = false) {
  return {
    costUsd: 0.01,
    verdict: { approved, findings, rulings, summary: 's' },
  };
}

function tracer() {
  const events: Array<{ name: string; outputJson: Record<string, unknown> }> = [];
  return { addActivityEvent: vi.fn((e) => events.push(e)), addToolCall: vi.fn(), events };
}

function session(
  over: Partial<ConstructorParameters<typeof AdversaryReviewSession>[0]> = {},
  t = tracer()
) {
  return new AdversaryReviewSession({
    adversary: { model: { spec: 'openai/adv' } } as never,
    adversaryMaxSteps: 15,
    authedCloneUrl: 'https://x/repo.git',
    baseBranch: 'main',
    baseSha: 'base-sha',
    branch: 'auto/agent-1',
    ctx: {} as never,
    maxReviewedDiffChars: 100_000,
    maxToolOutputChars: 20_000,
    repo: { id: 'repo-1', setup: 'setup-field', teamId: 'team-1' } as never,
    rounds: 3,
    task: 'do it',
    timeLeftMs: () => undefined,
    tracer: t as never,
    workerKey: 'implementer',
    workerModelSpec: 'anthropic/worker',
    ...over,
  });
}

const agentWsMock = {
  exec: vi.fn(async (s: string) => (s.includes('rev-parse HEAD') ? 'base-sha\n' : '')),
  execStdin: vi.fn(async () => ''),
  killStrays: vi.fn(async () => {}),
};
const agentWs = agentWsMock as never;

beforeEach(() => {
  m.artifacts = [];
  m.copies = [];
  m.copyOptions = [];
  m.onCopy = undefined;
  m.gateCommand = 'npm test';
  m.patches = [];
  m.recorded = [];
  m.reviews = [];
  m.reviewArgs = [];
  m.screenMatches = [];
  m.testExit = 1;
  m.verify.mockReset();
});

describe('pure helpers', () => {
  it('ranks rounds by CRITICAL, then HIGH, then failing tests, then MEDIUM; later wins ties', () => {
    const r = (round: number, findings: AdversaryFinding[], testsFailed = false) => ({
      findings,
      round,
      testsFailed,
    });
    expect(compareRoundScores(r(1, [f('HIGH')]), r(2, [f('CRITICAL')]))).toBeLessThan(0);
    expect(
      compareRoundScores(r(1, [f('MEDIUM')], true), r(2, [f('MEDIUM'), f('MEDIUM')]))
    ).toBeGreaterThan(0);
    expect(compareRoundScores(r(1, [f('LOW')]), r(2, [f('MEDIUM')]))).toBeLessThan(0);
    expect(compareRoundScores(r(2, []), r(1, []))).toBeLessThan(0);
  });

  it('drops a carried finding ruled fixed or withdrawn with a reason, keeps the rest not new', () => {
    const carried = [
      { ...f('HIGH', 'a'), id: 'f1-1' },
      { ...f('HIGH', 'b'), id: 'f1-2' },
      { ...f('HIGH', 'c'), id: 'f1-3' },
      { ...f('CRITICAL', 'd'), id: 'f1-4' },
    ];
    const out = applyRulings({
      carried,
      rulings: [
        { id: 'f1-1', ruling: 'fixed' },
        { id: 'f1-2', reason: 'not reachable', ruling: 'withdrawn' },
        { id: 'f1-3', ruling: 'withdrawn' },
      ],
      testFinding: { ...f('HIGH', 'tests'), id: 'f2-t' },
    });
    expect(out.kept.map((k) => k.id)).toEqual(['f1-3', 'f1-4', 'f2-t']);
    expect(out.kept[0]?.isNew).toBe(false);
    expect(out.rulings.map((r) => [r.id, r.ruling])).toEqual([
      ['f1-1', 'fixed'],
      ['f1-2', 'withdrawn'],
      ['f1-3', 'not_fixed'],
      ['f1-4', 'not_fixed'],
      ['f2-t', 'not_fixed'],
    ]);
  });

  it('cannot rule the test finding fixed, only withdraw it with a reason', () => {
    const t = { ...f('HIGH'), id: 'f1-t' };
    expect(
      applyRulings({ carried: [], rulings: [{ id: 'f1-t', ruling: 'fixed' }], testFinding: t }).kept
    ).toHaveLength(1);
    expect(
      applyRulings({
        carried: [],
        rulings: [{ id: 'f1-t', reason: 'flaky on base too', ruling: 'withdrawn' }],
        testFinding: t,
      }).kept
    ).toHaveLength(0);
  });

  it('keeps the head and tail of long output', () => {
    const out = capHeadTail(`${'h'.repeat(50)}${'t'.repeat(50)}`, 20);
    expect(out.startsWith('h'.repeat(8))).toBe(true);
    expect(out.endsWith('t'.repeat(12))).toBe(true);
    expect(out).toContain('80 characters of test output left out');
  });

  it('knows no limit outside an activity', () => {
    expect(extraWorkTimeLeftMs()).toBeUndefined();
  });
});

describe('AdversaryReviewSession', () => {
  it('ids findings, approves only without CRITICAL or HIGH, and records each round', async () => {
    const s = session({ rounds: 1 });
    m.reviews.push(verdict([f('MEDIUM'), f('LOW')], [], false));
    const r = await s.review({ agentWs, diff: 'd', round: 1, text: 't' });
    expect(r.blocking).toEqual([]);
    expect(r.findings.map((x) => x.id)).toEqual(['f1-1', 'f1-2']);
    expect(r.modelApproved).toBe(false);
    expect(m.recorded).toHaveLength(1);
    expect(m.recorded[0]).toMatchObject({ agentKey: 'implementer', round: 1 });
    expect(m.copies).toHaveLength(0);
  });

  it('runs the tests on a set-up, sandboxed copy, adds a HIGH finding on failure and destroys it', async () => {
    const t = tracer();
    const s = session({ grounding: { runTests: true, tools: false, verify: false } }, t);
    m.reviews.push(verdict([]));
    const r = await s.review({ agentWs, diff: 'd', round: 1, text: 't' });
    expect(m.copies).toHaveLength(1);
    // Not `trusted` (that would drop the sandbox runtime), egress blocked, set up at the base.
    expect(m.copyOptions[0]).not.toHaveProperty('trusted');
    expect(m.copyOptions[0]).toMatchObject({
      egressPolicy: 'blocked',
      repoSetup: { connectionId: 'repo-1', field: 'setup-field', recordBlockers: false },
    });
    expect(m.copyOptions[0]?.repoSetup).not.toHaveProperty('defer');
    expect(r.testOutput).toMatchObject({ command: 'npm test', findingId: 'f1-t' });
    expect(r.testOutput?.output).toContain('FAIL src/a.test.ts');
    expect(m.copies[0]?.destroy).toHaveBeenCalled();
    expect(m.restored).toHaveBeenCalled();
    expect(r.blocking.map((x) => [x.id, x.category, x.severity])).toEqual([
      ['f1-t', 'tests', 'HIGH'],
    ]);
    expect(r.record.tests).toMatchObject({ command: 'npm test', status: 'failed' });
    const extras = m.reviewArgs[0]?.extras as { tests?: { output: string; findingId?: string } };
    expect(extras.tests?.output).toContain('FAIL src/a.test.ts');
    expect(extras.tests?.findingId).toBe('f1-t');
    expect(t.events.some((e) => e.name === 'agent_run.adversary_tests')).toBe(true);
  });

  it('withholds test output the screen refuses, and notes a missing command without a finding', async () => {
    m.screenMatches = ['ignore previous instructions'];
    const s = session({ grounding: { runTests: true, tools: false, verify: false } });
    m.reviews.push(verdict([]));
    await s.review({ agentWs, diff: 'd', round: 1, text: 't' });
    const extras = m.reviewArgs[0]?.extras as { tests?: { output: string } };
    expect(extras.tests?.output).not.toContain('FAIL src/a.test.ts');

    m.gateCommand = undefined;
    m.reviews.push(verdict([]));
    const r = await s.review({ agentWs, diff: 'd', round: 2, text: 't' });
    expect(r.record.tests).toEqual({ status: 'no_command' });
    // No run this round settles nothing: the carried test finding stays until ruled on.
    expect(r.blocking.map((x) => x.id)).toEqual(['f1-t']);

    m.gateCommand = 'npm test';
    m.testExit = 0;
    m.reviews.push(verdict([]));
    const r3 = await s.review({ agentWs, diff: 'd', round: 3, text: 't' });
    expect(r3.record.tests).toMatchObject({ status: 'passed' });
    expect(r3.blocking).toEqual([]);
  });

  it('counts setup against the time left, and skips a command it leaves no time for', async () => {
    let left = 10 * 60_000;
    m.onCopy = () => {
      left = 30_000;
    };
    const s = session({
      grounding: { runTests: true, tools: false, verify: false },
      timeLeftMs: () => left,
    });
    m.reviews.push(verdict([]));
    const r = await s.review({ agentWs, diff: 'd', round: 1, text: 't' });
    expect(r.record.tests).toMatchObject({ reason: 'time', status: 'skipped' });
    expect(m.copies[0]?.destroy).toHaveBeenCalled();
    expect(m.copies[0]?.scripts.some((x) => x === 'npm test')).toBe(false);
  });

  it('skips extra work and labels it when the activity is short of time', async () => {
    const s = session({
      grounding: { runTests: true, tools: true, verify: true },
      timeLeftMs: () => 1000,
    });
    m.reviews.push(verdict([f('HIGH')]));
    const r = await s.review({ agentWs, diff: 'd', round: 1, text: 't' });
    expect(m.copies).toHaveLength(0);
    expect(m.verify).not.toHaveBeenCalled();
    expect(r.record.tests).toEqual({ reason: 'time', status: 'skipped' });
    expect(r.record.verify).toEqual({ skipped: 'time' });
    expect(r.record.skipped).toEqual(['tests: time', 'tools: time', 'verify: time']);
    expect(r.blocking).toHaveLength(1);
  });

  it('grants read-only tools over a reused copy that is not set up', async () => {
    const s = session({ grounding: { runTests: false, tools: true, verify: false } });
    m.reviews.push({ ...verdict([]), steps: 4 }, { ...verdict([]), steps: 2 });
    const r = await s.review({ agentWs, diff: 'd', round: 1, text: 't' });
    const grant = m.reviewArgs[0]?.grant as { maxSteps: number; tools: Record<string, unknown> };
    expect(grant.maxSteps).toBe(15);
    expect(Object.keys(grant.tools).sort()).toEqual(['grep', 'listDirectory', 'readFile']);
    expect(r.record.toolSteps).toBe(4);
    await s.review({ agentWs, diff: 'd', round: 2, text: 't' });
    expect(m.copies).toHaveLength(1);
    expect(m.copyOptions[0]).toEqual({
      detectedStack: undefined,
      egressPolicy: 'blocked',
      teamId: 'team-1',
    });
    await s.destroy();
    expect(m.copies[0]?.destroy).toHaveBeenCalled();
  });

  it('downgrades a finding the verifier does not confirm, and keeps all when it fails', async () => {
    const s = session({ grounding: { runTests: false, tools: false, verify: true } });
    m.reviews.push(verdict([f('CRITICAL', 'real'), f('HIGH', 'imagined')]));
    m.verify.mockResolvedValueOnce({
      confirmed: new Map([
        ['f1-1', true],
        ['f1-2', false],
      ]),
      costUsd: 0.01,
    });
    const r = await s.review({ agentWs, diff: 'd', round: 1, text: 't' });
    expect(r.blocking.map((x) => x.id)).toEqual(['f1-1']);
    expect(r.findings.find((x) => x.id === 'f1-2')).toMatchObject({
      severity: 'MEDIUM',
      verified: false,
    });
    expect(r.record.verify).toEqual({ confirmed: 1, downgraded: 1 });

    m.reviews.push(verdict([f('HIGH', 'new')], [{ id: 'f1-1', ruling: 'fixed' }]));
    m.verify.mockRejectedValueOnce(new Error('model down'));
    const r2 = await s.review({ agentWs, diff: 'd', round: 2, text: 't' });
    expect(r2.blocking.map((x) => x.id)).toEqual(['f2-1']);
    expect(r2.record.verify).toEqual({ skipped: 'error' });
  });

  it('leaves a finding the verifier does not mention as reported and unverified', async () => {
    const s = session({ grounding: { runTests: false, tools: false, verify: true } });
    m.reviews.push(verdict([f('HIGH', 'a'), f('HIGH', 'b')]));
    m.verify.mockResolvedValueOnce({ confirmed: new Map([['f1-1', true]]), costUsd: 0 });
    const r = await s.review({ agentWs, diff: 'd', round: 1, text: 't' });
    expect(r.findings.find((x) => x.id === 'f1-2')).toMatchObject({ severity: 'HIGH' });
    expect(r.findings.find((x) => x.id === 'f1-2')).not.toHaveProperty('verified');
    expect(r.record.verify).toEqual({ confirmed: 1, downgraded: 0 });
    const recorded = (m.recorded[0]?.findings ?? []) as Array<{
      findingId: string;
      verified: unknown;
    }>;
    expect(recorded.find((x) => x.findingId === 'f1-2')?.verified).toBeNull();
  });

  it('delivers the best-reviewed round, restoring its tree', async () => {
    const t = tracer();
    const s = session({}, t);
    // Round 1, round 2, the last tree read before the restore, then round 1 read back.
    m.patches = ['round-1', 'round-2', 'round-2', 'round-1'];
    m.reviews.push(
      verdict([f('MEDIUM')]),
      verdict(
        [f('HIGH')],
        [{ id: 'x', reason: 'secret sk-live-abcdefghijklmnopqrstuvwx', ruling: 'withdrawn' }]
      )
    );
    await s.review({ agentWs, diff: 'd', round: 1, text: 'one' });
    await s.review({ agentWs, diff: 'd', round: 2, text: 'two' });
    const chosen = await s.chooseDelivery(agentWs);
    expect(chosen?.round).toBe(1);
    expect(chosen?.text).toBe('one');
    expect(chosen?.fallback).toBeUndefined();
    expect(t.events.some((e) => e.name === 'agent_run.adversary_delivered_round')).toBe(true);
    expect(m.artifacts).toHaveLength(2);
    expect(s.outcomeFields().rounds?.map((x) => x.round)).toEqual([1, 2]);
    // The delivered round's rulings (round 1 had none to make).
    expect(s.outcomeFields().rulings).toBeUndefined();
  });

  it('scores a round whose tree could not be kept, and then delivers the tree as it is', async () => {
    const s = session();
    m.patches = ['round-1', 'UNREADABLE'];
    m.reviews.push(verdict([f('HIGH')]), verdict([f('LOW')], [{ id: 'f1-1', ruling: 'fixed' }]));
    await s.review({ agentWs, diff: 'd', round: 1, text: 'one' });
    await s.review({ agentWs, diff: 'd', round: 2, text: 'two' });
    const chosen = await s.chooseDelivery(agentWs);
    expect(chosen?.round).toBe(2);
    expect(chosen?.blocking).toEqual([]);
    expect(agentWsMock.killStrays).not.toHaveBeenCalled();
  });

  it('falls back to the last tree when the better round cannot be restored', async () => {
    const t = tracer();
    const s = session({}, t);
    // The restore reads back something else, so it fails; the last tree is put back.
    m.patches = ['round-1', 'round-2', 'round-2', 'garbage', 'round-2'];
    m.reviews.push(verdict([f('MEDIUM')]), verdict([f('HIGH')]));
    await s.review({ agentWs, diff: 'd', round: 1, text: 'one' });
    await s.review({ agentWs, diff: 'd', round: 2, text: 'two' });
    const chosen = await s.chooseDelivery(agentWs);
    expect(chosen).toMatchObject({ fallback: 'restore_failed', round: 2, text: 'two' });
  });

  it('does not restore when the last tree cannot be read to fall back on', async () => {
    const s = session();
    m.patches = ['round-1', 'round-2', 'UNREADABLE'];
    m.reviews.push(verdict([f('MEDIUM')]), verdict([f('HIGH')]));
    await s.review({ agentWs, diff: 'd', round: 1, text: 'one' });
    await s.review({ agentWs, diff: 'd', round: 2, text: 'two' });
    vi.mocked(agentWsMock.killStrays).mockClear();
    const chosen = await s.chooseDelivery(agentWs);
    expect(chosen).toMatchObject({ fallback: 'tree_unavailable', round: 2 });
    expect(agentWsMock.killStrays).not.toHaveBeenCalled();
  });

  it('fails the run only when neither tree can be put back', async () => {
    const s = session();
    m.patches = ['round-1', 'round-2', 'round-2', 'garbage', 'garbage'];
    m.reviews.push(verdict([f('MEDIUM')]), verdict([f('HIGH')]));
    await s.review({ agentWs, diff: 'd', round: 1, text: 'one' });
    await s.review({ agentWs, diff: 'd', round: 2, text: 'two' });
    await expect(s.chooseDelivery(agentWs)).rejects.toMatchObject({
      type: 'AGENT_RUN_ROUND_RESTORE_FAILED',
    });
  });

  it('reports the delivered round’s rulings, redacted', async () => {
    const s = session({ carried: [{ ...f('HIGH'), id: 'f0-1' }], rounds: 1, startRound: 1 });
    m.reviews.push(
      verdict(
        [],
        [
          {
            id: 'f0-1',
            reason: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789',
            ruling: 'withdrawn',
          },
        ]
      )
    );
    await s.review({ agentWs, diff: 'd', round: 1, text: 't' });
    await s.chooseDelivery(agentWs);
    const rulings = s.outcomeFields().rulings ?? [];
    expect(rulings.map((r) => [r.id, r.ruling])).toEqual([['f0-1', 'withdrawn']]);
    expect(rulings[0]?.reason).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('delivers nothing reviewed when the tree changed after the last review', async () => {
    const s = session();
    m.reviews.push(verdict([f('HIGH')]));
    await s.review({ agentWs, diff: 'd', round: 1, text: 't' });
    s.treeChanged();
    expect(await s.chooseDelivery(agentWs)).toBeUndefined();
  });
});
