import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The route only uses `Prisma.DbNull` at runtime (rollback path); everything
// else from the barrel is type-only. Mocking the barrel avoids instantiating
// the real PrismaClient singleton (which requires DATABASE_URL at import).
const DB_NULL = vi.hoisted(() => ({ __sentinel: 'Prisma.DbNull' }));
vi.mock('@auto-swe/shared', () => ({ Prisma: { DbNull: DB_NULL } }));

const syncSlack = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../lib/hitlSlackSync.js', () => ({
  escapeSlackMrkdwn: (text: string) =>
    text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  syncSlackHumanStepOutcome: syncSlack,
}));

const postSlack = vi.hoisted(() => vi.fn(async (): Promise<string | null> => '1700000000.000200'));
vi.mock('../lib/slack.js', () => ({ postSlackMessage: postSlack }));

const botToken = vi.hoisted(() => vi.fn(async (): Promise<string | null> => 'xoxb-test'));
vi.mock('@auto-swe/shared/lib/systemConfig', () => ({
  resolveSlackBotTokenForSlackChannel: botToken,
}));

import {
  buildWorkflowRunControlFilter,
  buildWorkflowRunVisibilityFilter,
} from '../lib/runVisibility.js';
import { humanStepRoutes } from './humanSteps.js';

const STEP_ID = '00000000-0000-4000-8000-000000000001';
const RUN_ID = '00000000-0000-4000-8000-000000000002';
const USER_ID = 'user-1';
const AUTH = { authorization: 'Bearer test-token' };

interface UpdateManyCall {
  data: Record<string, unknown>;
  where: Record<string, unknown>;
}

function pendingStep(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    _count: { humanApprovals: 0 },
    context: { plan: 'do the thing' },
    description: 'Please approve the plan',
    fields: null,
    humanApprovals: [],
    id: STEP_ID,
    kind: 'APPROVAL',
    nodeId: 'approveGate',
    options: null,
    requestedAt: new Date('2026-06-01T00:00:00Z'),
    requiredApprovers: 1,
    resolvedAt: null,
    resolvedBy: null,
    run: {
      id: RUN_ID,
      status: 'RUNNING',
      workflowId: 'eng-acme-repo-JIRA-1',
      workRequest: { description: 'Add endpoint', externalTicketId: 'JIRA-1' },
      workRequestId: '00000000-0000-4000-8000-000000000003',
    },
    runId: RUN_ID,
    signalName: 'hitl_approveGate',
    status: 'PENDING',
    timeoutAt: null,
    title: 'Approve plan',
    ...overrides,
  };
}

describe('human step routes', () => {
  const app = Fastify();

  let listRows: Array<Record<string, unknown>> = [];
  let answerableIds: string[] | null = null;
  const answerableCalls: Array<Record<string, unknown>> = [];
  let stepRow: Record<string, unknown> | null = null;
  let updateManyCount = 1;
  let membershipRow: Record<string, unknown> | null = null;
  const updateManyCalls: UpdateManyCall[] = [];
  const findManyCalls: Array<Record<string, unknown>> = [];
  const membershipCalls: Array<Record<string, unknown>> = [];
  const countCalls: Array<Record<string, unknown>> = [];
  let listTotal: number | null = null;
  let signalError: Error | null = null;
  const signalCalls: Array<{ workflowId: string; signalName: string; args: unknown[] }> = [];

  beforeAll(async () => {
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);

    app.decorate('auth', {
      verifyAccessToken: (token: string) => {
        if (!token) {
          throw new Error('No token');
        }
        return { exp: 9999999999, iat: 0, role: 'ENGINEER', sub: USER_ID };
      },
    } as unknown as never);

    const prismaMock = {
      $transaction: async (fn: (tx: unknown) => unknown) => fn(prismaMock),
      autonomyDecision: {
        create: vi.fn().mockResolvedValue({ id: 'audit-1' }),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      configAuditLog: {
        create: vi.fn().mockResolvedValue({ id: 'audit-1' }),
      },
      // `membershipRow` is a LEAD membership of one team. The capability resolver reads it two
      // ways: by the teams a resource names, and, for a held scope, by the user alone.
      team: {
        findMany: async (args: { where: { id: { in: string[] } } }) =>
          args.where.id.in.map((id) => ({ id, isActive: true, orgId: null })),
      },
      teamMembership: {
        findMany: async (args: {
          select: Record<string, unknown>;
          where: { teamId?: { in: string[] } };
        }) => {
          membershipCalls.push(args);
          if (!membershipRow) {
            return [];
          }
          if (args.select.team) {
            return [{ role: 'LEAD', team: { id: membershipRow.teamId, isActive: true } }];
          }
          return (args.where.teamId?.in ?? []).includes(membershipRow.teamId as string)
            ? [{ role: 'LEAD', teamId: membershipRow.teamId }]
            : [];
        },
      },
      workflowHumanStep: {
        count: async (args: Record<string, unknown>) => {
          countCalls.push(args);
          return listTotal ?? listRows.length;
        },
        findFirst: async () => stepRow,
        findMany: async (args: Record<string, unknown>) => {
          // The `canAnswer` read names the page's ids first; it is kept apart from the list reads.
          const ids = (args.where as { AND?: Array<{ id?: { in: string[] } }> }).AND?.[0]?.id?.in;
          if (ids) {
            answerableCalls.push(args);
            return answerableIds
              ? listRows.filter((r) => answerableIds?.includes(r.id as string))
              : listRows;
          }
          findManyCalls.push(args);
          return listRows;
        },
        updateMany: async (args: UpdateManyCall) => {
          updateManyCalls.push(args);
          return { count: updateManyCount };
        },
      },
    };

    app.decorate('prisma', prismaMock as unknown as never);

    app.decorate('temporal', {
      signalWorkflow: async (workflowId: string, signalName: string, args: unknown[]) => {
        if (signalError) {
          throw signalError;
        }
        signalCalls.push({ args, signalName, workflowId });
      },
    } as unknown as never);

    app.addHook('preHandler', async (request) => {
      if (request.headers['x-test-auth'] === 'service') {
        request.authMethod = 'service';
      }
    });

    await app.register(humanStepRoutes, { prefix: '/api/v1/human-steps' });
    await app.ready();
  });

  afterAll(() => app.close());

  beforeEach(() => {
    listRows = [];
    stepRow = null;
    updateManyCount = 1;
    membershipRow = null;
    postSlack.mockClear();
    postSlack.mockResolvedValue('1700000000.000200');
    botToken.mockResolvedValue('xoxb-test');
    vi.mocked(app.prisma.configAuditLog.create).mockClear();
    updateManyCalls.length = 0;
    findManyCalls.length = 0;
    membershipCalls.length = 0;
    countCalls.length = 0;
    listTotal = null;
    signalError = null;
    signalCalls.length = 0;
  });

  describe('GET /', () => {
    it('returns the pending steps visible to the user', async () => {
      listRows = [pendingStep()];
      const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data).toHaveLength(1);
      expect(body.data[0]).toMatchObject({
        id: STEP_ID,
        kind: 'APPROVAL',
        nodeId: 'approveGate',
        runId: RUN_ID,
        status: 'PENDING',
        title: 'Approve plan',
      });
      expect(body.data[0].run.workflowId).toBe('eng-acme-repo-JIRA-1');
      // signalName is intentionally not part of the list projection
      expect(body.data[0].signalName).toBeUndefined();
    });
  });

  describe('run.ownerTeam', () => {
    const owner = { id: 'team-own', name: 'Payments', slug: 'payments' };
    const runWith = (extra: Record<string, unknown>) => ({
      ...(pendingStep().run as Record<string, unknown>),
      ...extra,
    });

    it("names the owner of the run's repository and drops the relations it read", async () => {
      listRows = [pendingStep({ run: runWith({ connection: { team: owner } }) })];
      const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      const { run } = JSON.parse(res.payload).data[0];
      expect(run.ownerTeam).toEqual(owner);
      expect(run.connection).toBeUndefined();
      expect(run.workRequest).toEqual({
        description: 'Add endpoint',
        externalTicketId: 'JIRA-1',
        title: null,
      });
    });

    it("falls back to the request's repository, and is null with none", async () => {
      listRows = [
        pendingStep({
          run: runWith({
            workRequest: { connection: { team: owner }, description: 'd', externalTicketId: 'T-1' },
          }),
        }),
        pendingStep({ id: '00000000-0000-4000-8000-0000000000b1' }),
      ];
      const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      const data = JSON.parse(res.payload).data;
      expect(data[0].run.ownerTeam).toEqual(owner);
      expect(data[1].run.ownerTeam).toBeNull();
    });

    it('is read in the list query itself: no extra query per step', async () => {
      listRows = [pendingStep(), pendingStep({ id: '00000000-0000-4000-8000-0000000000b2' })];
      const before = findManyCalls.length;
      await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      expect(findManyCalls.length - before).toBe(1);
      const select = (findManyCalls.at(-1) as { include: { run: { select: object } } }).include.run
        .select;
      expect(select).toHaveProperty('connection.select.team');
    });
  });

  describe('GET / hasSlackThread', () => {
    const other = '00000000-0000-4000-8000-0000000000a2';

    it('says whether the step has a Slack thread to reply in, and never returns the message', async () => {
      listRows = [
        pendingStep({
          slackMessage: { channel: 'C1', text: 'secret text', ts: '1700000000.000100' },
        }),
        pendingStep({ id: other, slackMessage: null }),
      ];
      const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      const data = JSON.parse(res.payload).data as Array<{ hasSlackThread: boolean; id: string }>;
      expect(data.map((d) => [d.id, d.hasSlackThread])).toEqual([
        [STEP_ID, true],
        [other, false],
      ]);
      expect(res.payload).not.toContain('slackMessage');
      expect(res.payload).not.toContain('secret text');
    });

    it('is false for a stored message that names no channel or timestamp', async () => {
      listRows = [pendingStep({ slackMessage: { channel: '', ts: '1.2' } })];
      const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      const data = JSON.parse(res.payload).data as Array<{ hasSlackThread: boolean }>;
      expect(data.map((d) => d.hasSlackThread)).toEqual([false]);
    });
  });

  describe('GET / canNudge', () => {
    const other = '00000000-0000-4000-8000-0000000000b1';
    const SLACK = { channel: 'C1', text: 'h', ts: '1700000000.000100' };
    const overdue = new Date('2026-06-02T00:00:00Z');
    const owned = (teamId: string) => ({
      ...(pendingStep().run as Record<string, unknown>),
      connection: { team: { id: teamId, name: 'T', slug: 't' } },
      template: null,
    });
    const get = async () => {
      const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      return JSON.parse(res.payload).data as Array<{
        canNudge: boolean;
        id: string;
        lastNudgedAt: string | null;
      }>;
    };

    it('is true only for an overdue pending step with a Slack thread that a lead of the owning team may nudge, from one membership query', async () => {
      membershipRow = { teamId: 'team-1' };
      const nudged = new Date('2026-06-03T00:00:00Z');
      listRows = [
        pendingStep({
          lastNudgedAt: nudged,
          run: owned('team-1'),
          slackMessage: SLACK,
          timeoutAt: overdue,
        }),
        pendingStep({ id: other, run: owned('team-1'), slackMessage: null, timeoutAt: overdue }),
        pendingStep({
          id: '00000000-0000-4000-8000-0000000000b2',
          run: owned('team-1'),
          slackMessage: SLACK,
          timeoutAt: new Date(Date.now() + 3_600_000),
        }),
        pendingStep({
          id: '00000000-0000-4000-8000-0000000000b3',
          run: owned('team-9'),
          slackMessage: SLACK,
          timeoutAt: overdue,
        }),
        pendingStep({
          id: '00000000-0000-4000-8000-0000000000b4',
          run: owned('team-1'),
          slackMessage: SLACK,
          status: 'RESOLVED',
          timeoutAt: overdue,
        }),
      ];
      const data = await get();
      expect(data.map((d) => d.canNudge)).toEqual([true, false, false, false, false]);
      expect(data[0]?.lastNudgedAt).toBe(nudged.toISOString());
      expect(data[1]?.lastNudgedAt).toBeNull();
      expect(membershipCalls).toHaveLength(1);
    });

    it('is false for an engineer of the owning team', async () => {
      membershipRow = null;
      listRows = [pendingStep({ run: owned('team-1'), slackMessage: SLACK, timeoutAt: overdue })];
      expect((await get()).map((d) => d.canNudge)).toEqual([false]);
    });

    it('counts a template owner as an owning team, as the nudge route does', async () => {
      membershipRow = { teamId: 'team-t' };
      listRows = [
        pendingStep({
          run: { ...owned('team-1'), template: { teamId: 'team-t' } },
          slackMessage: SLACK,
          timeoutAt: overdue,
        }),
      ];
      expect((await get()).map((d) => d.canNudge)).toEqual([true]);
    });
  });

  describe('GET / canAnswer', () => {
    const other = '00000000-0000-4000-8000-0000000000a1';

    it('is one batched query over the page, by the predicate actionable=true filters with', async () => {
      listRows = [pendingStep(), pendingStep({ id: other })];
      const before = findManyCalls.length;
      const answerableBefore = answerableCalls.length;
      // Both reads build `new Date()` into the expiry term; pin it so they compare equal.
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        await app.inject({
          headers: AUTH,
          method: 'GET',
          url: '/api/v1/human-steps?actionable=true',
        });
      } finally {
        vi.useRealTimers();
      }
      // One list read and exactly one more for the whole page: no per-step query.
      expect(findManyCalls.slice(before)).toHaveLength(1);
      expect(answerableCalls.slice(answerableBefore)).toHaveLength(1);
      const list = findManyCalls.at(-1) as { where: Record<string, unknown> };
      const answerable = answerableCalls.at(-1) as { where: Record<string, unknown> };
      expect(answerable.where).toEqual({
        AND: [{ id: { in: [STEP_ID, other] } }, list.where],
      });
    });

    it('is true only for the ids the answerable query returns', async () => {
      listRows = [pendingStep(), pendingStep({ id: other })];
      // The caller can see both but control only the first.
      answerableIds = [STEP_ID];
      const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      answerableIds = null;
      const data = JSON.parse(res.payload).data as Array<{ canAnswer: boolean; id: string }>;
      expect(data.map((d) => [d.id, d.canAnswer])).toEqual([
        [STEP_ID, true],
        [other, false],
      ]);
    });

    it('is false for a service-principal caller, who is refused on the answer route', async () => {
      listRows = [pendingStep()];
      const before = answerableCalls.length;
      const res = await app.inject({
        headers: { ...AUTH, 'x-test-auth': 'service' },
        method: 'GET',
        url: '/api/v1/human-steps',
      });
      const data = JSON.parse(res.payload).data as Array<{ canAnswer: boolean }>;
      expect(data.map((d) => d.canAnswer)).toEqual([false]);
      expect(answerableCalls.length - before).toBe(0);
    });

    it('asks nothing extra for an empty page', async () => {
      listRows = [];
      const before = answerableCalls.length;
      await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      expect(answerableCalls.length - before).toBe(0);
    });
  });

  describe('GET / responses', () => {
    it('projects recorded comments and what the caller already answered', async () => {
      listRows = [
        pendingStep({
          humanApprovals: [
            {
              action: 'approve',
              resolvedAt: new Date('2026-06-01T01:00:00Z'),
              resolvedBy: USER_ID,
              resolvedByUser: { name: 'Ada' },
              value: { comment: 'Looks right' },
            },
          ],
          requiredApprovers: 2,
        }),
      ];
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/human-steps?actionable=true',
      });
      expect(res.statusCode).toBe(200);
      const [row] = JSON.parse(res.payload).data;
      expect(row.myResponse).toBe('approve');
      expect(row.responses).toEqual([
        {
          action: 'approve',
          byName: 'Ada',
          comment: 'Looks right',
          resolvedAt: '2026-06-01T01:00:00.000Z',
          value: null,
        },
      ]);
    });

    it('reads a single resolver comment from the stored payload', async () => {
      listRows = [
        pendingStep({
          payload: { action: 'reject', comment: 'Wrong table', resolvedBy: USER_ID },
          resolvedAt: new Date('2026-06-01T02:00:00Z'),
          resolvedByUser: { name: 'Grace' },
          status: 'RESOLVED',
        }),
      ];
      const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      const [row] = JSON.parse(res.payload).data;
      expect(row.responses).toMatchObject([
        { action: 'reject', byName: 'Grace', comment: 'Wrong table' },
      ]);
      expect(row.myResponse).toBeNull();
    });

    it('falls back to the resolver email when the account has no name', async () => {
      listRows = [
        pendingStep({
          payload: { action: 'approve', resolvedBy: USER_ID },
          resolvedAt: new Date('2026-06-01T02:00:00Z'),
          resolvedByUser: { email: 'ada@example.com', name: null },
          status: 'RESOLVED',
        }),
      ];
      const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      const [row] = JSON.parse(res.payload).data;
      expect(row.responses).toMatchObject([{ action: 'approve', byName: 'ada@example.com' }]);
    });

    it('keeps a reject that resolved a multi-approver step after an approval', async () => {
      const OTHER = 'user-2';
      listRows = [
        pendingStep({
          humanApprovals: [
            {
              action: 'approve',
              resolvedAt: new Date('2026-06-01T01:00:00Z'),
              resolvedBy: USER_ID,
              resolvedByUser: { name: 'Ada' },
              value: { comment: 'Fine by me' },
            },
          ],
          payload: { action: 'reject', comment: 'Wrong table', resolvedBy: OTHER },
          requiredApprovers: 2,
          resolvedAt: new Date('2026-06-01T02:00:00Z'),
          resolvedBy: OTHER,
          resolvedByUser: { name: 'Grace' },
          status: 'RESOLVED',
        }),
      ];
      const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      const [row] = JSON.parse(res.payload).data;
      expect(row.responses).toMatchObject([
        { action: 'approve', byName: 'Ada', comment: 'Fine by me' },
        { action: 'reject', byName: 'Grace', comment: 'Wrong table' },
      ]);
    });

    it('does not duplicate an approval already recorded as a row', async () => {
      listRows = [
        pendingStep({
          humanApprovals: [
            {
              action: 'approve',
              resolvedAt: new Date('2026-06-01T01:00:00Z'),
              resolvedBy: USER_ID,
              resolvedByUser: { name: 'Ada' },
              value: { comment: 'ok' },
            },
          ],
          payload: { action: 'approve', comment: 'ok', resolvedBy: USER_ID },
          resolvedBy: USER_ID,
          resolvedByUser: { name: 'Ada' },
          status: 'RESOLVED',
        }),
      ];
      const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      expect(JSON.parse(res.payload).data[0].responses).toHaveLength(1);
    });
  });

  describe('GET / review value', () => {
    it('shows the submitted review text to whoever reads the step', async () => {
      listRows = [
        pendingStep({
          kind: 'REVIEW',
          payload: { action: 'submit', resolvedBy: USER_ID, value: 'Needs a rollback plan' },
          resolvedAt: new Date('2026-06-01T02:00:00Z'),
          resolvedBy: USER_ID,
          resolvedByUser: { name: 'Grace' },
          status: 'RESOLVED',
        }),
      ];
      const res = await app.inject({ headers: AUTH, method: 'GET', url: '/api/v1/human-steps' });
      expect(JSON.parse(res.payload).data[0].responses).toMatchObject([
        { action: 'submit', value: 'Needs a rollback plan' },
      ]);
    });
  });

  describe('GET / actionable filter', () => {
    const listWhere = async (url: string) => {
      await app.inject({ headers: AUTH, method: 'GET', url });
      return findManyCalls.at(-1)?.where as Record<string, unknown>;
    };

    it('narrows to steps the caller can answer and has not answered', async () => {
      const where = await listWhere('/api/v1/human-steps?actionable=true');
      expect(where.status).toBe('PENDING');
      expect(where.humanApprovals).toEqual({ none: { resolvedBy: USER_ID } });
      expect(where.OR).toEqual([{ timeoutAt: null }, { timeoutAt: { gt: expect.any(Date) } }]);
      const plain = await listWhere('/api/v1/human-steps');
      // The control filter differs from the visibility filter a plain list uses.
      const actor = { role: 'ENGINEER', sub: USER_ID } as never;
      expect(where.run).toEqual(buildWorkflowRunControlFilter(actor, undefined));
      expect(plain.run).toEqual(buildWorkflowRunVisibilityFilter(actor, undefined));
      expect(JSON.stringify(where.run)).not.toBe(JSON.stringify(plain.run));
    });

    it('requires a RUNNING run, as its own AND element beside the control filter', async () => {
      const where = await listWhere('/api/v1/human-steps?actionable=true');
      expect(where.AND).toEqual([{ run: { status: 'RUNNING' } }]);
      expect(where.run).toEqual(
        buildWorkflowRunControlFilter({ role: 'ENGINEER', sub: USER_ID } as never, undefined)
      );
      // answeredByMe ANDs beside it, never over it.
      const both = await listWhere('/api/v1/human-steps?actionable=true&answeredByMe=true');
      expect(both.AND).toHaveLength(2);
      expect(both.AND).toContainEqual({ run: { status: 'RUNNING' } });
    });

    it('a plain list carries no actionable narrowing', async () => {
      const where = await listWhere('/api/v1/human-steps');
      expect(where.humanApprovals).toBeUndefined();
      expect(where.status).toBe('PENDING');
    });
  });

  describe('GET / q and kind', () => {
    const listWhere = async (url: string) => {
      await app.inject({ headers: AUTH, method: 'GET', url });
      return findManyCalls.at(-1)?.where as { AND?: Array<Record<string, unknown>> };
    };

    it('ANDs a case-insensitive text match over the step, its request and its repository', async () => {
      const where = await listWhere('/api/v1/human-steps?q=%20Pay%20');
      const match = { contains: 'Pay', mode: 'insensitive' };
      const repo = { OR: [{ organizationName: match }, { repoName: match }] };
      // The visibility and status term stays first: the text term can only narrow it.
      expect(where.AND?.[0]).toMatchObject({ status: 'PENDING' });
      expect(where.AND?.[1]).toEqual({
        OR: [
          { title: match },
          { description: match },
          { run: { workRequest: { externalTicketId: match } } },
          { run: { workRequest: { description: match } } },
          { run: { connection: repo } },
          { run: { workRequest: { connection: repo } } },
        ],
      });
    });

    it('finds a repository typed as org/repo, as the card names it', async () => {
      const where = await listWhere('/api/v1/human-steps?q=Acme%2Fpay');
      const qualified = {
        AND: [
          { organizationName: { endsWith: 'Acme', mode: 'insensitive' } },
          { repoName: { mode: 'insensitive', startsWith: 'pay' } },
        ],
      };
      const textTerm = where.AND?.[1] as { OR: unknown[] };
      const or = textTerm.OR;
      expect(or).toContainEqual({ run: { connection: qualified } });
      expect(or).toContainEqual({ run: { workRequest: { connection: qualified } } });
    });

    it('ANDs the kind, and counts under the same where', async () => {
      const where = await listWhere('/api/v1/human-steps?kind=REVIEW&count=true&q=x');
      expect(where.AND).toContainEqual({ kind: 'REVIEW' });
      expect(countCalls.at(-1)?.where).toEqual(findManyCalls.at(-1)?.where);
    });

    it('treats a blank q as no search', async () => {
      const where = await listWhere('/api/v1/human-steps?q=%20%20');
      expect(where.AND).toBeUndefined();
    });

    it('refuses an unknown kind and an over-long q', async () => {
      const bad = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/human-steps?kind=NOPE',
      });
      expect(bad.statusCode).toBe(400);
      const long = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: `/api/v1/human-steps?q=${'a'.repeat(201)}`,
      });
      expect(long.statusCode).toBe(400);
    });
  });

  describe('GET / answeredByMe', () => {
    const OTHER = 'user-2';
    const resolved = (resolvedBy: string | null, payload: unknown, extra = {}) =>
      pendingStep({
        payload,
        resolvedAt: new Date('2026-06-01T02:00:00Z'),
        resolvedBy,
        status: 'RESOLVED',
        ...extra,
      });
    const list = async (query: string) => {
      const res = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: `/api/v1/human-steps?${query}`,
      });
      return { body: JSON.parse(res.payload), res };
    };
    const lastWhere = () => (findManyCalls.at(-1)?.where ?? {}) as Record<string, unknown>;
    const andOf = () => lastWhere().AND as Array<{ OR: unknown[] }>;

    it('restricts to a step the caller resolved, or holds an approval row on', async () => {
      await list('answeredByMe=true&status=ALL');
      expect(andOf()).toEqual([
        {
          OR: [{ resolvedBy: USER_ID }, { humanApprovals: { some: { resolvedBy: USER_ID } } }],
        },
      ]);
      expect(countCalls.at(-1)?.where).toEqual(findManyCalls.at(-1)?.where);
    });

    it.each([
      ['APPROVAL', 'approve'],
      ['APPROVAL', 'reject'],
      ['DECISION', 'choose'],
      ['INPUT', 'submit'],
      ['REVIEW', 'submit'],
    ])('reports myResponse for a %s step the caller resolved with %s', async (kind, action) => {
      listRows = [resolved(USER_ID, { action, resolvedBy: USER_ID }, { kind })];
      const { body } = await list('answeredByMe=true&status=ALL');
      expect(body.data[0].myResponse).toBe(action);
    });

    it('leaves myResponse null for a step someone else or a timeout resolved', async () => {
      listRows = [
        resolved(OTHER, { action: 'approve', resolvedBy: OTHER }),
        resolved(null, null, { id: '00000000-0000-4000-8000-000000000009' }),
      ];
      const { body } = await list('status=ALL');
      expect(body.data.map((d: { myResponse: string | null }) => d.myResponse)).toEqual([
        null,
        null,
      ]);
    });

    it('keeps a multi-approver row action as myResponse, even when another user completed it', async () => {
      listRows = [
        resolved(
          OTHER,
          { action: 'approve', resolvedBy: OTHER },
          {
            humanApprovals: [
              {
                action: 'approve',
                resolvedAt: new Date('2026-06-01T01:00:00Z'),
                resolvedBy: USER_ID,
                resolvedByUser: { name: 'Ada' },
                value: null,
              },
            ],
            requiredApprovers: 2,
          }
        ),
      ];
      const { body } = await list('answeredByMe=true&status=ALL');
      expect(body.data[0].myResponse).toBe('approve');
    });

    it('does not read the string false as true', async () => {
      await list('answeredByMe=false');
      expect(lastWhere().AND).toBeUndefined();
      const bad = await app.inject({
        headers: AUTH,
        method: 'GET',
        url: '/api/v1/human-steps?answeredByMe=1',
      });
      expect(bad.statusCode).toBe(400);
    });

    it('absent leaves the list unfiltered', async () => {
      await list('status=ALL');
      expect(lastWhere().AND).toBeUndefined();
    });

    it('only narrows: the visibility filter and status still apply', async () => {
      await list('answeredByMe=true');
      const where = findManyCalls.at(-1)?.where as Record<string, unknown>;
      const actor = { role: 'ENGINEER', sub: USER_ID } as never;
      expect(where.run).toEqual(buildWorkflowRunVisibilityFilter(actor, undefined));
      expect(where.status).toBe('PENDING');
    });

    it('is disjoint from actionable: both constraints apply, so nothing can match both', async () => {
      await list('answeredByMe=true&actionable=true');
      const both = lastWhere();
      // actionable requires a PENDING step with no approval row of the caller; answeredByMe
      // requires the caller's resolvedBy or approval row. A PENDING step never has either.
      expect(both.status).toBe('PENDING');
      expect(both.humanApprovals).toEqual({ none: { resolvedBy: USER_ID } });
      expect(andOf()).toHaveLength(2);
      expect(andOf()).toContainEqual({ run: { status: 'RUNNING' } });
    });

    it('runs no count for a default request, the sidebar poll, or actionable', async () => {
      const calls = countCalls.length;
      const { body } = await list('');
      await list('actionable=true');
      await list('status=ALL');
      expect(countCalls).toHaveLength(calls);
      expect(body.meta).toBeUndefined();
    });

    it('counts for count=true alone, with and without actionable, so meta.total is the badge number', async () => {
      listTotal = 42;
      const plain = await list('count=true');
      expect(plain.body.meta).toEqual({ limit: 100, offset: 0, total: 42 });
      const badge = await list('actionable=true&count=true&limit=1');
      expect(badge.body.meta).toEqual({ limit: 1, offset: 0, total: 42 });
      // The count reads the same `where` as the list, so it can never count a step the list hides.
      expect(countCalls.at(-1)).toEqual({ where: findManyCalls.at(-1)?.where });
      expect((await list('count=false')).body.meta).toBeUndefined();
    });

    it('counts when only limit or only offset is given', async () => {
      const { body } = await list('limit=5');
      expect(body.meta).toMatchObject({ limit: 5, offset: 0 });
      const off = await list('offset=3');
      expect(off.body.meta).toMatchObject({ limit: 100, offset: 3 });
    });

    it.each(['limit=0', 'limit=201', 'limit=abc', 'offset=-1', 'offset=abc'])(
      'rejects %s with 400',
      async (query) => {
        const res = await app.inject({
          headers: AUTH,
          method: 'GET',
          url: `/api/v1/human-steps?${query}`,
        });
        expect(res.statusCode).toBe(400);
      }
    );

    it('accepts limit=200 and offset=0', async () => {
      const { res } = await list('limit=200&offset=0');
      expect(res.statusCode).toBe(200);
      expect(findManyCalls.at(-1)).toMatchObject({ skip: 0, take: 200 });
    });

    it('reports the true total with limit=1', async () => {
      listRows = [resolved(USER_ID, { action: 'approve', resolvedBy: USER_ID })];
      listTotal = 7;
      const { body } = await list('answeredByMe=true&status=ALL&limit=1&offset=2');
      expect(body.data).toHaveLength(1);
      expect(body.meta).toEqual({ limit: 1, offset: 2, total: 7 });
      expect(findManyCalls.at(-1)).toMatchObject({ skip: 2, take: 1 });
    });

    it('keeps the default page sizes', async () => {
      await list('status=ALL');
      expect(findManyCalls.at(-1)).toMatchObject({ skip: 0, take: 200 });
      await list('');
      expect(findManyCalls.at(-1)).toMatchObject({ take: 100 });
    });
  });

  describe('POST /:id/respond', () => {
    function respond(payload: Record<string, unknown>) {
      return app.inject({
        headers: AUTH,
        method: 'POST',
        payload,
        url: `/api/v1/human-steps/${STEP_ID}/respond`,
      });
    }

    it('returns 403 for service principals before resolving a step', async () => {
      const res = await app.inject({
        headers: { ...AUTH, 'x-test-auth': 'service' },
        method: 'POST',
        payload: { action: 'approve' },
        url: `/api/v1/human-steps/${STEP_ID}/respond`,
      });
      expect(res.statusCode).toBe(403);
      expect(updateManyCalls).toHaveLength(0);
    });

    it('stores an approver comment with the step but keeps it out of the signal', async () => {
      stepRow = pendingStep();
      const res = await respond({ action: 'reject', comment: '  Needs a test  ' });
      expect(res.statusCode).toBe(200);
      expect(updateManyCalls[0]?.data.payload).toMatchObject({
        action: 'reject',
        comment: 'Needs a test',
      });
      expect(signalCalls[0]?.args[0]).toEqual({ action: 'reject', resolvedBy: USER_ID });
    });

    it("shows the decision and the note on the step's Slack message", async () => {
      syncSlack.mockClear();
      stepRow = pendingStep();
      const res = await respond({ action: 'reject', comment: 'Needs a test' });
      expect(res.statusCode).toBe(200);
      expect(syncSlack).toHaveBeenCalledWith(expect.anything(), STEP_ID, {
        action: 'reject',
        comment: 'Needs a test',
        userId: USER_ID,
        value: undefined,
      });
    });

    it('responds without waiting for the Slack edit', async () => {
      syncSlack.mockClear();
      syncSlack.mockImplementationOnce(() => new Promise<undefined>(() => {}));
      stepRow = pendingStep();
      const res = await respond({ action: 'approve' });
      expect(res.statusCode).toBe(200);
      expect(syncSlack).toHaveBeenCalledTimes(1);
    });

    it('does not touch Slack when the response is refused', async () => {
      syncSlack.mockClear();
      stepRow = null;
      await respond({ action: 'approve' });
      expect(syncSlack).not.toHaveBeenCalled();
    });

    it('refuses a comment on a step that is not an approval', async () => {
      stepRow = pendingStep({ kind: 'REVIEW' });
      const res = await respond({ action: 'submit', comment: 'hi' });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.payload).error.code).toBe('INVALID_VALUE');
      expect(signalCalls).toHaveLength(0);
    });

    it('returns 404 when the step does not exist', async () => {
      stepRow = null;
      const res = await respond({ action: 'approve' });
      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res.payload).error.code).toBe('NOT_FOUND');
    });

    it('returns 400 INVALID_ACTION when the action is not valid for the kind', async () => {
      // 'select' belongs to DECISION steps, not APPROVAL.
      stepRow = pendingStep();
      const res = await respond({ action: 'select' });
      expect(res.statusCode).toBe(400);
      const { error } = JSON.parse(res.payload);
      expect(error.code).toBe('INVALID_ACTION');
      expect(error.message).toContain('approve or reject');
      expect(updateManyCalls).toHaveLength(0);
      expect(signalCalls).toHaveLength(0);
    });

    it('returns 400 UNKNOWN_KIND for an unrecognized step kind', async () => {
      stepRow = pendingStep({ kind: 'TELEPATHY' });
      const res = await respond({ action: 'approve' });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.payload).error.code).toBe('UNKNOWN_KIND');
    });

    it('returns 409 when the step has already been resolved', async () => {
      stepRow = pendingStep({ status: 'RESOLVED' });
      const res = await respond({ action: 'approve' });
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.payload).error.code).toBe('ALREADY_RESOLVED');
    });

    it('returns 409 when the run is no longer running', async () => {
      stepRow = pendingStep({
        run: { status: 'COMPLETED', workflowId: 'eng-acme-repo-JIRA-1' },
      });
      const res = await respond({ action: 'approve' });
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.payload).error.code).toBe('RUN_NOT_RUNNING');
    });

    it('happy path: marks the row RESOLVED, signals the workflow, returns 200', async () => {
      stepRow = pendingStep();
      const res = await respond({ action: 'approve' });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.payload).data).toEqual({
        approvalsRemaining: 0,
        currentApprovers: 1,
        id: STEP_ID,
        requiredApprovers: 1,
        signalSent: true,
        status: 'RESOLVED',
      });

      expect(updateManyCalls).toHaveLength(1);
      const resolveCall = updateManyCalls[0] as UpdateManyCall;
      expect(resolveCall.where).toEqual({ id: STEP_ID, status: 'PENDING' });
      expect(resolveCall.data).toMatchObject({
        resolvedBy: USER_ID,
        resolvedVia: 'web',
        status: 'RESOLVED',
      });

      expect(signalCalls).toEqual([
        {
          args: [{ action: 'approve', resolvedBy: USER_ID }],
          signalName: 'hitl_approveGate',
          workflowId: 'eng-acme-repo-JIRA-1',
        },
      ]);

      expect(app.prisma.configAuditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'UPDATE',
            afterJson: expect.objectContaining({ action: 'approve' }),
            entityId: RUN_ID,
            entityType: 'WorkflowRun',
          }),
        })
      );
    });

    it('accepts kind-appropriate actions for the other kinds', async () => {
      stepRow = pendingStep({
        kind: 'DECISION',
        options: [{ label: 'Ship', next: 'ship', value: 'ship' }],
        signalName: 'hitl_pick',
      });
      let res = await respond({ action: 'select', value: 'ship' });
      expect(res.statusCode).toBe(200);

      stepRow = pendingStep({
        fields: [{ key: 'reason', label: 'Reason', required: false, type: 'text' }],
        kind: 'INPUT',
        signalName: 'hitl_form',
      });
      res = await respond({ action: 'submit', value: { reason: 'why not' } });
      expect(res.statusCode).toBe(200);

      stepRow = pendingStep({ kind: 'REVIEW', signalName: 'hitl_review' });
      res = await respond({ action: 'submit' });
      expect(res.statusCode).toBe(200);
    });

    it('keeps the step RESOLVED when the workflow is already gone (terminal signal failure)', async () => {
      // A WorkflowNotFoundError can never succeed on retry: the execution has
      // completed or been terminated. Rolling back would return the step to the
      // inbox permanently unclearable — every retry re-fails identically — and
      // would discard a decision the human legitimately made. The resolution
      // stands and the response carries `signalSent: false`, matching what the
      // merge webhook does with the same class of failure.
      stepRow = pendingStep();
      const gone = new Error('workflow execution not found');
      gone.name = 'WorkflowNotFoundError';
      signalError = gone;

      const res = await respond({ action: 'approve' });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.payload).data).toEqual({
        approvalsRemaining: 0,
        currentApprovers: 1,
        id: STEP_ID,
        requiredApprovers: 1,
        signalSent: false,
        status: 'RESOLVED',
      });

      // Exactly one write — the PENDING→RESOLVED resolve. No rollback.
      expect(updateManyCalls).toHaveLength(1);
      expect(updateManyCalls[0]?.data).toMatchObject({ resolvedBy: USER_ID, status: 'RESOLVED' });
      expect(updateManyCalls.some((c) => c.data.status === 'PENDING')).toBe(false);
    });

    it('refuses a reject without a reason of at least 5 characters', async () => {
      stepRow = pendingStep();
      for (const comment of [undefined, '', '  no ', '1234']) {
        const res = await respond({
          action: 'reject',
          ...(comment === undefined ? {} : { comment }),
        });
        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.payload).error.code).toBe('REASON_REQUIRED');
      }
      expect(updateManyCalls).toHaveLength(0);
      expect(signalCalls).toHaveLength(0);
    });

    it('rolls the row back to PENDING and returns 502 when the Temporal signal fails', async () => {
      stepRow = pendingStep();
      signalError = new Error('Temporal unreachable');
      const res = await respond({ action: 'reject', comment: 'Wrong approach' });
      expect(res.statusCode).toBe(502);
      expect(JSON.parse(res.payload).error.code).toBe('SIGNAL_FAILED');

      // First call resolved the row; second call rolled it back.
      expect(updateManyCalls).toHaveLength(2);
      const rollback = updateManyCalls[1] as UpdateManyCall;
      expect(rollback.where).toEqual({
        id: STEP_ID,
        resolvedBy: USER_ID,
        status: 'RESOLVED',
      });
      expect(rollback.data).toEqual({
        payload: DB_NULL,
        resolvedAt: null,
        resolvedBy: null,
        resolvedVia: null,
        status: 'PENDING',
      });
      expect(signalCalls).toHaveLength(0);
    });

    it('returns 409 when a concurrent resolve wins the updateMany race', async () => {
      stepRow = pendingStep();
      updateManyCount = 0;
      const res = await respond({ action: 'approve' });
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.payload).error.code).toBe('ALREADY_RESOLVED');
      expect(signalCalls).toHaveLength(0);
    });
  });

  describe('POST /:id/nudge', () => {
    const url = `/api/v1/human-steps/${STEP_ID}/nudge`;
    const SLACK_MESSAGE = { channel: 'C123', text: 'header', ts: '1700000000.000100' };
    const overdueStep = (overrides: Record<string, unknown> = {}) =>
      pendingStep({
        lastNudgedAt: null,
        slackMessage: SLACK_MESSAGE,
        timeoutAt: new Date('2026-06-02T00:00:00Z'),
        ...overrides,
        run: {
          ...(pendingStep().run as Record<string, unknown>),
          connection: { team: { id: 'team-1' } },
          template: null,
        },
      });
    const post = () => app.inject({ headers: AUTH, method: 'POST', url });

    beforeEach(() => {
      stepRow = overdueStep();
      membershipRow = { teamId: 'team-1' };
    });

    it('posts one thread reply to the stored message and records the nudge', async () => {
      const res = await post();
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.payload).data.nudgedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(postSlack).toHaveBeenCalledTimes(1);
      expect(postSlack).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'C123', threadTs: '1700000000.000100' }),
        'xoxb-test'
      );
      expect(updateManyCalls).toHaveLength(1);
      expect(updateManyCalls[0]?.data).toHaveProperty('lastNudgedAt');
      expect(updateManyCalls[0]?.where).toMatchObject({ id: STEP_ID });
    });

    it('writes an audit row for the step', async () => {
      await post();
      expect(app.prisma.configAuditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'UPDATE',
            entityId: STEP_ID,
            entityType: 'WorkflowHumanStep',
          }),
        })
      );
    });

    it('is 429 and posts nothing when a nudge was sent in the last four hours', async () => {
      updateManyCount = 0;
      const res = await post();
      expect(res.statusCode).toBe(429);
      expect(JSON.parse(res.payload).error.code).toBe('NUDGE_RATE_LIMITED');
      expect(postSlack).not.toHaveBeenCalled();
    });

    it('claims the slot only when lastNudgedAt is null or older than four hours', async () => {
      await post();
      const where = updateManyCalls[0]?.where as {
        OR: [{ lastNudgedAt: null }, { lastNudgedAt: { lt: Date } }];
      };
      expect(where.OR[0]).toEqual({ lastNudgedAt: null });
      const cutoff = where.OR[1].lastNudgedAt.lt;
      expect(Date.now() - cutoff.getTime()).toBeGreaterThan(4 * 3_600_000 - 5_000);
      expect(Date.now() - cutoff.getTime()).toBeLessThan(4 * 3_600_000 + 5_000);
    });

    it('is 409 NUDGE_UNAVAILABLE without a stored Slack message', async () => {
      stepRow = overdueStep({ slackMessage: null });
      const res = await post();
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.payload).error.code).toBe('NUDGE_UNAVAILABLE');
      expect(postSlack).not.toHaveBeenCalled();
      expect(updateManyCalls).toHaveLength(0);
    });

    it.each([
      ['not overdue', { timeoutAt: new Date(Date.now() + 3_600_000) }],
      ['without a timeout', { timeoutAt: null }],
      ['not pending', { status: 'RESOLVED' }],
    ])('is 409 NUDGE_UNAVAILABLE for a step that is %s', async (_name, overrides) => {
      stepRow = overdueStep(overrides);
      const res = await post();
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.payload).error.code).toBe('NUDGE_UNAVAILABLE');
      expect(postSlack).not.toHaveBeenCalled();
    });

    it('is 403 for a caller who is only an ENGINEER of the owning team', async () => {
      membershipRow = null;
      const res = await post();
      expect(res.statusCode).toBe(403);
      expect(postSlack).not.toHaveBeenCalled();
      expect(updateManyCalls).toHaveLength(0);
    });

    it('decides team.approvals.nudge on the owning teams of the run', async () => {
      await post();
      expect(membershipCalls[0]?.where).toEqual({
        teamId: { in: ['team-1'] },
        userId: USER_ID,
      });
    });

    it('still answers 200 and logs when the audit write fails after the post', async () => {
      vi.mocked(app.prisma.configAuditLog.create).mockRejectedValueOnce(new Error('db down'));
      const errorLog = vi.spyOn(app.log, 'error');
      const res = await post();
      expect(res.statusCode).toBe(200);
      expect(postSlack).toHaveBeenCalledTimes(1);
      expect(errorLog).toHaveBeenCalled();
      errorLog.mockRestore();
    });

    it('is 404 for a step the caller cannot see', async () => {
      stepRow = null;
      const res = await post();
      expect(res.statusCode).toBe(404);
      expect(postSlack).not.toHaveBeenCalled();
    });

    it('carries no broadcast mention and escapes the title', async () => {
      stepRow = overdueStep({ title: 'Ship <!channel> & <!here> <!everyone>' });
      await post();
      const text = (postSlack.mock.calls[0] as unknown as [{ text: string }])[0].text;
      expect(text).not.toMatch(/<!(channel|here|everyone)>/);
      expect(text).toContain('Ship &lt;!channel&gt; &amp; &lt;!here&gt; &lt;!everyone&gt;');
    });

    it('restores the previous lastNudgedAt and answers 502 when posting fails', async () => {
      const previous = new Date(Date.now() - 5 * 3_600_000);
      stepRow = overdueStep({ lastNudgedAt: previous });
      postSlack.mockResolvedValue(null);
      const res = await post();
      expect(res.statusCode).toBe(502);
      expect(JSON.parse(res.payload).error.code).toBe('SLACK_POST_FAILED');
      expect(updateManyCalls).toHaveLength(2);
      expect(updateManyCalls[1]?.data).toEqual({ lastNudgedAt: previous });
      expect(app.prisma.configAuditLog.create).not.toHaveBeenCalled();
    });

    it('answers 502 when no bot token resolves', async () => {
      botToken.mockResolvedValue(null);
      const res = await post();
      expect(res.statusCode).toBe(502);
      expect(postSlack).not.toHaveBeenCalled();
      expect(updateManyCalls).toHaveLength(0);
    });
  });
});
