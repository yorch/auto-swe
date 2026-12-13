import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  copyIn: vi.fn(),
  copyOut: vi.fn(),
}));

vi.mock('../lib/workspaceBackend/index.js', () => ({
  workspaceBackend: () => ({
    attach: (id: string) => ({ id }),
    copyIn: m.copyIn,
    copyOut: m.copyOut,
  }),
}));

import { mkdir, readdir, rm, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  archiveSetup,
  isManifestPath,
  offlineInstall,
  offlineInstallCommand,
  restoreSetupArchive,
  SETUP_ARCHIVE_MAX_BYTES,
  sweepStaleSetupArchives,
} from './agentRunSetupArchive.js';

const node = (packageManager?: string, yarnFlavor?: string) => ({
  evidence: ['package.json'],
  primary: 'node',
  ...(packageManager ? { packageManager } : {}),
  ...(yarnFlavor ? { yarnFlavor } : {}),
  stacks: ['node'],
});

function ws(
  over: {
    exec?: (s: string) => string;
    exitCode?: number;
    stderr?: string;
    signal?: string;
    redact?: (s: string) => string;
  } = {}
) {
  const scripts: string[] = [];
  return {
    containerId: 'c-1',
    exec: vi.fn(async (s: string, _opts?: { timeoutMs?: number }) => {
      scripts.push(s);
      return over.exec?.(s) ?? '';
    }),
    execCapture: vi.fn(async (s: string) => {
      scripts.push(s);
      return {
        exitCode: over.exitCode ?? 0,
        stderr: over.stderr ?? '',
        stdout: '',
        ...(over.signal ? { signal: over.signal } : {}),
      };
    }),
    ...(over.redact ? { redact: over.redact } : {}),
    scripts,
  };
}

beforeEach(() => {
  m.copyIn.mockReset().mockResolvedValue(undefined);
  m.copyOut.mockReset().mockResolvedValue({ bytes: 100, exceeded: false, exitCode: 0, stderr: '' });
});

describe('manifests', () => {
  it('knows the manifests and lockfiles of every detected stack, anywhere in the tree', () => {
    for (const p of [
      'package.json',
      'packages/a/package.json',
      'yarn.lock',
      'pnpm-lock.yaml',
      'requirements-dev.txt',
      'svc/go.sum',
      'pom.xml',
      'uv.lock',
    ]) {
      expect(isManifestPath(p)).toBe(true);
    }
    for (const p of ['src/index.ts', 'README.md', 'package.json.bak', 'docs/requirements.md']) {
      expect(isManifestPath(p)).toBe(false);
    }
  });
});

describe('offlineInstallCommand', () => {
  it('installs offline with lifecycle scripts off, per package manager', () => {
    expect(offlineInstallCommand(node('yarn', 'berry'))).toEqual({
      command: expect.stringMatching(
        /YARN_ENABLE_NETWORK=0 YARN_ENABLE_SCRIPTS=0 .*--mode=skip-build/
      ),
      manager: 'yarn',
    });
    expect(offlineInstallCommand(node('yarn', 'classic'))).toMatchObject({
      command: expect.stringContaining('--offline --ignore-scripts'),
    });
    expect(offlineInstallCommand(node('npm'))).toMatchObject({
      command: expect.stringContaining('npm install --offline --ignore-scripts'),
    });
    expect(offlineInstallCommand(node('pnpm'))).toMatchObject({
      command: expect.stringContaining('pnpm install --offline --ignore-scripts --ignore-pnpmfile'),
    });
    expect(offlineInstallCommand(node())).toEqual({ skip: 'unknown_package_manager' });
  });

  it('skips an unknown stack, and a Python one with nothing to install from', () => {
    expect(offlineInstallCommand(null)).toEqual({ skip: 'unknown_stack' });
    expect(
      offlineInstallCommand({ evidence: ['pyproject.toml'], primary: 'python', stacks: ['python'] })
    ).toEqual({ skip: 'no_offline_install' });
    expect(
      offlineInstallCommand({ evidence: ['uv.lock'], primary: 'python', stacks: ['python'] })
    ).toMatchObject({
      command: expect.stringContaining(
        'uv sync --offline --frozen --no-build --no-install-workspace'
      ),
      manager: 'uv',
    });
    expect(
      offlineInstallCommand({ evidence: ['go.mod'], primary: 'go', stacks: ['go'] })
    ).toMatchObject({ command: expect.stringContaining('GOPROXY=off') });
  });

  it('runs Maven only with its dependency plugin cached, and Gradle only on an unchanged wrapper', () => {
    const jvm = (file: string) => ({ evidence: [file], primary: 'jvm', stacks: ['jvm'] });
    expect(offlineInstallCommand(jvm('pom.xml'))).toMatchObject({
      command: expect.stringContaining('maven-dependency-plugin'),
      manager: 'maven',
      skipReason: 'plugin_not_cached',
    });
    const gradle = offlineInstallCommand(jvm('gradlew'));
    expect(gradle).toMatchObject({ manager: 'gradle' });
    const changedAny = 'changedAny' in gradle ? gradle.changedAny : undefined;
    expect(changedAny?.test('gradle/wrapper/gradle-wrapper.properties')).toBe(true);
    expect(changedAny?.test('gradlew')).toBe(true);
    expect(changedAny?.test('build.gradle')).toBe(false);
  });
});

describe('offlineInstall', () => {
  const args = {
    baseSha: 'b'.repeat(40),
    detectedStack: node('npm'),
    git: 'git',
    timeLeftMs: 600_000,
  };

  it('does nothing when no manifest changed', async () => {
    const w = ws({ exec: () => 'src/a.ts\0src/b.ts\0' });
    expect(await offlineInstall(w, args)).toBeUndefined();
    expect(w.execCapture).not.toHaveBeenCalled();
  });

  it('installs a changed manifest; only a cache miss the manager names is deps_missing', async () => {
    const changed = () => 'package.json\0src/a.ts\0';
    expect(await offlineInstall(ws({ exec: changed }), args)).toEqual({
      manager: 'npm',
      status: 'installed',
    });
    expect(
      await offlineInstall(
        ws({ exec: changed, exitCode: 1, stderr: 'npm ERR! code ENOTCACHED' }),
        args
      )
    ).toEqual({ manager: 'npm', status: 'deps_missing' });
    // A manifest that does not parse, or any failure the manager does not name as a cache miss.
    expect(
      await offlineInstall(
        ws({ exec: changed, exitCode: 1, stderr: 'npm ERR! code EJSONPARSE' }),
        args
      )
    ).toEqual({ manager: 'npm', reason: 'exit 1', status: 'install_failed' });
    // A timeout is not a cache miss, whatever it printed.
    expect(
      await offlineInstall(
        ws({ exec: changed, exitCode: 137, signal: 'SIGKILL', stderr: 'ENOTCACHED' }),
        args
      )
    ).toEqual({ manager: 'npm', reason: 'timeout', status: 'install_failed' });
  });

  it('knows each manager’s cache miss', async () => {
    const cases: Array<[unknown, string, string]> = [
      [node('yarn', 'berry'), 'yarn.lock\0', 'YN0081: Network access has been disabled'],
      [node('pnpm'), 'pnpm-lock.yaml\0', 'ERR_PNPM_NO_OFFLINE_TARBALL'],
      [
        { evidence: ['go.mod'], primary: 'go', stacks: ['go'] },
        'go.mod\0',
        'example.com/x@v1: module lookup disabled by GOPROXY=off',
      ],
    ];
    for (const [stack, files, stderr] of cases) {
      expect(
        await offlineInstall(ws({ exec: () => files, exitCode: 1, stderr }), {
          ...args,
          detectedStack: stack,
        })
      ).toMatchObject({ status: 'deps_missing' });
    }
  });

  it('skips Gradle when the change touches its wrapper, and Maven without its plugin', async () => {
    const jvm = (file: string) => ({ evidence: [file], primary: 'jvm', stacks: ['jvm'] });
    const w = ws({ exec: () => 'build.gradle\0gradle/wrapper/gradle-wrapper.properties\0' });
    expect(await offlineInstall(w, { ...args, detectedStack: jvm('gradlew') })).toEqual({
      manager: 'gradle',
      reason: 'tool_changed',
      status: 'skipped',
    });
    expect(w.execCapture).not.toHaveBeenCalled();
    expect(
      await offlineInstall(ws({ exec: () => 'pom.xml\0', exitCode: 3 }), {
        ...args,
        detectedStack: jvm('pom.xml'),
      })
    ).toEqual({ manager: 'maven', reason: 'plugin_not_cached', status: 'skipped' });
  });

  it('skips with a reason: no offline install, or no time', async () => {
    const changed = () => 'go.mod\0';
    expect(await offlineInstall(ws({ exec: changed }), { ...args, detectedStack: null })).toEqual({
      reason: 'unknown_stack',
      status: 'skipped',
    });
    expect(await offlineInstall(ws({ exec: changed }), { ...args, timeLeftMs: 1_000 })).toEqual({
      manager: 'npm',
      reason: 'time',
      status: 'skipped',
    });
  });
});

describe('archiveSetup', () => {
  it('archives what setup wrote, bounded, and copies it out through the backend', async () => {
    const redact = (s: string) => s.replaceAll('setup-secret', '[redacted]');
    const w = ws({ exec: (s) => (s.includes('wc -c') ? '4096\n' : ''), redact });
    const out = await archiveSetup(w as never);
    expect('file' in out && out.bytes).toBe(4096);
    // The setup workspace's redaction travels with the archive, for the rounds that reuse it.
    expect('file' in out && out.redact?.('a setup-secret')).toBe('a [redacted]');
    const script = w.scripts[0] ?? '';
    expect(script).toContain('-cnewer "$M"');
    expect(script).toContain('-path "$R/.git" -prune');
    expect(script).toContain(`head -c ${SETUP_ARCHIVE_MAX_BYTES + 1}`);
    // An unreadable directory costs its own files, never the archive.
    expect(script.match(/2>\/dev\/null \|\| true/g)).toHaveLength(2);
    // Credential files are never archived.
    for (const name of ['.npmrc', '.yarnrc.yml', '.pypirc', '.netrc', '.git-credentials']) {
      expect(script).toContain(`-name '${name}'`);
    }
    for (const p of ['.ssh', '.aws', '.kube', '.docker', '.config/gh', '.m2/settings.xml']) {
      expect(script).toContain(`-path "$HOME/${p}"`);
    }
    expect(m.copyOut).toHaveBeenCalledWith(
      { id: 'c-1' },
      '/workspace/.adversary-setup.tar',
      expect.any(String),
      expect.objectContaining({ maxBytes: SETUP_ARCHIVE_MAX_BYTES + 1024 * 1024 })
    );
    // The tar in the container is removed.
    expect(w.scripts.at(-1)).toContain('rm -f /workspace/.adversary-setup.tar');
  });

  it('reports an archive over the cap as too large without copying it', async () => {
    const w = ws({ exec: (s) => (s.includes('wc -c') ? `${SETUP_ARCHIVE_MAX_BYTES + 1}\n` : '') });
    expect(await archiveSetup(w as never)).toEqual({ tooLarge: true });
    expect(m.copyOut).not.toHaveBeenCalled();
  });

  it('throws when the copy fails', async () => {
    m.copyOut.mockResolvedValueOnce({ bytes: 0, exceeded: false, exitCode: 1, stderr: 'no' });
    const w = ws({ exec: (s) => (s.includes('wc -c') ? '4096\n' : '') });
    await expect(archiveSetup(w as never)).rejects.toThrow('could not be copied out');
  });

  it('bounds each step by the time left', async () => {
    const w = ws({ exec: (s) => (s.includes('wc -c') ? '4096\n' : '') });
    await archiveSetup(w as never, { timeLeftMs: 90_000 });
    expect(w.exec.mock.calls[0]?.[1]).toEqual({ timeoutMs: 90_000 });
    expect(m.copyOut.mock.calls[0]?.[3]).toMatchObject({ timeoutMs: 90_000 });
  });
});

describe('sweepStaleSetupArchives', () => {
  it('removes archive directories a stopped worker left behind, and only old ones', async () => {
    const stale = path.join(os.tmpdir(), `adversary-setup-test-stale-${process.pid}`);
    const fresh = path.join(os.tmpdir(), `adversary-setup-test-fresh-${process.pid}`);
    await mkdir(stale, { recursive: true });
    await mkdir(fresh, { recursive: true });
    const old = new Date(Date.now() - 13 * 60 * 60_000);
    await utimes(stale, old, old);
    try {
      expect(await sweepStaleSetupArchives()).toBeGreaterThanOrEqual(1);
      const left = await readdir(os.tmpdir());
      expect(left).not.toContain(path.basename(stale));
      expect(left).toContain(path.basename(fresh));
    } finally {
      await rm(stale, { force: true, recursive: true });
      await rm(fresh, { force: true, recursive: true });
    }
  });
});

describe('restoreSetupArchive', () => {
  it('copies the archive in through the backend’s tar copy and extracts it, never into .git', async () => {
    const w = ws();
    await restoreSetupArchive(w as never, { bytes: 3, dir: '/d', file: '/d/setup.tar' });
    expect(m.copyIn).toHaveBeenCalledWith({ id: 'c-1' }, '/d/setup.tar', '/workspace');
    expect(w.scripts[0]).toContain("--exclude='workspace/target-repo/.git'");
    expect(w.scripts[0]).toContain('-C /');
  });

  it('throws when the copy is refused', async () => {
    m.copyIn.mockRejectedValueOnce(new Error('refused'));
    await expect(
      restoreSetupArchive(ws() as never, { bytes: 3, dir: '/d', file: '/d/setup.tar' })
    ).rejects.toThrow('refused');
  });
});
