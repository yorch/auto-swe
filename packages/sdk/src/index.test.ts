import { generateKeyPairSync } from 'node:crypto';
import {
  BASE_BUNDLE_SCHEMA_VERSION,
  computeContentHash,
  verifyBundleSignature,
} from '@auto-swe/shared/bundle';
import { describe, expect, it } from 'vitest';
import {
  defineAgent,
  defineBundle,
  defineContainerStep,
  definePlugin,
  defineScannerPattern,
  defineSkill,
  signBundle,
  validateBundle,
  validatePrPolicy,
} from './index.js';

const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    trusted: [
      {
        id: 'first-party',
        publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      },
    ],
  };
};

describe('defineBundle', () => {
  it('assembles a schema-valid manifest with a matching content hash', () => {
    const bundle = defineBundle({
      name: 'swe-starter',
      skills: [defineSkill({ name: 'careful-review', promptText: 'review carefully' })],
      source: 'swe-starter',
      version: '1.0.0',
    });
    const res = validateBundle(bundle);
    expect(res.ok).toBe(true);
    expect(bundle.entities.skills).toHaveLength(1);
    expect(bundle.entities.agents).toEqual([]);
  });
});

describe('signBundle', () => {
  it('produces a signature that verifies against the matching public key', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const bundle = signBundle(
      defineBundle({ name: 'b', version: '1' }),
      privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      'first-party'
    );
    const v = verifyBundleSignature(bundle, [
      {
        id: 'first-party',
        publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      },
    ]);
    expect(v.verified).toBe(true);
    expect(v.signedBy).toBe('first-party');
    expect(bundle.metadata.signedBy).toBe('first-party');
  });
});

describe('signBundle — the signature covers bundle identity', () => {
  it('verifies an honestly signed bundle', () => {
    const { privateKeyPem, trusted } = keyPair();
    const signed = signBundle(
      defineBundle({ name: 'vendor-pack', source: 'vendor', version: '1.0.0' }),
      privateKeyPem,
      'first-party'
    );
    expect(verifyBundleSignature(signed, trusted).verified).toBe(true);
  });

  it('does NOT verify once the bundle is relabelled to another name', () => {
    const { privateKeyPem, trusted } = keyPair();
    const signed = signBundle(
      defineBundle({ name: 'vendor-pack', version: '1.0.0' }),
      privateKeyPem,
      'first-party'
    );
    const relabelled = {
      ...signed,
      metadata: { ...signed.metadata, name: 'victim-pack' },
    };
    expect(validateBundle(relabelled).ok).toBe(false);
    expect(verifyBundleSignature(relabelled, trusted).verified).toBe(false);

    // …and re-hashing after the edit only invalidates the signature.
    const rehashed = {
      ...relabelled,
      metadata: {
        ...relabelled.metadata,
        contentHash: computeContentHash({
          ...relabelled,
          bundleSchemaVersion: BASE_BUNDLE_SCHEMA_VERSION,
        }),
      },
    };
    expect(validateBundle(rehashed).ok).toBe(true);
    expect(verifyBundleSignature(rehashed, trusted).verified).toBe(false);
  });

  it('does NOT verify when an old release is replayed under a bumped version', () => {
    const { privateKeyPem, trusted } = keyPair();
    const signed = signBundle(
      defineBundle({ name: 'vendor-pack', version: '1.0.0' }),
      privateKeyPem,
      'first-party'
    );
    const bumped = {
      ...signed,
      metadata: { ...signed.metadata, version: '2.0.0' },
    };
    expect(verifyBundleSignature(bumped, trusted).verified).toBe(false);
  });

  it('refuses to sign a manifest whose declared hash does not match', () => {
    const { privateKeyPem } = keyPair();
    const bundle = defineBundle({ name: 'b', version: '1' });
    bundle.metadata.name = 'relabelled-before-signing';
    expect(() => signBundle(bundle, privateKeyPem)).toThrow(/refusing to sign/);
  });
});

describe('validateBundle', () => {
  it('rejects a tampered content hash', () => {
    const bundle = defineBundle({ name: 'b', version: '1' });
    bundle.metadata.contentHash = 'tampered';
    const res = validateBundle(bundle);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors[0]).toMatch(/content hash mismatch/);
    }
  });

  it('rejects a dependency on a connection type the server cannot run', () => {
    const res = validateBundle(
      defineBundle({
        dependencies: [{ connectionType: 'git_repo' }, { connectionType: 'slack' }],
        name: 'b',
        version: '1',
      })
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors[0]).toMatch(/unsupported connection type\(s\): slack/);
    }
    expect(
      validateBundle(
        defineBundle({ dependencies: [{ connectionType: 'mcp' }], name: 'b', version: '1' })
      ).ok
    ).toBe(true);
  });

  it('writes v4 for an adversary pairing and applies the agent library rules to it', () => {
    const bundle = (adversary: { adversaryKey?: string | null; adversaryRounds?: number | null }) =>
      defineBundle({
        agents: [defineAgent({ key: 'coder', name: 'Coder', ...adversary })],
        name: 'b',
        version: '1',
      });
    const ok = bundle({ adversaryKey: 'reviewer', adversaryRounds: 2 });
    expect(ok.bundleSchemaVersion).toBe(4);
    expect(validateBundle(ok).ok).toBe(true);
    expect(bundle({}).bundleSchemaVersion).toBe(3);
    for (const [adversary, code] of [
      [{ adversaryKey: 'reviewer', adversaryRounds: 6 }, 'ADVERSARY_ROUNDS_INVALID'],
      [{ adversaryRounds: 2 }, 'ADVERSARY_ROUNDS_WITHOUT_KEY'],
      [{ adversaryKey: 'evalJudge' }, 'ADVERSARY_NOT_LAUNCHABLE'],
    ] as const) {
      const res = validateBundle(bundle(adversary));
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errors[0]).toContain(code);
      }
    }
  });

  it('rejects a malformed manifest', () => {
    expect(validateBundle({ not: 'a bundle' }).ok).toBe(false);
  });

  it('rejects an agent on the harness runtime with a non-Anthropic model, as install does', () => {
    const agent = (modelSpec: string) =>
      defineBundle({
        agents: [{ key: 'coder', modelSpec, name: 'Coder', runtime: 'claude-code' }],
        name: 'b',
        version: '1',
      });
    const res = validateBundle(agent('openai/gpt-6.1-sol'));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors[0]).toMatch(
        /agent 'coder': The claude-code runtime needs an Anthropic model/
      );
    }
    expect(validateBundle(agent('anthropic/claude-opus-5-5')).ok).toBe(true);
  });

  it('rejects an uncompilable scanner pattern (same gate the server applies)', () => {
    const res = validateBundle(
      defineBundle({
        name: 'b',
        scannerPatterns: [
          defineScannerPattern({
            flags: 'i',
            label: 'evil',
            pattern: '(unclosed',
            type: 'INJECTION',
          }),
        ],
        version: '1',
      })
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors[0]).toMatch(/INVALID_REGEX/);
    }
  });

  it('makes no execution-cost claim — a catastrophic pattern validates', () => {
    // Deliberate: the SDK is pure and I/O-free, and the only sound check for
    // catastrophic backtracking is to execute the pattern under a bound. That
    // happens in the worker thread every scanner runs patterns in, and (as an
    // early error) in the admin API's probe — not here.
    const res = validateBundle(
      defineBundle({
        name: 'b',
        scannerPatterns: [
          defineScannerPattern({ flags: 'i', label: 'evil', pattern: '(a+)+$', type: 'INJECTION' }),
        ],
        version: '1',
      })
    );
    expect(res.ok).toBe(true);
  });

  it('accepts an ordinary scanner pattern', () => {
    const res = validateBundle(
      defineBundle({
        name: 'b',
        scannerPatterns: [
          defineScannerPattern({ label: 'ok', pattern: 'ignore\\s+previous', type: 'INJECTION' }),
        ],
        version: '1',
      })
    );
    expect(res.ok).toBe(true);
  });

  it('rejects a bundle emitted under the old (v1) trust format', () => {
    const legacy = { ...defineBundle({ name: 'b', version: '1' }), bundleSchemaVersion: 1 };
    const res = validateBundle(legacy);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors[0]).toMatch(/unsupported bundleSchemaVersion 1/);
    }
  });
});

describe('definePlugin and plugin validation', () => {
  const ref = {
    contentHash: 'b'.repeat(64),
    name: 'acme-pack',
    sha: 'a'.repeat(40),
    source: { owner: 'acme', path: 'plugins/pack', repo: 'tools' },
  };

  it('defaults bindings to an empty list and builds a valid v3 bundle', () => {
    const plugin = definePlugin(ref);
    expect(plugin.bindings).toEqual([]);
    const bundle = defineBundle({
      agents: [defineAgent({ key: 'acme.impl', name: 'Impl' })],
      name: 'b',
      plugins: [definePlugin({ ...ref, bindings: [{ agentKey: 'acme.impl' }] })],
      version: '1',
    });
    expect(bundle.bundleSchemaVersion).toBe(3);
    expect(validateBundle(bundle).ok).toBe(true);
  });

  it('keeps a ref through definePlugin and validates it', () => {
    const build = (r: string) =>
      validateBundle(
        defineBundle({ name: 'b', plugins: [definePlugin({ ...ref, ref: r })], version: '1' })
      );
    expect(definePlugin({ ...ref, ref: 'v2' }).ref).toBe('v2');
    expect('ref' in definePlugin(ref)).toBe(false);
    expect(build('release/1.x').ok).toBe(true);
    const bad = build('a..b');
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors.join()).toMatch(/ref/);
    }
    expect(build('a'.repeat(40)).ok).toBe(false);
  });

  it('leaves the plugins key out of a bundle that has none', () => {
    expect('plugins' in defineBundle({ name: 'b', plugins: [], version: '1' }).entities).toBe(
      false
    );
  });

  it('rejects a short commit, a bad content hash and duplicate names', () => {
    const bad = (over: object) =>
      validateBundle(
        defineBundle({ name: 'b', plugins: [definePlugin({ ...ref, ...over })], version: '1' })
      );
    expect(bad({ sha: 'abc123' }).ok).toBe(false);
    expect(bad({ contentHash: 'xyz' }).ok).toBe(false);
    const dup = validateBundle(
      defineBundle({
        name: 'b',
        plugins: [definePlugin(ref), definePlugin({ ...ref, name: 'ACME-PACK' })],
        version: '1',
      })
    );
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.errors.join()).toMatch(/listed more than once/);
    }
  });

  it('accepts a binding to an agent that is not in the bundle', () => {
    const res = validateBundle(
      defineBundle({
        name: 'b',
        plugins: [definePlugin({ ...ref, bindings: [{ agentKey: 'implementer' }] })],
        version: '1',
      })
    );
    expect(res.ok).toBe(true);
  });

  it('still validates a v2 bundle', () => {
    const v2Meta = { createdAt: 'now', name: 'old', version: '1' };
    const entities = { agents: [], scannerPatterns: [], skills: [], templates: [] };
    const v2 = {
      bundleSchemaVersion: 2,
      dependencies: [],
      entities,
      metadata: {
        ...v2Meta,
        contentHash: computeContentHash({
          bundleSchemaVersion: 2,
          dependencies: [],
          entities,
          metadata: v2Meta,
        }),
      },
    };
    expect(validateBundle(v2).ok).toBe(true);
  });
});

describe('defineContainerStep', () => {
  it('stamps the containerStep type', () => {
    const node = defineContainerStep({ command: 'node run.js', image: 'ghcr.io/acme/cap:1' });
    expect(node.type).toBe('containerStep');
    expect(node.image).toBe('ghcr.io/acme/cap:1');
  });
});

describe('validatePrPolicy', () => {
  it('accepts a stricter file and returns the parsed policy', () => {
    const res = validatePrPolicy(
      'version: 1\nsensitivePaths:\n  - "**/billing/**"\nmaxLowLines: 200\nhighApprovers: 2\n'
    );
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.policy?.maxLowLines).toBe(200);
  });

  it('names each rule the file tries to loosen as a warning and still passes', () => {
    const res = validatePrPolicy('version: 1\nmode: auto\nmaxLowLines: 5000\n');
    expect(res.ok).toBe(true);
    expect(res.warnings.some((w) => w.startsWith('mode:'))).toBe(true);
    expect(res.warnings.some((w) => w.startsWith('maxLowLines:'))).toBe(true);
  });

  it('fails on a file that does not parse or misses version', () => {
    expect(validatePrPolicy('maxLowLines: 10\n').ok).toBe(false);
    const bad = validatePrPolicy('version: 1\nhighApprovers: 0\n');
    expect(bad.ok).toBe(false);
    expect(bad.errors.length).toBeGreaterThan(0);
    expect(bad.policy).toBeUndefined();
  });

  it('refuses YAML aliases', () => {
    const res = validatePrPolicy('version: 1\nsensitivePaths: &a ["**/x/**"]\nhighRiskPaths: *a\n');
    expect(res.ok).toBe(false);
  });
});
