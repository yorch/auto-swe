// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { withQuery } from '@/test/rtl-helpers';

// What the server says the caller holds: capability keys, and the teams a team key is held on.
const auth = vi.hoisted(() => ({
  caps: [] as string[],
  heldOn: ['t1'] as string[],
  myTeams: [] as string[],
}));
const MEMBER_CAPS: string[] = [];
const LEAD_CAPS = ['team.repos.create', 'team.repos.manage'];
const TEAM_ADMIN_CAPS = [...LEAD_CAPS, 'team.repos.onboarding.launch'];
const PLATFORM_ADMIN_CAPS = [
  ...TEAM_ADMIN_CAPS,
  'platform.integrations.manage',
  'platform.repo-dependencies.scan',
];
const repos = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/connections',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/help/PageHelp', () => import('@/components/help/inlinePageHelp'));
vi.mock('@/hooks/useCan', () => ({
  useCan: (key: string) => auth.caps.includes(key),
  useCanOnTeams: (key: string) => (teamId: string | null | undefined) =>
    auth.caps.includes(key) && !!teamId && auth.heldOn.includes(teamId),
  useCanState: (key: string) => ({
    allowed: auth.caps.includes(key),
    error: null,
    pending: false,
    retry: () => {},
  }),
}));
vi.mock('@/hooks/useTeams', () => ({
  useTeams: (options?: { memberOnly?: boolean }) => ({
    data: options?.memberOnly ? auth.myTeams.map((id) => ({ id })) : [{ id: 't1', orgId: 'o1' }],
  }),
}));
vi.mock('@/hooks/useRepositories', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMyCredentials: () => ({ data: { credentials: [], enabled: false } }),
  useRepositories: () => ({
    data: repos.list,
    error: null,
    isError: false,
    isFetching: false,
    isLoading: false,
    meta: { total: 0 },
    refetch: vi.fn(),
  }),
}));
vi.mock('@/hooks/useRepoDependencies', () => ({
  useRepoDependencySuggestions: () => ({ data: [] }),
  useTriggerRepoDependencyScan: () => ({ isPending: false, mutate: vi.fn() }),
}));
vi.mock('@/components/setup/SetupReadiness', () => ({ SetupBanner: () => null }));

import ConnectionsPage from './page';

afterEach(() => {
  cleanup();
  auth.caps = MEMBER_CAPS;
});

describe('Connections page', () => {
  it.each([
    ['a platform admin', PLATFORM_ADMIN_CAPS, true],
    ['a team admin', TEAM_ADMIN_CAPS, true],
    ['a team lead', LEAD_CAPS, false],
    ['a member', MEMBER_CAPS, false],
  ] as const)(
    'lists onboarding for everyone and explains it to those who cannot run it: %s',
    (_who, caps, eligible) => {
      auth.caps = [...caps];
      repos.list = [
        {
          _count: { activeWorkflows: 0 },
          id: 'r1',
          isActive: true,
          name: 'api',
          organizationName: 'acme',
          repoName: 'api',
          team: { id: 't1', name: 'Payments', slug: 'payments' },
          type: 'git_repo',
        },
      ];
      try {
        render(withQuery(<ConnectionsPage />));
        fireEvent.click(screen.getByRole('button', { name: /More actions for acme\/api/ }));
        // The server's answer for the row's team decides, whatever the platform role.
        // Always listed; whoever the server does not allow sees why it is unavailable.
        expect(screen.getByRole('menuitem', { name: 'Run onboarding' })).toBeTruthy();
        const reasons = screen
          .queryAllByTestId('menu-blocked-reason')
          .map((el) => el.textContent ?? '')
          .filter((t) => t.includes('Needs a team admin of Payments'));
        expect(reasons.length > 0).toBe(!eligible);
      } finally {
        repos.list = [];
      }
    }
  );
  it('runs onboarding from the row menu and shows launch failure', async () => {
    auth.caps = [...PLATFORM_ADMIN_CAPS];
    repos.list = [
      {
        _count: { activeWorkflows: 0 },
        id: 'r1',
        isActive: true,
        name: 'api',
        organizationName: 'acme',
        repoName: 'api',
        team: { id: 't1', name: 'Payments', slug: 'payments' },
        type: 'git_repo',
      },
    ];
    const post = vi.spyOn(api, 'fetch').mockRejectedValue(new Error('Onboarding launch refused'));
    try {
      render(withQuery(<ConnectionsPage />));
      fireEvent.click(screen.getByRole('button', { name: /More actions for acme\/api/ }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Run onboarding' }));
      expect(await screen.findByText('Onboarding launch refused')).toBeTruthy();
    } finally {
      post.mockRestore();
      repos.list = [];
    }
  });
  it('offers Import from GitHub to whoever the server lets create a repository', () => {
    auth.caps = [...LEAD_CAPS];
    render(withQuery(<ConnectionsPage />));
    expect(screen.getAllByRole('button', { name: 'Import from GitHub' })).toHaveLength(2);
    expect(screen.queryByRole('link', { name: 'GitHub App setup' })).toBeNull();
    expect(screen.queryByText(/Adding a connection needs/)).toBeNull();
  });
  it('tells someone who cannot add a connection who can', () => {
    auth.caps = [...MEMBER_CAPS];
    render(withQuery(<ConnectionsPage />));
    expect(screen.queryByRole('button', { name: 'Add connection' })).toBeNull();
    expect(
      screen.getByText(
        /Adding a connection needs a lead or admin of the team, an admin of its organization or a platform admin\./
      )
    ).toBeTruthy();
  });
  it('defines a connection, and offers the GitHub App guide only to administrators', () => {
    auth.caps = [...MEMBER_CAPS];
    const { unmount } = render(withQuery(<ConnectionsPage />));
    expect(screen.getByText(/is a configured link to an outside system/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'GitHub App setup' })).toBeNull();
    expect(screen.getByText(/Ask a lead of the owning team or an administrator/)).toBeTruthy();
    expect(screen.getByText(/the platform needs a GitHub App installation or token/)).toBeTruthy();
    unmount();

    auth.caps = [...LEAD_CAPS];
    const lead = render(withQuery(<ConnectionsPage />));
    expect(screen.queryByRole('link', { name: 'GitHub App setup' })).toBeNull();
    lead.unmount();

    auth.caps = [...PLATFORM_ADMIN_CAPS];
    render(withQuery(<ConnectionsPage />));
    expect(screen.getByRole('link', { name: 'GitHub App setup' }).getAttribute('href')).toContain(
      'github-app-setup'
    );
  });

  it('shows who owns a repository and blocks, with a reason, what the caller cannot manage', () => {
    auth.caps = [...LEAD_CAPS];
    auth.myTeams = ['t1'];
    const base = {
      _count: { activeWorkflows: 0 },
      defaultBranch: 'main',
      description: null,
      isActive: true,
      language: null,
      name: 'api',
      organizationName: 'acme',
      type: 'git_repo',
    };
    repos.list = [
      {
        ...base,
        id: 'r1',
        repoName: 'api',
        team: { id: 't1', name: 'Payments', slug: 'payments' },
      },
      { ...base, id: 'r2', repoName: 'ui', team: { id: 't2', name: 'Design', slug: 'design' } },
    ];
    try {
      render(withQuery(<ConnectionsPage />));
      const edits = screen.getAllByRole('button', { name: /^Edit acme\/(api|ui)/ });
      const blocked = edits.filter((b) => b.getAttribute('aria-disabled') === 'true');
      expect(blocked).toHaveLength(1);
      expect(blocked[0]?.getAttribute('aria-label')).toMatch(/ui/);
      const reason = document.getElementById(blocked[0]?.getAttribute('aria-describedby') ?? '');
      expect(reason?.textContent).toBe(
        'Only team leads and admins of Design, an admin of its organization or a platform admin can edit this repository.'
      );
      expect(screen.getAllByTestId('owner-chip').map((c) => c.textContent)).toEqual([
        'owned by Design',
      ]);
    } finally {
      repos.list = [];
      auth.myTeams = [];
    }
  });

  it('does not tell a member that their own team owns a read-only repository', () => {
    auth.caps = [...MEMBER_CAPS];
    auth.myTeams = ['t1'];
    repos.list = [
      {
        _count: { activeWorkflows: 0 },
        defaultBranch: 'main',
        description: null,
        id: 'r1',
        isActive: true,
        language: null,
        name: 'api',
        organizationName: 'acme',
        repoName: 'api',
        team: { id: 't1', name: 'Payments', slug: 'payments' },
        type: 'git_repo',
      },
    ];
    try {
      render(withQuery(<ConnectionsPage />));
      expect(screen.queryByTestId('owner-chip')).toBeNull();
      expect(screen.getByText(/Read-only for you/)).toBeTruthy();
    } finally {
      repos.list = [];
      auth.myTeams = [];
    }
  });

  it('shows Share and Deactivate disabled with the owner named for a caller who cannot manage', () => {
    auth.caps = [...LEAD_CAPS];
    auth.myTeams = ['t1'];
    repos.list = [
      {
        _count: { activeWorkflows: 0 },
        defaultBranch: 'main',
        description: null,
        id: 'r2',
        isActive: true,
        language: null,
        name: 'ui',
        organizationName: 'acme',
        repoName: 'ui',
        team: { id: 't2', name: 'Design', slug: 'design' },
        type: 'git_repo',
      },
    ];
    try {
      render(withQuery(<ConnectionsPage />));
      fireEvent.click(screen.getByRole('button', { name: /More actions for acme\/ui/ }));
      for (const name of ['Share with teams', 'Deactivate']) {
        const item = screen.getByRole('menuitem', { name });
        expect(item.getAttribute('aria-disabled')).toBe('true');
        expect(
          document.getElementById(item.getAttribute('aria-describedby') ?? '')?.textContent
        ).toBe(
          'Only team leads and admins of Design, an admin of its organization or a platform admin can do this.'
        );
      }
    } finally {
      repos.list = [];
      auth.myTeams = [];
    }
  });

  it('leaves Share and Deactivate enabled for a lead of the owning team', () => {
    auth.caps = [...LEAD_CAPS];
    auth.myTeams = ['t1'];
    repos.list = [
      {
        _count: { activeWorkflows: 0 },
        defaultBranch: 'main',
        description: null,
        id: 'r1',
        isActive: true,
        language: null,
        name: 'api',
        organizationName: 'acme',
        repoName: 'api',
        team: { id: 't1', name: 'Payments', slug: 'payments' },
        type: 'git_repo',
      },
    ];
    try {
      render(withQuery(<ConnectionsPage />));
      fireEvent.click(screen.getByRole('button', { name: /More actions for acme\/api/ }));
      expect(
        screen.getByRole('menuitem', { name: 'Deactivate' }).getAttribute('aria-disabled')
      ).toBeNull();
    } finally {
      repos.list = [];
      auth.myTeams = [];
    }
  });
});
