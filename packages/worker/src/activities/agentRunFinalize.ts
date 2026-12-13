import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_RUN_MAX_FILE_BYTES,
  AGENT_RUN_MAX_GATED_DIFF_CHARS,
  AGENT_RUN_REVIEWED_DIFF_CHARS_DEFAULT,
} from '@auto-swe/shared/lib/agentRun';
import {
  type ParsedScope,
  pathInScopes,
  validatePathScopes,
} from '@auto-swe/shared/lib/orchestration';
import type { CodeSecurityFinding, FileChange } from '@auto-swe/shared/types/workflow';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { scanDiffForSecurityIssues } from '../agents/securityReviewProcessor.js';
import {
  evaluatePushPolicy,
  formatViolations,
  parseRawDiffZ,
  type RawChange,
} from '../lib/agentRunPolicy.js';
import type { AgentTracer } from '../lib/agentTracer.js';
import { scanDiffForCodeIssues } from '../lib/codeSecurityScanner.js';
import { recordGitPush } from '../lib/effectLedger.js';
import { throwIfActivityCancelled } from '../lib/execUtils.js';
import { withCoAuthorTrailer } from '../lib/gitIdentity.js';
import { resolveStandInOptions } from '../lib/nulAllowedPaths.js';
import { runPostDiffSecurityGateInParts } from '../lib/securityGate.js';
import { checkSensitiveFilePath } from '../lib/sensitiveFileScanner.js';
import { workspaceBackend } from '../lib/workspaceBackend/index.js';
import { diffBetweenCommits } from './allowedPaths.js';
import { parseDiffToFileChanges } from './utils.js';
import { shellQuote, type Workspace } from './workspace.js';

/**
 * The trusted half of an agent run.
 *
 * An agent with the root opt-out can replace `git`, `sh` or
 * `sed` there, rewrite `.git/config`, add `refs/replace/*`, set a textconv
 * driver or mark every file `-diff`. So nothing about WHAT may be published is
 * decided in that container, and the push credential never enters it. Instead:
 *
 *   1. the working tree (never `.git`) is copied out by the Docker daemon and
 *      into a FRESH container — same image, clean clone at the exact base SHA,
 *      engine-only commands, no agent process ever ran in it;
 *   2. the tree is committed there, the change is read back there with
 *      `--text --no-textconv --no-ext-diff` and `GIT_NO_REPLACE_OBJECTS=1`;
 *   3. the deterministic policy and the LLM gate judge THAT commit;
 *   4. only a {@link GatedCommit} can be pushed, by SHA, from that container.
 *
 * Whatever the agent did to its own container, the worst it can change is which
 * bytes get copied — and exactly the bytes copied are what is scanned and pushed.
 */

/** Largest working-tree archive copied out of the agent container. */
export const MAX_EXPORT_BYTES = 512 * 1024 * 1024;

const GIT =
  'GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git ' +
  '-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null ' +
  '-c core.autocrlf=false -c commit.gpgsign=false';

const BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const SHA_RE = /^[0-9a-f]{40,64}$/;

// ── Proof of the gate ────────────────────────────────────────────────────────

declare const gatePassed: unique symbol;

/**
 * A commit in the trusted container that has been through the deterministic
 * policy and the LLM gate. The brand is not exported as a value and the only
 * producer is {@link gateTrustedCommit}, so {@link pushGatedCommit} cannot be
 * reached with an unchecked SHA: it does not type-check.
 */
export interface GatedCommit {
  readonly [gatePassed]: true;
  readonly sha: string;
  readonly baseSha: string;
  /** The container the commit lives in; a push from any other is refused. */
  readonly workspaceId: string;
  readonly diff: string;
  readonly filesChanged: FileChange[];
  readonly codeSecurityFindings: CodeSecurityFinding[];
  /**
   * Parts the security gate read the diff in: 1 for one call. Above 1 a cross-part pass also ran,
   * and no single call saw the whole diff.
   */
  readonly gateParts: number;
}

function mintGated(fields: Omit<GatedCommit, typeof gatePassed>): GatedCommit {
  return fields as GatedCommit;
}

// ── Step 1-2: copy the tree into the trusted container and commit ────────────

/**
 * Copy the agent's working tree (not `.git`) into the trusted container and
 * replace the trusted checkout's tree with it. Returns the size copied.
 */
export async function importAgentTree(
  agent: Workspace,
  trusted: Workspace,
  opts: { maxBytes?: number } = {}
): Promise<number> {
  const maxBytes = opts.maxBytes ?? MAX_EXPORT_BYTES;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-run-'));
  const archive = path.join(dir, 'tree.tar');
  try {
    // Best-effort shrinking, run with the agent's own (untrusted) tooling. If it
    // lies or fails, the only consequence is a larger archive, which the size
    // cap below judges from the host's side. Ignored files (node_modules, build
    // output) are never published, so they are not worth copying; `.git` is
    // moved aside so a large history does not count against the cap.
    await agent.execCapture(
      'git clean -fdXq >/dev/null 2>&1; mv .git ../.agent-git-moved >/dev/null 2>&1; true',
      { timeoutMs: 300_000 }
    );
    // Freeze whatever the agent left running (`nohup … &`) so the copy is one
    // consistent snapshot rather than a tree still being written to. Best-effort:
    // the copy below is what is scanned and pushed either way, so a process that
    // survives only costs consistency, never correctness.
    const backend = workspaceBackend();
    try {
      await backend.pause(backend.attach(agent.containerId));
    } catch {
      /* already stopped, or the runtime cannot pause */
    }
    // The daemon produces the archive, not the agent's `tar`. The size cap is
    // enforced while the archive streams to disk: a sparse file expands in full
    // in `docker cp`'s output, so measuring afterwards is too late.
    const copied = await backend.copyOut(
      backend.attach(agent.containerId),
      '/workspace/target-repo/.',
      archive,
      { heartbeatLabel: 'agent run: exporting the working tree', maxBytes, timeoutMs: 600_000 }
    );
    if (copied.exceeded) {
      throw ApplicationFailure.nonRetryable(
        `The working tree is over the ${maxBytes} byte export limit. ` +
          'Keep dependency and build output in ignored paths.',
        'AGENT_RUN_EXPORT_TOO_LARGE'
      );
    }
    if (copied.exitCode !== 0) {
      throw new Error(
        `copying the working tree out failed (exit ${copied.exitCode}): ${copied.stderr}`
      );
    }
    const size = copied.bytes;
    const stage = '/workspace/.agent-stage';
    await trusted.exec(`rm -rf ${stage} && mkdir ${stage}`);
    await backend.copyIn(backend.attach(trusted.containerId), archive, stage);
    // Replace the clean checkout's tree with the copied one. `.git` of the
    // checkout is the trusted repository; a `.git` inside the copy is dropped.
    await trusted.exec(
      [
        'set -e',
        `rm -rf ${stage}/.git`,
        'find . -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +',
        `cp -a ${stage}/. .`,
        `rm -rf ${stage}`,
      ].join('\n'),
      { timeoutMs: 600_000 }
    );
    return size;
  } finally {
    await fs.rm(dir, { force: true, recursive: true });
  }
}

export type CommitOutcome = { empty: true } | { empty: false; sha: string };

/** Commit whatever the copied tree changes against the base. */
export async function commitTrustedTree(
  trusted: Workspace,
  baseSha: string,
  message: string
): Promise<CommitOutcome> {
  const head = (await trusted.exec(`${GIT} rev-parse HEAD`)).trim();
  if (head !== baseSha) {
    throw ApplicationFailure.nonRetryable(
      'The trusted checkout is not at the base commit the agent started from',
      'AGENT_RUN_BASE_MISMATCH'
    );
  }
  await trusted.exec(`${GIT} add -A`);
  const staged = await trusted.execCapture(`${GIT} diff --cached --quiet`);
  if (staged.exitCode === 0) {
    return { empty: true };
  }
  // The squash is by construction: one engine-authored commit on the base, so a
  // secret the agent committed and then deleted never reaches the remote.
  await trusted.exec(
    `${GIT} commit -q --no-verify -m ${shellQuote(withCoAuthorTrailer(message, trusted.gitIdentity))}`
  );
  const sha = (await trusted.exec(`${GIT} rev-parse HEAD`)).trim();
  if (!SHA_RE.test(sha)) {
    throw new Error('unexpected commit id');
  }
  return { empty: false, sha };
}

// ── Step 3: deterministic policy, then the LLM gate ──────────────────────────

export interface GateDeps {
  scanDiffForSecurityIssues: typeof scanDiffForSecurityIssues;
  scanDiffForCodeIssues: typeof scanDiffForCodeIssues;
  checkSensitivePath: (p: string) => Promise<string | null>;
}

const realDeps: GateDeps = {
  checkSensitivePath: checkSensitiveFilePath,
  scanDiffForCodeIssues,
  scanDiffForSecurityIssues,
};

async function readChanges(trusted: Workspace, baseSha: string, sha: string): Promise<RawChange[]> {
  const out = await trusted.exec(
    `${GIT} diff --raw -z --no-renames --no-abbrev --no-ext-diff --no-textconv ${baseSha} ${sha}`
  );
  return parseRawDiffZ(out);
}

/**
 * Reads `<sha> <expected size>` lines and prints the sha of every blob that
 * contains a NUL byte OR cannot be read back in full. A failed `cat-file` leaves
 * both counts at 0, which would otherwise read as "no NUL"; comparing against
 * the size git reported makes an unreadable blob fail closed (treated as binary).
 */
export function nulProbeScript(git: string): string {
  return [
    'while read -r sha size; do',
    `  a=$(${git} cat-file blob "$sha" | wc -c)`,
    `  b=$(${git} cat-file blob "$sha" | tr -d '\\000' | wc -c)`,
    '  if [ "$a" -ne "$size" ] || [ "$a" -ne "$b" ]; then echo "$sha"; fi',
    'done',
  ].join('\n');
}

/** Blob sizes and which blobs contain a NUL byte, read from the trusted object store. */
async function inspectBlobs(
  trusted: Workspace,
  changes: RawChange[]
): Promise<{ sizes: Map<string, number>; binary: Set<string> }> {
  const shas = [
    ...new Set(
      changes
        .filter((c) => c.newMode !== '000000' && c.newMode !== '120000' && c.newMode !== '160000')
        .map((c) => c.newSha)
    ),
  ];
  const sizes = new Map<string, number>();
  const binary = new Set<string>();
  if (shas.length === 0) {
    return { binary, sizes };
  }
  const list = `${shas.join('\n')}\n`;
  const sizeOut = await trusted.execStdin(
    `${GIT} cat-file --batch-check='%(objectname) %(objectsize)'`,
    list
  );
  for (const line of sizeOut.split('\n')) {
    const m = line.match(/^([0-9a-f]+) (\d+)$/);
    if (m) {
      sizes.set(m[1] as string, Number(m[2]));
    }
  }
  // A NUL byte is the same test git itself applies to call a file binary, but
  // made on the content: `.gitattributes` cannot talk it out of it.
  const eligible = shas.filter((s) => (sizes.get(s) ?? 0) <= AGENT_RUN_MAX_FILE_BYTES);
  if (eligible.length > 0) {
    const input = `${eligible.map((s) => `${s} ${sizes.get(s) ?? 0}`).join('\n')}\n`;
    const out = await trusted.execStdin(`sh -c ${shellQuote(nulProbeScript(GIT))}`, input);
    for (const line of out.split('\n')) {
      if (/^[0-9a-f]+$/.test(line.trim())) {
        binary.add(line.trim());
      }
    }
  }
  return { binary, sizes };
}

function policyFailure(message: string): ApplicationFailure {
  return ApplicationFailure.nonRetryable(message, 'AGENT_RUN_PUSH_POLICY');
}

const PATH_SCOPE_MAX_LISTED = 10;
const PATH_SCOPE_MAX_PATH_CHARS = 200;

function pathScopeFailure(message: string): ApplicationFailure {
  return ApplicationFailure.nonRetryable(message, 'AGENT_RUN_PATH_OUT_OF_SCOPE');
}

function displayPath(p: string): string {
  const clean = p.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/gu, '?');
  return JSON.stringify(
    clean.length > PATH_SCOPE_MAX_PATH_CHARS
      ? `${clean.slice(0, PATH_SCOPE_MAX_PATH_CHARS)}...`
      : clean
  );
}

/**
 * The path-scope rule of the push policy. `pathScopes` undefined means "no restriction" unless the
 * run is `orchestrated`, which must carry valid scopes (defence in depth beside the payload
 * schema). Scopes are re-parsed here and a list that does not parse fails closed. Every changed
 * path is judged; the read uses `--no-renames`, so a rename or copy arrives as a delete of the old
 * path plus an add of the new one and both sides are checked. A mode or type change is a changed
 * path like any other. A path `pathInScopes` cannot vouch for (non-NFC, control characters,
 * backslash, `..`) is out of scope.
 */
export function enforcePathScopes(
  changes: readonly RawChange[],
  pathScopes: unknown,
  orchestrated: boolean
): void {
  if (pathScopes === undefined || pathScopes === null) {
    if (orchestrated) {
      throw pathScopeFailure(
        'This orchestrated run has no path scopes, so what it may change cannot be checked.'
      );
    }
    return;
  }
  const scopes: ParsedScope[] | null = Array.isArray(pathScopes)
    ? (() => {
        const v = validatePathScopes(pathScopes as string[], { isOwnerOfSharedFiles: true });
        return v.ok ? v.scopes : null;
      })()
    : null;
  if (scopes === null) {
    throw pathScopeFailure('The path scopes of this run could not be read, so nothing was pushed.');
  }
  const offenders = [
    ...new Set(changes.filter((c) => !pathInScopes(c.path, scopes)).map((c) => c.path)),
  ];
  if (offenders.length === 0) {
    return;
  }
  const listed = offenders.slice(0, PATH_SCOPE_MAX_LISTED).map(displayPath).join(', ');
  const more = offenders.length > PATH_SCOPE_MAX_LISTED ? ', ...' : '';
  throw pathScopeFailure(
    `${offenders.length} changed path(s) are outside the paths this run was assigned: ${listed}${more}`
  );
}

/**
 * Judge the commit in the trusted container and, only if it passes, return the
 * proof needed to push it.
 *
 * Order: deterministic policy -> path scopes -> size bound -> advisory code scan -> LLM gate.
 * A diff over {@link AGENT_RUN_MAX_GATED_DIFF_CHARS}, up to `maxDiffChars`, is read by the LLM gate
 * in parts plus a cross-part pass (`runPostDiffSecurityGateInParts`); the deterministic checks
 * always read the whole change. Every failure is non-retryable and fails closed:
 *  - policy violation          -> AGENT_RUN_PUSH_POLICY
 *  - diff over `maxDiffChars`  -> AGENT_RUN_DIFF_TOO_LARGE
 *  - any gate call cannot complete -> SECURITY_GATE_UNAVAILABLE
 *  - CRITICAL finding in any part or the cross-part pass
 *                              -> SECURITY_GATE_FAILURE (same text as the
 *                                 implementer's gate, so alerts keyed on it match)
 */
export async function gateTrustedCommit(
  trusted: Workspace,
  args: {
    baseSha: string;
    sha: string;
    allowWorkflowChanges: boolean;
    tracer: AgentTracer;
    /** The run's `pathScopes` as carried by the payload; undefined means unrestricted. */
    pathScopes?: unknown;
    /** The run belongs to an orchestration: scopes are mandatory. */
    orchestrated?: boolean;
    /** Largest diff gated at all (`agentRun.maxReviewedDiffChars`); its default when unset. */
    maxDiffChars?: number;
    /** When a split gate must be done by; the activity's own timeout less the push when unset. */
    deadlineMs?: number;
  },
  deps: GateDeps = realDeps
): Promise<GatedCommit> {
  const { baseSha, sha, tracer } = args;

  let changes: RawChange[];
  let blobs: { sizes: Map<string, number>; binary: Set<string> };
  try {
    changes = await readChanges(trusted, baseSha, sha);
    blobs =
      changes.length > 0
        ? await inspectBlobs(trusted, changes)
        : { binary: new Set(), sizes: new Map() };
  } catch (err) {
    // Cannot say what is being published, so it is not published.
    throw policyFailure(
      `The change could not be classified: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const violations = await evaluatePushPolicy({
    allowWorkflowChanges: args.allowWorkflowChanges,
    binaryBlobs: blobs.binary,
    blobSizes: blobs.sizes,
    changes,
    checkSensitivePath: deps.checkSensitivePath,
  });
  tracer.addActivityEvent({
    name: 'agent_run.push_policy',
    outputJson: { changedFiles: changes.length, violations },
  });
  if (violations.length > 0) {
    throw policyFailure(`Push policy refused this change:\n${formatViolations(violations)}`);
  }
  enforcePathScopes(changes, args.pathScopes, args.orchestrated === true);

  // The same pinned read of the two commits as every other path hands the gate: binaries reduced
  // to their strings, UTF-16 text decoded, and a NUL byte in a file that is not binary refused by
  // the gate. A raw `git diff --text` here would put NUL and binary bytes in front of the model
  // and never trip the NUL check.
  // An unreadable change fails closed there (`SECURITY_GATE_UNAVAILABLE`, non-retryable).
  const diff = await diffBetweenCommits(trusted, baseSha, sha, await resolveStandInOptions());
  const maxDiffChars = args.maxDiffChars ?? AGENT_RUN_REVIEWED_DIFF_CHARS_DEFAULT;
  if (diff.length > maxDiffChars) {
    // A truncated scan would be a bypass (put the payload past the cut), so a change
    // over the limit is refused rather than scanned in part.
    throw ApplicationFailure.nonRetryable(
      `The diff is ${diff.length} characters, over the ${maxDiffChars} the security gate is set to scan (agentRun.maxReviewedDiffChars).`,
      'AGENT_RUN_DIFF_TOO_LARGE'
    );
  }

  // Advisory code scan, then the LLM gate, in parts over the one-call bound; see
  // runPostDiffSecurityGateInParts for the failure types. Nothing is pushed unless this returns.
  const deadlineMs = args.deadlineMs ?? activityGateDeadline();
  const gate = await runPostDiffSecurityGateInParts(diff, tracer, deps, {
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    maxChars: maxDiffChars,
    partChars: AGENT_RUN_MAX_GATED_DIFF_CHARS,
  });
  const codeSecurityFindings = gate.codeSecurityFindings;
  tracer.addActivityEvent({
    name: 'agent_run.security_gate',
    outputJson: {
      crossPass: gate.crossPass,
      diffChars: diff.length,
      maxDiffChars,
      parts: gate.parts,
      passed: true,
    },
  });

  return mintGated({
    baseSha,
    codeSecurityFindings,
    diff,
    filesChanged: parseDiffToFileChanges(diff),
    gateParts: gate.parts,
    sha,
    workspaceId: trusted.containerId,
  });
}

/** Time kept after the gate for the push and the pull request. */
const AFTER_GATE_RESERVE_MS = 10 * 60_000;

/**
 * When a split gate must be done by: the current attempt's start-to-close deadline less the time
 * the push needs, or undefined outside an activity. The workflow's agent-run headroom
 * (`AGENT_RUN_HEADROOM_SECONDS`) budgets about one gate call; a split gate's further calls run on
 * whatever the loop and the rest of delivery left, and stop, failing closed, when that runs out.
 */
function activityGateDeadline(): number | undefined {
  try {
    const info = Context.current().info;
    if (!info.startToCloseTimeoutMs) {
      return undefined;
    }
    return (
      info.currentAttemptScheduledTimestampMs + info.startToCloseTimeoutMs - AFTER_GATE_RESERVE_MS
    );
  } catch {
    return undefined;
  }
}

// ── Step 4: push by SHA from the trusted container ───────────────────────────

/**
 * The only code path in agent runs that sends the platform credential anywhere.
 * Takes a {@link GatedCommit}, so a push with no passing gate does not compile,
 * and pushes the immutable object id rather than `HEAD` or a branch name.
 */
export async function pushGatedCommit(
  trusted: Workspace,
  commit: GatedCommit,
  branch: string
): Promise<void> {
  if (commit.workspaceId !== trusted.containerId) {
    throw ApplicationFailure.nonRetryable(
      'The gated commit does not belong to this workspace',
      'AGENT_RUN_PUSH_POLICY'
    );
  }
  if (!BRANCH_RE.test(branch) || branch.startsWith('-') || branch.includes('..')) {
    throw ApplicationFailure.nonRetryable(
      `Refusing branch name ${branch}`,
      'AGENT_RUN_PUSH_POLICY'
    );
  }
  if (!SHA_RE.test(commit.sha)) {
    throw ApplicationFailure.nonRetryable(
      'Refusing a malformed commit id',
      'AGENT_RUN_PUSH_POLICY'
    );
  }
  // Never publish on behalf of a run that has been cancelled.
  throwIfActivityCancelled();
  await recordGitPush(branch, commit.sha, () =>
    trusted.gitAuthed(`push origin ${shellQuote(`${commit.sha}:refs/heads/${branch}`)}`)
  );
}
