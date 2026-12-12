// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { _resetServerBusyForTests, whileServerBusy } from '@/lib/serverBusy';
import { ServerBusyBanner } from './ServerBusyBanner';

afterEach(_resetServerBusyForTests);

describe('ServerBusyBanner', () => {
  it('shows an alert while a request waits out a rate limit, and hides after', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ServerBusyBanner />
      </QueryClientProvider>
    );
    expect(screen.queryByText(/server is busy/i)).toBeNull();
    let release: () => void = () => {};
    let done: Promise<void> = Promise.resolve();
    act(() => {
      done = whileServerBusy(() => new Promise<void>((r) => (release = r)));
    });
    expect(screen.getByText(/server is busy/i)).toBeTruthy();
    await act(async () => {
      release();
      await done;
    });
    expect(screen.queryByText(/server is busy/i)).toBeNull();
  });
});
