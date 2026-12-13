'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback } from 'react';
import { EpicList } from '@/components/epics/EpicList';
import { RequestList } from '@/components/requests/RequestList';
import { RequestPanel } from '@/components/requests/RequestPanel';
import { TeamChip } from '@/components/teams/TeamChip';
import { Button, ButtonLink } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { HelpTip } from '@/components/ui/HelpTip';
import { Icon } from '@/components/ui/Icon';
import { SkeletonRows } from '@/components/ui/LoadingState';
import { PageHeader } from '@/components/ui/PageHeader';
import { Pagination } from '@/components/ui/Pagination';
import { QueryBoundary } from '@/components/ui/QueryBoundary';
import { Select } from '@/components/ui/Select';
import { SearchInput, Toolbar } from '@/components/ui/Toolbar';
import { WorkScopeControl } from '@/components/work/WorkScopeControl';
import { useDebouncedUrlSearch } from '@/hooks/useDebouncedUrlSearch';
import { useEpics } from '@/hooks/useEpics';
import { type RequestState, useRequests } from '@/hooks/useRequests';
import { useTeamParam } from '@/hooks/useTeamParam';
import { parseOffset } from '@/hooks/useUrlFilters';
import { teamGatedBoundary } from '@/lib/teamGate';

const PAGE_SIZE = 30;
const STATES: { label: string; value: RequestState }[] = [
  { label: 'All statuses', value: 'all' },
  { label: 'In progress', value: 'active' },
  { label: 'Needs attention', value: 'attention' },
  { label: 'Finished', value: 'finished' },
  { label: 'Failed', value: 'failed' },
];

const TYPES = [
  { label: 'All requests', value: 'all' },
  { label: 'Epics (multi-repo)', value: 'epics' },
];

function RequestsWorkspace() {
  const params = useSearchParams();
  const router = useRouter();
  const scope = params.get('scope') === 'TEAM' ? 'TEAM' : 'MINE';
  const rawState = params.get('state');
  const state = STATES.find((option) => option.value === rawState)?.value ?? 'all';
  const search = (params.get('search') ?? '').slice(0, 200);
  const offset = parseOffset(params.get('offset'));
  const type = params.get('type') === 'epics' ? 'epics' : 'all';
  const showEpics = type === 'epics';
  // Anything that moves the view off its default: the scope and the type count, so the reader
  // can see that a view is narrowed and clear it in one step.
  const filtered = (!showEpics && (!!search || state !== 'all')) || scope === 'TEAM' || showEpics;
  const teamFilter = useTeamParam();
  const query = useRequests(
    { limit: PAGE_SIZE, offset, scope, search, state },
    { enabled: !showEpics && !teamFilter.blocked, teamId: teamFilter.teamId }
  );
  const epicsQuery = useEpics(
    { limit: PAGE_SIZE, offset, scope },
    { enabled: showEpics && !teamFilter.blocked, teamId: teamFilter.teamId }
  );
  const active = showEpics ? epicsQuery : query;
  const requests = query.data?.data ?? [];
  const epics = epicsQuery.data?.data ?? [];
  const total = active.data?.meta.total ?? 0;
  // Cached rows from before this page mounted are shown while the first fetch is in flight. A
  // cached empty list is the stale answer right after a launch, so it reads as loading, not as
  // "No requests yet". Later background polls (after mount) never flash the skeleton.
  const awaitingFirstFetch =
    active.isFetching &&
    !active.isFetchedAfterMount &&
    (showEpics ? epics.length === 0 : requests.length === 0);
  const boundary = teamGatedBoundary(teamFilter, active);
  const requestId = params.get('request');
  const urlFor = useCallback(
    (patch: Record<string, string | null>) => {
      const next = new URLSearchParams(params);
      for (const [key, value] of Object.entries(patch)) {
        if (value) {
          next.set(key, value);
        } else {
          next.delete(key);
        }
      }
      return `/requests${next.size ? `?${next}` : ''}`;
    },
    [params]
  );
  const update = useCallback(
    (patch: Record<string, string | null>) => {
      router.replace(urlFor(patch), { scroll: false });
    },
    [router, urlFor]
  );
  const [searchDraft, setSearchDraft] = useDebouncedUrlSearch(search, (value) =>
    update({ offset: null, search: value })
  );
  const clearFilters = () =>
    update({ offset: null, scope: null, search: null, state: null, type: null });
  return (
    <div className="space-y-6">
      <PageHeader
        actions={
          <ButtonLink href="/start" variant="primary">
            <Icon name="plus" size={14} />
            Start work
          </ButtonLink>
        }
        help={
          <p>
            A request <HelpTip term="request" /> keeps its retries together. “Needs attention” means
            a person is needed (a gate or a merge), or a run failed or timed out.
          </p>
        }
        subtitle="Every request you made, with retries kept together."
        title="Requests"
      />
      <TeamChip onRemove={teamFilter.clear} team={teamFilter.team} />
      <div>
        <Toolbar
          end={
            <WorkScopeControl
              label="Request scope"
              onChange={(value) => update({ offset: null, scope: value })}
              value={scope}
            />
          }
        >
          {!showEpics && (
            <SearchInput
              label="Search requests"
              onChange={(value) => setSearchDraft(value.slice(0, 200))}
              placeholder="Search by task or ticket…"
              value={searchDraft}
            />
          )}
          <Select
            appearance="pill"
            aria-label="Request type"
            onChange={(value) => update({ offset: null, type: value === 'epics' ? 'epics' : null })}
            options={TYPES}
            prefix="Type:"
            value={type}
          />
          {!showEpics && (
            <Select
              appearance="pill"
              aria-label="Status"
              onChange={(value) => update({ offset: null, state: value })}
              options={STATES}
              prefix="Status:"
              value={state}
            />
          )}
          {filtered && (
            <Button
              onClick={() => {
                setSearchDraft('');
                clearFilters();
              }}
              size="sm"
              variant="ghost"
            >
              Clear filters
            </Button>
          )}
        </Toolbar>
        <QueryBoundary
          {...boundary}
          isLoading={boundary.isLoading || awaitingFirstFetch}
          label={showEpics ? 'epics' : 'requests'}
          loading={
            <Card className="px-5 py-3">
              <SkeletonRows label="requests" rows={6} />
            </Card>
          }
        >
          <div className="space-y-4">
            {showEpics ? (
              epics.length ? (
                <EpicList epics={epics} />
              ) : (
                <EmptyState
                  action={
                    <ButtonLink href="/start?mode=epic" size="sm" variant="secondary">
                      Start an epic
                    </ButtonLink>
                  }
                  bordered
                  hint="An epic fans one brief out across several repositories."
                  icon="epics"
                  title="No epics yet"
                />
              )
            ) : requests.length ? (
              <RequestList hrefFor={(id) => urlFor({ request: id })} requests={requests} />
            ) : (
              <EmptyState
                action={
                  filtered ? (
                    <Button
                      onClick={() => {
                        setSearchDraft('');
                        clearFilters();
                      }}
                      size="sm"
                    >
                      Clear filters
                    </Button>
                  ) : (
                    <ButtonLink href="/start" size="sm" variant="primary">
                      Start work
                    </ButtonLink>
                  )
                }
                bordered
                hint={
                  filtered
                    ? 'Try another search or status, or switch between your work and your team’s.'
                    : 'Run a workflow or give an agent a task. Its progress and results collect here.'
                }
                icon={filtered ? 'search' : 'inbox'}
                title={filtered ? 'No requests match these filters' : 'No requests yet'}
              />
            )}
            <Pagination
              hasNext={offset + PAGE_SIZE < total}
              hasPrev={offset > 0}
              onNext={() => update({ offset: String(offset + PAGE_SIZE) })}
              onPrev={() => update({ offset: String(Math.max(0, offset - PAGE_SIZE)) })}
              rangeEnd={Math.min(offset + PAGE_SIZE, total)}
              rangeStart={total ? offset + 1 : 0}
              total={total}
            />
          </div>
        </QueryBoundary>
      </div>
      {requestId && (
        <RequestPanel
          key={requestId}
          onClose={() => update({ request: null })}
          requestId={requestId}
        />
      )}
    </div>
  );
}

export default function RequestsPage() {
  return (
    <Suspense>
      <RequestsWorkspace />
    </Suspense>
  );
}
