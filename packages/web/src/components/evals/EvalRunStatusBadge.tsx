import { Badge, type BadgeTone } from '@/components/ui/Badge';

const TONE: Record<string, BadgeTone> = {
  FAILED: 'danger',
  INCONCLUSIVE: 'warning',
  REGRESSION: 'danger',
  RUNNING: 'warning',
  SUCCESS: 'success',
};

const LABEL: Record<string, string> = {
  FAILED: 'Did not finish',
  INCONCLUSIVE: 'Inconclusive',
  REGRESSION: 'Regression',
  RUNNING: 'Running',
  SUCCESS: 'Passed',
};

/** What each status means, for the tooltip. */
const MEANING: Record<string, string> = {
  FAILED: 'The run stopped before it reached a verdict, so nothing was compared.',
  INCONCLUSIVE:
    'No case had passed its stability check yet, so nothing was scored. Run again once the check finishes.',
  REGRESSION: 'The candidate scored significantly worse than the baseline.',
  RUNNING: 'The benchmark is still running; there is no verdict yet.',
  SUCCESS: 'The candidate did not score significantly worse than the baseline.',
};

/**
 * An offline harness run's status: RUNNING | SUCCESS | FAILED | REGRESSION | INCONCLUSIVE, shown in
 * plain words with the meaning on hover. A `partial` verdict covers only the cases the
 * runless budget, the organization cap (`reason: 'org_budget'`) or the dataset team's cap
 * (`reason: 'team_budget'`) let run, so it is
 * labelled as such and drawn amber rather than as a plain pass.
 */
export function EvalRunStatusBadge({ status, partial }: { status: string; partial?: boolean }) {
  const isPartial = partial === true && (status === 'SUCCESS' || status === 'REGRESSION');
  const label = LABEL[status] ?? status;
  const meaning = MEANING[status] ?? 'An unrecognised status.';
  return (
    <span
      title={
        isPartial ? `${meaning} Only some of the cases ran: a budget stopped the rest.` : meaning
      }
    >
      <Badge
        dot={status === 'RUNNING' ? 'pulse' : true}
        tone={isPartial ? 'warning' : (TONE[status] ?? 'info')}
        variant="outline"
      >
        {isPartial ? `${label} (partial)` : label}
      </Badge>
    </span>
  );
}
