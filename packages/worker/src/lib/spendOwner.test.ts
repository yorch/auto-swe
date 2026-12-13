import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  activityInfo: vi.fn(),
  connection: vi.fn(),
  dataset: vi.fn(),
  ledger: vi.fn(),
  run: vi.fn(),
  team: vi.fn(),
  user: vi.fn(),
}));

vi.mock('@temporalio/activity', () => ({ activityInfo: h.activityInfo }));
vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    activeWorkflow: { findUnique: h.ledger },
    connection: { findUnique: h.connection },
    evalDataset: { findUnique: h.dataset },
    team: { findUnique: h.team },
    user: { findUnique: h.user },
    workflowRun: { findUnique: h.run },
  },
}));

import { _resetConfigCacheForTests } from '@auto-swe/shared/config/cache';
import {
  currentSpendOwner,
  ownerOfConnection,
  ownerOfDataset,
  ownerOfTeam,
  ownerOfUser,
  withSpendOwner,
} from './spendOwner.js';

const team = (id: string) => ({ id, orgId: `org-of-${id}` });

beforeEach(() => {
  vi.resetAllMocks();
  _resetConfigCacheForTests();
  h.activityInfo.mockReturnValue({ workflowExecution: { workflowId: 'wf-1' } });
  h.run.mockResolvedValue(null);
  h.ledger.mockResolvedValue(null);
});

describe('currentSpendOwner', () => {
  it("takes the run's own repository over every other source", async () => {
    h.run.mockResolvedValue({
      channel: { team: team('chan') },
      connection: { team: team('child') },
      template: { team: team('tpl') },
      workRequest: { connection: { team: team('request') } },
    });
    h.ledger.mockResolvedValue({ repository: { team: team('ledger') } });
    expect(await currentSpendOwner()).toEqual({ orgId: 'org-of-child', teamId: 'child' });
  });

  it('falls back through the ledger, then the template', async () => {
    h.ledger.mockResolvedValue({ repository: { team: team('ledger') } });
    expect(await currentSpendOwner()).toEqual({ orgId: 'org-of-ledger', teamId: 'ledger' });

    _resetConfigCacheForTests();
    h.ledger.mockResolvedValue(null);
    h.run.mockResolvedValue({ channel: null, connection: null, template: { team: team('tpl') } });
    expect(await currentSpendOwner()).toEqual({ orgId: 'org-of-tpl', teamId: 'tpl' });
  });

  it('attributes a run no row gives a team to the org its launch charged it to', async () => {
    h.run.mockResolvedValue({
      channel: null,
      connection: null,
      template: { team: null },
      workRequest: { billingOrgId: 'org-stamped', connection: null },
    });
    expect(await currentSpendOwner()).toEqual({ orgId: 'org-stamped' });

    // The charged org decides over a template team in another org: it is the one billing names.
    _resetConfigCacheForTests();
    h.run.mockResolvedValue({
      channel: null,
      connection: null,
      template: { team: team('tpl') },
      workRequest: { billingOrgId: 'org-stamped', connection: null },
    });
    expect(await currentSpendOwner()).toEqual({ orgId: 'org-stamped' });

    // A template team inside the charged org keeps its team.
    _resetConfigCacheForTests();
    h.run.mockResolvedValue({
      channel: null,
      connection: null,
      template: { team: team('tpl') },
      workRequest: { billingOrgId: 'org-of-tpl', connection: null },
    });
    expect(await currentSpendOwner()).toEqual({ orgId: 'org-of-tpl', teamId: 'tpl' });

    // A connection still places the run first.
    _resetConfigCacheForTests();
    h.run.mockResolvedValue({
      channel: null,
      connection: null,
      template: { team: team('tpl') },
      workRequest: { billingOrgId: 'org-stamped', connection: { team: team('request') } },
    });
    expect(await currentSpendOwner()).toEqual({ orgId: 'org-of-request', teamId: 'request' });
  });

  it('attributes a connection-less run on a team-less template to the team its launch was held to', async () => {
    h.run.mockResolvedValue({
      channel: null,
      connection: null,
      template: { team: null },
      workRequest: {
        billingOrgId: 'org-of-launcher',
        billingTeam: team('launcher'),
        connection: null,
      },
    });
    expect(await currentSpendOwner()).toEqual({ orgId: 'org-of-launcher', teamId: 'launcher' });

    // A stamped team outside the charged org is not trusted for a team: the org alone stands.
    _resetConfigCacheForTests();
    h.run.mockResolvedValue({
      channel: null,
      connection: null,
      template: { team: null },
      workRequest: { billingOrgId: 'org-stamped', billingTeam: team('launcher'), connection: null },
    });
    expect(await currentSpendOwner()).toEqual({ orgId: 'org-stamped' });
  });

  it('prefers what the activity declared, without touching the workflow rows', async () => {
    const owner = await withSpendOwner(Promise.resolve({ orgId: 'o', teamId: 't' }), () =>
      currentSpendOwner()
    );
    expect(owner).toEqual({ orgId: 'o', teamId: 't' });
    expect(h.run).not.toHaveBeenCalled();
  });

  it('attributes to nobody when a declared owner fails to resolve', async () => {
    const owner = await withSpendOwner(Promise.reject(new Error('db down')), () =>
      currentSpendOwner()
    );
    expect(owner).toEqual({});
  });

  it('attributes to nobody outside an activity or when the lookup fails, never throwing', async () => {
    h.activityInfo.mockImplementation(() => {
      throw new Error('activity context not initialized');
    });
    expect(await currentSpendOwner()).toEqual({});

    h.activityInfo.mockReturnValue({ workflowExecution: { workflowId: 'wf-2' } });
    h.run.mockRejectedValue(new Error('db down'));
    expect(await currentSpendOwner()).toEqual({});
  });

  it('does not cache "nobody", so a lookup that raced the run rows retries', async () => {
    expect(await currentSpendOwner()).toEqual({});
    h.ledger.mockResolvedValue({ repository: { team: team('late') } });
    expect(await currentSpendOwner()).toEqual({ orgId: 'org-of-late', teamId: 'late' });
  });
});

describe('owner lookups', () => {
  it('reads a team, a connection and a dataset', async () => {
    h.team.mockResolvedValue(team('t'));
    h.connection.mockResolvedValue({ team: team('c') });
    expect(await ownerOfTeam('t')).toEqual({ orgId: 'org-of-t', teamId: 't' });
    expect(await ownerOfTeam(null)).toEqual({});
    expect(await ownerOfConnection('conn')).toEqual({ orgId: 'org-of-c', teamId: 'c' });

    // A team dataset is charged to its team (and the team's organization), whatever orgId says.
    // Read through the dataset's team relation, in one query.
    h.dataset.mockResolvedValue({ orgId: null, team: { ...team('t'), isActive: true } });
    expect(await ownerOfDataset('d')).toEqual({ orgId: 'org-of-t', teamId: 't' });
    expect(h.dataset.mock.calls[0][0].select.team).toEqual({
      select: { id: true, isActive: true, orgId: true },
    });
    // ...unless the team was deactivated: then nobody is charged, not even its organization.
    h.dataset.mockResolvedValue({ orgId: 'org-of-t', team: { ...team('t'), isActive: false } });
    expect(await ownerOfDataset('d')).toEqual({});

    h.dataset.mockResolvedValue({ orgId: 'org-only', team: null });
    expect(await ownerOfDataset('d')).toEqual({ orgId: 'org-only' });
    h.dataset.mockResolvedValue({ orgId: null, team: null });
    expect(await ownerOfDataset('d')).toEqual({});
  });
});

describe('ownerOfUser', () => {
  const user = (teams: string[], orgs: string[] = []) => ({
    memberships: teams.map((id) => ({ team: team(id) })),
    orgMemberships: orgs.map((orgId) => ({ orgId })),
  });

  it('attributes a user in exactly one team to that team and its org', async () => {
    h.user.mockResolvedValue(user(['a']));
    expect(await ownerOfUser('u')).toEqual({ orgId: 'org-of-a', teamId: 'a' });
  });

  it('keeps a multi-team user at the org level rather than guessing a team', async () => {
    h.user.mockResolvedValue({
      memberships: [{ team: { id: 'a', orgId: 'o' } }, { team: { id: 'b', orgId: 'o' } }],
      orgMemberships: [],
    });
    expect(await ownerOfUser('u')).toEqual({ orgId: 'o' });
  });

  it('attributes to nobody when the user spans several organizations', async () => {
    h.user.mockResolvedValue(user(['a'], ['other-org']));
    expect(await ownerOfUser('u')).toEqual({});
  });

  it('uses the org alone for a user with an org membership and no team', async () => {
    h.user.mockResolvedValue(user([], ['o']));
    expect(await ownerOfUser('u')).toEqual({ orgId: 'o' });
  });

  describe('inactive teams', () => {
    /** Applies the `where` the query passes, as the database would. */
    const withTeams = (teams: { id: string; isActive: boolean }[], orgs: string[] = []) =>
      h.user.mockImplementation(async (args: { select: { memberships: { where?: unknown } } }) => {
        const wantsActive =
          JSON.stringify(args.select.memberships.where) ===
          JSON.stringify({ team: { isActive: true } });
        return {
          memberships: teams
            .filter((t) => !wantsActive || t.isActive)
            .map((t) => ({ team: team(t.id) })),
          orgMemberships: orgs.map((orgId) => ({ orgId })),
        };
      });

    it('treats a user whose other team is inactive as single-team', async () => {
      withTeams([
        { id: 'a', isActive: true },
        { id: 'b', isActive: false },
      ]);
      expect(await ownerOfUser('u')).toEqual({ orgId: 'org-of-a', teamId: 'a' });
    });

    it('attributes a user whose only team is inactive to the org alone', async () => {
      withTeams([{ id: 'a', isActive: false }], ['org-of-a']);
      expect(await ownerOfUser('u')).toEqual({ orgId: 'org-of-a' });
    });
  });
});
