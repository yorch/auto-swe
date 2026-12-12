// @vitest-environment jsdom

import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { McpConnectionRow } from '@/hooks/useMcpConnections';
import type { ProviderCredentialRow } from '@/hooks/useModelConfig';
import { AgentFormFields } from './AgentFormFields';

// The model field suggests catalog models; the form's own behaviour is under test.
vi.mock('@/hooks/useModelCatalog', () => ({ useModelCatalog: () => ({ data: [] }) }));

/**
 * One body serves the GLOBAL library and the per-team section, in create and
 * edit mode. The mode- and prop-driven differences are what this file pins.
 */

const VALUE = { key: 'reviewer', name: 'Reviewer' };
const CREDENTIAL = { id: 'c1', lastFour: 'abcd', provider: 'anthropic' } as ProviderCredentialRow;

describe('AgentFormFields', () => {
  it('create mode shows the key field and a plain, required Model spec', () => {
    render(
      <AgentFormFields
        mcpConnections={[]}
        mode="create"
        onChange={vi.fn()}
        skills={[]}
        value={VALUE}
      />
    );

    expect(screen.getByLabelText(/^Key/)).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Model spec' })).toBeTruthy();
  });

  it('renders the adversary fieldset only for an admin and emits the key and rounds', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <AgentFormFields
        mcpConnections={[]}
        mode="edit"
        onChange={onChange}
        skills={[]}
        value={VALUE}
      />
    );
    expect(screen.queryByLabelText('Adversary agent key')).toBeNull();

    rerender(
      <AgentFormFields
        mcpConnections={[]}
        mode="edit"
        onChange={onChange}
        showAdversary
        skills={[]}
        value={{ ...VALUE, adversaryKey: 'adversarialReviewer', adversaryRounds: 2 }}
      />
    );
    const key = screen.getByLabelText('Adversary agent key') as HTMLInputElement;
    expect(key.value).toBe('adversarialReviewer');
    expect((screen.getByLabelText(/Reviews per run/) as HTMLInputElement).value).toBe('2');
    expect(screen.getByText(/never switch the adversary off/)).toBeTruthy();

    fireEvent.change(key, { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith({ adversaryKey: '' });
    fireEvent.change(screen.getByLabelText(/Reviews per run/), { target: { value: '4' } });
    expect(onChange).toHaveBeenLastCalledWith({ adversaryRounds: 4 });
    fireEvent.change(screen.getByLabelText(/Reviews per run/), { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith({ adversaryRounds: null });
  });

  it('shows bound plugins read-only when the caller cannot change them', () => {
    render(
      <AgentFormFields
        mcpConnections={[]}
        mode="edit"
        onChange={vi.fn()}
        showRuntime
        skills={[]}
        value={{ ...VALUE, harnessProfiles: ['review-kit'], runtime: 'claude-code' }}
      />
    );

    expect(screen.getByText('review-kit')).toBeTruthy();
    expect(screen.queryByTestId('plugin-list')).toBeNull();
  });

  it('lets an admin build an ordered plugin list from the enabled plugins', () => {
    const onChange = vi.fn();
    render(
      <AgentFormFields
        harnessProfiles={[
          { name: 'review-kit', status: 'OK' },
          { name: 'old-kit', status: 'DISABLED' },
          { name: 'docs-kit', status: 'OK' },
        ]}
        mcpConnections={[]}
        mode="edit"
        onChange={onChange}
        showRuntime
        skills={[]}
        value={{ ...VALUE, harnessProfiles: ['review-kit', 'old-kit'], runtime: 'claude-code' }}
      />
    );

    expect(screen.getByText('review-kit')).toBeTruthy();
    expect(screen.getByText('disabled')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Move old-kit up' }));
    expect(onChange).toHaveBeenLastCalledWith({ harnessProfiles: ['old-kit', 'review-kit'] });
    fireEvent.click(screen.getByRole('button', { name: 'Remove review-kit' }));
    expect(onChange).toHaveBeenLastCalledWith({ harnessProfiles: ['old-kit'] });
  });

  it('offers a team admin the plugin list without the runtime picker', () => {
    render(
      <AgentFormFields
        harnessProfiles={[{ name: 'team-kit', status: 'OK' }]}
        mcpConnections={[]}
        mode="edit"
        onChange={vi.fn()}
        skills={[]}
        value={VALUE}
      />
    );
    expect(screen.getByTestId('plugin-list')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: /^Runtime/ })).toBeNull();
  });

  it('edit mode has no key field and plain labels', () => {
    render(
      <AgentFormFields
        mcpConnections={[]}
        mode="edit"
        onChange={vi.fn()}
        skills={[]}
        value={VALUE}
      />
    );

    expect(screen.queryByLabelText(/^Key/)).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Model spec' })).toBeTruthy();
  });

  it('renders the credential override only when credentials are passed', () => {
    const { unmount } = render(
      <AgentFormFields
        mcpConnections={[]}
        mode="edit"
        onChange={vi.fn()}
        skills={[]}
        value={VALUE}
      />
    );
    expect(screen.queryByRole('combobox', { name: /credential override/i })).toBeNull();
    unmount();

    render(
      <AgentFormFields
        credentials={[CREDENTIAL]}
        mcpConnections={[]}
        mode="edit"
        onChange={vi.fn()}
        skills={[]}
        value={VALUE}
      />
    );
    expect(screen.getByRole('combobox', { name: /credential override/i })).toBeTruthy();
  });

  it('emits a single-field patch, mapping an empty select to null', () => {
    const onChange = vi.fn();
    render(
      <AgentFormFields
        credentials={[CREDENTIAL]}
        mcpConnections={[]}
        mode="edit"
        onChange={onChange}
        skills={[]}
        value={{ ...VALUE, credentialId: 'c1' }}
      />
    );

    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Critic' } });
    expect(onChange).toHaveBeenLastCalledWith({ name: 'Critic' });

    const credential = screen.getByRole('combobox', { name: /credential override/i });
    act(() => credential.focus());
    fireEvent.change(credential, { target: { value: 'None' } });
    fireEvent.click(screen.getByRole('option', { name: 'None (system default)' }));
    expect(onChange).toHaveBeenLastCalledWith({ credentialId: null });
  });

  it('offers own model or inheritance as alternatives and clears the other binding', () => {
    const onChange = vi.fn();
    render(
      <AgentFormFields
        mcpConnections={[]}
        mode="edit"
        onChange={onChange}
        parentAgents={[{ key: 'reviewer', modelSpec: 'anthropic/x', name: 'Reviewer' }]}
        skills={[]}
        value={{ ...VALUE, modelSpec: 'anthropic/x' }}
      />
    );
    expect((screen.getByRole('radio', { name: /Own model/ }) as HTMLInputElement).checked).toBe(
      true
    );
    fireEvent.click(screen.getByRole('radio', { name: /Inherit from another agent/ }));
    expect(onChange).toHaveBeenLastCalledWith({
      credentialId: null,
      inheritsModelFrom: '',
      modelSpec: '',
    });
    expect(screen.getByRole('combobox', { name: 'Inherit model from' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Model spec' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /Own model/ }));
    // Switching back restores what was typed rather than leaving the model blank.
    expect(onChange).toHaveBeenLastCalledWith({
      credentialId: null,
      inheritsModelFrom: '',
      modelSpec: 'anthropic/x',
    });
  });

  it('starts on inheritance for an agent that only inherits', () => {
    render(
      <AgentFormFields
        mcpConnections={[]}
        mode="edit"
        onChange={vi.fn()}
        parentAgents={[{ key: 'reviewer', modelSpec: 'anthropic/x', name: 'Reviewer' }]}
        skills={[]}
        value={{ ...VALUE, inheritsModelFrom: 'reviewer', modelSpec: null }}
      />
    );
    expect(
      (screen.getByRole('radio', { name: /Inherit from another agent/ }) as HTMLInputElement)
        .checked
    ).toBe(true);
  });

  it('lists only credentials for the chosen model provider', () => {
    const openai = { id: 'c2', lastFour: 'wxyz', provider: 'openai' } as ProviderCredentialRow;
    render(
      <AgentFormFields
        credentials={[CREDENTIAL, openai]}
        mcpConnections={[]}
        mode="edit"
        onChange={vi.fn()}
        skills={[]}
        value={{ ...VALUE, modelSpec: 'openai/gpt-6.1-sol' }}
      />
    );
    const credential = screen.getByRole('combobox', { name: /credential override/i });
    act(() => credential.focus());
    fireEvent.change(credential, { target: { value: '' } });
    expect(screen.queryByRole('option', { name: 'anthropic ···abcd' })).toBeNull();
    expect(screen.getByRole('option', { name: 'openai ···wxyz' })).toBeTruthy();
  });

  it('ticks the mcp tool when a connection is chosen with a custom tool list', () => {
    const onChange = vi.fn();
    render(
      <AgentFormFields
        mcpConnections={[
          { config: { url: 'https://m.test' }, id: 'm1', name: 'Docs' } as McpConnectionRow,
        ]}
        mode="edit"
        onChange={onChange}
        skills={[]}
        value={{ ...VALUE, toolKeys: ['bash'] }}
      />
    );
    const mcp = screen.getByRole('combobox', { name: /mcp connection/i });
    act(() => mcp.focus());
    fireEvent.change(mcp, { target: { value: 'Docs' } });
    fireEvent.click(screen.getByRole('option', { name: /Docs/ }));
    expect(onChange).toHaveBeenLastCalledWith({ mcpConnectionId: 'm1', toolKeys: ['bash', 'mcp'] });
  });

  it('labels an unnamed MCP server without printing undefined', () => {
    render(
      <AgentFormFields
        mcpConnections={[{ config: {}, id: 'm1', name: null } as unknown as McpConnectionRow]}
        mode="edit"
        onChange={vi.fn()}
        skills={[]}
        value={{ mcpConnectionId: 'm1', name: 'A' }}
      />
    );
    expect(screen.getByDisplayValue('Unnamed server')).toBeTruthy();
    expect(screen.queryByDisplayValue(/undefined/)).toBeNull();
  });
});
