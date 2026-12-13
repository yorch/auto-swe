import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentRunAdversaryTests } from '@auto-swe/shared/lib/agentRun';
import { detectedTarget, inDir } from '@auto-swe/shared/lib/stackDetection';
import { workspaceBackend } from '../lib/workspaceBackend/index.js';
import type { Workspace } from './workspace.js';

/**
 * The two pieces of an adversary test copy that make it more than "set up at the base, then run":
 *
 * - **Setup reuse.** Setup runs once per run, on the first test copy, and what it wrote (every file
 *   under the checkout and the workspace user's home whose status changed after a marker touched just
 *   before setup, `.git` and well-known credential files left out) is archived and copied to the
 *   worker. Each later round's copy is a fresh checkout of the base with egress `blocked` and no
 *   setup, into which the archive is extracted. The archive leaves the container through the
 *   backend's bounded copy (the daemon's archive endpoint under Docker, an exec stream under
 *   Kubernetes) and is kept on the worker as that copy wrote it, wrapper and all: it goes back in
 *   through the same backend's tar copy-in, so the worker never holds a second, extracted copy.
 * - **Offline install.** When the round's change touches a manifest or lockfile, the stack's package
 *   manager installs it with the network already blocked, from whatever setup cached, with lifecycle
 *   scripts off. That keeps package scripts from running; it does not keep the change's code from
 *   running (a Gradle or Maven build file, a Yarn `yarnPath` or plugin is the change's code), which
 *   is why the install runs after the protected tests are restored, like the test command does. Only
 *   an error the manager prints for a package its offline cache lacks is `deps_missing`; any other
 *   failure is `install_failed`.
 */

/**
 * Largest archive of what setup installed that the rounds reuse. Past it, each round runs setup
 * itself as before: a gigabyte covers a typical `node_modules` or virtual environment, and a copy
 * larger than that costs about as much to move through the worker, twice per round, as setup does.
 */
export const SETUP_ARCHIVE_MAX_BYTES = 1024 * 1024 * 1024;

/** Touched just before setup runs: everything setup writes has a newer status-change time. */
export const SETUP_MARKER = '/workspace/.adversary-setup-marker';
const ARCHIVE = '/workspace/.adversary-setup.tar';
const LIST = '/workspace/.adversary-setup.list';
const REPO = '/workspace/target-repo';
/** Longest the archive is built, copied out, copied in or extracted (less when less time is left). */
const ARCHIVE_STEP_MS = 15 * 60_000;
/** Below this much time left, no archive is built: it would not be ready for a later round. */
export const ARCHIVE_MIN_TIME_MS = 2 * 60_000;
/** Prefix of the worker-side directory an archive is kept in, under the OS temp directory. */
const ARCHIVE_DIR_PREFIX = 'adversary-setup-';
/**
 * An archive directory this old is left from a worker that stopped before its activity's
 * `finally` (the activity's own wall clock is far shorter), so the boot sweep removes it.
 */
const STALE_ARCHIVE_MS = 12 * 60 * 60_000;

/**
 * Credential files a setup step may write (a registry token in `~/.npmrc`, `~/.yarnrc.yml` or
 * `~/.pypirc`, a cloud or cluster login), never carried to a later round: the round runs with egress
 * blocked, so it has no use for them, and its test output reaches the adversary. File names match
 * anywhere; the home-relative paths below are pruned whole.
 */
const CREDENTIAL_NAMES = [
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.pgpass',
];
const CREDENTIAL_HOME_PATHS = [
  '.aws',
  '.azure',
  '.config/gcloud',
  '.config/gh',
  '.config/git/credentials',
  '.config/pip',
  '.config/pypoetry/auth.toml',
  '.docker',
  '.gradle/gradle.properties',
  '.kube',
  '.m2/settings.xml',
  '.m2/settings-security.xml',
  '.pip',
  '.ssh',
];
const notCredentialName = `! \\( ${CREDENTIAL_NAMES.map((n) => `-name '${n}'`).join(' -o ')} \\)`;
const credentialHomePrune = CREDENTIAL_HOME_PATHS.map((p) => `-path "$HOME/${p}"`).join(' -o ');
/** Longest an offline install runs (it reaches no network, so it is quick or it fails). */
const INSTALL_MAX_MS = 5 * 60_000;

/** The archive of a run's setup, on the worker's disk. */
export interface SetupArchive {
  dir: string;
  /** The tar the backend's copy-out wrote, holding the one archive file; copied back in as is. */
  file: string;
  bytes: number;
  /**
   * The redaction of the workspace that ran setup, kept in memory only: it knows the secrets that
   * setup was given, which a later round's own workspace never saw, so their test output is
   * scrubbed with it too.
   */
  redact?: (text: string) => string;
}

/** Bounds a step by the step limit and the time left, never below a minute. */
function stepMs(timeLeftMs: number | undefined): number {
  return Math.max(60_000, Math.min(ARCHIVE_STEP_MS, timeLeftMs ?? ARCHIVE_STEP_MS));
}

/**
 * Archive what setup wrote in `ws` (set up after {@link SETUP_MARKER} was touched) and copy it to
 * the worker. Returns the archive, or why there is none: `archive_too_large` past
 * {@link SETUP_ARCHIVE_MAX_BYTES}, else throws for the caller to label `archive_unavailable`.
 * The tar in the container is removed either way.
 */
export async function archiveSetup(
  ws: Workspace,
  opts: { timeLeftMs?: number } = {}
): Promise<SetupArchive | { tooLarge: true }> {
  const timeoutMs = stepMs(opts.timeLeftMs);
  // A directory find cannot read (permission denied) costs only its own files, never the archive.
  const script = [
    'set -e',
    `M=${SETUP_MARKER}; A=${ARCHIVE}; L=${LIST}; R=${REPO}`,
    ': > "$L"',
    `find "$R" -xdev -path "$R/.git" -prune -o -cnewer "$M" \\( -type f -o -type l \\) ${notCredentialName} -print0 >> "$L" 2>/dev/null || true`,
    'case "$HOME" in',
    `  ''|/|"$R"|"$R"/*) ;;`,
    `  *) find "$HOME" -xdev \\( -path "$R" -o -path "$M" -o -path "$A" -o -path "$L" -o ${credentialHomePrune} \\) -prune -o -cnewer "$M" \\( -type f -o -type l \\) ${notCredentialName} -print0 >> "$L" 2>/dev/null || true ;;`,
    'esac',
    // Never past the cap plus one byte on the container's disk: a longer stream reads as too large.
    `tar -cf - --null --no-recursion -T "$L" 2>/dev/null | head -c ${SETUP_ARCHIVE_MAX_BYTES + 1} > "$A"`,
    'rm -f "$L"',
    'wc -c < "$A"',
  ].join('\n');
  const dir = await mkdtemp(path.join(os.tmpdir(), ARCHIVE_DIR_PREFIX));
  try {
    const bytes = Number.parseInt((await ws.exec(script, { timeoutMs })).trim(), 10);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) {
      throw new Error('the setup archive could not be built');
    }
    if (bytes > SETUP_ARCHIVE_MAX_BYTES) {
      await rm(dir, { force: true, recursive: true });
      return { tooLarge: true };
    }
    const backend = workspaceBackend();
    // The copy-out's own tar, holding the one archive file. Kept as is (never extracted on the
    // worker), so the worker's disk holds one copy of the archive, not two.
    const file = path.join(dir, 'setup.tar');
    const copied = await backend.copyOut(backend.attach(ws.containerId), ARCHIVE, file, {
      heartbeatLabel: 'agent run: copying the setup archive out',
      maxBytes: SETUP_ARCHIVE_MAX_BYTES + 1024 * 1024,
      timeoutMs,
    });
    if (copied.exceeded) {
      await rm(dir, { force: true, recursive: true });
      return { tooLarge: true };
    }
    if (copied.exitCode !== 0) {
      throw new Error('the setup archive could not be copied out');
    }
    return { bytes, dir, file, ...(ws.redact ? { redact: ws.redact } : {}) };
  } catch (err) {
    await rm(dir, { force: true, recursive: true });
    throw err;
  } finally {
    await ws.exec(`rm -f ${ARCHIVE} ${LIST}`).catch(() => undefined);
  }
}

/**
 * Extract `archive` into `ws`, a fresh checkout of the base with no setup: the files setup wrote,
 * at the paths it wrote them, never under the checkout's `.git`. Throws when the copy or the
 * extraction fails, for the caller to fall back on setup.
 */
export async function restoreSetupArchive(
  ws: Workspace,
  archive: SetupArchive,
  opts: { timeLeftMs?: number } = {}
): Promise<void> {
  const backend = workspaceBackend();
  // The copy-out's tar unpacks to the one archive file, at its own path (the Kubernetes copy-in
  // checks the tar before it unpacks it; the Docker daemon confines it to the container).
  await backend.copyIn(backend.attach(ws.containerId), archive.file, path.dirname(ARCHIVE));
  await ws.exec(
    `tar -xf ${ARCHIVE} -C / --no-same-owner --no-overwrite-dir --anchored ` +
      `--exclude='${REPO.slice(1)}/.git' --exclude='${REPO.slice(1)}/.git/*' 2>/dev/null; ` +
      `s=$?; rm -f ${ARCHIVE}; exit $s`,
    { timeoutMs: stepMs(opts.timeLeftMs) }
  );
}

/**
 * Remove archive directories a stopped worker left behind (an activity removes its own in its
 * `finally`, which a killed process never reaches). Called once at worker boot; never throws.
 */
export async function sweepStaleSetupArchives(now = Date.now()): Promise<number> {
  let removed = 0;
  try {
    const tmp = os.tmpdir();
    for (const name of await readdir(tmp)) {
      if (!name.startsWith(ARCHIVE_DIR_PREFIX)) {
        continue;
      }
      const dir = path.join(tmp, name);
      try {
        if (now - (await stat(dir)).mtimeMs > STALE_ARCHIVE_MS) {
          await rm(dir, { force: true, recursive: true });
          removed += 1;
        }
      } catch {
        // Gone already, or not ours to remove.
      }
    }
  } catch {
    // An unreadable temp directory leaves nothing to sweep.
  }
  return removed;
}

/** The manifests and lockfiles whose change calls for an install, by file name. */
const MANIFEST_NAMES = new Set([
  '.yarnrc.yml',
  'Pipfile',
  'Pipfile.lock',
  'build.gradle',
  'build.gradle.kts',
  'go.mod',
  'go.sum',
  'gradle.lockfile',
  'libs.versions.toml',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'poetry.lock',
  'pom.xml',
  'pyproject.toml',
  'settings.gradle',
  'settings.gradle.kts',
  'setup.cfg',
  'setup.py',
  'uv.lock',
  'yarn.lock',
]);

/** Whether a changed path is a manifest or lockfile of any stack the platform detects. */
export function isManifestPath(p: string): boolean {
  const name = p.slice(p.lastIndexOf('/') + 1);
  return MANIFEST_NAMES.has(name) || /^requirements[\w.-]*\.txt$/.test(name);
}

/**
 * Exit status an install command uses for "nothing to install from": its reason is the one named
 * here, and the install is `skipped`, never `deps_missing` or `install_failed`.
 */
const SKIP_EXIT = 3;

/**
 * What each manager prints when its offline cache lacks a package (or the metadata to resolve
 * one). Only an install that fails with one of these is `deps_missing`: the change asked for
 * something setup never downloaded. Any other failure, a manifest that does not parse or an install
 * that ran out of time, is `install_failed`, which leaves a failing test run at its usual severity.
 */
const CACHE_MISS: Record<string, RegExp> = {
  go: /lookup disabled by GOPROXY=off|module lookup disabled|GOPROXY list is not the empty string|disabled by GOFLAGS=-mod=/,
  gradle: /No cached version of .* available for offline mode|available for offline mode/,
  maven:
    /in offline mode and the artifact .* has not been downloaded|Cannot access .* in offline mode|offline mode and the artifact/,
  npm: /ENOTCACHED|request to .* failed: cache mode is 'only-if-cached'/,
  pip: /No matching distribution found for|Could not find a version that satisfies the requirement/,
  pnpm: /ERR_PNPM_NO_OFFLINE_(TARBALL|META)/,
  uv: /Network connectivity is disabled, but|wasn't found in the cache|was not found in the cache/,
  yarn: /YN0081|Network access (has been )?disabled|has been blocked because of your configuration settings/,
  'yarn-classic':
    /Can't make a request in offline mode|Couldn't find any versions for .* in our cache|in the offline mirror/,
};

/**
 * The offline install for a repository's stored stack detection: the command (run in the
 * target's directory), the manager's name and the reason it uses for a {@link SKIP_EXIT}, or why
 * there is none. Lifecycle scripts are off for every manager that has them, and none may reach the
 * network (it is blocked as well). Where the change could swap the tool itself (the Gradle wrapper),
 * `changedAny` names the paths whose change skips the install.
 */
export function offlineInstallCommand(
  detectedStack: unknown
):
  | { command: string; manager: string; skipReason?: string; changedAny?: RegExp }
  | { skip: string } {
  const t = detectedTarget(detectedStack);
  if (t === null || t === 'ambiguous') {
    return { skip: 'unknown_stack' };
  }
  const at = (
    command: string,
    manager: string,
    extra: { skipReason?: string; changedAny?: RegExp } = {}
  ) => ({
    command: inDir(t.dir, command),
    manager,
    ...extra,
  });
  switch (t.stack) {
    case 'node':
      if (t.packageManager === 'npm') {
        return at('npm install --offline --ignore-scripts --no-audit --no-fund', 'npm');
      }
      if (t.packageManager === 'pnpm') {
        return at(
          'pnpm install --offline --ignore-scripts --ignore-pnpmfile --no-frozen-lockfile',
          'pnpm'
        );
      }
      if (t.packageManager === 'yarn' && t.yarnFlavor === 'classic') {
        return at('yarn install --offline --ignore-scripts --non-interactive', 'yarn-classic');
      }
      if (t.packageManager === 'yarn') {
        return at(
          'YARN_ENABLE_NETWORK=0 YARN_ENABLE_SCRIPTS=0 YARN_ENABLE_IMMUTABLE_INSTALLS=0 ' +
            'YARN_ENABLE_TELEMETRY=0 yarn install --mode=skip-build',
          'yarn'
        );
      }
      return { skip: 'unknown_package_manager' };
    case 'python':
      if (t.rootFiles.has('uv.lock')) {
        // The project and its workspace members are left as setup installed them: building them
        // is what `--no-build` refuses, and their source is the checkout's either way.
        return at('uv sync --offline --frozen --no-build --no-install-workspace', 'uv');
      }
      if (t.rootFiles.has('requirements.txt')) {
        return at(
          `if [ ! -d wheelhouse ]; then exit ${SKIP_EXIT}; fi; P=python3; ` +
            'if [ -x .venv/bin/python ]; then P=.venv/bin/python; fi; ' +
            '"$P" -m pip install --no-index --find-links wheelhouse --only-binary=:all: -r requirements.txt',
          'pip',
          { skipReason: 'no_wheel_cache' }
        );
      }
      return { skip: 'no_offline_install' };
    case 'go':
      return at('GOFLAGS=-mod=mod GOPROXY=off go mod download', 'go');
    case 'jvm':
      if (t.rootFiles.has('pom.xml')) {
        // `dependency:resolve` is itself a plugin; with no cached copy of it, the offline run would
        // fail on the plugin, not on the change's dependencies, so there is no install.
        return at(
          `if [ ! -d "$HOME/.m2/repository/org/apache/maven/plugins/maven-dependency-plugin" ]; then exit ${SKIP_EXIT}; fi; ` +
            'mvn -o -B -q dependency:resolve',
          'maven',
          { skipReason: 'plugin_not_cached' }
        );
      }
      if (t.rootFiles.has('gradlew')) {
        // The wrapper is the base commit's only while the change leaves it alone.
        return at('./gradlew --offline --no-daemon -q dependencies', 'gradle', {
          changedAny: /(^|\/)(gradlew(\.bat)?|gradle\/wrapper\/.*)$/,
        });
      }
      return { skip: 'no_offline_install' };
    default:
      return { skip: 'unknown_stack' };
  }
}

/**
 * When the round's committed change (HEAD against `baseSha`) touches a manifest or lockfile, install
 * it offline in `ws`, whose egress is already blocked. Undefined when no manifest changed. An install
 * that fails on a package its cache lacks is `deps_missing`; any other failure, the time running out
 * included, is `install_failed`; a stack with no offline install, too little time, a changed wrapper
 * or a missing cache is `skipped` with a reason.
 */
export async function offlineInstall(
  ws: Pick<Workspace, 'exec' | 'execCapture'>,
  args: { baseSha: string; detectedStack: unknown; git: string; timeLeftMs: number }
): Promise<AgentRunAdversaryTests['deps']> {
  const changed = (await ws.exec(`${args.git} diff --name-only -z ${args.baseSha} HEAD`))
    .split('\0')
    .filter(Boolean);
  if (!changed.some(isManifestPath)) {
    return undefined;
  }
  const plan = offlineInstallCommand(args.detectedStack);
  if ('skip' in plan) {
    return { reason: plan.skip, status: 'skipped' };
  }
  if (plan.changedAny && changed.some((p) => plan.changedAny?.test(p))) {
    return { manager: plan.manager, reason: 'tool_changed', status: 'skipped' };
  }
  const timeoutMs = Math.min(INSTALL_MAX_MS, args.timeLeftMs);
  if (timeoutMs < 30_000) {
    return { manager: plan.manager, reason: 'time', status: 'skipped' };
  }
  const r = await ws.execCapture(plan.command, { timeoutMs });
  if (r.exitCode === 0 && !r.signal) {
    return { manager: plan.manager, status: 'installed' };
  }
  if (plan.skipReason && r.exitCode === SKIP_EXIT && !r.signal) {
    return { manager: plan.manager, reason: plan.skipReason, status: 'skipped' };
  }
  if (!r.signal && CACHE_MISS[plan.manager]?.test(`${r.stdout}\n${r.stderr}`)) {
    return { manager: plan.manager, status: 'deps_missing' };
  }
  return {
    manager: plan.manager,
    reason: r.signal ? 'timeout' : `exit ${r.exitCode}`,
    status: 'install_failed',
  };
}
