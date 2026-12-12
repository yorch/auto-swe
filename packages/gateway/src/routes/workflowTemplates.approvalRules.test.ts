import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const policies = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));

// The resolver reads the shared client, as it does in the worker.
vi.mock('@auto-swe/shared/db', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  prisma: {
    autonomyPolicy: {
      findMany: vi.fn(async (args: { where: Record<string, unknown> }) =>
        policies.rows.filter((row) =>
          Object.entries(args.where).every(([key, value]) => row[key] === value)
        )
      ),
    },
  },
}));

import { workflowTemplateRoutes } from './workflowTemplates.js';

const TEMPLATE_ID = 'c1b2c3d4-1234-4567-89ab-cdef01234567';
const TEAM_ID = 'a1b2c3d4-1234-4567-89ab-cdef01234567';
const OTHER_TEAM_ID = 'b1b2c3d4-1234-4567-89ab-cdef01234567';

/** The shape `policyGatedWrite` emits: a risk-classed `publishOutcome` feeding an approval. */
const GATED_SPEC = {
  entry: 'publishOutcome',
  name: 'gated',
  nodes: {
    done: { status: 'SUCCESS', title: 'Done', type: 'terminate' },
    humanApproval: {
      approverCount: { from: 'nodes.publishOutcome.output.approverCount' },
      onApprove: 'done',
      onReject: 'done',
      onTimeout: 'done',
      timeout: '24h',
      title: 'Approve write',
      type: 'humanApproval',
    },
    publishOutcome: {
      config: { action: 'internal_write' },
      next: 'humanApproval',
      step: 'publishOutcome',
      title: 'Check the autonomy policy',
      type: 'step',
    },
  },
  schemaVersion: 1,
};

interface Opts {
  role?: string;
  /** The template row the caller may launch; `null` = not launchable. */
  template?: { activeVersion: number | null; id: string; teamId: string | null } | null;
  spec?: unknown;
  /** Teams the caller may name. */
  reachableTeams?: string[];
}

function buildApp(opts: Opts = {}) {
  const app: FastifyInstance = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('auth', {
    verifyAccessToken: () => ({
      exp: 9999999999,
      iat: 0,
      role: opts.role ?? 'ENGINEER',
      sub: 'user-1',
    }),
  } as unknown as never);
  const prisma = {
    team: {
      findFirst: vi.fn(async (a: { where: { id: string } }) =>
        (opts.reachableTeams ?? [TEAM_ID]).includes(a.where.id) ? { id: a.where.id } : null
      ),
    },
    workflowTemplate: {
      findFirst: vi.fn(async () =>
        opts.template === undefined
          ? { activeVersion: 1, id: TEMPLATE_ID, teamId: null }
          : opts.template
      ),
    },
    workflowTemplateVersion: {
      findUnique: vi.fn(async () => ({ spec: opts.spec ?? GATED_SPEC })),
    },
  };
  app.decorate('prisma', prisma as unknown as never);
  app.register(workflowTemplateRoutes, { prefix: '/api/v1/workflow-templates' });
  return { app, prisma };
}

function get(app: FastifyInstance, query = '') {
  return app.inject({
    headers: { authorization: 'Bearer x' },
    method: 'GET',
    url: `/api/v1/workflow-templates/${TEMPLATE_ID}/approval-rules${query}`,
  });
}

beforeEach(() => {
  policies.rows = [];
});

describe('GET /workflow-templates/:id/approval-rules', () => {
  it('reports the platform fallback when no policy is stored', async () => {
    const { app } = buildApp();
    const res = await get(app);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({
      rules: [{ action: 'auto', policyName: null, riskClass: 'internal_write' }],
      teamId: null,
      templateId: TEMPLATE_ID,
    });
  });

  it('follows the launching team for a platform-wide template', async () => {
    policies.rows = [
      {
        isDefault: true,
        name: 'Payments default',
        rules: { internal_write: { action: 'require_approval', approverCount: 2 } },
        teamId: TEAM_ID,
        templateId: null,
      },
    ];
    const { app } = buildApp();
    const res = await get(app, `?teamId=${TEAM_ID}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.rules).toEqual([
      {
        action: 'require_approval',
        approverCount: 2,
        policyName: 'Payments default',
        riskClass: 'internal_write',
      },
    ]);
    // Without the team the same template reads the platform default.
    const bare = await get(app);
    expect(bare.json().data.rules[0]).toMatchObject({ action: 'auto', policyName: null });
  });

  it('prefers a template-scoped policy over the team default', async () => {
    policies.rows = [
      {
        isDefault: true,
        name: 'Team default',
        rules: { internal_write: { action: 'auto' } },
        teamId: TEAM_ID,
        templateId: null,
      },
      {
        isDefault: false,
        name: 'Template override',
        rules: { internal_write: { action: 'require_approval' } },
        teamId: null,
        templateId: TEMPLATE_ID,
      },
    ];
    const { app } = buildApp();
    const res = await get(app, `?teamId=${TEAM_ID}`);
    expect(res.json().data.rules[0]).toMatchObject({
      action: 'require_approval',
      approverCount: 1,
      policyName: 'Template override',
    });
  });

  it("uses a team template's own team, not the one named", async () => {
    policies.rows = [
      {
        isDefault: true,
        name: 'Owner team default',
        rules: { internal_write: { action: 'require_approval' } },
        teamId: OTHER_TEAM_ID,
        templateId: null,
      },
    ];
    const { app } = buildApp({
      reachableTeams: [TEAM_ID],
      template: { activeVersion: 1, id: TEMPLATE_ID, teamId: OTHER_TEAM_ID },
    });
    const res = await get(app, `?teamId=${TEAM_ID}`);
    expect(res.json().data.teamId).toBe(OTHER_TEAM_ID);
    expect(res.json().data.rules[0].policyName).toBe('Owner team default');
  });

  it('returns no rules for a template with no policy-gated write', async () => {
    const { app } = buildApp({
      spec: {
        entry: 'start',
        name: 'plain',
        nodes: { start: { status: 'SUCCESS', title: 'Done', type: 'terminate' } },
        schemaVersion: 1,
      },
    });
    const res = await get(app);
    expect(res.json().data.rules).toEqual([]);
  });

  it('is not found for a template the caller may not launch', async () => {
    const { app } = buildApp({ template: null });
    expect((await get(app)).statusCode).toBe(404);
  });

  it('is not found for a team the caller cannot reach', async () => {
    const { app } = buildApp({ reachableTeams: [] });
    const res = await get(app, `?teamId=${OTHER_TEAM_ID}`);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('TEAM_NOT_FOUND');
  });

  it('rejects a malformed team id', async () => {
    const { app } = buildApp();
    expect((await get(app, '?teamId=nope')).statusCode).toBe(400);
  });
});
