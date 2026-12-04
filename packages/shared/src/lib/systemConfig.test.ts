import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@auto-swe/shared/db', () => ({
  prisma: {
    figmaConfig: { findUnique: vi.fn() },
    gitHubApproverApp: { findUnique: vi.fn() },
    gitHubConfig: { findUnique: vi.fn() },
    issueTrackerConfig: { findUnique: vi.fn() },
    knowledgeBaseConfig: { findUnique: vi.fn() },
    workflowDefaults: { findUnique: vi.fn() },
  },
}));

import { prisma } from '@auto-swe/shared/db';
import { encryptSecret } from './crypto.js';
import {
  __resetSmtpPassAliasWarningForTests,
  assertScheduledSweepsEnv,
  assertWorkspaceInfraEnv,
  resolveApproverBotSlugs,
  resolveAuthEmailConfig,
  resolveGitHubApproverAppConfig,
  resolveGitHubBaseUrl,
  resolveGitHubConfig,
  resolveGoogleOAuthConfig,
  resolveIssueTrackerOrigin,
  resolveKnowledgeBaseConfig,
  resolveKnowledgeBaseOrigin,
  resolveOktaOAuthConfig,
  resolveScheduledSweeps,
  resolveStorageConfig,
  resolveWorkflowDefaults,
  resolveWorkspaceInfra,
  validateScheduledSweepsEnv,
  validateWorkspaceInfraEnv,
} from './systemConfig.js';

const findGitHub = vi.mocked(prisma.gitHubConfig.findUnique);
const findApprover = vi.mocked(prisma.gitHubApproverApp.findUnique);
const findWorkflowDefaults = vi.mocked(prisma.workflowDefaults.findUnique);
const findKnowledgeBase = vi.mocked(prisma.knowledgeBaseConfig.findUnique);

/** Encrypt `plaintext` and return the 4 columns a `*AuthTag`/`*Ciphertext`/`*KeyVersion`/`*Nonce`
 * quad decrypts from, keyed with the given column prefix (e.g. `token` -> `tokenCiphertext`). */
function encryptedColumns(prefix: string, plaintext: string): Record<string, unknown> {
  const sealed = encryptSecret(plaintext);
  return {
    [`${prefix}AuthTag`]: Buffer.from(sealed.authTag),
    [`${prefix}Ciphertext`]: Buffer.from(sealed.ciphertext),
    [`${prefix}KeyVersion`]: sealed.keyVersion,
    [`${prefix}Nonce`]: Buffer.from(sealed.nonce),
  };
}

// The sandbox this suite runs in pre-populates some of the very env vars these
// resolvers fall back to (e.g. GITHUB_TOKEN, AWS_SECRET_ACCESS_KEY are set to
// 'proxy-injected' for the outbound HTTPS proxy). Snapshot + clear them so
// "no env configured" assertions aren't polluted by the ambient environment.
const AMBIENT_ENV_KEYS = [
  'GITHUB_TOKEN',
  'GITHUB_WEBHOOK_SECRET',
  'GITHUB_CLIENT_SECRET',
  'GITHUB_CLIENT_ID',
  'GITHUB_APP_CLIENT_SECRET',
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_INSTALLATION_ID',
  'GITHUB_AUTH_MODE',
  'GITHUB_API_URL',
  'GITHUB_URL',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'ARTIFACT_S3_BUCKET',
  'ARTIFACT_S3_ENDPOINT',
  'ARTIFACT_S3_FORCE_PATH_STYLE',
  'ARTIFACT_S3_PREFIX',
  'ARTIFACT_S3_REGION',
  'BRANCH_PREFIX',
  'DEFAULT_TEAM_SLUG',
  'PR_TITLE_TEMPLATE',
  'PR_BODY_TEMPLATE',
  'CI_POLL_DEADLINE_SEC',
  'CI_POLL_GRACE_SEC',
  'CI_POLL_INTERVAL_SEC',
  'CI_WAIT_MODE',
  'KB_PROVIDER',
  'KB_SPACES',
  'KB_BASE_URL',
  'KB_EMAIL',
  'KB_API_TOKEN',
  'REGISTRY_PROXY_PORT',
  'REGISTRY_PROXY_URL',
  'REGISTRY_PROXY_MAX_MAVEN_FILE_BYTES',
  'EGRESS_PROXY_PORT',
  'EGRESS_PROXY_URL',
  'EGRESS_PROXY_BIND',
];

describe('systemConfig resolvers', () => {
  const previousKey = process.env.CONFIG_ENCRYPTION_KEY;
  const previousAmbient = new Map(AMBIENT_ENV_KEYS.map((k) => [k, process.env[k]]));

  beforeEach(() => {
    process.env.CONFIG_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    for (const key of AMBIENT_ENV_KEYS) {
      delete process.env[key];
    }
    findGitHub.mockReset();
    findApprover.mockReset();
    findWorkflowDefaults.mockReset();
    findKnowledgeBase.mockReset();
  });

  afterEach(() => {
    if (previousKey === undefined) {
      delete process.env.CONFIG_ENCRYPTION_KEY;
    } else {
      process.env.CONFIG_ENCRYPTION_KEY = previousKey;
    }
    for (const [key, value] of previousAmbient) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    vi.unstubAllEnvs();
  });

  describe('resolveGitHubApproverAppConfig', () => {
    it('is null when no row exists', async () => {
      findApprover.mockResolvedValue(null);
      expect(await resolveGitHubApproverAppConfig()).toBeNull();
    });

    it('is null unless the id, the slug and the key are all set', async () => {
      const key = encryptedColumns('privateKey', 'pem-body');
      findApprover.mockResolvedValue({ appId: '7', appSlug: 'approver', ...{} } as never);
      expect(await resolveGitHubApproverAppConfig()).toBeNull();
      findApprover.mockResolvedValue({ appId: '7', appSlug: null, ...key } as never);
      expect(await resolveGitHubApproverAppConfig()).toBeNull();
      findApprover.mockResolvedValue({ appId: null, appSlug: 'approver', ...key } as never);
      expect(await resolveGitHubApproverAppConfig()).toBeNull();
    });

    it('decrypts the private key when fully configured', async () => {
      findApprover.mockResolvedValue({
        appId: '7',
        appSlug: 'approver',
        ...encryptedColumns('privateKey', 'pem-body'),
      } as never);
      expect(await resolveGitHubApproverAppConfig()).toEqual({
        appId: '7',
        appSlug: 'approver',
        privateKey: 'pem-body',
      });
    });

    it('never falls back to the main App environment variables', async () => {
      vi.stubEnv('GITHUB_APP_ID', '99');
      vi.stubEnv('GITHUB_APP_PRIVATE_KEY', 'env-key');
      findApprover.mockResolvedValue(null);
      expect(await resolveGitHubApproverAppConfig()).toBeNull();
      findApprover.mockResolvedValue({ appId: null, appSlug: 'approver' } as never);
      expect(await resolveGitHubApproverAppConfig()).toBeNull();
      expect(findGitHub).not.toHaveBeenCalled();
    });
  });

  describe('resolveApproverBotSlugs', () => {
    it('is empty with no row, and reads the slugs without any key', async () => {
      findApprover.mockResolvedValue(null);
      expect(await resolveApproverBotSlugs()).toEqual({ active: null, retired: [] });
      findApprover.mockResolvedValue({
        appId: null,
        appSlug: 'Approver',
        retiredAppSlugs: ['Old-One', 'older'],
      } as never);
      expect(await resolveApproverBotSlugs()).toEqual({
        active: 'approver',
        retired: ['old-one', 'older'],
      });
      findApprover.mockResolvedValue({ appSlug: null, retiredAppSlugs: ['gone'] } as never);
      expect(await resolveApproverBotSlugs()).toEqual({ active: null, retired: ['gone'] });
    });

    it('leaves the secret-bearing config null when unconfigured', async () => {
      findApprover.mockResolvedValue({
        appId: null,
        appSlug: null,
        retiredAppSlugs: ['gone'],
      } as never);
      expect(await resolveGitHubApproverAppConfig()).toBeNull();
    });
  });

  describe('resolveGitHubBaseUrl', () => {
    it('reads only the base URL column, never a secret', async () => {
      findGitHub.mockResolvedValue({ baseUrl: 'https://ghe.example.com' } as never);
      await expect(resolveGitHubBaseUrl()).resolves.toBe('https://ghe.example.com');
      expect(findGitHub).toHaveBeenCalledWith({
        select: { baseUrl: true },
        where: { id: 'default' },
      });
    });

    it('falls back to GITHUB_URL, then github.com, as resolveGitHubConfig does', async () => {
      findGitHub.mockResolvedValue(null);
      await expect(resolveGitHubBaseUrl()).resolves.toBe('https://github.com');
      vi.stubEnv('GITHUB_URL', 'https://github.example.org');
      await expect(resolveGitHubBaseUrl()).resolves.toBe('https://github.example.org');
      expect((await resolveGitHubConfig()).baseUrl).toBe('https://github.example.org');
    });
  });

  describe('resolveGitHubConfig', () => {
    it('decrypts DB values when a row is present', async () => {
      findGitHub.mockResolvedValue({
        apiUrl: 'https://ghe.example.com/api/v3',
        appClientId: 'app-client-id',
        appId: 'app-id',
        appInstallationId: 'install-1',
        authMode: 'app',
        baseUrl: 'https://ghe.example.com',
        ...encryptedColumns('token', 'db-pat-token'),
        ...encryptedColumns('webhookSecret', 'db-webhook-secret'),
        ...encryptedColumns('appClientSecret', 'db-app-secret'),
        ...encryptedColumns('appPrivateKey', 'db-private-key'),
      } as never);

      const config = await resolveGitHubConfig();

      expect(config.token).toBe('db-pat-token');
      expect(config.webhookSecret).toBe('db-webhook-secret');
      expect(config.appClientSecret).toBe('db-app-secret');
      expect(config.appPrivateKey).toBe('db-private-key');
      expect(config.apiUrl).toBe('https://ghe.example.com/api/v3');
      expect(config.baseUrl).toBe('https://ghe.example.com');
      expect(config.appId).toBe('app-id');
      expect(config.appClientId).toBe('app-client-id');
      expect(config.appInstallationId).toBe('install-1');
      expect(config.authMode).toBe('app');
    });

    it('falls back to env vars when no DB row exists', async () => {
      findGitHub.mockResolvedValue(null);
      vi.stubEnv('GITHUB_TOKEN', 'env-pat-token');
      vi.stubEnv('GITHUB_WEBHOOK_SECRET', 'env-webhook-secret');
      vi.stubEnv('GITHUB_URL', 'https://github.example.org');

      const config = await resolveGitHubConfig();

      expect(config.token).toBe('env-pat-token');
      expect(config.webhookSecret).toBe('env-webhook-secret');
      expect(config.baseUrl).toBe('https://github.example.org');
      // No env var set for apiUrl -> baked-in default.
      expect(config.apiUrl).toBe('https://api.github.com');
      expect(config.appId).toBeNull();
      expect(config.authMode).toBeNull();
    });

    it('returns the documented defaults when neither DB nor env is set', async () => {
      findGitHub.mockResolvedValue(null);

      const config = await resolveGitHubConfig();

      expect(config.token).toBeNull();
      expect(config.webhookSecret).toBeNull();
      expect(config.baseUrl).toBe('https://github.com');
      expect(config.apiUrl).toBe('https://api.github.com');
      expect(config.authMode).toBeNull();
    });

    it('prefers the DB value over env when both are present', async () => {
      findGitHub.mockResolvedValue({
        apiUrl: null,
        appClientId: null,
        appId: null,
        appInstallationId: null,
        authMode: null,
        baseUrl: 'https://db-wins.example.com',
        ...encryptedColumns('token', 'db-pat-token'),
        ...encryptedColumns('webhookSecret', 'db-webhook-secret'),
        appClientSecretAuthTag: null,
        appClientSecretCiphertext: null,
        appClientSecretKeyVersion: null,
        appClientSecretNonce: null,
        appPrivateKeyAuthTag: null,
        appPrivateKeyCiphertext: null,
        appPrivateKeyKeyVersion: null,
        appPrivateKeyNonce: null,
      } as never);
      vi.stubEnv('GITHUB_TOKEN', 'env-pat-token');
      vi.stubEnv('GITHUB_URL', 'https://env-loses.example.com');

      const config = await resolveGitHubConfig();

      expect(config.token).toBe('db-pat-token');
      expect(config.baseUrl).toBe('https://db-wins.example.com');
    });
  });

  describe('resolveWorkflowDefaults', () => {
    it('returns DB values when a row is present', async () => {
      findWorkflowDefaults.mockResolvedValue({
        branchPrefix: 'db-branch',
        defaultTeamSlug: 'db-team',
        prBodyTemplate: 'db body',
        prTitleTemplate: 'db title',
      } as never);

      const config = await resolveWorkflowDefaults();

      expect(config.branchPrefix).toBe('db-branch');
      expect(config.defaultTeamSlug).toBe('db-team');
      expect(config.prBodyTemplate).toBe('db body');
      expect(config.prTitleTemplate).toBe('db title');
    });

    it('falls back to env vars when no DB row exists', async () => {
      findWorkflowDefaults.mockResolvedValue(null);
      vi.stubEnv('BRANCH_PREFIX', 'env-branch');
      vi.stubEnv('DEFAULT_TEAM_SLUG', 'env-team');

      const config = await resolveWorkflowDefaults();

      expect(config.branchPrefix).toBe('env-branch');
      expect(config.defaultTeamSlug).toBe('env-team');
    });

    it('returns the documented defaults when neither DB nor env is set', async () => {
      findWorkflowDefaults.mockResolvedValue(null);

      const config = await resolveWorkflowDefaults();

      expect(config.branchPrefix).toBe('auto');
      expect(config.defaultTeamSlug).toBe('default');
      expect(config.prTitleTemplate).toBe('[auto-swe] {{ticketId}}');
      expect(config.prBodyTemplate).toBe('');
    });

    it('prefers the DB value over env when both are present', async () => {
      findWorkflowDefaults.mockResolvedValue({
        branchPrefix: 'db-branch',
        defaultTeamSlug: null,
        prBodyTemplate: null,
        prTitleTemplate: null,
      } as never);
      vi.stubEnv('BRANCH_PREFIX', 'env-branch');

      const config = await resolveWorkflowDefaults();

      expect(config.branchPrefix).toBe('db-branch');
    });

    it('parses positive-int CI env vars, ignoring invalid values', async () => {
      findWorkflowDefaults.mockResolvedValue(null);
      vi.stubEnv('CI_POLL_INTERVAL_SEC', '42');
      vi.stubEnv('CI_POLL_GRACE_SEC', 'not-a-number');
      vi.stubEnv('CI_POLL_DEADLINE_SEC', '-5');
      vi.stubEnv('CI_WAIT_MODE', 'poll');

      const config = await resolveWorkflowDefaults();

      expect(config.ciPollIntervalSec).toBe(42);
      // Invalid -> falls back to the baked-in default.
      expect(config.ciPollGraceSec).toBe(60);
      // Negative -> falls back to the baked-in default.
      expect(config.ciPollDeadlineSec).toBe(14_400);
      expect(config.ciWaitMode).toBe('poll');
    });

    it('defaults ciWaitMode to signal for any value other than "poll"', async () => {
      findWorkflowDefaults.mockResolvedValue(null);
      vi.stubEnv('CI_WAIT_MODE', 'bogus');

      const config = await resolveWorkflowDefaults();

      expect(config.ciWaitMode).toBe('signal');
    });

    it('prefers the DB row over the CI env vars', async () => {
      findWorkflowDefaults.mockResolvedValue({
        ciPollDeadlineSec: 900,
        ciPollGraceSec: 30,
        ciPollIntervalSec: 5,
        ciWaitMode: 'poll',
      } as never);
      // Env says the opposite of every DB value, so a passing assertion can
      // only come from the DB path.
      vi.stubEnv('CI_WAIT_MODE', 'signal');
      vi.stubEnv('CI_POLL_INTERVAL_SEC', '99');
      vi.stubEnv('CI_POLL_GRACE_SEC', '99');
      vi.stubEnv('CI_POLL_DEADLINE_SEC', '99');

      const config = await resolveWorkflowDefaults();

      expect(config.ciWaitMode).toBe('poll');
      expect(config.ciPollIntervalSec).toBe(5);
      expect(config.ciPollGraceSec).toBe(30);
      expect(config.ciPollDeadlineSec).toBe(900);
    });

    it('falls back to the env var per-column when the DB column is null', async () => {
      // Nullable columns are the migration's compatibility contract: a
      // deployment driving these from the environment keeps working until an
      // admin saves the form, and a partially-filled row mixes both sources.
      findWorkflowDefaults.mockResolvedValue({
        ciPollDeadlineSec: null,
        ciPollGraceSec: null,
        ciPollIntervalSec: 7,
        ciWaitMode: null,
      } as never);
      vi.stubEnv('CI_WAIT_MODE', 'poll');
      vi.stubEnv('CI_POLL_GRACE_SEC', '45');

      const config = await resolveWorkflowDefaults();

      expect(config.ciPollIntervalSec).toBe(7); // from the DB
      expect(config.ciWaitMode).toBe('poll'); // from the env
      expect(config.ciPollGraceSec).toBe(45); // from the env
      expect(config.ciPollDeadlineSec).toBe(14_400); // baked-in default
    });
  });

  describe('resolveStorageConfig', () => {
    beforeEach(() => {
      delete process.env.ARTIFACT_FS_DIR;
      delete process.env.ARTIFACT_WRITE_BACKEND;
      delete process.env.ARTIFACT_S3_BUCKET;
    });

    it('writes to Postgres with nothing configured', () => {
      const config = resolveStorageConfig();

      expect(config.writeBackend).toBe('pg');
      expect(config.fsDir).toBeNull();
      expect(config.s3Bucket).toBeNull();
      expect(config.awsSecretAccessKey).toBeNull();
      expect(config.s3ForcePathStyle).toBe(false);
    });

    it('is s3, read entirely from the environment, once a bucket is set', () => {
      vi.stubEnv('ARTIFACT_S3_BUCKET', 'env-bucket');
      vi.stubEnv('ARTIFACT_S3_REGION', 'eu-west-1');
      vi.stubEnv('ARTIFACT_S3_FORCE_PATH_STYLE', 'true');
      vi.stubEnv('AWS_ACCESS_KEY_ID', 'env-access-key');
      vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'env-secret-key');

      const config = resolveStorageConfig();

      expect(config).toMatchObject({
        awsAccessKeyId: 'env-access-key',
        awsSecretAccessKey: 'env-secret-key',
        s3Bucket: 'env-bucket',
        s3ForcePathStyle: true,
        s3Region: 'eu-west-1',
        writeBackend: 's3',
      });
    });

    it('is fs once a directory is set, and keeps reading it after writes move on', () => {
      vi.stubEnv('ARTIFACT_FS_DIR', '/var/lib/auto-swe/artifacts');
      vi.stubEnv('ARTIFACT_S3_BUCKET', 'old-bucket');
      vi.stubEnv('ARTIFACT_WRITE_BACKEND', 's3');

      const config = resolveStorageConfig();

      expect(config.writeBackend).toBe('s3');
      expect(config.fsDir).toBe('/var/lib/auto-swe/artifacts');
      expect(config.s3Bucket).toBe('old-bucket');
    });

    it('derives fs from the directory alone', () => {
      vi.stubEnv('ARTIFACT_FS_DIR', '/srv/artifacts');

      expect(resolveStorageConfig().writeBackend).toBe('fs');
    });

    it('refuses a directory and a bucket together without an explicit choice', () => {
      vi.stubEnv('ARTIFACT_FS_DIR', '/srv/artifacts');
      vi.stubEnv('ARTIFACT_S3_BUCKET', 'bucket-1');

      expect(() => resolveStorageConfig()).toThrow(/ARTIFACT_WRITE_BACKEND/);
    });

    it('honours an explicit selector over the derived one', () => {
      vi.stubEnv('ARTIFACT_FS_DIR', '/srv/artifacts');
      vi.stubEnv('ARTIFACT_S3_BUCKET', 'bucket-1');
      vi.stubEnv('ARTIFACT_WRITE_BACKEND', 'pg');

      expect(resolveStorageConfig().writeBackend).toBe('pg');
    });

    it('refuses a selector whose store is not configured', () => {
      vi.stubEnv('ARTIFACT_WRITE_BACKEND', 'fs');
      expect(() => resolveStorageConfig()).toThrow(/requires ARTIFACT_FS_DIR/);

      vi.stubEnv('ARTIFACT_WRITE_BACKEND', 's3');
      expect(() => resolveStorageConfig()).toThrow(/requires ARTIFACT_S3_BUCKET/);

      vi.stubEnv('ARTIFACT_WRITE_BACKEND', 'disk');
      expect(() => resolveStorageConfig()).toThrow(/must be one of/);
    });

    it('refuses a relative filesystem directory', () => {
      vi.stubEnv('ARTIFACT_FS_DIR', 'data/artifacts');

      expect(() => resolveStorageConfig()).toThrow(/absolute path/);
    });
  });

  describe('resolveGoogleOAuthConfig / resolveOktaOAuthConfig', () => {
    const SIGN_IN_KEYS = [
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'OKTA_ISSUER',
      'OKTA_CLIENT_ID',
      'OKTA_CLIENT_SECRET',
    ];
    beforeEach(() => {
      for (const key of SIGN_IN_KEYS) {
        delete process.env[key];
      }
    });

    it('read the environment and nothing else', () => {
      vi.stubEnv('GOOGLE_CLIENT_ID', 'g-id');
      vi.stubEnv('GOOGLE_CLIENT_SECRET', 'g-secret');
      vi.stubEnv('OKTA_ISSUER', 'https://dev-1.okta.com/oauth2/default///');
      vi.stubEnv('OKTA_CLIENT_ID', 'o-id');
      vi.stubEnv('OKTA_CLIENT_SECRET', 'o-secret');

      expect(resolveGoogleOAuthConfig()).toEqual({ clientId: 'g-id', clientSecret: 'g-secret' });
      expect(resolveOktaOAuthConfig()).toEqual({
        clientId: 'o-id',
        clientSecret: 'o-secret',
        issuer: 'https://dev-1.okta.com/oauth2/default',
      });
    });

    it('are null when unset', () => {
      expect(resolveGoogleOAuthConfig()).toEqual({ clientId: null, clientSecret: null });
      expect(resolveOktaOAuthConfig().issuer).toBeNull();
    });
  });

  describe('resolveWorkspaceInfra', () => {
    const KEYS = [
      'WORKSPACE_MEMORY',
      'WORKSPACE_CPUS',
      'WORKSPACE_PIDS_LIMIT',
      'WORKSPACE_IMAGE',
      'WORKSPACE_IMAGE_PYTHON',
      'WORKSPACE_IMAGE_JVM',
      'WORKSPACE_IMAGE_GO',
      'WORKSPACE_METADATA_BLOCK_IMAGE',
      'WORKSPACE_BLOCK_METADATA',
      'WORKSPACE_BLOCK_PRIVATE_EGRESS',
      'WORKSPACE_RUN_AS_ROOT',
      'WORKSPACE_PRIVATE_EGRESS_ALLOW',
      'WORKSPACE_DISK_LIMIT',
      'WORKER_MAX_CONCURRENT_ACTIVITIES',
      'SCANNER_REGEX_BUDGET_MS',
      'HARNESS_MODEL_PROXY_PORT',
      'HARNESS_MODEL_PROXY_URL',
      'HARNESS_MODEL_PROXY_BIND',
      'EGRESS_PROXY_PORT',
      'EGRESS_PROXY_URL',
      'EGRESS_PROXY_BIND',
      'WORKSPACE_NETWORK',
      'WORKSPACE_DNS',
      'WORKSPACE_BACKEND',
      'K8S_KUBECTL',
      'K8S_WORKSPACE_NAMESPACE',
      'K8S_WORKSPACE_RUNTIME_CLASS',
      'K8S_WORKSPACE_RUN_AS_UID',
      'K8S_WORKSPACE_STORAGE_LIMIT',
      'K8S_WORKSPACE_MAX_LIFETIME_SEC',
      'K8S_WORKSPACE_IMAGE_PULL_SECRETS',
      'K8S_REQUIRE_NETWORK_POLICY',
      'K8S_REQUIRE_RUNTIME_CLASS',
      'WORKSPACE_RUNTIME',
    ];
    beforeEach(() => {
      for (const key of KEYS) {
        delete process.env[key];
      }
    });

    it('reads a per-stack executor image, ignores an invalid one, and has none for node', () => {
      process.env.WORKSPACE_IMAGE_PYTHON = 'registry.example/executor-python:1';
      process.env.WORKSPACE_IMAGE_JVM = 'not an image; rm -rf /';
      process.env.WORKSPACE_IMAGE_GO = '';
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(resolveWorkspaceInfra().stackImages).toEqual({
        python: 'registry.example/executor-python:1',
      });
      err.mockRestore();
    });

    it('lets the operator raise the registry proxy Maven file cap, 512 MiB by default', () => {
      process.env.REGISTRY_PROXY_PORT = '8791';
      expect(resolveWorkspaceInfra().registryProxy?.maxMavenFileBytes).toBe(512 * 1024 * 1024);
      process.env.REGISTRY_PROXY_MAX_MAVEN_FILE_BYTES = String(1024 * 1024 * 1024);
      expect(resolveWorkspaceInfra().registryProxy?.maxMavenFileBytes).toBe(1024 * 1024 * 1024);
      process.env.REGISTRY_PROXY_MAX_MAVEN_FILE_BYTES = 'a lot';
      expect(resolveWorkspaceInfra().registryProxy?.maxMavenFileBytes).toBe(512 * 1024 * 1024);
    });

    it('refuses, at boot, a registry proxy Maven file cap that is not a positive integer', () => {
      vi.stubEnv('REGISTRY_PROXY_MAX_MAVEN_FILE_BYTES', '1.5');
      expect(validateWorkspaceInfraEnv().join('\n')).toContain(
        'REGISTRY_PROXY_MAX_MAVEN_FILE_BYTES'
      );
      vi.stubEnv('REGISTRY_PROXY_MAX_MAVEN_FILE_BYTES', '1073741824');
      expect(validateWorkspaceInfraEnv()).toEqual([]);
    });

    it('opts into the egress proxy with validated worker advertisement', () => {
      expect(resolveWorkspaceInfra().egressProxy).toBeNull();
      process.env.EGRESS_PROXY_PORT = '8792';
      expect(resolveWorkspaceInfra().egressProxy).toEqual({
        bindHost: '0.0.0.0',
        port: 8792,
        url: 'http://host.docker.internal:8792',
      });
      process.env.EGRESS_PROXY_URL = 'http://{hostname}:8792/';
      expect(resolveWorkspaceInfra().egressProxy?.url).toBe(`http://${hostname()}:8792`);
      for (const [key, value] of [
        ['EGRESS_PROXY_PORT', '70000'],
        ['EGRESS_PROXY_URL', 'file:///proxy'],
        ['EGRESS_PROXY_URL', 'http://user:secret@proxy.invalid'],
        ['EGRESS_PROXY_BIND', 'bad address'],
      ]) {
        const previous = process.env[key];
        process.env[key] = value;
        expect(validateWorkspaceInfraEnv().some((issue) => issue.includes(key))).toBe(true);
        if (previous === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous;
        }
      }
      delete process.env.EGRESS_PROXY_PORT;
      delete process.env.EGRESS_PROXY_URL;
    });

    it('returns the built-in defaults when nothing is set', () => {
      expect(resolveWorkspaceInfra()).toEqual({
        backend: 'docker',
        blockMetadata: true,
        blockPrivateEgress: true,
        cpus: 2,
        diskLimit: null,
        dns: ['1.1.1.1', '8.8.8.8'],
        egressProxy: null,
        harnessModelProxy: null,
        image: 'node:24-alpine',
        kubernetes: {
          imagePullSecrets: [],
          kubectl: 'kubectl',
          maxLifetimeSec: 86_400,
          namespace: 'auto-swe-workspaces',
          requireNetworkPolicy: true,
          requireRuntimeClass: false,
          runAsUser: 1000,
          runtimeClassName: null,
          storageLimit: '10Gi',
        },
        maxConcurrentActivities: 10,
        memory: '4g',
        metadataBlockImage: 'alpine:3.20',
        network: null,
        pidsLimit: 512,
        privateEgressAllow: [],
        regexScanBudgetMs: 250,
        registryProxy: null,
        runAsRoot: false,
        runtime: null,
        stackImages: {},
      });
    });

    it('opts out of UID 1000 only for literal true and validates the switch strictly', () => {
      for (const raw of ['', 'false', 'TRUE', 'True', '1', 'yes', ' true ']) {
        vi.stubEnv('WORKSPACE_RUN_AS_ROOT', raw);
        expect(resolveWorkspaceInfra().runAsRoot).toBe(false);
        expect(validateWorkspaceInfraEnv().some((p) => p.includes('WORKSPACE_RUN_AS_ROOT'))).toBe(
          raw !== '' && raw !== 'false'
        );
      }
      vi.stubEnv('WORKSPACE_RUN_AS_ROOT', 'true');
      expect(resolveWorkspaceInfra().runAsRoot).toBe(true);
      expect(validateWorkspaceInfraEnv()).toEqual([]);
    });

    describe('the Kubernetes backend', () => {
      it('is selected only by the literal kubernetes, so a typo stays on Docker', () => {
        vi.stubEnv('WORKSPACE_BACKEND', 'kubernetes');
        expect(resolveWorkspaceInfra().backend).toBe('kubernetes');
        for (const raw of ['Kubernetes', 'k8s', 'true', '']) {
          vi.stubEnv('WORKSPACE_BACKEND', raw);
          expect(resolveWorkspaceInfra().backend).toBe('docker');
        }
      });

      it('reads its settings from the environment', () => {
        vi.stubEnv('K8S_KUBECTL', '/opt/bin/kubectl');
        vi.stubEnv('K8S_WORKSPACE_NAMESPACE', 'agents');
        vi.stubEnv('K8S_WORKSPACE_RUNTIME_CLASS', 'gvisor');
        vi.stubEnv('K8S_WORKSPACE_RUN_AS_UID', '2000');
        vi.stubEnv('K8S_WORKSPACE_STORAGE_LIMIT', '20Gi');
        vi.stubEnv('K8S_WORKSPACE_MAX_LIFETIME_SEC', '7200');
        vi.stubEnv('K8S_WORKSPACE_IMAGE_PULL_SECRETS', 'regcred, other');
        expect(resolveWorkspaceInfra().kubernetes).toEqual({
          imagePullSecrets: ['regcred', 'other'],
          kubectl: '/opt/bin/kubectl',
          maxLifetimeSec: 7200,
          namespace: 'agents',
          requireNetworkPolicy: true,
          requireRuntimeClass: false,
          runAsUser: 2000,
          runtimeClassName: 'gvisor',
          storageLimit: '20Gi',
        });
      });

      it('turns the NetworkPolicy requirement off only with the literal false', () => {
        for (const raw of ['0', 'no', 'False', 'off']) {
          vi.stubEnv('K8S_REQUIRE_NETWORK_POLICY', raw);
          expect(resolveWorkspaceInfra().kubernetes.requireNetworkPolicy).toBe(true);
        }
        vi.stubEnv('K8S_REQUIRE_NETWORK_POLICY', 'false');
        expect(resolveWorkspaceInfra().kubernetes.requireNetworkPolicy).toBe(false);
      });

      it('falls back on a malformed namespace or quantity, and the strict check names them', () => {
        vi.stubEnv('K8S_WORKSPACE_NAMESPACE', 'Not_A_Namespace');
        vi.stubEnv('K8S_WORKSPACE_STORAGE_LIMIT', '10GB');
        vi.stubEnv('WORKSPACE_BACKEND', 'k8s');
        vi.stubEnv('K8S_REQUIRE_NETWORK_POLICY', 'no');
        const { kubernetes } = resolveWorkspaceInfra();
        expect(kubernetes.namespace).toBe('auto-swe-workspaces');
        expect(kubernetes.storageLimit).toBe('10Gi');
        expect(validateWorkspaceInfraEnv()).toEqual([
          `WORKSPACE_BACKEND="k8s" is not 'docker' or 'kubernetes'`,
          'K8S_WORKSPACE_NAMESPACE="Not_A_Namespace" is not a Kubernetes namespace name',
          'K8S_WORKSPACE_STORAGE_LIMIT="10GB" is not a Kubernetes quantity such as 10Gi',
          `K8S_REQUIRE_NETWORK_POLICY="no" is not 'true' or 'false'`,
        ]);
      });
    });

    it('turns the harness model proxy on with a port, advertised at the Docker host alias by default', () => {
      vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '8790');
      expect(resolveWorkspaceInfra().harnessModelProxy).toEqual({
        bindHost: '0.0.0.0',
        port: 8790,
        url: 'http://host.docker.internal:8790',
      });
      vi.stubEnv('HARNESS_MODEL_PROXY_URL', 'http://10.0.0.5:8790/');
      vi.stubEnv('HARNESS_MODEL_PROXY_BIND', '10.0.0.5');
      expect(resolveWorkspaceInfra().harnessModelProxy).toEqual({
        bindHost: '10.0.0.5',
        port: 8790,
        url: 'http://10.0.0.5:8790',
      });
    });

    it('advertises this worker by its own hostname, and joins workspaces to a named network', () => {
      vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '8790');
      vi.stubEnv('HARNESS_MODEL_PROXY_URL', 'http://{hostname}:8790');
      vi.stubEnv('WORKSPACE_NETWORK', 'auto-swe-workspaces');
      const infra = resolveWorkspaceInfra();
      expect(infra.harnessModelProxy?.url).toBe(`http://${hostname()}:8790`);
      expect(infra.network).toBe('auto-swe-workspaces');
    });

    it('leaves the proxy off for a port that is not one, and ignores an unusable URL', () => {
      vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '99999');
      expect(resolveWorkspaceInfra().harnessModelProxy).toBeNull();
      vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '8790');
      vi.stubEnv('HARNESS_MODEL_PROXY_URL', 'http://user:pass@proxy:8790');
      expect(resolveWorkspaceInfra().harnessModelProxy?.url).toBe(
        'http://host.docker.internal:8790'
      );
    });

    it('parses Docker baseline CIDRs and optional quota, with strict boot validation', () => {
      expect(resolveWorkspaceInfra()).toMatchObject({
        blockPrivateEgress: true,
        diskLimit: null,
        privateEgressAllow: [],
      });
      vi.stubEnv('WORKSPACE_PRIVATE_EGRESS_ALLOW', '10.1.0.0/16, fd00::/64,192.168.1.2');
      vi.stubEnv('WORKSPACE_DISK_LIMIT', '20g');
      expect(resolveWorkspaceInfra()).toMatchObject({
        diskLimit: '20g',
        privateEgressAllow: ['10.1.0.0/16', 'fd00::/64', '192.168.1.2'],
      });
      expect(validateWorkspaceInfraEnv()).toEqual([]);
      for (const invalid of [
        '10.0.0.1/33',
        'fd00::/129',
        '10.0.0.1/-1',
        'host',
        '10.0.0.1,',
        '10.0.0.1/24/2',
      ]) {
        vi.stubEnv('WORKSPACE_PRIVATE_EGRESS_ALLOW', invalid);
        expect(validateWorkspaceInfraEnv().join()).toContain('WORKSPACE_PRIVATE_EGRESS_ALLOW');
      }
      vi.stubEnv('WORKSPACE_PRIVATE_EGRESS_ALLOW', '10.0.0.0/8,bad');
      expect(resolveWorkspaceInfra().privateEgressAllow).toEqual(['10.0.0.0/8']);
      for (const invalid of ['0', '0g', '00g', '20;true', '-1g']) {
        vi.stubEnv('WORKSPACE_DISK_LIMIT', invalid);
        expect(resolveWorkspaceInfra().diskLimit).toBeNull();
        expect(validateWorkspaceInfraEnv().join()).toContain('WORKSPACE_DISK_LIMIT');
      }
      vi.stubEnv('WORKSPACE_BLOCK_PRIVATE_EGRESS', 'false');
      expect(resolveWorkspaceInfra().blockPrivateEgress).toBe(false);
      vi.stubEnv('WORKSPACE_BLOCK_PRIVATE_EGRESS', 'no');
      expect(resolveWorkspaceInfra().blockPrivateEgress).toBe(true);
      expect(validateWorkspaceInfraEnv().join()).toContain('WORKSPACE_BLOCK_PRIVATE_EGRESS');
    });

    it('reads each variable', () => {
      vi.stubEnv('WORKSPACE_MEMORY', '8g');
      vi.stubEnv('WORKSPACE_CPUS', '3.5');
      vi.stubEnv('WORKSPACE_PIDS_LIMIT', '1024');
      vi.stubEnv('WORKSPACE_IMAGE', 'node:26-alpine');

      expect(resolveWorkspaceInfra()).toMatchObject({
        cpus: 3.5,
        image: 'node:26-alpine',
        memory: '8g',
        pidsLimit: 1024,
      });
    });

    it('only the literal string "false" disables metadata blocking', () => {
      vi.stubEnv('WORKSPACE_BLOCK_METADATA', 'false');
      expect(resolveWorkspaceInfra().blockMetadata).toBe(false);
      vi.stubEnv('WORKSPACE_BLOCK_METADATA', 'no');
      expect(resolveWorkspaceInfra().blockMetadata).toBe(true);
    });

    describe('WORKSPACE_DNS', () => {
      it('replaces the public resolvers with the listed ones, trimmed', () => {
        vi.stubEnv('WORKSPACE_DNS', '100.64.0.10');
        expect(resolveWorkspaceInfra().dns).toEqual(['100.64.0.10']);
        vi.stubEnv('WORKSPACE_DNS', ' 10.0.0.2 , fd00::53 ');
        expect(resolveWorkspaceInfra().dns).toEqual(['10.0.0.2', 'fd00::53']);
      });

      it('keeps the public resolvers when it is unset or empty', () => {
        vi.stubEnv('WORKSPACE_DNS', '');
        expect(resolveWorkspaceInfra().dns).toEqual(['1.1.1.1', '8.8.8.8']);
      });

      it('falls back to the public resolvers for anything that is not an IP address', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        for (const bad of [
          'dns.internal',
          '10.0.0.2,;rm -rf',
          '10.0.0.2,',
          '999.1.1.1',
          // Accepted by `isIP`, refused by `docker run --dns` or meaningless inside the container.
          'fe80::1%eth0',
          '127.0.0.1',
          '127.0.0.53',
          '::1',
          '0.0.0.0',
          '::',
        ]) {
          vi.stubEnv('WORKSPACE_DNS', bad);
          expect(resolveWorkspaceInfra().dns).toEqual(['1.1.1.1', '8.8.8.8']);
        }
        error.mockRestore();
      });
    });

    it('clamps an oversized concurrency, and ignores an unparseable one', () => {
      vi.stubEnv('WORKER_MAX_CONCURRENT_ACTIVITIES', '2000');
      expect(resolveWorkspaceInfra().maxConcurrentActivities).toBe(1000);
      vi.stubEnv('WORKER_MAX_CONCURRENT_ACTIVITIES', 'lots');
      expect(resolveWorkspaceInfra().maxConcurrentActivities).toBe(10);
    });

    it('falls back to the default for an image that is not a valid reference', () => {
      vi.stubEnv('WORKSPACE_IMAGE', 'my image:latest');
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(resolveWorkspaceInfra().image).toBe('node:24-alpine');
      error.mockRestore();
    });

    describe('validateWorkspaceInfraEnv — the strict check the worker runs at boot', () => {
      it.each(['runsc', 'runsc-host', 'io.containerd.runsc.v1', 'io.containerd.kata.v2', 'runc'])(
        'accepts runtime %s',
        (value) => {
          process.env.WORKSPACE_RUNTIME = value;
          expect(resolveWorkspaceInfra().runtime).toBe(value);
          expect(validateWorkspaceInfraEnv()).toEqual([]);
        }
      );
      it.each([' runsc', 'runsc ', '../runsc', '--privileged', 'runsc;true', 'a'.repeat(129)])(
        'rejects runtime %j',
        (value) => {
          process.env.WORKSPACE_RUNTIME = value;
          expect(validateWorkspaceInfraEnv().join()).toContain('WORKSPACE_RUNTIME');
          expect(() => assertWorkspaceInfraEnv()).toThrow('WORKSPACE_RUNTIME');
        }
      );
      it('requires an explicit boolean for the opt-in RuntimeClass gate', () => {
        process.env.K8S_REQUIRE_RUNTIME_CLASS = 'true';
        expect(resolveWorkspaceInfra().kubernetes.requireRuntimeClass).toBe(true);
        process.env.K8S_REQUIRE_RUNTIME_CLASS = 'false';
        expect(resolveWorkspaceInfra().kubernetes.requireRuntimeClass).toBe(false);
        process.env.K8S_REQUIRE_RUNTIME_CLASS = 'yes';
        expect(validateWorkspaceInfraEnv().join()).toContain('K8S_REQUIRE_RUNTIME_CLASS');
      });
      it('is clean when nothing is set, and when everything is valid', () => {
        expect(validateWorkspaceInfraEnv()).toEqual([]);
        vi.stubEnv('WORKSPACE_MEMORY', '512m');
        vi.stubEnv('WORKSPACE_CPUS', '1.5');
        vi.stubEnv('WORKSPACE_PIDS_LIMIT', '256');
        vi.stubEnv('WORKSPACE_IMAGE', 'registry.example.com/team/base:1.2');
        vi.stubEnv('WORKSPACE_BLOCK_METADATA', 'false');
        vi.stubEnv('WORKER_MAX_CONCURRENT_ACTIVITIES', '20');
        vi.stubEnv('SCANNER_REGEX_BUDGET_MS', '500');
        vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '8790');
        vi.stubEnv('HARNESS_MODEL_PROXY_URL', 'http://172.17.0.1:8790');
        expect(validateWorkspaceInfraEnv()).toEqual([]);
      });

      it('fails the boot on a proxy port or URL the resolver would ignore', () => {
        vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '0');
        vi.stubEnv('HARNESS_MODEL_PROXY_URL', 'ftp://proxy');
        vi.stubEnv('WORKSPACE_NETWORK', 'bad network;rm');
        expect(validateWorkspaceInfraEnv()).toEqual([
          'HARNESS_MODEL_PROXY_PORT="0" is not a port number (1-65535)',
          'HARNESS_MODEL_PROXY_URL="ftp://proxy" is not an http(s) URL with no credentials',
          'WORKSPACE_NETWORK="bad network;rm" is not a Docker network name',
        ]);
      });

      it('fails the boot on a WORKSPACE_DNS entry that is not an IP address', () => {
        vi.stubEnv('WORKSPACE_DNS', '10.0.0.2,dns.internal');
        expect(validateWorkspaceInfraEnv()).toEqual([
          'WORKSPACE_DNS="10.0.0.2,dns.internal" is not a comma-separated list of resolver IP addresses (no zone ids, loopback or unspecified addresses)',
        ]);
        vi.stubEnv('WORKSPACE_DNS', '100.64.0.10,fd00::53');
        expect(validateWorkspaceInfraEnv()).toEqual([]);
      });

      it('fails the boot on a resolver the metadata blackhole would cut off, unless the block is off', () => {
        // On GCE the VPC resolver is the metadata address: blackholed, so every clone would fail.
        for (const address of ['169.254.169.254', '169.254.170.2', 'fd00:ec2::254']) {
          vi.stubEnv('WORKSPACE_DNS', `10.0.0.2,${address}`);
          expect(validateWorkspaceInfraEnv()).toEqual([
            `WORKSPACE_DNS includes ${address}, which WORKSPACE_BLOCK_METADATA blackholes inside every workspace`,
          ]);
        }
        vi.stubEnv('WORKSPACE_DNS', '169.254.169.254');
        vi.stubEnv('WORKSPACE_BLOCK_METADATA', 'false');
        expect(validateWorkspaceInfraEnv()).toEqual([]);
      });

      it('does not treat an oversized number as a problem — the resolver clamps it', () => {
        vi.stubEnv('WORKER_MAX_CONCURRENT_ACTIVITIES', '2000');
        vi.stubEnv('SCANNER_REGEX_BUDGET_MS', '999999');
        expect(validateWorkspaceInfraEnv()).toEqual([]);
      });

      it('reports every unusable value at once, naming the variable and what it should be', () => {
        vi.stubEnv('WORKSPACE_MEMORY', '4g --privileged');
        vi.stubEnv('WORKSPACE_CPUS', 'two');
        vi.stubEnv('WORKSPACE_PIDS_LIMIT', '-1');
        vi.stubEnv('WORKSPACE_IMAGE', 'my image:latest');
        vi.stubEnv('WORKSPACE_METADATA_BLOCK_IMAGE', 'bad image');
        vi.stubEnv('WORKER_MAX_CONCURRENT_ACTIVITIES', 'lots');
        vi.stubEnv('SCANNER_REGEX_BUDGET_MS', '0');
        const problems = validateWorkspaceInfraEnv();
        expect(problems).toHaveLength(7);
        expect(problems[0]).toContain('WORKSPACE_MEMORY="4g --privileged"');
        expect(problems.join('\n')).toContain('WORKER_MAX_CONCURRENT_ACTIVITIES="lots"');
      });

      it('rejects a metadata flag that would read as off but leave blocking on', () => {
        for (const raw of ['0', 'no', 'False', 'off']) {
          vi.stubEnv('WORKSPACE_BLOCK_METADATA', raw);
          expect(validateWorkspaceInfraEnv()).toEqual([
            `WORKSPACE_BLOCK_METADATA=${JSON.stringify(raw)} is not 'true' or 'false'`,
          ]);
        }
      });

      it('refuses a Kubernetes backend with no model proxy, since the provider key would enter the pod', () => {
        vi.stubEnv('WORKSPACE_BACKEND', 'kubernetes');
        const problems = validateWorkspaceInfraEnv();
        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain('HARNESS_MODEL_PROXY_PORT');
        expect(problems[0]).toContain('HARNESS_MODEL_PROXY_URL');
        expect(problems[0]).toContain('WORKSPACE_BACKEND=kubernetes');
        vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '');
        expect(validateWorkspaceInfraEnv()).toHaveLength(1);
      });

      it('accepts a Kubernetes backend with the model proxy configured', () => {
        vi.stubEnv('WORKSPACE_BACKEND', 'kubernetes');
        vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '8790');
        vi.stubEnv('HARNESS_MODEL_PROXY_URL', 'http://auto-swe-worker.auto-swe.svc:8790');
        expect(validateWorkspaceInfraEnv()).toEqual([]);
      });

      it('refuses a Kubernetes model proxy whose URL pods cannot resolve', () => {
        vi.stubEnv('WORKSPACE_BACKEND', 'kubernetes');
        vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '8790');
        for (const url of [
          undefined,
          '',
          'http://host.docker.internal:8790',
          'http://{hostname}:8790',
        ]) {
          vi.stubEnv('HARNESS_MODEL_PROXY_URL', url);
          const problems = validateWorkspaceInfraEnv();
          expect(problems, String(url)).toHaveLength(1);
          expect(problems[0]).toContain('HARNESS_MODEL_PROXY_URL');
          expect(problems[0]).toContain('Service name');
        }
      });

      it('reports an unparseable Kubernetes model proxy URL once', () => {
        vi.stubEnv('WORKSPACE_BACKEND', 'kubernetes');
        vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '8790');
        vi.stubEnv('HARNESS_MODEL_PROXY_URL', 'not a url');
        expect(validateWorkspaceInfraEnv()).toEqual([
          'HARNESS_MODEL_PROXY_URL="not a url" is not an http(s) URL with no credentials',
        ]);
      });

      it('lets the Docker backend leave the model proxy URL unset', () => {
        vi.stubEnv('WORKSPACE_BACKEND', 'docker');
        vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '8790');
        expect(validateWorkspaceInfraEnv()).toEqual([]);
      });

      it('does not report a missing proxy twice when the Kubernetes port is set but unusable', () => {
        vi.stubEnv('WORKSPACE_BACKEND', 'kubernetes');
        vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '0');
        expect(validateWorkspaceInfraEnv()).toEqual([
          'HARNESS_MODEL_PROXY_PORT="0" is not a port number (1-65535)',
        ]);
      });

      describe('the registry proxy on the kubernetes backend', () => {
        beforeEach(() => {
          // The model proxy is valid here, so only the registry rule is exercised.
          vi.stubEnv('WORKSPACE_BACKEND', 'kubernetes');
          vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '8790');
          vi.stubEnv('HARNESS_MODEL_PROXY_URL', 'http://auto-swe-worker.auto-swe.svc:8790');
        });

        it('stays optional: no registry problem when its port is unset', () => {
          expect(validateWorkspaceInfraEnv()).toEqual([]);
        });

        it('refuses a registry proxy URL pods cannot resolve, or one left unset', () => {
          vi.stubEnv('REGISTRY_PROXY_PORT', '8791');
          for (const url of [
            undefined,
            '',
            'http://host.docker.internal:8791',
            'http://{hostname}:8791',
          ]) {
            vi.stubEnv('REGISTRY_PROXY_URL', url);
            const problems = validateWorkspaceInfraEnv();
            expect(problems, String(url)).toHaveLength(1);
            expect(problems[0]).toContain('REGISTRY_PROXY_URL');
            expect(problems[0]).toContain('Service name');
          }
        });

        it('accepts a registry proxy URL with a Service name', () => {
          vi.stubEnv('REGISTRY_PROXY_PORT', '8791');
          vi.stubEnv('REGISTRY_PROXY_URL', 'http://auto-swe-worker.auto-swe.svc:8791');
          expect(validateWorkspaceInfraEnv()).toEqual([]);
        });

        it('reports a malformed registry proxy URL once, by the existing check', () => {
          vi.stubEnv('REGISTRY_PROXY_PORT', '8791');
          vi.stubEnv('REGISTRY_PROXY_URL', 'not a url');
          expect(validateWorkspaceInfraEnv()).toEqual([
            'REGISTRY_PROXY_URL="not a url" is not an http(s) URL with no credentials',
          ]);
        });
      });

      describe('the egress proxy on the kubernetes backend', () => {
        beforeEach(() => {
          vi.stubEnv('WORKSPACE_BACKEND', 'kubernetes');
          vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '8790');
          vi.stubEnv('HARNESS_MODEL_PROXY_URL', 'http://auto-swe-worker.auto-swe.svc:8790');
        });

        it('stays optional: no egress problem when its port is unset', () => {
          expect(validateWorkspaceInfraEnv()).toEqual([]);
        });

        it('refuses an egress proxy URL pods cannot resolve, or one left unset', () => {
          vi.stubEnv('EGRESS_PROXY_PORT', '8792');
          for (const url of [
            undefined,
            '',
            'http://host.docker.internal:8792',
            'http://{hostname}:8792',
          ]) {
            vi.stubEnv('EGRESS_PROXY_URL', url);
            const problems = validateWorkspaceInfraEnv();
            expect(problems, String(url)).toHaveLength(1);
            expect(problems[0]).toContain('EGRESS_PROXY_URL');
            expect(problems[0]).toContain('Service name');
          }
        });

        it('accepts an egress proxy URL with a Service name', () => {
          vi.stubEnv('EGRESS_PROXY_PORT', '8792');
          vi.stubEnv('EGRESS_PROXY_URL', 'http://auto-swe-worker.auto-swe.svc:8792');
          expect(validateWorkspaceInfraEnv()).toEqual([]);
        });

        it('reports a malformed egress proxy URL once, by the existing check', () => {
          vi.stubEnv('EGRESS_PROXY_PORT', '8792');
          vi.stubEnv('EGRESS_PROXY_URL', 'not a url');
          expect(validateWorkspaceInfraEnv()).toEqual([
            'EGRESS_PROXY_URL="not a url" is not an http(s) URL with no credentials',
          ]);
        });
      });

      describe('loopback and unspecified proxy hosts on the kubernetes backend', () => {
        const SELF_HOSTS = [
          'localhost',
          'LOCALHOST',
          'localhost.',
          'proxy.localhost',
          'proxy.localhost.',
          '127.0.0.1',
          '127.1.2.3',
          '[::1]',
          '0.0.0.0',
          '[::]',
          '[::ffff:127.0.0.1]',
          '[::ffff:0.0.0.0]',
          '0.0.0.1',
          '0.255.255.255',
          '2130706433',
          '0177.0.0.1',
          '0x7f.1',
          '127.1',
        ];

        it.each([
          ['HARNESS_MODEL_PROXY', '8790'],
          ['REGISTRY_PROXY', '8791'],
          ['EGRESS_PROXY', '8792'],
        ])('refuses a %s_URL that points at the pod itself', (prefix, port) => {
          vi.stubEnv('WORKSPACE_BACKEND', 'kubernetes');
          vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '8790');
          vi.stubEnv('HARNESS_MODEL_PROXY_URL', 'http://auto-swe-worker.auto-swe.svc:8790');
          vi.stubEnv(`${prefix}_PORT`, port);
          for (const host of SELF_HOSTS) {
            vi.stubEnv(`${prefix}_URL`, `http://${host}:${port}`);
            const problems = validateWorkspaceInfraEnv();
            expect(problems, host).toHaveLength(1);
            expect(problems[0]).toContain(`${prefix}_URL`);
            expect(problems[0]).toContain('Service name');
          }
        });

        it('does not mistake a Service name that merely contains localhost', () => {
          vi.stubEnv('WORKSPACE_BACKEND', 'kubernetes');
          vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '8790');
          vi.stubEnv('HARNESS_MODEL_PROXY_URL', 'http://localhost-proxy.auto-swe.svc:8790');
          expect(validateWorkspaceInfraEnv()).toEqual([]);
        });

        it('leaves the Docker backend free to use a loopback proxy URL', () => {
          vi.stubEnv('WORKSPACE_BACKEND', 'docker');
          vi.stubEnv('HARNESS_MODEL_PROXY_PORT', '8790');
          vi.stubEnv('HARNESS_MODEL_PROXY_URL', 'http://localhost:8790');
          expect(validateWorkspaceInfraEnv()).toEqual([]);
        });
      });

      it('leaves the Docker backend free to run with a registry proxy and no URL', () => {
        vi.stubEnv('WORKSPACE_BACKEND', 'docker');
        vi.stubEnv('REGISTRY_PROXY_PORT', '8791');
        expect(validateWorkspaceInfraEnv()).toEqual([]);
      });

      it('leaves the Docker backend free to run without the model proxy', () => {
        vi.stubEnv('WORKSPACE_BACKEND', 'docker');
        expect(validateWorkspaceInfraEnv()).toEqual([]);
      });

      it('refuses, at boot, a per-stack executor image that is not an image reference', () => {
        vi.stubEnv('WORKSPACE_IMAGE_GO', 'registry.example/executor-go:1');
        expect(validateWorkspaceInfraEnv()).toEqual([]);
        vi.stubEnv('WORKSPACE_IMAGE_JVM', 'bad image; id');
        expect(validateWorkspaceInfraEnv().join('\n')).toContain('WORKSPACE_IMAGE_JVM');
      });

      it('assertWorkspaceInfraEnv throws one error listing every problem, and is silent when valid', () => {
        expect(() => assertWorkspaceInfraEnv()).not.toThrow();
        vi.stubEnv('WORKSPACE_CPUS', 'two');
        vi.stubEnv('WORKSPACE_PIDS_LIMIT', '-1');
        expect(() => assertWorkspaceInfraEnv()).toThrow(
          /Invalid workspace configuration[\s\S]*WORKSPACE_CPUS[\s\S]*WORKSPACE_PIDS_LIMIT/
        );
      });
    });
  });

  describe('scheduled sweeps (environment-only)', () => {
    const KEYS = [
      'REPO_ACCESS_SYNC_ENABLED',
      'REPO_ACCESS_SYNC_CRON',
      'REPO_DEPENDENCY_SCAN_ENABLED',
      'REPO_DEPENDENCY_SCAN_CRON',
      'KNOWLEDGE_BASE_SYNC_ENABLED',
      'KNOWLEDGE_BASE_SYNC_CRON',
      'MODEL_DISCOVERY_ENABLED',
      'MODEL_DISCOVERY_CRON',
      'RUN_REAPER_ENABLED',
      'RUN_REAPER_CRON',
      'WORKSPACE_REAPER_ENABLED',
      'WORKSPACE_REAPER_CRON',
      'SKILL_SOURCE_SYNC_ENABLED',
      'SKILL_SOURCE_SYNC_CRON',
      'MARKETPLACE_SYNC_ENABLED',
      'MARKETPLACE_SYNC_CRON',
      'OUTCOME_REPORT_ENABLED',
      'OUTCOME_REPORT_CRON',
      'AUTOMATION_DECISION_PRUNE_ENABLED',
      'AUTOMATION_DECISION_PRUNE_CRON',
      'AGENT_TRANSCRIPT_PRUNE_ENABLED',
      'AGENT_TRANSCRIPT_PRUNE_CRON',
      'AGENT_TRACE_ROLLUP_ENABLED',
      'AGENT_TRACE_ROLLUP_CRON',
      'AGENT_TRACE_ROLLUP_BACKFILL_DAYS',
      'REPORT_DIGEST_ENABLED',
      'REPORT_DIGEST_CRON',
      'WORKFLOW_RUN_ROLLUP_ENABLED',
      'WORKFLOW_RUN_ROLLUP_CRON',
      'WORKFLOW_RUN_ROLLUP_BACKFILL_DAYS',
      'WORKFLOW_RUN_ROLLUP_RECOMPUTE_DAYS',
      'AUDIT_ACTIVITY_PRUNE_ENABLED',
      'AUDIT_ACTIVITY_PRUNE_CRON',
      'RUN_HISTORY_PRUNE_ENABLED',
      'RUN_HISTORY_PRUNE_CRON',
      'SLACK_CHANNEL_SYNC_ENABLED',
      'SLACK_CHANNEL_SYNC_CRON',
      'SLACK_CHANNEL_SYNC_STALE_HOURS',
    ];
    beforeEach(() => {
      for (const key of KEYS) {
        delete process.env[key];
      }
    });

    it('configures and validates knowledge base sync overrides', () => {
      vi.stubEnv('KNOWLEDGE_BASE_SYNC_ENABLED', 'false');
      vi.stubEnv('KNOWLEDGE_BASE_SYNC_CRON', '0 * * * *');
      expect(resolveScheduledSweeps().knowledgeBaseSync).toEqual({
        cronExpression: '0 * * * *',
        enabled: false,
      });
      expect(validateScheduledSweepsEnv()).toEqual([]);
      vi.stubEnv('KNOWLEDGE_BASE_SYNC_ENABLED', 'yes');
      vi.stubEnv('KNOWLEDGE_BASE_SYNC_CRON', 'daily');
      expect(validateScheduledSweepsEnv()).toEqual(
        expect.arrayContaining([
          expect.stringContaining('KNOWLEDGE_BASE_SYNC_ENABLED'),
          expect.stringContaining('KNOWLEDGE_BASE_SYNC_CRON'),
        ])
      );
    });

    it('defaults: the access sync is off, the dependency scan and model discovery are on', () => {
      expect(resolveScheduledSweeps()).toEqual({
        agentTraceRollup: { backfillDays: 0, cronExpression: '13 1 * * *', enabled: true },
        agentTranscriptPrune: { cronExpression: '57 4 * * *', enabled: true },
        auditActivityPrune: { cronExpression: '7 5 * * *', enabled: true },
        automationDecisionPrune: { cronExpression: '37 4 * * *', enabled: true },
        callbackDelivery: { cronExpression: '* * * * *', enabled: true },
        callbackDeliveryPrune: { cronExpression: '47 4 * * *', enabled: true },
        knowledgeBaseSync: { cronExpression: '*/30 * * * *', enabled: true },
        marketplaceSync: { cronExpression: '53 5 * * *', enabled: true },
        modelDiscovery: { cronExpression: '17 3 * * *', enabled: true },
        outcomeReport: { cronExpression: '37 2 * * 1', enabled: true },
        repoAccess: { cronExpression: '23 * * * *', enabled: false },
        repoDependency: { cronExpression: '0 4 * * *', enabled: true },
        reportDigest: { cronExpression: '0 13 * * 1', enabled: true },
        runHistoryPrune: { cronExpression: '17 5 * * *', enabled: true },
        runPlanSweep: { cronExpression: '*/15 * * * *', enabled: true },
        runReaper: { cronExpression: '*/15 * * * *', enabled: true },
        skillSourceSync: { cronExpression: '41 5 * * *', enabled: true },
        slackChannelSync: { cronExpression: '29 * * * *', enabled: false, staleAfterHours: 6 },
        workflowRunRollup: {
          backfillDays: 0,
          cronExpression: '23 1 * * *',
          enabled: true,
          recomputeDays: 30,
        },
        workspaceReaper: { cronExpression: '*/15 * * * *', enabled: true },
      });
    });

    it('reads each variable', () => {
      vi.stubEnv('REPO_ACCESS_SYNC_ENABLED', 'true');
      vi.stubEnv('REPO_ACCESS_SYNC_CRON', '5 * * * *');
      vi.stubEnv('REPO_DEPENDENCY_SCAN_ENABLED', 'false');
      vi.stubEnv('REPO_DEPENDENCY_SCAN_CRON', '30 2 * * 1');
      vi.stubEnv('MODEL_DISCOVERY_ENABLED', 'false');
      vi.stubEnv('MODEL_DISCOVERY_CRON', '0 5 * * 1');
      vi.stubEnv('RUN_REAPER_ENABLED', 'false');
      vi.stubEnv('RUN_REAPER_CRON', '*/5 * * * *');
      vi.stubEnv('WORKSPACE_REAPER_ENABLED', 'false');
      vi.stubEnv('WORKSPACE_REAPER_CRON', '*/10 * * * *');
      vi.stubEnv('SKILL_SOURCE_SYNC_ENABLED', 'false');
      vi.stubEnv('SKILL_SOURCE_SYNC_CRON', '7 6 * * 2');
      vi.stubEnv('MARKETPLACE_SYNC_ENABLED', 'false');
      vi.stubEnv('MARKETPLACE_SYNC_CRON', '9 7 * * 3');
      vi.stubEnv('OUTCOME_REPORT_ENABLED', 'false');
      vi.stubEnv('OUTCOME_REPORT_CRON', '5 3 * * 2');
      vi.stubEnv('AUTOMATION_DECISION_PRUNE_ENABLED', 'false');
      vi.stubEnv('AUTOMATION_DECISION_PRUNE_CRON', '1 2 * * *');
      vi.stubEnv('CALLBACK_DELIVERY_ENABLED', 'false');
      vi.stubEnv('CALLBACK_DELIVERY_CRON', '*/2 * * * *');
      vi.stubEnv('CALLBACK_DELIVERY_PRUNE_ENABLED', 'false');
      vi.stubEnv('CALLBACK_DELIVERY_PRUNE_CRON', '3 3 * * *');
      vi.stubEnv('AGENT_TRANSCRIPT_PRUNE_ENABLED', 'false');
      vi.stubEnv('AGENT_TRANSCRIPT_PRUNE_CRON', '9 9 * * *');
      vi.stubEnv('AGENT_TRACE_ROLLUP_ENABLED', 'false');
      vi.stubEnv('AGENT_TRACE_ROLLUP_CRON', '2 2 * * *');
      vi.stubEnv('AGENT_TRACE_ROLLUP_BACKFILL_DAYS', '90');
      vi.stubEnv('REPORT_DIGEST_ENABLED', 'false');
      vi.stubEnv('REPORT_DIGEST_CRON', '0 14 * * 1');
      vi.stubEnv('WORKFLOW_RUN_ROLLUP_ENABLED', 'false');
      vi.stubEnv('WORKFLOW_RUN_ROLLUP_CRON', '15 2 * * *');
      vi.stubEnv('WORKFLOW_RUN_ROLLUP_BACKFILL_DAYS', '90');
      vi.stubEnv('WORKFLOW_RUN_ROLLUP_RECOMPUTE_DAYS', '45');
      vi.stubEnv('AUDIT_ACTIVITY_PRUNE_ENABLED', 'false');
      vi.stubEnv('AUDIT_ACTIVITY_PRUNE_CRON', '8 8 * * *');
      vi.stubEnv('RUN_PLAN_SWEEP_ENABLED', 'false');
      vi.stubEnv('RUN_PLAN_SWEEP_CRON', '3 3 * * *');
      vi.stubEnv('RUN_HISTORY_PRUNE_ENABLED', 'false');
      vi.stubEnv('RUN_HISTORY_PRUNE_CRON', '6 6 * * *');
      vi.stubEnv('SLACK_CHANNEL_SYNC_ENABLED', 'true');
      vi.stubEnv('SLACK_CHANNEL_SYNC_CRON', '4 */2 * * *');
      vi.stubEnv('SLACK_CHANNEL_SYNC_STALE_HOURS', '12');
      expect(resolveScheduledSweeps()).toEqual({
        agentTraceRollup: { backfillDays: 90, cronExpression: '2 2 * * *', enabled: false },
        agentTranscriptPrune: { cronExpression: '9 9 * * *', enabled: false },
        auditActivityPrune: { cronExpression: '8 8 * * *', enabled: false },
        automationDecisionPrune: { cronExpression: '1 2 * * *', enabled: false },
        callbackDelivery: { cronExpression: '*/2 * * * *', enabled: false },
        callbackDeliveryPrune: { cronExpression: '3 3 * * *', enabled: false },
        knowledgeBaseSync: { cronExpression: '*/30 * * * *', enabled: true },
        marketplaceSync: { cronExpression: '9 7 * * 3', enabled: false },
        modelDiscovery: { cronExpression: '0 5 * * 1', enabled: false },
        outcomeReport: { cronExpression: '5 3 * * 2', enabled: false },
        repoAccess: { cronExpression: '5 * * * *', enabled: true },
        repoDependency: { cronExpression: '30 2 * * 1', enabled: false },
        reportDigest: { cronExpression: '0 14 * * 1', enabled: false },
        runHistoryPrune: { cronExpression: '6 6 * * *', enabled: false },
        runPlanSweep: { cronExpression: '3 3 * * *', enabled: false },
        runReaper: { cronExpression: '*/5 * * * *', enabled: false },
        skillSourceSync: { cronExpression: '7 6 * * 2', enabled: false },
        slackChannelSync: { cronExpression: '4 */2 * * *', enabled: true, staleAfterHours: 12 },
        workflowRunRollup: {
          backfillDays: 90,
          cronExpression: '15 2 * * *',
          enabled: false,
          recomputeDays: 45,
        },
        workspaceReaper: { cronExpression: '*/10 * * * *', enabled: false },
      });
    });

    it('falls back to the default for a value it cannot use', () => {
      vi.stubEnv('KNOWLEDGE_BASE_SYNC_CRON', 'daily');
      vi.stubEnv('KNOWLEDGE_BASE_SYNC_ENABLED', 'yes');
      expect(resolveScheduledSweeps().knowledgeBaseSync).toEqual({
        cronExpression: '*/30 * * * *',
        enabled: true,
      });
      vi.stubEnv('REPO_ACCESS_SYNC_ENABLED', 'yes');
      vi.stubEnv('REPO_DEPENDENCY_SCAN_CRON', 'daily');
      vi.stubEnv('MODEL_DISCOVERY_ENABLED', 'off');
      vi.stubEnv('RUN_REAPER_CRON', 'often');
      vi.stubEnv('WORKSPACE_REAPER_ENABLED', 'maybe');
      vi.stubEnv('SKILL_SOURCE_SYNC_ENABLED', 'off');
      vi.stubEnv('MARKETPLACE_SYNC_ENABLED', 'off');
      vi.stubEnv('SLACK_CHANNEL_SYNC_STALE_HOURS', '0');
      const sweeps = resolveScheduledSweeps();
      expect(sweeps.repoAccess.enabled).toBe(false);
      expect(sweeps.repoDependency.cronExpression).toBe('0 4 * * *');
      expect(sweeps.modelDiscovery.enabled).toBe(true);
      expect(sweeps.runReaper.cronExpression).toBe('*/15 * * * *');
      expect(sweeps.workspaceReaper.enabled).toBe(true);
      expect(sweeps.skillSourceSync.enabled).toBe(true);
      expect(sweeps.marketplaceSync.enabled).toBe(true);
      expect(sweeps.slackChannelSync.staleAfterHours).toBe(6);
    });

    describe('validateScheduledSweepsEnv — the strict check the gateway runs at boot', () => {
      it('is clean when nothing is set, and when everything is valid', () => {
        expect(validateScheduledSweepsEnv()).toEqual([]);
        vi.stubEnv('REPO_ACCESS_SYNC_ENABLED', 'true');
        vi.stubEnv('REPO_ACCESS_SYNC_CRON', '*/15 * * * *');
        vi.stubEnv('REPO_DEPENDENCY_SCAN_ENABLED', 'false');
        vi.stubEnv('REPO_DEPENDENCY_SCAN_CRON', '0 4 * * *');
        vi.stubEnv('MODEL_DISCOVERY_ENABLED', 'true');
        vi.stubEnv('MODEL_DISCOVERY_CRON', '17 3 * * *');
        vi.stubEnv('RUN_REAPER_ENABLED', 'true');
        vi.stubEnv('RUN_REAPER_CRON', '*/15 * * * *');
        vi.stubEnv('WORKSPACE_REAPER_ENABLED', 'true');
        vi.stubEnv('WORKSPACE_REAPER_CRON', '*/15 * * * *');
        vi.stubEnv('SKILL_SOURCE_SYNC_ENABLED', 'true');
        vi.stubEnv('SKILL_SOURCE_SYNC_CRON', '41 5 * * *');
        vi.stubEnv('MARKETPLACE_SYNC_ENABLED', 'true');
        vi.stubEnv('MARKETPLACE_SYNC_CRON', '53 5 * * *');
        vi.stubEnv('OUTCOME_REPORT_ENABLED', 'true');
        vi.stubEnv('OUTCOME_REPORT_CRON', '37 2 * * 1');
        expect(validateScheduledSweepsEnv()).toEqual([]);
      });

      it('rejects a flag that would silently become the opposite default', () => {
        // `REPO_DEPENDENCY_SCAN_ENABLED=0` reads as "off", but the lenient
        // resolver would fall back to the default, which is on.
        for (const raw of ['0', 'no', 'False', 'off']) {
          vi.stubEnv('REPO_DEPENDENCY_SCAN_ENABLED', raw);
          expect(validateScheduledSweepsEnv()).toEqual([
            `REPO_DEPENDENCY_SCAN_ENABLED=${JSON.stringify(raw)} is not 'true' or 'false'`,
          ]);
        }
      });

      it('rejects an unusable skill-source sync flag or cron', () => {
        vi.stubEnv('SKILL_SOURCE_SYNC_ENABLED', 'off');
        vi.stubEnv('SKILL_SOURCE_SYNC_CRON', 'daily');
        const problems = validateScheduledSweepsEnv();
        expect(problems).toHaveLength(2);
        expect(problems.join('\n')).toContain('SKILL_SOURCE_SYNC_ENABLED="off"');
        expect(problems.join('\n')).toContain('SKILL_SOURCE_SYNC_CRON="daily"');
      });

      it('rejects an unusable usage rollup flag, cron or backfill', () => {
        vi.stubEnv('AGENT_TRACE_ROLLUP_ENABLED', 'on');
        vi.stubEnv('AGENT_TRACE_ROLLUP_CRON', 'nightly');
        vi.stubEnv('AGENT_TRACE_ROLLUP_BACKFILL_DAYS', '-1');
        const problems = validateScheduledSweepsEnv().join('\n');
        expect(problems).toContain('AGENT_TRACE_ROLLUP_ENABLED="on"');
        expect(problems).toContain('AGENT_TRACE_ROLLUP_CRON="nightly"');
        expect(problems).toContain('AGENT_TRACE_ROLLUP_BACKFILL_DAYS="-1"');
        vi.stubEnv('AGENT_TRACE_ROLLUP_BACKFILL_DAYS', 'abc');
        expect(resolveScheduledSweeps().agentTraceRollup.backfillDays).toBe(0);
      });

      it('rejects an unusable Slack channel sync flag, cron or staleness', () => {
        vi.stubEnv('SLACK_CHANNEL_SYNC_ENABLED', 'on');
        vi.stubEnv('SLACK_CHANNEL_SYNC_CRON', 'hourly');
        vi.stubEnv('SLACK_CHANNEL_SYNC_STALE_HOURS', '1.5');
        const problems = validateScheduledSweepsEnv().join('\n');
        expect(problems).toContain('SLACK_CHANNEL_SYNC_ENABLED="on"');
        expect(problems).toContain('SLACK_CHANNEL_SYNC_CRON="hourly"');
        expect(problems).toContain('SLACK_CHANNEL_SYNC_STALE_HOURS="1.5"');
      });

      it('rejects a cron expression that is not five fields, and reports every problem', () => {
        vi.stubEnv('REPO_ACCESS_SYNC_CRON', 'hourly');
        vi.stubEnv('REPO_DEPENDENCY_SCAN_CRON', '0 4 * *');
        vi.stubEnv('REPO_ACCESS_SYNC_ENABLED', 'maybe');
        const problems = validateScheduledSweepsEnv();
        expect(problems).toHaveLength(3);
        expect(problems.join('\n')).toContain('REPO_ACCESS_SYNC_CRON="hourly"');
        expect(problems.join('\n')).toContain('REPO_DEPENDENCY_SCAN_CRON="0 4 * *"');
      });

      it('assertScheduledSweepsEnv throws one error listing every problem, and is silent when valid', () => {
        expect(() => assertScheduledSweepsEnv()).not.toThrow();
        vi.stubEnv('REPO_ACCESS_SYNC_CRON', 'hourly');
        vi.stubEnv('REPO_ACCESS_SYNC_ENABLED', 'maybe');
        expect(() => assertScheduledSweepsEnv()).toThrow(
          /Invalid scheduled-sweep configuration[\s\S]*REPO_ACCESS_SYNC_ENABLED[\s\S]*REPO_ACCESS_SYNC_CRON/
        );
      });
    });
  });

  describe('resolveKnowledgeBaseConfig', () => {
    it('maps a DB "notion" provider and DB spaces array', async () => {
      findKnowledgeBase.mockResolvedValue({
        apiTokenAuthTag: null,
        apiTokenCiphertext: null,
        apiTokenKeyVersion: null,
        apiTokenNonce: null,
        baseUrl: 'https://api.notion.com',
        email: null,
        enabled: true,
        maxPages: 25,
        provider: 'notion',
        spaces: ['db-space-1', 'db-space-2'],
      } as never);

      const config = await resolveKnowledgeBaseConfig();

      expect(config.provider).toBe('notion');
      expect(config.enabled).toBe(true);
      expect(config.maxPages).toBe(25);
      expect(config.spaces).toEqual(['db-space-1', 'db-space-2']);
    });

    it('maps a DB "confluence" provider distinctly from "notion"', async () => {
      findKnowledgeBase.mockResolvedValue({
        apiTokenAuthTag: null,
        apiTokenCiphertext: null,
        apiTokenKeyVersion: null,
        apiTokenNonce: null,
        baseUrl: null,
        email: null,
        enabled: false,
        maxPages: null,
        provider: 'confluence',
        spaces: [],
      } as never);

      const config = await resolveKnowledgeBaseConfig();

      expect(config.provider).toBe('confluence');
    });

    it('falls back to KB_SPACES env parsing (trimmed, empty entries dropped) when DB spaces is empty', async () => {
      findKnowledgeBase.mockResolvedValue(null);
      vi.stubEnv('KB_PROVIDER', 'notion');
      vi.stubEnv('KB_SPACES', ' env-space-1 , env-space-2 ,, ');

      const config = await resolveKnowledgeBaseConfig();

      expect(config.provider).toBe('notion');
      expect(config.spaces).toEqual(['env-space-1', 'env-space-2']);
    });

    it('returns a null provider for an unrecognized value', async () => {
      findKnowledgeBase.mockResolvedValue(null);
      vi.stubEnv('KB_PROVIDER', 'something-else');

      const config = await resolveKnowledgeBaseConfig();

      expect(config.provider).toBeNull();
      expect(config.enabled).toBe(false);
      expect(config.spaces).toEqual([]);
    });
  });
});

describe('resolveKnowledgeBaseOrigin', () => {
  it('reads the origin without decrypting the integration token', async () => {
    // A token that cannot be decrypted: the full resolver throws on it, and the
    // origin guard a connector URL check uses must not depend on it. A knowledge-base
    // token nobody uses must not be able to break a connection that has its own.
    (prisma.knowledgeBaseConfig.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      allowPrivateNetwork: true,
      apiTokenAuthTag: Buffer.from('not-a-real-tag'),
      apiTokenCiphertext: Buffer.from('garbage'),
      apiTokenKeyVersion: 1,
      apiTokenNonce: Buffer.from('nope'),
      baseUrl: 'https://wiki.example.com',
    });

    await expect(resolveKnowledgeBaseOrigin()).resolves.toEqual({
      allowPrivateNetwork: true,
      baseUrl: 'https://wiki.example.com',
    });
    // It asks for those two fields and nothing else.
    expect(prisma.knowledgeBaseConfig.findUnique).toHaveBeenCalledWith({
      select: { allowPrivateNetwork: true, baseUrl: true },
      where: { id: 'default' },
    });
  });

  it('reads the tracker origin the same way', async () => {
    (prisma.issueTrackerConfig.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      allowPrivateNetwork: false,
      baseUrl: 'https://jira.example.com',
    });

    await expect(resolveIssueTrackerOrigin()).resolves.toEqual({
      allowPrivateNetwork: false,
      baseUrl: 'https://jira.example.com',
    });
    // The full tracker resolver also decrypts the API token and the webhook secret;
    // this one must ask for neither.
    expect(prisma.issueTrackerConfig.findUnique).toHaveBeenCalledWith({
      select: { allowPrivateNetwork: true, baseUrl: true },
      where: { id: 'default' },
    });
  });
});

describe('resolveAuthEmailConfig smtpRequireTls', () => {
  const saved = process.env.SMTP_REQUIRE_TLS;
  afterEach(() => {
    if (saved === undefined) {
      delete process.env.SMTP_REQUIRE_TLS;
    } else {
      process.env.SMTP_REQUIRE_TLS = saved;
    }
  });

  it.each([
    [undefined, false],
    ['', false],
    ['false', false],
    ['0', false],
    ['No', false],
    ['off', false],
    ['true', true],
    ['1', true],
    ['on', true],
    // Not recognisably off: a typo must not leave a plaintext path open.
    ['ture', true],
  ])('reads %j as %s', (raw, expected) => {
    if (raw === undefined) {
      delete process.env.SMTP_REQUIRE_TLS;
    } else {
      process.env.SMTP_REQUIRE_TLS = raw;
    }
    expect(resolveAuthEmailConfig().smtpRequireTls).toBe(expected);
  });
});

describe('resolveAuthEmailConfig SMTP_PASSWORD (SMTP_PASS deprecated alias)', () => {
  const saved = { legacy: process.env.SMTP_PASS, primary: process.env.SMTP_PASSWORD };
  let warn: ReturnType<typeof vi.spyOn>;
  const set = (name: string, value: string | undefined) => {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  };
  beforeEach(() => {
    __resetSmtpPassAliasWarningForTests();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    set('SMTP_PASSWORD', saved.primary);
    set('SMTP_PASS', saved.legacy);
  });

  it('reads SMTP_PASSWORD without warning', () => {
    set('SMTP_PASSWORD', 'new-secret');
    set('SMTP_PASS', undefined);
    expect(resolveAuthEmailConfig().smtpPass).toBe('new-secret');
    expect(warn).not.toHaveBeenCalled();
  });

  it('prefers SMTP_PASSWORD when both are set, without warning', () => {
    set('SMTP_PASSWORD', 'new-secret');
    set('SMTP_PASS', 'old-secret');
    expect(resolveAuthEmailConfig().smtpPass).toBe('new-secret');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
  ])('falls back to SMTP_PASS when SMTP_PASSWORD is %s', (_label, primary) => {
    set('SMTP_PASSWORD', primary);
    set('SMTP_PASS', 'old-secret');
    expect(resolveAuthEmailConfig().smtpPass).toBe('old-secret');
  });

  it('warns once per process, naming both variables and never the value', () => {
    set('SMTP_PASSWORD', undefined);
    set('SMTP_PASS', 'old-secret');
    resolveAuthEmailConfig();
    resolveAuthEmailConfig();
    expect(warn).toHaveBeenCalledTimes(1);
    const text = String(warn.mock.calls[0]?.[0]);
    expect(text).toContain('SMTP_PASS');
    expect(text).toContain('SMTP_PASSWORD');
    expect(text).not.toContain('old-secret');
  });

  it('is null when neither is set', () => {
    set('SMTP_PASSWORD', undefined);
    set('SMTP_PASS', undefined);
    expect(resolveAuthEmailConfig().smtpPass).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
});
