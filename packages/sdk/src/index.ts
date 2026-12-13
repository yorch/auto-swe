/**
 * @auto-swe/sdk — authoring SDK for the distribution layer (P4/WS5).
 *
 * Typed helpers to define library entities and assemble a signed, versioned
 * {@link BundleManifest} programmatically, plus a local validation harness — the
 * third authoring surface alongside the dashboard and the API. Pure functions
 * over `@auto-swe/shared/bundle`; no I/O, so they run anywhere (CI, scripts).
 */
import {
  type BundleAgent,
  type BundleDependency,
  type BundleEntities,
  type BundleManifest,
  type BundlePlugin,
  type BundleScannerPattern,
  type BundleSkill,
  type BundleTemplate,
  buildBundleManifest,
  parseBundle,
  signContentHash,
  unsupportedBundleDependencies,
  validateBundleAgents,
  validateBundlePlugins,
  validateBundleScannerPatterns,
  verifyContentHash,
} from '@auto-swe/shared/bundle';
import {
  DEFAULT_SENSITIVE_PATHS,
  DEFAULT_THRESHOLDS,
  mergePolicy,
  type PolicyFloor,
  parsePolicyFile,
  type RepoPolicyFile,
} from '@auto-swe/shared/lib/prEvaluation';
import type { ContainerStepNode } from '@auto-swe/shared/workflow';

// ── Entity helpers — identity functions that pin the type for editor help. ──
export const defineAgent = (a: BundleAgent): BundleAgent => a;
export const defineSkill = (s: BundleSkill): BundleSkill => s;
export const defineScannerPattern = (p: BundleScannerPattern): BundleScannerPattern => p;
export const defineTemplate = (t: BundleTemplate): BundleTemplate => t;

/**
 * A Claude Code plugin the bundle installs by reference: the folder at `source`, read at the exact
 * commit `sha`, whose harness-profile `contentHash` the installer must reproduce. `name` is the
 * profile name (`profile.json`), `bindings` the GLOBAL agents (by key) the plugin is appended to.
 * Nothing is fetched here; the installing deployment reads the commit and refuses a mismatch.
 */
export const definePlugin = (
  p: Omit<BundlePlugin, 'bindings'> & { bindings?: BundlePlugin['bindings'] }
): BundlePlugin => ({ ...p, bindings: p.bindings ?? [] });

/** Build a `containerStep` workflow node (coded capability) for embedding in a template spec. */
export const defineContainerStep = (node: Omit<ContainerStepNode, 'type'>): ContainerStepNode => ({
  ...node,
  type: 'containerStep',
});

export interface DefineBundleInput {
  name: string;
  version: string;
  description?: string;
  source?: string;
  agents?: BundleAgent[];
  skills?: BundleSkill[];
  scannerPatterns?: BundleScannerPattern[];
  templates?: BundleTemplate[];
  plugins?: BundlePlugin[];
  dependencies?: BundleDependency[];
}

/**
 * Assemble a {@link BundleManifest} from entities, computing the content hash.
 * The result validates against `BundleManifestSchema` and installs as-is.
 */
export function defineBundle(input: DefineBundleInput): BundleManifest {
  const entities: BundleEntities = {
    agents: input.agents ?? [],
    scannerPatterns: input.scannerPatterns ?? [],
    skills: input.skills ?? [],
    templates: input.templates ?? [],
    // Left out when empty, so a bundle of no plugins has one spelling and one hash.
    ...(input.plugins && input.plugins.length > 0 ? { plugins: input.plugins } : {}),
  };
  // Assembly + hashing live in `@auto-swe/shared/bundle` so the SDK and the
  // gateway's `exportBundle` cannot drift over what the v2 hash covers.
  return buildBundleManifest({
    dependencies: input.dependencies,
    entities,
    name: input.name,
    version: input.version,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.source !== undefined ? { source: input.source } : {}),
  });
}

/**
 * Attach a detached ed25519 signature over the bundle's content hash, so an
 * installing deployment that trusts the matching public key marks it VERIFIED.
 *
 * The declared hash is re-derived first: signing a manifest whose `contentHash`
 * does not match its own content and identity would produce a signature that can
 * never verify, and — worse — would be the exact shape of a relabelling attempt.
 * Better to fail loudly at authoring time.
 */
export function signBundle(
  manifest: BundleManifest,
  privateKeyPem: string,
  signedBy?: string
): BundleManifest {
  const { ok, expected } = verifyContentHash(manifest);
  if (!ok) {
    throw new Error(
      `refusing to sign: content hash mismatch (declared ${manifest.metadata.contentHash}, computed ${expected}). ` +
        'Re-assemble the manifest with defineBundle() after any edit to its entities or metadata.'
    );
  }
  return {
    ...manifest,
    metadata: {
      ...manifest.metadata,
      signature: signContentHash(privateKeyPem, manifest.metadata.contentHash),
      ...(signedBy ? { signedBy } : {}),
    },
  };
}

export type ValidateBundleResult =
  | { ok: true; bundle: BundleManifest }
  | { ok: false; errors: string[] };

/**
 * Local test harness: validate a manifest against the schema AND re-check its
 * content hash — the same gates `installBundle` applies, so authors catch
 * problems before shipping.
 */
export function validateBundle(manifest: unknown): ValidateBundleResult {
  let bundle: BundleManifest;
  try {
    bundle = parseBundle(manifest);
  } catch (err) {
    return { errors: [err instanceof Error ? err.message : String(err)], ok: false };
  }
  const { ok, expected } = verifyContentHash(bundle);
  if (!ok) {
    return {
      errors: [
        `content hash mismatch (declared ${bundle.metadata.contentHash}, computed ${expected})`,
      ],
      ok: false,
    };
  }
  // Same scanner-pattern gate the server applies at install (shared code, so an
  // author never ships a bundle that install would reject).
  const patternErrors = validateBundleScannerPatterns(bundle);
  if (patternErrors.length > 0) {
    return { errors: patternErrors, ok: false };
  }
  // Same agent gate as install: a runtime or adversary pairing the agent library would refuse.
  // (Whether the adversary key names an installed agent is known only to the target deployment.)
  const agentErrors = validateBundleAgents(bundle);
  if (agentErrors.length > 0) {
    return { errors: agentErrors, ok: false };
  }
  // Same plugin-reference gate as install (names, bindings, source coordinates).
  const pluginErrors = validateBundlePlugins(bundle);
  if (pluginErrors.length > 0) {
    return { errors: pluginErrors, ok: false };
  }
  // The server refuses a dependency on a connection type it cannot run.
  const unsupported = unsupportedBundleDependencies(bundle);
  if (unsupported.length > 0) {
    return {
      errors: [`bundle requires unsupported connection type(s): ${unsupported.join(', ')}`],
      ok: false,
    };
  }
  return { bundle, ok: true };
}

// ── Repository PR policy ──
// The validator a repository runs on `.auto-swe/pr-policy.yml` before it is merged: the same
// parser and merge the platform applies to the file on the base branch, over the platform's
// default thresholds and default sensitive paths. Pure; no network, no token.
export { MAX_POLICY_FILE_BYTES } from '@auto-swe/shared/lib/prEvaluation';

export interface ValidatePrPolicyResult {
  ok: boolean;
  errors: string[];
  /** Rules the file tried to loosen or move past the platform floor; the file is still valid. */
  warnings: string[];
  policy?: RepoPolicyFile;
}

export function validatePrPolicy(text: string): ValidatePrPolicyResult {
  const parsed = parsePolicyFile(text);
  if (parsed.policy === undefined) {
    return { errors: parsed.errors, ok: false, warnings: [] };
  }
  const floor: PolicyFloor = {
    ...DEFAULT_THRESHOLDS,
    sensitivePaths: [...DEFAULT_SENSITIVE_PATHS],
  };
  const merged = mergePolicy(floor, parsed.policy);
  if (merged.fileRejected) {
    return { errors: merged.warnings, ok: false, warnings: [] };
  }
  return { errors: [], ok: true, policy: parsed.policy, warnings: merged.warnings };
}

// ── Signed webhooks ──
// The platform's one HMAC scheme (`X-AutoSwe-Signature: t=<unix>,v1=<hex>`), re-exported rather
// than reimplemented: a sender signing a template webhook call and a receiver checking a call
// from the platform run exactly the code the gateway verifies with, so the two cannot drift.
// Pass the raw request body (string or bytes), never re-serialised JSON.
export {
  computeWebhookSignature as computeAutoSweSignature,
  signWebhookBody as signAutoSweRequest,
  type VerifyWebhookSignatureInput as VerifyAutoSweSignatureInput,
  verifyWebhookSignature as verifyAutoSweSignature,
  WEBHOOK_SIGNATURE_HEADER as AUTO_SWE_SIGNATURE_HEADER,
  WEBHOOK_SIGNATURE_TEST_VECTOR as AUTO_SWE_SIGNATURE_TEST_VECTOR,
  WEBHOOK_SIGNATURE_TOLERANCE_SEC as AUTO_SWE_SIGNATURE_TOLERANCE_SEC,
  type WebhookBody,
  type WebhookSignatureFailure,
  type WebhookSignatureResult,
} from '@auto-swe/shared/lib/webhookSigning';
