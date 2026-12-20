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
  {
    key: 'size',
    header: <abbr title="Size in bytes">Size</abbr>,
    sortLabel: 'Size',
    align: 'end',
    sortValue: (r) => r.size,
    cell: (r) => String(r.size ?? '—'),
  },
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
  it('sorts from the header button and sets aria-sort on the active column only', async () => {
    const user = userEvent.setup();
    render(<DataGrid columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    const nameHeader = screen.getByRole('columnheader', { name: /Name/ });
    const sizeHeader = screen.getByRole('columnheader', { name: /Size/ });
    expect(nameHeader).not.toHaveAttribute('aria-sort');
    expect(screen.getByRole('columnheader', { name: 'Actions' })).not.toHaveAttribute('aria-sort');

    await user.click(within(nameHeader).getByRole('button'));
    expect(nameHeader).toHaveAttribute('aria-sort', 'ascending');
    expect(names()).toEqual(['alpha', 'Bravo', 'Charlie']);
    // Focus stays on the header button that was activated.
    expect(within(nameHeader).getByRole('button')).toHaveFocus();

    await user.click(within(nameHeader).getByRole('button'));
    expect(nameHeader).toHaveAttribute('aria-sort', 'descending');
    expect(names()).toEqual(['Charlie', 'Bravo', 'alpha']);

    await user.click(within(sizeHeader).getByRole('button'));
    expect(sizeHeader).toHaveAttribute('aria-sort', 'ascending');
    expect(nameHeader).not.toHaveAttribute('aria-sort');
  });

  it('announces each sort once in a status region, using sortLabel', async () => {
    const user = userEvent.setup();
    render(<DataGrid columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} caption="Users" />);
    const status = screen.getByRole('status');
    expect(status).toBeEmptyDOMElement();
    await user.click(within(screen.getByRole('columnheader', { name: /Size/ })).getByRole('button'));
    expect(status).toHaveTextContent('Sorted by Size, ascending');
    await user.click(within(screen.getByRole('columnheader', { name: /Size/ })).getByRole('button'));
    expect(status).toHaveTextContent('Sorted by Size, descending');
    // The table itself is not a live region.
    expect(screen.getByRole('table')).not.toHaveAttribute('aria-live');
  });

  it('right-aligns end columns (header and cells)', () => {
    render(<DataGrid columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    expect(screen.getByRole('columnheader', { name: /Size/ })).toHaveClass('col-end');
    expect(screen.getByText('30').closest('td')).toHaveClass('col-end');
    expect(screen.getByText('Charlie').closest('td')).not.toHaveClass('col-end');
  });

  it('wraps the table in a named, focusable scroll region, bounded for long grids', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `r${i}`, name: `User ${i}`, size: i }));
    const { rerender } = render(
      <DataGrid columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} caption="Users" />,
    );
    const region = screen.getByRole('region', { name: 'Users' });
    expect(region).toHaveAttribute('tabindex', '0');
    expect(region.style.maxBlockSize).toBe('');

    rerender(<DataGrid columns={COLUMNS} rows={many} rowKey={(r) => r.id} caption="Users" />);
    expect(screen.getByRole('region', { name: 'Users' }).style.maxBlockSize).toBe('min(70vh, 720px)');

    rerender(
      <DataGrid columns={COLUMNS} rows={many} rowKey={(r) => r.id} caption="Users" maxBlockSize={null} />,
    );
    expect(screen.getByRole('region', { name: 'Users' }).style.maxBlockSize).toBe('');
  });

  it('toggles selection from anywhere in the checkbox cell (label fills the cell)', async () => {
    const user = userEvent.setup();
    render(<SelectableGrid />);
    const checkbox = screen.getByLabelText('Select Charlie');
    const label = checkbox.closest('label')!;
    expect(label).toHaveClass('data-grid__check');
    expect(label.closest('td')).toHaveClass('data-grid__select');
    await user.click(label);
    expect(screen.getByTestId('sel')).toHaveTextContent('a');
    expect(checkbox.closest('tr')).toHaveClass('data-grid__row--selected');
  });

  it('expands a detail row from its disclosure button or Enter', async () => {
    const user = userEvent.setup();
    render(
      <DataGrid
        columns={COLUMNS}
        rows={ROWS}
        rowKey={(r) => r.id}
        renderExpanded={(r) => (r.size == null ? null : <p>Detail for {r.name}</p>)}
        expandLabel={(r) => `Show detail for ${r.name}`}
      />,
    );
    // No disclosure for a row without detail.
    expect(screen.queryByRole('button', { name: 'Show detail for alpha' })).toBeNull();
    const toggle = screen.getByRole('button', { name: 'Show detail for Charlie' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const detail = screen.getByText('Detail for Charlie').closest('tr')!;
    expect(toggle).toHaveAttribute('aria-controls', detail.id);
    expect(detail).toHaveClass('data-grid__detail');

    const bravoRow = screen.getByText('Bravo').closest('tr')!;
    bravoRow.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('Detail for Bravo')).toBeInTheDocument();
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
