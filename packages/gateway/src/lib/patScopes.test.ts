import { describe, expect, it } from 'vitest';
import { admitScopedPat } from './patScopes.js';

describe('admitScopedPat', () => {
  const runRead = {
    method: 'GET',
    serviceScopes: ['runs:read'] as const,
    url: '/api/v1/workflow-runs/:id',
  };

  it('admits a GET the route opts in to either through its service scope or read', () => {
    expect(admitScopedPat(['runs:read'], runRead)).toEqual({ ok: true });
    expect(admitScopedPat(['read'], runRead)).toEqual({ ok: true });
  });

  it('names every scope that would admit the call when none is held', () => {
    expect(admitScopedPat(['runs:cancel'], runRead)).toEqual({
      acceptedScopes: ['runs:read', 'read'],
      code: 'INSUFFICIENT_SCOPE',
      message: 'This call needs the runs:read or read scope, which this token does not carry',
      ok: false,
    });
  });

  it('needs every scope a route declares, as for a service token', () => {
    const route = { method: 'POST', serviceScopes: ['runs:launch', 'runs:read'], url: '/x' };
    expect(admitScopedPat(['runs:launch'], route)).toMatchObject({
      acceptedScopes: ['runs:launch and runs:read'],
      ok: false,
    });
    expect(admitScopedPat(['runs:read', 'runs:launch'], route)).toEqual({ ok: true });
  });

  it('read never admits a write, even one the assistant treats as a read', () => {
    expect(
      admitScopedPat(['read'], { method: 'POST', url: '/api/v1/workflow-templates/validate' })
    ).toMatchObject({ code: 'SCOPED_TOKEN_NOT_ALLOWED', ok: false });
  });

  it('refuses a route with no registered pattern', () => {
    expect(admitScopedPat(['read'], { method: 'GET', url: undefined })).toMatchObject({
      ok: false,
    });
  });
});
