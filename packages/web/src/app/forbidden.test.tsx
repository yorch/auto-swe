// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withQuery } from '@/test/rtl-helpers';
import Forbidden from './forbidden';

const request = vi.hoisted(() => ({ path: null as string | null }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(request.path ? { 'x-pathname': request.path } : {}),
}));
vi.mock('@/components/SupportContact', () => ({ SupportContact: () => null }));
const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

afterEach(cleanup);

async function renderFor(path: string | null) {
  request.path = path;
  render(withQuery(await Forbidden()));
}

describe('forbidden page', () => {
  it('says what a platform-admin page needs and whom to ask', async () => {
    await renderFor('/admin/users');
    expect(screen.getByRole('heading', { name: "You don't have access to Users" })).toBeTruthy();
    expect(screen.getByText(/Users needs the platform admin role\./)).toBeTruthy();
    expect(screen.getByText(/Ask a platform admin/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Go home/ }).getAttribute('href')).toBe('/');
    // A grant made since shows without a full reload: the route is rendered again on the server.
    fireEvent.click(screen.getByRole('button', { name: /Check again/ }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('names a capability page by who holds it', async () => {
    await renderFor('/admin/baselines?x=1');
    expect(
      screen.getByText(/needs to be a member of the organization or a platform admin/)
    ).toBeTruthy();
  });

  it('falls back to a generic requirement when no page claims the path', async () => {
    await renderFor(null);
    expect(screen.getByText(/needs more access than your account has/)).toBeTruthy();
  });
});
