import type { ReactNode } from 'react';
import { AccessLayout } from '@/components/auth/AccessLayout';

/**
 * Any team member reads their teams' eval datasets (`team.evals.read`); the API narrows what the
 * pages show, and a platform administrator sees every dataset.
 */
export default function Layout({ children }: { children: ReactNode }) {
  return <AccessLayout access="team.evals.read">{children}</AccessLayout>;
}
