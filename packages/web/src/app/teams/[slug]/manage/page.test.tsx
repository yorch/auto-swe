// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeamSpaceProvider } from '@/components/teams/space/TeamSpaceContext';
import {
  ADMIN_PERMISSIONS,
  NO_PERMISSIONS,
  type OrgStanding,
  permissionsFor,
  resetPermissions,
  setPermissions,
} from '@/test/permissions';
import { withQuery } from '@/test/rtl-helpers';
import TeamManagePage from './page';

vi.mock('@/app/not-found', () => ({ default: () => <p>Page not found</p> }));
vi.mock('@/components/teams/space/TeamManagePanel', () => ({
  TeamManagePanel: () => <p>manage panel</p>,
}));
vi.mock('@/hooks/useEffectivePermissions', async () =>
  (await import('@/test/permissions')).permissionsMock()
);

afterEach(() => {
  cleanup();
  resetPermissions();
});

const team = (myRole: 'ADMIN' | 'LEAD' | 'MEMBER' | null) => ({
  _count: { memberships: 1, repositories: 1 },
  defaultPersonaPrompt: null,
  description: '',
  id: 'team-1',
  myRole,
  name: 'Payments',
  orgId: 'org-1',
  orgName: 'Acme',
  slug: 'payments',
});

const leads = permissionsFor({
  teams: [{ capabilities: ['team.attention.read'], role: 'LEAD', teamId: 'team-1' }],
});
const member = permissionsFor({ teams: [{ capabilities: [], role: 'MEMBER', teamId: 'team-1' }] });
const orgAdminOnly: OrgStanding = {
  capabilities: ['org.budget.manage'],
  orgId: 'org-1',
  role: 'ADMIN',
};

function renderPage(
  perms: Parameters<typeof setPermissions>[0],
  myRole: 'ADMIN' | 'LEAD' | 'MEMBER' | null
) {
  setPermissions(perms);
  render(
    withQuery(
      <TeamSpaceProvider
        value={{ canManageBudget: false, canSeeSettings: false, team: team(myRole) }}
      >
        <TeamManagePage />
      </TeamSpaceProvider>
    )
  );
}

describe('team Manage page', () => {
  it('tells a team member the page needs the lead role and whom to ask, not that it is missing', () => {
    renderPage(member, 'MEMBER');
    expect(screen.queryByText('Page not found')).toBeNull();
    expect(screen.queryByText('manage panel')).toBeNull();
    expect(screen.getByText("You don't have access to this page")).toBeTruthy();
    const hint = screen.getByText(/Managing this team needs/).textContent;
    expect(hint).toContain('a lead or admin of Payments or a platform admin');
    expect(hint).toContain('Your role here is Team member.');
    expect(hint).toContain('Ask a lead or admin of Payments or a platform admin');
    expect(screen.getByRole('link', { name: 'Back to Payments' }).getAttribute('href')).toBe(
      '/teams/payments'
    );
  });

  it('says what the page needs to someone the server describes nothing for on a team they see', () => {
    renderPage(NO_PERMISSIONS, null);
    expect(screen.getByText("You don't have access to this page")).toBeTruthy();
    expect(screen.queryByText(/Your role here/)).toBeNull();
  });

  it('says what the page needs to an organization admin who holds no lead capability here', () => {
    renderPage(permissionsFor({ orgs: [orgAdminOnly] }), null);
    expect(screen.getByText("You don't have access to this page")).toBeTruthy();
  });

  it('renders the panel for a team lead', () => {
    renderPage(leads, 'LEAD');
    expect(screen.getByText('manage panel')).toBeTruthy();
  });

  it('renders the panel for a platform admin who is not a member', () => {
    renderPage(ADMIN_PERMISSIONS, null);
    expect(screen.getByText('manage panel')).toBeTruthy();
  });
});
