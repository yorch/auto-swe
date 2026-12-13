import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  bodyKeys,
  closestKey,
  describeUnknownFields,
  rejectUnknownFields,
} from './unknownFields.js';

describe('closestKey', () => {
  const known = ['budgetTier', 'description', 'repoIds'];
  it('finds a near spelling, ignoring case', () => {
    expect(closestKey('budgettier', known)).toBe('budgetTier');
    expect(closestKey('descripton', known)).toBe('description');
  });
  it('finds nothing for an unrelated name', () => {
    expect(closestKey('callbackUrl', known)).toBeUndefined();
  });
});

describe('bodyKeys', () => {
  it('reads through nullish wrappers', () => {
    expect(bodyKeys(z.object({ a: z.string() }).strict().nullish())).toEqual(['a']);
  });
});

describe('describeUnknownFields', () => {
  it('prefers the nested key over a near top-level one', () => {
    const r = describeUnknownFields(['budgetTier'], ['budget'], {
      keys: ['budgetTier'],
      prefix: 'payload',
    });
    expect(r.details.suggestions).toEqual({ budgetTier: 'payload.budgetTier' });
    expect(r.message).toBe(
      '`budgetTier` is not a top-level field; did you mean `payload.budgetTier`?'
    );
  });
});

describe('rejectUnknownFields on a nullish body', () => {
  const schema = z.object({ instructions: z.string().optional() }).strict().nullish();
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.post(
    '/',
    { preValidation: rejectUnknownFields(schema), schema: { body: schema } },
    async () => ({
      ok: true,
    })
  );

  it('passes an empty object and refuses an extra field', async () => {
    const ok = await app.inject({ method: 'POST', payload: {}, url: '/' });
    expect(ok.statusCode).toBe(200);
    const bad = await app.inject({ method: 'POST', payload: { instrucions: 'x' }, url: '/' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('UNKNOWN_FIELD');
    expect(bad.json().error.details.suggestions).toEqual({ instrucions: 'instructions' });
  });
});
