// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessLayout } from './AccessLayout';

const access = vi.hoisted(() => ({ result: null as unknown }));
const forbidden = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('NEXT_HTTP_ERROR_FALLBACK;403');
  })
);
vi.mock('@/lib/auth.server', () => ({ requireAccess: async () => access.result }));
vi.mock('next/navigation', () => ({ forbidden }));

afterEach(() => {
  cleanup();
  forbidden.mockClear();
});

const user = { email: 'm@example.com', id: 'u', isActive: true, role: 'USER' };

async function renderLayout() {
  render(await AccessLayout({ access: 'platform-admin', children: <p>secret page</p> }));
}

describe('AccessLayout', () => {
  it('renders the page for someone who holds the access', async () => {
    access.result = { status: 'ok', user };
    await renderLayout();
    expect(screen.getByText('secret page')).toBeTruthy();
    expect(forbidden).not.toHaveBeenCalled();
  });

  it('answers forbidden() (HTTP 403) instead of rendering the page or a 200 denial', async () => {
    access.result = { access: 'platform-admin', status: 'denied', user };
    await expect(renderLayout()).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;403');
    expect(forbidden).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('secret page')).toBeNull();
  });

  it('reports an outage rather than a refusal', async () => {
    access.result = { detail: 'The gateway is unreachable.', status: 'unavailable' };
    await renderLayout();
    expect(screen.getByText(/Could not verify your access/)).toBeTruthy();
    expect(forbidden).not.toHaveBeenCalled();
  });
});
