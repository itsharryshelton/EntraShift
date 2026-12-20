/**
 * DataGrid (§5.2). Zebra striping, 8px/12px cell padding, sticky header,
 * skeleton loading rows (§7.1), and horizontal scroll below 1024px (§6.2) —
 * columns stay intact rather than reflowing.
 *
 * Generic over the row type; columns declare an accessor + optional renderer.
 *
 * Optional features:
 *  - Sorting: columns with `sortValue` get a header button; `aria-sort` marks
 *    the active column. Click/Enter/Space toggles ascending ↔ descending.
 *  - Selection: a leading checkbox column with a select-all header checkbox
 *    (indeterminate when partially selected). Selection is keyed by `rowKey`
 *    and may include rows not currently shown (e.g. a previous search).
 *
 * Keyboard (§9 "grids navigable by arrow keys"): rows use a roving tabindex —
 * Tab enters the grid on one row, ↑/↓ move between rows, Home/End jump to the
 * first/last row, Space toggles the focused row's selection and Enter calls
 * `onRowActivate`. Controls inside a row stay reachable with Tab.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import { Icon } from './Icon';

export interface Column<T> {
  key: string;
  header: ReactNode;
  /** Cell renderer. */
  cell: (row: T, rowIndex: number) => ReactNode;
  /** Monospace column (IDs, tokens). */
  mono?: boolean;
  /** Right-aligned actions column. */
  actions?: boolean;
  width?: string;
  /** Makes the column sortable by this value. */
  sortValue?: (row: T) => string | number | boolean | null | undefined;
}

export type SortDir = 'asc' | 'desc';
export interface SortState {
  key: string;
  dir: SortDir;
}

export interface GridSelection<T> {
  selected: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
  /** Rows that may not be selected (e.g. already queued). Default: all selectable. */
  isSelectable?: (row: T) => boolean;
  /** Accessible name for a row's checkbox, e.g. the user's UPN. */
  rowLabel: (row: T) => string;
}

interface DataGridProps<T> {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T, index: number) => string;
  loading?: boolean;
  skeletonRows?: number;
  /** Caption for screen readers. */
  caption?: string;
  emptyState?: ReactNode;
  selection?: GridSelection<T>;
  defaultSort?: SortState;
  /** Enter on a focused row. */
  onRowActivate?: (row: T) => void;
}

function compareValues(a: unknown, b: unknown): number {
  const aNil = a === null || a === undefined || a === '';
  const bNil = b === null || b === undefined || b === '';
  if (aNil && bNil) return 0;
  if (aNil) return 1; // blanks last
  if (bNil) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

export function sortRows<T>(rows: T[], columns: Column<T>[], sort: SortState | null): T[] {
  if (!sort) return rows;
  const col = columns.find((c) => c.key === sort.key);
  if (!col?.sortValue) return rows;
  const get = col.sortValue;
  const factor = sort.dir === 'asc' ? 1 : -1;
  // Array.prototype.sort is stable, so equal keys keep their server order.
  return [...rows].sort((a, b) => {
    const av = get(a);
    const bv = get(b);
    const aNil = av === null || av === undefined || av === '';
    const bNil = bv === null || bv === undefined || bv === '';
    if (aNil || bNil) return compareValues(av, bv); // blanks last in both directions
    return compareValues(av, bv) * factor;
  });
}

export function DataGrid<T>({
  columns,
  rows,
  rowKey,
  loading = false,
  skeletonRows = 6,
  caption,
  emptyState,
  selection,
  defaultSort,
  onRowActivate,
}: DataGridProps<T>) {
  const [sort, setSort] = useState<SortState | null>(defaultSort ?? null);
  const [activeIndex, setActiveIndex] = useState(0);
  const bodyRef = useRef<HTMLTableSectionElement>(null);
  const headerCheckbox = useRef<HTMLInputElement>(null);

  const sorted = useMemo(() => sortRows(rows, columns, sort), [rows, columns, sort]);
  const keys = useMemo(() => sorted.map((r, i) => rowKey(r, i)), [sorted, rowKey]);

  // Keep the roving tab stop on a row that exists.
  useEffect(() => {
    if (activeIndex > sorted.length - 1) setActiveIndex(Math.max(0, sorted.length - 1));
  }, [sorted.length, activeIndex]);

  const selectable = useMemo(() => {
    if (!selection) return [] as string[];
    const can = selection.isSelectable ?? (() => true);
    return keys.filter((_, i) => can(sorted[i]!));
  }, [selection, sorted, keys]);

  const selectedVisible = selection
    ? selectable.filter((k) => selection.selected.has(k)).length
    : 0;
  const allSelected = selectable.length > 0 && selectedVisible === selectable.length;
  const someSelected = selectedVisible > 0 && !allSelected;

  useEffect(() => {
    if (headerCheckbox.current) headerCheckbox.current.indeterminate = someSelected;
  }, [someSelected]);

  if (!loading && rows.length === 0 && emptyState) {
    return <>{emptyState}</>;
  }

  const toggleRow = (key: string) => {
    if (!selection) return;
    const next = new Set(selection.selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    selection.onChange(next);
  };

  const toggleAll = () => {
    if (!selection) return;
    const next = new Set(selection.selected);
    if (allSelected) selectable.forEach((k) => next.delete(k));
    else selectable.forEach((k) => next.add(k));
    selection.onChange(next);
  };

  const onSort = (key: string) =>
    setSort((prev) =>
      prev && prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: 'asc' },
    );

  const focusRow = (index: number) => {
    const clamped = Math.max(0, Math.min(sorted.length - 1, index));
    setActiveIndex(clamped);
    const tr = bodyRef.current?.querySelectorAll<HTMLTableRowElement>('tr[data-row]')[clamped];
    tr?.focus();
  };

  const onRowKeyDown = (e: KeyboardEvent<HTMLTableRowElement>, index: number, row: T) => {
    // Only handle keys aimed at the row itself, never at a control inside it.
    if (e.target !== e.currentTarget) return;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        focusRow(index + 1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        focusRow(index - 1);
        break;
      case 'Home':
        e.preventDefault();
        focusRow(0);
        break;
      case 'End':
        e.preventDefault();
        focusRow(sorted.length - 1);
        break;
      case ' ': {
        if (!selection) return;
        e.preventDefault();
        const key = keys[index]!;
        if ((selection.isSelectable ?? (() => true))(row)) toggleRow(key);
        break;
      }
      case 'Enter':
        if (onRowActivate) {
          e.preventDefault();
          onRowActivate(row);
        }
        break;
      default:
    }
  };

  const colCount = columns.length + (selection ? 1 : 0);

  return (
    <div className="grid-scroll">
      <table className="data-grid" aria-busy={loading || undefined}>
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead>
          <tr>
            {selection && (
              <th scope="col" className="data-grid__select">
                <input
                  ref={headerCheckbox}
                  type="checkbox"
                  aria-label={allSelected ? 'Deselect all rows' : 'Select all rows'}
                  checked={allSelected}
                  disabled={loading || selectable.length === 0}
                  onChange={toggleAll}
                />
              </th>
            )}
            {columns.map((c) => {
              const active = sort?.key === c.key;
              const ariaSort = c.sortValue
                ? active
                  ? sort!.dir === 'asc'
                    ? 'ascending'
                    : 'descending'
                  : 'none'
                : undefined;
              return (
                <th
                  key={c.key}
                  className={[c.mono && 'mono', c.actions && 'col-actions']
                    .filter(Boolean)
                    .join(' ') || undefined}
                  style={c.width ? { width: c.width } : undefined}
                  scope="col"
                  aria-sort={ariaSort}
                >
                  {c.sortValue ? (
                    <button
                      type="button"
                      className={`data-grid__sort ${active ? 'data-grid__sort--active' : ''}`}
                      onClick={() => onSort(c.key)}
                    >
                      {c.header}
                      <Icon
                        icon={active ? (sort!.dir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown}
                        size={14}
                      />
                    </button>
                  ) : (
                    c.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody ref={bodyRef}>
          {loading && sorted.length === 0
            ? Array.from({ length: skeletonRows }).map((_, r) => (
                <tr key={`sk-${r}`} aria-hidden="true">
                  {Array.from({ length: colCount }).map((__, c) => (
                    <td key={c}>
                      <div className="skeleton data-grid__skeleton" />
                    </td>
                  ))}
                </tr>
              ))
            : sorted.map((row, r) => {
                const key = keys[r]!;
                const canSelect = selection
                  ? (selection.isSelectable ?? (() => true))(row)
                  : false;
                const isSelected = Boolean(selection?.selected.has(key));
                return (
                  <tr
                    key={key}
                    data-row=""
                    tabIndex={r === activeIndex ? 0 : -1}
                    className={isSelected ? 'data-grid__row--selected' : undefined}
                    onFocus={(e) => {
                      if (e.target === e.currentTarget) setActiveIndex(r);
                    }}
                    onKeyDown={(e) => onRowKeyDown(e, r, row)}
                  >
                    {selection && (
                      <td className="data-grid__select">
                        <input
                          type="checkbox"
                          aria-label={`Select ${selection.rowLabel(row)}`}
                          checked={isSelected}
                          disabled={!canSelect}
                          onChange={() => toggleRow(key)}
                        />
                      </td>
                    )}
                    {columns.map((c) => (
                      <td
                        key={c.key}
                        className={[c.mono && 'mono', c.actions && 'col-actions']
                          .filter(Boolean)
                          .join(' ') || undefined}
                      >
                        {c.cell(row, r)}
                      </td>
                    ))}
                  </tr>
                );
              })}
        </tbody>
      </table>
    </div>
  );
}
