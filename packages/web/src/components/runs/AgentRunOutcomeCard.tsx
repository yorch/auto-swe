'use client';

import type { AdversaryFinding, AgentRunAdversaryOutcome } from '@auto-swe/shared/lib/agentRun';
import {
  AGENT_RUN_MAX_OUTPUT_DIFF_CHARS,
  versionFallbackText,
} from '@auto-swe/shared/lib/agentRun';
import type { ReactNode } from 'react';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { ExpandablePre } from '@/components/ui/ExpandablePre';
import { Icon } from '@/components/ui/Icon';
import {
  type AgentRunFailureView,
  type AgentRunOutcome,
  parseAgentRunOutcome,
} from '@/lib/agentRun';
import { cn, FOCUS_RING, plural } from '@/lib/utils';
import { ArtifactAwareText } from './ArtifactAwareText';
import { ReviewPageLink } from './ReviewPageLink';

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

const GATE_LABEL: Record<NonNullable<AgentRunOutcome['gate']>, string> = {
  no_changes: 'No changes, nothing published',
  not_applicable: 'Not published',
  passed: 'Passed the security gate',
};

const STOP_LABEL: Record<NonNullable<AgentRunOutcome['stoppedReason']>, string> = {
  max_steps: 'Stopped at its step limit',
  wall_clock: 'Stopped at its time limit',
};

const OPERATION_MARK: Record<string, string> = { CREATE: '+', DELETE: '−', MODIFY: '~' };
const OPERATION_LABEL: Record<string, string> = {
  CREATE: 'Added',
  DELETE: 'Deleted',
  MODIFY: 'Modified',
};
/** The word a screen reader gets for each operation mark. */
const OPERATION_WORD: Record<string, string> = {
  CREATE: 'added',
  DELETE: 'removed',
  MODIFY: 'modified',
};

/** The badge a verdict gets: its tone and wording, which names the reviews it took. */
export function adversaryBadge(a: AgentRunAdversaryOutcome): { label: string; tone: BadgeTone } {
  const reason = a.reason ? ` (${a.reason.replaceAll('_', ' ')})` : '';
  switch (a.status) {
    case 'approved':
      return { label: `Approved in review ${a.roundsRun}`, tone: 'success' };
    case 'not_approved':
      return {
        label: `Not approved after ${a.roundsRun} ${a.roundsRun === 1 ? 'review' : 'reviews'}`,
        tone: 'warning',
      };
    case 'incomplete':
      return { label: `Adversary incomplete${reason}`, tone: 'neutral' };
    default:
      return { label: `Adversary skipped${reason}`, tone: 'neutral' };
  }
}

const SEVERITY_TONE: Record<AdversaryFinding['severity'], BadgeTone> = {
  CRITICAL: 'danger',
  HIGH: 'danger',
  LOW: 'neutral',
  MEDIUM: 'warning',
};

/** What grounded one review round (tests, tools, the verifier, what was skipped), or null. */
export function roundGroundingText(
  r: NonNullable<AgentRunAdversaryOutcome['rounds']>[number]
): string | null {
  const parts: string[] = [];
  if (r.tests) {
    const t = r.tests;
    parts.push(
      t.status === 'passed' || t.status === 'failed'
        ? `tests ${t.status}${t.command ? ` (${t.command}${t.durationMs !== undefined ? `, ${Math.round(t.durationMs / 1000)} s` : ''})` : ''}`
        : t.status === 'no_command'
          ? 'no test command configured'
          : `tests not run (${t.reason === 'time' ? 'not enough time left' : (t.reason ?? 'unavailable')})`
    );
    if (t.deps) {
      parts.push(
        t.deps.status === 'installed'
          ? 'changed dependencies installed offline'
          : t.deps.status === 'deps_missing'
            ? 'dependencies missing (deps_missing): a failing run counts as MEDIUM'
            : t.deps.status === 'install_failed'
              ? `offline install failed (${t.deps.reason ?? 'install_failed'})`
              : `changed dependencies not installed (${t.deps.reason ?? 'no offline install'})`
      );
    }
    if (t.setup === 'per_round' && t.setupNote) {
      parts.push(`set up afresh (${t.setupNote})`);
    }
  }
  if (r.toolSteps !== undefined) {
    parts.push(plural(r.toolSteps, 'tool step'));
  }
  if (r.verify) {
    parts.push(
      'skipped' in r.verify
        ? `verifier not run (${r.verify.skipped === 'time' ? 'not enough time left' : r.verify.skipped})`
        : `verifier confirmed ${r.verify.confirmed}, downgraded ${r.verify.downgraded}`
    );
  }
  for (const s of r.skipped ?? []) {
    parts.push(`skipped ${s}`);
  }
  return parts.length ? `Review ${r.round}: ${parts.join('; ')}.` : null;
}

/** The adversary's models, verdict, rounds and the last verdict's findings. Text, never HTML. */
function AdversarySection({ adversary }: { adversary: AgentRunAdversaryOutcome }) {
  const badge = adversaryBadge(adversary);
  return (
    <section aria-label="Adversary review" className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-xs font-medium text-paper-400">Adversary review</h4>
        <Badge tone={badge.tone}>{badge.label}</Badge>
      </div>
      <dl className="text-sm">
        {adversary.workerModelSpec && (
          <OutcomeRow label="Worker model">
            <span className="break-all font-mono text-xs text-paper-200">
              {adversary.workerModelSpec}
            </span>
          </OutcomeRow>
        )}
        {adversary.modelSpec && (
          <OutcomeRow label="Adversary model">
            <span className="break-all font-mono text-xs text-paper-200">
              {adversary.modelSpec}
            </span>
          </OutcomeRow>
        )}
        {adversary.verifier && (
          <OutcomeRow label="Verifier">
            <span className="break-all font-mono text-xs text-paper-200">
              {adversary.verifier.agentKey}
              {adversary.verifier.version !== undefined ? ` v${adversary.verifier.version}` : ''} on{' '}
              {adversary.verifier.modelSpec}
              {adversary.verifier.ran === false ? ' (no call made: nothing to verify)' : ''}
            </span>
          </OutcomeRow>
        )}
        <OutcomeRow label="Reviews run">
          <span className="tabular text-paper-200">
            {adversary.roundsRun} of {adversary.roundsAllowed} allowed
            {adversary.chunks
              ? ` (the last one in ${adversary.chunks} parts + a cross-part pass)`
              : ''}
          </span>
        </OutcomeRow>
        {adversary.modelFallbacks?.map((f) => (
          <OutcomeRow key={f.side} label="Model fallback">
            <span className="break-all text-xs text-paper-200">
              The {f.side} model <span className="font-mono">{f.requested}</span> is no longer
              allowed; the agent’s default ran instead.
            </span>
          </OutcomeRow>
        ))}
        {adversary.versionFallbacks?.map((f) => (
          <OutcomeRow
            key={`${f.side}:${f.key}:${f.reason ?? ''}:${f.inheritedBy ?? ''}`}
            label="Version fallback"
          >
            <span className="text-xs text-paper-200">{versionFallbackText(f)}</span>
          </OutcomeRow>
        ))}
      </dl>
      {adversary.sameFamily && (
        <p className="text-xs text-warning-400">
          The adversary and the worker are of the same model family, so this review is less
          independent than one from a different family.
        </p>
      )}
      {adversary.verifier?.sameFamily && (
        <p className="text-xs text-warning-400">
          The verifier and the worker are of the same model family, so the verification is less
          independent than one from a different family.
        </p>
      )}
      {adversary.deliveredRound !== undefined && (
        <p className="text-xs text-warning-400">
          Delivered the tree of review {adversary.deliveredRound} of{' '}
          {adversary.rounds?.at(-1)?.round ?? adversary.roundsRun}: a later round reviewed worse
          (more CRITICAL, HIGH or MEDIUM findings, or failing tests), so the findings below are
          round {adversary.deliveredRound}’s.
        </p>
      )}
      {adversary.deliveryFallback && (
        <p className="text-xs text-warning-400">
          {adversary.deliveryFallback === 'restore_failed'
            ? 'An earlier round reviewed better, but its tree could not be restored, so the last round’s tree was delivered.'
            : 'An earlier round reviewed better, but the last round’s tree could not be read to fall back on, so it was delivered as it was.'}
        </p>
      )}
      {(adversary.rounds ?? []).flatMap((r) => {
        const text = roundGroundingText(r);
        return text
          ? [
              <p className="text-xs text-paper-400" key={`round-${r.round}`}>
                {text}
              </p>,
            ]
          : [];
      })}
      {(adversary.rulings ?? [])
        .filter((r) => r.ruling === 'withdrawn')
        .map((r) => (
          <p className="break-words text-xs text-paper-400" key={`withdrawn-${r.id}`}>
            Finding <span className="font-mono">{r.id}</span> was withdrawn by the adversary
            {r.reason ? `: ${r.reason}` : '.'}
          </p>
        ))}
      {adversary.chunks && (
        <p className="text-xs text-warning-400">
          Reviewed in {adversary.chunks} parts (+ a cross-part pass): the diff was too large for one
          review, so no single review call saw the whole change.
        </p>
      )}
      {adversary.summary && (
        <p className="whitespace-pre-wrap break-words text-sm text-paper-300">
          {adversary.summary}
        </p>
      )}
      {adversary.findings.length > 0 && (
        <div className="overflow-x-auto rounded-md border border-ink-500/50">
          <table className="w-full text-left text-xs">
            <caption className="sr-only">Findings from the last review</caption>
            <thead className="bg-ink-950/40 text-paper-400">
              <tr>
                <th className="px-2.5 py-1.5 font-medium" scope="col">
                  Severity
                </th>
                <th className="px-2.5 py-1.5 font-medium" scope="col">
                  Path
                </th>
                <th className="px-2.5 py-1.5 font-medium" scope="col">
                  Finding
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-600/50">
              {adversary.findings.map((f, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: findings have no id and are never reordered
                <tr className="align-top" key={`${i}:${f.title}`}>
                  <td className="px-2.5 py-1.5">
                    <Badge tone={SEVERITY_TONE[f.severity]}>{f.severity}</Badge>
                  </td>
                  <td className="break-all px-2.5 py-1.5 font-mono text-paper-300">
                    {f.path ? `${f.path}${f.line ? `:${f.line}` : ''}` : '—'}
                  </td>
                  <td className="px-2.5 py-1.5 text-paper-200">
                    <div className="font-medium">
                      {f.id && <span className="mr-1.5 font-mono text-paper-500">{f.id}</span>}
                      {f.title}
                    </div>
                    {f.verified === false && (
                      <div className="text-paper-500">
                        Not confirmed by the verifier; downgraded.
                      </div>
                    )}
                    {f.isNew === false && (
                      <div className="text-paper-500">Not fixed since an earlier review.</div>
                    )}
                    {f.detail && (
                      <details className="mt-1">
                        <summary
                          className={cn(
                            'cursor-pointer rounded-sm text-paper-400 hover:text-paper-200',
                            FOCUS_RING
                          )}
                        >
                          Detail
                        </summary>
                        <p className="mt-1 whitespace-pre-wrap break-words text-paper-300">
                          {f.detail}
                        </p>
                      </details>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {adversary.truncatedFindings ? (
            <p className="border-t border-ink-600/50 px-2.5 py-1.5 text-xs text-paper-500">
              {adversary.truncatedBlockingFindings
                ? `${plural(adversary.truncatedFindings, 'finding')} left out of this list, ${adversary.truncatedBlockingFindings} of them CRITICAL or HIGH.`
                : `${plural(adversary.truncatedFindings, 'less severe finding')} left out of this list.`}
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}

/** A key/value line of the published block. */
function OutcomeRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-ink-600/60 py-1.5 last:border-0">
      <dt className="shrink-0 text-xs text-paper-500">{label}</dt>
      <dd className="min-w-0 text-right">{children}</dd>
    </div>
  );
}

/**
 * The result of an agent run: what the agent said, what it changed, and where it
 * was published. Everything here is text the agent influenced, rendered as text
 * (never HTML); the only link is a pull request URL, and only when it is https.
 */
export function AgentRunOutcomeCard({
  pullRequestId,
  result,
  runId,
}: {
  /** The review page of the pull request the run opened, when the caller may open it. */
  pullRequestId?: string | null | undefined;
  result: unknown;
  runId: string;
}) {
  const o = parseAgentRunOutcome(result);
  if (!o) {
    return null;
  }
  const published = o.deliver !== 'none' && o.gate === 'passed';
  return (
    <Card className="space-y-3 p-4" variant="inset">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-paper-100">
          <Icon className="text-success-400" name="agents" size={15} />
          Agent run outcome
        </h3>
        <div className="flex flex-wrap gap-1.5">
          {o.gate && (
            <Badge tone={o.gate === 'passed' ? 'success' : 'neutral'}>
              {o.gate === 'passed' && o.gateParts
                ? `Passed the security gate in ${o.gateParts} parts (+ a cross-part pass)`
                : GATE_LABEL[o.gate]}
            </Badge>
          )}
          <Badge tone={o.diffVerified ? 'success' : 'warning'}>
            {o.diffVerified ? 'Diff verified' : 'Diff unverified'}
          </Badge>
          {o.stoppedReason && <Badge tone="warning">{STOP_LABEL[o.stoppedReason]}</Badge>}
          {o.diffUnreadable && <Badge tone="warning">Diff could not be read</Badge>}
          {o.mcp === 'dropped_unreachable' && (
            <Badge tone="warning">MCP not bound: launcher cannot reach the connection</Badge>
          )}
          {o.mcpEgressRestricted && (
            <Badge tone="neutral">Egress restricted because MCP was bound</Badge>
          )}
        </div>
      </div>

      {o.text ? (
        <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-paper-300">
          <ArtifactAwareText runId={runId} text={o.text} />
        </p>
      ) : (
        <p className="text-sm text-paper-500">The agent returned no text.</p>
      )}

      {published && (
        <dl className="text-sm">
          {o.branch && (
            <OutcomeRow label="Branch">
              <span className="break-all font-mono text-xs text-paper-200">{o.branch}</span>
            </OutcomeRow>
          )}
          {o.prUrl && isHttpsUrl(o.prUrl) && (
            <OutcomeRow label="Draft PR">
              {pullRequestId ? (
                <span className="mr-3">
                  <ReviewPageLink pullRequestId={pullRequestId} />
                </span>
              ) : null}
              <a
                className={cn(
                  'inline-flex items-center gap-1 rounded-sm font-medium text-paper-100 underline-offset-2 hover:underline focus-visible:underline',
                  FOCUS_RING
                )}
                href={o.prUrl}
                rel="noopener noreferrer"
                target="_blank"
              >
                {o.prNumber ? `#${o.prNumber}` : 'Open'}
                <Icon name="external" size={12} />
              </a>
            </OutcomeRow>
          )}
        </dl>
      )}

      {o.adversary && <AdversarySection adversary={o.adversary} />}

      {o.filesChanged.length > 0 && (
        <div>
          <div className="mb-1.5 text-xs font-medium text-paper-400">
            {o.filesChanged.length} file{o.filesChanged.length === 1 ? '' : 's'} changed
          </div>
          <ul className="divide-y divide-ink-600/50 rounded-md border border-ink-500/50 bg-ink-950/40 font-mono text-xs">
            {o.filesChanged.map((f, i) => (
              // Index in the key: a path is not guaranteed unique (a missing one reads "(unknown)").
              // biome-ignore lint/suspicious/noArrayIndexKey: see above
              <li className="flex items-baseline gap-2 px-2.5 py-1" key={`${i}:${f.path}`}>
                <span
                  aria-hidden="true"
                  className="w-3 shrink-0 text-center text-paper-500"
                  title={OPERATION_LABEL[f.operation] ?? 'Modified'}
                >
                  {OPERATION_MARK[f.operation] ?? '~'}
                </span>
                <span className="sr-only">{OPERATION_WORD[f.operation] ?? 'modified'}</span>
                <span className="min-w-0 break-all text-paper-200">{f.path}</span>
                <span aria-hidden="true" className="tabular ml-auto shrink-0 text-success-400">
                  +{f.linesAdded}
                </span>
                <span className="sr-only">{plural(f.linesAdded, 'line')} added</span>
                <span aria-hidden="true" className="tabular shrink-0 text-danger-400">
                  −{f.linesRemoved}
                </span>
                <span className="sr-only">{plural(f.linesRemoved, 'line')} removed</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {o.diffUnreadable && (
        <p className="text-xs text-warning-400">
          The agent’s diff could not be read from its container, so no change is shown. That does
          not mean the agent changed nothing.
        </p>
      )}

      {o.diff && (
        <details className="group">
          <summary
            className={cn(
              'inline-flex cursor-pointer list-none items-center gap-1 rounded-sm text-sm text-paper-300 transition-colors hover:text-paper-100 underline-offset-2 hover:underline focus-visible:underline [&::-webkit-details-marker]:hidden',
              FOCUS_RING
            )}
          >
            <Icon
              className="transition-transform group-open:rotate-90"
              name="chevronRight"
              size={13}
            />
            Show diff{o.diffTruncated ? ' (truncated)' : ''}
          </summary>
          {!o.diffVerified && (
            <p className="mt-2 text-xs text-warning-400">
              This is the agent’s own view of its container. It is for reading, not for trust.
            </p>
          )}
          <ExpandablePre
            className="mt-2 rounded-md border border-ink-500/50 bg-ink-950/60 p-3 font-mono text-xs leading-relaxed text-paper-300"
            collapsedHeight="20rem"
          >
            <ArtifactAwareText runId={runId} text={o.diff} />
          </ExpandablePre>
          {o.diffTruncated && (
            <p className="mt-1.5 text-xs text-paper-500">
              The diff is cut at {AGENT_RUN_MAX_OUTPUT_DIFF_CHARS.toLocaleString('en-US')}{' '}
              characters.
            </p>
          )}
        </details>
      )}
    </Card>
  );
}

/** Why a failed agent run failed, named by its error type, above the generic failure card. */
export function AgentRunFailureNote({ failure }: { failure: AgentRunFailureView }) {
  return (
    <div
      className="flex items-start gap-3 rounded-lg border border-warning-400/35 bg-warning-400/[0.07] px-3.5 py-3 text-sm"
      role="note"
    >
      <Icon className="mt-0.5 text-warning-400" name="warning" />
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex flex-wrap items-center gap-2">
          <span className="font-semibold text-warning-400">{failure.title}</span>
          {failure.code && <span className="font-mono text-xs text-paper-500">{failure.code}</span>}
        </div>
        <p className="leading-relaxed text-paper-300">{failure.explanation}</p>
      </div>
    </div>
  );
}
