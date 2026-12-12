// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Table, Td, THead, Th, TRow } from './Table';

describe('Th sorting', () => {
  it('sets aria-sort per column, hides the arrow, and reports clicks', () => {
    const onSort = vi.fn();
    render(
      <Table>
        <THead>
          <Th>Name</Th>
          <Th onSort={onSort} sort="descending">
            Runs
          </Th>
          <Th onSort={() => {}} sort="ascending">
            Cost
          </Th>
          <Th onSort={() => {}} sort="none">
            Rate
          </Th>
        </THead>
      </Table>
    );
    const header = (name: string) => screen.getByRole('columnheader', { name });
    expect(header('Name').getAttribute('aria-sort')).toBeNull();
    expect(header('Runs').getAttribute('aria-sort')).toBe('descending');
    expect(header('Cost').getAttribute('aria-sort')).toBe('ascending');
    expect(header('Rate').getAttribute('aria-sort')).toBe('none');
    // The arrow is aria-hidden, so the button's accessible name is the bare label.
    fireEvent.click(screen.getByRole('button', { name: 'Runs' }));
    expect(onSort).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Name' })).toBeNull();
  });

  it('renders help beside a sortable label, never inside its button', () => {
    render(
      <Table>
        <THead>
          <Th help={<button type="button">About runs</button>} onSort={() => {}} sort="none">
            Runs
          </Th>
        </THead>
      </Table>
    );
    const sortButton = screen.getByRole('button', { name: 'Runs' });
    const help = screen.getByRole('button', { name: 'About runs' });
    expect(sortButton.contains(help)).toBe(false);
    expect(help.closest('button')).toBe(help);
  });
});

describe('stacked Table', () => {
  it('labels cells for the card layout only when stacked', () => {
    const { rerender } = render(
      <Table stacked>
        <tbody>
          <TRow>
            <Td label="Status" primary>
              Open
            </Td>
          </TRow>
        </tbody>
      </Table>
    );
    // The caption is real text in the cell, so assistive tech reads it with the value.
    expect(screen.getByRole('cell').textContent).toBe('StatusOpen');
    expect(screen.getByRole('table').className).toContain('max-sm:');

    rerender(
      <Table>
        <tbody>
          <TRow>
            <Td label="Status">Open</Td>
          </TRow>
        </tbody>
      </Table>
    );
    expect(screen.getByRole('cell').textContent).toBe('Open');
    expect(screen.getByRole('table').className).not.toContain('max-sm:');
  });
});
