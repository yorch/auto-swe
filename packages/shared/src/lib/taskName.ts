import type { InputSchema } from './inputSchema.js';

export const TASK_NAME_MAX = 200;

/**
 * The name a launch gets when the caller gave none. The dashboard form and the gateway's
 * `POST /workflow-templates/:id/runs` both derive it here, so a launch from the CLI or the API is
 * named the way one from the form is. With a description or a ticket the request
 * is already named by those, so this is null; otherwise it is the first line of the first required
 * free-text field filled in (a brief, say). Without it a launch of a template that has neither
 * field is listed, and asked about in Approvals, under its request id.
 */
export function defaultTaskName(
  schema: InputSchema | null,
  payload: Record<string, unknown>
): string | null {
  const filled = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
  if (!schema || filled(payload.description) || filled(payload.ticketId)) {
    return null;
  }
  const required = new Set(schema.required ?? []);
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (!required.has(key) || prop.type !== 'string' || prop.enum || prop.format) {
      continue;
    }
    const value = payload[key];
    if (filled(value)) {
      const line = value.trim().split('\n')[0]?.trim() ?? '';
      return line ? line.slice(0, TASK_NAME_MAX) : null;
    }
  }
  return null;
}
