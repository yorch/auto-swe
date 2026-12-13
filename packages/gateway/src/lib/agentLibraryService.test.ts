import type { PrismaClient } from '@auto-swe/shared';
import { describe, expect, it, vi } from 'vitest';
import { adversaryFamilyWarnings, validateMcpConnectionRef } from './agentLibraryService.js';

const ID = '22222222-2222-4222-8222-222222222222';

/** A Prisma stub whose connection lookup answers `row`. */
function prismaWith(row: Record<string, unknown> | null) {
  return { connection: { findUnique: vi.fn().mockResolvedValue(row) } } as unknown as PrismaClient;
}

const mcpConn = (over: Record<string, unknown> = {}) => ({
  id: ID,
  isActive: true,
  shares: [],
  teamId: 'team-a',
  type: 'mcp',
  ...over,
});

describe('validateMcpConnectionRef', () => {
  it("lets a TEAM agent bind its team's own connection", async () => {
    expect(
      await validateMcpConnectionRef(prismaWith(mcpConn()), ID, { scope: 'TEAM', teamId: 'team-a' })
    ).toBeNull();
  });

  it('lets a TEAM agent bind a connection shared with its team', async () => {
    const prisma = prismaWith(mcpConn({ shares: [{ teamId: 'team-b' }] }));
    expect(
      await validateMcpConnectionRef(prisma, ID, { scope: 'TEAM', teamId: 'team-b' })
    ).toBeNull();
  });

  it("refuses a TEAM agent another team's connection", async () => {
    const prisma = prismaWith(mcpConn({ shares: [{ teamId: 'team-c' }] }));
    expect(await validateMcpConnectionRef(prisma, ID, { scope: 'TEAM', teamId: 'team-b' })).toBe(
      "MCP connection is not owned by this agent's team"
    );
  });

  it('lets a GLOBAL agent save any connection (the worker checks each run)', async () => {
    expect(
      await validateMcpConnectionRef(prismaWith(mcpConn()), ID, { scope: 'GLOBAL' })
    ).toBeNull();
  });

  it('refuses an inactive or non-mcp connection', async () => {
    expect(
      await validateMcpConnectionRef(prismaWith(mcpConn({ isActive: false })), ID, {
        scope: 'GLOBAL',
      })
    ).toBe('MCP connection not found or inactive');
    expect(
      await validateMcpConnectionRef(prismaWith(mcpConn({ type: 'git_repo' })), ID, {
        scope: 'GLOBAL',
      })
    ).toBe('Referenced connection is not an mcp connection');
  });
});

describe('adversaryFamilyWarnings', () => {
  function pairingPrisma(agents: Record<string, Record<string, unknown>>) {
    return {
      agent: {
        findFirst: vi.fn(async ({ where }: { where: { key: string; scope?: string } }) =>
          where.scope && where.scope !== 'GLOBAL' ? null : (agents[where.key] ?? null)
        ),
      },
      modelCatalogEntry: { findMany: vi.fn(async () => []) },
    } as unknown as PrismaClient;
  }
  const worker = (over: Record<string, unknown> = {}) =>
    ({
      adversaryKey: 'adversary',
      inheritsModelFrom: null,
      key: 'coder',
      modelSpec: 'anthropic/claude-opus-5-5',
      scope: 'GLOBAL',
      ...over,
    }) as never;

  it('warns when the adversary inherits a model of the worker family', async () => {
    const prisma = pairingPrisma({
      adversary: { inheritsModelFrom: 'reviewer', modelSpec: null },
      reviewer: { inheritsModelFrom: null, modelSpec: 'anthropic/claude-sonnet-5-5' },
    });
    const [w] = await adversaryFamilyWarnings(prisma, worker());
    expect(w).toContain('claude-family');
  });

  it("looks a team version's adversary up at the team's organization before GLOBAL", async () => {
    const seen: Array<{ scope?: string; orgId?: string | null }> = [];
    const prisma = {
      agent: {
        findFirst: vi.fn(async ({ where }: { where: { scope: string; orgId: string | null } }) => {
          seen.push({ orgId: where.orgId, scope: where.scope });
          if (where.scope === 'TEAM') {
            return null;
          }
          return where.scope === 'ORGANIZATION'
            ? { inheritsModelFrom: null, modelSpec: 'openai/gpt-6.1-sol' }
            : { inheritsModelFrom: null, modelSpec: 'anthropic/claude-sonnet-5-5' };
        }),
      },
      modelCatalogEntry: { findMany: vi.fn(async () => []) },
      team: { findUnique: vi.fn(async () => ({ orgId: 'org-1' })) },
    } as unknown as PrismaClient;
    const warnings = await adversaryFamilyWarnings(
      prisma,
      worker({ scope: 'TEAM', teamId: 'team-1' })
    );
    expect(warnings).toEqual([]);
    expect(seen.slice(0, 2)).toEqual([
      { orgId: null, scope: 'TEAM' },
      { orgId: 'org-1', scope: 'ORGANIZATION' },
    ]);
  });

  it('is silent for a cross-family pair and for an unpaired agent', async () => {
    const prisma = pairingPrisma({
      adversary: { inheritsModelFrom: null, modelSpec: 'openai/gpt-6.1-sol' },
    });
    expect(await adversaryFamilyWarnings(prisma, worker())).toEqual([]);
    expect(await adversaryFamilyWarnings(prisma, worker({ adversaryKey: null }))).toEqual([]);
  });
});
