// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessLayout } from './AccessLayout';

const access = vi.hoisted(() => ({ result: null as unknown }));
vi.mock('@/lib/auth.server', () => ({ requireAccess: async () => access.result }));
vi.mock('@/components/SupportContact', () => ({ SupportContact: () => null }));

afterEach(cleanup);

const user = { email: 'm@example.com', id: 'u', isActive: true, role: 'USER' };

async function renderLayout() {
  render(await AccessLayout({ access: 'platform-admin', children: <p>secret page</p> }));
}

describe('AccessLayout', () => {
  it('renders the page for someone who holds the access', async () => {
    access.result = { status: 'ok', user };
    await renderLayout();
    expect(screen.getByText('secret page')).toBeTruthy();
  });

  it('says in place what the page needs and whom to ask, instead of the page', async () => {
    access.result = { access: 'platform-admin', path: '/admin/users', status: 'denied', user };
    await renderLayout();
    expect(screen.queryByText('secret page')).toBeNull();
    expect(screen.getByRole('heading', { name: "You don't have access to Users" })).toBeTruthy();
    expect(screen.getByText(/Users needs the platform admin role\./)).toBeTruthy();
    expect(screen.getByText(/Ask a platform admin/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Go home/ }).getAttribute('href')).toBe('/');
  });

  it('names a capability page by who holds it', async () => {
    access.result = {
      access: 'org.baselines.read',
      path: '/admin/baselines',
      status: 'denied',
      user,
    };
    await renderLayout();
    expect(
      screen.getByText(/needs to be a member of the organization or a platform admin/)
    ).toBeTruthy();
  });

  it('reports an outage rather than a refusal', async () => {
    access.result = { detail: 'The gateway is unreachable.', status: 'unavailable' };
    await renderLayout();
    expect(screen.getByText(/Could not verify your access/)).toBeTruthy();
  });
});
