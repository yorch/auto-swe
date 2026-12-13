import type { RepoWorkRequest } from '@auto-swe/shared/types/workflow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withEndMarker } from './pinnedGitTestSupport.js';

vi.mock('../lib/runKnowledgeBases.js', () => ({
  loadRunKnowledgeBases: vi.fn(async () => ({ checkouts: [], snapshotIds: [] })),
}));

/**
 * Covers the cross-repo dependency block reaching the implementer's system
 * prompt (repo dependency graph, P2). Everything the activity touches outside
 * that path — workspace, agent, git, scanners — is faked; the assertion is on
 * the `system` message the implementer agent is generated with.
 */

const { checkoutMock, generateMock, loadMock, prismaMock, ticketMock, workspaceMock } = vi.hoisted(
  () => ({
    checkoutMock: vi.fn(),
    generateMock: vi.fn(),
    loadMock: vi.fn(),
    prismaMock: {
      connection: { findUniqueOrThrow: vi.fn() },
      contextSnapshot: { findUnique: vi.fn() },
      workflowRun: { update: vi.fn() },
    },
    ticketMock: vi.fn(async (..._args: unknown[]) => ''),
    workspaceMock: {
      destroy: vi.fn(async () => {}),
      exec: vi.fn(async (_command: string, _options?: { timeoutMs?: number }) => ''),
      execCapture: vi.fn(),
      gitAuthed: vi.fn(async (_subcommand: string) => ''),
      readBaseFile: vi.fn(async (): Promise<string | null> => null),
    },
  })
);

/** The default branch's tip and the commit the workspace is at: distinct, so a base is not a head. */
const DEFAULT_TIP = 'd'.repeat(40);
const WORK_HEAD = 'f'.repeat(40);

/**
 * What the workspace answers by default: the default branch's tip for `origin/<default>`, another
 * commit for `HEAD`, and a one-file patch for the pinned `diff-tree`, so the diff the scanners
 * read is non-empty and base and head differ. Pinned reads echo their end marker like a shell.
 */
async function defaultExec(cmd: string): Promise<string> {
  let out = '';
  if (cmd.includes('rev-parse --verify')) {
    out = cmd.includes('origin/') ? `${DEFAULT_TIP}\n` : `${WORK_HEAD}\n`;
  } else if (cmd.includes('merge-base')) {
    out = `${DEFAULT_TIP}\n`;
  } else if (cmd.includes('diff-tree') && cmd.includes(' --text ')) {
    out = 'diff --git a/x b/x\n';
  }
  return withEndMarker(cmd, out);
}

const fallbackSetting = vi.hoisted(() => ({ on: false }));
const tddSetting = vi.hoisted(() => ({ maxIterations: 1 }));

vi.mock('@auto-swe/shared/db', () => ({ prisma: prismaMock }));

vi.mock('../lib/ticketContext.js', () => ({ loadTicketContext: ticketMock }));

// Which loop drives the implementer is a run-pinned setting; these tests are about
// the Mastra loop, so the registry read answers without a database.
vi.mock('@auto-swe/shared/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@auto-swe/shared/config')>()),
  // `workflow.ticketContextFallback` is a boolean the tests flip; every other key is the runtime.
  resolveSetting: vi.fn(async (key: string) =>
    key === 'workflow.ticketContextFallback' ? fallbackSetting.on : 'mastra'
  ),
}));

vi.mock('@auto-swe/shared/lib/skillScanner', () => ({
  scanSkillContent: vi.fn(async () => ({ safe: true, warnings: [] })),
}));

vi.mock('@auto-swe/shared/lib/systemConfig', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@auto-swe/shared/lib/systemConfig')>()),
  resolveIssueTrackerConfig: vi.fn(async () => ({})),
  resolveWorkflowDefaults: vi.fn(async () => ({
    branchPrefix: 'auto',
    lessonRetrievalLimit: 5,
    lessonRetrievalThreshold: 0.7,
    get maxTddIterations() {
      return tddSetting.maxIterations;
    },
  })),
}));

vi.mock('@auto-swe/shared/lib/trackerSync', async (orig) => ({
  ...(await orig<typeof import('@auto-swe/shared/lib/trackerSync')>()),
  syncTrackerOnEvent: vi.fn(async () => {}),
}));

const pushEffect = vi.hoisted(() =>
  vi.fn(async (_b: string, _s: unknown, push: () => unknown) => push())
);
vi.mock('../lib/effectLedger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/effectLedger.js')>()),
  recordGitPush: pushEffect,
}));

vi.mock('@temporalio/activity', () => ({
  ApplicationFailure: { nonRetryable: (msg: string) => new Error(msg) },
  heartbeat: vi.fn(),
}));

vi.mock('../agents/implementer.js', () => ({
  buildImplementerForActivity: vi.fn(async () => ({
    agent: { generate: generateMock },
    closeMcp: undefined,
    maxSteps: 50,
    promptSuffix: '',
    skills: [],
  })),
  resolveImplementerConfig: vi.fn(async () => ({
    harnessApiRetries: 0,
    harnessContextTokens: 0,
    maxSteps: 50,
    maxToolOutputChars: 20_000,
    skills: [],
    toolKeys: null,
  })),
}));

vi.mock('../agents/securityReviewProcessor.js', () => ({
  scanDiffForSecurityIssues: vi.fn(async () => ({ findings: [], passed: true })),
}));

vi.mock('../lib/activityContext.js', () => ({
  currentAttempt: vi.fn(() => 1),
  currentWorkflowId: vi.fn(() => 'wf-1'),
  currentWorkflowRunId: vi.fn(async () => 'run-1'),
  persistActivityTrace: vi.fn(async () => {}),
  startTraceFlushing: vi.fn(() => () => {}),
  traceWorkspacePreparation: vi.fn(async (_tracer, _key, prepare: () => Promise<unknown>) =>
    prepare()
  ),
}));

vi.mock('../lib/activityLog.js', () => ({ logWarn: vi.fn() }));

vi.mock('../lib/pauseSnapshot.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/pauseSnapshot.js')>()),
  restoreWorkingTree: vi.fn(async () => {}),
  snapshotWorkingTree: vi.fn(async () => ({
    snapshot: {
      artifactId: 'art-9',
      baseSha: 'a'.repeat(40),
      bytes: 321,
      sha256: 'c'.repeat(64),
    },
  })),
}));

// Passes through to the real runner builder; the ask-and-resume tests hand it a fake one.
vi.mock('../agents/implementerRuntimeSelect.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/implementerRuntimeSelect.js')>();
  return { ...actual, buildImplementerTurnRunner: vi.fn(actual.buildImplementerTurnRunner) };
});

vi.mock('../lib/codeSecurityScanner.js', () => ({ scanDiffForCodeIssues: vi.fn(async () => []) }));

// The loop choice has its own tests (agentRuntime, implementerRuntimeSelect);
// these drive the Mastra loop, the default.
vi.mock('../lib/config/agentRuntime.js', () => ({
  resolveAgentRuntime: vi.fn(async () => ({ runtime: 'mastra', source: 'default' })),
}));
// The approved-profile lookup reads the Agent row; these tests bind no profile.
vi.mock('../lib/config/harnessProfile.js', () => ({
  resolveProfileForRuntime: vi.fn(async () => undefined),
}));
vi.mock('../lib/config/contextLookup.js', () => ({
  currentRequestContext: vi.fn(async () => ({ orgId: 'org-1', teamId: 'team-1' })),
}));

const { assertRolePricedMock } = vi.hoisted(() => ({
  assertRolePricedMock: vi.fn(async (_role: string) => {}),
}));
vi.mock('../lib/usdCapGuard.js', () => ({
  assertRolePricedForUsdCap: assertRolePricedMock,
  // The security gate passes spend refusals through; the real check reads the type.
  isSpendRefusal: (err: unknown) =>
    ['BUDGET_EXCEEDED', 'MODEL_PRICE_UNAVAILABLE', 'MODEL_UNPRICED'].includes(
      (err as { type?: string } | null)?.type ?? ''
    ),
}));
const unpriced = () =>
  Object.assign(new Error('Model has no price in the model catalog'), { type: 'MODEL_UNPRICED' });

vi.mock('../lib/costTracking.js', () => ({
  assertBudgetAvailable: vi.fn(async () => {}),
  recordLlmUsage: vi
    .fn()
    .mockResolvedValue({ costUsd: 0, inputTokens: 0, modelSpec: '', outputTokens: 0 }),
}));

vi.mock('../lib/lessonRetrieval.js', () => ({ retrieveSimilarLessons: vi.fn(async () => []) }));

vi.mock('../lib/models.js', () => ({
  getBoundModel: vi.fn(async () => ({
    agent: { id: 'agent-row-4', version: 4 },
    model: {},
    spec: 'anthropic/v4-model',
    systemPrompt: null,
  })),
  resolveSystemPrompt: vi.fn(async () => 'BASE_PROMPT'),
}));

vi.mock('../lib/repoDependencyContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/repoDependencyContext.js')>();
  return { ...actual, checkoutUpstreamRepos: checkoutMock, loadRepoDependencyContext: loadMock };
});

vi.mock('../lib/scm/index.js', () => ({
  getScmProvider: () => ({
    cloneCredentials: vi.fn(async () => ({ authedCloneUrl: 'https://x:t@github.com/a/b.git' })),
    fetchFileContent: async () => null,
    resolveRef: async () => 'base-sha',
  }),
  toRepoRef: (r: unknown) => r,
}));

vi.mock('./workspace.js', () => ({
  createWorkspace: vi.fn(async () => workspaceMock),
  fetchBranchesSubcommand: (branches: string[]) =>
    `fetch origin ${branches.map((b) => `'+refs/heads/${b}:refs/remotes/origin/${b}'`).join(' ')}`,
  gitWithAuthHeader: (s: string) => `HARDENED git ${s}`,
  shellQuote: (s: string) => `'${s}'`,
}));

import { resolveSetting } from '@auto-swe/shared/config';
import { buildImplementerForActivity, resolveImplementerConfig } from '../agents/implementer.js';
import { buildImplementerTurnRunner } from '../agents/implementerRuntimeSelect.js';
import {
  currentAttempt,
  persistActivityTrace,
  startTraceFlushing,
} from '../lib/activityContext.js';
import { logWarn } from '../lib/activityLog.js';
import { AgentTracer } from '../lib/agentTracer.js';
import { scanDiffForCodeIssues } from '../lib/codeSecurityScanner.js';
import { recordLlmUsage } from '../lib/costTracking.js';
import { QUESTIONS, resumeInputFor } from '../lib/pauseResumeFixtures.js';
import { restoreWorkingTree, snapshotWorkingTree } from '../lib/pauseSnapshot.js';
import { executeImplementation } from './executeImplementation.js';
import { TEST_RUN_TIMEOUT_MS } from './utils.js';
import { createWorkspace } from './workspace.js';

const REQUEST: RepoWorkRequest = {
  description: 'Add a health endpoint',
  externalTicketId: 'JIRA-1',
  repoId: 'repo-1',
} as RepoWorkRequest;

/** The `system` message the implementer agent was generated with. */
function systemPrompt(): string {
  const messages = generateMock.mock.calls[0][0] as { content: string; role: string }[];
  return messages.find((m) => m.role === 'system')?.content ?? '';
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(currentAttempt).mockReturnValue(1);
  vi.mocked(scanDiffForCodeIssues).mockResolvedValue([]);
  loadMock.mockResolvedValue('');
  ticketMock.mockResolvedValue('');
  fallbackSetting.on = false;
  tddSetting.maxIterations = 1;
  checkoutMock.mockResolvedValue('');
  generateMock.mockResolvedValue({ text: 'done', usage: { inputTokens: 1, outputTokens: 1 } });
  prismaMock.connection.findUniqueOrThrow.mockResolvedValue({
    defaultBranch: 'main',
    executorImage: null,
    id: 'repo-1',
    organizationName: 'acme',
    repoName: 'api',
  });
  prismaMock.contextSnapshot.findUnique.mockResolvedValue(null);
  prismaMock.workflowRun.update.mockResolvedValue({});
  workspaceMock.exec.mockImplementation(defaultExec);
});

describe('USD-cap guard', () => {
  it('refuses an unpriced model before any workspace exists, and spends nothing', async () => {
    assertRolePricedMock.mockRejectedValueOnce(unpriced());
    await expect(executeImplementation(REQUEST)).rejects.toMatchObject({ type: 'MODEL_UNPRICED' });
    expect(assertRolePricedMock).toHaveBeenCalledWith('implementer');
    expect(vi.mocked(createWorkspace)).not.toHaveBeenCalled();
    expect(generateMock).not.toHaveBeenCalled();
  });

  it('proceeds when the guard passes (an uncapped organization)', async () => {
    await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalled();
  });
});

describe('executeImplementation agent turn', () => {
  it('prices each TDD turn at the bound model and stamps its Agent row on the trace row', async () => {
    const addLlmResponse = vi.spyOn(AgentTracer.prototype, 'addLlmResponse');
    await executeImplementation(REQUEST);
    expect(vi.mocked(recordLlmUsage)).toHaveBeenCalledWith(
      expect.anything(),
      'implementer',
      expect.anything(),
      expect.anything(),
      'anthropic/v4-model'
    );
    expect(addLlmResponse).toHaveBeenCalledWith(
      expect.objectContaining({ agent: { id: 'agent-row-4', version: 4 } })
    );
  });

  it('passes the resolved step budget to every TDD iteration', async () => {
    await executeImplementation(REQUEST);
    expect(generateMock.mock.calls[0]?.[1]).toMatchObject({ maxSteps: 50, toolChoice: 'auto' });
  });

  it("runs the repo's configured runTests command", async () => {
    prismaMock.connection.findUniqueOrThrow.mockResolvedValue({
      defaultBranch: 'main',
      executorImage: null,
      gateCommands: { runTests: 'go test ./...' },
      id: 'repo-1',
      organizationName: 'acme',
      repoName: 'api',
    });
    await executeImplementation(REQUEST);
    const testCall = workspaceMock.exec.mock.calls.find(
      (c: unknown[]) =>
        (c[1] as { timeoutMs?: number } | undefined)?.timeoutMs === TEST_RUN_TIMEOUT_MS
    );
    expect(testCall?.[0]).toBe('{ go test ./...\n} 2>&1');
  });

  it('runs the trusted repository-file test command', async () => {
    workspaceMock.readBaseFile.mockResolvedValueOnce('runTests: make test');
    await executeImplementation(REQUEST);
    const testCall = workspaceMock.exec.mock.calls.find(
      (c) => c[1]?.timeoutMs === TEST_RUN_TIMEOUT_MS
    );
    expect(testCall?.[0]).toBe('{ make test\n} 2>&1');
    expect(workspaceMock.readBaseFile).toHaveBeenCalledWith('.auto-swe/gates.yml');
  });
});

describe('executeImplementation live trace flushing', () => {
  it('flushes the activity tracer while it runs, and stops before the final persist', async () => {
    const calls: string[] = [];
    vi.mocked(startTraceFlushing).mockImplementationOnce(() => {
      calls.push('start');
      return () => calls.push('stop');
    });
    generateMock.mockImplementationOnce(async () => {
      calls.push('generate');
      return { text: 'done', usage: { inputTokens: 1, outputTokens: 1 } };
    });
    vi.mocked(persistActivityTrace).mockImplementationOnce(async () => {
      calls.push('persist');
      return true;
    });

    await executeImplementation(REQUEST);

    expect(calls).toEqual(['start', 'generate', 'stop', 'persist']);
    const [tracer, agentKey] = vi.mocked(startTraceFlushing).mock.calls[0] ?? [];
    expect(agentKey).toBe('implementer');
    expect(tracer).toBe(vi.mocked(persistActivityTrace).mock.calls[0]?.[0]);
  });

  it('still stops flushing and persists when the activity fails', async () => {
    const calls: string[] = [];
    vi.mocked(startTraceFlushing).mockReturnValueOnce(() => calls.push('stop'));
    vi.mocked(persistActivityTrace).mockImplementationOnce(async () => {
      calls.push('persist');
      return true;
    });
    generateMock.mockRejectedValue(new Error('model down'));

    await expect(executeImplementation(REQUEST)).rejects.toThrow();

    expect(calls).toEqual(['stop', 'persist']);
  });
});

describe('executeImplementation base branch', () => {
  it("clones the repository's default branch when the run names no base", async () => {
    const result = await executeImplementation(REQUEST);
    expect(vi.mocked(createWorkspace).mock.calls[0]?.[2]).toBe('main');
    expect(result.baseBranch).toBe('main');
  });

  it("clones, diffs against and reports the payload's base", async () => {
    const result = await executeImplementation({
      ...REQUEST,
      payload: { baseBranch: 'release/1.4' },
    });
    expect(vi.mocked(createWorkspace).mock.calls[0]?.[2]).toBe('release/1.4');
    const base = workspaceMock.exec.mock.calls.find((c: unknown[]) =>
      String(c[0]).includes("'origin/release/1.4^{commit}'")
    );
    expect(base).toBeDefined();
    expect(result.baseBranch).toBe('release/1.4');
  });

  it('starts preview services only for an explicitly browser-granted implementer', async () => {
    prismaMock.connection.findUniqueOrThrow.mockResolvedValueOnce({
      defaultBranch: 'main',
      detectedStack: null,
      executorImage: null,
      id: 'repo-1',
      organizationName: 'acme',
      previewConfig: {
        readyUrl: 'http://localhost:3000',
        services: [{ image: 'mirror.gcr.io/library/redis:7', name: 'redis' }],
        start: 'npm run dev',
      },
      repoName: 'api',
      teamId: 'team-1',
    } as never);
    vi.mocked(resolveImplementerConfig).mockResolvedValueOnce({
      harnessApiRetries: 0,
      harnessContextTokens: 0,
      maxSteps: 50,
      maxToolOutputChars: 20_000,
      skills: [],
      toolKeys: ['browser'],
    });

    await executeImplementation(REQUEST);

    expect(vi.mocked(createWorkspace).mock.calls[0]?.[6]).toMatchObject({
      bundleDelivery: true,
      services: [{ image: 'mirror.gcr.io/library/redis:7', name: 'redis' }],
      teamId: 'team-1',
    });
  });

  it('refuses a malformed base before any workspace exists', async () => {
    await expect(
      executeImplementation({ ...REQUEST, payload: { baseBranch: '-x' } })
    ).rejects.toThrow(/not a valid branch name/);
    expect(vi.mocked(createWorkspace)).not.toHaveBeenCalled();
  });
});

describe('executeImplementation tracker ticket context', () => {
  const run = (ticket?: string) =>
    executeImplementation(
      { ...REQUEST, workRequestId: 'wr-1' } as RepoWorkRequest,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ticket
    );

  it('appends the ticket an earlier step produced to the implementer system prompt, and fetches nothing', async () => {
    fallbackSetting.on = true;
    await run('\n\n## Issue tracker ticket\n<ticket>\nTitle: Health endpoint\n</ticket>');
    const prompt = systemPrompt();
    expect(prompt.startsWith('BASE_PROMPT')).toBe(true);
    expect(prompt).toContain('Title: Health endpoint');
    expect(ticketMock).not.toHaveBeenCalled();
  });

  it('puts the ticket before the cross-repo block, so the dependency graph stays last', async () => {
    loadMock.mockResolvedValue('[CROSS]');
    await run('[TICKET]');
    const prompt = systemPrompt();
    expect(prompt.indexOf('[TICKET]')).toBeGreaterThan(-1);
    expect(prompt.indexOf('[TICKET]')).toBeLessThan(prompt.indexOf('[CROSS]'));
  });

  it('takes an empty ticket from the step as "none", even with the fallback on', async () => {
    fallbackSetting.on = true;
    await run('');
    expect(systemPrompt()).toBe('BASE_PROMPT');
    expect(ticketMock).not.toHaveBeenCalled();
  });

  it('does not fetch on its own while the fallback setting is off', async () => {
    await run();
    expect(ticketMock).not.toHaveBeenCalled();
    expect(systemPrompt()).toBe('BASE_PROMPT');
  });

  it("fetches the run's ticket when no step provided one and the fallback is on", async () => {
    fallbackSetting.on = true;
    ticketMock.mockResolvedValue('[TICKET]');
    await run();
    expect(ticketMock).toHaveBeenCalledWith(expect.objectContaining({ workRequestId: 'wr-1' }));
    expect(systemPrompt()).toContain('[TICKET]');
  });

  it('does not stop the implementation when the fallback lookup rejects', async () => {
    fallbackSetting.on = true;
    ticketMock.mockRejectedValue(new Error('boom'));
    await run();
    expect(systemPrompt()).toBe('BASE_PROMPT');
  });
});

describe('executeImplementation success criteria', () => {
  const run = (criteria?: string[], ticket?: string) =>
    executeImplementation(
      { ...REQUEST, workRequestId: 'wr-1' } as RepoWorkRequest,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ticket,
      criteria
    );

  it('fences the criteria and the open questions into the implementer system prompt', async () => {
    await run(['GET /health returns 200', 'AMBIGUOUS: does it need auth?']);
    const prompt = systemPrompt();
    expect(prompt.startsWith('BASE_PROMPT')).toBe(true);
    expect(prompt).toContain('<criteria>');
    expect(prompt).toContain('- GET /health returns 200');
    expect(prompt).toContain('- Q1: does it need auth?');
    expect(prompt).toMatch(/do not guess/i);
  });

  describe('what the implementer says about the open questions', () => {
    const ask = [
      'GET /health returns 200',
      'AMBIGUOUS: does it need auth?',
      'AMBIGUOUS: which table?',
    ];

    it('records the closing lines of its last message on the code result', async () => {
      generateMock.mockResolvedValue({
        text: 'Done.\nQ1: left unchanged\nQ2: implemented - used orders',
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      const result = await run(ask);
      expect(result.openQuestionNotes).toEqual([
        { note: '', question: 'does it need auth?', resolution: 'left-unchanged' },
        { note: 'used orders', question: 'which table?', resolution: 'implemented' },
      ]);
    });

    it('records nothing when it says nothing, or when there were no open questions', async () => {
      generateMock.mockResolvedValue({ text: 'done', usage: { inputTokens: 1, outputTokens: 1 } });
      expect((await run(ask)).openQuestionNotes).toBeUndefined();
      generateMock.mockResolvedValue({
        text: 'Q1: left unchanged',
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      expect((await run(['GET /health returns 200'])).openQuestionNotes).toBeUndefined();
      expect((await run()).openQuestionNotes).toBeUndefined();
    });
  });

  it('places them after the ticket and before the cross-repo block', async () => {
    loadMock.mockResolvedValue('[CROSS]');
    await run(['GET /health returns 200'], '[TICKET]');
    const prompt = systemPrompt();
    expect(prompt.indexOf('[TICKET]')).toBeLessThan(prompt.indexOf('<criteria>'));
    expect(prompt.indexOf('<criteria>')).toBeLessThan(prompt.indexOf('[CROSS]'));
  });

  it('leaves the prompt byte-identical when no criteria were handed over', async () => {
    await run();
    expect(systemPrompt()).toBe('BASE_PROMPT');
  });

  it('leaves the prompt byte-identical for an empty list', async () => {
    await run([]);
    expect(systemPrompt()).toBe('BASE_PROMPT');
  });
});

describe('executeImplementation cross-repo context', () => {
  it('checks out dependencies before tightening a looser setup phase, before any agent turn', async () => {
    const phase = workspaceMock as typeof workspaceMock & {
      runSetup?: () => Promise<void>;
      finishSetup?: () => Promise<void>;
    };
    const setup = vi.fn(async () => {});
    const finish = vi.fn(async () => {});
    phase.runSetup = setup;
    phase.finishSetup = finish;
    loadMock.mockResolvedValue('BLOCK');
    checkoutMock.mockResolvedValue('SOURCES');
    try {
      await executeImplementation(REQUEST, undefined, undefined, { crossRepoCheckout: true });
      expect(setup.mock.invocationCallOrder[0]).toBeLessThan(
        checkoutMock.mock.invocationCallOrder[0] ?? 0
      );
      expect(checkoutMock.mock.invocationCallOrder[0]).toBeLessThan(
        finish.mock.invocationCallOrder[0] ?? 0
      );
      expect(finish.mock.invocationCallOrder[0]).toBeLessThan(
        generateMock.mock.invocationCallOrder[0] ?? 0
      );
    } finally {
      delete phase.runSetup;
      delete phase.finishSetup;
    }
  });

  it('destroys the workspace and never starts the agent if tightening fails', async () => {
    const phase = workspaceMock as typeof workspaceMock & { finishSetup?: () => Promise<void> };
    phase.finishSetup = vi.fn(async () => {
      throw new Error('setup transition failed');
    });
    try {
      await expect(executeImplementation(REQUEST)).rejects.toThrow('setup transition failed');
      expect(workspaceMock.destroy).toHaveBeenCalled();
      expect(generateMock).not.toHaveBeenCalled();
    } finally {
      delete phase.finishSetup;
    }
  });
  it('appends the dependency block to the implementer system prompt', async () => {
    loadMock.mockResolvedValue('\n\n## Cross-Repo Dependency Context\n- acme/web — kinds: code');

    await executeImplementation(REQUEST);

    expect(loadMock).toHaveBeenCalledWith('repo-1', 'org-1');
    const prompt = systemPrompt();
    expect(prompt.startsWith('BASE_PROMPT')).toBe(true);
    expect(prompt).toContain('## Cross-Repo Dependency Context');
    expect(prompt).toContain('- acme/web — kinds: code');
  });

  it('leaves the prompt unchanged when the graph is empty', async () => {
    await executeImplementation(REQUEST);
    expect(systemPrompt()).toBe('BASE_PROMPT');
  });

  it('leaves the image undefined when the connection pins none, so the config default applies', async () => {
    // The 4th argument must be `undefined`, not a literal. `createWorkspace`
    // resolves `image ?? infra.image`, so ANY string here wins the `??`
    // and the operator's WORKSPACE_IMAGE is never read — which is
    // exactly how it was silently unreachable on every workspace path.
    await executeImplementation(REQUEST);
    expect(vi.mocked(createWorkspace)).toHaveBeenCalled();
    expect(vi.mocked(createWorkspace).mock.calls[0]?.[3]).toBeUndefined();
    // A first run is cut from the branch tip.
    expect(vi.mocked(createWorkspace).mock.calls[0]?.[4]).toBeUndefined();
  });

  it('passes the connection executorImage through when one is pinned', async () => {
    prismaMock.connection.findUniqueOrThrow.mockResolvedValue({
      defaultBranch: 'main',
      executorImage: 'ghcr.io/acme/executor:9',
      id: 'repo-1',
      organizationName: 'acme',
      repoName: 'api',
    });
    await executeImplementation(REQUEST);
    expect(vi.mocked(createWorkspace).mock.calls[0]?.[3]).toBe('ghcr.io/acme/executor:9');
  });

  it('skips the graph read when the step opts out', async () => {
    await executeImplementation(REQUEST, undefined, undefined, { crossRepoContext: false });
    expect(loadMock).not.toHaveBeenCalled();
    expect(systemPrompt()).toBe('BASE_PROMPT');
  });

  it('does not check out upstream repos by default', async () => {
    loadMock.mockResolvedValue('\n\nBLOCK');
    await executeImplementation(REQUEST);
    expect(checkoutMock).not.toHaveBeenCalled();
  });

  it('checks out upstream repos when the expensive tier is enabled', async () => {
    loadMock.mockResolvedValue('\n\nBLOCK');
    checkoutMock.mockResolvedValue('\n\n### Upstream sources checked out locally\n- a → `/x`');

    await executeImplementation(REQUEST, undefined, undefined, { crossRepoCheckout: true });

    expect(checkoutMock).toHaveBeenCalledWith(workspaceMock, 'repo-1', 'org-1');
    expect(systemPrompt()).toContain('Upstream sources checked out locally');
  });

  it('never fails the run when the graph read throws', async () => {
    loadMock.mockRejectedValue(new Error('db down'));
    await expect(executeImplementation(REQUEST)).resolves.toMatchObject({ repoId: 'repo-1' });
    expect(systemPrompt()).toBe('BASE_PROMPT');
  });

  it('never fails the run when the dependency checkout throws', async () => {
    loadMock.mockResolvedValue('\n\nBLOCK');
    checkoutMock.mockRejectedValue(new Error('docker gone'));
    await expect(
      executeImplementation(REQUEST, undefined, undefined, { crossRepoCheckout: true })
    ).resolves.toMatchObject({ repoId: 'repo-1' });
  });
});

describe('executeImplementation shell hygiene', () => {
  it('shell-quotes the repository defaultBranch in the diff command', async () => {
    prismaMock.connection.findUniqueOrThrow.mockResolvedValue({
      defaultBranch: 'main; touch /pwned',
      executorImage: null,
      id: 'repo-1',
      organizationName: 'acme',
      repoName: 'api',
    });
    await executeImplementation(REQUEST);
    const commands = workspaceMock.exec.mock.calls.map((c) => c[0]);
    expect(commands.some((c) => String(c).includes("'origin/main; touch /pwned^{commit}'"))).toBe(
      true
    );
    expect(commands.some((c) => String(c).includes(' origin/main; touch /pwned'))).toBe(false);
  });
});

describe('executeImplementation allowedPaths', () => {
  const BASE = 'a'.repeat(40);
  const HEAD = 'c'.repeat(40);
  const commands = () => workspaceMock.exec.mock.calls.map((c) => c[0]);
  const pushed = () =>
    workspaceMock.gitAuthed.mock.calls.some((c) => (c[0] as string).includes('push origin'));
  /** The guarded step's git calls: the starting commit, the default tip, the committed range. */
  const withRange = (names: string) =>
    workspaceMock.exec.mockImplementation(async (cmd: string) => {
      if (cmd.includes('rev-parse --verify')) {
        return `${cmd.includes('origin/') ? BASE : HEAD}\n`;
      }
      if (cmd.includes('merge-base')) {
        return `${BASE}\n`;
      }
      return withEndMarker(cmd, cmd.includes('diff-tree') ? names : '');
    });

  it('records the guard base before the setup command runs the repository code', async () => {
    withRange('docs/a.md\0');
    const runSetup = vi.fn(async () => {});
    Object.assign(workspaceMock, { runSetup });
    try {
      await executeImplementation(REQUEST, undefined, undefined, undefined, ['docs/a.md']);
    } finally {
      delete (workspaceMock as { runSetup?: unknown }).runSetup;
    }
    const guardRead = commands().findIndex((c) => c.includes('rev-parse --verify'));
    expect(runSetup).toHaveBeenCalledTimes(1);
    expect(workspaceMock.exec.mock.invocationCallOrder[guardRead]).toBeLessThan(
      runSetup.mock.invocationCallOrder[0] as number
    );
  });

  it('reads the starting commit before the agent runs, and checks the committed tree before the push', async () => {
    withRange('docs/a.md\0');
    await executeImplementation(REQUEST, undefined, undefined, undefined, ['docs/a.md']);
    const cmds = commands();
    const start = cmds.findIndex((c) => c.includes('rev-parse --verify'));
    const commit = cmds.findIndex((c) => c.includes('commit --no-verify'));
    const range = cmds.findIndex((c) =>
      c.includes(
        `diff-tree -r --name-only --no-renames --ignore-submodules=none -z ${HEAD} ${HEAD}`
      )
    );
    expect(start).toBeGreaterThanOrEqual(0);
    expect(generateMock.mock.invocationCallOrder[0]).toBeGreaterThan(
      workspaceMock.exec.mock.invocationCallOrder[start] as number
    );
    expect(commit).toBeGreaterThan(start);
    expect(range).toBeGreaterThan(commit);
    expect(
      cmds.every((c) => !c.includes('commit -m') || c.startsWith('GIT_NO_REPLACE_OBJECTS=1'))
    ).toBe(true);
    expect(pushed()).toBe(true);
  });

  it('fails before the push when the committed range names a file outside the list', async () => {
    withRange('docs/a.md\0.github/workflows/x.yml\0');
    await expect(
      executeImplementation(REQUEST, undefined, undefined, undefined, ['docs/a.md'])
    ).rejects.toThrow(/may not change \(\.github\/workflows\/x\.yml\)/);
    expect(pushed()).toBe(false);
  });

  it('pushes exactly the checked commit, and reports it as the head', async () => {
    withRange('docs/a.md\0');
    const result = await executeImplementation(REQUEST, undefined, undefined, undefined, [
      'docs/a.md',
    ]);
    expect(workspaceMock.gitAuthed).toHaveBeenCalledWith(
      `push origin ${HEAD}:refs/heads/'auto/JIRA-1'`
    );
    expect(result.headSha).toBe(HEAD);
    expect(pushEffect).toHaveBeenCalledWith('auto/JIRA-1', HEAD, expect.any(Function));
  });

  it('lets a failed push through unchanged, having handed it to the effect ledger', async () => {
    const rejected = new Error('remote rejected');
    workspaceMock.gitAuthed.mockRejectedValueOnce(rejected);
    await expect(executeImplementation(REQUEST)).rejects.toBe(rejected);
    expect(pushEffect).toHaveBeenCalledTimes(1);
  });

  it('reports a diff of the pushed commit against the base read before the agent ran', async () => {
    withRange('docs/a.md\0');
    await executeImplementation(REQUEST, undefined, undefined, undefined, ['docs/a.md']);
    expect(
      commands().some((c) => c.includes(' --text ') && c.includes(`'${BASE}' '${HEAD}'`))
    ).toBe(true);
  });

  it('pins the same way for a step that sets no list: hooks off, one sha, base before the agent', async () => {
    withRange('diff --git a/x b/x\n');
    const result = await executeImplementation(REQUEST);
    const cmds = commands();
    // The commit is the hardened one, never the hook-enabled `git commit`.
    expect(cmds.some((c) => c.includes('commit --no-verify'))).toBe(true);
    expect(cmds).not.toContain(
      "git diff --cached --quiet || git commit -m 'auto: implement JIRA-1'"
    );
    // The push names the commit, the report names the same commit, and the scanned diff is the
    // recorded base against it.
    expect(workspaceMock.gitAuthed).toHaveBeenCalledWith(
      `push origin ${HEAD}:refs/heads/'auto/JIRA-1'`
    );
    expect(result.headSha).toBe(HEAD);
    expect(cmds.some((c) => c.includes(' --text ') && c.includes(`'${BASE}' '${HEAD}'`))).toBe(
      true
    );
    // The base is read before the agent; nothing resolves `origin/<default>` afterwards.
    const lastAgentTurn = generateMock.mock.invocationCallOrder.at(-1) as number;
    const afterAgent = workspaceMock.exec.mock.calls
      .map((c, i) => ({
        cmd: c[0] as string,
        order: workspaceMock.exec.mock.invocationCallOrder[i] as number,
      }))
      .filter((e) => e.order > lastAgentTurn);
    expect(afterAgent.some((e) => e.cmd.includes("'origin/main^{commit}'"))).toBe(false);
    expect(pushed()).toBe(true);
  });

  it('fails closed, before the paid session, when the starting commit cannot be read', async () => {
    workspaceMock.exec.mockImplementation(async (cmd: string) => {
      if (cmd.includes('rev-parse --verify')) {
        throw new Error('fatal: bad revision');
      }
      return withEndMarker(cmd, '');
    });
    await expect(executeImplementation(REQUEST)).rejects.toThrow(
      /Could not read the commit the workspace started from/
    );
    expect(generateMock).not.toHaveBeenCalled();
    expect(pushed()).toBe(false);
  });

  it('fails closed when the diff reads empty although the trees differ', async () => {
    workspaceMock.exec.mockImplementation(async (cmd: string) => {
      if (cmd.includes('rev-parse --verify')) {
        return `${cmd.includes('origin/') ? BASE : HEAD}\n`;
      }
      if (cmd.includes('merge-base')) {
        return `${BASE}\n`;
      }
      if (cmd.includes('^{tree}')) {
        return `${BASE}\n${HEAD}\n`;
      }
      if (cmd.includes('diff-tree') && cmd.includes('--name-only')) {
        return withEndMarker(cmd, 'x.ts\0');
      }
      return withEndMarker(cmd, '');
    });
    await expect(executeImplementation(REQUEST)).rejects.toThrow(
      /diff read as empty although the committed tree differs/
    );
  });

  it('refuses a diff too large for the security gate before the push, and asks no model', async () => {
    const { scanDiffForSecurityIssues } = await import('../agents/securityReviewProcessor.js');
    const { SECURITY_GATE_MAX_DIFF_CHARS } = await import('../lib/securityGate.js');
    const huge = `diff --git a/x b/x\n+${'a'.repeat(SECURITY_GATE_MAX_DIFF_CHARS)}\n`;
    withRange(huge);
    await expect(executeImplementation(REQUEST)).rejects.toThrow(
      /over the \d+ the security gate can scan/
    );
    expect(pushed()).toBe(false);
    expect(pushEffect).not.toHaveBeenCalled();
    expect(scanDiffForSecurityIssues).not.toHaveBeenCalled();
  });
});

describe('executeImplementation retry safety', () => {
  const execCommands = () => workspaceMock.exec.mock.calls.map((c) => c[0]);

  it('starts from the clone HEAD on the first attempt', async () => {
    await executeImplementation(REQUEST);
    expect(workspaceMock.gitAuthed).not.toHaveBeenCalledWith(
      "fetch origin '+refs/heads/auto/JIRA-1:refs/remotes/origin/auto/JIRA-1'"
    );
    expect(execCommands()).not.toContain("git reset --hard origin/'auto/JIRA-1'");
  });

  it('syncs to the branch a previous attempt pushed when retried', async () => {
    vi.mocked(currentAttempt).mockReturnValue(2);
    await executeImplementation(REQUEST);
    expect(workspaceMock.gitAuthed).toHaveBeenCalledWith(
      "fetch origin '+refs/heads/auto/JIRA-1:refs/remotes/origin/auto/JIRA-1'"
    );
    expect(execCommands()).toContain("git reset --hard origin/'auto/JIRA-1'");
    // The push still happens after the agent's work.
    expect(workspaceMock.gitAuthed).toHaveBeenLastCalledWith(
      `push origin ${WORK_HEAD}:refs/heads/'auto/JIRA-1'`
    );
  });

  it('works on the branch the request carries, not the ticket’s, and a retry resumes that one', async () => {
    const request = { ...REQUEST, branchName: 'auto/JIRA-1-ab12cd34' };
    await executeImplementation(request);
    expect(workspaceMock.gitAuthed).toHaveBeenLastCalledWith(
      `push origin ${WORK_HEAD}:refs/heads/'auto/JIRA-1-ab12cd34'`
    );
    vi.mocked(currentAttempt).mockReturnValue(2);
    await executeImplementation(request);
    expect(execCommands()).toContain("git reset --hard origin/'auto/JIRA-1-ab12cd34'");
    expect(execCommands()).not.toContain("git reset --hard origin/'auto/JIRA-1'");
  });

  it('proceeds from the clone when the retry finds nothing pushed yet', async () => {
    vi.mocked(currentAttempt).mockReturnValue(2);
    workspaceMock.gitAuthed.mockImplementation(async (sub: string) => {
      if (sub.startsWith('fetch')) {
        throw new Error("fatal: couldn't find remote ref");
      }
      return '';
    });
    await expect(executeImplementation(REQUEST)).resolves.toMatchObject({ branch: 'auto/JIRA-1' });
  });

  it('skips the commit when nothing is staged so a no-op retry still pushes', async () => {
    await executeImplementation(REQUEST);
    expect(
      execCommands().some(
        (c) =>
          c.includes('diff --cached --quiet') &&
          c.includes('|| ') &&
          c.includes('commit --no-verify')
      )
    ).toBe(true);
  });

  it('degrades the advisory code-security scan instead of failing the run', async () => {
    vi.mocked(scanDiffForCodeIssues).mockRejectedValue(new Error('pattern db down'));
    await expect(executeImplementation(REQUEST)).resolves.toMatchObject({
      codeSecurityFindings: undefined,
      repoId: 'repo-1',
    });
  });

  it('gives the test run the long timeout instead of the 2-minute exec default', async () => {
    await executeImplementation(REQUEST);
    const testCall = workspaceMock.exec.mock.calls.find(
      (c) => c[1]?.timeoutMs === TEST_RUN_TIMEOUT_MS
    );
    expect(testCall).toBeDefined();
  });

  it('destroys the workspace and persists the trace when the runtime fails to close', async () => {
    vi.mocked(buildImplementerForActivity).mockResolvedValueOnce({
      agent: { generate: generateMock },
      closeMcp: vi.fn(async () => {
        throw new Error('mcp close failed');
      }),
      maxSteps: 50,
      promptSuffix: '',
      skills: [],
    } as never);
    await expect(executeImplementation(REQUEST)).resolves.toMatchObject({ repoId: 'repo-1' });
    expect(vi.mocked(logWarn)).toHaveBeenCalledWith('implementer runtime failed to close', {
      error: 'mcp close failed',
    });
    expect(vi.mocked(persistActivityTrace)).toHaveBeenCalledTimes(1);
    expect(workspaceMock.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('executeImplementation unrunnable test command', () => {
  const isTestRun = (c: unknown[]) =>
    (c[1] as { timeoutMs?: number } | undefined)?.timeoutMs === TEST_RUN_TIMEOUT_MS;

  /** Make the test run (and only it) reject like a failed `docker exec`. */
  function failTestRun(fields: Record<string, unknown>) {
    workspaceMock.exec.mockImplementation(
      async (command: string, options?: { timeoutMs?: number }) => {
        if (options?.timeoutMs === TEST_RUN_TIMEOUT_MS) {
          throw Object.assign(new Error('Command failed'), fields);
        }
        return defaultExec(command);
      }
    );
  }

  beforeEach(() => {
    tddSetting.maxIterations = 3;
  });

  it('stops after the first unrunnable iteration instead of re-running the agent', async () => {
    failTestRun({ code: 127, stdout: 'sh: bun: not found' });
    await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(workspaceMock.exec.mock.calls.filter(isTestRun)).toHaveLength(1);
  });

  it('records a tdd.test_unrunnable event with the iteration, command and trimmed output', async () => {
    const eventSpy = vi.spyOn(AgentTracer.prototype, 'addActivityEvent');
    failTestRun({
      code: 1,
      stdout: `HEAD\nnpm error Missing script: "test"${'x'.repeat(2000)}TAIL`,
    });
    await executeImplementation(REQUEST);
    const events = eventSpy.mock.calls
      .map(([e]) => e)
      .filter((e) => e.name === 'tdd.test_unrunnable');
    expect(events).toHaveLength(1);
    expect(events[0].inputJson).toEqual({ iteration: 0 });
    const out = events[0].outputJson as { command: string; output: string; reason: string };
    expect(out.command).toBe('npm test');
    expect(out.reason).toContain('Missing script');
    expect(out.output).toHaveLength(1000);
    expect(out.output.endsWith('TAIL')).toBe(true);
    expect(out.output).not.toContain('HEAD');
  });

  it('stops after one pass when npm cannot find a package.json (non-repo-Node workspace)', async () => {
    const eventSpy = vi.spyOn(AgentTracer.prototype, 'addActivityEvent');
    failTestRun({
      code: 254,
      stdout: [
        'npm error code ENOENT',
        'npm error syscall open',
        'npm error path /workspace/target-repo/package.json',
        'npm error errno -2',
        'npm error enoent Could not read package.json: Error: ENOENT: no such file or directory',
      ].join('\n'),
    });
    const result = await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(workspaceMock.exec.mock.calls.filter(isTestRun)).toHaveLength(1);
    const events = eventSpy.mock.calls
      .map(([e]) => e)
      .filter((e) => e.name === 'tdd.test_unrunnable');
    expect(events).toHaveLength(1);
    expect((events[0].outputJson as { reason: string }).reason).toBe(
      'npm reports no package.json in the workspace'
    );
    expect(result.implementationNotes).toContain(
      'could not run in the workspace (npm reports no package.json in the workspace)'
    );
  });

  it('keeps iterating when the missing-package.json text comes with exit 1 (a nested run in a failing suite)', async () => {
    failTestRun({
      code: 1,
      stdout:
        'npm error enoent Could not read package.json: Error: ENOENT: no such file\nTests: 1 failed',
    });
    await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalledTimes(3);
  });

  it('says plainly that the test command could not run, with the command and cause', async () => {
    failTestRun({ code: 127, stdout: 'sh: npm: not found' });
    const result = await executeImplementation(REQUEST);
    expect(result.implementationNotes).toContain('could not run in the workspace');
    expect(result.implementationNotes).toContain('npm test');
    expect(result.implementationNotes).toContain('127');
    expect(result.implementationNotes).not.toContain('(max)');
    expect(result.implementationNotes).not.toContain('not executed');
    expect(result.testResults).toMatchObject({ failing: 1, passed: false });
  });

  it('still commits and pushes the work', async () => {
    failTestRun({ code: 127, stdout: 'sh: bun: not found' });
    await executeImplementation(REQUEST);
    const commands = workspaceMock.exec.mock.calls.map((c) => c[0]);
    expect(commands).toContain('git add -A');
    expect(workspaceMock.gitAuthed).toHaveBeenCalledWith(expect.stringContaining('push origin'));
  });

  it('keeps iterating up to the maximum when tests ran and failed', async () => {
    failTestRun({ code: 1, stdout: 'Tests: 2 failed, 5 passed' });
    const result = await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalledTimes(3);
    expect(result.implementationNotes).toContain('3 (max) TDD iterations');
  });

  it('stops as soon as the tests pass', async () => {
    workspaceMock.exec.mockImplementation(
      async (cmd: string) => (await defaultExec(cmd)) || 'Tests  4 passed (4)'
    );
    const result = await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(result.implementationNotes).toContain('Tests passing');
  });
});

describe('executeImplementation test command that finds no tests', () => {
  const isTestRun = (c: unknown[]) =>
    (c[1] as { timeoutMs?: number } | undefined)?.timeoutMs === TEST_RUN_TIMEOUT_MS;
  const pythonStack = { components: [{ path: '', stacks: ['python'] }], evidence: [] };

  function repoWith(fields: Record<string, unknown>) {
    prismaMock.connection.findUniqueOrThrow.mockResolvedValue({
      defaultBranch: 'main',
      // Named, so the stack's image is not looked up (that needs the infra settings).
      executorImage: 'ghcr.io/acme/executor:1',
      id: 'repo-1',
      organizationName: 'acme',
      repoName: 'api',
      ...fields,
    });
  }

  /** Make the test run answer: reject with `fields`, or resolve with `stdout`. */
  function testRun(outcome: { reject: Record<string, unknown> } | { stdout: string }) {
    workspaceMock.exec.mockImplementation(
      async (command: string, options?: { timeoutMs?: number }) => {
        if (options?.timeoutMs !== TEST_RUN_TIMEOUT_MS) {
          return defaultExec(command);
        }
        if ('reject' in outcome) {
          throw Object.assign(new Error('Command failed'), outcome.reject);
        }
        return outcome.stdout;
      }
    );
  }

  const notesFor = (command: string, run = 1) =>
    `The test command \`${command}\` found no tests to run, so the TDD loop stopped after test run ${run}; set \`runTests\` for this repository.`;
  const unreadableNotes = (command: string, run: number) =>
    `The test command \`${command}\` exited 0 but printed no test counts, so whether tests ran could not be determined; the TDD loop stopped after test run ${run}. Set \`runTests\` for this repository for a command whose output can be read.`;

  beforeEach(() => {
    tddSetting.maxIterations = 3;
    repoWith({ detectedStack: pythonStack });
  });

  it('stops after one run when a stack command exits 5, with the event and notes', async () => {
    const eventSpy = vi.spyOn(AgentTracer.prototype, 'addActivityEvent');
    testRun({ reject: { code: 5, stdout: `HEAD${'x'.repeat(2000)}no tests ran` } });
    const result = await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(workspaceMock.exec.mock.calls.filter(isTestRun)).toHaveLength(1);
    const events = eventSpy.mock.calls
      .map(([e]) => e)
      .filter((e) => e.name === 'tdd.no_tests_found');
    expect(events).toHaveLength(1);
    expect(events[0].inputJson).toEqual({ iteration: 0 });
    const out = events[0].outputJson as { command: string; output: string; reason: string };
    expect(out.command).toBe('python -m pytest');
    expect(out.reason).toBe('exit status 5: no tests ran');
    expect(out.output).toHaveLength(1000);
    expect(out.output.endsWith('no tests ran')).toBe(true);
    expect(result.implementationNotes).toBe(notesFor('python -m pytest'));
    expect(result.testResults).toMatchObject({ failing: 0, passed: false, total: 0 });
  });

  it('still commits and pushes the work', async () => {
    testRun({ reject: { code: 5, stdout: 'no tests ran' } });
    await executeImplementation(REQUEST);
    expect(workspaceMock.exec.mock.calls.map((c) => c[0])).toContain('git add -A');
    expect(workspaceMock.gitAuthed).toHaveBeenCalledWith(expect.stringContaining('push origin'));
  });

  it('stops after one run when a stack command exits 0 with `[no test files]`', async () => {
    const eventSpy = vi.spyOn(AgentTracer.prototype, 'addActivityEvent');
    repoWith({ detectedStack: { components: [{ path: '', stacks: ['go'] }], evidence: [] } });
    testRun({ stdout: '?   \texample.com/x\t[no test files]' });
    const result = await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(workspaceMock.exec.mock.calls.filter(isTestRun)).toHaveLength(1);
    expect(result.implementationNotes).toBe(unreadableNotes('go test ./...', 1));
    expect(
      eventSpy.mock.calls.map(([e]) => e).filter((e) => e.name === 'tdd.tests_unreadable')
    ).toHaveLength(1);
  });

  it('says a green quiet Maven run printed no counts, rather than that no tests exist', async () => {
    repoWith({ detectedStack: { components: [{ path: '', stacks: ['jvm'] }], evidence: [] } });
    testRun({ stdout: '' });
    const result = await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(result.implementationNotes).toContain('exited 0 but printed no test counts');
    expect(result.implementationNotes).not.toContain('found no tests');
  });

  it('names the run that stopped the loop when it is not the first', async () => {
    let runs = 0;
    workspaceMock.exec.mockImplementation(
      async (command: string, options?: { timeoutMs?: number }) => {
        if (options?.timeoutMs !== TEST_RUN_TIMEOUT_MS) {
          return defaultExec(command);
        }
        runs += 1;
        if (runs === 1) {
          throw Object.assign(new Error('Command failed'), { code: 1, stdout: '1 failed' });
        }
        throw Object.assign(new Error('Command failed'), { code: 5, stdout: 'no tests ran' });
      }
    );
    const result = await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalledTimes(2);
    expect(result.implementationNotes).toBe(notesFor('python -m pytest', 2));
  });

  it('keeps iterating when a stack command fails with real failures (exit 1)', async () => {
    testRun({ reject: { code: 1, stdout: '2 failed, 5 passed' } });
    const result = await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalledTimes(3);
    expect(result.implementationNotes).toContain('3 (max) TDD iterations. Tests failing.');
  });

  it('keeps iterating when a configured runTests finds no tests', async () => {
    repoWith({ detectedStack: pythonStack, gateCommands: { runTests: 'pytest -q' } });
    testRun({ reject: { code: 5, stdout: 'no tests ran' } });
    await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalledTimes(3);
    testRun({ stdout: '' });
    generateMock.mockClear();
    await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalledTimes(3);
  });

  it('keeps iterating for a Node command, whatever its exit', async () => {
    repoWith({});
    testRun({ reject: { code: 5, stdout: 'no tests ran' } });
    await executeImplementation(REQUEST);
    expect(generateMock).toHaveBeenCalledTimes(3);
  });

  it('words a final not-run result as not run in the notes', async () => {
    repoWith({});
    testRun({ stdout: '' });
    const result = await executeImplementation(REQUEST);
    expect(result.implementationNotes).toContain('Tests not run.');
  });
});

describe('executeImplementation ask and resume', () => {
  const runTurn = vi.fn();
  const closeRunner = vi.fn(async () => {});
  const fakeRunner = {
    agent: { id: 'agent-row-4', version: 4 },
    boundModelSpec: 'anthropic/v4-model',
    close: closeRunner,
    kind: 'claude-code',
    kindSource: 'default',
    maxSteps: 50,
    promptSuffix: '',
    runtime: { runTurn },
    skills: [],
    systemPrompt: (base: string) => base,
    toolKeys: null,
  };
  const surface = (extra: Record<string, unknown> = {}) => ({
    agentKey: 'implementer',
    branch: 'auto/JIRA-1',
    iteration: 0,
    kind: 'executeImplementation',
    ...extra,
  });
  const isTestRun = (c: unknown[]) =>
    (c[1] as { timeoutMs?: number } | undefined)?.timeoutMs === TEST_RUN_TIMEOUT_MS;
  const failTests = () =>
    workspaceMock.exec.mockImplementation(
      async (command: string, options?: { timeoutMs?: number }) => {
        if (options?.timeoutMs === TEST_RUN_TIMEOUT_MS) {
          throw Object.assign(new Error('Command failed'), {
            code: 1,
            stdout: 'Tests: 2 failed, 5 passed',
          });
        }
        return defaultExec(command);
      }
    );
  const answer = { text: 'turn done', toolCallCount: 0 };

  beforeEach(() => {
    tddSetting.maxIterations = 3;
    runTurn.mockReset();
    runTurn.mockResolvedValue(answer);
    vi.mocked(buildImplementerTurnRunner).mockResolvedValue(fakeRunner as never);
  });
  afterEach(() => {
    vi.mocked(buildImplementerTurnRunner).mockReset();
  });

  it('runs unattended by default: the runner is built without allowPause and the result is a code result', async () => {
    const result = await executeImplementation(REQUEST);
    expect(vi.mocked(buildImplementerTurnRunner).mock.calls[0]?.[0]).not.toHaveProperty(
      'allowPause'
    );
    expect(result).toHaveProperty('diff');
    expect(result).not.toHaveProperty('needsInput');
    expect(snapshotWorkingTree).not.toHaveBeenCalled();
    expect(restoreWorkingTree).not.toHaveBeenCalled();
  });

  it('asks the runner to allow pausing when the input says so', async () => {
    await executeImplementation(
      REQUEST,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      '',
      undefined,
      {
        allowPause: true,
      }
    );
    expect(vi.mocked(buildImplementerTurnRunner)).toHaveBeenCalledWith(
      expect.objectContaining({ allowPause: true })
    );
  });

  it('stops at a question: saves the tree and returns it, with no test run, commit, push or scan', async () => {
    runTurn.mockResolvedValueOnce({ needsInput: QUESTIONS, text: 'which db?', toolCallCount: 0 });
    // The first command is the read of the commit the checkout starts at.
    workspaceMock.exec.mockResolvedValueOnce(`${'d'.repeat(40)}\n`);
    const events = vi.spyOn(AgentTracer.prototype, 'addActivityEvent');

    const result = await executeImplementation(
      REQUEST,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      '',
      undefined,
      { allowPause: true }
    );

    expect(result).toMatchObject({
      needsInput: {
        questions: QUESTIONS,
        resume: {
          snapshot: { artifactId: 'art-9' },
          surface: { agentKey: 'implementer', branch: 'auto/JIRA-1', iteration: 0 },
          version: 1,
        },
      },
    });
    expect(runTurn).toHaveBeenCalledTimes(1);
    const commands = workspaceMock.exec.mock.calls.map((c) => c[0]);
    expect(workspaceMock.exec.mock.calls.filter(isTestRun)).toHaveLength(0);
    expect(commands).not.toContain('git add -A');
    expect(commands.some((c) => c.includes('commit -') || c.includes('git commit'))).toBe(false);
    expect(workspaceMock.gitAuthed).not.toHaveBeenCalledWith(expect.stringContaining('push'));
    expect(pushEffect).not.toHaveBeenCalled();
    expect(scanDiffForCodeIssues).not.toHaveBeenCalled();
    expect(snapshotWorkingTree).toHaveBeenCalledWith(workspaceMock, {
      runId: 'run-1',
      startSha: 'd'.repeat(40),
    });
    expect(events).toHaveBeenCalledWith({
      name: 'agent.paused',
      outputJson: { questions: 1, snapshotBytes: 321, surface: 'executeImplementation' },
    });
    expect(closeRunner).toHaveBeenCalledTimes(1);
    expect(workspaceMock.destroy).toHaveBeenCalledTimes(1);
    expect(persistActivityTrace).toHaveBeenCalledTimes(1);
    events.mockRestore();
  });

  it('saves the iteration and the last test result when a later iteration pauses', async () => {
    failTests();
    runTurn
      .mockResolvedValueOnce(answer)
      .mockResolvedValueOnce({ needsInput: QUESTIONS, text: 'which db?', toolCallCount: 0 });

    const result = await executeImplementation(
      REQUEST,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      '',
      undefined,
      { allowPause: true }
    );

    expect(runTurn).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      needsInput: {
        resume: {
          surface: { iteration: 1, previousTestResult: { failing: 1, passed: false } },
        },
      },
    });
    // Only the first iteration's tests ran.
    expect(workspaceMock.exec.mock.calls.filter(isTestRun)).toHaveLength(1);
  });

  it('restores the tree before the first turn, continues at the saved iteration and keeps the total bound', async () => {
    failTests();
    const previous = {
      duration_ms: 5,
      failing: 2,
      passed: false,
      passing: 1,
      stdout: 'earlier failure',
      total: 3,
    };

    await executeImplementation(
      REQUEST,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      '',
      undefined,
      {
        allowPause: true,
        resumeInput: resumeInputFor(surface({ iteration: 1, previousTestResult: previous })),
      }
    );

    expect(restoreWorkingTree).toHaveBeenCalledWith(
      workspaceMock,
      expect.objectContaining({ artifactId: 'art-1' })
    );
    // The checkout is cut from the commit the tree was saved against, not the branch tip, so
    // the patch applies however far the base branch has moved meanwhile.
    expect(vi.mocked(createWorkspace).mock.calls[0]?.[4]).toBe('a'.repeat(40));
    // Iterations 1 and 2 of 3: the paused iteration is not repeated from zero.
    expect(runTurn).toHaveBeenCalledTimes(2);
    const first = runTurn.mock.calls[0]?.[0].user as string;
    const second = runTurn.mock.calls[1]?.[0].user as string;
    expect(first).toContain('[answers: begin]');
    expect(first).toContain('| Postgres');
    expect(first).toContain('"iteration":1');
    expect(first).toContain('earlier failure');
    // Later turns of the same session are the plain message.
    expect(second).not.toContain('[answers: begin]');
    expect(JSON.parse(second)).toMatchObject({ iteration: 2 });
  });

  it('does not sync to the pushed branch on a retry of a resumed run', async () => {
    vi.mocked(currentAttempt).mockReturnValue(2);
    await executeImplementation(
      REQUEST,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      '',
      undefined,
      { allowPause: true, resumeInput: resumeInputFor(surface({ iteration: 0 })) }
    );
    // Moving the checkout would stop the saved tree applying.
    expect(workspaceMock.exec.mock.calls.map((c) => c[0])).not.toContain(
      "git reset --hard origin/'auto/JIRA-1'"
    );
    expect(restoreWorkingTree).toHaveBeenCalled();
  });

  it('fails a resumed run non-retryably, pushing nothing, when the branch moved and conflicts', async () => {
    // An earlier test may have left a refusing fetch behind; the branch is on the remote here.
    workspaceMock.gitAuthed.mockReset();
    workspaceMock.gitAuthed.mockResolvedValue('');
    workspaceMock.exec.mockImplementation(async (command: string) => {
      if (command.includes('merge-base --is-ancestor')) {
        return 'rc=1\n';
      }
      if (command.includes('rev-parse')) {
        return `${'1'.repeat(40)}\n`;
      }
      if (command.includes('ls-files -u')) {
        return 'U\n';
      }
      if (command.includes('rebase') && !command.includes('--abort')) {
        throw new Error('CONFLICT');
      }
      return '';
    });
    // The activity module is stubbed here, so the failure is a plain Error with the message.
    await expect(
      executeImplementation(
        REQUEST,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        '',
        undefined,
        { allowPause: true, resumeInput: resumeInputFor(surface({ iteration: 0 })) }
      )
    ).rejects.toThrow(/changed while the run waited/);
    const commands = workspaceMock.exec.mock.calls.map((c) => c[0] as string);
    expect(commands.some((c) => c.includes('rebase --abort'))).toBe(true);
    expect(
      workspaceMock.gitAuthed.mock.calls.some((c) => String(c[0]).includes('push origin'))
    ).toBe(false);
  });

  it('refuses a state from another surface or branch before cloning, without retrying', async () => {
    for (const state of [
      surface({ kind: 'runAgentNode' }),
      surface({ branch: 'auto/OTHER-1' }),
      surface({ agentKey: 'reviewer' }),
      { agentKey: 'implementer', branch: 'auto/JIRA-1', kind: 'executeImplementation' },
    ]) {
      await expect(
        executeImplementation(
          REQUEST,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          '',
          undefined,
          {
            resumeInput: resumeInputFor(state),
          }
        )
      ).rejects.toThrow();
    }
    expect(vi.mocked(createWorkspace)).not.toHaveBeenCalled();
    expect(runTurn).not.toHaveBeenCalled();
  });
});

// A failing assertion must not leak a spy on AgentTracer into the next test.
afterEach(() => {
  vi.restoreAllMocks();
});

describe('executeImplementation test-integrity floor', () => {
  const GUARD_DIFF = ' --text -U1 ';
  const DELETES_TEST = [
    'diff --git a/src/a.test.ts b/src/a.test.ts',
    'deleted file mode 100644',
    '--- a/src/a.test.ts',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    "-it('adds', () => {",
    '-  expect(add(1, 2)).toBe(3);',
    '',
  ].join('\n');
  const commands = () => workspaceMock.exec.mock.calls.map((c) => c[0] as string);
  const pushed = () =>
    workspaceMock.gitAuthed.mock.calls.some((c) => (c[0] as string).includes('push origin'));
  // The default workspace answers, with the test-integrity guard's own read returning a deleted
  // test. Pinned reads echo their end marker like a shell.
  const stage = () =>
    workspaceMock.exec.mockImplementation(async (cmd: string) =>
      cmd.includes(GUARD_DIFF) ? withEndMarker(cmd, DELETES_TEST) : defaultExec(cmd)
    );
  const guardSetting = (value: string) =>
    vi
      .mocked(resolveSetting)
      .mockImplementation((async (key: string) =>
        key === 'github.ciFixTestIntegrityGuard' ? value : 'mastra') as never);
  const run = (floor?: 'warn' | 'block') =>
    executeImplementation(
      REQUEST,
      undefined,
      undefined,
      undefined,
      undefined,
      floor ? { testIntegrityFloor: floor } : undefined
    );

  afterEach(() => {
    vi.mocked(resolveSetting).mockImplementation((async (key: string) =>
      key === 'workflow.ticketContextFallback' ? false : 'mastra') as never);
  });

  it('a block floor stops a change that deletes a test, whatever the setting says', async () => {
    for (const setting of ['off', 'warn', 'block']) {
      workspaceMock.exec.mockReset();
      workspaceMock.gitAuthed.mockClear();
      guardSetting(setting);
      stage();
      await expect(run('block'), setting).rejects.toThrow(/deletes, skips or weakens tests/);
      expect(pushed(), setting).toBe(false);
      // Committed without hooks, and the committed result was the thing analysed.
      expect(commands().some((c) => c.includes('commit --no-verify'))).toBe(true);
    }
  });

  it('a block floor needs no settings lookup: an outage cannot weaken it', async () => {
    vi.mocked(resolveSetting).mockImplementation((async (key: string) => {
      if (key === 'github.ciFixTestIntegrityGuard') {
        throw new Error('settings down');
      }
      return 'mastra';
    }) as never);
    stage();
    await expect(run('block')).rejects.toThrow(/deletes, skips or weakens tests/);
  });

  it('a warn floor lifts an off setting to warn: the trip is recorded and the change goes on', async () => {
    guardSetting('off');
    stage();
    const events: Array<{ name: string; outputJson?: Record<string, unknown> }> = [];
    vi.spyOn(AgentTracer.prototype, 'addActivityEvent').mockImplementation((opts) => {
      events.push(opts as never);
    });
    await run('warn');
    expect(events.find((e) => e.name === 'ci_fix.test_integrity_guard')?.outputJson).toMatchObject({
      blocked: false,
      mode: 'warn',
    });
    expect(pushed()).toBe(true);
  });

  it('a warn floor never loosens a block setting', async () => {
    guardSetting('block');
    stage();
    await expect(run('warn')).rejects.toThrow(/deletes, skips or weakens tests/);
  });

  it('with no floor and no workflow refusal the guard does not run, as before', async () => {
    guardSetting('block');
    stage();
    await run();
    expect(commands().some((c) => c.includes(GUARD_DIFF))).toBe(false);
    // Every implementer commit is hooks-off, guarded or not.
    expect(commands().some((c) => c.includes('commit --no-verify'))).toBe(true);
    expect(pushed()).toBe(true);
  });
});
