/**
 * The title a model gives an agent run. An agent run has no label of its own, so lists would show
 * its whole prompt; the `runTitler` agent writes a short one into `RunInput.generatedTitle`, and
 * the database trigger that maintains `RunInput.title` falls back to it when the launch carried no
 * label of its own.
 */

/** The workflow type the gateway starts to title an agent run after it launches. */
export const RUN_TITLE_WORKFLOW = 'RunTitleWorkflow';

/** The title workflow's id: at most one titling per request at a time. */
export function runTitleWorkflowId(workRequestId: string): string {
  return `run-title-${workRequestId}`;
}

export interface RunTitleInput {
  /** The `RunInput` the title is written to. */
  workRequestId: string;
}

/** Longest generated title kept; a longer one is cut with an ellipsis. */
export const MAX_RUN_TITLE_CHARS = 100;

/**
 * A model's answer as a title: whitespace collapsed, wrapping quotes and a closing full stop
 * removed (models like both, neither belongs in a title), cut to {@link MAX_RUN_TITLE_CHARS}.
 * Empty when the text has none.
 */
export function normalizeRunTitle(text: string): string {
  const line = text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'“‘`]+|["'”’`]+$/g, '')
    .replace(/[.。]+$/, '')
    .trim();
  return line.length <= MAX_RUN_TITLE_CHARS
    ? line
    : `${line.slice(0, MAX_RUN_TITLE_CHARS - 1).trimEnd()}…`;
}
