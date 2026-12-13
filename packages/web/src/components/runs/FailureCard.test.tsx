// @vitest-environment jsdom

import type { WorkflowStepRecord } from '@auto-swe/shared/types/api';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FailureCard } from './FailureCard';

const perms = vi.hoisted(() => ({ platformCapabilities: [] as string[] }));
vi.mock('@/hooks/useEffectivePermissions', () => ({
  useEffectivePermissions: () => ({
    data: { organizations: [], platformCapabilities: perms.platformCapabilities, teams: [] },
  }),
}));

afterEach(cleanup);

const step = (error: string) =>
  ({ attempt: 1, error, id: 's', nodeId: 'clone', status: 'FAILED' }) as WorkflowStepRecord;

describe('FailureCard next step', () => {
  it('links a reader who can fix the configuration to the page that fixes it', () => {
    perms.platformCapabilities = ['platform.integrations.manage'];
    render(<FailureCard step={step('CONFIG_MISSING: GitHub token not configured.')} />);
    const link = screen.getByRole('link', { name: 'Open Integrations' });
    expect(link.getAttribute('href')).toBe('/admin/integrations');
  });

  it('tells anyone else to ask a platform admin, with no link', () => {
    perms.platformCapabilities = [];
    render(<FailureCard step={step('CONFIG_MISSING: GitHub token not configured.')} />);
    expect(screen.getByText(/Ask a platform admin/)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('adds nothing for a failure that is not configuration', () => {
    render(<FailureCard step={step('tests failed')} />);
    expect(screen.queryByText('Next step')).toBeNull();
  });
});
