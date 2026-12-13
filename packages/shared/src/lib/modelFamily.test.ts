import { describe, expect, it } from 'vitest';
import { BUILTIN_MODELS, builtinModelFamily } from './builtinModels.js';
import {
  builtinProviderFamily,
  modelFamily,
  sameFamilyWarning,
  sameModelFamily,
} from './modelFamily.js';

describe('modelFamily', () => {
  it('maps the built-in providers to their families', () => {
    expect(modelFamily('anthropic/claude-opus-5-5')).toBe('claude');
    expect(modelFamily('openai/gpt-6.1-sol')).toBe('gpt');
    expect(modelFamily('google/gemini-3.8-flash')).toBe('gemini');
    expect(modelFamily('Anthropic/claude-x')).toBe('claude');
  });

  it('reads the vendor segment of a routed spec', () => {
    expect(modelFamily('openrouter/anthropic/claude-opus-4-6')).toBe('claude');
    expect(modelFamily('openrouter/openai/gpt-5')).toBe('gpt');
    expect(modelFamily('openrouter/meta-llama/llama-4')).toBe('llama');
    expect(modelFamily('groq/mistralai/mixtral-8x7b')).toBe('mistral');
  });

  it('falls back to a model-name prefix, then the provider', () => {
    expect(modelFamily('ollama/llama3.3')).toBe('llama');
    expect(modelFamily('vllm/Qwen2.5-72B')).toBe('qwen');
    expect(modelFamily('together/deepseek-v3')).toBe('deepseek');
    expect(modelFamily('acme/frobnicator-1')).toBe('acme');
  });

  it('uses an unlisted routed vendor as its own family', () => {
    expect(modelFamily('openrouter/x-ai/grok-4')).toBe('x-ai');
    expect(modelFamily('openrouter/moonshotai/kimi-k2')).toBe('moonshotai');
    expect(modelFamily('openrouter/acme/claude-ish')).toBe('claude');
  });

  it('reads a dotted vendor-prefixed id', () => {
    expect(modelFamily('bedrock/anthropic.claude-sonnet')).toBe('claude');
    expect(modelFamily('bedrock/meta-llama.llama3')).toBe('llama');
    expect(modelFamily('bedrock/cohere.command-r')).toBe('cohere');
    expect(modelFamily('ollama/llama3.3')).toBe('llama');
    expect(modelFamily('acme/frob-1.5')).toBe('acme');
  });

  it('prefers the catalog row family and ignores a blank one', () => {
    const catalog = new Map([
      ['acme/frobnicator-1', { family: ' Claude ' }],
      ['anthropic/claude-x', { family: null }],
    ]);
    expect(modelFamily('acme/frobnicator-1', catalog)).toBe('claude');
    expect(modelFamily('anthropic/claude-x', catalog)).toBe('claude');
  });

  it('returns null for an unparseable spec', () => {
    expect(modelFamily('nonsense')).toBeNull();
    expect(sameModelFamily('nonsense', 'nonsense')).toBe(false);
  });

  it('compares two specs', () => {
    expect(sameModelFamily('anthropic/claude-opus-5-5', 'anthropic/claude-haiku-4-5')).toBe(true);
    expect(sameModelFamily('anthropic/claude-opus-5-5', 'openai/gpt-6-luna')).toBe(false);
    expect(sameFamilyWarning('claude', 'a/b', 'c/d')).toContain('claude-family');
  });

  it('seeds every built-in with the family the heuristic gives it', () => {
    for (const m of BUILTIN_MODELS) {
      const family = builtinModelFamily(m);
      expect(family, `${m.provider}/${m.modelId}`).toBe(builtinProviderFamily(m.provider));
      expect(modelFamily(`${m.provider}/${m.modelId}`)).toBe(family);
    }
  });
});
