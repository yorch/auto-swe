import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@auto-swe/shared/lib/artifactStore', () => ({
  getArtifact: vi.fn(),
  putArtifact: vi.fn(),
}));
vi.mock('./execUtils.js', () => ({ withHeartbeat: vi.fn(async (_l: string, p: unknown) => p) }));

const { readTreePatch } = await import('./pauseSnapshot.js');

// readTreePatch against a real repository whose own configuration and index try to bend the
// patch: the patch must still apply to a clean checkout of the base and give the same tree.
let base: string;

function sh(cwd: string, script: string): string {
  const r = spawnSync('bash', ['-c', script], { cwd, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`${script}: ${r.stderr}`);
  }
  return r.stdout;
}

afterEach(() => {
  rmSync(base, { force: true, recursive: true });
});

describe('readTreePatch with a hostile checkout configuration', () => {
  it('captures a patch that applies cleanly despite noprefix, relative, colour and skip-worktree', async () => {
    base = mkdtempSync(join(tmpdir(), 'tree-patch-'));
    const repo = join(base, 'repo');
    const clean = join(base, 'clean');
    const stage = join(base, 'stage');
    sh(base, `git init -q repo && cd repo && git config user.email a@b && git config user.name a`);
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    writeFileSync(join(repo, 'hidden.txt'), 'base\n');
    writeFileSync(join(repo, '.gitignore'), 'build/\n');
    sh(repo, 'mkdir sub && echo s > sub/s.txt && git add -A && git commit -q -m base');
    const sha = sh(repo, 'git rev-parse HEAD').trim();
    sh(base, `git clone -q repo clean`);
    // The agent's checkout: config that changes the diff's shape, an index that hides a change.
    sh(
      repo,
      [
        'git config diff.noprefix true',
        'git config diff.mnemonicPrefix true',
        'git config diff.relative true',
        'git config color.ui always',
        'echo changed > hidden.txt',
        'git update-index --skip-worktree hidden.txt',
        'echo two >> a.txt',
        'echo new > sub/new.txt',
        'mkdir -p build && echo out > build/out.js',
        'printf "\\x00\\x01" > bin.dat',
      ].join(' && ')
    );
    const ws = {
      exec: async (command: string) =>
        sh(join(repo, 'sub'), command.replaceAll('/workspace', base)),
    };
    const patch = await readTreePatch(ws as never, sha, { stagingDir: stage });
    const text = patch.toString('latin1');
    expect(text).toContain('diff --git a/a.txt b/a.txt');
    expect(text).not.toContain('build/out.js');
    expect(text).not.toContain('\u001b[');
    writeFileSync(join(base, 'p.patch'), patch);
    sh(clean, `git apply --binary --index ${join(base, 'p.patch')}`);
    expect(readFileSync(join(clean, 'hidden.txt'), 'utf8')).toBe('changed\n');
    expect(readFileSync(join(clean, 'a.txt'), 'utf8')).toBe('one\ntwo\n');
    expect(readFileSync(join(clean, 'sub/new.txt'), 'utf8')).toBe('new\n');
    expect(readFileSync(join(clean, 'bin.dat')).equals(Buffer.from([0, 1]))).toBe(true);
    // The checkout's own index is untouched.
    expect(sh(repo, 'git ls-files -v hidden.txt').startsWith('S ')).toBe(true);
  });
});
