import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { sendError } from './httpErrors.js';

/**
 * Launch routes answer 400 `UNKNOWN_FIELD` for a top-level body field they do not define.
 *
 * Zod objects strip what they do not know, so a launch that put `budgetTier` beside `payload`
 * instead of inside it succeeded with the budget silently dropped. The guard names each unknown
 * field and, where it can, the place it was probably meant for: a key of the template's input
 * schema (`payload.<key>`), or the closest known top-level key. The body schemas are also
 * `.strict()`, which backstops a route that forgets the guard with a generic 400.
 */

const MAX_REPORTED_FIELDS = 20;

/** Levenshtein distance, case-insensitive; the strings are short field names. */
function editDistance(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  let prev = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    const row = [i];
    for (let j = 1; j <= y.length; j++) {
      row[j] = Math.min(
        (prev[j] ?? 0) + 1,
        (row[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + (x[i - 1] === y[j - 1] ? 0 : 1)
      );
    }
    prev = row;
  }
  return prev[y.length] ?? 0;
}

/** The known key nearest to `field`, or undefined when none is near enough to be a typo. */
export function closestKey(field: string, known: readonly string[]): string | undefined {
  const limit = Math.max(2, Math.floor(field.length / 3));
  let best: { distance: number; key: string } | undefined;
  for (const key of known) {
    const distance = editDistance(field, key);
    if (distance <= limit && (best === undefined || distance < best.distance)) {
      best = { distance, key };
    }
  }
  return best?.key;
}

/** The top-level keys a body schema defines (looking through `.nullish()` and the like). */
export function bodyKeys(schema: z.ZodType): string[] {
  let current: unknown = schema;
  for (let depth = 0; depth < 4; depth++) {
    const s = current as { shape?: Record<string, unknown>; unwrap?: () => unknown };
    if (s.shape) {
      return Object.keys(s.shape);
    }
    if (typeof s.unwrap !== 'function') {
      return [];
    }
    current = s.unwrap();
  }
  return [];
}

export interface UnknownFieldOptions {
  /**
   * Keys of an inner object where a misplaced field may belong, as `payload.<key>` suggestions.
   * Called only when there is an unknown field; a throw is treated as "no hint".
   */
  nestedKeys?: (
    request: FastifyRequest
  ) => Promise<{ keys: readonly string[]; prefix: string } | null>;
}

export interface UnknownFieldDetails {
  accepted: string[];
  fields: string[];
  suggestions: Record<string, string>;
}

/** Build the message and details for unknown fields; pure, for tests. */
export function describeUnknownFields(
  unknown: readonly string[],
  accepted: readonly string[],
  nested: { keys: readonly string[]; prefix: string } | null
): { details: UnknownFieldDetails; message: string } {
  const fields = unknown.slice(0, MAX_REPORTED_FIELDS);
  const suggestions: Record<string, string> = {};
  const parts: string[] = [];
  for (const field of fields) {
    const inNested = nested?.keys.includes(field) ? `${nested.prefix}.${field}` : undefined;
    const near = inNested ?? closestKey(field, accepted);
    if (near !== undefined) {
      suggestions[field] = near;
    }
    const shown = JSON.stringify(field.length > 80 ? `${field.slice(0, 80)}…` : field).slice(1, -1);
    if (inNested !== undefined) {
      parts.push(`\`${shown}\` is not a top-level field; did you mean \`${inNested}\`?`);
    } else if (near !== undefined) {
      parts.push(`\`${shown}\` is not a known field; did you mean \`${near}\`?`);
    } else {
      parts.push(`\`${shown}\` is not a known field.`);
    }
  }
  const more =
    unknown.length > fields.length ? ` (and ${unknown.length - fields.length} more)` : '';
  const hasSuggestion = Object.keys(suggestions).length > 0;
  const tail = hasSuggestion ? '' : ` Accepted fields: ${accepted.join(', ')}.`;
  return {
    details: { accepted: [...accepted], fields, suggestions },
    message: `${parts.join(' ')}${more}${tail}`,
  };
}

/**
 * Route `preValidation` hook: refuse a body whose top-level keys the schema does not define.
 * Runs after `onRequest` auth, so only an authenticated caller sees a suggestion, and the
 * nested lookup is the caller's own visibility filter.
 */
export function rejectUnknownFields(schema: z.ZodType, options: UnknownFieldOptions = {}) {
  const accepted = bodyKeys(schema);
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body) || accepted.length === 0) {
      return;
    }
    const known = new Set(accepted);
    const unknown = Object.keys(body).filter((k) => !known.has(k));
    if (unknown.length === 0) {
      return;
    }
    let nested: { keys: readonly string[]; prefix: string } | null = null;
    if (options.nestedKeys) {
      try {
        nested = await options.nestedKeys(request);
      } catch {
        nested = null;
      }
    }
    const { details, message } = describeUnknownFields(unknown, accepted, nested);
    return sendError(reply, 400, 'UNKNOWN_FIELD', message, details);
  };
}
