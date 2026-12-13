// @vitest-environment jsdom

import type { CapabilityKey } from '@auto-swe/shared/permissions/client';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeamSpaceProvider } from '@/components/teams/space/TeamSpaceContext';
import { permissionsFor, resetPermissions, setPermissions } from '@/test/permissions';
import { withQuery } from '@/test/rtl-helpers';
import TeamSettingsPage from './page';

vi.mock('@/components/teams/space/TeamSettingsPanel', () => ({
  TeamSettingsPanel: () => <p>settings panel</p>,
}));
vi.mock('@/hooks/useEffectivePermissions', async () =>
  (await import('@/test/permissions')).permissionsMock()
);

afterEach(() => {
  cleanup();
  resetPermissions();
});

const team = {
  _count: { memberships: 1, repositories: 1 },
  defaultPersonaPrompt: null,
  description: '',
  id: 'team-1',
  myRole: 'MEMBER' as const,
  name: 'Payments',
  orgId: 'org-1',
  orgName: 'Acme',
  slug: 'payments',
};

function renderPage(capabilities: CapabilityKey[]) {
  setPermissions(permissionsFor({ teams: [{ capabilities, role: team.myRole, teamId: team.id }] }));
  render(
    withQuery(
      <TeamSpaceProvider value={{ canManageBudget: false, canSeeSettings: false, team }}>
        <TeamSettingsPage />
      </TeamSpaceProvider>
    )
  );
}

describe('team Settings page', () => {
  it('tells a member it needs a lead, an org admin or a platform admin', () => {
    renderPage([]);
    expect(screen.queryByText('settings panel')).toBeNull();
    expect(
      screen.getByText(
        /Changing this team's settings needs a lead or admin of Payments, an admin of its organization or a platform admin\./
      )
    ).toBeTruthy();
    // A role granted since the answer was cached shows without a reload.
    expect(screen.getByRole('button', { name: /Check again/ })).toBeTruthy();
  });

  it('renders the panel for someone who holds the capability', () => {
    renderPage(['team.settings.manage']);
    expect(screen.getByText('settings panel')).toBeTruthy();
  });
});
