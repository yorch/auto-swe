import { CATALOG } from '@auto-swe/shared/permissions';
import {
  buildWorkflowRunDailyRollups,
  computeAnalytics,
  computeGlobalAnalytics,
  MIN_SAMPLES_FOR_SIGNIFICANCE,
  SPEC_SCHEMA_VERSION,
} from '@auto-swe/shared/workflow';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildWorkflowRunVisibilityFilter } from '../lib/runVisibility.js';
import * as specRefValidation from '../lib/specRefValidation.js';
import { workflowTemplateRoutes } from './workflowTemplates.js';

// The signing policy setting is read from the database; no override anywhere here.
vi.mock('@auto-swe/shared/config', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveSetting: vi.fn(async (key: string) =>
    key === 'workspace.egressBaselineAllowlist' ? ['registry.npmjs.org'] : false
  ),
}));

type Mutable = Record<string, unknown>;

interface FakeTemplate {
  kind?: string | null;
  id: string;
  name: string;
  description: string;
  status: string;
  isDefault: boolean;
  activeVersion: number | null;
  experimentVersion: number | null;
  experimentSplit: number | null;
  teamId: string | null;
  team: { id: string; name: string; slug: string } | null;
  workspaceProvider: string | null;
  createdAt: Date;
  updatedAt: Date;
  versions: Array<{ id: string; version: number; createdAt: Date; createdBy: string | null }>;
}

const VALID_SPEC = {
  description: '',
  entry: 'start',
  name: 'minimal',
  nodes: { start: { status: 'SUCCESS', type: 'terminate' } },
  schemaVersion: SPEC_SCHEMA_VERSION,
};

function buildApp(state: {
  templates: FakeTemplate[];
  versions: Map<string, { spec: unknown; createdAt: Date; createdBy: string | null }>;
  /** Step rows the analytics route rolls up. Seeded per test that needs them. */
  steps?: Array<{ nodeId: string; status: string }>;
  /** Human steps the analytics route reads wait times from; `where` clauses are recorded. */
  humanSteps?: Array<{
    requestedAt: Date;
    resolvedAt: Date | null;
    status: string;
    run: { templateId: string; template: { name: string } };
  }>;
  humanStepWheres?: Mutable[];
  runs: Array<{
    id: string;
    templateId: string;
    status: string;
    startedAt: Date;
    endedAt: Date | null;
    workflowId?: string;
    templateVersion?: number;
    workRequestId?: string | null;
    contextSnapshot?: unknown;
    /** Non-admin viewers who pass run visibility; unset = everyone. */
    visibleTo?: string[];
  }>;
  rollupRows?: Mutable[];
  pullRequests?: Array<{
    ciStatus?: string;
    mergedAt?: Date | null;
    runId: string | null;
    status: string;
    templateVersion: number | null;
  }>;
  pullRequestArgs?: Mutable[];
  userRole?: string;
  /** When true, the caller leads no team: the LEAD/ADMIN membership lookup finds nothing. */
  noLeadMembership?: boolean;
  /** The `where` of every LEAD/ADMIN membership lookup, for assertions. */
  leadLookups?: Mutable[];
  /** Every run-visibility predicate the last-run lookup passed, for assertions. */
  runVisibilityTerms?: Mutable[];
  analyticsGroupByArgs?: Mutable[];
  teamRole?: string;
  teamAllowlist?: string[];
  orgAdminOrgIds?: string[];
  memberTeamIds?: string[];
}): FastifyInstance {
  state.analyticsGroupByArgs ??= [];
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const runVisible = (r: (typeof state.runs)[number], where?: Mutable): boolean => {
    const terms = where?.AND as Mutable[] | undefined;
    if (!terms) {
      return true;
    }
    state.runVisibilityTerms?.push(...terms);
    const restricted = terms.some((t) => Object.keys(t).length > 0);
    return !restricted || r.visibleTo === undefined || r.visibleTo.includes('user-1');
  };

  app.decorate('auth', {
    verifyAccessToken: () => ({
      exp: 9999999999,
      iat: 0,
      role: state.userRole ?? 'LEAD',
      sub: 'user-1',
    }),
  } as unknown as never);

  // Mirrors the two shapes the routes use: an equality (`teamId: 'x'` /
  // `teamId: null`) and the write filter's `teamId: { not: null }`.
  const teamIdMatches = (t: FakeTemplate, teamId: unknown): boolean => {
    if (teamId === undefined) {
      return true;
    }
    if (teamId !== null && typeof teamId === 'object' && 'not' in teamId) {
      return t.teamId !== (teamId as { not: string | null }).not;
    }
    return t.teamId === teamId;
  };

  const findTemplate = (where: Mutable): FakeTemplate | undefined =>
    state.templates.find(
      (t) => (where.id === undefined || t.id === where.id) && teamIdMatches(t, where.teamId)
    );

  const shellAudits: Array<{
    templateVersionId: string;
    teamId: string | null;
    authorUserId: string;
    nodeId: string;
    image: string;
    command: string;
    network: string;
  }> = [];
  // exposed via state for assertions
  (state as unknown as { shellAudits: typeof shellAudits }).shellAudits = shellAudits;
  const configAudits: Array<{ action: string; entityType: string; [key: string]: unknown }> = [];
  (state as unknown as { configAudits: typeof configAudits }).configAudits = configAudits;

  type PrismaMock = Record<string, unknown> & {
    $transaction?: (fn: (tx: PrismaMock) => Promise<unknown>) => Promise<unknown>;
  };
  const prismaMock: PrismaMock = {
    $transaction: async (fn: (tx: PrismaMock) => Promise<unknown>) => fn(prismaMock),
    activeWorkflow: {
      findMany: async () => [],
    },
    connection: { findMany: async () => [] },
  };

  app.decorate(
    'prisma',
    Object.assign(prismaMock, {
      configAuditLog: {
        create: async ({ data }: { data: { action: string; entityType: string } }) => {
          configAudits.push(data);
          return data;
        },
      },
      humanErrorBaseline: {
        findMany: async () =>
          (
            state as {
              humanErrorBaselines?: Array<{
                domain: string;
                errorRate: number;
                outcomeType: string | null;
                sampleSize: number;
              }>;
            }
          ).humanErrorBaselines ?? [],
      },
      organizationMembership: {
        // The loader selects the role too; the caller holds no organization role in these tests.
        findMany: async (args?: { select?: { role?: unknown } }) =>
          args?.select?.role ? [] : (state.orgAdminOrgIds ?? []).map((orgId) => ({ orgId })),
      },
      // The permissions loader's reads, answered from the same fixtures as the membership lookups:
      // the caller holds `teamRole` (default LEAD) on whatever team is asked about, or none.
      pullRequest: {
        findMany: async (args: Mutable) => {
          state.pullRequestArgs?.push(args);
          const runIds = (args.where as { runId?: { in?: string[] } }).runId?.in;
          return (state.pullRequests ?? [])
            .filter((row) => !runIds || (row.runId !== null && runIds.includes(row.runId)))
            .map((row) => ({
              ...row,
              ciStatus: row.ciStatus ?? 'PENDING',
              mergedAt: row.mergedAt ?? null,
            }));
        },
      },
      rollupBuiltDay: {
        findMany: async ({ where }: { where: Mutable }) => {
          const dayRange = where.day as { gte: Date; lt: Date };
          const days = new Map<number, Date>();
          for (const row of state.rollupRows ?? []) {
            const day = row.day as Date;
            if (day >= dayRange.gte && day < dayRange.lt) {
              days.set(day.getTime(), day);
            }
          }
          return [...days.values()].map((day) => ({ day }));
        },
      },
      team: {
        findMany: async ({ where }: { where: { id?: { in?: string[] } } }) =>
          (where.id?.in ?? []).map((id) => ({ id, isActive: true, orgId: null })),
        findUnique: async ({ where }: { where: Mutable }) => {
          // For the shell allowlist check; tests can override via state.teamAllowlist
          return where.id
            ? {
                egressAllowlist: (state as { egressAllowlist?: string[] }).egressAllowlist ?? [],
                id: where.id as string,
                shellImageAllowlist: (state as { teamAllowlist?: string[] }).teamAllowlist ?? [],
              }
            : null;
        },
      },
      teamMembership: {
        findFirst: async (args: { where?: Mutable }) => {
          state.leadLookups?.push(args.where ?? {});
          return state.noLeadMembership
            ? null
            : {
                teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
                userId: 'user-1',
              };
        },
        findMany: async (args: {
          select?: { role?: unknown; team?: unknown };
          where?: { teamId?: { in?: string[] } };
        }) => {
          if (args.select?.role) {
            if (state.noLeadMembership) {
              return [];
            }
            const role = (state as { teamRole?: string }).teamRole ?? 'LEAD';
            if (args.select.team) {
              state.leadLookups?.push(args.where ?? {});
            }
            return args.select.team
              ? [{ role, team: { id: 'a1b2c3d4-1234-4567-89ab-cdef01234567', isActive: true } }]
              : (args.where?.teamId?.in ?? []).map((teamId) => ({ role, teamId }));
          }
          return (state.memberTeamIds ?? []).map((teamId) => ({ teamId }));
        },
        findUnique: async ({ where }: { where: Mutable }) => {
          const composite = where.userId_teamId as { userId: string; teamId: string };
          const teamRole = (state as { teamRole?: string }).teamRole ?? 'LEAD';
          return composite
            ? { role: teamRole, teamId: composite.teamId, userId: composite.userId }
            : null;
        },
      },
      workflowHumanStep: {
        findMany: async ({ where, take }: { where: Mutable; take?: number }) => {
          state.humanStepWheres?.push(where);
          return (state.humanSteps ?? []).slice(0, take ?? Number.POSITIVE_INFINITY);
        },
      },
      workflowRun: {
        // The last-run lookup nests the caller's run-visibility predicate under
        // `AND`. `{}` is ADMIN (sees all); anything else hides runs whose
        // `visibleTo` excludes the caller.
        count: async ({ where }: { where?: Mutable }) =>
          state.runs.filter((r) => !where?.templateId || r.templateId === where.templateId).length,
        findMany: async ({
          where,
          take,
          orderBy,
        }: {
          where?: Mutable;
          take?: number;
          orderBy?: Mutable;
        }) => {
          // Three shapes: a templateId filter (optionally capped with `take`), or
          // the last-run lookup's `OR: [{ templateId, startedAt }]` keys.
          const orClauses = where?.OR as Array<Record<string, unknown>> | undefined;
          const keys =
            orClauses?.length && orClauses.every((k) => 'templateId' in k && 'startedAt' in k)
              ? (orClauses as Array<{ templateId: string; startedAt: Date }>)
              : undefined;
          const idIn = (where?.id as { in?: string[] } | undefined)?.in;
          if (idIn) {
            return state.runs.filter((r) => idIn.includes(r.id));
          }
          if (keys) {
            return state.runs.filter(
              (r) =>
                runVisible(r, where) &&
                keys.some((k) => k.templateId === r.templateId && k.startedAt === r.startedAt)
            );
          }
          const dateRange = where?.startedAt as { gte?: Date; lt?: Date } | undefined;
          const filtered = state.runs.filter((r) => {
            if (dateRange?.gte && r.startedAt < dateRange.gte) {
              return false;
            }
            if (dateRange?.lt && r.startedAt >= dateRange.lt) {
              return false;
            }
            if (where?.costUsdAccrued === 0 && (r as Mutable).costUsdAccrued !== 0) {
              return false;
            }
            if (!where?.templateId) {
              return true;
            }
            const ids = (where.templateId as { in?: string[] }).in;
            return ids ? ids.includes(r.templateId) : where.templateId === r.templateId;
          });
          const sorted =
            orderBy?.startedAt === 'desc'
              ? [...filtered].sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
              : filtered;
          return typeof take === 'number' ? sorted.slice(0, take) : sorted;
        },
        groupBy: async (args: {
          where?: Mutable;
          by?: string[];
          _max?: Mutable;
          _count?: Mutable;
          _sum?: Mutable;
        }) => {
          const { where } = args;
          if (args._sum) {
            state.analyticsGroupByArgs?.push(args as unknown as Mutable);
            const dateRange = where?.startedAt as { gte?: Date; lt?: Date } | undefined;
            const cells = new Map<
              string,
              {
                templateId: string;
                status: string;
                outcomeDomain: string | null;
                outcomeType: string | null;
                wasAutonomous: boolean | null;
                hadHumanStep: boolean | null;
                hasError: boolean | null;
                count: number;
                cost: number;
                saved: number;
              }
            >();
            for (const run of state.runs) {
              if (!runVisible(run, where)) {
                continue;
              }
              if (dateRange?.gte && run.startedAt < dateRange.gte) {
                continue;
              }
              if (dateRange?.lt && run.startedAt >= dateRange.lt) {
                continue;
              }
              const value = run as Mutable;
              const key = JSON.stringify([
                run.templateId,
                run.status,
                value.outcomeDomain ?? null,
                value.outcomeType ?? null,
                value.wasAutonomous ?? null,
                value.hadHumanStep ?? null,
                value.hasError ?? null,
              ]);
              const cell = cells.get(key) ?? {
                cost: 0,
                count: 0,
                hadHumanStep: (value.hadHumanStep as boolean | null) ?? null,
                hasError: (value.hasError as boolean | null) ?? null,
                outcomeDomain: (value.outcomeDomain as string | null) ?? null,
                outcomeType: (value.outcomeType as string | null) ?? null,
                saved: 0,
                status: run.status,
                templateId: run.templateId,
                wasAutonomous: (value.wasAutonomous as boolean | null) ?? null,
              };
              cell.count += 1;
              cell.cost += Number(value.costUsdAccrued ?? 0);
              cell.saved += Number(value.estimatedHumanTimeSaved ?? 0);
              cells.set(key, cell);
            }
            return [...cells.values()].map((cell) => ({
              _count: { _all: cell.count },
              _sum: {
                costUsdAccrued: cell.cost,
                estimatedHumanTimeSaved: cell.saved,
              },
              hadHumanStep: cell.hadHumanStep,
              hasError: cell.hasError,
              outcomeDomain: cell.outcomeDomain,
              outcomeType: cell.outcomeType,
              status: cell.status,
              templateId: cell.templateId,
              wasAutonomous: cell.wasAutonomous,
            }));
          }
          const ids = (where?.templateId as { in?: string[] } | undefined)?.in;
          const max = new Map<string, Date>();
          for (const r of state.runs) {
            if ((ids && !ids.includes(r.templateId)) || !runVisible(r, where)) {
              continue;
            }
            const prev = max.get(r.templateId);
            if (!prev || r.startedAt > prev) {
              max.set(r.templateId, r.startedAt);
            }
          }
          return [...max].map(([templateId, startedAt]) => ({
            _max: { startedAt },
            templateId,
          }));
        },
      },
      workflowRunDailyRollup: {
        findMany: async ({ where }: { where: Mutable }) => {
          const terms = where.AND as Mutable[] | undefined;
          const dayFilter = terms?.find((term) => term.day)?.day as { in?: Date[] } | undefined;
          const templateFilter = terms?.find((term) => term.templateId)?.templateId;
          return (state.rollupRows ?? []).filter((row) => {
            const dayMatches =
              !dayFilter?.in ||
              dayFilter.in.some((day) => day.getTime() === (row.day as Date).getTime());
            return dayMatches && (!templateFilter || row.templateId === templateFilter);
          });
        },
        groupBy: async ({ where }: { where: Mutable }) => {
          const dayRange = where.day as { gte: Date; lt: Date };
          const days = new Map<number, Date>();
          for (const row of state.rollupRows ?? []) {
            const day = row.day as Date;
            if (day >= dayRange.gte && day < dayRange.lt) {
              days.set(day.getTime(), day);
            }
          }
          return [...days.values()].map((day) => ({ day }));
        },
      },
      workflowShellAudit: {
        createMany: async ({ data }: { data: Array<Mutable> }) => {
          for (const row of data) {
            shellAudits.push({
              authorUserId: row.authorUserId as string,
              command: row.command as string,
              image: row.image as string,
              network: (row.network as string) ?? 'none',
              nodeId: row.nodeId as string,
              teamId: row.teamId as string | null,
              templateVersionId: row.templateVersionId as string,
            });
          }
          return { count: data.length };
        },
        findMany: async ({ where }: { where: Mutable }) =>
          shellAudits
            .filter((a) => a.templateVersionId === where.templateVersionId)
            .map((a) => ({ command: a.command, image: a.image, nodeId: a.nodeId })),
      },
      workflowStep: {
        // The per-step rollup reads every step in the window and folds a
        // fan-out branch's recorded id back onto the node it came from.
        findMany: async ({ take }: { take?: number }) =>
          (state.steps ?? []).slice(0, take ?? Number.POSITIVE_INFINITY),
      },
      workflowTemplate: {
        create: async ({
          data,
        }: {
          data: Mutable & { versions?: { create: { spec: unknown; version: number } } };
        }) => {
          const idx = state.templates.length + 1;
          const id = `00000000-0000-4000-8000-00000000000${idx}`;
          const tpl: FakeTemplate = {
            activeVersion: (data.activeVersion as number | null) ?? null,
            createdAt: new Date(),
            description: (data.description as string) ?? '',
            experimentSplit: null,
            experimentVersion: null,
            id,
            isDefault: false,
            kind: (data.kind as string | null) ?? null,
            name: data.name as string,
            status: (data.status as string) ?? 'DRAFT',
            team: null,
            teamId: (data.teamId as string | null) ?? null,
            updatedAt: new Date(),
            versions: [],
            workspaceProvider: (data.workspaceProvider as string | null) ?? null,
          };
          if (data.versions?.create) {
            const versionId = `v-${id}-1`;
            tpl.versions.push({
              createdAt: new Date(),
              createdBy: 'user-1',
              id: versionId,
              version: data.versions.create.version,
            });
            state.versions.set(`${id}:${data.versions.create.version}`, {
              createdAt: new Date(),
              createdBy: 'user-1',
              spec: data.versions.create.spec,
            });
          }
          state.templates.push(tpl);
          return { ...tpl, _count: { versions: tpl.versions.length } };
        },
        findFirst: async ({ where }: { where?: Mutable }) => {
          const tpl = findTemplate(where ?? {});
          return tpl ? { ...tpl, _count: { versions: tpl.versions.length } } : null;
        },
        findMany: async ({ where }: { where?: Mutable }) => {
          (state as { listWheres?: Mutable[] }).listWheres?.push(where ?? {});
          const ids = (where?.AND as Mutable[] | undefined)
            ?.map((term) => term.id as { in?: string[] } | undefined)
            .find(Boolean)?.in;
          const filtered = state.templates.filter((t) => {
            if (ids && !ids.includes(t.id)) {
              return false;
            }
            if (where?.teamId && t.teamId !== where.teamId) {
              return false;
            }
            if (
              ids &&
              state.userRole !== 'ADMIN' &&
              t.teamId !== null &&
              !state.memberTeamIds?.includes(t.teamId)
            ) {
              return false;
            }
            return true;
          });
          return filtered.map((t) => ({ ...t, _count: { versions: t.versions.length } }));
        },
        update: async ({ data, where }: { data: Mutable; where: Mutable }) => {
          const tpl = findTemplate(where);
          if (!tpl) {
            throw new Error('not found');
          }
          // The (team_id, name) unique index; a global (null) team never collides.
          if (
            typeof data.name === 'string' &&
            tpl.teamId !== null &&
            state.templates.some(
              (o) => o.id !== tpl.id && o.teamId === tpl.teamId && o.name === data.name
            )
          ) {
            throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
          }
          Object.assign(tpl, data);
          tpl.updatedAt = new Date();
          return { ...tpl, _count: { versions: tpl.versions.length } };
        },
        updateMany: async ({ data, where }: { data: Mutable; where: Mutable }) => {
          let count = 0;
          for (const t of state.templates) {
            if (where.teamId !== undefined && t.teamId !== where.teamId) {
              continue;
            }
            if (where.id && (where.id as { not?: string }).not === t.id) {
              continue;
            }
            Object.assign(t, data);
            count++;
          }
          return { count };
        },
      },
      workflowTemplateVersion: {
        create: async ({ data }: { data: Mutable }) => {
          const id = `v-${data.templateId}-${data.version}`;
          const tpl = findTemplate({ id: data.templateId });
          if (!tpl) {
            throw new Error('template not found');
          }
          tpl.versions.push({
            createdAt: new Date(),
            createdBy: 'user-1',
            id,
            version: data.version as number,
          });
          state.versions.set(`${data.templateId}:${data.version}`, {
            createdAt: new Date(),
            createdBy: 'user-1',
            spec: data.spec,
          });
          return {
            ...(state.versions.get(`${data.templateId}:${data.version}`) as Mutable),
            id,
            templateId: data.templateId,
            version: data.version,
          };
        },
        findFirst: async ({ where, orderBy: _ }: { where?: Mutable; orderBy?: Mutable }) => {
          const tpl = findTemplate({ id: where?.templateId });
          if (!tpl) {
            return null;
          }
          const sorted = [...tpl.versions].sort((a, b) => b.version - a.version);
          const top = sorted[0];
          if (!top) {
            return null;
          }
          // Real Prisma findFirst (no `select`) returns every column, including
          // the stored spec — merge it in so callers that read `.spec` (refine)
          // see it, not just the version metadata kept on `tpl.versions`.
          const stored = state.versions.get(`${where?.templateId}:${top.version}`);
          return { ...top, spec: stored?.spec, templateId: where?.templateId };
        },
        findMany: async ({ where }: { where?: Mutable }) => {
          const versions = (where?.version as { in?: number[] } | undefined)?.in ?? [];
          const templateId = where?.templateId as string | undefined;
          return versions.flatMap((version) => {
            const stored = state.versions.get(`${templateId}:${version}`);
            return stored ? [{ spec: stored.spec }] : [];
          });
        },
        findUnique: async ({ where }: { where: Mutable }) => {
          const composite = where.templateId_version as { templateId: string; version: number };
          const v = state.versions.get(`${composite.templateId}:${composite.version}`);
          if (!v) {
            return null;
          }
          return {
            ...v,
            id: `v-${composite.templateId}-${composite.version}`,
            templateId: composite.templateId,
            version: composite.version,
          };
        },
        update: async ({ data, where }: { data: Mutable; where: Mutable }) => {
          const composite = where.templateId_version as { templateId: string; version: number };
          const key = `${composite.templateId}:${composite.version}`;
          const v = state.versions.get(key);
          if (!v) {
            throw new Error('version not found');
          }
          Object.assign(v, data);
          return {
            ...v,
            id: `v-${composite.templateId}-${composite.version}`,
            templateId: composite.templateId,
            version: composite.version,
          };
        },
      },
    }) as unknown as never
  );

  app.decorate('temporal', {
    explainWorkflowSpec: async () => ({ explanation: 'This workflow does X then Y.' }),
    generateWorkflowSpec: async () => {
      const s = state as {
        generateError?: boolean;
        generateInfraError?: boolean;
        generatedSpec?: unknown;
      };
      if (s.generateInfraError) {
        // No author-failure marker → treated as an infra error (503).
        throw new Error('Temporal connection refused');
      }
      if (s.generateError) {
        // Mirrors the activity's thrown message so the route maps it to 422.
        throw new Error(
          'workflowAuthor could not produce a valid WorkflowSpec after 3 attempts: bad spec'
        );
      }
      return { attempts: 1, spec: s.generatedSpec ?? VALID_SPEC, summary: 'generated summary' };
    },
    getWorkflowAuthorJobStatus: async () => {
      const s = state as { jobStatus?: unknown };
      return s.jobStatus ?? { phase: 'generating', status: 'running' };
    },
    probeExecutorImage: async () => ({ checks: [], image: 'x', ok: true }),
    startWorkflowAuthorJob: async () => {},
  } as unknown as never);

  app.register(workflowTemplateRoutes, { prefix: '/api/v1/workflow-templates' });
  return app;
}

describe('workflow-templates routes', () => {
  let app: FastifyInstance;
  let state: Parameters<typeof buildApp>[0];

  beforeAll(async () => {
    state = {
      runs: [],
      templates: [],
      versions: new Map(),
    };
    app = buildApp(state);
    await app.ready();
  });

  afterAll(() => app.close());

  it('rejects POST without a valid spec', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: {
        name: 'bad',
        spec: { schemaVersion: 99 },
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      },
      url: '/api/v1/workflow-templates',
    });
    expect(res.statusCode).toBe(400);
    const json = res.json();
    expect.soft(json, JSON.stringify(json)).toHaveProperty('error.code');
    expect(json.error?.code).toBe('INVALID_SPEC');
  });

  it('defaults workspaceProvider to git_repo when omitted on create', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: {
        name: 'default-provider',
        spec: VALID_SPEC,
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      },
      url: '/api/v1/workflow-templates',
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.data.workspaceProvider).toBe('git_repo');
  });

  it('creates a template + initial version + promotes to active', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: {
        name: 'engineering',
        spec: VALID_SPEC,
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      },
      url: '/api/v1/workflow-templates',
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.data.activeVersion).toBe(1);
    expect(body.data.status).toBe('ACTIVE');
    expect(body.data.versionCount).toBe(1);
    const audits = (state as unknown as { configAudits: Array<{ entityType: string }> })
      .configAudits;
    expect(audits.map((a) => a.entityType)).toContain('WorkflowTemplate');
    expect(audits[0]).toMatchObject({ action: 'CREATE', entityType: 'WorkflowTemplate' });
  });

  it('creates a draft when asked, kept out of launch until activated', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: {
        name: 'blank-draft',
        spec: VALID_SPEC,
        status: 'DRAFT',
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      },
      url: '/api/v1/workflow-templates',
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.status).toBe('DRAFT');
  });

  it.each(['review', 'automation', null])('creates and updates kind %s', async (kind) => {
    const created = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: {
        kind,
        name: 'kind-test',
        spec: VALID_SPEC,
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      },
      url: '/api/v1/workflow-templates',
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().data.id;
    expect(state.templates.find((t) => t.id === id)?.kind).toBe(kind);
    const updated = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'PATCH',
      payload: { kind: kind === 'automation' ? null : 'automation' },
      url: `/api/v1/workflow-templates/${id}`,
    });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(state.templates.find((t) => t.id === id)?.kind).toBe(
      kind === 'automation' ? null : 'automation'
    );
  });

  it('audits webhook regenerate and revoke without recording the token', async () => {
    const created = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: {
        name: 'webhook-audit',
        spec: VALID_SPEC,
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      },
      url: '/api/v1/workflow-templates',
    });
    const id = created.json().data.id as string;
    const audits = (state as unknown as { configAudits: Array<Record<string, unknown>> })
      .configAudits;
    audits.length = 0;

    const regen = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      url: `/api/v1/workflow-templates/${id}/webhook/regenerate`,
    });
    expect(regen.statusCode).toBe(200);
    const token = regen.json().data.webhookToken as string;
    expect(audits[0]).toMatchObject({
      action: 'UPDATE',
      afterJson: { webhookEnabled: true },
      beforeJson: { webhookEnabled: false },
      entityId: id,
      entityType: 'WorkflowTemplate',
    });

    const revoke = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'DELETE',
      url: `/api/v1/workflow-templates/${id}/webhook`,
    });
    expect(revoke.statusCode).toBe(204);
    expect(audits[1]).toMatchObject({
      afterJson: { webhookEnabled: false },
      beforeJson: { webhookEnabled: true },
    });
    expect(JSON.stringify(audits)).not.toContain(token);
  });

  it('keeps a saved template and its audit when reference advice fails', async () => {
    const lookup = vi
      .spyOn(specRefValidation, 'validateSpecRefs')
      .mockRejectedValueOnce(new Error('reference lookup unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'POST',
        payload: {
          name: 'reference-advice-failure',
          spec: VALID_SPEC,
          teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
        },
        url: '/api/v1/workflow-templates',
      });
      expect(res.statusCode).toBe(201);
      expect(lookup).toHaveBeenCalledOnce();
      const id = res.json().data.id;
      expect(state.templates.some((t) => t.id === id)).toBe(true);
      const audits = (state as unknown as { configAudits: Array<Record<string, unknown>> })
        .configAudits;
      expect(audits).toContainEqual(
        expect.objectContaining({
          action: 'CREATE',
          entityId: id,
          entityType: 'WorkflowTemplate',
        })
      );
    } finally {
      lookup.mockRestore();
      warn.mockRestore();
    }
  });

  it('saves an unparseable cond expression but surfaces it as a warning (non-blocking)', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: {
        name: 'warn-expr',
        spec: {
          entry: 'a',
          name: 'warn-expr',
          nodes: {
            a: { expr: 'x === 1', onFalse: 'd', onTrue: 'd', type: 'cond' },
            d: { status: 'SUCCESS', type: 'terminate' },
          },
          schemaVersion: SPEC_SCHEMA_VERSION,
        },
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      },
      url: '/api/v1/workflow-templates',
    });
    // Validation is advisory at save time: the template is created, but the
    // unparseable expression is reported in `warnings`.
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Array.isArray(body.warnings)).toBe(true);
    expect(body.warnings.join(' ')).toMatch(/unexpected character/i);
  });

  it('does not flag valid relational expressions over context paths', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: {
        name: 'good-expr',
        spec: {
          entry: 'a',
          name: 'good-expr',
          nodes: {
            a: { expr: 'context.retries >= 3', onFalse: 'd', onTrue: 'd', type: 'cond' },
            d: { status: 'SUCCESS', type: 'terminate' },
          },
          schemaVersion: SPEC_SCHEMA_VERSION,
        },
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      },
      url: '/api/v1/workflow-templates',
    });
    expect(res.statusCode).toBe(201);
    const warnings: string[] = res.json().warnings ?? [];
    expect(warnings.some((w) => /EXPR_SYNTAX|unexpected|requires a number/i.test(w))).toBe(false);
  });

  it('explains a template in plain language', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected a template from the create test');
    }
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      url: `/api/v1/workflow-templates/${tpl.id}/explain`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.explanation).toContain('does X then Y');
  });

  it('returns 404 explaining an unknown template', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      url: '/api/v1/workflow-templates/00000000-0000-4000-8000-0000000000ff/explain',
    });
    expect(res.statusCode).toBe(404);
  });

  it('generates a DRAFT template from a description', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: {
        prompt: 'Open a PR after the implementer runs',
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      },
      url: '/api/v1/workflow-templates/generate',
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.data.status).toBe('DRAFT');
    expect(body.data.activeVersion).toBe(1);
    expect(body.summary).toBe('generated summary');
    expect(body.spec.entry).toBe('start');
  });

  it('applies a name override to the generated draft', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: {
        name: 'My Custom Name',
        prompt: 'do something',
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      },
      url: '/api/v1/workflow-templates/generate',
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.name).toBe('My Custom Name');
  });

  it('refuses the reserved system template name as a generate override', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: {
        name: 'agent run',
        prompt: 'do something',
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      },
      url: '/api/v1/workflow-templates/generate',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('RESERVED_TEMPLATE_NAME');
  });

  it('renames a model-chosen reserved name instead of persisting it', async () => {
    (state as { generatedSpec?: unknown }).generatedSpec = {
      ...(VALID_SPEC as object),
      name: 'Agent Run',
    };
    try {
      const res = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'POST',
        payload: { prompt: 'do something', teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567' },
        url: '/api/v1/workflow-templates/generate',
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().data.name).toBe('Agent Run (generated)');
    } finally {
      (state as { generatedSpec?: unknown }).generatedSpec = undefined;
    }
  });

  it('returns 422 when generation fails', async () => {
    (state as { generateError?: boolean }).generateError = true;
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { prompt: 'x', teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567' },
      url: '/api/v1/workflow-templates/generate',
    });
    (state as { generateError?: boolean }).generateError = false;
    expect(res.statusCode).toBe(422);
    expect(res.json().error?.code).toBe('GENERATION_FAILED');
  });

  it('starts an async generation job and returns a jobId', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { prompt: 'build a flow', teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567' },
      url: '/api/v1/workflow-templates/generate/jobs',
    });
    expect(res.statusCode).toBe(202);
    expect(res.json().data.jobId).toMatch(/^wfauthorjob-/);
  });

  it('polls a running job', async () => {
    (state as { jobStatus?: unknown }).jobStatus = { phase: 'persisting', status: 'running' };
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'GET',
      url: '/api/v1/workflow-templates/generate/jobs/wfauthorjob-0123456789abcdef0123456789abcdef',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ phase: 'persisting', status: 'running' });
  });

  it('polls a finished job and returns the templateId', async () => {
    (state as { jobStatus?: unknown }).jobStatus = {
      result: { attempts: 1, name: 'Gen', summary: 's', templateId: 'tpl-async' },
      status: 'done',
    };
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'GET',
      url: '/api/v1/workflow-templates/generate/jobs/wfauthorjob-0123456789abcdef0123456789abcdef',
    });
    (state as { jobStatus?: unknown }).jobStatus = undefined;
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: 'done', templateId: 'tpl-async' });
  });

  it('returns 503 when generation hits an infrastructure error', async () => {
    (state as { generateInfraError?: boolean }).generateInfraError = true;
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { prompt: 'x', teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567' },
      url: '/api/v1/workflow-templates/generate',
    });
    (state as { generateInfraError?: boolean }).generateInfraError = false;
    expect(res.statusCode).toBe(503);
    expect(res.json().error?.code).toBe('GENERATION_UNAVAILABLE');
  });

  it('forbids a non-admin from generating a global template', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { prompt: 'x' },
      url: '/api/v1/workflow-templates/generate',
    });
    expect(res.statusCode).toBe(403);
  });

  it('hides global templates from non-admin write routes (404) but admins can edit them', async () => {
    const globalId = '00000000-0000-4000-8000-0000000000aa';
    state.templates.push({
      activeVersion: 1,
      createdAt: new Date(),
      description: 'platform default',
      experimentSplit: null,
      experimentVersion: null,
      id: globalId,
      isDefault: false,
      name: 'global-tpl',
      status: 'ACTIVE',
      team: null,
      teamId: null,
      updatedAt: new Date(),
      versions: [{ createdAt: new Date(), createdBy: null, id: 'v-global-1', version: 1 }],
      workspaceProvider: null,
    });
    try {
      // Readable by a LEAD…
      const read = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'GET',
        url: `/api/v1/workflow-templates/${globalId}`,
      });
      expect(read.statusCode).toBe(200);

      // …but not editable, versionable, promotable or re-keyable.
      const lead = await Promise.all([
        app.inject({
          headers: { authorization: 'Bearer x' },
          method: 'PATCH',
          payload: { description: 'hijacked' },
          url: `/api/v1/workflow-templates/${globalId}`,
        }),
        app.inject({
          headers: { authorization: 'Bearer x' },
          method: 'POST',
          payload: { spec: VALID_SPEC },
          url: `/api/v1/workflow-templates/${globalId}/versions`,
        }),
        app.inject({
          headers: { authorization: 'Bearer x' },
          method: 'POST',
          payload: { version: 1 },
          url: `/api/v1/workflow-templates/${globalId}/promote`,
        }),
        app.inject({
          headers: { authorization: 'Bearer x' },
          method: 'POST',
          url: `/api/v1/workflow-templates/${globalId}/webhook/regenerate`,
        }),
        app.inject({
          headers: { authorization: 'Bearer x' },
          method: 'DELETE',
          url: `/api/v1/workflow-templates/${globalId}/webhook`,
        }),
      ]);
      for (const res of lead) {
        expect(res.statusCode).toBe(404);
      }
      expect(state.templates.find((t) => t.id === globalId)?.description).toBe('platform default');

      // A platform admin still can.
      state.userRole = 'ADMIN';
      const admin = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'PATCH',
        payload: { description: 'admin edit' },
        url: `/api/v1/workflow-templates/${globalId}`,
      });
      expect(admin.statusCode).toBe(200);
    } finally {
      state.userRole = undefined;
      state.templates.splice(
        state.templates.findIndex((t) => t.id === globalId),
        1
      );
    }
  });

  it('lists templates with last run summary', async () => {
    const tpl = state.templates[0];
    if (tpl) {
      state.runs.push({
        endedAt: null,
        id: 'run-1',
        startedAt: new Date(),
        status: 'RUNNING',
        templateId: tpl.id,
        workRequestId: 'wr-1',
      });
    }
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'GET',
      url: '/api/v1/workflow-templates',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toHaveLength(state.templates.length);
    const first = body.data[0];
    expect(first.lastRun?.status).toBe('RUNNING');
    expect(first.lastRun?.workRequestId).toBe('wr-1');
  });

  it('filters the list by q over name and description, ANDed with team membership', async () => {
    const prisma = app.prisma as unknown as {
      workflowTemplate: { findMany: (args: { where?: Mutable }) => Promise<unknown> };
    };
    const original = prisma.workflowTemplate.findMany;
    const wheres: Mutable[] = [];
    prisma.workflowTemplate.findMany = async (args) => {
      wheres.push(args.where ?? {});
      return original(args);
    };
    try {
      const res = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'GET',
        url: '/api/v1/workflow-templates?q=%20Deploy%20',
      });
      expect(res.statusCode, res.body).toBe(200);
      const and = wheres[0]?.AND as Mutable[];
      expect(and).toHaveLength(3);
      // Term 0 is the caller's membership scope (global or a team they belong to).
      expect(JSON.stringify(and[0])).toContain('"teamId":null');
      expect(JSON.stringify(and[0])).toContain('user-1');
      expect(and[2]).toEqual({
        OR: [
          { name: { contains: 'Deploy', mode: 'insensitive' } },
          { description: { contains: 'Deploy', mode: 'insensitive' } },
        ],
      });
      const none = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'GET',
        url: '/api/v1/workflow-templates',
      });
      expect(none.statusCode).toBe(200);
      expect(wheres[1]?.AND as Mutable[]).toHaveLength(2);
      const long = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'GET',
        url: `/api/v1/workflow-templates?q=${'a'.repeat(201)}`,
      });
      expect(long.statusCode).toBe(400);
    } finally {
      prisma.workflowTemplate.findMany = original;
    }
  });

  it('reports the newest run the caller may see as lastRun, not another team’s', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const before = state.runs.length;
    state.runs.push(
      {
        endedAt: null,
        id: 'run-mine',
        startedAt: new Date('2030-01-01T00:00:00Z'),
        status: 'SUCCESS',
        templateId: tpl.id,
        visibleTo: ['user-1'],
      },
      {
        endedAt: null,
        id: 'run-other-team',
        startedAt: new Date('2030-01-02T00:00:00Z'),
        status: 'FAILED',
        templateId: tpl.id,
        visibleTo: ['user-other'],
      }
    );
    state.runVisibilityTerms = [];
    try {
      const res = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'GET',
        url: '/api/v1/workflow-templates',
      });
      expect(res.statusCode).toBe(200);
      const card = res.json().data.find((t: { id: string }) => t.id === tpl.id);
      expect(card.lastRun).toMatchObject({ id: 'run-mine', status: 'SUCCESS' });
      // Both queries carry the real predicate, not a stand-in.
      expect(state.runVisibilityTerms.length).toBeGreaterThanOrEqual(2);
      for (const term of state.runVisibilityTerms) {
        expect(term).toEqual(
          buildWorkflowRunVisibilityFilter({ role: 'LEAD', sub: 'user-1' }, undefined)
        );
      }

      state.userRole = 'ADMIN';
      const admin = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'GET',
        url: '/api/v1/workflow-templates',
      });
      const adminCard = admin.json().data.find((t: { id: string }) => t.id === tpl.id);
      expect(adminCard.lastRun).toMatchObject({ id: 'run-other-team' });
    } finally {
      state.userRole = undefined;
      state.runVisibilityTerms = undefined;
      state.runs.splice(before);
    }
  });

  it('marks a last run that succeeded at a rejected approval as a declined write', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const before = state.runs.length;
    state.runs.push({
      contextSnapshot: { result: { approved: false, written: false } },
      endedAt: null,
      id: 'run-declined',
      startedAt: new Date('2031-01-01T00:00:00Z'),
      status: 'SUCCESS',
      templateId: tpl.id,
    });
    try {
      const declined = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'GET',
        url: '/api/v1/workflow-templates',
      });
      const card = declined.json().data.find((t: { id: string }) => t.id === tpl.id);
      expect(card.lastRun).toMatchObject({ declinedWrite: true, id: 'run-declined' });

      // A written result is a plain success.
      const pushed = state.runs.find((r) => r.id === 'run-declined');
      if (pushed) {
        pushed.contextSnapshot = { result: { approved: true, written: true } };
      }
      const written = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'GET',
        url: '/api/v1/workflow-templates',
      });
      const writtenCard = written.json().data.find((t: { id: string }) => t.id === tpl.id);
      expect(writtenCard.lastRun).toMatchObject({ declinedWrite: false, id: 'run-declined' });
    } finally {
      state.runs.splice(before);
    }
  });

  it('creates a new version with monotonically increasing number', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { spec: VALID_SPEC },
      url: `/api/v1/workflow-templates/${tpl.id}/versions`,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.version).toBe(2);
  });

  it('rejects new version with invalid spec', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { spec: { schemaVersion: 3 } },
      url: `/api/v1/workflow-templates/${tpl.id}/versions`,
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a new version whose group or title breaks the authoring limits, though reading would tolerate it', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const first = Object.keys((VALID_SPEC as { nodes: Record<string, object> }).nodes)[0] as string;
    const spec = JSON.parse(JSON.stringify(VALID_SPEC));
    spec.nodes[first].title = 't'.repeat(200);
    spec.nodes[first].group = '';
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { spec },
      url: `/api/v1/workflow-templates/${tpl.id}/versions`,
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toContain('.title');
    expect(JSON.stringify(res.json())).toContain('.group');
  });

  it('promotes a version to active', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { version: 2 },
      url: `/api/v1/workflow-templates/${tpl.id}/promote`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.activeVersion).toBe(2);
  });

  it('returns 404 for unknown template', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'GET',
      url: '/api/v1/workflow-templates/00000000-0000-0000-0000-000000000000',
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns a structural diff between two versions', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    // Create a third version that adds a node to make the diff non-trivial.
    await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: {
        spec: {
          description: '',
          entry: 'start',
          name: 'minimal',
          nodes: {
            done: { status: 'SUCCESS', type: 'terminate' },
            start: { next: 'done', step: 'runLint', type: 'step' },
          },
          schemaVersion: SPEC_SCHEMA_VERSION,
        },
      },
      url: `/api/v1/workflow-templates/${tpl.id}/versions`,
    });
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'GET',
      url: `/api/v1/workflow-templates/${tpl.id}/diff?a=1&b=3`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.a.version).toBe(1);
    expect(body.data.b.version).toBe(3);
    expect(body.data.diff.addedNodes).toContain('done');
    expect(body.data.diff.changedNodes).toContain('start');
  });

  it('answers 409 NAME_CONFLICT when a rename lands on a name the team already uses', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    state.templates.push({
      ...tpl,
      id: 'other-tpl',
      name: 'Taken',
      versions: [],
    });
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'PATCH',
      payload: { name: 'Taken' },
      url: `/api/v1/workflow-templates/${tpl.id}`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: 'NAME_CONFLICT',
      message: 'A template with this name already exists',
    });
    expect(tpl.name).not.toBe('Taken');
  });

  it('rejects experimentSplit > 0 without an experimentVersion', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'PATCH',
      payload: { experimentSplit: 50 },
      url: `/api/v1/workflow-templates/${tpl.id}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error?.code).toBe('EXPERIMENT_VERSION_REQUIRED');
  });

  it('rejects an input schema whose keywords have the wrong type', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'PATCH',
      payload: {
        inputSchema: {
          properties: { kinds: { items: { enum: 'a,b', type: 'string' }, type: 'array' } },
          type: 'object',
        },
      },
      url: `/api/v1/workflow-templates/${tpl.id}`,
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects experimentVersion pointing at a missing version', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'PATCH',
      payload: { experimentVersion: 99 },
      url: `/api/v1/workflow-templates/${tpl.id}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error?.code).toBe('EXPERIMENT_VERSION_NOT_FOUND');
  });

  it('refuses an unreviewed AI-generated version as the experiment arm', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const key = `${tpl.id}:2`;
    const stored = state.versions.get(key);
    if (!stored) {
      throw new Error('expected version 2');
    }
    state.versions.set(key, {
      ...stored,
      generatedBy: 'workflow_author',
      reviewedAt: null,
    } as never);
    try {
      const res = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'PATCH',
        payload: { experimentSplit: 25, experimentVersion: 2 },
        url: `/api/v1/workflow-templates/${tpl.id}`,
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error?.code).toBe('REVIEW_REQUIRED');
    } finally {
      state.versions.set(key, stored);
    }
  });

  describe('versions with lint errors', () => {
    // A spec the schema accepts (so it can be saved) whose entry node does not exist.
    const BROKEN_SPEC = { ...(VALID_SPEC as object), entry: 'no-such-node' };

    async function withBrokenVersion(
      version: number,
      run: (tplId: string) => Promise<void>
    ): Promise<void> {
      const tpl = state.templates[0];
      if (!tpl) {
        throw new Error('expected template');
      }
      const key = `${tpl.id}:${version}`;
      const stored = state.versions.get(key);
      if (!stored) {
        throw new Error('expected version');
      }
      const saved = { ...tpl };
      state.versions.set(key, { ...stored, spec: BROKEN_SPEC });
      try {
        await run(tpl.id);
      } finally {
        state.versions.set(key, stored);
        Object.assign(tpl, saved);
      }
    }

    it('refuses to promote a version with errors', async () => {
      await withBrokenVersion(2, async (id) => {
        const res = await app.inject({
          headers: { authorization: 'Bearer x' },
          method: 'POST',
          payload: { version: 2 },
          url: `/api/v1/workflow-templates/${id}/promote`,
        });
        expect(res.statusCode).toBe(409);
        expect(res.json().error?.code).toBe('SPEC_HAS_ERRORS');
        expect(res.json().error?.details.errorCount).toBeGreaterThan(0);
      });
    });

    it('refuses an experiment arm with errors but allows a zero split', async () => {
      await withBrokenVersion(2, async (id) => {
        const res = await app.inject({
          headers: { authorization: 'Bearer x' },
          method: 'PATCH',
          payload: { experimentSplit: 25, experimentVersion: 2 },
          url: `/api/v1/workflow-templates/${id}`,
        });
        expect(res.statusCode).toBe(409);
        expect(res.json().error?.code).toBe('SPEC_HAS_ERRORS');
        const off = await app.inject({
          headers: { authorization: 'Bearer x' },
          method: 'PATCH',
          payload: { experimentSplit: 0, experimentVersion: 2 },
          url: `/api/v1/workflow-templates/${id}`,
        });
        expect(off.statusCode).toBe(200);
      });
    });

    it('refuses to activate a template whose active version has errors', async () => {
      const tpl = state.templates[0];
      if (!tpl || tpl.activeVersion == null) {
        throw new Error('expected template with an active version');
      }
      const active = tpl.activeVersion;
      await withBrokenVersion(active, async (id) => {
        const t = state.templates[0];
        if (t) {
          t.status = 'ARCHIVED';
        }
        const res = await app.inject({
          headers: { authorization: 'Bearer x' },
          method: 'PATCH',
          payload: { status: 'ACTIVE' },
          url: `/api/v1/workflow-templates/${id}`,
        });
        expect(res.statusCode).toBe(409);
        expect(res.json().error?.code).toBe('SPEC_HAS_ERRORS');
      });
    });
  });

  it('activates a draft by promoting the version that is already active', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const saved = { ...tpl };
    tpl.status = 'DRAFT';
    try {
      const res = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'POST',
        payload: { version: tpl.activeVersion },
        url: `/api/v1/workflow-templates/${tpl.id}/promote`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.status).toBe('ACTIVE');
    } finally {
      Object.assign(tpl, saved);
    }
  });

  it('restores an archived template to active', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const saved = { ...tpl };
    tpl.status = 'ARCHIVED';
    try {
      const res = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'PATCH',
        payload: { status: 'ACTIVE' },
        url: `/api/v1/workflow-templates/${tpl.id}`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.status).toBe('ACTIVE');
    } finally {
      Object.assign(tpl, saved);
    }
  });

  it('refuses to restore an archived template whose active version is an unreviewed AI draft', async () => {
    const tpl = state.templates[0];
    if (!tpl || tpl.activeVersion == null) {
      throw new Error('expected template with an active version');
    }
    const key = `${tpl.id}:${tpl.activeVersion}`;
    const stored = state.versions.get(key);
    if (!stored) {
      throw new Error('expected active version');
    }
    const saved = { ...tpl };
    tpl.status = 'ARCHIVED';
    state.versions.set(key, {
      ...stored,
      generatedBy: 'workflow_author',
      reviewedAt: null,
    } as never);
    try {
      const res = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'PATCH',
        payload: { status: 'ACTIVE' },
        url: `/api/v1/workflow-templates/${tpl.id}`,
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error?.code).toBe('REVIEW_REQUIRED');
      // Restoring to draft is not refused: it serves no runs.
      const draft = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'PATCH',
        payload: { status: 'DRAFT' },
        url: `/api/v1/workflow-templates/${tpl.id}`,
      });
      expect(draft.statusCode).toBe(200);
    } finally {
      state.versions.set(key, stored);
      Object.assign(tpl, saved);
    }
  });

  it('refuses to activate a template that has no active version', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const saved = { ...tpl };
    tpl.status = 'ARCHIVED';
    tpl.activeVersion = null;
    try {
      const res = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'PATCH',
        payload: { status: 'ACTIVE' },
        url: `/api/v1/workflow-templates/${tpl.id}`,
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error?.code).toBe('NO_ACTIVE_VERSION');
    } finally {
      Object.assign(tpl, saved);
    }
  });

  it('forbids reviewing a generated version you generated yourself', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const key = `${tpl.id}:2`;
    const stored = state.versions.get(key);
    if (!stored) {
      throw new Error('expected version 2');
    }
    // The harness user is `user-1`, the same id the version records as its creator.
    state.versions.set(key, {
      ...stored,
      createdBy: 'user-1',
      generatedBy: 'workflow_author',
    } as never);
    try {
      const res = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'POST',
        url: `/api/v1/workflow-templates/${tpl.id}/versions/2/review`,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error?.code).toBe('SELF_REVIEW_FORBIDDEN');
    } finally {
      state.versions.set(key, stored);
    }
  });

  it('requires LEAD or ADMIN membership on the owning team to write a template', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const prisma = app.prisma as unknown as {
      workflowTemplate: { findFirst: (args: { where?: Mutable }) => Promise<unknown> };
    };
    const original = prisma.workflowTemplate.findFirst;
    const wheres: Mutable[] = [];
    prisma.workflowTemplate.findFirst = async (args) => {
      wheres.push(args.where ?? {});
      return original(args);
    };
    try {
      await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'PATCH',
        payload: { description: 'renamed' },
        url: `/api/v1/workflow-templates/${tpl.id}`,
      });
    } finally {
      prisma.workflowTemplate.findFirst = original;
    }
    // The plugin's system-template guard looks the row up first (by id alone);
    // the route's own write-scoped lookup is the one that carries the team filter.
    // The teams are the ones the caller holds `team.templates.write` on (the loader's read).
    expect(wheres.find((w) => w.team !== undefined)).toMatchObject({
      team: { id: { in: ['a1b2c3d4-1234-4567-89ab-cdef01234567'] }, isActive: true },
      teamId: { not: null },
    });
  });

  it('accepts a valid experiment config and round-trips it on detail', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected template');
    }
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'PATCH',
      payload: { experimentSplit: 25, experimentVersion: 2 },
      url: `/api/v1/workflow-templates/${tpl.id}`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.experimentVersion).toBe(2);
    expect(body.data.experimentSplit).toBe(25);
  });
});

// ── Phase 6: shell-step authoring RBAC + image allowlist ──

describe('workflow-templates: the team role alone decides authoring', () => {
  const TEAM = 'a1b2c3d4-1234-4567-89ab-cdef01234567';
  let app: FastifyInstance;
  let state: Parameters<typeof buildApp>[0];

  beforeEach(async () => {
    state = { runs: [], templates: [], userRole: 'ENGINEER', versions: new Map() };
    app = buildApp(state);
    await app.ready();
  });
  afterEach(() => app.close());

  const send = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Mutable) =>
    app.inject({
      headers: { authorization: 'Bearer x' },
      method,
      url: `/api/v1/workflow-templates${url}`,
      ...(payload ? { payload } : {}),
    });

  it('lets a platform ENGINEER who leads the team create a template', async () => {
    const res = await send('POST', '', { name: 'by-engineer', spec: VALID_SPEC, teamId: TEAM });
    expect(res.statusCode).toBe(201);
  });

  it('refuses a platform ENGINEER who leads no team a team template', async () => {
    state.noLeadMembership = true;
    const res = await send('POST', '', { name: 'by-engineer', spec: VALID_SPEC, teamId: TEAM });
    expect(res.statusCode).toBe(403);
    expect(state.templates).toHaveLength(0);
  });

  it('lets a platform ENGINEER who leads the team edit one of its templates', async () => {
    await send('POST', '', { name: 'to-edit', spec: VALID_SPEC, teamId: TEAM });
    const [tpl] = state.templates;
    const res = await send('PATCH', `/${tpl?.id}`, { description: 'renamed' });
    expect(res.statusCode).toBe(200);
  });

  it('starts an async generation job for a platform ENGINEER who leads the team', async () => {
    const res = await send('POST', '/generate/jobs', { prompt: 'build a flow', teamId: TEAM });
    expect(res.statusCode).toBe(202);
  });

  it('refuses a generation job to a platform ENGINEER who leads no team', async () => {
    state.noLeadMembership = true;
    const res = await send('POST', '/generate/jobs', { prompt: 'build a flow', teamId: TEAM });
    expect(res.statusCode).toBe(403);
  });

  it('lets a platform ENGINEER who leads a team poll a generation job', async () => {
    (state as { jobStatus?: unknown }).jobStatus = { phase: 'persisting', status: 'running' };
    const res = await send('GET', '/generate/jobs/wfauthorjob-0123456789abcdef0123456789abcdef');
    expect(res.statusCode).toBe(200);
  });

  it('refuses the poll to a platform ENGINEER who leads no team', async () => {
    state.noLeadMembership = true;
    (state as { jobStatus?: unknown }).jobStatus = { phase: 'persisting', status: 'running' };
    const res = await send('GET', '/generate/jobs/wfauthorjob-0123456789abcdef0123456789abcdef');
    expect(res.statusCode).toBe(403);
  });

  it('asks for team.templates.generate on any of the caller’s teams when it checks the poll', async () => {
    state.leadLookups = [];
    (state as { jobStatus?: unknown }).jobStatus = { phase: 'persisting', status: 'running' };
    const res = await send('GET', '/generate/jobs/wfauthorjob-0123456789abcdef0123456789abcdef');
    expect(res.statusCode).toBe(200);
    // The person-level question reads every membership the caller has.
    expect(state.leadLookups).toContainEqual({ userId: 'user-1' });
  });

  it('refuses an id that is not a generation job id, before reading any workflow', async () => {
    const res = await send('GET', '/generate/jobs/eng-acme-payments-JIRA-1234');
    expect(res.statusCode).toBe(400);
  });

  it('lets a platform ADMIN poll without leading any team', async () => {
    state.userRole = 'ADMIN';
    state.noLeadMembership = true;
    (state as { jobStatus?: unknown }).jobStatus = { phase: 'persisting', status: 'running' };
    const res = await send('GET', '/generate/jobs/wfauthorjob-0123456789abcdef0123456789abcdef');
    expect(res.statusCode).toBe(200);
  });
});

describe('workflow-templates shell-step RBAC', () => {
  const SHELL_SPEC = {
    description: '',
    entry: 'sh',
    name: 'sh-spec',
    nodes: {
      done: { status: 'SUCCESS', type: 'terminate' },
      sh: {
        command: 'echo hi',
        image: 'alpine:latest',
        next: 'done',
        type: 'shell',
      },
    },
    schemaVersion: SPEC_SCHEMA_VERSION,
  };
  const TEAM_ID = 'a1b2c3d4-1234-4567-89ab-cdef01234567';

  it('rejects shell-node POST when the author is not a team ADMIN', async () => {
    const state = { runs: [], teamRole: 'LEAD', templates: [], versions: new Map() };
    const app = buildApp(state);
    await app.ready();
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { name: 'sh-tpl', spec: SHELL_SPEC, teamId: TEAM_ID },
      url: '/api/v1/workflow-templates',
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error?.code).toBe('SHELL_AUTHOR_FORBIDDEN');
    await app.close();
  });

  it('gates a plain step node naming runContainerStep like a containerStep node', async () => {
    const STEP_SPEC = {
      ...SHELL_SPEC,
      nodes: {
        done: { status: 'SUCCESS', type: 'terminate' },
        sh: {
          config: { command: 'echo hi', image: 'alpine:latest' },
          next: 'done',
          step: 'runContainerStep',
          type: 'step',
        },
      },
    };
    const state = { runs: [], teamRole: 'LEAD', templates: [], versions: new Map() };
    const app = buildApp(state);
    await app.ready();
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { name: 'sh-step-tpl', spec: STEP_SPEC, teamId: TEAM_ID },
      url: '/api/v1/workflow-templates',
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error?.code).toBe('SHELL_AUTHOR_FORBIDDEN');
    await app.close();
  });

  it('rejects shell-node POST on a global template for non-platform-admin users', async () => {
    const state = {
      runs: [],
      teamRole: 'ADMIN',
      templates: [],
      userRole: 'LEAD',
      versions: new Map(),
    };
    const app = buildApp(state);
    await app.ready();
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { name: 'sh-global', spec: SHELL_SPEC, teamId: null },
      url: '/api/v1/workflow-templates',
    });
    // Global creation also requires platform ADMIN — this short-circuits
    // before our shell check fires, returning the existing FORBIDDEN error.
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('accepts shell-node POST from a team ADMIN with an allowlisted image and writes audit rows', async () => {
    const state: Parameters<typeof buildApp>[0] & { shellAudits?: unknown[] } = {
      runs: [],
      teamRole: 'ADMIN',
      templates: [],
      userRole: 'LEAD',
      versions: new Map(),
    };
    const app = buildApp(state);
    await app.ready();
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { name: 'sh-tpl', spec: SHELL_SPEC, teamId: TEAM_ID },
      url: '/api/v1/workflow-templates',
    });
    expect(res.statusCode).toBe(201);
    expect((state.shellAudits as Array<{ nodeId: string; command: string }>).length).toBe(1);
    expect((state.shellAudits as Array<{ nodeId: string }>)[0]?.nodeId).toBe('sh');
    await app.close();
  });

  it('rejects shell-node POST whose image is not allowlisted for the team', async () => {
    const state = {
      runs: [],
      teamAllowlist: [], // only built-ins
      teamRole: 'ADMIN',
      templates: [],
      userRole: 'LEAD',
      versions: new Map(),
    };
    const app = buildApp(state);
    await app.ready();
    const exoticSpec = {
      ...SHELL_SPEC,
      nodes: {
        ...SHELL_SPEC.nodes,
        sh: { ...SHELL_SPEC.nodes.sh, image: 'rust:1.78-alpine' },
      },
    };
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { name: 'sh-tpl-bad', spec: exoticSpec, teamId: TEAM_ID },
      url: '/api/v1/workflow-templates',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error?.code).toBe('SHELL_IMAGE_NOT_ALLOWED');
    await app.close();
  });

  it('accepts a shell-node image that is on the team-extended allowlist', async () => {
    const state = {
      runs: [],
      teamAllowlist: ['rust:1.78-alpine'],
      teamRole: 'ADMIN',
      templates: [],
      userRole: 'LEAD',
      versions: new Map(),
    };
    const app = buildApp(state);
    await app.ready();
    const exoticSpec = {
      ...SHELL_SPEC,
      nodes: {
        ...SHELL_SPEC.nodes,
        sh: { ...SHELL_SPEC.nodes.sh, image: 'rust:1.78-alpine' },
      },
    };
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { name: 'sh-tpl-ext', spec: exoticSpec, teamId: TEAM_ID },
      url: '/api/v1/workflow-templates',
    });
    expect(res.statusCode).toBe(201);
    await app.close();
  });
});

// ── Authored gate/eval commands, and serving code that has no audit row ──

describe('workflow-templates authored commands and serving unaudited code', () => {
  const TEAM_ID = 'a1b2c3d4-1234-4567-89ab-cdef01234567';
  const TPL_ID = '00000000-0000-4000-8000-0000000000aa';
  const withNodes = (entry: string, nodes: Record<string, unknown>) => ({
    description: '',
    entry,
    name: 'authored',
    nodes: { ...nodes, done: { status: 'SUCCESS', type: 'terminate' } },
    schemaVersion: SPEC_SCHEMA_VERSION,
  });
  const LINT_CMD_SPEC = withNodes('lint', {
    lint: { config: { command: 'npm run lint' }, next: 'done', step: 'runLint', type: 'step' },
  });
  const LINT_DEFAULT_SPEC = withNodes('lint', {
    lint: { next: 'done', step: 'runLint', type: 'step' },
  });
  const QUALITY_GATES_SPEC = withNodes('gates', {
    gates: {
      config: {
        gates: [
          { command: 'npm test', gate: 'test' },
          { command: 'npm run build', gate: 'build' },
        ],
      },
      next: 'done',
      step: 'runQualityGates',
      type: 'step',
    },
  });
  const EVAL_SPEC = withNodes('ev', {
    ev: {
      next: 'done',
      scorers: [{ command: 'npm run check', gate: 'lint', kind: 'gate' }],
      target: { from: 'input.diff' },
      type: 'eval',
    },
  });
  const SHELL_SPEC = withNodes('sh', {
    sh: { command: 'echo hi', image: 'alpine:latest', next: 'done', type: 'shell' },
  });

  type State = Parameters<typeof buildApp>[0] & {
    shellAudits?: Array<{
      authorUserId: string;
      command: string;
      image: string;
      network: string;
      nodeId: string;
      templateVersionId: string;
    }>;
  };

  /** A team template on v1 (no code) with `spec` stored, unaudited, as v2. */
  function seeded(teamRole: string, spec: unknown, overrides: Partial<FakeTemplate> = {}): State {
    const now = new Date();
    return {
      runs: [],
      teamRole,
      templates: [
        {
          activeVersion: 1,
          createdAt: now,
          description: '',
          experimentSplit: null,
          experimentVersion: null,
          id: TPL_ID,
          isDefault: false,
          name: 'authored-tpl',
          status: 'ACTIVE',
          team: null,
          teamId: TEAM_ID,
          updatedAt: now,
          versions: [
            { createdAt: now, createdBy: 'someone', id: `v-${TPL_ID}-1`, version: 1 },
            { createdAt: now, createdBy: null, id: `v-${TPL_ID}-2`, version: 2 },
          ],
          workspaceProvider: 'git_repo',
          ...overrides,
        },
      ],
      userRole: 'LEAD',
      versions: new Map([
        [`${TPL_ID}:1`, { createdAt: now, createdBy: 'someone', spec: LINT_DEFAULT_SPEC }],
        [`${TPL_ID}:2`, { createdAt: now, createdBy: null, spec }],
      ]),
    };
  }

  async function send(
    state: State,
    method: 'POST' | 'PATCH',
    url: string,
    payload?: Record<string, unknown>
  ) {
    const app = buildApp(state);
    await app.ready();
    try {
      return await app.inject({
        headers: { authorization: 'Bearer x' },
        method,
        url: `/api/v1/workflow-templates${url}`,
        ...(payload ? { payload } : {}),
      });
    } finally {
      await app.close();
    }
  }

  describe('saving', () => {
    it.each([
      ['a gate step command', LINT_CMD_SPEC],
      ['a runQualityGates gate command', QUALITY_GATES_SPEC],
      ['an eval gate scorer command', EVAL_SPEC],
    ])('refuses %s from a team LEAD', async (_label, spec) => {
      const state: State = { runs: [], teamRole: 'LEAD', templates: [], versions: new Map() };
      const res = await send(state, 'POST', '', { name: 'cmd-tpl', spec, teamId: TEAM_ID });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toEqual({
        code: 'SHELL_AUTHOR_FORBIDDEN',
        message: 'Authoring shell steps or gate commands requires team-admin role',
      });
      expect(state.shellAudits).toEqual([]);
    });

    it('lets a team LEAD save a gate step that runs the repository command', async () => {
      const state: State = { runs: [], teamRole: 'LEAD', templates: [], versions: new Map() };
      const res = await send(state, 'POST', '', {
        name: 'default-gate',
        spec: LINT_DEFAULT_SPEC,
        teamId: TEAM_ID,
      });
      expect(res.statusCode).toBe(201);
      expect(state.shellAudits).toEqual([]);
    });

    it('audits one row per authored command for a team ADMIN, with no image allowlist', async () => {
      // No team allowlist: an authored command names no image, so the allowlist never applies.
      const state: State = { runs: [], teamRole: 'ADMIN', templates: [], versions: new Map() };
      const res = await send(state, 'POST', '', {
        name: 'gates-tpl',
        spec: QUALITY_GATES_SPEC,
        teamId: TEAM_ID,
      });
      expect(res.statusCode).toBe(201);
      expect(state.shellAudits).toEqual([
        expect.objectContaining({
          authorUserId: 'user-1',
          command: 'npm test',
          image: '(agent workspace)',
          network: 'egress',
          nodeId: 'gates',
        }),
        expect.objectContaining({ command: 'npm run build', nodeId: 'gates' }),
      ]);
    });

    it('refuses a new version with an authored command from a team LEAD', async () => {
      const state = seeded('LEAD', LINT_DEFAULT_SPEC);
      const res = await send(state, 'POST', `/${TPL_ID}/versions`, { spec: LINT_CMD_SPEC });
      expect(res.statusCode).toBe(403);
      expect(res.json().error?.code).toBe('SHELL_AUTHOR_FORBIDDEN');
      expect(state.versions.has(`${TPL_ID}:3`)).toBe(false);
    });

    it('reports the refusal from the read-only validate route too', async () => {
      const state: State = { runs: [], teamRole: 'LEAD', templates: [], versions: new Map() };
      const res = await send(state, 'POST', '/validate', { spec: EVAL_SPEC, teamId: TEAM_ID });
      expect(res.statusCode).toBe(200);
      expect(JSON.stringify(res.json())).toContain('SHELL_AUTHOR_FORBIDDEN');
    });
  });

  describe('promote', () => {
    it.each([
      ['an authored command', LINT_CMD_SPEC],
      ['container code', SHELL_SPEC],
    ])('refuses a team LEAD promoting an unaudited version with %s', async (_label, spec) => {
      const state = seeded('LEAD', spec);
      const res = await send(state, 'POST', `/${TPL_ID}/promote`, { version: 2 });
      expect(res.statusCode).toBe(403);
      expect(res.json().error?.code).toBe('SHELL_AUTHOR_FORBIDDEN');
      expect(state.templates[0]?.activeVersion).toBe(1);
      expect(state.shellAudits).toEqual([]);
    });

    it('lets a team ADMIN promote it, recording the audit rows with them as author', async () => {
      const state = seeded('ADMIN', LINT_CMD_SPEC);
      const res = await send(state, 'POST', `/${TPL_ID}/promote`, { version: 2 });
      expect(res.statusCode).toBe(200);
      expect(state.templates[0]?.activeVersion).toBe(2);
      expect(state.shellAudits).toEqual([
        expect.objectContaining({
          authorUserId: 'user-1',
          command: 'npm run lint',
          nodeId: 'lint',
          templateVersionId: `v-${TPL_ID}-2`,
        }),
      ]);
    });

    it('lets a team LEAD promote a version whose code was audited at save', async () => {
      const state = seeded('LEAD', LINT_CMD_SPEC);
      const app = buildApp(state);
      await app.ready();
      try {
        state.shellAudits?.push({
          authorUserId: 'team-admin',
          command: 'npm run lint',
          image: '(agent workspace)',
          network: 'egress',
          nodeId: 'lint',
          templateVersionId: `v-${TPL_ID}-2`,
        });
        const res = await app.inject({
          headers: { authorization: 'Bearer x' },
          method: 'POST',
          payload: { version: 2 },
          url: `/api/v1/workflow-templates/${TPL_ID}/promote`,
        });
        expect(res.statusCode).toBe(200);
        expect(state.shellAudits).toHaveLength(1);
      } finally {
        await app.close();
      }
    });

    it.each([
      ['one of its gates', 'npm test'],
      ['a different command on the same node', 'npm run something-else'],
    ])('treats a node as unaudited when a row covers only %s', async (_label, audited) => {
      const state = seeded('LEAD', QUALITY_GATES_SPEC);
      const app = buildApp(state);
      await app.ready();
      try {
        state.shellAudits?.push({
          authorUserId: 'team-admin',
          command: audited,
          image: '(agent workspace)',
          network: 'egress',
          nodeId: 'gates',
          templateVersionId: `v-${TPL_ID}-2`,
        });
        const res = await app.inject({
          headers: { authorization: 'Bearer x' },
          method: 'POST',
          payload: { version: 2 },
          url: `/api/v1/workflow-templates/${TPL_ID}/promote`,
        });
        expect(res.statusCode).toBe(403);
        expect(res.json().error?.code).toBe('SHELL_AUTHOR_FORBIDDEN');
      } finally {
        await app.close();
      }
    });

    it('records only the commands no row covers when a team ADMIN promotes', async () => {
      const state = seeded('ADMIN', QUALITY_GATES_SPEC);
      const app = buildApp(state);
      await app.ready();
      try {
        state.shellAudits?.push({
          authorUserId: 'team-admin',
          command: 'npm test',
          image: '(agent workspace)',
          network: 'egress',
          nodeId: 'gates',
          templateVersionId: `v-${TPL_ID}-2`,
        });
        const res = await app.inject({
          headers: { authorization: 'Bearer x' },
          method: 'POST',
          payload: { version: 2 },
          url: `/api/v1/workflow-templates/${TPL_ID}/promote`,
        });
        expect(res.statusCode).toBe(200);
        expect(state.shellAudits?.map((a) => a.command)).toEqual(['npm test', 'npm run build']);
      } finally {
        await app.close();
      }
    });

    it('leaves a version with no authored code promotable by a team LEAD', async () => {
      const state = seeded('LEAD', LINT_DEFAULT_SPEC);
      const res = await send(state, 'POST', `/${TPL_ID}/promote`, { version: 2 });
      expect(res.statusCode).toBe(200);
      expect(state.shellAudits).toEqual([]);
    });
  });

  describe('review', () => {
    it('refuses a team LEAD approving an unaudited version with container code', async () => {
      const state = seeded('LEAD', SHELL_SPEC);
      const res = await send(state, 'POST', `/${TPL_ID}/versions/2/review`);
      expect(res.statusCode).toBe(403);
      expect(res.json().error?.code).toBe('SHELL_AUTHOR_FORBIDDEN');
      expect((state.versions.get(`${TPL_ID}:2`) as { reviewedAt?: Date }).reviewedAt).toBe(
        undefined
      );
    });

    it('lets a team ADMIN approve it, recording the audit row', async () => {
      const state = seeded('ADMIN', SHELL_SPEC);
      const res = await send(state, 'POST', `/${TPL_ID}/versions/2/review`);
      expect(res.statusCode).toBe(200);
      expect(res.json().data.reviewedBy).toBe('user-1');
      expect(state.shellAudits).toEqual([
        expect.objectContaining({ image: 'alpine:latest', nodeId: 'sh' }),
      ]);
    });

    it('refuses a reviewer who may write but lacks team.templates.review', async () => {
      // Review and write are both team LEAD today; raise review alone so only it refuses.
      const def = CATALOG['team.templates.review'] as { team?: string };
      const before = def.team;
      def.team = 'ADMIN';
      try {
        const state = seeded('LEAD', LINT_DEFAULT_SPEC);
        const res = await send(state, 'POST', `/${TPL_ID}/versions/2/review`);
        expect(res.statusCode).toBe(403);
        expect(res.json().error?.code).toBe('FORBIDDEN');
        // The refusal names reviewing, not authoring (the old text said "to author its templates").
        expect(res.json().error?.message).toMatch(/Reviewing a template version/);
        expect(res.json().error?.message).not.toMatch(/author/);
        expect((state.versions.get(`${TPL_ID}:2`) as { reviewedAt?: Date }).reviewedAt).toBe(
          undefined
        );
      } finally {
        def.team = before;
      }
    });
  });

  describe('PATCH', () => {
    it('refuses a team LEAD re-activating a template whose active version is unaudited', async () => {
      const state = seeded('LEAD', EVAL_SPEC, { activeVersion: 2, status: 'ARCHIVED' });
      const res = await send(state, 'PATCH', `/${TPL_ID}`, { status: 'ACTIVE' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error?.code).toBe('SHELL_AUTHOR_FORBIDDEN');
      expect(state.templates[0]?.status).toBe('ARCHIVED');
    });

    it('refuses a team LEAD pointing the experiment arm at an unaudited version', async () => {
      const state = seeded('LEAD', QUALITY_GATES_SPEC);
      const res = await send(state, 'PATCH', `/${TPL_ID}`, {
        experimentSplit: 10,
        experimentVersion: 2,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error?.code).toBe('SHELL_AUTHOR_FORBIDDEN');
      expect(state.templates[0]?.experimentVersion).toBeNull();
    });

    it('records the rows once when a team ADMIN makes one version both arm and active', async () => {
      const state = seeded('ADMIN', LINT_CMD_SPEC, { activeVersion: 2, status: 'ARCHIVED' });
      const res = await send(state, 'PATCH', `/${TPL_ID}`, {
        experimentSplit: 10,
        experimentVersion: 2,
        status: 'ACTIVE',
      });
      expect(res.statusCode).toBe(200);
      expect(state.shellAudits).toHaveLength(1);
    });
  });
});

describe('computeAnalytics', () => {
  it('returns null rates when there are no runs', () => {
    const out = computeAnalytics([], [], 30);
    expect(out.totalRuns).toBe(0);
    expect(out.successRate).toBeNull();
    expect(out.p50DurationMs).toBeNull();
    expect(out.avgCostPerRun).toBeNull();
  });

  it('computes success rate + duration percentiles + per-version counts', () => {
    const t0 = new Date('2026-05-01T00:00:00Z');
    const minute = 60_000;
    const out = computeAnalytics(
      [
        {
          endedAt: new Date(t0.getTime() + 5 * minute),
          startedAt: t0,
          status: 'SUCCESS',
          templateVersion: 1,
          workRequest: {
            activeWorkflows: [{ costUsdAccrued: 1 }],
          },
        },
        {
          endedAt: new Date(t0.getTime() + 10 * minute),
          startedAt: t0,
          status: 'SUCCESS',
          templateVersion: 1,
          workRequest: {
            activeWorkflows: [{ costUsdAccrued: 3 }],
          },
        },
        {
          endedAt: new Date(t0.getTime() + 1 * minute),
          startedAt: t0,
          status: 'FAILED',
          templateVersion: 2,
          workRequest: {
            activeWorkflows: [{ costUsdAccrued: 2 }],
          },
        },
        // still running — ignored from rates + durations
        {
          endedAt: null,
          startedAt: t0,
          status: 'RUNNING',
          templateVersion: 1,
          workRequest: null,
        },
      ],
      [
        { nodeId: 'lint', status: 'PASSED' },
        { nodeId: 'lint', status: 'FAILED' },
        { nodeId: 'lint', status: 'PASSED' },
        { nodeId: 'test', status: 'PASSED' },
        { nodeId: 'skip-me', status: 'SKIPPED' },
      ],
      30
    );

    expect(out.totalRuns).toBe(4);
    expect(out.succeeded).toBe(2);
    expect(out.failed).toBe(1);
    expect(out.successRate).toBeCloseTo(2 / 3);
    expect(out.p50DurationMs).toBe(5 * minute);
    expect(out.p95DurationMs).toBe(10 * minute);
    expect(out.totalCost).toBe(6);
    expect(out.avgCostPerRun).toBe(2);
    const lint = out.perStepFailureRates.find((s) => s.nodeId === 'lint');
    expect(lint).toMatchObject({ failed: 1, failureRate: 1 / 3, total: 3 });
    // SKIPPED steps must not appear in the failure rollup.
    expect(out.perStepFailureRates.find((s) => s.nodeId === 'skip-me')).toBeUndefined();
    expect(out.perVersionCounts).toEqual([
      { count: 3, version: 1 },
      { count: 1, version: 2 },
    ]);
    // Phase-8: not enough runs per arm for a significance hint.
    expect(out.significanceHint).toBeNull();
  });

  it('uses nearest-rank percentile indexes at small-sample edges', () => {
    const t0 = new Date('2026-05-01T00:00:00Z');
    const runs = [1, 2].map((seconds) => ({
      endedAt: new Date(t0.getTime() + seconds * 1000),
      startedAt: t0,
      status: 'SUCCESS',
      templateVersion: 1,
    }));

    const out = computeAnalytics(runs, [], 30);
    expect(out.p50DurationMs).toBe(1000);
    expect(out.p95DurationMs).toBe(2000);
  });

  it('phase 8: prefers denormalized costUsdAccrued column over workRequest join', () => {
    const t0 = new Date('2026-05-01T00:00:00Z');
    const out = computeAnalytics(
      [
        // Denormalized column wins when present (>0).
        {
          costUsdAccrued: 42,
          endedAt: new Date(t0.getTime() + 1),
          startedAt: t0,
          status: 'SUCCESS',
          templateVersion: 1,
          workRequest: { activeWorkflows: [{ costUsdAccrued: 999 }] },
        },
        // Falls back to workRequest sum when costUsdAccrued is 0.
        {
          costUsdAccrued: 0,
          endedAt: new Date(t0.getTime() + 1),
          startedAt: t0,
          status: 'SUCCESS',
          templateVersion: 1,
          workRequest: { activeWorkflows: [{ costUsdAccrued: 8 }] },
        },
      ],
      [],
      30
    );
    expect(out.totalCost).toBe(50);
  });

  it('only uses the active workflow cost matching the specific run', () => {
    const t0 = new Date('2026-05-01T00:00:00Z');
    const out = computeAnalytics(
      [
        {
          costUsdAccrued: 0,
          endedAt: new Date(t0.getTime() + 1),
          startedAt: t0,
          status: 'SUCCESS',
          templateVersion: 1,
          workflowId: 'workflow-for-this-run',
          workRequest: {
            activeWorkflows: [
              { costUsdAccrued: 8, temporalWorkflowId: 'workflow-for-this-run' },
              { costUsdAccrued: 999, temporalWorkflowId: 'different-run' },
            ],
          },
        },
      ],
      [],
      30
    );
    expect(out.totalCost).toBe(8);
  });

  it('phase 8: emits significanceHint when both arms cross the sample threshold', () => {
    const t0 = new Date('2026-05-01T00:00:00Z');
    // 40 SUCCESS on v1, 40 mixed on v2 → clear gap, plenty of samples.
    const runs = [
      ...Array.from({ length: 40 }, () => ({
        endedAt: new Date(t0.getTime() + 1),
        startedAt: t0,
        status: 'SUCCESS',
        templateVersion: 1,
      })),
      ...Array.from({ length: 30 }, () => ({
        endedAt: new Date(t0.getTime() + 1),
        startedAt: t0,
        status: 'SUCCESS',
        templateVersion: 2,
      })),
      ...Array.from({ length: 10 }, () => ({
        endedAt: new Date(t0.getTime() + 1),
        startedAt: t0,
        status: 'FAILED',
        templateVersion: 2,
      })),
    ];
    const out = computeAnalytics(runs, [], 30);
    expect(out.significanceHint).not.toBeNull();
    expect(out.significanceHint?.versionA).toBe(1);
    expect(out.significanceHint?.successRateA).toBeCloseTo(1);
    expect(out.significanceHint?.successRateB).toBeCloseTo(0.75);
    expect(out.significanceHint?.nA).toBeGreaterThanOrEqual(MIN_SAMPLES_FOR_SIGNIFICANCE);
    expect(out.significanceHint?.nB).toBeGreaterThanOrEqual(MIN_SAMPLES_FOR_SIGNIFICANCE);
    expect(out.significanceHint?.isSignificant).toBe(true);
  });

  it('phase 8: significanceHint stays null when one arm is too small', () => {
    const t0 = new Date();
    const runs = [
      ...Array.from({ length: 40 }, () => ({
        endedAt: t0,
        startedAt: t0,
        status: 'SUCCESS',
        templateVersion: 1,
      })),
      // Only 5 runs on v2 — under MIN_SAMPLES_FOR_SIGNIFICANCE.
      ...Array.from({ length: 5 }, () => ({
        endedAt: t0,
        startedAt: t0,
        status: 'SUCCESS',
        templateVersion: 2,
      })),
    ];
    const out = computeAnalytics(runs, [], 30);
    expect(out.significanceHint).toBeNull();
  });
});

describe('computeGlobalAnalytics', () => {
  it('rolls up runs across templates + ranks by traffic', () => {
    const t0 = new Date();
    const out = computeGlobalAnalytics(
      [
        {
          costUsdAccrued: 1,
          endedAt: t0,
          startedAt: t0,
          status: 'SUCCESS',
          templateId: 'tplA',
          templateName: 'A',
        },
        {
          costUsdAccrued: 4,
          endedAt: t0,
          startedAt: t0,
          status: 'FAILED',
          templateId: 'tplA',
          templateName: 'A',
        },
        {
          costUsdAccrued: 2,
          endedAt: t0,
          startedAt: t0,
          status: 'SUCCESS',
          templateId: 'tplB',
          templateName: 'B',
        },
      ],
      30
    );
    expect(out.totalRuns).toBe(3);
    expect(out.succeeded).toBe(2);
    expect(out.failed).toBe(1);
    expect(out.totalCost).toBe(7);
    expect(out.perTemplate).toHaveLength(2);
    expect(out.perTemplate[0]).toMatchObject({ templateId: 'tplA', totalCost: 5, totalRuns: 2 });
    expect(out.perTemplate[1]).toMatchObject({ templateId: 'tplB', totalCost: 2, totalRuns: 1 });
  });

  it('returns null successRate when nothing has finished', () => {
    const t0 = new Date();
    const out = computeGlobalAnalytics(
      [
        {
          costUsdAccrued: 0,
          endedAt: null,
          startedAt: t0,
          status: 'RUNNING',
          templateId: 'tplA',
          templateName: 'A',
        },
      ],
      30
    );
    expect(out.totalRuns).toBe(1);
    expect(out.successRate).toBeNull();
  });

  it('reports completedRuns and runningRuns split', () => {
    const t0 = new Date();
    const out = computeGlobalAnalytics(
      [
        {
          costUsdAccrued: 0,
          endedAt: null,
          startedAt: t0,
          status: 'RUNNING',
          templateId: 'tplA',
          templateName: 'A',
        },
        {
          costUsdAccrued: 0,
          endedAt: t0,
          startedAt: t0,
          status: 'SUCCESS',
          templateId: 'tplA',
          templateName: 'A',
        },
        {
          costUsdAccrued: 0,
          endedAt: t0,
          startedAt: t0,
          status: 'FAILED',
          templateId: 'tplA',
          templateName: 'A',
        },
      ],
      30
    );
    expect(out.totalRuns).toBe(3);
    expect(out.completedRuns).toBe(2);
    expect(out.runningRuns).toBe(1);
    expect(out.succeeded).toBe(1);
    expect(out.failed).toBe(1);
  });

  it('success rate denominator is terminal/completed runs only', () => {
    const t0 = new Date();
    const out = computeGlobalAnalytics(
      [
        {
          costUsdAccrued: 0,
          endedAt: null,
          startedAt: t0,
          status: 'RUNNING',
          templateId: 'tplA',
          templateName: 'A',
        },
        {
          costUsdAccrued: 0,
          endedAt: null,
          startedAt: t0,
          status: 'PENDING',
          templateId: 'tplA',
          templateName: 'A',
        },
        {
          costUsdAccrued: 0,
          endedAt: t0,
          startedAt: t0,
          status: 'SUCCESS',
          templateId: 'tplA',
          templateName: 'A',
        },
      ],
      30
    );
    expect(out.totalRuns).toBe(3);
    expect(out.completedRuns).toBe(1);
    expect(out.successRate).toBe(1);
    expect(out.perTemplate[0]?.successRate).toBe(1);
  });

  it('exposes baseline sample size and suppresses vs-human when baseline is below threshold', () => {
    const t0 = new Date();
    const out = computeGlobalAnalytics(
      [
        {
          costUsdAccrued: 0,
          endedAt: t0,
          hasError: true,
          outcomeDomain: 'code',
          startedAt: t0,
          status: 'FAILED',
          templateId: 'tplA',
          templateName: 'A',
        },
      ],
      30,
      [{ domain: 'code', errorRate: 0.1, outcomeType: null, sampleSize: 5 }]
    );
    const domain = out.perDomain[0];
    expect(domain).toBeDefined();
    expect(domain?.baselineSampleSize).toBe(5);
    expect(domain?.humanErrorRate).toBeNull();
    expect(domain?.errorRateVsHuman).toBeNull();
  });

  it('surfaces human error rate and vs-human when baseline has enough samples', () => {
    const t0 = new Date();
    const out = computeGlobalAnalytics(
      [
        {
          costUsdAccrued: 0,
          endedAt: t0,
          hasError: true,
          outcomeDomain: 'code',
          startedAt: t0,
          status: 'FAILED',
          templateId: 'tplA',
          templateName: 'A',
        },
      ],
      30,
      [{ domain: 'code', errorRate: 0.1, outcomeType: null, sampleSize: 30 }]
    );
    const domain = out.perDomain[0];
    expect(domain).toBeDefined();
    expect(domain?.baselineSampleSize).toBe(30);
    expect(domain?.humanErrorRate).toBe(0.1);
    expect(domain?.agentErrorRate).toBe(1);
    expect(domain?.errorRateVsHuman).toBe(0.9);
  });
});

describe('GET /workflow-templates/analytics/export access', () => {
  // The platform-role floor is gone (any signed-in person reads what they can reach), so the
  // refusal that remains is the missing sign-in.
  it('refuses a caller who is not signed in', async () => {
    const app = buildApp({
      runs: [],
      templates: [],
      userRole: 'ENGINEER',
      versions: new Map(),
    });
    await app.ready();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflow-templates/analytics/export',
      });
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe('GET /workflow-templates/analytics', () => {
  let app: FastifyInstance;
  let state: Parameters<typeof buildApp>[0];

  beforeAll(async () => {
    state = {
      runs: [],
      templates: [],
      versions: new Map(),
    };
    app = buildApp(state);
    await app.ready();
  });

  afterAll(() => app.close());

  it('exports per-template analytics as CSV', async () => {
    const response = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'GET',
      url: '/api/v1/workflow-templates/analytics/export?window=30&format=csv',
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.body.trim()).toBe(
      'templateId,name,runs,succeeded,failed,successRate,totalCost,avgCostPerRun,timeSavedMinutes,autonomyRate'
    );
  });

  it('keeps attribution scope consistent across daily totals and masks private template names', async () => {
    const startedAt = new Date(Date.now() - 60_000);
    const state = {
      orgAdminOrgIds: ['org-1'],
      runs: [
        {
          attributedOrgId: null,
          attributedTeamId: null,
          costUsdAccrued: 0,
          endedAt: startedAt,
          hadHumanStep: false,
          hasError: false,
          id: 'org-run',
          launchedById: 'user-1',
          outcomeDomain: 'code',
          outcomeType: null,
          startedAt,
          status: 'SUCCESS',
          templateId: 'private-template',
          wasAutonomous: true,
        },
      ],
      templates: [
        {
          activeVersion: 1,
          createdAt: startedAt,
          description: '',
          experimentSplit: null,
          experimentVersion: null,
          id: 'private-template',
          isDefault: false,
          name: 'Secret project',
          status: 'ACTIVE',
          team: null,
          teamId: 'other-team',
          updatedAt: startedAt,
          versions: [],
          workspaceProvider: null,
        },
      ],
      userRole: 'ENGINEER',
      versions: new Map(),
    };
    const scopedApp = buildApp(state);
    await scopedApp.ready();
    try {
      const response = await scopedApp.inject({
        headers: { authorization: 'Bearer x' },
        method: 'GET',
        url: '/api/v1/workflow-templates/analytics?window=30',
      });
      expect(response.statusCode, response.body).toBe(200);
      const data = response.json().data;
      expect(data.totalRuns).toBe(1);
      expect(
        data.daily.reduce(
          (sum: number, day: { completed: number; failed: number }) =>
            sum + day.completed + day.failed,
          0
        )
      ).toBe(data.totalRuns);
      expect(data.perTemplate).toContainEqual(
        expect.objectContaining({ templateName: 'Private template', totalRuns: 1 })
      );
    } finally {
      await scopedApp.close();
    }
  });

  it('uses grouped aggregates beyond the duration and series cap', async () => {
    const makeRuns = (length: number) =>
      Array.from({ length }, (_, i) => ({
        costUsdAccrued: 0,
        endedAt: new Date(),
        hadHumanStep: false,
        hasError: false,
        id: `run-${i}`,
        outcomeDomain: 'code',
        outcomeType: null,
        startedAt: new Date(),
        status: 'SUCCESS',
        template: { id: 'tpl-cap', name: 'cap' },
        templateId: 'tpl-cap',
        wasAutonomous: true,
      })) as (typeof state.runs)[number][];

    state.runs = makeRuns(50_000);
    const exact = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'GET',
      url: '/api/v1/workflow-templates/analytics?window=30',
    });
    expect(exact.statusCode, exact.body).toBe(200);
    expect(exact.json().data.isTruncated).toBe(false);
    expect(exact.json().data.totalRuns).toBe(50_000);

    state.runs = makeRuns(50_001);
    const over = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'GET',
      url: '/api/v1/workflow-templates/analytics?window=30',
    });
    expect(over.statusCode).toBe(200);
    expect(over.json().data.totalRuns).toBe(50_001);
    expect(over.json().data.isTruncated).toBe(true);
    expect(over.json().data.seriesTruncated).toBe(true);
    expect(state.analyticsGroupByArgs?.length).toBeGreaterThan(0);
    expect(state.analyticsGroupByArgs?.[0]?.by).toEqual([
      'templateId',
      'status',
      'outcomeDomain',
      'outcomeType',
      'wasAutonomous',
      'hadHumanStep',
      'hasError',
    ]);
  });

  it('counts saved time only from successful runs in grouped cells', async () => {
    const startedAt = new Date();
    state.runs = [
      {
        costUsdAccrued: 0,
        endedAt: startedAt,
        estimatedHumanTimeSaved: 15,
        hadHumanStep: false,
        hasError: false,
        id: 'success',
        outcomeDomain: 'git_repo',
        outcomeType: null,
        startedAt,
        status: 'SUCCESS',
        templateId: 'tpl-saved',
        wasAutonomous: true,
      },
      {
        costUsdAccrued: 0,
        endedAt: startedAt,
        estimatedHumanTimeSaved: 45,
        hadHumanStep: false,
        hasError: true,
        id: 'failed',
        outcomeDomain: 'git_repo',
        outcomeType: null,
        startedAt,
        status: 'FAILED',
        templateId: 'tpl-saved',
        wasAutonomous: true,
      },
      {
        costUsdAccrued: 0,
        endedAt: startedAt,
        estimatedHumanTimeSaved: 60,
        hadHumanStep: false,
        hasError: true,
        id: 'cancelled',
        outcomeDomain: 'git_repo',
        outcomeType: null,
        startedAt,
        status: 'CANCELLED',
        templateId: 'tpl-saved',
        wasAutonomous: true,
      },
      {
        costUsdAccrued: 0,
        endedAt: null,
        estimatedHumanTimeSaved: 75,
        hadHumanStep: false,
        hasError: false,
        id: 'running',
        outcomeDomain: 'git_repo',
        outcomeType: null,
        startedAt,
        status: 'RUNNING',
        templateId: 'tpl-saved',
        wasAutonomous: true,
      },
    ] as unknown as (typeof state.runs)[number][];
    const response = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'GET',
      url: '/api/v1/workflow-templates/analytics?window=30',
    });
    const data = response.json().data;
    expect(data.estimatedHumanTimeSavedTotal).toBe(15);
    expect(data.perTemplate[0].estimatedHumanTimeSavedTotal).toBe(15);
    expect(data.perDomain[0].estimatedHumanTimeSavedTotal).toBe(15);
  });
});

describe('GET /workflow-templates/analytics approval latency', () => {
  const t0 = new Date('2026-01-01T00:00:00Z');
  const step = (status: string, waitMs: number | null, templateId = 'tpl-a', name = 'A') => ({
    requestedAt: t0,
    resolvedAt: waitMs === null ? null : new Date(t0.getTime() + waitMs),
    run: { template: { name }, templateId },
    status,
  });
  const template = (id: string, name: string): FakeTemplate => ({
    activeVersion: 1,
    createdAt: t0,
    description: '',
    experimentSplit: null,
    experimentVersion: null,
    id,
    isDefault: false,
    name,
    status: 'ACTIVE',
    team: null,
    teamId: null,
    updatedAt: t0,
    versions: [],
    workspaceProvider: null,
  });
  const get = (app: FastifyInstance) =>
    app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'GET',
      url: '/api/v1/workflow-templates/analytics?window=30',
    });

  it('reports answered waits, the other outcomes apart, and a per-template split', async () => {
    const state: Parameters<typeof buildApp>[0] = {
      humanSteps: [
        step('RESOLVED', 60_000),
        step('RESOLVED', 120_000),
        step('RESOLVED', 600_000, 'tpl-b', 'B'),
        step('TIMED_OUT', 86_400_000),
        step('CANCELLED', null),
        step('PENDING', null),
      ],
      runs: [],
      templates: [template('tpl-a', 'A'), template('tpl-b', 'B')],
      versions: new Map(),
    };
    const app = buildApp(state);
    await app.ready();
    const body = (await get(app)).json().data.approvalLatency;
    expect(body.resolved).toEqual({ count: 3, p50Ms: 120_000, p95Ms: 600_000 });
    expect([body.timedOut, body.cancelled, body.pending]).toEqual([1, 1, 1]);
    expect(body.isTruncated).toBe(false);
    expect(body.perTemplate.map((t: { templateName: string }) => t.templateName)).toEqual([
      'A',
      'B',
    ]);
    await app.close();
  });

  it("is scoped by the caller's run visibility and the window, and flags a capped read", async () => {
    const state: Parameters<typeof buildApp>[0] = {
      humanSteps: Array.from({ length: 10_001 }, () => step('RESOLVED', 1000)),
      humanStepWheres: [],
      runs: [],
      templates: [],
      userRole: 'ENGINEER',
      versions: new Map(),
    };
    const app = buildApp(state);
    await app.ready();
    const body = (await get(app)).json().data.approvalLatency;
    expect(body.isTruncated).toBe(true);
    expect(body.resolved.count).toBe(10_000);
    const where = state.humanStepWheres?.[0] as { requestedAt: object; run: object };
    expect(where.requestedAt).toHaveProperty('gte');
    expect(where.requestedAt).toHaveProperty('lt');
    const caller = { exp: 9999999999, iat: 0, role: 'ENGINEER', sub: 'user-1' };
    expect(where.run).toEqual({
      OR: [
        { attributedTeamId: { in: [] } },
        { attributedOrgId: { in: [] } },
        { attributedRepoId: { in: [] } },
        { launchedById: caller.sub },
      ],
    });
    await app.close();
  });

  it('reads every step for an ADMIN', async () => {
    const state: Parameters<typeof buildApp>[0] = {
      humanStepWheres: [],
      runs: [],
      templates: [],
      userRole: 'ADMIN',
      versions: new Map(),
    };
    const app = buildApp(state);
    await app.ready();
    await get(app);
    // `run: {}` is the ADMIN visibility predicate: no restriction.
    expect(state.humanStepWheres).toEqual([
      { requestedAt: { gte: expect.any(Date), lt: expect.any(Date) }, run: {} },
    ]);
    await app.close();
  });
});

describe('GET /workflow-templates/analytics custom range', () => {
  it('covers whole UTC days and rejects a malformed span', async () => {
    const state: Parameters<typeof buildApp>[0] = { runs: [], templates: [], versions: new Map() };
    const app = buildApp(state);
    await app.ready();
    const get = (qs: string) =>
      app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'GET',
        url: `/api/v1/workflow-templates/analytics?${qs}`,
      });
    const ok = await get('since=2026-01-10&until=2026-01-16');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.daily.map((d: { date: string }) => d.date)).toEqual([
      '2026-01-10',
      '2026-01-11',
      '2026-01-12',
      '2026-01-13',
      '2026-01-14',
      '2026-01-15',
      '2026-01-16',
    ]);
    expect((await get('since=2026-01-10')).statusCode).toBe(400);
    expect((await get('since=2026-01-10&until=2026-01-01')).statusCode).toBe(400);
    expect((await get('since=2024-01-01&until=2026-01-01')).statusCode).toBe(400);
    await app.close();
  });
});

describe('GET /workflow-templates/analytics preset window', () => {
  it('covers exactly the last N whole UTC days, like a custom range of those days', async () => {
    const state: Parameters<typeof buildApp>[0] = { runs: [], templates: [], versions: new Map() };
    const app = buildApp(state);
    await app.ready();
    const get = (qs: string) =>
      app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'GET',
        url: `/api/v1/workflow-templates/analytics?${qs}`,
      });
    const day = (offset: number) =>
      new Date(Date.now() + offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const dates = (res: { json: () => { data: { daily: { date: string }[] } } }) =>
      res.json().data.daily.map((d) => d.date);
    const preset = await get('window=7');
    expect(preset.statusCode).toBe(200);
    expect(dates(preset)).toHaveLength(7);
    expect(dates(preset).at(-1)).toBe(day(0));
    const custom = await get(`since=${day(-6)}&until=${day(0)}`);
    expect(dates(custom)).toEqual(dates(preset));
    await app.close();
  });
});

describe('GET /workflow-templates/analytics trend', () => {
  it('reports the window before this one and a per-day series', async () => {
    const state: Parameters<typeof buildApp>[0] = { runs: [], templates: [], versions: new Map() };
    const app = buildApp(state);
    await app.ready();
    const DAY = 24 * 60 * 60 * 1000;
    const run = (id: string, daysAgo: number, status: string, cost: number) =>
      ({
        costUsdAccrued: cost,
        endedAt: new Date(),
        hadHumanStep: false,
        hasError: false,
        id,
        outcomeDomain: 'code',
        outcomeType: null,
        startedAt: new Date(Date.now() - daysAgo * DAY),
        status,
        template: { id: 'tpl-a', name: 'a' },
        templateId: 'tpl-a',
        wasAutonomous: true,
      }) as (typeof state.runs)[number];
    // Newest first, as the query orders them: two in the 30-day window, one in the 30 before it.
    state.runs = [
      run('r1', 1, 'SUCCESS', 2),
      run('r2', 3, 'FAILED', 1),
      run('r3', 40, 'SUCCESS', 5),
    ];
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'GET',
      url: '/api/v1/workflow-templates/analytics?window=30',
    });
    const data = res.json().data;
    expect(data.totalRuns).toBe(2);
    expect(data.totalCost).toBe(3);
    expect(data.previous).toMatchObject({ successRate: 1, totalCost: 5, totalRuns: 1 });
    const daily = data.daily as { completed: number; failed: number }[];
    expect(daily.length).toBeGreaterThanOrEqual(30);
    expect(daily.reduce((n, d) => n + d.completed, 0)).toBe(1);
    expect(daily.reduce((n, d) => n + d.failed, 0)).toBe(1);
    await app.close();
  });

  it('includes exact previous-window aggregates alongside the series', async () => {
    const state: Parameters<typeof buildApp>[0] = { runs: [], templates: [], versions: new Map() };
    const app = buildApp(state);
    await app.ready();
    const DAY = 24 * 60 * 60 * 1000;
    state.runs = Array.from({ length: 10_001 }, (_, i) => ({
      costUsdAccrued: 0,
      endedAt: new Date(),
      hadHumanStep: false,
      hasError: false,
      id: `run-${i}`,
      outcomeDomain: 'code',
      outcomeType: null,
      // The newest rows are in this window; the oldest kept ones spill into the previous one.
      startedAt: new Date(Date.now() - (i < 5_000 ? 1 : 40) * DAY),
      status: 'SUCCESS',
      template: { id: 'tpl-b', name: 'b' },
      templateId: 'tpl-b',
      wasAutonomous: true,
    })) as (typeof state.runs)[number][];
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'GET',
      url: '/api/v1/workflow-templates/analytics?window=30',
    });
    const data = res.json().data;
    expect(data.isTruncated).toBe(false);
    expect(data.totalRuns).toBe(5_000);
    expect(data.previous).toMatchObject({ totalRuns: 5_001 });
    await app.close();
  });
});

describe('workflow refinement (POST /:id/refine)', () => {
  let app: FastifyInstance;
  let state: Parameters<typeof buildApp>[0];

  beforeAll(async () => {
    state = { runs: [], templates: [], versions: new Map() };
    app = buildApp(state);
    await app.ready();
    // Seed one template (v1) to refine.
    await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: {
        name: 'refine-me',
        spec: VALID_SPEC,
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      },
      url: '/api/v1/workflow-templates',
    });
  });

  afterAll(() => app.close());

  it('refines the latest version into a new version, pinning the template name', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected seeded template');
    }
    // The agent returns a refined spec that also tries to rename the workflow —
    // the route must ignore that rename and keep the template name stable.
    (state as { generatedSpec?: unknown }).generatedSpec = {
      ...VALID_SPEC,
      description: 'now with a lint step',
      name: 'model-picked-a-new-name',
    };
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { prompt: 'add a lint step before the terminate' },
      url: `/api/v1/workflow-templates/${tpl.id}/refine`,
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.data.version).toBe(2);
    expect(body.summary).toBe('generated summary');
    expect(body.spec.name).toBe('refine-me'); // pinned, not the model's rename
  });

  it('returns 404 for an unknown template', async () => {
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { prompt: 'x' },
      url: '/api/v1/workflow-templates/00000000-0000-4000-8000-0000000000ff/refine',
    });
    expect(res.statusCode).toBe(404);
  });

  it('maps an author failure to 422 (rephrase)', async () => {
    const tpl = state.templates[0];
    if (!tpl) {
      throw new Error('expected seeded template');
    }
    (state as { generateError?: boolean }).generateError = true;
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'POST',
      payload: { prompt: 'do something impossible' },
      url: `/api/v1/workflow-templates/${tpl.id}/refine`,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('REFINE_FAILED');
    (state as { generateError?: boolean }).generateError = false;
  });
});

describe('system templates are hidden and locked', () => {
  let app: FastifyInstance;
  let state: Parameters<typeof buildApp>[0];
  const SYSTEM_ID = '11111111-1111-4111-8111-111111111111';
  const PLANNED_ID = '11111111-1111-4111-8111-111111111112';
  it('refuses review templates on the ordinary run endpoint', async () => {
    const reviewApp = buildApp({
      runs: [],
      templates: [
        {
          ...state.templates[0],
          id: SYSTEM_ID,
          kind: 'review',
          name: 'code-review',
          ...({ origin: null } as object),
        },
      ],
      userRole: 'ADMIN',
      versions: new Map(),
    });
    const response = await reviewApp.inject({
      headers: { authorization: 'Bearer fake' },
      method: 'POST',
      payload: { payload: {}, repoId: SYSTEM_ID },
      url: `/api/v1/workflow-templates/${SYSTEM_ID}/runs`,
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.code).toBe('REVIEW_TEMPLATE_NEEDS_SOURCE');
    await reviewApp.close();
  });
  const INTERNAL_STEP_SPEC = {
    ...VALID_SPEC,
    entry: 'run',
    nodes: {
      done: { status: 'SUCCESS', type: 'terminate' },
      run: { next: 'done', step: 'runAgentTask', type: 'step' },
    },
  };

  beforeAll(async () => {
    state = {
      runs: [],
      templates: [
        {
          activeVersion: 1,
          createdAt: new Date(),
          description: '',
          experimentSplit: null,
          experimentVersion: null,
          id: SYSTEM_ID,
          isDefault: false,
          name: 'Agent Run',
          // Not in FakeTemplate; the fake returns rows as stored.
          ...({ origin: 'system:agent-run' } as object),
          status: 'ACTIVE',
          team: null,
          teamId: null,
          updatedAt: new Date(),
          versions: [{ createdAt: new Date(), createdBy: null, id: 'v1', version: 1 }],
          workspaceProvider: 'git_repo',
        },
        {
          activeVersion: 1,
          createdAt: new Date(),
          description: '',
          experimentSplit: null,
          experimentVersion: null,
          id: PLANNED_ID,
          isDefault: false,
          name: 'Planned Run',
          ...({ origin: 'system:planned-run' } as object),
          status: 'ACTIVE',
          team: null,
          teamId: null,
          updatedAt: new Date(),
          versions: [{ createdAt: new Date(), createdBy: null, id: 'v1', version: 1 }],
          workspaceProvider: 'git_repo',
        },
      ],
      userRole: 'ADMIN',
      versions: new Map(),
    };
    app = buildApp(state);
    await app.ready();
  });

  afterAll(() => app.close());

  const call = (method: 'GET' | 'PATCH' | 'POST', url: string, payload?: unknown) =>
    app.inject({
      headers: { authorization: 'Bearer x' },
      method,
      ...(payload === undefined ? {} : { payload: payload as object }),
      url: `/api/v1/workflow-templates${url}`,
    });

  it.each([
    ['GET', '', undefined],
    ['PATCH', '', { description: 'x' }],
    ['POST', '/versions', { spec: VALID_SPEC }],
    ['POST', '/promote', { version: 1 }],
    ['POST', '/runs', { payload: {}, repoId: SYSTEM_ID }],
    ['POST', '/refine', { prompt: 'make it do something else' }],
    ['POST', '/webhook/regenerate', undefined],
    ['GET', '/versions/1', undefined],
    ['GET', '/diff?a=1&b=1', undefined],
  ] as const)('404s %s /:id%s for even an ADMIN', async (method, suffix, payload) => {
    const res = await call(method, `/${SYSTEM_ID}${suffix}`, payload);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('TEMPLATE_NOT_FOUND');
  });

  it.each([
    ['GET', '', undefined],
    ['PATCH', '', { description: 'x' }],
    ['POST', '/versions', { spec: VALID_SPEC }],
    ['POST', '/promote', { version: 1 }],
    ['POST', '/runs', { payload: {}, repoId: PLANNED_ID }],
    ['POST', '/refine', { prompt: 'make it do something else' }],
    ['POST', '/webhook/regenerate', undefined],
    ['GET', '/versions/1', undefined],
    ['GET', '/diff?a=1&b=1', undefined],
  ] as const)(
    '404s %s /:id%s for the Planned Run template too',
    async (method, suffix, payload) => {
      const res = await call(method, `/${PLANNED_ID}${suffix}`, payload);
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('TEMPLATE_NOT_FOUND');
    }
  );

  it('refuses a template named "Planned Run" in any casing, on create', async () => {
    for (const name of ['Planned Run', ' planned RUN ']) {
      const created = await call('POST', '', {
        name,
        spec: VALID_SPEC,
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      });
      expect(created.statusCode).toBe(400);
      expect(created.json().error.code).toBe('RESERVED_TEMPLATE_NAME');
    }
  });

  it('refuses a template named "Agent Run" in any casing, on create and on rename', async () => {
    for (const name of ['Agent Run', ' agent run ']) {
      const created = await call('POST', '', {
        name,
        spec: VALID_SPEC,
        teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
      });
      expect(created.statusCode).toBe(400);
      expect(created.json().error.code).toBe('RESERVED_TEMPLATE_NAME');
    }
    const other = await call('POST', '', {
      name: 'ordinary',
      spec: VALID_SPEC,
      teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
    });
    expect(other.statusCode).toBe(201);
    const id = other.json().data.id as string;
    const renamed = await call('PATCH', `/${id}`, { name: 'AGENT RUN' });
    expect(renamed.statusCode).toBe(400);
    expect(renamed.json().error.code).toBe('RESERVED_TEMPLATE_NAME');
  });

  it('refuses an authored spec that names the internal step, on create and on a new version', async () => {
    const created = await call('POST', '', {
      name: 'sneaky',
      spec: INTERNAL_STEP_SPEC,
      teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
    });
    expect(created.statusCode).toBe(400);
    expect(created.json().error.code).toBe('INVALID_SPEC');
    expect(created.json().error.message).toContain('runAgentTask');

    const ok = await call('POST', '', {
      name: 'fine',
      spec: VALID_SPEC,
      teamId: 'a1b2c3d4-1234-4567-89ab-cdef01234567',
    });
    const version = await call('POST', `/${ok.json().data.id}/versions`, {
      spec: INTERNAL_STEP_SPEC,
    });
    expect(version.statusCode).toBe(400);
  });
});

describe("GET / scopes the template list to the caller's teams (non-admin)", () => {
  const OTHER_TEAM = 'b2c3d4e5-1234-4567-89ab-cdef01234567';
  const membershipArm = {
    OR: [{ teamId: null }, { team: { memberships: { some: { userId: 'user-1' } } } }],
  };

  const listWhere = async (role: string, query: string) => {
    const listWheres: Mutable[] = [];
    const app = buildApp({
      runs: [],
      templates: [],
      userRole: role,
      versions: new Map(),
      ...({ listWheres } as object),
    });
    await app.ready();
    const res = await app.inject({
      headers: { authorization: 'Bearer x' },
      method: 'GET',
      url: `/api/v1/workflow-templates${query}`,
    });
    await app.close();
    expect(res.statusCode).toBe(200);
    return listWheres[0] as { AND?: Mutable[]; OR?: unknown; teamId?: string };
  };

  it.each(['ENGINEER', 'LEAD'])('%s keeps the membership arm without ?teamId', async (role) => {
    const where = await listWhere(role, '');
    expect(where.AND).toContainEqual(membershipArm);
    // The system-template exclusion must not overwrite the membership `OR`.
    expect(where.OR).toBeUndefined();
  });

  it.each(['ENGINEER', 'LEAD'])(
    '%s keeps the membership arm with ?teamId of a team they are not in',
    async (role) => {
      const where = await listWhere(role, `?teamId=${OTHER_TEAM}`);
      expect(where.teamId).toBe(OTHER_TEAM);
      expect(where.AND).toContainEqual(membershipArm);
      expect(where.OR).toBeUndefined();
    }
  );

  it('ADMIN is unscoped by membership but still excludes system templates', async () => {
    const where = await listWhere('ADMIN', '');
    expect(where.AND).toContainEqual({});
    expect(JSON.stringify(where)).toContain('system:');
  });
});

describe('GET /workflow-templates/:id/analytics', () => {
  const TPL_ID = '11111111-1111-4111-8111-1111111111cc';

  it('folds a fan-out branch row onto the node the spec declares', async () => {
    // A fan-out records its subgraph's steps under `fan[0]/impl`,
    // `fan[1]/impl`, … so counting those separately reported one node's failure
    // rate once per branch. The route supplies the ids the version declares so
    // the text cannot be misread.
    const state = {
      pullRequestArgs: [],
      pullRequests: [
        {
          ciStatus: 'PASSED',
          mergedAt: new Date(),
          runId: 'run-1',
          status: 'MERGED',
          templateVersion: 1,
        },
        {
          ciStatus: 'PASSED',
          mergedAt: new Date(),
          runId: 'other-run',
          status: 'MERGED',
          templateVersion: 1,
        },
      ],
      runs: [
        {
          costUsdAccrued: 0,
          endedAt: new Date(),
          id: 'run-1',
          startedAt: new Date(Date.now() - 60 * 60 * 1000),
          status: 'SUCCESS',
          templateId: TPL_ID,
          templateVersion: 1,
          workflowId: 'wf-1',
        },
      ],
      steps: [
        { nodeId: 'fan[0]/impl', status: 'PASSED' },
        { nodeId: 'fan[1]/impl', status: 'FAILED' },
        { nodeId: 'openPR', status: 'PASSED' },
      ],
      templates: [
        {
          activeVersion: 1,
          createdAt: new Date(),
          description: '',
          experimentSplit: null,
          experimentVersion: null,
          id: TPL_ID,
          isDefault: false,
          name: 'fanout',
          status: 'ACTIVE',
          team: { id: 'team-1', name: 'T', slug: 't' },
          teamId: 'team-1',
          updatedAt: new Date(),
          versions: [{ createdAt: new Date(), createdBy: null, id: 'v-1', version: 1 }],
          workspaceProvider: null,
        },
      ],
      versions: new Map([
        [
          `${TPL_ID}:1`,
          {
            createdAt: new Date(),
            createdBy: null,
            spec: {
              ...VALID_SPEC,
              nodes: {
                done: { status: 'SUCCESS', type: 'terminate' },
                fan: {
                  itemKey: 'subtask',
                  join: 'done',
                  onBranchFail: 'block',
                  over: { literal: [] },
                  subgraph: 'impl',
                  type: 'fanOut',
                },
                impl: { next: 'openPR', step: 'executeImplementation', type: 'step' },
                openPR: { next: 'done', step: 'createOrUpdatePullRequest', type: 'step' },
              },
            },
          },
        ],
      ]),
    };
    const app = buildApp(state);
    await app.ready();
    try {
      const res = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'GET',
        url: `/api/v1/workflow-templates/${TPL_ID}/analytics?window=30`,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data.perStepFailureRates).toEqual([
        { failed: 1, failureRate: 0.5, nodeId: 'impl', total: 2 },
        { failed: 0, failureRate: 0, nodeId: 'openPR', total: 1 },
      ]);
      expect(res.json().data.perVersion[0]).toMatchObject({
        mergeRate: 1,
        prMerged: 1,
        prOpened: 1,
      });
      expect(state.pullRequestArgs).toContainEqual({
        select: { runId: true, status: true, templateVersion: true },
        where: {
          runId: { in: ['run-1'] },
          templateVersion: { not: null },
        },
      });
    } finally {
      await app.close();
    }
  });

  it('combines covered rollups and live runs for per-version analytics', async () => {
    const now = new Date();
    const historicalStart = new Date(now.getTime() - 60 * 86_400_000);
    const rollupRows = buildWorkflowRunDailyRollups({
      now,
      pullRequests: [
        {
          ciStatus: 'PASSED',
          mergedAt: new Date(historicalStart.getTime() + 60_000),
          runId: 'historic-run',
          status: 'MERGED',
        },
      ],
      runs: [
        {
          attributedOrgId: 'org-1',
          attributedTeamId: 'team-1',
          costUsdAccrued: 4,
          endedAt: new Date(historicalStart.getTime() + 60_000),
          estimatedHumanTimeSaved: 10,
          hadHumanStep: false,
          id: 'historic-run',
          outcomeDomain: null,
          outcomeType: null,
          repoId: 'repo-1',
          startedAt: historicalStart,
          status: 'SUCCESS',
          templateId: TPL_ID,
          templateVersion: 1,
          wasAutonomous: true,
        },
      ],
      steps: [],
      traces: [],
    });
    const state = {
      pullRequests: [
        { runId: 'historic-run', status: 'MERGED', templateVersion: 1 },
        { runId: 'live-run', status: 'OPEN', templateVersion: 1 },
      ],
      rollupRows: rollupRows as unknown as Mutable[],
      runs: [
        {
          costUsdAccrued: 2,
          endedAt: new Date(now.getTime() + 60_000),
          id: 'live-run',
          startedAt: now,
          status: 'SUCCESS',
          templateId: TPL_ID,
          templateVersion: 1,
          workflowId: 'live-workflow',
        },
      ],
      templates: [
        {
          activeVersion: 1,
          createdAt: now,
          description: '',
          experimentSplit: null,
          experimentVersion: null,
          id: TPL_ID,
          isDefault: false,
          name: 'Build',
          status: 'ACTIVE',
          team: { id: 'team-1', name: 'Platform', slug: 'platform' },
          teamId: 'team-1',
          updatedAt: now,
          versions: [{ createdAt: now, createdBy: null, id: 'v-1', version: 1 }],
          workspaceProvider: null,
        },
      ],
      versions: new Map([[`${TPL_ID}:1`, { createdAt: now, createdBy: null, spec: VALID_SPEC }]]),
    };
    const app = buildApp(state);
    await app.ready();
    try {
      const response = await app.inject({
        headers: { authorization: 'Bearer x' },
        method: 'GET',
        url: `/api/v1/workflow-templates/${TPL_ID}/analytics?window=90`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().data).toMatchObject({
        liveDays: 89,
        perVersion: [
          {
            avgCostPerRun: 3,
            mergeRate: 1,
            prMerged: 1,
            prOpen: 1,
            prOpened: 2,
            runs: 2,
          },
        ],
        rollupDays: 1,
      });
    } finally {
      await app.close();
    }
  });
});
