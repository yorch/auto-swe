import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { agentRunGrantsWriteTools, isLaunchableAgentKey } from '../lib/agentRun.js';
import { SWE_AGENTS } from '../lib/syncBuiltins.js';
import { SETTING_DEFINITIONS } from './registry.js';

describe('agentRun.maxReviewedDiffChars', () => {
  const setting = SETTING_DEFINITIONS['agentRun.maxReviewedDiffChars'];

  it('is a live, admin-only team/organization setting defaulting to the code-review hard cap', () => {
    expect(setting).toMatchObject({
      defaultValue: 900_000,
      group: 'agentRun',
      overridableAt: ['TEAM', 'ORGANIZATION'],
      restartRequired: false,
      runPinned: false,
      writeAccess: 'admin',
    });
  });

  it('takes whole numbers from the one-call bound to 3,000,000', () => {
    expect(setting.schema.safeParse(300_000).success).toBe(true);
    expect(setting.schema.safeParse(3_000_000).success).toBe(true);
    expect(setting.schema.safeParse(299_999).success).toBe(false);
    expect(setting.schema.safeParse(3_000_001).success).toBe(false);
    expect(setting.schema.safeParse(500_000.5).success).toBe(false);
  });
});

describe('automatic onboarding', () => {
  it('is an opt-in, live, admin-only team/organization boolean', () => {
    const setting = SETTING_DEFINITIONS['onboarding.autoRunOnConnect'];
    expect(setting).toMatchObject({
      defaultValue: false,
      group: 'onboarding',
      overridableAt: ['TEAM', 'ORGANIZATION'],
      restartRequired: false,
      runPinned: false,
      writeAccess: 'admin',
    });
    expect(setting.schema.parse(true)).toBe(true);
    expect(setting.schema.parse(false)).toBe(false);
    expect(setting.schema.safeParse('true').success).toBe(false);
  });
});

describe('onboarding draft hosts', () => {
  const setting = SETTING_DEFINITIONS['onboarding.draftEgressHosts'];
  it('is live, admin-only and organization/team scoped, with curated defaults', () => {
    expect(setting).toMatchObject({
      group: 'onboarding',
      overridableAt: ['ORGANIZATION', 'TEAM'],
      restartRequired: false,
      runPinned: false,
      writeAccess: 'admin',
    });
    expect(setting.defaultValue).toEqual([
      'registry.npmjs.org',
      'registry.yarnpkg.com',
      'pypi.org',
      'files.pythonhosted.org',
      'proxy.golang.org',
      'sum.golang.org',
      'repo.maven.apache.org',
      'repo1.maven.org',
      'crates.io',
      'static.crates.io',
      'index.crates.io',
      'rubygems.org',
      'github.com',
      'objects.githubusercontent.com',
      'codeload.github.com',
    ]);
    expect(setting.schema.safeParse(setting.defaultValue).success).toBe(true);
    expect(setting.schema.parse([])).toEqual([]);
    expect(setting.schema.parse(['EXAMPLE.com'])).toEqual(['example.com']);
  });
  it.each([
    'https://example.com',
    '*.example.com',
    'example.com:443',
    'a..b',
    '-bad.example',
    'bad example',
    'user@example.com',
    'a,b',
  ])('refuses a non-hostname: %s', (host) => {
    expect(setting.schema.safeParse([host]).success).toBe(false);
  });
});

describe('restricted egress defaults', () => {
  it('has a live ADMIN baseline scoped only to GLOBAL and ORGANIZATION', () => {
    expect(SETTING_DEFINITIONS['workspace.egressPolicy'].defaultValue).toBe('restricted');
    const setting = SETTING_DEFINITIONS['workspace.egressBaselineAllowlist'];
    expect(setting.writeAccess).toBe('admin');
    expect(setting.overridableAt).toEqual(['ORGANIZATION']);
    expect(setting.runPinned).toBe(false);
    expect(setting.schema.parse(setting.defaultValue)).toEqual(setting.defaultValue);
    expect(setting.defaultValue).toContain('registry.npmjs.org');
    expect(setting.defaultValue.every((host) => !host.includes('*'))).toBe(true);
    expect(setting.schema.safeParse([]).success).toBe(true);
    for (const bad of [
      ['https://github.com'],
      ['github.com; echo bad'],
      Array(101).fill('github.com'),
    ]) {
      expect(setting.schema.safeParse(bad).success).toBe(false);
    }
  });
});
describe('lesson recall experiment settings', () => {
  it('pins validated recall modes with template and tenant overrides', () => {
    const setting = SETTING_DEFINITIONS['memory.lessonRecall'];
    expect(setting.defaultValue).toBe('on');
    expect(setting.writeAccess).toBe('grantable');
    expect(setting.overridableAt).toEqual(['WORKFLOW_TEMPLATE', 'TEAM', 'ORGANIZATION']);
    expect(setting.runPinned).toBe(true);
    for (const value of ['on', 'shadow', 'off']) {
      expect(setting.schema.safeParse(value).success).toBe(true);
    }
    for (const value of ['ON', '', null, true]) {
      expect(setting.schema.safeParse(value).success).toBe(false);
    }
  });
  it('pins a tenant-only holdout bounded to integer percentages from zero to fifty', () => {
    const setting = SETTING_DEFINITIONS['memory.lessonHoldoutPercent'];
    expect(setting.defaultValue).toBe(0);
    expect(setting.writeAccess).toBe('grantable');
    expect(setting.overridableAt).toEqual(['TEAM', 'ORGANIZATION']);
    expect(setting.runPinned).toBe(true);
    for (const value of [0, 1, 25, 50]) {
      expect(setting.schema.safeParse(value).success).toBe(true);
    }
    for (const value of [-1, 51, 1.5, '2', null]) {
      expect(setting.schema.safeParse(value).success).toBe(false);
    }
  });
});

describe('lesson quarantine threshold', () => {
  it('is live, LEAD-controlled, owner-scoped and bounded', () => {
    const setting = SETTING_DEFINITIONS['memory.lessonFlagQuarantineThreshold'];
    expect(setting.defaultValue).toBe(2);
    expect(setting.writeAccess).toBe('grantable');
    expect(setting.overridableAt).toEqual(['TEAM', 'ORGANIZATION']);
    expect(setting.runPinned).toBe(false);
    expect(setting.restartRequired).toBe(false);
    for (const value of [0, 2, 20]) {
      expect(setting.schema.safeParse(value).success).toBe(true);
    }
    for (const value of [-1, 21, 1.5, '2', null]) {
      expect(setting.schema.safeParse(value).success).toBe(false);
    }
  });
});

describe('setup egress setting', () => {
  it('inherits by default and shares the agent policy permission floor, scopes and pinning', () => {
    const setup = SETTING_DEFINITIONS['workspace.setupEgressPolicy'];
    const agent = SETTING_DEFINITIONS['workspace.egressPolicy'];
    expect(setup.defaultValue).toBe('inherit');
    expect(setup.writeAccess).toBe(agent.writeAccess);
    expect(setup.overridableAt).toEqual(agent.overridableAt);
    expect(setup.runPinned).toBe(true);
    expect(setup.restartRequired).toBe(false);
  });
});

describe('review settings', () => {
  it('enables live ADMIN-managed reviews with team and organization overrides', () => {
    const setting = SETTING_DEFINITIONS['review.enabled'];
    expect(setting.defaultValue).toBe(true);
    expect(setting.group).toBe('review');
    expect(setting.writeAccess).toBe('admin');
    expect(setting.overridableAt).toEqual(['TEAM', 'ORGANIZATION']);
    expect(setting.runPinned).toBe(false);
    expect(setting.restartRequired).toBe(false);
    expect(setting.schema.safeParse(false).success).toBe(true);
    for (const invalid of ['true', null, 1]) {
      expect(setting.schema.safeParse(invalid).success).toBe(false);
    }
  });
});

describe('retention settings', () => {
  const accepts = (key: keyof typeof SETTING_DEFINITIONS, value: unknown) =>
    SETTING_DEFINITIONS[key].schema.safeParse(value).success;

  it('audit.configLogRetentionDays is 0 (forever) or between a year and ten years', () => {
    const key = 'audit.configLogRetentionDays';
    for (const ok of [0, 365, 3650]) {
      expect(accepts(key, ok), String(ok)).toBe(true);
    }
    for (const bad of [30, 364, 3651, -1, 400.5, '365', null]) {
      expect(accepts(key, bad), String(bad)).toBe(false);
    }
    expect(SETTING_DEFINITIONS[key].defaultValue).toBe(0);
    expect(SETTING_DEFINITIONS[key].overridableAt).toEqual([]);
    expect(SETTING_DEFINITIONS[key].writeAccess).toBe('admin');
  });

  it('audit.runEffectRetentionDays is 0 (forever) or between a month and ten years', () => {
    const key = 'audit.runEffectRetentionDays';
    for (const ok of [0, 30, 3650]) {
      expect(accepts(key, ok), String(ok)).toBe(true);
    }
    for (const bad of [7, 29, 3651, -1, 40.5, '30', null]) {
      expect(accepts(key, bad), String(bad)).toBe(false);
    }
    expect(SETTING_DEFINITIONS[key].defaultValue).toBe(0);
    expect(SETTING_DEFINITIONS[key].overridableAt).toEqual([]);
    expect(SETTING_DEFINITIONS[key].writeAccess).toBe('admin');
  });

  it('analytics.activityRetentionDays is at least a week', () => {
    const key = 'analytics.activityRetentionDays';
    for (const ok of [7, 90, 3650]) {
      expect(accepts(key, ok), String(ok)).toBe(true);
    }
    for (const bad of [3, 6, 0, 3651]) {
      expect(accepts(key, bad), String(bad)).toBe(false);
    }
    expect(SETTING_DEFINITIONS[key].defaultValue).toBe(90);
  });

  it('workflow.runRetentionDays is 0 (forever) or at least 30 days, GLOBAL and ADMIN only', () => {
    const key = 'workflow.runRetentionDays';
    for (const ok of [0, 30, 365, 3650]) {
      expect(accepts(key, ok), String(ok)).toBe(true);
    }
    for (const bad of [1, 7, 29, 3651, -1, 30.5, '30', null]) {
      expect(accepts(key, bad), String(bad)).toBe(false);
    }
    expect(SETTING_DEFINITIONS[key].defaultValue).toBe(0);
    expect(SETTING_DEFINITIONS[key].overridableAt).toEqual([]);
    expect(SETTING_DEFINITIONS[key].writeAccess).toBe('admin');
  });

  it('failed sign-in alert settings are bounded, GLOBAL and ADMIN only', () => {
    const t = 'analytics.failedSignInAlertThreshold';
    const w = 'analytics.failedSignInAlertWindowMinutes';
    for (const ok of [2, 5, 100]) {
      expect(accepts(t, ok), String(ok)).toBe(true);
    }
    for (const bad of [1, 101, 2.5, '5']) {
      expect(accepts(t, bad), String(bad)).toBe(false);
    }
    for (const ok of [1, 15, 1440]) {
      expect(accepts(w, ok), String(ok)).toBe(true);
    }
    for (const bad of [0, 1441, 1.5]) {
      expect(accepts(w, bad), String(bad)).toBe(false);
    }
    expect(SETTING_DEFINITIONS[t].defaultValue).toBe(5);
    expect(SETTING_DEFINITIONS[w].defaultValue).toBe(15);
    for (const k of [t, w] as const) {
      expect(SETTING_DEFINITIONS[k].overridableAt).toEqual([]);
      expect(SETTING_DEFINITIONS[k].writeAccess).toBe('admin');
    }
  });

  it('page-view events are off by default', () => {
    expect(SETTING_DEFINITIONS['analytics.uiEventsEnabled'].defaultValue).toBe(false);
  });

  it('organization-wide reports are disabled by default and org-overridable by platform admins only', () => {
    const setting = SETTING_DEFINITIONS['analytics.orgWideReports'];
    expect(setting.defaultValue).toBe(false);
    expect(setting.overridableAt).toEqual(['ORGANIZATION']);
    expect(setting.writeAccess).toBe('admin');
  });
});

describe('UI validation settings', () => {
  it('uses deployment-wide ADMIN defaults for evidence limits and retention', () => {
    const values = {
      'uiValidation.agentRecordVideo': true,
      'uiValidation.agentScreenshotImages': true,
      'uiValidation.evidenceRetentionDays': 90,
      'uiValidation.maxEvidencePerRun': 200,
      'uiValidation.maxScreenshotBytes': 5_000_000,
      'uiValidation.maxVideoBytes': 50_000_000,
      'uiValidation.prInlineImages': false,
    } as const;
    for (const [key, value] of Object.entries(values)) {
      const def = SETTING_DEFINITIONS[key as keyof typeof SETTING_DEFINITIONS];
      expect(def.defaultValue, key).toBe(value);
      expect(def.group, key).toBe('uiValidation');
      expect(def.writeAccess, key).toBe('admin');
      expect(def.overridableAt, key).toEqual([]);
      expect(def.runPinned, key).toBe(false);
    }
  });

  it('lets administrators turn screenshot images off for models without image input', () => {
    const setting = SETTING_DEFINITIONS['uiValidation.agentScreenshotImages'];
    expect(setting.label).toBe("Send screenshots to the agent's model");
    expect(setting.description).toBe(
      'Whether the agent browser tool returns screenshot images to the model; turn off for models without image input.'
    );
    expect(setting.schema.safeParse(true).success).toBe(true);
    expect(setting.schema.safeParse(false).success).toBe(true);
    expect(setting.schema.safeParse('off').success).toBe(false);
  });
});

describe('git author settings', () => {
  const accepts = (key: keyof typeof SETTING_DEFINITIONS, value: unknown) =>
    SETTING_DEFINITIONS[key].schema.safeParse(value).success;

  it('are defined in the git group with template/team/org overrides', () => {
    const defaults = {
      'git.authorEmail': 'auto-swe@localhost',
      'git.authorName': 'auto-swe',
      'git.launcherAttribution': 'none',
    } as const;
    for (const [key, value] of Object.entries(defaults)) {
      const def = SETTING_DEFINITIONS[key as keyof typeof defaults];
      expect(def.defaultValue, key).toBe(value);
      expect(def.group, key).toBe('git');
      expect(def.overridableAt, key).toEqual(['WORKFLOW_TEMPLATE', 'TEAM', 'ORGANIZATION']);
      // The identity written on every commit is ADMIN-only (a team lead could otherwise forge
      // provenance); crediting the launcher stays with the team lead.
      expect(def.writeAccess, key).toBe(key === 'git.launcherAttribution' ? 'grantable' : 'admin');
      expect(def.runPinned, key).toBe(false);
    }
  });

  it('git.authorName rejects empty, overlong, control-character and angle-bracket values', () => {
    const key = 'git.authorName';
    for (const ok of ['auto-swe', 'Acme Bot', 'a'.repeat(100)]) {
      expect(accepts(key, ok), ok).toBe(true);
    }
    for (const bad of ['', 'a'.repeat(101), 'a\nb', 'a\rb', 'a\u0000b', 'a<b', 'a>b', 5, null]) {
      expect(accepts(key, bad), String(bad)).toBe(false);
    }
    for (const bad of [' ', '   ', 'a b', 'a b', 'a‮b', 'a​b']) {
      expect(accepts(key, bad), String(bad)).toBe(false);
    }
  });

  it('git.authorName rejects names git refuses to commit with (only ident crud characters)', () => {
    const key = 'git.authorName';
    for (const bad of [',;', '"', "''", '\\', '. ,', '.', ':;<', '\t ']) {
      expect(accepts(key, bad), JSON.stringify(bad)).toBe(false);
    }
    for (const ok of ["O'Brien", 'a.', '.a', 'Acme Bot', 'auto-swe']) {
      expect(accepts(key, ok), ok).toBe(true);
    }
  });

  it('git.authorEmail accepts the TLD-less default and rejects malformed values', () => {
    const key = 'git.authorEmail';
    const longest = `${'a'.repeat(245)}@acme.com`;
    expect(longest.length).toBe(254);
    for (const ok of ['auto-swe@localhost', 'bot@acme.example', longest]) {
      expect(accepts(key, ok), ok).toBe(true);
    }
    for (const bad of [
      '',
      'no-at-sign',
      'a@b@c',
      'a b@c.com',
      'a@c.com\n',
      'a\tb@c.com',
      'a<b@c.com',
      'a@c>.com',
      'a‮b@c.com',
      `a${longest}`,
      5,
    ]) {
      expect(accepts(key, bad), String(bad)).toBe(false);
    }
  });

  it('git.launcherAttribution accepts only the three modes', () => {
    const key = 'git.launcherAttribution';
    for (const ok of ['none', 'co-author-trailer', 'author']) {
      expect(accepts(key, ok), ok).toBe(true);
    }
    for (const bad of ['', 'trailer', 'None', true, null]) {
      expect(accepts(key, bad), String(bad)).toBe(false);
    }
  });
});

describe('qodo pull-request feedback settings', () => {
  const def = SETTING_DEFINITIONS;
  const accepts = (key: keyof typeof SETTING_DEFINITIONS, value: unknown) =>
    def[key].schema.safeParse(value).success;

  it('keeps the feature inert until an admin names the bot', () => {
    const d = def['qodo.prFeedbackBotAccountIds'];
    expect(d.defaultValue).toEqual([]);
    expect(d.overridableAt).toEqual([]);
    expect(d.writeAccess).toBe('admin');
    expect(def['qodo.enabled'].defaultValue).toBe(false);
  });

  it('takes up to ten positive integer account ids, and a numeric string as the form sends it', () => {
    const key = 'qodo.prFeedbackBotAccountIds';
    for (const ok of [[], [424242], ['424242'], Array.from({ length: 10 }, (_, i) => i + 1)]) {
      expect(accepts(key, ok), JSON.stringify(ok)).toBe(true);
    }
    expect(def[key].schema.parse(['424242', 7])).toEqual([424242, 7]);
    for (const bad of [
      [0],
      [-1],
      [1.5],
      ['abc'],
      [''],
      ['12 3'],
      [null],
      [true],
      Array.from({ length: 11 }, (_, i) => i + 1),
    ]) {
      expect(accepts(key, bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('includes Qodo in a command round only when an admin opts in, per team or organization', () => {
    const d = def['qodo.prFeedbackIncludeOnCommand'];
    expect(d.defaultValue).toBe(false);
    expect(d.writeAccess).toBe('admin');
    expect(d.overridableAt).toEqual(['TEAM', 'ORGANIZATION']);
    expect(d.runPinned).toBe(false);
    expect(d.restartRequired).toBe(false);
    expect(accepts('qodo.prFeedbackIncludeOnCommand', true)).toBe(true);
    expect(accepts('qodo.prFeedbackIncludeOnCommand', 'yes')).toBe(false);
  });

  it('bounds the rounds, the level and the wait', () => {
    expect(def['qodo.prFeedbackMaxRounds'].defaultValue).toBe(2);
    expect(def['qodo.prFeedbackMinActionLevel'].defaultValue).toBe('remediation_recommended');
    expect(def['qodo.prFeedbackWaitSeconds'].defaultValue).toBe(120);
    for (const ok of [1, 10]) {
      expect(accepts('qodo.prFeedbackMaxRounds', ok)).toBe(true);
    }
    for (const bad of [0, 11, 1.5]) {
      expect(accepts('qodo.prFeedbackMaxRounds', bad)).toBe(false);
    }
    for (const ok of ['action_required', 'remediation_recommended', 'informational']) {
      expect(accepts('qodo.prFeedbackMinActionLevel', ok)).toBe(true);
    }
    expect(accepts('qodo.prFeedbackMinActionLevel', 'unknown')).toBe(false);
    // The wait stays below the gather activity's timeout (30 min), with room to spare.
    for (const ok of [0, 600]) {
      expect(accepts('qodo.prFeedbackWaitSeconds', ok)).toBe(true);
    }
    for (const bad of [-1, 601, 900]) {
      expect(accepts('qodo.prFeedbackWaitSeconds', bad)).toBe(false);
    }
  });

  it('bounds the wait for the run that opened the pull request', () => {
    const runWait = def['qodo.prFeedbackRunWaitSeconds'];
    expect(runWait.defaultValue).toBe(900);
    expect(runWait.writeAccess).toBe('admin');
    expect(runWait.overridableAt).toEqual([]);
    for (const ok of [0, 900]) {
      expect(accepts('qodo.prFeedbackRunWaitSeconds', ok)).toBe(true);
    }
    for (const bad of [-1, 901, 1.5]) {
      expect(accepts('qodo.prFeedbackRunWaitSeconds', bad)).toBe(false);
    }
  });

  it('keeps both waits and the Qodo reads inside the gather activity', () => {
    // runnableActivities.ts: `prFeedbackQodoGatherActivities` has a 30 minute start-to-close.
    const ACTIVITY_SECONDS = 1_800;
    const READ_SECONDS = 120;
    const slack = 120; // the GitHub reads around the two waits
    const max = (key: 'qodo.prFeedbackRunWaitSeconds' | 'qodo.prFeedbackWaitSeconds') =>
      (SETTING_DEFINITIONS[key].schema as z.ZodNumber).maxValue ?? Number.POSITIVE_INFINITY;
    expect(
      max('qodo.prFeedbackRunWaitSeconds') +
        max('qodo.prFeedbackWaitSeconds') +
        READ_SECONDS +
        slack
    ).toBeLessThan(ACTIVITY_SECONDS);
  });
});

describe('Jira filter polling settings', () => {
  const accepts = (key: keyof typeof SETTING_DEFINITIONS, value: unknown) =>
    SETTING_DEFINITIONS[key].schema.safeParse(value).success;

  it('the kill switch is off by default, ADMIN only, and settable per team or organization', () => {
    const def = SETTING_DEFINITIONS['workflow.jiraPollAutomationsEnabled'];
    expect(def.defaultValue).toBe(false);
    expect(def.writeAccess).toBe('admin');
    expect(def.overridableAt).toEqual(['TEAM', 'ORGANIZATION']);
    expect(accepts('workflow.jiraPollAutomationsEnabled', 'yes')).toBe(false);
  });

  it('the project allowlist is empty by default and takes only Jira project keys', () => {
    const key = 'workflow.jiraPollProjectKeys';
    expect(SETTING_DEFINITIONS[key].defaultValue).toEqual([]);
    expect(SETTING_DEFINITIONS[key].writeAccess).toBe('admin');
    expect(SETTING_DEFINITIONS[key].overridableAt).toEqual(['TEAM', 'ORGANIZATION']);
    expect(accepts(key, ['PAY', 'plat_eng', 'A1'])).toBe(true);
    for (const bad of [['PAY-1'], ['has space'], ['1ABC'], [''], 'PAY', [1]]) {
      expect(accepts(key, bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('the poll interval is global only, at least a minute, and five minutes by default', () => {
    const key = 'workflow.jiraPollIntervalSeconds';
    expect(SETTING_DEFINITIONS[key].defaultValue).toBe(300);
    expect(SETTING_DEFINITIONS[key].overridableAt).toEqual([]);
    expect(SETTING_DEFINITIONS[key].writeAccess).toBe('admin');
    for (const ok of [60, 300, 86_400]) {
      expect(accepts(key, ok), String(ok)).toBe(true);
    }
    for (const bad of [59, 0, 86_401, 90.5, '300']) {
      expect(accepts(key, bad), String(bad)).toBe(false);
    }
  });
});

describe('github.trackerIssueRepositories', () => {
  const key = 'github.trackerIssueRepositories';
  const def = SETTING_DEFINITIONS[key];

  it('is empty by default, ADMIN-only, and overridable at team and organization', () => {
    expect(def.defaultValue).toEqual([]);
    expect(def.writeAccess).toBe('admin');
    expect(def.overridableAt).toEqual(['TEAM', 'ORGANIZATION']);
    expect(def.group).toBe('github');
    expect(def.runPinned).toBe(false);
  });

  it('takes owner/repo entries, trimmed, and drops case-insensitive repeats', () => {
    expect(def.schema.parse([])).toEqual([]);
    expect(def.schema.parse([' Acme/Issues ', 'acme/issues', 'acme/web.v2', 'a_b/c-d'])).toEqual([
      'Acme/Issues',
      'acme/web.v2',
      'a_b/c-d',
    ]);
  });

  it.each([
    ['no slash', ['acme']],
    ['three segments', ['acme/web/extra']],
    ['an issue number', ['acme/web#1']],
    ['a dot segment', ['acme/..']],
    ['a leading dot segment', ['./web']],
    ['whitespace inside', ['ac me/web']],
    ['a URL', ['https://github.com/acme/web']],
    ['non-ASCII', ['acmé/web']],
    ['an empty entry', ['']],
    ['not a list', 'acme/web'],
    ['a non-string entry', [1]],
  ])('rejects %s', (_label, value) => {
    expect(def.schema.safeParse(value).success).toBe(false);
  });

  it('takes at most fifty repositories', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `acme/repo${i}`);
    expect(def.schema.safeParse(many(50)).success).toBe(true);
    expect(def.schema.safeParse(many(51)).success).toBe(false);
  });
});

describe('prEvaluation settings', () => {
  const accepts = (key: keyof typeof SETTING_DEFINITIONS, value: unknown) =>
    SETTING_DEFINITIONS[key].schema.safeParse(value).success;
  const keys = Object.keys(SETTING_DEFINITIONS).filter((k) =>
    k.startsWith('prEvaluation.')
  ) as (keyof typeof SETTING_DEFINITIONS)[];

  it('are all ADMIN-only, in the prEvaluation group, and not pinned to a run', () => {
    expect(keys).toHaveLength(26);
    for (const key of keys) {
      const def = SETTING_DEFINITIONS[key];
      expect(def.group, key).toBe('prEvaluation');
      expect(def.writeAccess, key).toBe('admin');
      expect(def.runPinned, key).toBe(false);
      expect(def.schema.safeParse(def.defaultValue).success, key).toBe(true);
    }
  });

  it('keeps the kill switch and auto-merge off by default and GLOBAL only', () => {
    for (const key of [
      'prEvaluation.enabled',
      'prEvaluation.autoMergeAllowed',
      'prEvaluation.botApprovalAllowed',
    ] as const) {
      expect(SETTING_DEFINITIONS[key].defaultValue, key).toBe(false);
      expect(SETTING_DEFINITIONS[key].overridableAt, key).toEqual([]);
    }
  });

  it('keeps inline finding comments off by default, a boolean a team may turn on', () => {
    const def = SETTING_DEFINITIONS['prEvaluation.postReviewFindings'];
    expect(def.defaultValue).toBe(false);
    expect(def.overridableAt).toEqual(['TEAM', 'ORGANIZATION']);
    expect(accepts('prEvaluation.postReviewFindings', true)).toBe(true);
    expect(accepts('prEvaluation.postReviewFindings', 'yes')).toBe(false);
  });

  it('refuses a default mode of auto', () => {
    expect(accepts('prEvaluation.defaultMode', 'advisory')).toBe(true);
    expect(accepts('prEvaluation.defaultMode', 'enforce')).toBe(true);
    expect(accepts('prEvaluation.defaultMode', 'off')).toBe(true);
    expect(accepts('prEvaluation.defaultMode', 'auto')).toBe(false);
  });

  it('bounds every approver count to 1..10', () => {
    for (const key of [
      'prEvaluation.lowApprovers',
      'prEvaluation.standardApprovers',
      'prEvaluation.highApprovers',
    ] as const) {
      expect(accepts(key, 1), key).toBe(true);
      expect(accepts(key, 10), key).toBe(true);
      for (const bad of [0, -1, 11, 1.5, '1']) {
        expect(accepts(key, bad), `${key} ${String(bad)}`).toBe(false);
      }
    }
  });

  it('keeps thresholds positive integers with a ceiling', () => {
    for (const key of [
      'prEvaluation.maxLowLines',
      'prEvaluation.maxLowFiles',
      'prEvaluation.maxLowDirs',
      'prEvaluation.highLines',
      'prEvaluation.autoMinEvidence',
    ] as const) {
      expect(accepts(key, 1), key).toBe(true);
      for (const bad of [0, -5, 2.5, 100_000_000]) {
        expect(accepts(key, bad), `${key} ${bad}`).toBe(false);
      }
    }
  });

  it('defines the three evidence-gate knobs, GLOBAL only and ADMIN only', () => {
    const defaults = {
      'prEvaluation.autoEvidenceMinChangedLines': 10,
      'prEvaluation.autoMinDistinctRequesters': 3,
      'prEvaluation.autoMinRepoEvidence': 20,
    } as const;
    for (const [key, value] of Object.entries(defaults)) {
      const def = SETTING_DEFINITIONS[key as keyof typeof defaults];
      expect(def.defaultValue, key).toBe(value);
      expect(def.overridableAt, key).toEqual([]);
      expect(def.writeAccess, key).toBe('admin');
      expect(accepts(key as keyof typeof defaults, 1), key).toBe(true);
      for (const bad of [0, -1, 2.5, '3', 100_000_000]) {
        expect(accepts(key as keyof typeof defaults, bad), `${key} ${String(bad)}`).toBe(false);
      }
    }
  });

  it('defines the bot approval caps: GLOBAL only, ADMIN only, bounded by the low-risk limits', () => {
    const caps = [
      ['prEvaluation.botApprovalMaxLines', 50, 400],
      ['prEvaluation.botApprovalMaxFiles', 3, 15],
    ] as const;
    for (const [key, value, max] of caps) {
      const def = SETTING_DEFINITIONS[key];
      expect(def.defaultValue, key).toBe(value);
      expect(def.overridableAt, key).toEqual([]);
      expect(def.writeAccess, key).toBe('admin');
      expect(accepts(key, 1), key).toBe(true);
      expect(accepts(key, max), key).toBe(true);
      for (const bad of [0, -1, 2.5, '3', max + 1]) {
        expect(accepts(key, bad), `${key} ${String(bad)}`).toBe(false);
      }
    }
  });

  it('defines the bot approval path allowlist: GLOBAL only, ADMIN only, validated globs, bounded', () => {
    const key = 'prEvaluation.botApprovalPaths';
    const def = SETTING_DEFINITIONS[key];
    expect(def.overridableAt).toEqual([]);
    expect(def.writeAccess).toBe('admin');
    expect(def.runPinned).toBe(false);
    expect(def.description).toMatch(/empty/i);
    expect(accepts(key, def.defaultValue)).toBe(true);
    expect(def.defaultValue).toEqual([
      '**/*.md',
      '**/*.mdx',
      'docs/**',
      '**/*.test.*',
      '**/*.spec.*',
      '**/__tests__/**',
      '**/test/**',
      '**/tests/**',
    ]);
    // An empty list is accepted: it means no path qualifies.
    expect(accepts(key, [])).toBe(true);
    expect(accepts(key, ['docs/**'])).toBe(true);
    expect(accepts(key, Array(50).fill('docs/**'))).toBe(true);
    for (const bad of [
      Array(51).fill('docs/**'),
      [''],
      ['x'.repeat(201)],
      ['{unclosed'],
      ['{a,{b,c}}'],
      ['a/{1,2,3,4,5}/{1,2,3,4}'],
      ['*a*b*c*d*e*f*g*h*i'],
      [5],
      'docs/**',
      null,
    ]) {
      expect(accepts(key, bad), JSON.stringify(bad)).toBe(false);
    }
    // Each glob is within bounds, but together they cost too much per path.
    const costly = '**/a?b?c?d?e?f?g?h?i?j?k?l?m?n?o?p?q?r?s?t?u?v?w?x?y?z?/**/*.{md,txt,rst}';
    expect(accepts(key, [costly])).toBe(true);
    expect(accepts(key, Array(50).fill(costly))).toBe(false);
  });

  it('bounds the sensitive path list and the status context', () => {
    expect(accepts('prEvaluation.sensitivePaths', [])).toBe(true);
    expect(accepts('prEvaluation.sensitivePaths', ['**/payments/**'])).toBe(true);
    expect(accepts('prEvaluation.sensitivePaths', [''])).toBe(false);
    expect(accepts('prEvaluation.sensitivePaths', ['x'.repeat(201)])).toBe(false);
    expect(accepts('prEvaluation.sensitivePaths', Array(101).fill('a'))).toBe(false);
    expect(accepts('prEvaluation.requiredStatusContext', 'auto-swe/pr-evaluation')).toBe(true);
    expect(accepts('prEvaluation.requiredStatusContext', '')).toBe(false);
    expect(accepts('prEvaluation.requiredStatusContext', ' x')).toBe(false);
  });
});

describe('workspace.lfsStorageHosts', () => {
  const setting = SETTING_DEFINITIONS['workspace.lfsStorageHosts'];

  it("is platform-wide, admin-only, and starts with github.com's content hosts", () => {
    expect(setting.overridableAt).toEqual([]);
    expect(setting.writeAccess).toBe('admin');
    expect(setting.defaultValue).toEqual([
      'github.com=github-cloud.githubusercontent.com',
      'github.com=media.githubusercontent.com',
    ]);
  });

  it('takes git-host=storage-host entries of lowercase hosts', () => {
    expect(setting.schema.safeParse(['git.corp.example=lfs.corp.example:9000']).success).toBe(true);
    for (const bad of [
      'lfs.corp.example',
      'git.corp.example=',
      'Git.Corp=lfs.corp',
      'git.corp=lfs.corp:443',
      'a=b=c',
      'git.corp=https://lfs.corp',
    ]) {
      expect(setting.schema.safeParse([bad]).success, bad).toBe(false);
    }
  });
});

describe('workspace sizing', () => {
  const memory = SETTING_DEFINITIONS['workspace.memory'];
  const cpus = SETTING_DEFINITIONS['workspace.cpus'];

  it('is unset by default, admin-only, run-pinned and cascades below global', () => {
    for (const setting of [memory, cpus]) {
      expect(setting).toMatchObject({
        group: 'workspace',
        overridableAt: ['WORKFLOW_TEMPLATE', 'TEAM', 'ORGANIZATION'],
        restartRequired: false,
        runPinned: true,
        writeAccess: 'admin',
      });
    }
    expect(memory.defaultValue).toBe('');
    expect(cpus.defaultValue).toBe(0);
  });

  it('accepts Docker memory values from 512m to 64g, and unset', () => {
    for (const ok of ['', '4g', '512m', '8g', '64g', '65536m', '536870912']) {
      expect(memory.schema.safeParse(ok).success, ok).toBe(true);
    }
  });

  it('refuses memory outside the range or not a Docker memory value', () => {
    for (const bad of ['0', '256m', '65g', '4gb', '4g --privileged', '-1g', '1.5g', ' 4g']) {
      expect(memory.schema.safeParse(bad).success, bad).toBe(false);
    }
    expect(memory.schema.safeParse(4).success).toBe(false);
  });

  it('accepts cpus from 0.5 to 16, and unset', () => {
    for (const ok of [0, 0.5, 2, 16]) {
      expect(cpus.schema.safeParse(ok).success, String(ok)).toBe(true);
    }
  });

  it('refuses cpus outside the range or not a number', () => {
    for (const bad of [0.1, -1, 17, Number.NaN, '4']) {
      expect(cpus.schema.safeParse(bad).success, String(bad)).toBe(false);
    }
  });
});

describe('orchestration settings', () => {
  const keys = (Object.keys(SETTING_DEFINITIONS) as (keyof typeof SETTING_DEFINITIONS)[]).filter(
    (k) => k.startsWith('orchestration.')
  );

  it('defines the eight keys, all ADMIN-only, valid by default and overridable only where stated', () => {
    expect([...keys].sort()).toEqual([
      'orchestration.approvalTimeoutSeconds',
      'orchestration.defaultAllowlist',
      'orchestration.enabled',
      'orchestration.maxChildren',
      'orchestration.maxConcurrentChildren',
      'orchestration.maxTurns',
      'orchestration.maxWallClockSeconds',
      'orchestration.maxWriterChildren',
    ]);
    for (const key of keys) {
      const def = SETTING_DEFINITIONS[key];
      expect(def.group, key).toBe('orchestration');
      expect(def.writeAccess, key).toBe('admin');
      expect(def.overridableAt, key).toEqual(
        key === 'orchestration.defaultAllowlist' ? ['ORGANIZATION'] : []
      );
      expect(def.schema.safeParse(def.defaultValue).success, key).toBe(true);
    }
  });

  describe('orchestration.defaultAllowlist', () => {
    const def = SETTING_DEFINITIONS['orchestration.defaultAllowlist'];

    it('holds only launchable seeded agents, with exactly one write-capable agent', () => {
      const seeded = new Set(SWE_AGENTS.map((a) => a.key));
      for (const key of def.defaultValue) {
        expect(seeded.has(key), key).toBe(true);
        expect(isLaunchableAgentKey(key), key).toBe(true);
      }
      // The worker grants an agent run `writeFile` AND `bash` as write-capable, so both count.
      const writers = def.defaultValue.filter((key) => {
        const seed = SWE_AGENTS.find((a) => a.key === key);
        return agentRunGrantsWriteTools(seed?.toolKeys ?? null);
      });
      expect(writers).toEqual(['implementer']);
    });

    it('refuses the orchestrator and any key that backs a platform mechanism', () => {
      expect(def.schema.safeParse(['orchestrator']).success).toBe(false);
      expect(def.schema.safeParse(['implementer', 'securityReview']).success).toBe(false);
      expect(def.schema.safeParse(['reviewer@2']).success).toBe(false);
      expect(def.schema.safeParse(['reviewer']).success).toBe(true);
      expect(def.schema.safeParse([]).success).toBe(true);
    });
  });

  it('is off by default and pins nothing, because an orchestration has no run to pin on', () => {
    expect(SETTING_DEFINITIONS['orchestration.enabled'].defaultValue).toBe(false);
    expect(keys.filter((k) => SETTING_DEFINITIONS[k].runPinned)).toEqual([]);
  });

  it('bounds the wall clock at four hours and the approval wait at an hour', () => {
    const wall = SETTING_DEFINITIONS['orchestration.maxWallClockSeconds'].schema;
    expect(wall.safeParse(14_400).success).toBe(true);
    expect(wall.safeParse(14_401).success).toBe(false);
    expect(wall.safeParse(59).success).toBe(false);
    const approval = SETTING_DEFINITIONS['orchestration.approvalTimeoutSeconds'].schema;
    expect(approval.safeParse(30).success).toBe(true);
    expect(approval.safeParse(29).success).toBe(false);
    expect(approval.safeParse(3601).success).toBe(false);
  });
});

describe('tracker.allowedProjectKeys', () => {
  const def = SETTING_DEFINITIONS['tracker.allowedProjectKeys'];

  it('is empty by default, ADMIN-only, overridable at team and organization, not pinned', () => {
    expect(def.defaultValue).toEqual([]);
    expect(def.writeAccess).toBe('admin');
    expect(def.overridableAt).toEqual(['TEAM', 'ORGANIZATION']);
    expect(def.runPinned).toBe(false);
  });

  it('takes project keys, trimmed, dropping case-insensitive repeats', () => {
    expect(def.schema.parse([' PAY ', 'pay', 'Eng_2'])).toEqual(['PAY', 'Eng_2']);
  });

  it.each([['1ABC'], ['A-B'], ['A B'], [''], ['A'.repeat(33)]])('rejects %s', (bad) => {
    expect(def.schema.safeParse([bad]).success).toBe(false);
  });

  it('takes at most one hundred keys', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `K${i}`);
    expect(def.schema.safeParse(many(100)).success).toBe(true);
    expect(def.schema.safeParse(many(101)).success).toBe(false);
  });
});

describe('run plan settings', () => {
  const keys = [
    'runPlans.createPerUserPerHour',
    'runPlans.enabled',
    'runPlans.generationMaxAttempts',
    'runPlans.launchWindowMinutes',
    'runPlans.launchedRetentionDays',
    'runPlans.maxPendingPerUser',
    'runPlans.routePerUserPerHour',
  ] as const;

  it('are ADMIN-only, live, unpinned and overridable per team and organization', () => {
    for (const key of keys) {
      expect(SETTING_DEFINITIONS[key], key).toMatchObject({
        group: 'runPlans',
        overridableAt: ['TEAM', 'ORGANIZATION'],
        restartRequired: false,
        runPinned: false,
        writeAccess: 'admin',
      });
    }
  });

  it('default to the documented limits and bound what an admin may enter', () => {
    expect(SETTING_DEFINITIONS['runPlans.enabled'].defaultValue).toBe(true);
    expect(SETTING_DEFINITIONS['runPlans.createPerUserPerHour'].defaultValue).toBe(10);
    expect(SETTING_DEFINITIONS['runPlans.maxPendingPerUser'].defaultValue).toBe(5);
    expect(SETTING_DEFINITIONS['runPlans.generationMaxAttempts'].defaultValue).toBe(3);
    const attempts = SETTING_DEFINITIONS['runPlans.generationMaxAttempts'].schema;
    expect(attempts.safeParse(0).success).toBe(false);
    expect(attempts.safeParse(1).success).toBe(true);
    expect(attempts.safeParse(5).success).toBe(true);
    expect(attempts.safeParse(6).success).toBe(false);
    expect(attempts.safeParse(2.5).success).toBe(false);
    expect(SETTING_DEFINITIONS['runPlans.routePerUserPerHour'].defaultValue).toBe(30);
    const perHour = SETTING_DEFINITIONS['runPlans.createPerUserPerHour'].schema;
    expect(perHour.safeParse(0).success).toBe(true);
    expect(perHour.safeParse(-1).success).toBe(false);
    expect(perHour.safeParse(1.5).success).toBe(false);
    expect(perHour.safeParse(1_000_000).success).toBe(false);
    expect(SETTING_DEFINITIONS['runPlans.launchWindowMinutes'].defaultValue).toBe(10);
    const window = SETTING_DEFINITIONS['runPlans.launchWindowMinutes'].schema;
    expect(window.safeParse(1).success).toBe(true);
    expect(window.safeParse(240).success).toBe(true);
    expect(window.safeParse(0).success).toBe(false);
    expect(window.safeParse(241).success).toBe(false);
    expect(window.safeParse(1.5).success).toBe(false);
    expect(SETTING_DEFINITIONS['runPlans.launchedRetentionDays'].defaultValue).toBe(90);
    const retention = SETTING_DEFINITIONS['runPlans.launchedRetentionDays'].schema;
    expect(retention.safeParse(0).success).toBe(true); // 0 keeps launched plans forever
    expect(retention.safeParse(3650).success).toBe(true);
    expect(retention.safeParse(3651).success).toBe(false);
    expect(retention.safeParse(-1).success).toBe(false);
    expect(retention.safeParse(1.5).success).toBe(false);
    expect(SETTING_DEFINITIONS['runPlans.launchedRetentionDays'].description).toContain(
      '0 keeps launched plans forever'
    );
    // A cap of zero pending plans would make every generation unusable; use the kill switch.
    expect(SETTING_DEFINITIONS['runPlans.maxPendingPerUser'].schema.safeParse(0).success).toBe(
      false
    );
  });
});

describe('team directory and join-request settings', () => {
  it('declares the contract defaults, scopes and access', () => {
    const expected = {
      'teams.directoryScope': { defaultValue: 'platform', overridableAt: ['ORGANIZATION'] },
      'teams.joinRequestCooldownHours': { defaultValue: 72, overridableAt: [] },
      'teams.joinRequestNotificationRetentionDays': { defaultValue: 30, overridableAt: [] },
      'teams.joinRequestNotifications': { defaultValue: true, overridableAt: [] },
      'teams.joinRequestReviewerEmail': { defaultValue: true, overridableAt: [] },
      'teams.maxCreatedPerUser': { defaultValue: 3, overridableAt: ['ORGANIZATION'] },
      'teams.maxOpenJoinRequests': { defaultValue: 5, overridableAt: [] },
      'teams.selfServiceCreation': { defaultValue: false, overridableAt: ['ORGANIZATION'] },
      'teams.withdrawCooldownHours': { defaultValue: 1, overridableAt: [] },
    } as const;
    for (const [key, want] of Object.entries(expected)) {
      const def = SETTING_DEFINITIONS[key as keyof typeof expected];
      expect(def, key).toMatchObject({
        ...want,
        group: 'teams',
        restartRequired: false,
        runPinned: false,
        writeAccess: 'admin',
      });
      expect(def.schema.safeParse(def.defaultValue).success, key).toBe(true);
    }
  });

  it('bounds each value', () => {
    const accepts = (key: keyof typeof SETTING_DEFINITIONS, value: unknown) =>
      SETTING_DEFINITIONS[key].schema.safeParse(value).success;
    expect(accepts('teams.directoryScope', 'organization')).toBe(true);
    expect(accepts('teams.directoryScope', 'team')).toBe(false);
    expect(accepts('teams.selfServiceCreation', 'true')).toBe(false);
    expect([0, 720].map((v) => accepts('teams.joinRequestCooldownHours', v))).toEqual([true, true]);
    expect([-1, 721, 1.5].map((v) => accepts('teams.joinRequestCooldownHours', v))).toEqual([
      false,
      false,
      false,
    ]);
    expect([0, 720].map((v) => accepts('teams.withdrawCooldownHours', v))).toEqual([true, true]);
    expect([-1, 721, 1.5].map((v) => accepts('teams.withdrawCooldownHours', v))).toEqual([
      false,
      false,
      false,
    ]);
    expect(accepts('teams.joinRequestNotifications', false)).toBe(true);
    expect(accepts('teams.joinRequestNotifications', 'false')).toBe(false);
    expect(accepts('teams.joinRequestReviewerEmail', false)).toBe(true);
    expect(accepts('teams.joinRequestReviewerEmail', 'false')).toBe(false);
    expect([1, 3650].map((v) => accepts('teams.joinRequestNotificationRetentionDays', v))).toEqual([
      true,
      true,
    ]);
    expect(
      [0, 3651, 1.5].map((v) => accepts('teams.joinRequestNotificationRetentionDays', v))
    ).toEqual([false, false, false]);
    expect([1, 100].map((v) => accepts('teams.maxCreatedPerUser', v))).toEqual([true, true]);
    expect([0, 101].map((v) => accepts('teams.maxCreatedPerUser', v))).toEqual([false, false]);
    expect([1, 50].map((v) => accepts('teams.maxOpenJoinRequests', v))).toEqual([true, true]);
    expect([0, 51].map((v) => accepts('teams.maxOpenJoinRequests', v))).toEqual([false, false]);
  });
});

describe('models.selectableAllowlist', () => {
  const def = SETTING_DEFINITIONS['models.selectableAllowlist'];
  const ok = (v: unknown) => def.schema.safeParse(v).success;

  it('is an admin-only, live team/organization list that defaults to empty', () => {
    expect(def).toMatchObject({
      defaultValue: [],
      group: 'models',
      overridableAt: ['TEAM', 'ORGANIZATION'],
      restartRequired: false,
      runPinned: false,
      writeAccess: 'admin',
    });
  });

  it('accepts valid specs and refuses a malformed one', () => {
    expect(ok(['anthropic/claude-opus-5-5', 'openai/gpt-6.1-sol'])).toBe(true);
    expect(ok([])).toBe(true);
    expect(ok(['no-slash'])).toBe(false);
    expect(ok([''])).toBe(false);
  });

  it('refuses duplicates and more than 50 specs', () => {
    expect(ok(['openai/gpt-6.1-sol', 'openai/gpt-6.1-sol'])).toBe(false);
    const many = (n: number) => Array.from({ length: n }, (_, i) => `openai/model-${i}`);
    expect(ok(many(50))).toBe(true);
    expect(ok(many(51))).toBe(false);
  });
});
