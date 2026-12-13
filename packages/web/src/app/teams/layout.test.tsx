// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TeamsLayout from './layout';

const request = vi.hoisted(() => ({ path: '/teams' }));
const gate = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-pathname': request.path }),
}));
vi.mock('@/components/auth/AccessLayout', () => ({
  AccessLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/lib/teamAccess.server', async (orig) => ({
  ...(await orig<typeof import('@/lib/teamAccess.server')>()),
  requireTeamTabAccess: gate,
}));

afterEach(() => {
  cleanup();
  gate.mockClear();
});

describe('TeamsLayout', () => {
  it('gates a team tab that needs more than membership before rendering it', async () => {
    request.path = '/teams/payments/settings';
    render(await TeamsLayout({ children: <p>tab</p> }));
    expect(gate).toHaveBeenCalledWith('payments', 'settings');
    expect(screen.getByText('tab')).toBeTruthy();
  });

  it('does not gate the directory or an ungated tab', async () => {
    for (const path of ['/teams', '/teams/payments', '/teams/payments/members']) {
      request.path = path;
      render(await TeamsLayout({ children: <p>tab</p> }));
    }
    expect(gate).not.toHaveBeenCalled();
  });
});
