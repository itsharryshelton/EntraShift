/**
 * DataGrid (§5.2). Generic over the row type; columns declare a renderer and
 * optional sort value / alignment.
 *
 * Layout: the table sits in a scroll region (`role="region"`, `tabindex="0"`,
 * named by the caption) so keyboard users can scroll it. Long grids are
 * bounded (`maxBlockSize`, default `min(70vh, 720px)` above 15 rows) so the
 * sticky header stays in view; the table uses `border-collapse: separate`
 * because sticky cells do not work with collapsed borders. Narrow viewports
 * scroll horizontally — columns stay intact rather than reflowing (§6.2).
 *
 * Row states (tokens): zebra `--row-alt`; hover `--row-hover` only when rows
 * are interactive (selection, activation or expansion); selected
 * `--row-selected` + an inset bar on the first cell; keyboard focus is an
 * outline only.
 *
 * Optional features:
 *  - Sorting: columns with `sortValue` get a header button; `aria-sort` is set
 *    on the active column only. Each change is announced once in a visually
 *    hidden status ("Sorted by Size, descending") using `sortLabel`.
 *  - Selection: a leading checkbox column; each checkbox sits in a label that
 *    fills the cell (≥32px target). Select-all is indeterminate when partial.
 *    Selection is keyed by `rowKey` and may include rows not currently shown.
 *  - Expansion: `renderExpanded` adds a disclosure button per row (for rows
 *    that have detail) and a full-width detail row under it.
 *
 * Keyboard (§9): rows use a roving tabindex — Tab enters the grid on one row,
 * ↑/↓ move between rows, Home/End jump, Space toggles selection, Enter calls
 * `onRowActivate` (or toggles the detail row when there is no activation).
 * Controls inside a row stay reachable with Tab.
 */
import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronRight } from 'lucide-react';
import { Icon } from './Icon';
import { textCollator } from '../lib/format';

export interface Column<T> {
  key: string;
  header: ReactNode;
  /** Cell renderer. */
  cell: (row: T, rowIndex: number) => ReactNode;
  /** Monospace column (GUIDs, secrets, error classes — not emails). */
  mono?: boolean;
  /** Right-aligned actions column. */
  actions?: boolean;
  /** `end`: right-aligned with tabular numerals (numbers, sizes, counts). */
  align?: 'start' | 'end';
  width?: string;
  /** Makes the column sortable by this value. */
  sortValue?: (row: T) => string | number | boolean | null | undefined;
  /** Plain-text column name for the sort announcement (defaults to `header` when it is a string). */
  sortLabel?: string;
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

export interface DataGridProps<T> {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T, index: number) => string;
  loading?: boolean;
  skeletonRows?: number;
  /** Caption (visually hidden) — names the table and its scroll region. */
  caption?: string;
  emptyState?: ReactNode;
  selection?: GridSelection<T>;
  defaultSort?: SortState;
  /** Enter on a focused row. Also enables the row hover state. */
  onRowActivate?: (row: T) => void;
  /**
   * Bound the scroll region's height (any CSS length). Default
   * `min(70vh, 720px)` when there are more than 15 rows, otherwise unbounded.
   * Pass `null` to never bound.
   */
  maxBlockSize?: string | null;
  /** Detail shown in a full-width row under the row; return null for rows without detail. */
  renderExpanded?: (row: T) => ReactNode;
  /** Accessible name for a row's disclosure button. Default "Show details". */
  expandLabel?: (row: T) => string;
}

/** Rows above which the grid gets a bounded scroll region by default. */
export const BOUNDED_ROWS = 15;
export const DEFAULT_MAX_BLOCK_SIZE = 'min(70vh, 720px)';

function isNil(v: unknown): boolean {
  return v === null || v === undefined || v === '';
}

function compareValues(a: unknown, b: unknown): number {
  const aNil = isNil(a);
  const bNil = isNil(b);
  if (aNil && bNil) return 0;
  if (aNil) return 1; // blanks last
  if (bNil) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return textCollator.compare(String(a), String(b));
}

export function sortRows<T>(rows: T[], columns: Column<T>[], sort: SortState | null): T[] {
  if (!sort) return rows;
  const col = columns.find((c) => c.key === sort.key);
  if (!col?.sortValue) return rows;
  const get = col.sortValue;
  const factor = sort.dir === 'asc' ? 1 : -1;
  // Read each value once, then sort (stable: equal keys keep server order).
  return rows
    .map((row, i) => ({ row, v: get(row), i }))
    .sort((a, b) => {
      if (isNil(a.v) || isNil(b.v)) return compareValues(a.v, b.v); // blanks last both ways
      return compareValues(a.v, b.v) * factor || a.i - b.i;
    })
    .map((x) => x.row);
}

function columnName<T>(c: Column<T>): string {
  return c.sortLabel ?? (typeof c.header === 'string' ? c.header : c.key);
}

function cellClass<T>(c: Column<T>): string | undefined {
  return (
    [c.mono && 'mono', c.actions && 'col-actions', c.align === 'end' && 'col-end']
      .filter(Boolean)
      .join(' ') || undefined
  );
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
  maxBlockSize,
  renderExpanded,
  expandLabel,
}: DataGridProps<T>) {
  const [sort, setSort] = useState<SortState | null>(defaultSort ?? null);
  const [announcement, setAnnouncement] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const bodyRef = useRef<HTMLTableSectionElement>(null);
  const headerCheckbox = useRef<HTMLInputElement>(null);
  const captionId = useId();
  const detailIdBase = useId();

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

  const toggleExpanded = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const onSort = (c: Column<T>) => {
    const dir: SortDir = sort && sort.key === c.key && sort.dir === 'asc' ? 'desc' : 'asc';
    setSort({ key: c.key, dir });
    setAnnouncement(`Sorted by ${columnName(c)}, ${dir === 'asc' ? 'ascending' : 'descending'}`);
  };

  const focusRow = (index: number) => {
    const clamped = Math.max(0, Math.min(sorted.length - 1, index));
    setActiveIndex(clamped);
    const tr = bodyRef.current?.querySelectorAll<HTMLTableRowElement>('tr[data-row]')[clamped];
    tr?.focus();
  };

  const onRowKeyDown = (
    e: KeyboardEvent<HTMLTableRowElement>,
    index: number,
    row: T,
    hasDetail: boolean,
  ) => {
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
        } else if (hasDetail) {
          e.preventDefault();
          toggleExpanded(keys[index]!);
        }
        break;
      default:
    }
  };

  const expandable = Boolean(renderExpanded);
  const interactive = Boolean(selection || onRowActivate || expandable);
  const colCount = columns.length + (selection ? 1 : 0) + (expandable ? 1 : 0);
  const bound =
    maxBlockSize === null
      ? undefined
      : (maxBlockSize ?? (rows.length > BOUNDED_ROWS ? DEFAULT_MAX_BLOCK_SIZE : undefined));
  const scrollStyle: CSSProperties | undefined = bound ? { maxBlockSize: bound } : undefined;

  return (
    <>
      <div
        className={`grid-scroll ${bound ? 'grid-scroll--bounded' : ''}`.trim()}
        style={scrollStyle}
        // A named, focusable region so keyboard users can scroll it (needs the caption).
        role={caption ? 'region' : undefined}
        aria-labelledby={caption ? captionId : undefined}
        tabIndex={caption ? 0 : undefined}
      >
        <table
          className={`data-grid ${interactive ? 'data-grid--interactive' : ''}`.trim()}
          aria-busy={loading || undefined}
        >
          {caption && (
            <caption id={captionId} className="sr-only">
              {caption}
            </caption>
          )}
          <thead>
            <tr>
              {selection && (
                <th scope="col" className="data-grid__select">
                  <label className="data-grid__check">
                    <input
                      ref={headerCheckbox}
                      type="checkbox"
                      aria-label={allSelected ? 'Deselect all rows' : 'Select all rows'}
                      checked={allSelected}
                      disabled={loading || selectable.length === 0}
                      onChange={toggleAll}
                    />
                  </label>
                </th>
              )}
              {expandable && (
                <th scope="col" className="data-grid__expand">
                  <span className="sr-only">Details</span>
                </th>
              )}
              {columns.map((c) => {
                const active = sort?.key === c.key;
                const ariaSort =
                  c.sortValue && active
                    ? sort!.dir === 'asc'
                      ? 'ascending'
                      : 'descending'
                    : undefined;
                return (
                  <th
                    key={c.key}
                    className={cellClass(c)}
                    style={c.width ? { width: c.width } : undefined}
                    scope="col"
                    aria-sort={ariaSort}
                  >
                    {c.sortValue ? (
                      <button
                        type="button"
                        className={`data-grid__sort ${active ? 'data-grid__sort--active' : ''}`.trim()}
                        onClick={() => onSort(c)}
                      >
                        <span>{c.header}</span>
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
                  const detail = renderExpanded ? renderExpanded(row) : null;
                  const hasDetail = detail !== null && detail !== undefined && detail !== false;
                  const isExpanded = hasDetail && expanded.has(key);
                  const detailId = `${detailIdBase}-${r}`;
                  return (
                    <Fragment key={key}>
                      <tr
                        data-row=""
                        tabIndex={r === activeIndex ? 0 : -1}
                        className={
                          [
                            r % 2 === 1 && 'data-grid__row--alt',
                            isSelected && 'data-grid__row--selected',
                            isExpanded && 'data-grid__row--expanded',
                          ]
                            .filter(Boolean)
                            .join(' ') || undefined
                        }
                        onFocus={(e) => {
                          if (e.target === e.currentTarget) setActiveIndex(r);
                        }}
                        onKeyDown={(e) => onRowKeyDown(e, r, row, hasDetail)}
                      >
                        {selection && (
                          <td className="data-grid__select">
                            <label className="data-grid__check">
                              <input
                                type="checkbox"
                                aria-label={`Select ${selection.rowLabel(row)}`}
                                checked={isSelected}
                                disabled={!canSelect}
                                onChange={() => toggleRow(key)}
                              />
                            </label>
                          </td>
                        )}
                        {expandable && (
                          <td className="data-grid__expand">
                            {hasDetail && (
                              <button
                                type="button"
                                className="data-grid__expand-btn"
                                aria-expanded={isExpanded}
                                aria-controls={isExpanded ? detailId : undefined}
                                aria-label={expandLabel ? expandLabel(row) : 'Show details'}
                                onClick={() => toggleExpanded(key)}
                              >
                                <Icon icon={ChevronRight} size={16} />
                              </button>
                            )}
                          </td>
                        )}
                        {columns.map((c) => (
                          <td key={c.key} className={cellClass(c)}>
                            {c.cell(row, r)}
                          </td>
                        ))}
                      </tr>
                      {isExpanded && (
                        <tr id={detailId} className="data-grid__detail">
                          <td colSpan={colCount}>{detail}</td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
          </tbody>
        </table>
      </div>
      {/* One message per sort; the element exists before the first sort. */}
      <div role="status" className="sr-only">
        {announcement}
      </div>
    </>
  );
}
