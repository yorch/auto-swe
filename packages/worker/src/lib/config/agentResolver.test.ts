import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  agentFindFirst,
  cacheKeys,
  enablementFind,
  inActivity,
  persistTrace,
  profileFindMany,
  recordResolution,
  ttls,
  revisionFindMany,
  warn,
} = vi.hoisted(() => ({
  agentFindFirst: vi.fn(),
  cacheKeys: [] as string[],
  enablementFind: vi.fn(),
  inActivity: { value: false },
  persistTrace: vi.fn(async () => undefined),
  profileFindMany: vi.fn(),
  recordResolution: vi.fn(async () => undefined),
  revisionFindMany: vi.fn(),
  ttls: [] as number[],
  warn: vi.fn(),
}));
vi.mock('@temporalio/activity', () => ({
  asyncLocalStorage: { getStore: () => (inActivity.value ? {} : undefined) },
}));
vi.mock('../activityContext.js', () => ({ persistActivityTrace: persistTrace }));
vi.mock('../activityLog.js', () => ({ logWarn: warn }));
vi.mock('./agentResolutions.js', () => ({ recordAgentResolution: recordResolution }));
vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    agent: { findFirst: agentFindFirst },
    harnessProfile: { findMany: profileFindMany },
    pluginEnablement: { findMany: enablementFind },
    skillRevision: { findMany: revisionFindMany },
  },
}));

// Pass-through cache so resolution isn't memoized across cases; records the
// keys so a test can assert what would (not) collide within the TTL, and the
// TTL each result would be stored under.
vi.mock('@auto-swe/shared/config/cache', () => ({
  configCacheTtlMs: () => 30_000,
  fallThroughCacheTtlMs: () => 5_000,
  withCache: async (k: string, ttl: number | ((v: unknown) => number), fn: () => unknown) => {
    cacheKeys.push(k);
    const value = await fn();
    ttls.push(typeof ttl === 'function' ? ttl(value) : ttl);
    return value;
  },
}));

vi.mock('@auto-swe/shared/lib/modelSpec', () => ({
  parseProviderModelSpec: (spec: string) => {
    const [provider = '', modelId = ''] = spec.split('/');
    if (!provider || !modelId) {
      throw new Error(`Invalid model spec '${spec}'.`);
    }
    return { modelId, provider };
  },
}));

vi.mock('./resolver.js', () => ({
  ConfigMissingError: class ConfigMissingError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'ConfigMissingError';
    }
  },
  resolvePinnedCredential: vi.fn(),
  resolveProviderCredential: vi.fn().mockResolvedValue({
    apiBase: undefined,
    apiKey: 'sk-cred',
    fellThrough: false,
    scope: 'GLOBAL',
  }),
}));

import {
  resolveAgent,
  resolveAgentProfileBinding,
  resolveAgentRuntimeChoice,
  withModelOverride,
} from './agentResolver.js';
import {
  ConfigMissingError,
  resolvePinnedCredential,
  resolveProviderCredential,
} from './resolver.js';

const mockedResolveCred = vi.mocked(resolveProviderCredential);
const mockedPinnedCred = vi.mocked(resolvePinnedCredential);

function skillRef(name: string, sortOrder: number) {
  return {
    skill: {
      currentRevision: 1,
      description: `${name} desc`,
      id: `sk-${name}`,
      isActive: true,
      isVerified: true,
      name,
      promptText: `PROMPT_${name}`,
    },
    sortOrder,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: test row factory
function agentRow(overrides: Record<string, any> = {}) {
  return {
    credentialId: null,
    description: 'd',
    harnessProfiles: [],
    id: 'a-1',
    inheritsModelFrom: null,
    isActive: true,
    isBuiltIn: true,
    isVerified: true,
    key: 'reviewer',
    modelSpec: 'anthropic/claude-opus-4-8',
    origin: 'swe-starter',
    runtime: null,
    scope: 'GLOBAL',
    skillRefs: [],
    systemPrompt: null,
    teamId: null,
    toolKeys: null,
    version: 1,
    workflowTemplateId: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedResolveCred.mockResolvedValue({
    apiBase: undefined,
    apiKey: 'sk-cred',
    fellThrough: false,
    scope: 'GLOBAL',
  });
});

describe('resolveAgent — reads from the Agent entity', () => {
  it('resolves model + skills + tools from the Agent row', async () => {
    agentFindFirst.mockResolvedValue(
      agentRow({
        skillRefs: [skillRef('a', 0), skillRef('b', 1)],
        systemPrompt: 'SYS',
        toolKeys: ['readFile', 'bash'],
      })
    );

    const r = await resolveAgent('reviewer');

    expect(r.model).toEqual({
      apiBase: undefined,
      apiKey: 'sk-cred',
      credentialFellThrough: false,
      credentialScope: 'GLOBAL',
      reasoning: null,
      scope: 'GLOBAL',
      spec: 'anthropic/claude-opus-4-8',
      systemPrompt: 'SYS',
    });
    expect(r.skills.map((s) => s.name)).toEqual(['a', 'b']);
    expect(r.toolKeys).toEqual(['readFile', 'bash']);
    expect(r.version).toBe(1);
    expect(mockedResolveCred).toHaveBeenCalledWith('anthropic', undefined);
  });

  it('returns null toolKeys when the column is null', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ toolKeys: null }));
    const r = await resolveAgent('reviewer');
    expect(r.toolKeys).toBeNull();
  });

  it('filters inactive skills out of skillRefs', async () => {
    const ref = skillRef('x', 0);
    ref.skill.isActive = false;
    agentFindFirst.mockResolvedValue(agentRow({ skillRefs: [ref] }));
    const r = await resolveAgent('reviewer');
    expect(r.skills).toEqual([]);
  });
});

describe('resolveAgent — model inheritance', () => {
  it('chases inheritsModelFrom to the parent agent that carries the modelSpec', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) => {
      if (args.where.key === 'securityReviewer') {
        return agentRow({
          inheritsModelFrom: 'reviewer',
          key: 'securityReviewer',
          modelSpec: null,
          skillRefs: [skillRef('sec', 0)],
        });
      }
      return agentRow({ key: 'reviewer', modelSpec: 'anthropic/claude-opus-4-8' });
    });

    const r = await resolveAgent('securityReviewer');

    expect(r.model.spec).toBe('anthropic/claude-opus-4-8');
    expect(r.skills.map((s) => s.name)).toEqual(['sec']); // sub-role's own skills
    expect(mockedResolveCred).toHaveBeenCalledWith('anthropic', undefined);
  });

  it('reports the chain it walked and records each parent beside the agent', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) =>
      args.where.key === 'securityReviewer'
        ? agentRow({
            id: 'sec-row',
            inheritsModelFrom: 'reviewer',
            key: 'securityReviewer',
            modelSpec: null,
            version: 3,
          })
        : agentRow({ id: 'rev-row', key: 'reviewer', version: 5 })
    );
    const r = await resolveAgent('securityReviewer');
    expect(r.modelChain).toEqual([{ id: 'rev-row', key: 'reviewer', scope: 'GLOBAL', version: 5 }]);
    expect(recordResolution.mock.calls).toEqual([
      ['securityReviewer', { id: 'sec-row', scope: 'GLOBAL', version: 3 }],
      ['reviewer', { id: 'rev-row', scope: 'GLOBAL', version: 5 }],
    ]);
  });

  it('records no parent for an agent that carries its own model', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ id: 'rev-row' }));
    const r = await resolveAgent('reviewer');
    expect(r.modelChain).toEqual([]);
    expect(recordResolution.mock.calls).toEqual([
      ['reviewer', { id: 'rev-row', scope: 'GLOBAL', version: 1 }],
    ]);
  });

  it('throws ConfigMissingError when the inherited parent is missing', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) =>
      args.where.key === 'securityReviewer'
        ? agentRow({ inheritsModelFrom: 'reviewer', key: 'securityReviewer', modelSpec: null })
        : null
    );
    await expect(resolveAgent('securityReviewer')).rejects.toThrow(ConfigMissingError);
  });
});

describe('resolveAgent — credential scope', () => {
  it.each(['TEAM', 'ORGANIZATION', 'GLOBAL'] as const)(
    'carries the %s scope of the cascade credential into the model',
    async (scope) => {
      agentFindFirst.mockResolvedValue(agentRow());
      mockedResolveCred.mockResolvedValue({
        apiBase: 'https://team.example.com',
        apiKey: 'sk-x',
        fellThrough: false,
        scope,
      });
      const r = await resolveAgent('reviewer');
      expect(r.model.credentialScope).toBe(scope);
      expect(r.model.apiBase).toBe('https://team.example.com');
    }
  );
});

describe('resolveAgent — pinned credential', () => {
  it('calls the model with the pinned credential instead of the provider cascade', async () => {
    agentFindFirst.mockResolvedValue(
      agentRow({ credentialId: 'cred-pin', modelSpec: 'openrouter/openai/gpt-6-luna' })
    );
    mockedPinnedCred.mockResolvedValue({
      apiBase: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-pinned',
      ok: true,
      scope: 'TEAM',
    });
    const ctx = { teamId: 't-1' };

    const r = await resolveAgent('reviewer', ctx);

    expect(r.model.apiKey).toBe('sk-pinned');
    expect(r.model.apiBase).toBe('https://openrouter.ai/api/v1');
    expect(r.model.credentialScope).toBe('TEAM');
    expect(mockedPinnedCred).toHaveBeenCalledWith('cred-pin', 'openrouter', ctx);
    expect(mockedResolveCred).not.toHaveBeenCalled();
  });

  it('takes the pin of the row the model was inherited from', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) =>
      args.where.key === 'securityReviewer'
        ? agentRow({ inheritsModelFrom: 'reviewer', key: 'securityReviewer', modelSpec: null })
        : agentRow({ credentialId: 'cred-parent', key: 'reviewer' })
    );
    mockedPinnedCred.mockResolvedValue({ apiKey: 'sk-parent', ok: true, scope: 'GLOBAL' });

    const r = await resolveAgent('securityReviewer');

    expect(r.model.apiKey).toBe('sk-parent');
    expect(mockedPinnedCred).toHaveBeenCalledWith('cred-parent', 'anthropic', undefined);
  });

  it('lets a persona’s own pin win over its parent’s', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) =>
      args.where.key === 'securityReviewer'
        ? agentRow({
            credentialId: 'cred-own',
            inheritsModelFrom: 'reviewer',
            key: 'securityReviewer',
            modelSpec: null,
          })
        : agentRow({ credentialId: 'cred-parent', key: 'reviewer' })
    );
    mockedPinnedCred.mockResolvedValue({ apiKey: 'sk-own', ok: true, scope: 'GLOBAL' });

    await resolveAgent('securityReviewer');

    expect(mockedPinnedCred).toHaveBeenCalledWith('cred-own', 'anthropic', undefined);
  });

  it.each(['missing', 'provider-mismatch', 'out-of-scope'] as const)(
    'falls back to the cascade, with a warning, when the pin is %s',
    async (reason) => {
      agentFindFirst.mockResolvedValue(agentRow({ credentialId: 'cred-pin' }));
      mockedPinnedCred.mockResolvedValue({ ok: false, reason });

      const r = await resolveAgent('reviewer');

      expect(r.model.apiKey).toBe('sk-cred');
      expect(mockedResolveCred).toHaveBeenCalledWith('anthropic', undefined);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('credential pin not usable'),
        expect.objectContaining({ credentialId: 'cred-pin', reason })
      );
    }
  );

  it('does not look up a pin when the agent has none', async () => {
    agentFindFirst.mockResolvedValue(agentRow());
    await resolveAgent('reviewer');
    expect(mockedPinnedCred).not.toHaveBeenCalled();
  });
});

describe('resolveAgent — missing agent', () => {
  it('throws ConfigMissingError when no Agent row exists', async () => {
    agentFindFirst.mockResolvedValue(null);
    await expect(resolveAgent('nope')).rejects.toThrow(ConfigMissingError);
  });

  it('throws ConfigMissingError when the agent has no model and no inheritance', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ inheritsModelFrom: null, modelSpec: null }));
    await expect(resolveAgent('reviewer')).rejects.toThrow(ConfigMissingError);
  });
});

describe('resolveAgent — run-start version pin', () => {
  it('queries the pinned version from ctx.agentVersions', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    let capturedWhere: any;
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) => {
      capturedWhere = args.where;
      return agentRow({ version: 2 });
    });

    const r = await resolveAgent('reviewer', { agentVersions: { reviewer: 2 } });
    expect(capturedWhere).toMatchObject({ key: 'reviewer', scope: 'GLOBAL', version: 2 });
    expect(r.version).toBe(2);
  });

  it('does not apply the GLOBAL pin to a scoped override (TEAM v1 + GLOBAL v2, pin 2)', async () => {
    // The pin is snapshotted from the GLOBAL lineage; a TEAM row numbered v1
    // is a different lineage, not an older version. Filtering the TEAM query
    // by version=2 found nothing and silently fell through to GLOBAL.
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    const wheres: any[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) => {
      wheres.push(args.where);
      if (args.where.scope === 'TEAM') {
        return args.where.version === undefined
          ? agentRow({ scope: 'TEAM', teamId: 't1', version: 1 })
          : null;
      }
      return agentRow({ version: 2 });
    });

    const r = await resolveAgent('reviewer', { agentVersions: { reviewer: 2 }, teamId: 't1' });
    expect(r.model.scope).toBe('TEAM');
    expect(r.version).toBe(1);
    expect(wheres.find((w) => w.scope === 'TEAM')).not.toHaveProperty('version');
  });

  it('still freezes a run that falls through to GLOBAL at the pinned version', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    const wheres: any[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) => {
      wheres.push(args.where);
      return args.where.scope === 'GLOBAL' ? agentRow({ version: 2 }) : null;
    });
    const r = await resolveAgent('reviewer', { agentVersions: { reviewer: 2 }, teamId: 't1' });
    expect(r.version).toBe(2);
    expect(wheres.find((w) => w.scope === 'GLOBAL')).toMatchObject({ version: 2 });
  });
});

describe('resolveAgent — run-start skill revision pin', () => {
  // The skill was edited after the run began: live text is revision 3, the run
  // pinned revision 1.
  function editedSkillRef() {
    const ref = skillRef('tdd', 0);
    ref.skill.currentRevision = 3;
    ref.skill.promptText = 'PROMPT_tdd (edited mid-run)';
    ref.skill.description = 'tdd desc (edited)';
    return ref;
  }

  it('reads the pinned revision text even though the skill was edited since', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ skillRefs: [editedSkillRef()] }));
    revisionFindMany.mockResolvedValue([
      { description: 'tdd desc', promptText: 'PROMPT_tdd', revision: 1, skillId: 'sk-tdd' },
    ]);

    const r = await resolveAgent('reviewer', { skillRevisions: { 'sk-tdd': 1 } });

    expect(r.skills).toEqual([
      expect.objectContaining({
        description: 'tdd desc',
        // A pinned older revision is never reported as verified.
        isVerified: false,
        promptText: 'PROMPT_tdd',
      }),
    ]);
    expect(revisionFindMany.mock.calls[0]?.[0].where).toEqual({
      OR: [{ revision: 1, skillId: 'sk-tdd' }],
    });
  });

  it('reads the current revision when the run has no pin', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ skillRefs: [editedSkillRef()] }));

    const r = await resolveAgent('reviewer');

    expect(r.skills[0]?.promptText).toBe('PROMPT_tdd (edited mid-run)');
    expect(revisionFindMany).not.toHaveBeenCalled();
  });

  it('uses the live row (no query) when the pin is the current revision', async () => {
    const ref = skillRef('tdd', 0);
    agentFindFirst.mockResolvedValue(agentRow({ skillRefs: [ref] }));

    const r = await resolveAgent('reviewer', { skillRevisions: { 'sk-tdd': 1 } });

    expect(r.skills[0]).toMatchObject({ isVerified: true, promptText: 'PROMPT_tdd' });
    expect(revisionFindMany).not.toHaveBeenCalled();
  });

  it('resolves a skill the pin map does not name at its current revision', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ skillRefs: [editedSkillRef()] }));

    const r = await resolveAgent('reviewer', { skillRevisions: { 'sk-other': 1 } });

    expect(r.skills[0]?.promptText).toBe('PROMPT_tdd (edited mid-run)');
  });

  it('falls back to the live text when the pinned revision row is missing, and says so', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ skillRefs: [editedSkillRef()] }));
    revisionFindMany.mockResolvedValue([]);

    const r = await resolveAgent('reviewer', { skillRevisions: { 'sk-tdd': 1 } });

    expect(r.skills[0]?.promptText).toBe('PROMPT_tdd (edited mid-run)');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('pinned skill revision missing'), {
      missing: [{ currentRevision: 3, pinnedRevision: 1, skillId: 'sk-tdd' }],
    });
    // Outside an activity there is no run to attach a trace event to.
    expect(persistTrace).not.toHaveBeenCalled();
  });

  it('also records a trace event when it happens inside an activity', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ skillRefs: [editedSkillRef()] }));
    revisionFindMany.mockResolvedValue([]);
    inActivity.value = true;
    try {
      await resolveAgent('reviewer', { skillRevisions: { 'sk-tdd': 1 } });
    } finally {
      inActivity.value = false;
    }
    expect(persistTrace).toHaveBeenCalledTimes(1);
  });

  it('keys the cache on the skill pins so two pins never share an entry', async () => {
    agentFindFirst.mockResolvedValue(agentRow());
    cacheKeys.length = 0;
    await resolveAgent('reviewer', { skillRevisions: { 'sk-tdd': 1 } });
    await resolveAgent('reviewer', { skillRevisions: { 'sk-tdd': 2 } });
    await resolveAgent('reviewer', { skillRevisions: { 'sk-tdd': 1 } });
    expect(cacheKeys[0]).not.toBe(cacheKeys[1]);
    expect(cacheKeys[0]).toBe(cacheKeys[2]);
  });
});

describe('resolveAgent — imported skill provenance', () => {
  function importedRef(source: { owner: string; repo: string } | null) {
    const ref = skillRef('ext', 0) as ReturnType<typeof skillRef> & {
      skill: Record<string, unknown>;
    };
    ref.skill.sourcePath = 'skills/ext';
    ref.skill.source = source;
    return ref;
  }

  it('labels a skill whose revision came from a source with owner/repo@sha7', async () => {
    agentFindFirst.mockResolvedValue(
      agentRow({ skillRefs: [importedRef({ owner: 'acme', repo: 'skills' })] })
    );
    revisionFindMany.mockResolvedValue([{ skillId: 'sk-ext', sourceSha: '0123456789abcdef' }]);

    const r = await resolveAgent('reviewer');

    expect(r.skills[0]?.provenance).toBe('external: acme/skills@0123456');
    expect(revisionFindMany.mock.calls[0]?.[0].where).toEqual({
      OR: [{ revision: 1, skillId: 'sk-ext' }],
    });
  });

  it('keeps the label, without the repository, once the source is deleted', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ skillRefs: [importedRef(null)] }));
    revisionFindMany.mockResolvedValue([{ skillId: 'sk-ext', sourceSha: '0123456789abcdef' }]);

    expect((await resolveAgent('reviewer')).skills[0]?.provenance).toBe('external@0123456');
  });

  it('drops the label once a hand edit cut a revision with no source sha', async () => {
    agentFindFirst.mockResolvedValue(
      agentRow({ skillRefs: [importedRef({ owner: 'acme', repo: 'skills' })] })
    );
    revisionFindMany.mockResolvedValue([{ skillId: 'sk-ext', sourceSha: null }]);

    expect((await resolveAgent('reviewer')).skills[0]?.provenance).toBeUndefined();
  });

  it('reads the sha of the revision a run pinned, not the current one', async () => {
    const ref = importedRef({ owner: 'acme', repo: 'skills' });
    ref.skill.currentRevision = 2;
    agentFindFirst.mockResolvedValue(agentRow({ skillRefs: [ref] }));
    revisionFindMany.mockImplementation(async ({ select }: { select: Record<string, boolean> }) =>
      select.sourceSha
        ? [{ skillId: 'sk-ext', sourceSha: 'aaaaaaa1111111' }]
        : [{ description: 'old', promptText: 'old text', revision: 1, skillId: 'sk-ext' }]
    );

    const r = await resolveAgent('reviewer', { skillRevisions: { 'sk-ext': 1 } });

    const shaQuery = revisionFindMany.mock.calls.find((c) => c[0].select.sourceSha)?.[0];
    expect(shaQuery.where).toEqual({ OR: [{ revision: 1, skillId: 'sk-ext' }] });
    expect(r.skills[0]).toMatchObject({ provenance: 'external: acme/skills@aaaaaaa' });
  });

  it('runs no extra query when no skill is imported', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ skillRefs: [skillRef('plain', 0)] }));

    const r = await resolveAgent('reviewer');

    expect(r.skills[0]?.provenance).toBeUndefined();
    expect(revisionFindMany).not.toHaveBeenCalled();
  });
});

describe('resolveAgent — a row named by id (a follow-up’s recorded row)', () => {
  it('resolves the named row first, only at GLOBAL or the ctx’s own scopes', async () => {
    agentFindFirst.mockResolvedValueOnce(
      agentRow({ id: 'org-row', orgId: 'o1', scope: 'ORGANIZATION', version: 2 })
    );
    const r = await resolveAgent('reviewer', {
      agentRowIds: { reviewer: 'org-row' },
      agentVersions: { reviewer: 7 },
      orgId: 'o1',
    });
    expect(r).toMatchObject({ id: 'org-row', scope: 'ORGANIZATION', version: 2 });
    expect(agentFindFirst.mock.calls[0]?.[0].where).toEqual({
      id: 'org-row',
      isActive: true,
      key: 'reviewer',
      OR: [{ scope: 'GLOBAL' }, { orgId: 'o1', scope: 'ORGANIZATION' }],
    });
    // Answered by the named row: no cascade tier was consulted.
    expect(agentFindFirst).toHaveBeenCalledTimes(1);
  });

  it('never reaches a row of another organization: the cascade answers instead', async () => {
    // The named row belongs to org o2, so the id tier's scope filter (org o1) finds nothing.
    agentFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(agentRow({ id: 'global-row', version: 7 }));
    const r = await resolveAgent('reviewer', {
      agentRowIds: { reviewer: 'other-org-row' },
      agentVersions: { reviewer: 7 },
      orgId: 'o1',
    });
    expect(r).toMatchObject({ id: 'global-row', version: 7 });
    expect(agentFindFirst.mock.calls.map((c) => c[0].where)).toEqual([
      {
        id: 'other-org-row',
        isActive: true,
        key: 'reviewer',
        OR: [{ scope: 'GLOBAL' }, { orgId: 'o1', scope: 'ORGANIZATION' }],
      },
      { isActive: true, key: 'reviewer', orgId: 'o1', scope: 'ORGANIZATION' },
      { isActive: true, key: 'reviewer', scope: 'GLOBAL', version: 7 },
    ]);
  });

  it('names no TEAM, channel or template row unless the ctx carries that tenancy', async () => {
    agentFindFirst.mockResolvedValueOnce(agentRow({ id: 'r' }));
    await resolveAgent('reviewer', { agentRowIds: { reviewer: 'r' } });
    expect(agentFindFirst.mock.calls[0]?.[0].where.OR).toEqual([{ scope: 'GLOBAL' }]);
  });

  it('applies only to its own key: a parent on the model chain resolves through the cascade', async () => {
    agentFindFirst
      .mockResolvedValueOnce(
        agentRow({ id: 'child-row', inheritsModelFrom: 'reviewer', key: 'sec', modelSpec: null })
      )
      .mockResolvedValueOnce(agentRow({ id: 'parent-row' }));
    const r = await resolveAgent('sec', { agentRowIds: { sec: 'child-row' } });
    expect(r.model.spec).toBe('anthropic/claude-opus-4-8');
    expect(agentFindFirst.mock.calls[1]?.[0].where).toEqual({
      isActive: true,
      key: 'reviewer',
      scope: 'GLOBAL',
    });
  });

  it('resolves a parent named by id too, within the same tenancy', async () => {
    agentFindFirst
      .mockResolvedValueOnce(
        agentRow({ id: 'child-row', inheritsModelFrom: 'reviewer', key: 'sec', modelSpec: null })
      )
      .mockResolvedValueOnce(agentRow({ id: 'parent-row', scope: 'ORGANIZATION' }));
    const r = await resolveAgent('sec', {
      agentRowIds: { reviewer: 'parent-row', sec: 'child-row' },
      orgId: 'o1',
    });
    expect(agentFindFirst.mock.calls[1]?.[0].where).toEqual({
      id: 'parent-row',
      isActive: true,
      key: 'reviewer',
      OR: [{ scope: 'GLOBAL' }, { orgId: 'o1', scope: 'ORGANIZATION' }],
    });
    expect(r.modelChain).toEqual([
      { id: 'parent-row', key: 'reviewer', scope: 'ORGANIZATION', version: 1 },
    ]);
  });

  it('is part of the cache key', async () => {
    agentFindFirst.mockResolvedValue(agentRow());
    cacheKeys.length = 0;
    await resolveAgent('reviewer', { orgId: 'o1' });
    await resolveAgent('reviewer', { agentRowIds: { reviewer: 'org-row' }, orgId: 'o1' });
    expect(new Set(cacheKeys).size).toBe(2);
  });
});

describe('resolveAgent — cache key', () => {
  it('keys on the whole pin map so inheritsModelFrom arms do not share an entry', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) =>
      args.where.key === 'securityReviewer'
        ? agentRow({ inheritsModelFrom: 'reviewer', key: 'securityReviewer', modelSpec: null })
        : agentRow({ key: 'reviewer', version: args.where.version ?? 1 })
    );
    cacheKeys.length = 0;
    await resolveAgent('securityReviewer', { agentVersions: { reviewer: 2, securityReviewer: 1 } });
    await resolveAgent('securityReviewer', { agentVersions: { reviewer: 3, securityReviewer: 1 } });
    // Same child pin, different parent pin → different entries.
    expect(cacheKeys[0]).not.toBe(cacheKeys[1]);

    // Insertion order of the pin map must not split the cache.
    cacheKeys.length = 0;
    await resolveAgent('securityReviewer', { agentVersions: { reviewer: 2, securityReviewer: 1 } });
    await resolveAgent('securityReviewer', { agentVersions: { reviewer: 2, securityReviewer: 1 } });
    expect(cacheKeys[0]).toBe(cacheKeys[1]);
  });
});

describe('resolveAgent — cross-scope fall-through is cached briefly', () => {
  beforeEach(() => {
    ttls.length = 0;
  });

  it('stores a TEAM lookup that landed on GLOBAL under the short fall-through TTL', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) =>
      args.where.scope === 'GLOBAL' ? agentRow() : null
    );
    const r = await resolveAgent('reviewer', { teamId: 't1' });
    expect(r.model.scope).toBe('GLOBAL');
    expect(ttls).toEqual([5_000]);
  });

  it('stores a lookup the requested scope itself answered under the full TTL', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) =>
      args.where.scope === 'TEAM' ? agentRow({ scope: 'TEAM' }) : agentRow()
    );
    await resolveAgent('reviewer', { teamId: 't1' });
    expect(ttls).toEqual([30_000]);
  });

  it('stores a TEAM agent row over a fallen-through credential under the short TTL', async () => {
    mockedResolveCred.mockResolvedValueOnce({
      apiBase: undefined,
      apiKey: 'sk-global',
      fellThrough: true,
      scope: 'GLOBAL',
    });
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) =>
      args.where.scope === 'TEAM' ? agentRow({ scope: 'TEAM' }) : agentRow()
    );
    const r = await resolveAgent('reviewer', { teamId: 't1' });
    expect(r.model.scope).toBe('TEAM');
    expect(ttls).toEqual([5_000]);
  });

  it('stores a GLOBAL-only lookup under the full TTL', async () => {
    agentFindFirst.mockResolvedValue(agentRow());
    await resolveAgent('reviewer');
    expect(ttls).toEqual([30_000]);
  });
});

describe('resolveAgent — scope cascade', () => {
  it('prefers a TEAM Agent row over GLOBAL', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) =>
      args.where.scope === 'TEAM' ? agentRow({ scope: 'TEAM', version: 7 }) : agentRow()
    );
    const r = await resolveAgent('reviewer', { teamId: 't1' });
    expect(r.version).toBe(7);
  });

  it('prefers an ORGANIZATION row over GLOBAL when no TEAM row exists (P5)', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) => {
      if (args.where.scope === 'TEAM') {
        return null;
      }
      if (args.where.scope === 'ORGANIZATION') {
        return agentRow({ orgId: 'o1', scope: 'ORGANIZATION', version: 5 });
      }
      return agentRow();
    });
    const r = await resolveAgent('reviewer', { orgId: 'o1', teamId: 't1' });
    expect(r.model.scope).toBe('ORGANIZATION');
    expect(r.version).toBe(5);
  });

  it('TEAM wins over ORGANIZATION which wins over GLOBAL (P5)', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) => {
      if (args.where.scope === 'TEAM') {
        return agentRow({ scope: 'TEAM', version: 9 });
      }
      if (args.where.scope === 'ORGANIZATION') {
        return agentRow({ orgId: 'o1', scope: 'ORGANIZATION', version: 5 });
      }
      return agentRow();
    });
    const r = await resolveAgent('reviewer', { orgId: 'o1', teamId: 't1' });
    expect(r.version).toBe(9); // TEAM is most specific
  });

  it('falls through ORGANIZATION to GLOBAL when no org row exists (P5)', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) =>
      args.where.scope === 'GLOBAL' ? agentRow({ version: 1 }) : null
    );
    const r = await resolveAgent('reviewer', { orgId: 'o1', teamId: 't1' });
    expect(r.model.scope).toBe('GLOBAL');
    expect(r.version).toBe(1);
  });
});

describe('resolveAgent — harness profile', () => {
  it('reads the version’s own profile name, and null as none', async () => {
    agentFindFirst.mockResolvedValueOnce(
      agentRow({ harnessProfiles: ['kit'], runtime: 'claude-code' })
    );
    expect((await resolveAgent('reviewer')).harnessProfiles).toEqual(['kit']);
    agentFindFirst.mockResolvedValueOnce(agentRow({ key: 'planner' }));
    expect((await resolveAgent('planner')).harnessProfiles).toEqual([]);
  });

  it('does not inherit the profile along inheritsModelFrom, though the runtime is', async () => {
    agentFindFirst.mockImplementation(async ({ where }: { where: { key: string } }) =>
      where.key === 'ciFixer'
        ? agentRow({ inheritsModelFrom: 'implementer', key: 'ciFixer', modelSpec: null })
        : agentRow({ harnessProfiles: ['kit'], key: 'implementer', runtime: 'claude-code' })
    );
    const r = await resolveAgent('ciFixer');
    expect(r.runtime).toBe('claude-code');
    expect(r.harnessProfiles).toEqual([]);
  });

  it('resolveAgentProfileBinding reads the pinned version’s bindings and scope without binding a model', async () => {
    agentFindFirst.mockResolvedValueOnce(
      agentRow({ harnessProfiles: ['kit', 'ops'], key: 'implementer', scope: 'TEAM', teamId: 't1' })
    );
    expect(
      await resolveAgentProfileBinding('implementer', { agentVersions: { implementer: 3 } })
    ).toMatchObject({ harnessProfiles: ['kit', 'ops'], scope: 'TEAM', teamId: 't1' });
    expect(agentFindFirst.mock.calls.at(-1)?.[0].where).toMatchObject({ version: 3 });
    agentFindFirst.mockResolvedValue(null);
    await expect(resolveAgentProfileBinding('nope')).rejects.toThrow(/No active Agent/);
  });
});

describe('resolveAgent — adversary pairing', () => {
  it('reads the version’s own pairing, and an absent one as null', async () => {
    agentFindFirst.mockResolvedValueOnce(
      agentRow({ adversaryKey: 'adversarialReviewer', adversaryRounds: 3, key: 'docsMaintainer' })
    );
    expect(await resolveAgent('docsMaintainer')).toMatchObject({
      adversaryKey: 'adversarialReviewer',
      adversaryRounds: 3,
    });
    agentFindFirst.mockResolvedValueOnce(agentRow({ key: 'planner' }));
    expect(await resolveAgent('planner')).toMatchObject({
      adversaryKey: null,
      adversaryRounds: null,
    });
  });

  it('does not inherit the pairing along inheritsModelFrom', async () => {
    agentFindFirst.mockImplementation(async ({ where }: { where: { key: string } }) =>
      where.key === 'ciFixer'
        ? agentRow({ inheritsModelFrom: 'implementer', key: 'ciFixer', modelSpec: null })
        : agentRow({ adversaryKey: 'adversarialReviewer', adversaryRounds: 2, key: 'implementer' })
    );
    const r = await resolveAgent('ciFixer');
    expect(r.adversaryKey).toBeNull();
    expect(r.adversaryRounds).toBeNull();
  });
});

describe('resolveAgent — runtime', () => {
  it('reads the row’s own runtime, and null as no opinion', async () => {
    agentFindFirst.mockResolvedValueOnce(agentRow({ runtime: 'claude-code' }));
    expect((await resolveAgent('reviewer')).runtime).toBe('claude-code');
    agentFindFirst.mockResolvedValueOnce(agentRow());
    expect((await resolveAgent('reviewer')).runtime).toBeNull();
  });

  it('inherits the runtime along inheritsModelFrom, as the model is', async () => {
    agentFindFirst.mockImplementation(async ({ where }: { where: { key: string } }) =>
      where.key === 'ciFixer'
        ? agentRow({ inheritsModelFrom: 'implementer', key: 'ciFixer', modelSpec: null })
        : agentRow({ key: 'implementer', runtime: 'claude-code' })
    );
    const r = await resolveAgent('ciFixer');
    expect(r.runtime).toBe('claude-code');
    expect(r.model.spec).toBe('anthropic/claude-opus-4-8');
  });

  it('lets a persona’s own runtime win over its parent’s', async () => {
    agentFindFirst.mockImplementation(async ({ where }: { where: { key: string } }) =>
      where.key === 'ciFixer'
        ? agentRow({
            inheritsModelFrom: 'implementer',
            key: 'ciFixer',
            modelSpec: null,
            runtime: 'mastra',
          })
        : agentRow({ key: 'implementer', runtime: 'claude-code' })
    );
    expect((await resolveAgent('ciFixer')).runtime).toBe('mastra');
  });

  it('does not inherit from a parent when the row carries its own model', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ inheritsModelFrom: 'implementer' }));
    expect((await resolveAgent('reviewer')).runtime).toBeNull();
    expect(agentFindFirst).toHaveBeenCalledTimes(1);
  });

  it('reads an unknown runtime as no opinion, with a warning', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ runtime: 'something-else' }));
    expect((await resolveAgent('reviewer')).runtime).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      'agent has an unknown runtime; ignoring it',
      expect.objectContaining({ runtime: 'something-else' })
    );
  });
});

describe('resolveAgent — reasoning', () => {
  it('reads the row’s own level onto the model, and null as no opinion', async () => {
    agentFindFirst.mockResolvedValueOnce(agentRow({ reasoning: 'high' }));
    expect((await resolveAgent('reviewer')).model.reasoning).toBe('high');
    agentFindFirst.mockResolvedValueOnce(agentRow({ reasoning: null }));
    expect((await resolveAgent('reviewer')).model.reasoning).toBeNull();
  });

  it('inherits the level along inheritsModelFrom, unless the persona sets its own', async () => {
    agentFindFirst.mockImplementation(async ({ where }: { where: { key: string } }) =>
      where.key === 'ciFixer'
        ? agentRow({ inheritsModelFrom: 'implementer', key: 'ciFixer', modelSpec: null })
        : where.key === 'gateFixer'
          ? agentRow({
              inheritsModelFrom: 'implementer',
              key: 'gateFixer',
              modelSpec: null,
              reasoning: 'off',
            })
          : agentRow({ key: 'implementer', reasoning: 'medium' })
    );
    expect((await resolveAgent('ciFixer')).model.reasoning).toBe('medium');
    expect((await resolveAgent('gateFixer')).model.reasoning).toBe('off');
  });

  it('reads an unknown level as no opinion, with a warning', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ reasoning: 'maximum' }));
    expect((await resolveAgent('reviewer')).model.reasoning).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      'agent has an unknown reasoning level; ignoring it',
      expect.objectContaining({ reasoning: 'maximum' })
    );
  });
});

describe('resolveAgentRuntimeChoice', () => {
  it('reads the runtime through the same cascade and chain, without a credential', async () => {
    agentFindFirst.mockImplementation(async ({ where }: { where: { key: string } }) =>
      where.key === 'ciFixer'
        ? agentRow({ inheritsModelFrom: 'implementer', key: 'ciFixer', modelSpec: null })
        : agentRow({ key: 'implementer', runtime: 'claude-code' })
    );
    expect(await resolveAgentRuntimeChoice('ciFixer', { teamId: 't' })).toBe('claude-code');
    expect(mockedResolveCred).not.toHaveBeenCalled();
    // Only the scalars the chain needs are read, not the skills.
    expect(agentFindFirst.mock.calls[0]?.[0]).toMatchObject({
      select: { inheritsModelFrom: true, key: true, modelSpec: true, runtime: true, version: true },
    });
    expect(agentFindFirst.mock.calls[0]?.[0]).not.toHaveProperty('include');
  });

  it('walks the tiers as resolveAgent does, honouring the GLOBAL version pin', async () => {
    agentFindFirst.mockResolvedValue(null);
    await resolveAgentRuntimeChoice('implementer', {
      agentVersions: { implementer: 3 },
      orgId: 'o',
      teamId: 't',
      workflowTemplateId: 'tpl',
    }).catch(() => undefined);
    expect(agentFindFirst.mock.calls.map((c) => c[0].where)).toEqual([
      { isActive: true, key: 'implementer', scope: 'WORKFLOW_TEMPLATE', workflowTemplateId: 'tpl' },
      { isActive: true, key: 'implementer', scope: 'TEAM', teamId: 't' },
      { isActive: true, key: 'implementer', orgId: 'o', scope: 'ORGANIZATION' },
      { isActive: true, key: 'implementer', scope: 'GLOBAL', version: 3 },
    ]);
  });

  it('returns null for an agent with no opinion, and throws for one that does not exist', async () => {
    agentFindFirst.mockResolvedValueOnce(agentRow());
    expect(await resolveAgentRuntimeChoice('reviewer')).toBeNull();
    agentFindFirst.mockResolvedValue(null);
    await expect(resolveAgentRuntimeChoice('ghost')).rejects.toBeInstanceOf(ConfigMissingError);
  });
});

describe('resolveAgent — plugin-projected skills follow the plugin', () => {
  const projected = (name: string, pluginProfileId = 'pf-1') => ({
    ...skillRef(name, 0),
    skill: { ...skillRef(name, 0).skill, pluginProfileId },
  });
  const eventsOf = () =>
    persistTrace.mock.calls.flatMap(
      (c) =>
        (c as unknown as [{ records: Array<{ toolName: string; outputJson: unknown }> }])[0].records
    );
  const resolveInActivity = async (ctx: Record<string, unknown> | undefined) => {
    inActivity.value = true;
    try {
      return await resolveAgent('reviewer', ctx);
    } finally {
      inActivity.value = false;
    }
  };

  beforeEach(() => {
    profileFindMany.mockResolvedValue([{ id: 'pf-1', status: 'OK' }]);
    enablementFind.mockResolvedValue([{ profileId: 'pf-1' }]);
  });

  it('leaves ordinary skills alone and queries nothing', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ skillRefs: [skillRef('plain', 0)] }));
    const r = await resolveAgent('reviewer', { teamId: 't1' });
    expect(r.skills.map((x) => x.name)).toEqual(['plain']);
    expect(profileFindMany).not.toHaveBeenCalled();
    expect(enablementFind).not.toHaveBeenCalled();
  });

  it('drops a skill whose plugin is disabled, with an event, even for a platform agent', async () => {
    profileFindMany.mockResolvedValue([{ id: 'pf-1', status: 'DISABLED' }]);
    agentFindFirst.mockResolvedValue(
      agentRow({ skillRefs: [projected('kit-skill'), skillRef('plain', 1)] })
    );
    const r = await resolveInActivity({ teamId: 't1' });
    expect(r.skills.map((x) => x.name)).toEqual(['plain']);
    expect(eventsOf()).toEqual([
      expect.objectContaining({
        outputJson: { agentKey: 'reviewer', reason: 'plugin is disabled', skill: 'kit-skill' },
        toolName: 'agent.plugin_skill_excluded',
      }),
    ]);
  });

  it('drops a skill of a plugin whose profile row is gone', async () => {
    profileFindMany.mockResolvedValue([]);
    agentFindFirst.mockResolvedValue(agentRow({ skillRefs: [projected('kit-skill')] }));
    expect((await resolveAgent('reviewer', {})).skills).toEqual([]);
  });

  it('drops a TEAM agent’s skill when the team has not enabled the plugin', async () => {
    enablementFind.mockResolvedValue([]);
    agentFindFirst.mockResolvedValue(
      agentRow({ scope: 'TEAM', skillRefs: [projected('kit-skill')], teamId: 't1' })
    );
    const r = await resolveInActivity({ teamId: 't1' });
    expect(r.skills).toEqual([]);
    expect(enablementFind).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ teamId: 't1' }) })
    );
    expect(eventsOf()[0]?.outputJson).toMatchObject({
      reason: 'plugin is not enabled for the run’s team',
      skill: 'kit-skill',
    });
  });

  it('keeps a TEAM agent’s skill when the team enabled the plugin', async () => {
    agentFindFirst.mockResolvedValue(
      agentRow({ scope: 'TEAM', skillRefs: [projected('kit-skill')], teamId: 't1' })
    );
    expect((await resolveAgent('reviewer', { teamId: 't1' })).skills).toHaveLength(1);
  });

  it('fails closed for a TEAM agent’s skill with no team to check', async () => {
    agentFindFirst.mockResolvedValue(
      agentRow({ scope: 'TEAM', skillRefs: [projected('kit-skill')], teamId: null })
    );
    expect((await resolveAgent('reviewer', {})).skills).toEqual([]);
    expect(enablementFind).not.toHaveBeenCalled();
  });

  it.each(['GLOBAL', 'ORGANIZATION', 'CHANNEL', 'WORKFLOW_TEMPLATE'])(
    'needs no enablement for a %s agent’s skill',
    async (scope) => {
      enablementFind.mockResolvedValue([]);
      agentFindFirst.mockResolvedValue(agentRow({ scope, skillRefs: [projected('kit-skill')] }));
      const r = await resolveAgent('reviewer', { teamId: 't1' });
      expect(r.skills.map((x) => x.name)).toEqual(['kit-skill']);
      expect(enablementFind).not.toHaveBeenCalled();
    }
  );

  it('records nothing outside an activity and never throws on a trace failure', async () => {
    profileFindMany.mockResolvedValue([{ id: 'pf-1', status: 'DISABLED' }]);
    agentFindFirst.mockResolvedValue(agentRow({ skillRefs: [projected('kit-skill')] }));
    await resolveAgent('reviewer', {});
    expect(persistTrace).not.toHaveBeenCalled();
    persistTrace.mockRejectedValueOnce(new Error('db down'));
    await expect(resolveInActivity({})).resolves.toMatchObject({ skills: [] });
  });
});

describe('withModelOverride', () => {
  it('returns the resolved agent itself, with no credential lookup, for an unchanged spec', async () => {
    agentFindFirst.mockResolvedValue(agentRow());
    const resolved = await resolveAgent('reviewer');
    vi.clearAllMocks();

    const out = await withModelOverride(resolved, 'anthropic/claude-opus-4-8');

    expect(out).toBe(resolved);
    expect(mockedResolveCred).not.toHaveBeenCalled();
    expect(mockedPinnedCred).not.toHaveBeenCalled();
  });

  it('binds another provider through the provider cascade and keeps reasoning, scope and prompt', async () => {
    agentFindFirst.mockResolvedValue(
      agentRow({ reasoning: 'high', scope: 'TEAM', systemPrompt: 'row prompt', teamId: 't-1' })
    );
    const ctx = { teamId: 't-1' };
    const resolved = await resolveAgent('reviewer', ctx);
    mockedResolveCred.mockResolvedValueOnce({
      apiBase: 'https://api.openai.example',
      apiKey: 'sk-openai',
      fellThrough: true,
      scope: 'GLOBAL',
    });

    const out = await withModelOverride(resolved, 'openai/gpt-6-luna', ctx);

    expect(mockedResolveCred).toHaveBeenLastCalledWith('openai', ctx);
    expect(out).not.toBe(resolved);
    expect(out.model).toEqual({
      apiBase: 'https://api.openai.example',
      apiKey: 'sk-openai',
      credentialFellThrough: true,
      credentialScope: 'GLOBAL',
      reasoning: 'high',
      scope: 'TEAM',
      spec: 'openai/gpt-6-luna',
      systemPrompt: 'row prompt',
    });
    expect(out.id).toBe(resolved.id);
    expect(out.skills).toBe(resolved.skills);
  });

  it('uses the agent’s pin when it is a credential of the override’s provider', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ credentialId: 'cred-pin' }));
    mockedPinnedCred.mockResolvedValueOnce({ apiKey: 'sk-ant-pin', ok: true, scope: 'GLOBAL' });
    const resolved = await resolveAgent('reviewer');
    mockedPinnedCred.mockResolvedValueOnce({
      apiBase: 'https://openrouter.example',
      apiKey: 'sk-or-pin',
      ok: true,
      scope: 'TEAM',
    });
    mockedResolveCred.mockClear();

    const out = await withModelOverride(resolved, 'openrouter/gpt-6-luna', { teamId: 't-1' });

    expect(mockedPinnedCred).toHaveBeenLastCalledWith('cred-pin', 'openrouter', { teamId: 't-1' });
    expect(out.model.apiKey).toBe('sk-or-pin');
    expect(out.model.apiBase).toBe('https://openrouter.example');
    expect(out.model.credentialScope).toBe('TEAM');
    expect(out.model.credentialFellThrough).toBe(false);
    expect(mockedResolveCred).not.toHaveBeenCalled();
  });

  it('uses the pin of the row the model was inherited from', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: arg inspection
    agentFindFirst.mockImplementation(async (args: any) =>
      args.where.key === 'securityReviewer'
        ? agentRow({ inheritsModelFrom: 'reviewer', key: 'securityReviewer', modelSpec: null })
        : agentRow({ credentialId: 'cred-parent', key: 'reviewer' })
    );
    mockedPinnedCred.mockResolvedValue({ apiKey: 'sk-parent', ok: true, scope: 'GLOBAL' });
    const resolved = await resolveAgent('securityReviewer');

    await withModelOverride(resolved, 'anthropic/claude-sonnet-5-5');

    expect(mockedPinnedCred).toHaveBeenLastCalledWith('cred-parent', 'anthropic', undefined);
  });

  it('ignores a pin of another provider without a warning', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ credentialId: 'cred-pin' }));
    mockedPinnedCred.mockResolvedValueOnce({ apiKey: 'sk-ant-pin', ok: true, scope: 'GLOBAL' });
    const resolved = await resolveAgent('reviewer');
    mockedPinnedCred.mockResolvedValueOnce({ ok: false, reason: 'provider-mismatch' });
    warn.mockClear();

    const out = await withModelOverride(resolved, 'openai/gpt-6-luna');

    expect(out.model.apiKey).toBe('sk-cred');
    expect(mockedResolveCred).toHaveBeenLastCalledWith('openai', undefined);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns, as resolution does, when the pin is missing', async () => {
    agentFindFirst.mockResolvedValue(agentRow({ credentialId: 'cred-pin' }));
    mockedPinnedCred.mockResolvedValue({ ok: false, reason: 'missing' });
    const resolved = await resolveAgent('reviewer');
    warn.mockClear();

    await withModelOverride(resolved, 'openai/gpt-6-luna');

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('credential pin not usable'),
      expect.objectContaining({ credentialId: 'cred-pin', provider: 'openai', reason: 'missing' })
    );
  });

  it('never mutates the resolved (cached) agent', async () => {
    agentFindFirst.mockResolvedValue(agentRow());
    const resolved = await resolveAgent('reviewer');
    const before = structuredClone(resolved);

    await withModelOverride(resolved, 'openai/gpt-6-luna');

    expect(resolved).toEqual(before);
    const again = await resolveAgent('reviewer');
    expect(again.model.spec).toBe('anthropic/claude-opus-4-8');
    expect(again).toEqual(before);
  });

  it.each(['gpt-6-luna', 'openai/', '/gpt-6-luna', 'ab'])(
    'throws on the malformed spec %s',
    async (spec) => {
      agentFindFirst.mockResolvedValue(agentRow());
      const resolved = await resolveAgent('reviewer');
      mockedResolveCred.mockClear();

      await expect(withModelOverride(resolved, spec)).rejects.toThrow(/Invalid model override/);
      expect(mockedResolveCred).not.toHaveBeenCalled();
    }
  );

  it('throws ConfigMissingError when the override’s provider has no credential', async () => {
    agentFindFirst.mockResolvedValue(agentRow());
    const resolved = await resolveAgent('reviewer');
    mockedResolveCred.mockRejectedValueOnce(new ConfigMissingError('no openai credential'));

    await expect(withModelOverride(resolved, 'openai/gpt-6-luna')).rejects.toBeInstanceOf(
      ConfigMissingError
    );
  });
});
