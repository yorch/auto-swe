import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { Workspace } from '../activities/workspace.js';
import { shellQuote } from '../activities/workspace.js';
import { type AgentTracer, redactString } from '../lib/agentTracer.js';
import { safePath } from './workspaceTools.js';

/**
 * The read-only tools an agent run's adversary may be given (`Agent.adversaryTools`): read a file,
 * list a directory and search the tree, over a review copy of a round's change (cloned at the
 * base commit, egress blocked, no code ever run in it), never the worker's container. Nothing here writes, runs a repository command or reaches the network, and
 * no path may leave the checkout: every path is resolved inside the container (`realpath`) and
 * refused when it, or a symbolic link on the way to it, lands outside the checkout or in `.git`.
 * Output is capped (head and tail, with what was left out counted); there is no offload, because
 * the adversary has no shell to read an offloaded file back.
 */

const ROOT = '/workspace/target-repo';
/** Most bytes of one file read. */
const READ_MAX_BYTES = 512 * 1024;
/** Most matching lines a search returns, and most matches per file. */
const GREP_MAX_LINES = 200;
const GREP_MAX_PER_FILE = 50;
/** Wall clock of one tool command, in seconds (the search is the slow one). */
const TOOL_TIMEOUT_SECONDS = 20;

export const ADVERSARY_TOOL_IDS = ['readFile', 'listDirectory', 'grep'] as const;

/**
 * A shell prelude that resolves `$1`-like `path` inside the checkout into `$r`, or exits: 2 when it
 * does not exist, 3 when it resolves outside the checkout or into `.git`.
 */
function resolvePrelude(path: string): string {
  return [
    `r=$(realpath -e -- ${shellQuote(path)} 2>/dev/null) || exit 2`,
    `case "$r" in ${ROOT}|${ROOT}/*) ;; *) exit 3 ;; esac`,
    `case "$r/" in ${ROOT}/.git/*) exit 3 ;; esac`,
  ].join('\n');
}

/** `text` cut to `max` characters, keeping the head and the tail and counting what was dropped. */
export function capToolOutput(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const head = Math.floor(max * 0.7);
  const tail = Math.max(0, max - head);
  return `${text.slice(0, head)}\n[… ${text.length - head - tail} characters left out …]\n${text.slice(text.length - tail)}`;
}

/** A command that exited non-zero, by its exit code only. */
class ToolExit extends Error {
  constructor(readonly exitCode: number) {
    super(`exit ${exitCode}`);
  }
}

/** A refusal or failure as the tool's answer: fixed text, never the command or its output. */
function failure(err: unknown): string {
  const code = err instanceof ToolExit ? err.exitCode : undefined;
  if (code === 2) {
    return 'Error: no such file or directory.';
  }
  if (code === 3) {
    return 'Error: the path leaves the checkout or names .git, which these tools do not read.';
  }
  if (code === 124) {
    return 'Error: the command took too long.';
  }
  return 'Error: the path could not be read.';
}

/** The tools bound to one review copy. `maxChars` is `workspace.maxToolOutputChars`. */
export function buildAdversaryTools(
  workspace: Pick<Workspace, 'execCapture'>,
  tracer: AgentTracer | undefined,
  maxChars: number
) {
  const exec = async (script: string): Promise<string> => {
    const r = await workspace.execCapture(script, {
      timeoutMs: (TOOL_TIMEOUT_SECONDS + 10) * 1000,
    });
    if (r.exitCode !== 0) {
      throw new ToolExit(r.exitCode);
    }
    return r.stdout;
  };
  const run = async <T extends Record<string, unknown>>(
    toolName: string,
    input: Record<string, unknown>,
    key: keyof T & string,
    body: () => Promise<string>
  ): Promise<T> => {
    const start = Date.now();
    try {
      const out = capToolOutput(redactString(await body()), maxChars);
      tracer?.addToolCall({
        durationMs: Date.now() - start,
        inputJson: input,
        outputJson: { chars: out.length },
        toolName,
      });
      return { [key]: out } as T;
    } catch (err) {
      const error =
        err instanceof Error && /^Path traversal|^Invalid characters/.test(err.message)
          ? `Error: ${err.message}`
          : failure(err);
      tracer?.addToolCall({ durationMs: Date.now() - start, error, inputJson: input, toolName });
      return { [key]: error } as T;
    }
  };

  const readFile = createTool({
    description: 'Read a file of a copy of the repository with the change applied (read-only).',
    execute: async ({ path }) =>
      run<{ content: string }>('readFile', { path }, 'content', async () => {
        const p = safePath(path);
        return exec(
          [
            resolvePrelude(p),
            '[ -f "$r" ] || exit 2',
            `timeout ${TOOL_TIMEOUT_SECONDS} head -c ${READ_MAX_BYTES} -- "$r"`,
          ].join('\n')
        );
      }),
    id: 'readFile',
    inputSchema: z.object({ path: z.string().describe('Path relative to the repository root') }),
    outputSchema: z.object({ content: z.string() }),
  });

  const listDirectory = createTool({
    description:
      'List a directory of a copy of the repository with the change applied (read-only).',
    execute: async ({ path }) =>
      run<{ listing: string }>('listDirectory', { path: path ?? '.' }, 'listing', async () => {
        const p = safePath(path ?? '.');
        return exec(
          [
            resolvePrelude(p),
            '[ -d "$r" ] || exit 2',
            `timeout ${TOOL_TIMEOUT_SECONDS} ls -la -- "$r"`,
          ].join('\n')
        );
      }),
    id: 'listDirectory',
    inputSchema: z.object({
      path: z.string().default('.').describe('Path relative to the repository root'),
    }),
    outputSchema: z.object({ listing: z.string() }),
  });

  const grep = createTool({
    description:
      'Search a copy of the repository with the change applied for a regular expression (read-only). Returns matching lines as path:line:text, at most 200.',
    execute: async ({ pattern, path, ignoreCase }) =>
      run<{ matches: string }>(
        'grep',
        { ignoreCase: ignoreCase === true, path: path ?? '.', pattern },
        'matches',
        async () => {
          const p = safePath(path ?? '.');
          const pat = shellQuote(pattern.slice(0, 500));
          const i = ignoreCase ? '-i ' : '';
          // ripgrep when the image has it, else grep. Neither follows a symbolic link (rg by
          // default, grep -r by definition); .git is excluded; output is cut per line and in total.
          const out = await exec(
            [
              resolvePrelude(p),
              'if command -v rg >/dev/null 2>&1; then',
              `  timeout ${TOOL_TIMEOUT_SECONDS} rg ${i}-n --no-heading --hidden --glob '!.git' --max-columns 300 --max-count ${GREP_MAX_PER_FILE} -e ${pat} -- "$r" 2>/dev/null | head -n ${GREP_MAX_LINES}`,
              'else',
              `  timeout ${TOOL_TIMEOUT_SECONDS} grep ${i}-rnI --exclude-dir=.git -m ${GREP_MAX_PER_FILE} -e ${pat} -- "$r" 2>/dev/null | cut -c1-400 | head -n ${GREP_MAX_LINES}`,
              'fi',
              'true',
            ].join('\n')
          );
          return (
            out
              .split('\n')
              .map((line) => (line.startsWith(`${ROOT}/`) ? line.slice(ROOT.length + 1) : line))
              .join('\n')
              .trim() || '(no matches)'
          );
        }
      ),
    id: 'grep',
    inputSchema: z.object({
      ignoreCase: z.boolean().optional(),
      path: z.string().default('.').describe('File or directory relative to the repository root'),
      pattern: z.string().min(1).max(500).describe('Regular expression'),
    }),
    outputSchema: z.object({ matches: z.string() }),
  });

  return { grep, listDirectory, readFile };
}
