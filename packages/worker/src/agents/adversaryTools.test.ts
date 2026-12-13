import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADVERSARY_TOOL_IDS, buildAdversaryTools, capToolOutput } from './adversaryTools.js';

// The tools run their scripts inside the container, at /workspace/target-repo. Here a fake
// `execCapture` runs the same script under bash with that root swapped for a temporary checkout,
// so the path confinement (realpath, symbolic links, .git) is exercised for real.
let base: string;
let root: string;

function fakeWorkspace() {
  const calls: string[] = [];
  return {
    calls,
    ws: {
      execCapture: async (script: string) => {
        calls.push(script);
        const r = spawnSync('bash', ['-c', script.replaceAll('/workspace/target-repo', root)], {
          cwd: root,
          encoding: 'utf8',
        });
        return { exitCode: r.status ?? 1, stderr: r.stderr, stdout: r.stdout };
      },
    },
  };
}

async function call(
  tool: unknown,
  input: Record<string, unknown>
): Promise<Record<string, string>> {
  const execute = (tool as { execute: (i: unknown, c: unknown) => Promise<Record<string, string>> })
    .execute;
  return execute(input, {});
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'adv-tools-'));
  root = join(base, 'repo');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'config'), 'secret = token\n');
  writeFileSync(join(root, 'src', 'a.ts'), 'export const needle = 1;\n');
  writeFileSync(join(base, 'outside.txt'), 'needle outside\n');
  symlinkSync(join(base, 'outside.txt'), join(root, 'escape.txt'));
  symlinkSync(base, join(root, 'escapeDir'));
});

afterAll(() => {
  rmSync(base, { force: true, recursive: true });
});

describe('buildAdversaryTools', () => {
  it('offers exactly the read-only tools', () => {
    const tools = buildAdversaryTools(fakeWorkspace().ws, undefined, 1000);
    expect(Object.keys(tools).sort()).toEqual([...ADVERSARY_TOOL_IDS].sort());
  });

  it('reads a file and lists a directory inside the checkout', async () => {
    const tools = buildAdversaryTools(fakeWorkspace().ws, undefined, 1000);
    expect((await call(tools.readFile, { path: 'src/a.ts' })).content).toContain('needle');
    expect((await call(tools.listDirectory, { path: 'src' })).listing).toContain('a.ts');
  });

  it('refuses a path that leaves the checkout, directly or through a symbolic link', async () => {
    const tools = buildAdversaryTools(fakeWorkspace().ws, undefined, 1000);
    expect((await call(tools.readFile, { path: '../outside.txt' })).content).toMatch(
      /^Error: Path traversal/
    );
    expect((await call(tools.readFile, { path: 'escape.txt' })).content).toMatch(
      /leaves the checkout/
    );
    expect((await call(tools.listDirectory, { path: 'escapeDir' })).listing).toMatch(
      /leaves the checkout/
    );
    expect((await call(tools.grep, { path: 'escapeDir', pattern: 'needle' })).matches).toMatch(
      /leaves the checkout/
    );
  });

  it('refuses .git and a missing path', async () => {
    const tools = buildAdversaryTools(fakeWorkspace().ws, undefined, 1000);
    expect((await call(tools.readFile, { path: '.git/config' })).content).toMatch(/names \.git/);
    expect((await call(tools.readFile, { path: 'nope.ts' })).content).toBe(
      'Error: no such file or directory.'
    );
  });

  it('searches the checkout without following links or reading .git', async () => {
    const tools = buildAdversaryTools(fakeWorkspace().ws, undefined, 1000);
    const { matches } = await call(tools.grep, { pattern: 'needle' });
    expect(matches).toContain('src/a.ts:1:');
    expect(matches).not.toContain('outside');
    expect((await call(tools.grep, { pattern: 'secret' })).matches).toBe('(no matches)');
  });

  it('passes the pattern quoted, so it cannot run a command', async () => {
    const fake = fakeWorkspace();
    const tools = buildAdversaryTools(fake.ws, undefined, 1000);
    await call(tools.grep, { pattern: "x'; touch pwned; '" });
    expect(spawnSync('test', ['-e', join(root, 'pwned')]).status).not.toBe(0);
  });

  it('caps output to head and tail', () => {
    const out = capToolOutput('a'.repeat(100) + 'b'.repeat(100), 50);
    expect(out.startsWith('a'.repeat(35))).toBe(true);
    expect(out.endsWith('b'.repeat(15))).toBe(true);
    expect(out).toContain('150 characters left out');
  });
});
