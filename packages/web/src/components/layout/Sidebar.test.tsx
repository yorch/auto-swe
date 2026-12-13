// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { visibleNavGroups } from '@/lib/navigation';
import { useAuthStore } from '@/stores/authStore';
import { resetNavigation } from '@/test/mockNavigation';
import {
  ADMIN_PERMISSIONS,
  NO_PERMISSIONS,
  permissionsFor,
  resetPermissions,
  setPermissions,
} from '@/test/permissions';

vi.mock('next/navigation', async () => (await import('@/test/mockNavigation')).navigationMock());
vi.mock('@/hooks/useApprovals', () => ({ useApprovalsCount: () => 0 }));
vi.mock('@/hooks/useEffectivePermissions', async () =>
  (await import('@/test/permissions')).permissionsMock()
);
const teamNav = vi.hoisted(() => ({
  administered: [] as { id: string; myRole: null; name: string; orgName: string; slug: string }[],
  entries: [] as {
    needsYou: number;
    team: { id: string; myRole: string; name: string; slug: string };
  }[],
  pinned: [] as string[],
}));
vi.mock('@/hooks/useTeamNav', () => ({
  useTeamNav: () => ({
    administered: teamNav.administered,
    entries: teamNav.entries,
    isLoading: false,
  }),
}));
vi.mock('@/hooks/useUserPreferences', () => ({
  useUserPreferences: () => ({ pinnedTeamSlugs: teamNav.pinned }),
}));
vi.mock('@/hooks/useAdmin', () => ({
  useUsageScopes: () => ({ data: { orgs: [], platform: true, teams: [] } }),
}));

import { Sidebar } from './Sidebar';

beforeEach(() => {
  useAuthStore.setState({ user: { email: 'a@x.dev', role: 'ADMIN', sub: 'u1' } } as never);
  setPermissions(ADMIN_PERMISSIONS);
});
afterEach(() => {
  cleanup();
  resetPermissions();
});

describe('Sidebar structure', () => {
  it.each(['/knowledge/item', '/knowledge-bases/item', '/lessons/item'])(
    'keeps Knowledge active on %s without separate sidebar links',
    (pathname) => {
      resetNavigation('', pathname);
      render(<Sidebar collapsed onClose={() => undefined} open />);
      expect(screen.getByRole('link', { name: 'Knowledge' }).getAttribute('aria-current')).toBe(
        'page'
      );
      expect(screen.queryByRole('link', { name: 'Knowledge bases' })).toBeNull();
      expect(screen.queryByRole('link', { name: 'Lessons' })).toBeNull();
    }
  );
  it('keeps every visible destination and team in the rail with accessible labels and hover/focus tips', () => {
    teamNav.entries = [
      { needsYou: 2, team: { id: 't', myRole: 'ADMIN', name: 'Platform Team', slug: 'platform' } },
    ];
    teamNav.pinned = [];
    resetNavigation('', '/requests');
    const onToggle = vi.fn();
    const { container } = render(
      <Sidebar collapsed onClose={() => undefined} onToggle={onToggle} open={false} />
    );
    for (const item of visibleNavGroups(ADMIN_PERMISSIONS, true).flatMap((g) => g.items)) {
      const link = screen.getByRole('link', { name: item.label });
      expect(link.getAttribute('data-sidebar-label')).toBe(item.label);
    }
    expect(screen.getByRole('link', { name: 'Platform Team' }).textContent).toContain('PT');
    const request = screen.getByRole('link', { name: 'Requests' });
    expect(request.getAttribute('aria-current')).toBe('page');
    fireEvent.mouseOver(request);
    expect(screen.getByRole('tooltip').textContent).toBe('Requests');
    fireEvent.mouseLeave(container.querySelector('aside') as HTMLElement);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.focus(screen.getByRole('link', { name: 'Start work' }));
    expect(screen.getByRole('tooltip').textContent).toBe('Start work');
    fireEvent.blur(screen.getByRole('link', { name: 'Start work' }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(onToggle).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'User menu: a' }));
    expect(screen.getByRole('link', { name: 'Settings' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Docs' })).toBeTruthy();
    teamNav.entries = [];
  });
  it('makes the drawer immediately visible on open before the initial focus frame', () => {
    resetNavigation('', '/library/tpl-1');
    const props = { onClose: () => undefined };
    const { container, rerender } = render(<Sidebar {...props} open={false} />);
    const drawer = container.querySelector('aside') as HTMLElement;
    expect(drawer.classList.contains('max-md:transition-[transform,visibility]')).toBe(true);
    rerender(<Sidebar {...props} open />);
    expect(drawer.classList.contains('max-md:visible')).toBe(true);
    expect(drawer.classList.contains('max-md:transition-transform')).toBe(true);
    expect(drawer.classList.contains('max-md:transition-[transform,visibility]')).toBe(false);
  });
  it('shows the Work and Build groups and one Admin entry, not the Admin pages', () => {
    resetNavigation('', '/');
    const { container } = render(<Sidebar onClose={() => undefined} open />);
    const nav = container.querySelector('nav') as HTMLElement;
    expect(nav.textContent).toContain('Work');
    expect(nav.textContent).toContain('Build');
    const hrefs = Array.from(nav.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/admin');
    expect(hrefs.filter((h) => h?.startsWith('/admin/'))).toEqual([]);
    // No collapsible sections remain in the sidebar itself.
    expect(container.querySelector('[aria-controls^="nav-section-"]')).toBeNull();
  });

  it.each(['/admin', '/admin/users', '/admin/evals/runs/r1'])(
    'marks the Admin entry as the current page on %s',
    (path) => {
      resetNavigation('', path);
      render(<Sidebar onClose={() => undefined} open />);
      const admin = screen.getByRole('link', { name: 'Admin' });
      expect(admin.getAttribute('aria-current')).toBe('page');
    }
  );

  it('marks Requests current on a request and Workflow library on a template', () => {
    resetNavigation('', '/requests/abc');
    render(<Sidebar onClose={() => undefined} open />);
    expect(screen.getByRole('link', { name: 'Requests' }).getAttribute('aria-current')).toBe(
      'page'
    );
    cleanup();
    resetNavigation('', '/library/tpl-1/diff');
    render(<Sidebar onClose={() => undefined} open />);
    expect(
      screen.getByRole('link', { name: 'Workflow library' }).getAttribute('aria-current')
    ).toBe('page');
  });
});

describe('Sidebar data-tour anchors', () => {
  const PEOPLE = {
    admin: ADMIN_PERMISSIONS,
    lead: permissionsFor({
      orgs: [{ capabilities: ['org.baselines.read'], orgId: 'o1' }],
      teams: [{ capabilities: ['team.settings.manage'], role: 'LEAD', teamId: 't1' }],
    }),
    member: NO_PERMISSIONS,
  } as const;
  const setWho = (who: keyof typeof PEOPLE) => setPermissions(PEOPLE[who]);

  it.each(['member', 'lead', 'admin'] as const)(
    'gives the sidebar container its anchor and every rendered %s nav link its own href',
    (who) => {
      setWho(who);
      resetNavigation('', '/');
      const { container } = render(<Sidebar onClose={() => undefined} open />);
      expect(container.querySelector('aside')?.getAttribute('data-tour')).toBe('sidebar');
      const nav = container.querySelector('nav') as HTMLElement;
      const links = Array.from(nav.querySelectorAll('a[href]'));
      expect(links.length).toBeGreaterThan(1);
      for (const link of links) {
        expect(link.getAttribute('data-tour')).toBe(`nav:${link.getAttribute('href')}`);
      }
    }
  );

  it.each(['member', 'lead', 'admin'] as const)(
    'anchors exactly the items the %s may open, plus Start work',
    (who) => {
      setWho(who);
      resetNavigation('', '/');
      const { container } = render(<Sidebar onClose={() => undefined} open />);
      // The usage-scope check is mocked as platform-wide, matching useVisibleNavGroups.
      const expected = visibleNavGroups(PEOPLE[who], true).flatMap((g) =>
        g.items.map((i) => i.href)
      );
      const anchored = Array.from(container.querySelectorAll('[data-tour^="nav:"]')).map((el) =>
        el.getAttribute('data-tour')
      );
      expect(anchored.sort()).toEqual(['nav:/start', ...expected.map((h) => `nav:${h}`)].sort());
    }
  );

  describe('support footer', () => {
    afterEach(() => {
      (window as unknown as { __APP_CONFIG__?: unknown }).__APP_CONFIG__ = undefined;
    });

    it('shows the configured support contact after the navigation', () => {
      (window as unknown as { __APP_CONFIG__?: unknown }).__APP_CONFIG__ = {
        support: { email: 'help@example.com' },
      };
      resetNavigation('', '/');
      const { container } = render(<Sidebar onClose={() => undefined} open />);
      const support = screen.getByRole('group', { name: 'Support' });
      expect(support.textContent).toContain('help@example.com');
      const nav = container.querySelector('nav') as HTMLElement;
      expect(nav.contains(support)).toBe(false);
      expect(nav.compareDocumentPosition(support) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('adds no support element or heading when nothing is configured', () => {
      resetNavigation('', '/');
      const { container } = render(<Sidebar onClose={() => undefined} open />);
      expect(screen.queryByRole('group', { name: 'Support' })).toBeNull();
      expect(screen.queryByText('Support')).toBeNull();
      // The nav stays the last child: no empty footer container follows it.
      expect(container.querySelector('aside')?.lastElementChild?.tagName).toBe('NAV');
    });
  });

  it('has no Agents anchor for a member, and one for a platform admin', () => {
    setWho('member');
    resetNavigation('', '/');
    const { container } = render(<Sidebar onClose={() => undefined} open />);
    expect(container.querySelector('[data-tour="nav:/agents"]')).toBeNull();
    setWho('admin');
    cleanup();
    const admin = render(<Sidebar onClose={() => undefined} open />);
    expect(admin.container.querySelector('[data-tour="nav:/agents"]')).not.toBeNull();
  });
});

describe('Sidebar user menu role', () => {
  it('shows the team standing, not the bare platform role, for a team lead', () => {
    useAuthStore.setState({ user: { email: 'lee@x.dev', role: 'USER', sub: 'u2' } } as never);
    setPermissions(NO_PERMISSIONS);
    teamNav.entries = [
      { needsYou: 0, team: { id: 'id-d', myRole: 'LEAD', name: 'Default Team', slug: 'default' } },
    ];
    teamNav.administered = [];
    resetNavigation('', '/');
    render(<Sidebar onClose={() => undefined} open />);
    expect(screen.getByText('Team lead · Default Team')).toBeTruthy();
    expect(screen.queryByText('User')).toBeNull();
    teamNav.entries = [];
  });
});

describe('Sidebar Teams group', () => {
  const entry = (slug: string, name: string, needsYou = 0) => ({
    needsYou,
    team: { id: `id-${slug}`, myRole: 'MEMBER', name, slug },
  });

  beforeEach(() => {
    teamNav.entries = [];
    teamNav.administered = [];
    teamNav.pinned = [];
  });

  it('lists administered non-member teams in their own group, without badges', () => {
    teamNav.entries = [entry('payments', 'Payments', 4)];
    teamNav.administered = [
      { id: 'id-ops', myRole: null, name: 'Ops', orgName: 'Acme', slug: 'ops' },
    ];
    resetNavigation('', '/');
    render(<Sidebar onClose={() => undefined} open />);
    const group = screen.getByRole('list', { name: 'Administered' });
    const links = Array.from(group.querySelectorAll('a'));
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/teams/ops']);
    expect(links[0]?.querySelector('[data-testid="needs-you-badge"]')).toBeNull();
    expect(screen.getByRole('list', { name: 'My teams' })).toBeTruthy();
  });

  it('shows no Administered group when there are none', () => {
    teamNav.entries = [entry('payments', 'Payments')];
    resetNavigation('', '/');
    render(<Sidebar onClose={() => undefined} open />);
    expect(screen.queryByRole('list', { name: 'Administered' })).toBeNull();
  });

  it('lists every member team with its needs-you badge when none is pinned', () => {
    teamNav.entries = [entry('payments', 'Payments', 4), entry('platform', 'Platform')];
    resetNavigation('', '/');
    render(<Sidebar onClose={() => undefined} open />);
    const group = screen.getByRole('list', { name: 'My teams' });
    const links = Array.from(group.querySelectorAll('a'));
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      '/teams/payments',
      '/teams/platform',
    ]);
    expect(links[0]?.textContent).toContain('4');
    expect(links[1]?.querySelector('[data-testid="needs-you-badge"]')).toBeNull();
  });

  it('lists only the pinned teams, in pin order', () => {
    teamNav.entries = [entry('a', 'Alpha'), entry('b', 'Beta'), entry('c', 'Gamma')];
    teamNav.pinned = ['c', 'a', 'gone'];
    resetNavigation('', '/');
    render(<Sidebar onClose={() => undefined} open />);
    const links = Array.from(screen.getByRole('list', { name: 'My teams' }).querySelectorAll('a'));
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/teams/c', '/teams/a']);
  });

  it('falls back to the default list once the last pin is removed, or only stale pins remain', () => {
    teamNav.entries = [entry('a', 'Alpha'), entry('b', 'Beta')];
    resetNavigation('', '/');
    for (const pinned of [[], ['gone']]) {
      teamNav.pinned = pinned;
      const { unmount } = render(<Sidebar onClose={() => undefined} open />);
      const links = Array.from(
        screen.getByRole('list', { name: 'My teams' }).querySelectorAll('a')
      );
      expect(links.map((a) => a.getAttribute('href'))).toEqual(['/teams/a', '/teams/b']);
      unmount();
    }
  });

  it('shows at most eight teams when nothing is pinned', () => {
    teamNav.entries = Array.from({ length: 11 }, (_, i) => entry(`t${i}`, `Team ${i}`));
    resetNavigation('', '/');
    render(<Sidebar onClose={() => undefined} open />);
    expect(screen.getByRole('list', { name: 'My teams' }).querySelectorAll('a')).toHaveLength(8);
  });

  it('lists every pinned team, beyond the default limit of eight', () => {
    teamNav.entries = Array.from({ length: 12 }, (_, i) => entry(`t${i}`, `Team ${i}`));
    teamNav.pinned = teamNav.entries.slice(0, 10).map((e) => e.team.slug);
    resetNavigation('', '/');
    render(<Sidebar onClose={() => undefined} open />);
    expect(screen.getByRole('list', { name: 'My teams' }).querySelectorAll('a')).toHaveLength(10);
  });

  it('marks the team whose space is open', () => {
    teamNav.entries = [entry('payments', 'Payments')];
    resetNavigation('', '/teams/payments/work');
    render(<Sidebar onClose={() => undefined} open />);
    expect(screen.getByRole('link', { name: 'Payments' }).getAttribute('aria-current')).toBe(
      'page'
    );
  });

  it('has no Teams group for someone in no team', () => {
    resetNavigation('', '/');
    render(<Sidebar onClose={() => undefined} open />);
    expect(screen.queryByRole('list', { name: 'My teams' })).toBeNull();
  });
});
