/**
 * Channel assistant (Phase 4): workflow-level tests for ChannelAssistantWorkflow via
 * TestWorkflowEnvironment. These run the REAL workflow code (placeholder →
 * chat.update live-progress, fallback to a fresh post, graceful error path)
 * inside Temporal's time-skipping test server with every activity replaced by an
 * in-process fake. First run downloads the test-server binary; CI caches it under
 * ~/.temporalio. Network-restricted environments skip via the beforeEach guard.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChannelAssistantTurnInput } from '@auto-swe/shared/types/workflow';
import { ApplicationFailure } from '@temporalio/activity';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import type { TestContext } from 'vitest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const TASK_QUEUE = 'channel-assistant-workflow-test';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Fake activities ──────────────────────────────────────────────────────────

interface UpdateCall {
  slackChannelId: string;
  ts: string;
  text: string;
  blocks?: unknown[];
}
interface PostCall {
  slackChannelId: string;
  threadTs: string;
  text: string;
  blocks?: unknown[];
}

interface StartRunCall {
  workflowId: string;
  channelId: string;
  kind: string;
}
interface FinalizeRunCall {
  workflowId: string;
  status: string;
}

const calls: {
  placeholders: Array<{ slackChannelId: string; threadTs: string }>;
  updates: UpdateCall[];
  posts: PostCall[];
  startRuns: StartRunCall[];
  finalizeRuns: FinalizeRunCall[];
  taskRuns: unknown[];
  codeTaskRuns: unknown[];
  budgetChecks: string[];
  refines: unknown[];
  proposals: unknown[];
} = {
  budgetChecks: [],
  codeTaskRuns: [],
  finalizeRuns: [],
  placeholders: [],
  posts: [],
  proposals: [],
  refines: [],
  startRuns: [],
  taskRuns: [],
  updates: [],
};

// Per-test knobs.
let placeholderTs: string | null = '999.000';
let placeholderThrows = false;
let turnThrows = false;
let turnCard: { blocks: unknown[]; text: string } | undefined;
let turnReply = 'here is the answer';
// Phase A: optional delegate intent returned by the turn, + the budget verdict.
let turnDelegate:
  | { route: 'general' | 'code'; title: string; description: string; repoHint?: string }
  | undefined;
let overBudget = false;
// Phase B: per-test knob — when null, createChannelCodeTaskRun returns null (no
// repo resolved → the workflow falls back to the general route).
let codeRepoResolves = true;
// Phase B: when set, the code-route preparer answers with an access refusal
// instead of a prepared run — a different outcome from "no repo resolved", and
// the one the workflow must NOT answer by falling through to the general route.
let codeTaskRefusal: string | null = null;
// When true, the prepared code run says it was launched from a private channel.
let codeFromPrivateChannel = false;
// When true, preparing the general task run throws (a launch failure that is
// not WorkflowExecutionAlreadyStartedError).
let taskRunThrows = false;
// Plan proposal: optional proposeRun intent returned by the turn + what the activity builds.
let turnProposeRun: { mode: 'delivering' | 'output-only'; agentKey?: string } | undefined;
// Agent-run proposal: optional launchAgentRun intent returned by the turn + what the activity builds.
let turnLaunchAgentRun: { agentKey?: string; deliver?: 'none' | 'branch' | 'draft_pr' } | undefined;
const agentRunProposals: unknown[] = [];
let proposalResult: { text: string; blocks?: unknown[] } = {
  blocks: [{ type: 'actions' }],
  text: 'I can generate a plan',
};
// Refinement: optional refine intent returned by the turn + the activity verdict.
let turnRefine: { instruction: string } | undefined;
// Generation: optional generate intent returned by the turn + the activity verdict.
let turnGenerate: { description: string; name?: string } | undefined;
let draftResult:
  | { name: string; summary: string; templateId: string }
  | { status: 'shell_refused' }
  | null = { name: 'Drafted Flow', summary: 'does a thing', templateId: 'tpl-1' };
let refineResult: {
  status: 'refined' | 'no_target' | 'shell_refused' | 'failed';
  name?: string;
  version?: number;
  summary?: string;
} = { name: 'My Flow', status: 'refined', summary: 'added a step', version: 2 };

const fakeActivities = {
  // Child RunnableWorkflow lifecycle fakes — the launched (abandoned) child needs
  // these to start + finalize cleanly. Returning an error from createWorkflowRun
  // makes the child fail fast (it's abandoned, so the parent is unaffected).
  cancelPendingHumanSteps: async () => {},
  createChannelCodeTaskRun: async (input: { channelId: string; threadTs: string }) => {
    calls.codeTaskRuns.push(input);
    if (codeTaskRefusal) {
      return { message: codeTaskRefusal, refused: true };
    }
    if (!codeRepoResolves) {
      return null;
    }
    return {
      ...(codeFromPrivateChannel ? { fromPrivateChannel: true } : {}),
      request: {
        channelId: input.channelId,
        description: 'code task',
        externalTicketId: 't',
        repoId: 'repo-1',
        requestPayload: 'code task',
        workRequestId: 'ri-code',
      },
      templateId: 'tmpl-swe',
      templateVersion: 3,
      workflowId: `chantask-${input.channelId}-${input.threadTs}-${Math.random().toString(36).slice(2)}`,
    };
  },
  // Phase A: launch preparation. Returns a workflowId that can never collide with
  // a real run so the abandoned child RunnableWorkflow (started but not awaited)
  // doesn't interfere with other tests. The child's own activities are faked below.
  createChannelTaskRun: async (input: { channelId: string; threadTs: string }) => {
    calls.taskRuns.push(input);
    if (taskRunThrows) {
      throw ApplicationFailure.nonRetryable('template missing', 'TEST_LAUNCH_FAILURE');
    }
    return {
      request: {
        description: 'task',
        externalTicketId: 't',
        repoId: '',
        requestPayload: 'task',
        workRequestId: 'ri-1',
      },
      templateId: 'tmpl-x',
      templateVersion: 1,
      workflowId: `chantask-${input.channelId}-${input.threadTs}-${Math.random().toString(36).slice(2)}`,
    };
  },
  // Phase B: code-route launch preparation. Returns null when codeRepoResolves is
  // false (no repo) so the workflow falls back to the general route; otherwise a
  // collision-free workflowId (the abandoned child's activities are faked).
  createChannelWorkflowDraft: async () => draftResult,
  createWorkflowRun: async () => ({ error: 'test child not run' }),
  dispatchReviewLaunches: async () => {},
  finalizeChannelRun: async (args: FinalizeRunCall) => {
    calls.finalizeRuns.push(args);
  },
  finalizeWorkflowRun: async () => {},
  isChannelOverBudgetForTask: async (channelId: string) => {
    calls.budgetChecks.push(channelId);
    return overBudget;
  },
  postChannelPlaceholder: async (args: { slackChannelId: string; threadTs: string }) => {
    calls.placeholders.push(args);
    if (placeholderThrows) {
      throw new Error('placeholder post failed');
    }
    return { ts: placeholderTs };
  },
  postChannelReply: async (args: PostCall) => {
    calls.posts.push(args);
  },
  proposeChannelAgentRun: async (input: unknown) => {
    agentRunProposals.push(input);
    return { blocks: [{ type: 'actions' }], text: 'I can start an agent run' };
  },
  proposeChannelRunPlan: async (input: unknown) => {
    calls.proposals.push(input);
    return proposalResult;
  },
  refineChannelWorkflowDraft: async (input: { channelId: string; instruction: string }) => {
    calls.refines.push(input);
    return refineResult;
  },
  runChannelAssistantTurn: async (_input: ChannelAssistantTurnInput) => {
    if (turnThrows) {
      throw new Error('turn failed');
    }
    return {
      card: turnCard,
      delegate: turnDelegate,
      generate: turnGenerate,
      ...(turnLaunchAgentRun ? { launchAgentRun: turnLaunchAgentRun } : {}),
      proposeRun: turnProposeRun,
      refine: turnRefine,
      reply: turnReply,
    };
  },
  startChannelRun: async (args: StartRunCall) => {
    calls.startRuns.push(args);
  },
  // The workflow calls this after every delivered turn. Unregistered, each test paid a ~6s
  // NotFoundError retry (15 tests: ~100s alone), which is what made this file time out under load.
  touchChannelThreadSession: async () => {},
  updateChannelReply: async (args: UpdateCall) => {
    calls.updates.push(args);
  },
};

// ── Harness ──────────────────────────────────────────────────────────────────

let env: TestWorkflowEnvironment;
let worker: Worker;
let workerRun: Promise<void>;

beforeAll(async () => {
  Runtime.install({ logger: new DefaultLogger('WARN') });
  try {
    env = await TestWorkflowEnvironment.createTimeSkipping();
  } catch (e) {
    if (/Failed to start ephemeral server|Forbidden|ECONNREFUSED/.test(String(e))) {
      return;
    }
    throw e;
  }
  worker = await Worker.create({
    activities: fakeActivities,
    connection: env.nativeConnection,
    taskQueue: TASK_QUEUE,
    workflowsPath: path.resolve(__dirname, './index.ts'),
  });
  workerRun = worker.run();
}, 240_000);

beforeEach((ctx: TestContext) => {
  if (!env || !worker) {
    ctx.skip();
  }
  calls.placeholders = [];
  calls.updates = [];
  calls.posts = [];
  calls.startRuns = [];
  calls.finalizeRuns = [];
  calls.taskRuns = [];
  calls.codeTaskRuns = [];
  calls.budgetChecks = [];
  placeholderTs = '999.000';
  placeholderThrows = false;
  turnThrows = false;
  turnReply = 'here is the answer';
  turnDelegate = undefined;
  turnCard = undefined;
  turnRefine = undefined;
  turnGenerate = undefined;
  turnProposeRun = undefined;
  turnLaunchAgentRun = undefined;
  agentRunProposals.length = 0;
  calls.proposals = [];
  proposalResult = { blocks: [{ type: 'actions' }], text: 'I can generate a plan' };
  draftResult = { name: 'Drafted Flow', summary: 'does a thing', templateId: 'tpl-1' };
  refineResult = { name: 'My Flow', status: 'refined', summary: 'added a step', version: 2 };
  calls.refines = [];
  overBudget = false;
  codeRepoResolves = true;
  codeTaskRefusal = null;
  codeFromPrivateChannel = false;
  taskRunThrows = false;
});

afterAll(async () => {
  worker?.shutdown();
  await workerRun?.catch(() => {});
  await env?.teardown();
}, 60_000);

const INPUT: ChannelAssistantTurnInput = {
  channelId: 'chan-1',
  orgId: 'org-1',
  slackChannelId: 'C123',
  teamId: 'team-1',
  threadTs: '111.222',
  userSlackId: 'U999',
  userText: 'hello',
};

function startArgs(workflowId: string) {
  return {
    args: [INPUT],
    taskQueue: TASK_QUEUE,
    workflowExecutionTimeout: '2 minutes',
    workflowId,
  } as const;
}

describe('ChannelAssistantWorkflow (TestWorkflowEnvironment)', () => {
  it('posts a placeholder then edits it in place with the reply', async () => {
    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-live'));

    expect(calls.placeholders).toHaveLength(1);
    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0]).toEqual({
      slackChannelId: 'C123',
      text: 'here is the answer',
      ts: '999.000',
    });
    // No fresh post when the placeholder is editable.
    expect(calls.posts).toHaveLength(0);
  }, 60_000);

  it('edits the placeholder with the card blocks, and the card text as the fallback', async () => {
    turnCard = { blocks: [{ type: 'divider' }], text: 'Run summary' };
    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-card-live'));

    expect(calls.updates).toEqual([
      {
        blocks: [{ type: 'divider' }],
        slackChannelId: 'C123',
        text: 'Run summary',
        ts: '999.000',
      },
    ]);
    expect(calls.posts).toHaveLength(0);
  }, 60_000);

  it('posts the card as a fresh message when there is no placeholder', async () => {
    placeholderTs = null;
    turnCard = { blocks: [{ type: 'divider' }], text: 'Run summary' };
    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-card-fresh'));

    expect(calls.posts).toEqual([
      {
        blocks: [{ type: 'divider' }],
        slackChannelId: 'C123',
        text: 'Run summary',
        threadTs: '111.222',
      },
    ]);
  }, 60_000);

  it('creates the run record FIRST (keyed to the workflowId) then finalizes it SUCCESS', async () => {
    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-run-record'));

    // The run row is created keyed to the SAME Temporal workflowId that
    // currentWorkflowRunId() resolves — this is what makes the turn's agent
    // traces persist instead of silently no-op'ing.
    expect(calls.startRuns).toHaveLength(1);
    expect(calls.startRuns[0]).toMatchObject({
      channelId: 'chan-1',
      kind: 'mention',
      workflowId: 'ca-run-record',
    });
    expect(calls.finalizeRuns).toHaveLength(1);
    expect(calls.finalizeRuns[0]).toEqual({ status: 'SUCCESS', workflowId: 'ca-run-record' });
  }, 60_000);

  it('finalizes the run record FAILED when the turn errors (fallback still delivered)', async () => {
    turnThrows = true;

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-run-failed'));

    expect(calls.startRuns).toHaveLength(1);
    expect(calls.finalizeRuns).toHaveLength(1);
    expect(calls.finalizeRuns[0]).toEqual({ status: 'FAILED', workflowId: 'ca-run-failed' });
    // The user still got the friendly fallback.
    expect(calls.updates[0]?.text).toContain('hit an error');
  }, 60_000);

  it('falls back to a fresh post when the placeholder returns no ts', async () => {
    placeholderTs = null;

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-nots'));

    expect(calls.updates).toHaveLength(0);
    expect(calls.posts).toHaveLength(1);
    expect(calls.posts[0]).toEqual({
      slackChannelId: 'C123',
      text: 'here is the answer',
      threadTs: '111.222',
    });
  }, 60_000);

  it('falls back to a fresh post when the placeholder activity throws', async () => {
    placeholderThrows = true;

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-throw'));

    expect(calls.updates).toHaveLength(0);
    expect(calls.posts).toHaveLength(1);
    expect(calls.posts[0]?.text).toBe('here is the answer');
  }, 60_000);

  it('edits the placeholder with friendly error text when the turn fails', async () => {
    turnThrows = true;

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-err'));

    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0]?.text).toContain('hit an error');
    expect(calls.posts).toHaveLength(0);
  }, 60_000);

  it('posts a fresh error message when the turn fails and there was no placeholder', async () => {
    placeholderTs = null;
    turnThrows = true;

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-err-nots'));

    expect(calls.updates).toHaveLength(0);
    expect(calls.posts).toHaveLength(1);
    expect(calls.posts[0]?.text).toContain('hit an error');
  }, 60_000);

  // ── Phase A: general agentic task launch ────────────────────────────────────

  it('launches a task (prepares the run + checks budget) when the turn delegates', async () => {
    turnDelegate = { description: 'do the thing', route: 'general', title: 'Thing' };
    turnReply = 'On it — will follow up here.';

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-delegate'));

    // Budget was checked, then the run was prepared (createChannelTaskRun → startChild).
    expect(calls.budgetChecks).toEqual(['chan-1']);
    expect(calls.taskRuns).toHaveLength(1);
    // The agent's ack is still posted to the user.
    expect(calls.updates[0]?.text).toBe('On it — will follow up here.');
  }, 60_000);

  it('does NOT launch a task when the turn does not delegate', async () => {
    turnDelegate = undefined;

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-no-delegate'));

    expect(calls.budgetChecks).toHaveLength(0);
    expect(calls.taskRuns).toHaveLength(0);
    expect(calls.updates[0]?.text).toBe('here is the answer');
  }, 60_000);

  it('posts a budget notice and does NOT launch when the channel is over budget', async () => {
    turnDelegate = { description: 'do the thing', route: 'general', title: 'Thing' };
    overBudget = true;

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-overbudget'));

    // Budget checked, but no run prepared.
    expect(calls.budgetChecks).toEqual(['chan-1']);
    expect(calls.taskRuns).toHaveLength(0);
    // The user gets the budget notice instead of the agent's ack.
    expect(calls.updates[0]?.text).toContain('monthly assistant budget');
  }, 60_000);

  // ── Plan proposal (proposeRun tool) ─────────────────────────────────────────

  it('hands the proposal to fixed code with the invoker message, and delivers its blocks', async () => {
    turnProposeRun = { mode: 'delivering' };

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-propose'));

    // The activity gets the person's own message and the model's intent, and no other text.
    expect(calls.proposals).toEqual([
      {
        channelId: 'chan-1',
        intent: { mode: 'delivering' },
        slackChannelId: 'C123',
        threadTs: '111.222',
        userSlackId: 'U999',
        userText: 'hello',
      },
    ]);
    // The confirmation replaces the placeholder; no task is launched and no budget gate runs.
    expect(calls.updates[0]).toEqual({
      blocks: [{ type: 'actions' }],
      slackChannelId: 'C123',
      text: 'I can generate a plan',
      ts: '999.000',
    });
    expect(calls.taskRuns).toHaveLength(0);
    expect(calls.codeTaskRuns).toHaveLength(0);
  }, 60_000);

  it('delivers the explanation when the proposal offers no button', async () => {
    turnProposeRun = { mode: 'delivering' };
    proposalResult = { text: 'I could not tell which repository' };

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-propose-none'));

    expect(calls.updates[0]?.text).toBe('I could not tell which repository');
    expect(calls.updates[0]?.blocks).toBeUndefined();
  }, 60_000);

  // ── Agent-run proposal (launchAgentRun tool) ────────────────────────────────

  it('hands an agent-run proposal to fixed code with the invoker message, and starts nothing', async () => {
    turnLaunchAgentRun = { agentKey: 'implementer', deliver: 'draft_pr' };

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-agent-run'));

    expect(agentRunProposals).toEqual([
      {
        channelId: 'chan-1',
        intent: { agentKey: 'implementer', deliver: 'draft_pr' },
        slackChannelId: 'C123',
        threadTs: '111.222',
        userSlackId: 'U999',
        userText: 'hello',
      },
    ]);
    expect(calls.updates[0]).toEqual({
      blocks: [{ type: 'actions' }],
      slackChannelId: 'C123',
      text: 'I can start an agent run',
      ts: '999.000',
    });
    expect(calls.taskRuns).toHaveLength(0);
    expect(calls.codeTaskRuns).toHaveLength(0);
    expect(calls.proposals).toHaveLength(0);
  }, 60_000);

  // ── Conversational refinement (refineWorkflow tool) ─────────────────────────

  it('applies a refinement and posts the new version', async () => {
    turnRefine = { instruction: 'add a security review step' };

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-refine'));

    expect(calls.budgetChecks).toEqual(['chan-1']);
    expect(calls.refines).toHaveLength(1);
    expect(calls.refines[0]).toMatchObject({
      channelId: 'chan-1',
      instruction: 'add a security review step',
      threadTs: '111.222',
    });
    expect(calls.updates[0]?.text).toContain('version 2');
  }, 60_000);

  it('escapes a refined workflow name and summary in the reply', async () => {
    turnRefine = { instruction: 'rename it' };
    refineResult = {
      name: '<!channel> Flow',
      status: 'refined',
      summary: '<@U1> & more',
      version: 3,
    };

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-refine-esc'));

    const text = calls.updates[0]?.text ?? '';
    expect(text).toContain('&lt;!channel&gt; Flow');
    expect(text).toContain('&lt;@U1&gt; &amp; more');
    expect(text).not.toMatch(/<[!@]/);
  }, 60_000);

  it('escapes a drafted workflow name and summary in the reply', async () => {
    turnGenerate = { description: 'make one' };
    draftResult = { name: '<!channel> Flow', summary: '<@U1> & more', templateId: 'tpl-1' };

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-draft-esc'));

    const text = calls.updates[0]?.text ?? '';
    expect(text).toContain('&lt;!channel&gt; Flow');
    expect(text).toContain('&lt;@U1&gt; &amp; more');
    expect(text).not.toMatch(/<[!@]/);
  }, 60_000);

  it('posts a friendly note when there is nothing to refine yet', async () => {
    turnRefine = { instruction: 'change it' };
    refineResult = { status: 'no_target' };

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-refine-none'));

    expect(calls.refines).toHaveLength(1);
    expect(calls.updates[0]?.text).toContain("don't have a workflow drafted in this thread");
  }, 60_000);

  it('points at the canvas when a refinement runs authored code', async () => {
    turnRefine = { instruction: 'add a lint step that runs my script' };
    refineResult = { status: 'shell_refused' };

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-refine-shell'));

    expect(calls.updates[0]?.text).toContain('canvas');
    expect(calls.updates[0]?.text).not.toContain('more detail');
  }, 60_000);

  // ── Generation (generateWorkflow tool) ──────────────────────────────────────

  it('posts the drafted workflow name', async () => {
    turnGenerate = { description: 'build me a flow' };

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-gen'));

    expect(calls.updates[0]?.text).toContain('Drafted Flow');
  }, 60_000);

  it('points at the canvas when the generated workflow runs authored code', async () => {
    turnGenerate = { description: 'run my shell script' };
    draftResult = { status: 'shell_refused' };

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-gen-shell'));

    expect(calls.updates[0]?.text).toContain('canvas');
    expect(calls.updates[0]?.text).not.toContain('more detail');
  }, 60_000);

  it('asks for more detail when generation fails', async () => {
    turnGenerate = { description: 'something' };
    draftResult = null;

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-gen-fail'));

    expect(calls.updates[0]?.text).toContain('more detail');
  }, 60_000);

  it('does NOT refine when the channel is over budget', async () => {
    turnRefine = { instruction: 'change it' };
    overBudget = true;

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-refine-budget'));

    expect(calls.budgetChecks).toEqual(['chan-1']);
    expect(calls.refines).toHaveLength(0);
    expect(calls.updates[0]?.text).toContain('monthly assistant budget');
  }, 60_000);

  // ── Phase B: code-task route via the SWE workflow ───────────────────────────

  it('routes a code delegate to the SWE launch when a repo resolves', async () => {
    turnDelegate = { description: 'add an endpoint', route: 'code', title: 'Endpoint' };
    turnReply = 'On it — will open a PR.';
    codeRepoResolves = true;

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-code-ok'));

    // The code-route preparer ran; the general one did NOT (no fallback).
    expect(calls.codeTaskRuns).toHaveLength(1);
    expect(calls.taskRuns).toHaveLength(0);
    // The ack is posted unprefixed (no fallback note).
    expect(calls.updates[0]?.text).toBe('On it — will open a PR.');
  }, 60_000);

  it('tells a private channel that a code task is visible to the repository', async () => {
    turnDelegate = { description: 'add an endpoint', route: 'code', title: 'Endpoint' };
    turnReply = 'On it — will open a PR.';
    codeFromPrivateChannel = true;

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-code-private'));

    expect(calls.codeTaskRuns).toHaveLength(1);
    expect(calls.updates[0]?.text).toContain('This channel is private, but a code task is not');
    expect(calls.updates[0]?.text).toContain('On it — will open a PR.');
  }, 60_000);

  it('falls back to the general route (with a note) when a code delegate resolves no repo', async () => {
    turnDelegate = { description: 'add an endpoint', route: 'code', title: 'Endpoint' };
    turnReply = 'On it — will follow up here.';
    codeRepoResolves = false;

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-code-fallback'));

    // Code prep tried (returned null) → fell back to the general prep.
    expect(calls.codeTaskRuns).toHaveLength(1);
    expect(calls.taskRuns).toHaveLength(1);
    // The ack is prefixed with the no-repo note so the fallback isn't silent.
    expect(calls.updates[0]?.text).toContain("couldn't find a repository");
    expect(calls.updates[0]?.text).toContain('On it — will follow up here.');
  }, 60_000);

  it('posts the refusal INSTEAD of the ack when the requester lacks access', async () => {
    // The agent has already written "on it" by this point. Posting that after a
    // refusal would tell someone their task is running when nothing started —
    // the same reason the already-running branch replaces the ack rather than
    // prefixing it.
    turnDelegate = { description: 'add an endpoint', route: 'code', title: 'Endpoint' };
    turnReply = 'On it — will open a PR.';
    codeTaskRefusal = 'I cannot start that here: you are not on that team.';

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-code-refused'));

    expect(calls.updates[0]?.text).toBe('I cannot start that here: you are not on that team.');
    expect(calls.updates[0]?.text).not.toContain('On it');
    // A refusal is NOT the "no repo resolved" case: falling through to the
    // general route would answer the question and never mention the refusal.
    expect(calls.codeTaskRuns).toHaveLength(1);
    expect(calls.taskRuns).toHaveLength(0);
  }, 60_000);

  it('tells the user the task could not start, INSTEAD of the ack, when the launch fails', async () => {
    turnDelegate = { description: 'do the thing', route: 'general', title: 'Thing' };
    turnReply = 'On it — will follow up here.';
    taskRunThrows = true;

    await env.client.workflow.execute('ChannelAssistantWorkflow', startArgs('ca-launch-fail'));

    expect(calls.taskRuns).toHaveLength(1);
    expect(calls.updates[0]?.text).toContain("couldn't start that task");
    expect(calls.updates[0]?.text).not.toContain('On it');
    // The turn itself still completes: a launch failure is reported, not raised.
    expect(calls.finalizeRuns.at(-1)?.status).toBe('SUCCESS');
  }, 60_000);
});
