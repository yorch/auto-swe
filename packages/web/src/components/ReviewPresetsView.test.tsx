// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubDialogPrototype, withQuery } from '@/test/rtl-helpers';
import { ReviewPresetsView } from './ReviewPresetsView';

beforeEach(stubDialogPrototype);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const PRESET = {
  attachments: [],
  description: 'd',
  enabled: true,
  id: 'p1',
  name: 'Strict',
  onBlocking: 'report',
  reviewerModelSpec: null as string | null,
  runTests: false,
  systemPrompt: null,
  template: { id: 't1', name: 'Review' },
  templateId: 't1',
};

function stubGateway(opts: { models?: string[]; preset?: typeof PRESET; failWith?: string } = {}) {
  const saves: Array<{ method: string; body: Record<string, unknown> }> = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      headers: { 'content-type': 'application/json' },
      status,
    });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = input
        .toString()
        .replace(/^https?:\/\/[^/]+/, '')
        .split('?')[0];
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && path === '/api/v1/platform/review-presets') {
        return json({ data: [opts.preset ?? PRESET] });
      }
      if (method === 'GET' && path === '/api/v1/review-presets') {
        return json({ data: [], templates: [{ id: 't1', name: 'Review' }] });
      }
      if (method === 'GET' && path === '/api/v1/agent-runs/limits') {
        return json({ data: { selectableModels: opts.models ?? [] } });
      }
      if (method === 'PATCH' || method === 'POST') {
        saves.push({ body: JSON.parse(init?.body as string), method });
        if (opts.failWith) {
          return json({ error: { code: opts.failWith, message: 'raw' } }, 400);
        }
        return json({ data: PRESET });
      }
      throw new Error(`unmocked ${method} ${path}`);
    })
  );
  return saves;
}

async function openEditor() {
  render(withQuery(<ReviewPresetsView />));
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
}

describe('ReviewPresetsView reviewer model', () => {
  it('offers no reviewer model field while the allowlist is empty', async () => {
    stubGateway();
    await openEditor();
    await screen.findByLabelText(/^Name/);
    expect(screen.queryByRole('button', { name: /reviewer model/i })).toBeNull();
  });

  it('sends the chosen reviewerModelSpec', async () => {
    const saves = stubGateway({ models: ['openai/gpt-6-astra'] });
    await openEditor();
    fireEvent.click(await screen.findByRole('button', { name: /reviewer model/i }));
    expect(await screen.findByRole('option', { name: "Default (reviewer's model)" })).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: 'openai/gpt-6-astra' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save preset' }));
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]?.method).toBe('PATCH');
    expect(saves[0]?.body.reviewerModelSpec).toBe('openai/gpt-6-astra');
  });

  it('clears a stored model with null when Default is chosen', async () => {
    const saves = stubGateway({
      models: ['openai/gpt-6-astra'],
      preset: { ...PRESET, reviewerModelSpec: 'openai/gpt-6-astra' },
    });
    await openEditor();
    fireEvent.click(await screen.findByRole('button', { name: /reviewer model/i }));
    fireEvent.click(await screen.findByRole('option', { name: "Default (reviewer's model)" }));
    fireEvent.click(screen.getByRole('button', { name: 'Save preset' }));
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]?.body.reviewerModelSpec).toBeNull();
  });

  it('explains REVIEW_MODEL_NOT_ALLOWED', async () => {
    stubGateway({ failWith: 'REVIEW_MODEL_NOT_ALLOWED', models: ['openai/gpt-6-astra'] });
    await openEditor();
    const save = await screen.findByRole('button', { name: 'Save preset' });
    await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(save);
    expect(await screen.findByText(/not on the allowlist/)).toBeTruthy();
  });
});
