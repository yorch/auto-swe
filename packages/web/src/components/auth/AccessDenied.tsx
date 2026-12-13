import { CheckPageAccessAgain } from '@/components/auth/CheckAccessAgain';
import { SupportContact } from '@/components/SupportContact';
import { ButtonLink } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { accessRequirement } from '@/lib/accessDenied';
import type { Access } from '@/lib/capabilities';
import { knownPageTitle } from '@/lib/navigation';

/**
 * What a signed-in person sees on a page their access does not open: which page, what it needs in
 * plain words, and whom to ask. Shown in place, so the address stays the one they opened. "Check
 * again" re-renders the route on the server, so a grant made since shows without a full reload.
 */
export function AccessDenied({ access, path }: { access: Access; path: string | null }) {
  const page = (path && knownPageTitle(path.split('?')[0])) || 'this page';
  const requirement = accessRequirement(access);
  return (
    <div className="flex min-h-[50dvh] items-center justify-center px-4 py-12">
      <div className="w-full max-w-lg text-center">
        <p
          aria-hidden="true"
          className="text-7xl font-semibold tracking-[-0.04em] text-paper-600 tabular"
        >
          403
        </p>
        <h1 className="mt-4 text-xl font-semibold tracking-tight text-paper-50">
          You don't have access to {page}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-paper-400">
          {page === 'this page' ? 'This page' : page} needs {requirement.needs}.
          {requirement.note ? ` ${requirement.note}` : ''}
        </p>
        <p className="mt-2 text-sm leading-relaxed text-paper-400">{requirement.ask}</p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
          <ButtonLink href="/" variant="primary">
            <Icon name="dashboard" size={14} />
            Go home
          </ButtonLink>
          <ButtonLink href="/settings" variant="ghost">
            See your access
          </ButtonLink>
          <CheckPageAccessAgain />
        </div>
        <SupportContact className="mt-8" />
      </div>
    </div>
  );
}
