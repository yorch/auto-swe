'use client';

import { isSeedPlaceholderRepository } from '@auto-swe/shared/lib/seedPlaceholder';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { OnboardingCard } from '@/components/setup/OnboardingCard';
import { useOrgGovernance } from '@/components/setup/OrgGovernanceCard';
import { Button } from '@/components/ui/Button';
import { HelpTip } from '@/components/ui/HelpTip';
import { Icon } from '@/components/ui/Icon';
import { useAnsweredGate } from '@/hooks/useAnsweredGate';
import { useOrgIdsCan, usePlatformAdmin, useTeamIdsCan } from '@/hooks/useCan';
import { useRepositories } from '@/hooks/useRepositories';
import { useRequests } from '@/hooks/useRequests';
import { usePullRequests } from '@/hooks/useWorkViews';
import { orgCanConfer } from '@/lib/capabilities';
import { focusMainContent, useDismissed } from '@/lib/dismissed';
import { cn, FOCUS_RING } from '@/lib/utils';

export const FIRST_RUN_DISMISS_KEY = 'first-run-checklist';

interface Step {
  id: string;
  title: string;
  /** What the step is and where to do it; shown while the step is open. */
  body: ReactNode;
  done: boolean;
  href: string;
  action: string;
}

/**
 * Home checklist for someone who is not an admin: the path from "I can sign in" to "I merged my
 * first agent-written change". Every tick comes from data the person can already read, never from
 * a click. Admins do not see it: they have the setup card and the governance guide, and
 * their first run depends on that setup being finished.
 */
export function FirstRunChecklist() {
  const isAdmin = usePlatformAdmin();
  const governance = useOrgGovernance();
  // An organization admin with no team has nothing here to do yet: Home shows a governance card.
  // While the permissions load the two cannot be told apart, so the checklist waits.
  if (isAdmin || governance === null || governance.orgs.length > 0) {
    return null;
  }
  return <FirstRunChecklistBody />;
}

function FirstRunChecklistBody() {
  // Whoever may create a repository on a team of theirs, or on any team of an organization they
  // administer (the catalog gives the organization that reach), is told to connect one.
  const ledTeamIds = useTeamIdsCan('team.repos.create');
  const administeredOrgs = useOrgIdsCan('org.settings.manage');
  const isLead =
    (ledTeamIds?.size ?? 0) > 0 ||
    (orgCanConfer('team.repos.create') && (administeredOrgs?.size ?? 0) > 0);
  const { ready, dismissed, dismiss } = useDismissed(FIRST_RUN_DISMISS_KEY);
  // Personal progress across every team, so neither list is narrowed to one.
  // Connections of every type come back, so the repository step looks for a git repository.
  const repos = useRepositories({ limit: 500 });
  // A dismissed checklist renders nothing, so it must not spend requests: Home already loads
  // two lists of the viewer's work, and these two were the extra calls on every visit.
  const active = ready && !dismissed;
  const requests = useRequests(
    { limit: 1, scope: 'MINE', state: 'all' },
    { enabled: active, poll: false }
  );
  const merged = usePullRequests(
    {
      draft: 'any',
      limit: 1,
      offset: 0,
      scope: 'MINE',
      state: 'MERGED',
    },
    { enabled: active }
  );
  const answered = useAnsweredGate();

  const queries = [repos, requests, answered, merged];
  // The teams word the repository step, so wait for them: the wording must not flip.
  const settled =
    queries.every((q) => !q.isLoading) && ledTeamIds !== null && administeredOrgs !== null;
  // A query that failed cannot say a step is open, so show nothing rather than a false prompt.
  if (!ready || dismissed || !settled || queries.some((q) => q.isError)) {
    return null;
  }

  // The seeded placeholder (`your-org/your-repo`) is not a repository anyone can work on.
  const hasRepo = (repos.data ?? []).some(
    (r) => r.type === 'git_repo' && !isSeedPlaceholderRepository(r)
  );
  const steps: Step[] = [
    {
      action: hasRepo ? 'View repositories' : isLead ? 'Connect a repository' : 'Open connections',
      body: 'No repository is visible to you yet. If you lead a team, connect one; otherwise ask a lead or an admin to connect one or share one with your team.',
      done: hasRepo,
      href: '/connections',
      id: 'repository',
      title: 'See a repository you can work on',
    },
    {
      action: 'Start work',
      body: 'Describe the work and pick a repository. You review it before it launches.',
      done: (requests.data?.meta.total ?? 0) > 0,
      href: '/start',
      id: 'task',
      title: 'Start your first task',
    },
    {
      action: 'Open approvals',
      body: 'Optional. When a run reaches a gate, it waits for a person: answer it in Approvals. A workflow with no gates never needs this step, so the card stays until you dismiss it.',
      done: (answered.data?.meta.total ?? 0) > 0,
      href: '/approvals',
      id: 'gate',
      title: 'Answer a gate when a run reaches one',
    },
    {
      action: 'Open pull requests',
      body: (
        <>
          The run opens a pull request on the repository. Review it and merge it yourself. If an
          admin has put the repository in auto mode, GitHub may merge a low-risk pull request that
          qualifies once its branch rules pass.
          <HelpTip label="When this step ticks">
            This step ticks when the platform records the merge, which needs the GitHub webhook to
            be set up.
          </HelpTip>
        </>
      ),
      done: (merged.meta?.total ?? 0) > 0,
      href: '/pull-requests',
      id: 'merge',
      title: 'A pull request from your request is merged',
    },
  ];
  // Hide only when every step is verified done; an unreadable query never counts as done.
  if (steps.every((step) => step.done)) {
    return null;
  }
  const nextId = steps.find((step) => !step.done)?.id;
  const doneCount = steps.filter((step) => step.done).length;

  return (
    <OnboardingCard
      actions={
        <Button
          aria-label="Dismiss the first-run checklist"
          onClick={() => {
            dismiss();
            focusMainContent();
          }}
          size="sm"
          variant="ghost"
        >
          Dismiss
        </Button>
      }
      status={
        <span className="tabular text-sm text-paper-300">
          {doneCount} of {steps.length} done
        </span>
      }
      subtitle="Steps tick themselves off from what the platform records for you."
      testId="first-run-checklist"
      title="Your first run"
    >
      <ol className="mt-5 divide-y divide-ink-600 overflow-hidden rounded-lg border border-ink-500/60">
        {steps.map((step, index) => (
          <li
            className={cn(
              'flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3',
              !step.done && 'bg-ink-800/40'
            )}
            key={step.id}
          >
            <span
              aria-hidden="true"
              className={cn(
                'flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs tabular',
                step.done
                  ? 'border-success-400/40 bg-success-400/15 text-success-400'
                  : 'border-ink-400 text-paper-400'
              )}
            >
              {step.done ? <Icon name="check" size={13} strokeWidth={2.4} /> : index + 1}
            </span>
            <div className="min-w-0 flex-1">
              <div
                className={cn(
                  'text-sm font-medium',
                  step.done ? 'text-paper-400' : 'text-paper-100'
                )}
              >
                {step.title}
                <span className="sr-only">{step.done ? ' (done)' : ' (to do)'}</span>
              </div>
              {!step.done && <div className="mt-0.5 text-xs text-paper-400">{step.body}</div>}
            </div>
            {!step.done && (
              <Link
                className={cn(
                  'inline-flex shrink-0 items-center gap-1 rounded-sm text-sm hover:underline',
                  step.id === nextId ? 'font-medium text-accent-400' : 'text-paper-300',
                  FOCUS_RING
                )}
                href={step.href}
              >
                {step.action}
                <Icon name="arrowRight" size={13} />
              </Link>
            )}
          </li>
        ))}
      </ol>
    </OnboardingCard>
  );
}
