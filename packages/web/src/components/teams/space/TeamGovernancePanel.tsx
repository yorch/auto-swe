'use client';

import Link from 'next/link';
import { useState } from 'react';
import { SecurityEventList } from '@/components/security/SecurityEventList';
import { Alert } from '@/components/ui/Alert';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Card, CardHeader, CardTitle } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Pagination } from '@/components/ui/Pagination';
import { QueryBoundary } from '@/components/ui/QueryBoundary';
import { RelativeTime } from '@/components/ui/RelativeTime';
import { Table, Td, THead, Th, TRow } from '@/components/ui/Table';
import { useCan } from '@/hooks/useCan';
import {
  type TeamAutonomyPolicyView,
  useTeamAutonomyDecisions,
  useTeamAutonomyPolicy,
  useTeamSecurityEvents,
} from '@/hooks/useTeamGovernance';
import { eventLabel, riskClassLabel } from '@/lib/autonomyEvents';
import { cn, FOCUS_RING } from '@/lib/utils';

const PAGE = 20;

const SOURCE_LABEL: Record<TeamAutonomyPolicyView['effective']['source'], string> = {
  ambiguous: 'Ambiguous scope: every class asked about requires approval',
  fallback: 'Built-in rules: no policy is configured',
  global: 'Global default',
  team: 'This team’s default',
};

const EVENT_TONE: Record<string, BadgeTone> = {
  approve: 'success',
  approve_partial: 'warning',
  publish: 'info',
  reject: 'danger',
  request_changes: 'warning',
};

const RUN_LINK = cn(
  'rounded-sm font-mono text-xs text-paper-100 underline-offset-2 hover:underline focus-visible:underline',
  FOCUS_RING
);

interface TeamRef {
  id: string;
  orgId: string | null;
}

function EffectivePolicySection({ team }: { team: TeamRef }) {
  const { data, error, isError, isFetching, isLoading, refetch } = useTeamAutonomyPolicy(team.id);
  return (
    <Card data-testid="governance-policy">
      <CardHeader className="mb-2">
        <CardTitle hint="What a run of this team may do on its own, and what waits for a person.">
          Autonomy policy
        </CardTitle>
      </CardHeader>
      <QueryBoundary
        error={error}
        isError={isError}
        isFetching={isFetching}
        isLoading={isLoading}
        label="autonomy policy"
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="space-y-4">
            <p className="flex flex-wrap items-center gap-2 text-sm text-paper-300">
              <span className="font-medium text-paper-100">{data.effective.name}</span>
              <Badge
                tone={data.effective.source === 'ambiguous' ? 'warning' : 'neutral'}
                variant="outline"
              >
                {SOURCE_LABEL[data.effective.source]}
              </Badge>
            </p>
            <Table label="Effective rules">
              <THead>
                <Th>Risk class</Th>
                <Th>Action</Th>
                <Th>Approvers</Th>
              </THead>
              <tbody>
                {data.effective.rules.map((rule) => (
                  <TRow key={rule.riskClass}>
                    <Td className="px-4 py-2.5 text-paper-100">
                      {riskClassLabel(rule.riskClass)}
                      {!rule.named && (
                        <span className="ml-2 text-xs text-paper-500">(not named: default)</span>
                      )}
                    </Td>
                    <Td className="px-4 py-2.5">
                      <Badge
                        dot
                        tone={rule.action === 'auto' ? 'success' : 'warning'}
                        variant="text"
                      >
                        {rule.action === 'auto' ? 'Runs on its own' : 'Requires approval'}
                      </Badge>
                    </Td>
                    <Td className="px-4 py-2.5 tabular text-paper-300">
                      {rule.approverCount ?? '—'}
                    </Td>
                  </TRow>
                ))}
              </tbody>
            </Table>
            {data.templatePolicies.length > 0 && (
              <div>
                <h4 className="mb-1 text-sm font-medium text-paper-200">Template overrides</h4>
                <p className="mb-2 text-xs text-paper-500">
                  A run of one of these templates is held to the template’s policy instead.
                </p>
                <ul className="divide-y divide-ink-600">
                  {data.templatePolicies.map((p) => (
                    <li
                      className="flex flex-wrap items-center justify-between gap-2 py-2"
                      key={p.id}
                    >
                      <span className="text-sm text-paper-100">{p.name}</span>
                      <span className="text-xs text-paper-500">
                        {p.template?.name}
                        {p.template && !p.template.teamOwned && ' (platform-wide template)'}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </QueryBoundary>
    </Card>
  );
}

function DecisionsSection({ team }: { team: TeamRef }) {
  const [offset, setOffset] = useState(0);
  const { data, error, isError, isFetching, isLoading, refetch } = useTeamAutonomyDecisions(
    team.id,
    { limit: PAGE, offset }
  );
  const rows = data?.data ?? [];
  const total = data?.meta.total ?? 0;
  return (
    <Card data-testid="governance-decisions">
      <CardHeader className="mb-2">
        <CardTitle hint="Newest first, on runs attributed to this team.">
          Recent decisions
        </CardTitle>
      </CardHeader>
      <QueryBoundary
        error={error}
        isError={isError}
        isFetching={isFetching}
        isLoading={isLoading}
        label="autonomy decisions"
        onRetry={() => void refetch()}
      >
        {rows.length === 0 ? (
          <EmptyState
            className="py-6"
            hint="Decisions appear when a run reaches a step an autonomy policy governs."
            icon="gavel"
            title="No decisions yet"
          />
        ) : (
          <Table label="Recent decisions" stacked>
            <THead>
              <Th>Decision</Th>
              <Th>Risk class</Th>
              <Th>Policy</Th>
              <Th>Run</Th>
              <Th>When</Th>
            </THead>
            <tbody>
              {rows.map((row) => (
                <TRow key={row.id}>
                  <Td className="px-4 py-2.5" primary>
                    <Badge dot tone={EVENT_TONE[row.event] ?? 'neutral'} variant="outline">
                      {eventLabel(row.event)}
                    </Badge>
                  </Td>
                  <Td className="px-4 py-2.5 text-paper-200" label="Risk class">
                    {row.riskClass ? riskClassLabel(row.riskClass) : '—'}
                  </Td>
                  <Td className="px-4 py-2.5 text-paper-300" label="Policy">
                    {row.policyName ?? '—'}
                  </Td>
                  <Td className="px-4 py-2.5" label="Run">
                    <Link className={RUN_LINK} href={`/runs/${row.runId}`}>
                      {row.runId.slice(0, 8)}
                    </Link>
                  </Td>
                  <Td className="px-4 py-2.5 text-paper-400" label="When">
                    <RelativeTime value={row.createdAt} />
                  </Td>
                </TRow>
              ))}
            </tbody>
          </Table>
        )}
      </QueryBoundary>
      {total > PAGE && (
        <div className="mt-4 border-t border-ink-600 pt-4">
          <Pagination
            hasNext={offset + rows.length < total}
            hasPrev={offset > 0}
            onNext={() => setOffset(offset + PAGE)}
            onPrev={() => setOffset(Math.max(0, offset - PAGE))}
            rangeEnd={Math.min(offset + PAGE, total)}
            rangeStart={offset + 1}
            total={total}
          />
        </div>
      )}
    </Card>
  );
}

function SecurityEventsSection({ team }: { team: TeamRef }) {
  const [offset, setOffset] = useState(0);
  const { data, error, isError, isFetching, isLoading, refetch } = useTeamSecurityEvents(team.id, {
    limit: PAGE,
    offset,
  });
  const rows = data?.data ?? [];
  const total = data?.meta.total ?? 0;
  return (
    <Card data-testid="governance-security-events">
      <CardHeader className="mb-2">
        <CardTitle hint="Scanner blocks and warnings on this team’s runs and on work attributed to it without a run (eval runs, the assistant, workflow authoring), newest first.">
          Security events
        </CardTitle>
      </CardHeader>
      <QueryBoundary
        error={error}
        isError={isError}
        isFetching={isFetching}
        isLoading={isLoading}
        label="security events"
        onRetry={() => void refetch()}
      >
        <SecurityEventList
          emptyHint="An event appears when a scanner blocks or flags something a run of this team, or work attributed to it, did."
          emptyMessage="No security events for this team"
          events={rows}
          showRunLink
        />
      </QueryBoundary>
      {total > PAGE && (
        <div className="mt-4 border-t border-ink-600 pt-4">
          <Pagination
            hasNext={offset + rows.length < total}
            hasPrev={offset > 0}
            onNext={() => setOffset(offset + PAGE)}
            onPrev={() => setOffset(Math.max(0, offset - PAGE))}
            rangeEnd={Math.min(offset + PAGE, total)}
            rangeStart={offset + 1}
            total={total}
          />
        </div>
      )}
    </Card>
  );
}

/**
 * A team's governance, read-only: the autonomy policy its runs are held to, the decisions it
 * recorded, and the security events of its runs and runless work. Each section shows only for
 * someone the server says may read it; editing a policy is a platform admin's, on the admin pages.
 */
export function TeamGovernancePanel({ team }: { team: TeamRef }) {
  const scope = { orgId: team.orgId ?? undefined, teamId: team.id };
  const canReadPolicy = useCan('team.autonomy-policy.read', scope);
  const canReadEvents = useCan('team.security-events.read', scope);
  return (
    <div className="space-y-6">
      <Alert announce={false} title="Read-only" variant="info">
        This is what governs the team’s runs. A platform admin changes autonomy policies and the
        scanner rules; ask one if a rule here does not fit the team’s work.
      </Alert>
      {canReadPolicy && <EffectivePolicySection team={team} />}
      {canReadPolicy && <DecisionsSection team={team} />}
      {canReadEvents && <SecurityEventsSection team={team} />}
    </div>
  );
}
