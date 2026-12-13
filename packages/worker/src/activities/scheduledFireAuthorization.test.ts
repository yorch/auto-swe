import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@temporalio/activity', () => ({
  ApplicationFailure: {
    nonRetryable: (message: string, type?: string, details?: unknown) => {
      const err = new Error(message) as Error & { type?: string; details?: unknown };
      err.type = type;
      err.details = details;
      return err;
    },
  },
  log: { info: vi.fn(), warn: vi.fn() },
}));

const temporal = vi.hoisted(() => ({ running: vi.fn() }));
vi.mock('../lib/agentRunSlots.js', () => ({ workflowSettledStatus: temporal.running }));

const gate = vi.hoisted(() => ({
  value: { mode: 'off', staleAfterHours: 72 } as { mode: string; staleAfterHours: number } | null,
}));
vi.mock('@auto-swe/shared/lib/repoAccessGate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@auto-swe/shared/lib/repoAccessGate')>()),
  resolveRepoAccessGateOrLastKnown: async () => gate.value,
}));

// Org spend is `orgMonthSpend` (tested in shared/src/lib/billing.test.ts); here
// it reports the mock's `orgMonthlyUsage` row plus whatever is in flight.
const spend = vi.hoisted(() => ({ inFlightUsd: 0 }));
vi.mock('@auto-swe/shared/lib/billing', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  orgMonthSpend: async (
    db: { orgMonthlyUsage: { findUnique: () => Promise<{ costUsdAccrued: number } | null> } },
    _orgId: string
  ) => {
    const finalizedUsd = Number((await db.orgMonthlyUsage.findUnique())?.costUsdAccrued ?? 0);
    return {
      finalizedUsd,
      inFlightUsd: spend.inFlightUsd,
      runlessUsd: 0,
      totalUsd: finalizedUsd + spend.inFlightUsd,
    };
  },
}));

// The credential a fire would use: the platform's, unless a test says otherwise.
const credential = vi.hoisted(() => ({
  resolve: vi.fn(),
  state: { kind: 'available', source: 'platform' } as Record<string, unknown>,
}));
vi.mock('@auto-swe/shared/lib/gitCredentialState', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveGitCredentialState: (...args: unknown[]) => {
    credential.resolve(...args);
    return Promise.resolve(credential.state);
  },
}));

vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    $queryRaw: vi.fn(async () => [{ id: 'repo-1' }]),
    activeWorkflow: { findMany: vi.fn(), updateMany: vi.fn() },
    automationFire: { create: vi.fn(async () => ({})) },
    configAuditLog: { create: vi.fn(), findFirst: vi.fn() },
    connection: { findUnique: vi.fn() },
    organization: { findUnique: vi.fn(async () => ({ id: 'org-1', isActive: true })) },
    organizationMembership: { findUnique: vi.fn() },
    orgMonthlyUsage: { findUnique: vi.fn() },
    scheduledWorkRequest: { findFirst: vi.fn() },
    team: { findUnique: vi.fn(async () => ({ id: 'team-1', isActive: true, orgId: 'org-1' })) },
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        isActive: true,
        role: 'LEAD',
      })),
    },
    workflowTemplateVersion: { findUnique: vi.fn(async () => null as unknown) },
  },
}));

import { prisma } from '@auto-swe/shared/db';
import {
  assertScheduledFireAuthorized,
  assertScheduledFireSourceSnapshot,
  SCHEDULED_FIRE_REFUSED,
  scheduledFireRefusal,
} from './scheduledFireAuthorization.js';

// biome-ignore lint/suspicious/noExplicitAny: terse access to the mocked prisma client in tests.
const db = prisma as any;

const SCHEDULE_ID = '00000000-0000-4000-8000-00000000000c';
const OWNER = 'user-owner';
const FIRE = {
  launchedById: OWNER,
  workflowId: `sched-${SCHEDULE_ID}-2026-09-24T14:00:00Z`,
  workRequestId: 'wr-1',
};

// A fire of a schedule that runs as `user-acting`: Temporal's stored arguments carry that launcher.
const ACTING_FIRE = { ...FIRE, launchedById: 'user-acting' };

type Person = { id: string; isActive: boolean; role: string };

function schedule(
  owner: Person | null = null,
  actsAsUser: Person | null = { id: OWNER, isActive: true, role: 'LEAD' }
) {
  return {
    actsAsUser,
    createdBy: owner ?? { id: OWNER, isActive: true, role: 'LEAD' },
    id: SCHEDULE_ID,
    isActive: true,
    repoId: 'repo-1',
    teamId: 'team-1',
    workRequest: {
      knowledgeSourceKind: 'REPOSITORY',
      knowledgeSourceOrgId: 'org-1',
      knowledgeSourceRepoId: 'repo-1',
      knowledgeSourceTeamId: 'team-1',
    },
  };
}

function repo(
  overrides: {
    isActive?: boolean;
    members?: string[];
    installationActive?: boolean;
    cap?: number | null;
  } = {}
) {
  return {
    githubApiUrl: null,
    id: 'repo-1',
    installation:
      overrides.installationActive === undefined
        ? null
        : { installationId: '42', isActive: overrides.installationActive },
    isActive: overrides.isActive ?? true,
    organizationName: 'acme',
    repoName: 'payments',
    scmProvider: 'github',
    shares: [],
    team: {
      isActive: true,
      memberships: (overrides.members ?? [OWNER]).map((userId) => ({ userId })),
      organization: { isActive: true, monthlyBudgetUsdCents: overrides.cap ?? null },
      orgId: 'org-1',
    },
    teamId: 'team-1',
    type: 'git_repo',
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  gate.value = { mode: 'off', staleAfterHours: 72 };
  db.scheduledWorkRequest.findFirst.mockResolvedValue(schedule());
  db.connection.findUnique.mockResolvedValue(repo());
  db.organizationMembership.findUnique.mockResolvedValue({ orgId: 'org-1', userId: OWNER });
  db.orgMonthlyUsage.findUnique.mockResolvedValue(null);
  db.configAuditLog.findFirst.mockResolvedValue(null);
  db.configAuditLog.create.mockResolvedValue({});
  db.activeWorkflow.findMany.mockResolvedValue([]);
  db.activeWorkflow.updateMany.mockResolvedValue({ count: 1 });
  temporal.running.mockResolvedValue(null);
  credential.state = { kind: 'available', source: 'platform' };
});

describe('scheduledFireRefusal', () => {
  it('locks and rejects a moved target again in the WorkflowRun creation transaction', async () => {
    db.connection.findUnique
      .mockResolvedValueOnce({
        shares: [],
        team: { orgId: 'org-1' },
        teamId: 'team-1',
      })
      .mockResolvedValueOnce({ ...repo(), teamId: 'team-moved' });
    await expect(assertScheduledFireSourceSnapshot(db, FIRE)).rejects.toMatchObject({
      type: SCHEDULED_FIRE_REFUSED,
    });
    expect(db.$queryRaw.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(db.scheduledWorkRequest.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: SCHEDULE_ID, workRequestId: 'wr-1' } })
    );
  });

  it('re-reads a schedule after locking its row and refuses a deactivated row', async () => {
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce({ ...schedule(), isActive: false });
    await expect(assertScheduledFireSourceSnapshot(db, FIRE)).rejects.toMatchObject({
      type: SCHEDULED_FIRE_REFUSED,
    });
    expect(db.scheduledWorkRequest.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: SCHEDULE_ID, workRequestId: 'wr-1' } })
    );
  });

  it('locks and re-reads the acting user rather than trusting the schedule role', async () => {
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce(
      schedule(null, { id: OWNER, isActive: true, role: 'ADMIN' })
    );
    db.connection.findUnique.mockResolvedValueOnce(repo({ members: [] }));
    db.organizationMembership.findUnique.mockResolvedValueOnce(null);
    await expect(assertScheduledFireSourceSnapshot(db, FIRE)).rejects.toMatchObject({
      type: SCHEDULED_FIRE_REFUSED,
    });
    expect(db.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: OWNER } })
    );
  });

  it('refuses when the locked acting user was deactivated after the schedule row was read', async () => {
    db.user.findUnique.mockResolvedValueOnce({ id: OWNER, isActive: false, role: 'ADMIN' });
    await expect(assertScheduledFireSourceSnapshot(db, FIRE)).rejects.toMatchObject({
      type: SCHEDULED_FIRE_REFUSED,
    });
  });

  it('lets an owner who still has access fire', async () => {
    expect(await scheduledFireRefusal(db, FIRE)).toBeNull();
  });

  it('refuses a fire on the seeded placeholder repository', async () => {
    db.connection.findUnique.mockResolvedValueOnce({
      ...repo(),
      organizationName: 'your-org',
      repoName: 'your-repo',
    });
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
      reason: 'placeholder-repository',
      scheduleId: SCHEDULE_ID,
    });
    expect(credential.resolve).not.toHaveBeenCalled();
  });

  it('refuses a fire with no GitHub credential it could use, judged as the acting user', async () => {
    credential.state = {
      host: 'github.com',
      kind: 'missing',
      reason: 'not-configured',
      userCredentialsEnabled: false,
    };
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
      message: expect.stringContaining('No GitHub token or GitHub App installation'),
      reason: 'no-git-credential',
    });
    expect(credential.resolve).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ id: 'repo-1' }),
      OWNER
    );
  });

  it('lets a fire through when the credential lookup is uncertain', async () => {
    credential.state = { kind: 'unknown', reason: 'lookup-failed' };
    expect(await scheduledFireRefusal(db, FIRE)).toBeNull();
  });

  it('refuses a fire whose template version is AI-generated and unreviewed', async () => {
    db.workflowTemplateVersion.findUnique.mockResolvedValueOnce({
      generatedBy: 'workflow_author',
      reviewedAt: null,
    });
    expect(
      await scheduledFireRefusal(db, { ...FIRE, templateId: 't-1', templateVersion: 2 })
    ).toMatchObject({ reason: 'template-unreviewed' });
  });

  it('lets a fire of a reviewed generated version, or of a hand-written one, run', async () => {
    db.workflowTemplateVersion.findUnique.mockResolvedValueOnce({
      generatedBy: 'workflow_author',
      reviewedAt: new Date(),
    });
    expect(
      await scheduledFireRefusal(db, { ...FIRE, templateId: 't-1', templateVersion: 2 })
    ).toBeNull();
    db.workflowTemplateVersion.findUnique.mockResolvedValueOnce({
      generatedBy: null,
      reviewedAt: null,
    });
    expect(
      await scheduledFireRefusal(db, { ...FIRE, templateId: 't-1', templateVersion: 2 })
    ).toBeNull();
  });

  it('is a no-op for a run that is not a scheduled fire', async () => {
    expect(
      await scheduledFireRefusal(db, { workflowId: 'eng-acme-api-T-1', workRequestId: 'wr-1' })
    ).toBeNull();
    expect(await scheduledFireRefusal(db, { workflowId: FIRE.workflowId })).toBeNull();
    expect(db.scheduledWorkRequest.findFirst).not.toHaveBeenCalled();
  });

  it('is a no-op when the standing request belongs to a different schedule’s id', async () => {
    // Something else reusing a schedule's standing request was authorized by
    // whoever started it, not by this schedule's owner.
    expect(
      await scheduledFireRefusal(db, { workflowId: 'sched-other-row-1', workRequestId: 'wr-1' })
    ).toBeNull();
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce(null);
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
      reason: 'schedule-missing',
      scheduleId: SCHEDULE_ID,
    });
  });

  it('refuses a fire whose schedule row is gone but whose Temporal schedule lived on', async () => {
    const orphanId = '0b6f7c1e-2d3a-4b5c-8d9e-0f1a2b3c4d5e';
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce(null);
    expect(
      await scheduledFireRefusal(db, {
        workflowId: `sched-${orphanId}-2026-09-24T14:00:00Z`,
        workRequestId: 'wr-1',
      })
    ).toMatchObject({ reason: 'schedule-missing', scheduleId: orphanId });
  });

  it('refuses a fire when the active repository no longer matches the saved source tuple', async () => {
    db.connection.findUnique.mockResolvedValueOnce({ ...repo(), teamId: 'team-moved' });
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
      reason: 'repository-source-changed',
    });
  });

  it('keeps legacy UNKNOWN source snapshots independent of relation inference', async () => {
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce({
      ...schedule(),
      workRequest: {
        knowledgeSourceKind: 'UNKNOWN',
        knowledgeSourceOrgId: null,
        knowledgeSourceRepoId: null,
        knowledgeSourceTeamId: null,
      },
    });
    expect(await scheduledFireRefusal(db, FIRE)).toBeNull();
  });

  it('refuses when the schedule team no longer owns or shares the repository', async () => {
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce({
      ...schedule(),
      teamId: 'team-unshared',
    });
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
      reason: 'schedule-team-unclaimed',
    });
  });

  it('refuses a schedule whose team was deleted (null teamId)', async () => {
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce({ ...schedule(), teamId: null });
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
      reason: 'schedule-team-unclaimed',
    });
  });

  it('lets a schedule owned by a team the repository is currently shared with fire', async () => {
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce({
      ...schedule(),
      teamId: 'team-sharer',
    });
    db.connection.findUnique.mockResolvedValueOnce({
      ...repo(),
      shares: [
        { canLaunch: true, team: { memberships: [{ userId: OWNER }] }, teamId: 'team-sharer' },
      ],
    });
    expect(await scheduledFireRefusal(db, FIRE)).toBeNull();
  });

  it('refuses a schedule of a team the repository is shared with view-only, whoever acts', async () => {
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce({
      ...schedule(),
      teamId: 'team-sharer',
    });
    // The acting user is ALSO a member of the owning team (repo() lists them there), which would
    // let the user-level launch decision through: the schedule's own team is what is held.
    db.connection.findUnique.mockResolvedValueOnce({
      ...repo(),
      shares: [
        { canLaunch: false, team: { memberships: [{ userId: OWNER }] }, teamId: 'team-sharer' },
      ],
    });
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
      reason: 'share-view-only',
      scheduleId: SCHEDULE_ID,
    });
  });

  it("does not hold the owning team's schedule to a view-only share of another team", async () => {
    db.connection.findUnique.mockResolvedValueOnce({
      ...repo(),
      shares: [
        { canLaunch: false, team: { memberships: [{ userId: OWNER }] }, teamId: 'team-sharer' },
      ],
    });
    expect(await scheduledFireRefusal(db, FIRE)).toBeNull();
  });

  it('refuses a view-only sharee schedule again in the WorkflowRun creation transaction', async () => {
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce({
      ...schedule(),
      teamId: 'team-sharer',
    });
    db.connection.findUnique
      .mockResolvedValueOnce({
        shares: [{ teamId: 'team-sharer' }],
        team: { orgId: 'org-1' },
        teamId: 'team-1',
      })
      .mockResolvedValueOnce({
        ...repo(),
        shares: [
          {
            canLaunch: false,
            team: { isActive: true, memberships: [{ userId: OWNER }] },
            teamId: 'team-sharer',
          },
        ],
      });
    await expect(assertScheduledFireSourceSnapshot(db, FIRE)).rejects.toMatchObject({
      details: [expect.objectContaining({ reason: 'share-view-only' })],
      type: SCHEDULED_FIRE_REFUSED,
    });
  });

  it('refuses when the owner was deleted or deactivated', async () => {
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce({ ...schedule(), actsAsUser: null });
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({ reason: 'acting-user-missing' });
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce(
      schedule(null, { id: OWNER, isActive: false, role: 'LEAD' })
    );
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({ reason: 'acting-user-missing' });
  });

  it('checks the acting user, not the creator, when the schedule runs as someone', async () => {
    const actsAs = { id: 'user-acting', isActive: true, role: 'LEAD' };
    // The creator is still a member; the acting user is not.
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce(schedule(null, actsAs));
    expect(await scheduledFireRefusal(db, ACTING_FIRE)).toMatchObject({
      reason: 'not-a-team-member',
    });

    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce(schedule(null, actsAs));
    db.connection.findUnique.mockResolvedValueOnce(repo({ members: ['user-acting'] }));
    db.organizationMembership.findUnique.mockResolvedValueOnce({ orgId: 'org-1' });
    expect(await scheduledFireRefusal(db, ACTING_FIRE)).toBeNull();
  });

  it('refuses when the acting user was deactivated, even if the creator is fine', async () => {
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce(
      schedule(null, { id: 'user-acting', isActive: false, role: 'LEAD' })
    );
    expect(await scheduledFireRefusal(db, ACTING_FIRE)).toMatchObject({
      reason: 'acting-user-missing',
    });
  });

  it('refuses when the Temporal arguments name a different launcher than the row', async () => {
    const actsAs = { id: 'user-acting', isActive: true, role: 'LEAD' };
    // Row says user-acting, Temporal still holds the firer of a failed takeover.
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce(schedule(null, actsAs));
    expect(await scheduledFireRefusal(db, { ...FIRE, launchedById: 'user-firer' })).toMatchObject({
      reason: 'launcher-out-of-sync',
      scheduleId: SCHEDULE_ID,
    });
    // Row says user-acting, Temporal carries no launcher.
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce(schedule(null, actsAs));
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({ reason: 'launcher-out-of-sync' });
    // Row has no acting user (legacy), Temporal still names one.
    expect(await scheduledFireRefusal(db, { ...FIRE, launchedById: 'user-firer' })).toMatchObject({
      reason: 'launcher-out-of-sync',
    });
  });

  it('refuses a fire of a schedule whose row is inactive', async () => {
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce({ ...schedule(), isActive: false });
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({ reason: 'schedule-inactive' });
  });

  it('refuses when the owner has left the repository’s team', async () => {
    db.connection.findUnique.mockResolvedValueOnce(repo({ members: [] }));
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
      reason: 'not-a-team-member',
      scheduleId: SCHEDULE_ID,
    });
  });

  it('refuses a fire through a retired installation, even for an ADMIN owner', async () => {
    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce(
      schedule({ id: OWNER, isActive: true, role: 'ADMIN' })
    );
    db.connection.findUnique.mockResolvedValueOnce(repo({ installationActive: false }));
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
      reason: 'installation-retired',
    });
  });

  it('refuses when the repository was deactivated', async () => {
    db.connection.findUnique.mockResolvedValueOnce(repo({ isActive: false }));
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
      reason: 'repository-inactive',
    });
  });

  it('refuses when the owner is no longer an org member (ADMIN owners bypass)', async () => {
    db.organizationMembership.findUnique.mockResolvedValueOnce(null);
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({ reason: 'not-an-org-member' });

    db.scheduledWorkRequest.findFirst.mockResolvedValueOnce(
      schedule(
        { id: OWNER, isActive: true, role: 'ADMIN' },
        { id: OWNER, isActive: true, role: 'ADMIN' }
      )
    );
    db.user.findUnique.mockResolvedValueOnce({ id: OWNER, isActive: true, role: 'ADMIN' });
    db.organizationMembership.findUnique.mockResolvedValueOnce(null);
    expect(await scheduledFireRefusal(db, FIRE)).toBeNull();
  });

  it('refuses when the org is at or over its monthly cap', async () => {
    db.connection.findUnique.mockResolvedValue(repo({ cap: 500 }));
    db.orgMonthlyUsage.findUnique.mockResolvedValueOnce({ costUsdAccrued: 5 });
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
      reason: 'org-budget-exceeded',
    });
    db.orgMonthlyUsage.findUnique.mockResolvedValueOnce({ costUsdAccrued: 4.99 });
    expect(await scheduledFireRefusal(db, FIRE)).toBeNull();
  });

  it('counts the spend of runs still in flight toward the cap', async () => {
    db.connection.findUnique.mockResolvedValue(repo({ cap: 500 }));
    db.orgMonthlyUsage.findUnique.mockResolvedValueOnce({ costUsdAccrued: 3 });
    spend.inFlightUsd = 2;
    try {
      expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
        reason: 'org-budget-exceeded',
      });
    } finally {
      spend.inFlightUsd = 0;
    }
  });

  const RERUN = 'eng-acme-payments-T-1';
  const staleRow = (updatedAt = new Date(Date.now() - 3_600_000)) => ({
    temporalWorkflowId: RERUN,
    updatedAt,
  });

  it('skips a fire while a re-run of the standing request is in flight', async () => {
    db.activeWorkflow.findMany.mockResolvedValueOnce([staleRow()]);
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
      message: expect.stringContaining(RERUN),
      reason: 'request-in-flight',
      scheduleId: SCHEDULE_ID,
    });
    expect(temporal.running).toHaveBeenCalledWith(RERUN);
    expect(db.activeWorkflow.updateMany).not.toHaveBeenCalled();
    // Fires are left out of the question (SKIP keeps those apart), and the
    // request's id and the non-terminal statuses are what it asks about.
    expect(db.activeWorkflow.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          currentStatus: { notIn: expect.arrayContaining(['COMPLETED', 'SCHEDULED']) },
          NOT: { temporalWorkflowId: { startsWith: 'sched-' } },
          workRequestId: 'wr-1',
        },
      })
    );
  });

  it('lets a fire proceed when nothing else of the request is in flight', async () => {
    expect(await scheduledFireRefusal(db, FIRE)).toBeNull();
  });

  it('closes a stale row whose workflow Temporal reports finished, and lets the fire proceed', async () => {
    db.activeWorkflow.findMany.mockResolvedValueOnce([staleRow()]);
    temporal.running.mockResolvedValueOnce('TIMED_OUT');
    expect(await scheduledFireRefusal(db, FIRE)).toBeNull();
    expect(db.activeWorkflow.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { currentStatus: 'TIMED_OUT' },
        where: expect.objectContaining({ temporalWorkflowId: { in: [RERUN] } }),
      })
    );
  });

  it('trusts a row written moments ago without asking Temporal', async () => {
    db.activeWorkflow.findMany.mockResolvedValueOnce([staleRow(new Date())]);
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({ reason: 'request-in-flight' });
    expect(temporal.running).not.toHaveBeenCalled();
  });

  it('skips the fire, saying why, when Temporal cannot be asked', async () => {
    db.activeWorkflow.findMany.mockResolvedValueOnce([staleRow()]);
    temporal.running.mockRejectedValueOnce(new Error('unavailable'));
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({
      message: expect.stringContaining('Temporal could not be asked'),
      reason: 'request-in-flight',
    });
    expect(db.activeWorkflow.updateMany).not.toHaveBeenCalled();
  });

  it('fails closed when the access policy has never been readable', async () => {
    gate.value = null;
    expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({ reason: 'gate-unreadable' });
  });

  it('refuses a fire at a repository served by another provider before any GitHub question is asked', async () => {
    // Under enforcement the gate asks GitHub (login, then permission, with a GitHub credential).
    // For a row on another provider that question is unanswerable, and must not be sent.
    gate.value = { mode: 'enforce', staleAfterHours: 72 };
    db.connection.findUnique.mockResolvedValue({ ...repo(), scmProvider: 'gitlab' });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      expect(await scheduledFireRefusal(db, FIRE)).toMatchObject({ reason: 'host-mismatch' });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(db.user.findUnique).not.toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.objectContaining({ githubLogin: true }) })
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('assertScheduledFireAuthorized', () => {
  it('resolves for an authorized fire and writes nothing', async () => {
    await expect(assertScheduledFireAuthorized(FIRE)).resolves.toBeUndefined();
    expect(db.configAuditLog.create).not.toHaveBeenCalled();
  });

  it('throws a non-retryable failure and audits the refusal against the schedule', async () => {
    db.connection.findUnique.mockResolvedValueOnce(repo({ members: [] }));
    const err = (await assertScheduledFireAuthorized(FIRE).catch((e) => e)) as Error & {
      type?: string;
      details?: unknown;
    };
    expect(err).toBeInstanceOf(Error);
    expect(err.type).toBe(SCHEDULED_FIRE_REFUSED);
    expect(err.details).toEqual({ reason: 'not-a-team-member', scheduleId: SCHEDULE_ID });
    expect(db.configAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        afterJson: expect.objectContaining({
          event: 'fire-refused',
          reason: 'not-a-team-member',
          workflowId: FIRE.workflowId,
        }),
        entityId: SCHEDULE_ID,
        entityType: 'ScheduledWorkRequest',
      }),
    });
    // And in the schedule's decision history, keyed by reason and hour.
    expect(db.automationFire.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        dedupeKey: expect.stringMatching(
          new RegExp(`^schedule\\.fire:${SCHEDULE_ID}:not-a-team-member:`)
        ),
        outcome: 'SUPPRESSED_PRECONDITION',
        source: 'schedule.fire',
        subjectKey: SCHEDULE_ID,
      }),
    });
  });

  it('does not re-audit the same refusal within the hour, but still refuses', async () => {
    db.connection.findUnique.mockResolvedValueOnce(repo({ members: [] }));
    db.configAuditLog.findFirst.mockResolvedValueOnce({ id: 'audit-1' });
    await expect(assertScheduledFireAuthorized(FIRE)).rejects.toThrow(/scheduled fire refused/);
    expect(db.configAuditLog.create).not.toHaveBeenCalled();
  });

  it('still refuses when the audit write fails', async () => {
    db.connection.findUnique.mockResolvedValueOnce(repo({ members: [] }));
    db.configAuditLog.create.mockRejectedValueOnce(new Error('pool exhausted'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(assertScheduledFireAuthorized(FIRE)).rejects.toThrow(/scheduled fire refused/);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('records a skip for an in-flight re-run as a skip, not as an access refusal', async () => {
    db.activeWorkflow.findMany.mockResolvedValueOnce([
      { temporalWorkflowId: 'eng-acme-payments-T-1', updatedAt: new Date(Date.now() - 3_600_000) },
    ]);
    const err = (await assertScheduledFireAuthorized(FIRE).catch((e) => e)) as Error;
    expect(err.message).toMatch(/^scheduled fire skipped/);
    expect(db.configAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        afterJson: expect.objectContaining({ event: 'fire-skipped', reason: 'request-in-flight' }),
      }),
    });
    const { log } = await import('@temporalio/activity');
    expect(log.info).toHaveBeenCalledWith('scheduled fire skipped', expect.anything());
    expect(log.warn).not.toHaveBeenCalled();
  });
});
