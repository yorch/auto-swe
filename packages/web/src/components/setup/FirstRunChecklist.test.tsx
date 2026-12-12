// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { installMemoryStorage } from '@/test/memoryStorage';
import { FirstRunChecklist } from './FirstRunChecklist';

// Who the person is, for the server's answer: a platform admin, a team lead, or neither. The
// checklist words the repository step for anyone who may create one on a team; `null` is that set
// while the permissions load.
let who: 'member' | 'lead' | 'admin' = 'member';
let ledLoading = false;
// Organizations whose admin the person is (`org.settings.manage`), and whether they have no team.
let administered: string[] = [];
let governs = false;
let governanceLoading = false;
vi.mock('@/components/setup/OrgGovernanceCard', () => ({
  useOrgGovernance: () =>
    governanceLoading
      ? null
      : {
          orgs: governs
            ? administered.map((orgId) => ({ canManageMembers: true, name: orgId, orgId }))
            : [],
        },
}));
vi.mock('@/hooks/useCan', () => ({
  useOrgIdsCan: () => new Set(administered),
  usePlatformAdmin: () => who === 'admin',
  useTeamIdsCan: () => {
    if (ledLoading) {
      return null;
    }
    return who === 'member' ? new Set<string>() : new Set(['team-1']);
  },
}));

interface Q {
  isLoading: boolean;
  isError?: boolean;
  data?: unknown;
  meta?: { total: number };
}
const state: { repos: Q; requests: Q; merged: Q; answered: Q } = {
  answered: { data: { meta: { total: 0 } }, isLoading: false },
  merged: { isLoading: false, meta: { total: 0 } },
  repos: { data: [], isLoading: false },
  requests: { data: { meta: { total: 0 } }, isLoading: false },
};
const calls = {
  answered: vi.fn(),
  merged: vi.fn(),
  repos: vi.fn(),
  requests: vi.fn(),
};
vi.mock('@/hooks/useAnsweredGate', () => ({
  useAnsweredGate: (...args: unknown[]) => {
    calls.answered(...args);
    return state.answered;
  },
}));
vi.mock('@/hooks/useRepositories', () => ({
  useRepositories: (...args: unknown[]) => {
    calls.repos(...args);
    return state.repos;
  },
}));
vi.mock('@/hooks/useRequests', () => ({
  useRequests: (...args: unknown[]) => {
    calls.requests(...args);
    return state.requests;
  },
}));
vi.mock('@/hooks/useWorkViews', () => ({
  usePullRequests: (...args: unknown[]) => {
    calls.merged(...args);
    return state.merged;
  },
}));

const GIT = { id: 'r1', type: 'git_repo' };

function reset() {
  state.repos = { data: [], isLoading: false };
  state.requests = { data: { meta: { total: 0 } }, isLoading: false };
  state.merged = { isLoading: false, meta: { total: 0 } };
  state.answered = { data: { meta: { total: 0 } }, isLoading: false };
  for (const fn of Object.values(calls)) {
    fn.mockClear();
  }
}

beforeEach(() => {
  reset();
  who = 'member';
  ledLoading = false;
  administered = [];
  governs = false;
  governanceLoading = false;
  installMemoryStorage();
  useAuthStore.setState({ user: { role: 'USER', sub: 'u1' } });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useAuthStore.setState({ user: null });
});

const hrefs = () => screen.getAllByRole('link').map((a) => a.getAttribute('href'));

describe('FirstRunChecklist', () => {
  it('shows four tracked steps with their links', () => {
    render(<FirstRunChecklist />);
    expect(screen.getByText('0 of 4 done')).toBeTruthy();
    expect(hrefs()).toEqual(['/connections', '/start', '/approvals', '/pull-requests']);
    expect(screen.getByText(/put the repository in auto mode/)).toBeTruthy();
    expect(screen.queryByText(/nothing merges it for you/)).toBeNull();
    expect(screen.getByText(/A workflow with no gates never needs this step/)).toBeTruthy();
    expect(screen.queryByText(/not tracked/)).toBeNull();
  });

  it('asks for personal progress across every team', () => {
    render(<FirstRunChecklist />);
    expect(calls.repos).toHaveBeenCalledWith({ limit: 500 });
    // No team option: the checklist is the caller's progress across every team.
    expect(calls.requests).toHaveBeenLastCalledWith(
      { limit: 1, scope: 'MINE', state: 'all' },
      { enabled: true, poll: false }
    );
    expect(calls.answered).toHaveBeenCalled();
    expect(calls.merged).toHaveBeenLastCalledWith(
      {
        draft: 'any',
        limit: 1,
        offset: 0,
        scope: 'MINE',
        state: 'MERGED',
      },
      { enabled: true }
    );
  });

  it('words the repository step for someone who may not be able to connect one', () => {
    render(<FirstRunChecklist />);
    expect(
      screen.getByText(/If you lead a team, connect one; otherwise ask a lead or an admin/)
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open connections/ })).toBeTruthy();
    cleanup();
    who = 'lead';
    render(<FirstRunChecklist />);
    expect(screen.getByRole('link', { name: /Connect a repository/ })).toBeTruthy();
  });

  it('words the repository step for an organization admin who is a plain team member', () => {
    administered = ['org-1'];
    render(<FirstRunChecklist />);
    expect(screen.getByRole('link', { name: /Connect a repository/ })).toBeTruthy();
  });

  it('is hidden for an organization admin with no team, whose Home shows the governance card', () => {
    administered = ['org-1'];
    governs = true;
    const { container } = render(<FirstRunChecklist />);
    expect(container.textContent).toBe('');
  });

  it('shows nothing while the governance answer is still loading, so it cannot flash', () => {
    governanceLoading = true;
    const { container } = render(<FirstRunChecklist />);
    expect(container.textContent).toBe('');
  });

  it('shows nothing until the led teams are known, so the wording does not flip', () => {
    ledLoading = true;
    const { container } = render(<FirstRunChecklist />);
    expect(container.textContent).toBe('');
  });

  it('counts only git repositories, not other connection types', () => {
    state.repos = { data: [{ id: 'c1', type: 'issue_tracker' }], isLoading: false };
    render(<FirstRunChecklist />);
    expect(screen.getByText('0 of 4 done')).toBeTruthy();
    cleanup();
    state.repos = { data: [{ id: 'c1', type: 'issue_tracker' }, GIT], isLoading: false };
    render(<FirstRunChecklist />);
    expect(screen.getByText('1 of 4 done')).toBeTruthy();
  });

  it('does not tick the repository step for the seeded placeholder repository', () => {
    const placeholder = {
      id: 'seed',
      organizationName: 'your-org',
      repoName: 'your-repo',
      type: 'git_repo',
    };
    state.repos = { data: [placeholder], isLoading: false };
    render(<FirstRunChecklist />);
    expect(screen.getByText('0 of 4 done')).toBeTruthy();
    expect(hrefs()[0]).toBe('/connections');
    cleanup();
    state.repos = {
      data: [placeholder, { ...GIT, organizationName: 'acme', repoName: 'api' }],
      isLoading: false,
    };
    render(<FirstRunChecklist />);
    expect(screen.getByText('1 of 4 done')).toBeTruthy();
  });

  it('derives each tick from data, not from clicks', () => {
    state.repos = { data: [GIT], isLoading: false };
    state.requests = { data: { meta: { total: 1 } }, isLoading: false };
    render(<FirstRunChecklist />);
    expect(screen.getByText('2 of 4 done')).toBeTruthy();
    expect(hrefs()).toEqual(['/approvals', '/pull-requests']);
  });

  it('ticks the gate step only when the viewer has answered a gate', () => {
    render(<FirstRunChecklist />);
    expect(screen.getByText(/Answer a gate when a run reaches one/).textContent).toContain(
      '(to do)'
    );
    cleanup();
    state.answered = { data: { meta: { total: 1 } }, isLoading: false };
    render(<FirstRunChecklist />);
    expect(screen.getByText('1 of 4 done')).toBeTruthy();
    expect(screen.getByText(/Answer a gate when a run reaches one/).textContent).toContain(
      '(done)'
    );
    expect(hrefs()).not.toContain('/approvals');
  });

  it('stays while the gate step is open, and hides once all four steps are done', () => {
    state.repos = { data: [GIT], isLoading: false };
    state.requests = { data: { meta: { total: 1 } }, isLoading: false };
    state.merged = { isLoading: false, meta: { total: 1 } };
    render(<FirstRunChecklist />);
    expect(screen.getByText('3 of 4 done')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open approvals/ })).toBeTruthy();
    cleanup();
    state.answered = { data: { meta: { total: 2 } }, isLoading: false };
    render(<FirstRunChecklist />);
    expect(screen.queryByTestId('first-run-checklist')).toBeNull();
  });

  it('does not treat an unreadable result as done', () => {
    state.requests = { data: undefined, isLoading: false };
    state.merged = { isLoading: false, meta: undefined };
    state.answered = { data: undefined, isLoading: false };
    render(<FirstRunChecklist />);
    expect(screen.getByText('0 of 4 done')).toBeTruthy();
  });

  it.each(['repos', 'requests', 'merged', 'answered'] as const)(
    'shows nothing, not a false prompt, when the %s query errors',
    (which) => {
      state[which] = { isError: true, isLoading: false };
      render(<FirstRunChecklist />);
      expect(screen.queryByTestId('first-run-checklist')).toBeNull();
      expect(screen.queryByText(/No repository is visible/)).toBeNull();
    }
  );

  it('renders nothing while data is loading', () => {
    state.repos = { isLoading: true };
    render(<FirstRunChecklist />);
    expect(screen.queryByTestId('first-run-checklist')).toBeNull();
  });

  it('renders nothing for an admin', () => {
    who = 'admin';
    render(<FirstRunChecklist />);
    expect(screen.queryByTestId('first-run-checklist')).toBeNull();
  });

  it('dismisses, persists per viewer, and stays hidden on remount', () => {
    const { unmount } = render(<FirstRunChecklist />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the first-run checklist' }));
    expect(screen.queryByTestId('first-run-checklist')).toBeNull();
    expect(localStorage.getItem('auto-swe.dismissed.u1.first-run-checklist')).toBe('1');
    unmount();
    render(<FirstRunChecklist />);
    expect(screen.queryByTestId('first-run-checklist')).toBeNull();
    cleanup();
    useAuthStore.setState({ user: { role: 'USER', sub: 'u2' } });
    render(<FirstRunChecklist />);
    expect(screen.getByTestId('first-run-checklist')).toBeTruthy();
  });

  it('does not request anything for the steps once the checklist is dismissed', () => {
    localStorage.setItem('auto-swe.dismissed.u1.first-run-checklist', '1');
    render(<FirstRunChecklist />);
    expect(calls.requests).toHaveBeenLastCalledWith(expect.anything(), {
      enabled: false,
      poll: false,
    });
    expect(calls.merged).toHaveBeenLastCalledWith(expect.anything(), { enabled: false });
  });

  it('moves focus to the main region when dismissed', () => {
    render(
      <main id="main-content" tabIndex={-1}>
        <FirstRunChecklist />
      </main>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the first-run checklist' }));
    expect(document.activeElement?.id).toBe('main-content');
  });

  it('works and dismisses for the page view when storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    render(<FirstRunChecklist />);
    expect(screen.getByTestId('first-run-checklist')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the first-run checklist' }));
    expect(screen.queryByTestId('first-run-checklist')).toBeNull();
  });
});
