// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Forbidden from './forbidden';

const request = vi.hoisted(() => ({ path: null as string | null }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(request.path ? { 'x-pathname': request.path } : {}),
}));
const team = vi.hoisted(() => ({ lookup: { status: 'missing' } as unknown }));
vi.mock('@/lib/teamAccess.server', async (orig) => ({
  ...(await orig<typeof import('@/lib/teamAccess.server')>()),
  lookupVisibleTeam: async () => team.lookup,
}));
vi.mock('@/components/SupportContact', () => ({ SupportContact: () => null }));

afterEach(cleanup);

async function renderFor(path: string | null) {
  request.path = path;
  render(await Forbidden());
}

describe('forbidden page', () => {
  it('says what a platform-admin page needs and whom to ask', async () => {
    await renderFor('/admin/users');
    expect(screen.getByRole('heading', { name: "You don't have access to Users" })).toBeTruthy();
    expect(screen.getByText(/Users needs the platform admin role\./)).toBeTruthy();
    expect(screen.getByText(/Ask a platform admin/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Go home/ }).getAttribute('href')).toBe('/');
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

  it('on a gated team tab says what the tab needs and the role the person holds there', async () => {
    team.lookup = {
      status: 'found',
      team: { myRole: 'MEMBER', name: 'Payments', slug: 'payments' },
    };
    await renderFor('/teams/payments/settings');
    expect(screen.getByText(/Changing this team's settings needs/)).toBeTruthy();
    expect(screen.getByText(/Your role here is/)).toBeTruthy();
    cleanup();
    await renderFor('/teams/payments/manage');
    expect(screen.getByText(/Managing this team needs/)).toBeTruthy();
  });

  it('on a team it cannot show falls back to the generic page, revealing nothing', async () => {
    team.lookup = { status: 'missing' };
    await renderFor('/teams/nope/settings');
    expect(screen.queryByText(/Your role here/)).toBeNull();
    expect(screen.getByRole('heading', { name: /You don't have access/ })).toBeTruthy();
  });
});
