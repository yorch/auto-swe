import Link from 'next/link';
import { Alert } from '@/components/ui/Alert';
import type { PreflightIssue, PreflightResult } from '@/lib/launchPreflight';

function IssueList({ issues }: { issues: PreflightIssue[] }) {
  return (
    <ul className="space-y-2">
      {issues.map((issue) => (
        <li key={`${issue.code}:${issue.message}`}>
          <p>{issue.message}</p>
          {issue.action && (
            <p className="mt-0.5 text-paper-400">
              {issue.action}
              {issue.href && (
                <>
                  {' '}
                  <Link className="underline" href={issue.href}>
                    Open settings
                  </Link>
                </>
              )}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * What the launch preflight found: reasons the run cannot succeed (it will be refused), and
 * conditions that might still make it fail (it will start). Renders nothing when there are none.
 */
export function LaunchPreflightNotice({ result }: { result: PreflightResult | null | undefined }) {
  if (!result || (result.blocking.length === 0 && result.warnings.length === 0)) {
    return null;
  }
  return (
    <div className="space-y-3">
      {result.blocking.length > 0 && (
        <Alert title="This run can't start" variant="error">
          <IssueList issues={result.blocking} />
        </Alert>
      )}
      {result.warnings.length > 0 && (
        <Alert title="This run may fail" variant="warning">
          <IssueList issues={result.warnings} />
        </Alert>
      )}
    </div>
  );
}
