import { cn } from '@/lib/utils';

/**
 * The one short explanation of how standing works, shown wherever a person is told which role
 * they hold: three independent levels, and authority at a higher one does not bring a role at a
 * lower one.
 *
 * A block `<span>`, not a `<p>`: the team header passes it inside `PageHeader`'s subtitle, which
 * is itself a paragraph, and a nested `<p>` is invalid HTML that breaks hydration.
 */
export function RoleModelHint({ className }: { className?: string }) {
  return (
    <span className={cn('block text-xs text-paper-400', className)} data-testid="role-model-hint">
      Access has three levels. Your platform role covers the whole deployment, your organization
      role covers that organization&apos;s teams, budgets and repositories, and your team role
      covers the work inside one team. A role at one level does not give you a role at another: an
      organization admin is not a member of its teams until added.
    </span>
  );
}
