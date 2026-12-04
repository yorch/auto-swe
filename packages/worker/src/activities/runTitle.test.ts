import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ runInput: { findUnique: vi.fn(), updateMany: vi.fn() } }));
const settings = vi.hoisted(() => ({ resolveSetting: vi.fn() }));
vi.mock('@auto-swe/shared/db', () => ({ prisma: db }));
vi.mock('@auto-swe/shared/config', () => ({ resolveSetting: settings.resolveSetting }));
vi.mock('../lib/activityLog.js', () => ({ logWarn: vi.fn() }));
vi.mock('../lib/activityContext.js', () => ({
  persistActivityTrace: vi.fn().mockResolvedValue(true),
}));
vi.mock('../lib/config/agentSpec.js', () => ({
  resolveAgentSpec: vi.fn(async () => ({ agentKey: 'runTitler', tools: {} })),
}));
vi.mock('./runAgent.js', () => ({ runAgent: vi.fn() }));
vi.mock('../lib/spendOwner.js', () => ({
  ownerOfConnection: vi.fn().mockResolvedValue({ orgId: 'org-conn' }),
  ownerOfTeam: vi.fn().mockResolvedValue({ orgId: 'org-team' }),
  ownerOfUser: vi.fn().mockResolvedValue({ orgId: 'org-user' }),
  withSpendOwner: vi.fn((_owner: unknown, fn: () => Promise<unknown>) => fn()),
}));

import { persistActivityTrace } from '../lib/activityContext.js';
import { logWarn } from '../lib/activityLog.js';
import { resolveAgentSpec } from '../lib/config/agentSpec.js';
import { ownerOfConnection, ownerOfTeam, ownerOfUser } from '../lib/spendOwner.js';
import { runAgent } from './runAgent.js';
import { nameAgentRun, RunTitleSchema } from './runTitle.js';

const mockedRunAgent = vi.mocked(runAgent);
const INPUT = { workRequestId: 'wr-1' };
const PROMPT = "Read-only trial of the repository's dependency install. 1) Detect the stack.";

function runInput(overrides: Record<string, unknown> = {}) {
  return {
    billingTeamId: null,
    connectionId: 'conn-1',
    description: PROMPT,
    requestedById: 'user-1',
    title: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  settings.resolveSetting.mockResolvedValue(true);
  db.runInput.findUnique.mockResolvedValue(runInput());
  db.runInput.updateMany.mockResolvedValue({ count: 1 });
  mockedRunAgent.mockResolvedValue({
    object: { title: 'Trial the repository dependency install' },
  });
});

describe('nameAgentRun', () => {
  it('titles an untitled run from its prompt and writes it only where nothing is titled yet', async () => {
    expect(await nameAgentRun(INPUT)).toBe('named');

    expect(vi.mocked(resolveAgentSpec).mock.calls[0]?.[0]).toEqual({
      agentKey: 'runTitler',
      outputSchema: RunTitleSchema,
    });
    expect(mockedRunAgent.mock.calls[0]?.[1]).toBe(`<prompt>\n${PROMPT}\n</prompt>`);
    expect(db.runInput.updateMany).toHaveBeenCalledWith({
      data: { generatedTitle: 'Trial the repository dependency install' },
      where: { generatedTitle: null, id: 'wr-1', title: null },
    });
    expect(vi.mocked(persistActivityTrace)).toHaveBeenCalledWith(
      mockedRunAgent.mock.calls[0]?.[2]?.tracer,
      'runTitler'
    );
  });

  it('tidies the answer into one stored line', async () => {
    mockedRunAgent.mockResolvedValue({ object: { title: '  "Trial the\ninstall."  ' } });
    await nameAgentRun(INPUT);
    expect(db.runInput.updateMany.mock.calls[0]?.[0].data.generatedTitle).toBe('Trial the install');
  });

  it('shows the model at most the first 2000 characters of the prompt', async () => {
    db.runInput.findUnique.mockResolvedValue(runInput({ description: 'x'.repeat(5000) }));
    await nameAgentRun(INPUT);
    const shown = mockedRunAgent.mock.calls[0]?.[1] as string;
    expect(shown).toBe(`<prompt>\n${'x'.repeat(2000)}…\n</prompt>`);
  });

  it('does not call the model for a run that already has a title (a label wins)', async () => {
    db.runInput.findUnique.mockResolvedValue(runInput({ title: 'My label' }));
    expect(await nameAgentRun(INPUT)).toBe('skipped');
    expect(mockedRunAgent).not.toHaveBeenCalled();
    expect(db.runInput.updateMany).not.toHaveBeenCalled();
  });

  it('skips a missing run and an empty prompt', async () => {
    db.runInput.findUnique.mockResolvedValueOnce(null);
    expect(await nameAgentRun(INPUT)).toBe('skipped');
    db.runInput.findUnique.mockResolvedValueOnce(runInput({ description: '  \n ' }));
    expect(await nameAgentRun(INPUT)).toBe('skipped');
    expect(mockedRunAgent).not.toHaveBeenCalled();
  });

  it('does nothing while the setting is off', async () => {
    settings.resolveSetting.mockResolvedValue(false);
    expect(await nameAgentRun(INPUT)).toBe('skipped');
    expect(settings.resolveSetting).toHaveBeenCalledWith('workflow.generateRunTitles');
    expect(db.runInput.findUnique).not.toHaveBeenCalled();
    expect(mockedRunAgent).not.toHaveBeenCalled();
  });

  it('writes nothing when the model declines', async () => {
    mockedRunAgent.mockResolvedValue({ object: { title: '' } });
    expect(await nameAgentRun(INPUT)).toBe('declined');
    expect(db.runInput.updateMany).not.toHaveBeenCalled();
  });

  it('reports skipped when a title appeared while the model worked', async () => {
    db.runInput.updateMany.mockResolvedValue({ count: 0 });
    expect(await nameAgentRun(INPUT)).toBe('skipped');
  });

  it('never throws: a model failure leaves the run untitled, and the trace is still saved', async () => {
    mockedRunAgent.mockRejectedValue(new Error('no credential'));
    expect(await nameAgentRun(INPUT)).toBe('failed');
    expect(db.runInput.updateMany).not.toHaveBeenCalled();
    expect(vi.mocked(persistActivityTrace)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logWarn)).toHaveBeenCalledOnce();
  });

  it('treats an answer that does not match the schema as a failure', async () => {
    mockedRunAgent.mockResolvedValue({ object: { heading: 'nope' } });
    expect(await nameAgentRun(INPUT)).toBe('failed');
    expect(db.runInput.updateMany).not.toHaveBeenCalled();
  });

  it("charges the run's connection team, else its billing team, else the launcher", async () => {
    await nameAgentRun(INPUT);
    expect(ownerOfConnection).toHaveBeenCalledWith('conn-1');

    db.runInput.findUnique.mockResolvedValue(
      runInput({ billingTeamId: 'team-1', connectionId: null })
    );
    await nameAgentRun(INPUT);
    expect(ownerOfTeam).toHaveBeenCalledWith('team-1');

    db.runInput.findUnique.mockResolvedValue(runInput({ connectionId: null }));
    await nameAgentRun(INPUT);
    expect(ownerOfUser).toHaveBeenCalledWith('user-1');
  });
});
