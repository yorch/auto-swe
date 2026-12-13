import { parseProviderModelSpec } from './modelSpec.js';

/**
 * The model family a `<provider>/<model-id>` spec belongs to (`claude`, `gpt`, `gemini`, ...).
 *
 * A family is how a worker and its adversary are compared: two models of one family share
 * training data and failure modes, so a reviewer of the same family tends to miss what the
 * author missed. The comparison is advisory — nothing refuses a pairing on it.
 */

/** Vendor and provider names mapped to their family; also the built-in providers' families. */
const VENDOR_FAMILIES: Readonly<Record<string, string>> = {
  anthropic: 'claude',
  deepseek: 'deepseek',
  google: 'gemini',
  'meta-llama': 'llama',
  mistral: 'mistral',
  mistralai: 'mistral',
  openai: 'gpt',
  qwen: 'qwen',
};

/** Model-id prefixes that name a family, tried in order against the lower-cased id. */
const NAME_FAMILIES: ReadonlyArray<readonly [prefix: string, family: string]> = [
  ['claude', 'claude'],
  ['gpt', 'gpt'],
  ['o1', 'gpt'],
  ['o3', 'gpt'],
  ['o4', 'gpt'],
  ['gemini', 'gemini'],
  ['gemma', 'gemini'],
  ['llama', 'llama'],
  ['mistral', 'mistral'],
  ['mixtral', 'mistral'],
  ['deepseek', 'deepseek'],
  ['qwen', 'qwen'],
];

/** The family of a built-in provider's models (the catalog seed and the heuristic agree on it). */
export function builtinProviderFamily(provider: string): string | undefined {
  const key = provider.trim().toLowerCase();
  return key === 'anthropic' || key === 'openai' || key === 'google'
    ? VENDOR_FAMILIES[key]
    : undefined;
}

/** A catalog's view of a spec: just the optional family column. */
export type FamilyCatalog = ReadonlyMap<string, { family?: string | null }>;

function normalizeFamily(value: string): string {
  return value.trim().toLowerCase();
}

/** The family a spec's name alone implies, or null. Never throws. */
function heuristicFamily(spec: string): string | null {
  let provider: string;
  let modelId: string;
  try {
    ({ provider, modelId } = parseProviderModelSpec(spec));
  } catch {
    return null;
  }
  const builtin = builtinProviderFamily(provider);
  if (builtin) {
    return builtin;
  }
  const segments = modelId.toLowerCase().split('/');
  // A routed spec (`openrouter/anthropic/claude-x`) names the vendor before the model.
  let vendorSegment: string | null = null;
  if (segments.length > 1) {
    vendorSegment = normalizeFamily(segments[0] ?? '') || null;
  } else {
    // A dotted vendor-prefixed id (`bedrock/anthropic.claude-sonnet`).
    // The prefix is letters and hyphens only, so a version (`llama3.3`, `frob-1.5`) is not one.
    const dotted = /^([a-z][a-z-]*)\./.exec(segments[0] ?? '');
    vendorSegment = dotted?.[1] ?? null;
  }
  if (vendorSegment && VENDOR_FAMILIES[vendorSegment]) {
    return VENDOR_FAMILIES[vendorSegment] ?? null;
  }
  const last = segments[segments.length - 1] ?? '';
  const name = vendorSegment && segments.length === 1 ? last.slice(vendorSegment.length + 1) : last;
  for (const [prefix, family] of NAME_FAMILIES) {
    if (name.startsWith(prefix) || last.startsWith(prefix)) {
      return family;
    }
  }
  return vendorSegment ?? provider;
}

/**
 * The family of `spec`: the catalog row's `family` when it has one, else the heuristic — the
 * provider's family for anthropic/openai/google, the vendor segment of a routed or dotted spec, a known
 * model-name prefix, and finally the vendor segment or the provider itself. Null only for an unparseable spec.
 * The catalog is keyed by canonical spec (`provider/modelId`, provider lower-cased).
 */
export function modelFamily(spec: string, catalog?: FamilyCatalog): string | null {
  if (catalog) {
    let key = spec;
    try {
      const { provider, modelId } = parseProviderModelSpec(spec);
      key = `${provider}/${modelId}`;
    } catch {
      // fall through to the heuristic, which returns null for the same input
    }
    const fromCatalog = catalog.get(key)?.family;
    if (fromCatalog?.trim()) {
      return normalizeFamily(fromCatalog);
    }
  }
  return heuristicFamily(spec);
}

/** Whether two specs resolve to one family. False when either family is unknown. */
export function sameModelFamily(a: string, b: string, catalog?: FamilyCatalog): boolean {
  const fa = modelFamily(a, catalog);
  const fb = modelFamily(b, catalog);
  return fa !== null && fa === fb;
}

/** The advisory sentence shown beside a pairing whose two sides share a family. */
export function sameFamilyWarning(
  family: string,
  workerSpec: string,
  adversarySpec: string,
  role: 'adversary' | 'verifier' = 'adversary'
): string {
  return role === 'verifier'
    ? `The verifier (${adversarySpec}) and the agent whose change it checks (${workerSpec}) are both ${family}-family models. A verifier of the same family tends to share the author's blind spots; pick a verifier from a different family for an independent check.`
    : `The adversary (${adversarySpec}) and the agent it checks (${workerSpec}) are both ${family}-family models. A reviewer of the same family tends to share the author's blind spots; pick an adversary from a different family for an independent check.`;
}
