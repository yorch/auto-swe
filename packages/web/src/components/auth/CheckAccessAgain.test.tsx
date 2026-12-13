// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CheckAccessAgain,
  CheckPageAccessAgain,
  MOUNT_RECHECK_COOLDOWN_MS,
} from './CheckAccessAgain';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

afterEach(() => {
  cleanup();
  refresh.mockClear();
});

/** A client holding a permissions answer that says "nothing", as it was before a grant. */
function renderWith(ui: ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(['me', 'permissions', 'u'], { platformCapabilities: [] });
  qc.setQueryData(['teams'], []);
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
  return { invalidate, qc };
}

describe('CheckAccessAgain', () => {
  it('re-reads the cached permissions when a refusal view mounts', async () => {
    const { qc } = renderWith(<CheckAccessAgain />);
    await waitFor(() =>
      expect(qc.getQueryState(['me', 'permissions', 'u'])?.isInvalidated).toBe(true)
    );
    expect(qc.getQueryState(['teams'])?.isInvalidated).toBe(true);
  });

  it('re-reads the permissions again on "Check again", without a server refresh', async () => {
    const { invalidate } = renderWith(<CheckAccessAgain />);
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2)); // on mount
    fireEvent.click(screen.getByRole('button', { name: /Check again/ }));
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(4));
    expect(invalidate).toHaveBeenLastCalledWith({ queryKey: ['teams'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['me', 'permissions'] });
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('the automatic recheck', () => {
  it('runs once across remounts within the cooldown, so a standing refusal cannot loop', async () => {
    const { invalidate, qc } = renderWith(<CheckAccessAgain />);
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
    for (let i = 0; i < 3; i += 1) {
      cleanup();
      render(
        <QueryClientProvider client={qc}>
          <CheckAccessAgain />
        </QueryClientProvider>
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it('runs again once the cooldown has passed', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { invalidate, qc } = renderWith(<CheckAccessAgain />);
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
    cleanup();
    now.mockReturnValue(1_000_000 + MOUNT_RECHECK_COOLDOWN_MS);
    render(
      <QueryClientProvider client={qc}>
        <CheckAccessAgain />
      </QueryClientProvider>
    );
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(4));
    now.mockRestore();
  });
});

describe('CheckPageAccessAgain', () => {
  it('re-reads the permissions and re-renders the route on the server', async () => {
    const { invalidate } = renderWith(<CheckPageAccessAgain />);
    fireEvent.click(screen.getByRole('button', { name: /Check again/ }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['me', 'permissions'] });
  });
});
