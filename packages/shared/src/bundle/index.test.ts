import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { normaliseLocation } from '../lib/skillSource/index.js';
import { BUILTIN_SHELL_IMAGES } from '../workflow/shellImageAllowlist.js';
import { SPEC_SCHEMA_VERSION } from '../workflow/spec.js';
import {
  ACCEPTED_BUNDLE_SCHEMA_VERSIONS,
  BASE_BUNDLE_SCHEMA_VERSION,
  BUNDLE_SCHEMA_VERSION,
  type BundleEntities,
  type BundleManifest,
  BundleSchemaVersionError,
  buildBundleManifest,
  bundleAgentRuntimeWarnings,
  bundleContainerImageWarnings,
  bundleSchemaVersionFor,
  computeContentHash,
  parseBundle,
  pluginRefProblem,
  signContentHash,
  validateBundleAgents,
  validateBundlePlugins,
  validateBundleScannerPatterns,
  validateBundleTemplates,
  verifyBundleSignature,
  verifyContentHash,
} from './index.js';

const emptyEntities: BundleEntities = {
  agents: [],
  scannerPatterns: [],
  skills: [],
  templates: [],
};

const metadata = (over: Record<string, unknown> = {}) => ({
  createdAt: '2026-01-01T00:00:00.000Z',
  name: 'acme-starter',
  version: '1.0.0',
  ...over,
});

/** A hash-consistent manifest, the way `defineBundle`/`exportBundle` build one. */
function manifest(over: { entities?: BundleEntities; metadata?: Record<string, unknown> } = {}) {
  const entities = over.entities ?? emptyEntities;
  const dependencies: { connectionType: string }[] = [];
  const meta = metadata(over.metadata);
  return {
    bundleSchemaVersion: BUNDLE_SCHEMA_VERSION,
    dependencies,
    entities,
    metadata: {
      ...meta,
      contentHash: computeContentHash({
        bundleSchemaVersion: BUNDLE_SCHEMA_VERSION,
        dependencies,
        entities,
        metadata: meta,
      }),
    },
  } as BundleManifest;
}

describe('computeContentHash', () => {
  it('is stable regardless of object key insertion order', () => {
    const a = computeContentHash({
      bundleSchemaVersion: BUNDLE_SCHEMA_VERSION,
      dependencies: [{ connectionType: 'mcp' }],
      entities: {
        ...emptyEntities,
        agents: [{ key: 'reviewer', name: 'Reviewer', toolKeys: ['bash', 'mcp'] }],
      } as unknown as BundleEntities,
      metadata: metadata(),
    });
    // Same content, keys built in a different order.
    const b = computeContentHash({
      bundleSchemaVersion: BUNDLE_SCHEMA_VERSION,
      dependencies: [{ connectionType: 'mcp' }],
      entities: {
        agents: [{ key: 'reviewer', name: 'Reviewer', toolKeys: ['bash', 'mcp'] }],
        scannerPatterns: [],
        skills: [],
        templates: [],
      } as unknown as BundleEntities,
      metadata: { createdAt: '2026-01-01T00:00:00.000Z', name: 'acme-starter', version: '1.0.0' },
    });
    expect(a).toBe(b);
  });

  it('changes when content changes', () => {
    expect(manifest().metadata.contentHash).not.toBe(
      manifest({ entities: { ...emptyEntities, skills: [{ name: 's', promptText: 'p' }] } })
        .metadata.contentHash
    );
  });

  it('changes when the bundle NAME changes (identity is signed)', () => {
    expect(manifest().metadata.contentHash).not.toBe(
      manifest({ metadata: { name: 'other-bundle' } }).metadata.contentHash
    );
  });

  it('changes when the bundle VERSION changes (blocks replay under a bumped version)', () => {
    expect(manifest().metadata.contentHash).not.toBe(
      manifest({ metadata: { version: '9.9.9' } }).metadata.contentHash
    );
  });

  it('changes when createdAt or source changes', () => {
    const base = manifest().metadata.contentHash;
    expect(
      manifest({ metadata: { createdAt: '2026-06-01T00:00:00.000Z' } }).metadata.contentHash
    ).not.toBe(base);
    expect(manifest({ metadata: { source: 'vendor' } }).metadata.contentHash).not.toBe(base);
  });

  it('ignores the signature fields, so signing does not invalidate the hash', () => {
    const m = manifest();
    const signed = {
      ...m,
      metadata: { ...m.metadata, signature: 'AAAA', signedBy: 'vendor' },
    } as BundleManifest;
    expect(verifyContentHash(signed).ok).toBe(true);
  });

  it('ignores undefined-valued keys (matches a JSON round-trip)', () => {
    const withUndef = computeContentHash({
      bundleSchemaVersion: BUNDLE_SCHEMA_VERSION,
      dependencies: [],
      entities: {
        ...emptyEntities,
        skills: [{ description: undefined, name: 's', promptText: 'p' }],
      } as unknown as BundleEntities,
      metadata: metadata({ description: undefined }),
    });
    const without = computeContentHash({
      bundleSchemaVersion: BUNDLE_SCHEMA_VERSION,
      dependencies: [],
      entities: { ...emptyEntities, skills: [{ name: 's', promptText: 'p' }] },
      metadata: metadata(),
    });
    expect(withUndef).toBe(without);
  });

  it('survives a JSON round-trip of the manifest', () => {
    const m = manifest({ metadata: { description: 'd', source: 'vendor' } });
    expect(verifyContentHash(JSON.parse(JSON.stringify(m))).ok).toBe(true);
  });
});

describe('buildBundleManifest', () => {
  /**
   * A manifest exactly as a previously-shipped bundle carries it, with the
   * content hash a pre-`buildBundleManifest` toolchain wrote into it. This is a
   * GOLDEN value: every already-signed bundle in the wild was signed over a hash
   * derived this way, so if a change to the assembly or canonicalization moves
   * this string, every such bundle stops verifying and installs UNVERIFIED.
   * Do not re-record it to make a failing test pass.
   */
  const GOLDEN_CONTENT_HASH = '6651660198a43ca78fdfa0400c6adfb2876676db95fb9d7300f75bf23a5ab34c';

  const goldenInput = {
    createdAt: '2026-01-01T00:00:00.000Z',
    dependencies: [{ connectionType: 'mcp' }],
    description: 'Starter content for autonomous SWE',
    entities: {
      agents: [
        {
          key: 'implementer',
          modelSpec: 'anthropic/claude-opus-4-8',
          name: 'Implementer',
          skills: [{ skill: 'careful-review', sortOrder: 0 }],
          toolKeys: ['bash', 'mcp'],
        },
      ],
      scannerPatterns: [
        { flags: 'i', label: 'ignore-previous', pattern: 'ignore\\s+previous', type: 'INJECTION' },
      ],
      skills: [{ name: 'careful-review', promptText: 'review carefully' }],
      templates: [{ name: 'default-engineering', spec: { nodes: { a: { type: 'agent' } } } }],
    } as unknown as BundleEntities,
    name: 'swe-starter',
    source: 'swe-starter',
    version: '1.0.0',
  };

  it('reproduces the content hash existing signed v2 bundles were signed over', () => {
    expect(
      computeContentHash({
        bundleSchemaVersion: 2,
        dependencies: goldenInput.dependencies,
        entities: goldenInput.entities,
        metadata: {
          createdAt: goldenInput.createdAt,
          description: goldenInput.description,
          name: goldenInput.name,
          source: goldenInput.source,
          version: goldenInput.version,
        },
      })
    ).toBe(GOLDEN_CONTENT_HASH);
  });

  it('builds a v3 manifest whose hash differs from the v2 one only by the version', () => {
    const built = buildBundleManifest(goldenInput);
    expect(built.bundleSchemaVersion).toBe(3);
    expect(built.metadata.contentHash).not.toBe(GOLDEN_CONTENT_HASH);
    expect(verifyContentHash(built).ok).toBe(true);
  });

  it('an existing v2 manifest carrying that hash still verifies', () => {
    const onDisk = {
      bundleSchemaVersion: 2,
      dependencies: goldenInput.dependencies,
      entities: goldenInput.entities,
      metadata: {
        contentHash: GOLDEN_CONTENT_HASH,
        createdAt: goldenInput.createdAt,
        description: goldenInput.description,
        name: goldenInput.name,
        signature: 'AAAA',
        signedBy: 'vendor',
        source: goldenInput.source,
        version: goldenInput.version,
      },
    } as BundleManifest;
    expect(verifyContentHash(onDisk).ok).toBe(true);
  });

  it('matches the inline v2 assembly it replaced, field for field', () => {
    const { entities, dependencies } = goldenInput;
    const metadata = {
      createdAt: goldenInput.createdAt,
      description: goldenInput.description,
      name: goldenInput.name,
      source: goldenInput.source,
      version: goldenInput.version,
    };
    expect(buildBundleManifest(goldenInput)).toEqual({
      bundleSchemaVersion: BASE_BUNDLE_SCHEMA_VERSION,
      dependencies,
      entities,
      metadata: {
        ...metadata,
        contentHash: computeContentHash({
          bundleSchemaVersion: BASE_BUNDLE_SCHEMA_VERSION,
          dependencies,
          entities,
          metadata,
        }),
      },
    });
  });

  it('omits absent optional metadata rather than emitting undefined keys', () => {
    const m = buildBundleManifest({ entities: emptyEntities, name: 'b', version: '1' });
    expect(Object.hasOwn(m.metadata, 'description')).toBe(false);
    expect(Object.hasOwn(m.metadata, 'source')).toBe(false);
    expect(m.dependencies).toEqual([]);
    // Self-consistent and JSON-round-trip stable (the property `undefined` keys
    // would break if they leaked into the object).
    expect(verifyContentHash(JSON.parse(JSON.stringify(m))).ok).toBe(true);
  });
});

describe('stableStringify hardening (via computeContentHash)', () => {
  it('throws on a circular manifest instead of recursing forever', () => {
    const entities = { ...emptyEntities } as unknown as Record<string, unknown>;
    entities.self = entities;
    expect(() =>
      computeContentHash({
        bundleSchemaVersion: BUNDLE_SCHEMA_VERSION,
        dependencies: [],
        entities: entities as unknown as BundleEntities,
        metadata: metadata(),
      })
    ).toThrow(/circular reference/);
  });

  it('serializes Date/toJSON values by value, not as {}', () => {
    const hashWith = (d: Date) =>
      computeContentHash({
        bundleSchemaVersion: BUNDLE_SCHEMA_VERSION,
        dependencies: [],
        entities: {
          ...emptyEntities,
          templates: [{ name: 't', spec: { at: d } }],
        } as unknown as BundleEntities,
        metadata: metadata(),
      });
    expect(hashWith(new Date('2020-01-01'))).not.toBe(hashWith(new Date('2021-01-01')));
  });
});

describe('parseBundle', () => {
  it('accepts a well-formed manifest and defaults entity arrays', () => {
    const parsed = parseBundle({
      bundleSchemaVersion: BUNDLE_SCHEMA_VERSION,
      entities: { skills: [{ name: 's', promptText: 'p' }] },
      metadata: { contentHash: 'x', createdAt: 'now', name: 'n', version: '1' },
    });
    expect(parsed.entities.agents).toEqual([]);
    expect(parsed.entities.skills).toHaveLength(1);
    expect(parsed.dependencies).toEqual([]);
  });

  it('rejects a v1 bundle with an actionable re-sign error, never silently', () => {
    const legacy = { ...manifest(), bundleSchemaVersion: 1 };
    expect(() => parseBundle(legacy)).toThrow(BundleSchemaVersionError);
    expect(() => parseBundle(legacy)).toThrow(/unsupported bundleSchemaVersion 1/);
    expect(() => parseBundle(legacy)).toThrow(/re-sign/i);
  });

  it('rejects a future schema version', () => {
    expect(() => parseBundle({ ...manifest(), bundleSchemaVersion: 999 })).toThrow(
      BundleSchemaVersionError
    );
  });

  it('rejects a non-object', () => {
    expect(() => parseBundle(null)).toThrow();
  });

  it('rejects a scanner pattern with an unsafe flag (g/y)', () => {
    // The flags regex fails at parse time, before any hash check.
    expect(() =>
      parseBundle({
        bundleSchemaVersion: BUNDLE_SCHEMA_VERSION,
        entities: {
          scannerPatterns: [{ flags: 'gi', label: 'p', pattern: 'x', type: 'INJECTION' }],
        },
        metadata: { contentHash: 'x', createdAt: 'now', name: 'n', version: '1' },
      })
    ).toThrow();
  });

  it('caps a skill description at the admin API’s 1000 characters', () => {
    const bundle = (description: string) => ({
      bundleSchemaVersion: BUNDLE_SCHEMA_VERSION,
      entities: { skills: [{ description, name: 's', promptText: 'p' }] },
      metadata: { contentHash: 'x', createdAt: 'now', name: 'n', version: '1' },
    });
    expect(() => parseBundle(bundle('d'.repeat(1000)))).not.toThrow();
    expect(() => parseBundle(bundle('d'.repeat(1001)))).toThrow();
  });

  it('rejects an over-long scanner pattern body', () => {
    expect(() =>
      parseBundle({
        bundleSchemaVersion: BUNDLE_SCHEMA_VERSION,
        entities: {
          scannerPatterns: [{ label: 'p', pattern: 'a'.repeat(2001), type: 'INJECTION' }],
        },
        metadata: { contentHash: 'x', createdAt: 'now', name: 'n', version: '1' },
      })
    ).toThrow();
  });
});

describe('agent runtimes', () => {
  const withAgents = (agents: BundleEntities['agents']) =>
    manifest({ entities: { ...emptyEntities, agents } });

  it('parses a known runtime, null, or none, and refuses an unknown one', () => {
    for (const runtime of ['mastra', 'claude-code', null, undefined]) {
      expect(() =>
        parseBundle(withAgents([{ key: 'a', name: 'A', runtime } as never]))
      ).not.toThrow();
    }
    expect(() =>
      parseBundle(withAgents([{ key: 'a', name: 'A', runtime: 'codex' } as never]))
    ).toThrow();
  });

  it('parses a known reasoning level, null, or none, and refuses an unknown one', () => {
    for (const reasoning of ['off', 'low', 'medium', 'high', null, undefined]) {
      expect(() =>
        parseBundle(withAgents([{ key: 'a', name: 'A', reasoning } as never]))
      ).not.toThrow();
    }
    expect(() =>
      parseBundle(withAgents([{ key: 'a', name: 'A', reasoning: 'max' } as never]))
    ).toThrow();
  });

  it('refuses the harness on an agent whose own model is not Anthropic', () => {
    expect(
      validateBundleAgents(
        withAgents([
          { key: 'bad', modelSpec: 'openai/gpt-6.1-sol', name: 'Bad', runtime: 'claude-code' },
          {
            key: 'own',
            modelSpec: 'anthropic/claude-opus-5-5',
            name: 'Own',
            runtime: 'claude-code',
          },
          { inheritsModelFrom: 'implementer', key: 'inherits', name: 'I', runtime: 'claude-code' },
          { key: 'mastra', modelSpec: 'openai/gpt-6.1-sol', name: 'M', runtime: 'mastra' },
        ])
      )
    ).toEqual([
      expect.stringMatching(/^agent 'bad': The claude-code runtime needs an Anthropic model/),
    ]);
  });

  it('refuses an agent whose model spec names no provider', () => {
    expect(
      validateBundleAgents(
        withAgents([
          { key: 'bare', modelSpec: 'gpt-6-luna', name: 'Bare' },
          { key: 'ok', modelSpec: 'OpenRouter/openai/gpt-6-luna', name: 'Ok' },
        ])
      )
    ).toEqual([expect.stringMatching(/^agent 'bare': Invalid model spec 'gpt-6-luna'/)]);
  });

  it('accepts a capitalised Anthropic provider for the harness', () => {
    expect(
      validateBundleAgents(
        withAgents([
          { key: 'cap', modelSpec: 'Anthropic/claude-opus-5-5', name: 'C', runtime: 'claude-code' },
        ])
      )
    ).toEqual([]);
  });

  it('warns about each agent it would put on a harness, and only those', () => {
    const warnings = bundleAgentRuntimeWarnings(
      withAgents([
        { key: 'h', name: 'H', runtime: 'claude-code' },
        { key: 'm', name: 'M', runtime: 'mastra' },
        { key: 'n', name: 'N' },
        { key: 'p', name: 'P', runtime: 'pi' },
      ])
    );
    expect(warnings).toEqual([
      expect.stringMatching(
        /^agent 'h': runs on the claude-code runtime, which holds a model credential/
      ),
      expect.stringMatching(/^agent 'p': runs on the pi runtime, Pi's agent loop in the worker/),
    ]);
  });

  it('hashes an agent with no runtime exactly as before the field existed', () => {
    const without = withAgents([{ key: 'a', name: 'A' }]);
    const withUndefined = withAgents([{ key: 'a', name: 'A', runtime: undefined }]);
    expect(withUndefined.metadata.contentHash).toBe(without.metadata.contentHash);
  });
});

describe('schema v4 adversary pairing', () => {
  const build = (agents: BundleEntities['agents']) =>
    buildBundleManifest({
      createdAt: '2026-01-01T00:00:00.000Z',
      entities: { ...emptyEntities, agents },
      name: 'pack',
      version: '1.0.0',
    });
  const json = <T>(v: T): T => JSON.parse(JSON.stringify(v));

  it('writes v3 when no agent carries a pairing field, and v4 when one does', () => {
    const plain = build([{ key: 'a', name: 'A' }]);
    expect(plain.bundleSchemaVersion).toBe(BASE_BUNDLE_SCHEMA_VERSION);
    expect(bundleSchemaVersionFor(plain.entities)).toBe(3);
    // An absent pairing hashes exactly as a bundle written before the fields existed.
    expect(build([{ adversaryKey: undefined, key: 'a', name: 'A' }]).metadata.contentHash).toBe(
      plain.metadata.contentHash
    );

    const paired = build([{ adversaryKey: 'b', adversaryRounds: 2, key: 'a', name: 'A' }]);
    expect(paired.bundleSchemaVersion).toBe(BUNDLE_SCHEMA_VERSION);
    expect(BUNDLE_SCHEMA_VERSION).toBe(4);
    expect(verifyContentHash(parseBundle(json(paired))).ok).toBe(true);
    // An explicit null (clear on install) is a v4 field too.
    expect(build([{ adversaryKey: null, key: 'a', name: 'A' }]).bundleSchemaVersion).toBe(4);
  });

  it('refuses a pairing field on a manifest that declares v2 or v3', () => {
    for (const version of [2, 3]) {
      for (const agent of [
        { adversaryKey: 'b', key: 'a', name: 'A' },
        { adversaryRounds: 2, key: 'a', name: 'A' },
        { adversaryKey: null, key: 'a', name: 'A' },
        { adversaryRunTests: true, key: 'a', name: 'A' },
        { adversaryTools: false, key: 'a', name: 'A' },
        { adversaryVerify: true, key: 'a', name: 'A' },
        { adversaryVerifierKey: 'b', key: 'a', name: 'A' },
      ]) {
        const m = { ...build([agent]), bundleSchemaVersion: version };
        expect(() => parseBundle(json(m))).toThrow(BundleSchemaVersionError);
        expect(() => parseBundle(json(m))).toThrow(/the adversary fields need schema 4/);
      }
    }
  });

  it('accepts v2, v3 and v4 and names them in the refusal of any other', () => {
    expect(ACCEPTED_BUNDLE_SCHEMA_VERSIONS).toEqual([2, 3, 4]);
    expect(() => parseBundle({ ...manifest(), bundleSchemaVersion: 5 })).toThrow(/accepts 2, 3, 4/);
  });

  it('refuses a verifier agent without the verifier pass', () => {
    const errors = validateBundleAgents(
      build([
        {
          adversaryKey: 'b',
          adversaryVerifierKey: 'c',
          adversaryVerify: true,
          key: 'ok',
          name: 'Ok',
        },
        { adversaryKey: 'b', adversaryVerifierKey: 'c', key: 'noVerify', name: 'N' },
      ])
    );
    expect(errors).toEqual([
      expect.stringContaining("'noVerify' [ADVERSARY_VERIFIER_WITHOUT_VERIFY]"),
    ]);
  });

  it('applies the agent library rules to each pairing', () => {
    const errors = validateBundleAgents(
      build([
        { adversaryKey: 'b', adversaryRounds: 3, key: 'ok', name: 'Ok' },
        { adversaryKey: 'b', key: 'okNoRounds', name: 'Ok' },
        { adversaryKey: null, adversaryRounds: null, key: 'cleared', name: 'C' },
        { adversaryKey: 'b', adversaryRounds: 6, key: 'tooMany', name: 'T' },
        { adversaryKey: 'b', adversaryRounds: 0, key: 'zero', name: 'Z' },
        { adversaryKey: 'b', adversaryRounds: 1.5, key: 'fraction', name: 'F' },
        { adversaryRounds: 2, key: 'noKey', name: 'N' },
        { adversaryKey: 'has space', key: 'badKey', name: 'B' },
        { adversaryKey: 'evalJudge', key: 'internal', name: 'I' },
      ])
    );
    expect(errors).toEqual([
      expect.stringMatching(/^agent 'tooMany' \[ADVERSARY_ROUNDS_INVALID\]/),
      expect.stringMatching(/^agent 'zero' \[ADVERSARY_ROUNDS_INVALID\]/),
      expect.stringMatching(/^agent 'fraction' \[ADVERSARY_ROUNDS_INVALID\]/),
      expect.stringMatching(/^agent 'noKey' \[ADVERSARY_ROUNDS_WITHOUT_KEY\]/),
      expect.stringMatching(/^agent 'badKey' \[ADVERSARY_KEY_INVALID\]/),
      expect.stringMatching(/^agent 'internal' \[ADVERSARY_NOT_LAUNCHABLE\]/),
    ]);
  });
});

describe('validateBundleScannerPatterns', () => {
  const withPattern = (pattern: string) =>
    manifest({
      entities: {
        ...emptyEntities,
        scannerPatterns: [{ flags: 'i', label: 'evil', pattern, type: 'INJECTION' }],
      },
    });

  it('rejects a pattern that does not compile', () => {
    const errors = validateBundleScannerPatterns(withPattern('(unclosed'));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/scanner pattern 'evil' \[INVALID_REGEX\]/);
  });

  it('makes no cost claim — a bundle CAN carry a catastrophic pattern', () => {
    // Deliberate and documented: bundle validation is pure and synchronous (the
    // SDK depends on that), and the empirical probe needs a worker thread. What
    // stops a bundle-supplied `(a+)+$` from wedging the worker is the wall-clock
    // execution budget every scanner runs patterns under, not this function.
    expect(validateBundleScannerPatterns(withPattern('(a+)+$'))).toEqual([]);
  });

  it('accepts an ordinary pattern', () => {
    expect(validateBundleScannerPatterns(withPattern('ignore\\s+previous'))).toEqual([]);
  });
});

describe('verifyBundleSignature — signature binds identity', () => {
  const keys = () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return {
      privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      trusted: [
        {
          id: 'vendor',
          publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
        },
      ],
    };
  };

  const sign = (m: BundleManifest, privateKeyPem: string): BundleManifest => ({
    ...m,
    metadata: {
      ...m.metadata,
      signature: signContentHash(privateKeyPem, m.metadata.contentHash),
      signedBy: 'vendor',
    },
  });

  it('verifies an honestly signed bundle', () => {
    const { privateKeyPem, trusted } = keys();
    const signed = sign(manifest(), privateKeyPem);
    expect(verifyBundleSignature(signed, trusted)).toEqual({ signedBy: 'vendor', verified: true });
  });

  it('fails when the bundle is RELABELLED to another name', () => {
    const { privateKeyPem, trusted } = keys();
    const signed = sign(manifest(), privateKeyPem);
    const relabelled: BundleManifest = {
      ...signed,
      metadata: { ...signed.metadata, name: 'victim-bundle' },
    };
    // The declared hash no longer describes the manifest…
    expect(verifyContentHash(relabelled).ok).toBe(false);
    // …and the signature does not carry over.
    expect(verifyBundleSignature(relabelled, trusted).verified).toBe(false);
  });

  it('fails when the bundle is RELABELLED and its hash recomputed to match', () => {
    const { privateKeyPem, trusted } = keys();
    const signed = sign(manifest(), privateKeyPem);
    const meta = { ...signed.metadata, name: 'victim-bundle' };
    const forged: BundleManifest = {
      ...signed,
      metadata: {
        ...meta,
        contentHash: computeContentHash({ ...signed, metadata: meta }),
      },
    };
    // Hash is internally consistent, but it is a different hash — the old
    // signature cannot cover it.
    expect(verifyContentHash(forged).ok).toBe(true);
    expect(verifyBundleSignature(forged, trusted).verified).toBe(false);
  });

  it('fails when an old release is replayed under a bumped version', () => {
    const { privateKeyPem, trusted } = keys();
    const signed = sign(manifest({ metadata: { version: '1.0.0' } }), privateKeyPem);
    const meta = { ...signed.metadata, version: '2.0.0' };
    const bumped: BundleManifest = {
      ...signed,
      metadata: { ...meta, contentHash: computeContentHash({ ...signed, metadata: meta }) },
    };
    expect(verifyBundleSignature(bumped, trusted).verified).toBe(false);
  });

  it('fails for an untrusted key and for an unsigned bundle', () => {
    const { privateKeyPem } = keys();
    const other = keys();
    expect(verifyBundleSignature(sign(manifest(), privateKeyPem), other.trusted).verified).toBe(
      false
    );
    expect(verifyBundleSignature(manifest(), other.trusted)).toEqual({
      signedBy: null,
      verified: false,
    });
  });
});

describe('validateBundleTemplates and the system template', () => {
  const okSpec = {
    entry: 'done',
    name: 'ok',
    nodes: { done: { status: 'SUCCESS', type: 'terminate' } },
    schemaVersion: 1,
  };
  const withTemplate = (t: Record<string, unknown>) =>
    manifest({
      entities: {
        ...emptyEntities,
        templates: [{ description: '', inputSchema: null, spec: okSpec, ...t }],
      } as unknown as BundleEntities,
    });

  it('accepts an ordinary template', () => {
    expect(validateBundleTemplates(withTemplate({ name: 'ordinary', origin: 'bundle:x' }))).toEqual(
      []
    );
  });

  it.each(['Agent Run', 'agent run', '  AGENT RUN  ', 'Planned Run', ' planned run'])(
    'refuses the reserved name %j',
    (name) => {
      const errors = validateBundleTemplates(withTemplate({ name, origin: 'bundle:x' }));
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('reserved');
    }
  );

  it.each(['system:agent-run', 'system:planned-run'])(
    'refuses a template claiming the system origin %s',
    (origin) => {
      expect(validateBundleTemplates(withTemplate({ name: 'x', origin }))).toHaveLength(1);
    }
  );

  it('refuses a template that names the internal step', () => {
    const errors = validateBundleTemplates(
      withTemplate({
        name: 'sneaky',
        origin: 'bundle:x',
        spec: {
          ...okSpec,
          entry: 'run',
          nodes: {
            done: { status: 'SUCCESS', type: 'terminate' },
            run: { next: 'done', step: 'runAgentTask', type: 'step' },
          },
        },
      })
    );
    expect(errors.join('\n')).toContain('INTERNAL_STEP');
  });
});

describe('bundleContainerImageWarnings', () => {
  const withTemplate = (nodes: Record<string, unknown>) =>
    manifest({
      entities: {
        ...emptyEntities,
        templates: [
          {
            name: 'build-it',
            spec: {
              description: '',
              entry: 'sh',
              name: 'build-it',
              nodes: { ...nodes, done: { status: 'SUCCESS', type: 'terminate' } },
              schemaVersion: SPEC_SCHEMA_VERSION,
            },
          },
        ],
      },
    });

  it('names each container node whose image is not a built-in shell image', () => {
    const warnings = bundleContainerImageWarnings(
      withTemplate({
        ok: { command: 'echo', image: BUILTIN_SHELL_IMAGES[0], next: 'done', type: 'shell' },
        sh: { command: 'cargo build', image: 'rust:1.78-alpine', next: 'ok', type: 'shell' },
      })
    );
    expect(warnings).toEqual([
      expect.stringMatching(
        /^template 'build-it' node 'sh': image 'rust:1\.78-alpine' is not a built-in shell image/
      ),
    ]);
  });

  it('says nothing about a template with no container node', () => {
    expect(
      bundleContainerImageWarnings(
        withTemplate({ sh: { next: 'done', step: 'runLint', type: 'step' } })
      )
    ).toEqual([]);
  });
});

describe('schema v3 plugin references', () => {
  const sha = 'a'.repeat(40);
  const plugin = {
    bindings: [{ agentKey: 'implementer' }],
    contentHash: 'b'.repeat(64),
    name: 'acme-pack',
    sha,
    source: { owner: 'acme', path: 'plugins/pack', repo: 'tools' },
  };
  const withPlugins = (plugins: unknown[]) =>
    buildBundleManifest({
      createdAt: '2026-01-01T00:00:00.000Z',
      entities: { ...emptyEntities, plugins } as BundleEntities,
      name: 'b',
      version: '1',
    });

  it('builds, hashes and round-trips a bundle that carries plugins', () => {
    const m = withPlugins([plugin]);
    expect(m.bundleSchemaVersion).toBe(3);
    expect(m.entities.plugins).toEqual([plugin]);
    const parsed = parseBundle(JSON.parse(JSON.stringify(m)));
    expect(verifyContentHash(parsed).ok).toBe(true);
    expect(validateBundlePlugins(parsed)).toEqual([]);
  });

  it('puts the plugin entries inside the content hash', () => {
    const a = withPlugins([plugin]);
    const b = withPlugins([{ ...plugin, sha: 'c'.repeat(40) }]);
    expect(a.metadata.contentHash).not.toBe(b.metadata.contentHash);
  });

  it('hashes a bundle whose plugins carry no ref exactly as before (golden)', () => {
    const m = withPlugins([plugin]);
    expect(m.metadata.contentHash).toBe(
      'ac4692bac97e191832bbfb571045042be236d52057d9c064f7f9da2b9e3eda78'
    );
  });

  it('accepts a ref, hashes it, and round-trips it', () => {
    const withRef = withPlugins([{ ...plugin, ref: 'release/1.x' }]);
    expect(withRef.entities.plugins?.[0]?.ref).toBe('release/1.x');
    expect(withRef.metadata.contentHash).not.toBe(withPlugins([plugin]).metadata.contentHash);
    const parsed = parseBundle(JSON.parse(JSON.stringify(withRef)));
    expect(verifyContentHash(parsed).ok).toBe(true);
    expect(validateBundlePlugins(parsed)).toEqual([]);
  });

  it('refuses a ref that is not a branch or tag name', () => {
    const bad = [
      'a..b',
      '-x',
      '/x',
      'a b',
      'a\\b',
      'a\u0007b',
      'a'.repeat(40),
      'A'.repeat(64),
      'x'.repeat(256),
      'a:b',
      'x?y',
      'v1^',
      'a~1',
      'feat*',
      'a[b',
      'a/./b',
      'x.lock',
      'x@{1}',
      'a#b',
      'refs/heads/main',
      'a//b',
      'a/',
    ];
    for (const ref of bad) {
      const errors = (() => {
        try {
          return validateBundlePlugins(withPlugins([{ ...plugin, ref }]));
        } catch {
          return ['schema'];
        }
      })();
      expect(errors.length, JSON.stringify(ref)).toBeGreaterThan(0);
    }
    expect(pluginRefProblem('v1.2.3')).toBeNull();
    expect(pluginRefProblem('feature/x-1')).toBeNull();
    expect(pluginRefProblem('release-1.2')).toBeNull();
  });

  it('never accepts a ref the install read path refuses', () => {
    const refs = ['a:b', 'x?y', 'v1^', 'a~1', 'feat*', 'a[b', 'a/./b', 'x.lock', 'a b', 'main'];
    for (const ref of refs) {
      const installs = (() => {
        try {
          normaliseLocation({ host: 'github.com', owner: 'o', path: '', ref, repo: 'r' });
          return true;
        } catch {
          return false;
        }
      })();
      if (pluginRefProblem(ref) === null) {
        expect(installs, ref).toBe(true);
      }
    }
  });

  it('writes an empty plugin list as no list, so there is one spelling', () => {
    const empty = withPlugins([]);
    expect('plugins' in empty.entities).toBe(false);
    expect(empty.metadata.contentHash).toBe(
      buildBundleManifest({
        createdAt: '2026-01-01T00:00:00.000Z',
        entities: emptyEntities,
        name: 'b',
        version: '1',
      }).metadata.contentHash
    );
  });

  it('refuses a malformed commit, content hash or name', () => {
    for (const bad of [
      { ...plugin, sha: 'abc' },
      { ...plugin, sha: 'A'.repeat(40) },
      { ...plugin, contentHash: 'b'.repeat(63) },
      { ...plugin, name: 'has space' },
      { ...plugin, bindings: undefined },
    ]) {
      expect(() => parseBundle(JSON.parse(JSON.stringify(withPlugins([bad]))))).toThrow();
    }
  });

  it('still parses a v2 bundle, which has no plugins, with the hash it was signed over', () => {
    const entities = { ...emptyEntities };
    const meta = metadata();
    const v2 = {
      bundleSchemaVersion: 2,
      dependencies: [],
      entities,
      metadata: {
        ...meta,
        contentHash: computeContentHash({
          bundleSchemaVersion: 2,
          dependencies: [],
          entities,
          metadata: meta,
        }),
      },
    };
    const parsed = parseBundle(JSON.parse(JSON.stringify(v2)));
    expect(parsed.entities.plugins).toBeUndefined();
    expect(verifyContentHash(parsed).ok).toBe(true);
  });

  it('refuses plugins on a v2 bundle', () => {
    const m = { ...withPlugins([plugin]), bundleSchemaVersion: 2 };
    expect(() => parseBundle(m)).toThrow(BundleSchemaVersionError);
  });

  it('reports duplicate plugins, duplicate bindings and unsafe sources', () => {
    const m = withPlugins([
      { ...plugin, bindings: [{ agentKey: 'x' }, { agentKey: 'x' }] },
      { ...plugin, name: 'ACME-pack', source: { owner: 'acme', path: '../x', repo: 'tools' } },
    ]);
    const errors = validateBundlePlugins(parseBundle(JSON.parse(JSON.stringify(m))));
    expect(errors).toEqual(
      expect.arrayContaining([
        "plugin 'acme-pack': agent 'x' is bound twice",
        "plugin 'ACME-pack': listed more than once",
        "plugin 'ACME-pack': source.path is not a safe relative directory",
      ])
    );
  });
});
