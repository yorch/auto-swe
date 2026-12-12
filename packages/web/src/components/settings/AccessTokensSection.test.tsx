// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bodyOf, setupFetchMock, stubDialogPrototype, withQuery } from '@/test/rtl-helpers';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { AccessTokensSection } from './AccessTokensSection';

beforeEach(stubDialogPrototype);
afterEach(() => vi.unstubAllGlobals());

describe('AccessTokensSection', () => {
  it('lists existing tokens and shows the empty-state copy when there are none', async () => {
    setupFetchMock({
      '/api/v1/auth/tokens': () => ({ data: [] }),
    });

    render(withQuery(<AccessTokensSection />));

    await waitFor(() => {
      expect(screen.getByText(/no tokens yet/i)).toBeTruthy();
    });
  });

  it('mints a token and reveals the plaintext exactly once', async () => {
    const spy = setupFetchMock({
      // List endpoint — must return an array even though we'll mint right after
      'GET /api/v1/auth/tokens': () => ({ data: [] }),
      'POST /api/v1/auth/tokens': () => ({
        data: {
          createdAt: new Date().toISOString(),
          expiresAt: null,
          id: 't-new',
          name: 'laptop',
          prefix: 'ats_abc123',
          token: 'ats_FULL_PLAINTEXT_xxxxxxxx',
        },
      }),
    });

    render(withQuery(<AccessTokensSection />));

    fireEvent.click(screen.getByRole('button', { name: /new token/i }));

    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'laptop' },
    });
    // Default expiresInDays is 90 — leave it
    fireEvent.click(screen.getByRole('button', { name: /create token/i }));

    // The reveal modal opens with the plaintext
    await waitFor(() => {
      expect(screen.getByText('ats_FULL_PLAINTEXT_xxxxxxxx')).toBeTruthy();
    });

    expect(bodyOf(spy, '/api/v1/auth/tokens', 'POST')).toEqual({
      expiresInDays: 90,
      name: 'laptop',
    });
  });

  it('narrows a new token to the chosen scopes', async () => {
    const spy = setupFetchMock({
      'GET /api/v1/auth/tokens': () => ({ data: [] }),
      'POST /api/v1/auth/tokens': () => ({
        data: {
          createdAt: new Date().toISOString(),
          expiresAt: null,
          id: 't-ci',
          name: 'ci',
          prefix: 'ats_ci',
          scopes: ['runs:launch', 'runs:read'],
          token: 'ats_CI_PLAINTEXT',
        },
      }),
    });
    render(withQuery(<AccessTokensSection />));
    fireEvent.click(screen.getByRole('button', { name: /new token/i }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'ci' } });
    expect(screen.getByText(/Recommended for CI/)).toBeTruthy();
    // Full access is the default, and no scope is offered until it is changed.
    expect(screen.queryByRole('checkbox', { name: /runs:read/ })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /Specific scopes/ }));

    // Asking for scopes and choosing none is refused before anything is sent.
    fireEvent.click(screen.getByRole('button', { name: /create token/i }));
    expect(await screen.findByText(/Choose at least one scope/)).toBeTruthy();
    expect(() => bodyOf(spy, '/api/v1/auth/tokens', 'POST')).toThrow();

    fireEvent.click(screen.getByRole('checkbox', { name: /runs:read/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /runs:launch/ }));
    fireEvent.click(screen.getByRole('button', { name: /create token/i }));
    await screen.findByText('ats_CI_PLAINTEXT');
    expect(bodyOf(spy, '/api/v1/auth/tokens', 'POST')).toEqual({
      expiresInDays: 90,
      name: 'ci',
      scopes: ['runs:launch', 'runs:read'],
    });
  });

  it("shows each token's access: its scopes, or full access", async () => {
    setupFetchMock({
      'GET /api/v1/auth/tokens': () => ({
        data: [
          {
            createdAt: '2026-01-01T00:00:00Z',
            id: 'a',
            name: 'laptop',
            prefix: 'ats_a',
            revokedAt: null,
            scopes: [],
          },
          {
            createdAt: '2026-01-01T00:00:00Z',
            id: 'b',
            name: 'deploy',
            prefix: 'ats_b',
            revokedAt: null,
            scopes: ['read', 'runs:launch'],
          },
        ],
      }),
    });
    render(withQuery(<AccessTokensSection />));
    await screen.findByText('deploy');
    expect(screen.getAllByText('Full access').length).toBeGreaterThan(0);
    expect(screen.getAllByText('read runs:launch').length).toBeGreaterThan(0);
  });

  it('rejects a whitespace-only name inline instead of sending it', async () => {
    const spy = setupFetchMock({ 'GET /api/v1/auth/tokens': () => ({ data: [] }) });
    render(withQuery(<AccessTokensSection />));
    fireEvent.click(screen.getByRole('button', { name: /new token/i }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: /create token/i }));
    expect(await screen.findByText('Give the token a name.')).toBeTruthy();
    expect(() => bodyOf(spy, '/api/v1/auth/tokens', 'POST')).toThrow();
  });

  it('hides revoked tokens until asked', async () => {
    setupFetchMock({
      'GET /api/v1/auth/tokens': () => ({
        data: [
          {
            createdAt: '2026-01-01T00:00:00Z',
            id: 'a',
            name: 'live-token',
            prefix: 'ats_a',
            revokedAt: null,
          },
          {
            createdAt: '2026-01-01T00:00:00Z',
            id: 'b',
            name: 'old-token',
            prefix: 'ats_b',
            revokedAt: '2026-02-01T00:00:00Z',
          },
        ],
      }),
    });
    render(withQuery(<AccessTokensSection />));
    await screen.findByText('live-token');
    expect(screen.queryByText('old-token')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show revoked tokens (1)' }));
    expect(screen.getByText('old-token')).toBeTruthy();
  });
});
