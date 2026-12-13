import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    connection: { findUnique: vi.fn() },
    workflowTemplate: { findUnique: vi.fn() },
  },
}));
vi.mock('./agentResolver.js', () => ({ fetchActiveAgent: vi.fn() }));

import { prisma } from '@auto-swe/shared/db';
import { _resetKeyCacheForTests, encryptSecret } from '@auto-swe/shared/lib/crypto';
import { sealMcpHeaders } from '@auto-swe/shared/lib/mcpHeaders';
import { QODO_READ_TOOLS } from '@auto-swe/shared/lib/qodoConnection';
import { fetchActiveAgent } from './agentResolver.js';
import {
  mcpUrlForConnection,
  resolveAgentMcpBinding,
  resolveAgentMcpUrl,
} from './mcpConnection.js';

const findUnique = vi.mocked(prisma.connection.findUnique);
const findTemplate = vi.mocked(prisma.workflowTemplate.findUnique);
const mockedFetchActiveAgent = vi.mocked(fetchActiveAgent);

const mcpConn = (over: Record<string, unknown> = {}) => ({
  config: { url: 'https://mcp.example.com/mcp' },
  isActive: true,
  type: 'mcp',
  ...over,
});

describe('mcpUrlForConnection', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns null for a null id without querying', async () => {
    expect(await mcpUrlForConnection(null)).toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('returns the url for an active mcp connection with no timeout overrides', async () => {
    findUnique.mockResolvedValue(mcpConn() as never);
    expect(await mcpUrlForConnection('c1')).toEqual({ url: 'https://mcp.example.com/mcp' });
  });

  it('returns listTimeoutMs / callTimeoutMs when set on config', async () => {
    findUnique.mockResolvedValue(
      mcpConn({
        config: {
          callTimeoutMs: 5000,
          listTimeoutMs: 2500,
          url: 'https://mcp.example.com/mcp',
        },
      }) as never
    );
    expect(await mcpUrlForConnection('c1')).toEqual({
      callTimeoutMs: 5000,
      listTimeoutMs: 2500,
      url: 'https://mcp.example.com/mcp',
    });
  });

  describe('tool allowlist and result screening', () => {
    const config = (extra: Record<string, unknown>) =>
      mcpConn({ config: { url: 'https://mcp.example.com/mcp', ...extra } }) as never;

    it('reads a stored allowlist, and leaves an ordinary connection unscreened', async () => {
      findUnique.mockResolvedValue(config({ allowedTools: ['a'] }));
      expect(await mcpUrlForConnection('c1')).toEqual({
        allowedTools: ['a'],
        url: 'https://mcp.example.com/mcp',
      });
    });

    it('resolves a malformed allowlist to an empty one (fail closed)', async () => {
      findUnique.mockResolvedValue(config({ allowedTools: 'rules-search' }));
      expect((await mcpUrlForConnection('c1'))?.allowedTools).toEqual([]);
    });

    it('defaults a qodo connection with no list to the read tools and screens its results', async () => {
      findUnique.mockResolvedValue(config({ integration: 'qodo' }));
      const target = await mcpUrlForConnection('c1');
      expect(target?.allowedTools).toEqual(QODO_READ_TOOLS);
      expect(target?.scanResults).toBe(true);
    });

    it('screens results when a connection opts in', async () => {
      findUnique.mockResolvedValue(config({ scanResults: true }));
      const target = await mcpUrlForConnection('c1');
      expect(target?.scanResults).toBe(true);
      expect(target?.allowedTools).toBeUndefined();
    });
  });

  it('omits a timeout that is not a finite positive number (0, negative, NaN, non-number)', async () => {
    findUnique.mockResolvedValueOnce(
      mcpConn({ config: { callTimeoutMs: 0, url: 'https://mcp.example.com/mcp' } }) as never
    );
    expect(await mcpUrlForConnection('c1')).toEqual({ url: 'https://mcp.example.com/mcp' });

    findUnique.mockResolvedValueOnce(
      mcpConn({ config: { listTimeoutMs: -100, url: 'https://mcp.example.com/mcp' } }) as never
    );
    expect(await mcpUrlForConnection('c1')).toEqual({ url: 'https://mcp.example.com/mcp' });

    findUnique.mockResolvedValueOnce(
      mcpConn({ config: { callTimeoutMs: 'fast', url: 'https://mcp.example.com/mcp' } }) as never
    );
    expect(await mcpUrlForConnection('c1')).toEqual({ url: 'https://mcp.example.com/mcp' });

    findUnique.mockResolvedValueOnce(
      mcpConn({
        config: { listTimeoutMs: Number.NaN, url: 'https://mcp.example.com/mcp' },
      }) as never
    );
    expect(await mcpUrlForConnection('c1')).toEqual({ url: 'https://mcp.example.com/mcp' });
  });

  it('returns null when the connection is missing / inactive / not mcp / has no url', async () => {
    findUnique.mockResolvedValueOnce(null as never);
    expect(await mcpUrlForConnection('c1')).toBeNull();
    findUnique.mockResolvedValueOnce(mcpConn({ isActive: false }) as never);
    expect(await mcpUrlForConnection('c1')).toBeNull();
    findUnique.mockResolvedValueOnce(mcpConn({ type: 'git_repo' }) as never);
    expect(await mcpUrlForConnection('c1')).toBeNull();
    findUnique.mockResolvedValueOnce(mcpConn({ config: {} }) as never);
    expect(await mcpUrlForConnection('c1')).toBeNull();
  });

  it('never throws — a DB error yields null', async () => {
    findUnique.mockRejectedValueOnce(new Error('db down'));
    expect(await mcpUrlForConnection('c1')).toBeNull();
  });
});

describe('resolveAgentMcpUrl', () => {
  beforeEach(() => vi.clearAllMocks());

  const agent = (over: Record<string, unknown> = {}) =>
    ({ key: 'implementer', mcpConnectionId: 'c1', toolKeys: ['bash', 'mcp'], ...over }) as never;
  /** The run's team owns the connection unless a test says otherwise. */
  const teamCtx = { teamId: 'team-a' };
  const ownedConn = (over: Record<string, unknown> = {}) =>
    mcpConn({ shares: [], teamId: 'team-a', ...over });

  it('returns the target when the agent enables mcp and references an mcp connection', async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    findUnique.mockResolvedValue(ownedConn() as never);
    expect(await resolveAgentMcpUrl('implementer', teamCtx)).toEqual({
      url: 'https://mcp.example.com/mcp',
    });
  });

  it('carries the per-connection timeouts through to the agent resolution', async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    findUnique.mockResolvedValue(
      ownedConn({
        config: {
          callTimeoutMs: 90_000,
          listTimeoutMs: 30_000,
          url: 'https://mcp.example.com/mcp',
        },
      }) as never
    );
    expect(await resolveAgentMcpUrl('implementer', teamCtx)).toEqual({
      callTimeoutMs: 90_000,
      listTimeoutMs: 30_000,
      url: 'https://mcp.example.com/mcp',
    });
  });

  it('returns null when the agent does not enable mcp', async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent({ toolKeys: ['bash'] }));
    expect(await resolveAgentMcpUrl('implementer', teamCtx)).toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('returns null when the agent enables mcp but has no connection', async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent({ mcpConnectionId: null }));
    expect(await resolveAgentMcpUrl('implementer', teamCtx)).toBeNull();
  });

  it('never throws — a resolution error yields null', async () => {
    mockedFetchActiveAgent.mockRejectedValueOnce(new Error('config missing'));
    expect(await resolveAgentMcpUrl('implementer', teamCtx)).toBeNull();
  });
});

describe("resolveAgentMcpBinding: the run's team must reach the bound connection", () => {
  beforeEach(() => vi.clearAllMocks());

  const agent = () => ({ key: 'implementer', mcpConnectionId: 'c1', toolKeys: ['mcp'] }) as never;
  const conn = (over: Record<string, unknown> = {}) =>
    mcpConn({ shares: [], teamId: 'team-b', ...over });
  const refused = { connectionId: 'c1', kind: 'refused', reason: 'refused' };

  it("binds a connection shared with the run's team", async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    findUnique.mockResolvedValue(conn({ shares: [{ teamId: 'team-a' }] }) as never);
    expect(await resolveAgentMcpUrl('implementer', { teamId: 'team-a' })).toEqual({
      url: 'https://mcp.example.com/mcp',
    });
  });

  it("refuses another team's connection without reading its credential, and says so", async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    // Carries a token: a refusal must never get as far as decrypting it.
    findUnique.mockResolvedValue(
      conn({ apiKeyAuthTag: 'x', apiKeyCiphertext: 'x', apiKeyNonce: 'x' }) as never
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tracer = { addActivityEvent: vi.fn() };
    expect(await resolveAgentMcpBinding('implementer', { teamId: 'team-a' }, { tracer })).toEqual(
      refused
    );
    // Only the reach check read the row: the target (and its token) was never resolved.
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(tracer.addActivityEvent).toHaveBeenCalledWith({
      name: 'mcp.binding_refused',
      outputJson: { agentKey: 'implementer', connectionId: 'c1', reason: 'refused' },
    });
    expect(warn.mock.calls.flat().join(' ')).toContain('not usable by this run');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('not usable by this run'),
      expect.objectContaining({ reason: 'refused' })
    );
    warn.mockRestore();
  });

  it('yields no target for a refused binding', async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    findUnique.mockResolvedValue(conn() as never);
    expect(await resolveAgentMcpUrl('implementer', { teamId: 'team-a' })).toBeNull();
  });

  it("refuses a connection unshared from the run's team", async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    findUnique.mockResolvedValue(conn({ shares: [{ teamId: 'team-c' }] }) as never);
    expect(await resolveAgentMcpBinding('implementer', { teamId: 'team-a' })).toEqual(refused);
  });

  it("does not let a template widen the run's team", async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    findUnique.mockResolvedValue(conn() as never);
    findTemplate.mockResolvedValue({ teamId: 'team-b' } as never);
    expect(
      await resolveAgentMcpBinding('implementer', { teamId: 'team-a', workflowTemplateId: 't1' })
    ).toEqual(refused);
    expect(findTemplate).not.toHaveBeenCalled();
  });

  it('with no team, refuses for a global template', async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    findUnique.mockResolvedValue(conn() as never);
    findTemplate.mockResolvedValue({ teamId: null } as never);
    expect(await resolveAgentMcpBinding('implementer', { workflowTemplateId: 't1' })).toEqual(
      refused
    );
  });

  it("with no team, binds only what the template's own team reaches", async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    findUnique.mockResolvedValue(conn({ shares: [{ teamId: 'team-a' }] }) as never);
    findTemplate.mockResolvedValueOnce({ teamId: 'team-a' } as never);
    expect(await resolveAgentMcpUrl('implementer', { workflowTemplateId: 't1' })).toEqual({
      url: 'https://mcp.example.com/mcp',
    });
    findTemplate.mockResolvedValueOnce({ teamId: 'team-c' } as never);
    expect(await resolveAgentMcpBinding('implementer', { workflowTemplateId: 't1' })).toEqual(
      refused
    );
  });

  it('with no team, refuses when the template row is gone', async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    findUnique.mockResolvedValue(conn() as never);
    findTemplate.mockResolvedValue(null as never);
    expect(await resolveAgentMcpBinding('implementer', { workflowTemplateId: 't1' })).toEqual(
      refused
    );
  });

  it('checks the tenant the caller names, not the cascade context', async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    findUnique.mockResolvedValue(conn() as never);
    // An agent run resolves its Agent with no team; the repository's team is the tenant.
    const cascade = { orgId: 'org-1' };
    expect(
      await resolveAgentMcpUrl('implementer', cascade, { tenant: { teamId: 'team-b' } })
    ).toEqual({ url: 'https://mcp.example.com/mcp' });
    expect(
      await resolveAgentMcpBinding('implementer', cascade, { tenant: { teamId: 'team-a' } })
    ).toEqual(refused);
    expect(mockedFetchActiveAgent).toHaveBeenCalledWith('implementer', cascade);
  });

  it('refuses when nothing identifies a team', async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    findUnique.mockResolvedValue(conn() as never);
    expect(await resolveAgentMcpBinding('implementer')).toEqual(refused);
  });

  it('degrades on a failed reach check, without reading the credential', async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    findUnique.mockRejectedValueOnce(new Error('db down'));
    const tracer = { addActivityEvent: vi.fn() };
    expect(await resolveAgentMcpBinding('implementer', { teamId: 'team-b' }, { tracer })).toEqual({
      ...refused,
      reason: 'check_failed',
    });
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(tracer.addActivityEvent).toHaveBeenCalledWith({
      name: 'mcp.binding_refused',
      outputJson: { agentKey: 'implementer', connectionId: 'c1', reason: 'check_failed' },
    });
  });

  it("binds an agent run's connection only when its launcher reaches it", async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    const tracer = { addActivityEvent: vi.fn() };
    const members = (userIds: string[]) => ({
      shares: [],
      team: { memberships: userIds.map((userId) => ({ userId })) },
    });
    // The run's team owns it, but the launcher is a member of neither it nor a team it is shared with.
    findUnique.mockResolvedValueOnce(conn() as never).mockResolvedValueOnce(members([]) as never);
    expect(
      await resolveAgentMcpBinding(
        'implementer',
        { orgId: 'org-1' },
        { tenant: { launcher: { kind: 'user', userId: 'u1' }, teamId: 'team-b' }, tracer }
      )
    ).toEqual({ ...refused, reason: 'launcher_unreachable' });
    expect(tracer.addActivityEvent).toHaveBeenCalledWith({
      name: 'mcp.binding_refused',
      outputJson: { agentKey: 'implementer', connectionId: 'c1', reason: 'launcher_unreachable' },
    });
    // A member of the owning team: bound.
    findUnique
      .mockResolvedValueOnce(conn() as never)
      .mockResolvedValueOnce(members(['u1']) as never)
      .mockResolvedValueOnce(conn() as never);
    expect(
      await resolveAgentMcpUrl(
        'implementer',
        { orgId: 'org-1' },
        { tenant: { launcher: { kind: 'user', userId: 'u1' }, teamId: 'team-b' } }
      )
    ).toEqual({ url: 'https://mcp.example.com/mcp' });
    // Nobody to act for (a run with no recorded launcher): refused.
    findUnique.mockResolvedValueOnce(conn() as never);
    expect(
      await resolveAgentMcpBinding(
        'implementer',
        { orgId: 'org-1' },
        { tenant: { launcher: { kind: 'none' }, teamId: 'team-b' } }
      )
    ).toEqual({ ...refused, reason: 'launcher_unreachable' });
    // A service principal's team that owns it: bound.
    findUnique
      .mockResolvedValueOnce(conn() as never)
      .mockResolvedValueOnce({ shares: [], teamId: 'team-b' } as never)
      .mockResolvedValueOnce(conn() as never);
    expect(
      await resolveAgentMcpUrl(
        'implementer',
        { orgId: 'org-1' },
        { tenant: { launcher: { kind: 'team', teamId: 'team-b' }, teamId: 'team-b' } }
      )
    ).toEqual({ url: 'https://mcp.example.com/mcp' });
  });

  it('binds nothing, and refuses nothing, for an inactive connection', async () => {
    mockedFetchActiveAgent.mockResolvedValue(agent());
    findUnique.mockResolvedValue(conn({ isActive: false }) as never);
    expect(await resolveAgentMcpBinding('implementer', { teamId: 'team-a' })).toEqual({
      kind: 'none',
    });
  });
});

describe('mcpUrlForConnection bearer token', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CONFIG_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    _resetKeyCacheForTests();
  });

  const withToken = (token: string) => {
    const enc = encryptSecret(token);
    return mcpConn({
      apiKeyAuthTag: enc.authTag,
      apiKeyCiphertext: enc.ciphertext,
      apiKeyNonce: enc.nonce,
      apiKeyVersion: enc.keyVersion,
    });
  };

  it('has no token when the connection stores none', async () => {
    findUnique.mockResolvedValue(mcpConn() as never);
    expect((await mcpUrlForConnection('c1'))?.bearerToken).toBeUndefined();
  });

  it('decrypts the stored token for the caller', async () => {
    findUnique.mockResolvedValue(withToken('sk-secret-123') as never);
    expect((await mcpUrlForConnection('c1'))?.bearerToken).toBe('sk-secret-123');
  });

  it('keeps the token out of anything that serializes, spreads or logs the target', async () => {
    findUnique.mockResolvedValue(withToken('sk-secret-123') as never);
    const target = await mcpUrlForConnection('c1');
    expect(JSON.stringify(target)).not.toContain('sk-secret-123');
    expect(JSON.stringify({ ...target })).not.toContain('sk-secret-123');
    expect(Object.keys(target ?? {})).not.toContain('bearerToken');
    expect(JSON.stringify(Object.entries(target ?? {}))).not.toContain('sk-secret-123');
  });

  it('yields no connection, and logs no secret, when the stored token cannot be decrypted', async () => {
    const row = withToken('sk-secret-123') as unknown as { apiKeyCiphertext: Uint8Array };
    row.apiKeyCiphertext = new Uint8Array(row.apiKeyCiphertext.length);
    findUnique.mockResolvedValue(row as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await mcpUrlForConnection('c1')).toBeNull();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('sk-secret-123');
    warn.mockRestore();
  });
});

describe('mcpUrlForConnection private-network opt-in and headers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CONFIG_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    _resetKeyCacheForTests();
  });

  it('carries the allowPrivateNetwork flag only when it is exactly true', async () => {
    findUnique.mockResolvedValue(
      mcpConn({ config: { allowPrivateNetwork: true, url: 'http://10.0.0.5/mcp' } }) as never
    );
    expect((await mcpUrlForConnection('c1'))?.allowPrivateNetwork).toBe(true);
    for (const flag of ['true', 1, false, null]) {
      findUnique.mockResolvedValue(
        mcpConn({ config: { allowPrivateNetwork: flag, url: 'http://10.0.0.5/mcp' } }) as never
      );
      expect((await mcpUrlForConnection('c1'))?.allowPrivateNetwork).toBeUndefined();
    }
  });

  it('decrypts stored headers for the caller and keeps them out of anything serialised', async () => {
    findUnique.mockResolvedValue(
      mcpConn(sealMcpHeaders([{ name: 'X-Api-Key', value: 'hdr-secret-1' }])) as never
    );
    const target = await mcpUrlForConnection('c1');
    expect(target?.headers).toEqual([{ name: 'X-Api-Key', value: 'hdr-secret-1' }]);
    expect(JSON.stringify(target)).not.toContain('hdr-secret-1');
    expect(JSON.stringify({ ...target })).not.toContain('hdr-secret-1');
    expect(Object.keys(target ?? {})).not.toContain('headers');
  });

  it('yields no connection, and logs no secret, when the stored headers cannot be read', async () => {
    const sealed = sealMcpHeaders([{ name: 'X-Api-Key', value: 'hdr-secret-1' }]);
    const row = mcpConn({
      ...sealed,
      headersCiphertext: new Uint8Array(sealed.headersCiphertext.length),
    });
    findUnique.mockResolvedValue(row as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await mcpUrlForConnection('c1')).toBeNull();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('hdr-secret-1');
    warn.mockRestore();
  });
});
