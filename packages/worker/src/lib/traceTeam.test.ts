import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  connection: vi.fn(),
  memberships: vi.fn(),
  team: vi.fn(),
}));

vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    connection: { findUnique: h.connection },
    team: { findUnique: h.team },
    teamMembership: { findMany: h.memberships },
  },
}));

import {
  currentTraceTeam,
  traceTeamOfConnection,
  traceTeamOfTeam,
  traceTeamOfUser,
  withTraceTeam,
} from './traceTeam.js';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('traceTeamOfUser — an assistant conversation’s team', () => {
  it('is the user’s only active team', async () => {
    h.memberships.mockResolvedValue([{ teamId: 'team-a' }]);
    await expect(traceTeamOfUser('u1')).resolves.toBe('team-a');
    expect(h.memberships).toHaveBeenCalledWith({
      select: { teamId: true },
      take: 2,
      where: { team: { isActive: true }, userId: 'u1' },
    });
  });

  it('is nobody for a user in several teams: the platform cannot know which one', async () => {
    h.memberships.mockResolvedValue([{ teamId: 'team-a' }, { teamId: 'team-b' }]);
    await expect(traceTeamOfUser('u1')).resolves.toBeNull();
  });

  it('is nobody for a user in no team, or with no user', async () => {
    h.memberships.mockResolvedValue([]);
    await expect(traceTeamOfUser('u1')).resolves.toBeNull();
    await expect(traceTeamOfUser(undefined)).resolves.toBeNull();
    expect(h.memberships).toHaveBeenCalledTimes(1);
  });
});

describe('traceTeamOfConnection / traceTeamOfTeam', () => {
  it('is the repository’s owning team', async () => {
    h.connection.mockResolvedValue({ teamId: 'owner' });
    await expect(traceTeamOfConnection('repo-1')).resolves.toBe('owner');
    h.connection.mockResolvedValue(null);
    await expect(traceTeamOfConnection('gone')).resolves.toBeNull();
    await expect(traceTeamOfConnection(undefined)).resolves.toBeNull();
  });

  it('is a team only when it exists, since the column is a foreign key', async () => {
    h.team.mockResolvedValue({ id: 'team-a' });
    await expect(traceTeamOfTeam('team-a')).resolves.toBe('team-a');
    h.team.mockResolvedValue(null);
    await expect(traceTeamOfTeam('deleted')).resolves.toBeNull();
    await expect(traceTeamOfTeam(null)).resolves.toBeNull();
  });
});

describe('withTraceTeam', () => {
  it('exposes the team inside the scope only, nested scopes taking the innermost', async () => {
    await expect(currentTraceTeam()).resolves.toBeNull();
    await withTraceTeam(Promise.resolve('outer'), async () => {
      await expect(currentTraceTeam()).resolves.toBe('outer');
      await withTraceTeam(Promise.resolve('inner'), async () => {
        await expect(currentTraceTeam()).resolves.toBe('inner');
      });
    });
  });

  it('turns a failed lookup into nobody rather than failing the activity', async () => {
    const result = await withTraceTeam(Promise.reject(new Error('db down')), async () => {
      await expect(currentTraceTeam()).resolves.toBeNull();
      return 'done';
    });
    expect(result).toBe('done');
  });
});
