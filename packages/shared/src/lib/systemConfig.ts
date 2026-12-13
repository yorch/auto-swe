import { isIP } from 'node:net';
import { hostname } from 'node:os';
import path from 'node:path';
import { DOCKER_IMAGE_REF_RE } from '../workflow/shellImageAllowlist.js';
import { decryptSecret } from './crypto.js';
import { DOCKER_MEMORY_RE } from './dockerMemory.js';
import { hostFamily } from './githubHostScope.js';

// Lazy DB access — defers prisma module load until first resolver call so that
// importing systemConfig.ts in tests doesn't trigger DATABASE_URL validation.
async function db() {
  const { prisma } = await import('../db.js');
  return prisma;
}

/// Shared resolvers for system-level config stored in the singleton config
/// tables (one row each, `id = 'default'`, enforced by a CHECK constraint).
/// Each resolver reads from the DB and falls back to the matching environment
/// variable so that deployments that haven't visited the admin UI yet continue
/// to work unchanged.
///
/// All resolvers are thin async functions with no in-process cache — callers
/// that need caching (worker activities, gateway request handlers) should wrap
/// in their own TTL cache. This keeps the shared package dependency-free of
/// any cache implementation.
///
/// Multi-org readiness (EVOL-3): every resolver accepts an optional
/// `ResolveOpts` whose `orgId` is RESERVED — today all six config tables are
/// singletons (`id = 'default'`) and the parameter is ignored, but new call
/// sites should thread their org context through now so introducing per-org
/// rows later is a resolver-internal change instead of a codebase-wide
/// signature break.

/** Reserved for multi-org config resolution. Ignored while config tables are singletons. */
export interface ResolveOpts {
  orgId?: string;
}

// ─── helpers ─────────────────────────────────────────────────────────────────

type EncryptedRow = {
  ciphertext: Buffer | Uint8Array | null;
  nonce: Buffer | Uint8Array | null;
  authTag: Buffer | Uint8Array | null;
  keyVersion: number | null;
};

function decryptOptional(row: EncryptedRow): string | null {
  if (!row.ciphertext || !row.nonce || !row.authTag || row.keyVersion === null) {
    return null;
  }
  return decryptSecret({
    authTag: row.authTag,
    ciphertext: row.ciphertext,
    keyVersion: row.keyVersion,
    nonce: row.nonce,
  });
}

// ─── GitHub ───────────────────────────────────────────────────────────────────

export interface ResolvedGitHubConfig {
  /// PAT for cloning repos and creating PRs. Null if unconfigured.
  token: string | null;
  /// HMAC secret for validating inbound webhook payloads. Null if unconfigured.
  webhookSecret: string | null;
  /// GitHub OAuth app client ID for BetterAuth social sign-in.
  oauthClientId: string | null;
  /// GitHub OAuth app client secret for BetterAuth social sign-in.
  oauthClientSecret: string | null;
  /// Base URL for git clone (default: https://github.com)
  baseUrl: string;
  /// Octokit REST API base URL (default: https://api.github.com)
  apiUrl: string;
  /// GitHub App numeric ID.
  appId: string | null;
  /// GitHub App client ID.
  appClientId: string | null;
  /// GitHub App client secret.
  appClientSecret: string | null;
  /// GitHub App PEM private key for JWT signing.
  appPrivateKey: string | null;
  /// Installation ID for the GitHub App on the target org/account.
  appInstallationId: string | null;
  /// Auth mode: 'pat' | 'app' | null (null = auto: use app if fully configured, else PAT).
  authMode: string | null;
  /// The host family these credentials belong to. `resolveGitHubToken` refuses to mint
  /// or return a credential for any other host. Unset: the family of `apiUrl`.
  credentialHost?: string;
}

/** The instance's GitHub web URL: the stored row's, else `GITHUB_URL`, else github.com. */
function githubBaseUrlOf(row: { baseUrl: string | null } | null): string {
  return row?.baseUrl ?? process.env.GITHUB_URL ?? 'https://github.com';
}

/**
 * The instance's GitHub web URL alone, as `resolveGitHubConfig().baseUrl` resolves it. Reads one
 * column and decrypts no secret, for a caller that needs only the host.
 */
export async function resolveGitHubBaseUrl(_opts?: ResolveOpts): Promise<string> {
  const row = await (await db()).gitHubConfig.findUnique({
    select: { baseUrl: true },
    where: { id: 'default' },
  });
  return githubBaseUrlOf(row);
}

export async function resolveGitHubConfig(_opts?: ResolveOpts): Promise<ResolvedGitHubConfig> {
  const row = await (await db()).gitHubConfig.findUnique({ where: { id: 'default' } });

  const token =
    decryptOptional({
      authTag: row?.tokenAuthTag ?? null,
      ciphertext: row?.tokenCiphertext ?? null,
      keyVersion: row?.tokenKeyVersion ?? null,
      nonce: row?.tokenNonce ?? null,
    }) ??
    process.env.GITHUB_TOKEN ??
    null;

  const webhookSecret =
    decryptOptional({
      authTag: row?.webhookSecretAuthTag ?? null,
      ciphertext: row?.webhookSecretCiphertext ?? null,
      keyVersion: row?.webhookSecretKeyVersion ?? null,
      nonce: row?.webhookSecretNonce ?? null,
    }) ??
    process.env.GITHUB_WEBHOOK_SECRET ??
    null;

  const appClientSecret =
    decryptOptional({
      authTag: row?.appClientSecretAuthTag ?? null,
      ciphertext: row?.appClientSecretCiphertext ?? null,
      keyVersion: row?.appClientSecretKeyVersion ?? null,
      nonce: row?.appClientSecretNonce ?? null,
    }) ??
    process.env.GITHUB_APP_CLIENT_SECRET ??
    null;

  const appPrivateKey =
    decryptOptional({
      authTag: row?.appPrivateKeyAuthTag ?? null,
      ciphertext: row?.appPrivateKeyCiphertext ?? null,
      keyVersion: row?.appPrivateKeyKeyVersion ?? null,
      nonce: row?.appPrivateKeyNonce ?? null,
    }) ??
    process.env.GITHUB_APP_PRIVATE_KEY ??
    null;

  const apiUrl = row?.apiUrl ?? process.env.GITHUB_API_URL ?? 'https://api.github.com';
  return {
    apiUrl,
    appClientId: row?.appClientId ?? process.env.GITHUB_APP_CLIENT_ID ?? null,
    appClientSecret,
    appId: row?.appId ?? process.env.GITHUB_APP_ID ?? null,
    appInstallationId: row?.appInstallationId ?? process.env.GITHUB_APP_INSTALLATION_ID ?? null,
    appPrivateKey,
    authMode: row?.authMode ?? process.env.GITHUB_AUTH_MODE ?? null,
    baseUrl: githubBaseUrlOf(row),
    credentialHost: hostFamily(apiUrl),
    // Sign-in credentials are environment-only: better-auth reads them once at boot.
    oauthClientId: process.env.GITHUB_CLIENT_ID ?? null,
    oauthClientSecret: process.env.GITHUB_CLIENT_SECRET ?? null,
    token,
    webhookSecret,
  };
}

// ─── GitHub approver App ─────────────────────────────────────────────────────

export interface ResolvedGitHubApproverAppConfig {
  /// The approver App's numeric ID. Always different from `GitHubConfig.appId`.
  appId: string;
  /// The App's slug; its reviews are recognised as `<slug>[bot]`.
  appSlug: string;
  /// PEM private key used to sign the approver App's JWTs. Never log it.
  privateKey: string;
}

/**
 * The approver App: a second GitHub App identity whose only job is to approve pull requests the
 * platform opened. DB-only — unlike `resolveGitHubConfig` there is no environment-variable
 * fallback, so a deployment's main App credentials can never stand in for it. Null unless the id,
 * the slug and the private key are all set.
 */
export async function resolveGitHubApproverAppConfig(
  _opts?: ResolveOpts
): Promise<ResolvedGitHubApproverAppConfig | null> {
  const row = await (await db()).gitHubApproverApp.findUnique({ where: { id: 'default' } });
  if (!(row?.appId && row.appSlug)) {
    return null;
  }
  const privateKey = decryptOptional({
    authTag: row.privateKeyAuthTag ?? null,
    ciphertext: row.privateKeyCiphertext ?? null,
    keyVersion: row.privateKeyKeyVersion ?? null,
    nonce: row.privateKeyNonce ?? null,
  });
  if (!privateKey) {
    return null;
  }
  return { appId: row.appId, appSlug: row.appSlug, privateKey };
}

/**
 * The slugs under which the approver App's reviews are recognised: the active one, and those of
 * Apps this row used to hold. Not secret and independent of the private key, so a withdrawal can
 * still name an approval after the credentials were removed. Never throws for a missing row.
 */
export async function resolveApproverBotSlugs(): Promise<{
  active: string | null;
  retired: string[];
}> {
  const row = await (await db()).gitHubApproverApp.findUnique({ where: { id: 'default' } });
  return {
    active: row?.appSlug ? row.appSlug.toLowerCase() : null,
    retired: (row?.retiredAppSlugs ?? []).map((slug) => slug.toLowerCase()),
  };
}

// ─── Slack ────────────────────────────────────────────────────────────────────

export interface ResolvedSlackConfig {
  clientId: string | null;
  clientSecret: string | null;
  signingSecret: string | null;
  botToken: string | null;
}

export async function resolveSlackConfig(_opts?: ResolveOpts): Promise<ResolvedSlackConfig> {
  const row = await (await db()).slackConfig.findUnique({ where: { id: 'default' } });

  const clientSecret =
    decryptOptional({
      authTag: row?.clientSecretAuthTag ?? null,
      ciphertext: row?.clientSecretCiphertext ?? null,
      keyVersion: row?.clientSecretKeyVersion ?? null,
      nonce: row?.clientSecretNonce ?? null,
    }) ??
    process.env.SLACK_CLIENT_SECRET ??
    null;

  const signingSecret =
    decryptOptional({
      authTag: row?.signingSecretAuthTag ?? null,
      ciphertext: row?.signingSecretCiphertext ?? null,
      keyVersion: row?.signingSecretKeyVersion ?? null,
      nonce: row?.signingSecretNonce ?? null,
    }) ??
    process.env.SLACK_SIGNING_SECRET ??
    null;

  const botToken =
    decryptOptional({
      authTag: row?.botTokenAuthTag ?? null,
      ciphertext: row?.botTokenCiphertext ?? null,
      keyVersion: row?.botTokenKeyVersion ?? null,
      nonce: row?.botTokenNonce ?? null,
    }) ??
    process.env.SLACK_BOT_TOKEN ??
    null;

  return {
    botToken,
    clientId: row?.clientId ?? process.env.SLACK_CLIENT_ID ?? null,
    clientSecret,
    signingSecret,
  };
}

// ─── Slack per-workspace bot token (Full multi-workspace) ──────────────────────
//
// The bot token is the ONLY per-workspace Slack secret: in a multi-workspace
// install one Slack app (one signing secret + OAuth client id/secret, all
// singleton in `SlackConfig`) is installed into N workspaces, each yielding a
// distinct `xoxb-…` bot token stored encrypted on its `SlackWorkspace` row.
// A Slack channel id (`C…`) belongs to exactly one workspace, so every post/read
// site — which always has a channel id or a workspace (`T…`) id in hand — can
// resolve the right token here, falling back to the singleton `SlackConfig`
// token so single-workspace installs (and channels not yet provisioned) keep
// working unchanged.

/** The encrypted-bot-token columns shared by `SlackWorkspace` and `SlackConfig`. */
type WorkspaceTokenRow = {
  botTokenCiphertext: Buffer | Uint8Array | null;
  botTokenNonce: Buffer | Uint8Array | null;
  botTokenAuthTag: Buffer | Uint8Array | null;
  botTokenKeyVersion: number | null;
};

const WORKSPACE_TOKEN_SELECT = {
  botTokenAuthTag: true,
  botTokenCiphertext: true,
  botTokenKeyVersion: true,
  botTokenNonce: true,
} as const;

function decryptWorkspaceToken(row: WorkspaceTokenRow | null | undefined): string | null {
  if (!row) {
    return null;
  }
  return decryptOptional({
    authTag: row.botTokenAuthTag,
    ciphertext: row.botTokenCiphertext,
    keyVersion: row.botTokenKeyVersion,
    nonce: row.botTokenNonce,
  });
}

/**
 * Resolve the bot token for posting/reading in a specific Slack channel.
 * Prefers the token of the workspace that owns the channel; falls back to the
 * singleton `SlackConfig` token (env included) when the channel isn't a
 * provisioned `SlackChannel` or its workspace never completed the install flow.
 *
 * A Slack channel id is unique within a workspace, so within one install there is
 * normally exactly one active match. Should two workspaces ever share a channel id
 * (astronomically unlikely), resolution is made deterministic by preferring the
 * row whose workspace has completed install (`installedAt` set, nulls last) — i.e.
 * the workspace that actually has a per-workspace token — rather than an arbitrary
 * first match.
 */
export async function resolveSlackBotTokenForSlackChannel(
  slackChannelId: string
): Promise<string | null> {
  const channel = await (await db()).slackChannel.findFirst({
    orderBy: { workspace: { installedAt: { nulls: 'last', sort: 'desc' } } },
    select: { workspace: { select: WORKSPACE_TOKEN_SELECT } },
    where: { isActive: true, slackChannelId },
  });
  return decryptWorkspaceToken(channel?.workspace) ?? (await resolveSlackConfig()).botToken;
}

/**
 * Resolve the bot token for a workspace by its Slack team id (`T…`). Used by the
 * surfaces that key off the workspace rather than a channel — App Home publish,
 * slash-command modals. Falls back to the singleton `SlackConfig` token.
 */
export async function resolveSlackBotTokenForWorkspace(
  slackTeamId: string
): Promise<string | null> {
  const workspace = await (await db()).slackWorkspace.findUnique({
    select: WORKSPACE_TOKEN_SELECT,
    where: { slackTeamId },
  });
  return decryptWorkspaceToken(workspace) ?? (await resolveSlackConfig()).botToken;
}

// ─── Storage ──────────────────────────────────────────────────────────────────

export type ArtifactStoreBackend = 's3' | 'fs' | 'pg';

export interface ResolvedStorageConfig {
  /** Where new artifacts are written. */
  writeBackend: ArtifactStoreBackend;
  /** Mounted directory that holds (and reads) filesystem artifacts, if any. */
  fsDir: string | null;
  s3Bucket: string | null;
  s3Region: string | null;
  s3Endpoint: string | null;
  s3Prefix: string | null;
  s3ForcePathStyle: boolean;
  awsAccessKeyId: string | null;
  awsSecretAccessKey: string | null;
}

/**
 * Environment-only: storage is infrastructure, picked at deploy time.
 *
 * `ARTIFACT_FS_DIR` is read configuration as well as a write target — it is what
 * makes filesystem rows written earlier readable after a deployment switches its
 * writes elsewhere. `ARTIFACT_WRITE_BACKEND` chooses where **new** artifacts go:
 * with it unset, a directory means `fs`, a bucket means `s3`, neither means
 * Postgres; both set is refused rather than silently preferred.
 */
export function resolveStorageConfig(_opts?: ResolveOpts): ResolvedStorageConfig {
  const s3Bucket = process.env.ARTIFACT_S3_BUCKET ?? null;
  const fsDir = process.env.ARTIFACT_FS_DIR?.trim() ? process.env.ARTIFACT_FS_DIR.trim() : null;
  const explicit = process.env.ARTIFACT_WRITE_BACKEND?.trim() || null;

  if (fsDir && !path.isAbsolute(fsDir)) {
    throw new Error(`ARTIFACT_FS_DIR must be an absolute path (found "${fsDir}")`);
  }

  let writeBackend: ArtifactStoreBackend;
  if (explicit) {
    if (explicit !== 's3' && explicit !== 'fs' && explicit !== 'pg') {
      throw new Error(`ARTIFACT_WRITE_BACKEND must be one of s3, fs, pg (found "${explicit}")`);
    }
    if (explicit === 'fs' && !fsDir) {
      throw new Error('ARTIFACT_WRITE_BACKEND=fs requires ARTIFACT_FS_DIR');
    }
    if (explicit === 's3' && !s3Bucket) {
      throw new Error('ARTIFACT_WRITE_BACKEND=s3 requires ARTIFACT_S3_BUCKET');
    }
    writeBackend = explicit;
  } else if (fsDir && s3Bucket) {
    throw new Error(
      'ARTIFACT_FS_DIR and ARTIFACT_S3_BUCKET are both set; set ARTIFACT_WRITE_BACKEND to say which one new artifacts go to'
    );
  } else if (fsDir) {
    writeBackend = 'fs';
  } else if (s3Bucket) {
    writeBackend = 's3';
  } else {
    writeBackend = 'pg';
  }

  return {
    awsAccessKeyId: process.env.AWS_ACCESS_KEY_ID ?? null,
    awsSecretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? null,
    fsDir,
    s3Bucket,
    s3Endpoint: process.env.ARTIFACT_S3_ENDPOINT ?? null,
    s3ForcePathStyle: process.env.ARTIFACT_S3_FORCE_PATH_STYLE === 'true',
    s3Prefix: process.env.ARTIFACT_S3_PREFIX ?? null,
    s3Region: process.env.ARTIFACT_S3_REGION ?? null,
    writeBackend,
  };
}

// ─── Workflow defaults ────────────────────────────────────────────────────────

/** How the engineering workflow waits for CI after opening a PR. */
export type CiWaitMode = 'signal' | 'poll';

export interface ResolvedWorkflowDefaults {
  branchPrefix: string;
  prTitleTemplate: string;
  /// Empty string means use the worker's baked-in default body template.
  prBodyTemplate: string;
  defaultTeamSlug: string;
  /**
   * CI-wait strategy. `signal` (default) blocks for a GitHub webhook; `poll`
   * actively queries the GitHub CI APIs — use it where no inbound webhook can
   * reach the gateway (local dev, air-gapped). Stored on the `WorkflowDefaults`
   * row (edited at `/admin/workflow-defaults`); a null column falls back to `CI_WAIT_MODE`.
   */
  ciWaitMode: CiWaitMode;
  ciPollIntervalSec: number;
  /// After this long with no CI checks present, the poller concludes "passed".
  ciPollGraceSec: number;
  ciPollDeadlineSec: number;

  // ── Tier-2 operator knobs (GLOBAL) ──
  /// Per-tier token budgets keyed by BudgetTier ('STANDARD'|'LARGE'|'EPIC').
  budgetTiers: Record<string, { inputTokens: number; outputTokens: number }>;
  /// Implementer TDD refine-loop cap per run.
  maxTddIterations: number;
  /// Eval-harness attempt cap.
  maxEvalIterations: number;
  /// Lesson-retrieval relevance knobs.
  lessonRetrievalLimit: number;
  lessonRetrievalThreshold: number;
  /// Eval-suite health gate + LLM-judge thresholds.
  evalHealthMaxFlakeRate: number;
  evalHealthMaxStaleRate: number;
  evalHealthMinKappa: number;
  evalJudgeThreshold: number;
}

/** Parse a positive-integer env var, falling back to `fallback` when unset/invalid. */
function envPositiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * DB value wins; otherwise fall back to the env var. Anything other than
 * `'poll'` resolves to `'signal'` at both levels, so a typo degrades to the
 * safe webhook-driven default rather than silently enabling polling.
 */
function resolveCiWaitMode(dbValue: string | null | undefined): CiWaitMode {
  const value = dbValue ?? process.env.CI_WAIT_MODE;
  return value === 'poll' ? 'poll' : 'signal';
}

export async function resolveWorkflowDefaults(
  _opts?: ResolveOpts
): Promise<ResolvedWorkflowDefaults> {
  const row = await (await db()).workflowDefaults.findUnique({ where: { id: 'default' } });
  return {
    branchPrefix: row?.branchPrefix ?? process.env.BRANCH_PREFIX ?? 'auto',

    // Tier-2 knobs: DB value ?? the previously-hardcoded default. `??` (not `||`)
    // so a legitimately-zero override is honored where meaningful.
    budgetTiers: {
      EPIC: {
        inputTokens: row?.budgetEpicInputTokens ?? 20_000_000,
        outputTokens: row?.budgetEpicOutputTokens ?? 5_000_000,
      },
      LARGE: {
        inputTokens: row?.budgetLargeInputTokens ?? 8_000_000,
        outputTokens: row?.budgetLargeOutputTokens ?? 2_000_000,
      },
      STANDARD: {
        inputTokens: row?.budgetStandardInputTokens ?? 2_000_000,
        outputTokens: row?.budgetStandardOutputTokens ?? 500_000,
      },
    },
    // DB-primary with an env fallback, like every other integration setting.
    // A null column means "not configured here", so an existing deployment
    // driving these from the environment keeps working until an admin saves.
    ciPollDeadlineSec:
      row?.ciPollDeadlineSec ?? envPositiveInt(process.env.CI_POLL_DEADLINE_SEC, 14_400),
    ciPollGraceSec: row?.ciPollGraceSec ?? envPositiveInt(process.env.CI_POLL_GRACE_SEC, 60),
    ciPollIntervalSec:
      row?.ciPollIntervalSec ?? envPositiveInt(process.env.CI_POLL_INTERVAL_SEC, 15),
    ciWaitMode: resolveCiWaitMode(row?.ciWaitMode),
    defaultTeamSlug: row?.defaultTeamSlug ?? process.env.DEFAULT_TEAM_SLUG ?? 'default',
    evalHealthMaxFlakeRate: row?.evalHealthMaxFlakeRate ?? 0.1,
    evalHealthMaxStaleRate: row?.evalHealthMaxStaleRate ?? 0.1,
    evalHealthMinKappa: row?.evalHealthMinKappa ?? 0.4,
    evalJudgeThreshold: row?.evalJudgeThreshold ?? 0.5,
    lessonRetrievalLimit: row?.lessonRetrievalLimit ?? 5,
    lessonRetrievalThreshold: row?.lessonRetrievalThreshold ?? 0.7,
    maxEvalIterations: row?.maxEvalIterations ?? 3,
    maxTddIterations: row?.maxTddIterations ?? 5,
    prBodyTemplate: row?.prBodyTemplate ?? process.env.PR_BODY_TEMPLATE ?? '',
    prTitleTemplate:
      row?.prTitleTemplate ?? process.env.PR_TITLE_TEMPLATE ?? '[auto-swe] {{ticketId}}',
  };
}

// ─── Consolidation schedule ───────────────────────────────────────────────────

export interface ResolvedConsolidationConfig {
  /// Whether the Temporal Schedule should be active (unpaused).
  enabled: boolean;
  /// Standard cron expression (5-field) for when to run consolidation.
  cronExpression: string;
  /// Minimum cluster size below which no consolidation is performed.
  minClusterSize: number;
  /// Cosine similarity threshold for grouping lessons into a cluster.
  similarityThreshold: number;
}

export async function resolveConsolidationConfig(
  _opts?: ResolveOpts
): Promise<ResolvedConsolidationConfig> {
  const row = await (await db()).workflowDefaults.findUnique({ where: { id: 'default' } });
  return {
    cronExpression: row?.consolidationCron ?? '0 3 * * 0',
    enabled: row?.consolidationEnabled ?? true,
    minClusterSize: row?.consolidationMinClusterSize ?? 3,
    similarityThreshold: row?.consolidationSimilarityThreshold ?? 0.85,
  };
}

// ─── Eval regression schedule ─────────────────────────────────────────────────

export interface ResolvedEvalScheduleConfig {
  /// Whether the Temporal Schedule should be active (unpaused).
  enabled: boolean;
  /// Standard cron expression (5-field) for when to run the benchmark.
  cronExpression: string;
  /// Benchmark dataset slug to score on each fire.
  datasetSlug: string;
  /// Git ref scored as the candidate (typically the current line, e.g. `main`).
  candidateRef: string;
  /// Git ref scored as the baseline to compare against (e.g. `last-release`).
  baselineRef: string;
}

export async function resolveEvalScheduleConfig(
  _opts?: ResolveOpts
): Promise<ResolvedEvalScheduleConfig> {
  const row = await (await db()).workflowDefaults.findUnique({ where: { id: 'default' } });
  return {
    baselineRef: row?.evalScheduleBaselineRef ?? 'last-release',
    candidateRef: row?.evalScheduleCandidateRef ?? 'main',
    cronExpression: row?.evalScheduleCron ?? '0 7 * * *',
    datasetSlug: row?.evalScheduleDatasetSlug ?? 'swe-implementer-golden',
    // Off by default — needs a seeded dataset + a worker that can reach Docker.
    enabled: row?.evalScheduleEnabled ?? false,
  };
}

// ─── Re-validation schedule ───────────────────────────────────────────────────

export interface ResolvedRevalidationConfig {
  /// Whether the Temporal Schedule should be active (unpaused).
  enabled: boolean;
  /// Standard cron expression (5-field) for when to run re-validation.
  cronExpression: string;
  /// Optional slug substring to filter which datasets are re-validated. Null = all datasets.
  datasetSlug: string | null;
}

export async function resolveRevalidationConfig(
  _opts?: ResolveOpts
): Promise<ResolvedRevalidationConfig> {
  const row = await (await db()).workflowDefaults.findUnique({ where: { id: 'default' } });
  return {
    cronExpression: row?.revalidationCron ?? '0 5 * * 0',
    datasetSlug: row?.revalidationDatasetSlug ?? null,
    // Off by default — needs seeded EvalDatasets + a Docker-capable worker.
    enabled: row?.revalidationEnabled ?? false,
  };
}

// ─── Canary routing ───────────────────────────────────────────────────────────

export interface CanaryConfig {
  enabled: boolean;
  agentKey: string | null;
  candidateVersion: number | null;
  percent: number;
}

export async function resolveCanaryConfig(_opts?: ResolveOpts): Promise<CanaryConfig> {
  const row = await (await db()).workflowDefaults.findUnique({ where: { id: 'default' } });
  return {
    agentKey: row?.canaryAgentKey ?? null,
    candidateVersion: row?.canaryCandidateVersion ?? null,
    enabled: row?.canaryEnabled ?? false,
    percent: row?.canaryPercent ?? 0,
  };
}

// ─── Issue tracker ────────────────────────────────────────────────────────────

export type TrackerProvider = 'jira' | 'linear' | 'github';

// Import the richer config types from the integration registry and re-export them.
import type {
  ResolvedFigmaConfig,
  ResolvedIssueTrackerConfig,
  ResolvedKnowledgeBaseConfig,
} from './integrations/registry.js';

export type { ResolvedFigmaConfig, ResolvedIssueTrackerConfig, ResolvedKnowledgeBaseConfig };

function asTrackerProvider(value: string | null | undefined): TrackerProvider | null {
  return value === 'jira' || value === 'linear' || value === 'github' ? value : null;
}

/**
 * The admin issue-tracker integration's origin and its private-network opt-in,
 * decrypting nothing.
 *
 * The same reasoning as {@link resolveKnowledgeBaseOrigin}: the worker's
 * per-connection URL guard needs these two fields only, and the full resolver also
 * decrypts the API token *and* the webhook secret — either of which failing would
 * then break every Jira connection request that has its own working token.
 */
export async function resolveIssueTrackerOrigin(): Promise<{
  allowPrivateNetwork: boolean;
  baseUrl: string | null;
}> {
  const row = await (await db()).issueTrackerConfig.findUnique({
    select: { allowPrivateNetwork: true, baseUrl: true },
    where: { id: 'default' },
  });
  return {
    allowPrivateNetwork: row?.allowPrivateNetwork ?? false,
    baseUrl: row?.baseUrl ?? process.env.TRACKER_BASE_URL ?? null,
  };
}

export async function resolveIssueTrackerConfig(
  _opts?: ResolveOpts
): Promise<ResolvedIssueTrackerConfig> {
  const row = await (await db()).issueTrackerConfig.findUnique({ where: { id: 'default' } });

  const apiToken =
    decryptOptional({
      authTag: row?.apiTokenAuthTag ?? null,
      ciphertext: row?.apiTokenCiphertext ?? null,
      keyVersion: row?.apiTokenKeyVersion ?? null,
      nonce: row?.apiTokenNonce ?? null,
    }) ??
    process.env.TRACKER_API_TOKEN ??
    null;

  const provider = asTrackerProvider(row?.provider ?? process.env.TRACKER_PROVIDER);

  return {
    allowPrivateNetwork: row?.allowPrivateNetwork ?? false,
    apiToken,
    baseUrl: row?.baseUrl ?? process.env.TRACKER_BASE_URL ?? null,
    defaultProjectKey: row?.defaultProjectKey ?? undefined,
    email: row?.email ?? process.env.TRACKER_EMAIL ?? null,
    epicIssueType: row?.epicIssueType ?? undefined,
    instanceType: row?.instanceType ?? undefined,
    maxRetries: row?.maxRetries ?? undefined,
    provider,
    storyIssueType: row?.storyIssueType ?? undefined,
    storyPointsFieldId: row?.storyPointsFieldId ?? undefined,
    timeoutMs: row?.timeoutMs ?? undefined,
    webhookSecret:
      decryptOptional({
        authTag: row?.webhookSecretAuthTag ?? null,
        ciphertext: row?.webhookSecretCiphertext ?? null,
        keyVersion: row?.webhookSecretKeyVersion ?? null,
        nonce: row?.webhookSecretNonce ?? null,
      }) ?? undefined,
    webhookTriggerStatus: row?.webhookTriggerStatus ?? undefined,
  };
}

export async function resolveKnowledgeBaseConfig(
  _opts?: ResolveOpts
): Promise<ResolvedKnowledgeBaseConfig> {
  const row = await (await db()).knowledgeBaseConfig.findUnique({ where: { id: 'default' } });

  const apiToken =
    decryptOptional({
      authTag: row?.apiTokenAuthTag ?? null,
      ciphertext: row?.apiTokenCiphertext ?? null,
      keyVersion: row?.apiTokenKeyVersion ?? null,
      nonce: row?.apiTokenNonce ?? null,
    }) ??
    process.env.KB_API_TOKEN ??
    null;

  const provider =
    (row?.provider ?? process.env.KB_PROVIDER) === 'confluence'
      ? 'confluence'
      : (row?.provider ?? process.env.KB_PROVIDER) === 'notion'
        ? 'notion'
        : null;

  const spacesEnv = process.env.KB_SPACES
    ? process.env.KB_SPACES.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  return {
    allowPrivateNetwork: row?.allowPrivateNetwork ?? false,
    apiToken,
    baseUrl: row?.baseUrl ?? process.env.KB_BASE_URL ?? null,
    email: row?.email ?? process.env.KB_EMAIL ?? null,
    enabled: row?.enabled ?? false,
    maxPages: row?.maxPages ?? undefined,
    provider,
    spaces: row?.spaces?.length ? row.spaces : spacesEnv,
  };
}

/**
 * The admin knowledge-base integration's origin and its private-network opt-in,
 * decrypting nothing.
 *
 * The worker's per-connection URL guard needs only these two fields. Reading them
 * through {@link resolveKnowledgeBaseConfig} would make the singleton's token a
 * prerequisite: a token that no longer decrypts — a rotated key version, a
 * corrupted tag — would then fail every request through a connection that has a
 * perfectly usable credential of its own.
 */
export async function resolveKnowledgeBaseOrigin(): Promise<{
  allowPrivateNetwork: boolean;
  baseUrl: string | null;
}> {
  const row = await (await db()).knowledgeBaseConfig.findUnique({
    select: { allowPrivateNetwork: true, baseUrl: true },
    where: { id: 'default' },
  });
  return {
    allowPrivateNetwork: row?.allowPrivateNetwork ?? false,
    baseUrl: row?.baseUrl ?? process.env.KB_BASE_URL ?? null,
  };
}

// ─── Figma (design source) ──────────────────────────────────────────────────────

export async function resolveFigmaConfig(_opts?: ResolveOpts): Promise<ResolvedFigmaConfig> {
  const row = await (await db()).figmaConfig.findUnique({ where: { id: 'default' } });

  const apiToken =
    decryptOptional({
      authTag: row?.apiTokenAuthTag ?? null,
      ciphertext: row?.apiTokenCiphertext ?? null,
      keyVersion: row?.apiTokenKeyVersion ?? null,
      nonce: row?.apiTokenNonce ?? null,
    }) ??
    process.env.FIGMA_API_TOKEN ??
    null;

  return {
    apiToken,
    enabled: row?.enabled ?? false,
    maxNodes: row?.maxNodes ?? undefined,
  };
}

// ─── Google OAuth ─────────────────────────────────────────────────────────────

export interface ResolvedGoogleOAuthConfig {
  clientId: string | null;
  clientSecret: string | null;
}

/// Environment-only: better-auth reads these once at gateway boot, so an
/// editable copy in the database could never take effect without a restart.
export function resolveGoogleOAuthConfig(_opts?: ResolveOpts): ResolvedGoogleOAuthConfig {
  return {
    clientId: process.env.GOOGLE_CLIENT_ID ?? null,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? null,
  };
}

// ─── Okta (enterprise SSO) ────────────────────────────────────────────────────

export interface ResolvedOktaOAuthConfig {
  /** Authorization-server issuer, trailing slash stripped. */
  issuer: string | null;
  clientId: string | null;
  clientSecret: string | null;
}

/**
 * Okta OIDC credentials for better-auth's generic-OAuth plugin. All three
 * fields must be present for the provider to register — a partially filled
 * row leaves Okta sign-in off rather than half-configured, because the
 * discovery fetch at gateway boot would fail without an issuer and the token
 * exchange would fail without a secret.
 */
export function resolveOktaOAuthConfig(_opts?: ResolveOpts): ResolvedOktaOAuthConfig {
  const rawIssuer = process.env.OKTA_ISSUER ?? null;

  return {
    clientId: process.env.OKTA_CLIENT_ID ?? null,
    clientSecret: process.env.OKTA_CLIENT_SECRET ?? null,
    // better-auth's `okta()` helper appends `/.well-known/openid-configuration`
    // to whatever it is handed; normalise here so a trailing slash in the
    // environment cannot produce a double slash in the discovery URL.
    issuer: rawIssuer ? rawIssuer.replace(/\/+$/, '') : null,
  };
}

// ─── Runtime / bootstrap configuration ────────────────────────────────────────
// These are deploy-time knobs that do not fit the DB-primary integration pattern
// (they are needed before the gateway/worker can reach the database, or they
// are public URLs used in OAuth redirects and Slack link generation). They are
// still centralized here so callers don't scatter `process.env` reads.

export function resolvePublicUrl(): string {
  return process.env.PUBLIC_URL ?? 'http://localhost:8080';
}

export function resolveWebUrl(): string {
  return process.env.WEB_URL ?? 'http://localhost:3000';
}

export function resolveTemporalAddress(): string {
  return process.env.TEMPORAL_ADDRESS ?? 'localhost:7233';
}

export function resolveOtelExporterEndpoint(): string | undefined {
  return process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
}

export function resolveOtelMetricExportInterval(): number {
  const value = Number(process.env.OTEL_METRIC_EXPORT_INTERVAL);
  return Number.isFinite(value) && value > 0 ? value : 60_000;
}

export interface AuthEmailConfig {
  authFromEmail: string | null;
  resendApiKey: string | null;
  smtpHost: string | null;
  smtpPass: string | null;
  smtpPort: number | undefined;
  /// `SMTP_REQUIRE_TLS`: refuse any SMTP session that is not encrypted (see `docs/configuration.md`).
  smtpRequireTls: boolean;
  smtpUser: string | null;
}

const SMTP_REQUIRE_TLS_OFF = new Set(['', '0', 'false', 'no', 'off']);

/// Only an explicit off value leaves TLS optional. A value that is neither recognisably on nor off
/// (a typo such as `ture`) requires TLS: a security switch that fails open on a typo is not one.
function parseRequireTls(raw: string | undefined): boolean {
  return !SMTP_REQUIRE_TLS_OFF.has((raw ?? '').trim().toLowerCase());
}

let warnedSmtpPassAlias = false;

/// `SMTP_PASSWORD` is the standard name. `SMTP_PASS` is its DEPRECATED alias, still read while
/// `SMTP_PASSWORD` is unset or empty so an older `.env` keeps sending; the first such read logs one
/// warning per process naming both variables (never the value).
function resolveSmtpPassword(): string | null {
  const primary = process.env.SMTP_PASSWORD;
  if (primary) {
    return primary;
  }
  const legacy = process.env.SMTP_PASS; // deprecated alias of SMTP_PASSWORD
  if (!legacy) {
    return primary ?? null;
  }
  if (!warnedSmtpPassAlias) {
    warnedSmtpPassAlias = true;
    console.warn(
      '[config] SMTP_PASS is deprecated; set SMTP_PASSWORD instead (SMTP_PASS is read while SMTP_PASSWORD is unset or empty).'
    );
  }
  return legacy;
}

/// Test-only: re-arm the one-time `SMTP_PASS` deprecation warning.
export function __resetSmtpPassAliasWarningForTests(): void {
  warnedSmtpPassAlias = false;
}

export function resolveAuthEmailConfig(): AuthEmailConfig {
  return {
    authFromEmail: process.env.AUTH_FROM_EMAIL ?? null,
    resendApiKey: process.env.RESEND_API_KEY ?? null,
    smtpHost: process.env.SMTP_HOST ?? null,
    smtpPass: resolveSmtpPassword(),
    smtpPort: process.env.SMTP_PORT ? Number(process.env.SMTP_PORT) : undefined,
    smtpRequireTls: parseRequireTls(process.env.SMTP_REQUIRE_TLS),
    smtpUser: process.env.SMTP_USER ?? null,
  };
}

export interface BetterAuthBootstrapConfig {
  baseUrl: string;
  clientOrigin: string;
  secret: string;
}

export function resolveBetterAuthConfig(): BetterAuthBootstrapConfig {
  return {
    baseUrl: process.env.BETTER_AUTH_URL ?? 'http://localhost:8080',
    clientOrigin: process.env.CORS_ORIGIN?.split(',')[0]?.trim() ?? 'http://localhost:3000',
    secret: process.env.BETTER_AUTH_SECRET ?? '',
  };
}

// ─── Workspace / worker infrastructure (environment-only) ─────────────────────

export interface WorkspaceInfraConfig {
  /// Container caps for every agent workspace.
  memory: string;
  cpus: number;
  pidsLimit: number;
  /// Default base image; an explicit `image` argument to `createWorkspace` wins.
  image: string;
  /// The executor image for a repository whose detected stack is python, jvm or go
  /// (`WORKSPACE_IMAGE_PYTHON|JVM|GO`); a stack with none set runs on `image`. Node has no
  /// entry — `image` is the Node image — and an admin-set `Connection.executorImage`
  /// outranks all of these. Environment-only: an executor image runs next to the clone
  /// credential, so only the deployer may map a stack to one.
  stackImages: Partial<Record<'python' | 'jvm' | 'go', string>>;
  /// NET_ADMIN helper image for baseline and strict Docker egress rules.
  metadataBlockImage: string;
  /// Reject cloud metadata IPs inside every workspace. Only the literal
  /// string `false` turns it off, so a typo cannot disable a security control.
  blockMetadata: boolean;
  blockPrivateEgress: boolean;
  runAsRoot: boolean;
  privateEgressAllow: string[];
  diskLimit: string | null;
  runtime: string | null;
  /// Cap on Temporal activity tasks one worker runs at once (read at boot).
  maxConcurrentActivities: number;
  /// Per-target wall-clock budget for a scanner pattern, in milliseconds.
  regexScanBudgetMs: number;
  /// The worker-side model proxy a harness turn sends its model calls through,
  /// so the workspace container never holds the provider credential. `null`
  /// when `HARNESS_MODEL_PROXY_PORT` is unset: the harness then holds the key.
  harnessModelProxy: HarnessModelProxyConfig | null;
  /// The worker-side npm registry proxy workspaces install packages through,
  /// so the registry credential stays in the worker. `null` when
  /// `REGISTRY_PROXY_PORT` is unset: no registry wiring then happens at all.
  registryProxy: RegistryProxyConfig | null;
  egressProxy: HarnessModelProxyConfig | null;
  /// A Docker network every workspace container joins in place of the default
  /// bridge (`WORKSPACE_NETWORK`), or `null` for the default bridge. A network
  /// the worker also joins is how a workspace reaches the worker's model proxy
  /// without the proxy being published on the host.
  network: string | null;
  /// Resolver IPs handed to every workspace container (`WORKSPACE_DNS`). Public
  /// by default; the Docker baseline admits private resolvers on TCP/UDP 53.
  /// Set an internal one for split-horizon GitHub Enterprise names.
  dns: string[];
  /// Which substrate runs agent workspaces (`WORKSPACE_BACKEND`). Only the
  /// literal `kubernetes` selects pods; anything else is Docker.
  backend: 'docker' | 'kubernetes';
  /// Settings for the Kubernetes backend; read only when `backend` is `kubernetes`.
  kubernetes: KubernetesWorkspaceConfig;
}

export interface KubernetesWorkspaceConfig {
  /// The `kubectl` binary the worker shells out to (`K8S_KUBECTL`).
  kubectl: string;
  /// The one namespace workspace pods live in (`K8S_WORKSPACE_NAMESPACE`).
  namespace: string;
  /// `runtimeClassName` for every workspace pod (gVisor/Kata), or `null` for the cluster default.
  runtimeClassName: string | null;
  /// The uid/gid the workspace container runs as. Explicit because Kubernetes
  /// cannot prove a named image `USER` is non-root (`runAsNonRoot` alone fails
  /// the pod with CreateContainerConfigError). The curated images all use 1000.
  runAsUser: number;
  /// `ephemeral-storage` request and limit, and the size of the workspace volume.
  storageLimit: string;
  /// Hard lifetime of a workspace pod (`activeDeadlineSeconds`); the kubelet
  /// terminates it afterwards, whatever the worker is doing.
  maxLifetimeSec: number;
  /// Names of image pull Secrets in the workspace namespace.
  imagePullSecrets: string[];
  /// Refuse to start unless a probe pod proves NetworkPolicy is enforced.
  /// Only the literal `false` turns it off, so a typo cannot disable it.
  requireNetworkPolicy: boolean;
  requireRuntimeClass: boolean;
}

export interface HarnessModelProxyConfig {
  /// Where the worker listens.
  bindHost: string;
  port: number;
  /// The base URL a workspace container reaches the proxy at.
  url: string;
}

export interface RegistryProxyConfig {
  /// Where the worker listens.
  bindHost: string;
  port: number;
  /// The base URL a workspace container reaches the proxy at.
  url: string;
  /// Tarball cache directory (`REGISTRY_PROXY_CACHE_DIR`); null disables it.
  cacheDir: string | null;
  /// Cache size cap in bytes (`REGISTRY_PROXY_CACHE_MAX_BYTES`, default 2 GiB).
  cacheMaxBytes: number;
}

/// The host a workspace container reaches its Docker host at, through the
/// `host-gateway` alias `createWorkspace` adds when the proxy is advertised there.
export const DOCKER_HOST_ALIAS = 'host.docker.internal';

/// Replaced in `HARNESS_MODEL_PROXY_URL` with this worker's hostname — in a
/// container, its short id, which Docker's DNS resolves on a user-defined
/// network — so each worker replica advertises itself, not a shared alias.
const HOSTNAME_PLACEHOLDER = '{hostname}';

const DOCKER_NETWORK_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
/// A DNS-1123 label (namespace) and subdomain (most other object names).
const K8S_LABEL_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const K8S_NAME_RE = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const K8S_QUANTITY_RE = /^[1-9]\d{0,9}(Ki|Mi|Gi|Ti)?$/;

const PORT_RE = /^\d{1,5}$/;
const isPort = (raw: string) => PORT_RE.test(raw) && Number(raw) >= 1 && Number(raw) <= 65535;
const isHttpUrl = (raw: string) => {
  try {
    const url = new URL(raw.replaceAll(HOSTNAME_PLACEHOLDER, hostname()));
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
    );
  } catch {
    return false;
  }
};

/// Whether a pod can resolve a proxy's host (a `URL.hostname`): not the Docker
/// host alias, and not a loopback or unspecified address, which from a pod points
/// at the pod itself. `URL` normalises shorthand, decimal, octal, hex and mapped
/// forms (`127.1`, `2130706433`, `0177.0.0.1`, `[::ffff:127.0.0.1]`) before this runs.
export function podResolvableHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/\.$/, '');
  return !(
    host === DOCKER_HOST_ALIAS ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^(127|0)\.\d+\.\d+\.\d+$/.test(host) ||
    host === '[::]' ||
    host === '[::1]' ||
    /^\[::ffff:(7f[0-9a-f]{2}|0):[0-9a-f]{1,4}\]$/.test(host)
  );
}

/// Boot-time form of the same rule. The raw string is also checked for the
/// `{hostname}` placeholder, which only the worker pod can resolve.
function podResolvableUrl(raw: string): boolean {
  return !raw.includes(HOSTNAME_PLACEHOLDER) && podResolvableHost(new URL(raw).hostname);
}

function podUnresolvableProblem(key: string): string {
  return (
    `WORKSPACE_BACKEND=kubernetes requires ${key} to be a Service name ` +
    `workspace pods can resolve; unset, ${DOCKER_HOST_ALIAS}, ${HOSTNAME_PLACEHOLDER}, ` +
    'localhost and other loopback or unspecified addresses do not'
  );
}

/// Lenient, like `resolveHarnessModelProxy`: an unusable port turns the proxy
/// off, and an unusable URL falls back to `http://host.docker.internal:$PORT`,
/// rather than throwing; `assertWorkspaceInfraEnv()` is the strict counterpart
/// and runs at worker boot, so a bad value is a failed deploy rather than a
/// silently different one.
function resolveRegistryProxy(): RegistryProxyConfig | null {
  const port = process.env.REGISTRY_PROXY_PORT;
  if (!port || !isPort(port)) {
    return null;
  }
  const url = process.env.REGISTRY_PROXY_URL;
  return {
    bindHost: process.env.REGISTRY_PROXY_BIND || '0.0.0.0',
    cacheDir: process.env.REGISTRY_PROXY_CACHE_DIR || null,
    cacheMaxBytes: boundedEnvInt(
      'REGISTRY_PROXY_CACHE_MAX_BYTES',
      2 * 1024 * 1024 * 1024,
      1024 * 1024,
      Number.MAX_SAFE_INTEGER
    ),
    port: Number(port),
    url: (url && isHttpUrl(url) ? url : `http://${DOCKER_HOST_ALIAS}:${port}`)
      .replaceAll(HOSTNAME_PLACEHOLDER, hostname())
      .replace(/\/+$/, ''),
  };
}

function resolveEgressProxy(): HarnessModelProxyConfig | null {
  const port = process.env.EGRESS_PROXY_PORT;
  if (!port || !isPort(port)) {
    return null;
  }
  const url = process.env.EGRESS_PROXY_URL;
  return {
    bindHost: process.env.EGRESS_PROXY_BIND || '0.0.0.0',
    port: Number(port),
    url: (url && isHttpUrl(url) ? url : `http://${DOCKER_HOST_ALIAS}:${port}`)
      .replaceAll(HOSTNAME_PLACEHOLDER, hostname())
      .replace(/\/+$/, ''),
  };
}

function resolveHarnessModelProxy(): HarnessModelProxyConfig | null {
  const port = process.env.HARNESS_MODEL_PROXY_PORT;
  if (!port || !isPort(port)) {
    return null;
  }
  const url = process.env.HARNESS_MODEL_PROXY_URL;
  return {
    bindHost: process.env.HARNESS_MODEL_PROXY_BIND || '0.0.0.0',
    port: Number(port),
    url: (url && isHttpUrl(url) ? url : `http://${DOCKER_HOST_ALIAS}:${port}`)
      .replaceAll(HOSTNAME_PLACEHOLDER, hostname())
      .replace(/\/+$/, ''),
  };
}

/// Parses a positive integer from the environment, clamped to `[min, max]`.
/// Clamping rather than rejecting: a deployment that has always run
/// `WORKER_MAX_CONCURRENT_ACTIVITIES=2000` must not silently fall to the
/// built-in default because a ceiling was added.
function boundedEnvInt(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number(process.env[name]);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }
  if (parsed > max) {
    console.warn(`[config] clamping ${name}=${parsed} to the maximum ${max}.`);
    return max;
  }
  return Math.max(parsed, min);
}

const warnedInvalidEnv = new Set<string>();

const DEFAULT_WORKSPACE_DNS = ['1.1.1.1', '8.8.8.8'];
const DNS_HINT =
  'a comma-separated list of resolver IP addresses (no zone ids, loopback or unspecified addresses)';
// What `buildMetadataBlockArgs` (activities/workspace.ts) blackholes in every workspace. A resolver
// at one of these (the VPC resolver on GCE is the metadata address) can never answer.
const METADATA_BLOCKED_ADDRESSES = ['169.254.169.254', '169.254.170.2', 'fd00:ec2::254'];

/// A usable `--dns` entry: an IP address, not zoned (`docker run` rejects `fe80::1%eth0`, and a
/// zone means nothing inside the container's namespace), and not loopback or unspecified (those
/// are the container's own namespace, where no resolver listens).
function isResolverAddress(entry: string): boolean {
  const kind = isIP(entry);
  if (kind === 0 || entry.includes('%')) {
    return false;
  }
  const loopbackOrUnspecified =
    kind === 4
      ? /^(127\.|0\.0\.0\.0$)/.test(entry)
      : /^(::1?|0*:0*:0*:0*:0*:0*:0*:[01])$/.test(entry);
  return !loopbackOrUnspecified;
}

/// `null` when any entry is empty or unusable: `docker run --dns` takes addresses only, and an
/// entry reaches a shell command line.
function parseDnsList(raw: string): string[] | null {
  const entries = raw.split(',').map((entry) => entry.trim());
  return entries.every(isResolverAddress) ? entries : null;
}

function workspaceDnsFromEnv(): string[] {
  const raw = process.env.WORKSPACE_DNS;
  if (!raw) {
    return DEFAULT_WORKSPACE_DNS;
  }
  const parsed = parseDnsList(raw);
  if (parsed) {
    return parsed;
  }
  if (!warnedInvalidEnv.has('WORKSPACE_DNS')) {
    warnedInvalidEnv.add('WORKSPACE_DNS');
    console.error(
      `[config] ignoring WORKSPACE_DNS: not ${DNS_HINT}. Using the default '${DEFAULT_WORKSPACE_DNS.join(',')}'.`
    );
  }
  return DEFAULT_WORKSPACE_DNS;
}

/// Reads a string variable that ends up inside a `docker run` command, falling
/// back to `fallback` when it is unset or fails `pattern`. These values used to
/// be validated when an admin saved them; now that nobody saves them, the check
/// moves to the read. An invalid value falls back rather than throwing, because
/// callers include scans that must never abort their activity — and says so
/// once, so a typo in the deploy config does not pass unnoticed.
function validatedEnv(name: string, fallback: string, pattern: RegExp, hint: string): string {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  if (pattern.test(raw)) {
    return raw;
  }
  if (!warnedInvalidEnv.has(name)) {
    warnedInvalidEnv.add(name);
    console.error(`[config] ignoring ${name}: not ${hint}. Using the default '${fallback}'.`);
  }
  return fallback;
}

const DEFAULT_GATEWAY_INTERNAL_URL = 'http://localhost:8080';

/// The gateway as the worker reaches it, for the in-app assistant's tools: they
/// call the gateway's own routes with the user's assistant token. Same variable
/// the web server reads for its own fetches (`API_INTERNAL_URL`), and the same
/// shape: an http(s) origin, optionally with a path prefix. Anything else falls
/// back to the local default and says so once.
export function resolveGatewayInternalUrl(): string {
  const raw = process.env.API_INTERNAL_URL?.trim();
  if (!raw) {
    return DEFAULT_GATEWAY_INTERNAL_URL;
  }
  try {
    const url = new URL(raw);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.search && !url.hash) {
      return raw.replace(/\/+$/, '');
    }
  } catch {
    // Falls through to the warning below.
  }
  if (!warnedInvalidEnv.has('API_INTERNAL_URL')) {
    warnedInvalidEnv.add('API_INTERNAL_URL');
    console.error(
      `[config] ignoring API_INTERNAL_URL: not an http(s) URL. Using '${DEFAULT_GATEWAY_INTERNAL_URL}'.`
    );
  }
  return DEFAULT_GATEWAY_INTERNAL_URL;
}

const IMAGE_HINT = 'a valid Docker image reference';
const DOCKER_DISK_RE = /^(?=[0-9]*[1-9])[0-9]+[bkmg]?$/i;
const DOCKER_RUNTIME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

/// Deploy-time sizing and sidecar images for agent workspaces, plus the worker
/// and scanner bounds. These were admin-editable; they are infrastructure
/// decisions, so they now follow the host the worker runs on.
///
/// Lenient by design: this is read on the scan path, which must never throw, so
/// a bad value falls back to its default. `assertWorkspaceInfraEnv()` is the
/// strict counterpart and runs at worker boot, so a bad value is a failed
/// deploy rather than a silently different one.
function isWorkspaceCidr(value: string): boolean {
  const parts = value.split('/');
  const family = isIP(parts[0] ?? '');
  return (
    family !== 0 &&
    !value.includes('%') &&
    (parts.length === 1 ||
      (parts.length === 2 &&
        /^\d+$/.test(parts[1] ?? '') &&
        Number(parts[1]) <= (family === 4 ? 32 : 128)))
  );
}

/**
 * The default agent workspace image: the curated Node executor image CI builds from
 * `defaults/Dockerfile.node` and publishes beside the app images. It already carries git, bash,
 * Corepack and Yarn, so a run installs nothing at workspace creation. `main` is the tag every
 * published build moves; pin a digest through `WORKSPACE_IMAGE` where a moving tag is not acceptable.
 */
export const DEFAULT_WORKSPACE_IMAGE = 'ghcr.io/yorch/auto-swe/executor-node:main';

export function resolveWorkspaceInfra(): WorkspaceInfraConfig {
  const cpus = Number(process.env.WORKSPACE_CPUS);
  return {
    backend: process.env.WORKSPACE_BACKEND === 'kubernetes' ? 'kubernetes' : 'docker',
    blockMetadata: process.env.WORKSPACE_BLOCK_METADATA !== 'false',
    blockPrivateEgress: process.env.WORKSPACE_BLOCK_PRIVATE_EGRESS !== 'false',
    cpus: Number.isFinite(cpus) && cpus > 0 ? cpus : 2,
    diskLimit:
      validatedEnv('WORKSPACE_DISK_LIMIT', '', DOCKER_DISK_RE, 'a Docker size such as 20g') || null,
    dns: workspaceDnsFromEnv(),
    egressProxy: resolveEgressProxy(),
    harnessModelProxy: resolveHarnessModelProxy(),
    image: validatedEnv(
      'WORKSPACE_IMAGE',
      DEFAULT_WORKSPACE_IMAGE,
      DOCKER_IMAGE_REF_RE,
      IMAGE_HINT
    ),
    kubernetes: {
      imagePullSecrets: (process.env.K8S_WORKSPACE_IMAGE_PULL_SECRETS ?? '')
        .split(',')
        .map((name) => name.trim())
        .filter((name) => K8S_NAME_RE.test(name)),
      kubectl: process.env.K8S_KUBECTL?.trim() || 'kubectl',
      maxLifetimeSec: boundedEnvInt('K8S_WORKSPACE_MAX_LIFETIME_SEC', 86_400, 60, 604_800),
      namespace: validatedEnv(
        'K8S_WORKSPACE_NAMESPACE',
        'auto-swe-workspaces',
        K8S_LABEL_RE,
        'a Kubernetes namespace name'
      ),
      requireNetworkPolicy: process.env.K8S_REQUIRE_NETWORK_POLICY !== 'false',
      requireRuntimeClass: process.env.K8S_REQUIRE_RUNTIME_CLASS === 'true',
      runAsUser: boundedEnvInt('K8S_WORKSPACE_RUN_AS_UID', 1000, 1, 2_147_483_647),
      runtimeClassName:
        validatedEnv('K8S_WORKSPACE_RUNTIME_CLASS', '', K8S_NAME_RE, 'a RuntimeClass name') || null,
      storageLimit: validatedEnv(
        'K8S_WORKSPACE_STORAGE_LIMIT',
        '10Gi',
        K8S_QUANTITY_RE,
        'a Kubernetes quantity such as 10Gi'
      ),
    },
    maxConcurrentActivities: boundedEnvInt('WORKER_MAX_CONCURRENT_ACTIVITIES', 10, 1, 1000),
    memory: validatedEnv(
      'WORKSPACE_MEMORY',
      '4g',
      DOCKER_MEMORY_RE,
      'a docker memory value such as 512m or 4g'
    ),
    metadataBlockImage: validatedEnv(
      'WORKSPACE_METADATA_BLOCK_IMAGE',
      'alpine:3.20',
      DOCKER_IMAGE_REF_RE,
      IMAGE_HINT
    ),
    network:
      validatedEnv('WORKSPACE_NETWORK', '', DOCKER_NETWORK_RE, 'a Docker network name') || null,
    pidsLimit: boundedEnvInt('WORKSPACE_PIDS_LIMIT', 512, 1, Number.MAX_SAFE_INTEGER),
    privateEgressAllow: (process.env.WORKSPACE_PRIVATE_EGRESS_ALLOW ?? '')
      .split(',')
      .map((v) => v.trim())
      .filter(isWorkspaceCidr),
    regexScanBudgetMs: boundedEnvInt('SCANNER_REGEX_BUDGET_MS', 250, 10, 60_000),
    registryProxy: resolveRegistryProxy(),
    runAsRoot: process.env.WORKSPACE_RUN_AS_ROOT === 'true',
    runtime:
      validatedEnv('WORKSPACE_RUNTIME', '', DOCKER_RUNTIME_RE, 'a Docker runtime name') || null,
    stackImages: Object.fromEntries(
      (['python', 'jvm', 'go'] as const)
        .map((stack) => [
          stack,
          validatedEnv(
            `WORKSPACE_IMAGE_${stack.toUpperCase()}`,
            '',
            DOCKER_IMAGE_REF_RE,
            IMAGE_HINT
          ),
        ])
        .filter(([, image]) => image !== '')
    ),
  };
}

/// Everything wrong with the workspace/worker environment, one message each.
/// Empty means the environment is valid. Unset or empty variables are fine —
/// they take their defaults; only a value that is *set and unusable* is a
/// problem, because that is the one the lenient resolver would otherwise
/// replace with a default without anyone noticing.
///
/// Oversized numbers are not problems: the resolver clamps them and says so.
export function validateWorkspaceInfraEnv(): string[] {
  const problems: string[] = [];
  const check = (name: string, ok: (raw: string) => boolean, expected: string) => {
    const raw = process.env[name];
    if (raw !== undefined && raw !== '' && !ok(raw)) {
      problems.push(`${name}=${JSON.stringify(raw)} is not ${expected}`);
    }
  };
  const positiveInt = (raw: string) => Number.isInteger(Number(raw)) && Number(raw) > 0;
  check(
    'WORKSPACE_DISK_LIMIT',
    (raw) => DOCKER_DISK_RE.test(raw),
    'a positive Docker size such as 20g'
  );
  check(
    'WORKSPACE_BLOCK_PRIVATE_EGRESS',
    (raw) => raw === 'true' || raw === 'false',
    "'true' or 'false'"
  );
  check('WORKSPACE_RUN_AS_ROOT', (raw) => raw === 'true' || raw === 'false', "'true' or 'false'");
  check(
    'WORKSPACE_PRIVATE_EGRESS_ALLOW',
    (raw) => raw.split(',').every((v) => isWorkspaceCidr(v.trim())),
    'comma-separated IPv4/IPv6 addresses or CIDRs'
  );

  check(
    'WORKSPACE_MEMORY',
    (raw) => DOCKER_MEMORY_RE.test(raw),
    'a docker memory value such as 512m or 4g'
  );
  check(
    'WORKSPACE_CPUS',
    (raw) => Number.isFinite(Number(raw)) && Number(raw) > 0,
    'a positive number of cores'
  );
  check('WORKSPACE_PIDS_LIMIT', positiveInt, 'a positive integer');
  check('WORKSPACE_IMAGE', (raw) => DOCKER_IMAGE_REF_RE.test(raw), IMAGE_HINT);
  for (const name of ['WORKSPACE_IMAGE_PYTHON', 'WORKSPACE_IMAGE_JVM', 'WORKSPACE_IMAGE_GO']) {
    check(name, (raw) => DOCKER_IMAGE_REF_RE.test(raw), IMAGE_HINT);
  }
  check('WORKSPACE_METADATA_BLOCK_IMAGE', (raw) => DOCKER_IMAGE_REF_RE.test(raw), IMAGE_HINT);
  // `0` or `no` would read as "off" to an operator but leave blocking on, so
  // only the two literal spellings are accepted for a security control.
  check(
    'WORKSPACE_BLOCK_METADATA',
    (raw) => raw === 'true' || raw === 'false',
    "'true' or 'false'"
  );
  check('WORKER_MAX_CONCURRENT_ACTIVITIES', positiveInt, 'a positive integer');
  check('SCANNER_REGEX_BUDGET_MS', positiveInt, 'a positive integer (milliseconds)');
  check('HARNESS_MODEL_PROXY_PORT', isPort, 'a port number (1-65535)');
  check('HARNESS_MODEL_PROXY_URL', isHttpUrl, 'an http(s) URL with no credentials');
  check('REGISTRY_PROXY_PORT', isPort, 'a port number (1-65535)');
  check('EGRESS_PROXY_PORT', isPort, 'a port number (1-65535)');
  check('EGRESS_PROXY_URL', isHttpUrl, 'an http(s) URL with no credentials');
  check('EGRESS_PROXY_BIND', (raw) => raw.length > 0 && !raw.includes(' '), 'a listen address');
  check('REGISTRY_PROXY_URL', isHttpUrl, 'an http(s) URL with no credentials');
  check('REGISTRY_PROXY_BIND', (raw) => raw.length > 0 && !raw.includes(' '), 'a listen address');
  check('REGISTRY_PROXY_CACHE_MAX_BYTES', positiveInt, 'a positive integer (bytes)');
  check('WORKSPACE_NETWORK', (raw) => DOCKER_NETWORK_RE.test(raw), 'a Docker network name');
  check('WORKSPACE_RUNTIME', (raw) => DOCKER_RUNTIME_RE.test(raw), 'a Docker runtime name');
  check('WORKSPACE_DNS', (raw) => parseDnsList(raw) !== null, DNS_HINT);
  check(
    'WORKSPACE_BACKEND',
    (raw) => raw === 'docker' || raw === 'kubernetes',
    "'docker' or 'kubernetes'"
  );
  check('K8S_WORKSPACE_NAMESPACE', (raw) => K8S_LABEL_RE.test(raw), 'a Kubernetes namespace name');
  check('K8S_WORKSPACE_RUNTIME_CLASS', (raw) => K8S_NAME_RE.test(raw), 'a RuntimeClass name');
  check(
    'K8S_REQUIRE_RUNTIME_CLASS',
    (raw) => raw === 'true' || raw === 'false',
    "'true' or 'false'"
  );
  check('K8S_WORKSPACE_RUN_AS_UID', positiveInt, 'a positive integer');
  check(
    'K8S_WORKSPACE_STORAGE_LIMIT',
    (raw) => K8S_QUANTITY_RE.test(raw),
    'a Kubernetes quantity such as 10Gi'
  );
  check('K8S_WORKSPACE_MAX_LIFETIME_SEC', positiveInt, 'a positive integer (seconds)');
  check(
    'K8S_REQUIRE_NETWORK_POLICY',
    (raw) => raw === 'true' || raw === 'false',
    "'true' or 'false'"
  );
  check(
    'K8S_WORKSPACE_IMAGE_PULL_SECRETS',
    (raw) => raw.split(',').every((name) => K8S_NAME_RE.test(name.trim())),
    'a comma-separated list of Secret names'
  );
  // On Kubernetes the worker's proxies must be reachable from workspace pods, and
  // the defaults are not: the Docker host alias does not exist in a cluster, and
  // `{hostname}` is the worker pod's own name. The model proxy is required,
  // because without it the provider key is handed to the workspace pod itself.
  // The registry and egress proxies are optional: unset, no wiring happens at
  // all; set, an unresolvable URL would point every install or outbound HTTP(S)
  // call at a dead host. Outside Kubernetes all three are optional. A port or URL
  // that is set but unusable is already reported above, so only an absent or
  // unresolvable one is added here.
  if (process.env.WORKSPACE_BACKEND === 'kubernetes') {
    const port = process.env.HARNESS_MODEL_PROXY_PORT;
    const url = process.env.HARNESS_MODEL_PROXY_URL;
    if (!port) {
      problems.push(
        'WORKSPACE_BACKEND=kubernetes requires the model proxy: set HARNESS_MODEL_PROXY_PORT and ' +
          'HARNESS_MODEL_PROXY_URL (a Service name workspace pods can resolve), or the provider API key ' +
          'would be placed inside the workspace pod'
      );
    } else if (isPort(port) && (!url || (isHttpUrl(url) && !podResolvableUrl(url)))) {
      problems.push(podUnresolvableProblem('HARNESS_MODEL_PROXY_URL'));
    }
    for (const prefix of ['REGISTRY_PROXY', 'EGRESS_PROXY']) {
      const optionalPort = process.env[`${prefix}_PORT`];
      const optionalUrl = process.env[`${prefix}_URL`];
      if (
        optionalPort &&
        isPort(optionalPort) &&
        (!optionalUrl || (isHttpUrl(optionalUrl) && !podResolvableUrl(optionalUrl)))
      ) {
        problems.push(podUnresolvableProblem(`${prefix}_URL`));
      }
    }
  }
  if (process.env.WORKSPACE_BLOCK_METADATA !== 'false') {
    for (const entry of (process.env.WORKSPACE_DNS ?? '').split(',').map((e) => e.trim())) {
      if (METADATA_BLOCKED_ADDRESSES.includes(entry.toLowerCase())) {
        problems.push(
          `WORKSPACE_DNS includes ${entry}, which WORKSPACE_BLOCK_METADATA blackholes inside every workspace`
        );
      }
    }
  }
  return problems;
}

/// Throws when `validateWorkspaceInfraEnv()` finds anything, naming every
/// problem at once so one failed boot is enough to fix the whole file.
export function assertWorkspaceInfraEnv(): void {
  const problems = validateWorkspaceInfraEnv();
  if (problems.length > 0) {
    throw new Error(
      `Invalid workspace configuration in the environment:\n  - ${problems.join('\n  - ')}`
    );
  }
}

// ─── Scheduled sweeps (environment-only) ──────────────────────────────────────

export interface SweepSchedule {
  enabled: boolean;
  /// Five-field cron expression, UTC.
  cronExpression: string;
}

export interface ScheduledSweepsConfig {
  /// Asks each provider which models it lists and records the unpriced ones as suggestions.
  modelDiscovery: SweepSchedule;
  /// Refreshes the cached source-control permission answers.
  repoAccess: SweepSchedule;
  /// Finalizes runs whose workflow ended in Temporal without finalizing them.
  runReaper: SweepSchedule;
  /// Removes workspace containers and pods that outlived the activity that created them.
  workspaceReaper: SweepSchedule;
  automationDecisionPrune: SweepSchedule;
  /// Deletes agent transcripts past their retention (never those under legal hold).
  agentTranscriptPrune: SweepSchedule;
  /// Sums each completed UTC day of LLM traces into `agent_trace_daily_usage` for the usage report.
  agentTraceRollup: SweepSchedule & {
    /// How many days back from today a sweep also builds rollups for days that have none (0 = only
    /// the last two completed days, which every sweep rewrites).
    backfillDays: number;
  };
  workflowRunRollup: SweepSchedule & {
    backfillDays: number;
    recomputeDays: number;
  };
  reportDigest: SweepSchedule;
  /// Deletes audit-log rows past `audit.configLogRetentionDays` and activity events past
  /// `analytics.activityRetentionDays`.
  auditActivityPrune: SweepSchedule;
  /// Expires run plans nobody approved in time and deletes old expired and rejected ones.
  runPlanSweep: SweepSchedule;
  /// Sends due run callbacks (docs/run-callbacks.md).
  callbackDelivery: SweepSchedule;
  /// Deletes delivered and dead run callbacks past their retention.
  callbackDeliveryPrune: SweepSchedule;
  /// Refreshes the repo dependency graph from manifests and git signals.
  repoDependency: SweepSchedule;
  knowledgeBaseSync: SweepSchedule;
  /// Deletes finished runs past `workflow.runRetentionDays`; a no-op until a retention is set.
  runHistoryPrune: SweepSchedule;
  /// Asks each tracked skill source which commit its ref names now; only flags, never updates.
  skillSourceSync: SweepSchedule;
  /// Asks each tracked plugin marketplace which commit its ref names now; only flags, never moves a pin.
  marketplaceSync: SweepSchedule;
  /// Regenerates the outcome report from run data and stores one snapshot (docs/outcome-metrics.md).
  outcomeReport: SweepSchedule;
  /// Re-checks each Slack channel's privacy and records who is in each private one.
  slackChannelSync: SweepSchedule & {
    /// How old a channel's synced member list may be and still give its members the
    /// channel's content in the dashboard.
    staleAfterHours: number;
  };
}

const CRON_RE = /^(\S+\s+){4}\S+$/;

function envFlag(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  return raw === 'true' ? true : raw === 'false' ? false : fallback;
}

const HOURS_RE = /^[1-9]\d{0,3}$/;

/// A whole number of hours, 1–9999.
function envHours(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  return raw && HOURS_RE.test(raw) ? Number(raw) : fallback;
}

const DAYS_RE = /^(0|[1-9]\d{0,3})$/;

/// A whole number of days, 0–9999.
function envDays(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  return raw && DAYS_RE.test(raw) ? Number(raw) : fallback;
}

function envCron(name: string, fallback: string): string {
  const raw = process.env[name]?.trim();
  return raw && CRON_RE.test(raw) ? raw : fallback;
}

/// The Temporal Schedules the gateway creates at boot. They are applied
/// once, at start-up, so they are environment variables: a value saved in a form
/// could not take effect without a restart, and a control that looks live but
/// is not is worse than none.
///
///   REPO_ACCESS_SYNC_ENABLED      default false — it spends API quota in
///                                 proportion to team members times repositories
///   REPO_ACCESS_SYNC_CRON         default `23 * * * *`
///   REPO_DEPENDENCY_SCAN_ENABLED  default true
///   REPO_DEPENDENCY_SCAN_CRON     default `0 4 * * *`
///   MODEL_DISCOVERY_ENABLED       default true — it only lists models
///   MODEL_DISCOVERY_CRON          default `17 3 * * *`
///   RUN_REAPER_ENABLED            default true — it only reads Temporal and
///                                 closes runs that are already over
///   RUN_REAPER_CRON               default `*/15 * * * *`
///   WORKSPACE_REAPER_ENABLED      default true — it removes only containers and pods that
///                                 carry the auto-swe marker and are older than any
///                                 activity can run
///   WORKSPACE_REAPER_CRON         default `*/15 * * * *`
///   SKILL_SOURCE_SYNC_ENABLED     default true — one cheap request per source, and
///                                 it only flags: it never changes a skill
///   SKILL_SOURCE_SYNC_CRON        default `41 5 * * *`
///   MARKETPLACE_SYNC_ENABLED      default true — one cheap request per tracked marketplace, and
///                                 it only flags: it never moves a pin or changes a profile
///   MARKETPLACE_SYNC_CRON         default `53 5 * * *`
///   OUTCOME_REPORT_ENABLED        default true — it reads run data and stores one snapshot
///   OUTCOME_REPORT_CRON           default `37 2 * * 1`
///   SLACK_CHANNEL_SYNC_ENABLED    default false — it needs the bot's `channels:read` and
///                                 `groups:read` scopes, and grants dashboard access
///   SLACK_CHANNEL_SYNC_CRON       default `29 * * * *`
///   SLACK_CHANNEL_SYNC_STALE_HOURS default 6 — a member list older than this grants nothing
///   CALLBACK_DELIVERY_ENABLED     default true — it only sends what a launch asked for
///   CALLBACK_DELIVERY_CRON        default `* * * * *` — a callback waits at most this long
///   CALLBACK_DELIVERY_PRUNE_ENABLED default true
///   CALLBACK_DELIVERY_PRUNE_CRON  default `47 4 * * *`
///   AGENT_TRANSCRIPT_PRUNE_ENABLED default true
///   AGENT_TRANSCRIPT_PRUNE_CRON   default `57 4 * * *`
///   AGENT_TRACE_ROLLUP_ENABLED    default true — it only derives a summary of rows that stay
///   AGENT_TRACE_ROLLUP_CRON       default `13 1 * * *`
///   AGENT_TRACE_ROLLUP_BACKFILL_DAYS default 0 — read by the worker running the sweep
///   WORKFLOW_RUN_ROLLUP_ENABLED    default true — derives reporting summaries from retained runs
///   WORKFLOW_RUN_ROLLUP_CRON       default `23 1 * * *`
///   WORKFLOW_RUN_ROLLUP_RECOMPUTE_DAYS default 30
///   WORKFLOW_RUN_ROLLUP_BACKFILL_DAYS default 0 — read by the worker running the sweep
///   AUDIT_ACTIVITY_PRUNE_ENABLED  default true — a no-op for the audit log until a retention is set
///   AUDIT_ACTIVITY_PRUNE_CRON     default `7 5 * * *`
///   RUN_PLAN_SWEEP_ENABLED        default true — hygiene only: approval refuses an expired plan itself
///   RUN_PLAN_SWEEP_CRON           default `*/15 * * * *`
///   RUN_HISTORY_PRUNE_ENABLED     default true — a no-op until `workflow.runRetentionDays` is set
///   RUN_HISTORY_PRUNE_CRON        default `17 5 * * *`
///
/// Lenient, like `resolveWorkspaceInfra`: a bad value falls back to its default.
/// `assertScheduledSweepsEnv()` is the strict check the gateway runs at boot.
export function resolveScheduledSweeps(): ScheduledSweepsConfig {
  return {
    agentTraceRollup: {
      backfillDays: envDays('AGENT_TRACE_ROLLUP_BACKFILL_DAYS', 0),
      cronExpression: envCron('AGENT_TRACE_ROLLUP_CRON', '13 1 * * *'),
      enabled: envFlag('AGENT_TRACE_ROLLUP_ENABLED', true),
    },
    agentTranscriptPrune: {
      cronExpression: envCron('AGENT_TRANSCRIPT_PRUNE_CRON', '57 4 * * *'),
      enabled: envFlag('AGENT_TRANSCRIPT_PRUNE_ENABLED', true),
    },
    auditActivityPrune: {
      cronExpression: envCron('AUDIT_ACTIVITY_PRUNE_CRON', '7 5 * * *'),
      enabled: envFlag('AUDIT_ACTIVITY_PRUNE_ENABLED', true),
    },
    automationDecisionPrune: {
      cronExpression: envCron('AUTOMATION_DECISION_PRUNE_CRON', '37 4 * * *'),
      enabled: envFlag('AUTOMATION_DECISION_PRUNE_ENABLED', true),
    },
    callbackDelivery: {
      cronExpression: envCron('CALLBACK_DELIVERY_CRON', '* * * * *'),
      enabled: envFlag('CALLBACK_DELIVERY_ENABLED', true),
    },
    callbackDeliveryPrune: {
      cronExpression: envCron('CALLBACK_DELIVERY_PRUNE_CRON', '47 4 * * *'),
      enabled: envFlag('CALLBACK_DELIVERY_PRUNE_ENABLED', true),
    },
    knowledgeBaseSync: {
      cronExpression: envCron('KNOWLEDGE_BASE_SYNC_CRON', '*/30 * * * *'),
      enabled: envFlag('KNOWLEDGE_BASE_SYNC_ENABLED', true),
    },
    marketplaceSync: {
      cronExpression: envCron('MARKETPLACE_SYNC_CRON', '53 5 * * *'),
      enabled: envFlag('MARKETPLACE_SYNC_ENABLED', true),
    },
    modelDiscovery: {
      cronExpression: envCron('MODEL_DISCOVERY_CRON', '17 3 * * *'),
      enabled: envFlag('MODEL_DISCOVERY_ENABLED', true),
    },
    outcomeReport: {
      cronExpression: envCron('OUTCOME_REPORT_CRON', '37 2 * * 1'),
      enabled: envFlag('OUTCOME_REPORT_ENABLED', true),
    },
    repoAccess: {
      cronExpression: envCron('REPO_ACCESS_SYNC_CRON', '23 * * * *'),
      enabled: envFlag('REPO_ACCESS_SYNC_ENABLED', false),
    },
    repoDependency: {
      cronExpression: envCron('REPO_DEPENDENCY_SCAN_CRON', '0 4 * * *'),
      enabled: envFlag('REPO_DEPENDENCY_SCAN_ENABLED', true),
    },
    reportDigest: {
      cronExpression: envCron('REPORT_DIGEST_CRON', '0 13 * * 1'),
      enabled: envFlag('REPORT_DIGEST_ENABLED', true),
    },
    runHistoryPrune: {
      cronExpression: envCron('RUN_HISTORY_PRUNE_CRON', '17 5 * * *'),
      enabled: envFlag('RUN_HISTORY_PRUNE_ENABLED', true),
    },
    runPlanSweep: {
      cronExpression: envCron('RUN_PLAN_SWEEP_CRON', '*/15 * * * *'),
      enabled: envFlag('RUN_PLAN_SWEEP_ENABLED', true),
    },
    runReaper: {
      cronExpression: envCron('RUN_REAPER_CRON', '*/15 * * * *'),
      enabled: envFlag('RUN_REAPER_ENABLED', true),
    },
    skillSourceSync: {
      cronExpression: envCron('SKILL_SOURCE_SYNC_CRON', '41 5 * * *'),
      enabled: envFlag('SKILL_SOURCE_SYNC_ENABLED', true),
    },
    slackChannelSync: {
      cronExpression: envCron('SLACK_CHANNEL_SYNC_CRON', '29 * * * *'),
      enabled: envFlag('SLACK_CHANNEL_SYNC_ENABLED', false),
      staleAfterHours: envHours('SLACK_CHANNEL_SYNC_STALE_HOURS', 6),
    },
    workflowRunRollup: {
      backfillDays: envDays('WORKFLOW_RUN_ROLLUP_BACKFILL_DAYS', 0),
      cronExpression: envCron('WORKFLOW_RUN_ROLLUP_CRON', '23 1 * * *'),
      enabled: envFlag('WORKFLOW_RUN_ROLLUP_ENABLED', true),
      recomputeDays: envDays('WORKFLOW_RUN_ROLLUP_RECOMPUTE_DAYS', 30),
    },
    workspaceReaper: {
      cronExpression: envCron('WORKSPACE_REAPER_CRON', '*/15 * * * *'),
      enabled: envFlag('WORKSPACE_REAPER_ENABLED', true),
    },
  };
}

/// Everything wrong with the sweep environment, one message each. Unset or
/// empty is fine; only a value that is *set and unusable* is a problem, because
/// the lenient resolver would otherwise swap it for a default unnoticed — and
/// for the `ENABLED` flags that default can be the opposite of what was meant.
export function validateScheduledSweepsEnv(): string[] {
  const problems: string[] = [];
  const check = (name: string, ok: (raw: string) => boolean, expected: string) => {
    const raw = process.env[name];
    if (raw !== undefined && raw !== '' && !ok(raw)) {
      problems.push(`${name}=${JSON.stringify(raw)} is not ${expected}`);
    }
  };
  const flag = (raw: string) => raw === 'true' || raw === 'false';
  const cron = (raw: string) => CRON_RE.test(raw.trim());
  check('REPO_ACCESS_SYNC_ENABLED', flag, "'true' or 'false'");
  check('REPO_ACCESS_SYNC_CRON', cron, 'a five-field cron expression such as "23 * * * *"');
  check('REPO_DEPENDENCY_SCAN_ENABLED', flag, "'true' or 'false'");
  check('KNOWLEDGE_BASE_SYNC_ENABLED', flag, "'true' or 'false'");
  check('KNOWLEDGE_BASE_SYNC_CRON', cron, 'a five-field cron expression such as "*/30 * * * *"');
  check('REPO_DEPENDENCY_SCAN_CRON', cron, 'a five-field cron expression such as "0 4 * * *"');
  check('MODEL_DISCOVERY_ENABLED', flag, "'true' or 'false'");
  check('MODEL_DISCOVERY_CRON', cron, 'a five-field cron expression such as "17 3 * * *"');
  check('RUN_REAPER_ENABLED', flag, "'true' or 'false'");
  check('RUN_REAPER_CRON', cron, 'a five-field cron expression such as "*/15 * * * *"');
  check('WORKSPACE_REAPER_ENABLED', flag, "'true' or 'false'");
  check('WORKSPACE_REAPER_CRON', cron, 'a five-field cron expression such as "*/15 * * * *"');
  check('AUTOMATION_DECISION_PRUNE_ENABLED', flag, "'true' or 'false'");
  check(
    'AUTOMATION_DECISION_PRUNE_CRON',
    cron,
    'a five-field cron expression such as "37 4 * * *"'
  );
  check('SKILL_SOURCE_SYNC_ENABLED', flag, "'true' or 'false'");
  check('SKILL_SOURCE_SYNC_CRON', cron, 'a five-field cron expression such as "41 5 * * *"');
  check('MARKETPLACE_SYNC_ENABLED', flag, "'true' or 'false'");
  check('MARKETPLACE_SYNC_CRON', cron, 'a five-field cron expression such as "53 5 * * *"');
  check('OUTCOME_REPORT_ENABLED', flag, "'true' or 'false'");
  check('OUTCOME_REPORT_CRON', cron, 'a five-field cron expression such as "37 2 * * 1"');
  check('CALLBACK_DELIVERY_ENABLED', flag, "'true' or 'false'");
  check('CALLBACK_DELIVERY_CRON', cron, 'a five-field cron expression such as "* * * * *"');
  check('CALLBACK_DELIVERY_PRUNE_ENABLED', flag, "'true' or 'false'");
  check('CALLBACK_DELIVERY_PRUNE_CRON', cron, 'a five-field cron expression such as "47 4 * * *"');
  check('AGENT_TRANSCRIPT_PRUNE_ENABLED', flag, "'true' or 'false'");
  check('AGENT_TRANSCRIPT_PRUNE_CRON', cron, 'a five-field cron expression such as "57 4 * * *"');
  check('AGENT_TRACE_ROLLUP_ENABLED', flag, "'true' or 'false'");
  check('AGENT_TRACE_ROLLUP_CRON', cron, 'a five-field cron expression such as "13 1 * * *"');
  check(
    'AGENT_TRACE_ROLLUP_BACKFILL_DAYS',
    (raw) => DAYS_RE.test(raw.trim()),
    'a whole number of days from 0 to 9999'
  );
  check('WORKFLOW_RUN_ROLLUP_ENABLED', flag, "'true' or 'false'");
  check('WORKFLOW_RUN_ROLLUP_CRON', cron, 'a five-field cron expression such as "23 1 * * *"');
  check(
    'WORKFLOW_RUN_ROLLUP_RECOMPUTE_DAYS',
    (raw) => DAYS_RE.test(raw.trim()) && Number(raw) > 0,
    'a whole number of days from 1 to 9999'
  );
  check(
    'WORKFLOW_RUN_ROLLUP_BACKFILL_DAYS',
    (raw) => DAYS_RE.test(raw.trim()),
    'a whole number of days from 0 to 9999'
  );
  check('REPORT_DIGEST_ENABLED', flag, "'true' or 'false'");
  check('REPORT_DIGEST_CRON', cron, 'a five-field cron expression such as "0 13 * * 1"');
  check('AUDIT_ACTIVITY_PRUNE_ENABLED', flag, "'true' or 'false'");
  check('AUDIT_ACTIVITY_PRUNE_CRON', cron, 'a five-field cron expression such as "7 5 * * *"');
  check('RUN_PLAN_SWEEP_ENABLED', flag, "'true' or 'false'");
  check('RUN_PLAN_SWEEP_CRON', cron, 'a five-field cron expression such as "*/15 * * * *"');
  check('RUN_HISTORY_PRUNE_ENABLED', flag, "'true' or 'false'");
  check('RUN_HISTORY_PRUNE_CRON', cron, 'a five-field cron expression such as "17 5 * * *"');
  check('SLACK_CHANNEL_SYNC_ENABLED', flag, "'true' or 'false'");
  check('SLACK_CHANNEL_SYNC_CRON', cron, 'a five-field cron expression such as "29 * * * *"');
  check(
    'SLACK_CHANNEL_SYNC_STALE_HOURS',
    (raw) => HOURS_RE.test(raw.trim()),
    'a whole number of hours from 1 to 9999'
  );
  return problems;
}

/// Throws one error naming every problem, so one failed boot fixes the file.
export function assertScheduledSweepsEnv(): void {
  const problems = validateScheduledSweepsEnv();
  if (problems.length > 0) {
    throw new Error(
      `Invalid scheduled-sweep configuration in the environment:\n  - ${problems.join('\n  - ')}`
    );
  }
}
