import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DataGrid, sortRows, type Column } from './DataGrid';

interface Row {
  id: string;
  name: string;
  size: number | null;
}

const ROWS: Row[] = [
  { id: 'a', name: 'Charlie', size: 30 },
  { id: 'b', name: 'alpha', size: null },
  { id: 'c', name: 'Bravo', size: 5 },
];

const COLUMNS: Column<Row>[] = [
  { key: 'name', header: 'Name', sortValue: (r) => r.name, cell: (r) => r.name },
  { key: 'size', header: 'Size', sortValue: (r) => r.size, cell: (r) => String(r.size ?? '—') },
  { key: 'act', header: 'Actions', cell: (r) => <button>Edit {r.name}</button> },
];

function names(): string[] {
  const body = screen.getAllByRole('rowgroup')[1]!;
  return within(body)
    .getAllByRole('row')
    .map((tr) => tr.querySelectorAll('td')[0]!.textContent ?? '');
}

function SelectableGrid({ onActivate }: { onActivate?: (r: Row) => void }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  return (
    <>
      <output data-testid="sel">{[...selected].sort().join(',')}</output>
      <DataGrid
        columns={COLUMNS}
        rows={ROWS}
        rowKey={(r) => r.id}
        caption="Users"
        onRowActivate={onActivate}
        selection={{
          selected,
          onChange: setSelected,
          isSelectable: (r) => r.id !== 'c',
          rowLabel: (r) => r.name,
        }}
      />
    </>
  );
}

describe('sortRows', () => {
  it('sorts case-insensitively and keeps blanks last in both directions', () => {
    const asc = sortRows(ROWS, COLUMNS, { key: 'size', dir: 'asc' }).map((r) => r.id);
    const desc = sortRows(ROWS, COLUMNS, { key: 'size', dir: 'desc' }).map((r) => r.id);
    expect(asc).toEqual(['c', 'a', 'b']);
    expect(desc).toEqual(['a', 'c', 'b']);
    expect(sortRows(ROWS, COLUMNS, { key: 'name', dir: 'asc' }).map((r) => r.name)).toEqual([
      'alpha',
      'Bravo',
      'Charlie',
    ]);
  });
});

describe('DataGrid', () => {
  it('sorts from the header button and reflects it in aria-sort', async () => {
    const user = userEvent.setup();
    render(<DataGrid columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    const nameHeader = screen.getByRole('columnheader', { name: /Name/ });
    expect(nameHeader).toHaveAttribute('aria-sort', 'none');
    expect(screen.getByRole('columnheader', { name: 'Actions' })).not.toHaveAttribute('aria-sort');

    await user.click(within(nameHeader).getByRole('button'));
    expect(nameHeader).toHaveAttribute('aria-sort', 'ascending');
    expect(names()).toEqual(['alpha', 'Bravo', 'Charlie']);

    await user.click(within(nameHeader).getByRole('button'));
    expect(nameHeader).toHaveAttribute('aria-sort', 'descending');
    expect(names()).toEqual(['Charlie', 'Bravo', 'alpha']);
  });

  it('selects rows, and select-all only takes selectable rows (indeterminate in between)', async () => {
    const user = userEvent.setup();
    render(<SelectableGrid />);
    const all = screen.getByLabelText('Select all rows') as HTMLInputElement;
    expect(screen.getByLabelText('Select Bravo')).toBeDisabled();

    await user.click(screen.getByLabelText('Select Charlie'));
    expect(screen.getByTestId('sel')).toHaveTextContent('a');
    expect(all.indeterminate).toBe(true);

    await user.click(all);
    expect(screen.getByTestId('sel')).toHaveTextContent('a,b');
    expect(screen.getByLabelText('Deselect all rows')).toBeChecked();

    await user.click(screen.getByLabelText('Deselect all rows'));
    expect(screen.getByTestId('sel')).toHaveTextContent('');
  });

  it('supports arrow-key row navigation, Space to select and Enter to activate', async () => {
    const user = userEvent.setup();
    const onActivate = vi.fn();
    render(<SelectableGrid onActivate={onActivate} />);
    const rows = within(screen.getAllByRole('rowgroup')[1]!).getAllByRole('row');
    // Exactly one row is in the tab order (roving tabindex).
    expect(rows.filter((r) => r.tabIndex === 0)).toHaveLength(1);

    rows[0]!.focus();
    await user.keyboard('{ArrowDown}');
    expect(rows[1]).toHaveFocus();
    expect(rows[1]!.tabIndex).toBe(0);
    expect(rows[0]!.tabIndex).toBe(-1);

    await user.keyboard(' ');
    expect(screen.getByTestId('sel')).toHaveTextContent('b');

    await user.keyboard('{End}');
    expect(rows[2]).toHaveFocus();
    await user.keyboard(' '); // row c is not selectable
    expect(screen.getByTestId('sel')).toHaveTextContent('b');

    await user.keyboard('{Home}{Enter}');
    expect(onActivate).toHaveBeenCalledWith(ROWS[0]);
  });

  it('leaves keys alone when focus is on a control inside the row', async () => {
    const user = userEvent.setup();
    render(<SelectableGrid />);
    const edit = screen.getByText('Edit Charlie');
    edit.focus();
    await user.keyboard('{ArrowDown}');
    expect(edit).toHaveFocus();
  });

  it('shows skeleton rows while loading and the empty state when there are no rows', () => {
    const { rerender } = render(
      <DataGrid columns={COLUMNS} rows={[]} rowKey={(r: Row) => r.id} loading emptyState={<p>Nothing here</p>} />,
    );
    expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');
    rerender(<DataGrid columns={COLUMNS} rows={[]} rowKey={(r: Row) => r.id} emptyState={<p>Nothing here</p>} />);
    expect(screen.getByText('Nothing here')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });
});
