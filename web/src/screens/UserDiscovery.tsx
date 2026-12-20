/**
 * Screen 4 — User Discovery & Selection (branding §8.4, SoW Phase 2).
 *
 * Live source-tenant directory discovery (Graph User.Read.All, Worker-side and
 * paginated), a hybrid spreadsheet/dashboard grid (§5.2) with per-user workload
 * pill toggles, and CSV bulk import with a line-level validation error table.
 *
 * Correctness notes:
 *  - Selections remember the discovered user record, so users picked before a
 *    new search are still added correctly (the grid only holds the current page).
 *  - Every directory request carries a generation number; responses from a
 *    superseded search or "Load more" are discarded, so pages never mix.
 *  - Users already in the migration queue are marked and can't be re-selected.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Users,
  Search,
  Upload,
  UserPlus,
  FileWarning,
  ArrowRight,
  X,
  CheckCircle2,
} from 'lucide-react';
import {
  Card,
  PageHeader,
  DataGrid,
  Button,
  ButtonLink,
  Input,
  WorkloadPill,
  Badge,
  Banner,
  Modal,
  EmptyState,
  useToast,
  type Column,
} from '../components';
import {
  discovery,
  migrationUsers as usersApi,
  ApiError,
  describeError,
  isAbortError,
  type DiscoveredUser,
  type ImportResult,
} from '../lib/api';
import { useQueryState } from '../lib/useQueryState';
import type { MigrationUser } from '@shared/contracts';

export interface Selection {
  user: DiscoveredUser;
  exchange: boolean;
  onedrive: boolean;
  archive: boolean;
}

/** Build the POST /api/migration-users payload from the current selection. */
export function selectionToPayload(
  selection: Record<string, Selection>,
): Array<Partial<MigrationUser>> {
  return Object.values(selection)
    .filter((s) => s.exchange || s.onedrive)
    .map((s) => ({
      sourceEmail: s.user.userPrincipalName,
      migrateExchange: s.exchange,
      migrateOneDrive: s.onedrive,
      includeArchive: s.exchange && s.archive,
      autoCreateTarget: false,
      mappingStatus: 'unmapped',
    }));
}

const CSV_TEMPLATE =
  'SourceEmail,TargetEmail,MigrateExchange,MigrateOneDrive,AutoCreateTarget\n' +
  'userA@source.com,userA@dest.com,true,true,false\n' +
  'userB@source.com,,true,false,true';

/** Upper bound for a pasted/uploaded CSV (the Worker parses it in one request). */
const MAX_CSV_BYTES = 2 * 1024 * 1024;

export function UserDiscovery() {
  const toast = useToast();
  const [urlSearch, setUrlSearch] = useQueryState('q');
  const [search, setSearch] = useState(urlSearch);
  const [debounced, setDebounced] = useState(urlSearch.trim());
  const [users, setUsers] = useState<DiscoveredUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<{ title: string; message: string; noTenant: boolean } | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);

  const [selection, setSelection] = useState<Record<string, Selection>>({});
  const [adding, setAdding] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [queued, setQueued] = useState<Set<string> | null>(null);
  const [queueNonce, setQueueNonce] = useState(0);

  const [retryNonce, setRetryNonce] = useState(0);

  /** Incremented per search; responses from older generations are ignored. */
  const generation = useRef(0);
  const moreController = useRef<AbortController | null>(null);

  // Mirror the debounced search into the URL (?q=). The setter's identity
  // changes on every navigation, so it is read through a ref: depending on it
  // would re-run this effect after each URL write.
  const urlRef = useRef({ value: urlSearch, set: setUrlSearch });
  urlRef.current = { value: urlSearch, set: setUrlSearch };

  useEffect(() => {
    const t = setTimeout(() => {
      const value = search.trim();
      setDebounced(value);
      if (value !== urlRef.current.value) urlRef.current.set(value);
    }, 300);
    return () => clearTimeout(t);
  }, [search]);

  // Load the first page whenever the (debounced) search changes.
  useEffect(() => {
    const gen = ++generation.current;
    moreController.current?.abort();
    const controller = new AbortController();
    setLoading(true);
    setLoadingMore(false);
    setLoadError(null);
    setCursor(null);
    discovery
      .users({ search: debounced || undefined }, controller.signal)
      .then((page) => {
        if (gen !== generation.current) return;
        setUsers(page.items);
        setCursor(page.cursor);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (isAbortError(e) || gen !== generation.current) return;
        setLoadError(describeDiscoveryError(e));
        setUsers([]);
        setLoading(false);
      });
    return () => controller.abort();
  }, [debounced, retryNonce]);

  // The migration queue, to mark users that are already queued.
  useEffect(() => {
    const controller = new AbortController();
    usersApi
      .list(controller.signal)
      .then((q) => setQueued(new Set(q.map((u) => u.sourceEmail.toLowerCase()))))
      .catch((e: unknown) => {
        if (!isAbortError(e)) setQueued(null);
      });
    return () => controller.abort();
  }, [queueNonce]);

  const refreshQueue = useCallback(() => setQueueNonce((n) => n + 1), []);

  const loadMore = async () => {
    if (!cursor || loadingMore) return;
    const gen = generation.current;
    const controller = new AbortController();
    moreController.current = controller;
    setLoadingMore(true);
    try {
      const page = await discovery.users(
        { search: debounced || undefined, cursor },
        controller.signal,
      );
      if (gen !== generation.current) return;
      setUsers((prev) => {
        const seen = new Set(prev.map((u) => u.id));
        return [...prev, ...page.items.filter((u) => !seen.has(u.id))];
      });
      setCursor(page.cursor);
    } catch (e) {
      if (!isAbortError(e) && gen === generation.current) {
        toast.error(describeError(e, 'Could not load more users.'));
      }
    } finally {
      if (gen === generation.current) setLoadingMore(false);
    }
  };

  const isQueued = useCallback(
    (u: DiscoveredUser) => Boolean(queued?.has(u.userPrincipalName.toLowerCase())),
    [queued],
  );

  const setWorkload = (u: DiscoveredUser, key: 'exchange' | 'onedrive' | 'archive') =>
    setSelection((prev) => {
      const cur = prev[u.id] ?? { user: u, exchange: false, onedrive: false, archive: false };
      const next: Selection = { ...cur, user: u, [key]: !cur[key] };
      // Archive only applies to Exchange.
      if (key === 'exchange' && !next.exchange) next.archive = false;
      const copy = { ...prev };
      if (!next.exchange && !next.onedrive) delete copy[u.id];
      else copy[u.id] = next;
      return copy;
    });

  const selectedKeys = useMemo(() => new Set(Object.keys(selection)), [selection]);
  const selectedCount = selectedKeys.size;
  const hiddenSelected = useMemo(() => {
    const visible = new Set(users.map((u) => u.id));
    return Object.keys(selection).filter((id) => !visible.has(id)).length;
  }, [selection, users]);

  /** Grid checkbox / select-all: selecting turns both workloads on. */
  const onSelectionChange = (next: Set<string>) =>
    setSelection((prev) => {
      const copy: Record<string, Selection> = {};
      for (const id of next) {
        const existing = prev[id];
        if (existing) {
          copy[id] = existing;
          continue;
        }
        const user = users.find((u) => u.id === id);
        if (user) copy[id] = { user, exchange: true, onedrive: true, archive: false };
      }
      return copy;
    });

  const addSelected = async () => {
    const payload = selectionToPayload(selection);
    if (payload.length === 0) return;
    setAdding(true);
    try {
      await usersApi.add(payload);
      toast.success(
        `${payload.length} user${payload.length === 1 ? '' : 's'} added to the migration queue.`,
      );
      setSelection({});
      refreshQueue();
    } catch (e) {
      toast.error(describeError(e, 'Could not add users.'), 'Users not added');
    } finally {
      setAdding(false);
    }
  };

  const columns: Column<DiscoveredUser>[] = [
    {
      key: 'user',
      header: 'User',
      sortValue: (u) => u.displayName,
      cell: (u) => (
        <div className="stack">
          <span style={{ fontWeight: 500 }}>{u.displayName}</span>
          <span className="text-xs muted mono">{u.userPrincipalName}</span>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Account',
      sortValue: (u) => (u.accountEnabled ? 0 : 1),
      cell: (u) => (
        <div className="row gap-2 wrap">
          {u.accountEnabled ? (
            <Badge variant="success">Enabled</Badge>
          ) : (
            <Badge variant="neutral">Disabled</Badge>
          )}
          {isQueued(u) && (
            <Badge variant="info" icon={CheckCircle2}>
              In queue
            </Badge>
          )}
        </div>
      ),
    },
    {
      key: 'workloads',
      header: 'Workloads',
      cell: (u) => {
        const s = selection[u.id];
        const disabled = isQueued(u);
        return (
          <div className="row gap-2 wrap" role="group" aria-label={`Workloads for ${u.userPrincipalName}`}>
            <WorkloadPill
              workload="exchange"
              active={Boolean(s?.exchange)}
              disabled={disabled}
              onToggle={() => setWorkload(u, 'exchange')}
            />
            <WorkloadPill
              workload="onedrive"
              active={Boolean(s?.onedrive)}
              disabled={disabled}
              onToggle={() => setWorkload(u, 'onedrive')}
            />
            <label
              className="checkbox-row text-xs"
              style={{ opacity: s?.exchange ? 1 : 0.5 }}
            >
              <input
                type="checkbox"
                checked={Boolean(s?.archive)}
                disabled={!s?.exchange || disabled}
                onChange={() => setWorkload(u, 'archive')}
              />
              Archive
            </label>
          </div>
        );
      },
    },
  ];

  return (
    <div className="section-gap">
      <PageHeader
        title="User Discovery & Selection"
        description="Discover live source-tenant users and choose workloads, or bulk-import a mapping CSV. Selected users move to the migration queue for mapping."
        actions={
          <>
            <Button variant="secondary" leftIcon={Upload} onClick={() => setImportOpen(true)}>
              Import CSV
            </Button>
            <ButtonLink to="/mapping" variant="ghost" rightIcon={ArrowRight}>
              Go to Mapping
            </ButtonLink>
          </>
        }
      />

      {loadError && (
        <Banner
          tone={loadError.noTenant ? 'warning' : 'error'}
          title={loadError.title}
          action={
            loadError.noTenant ? (
              <ButtonLink to="/tenants" variant="secondary" size="sm">
                Tenant Connections
              </ButtonLink>
            ) : (
              <Button variant="secondary" size="sm" onClick={() => setRetryNonce((n) => n + 1)}>
                Retry
              </Button>
            )
          }
        >
          {loadError.message}
        </Banner>
      )}

      <Card flush>
        <div className="toolbar" style={{ padding: 'var(--space-4) var(--space-6) 0' }}>
          <div style={{ width: 320, maxWidth: '100%' }} role="search">
            <Input
              aria-label="Search users by name or UPN"
              type="search"
              placeholder="Search by name or UPN…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="row gap-2 grow" style={{ justifyContent: 'flex-end' }}>
            {queued && (
              <Badge variant="info" icon={Users}>
                {queued.size} in queue
              </Badge>
            )}
            <Button
              variant="primary"
              leftIcon={UserPlus}
              disabled={selectedCount === 0}
              loading={adding}
              loadingLabel="Adding…"
              onClick={() => void addSelected()}
            >
              {selectedCount ? `Add ${selectedCount} to queue` : 'Add to queue'}
            </Button>
          </div>
        </div>

        {selectedCount > 0 && (
          <div className="bulk-bar" role="status">
            <span className="bulk-bar__count">
              {selectedCount} selected
              {hiddenSelected > 0 && ` (${hiddenSelected} not in the current results)`}
            </span>
            <Button variant="ghost" size="sm" leftIcon={X} onClick={() => setSelection({})}>
              Clear selection
            </Button>
          </div>
        )}

        <div style={{ padding: 'var(--space-4) 0 0' }}>
          <DataGrid
            columns={columns}
            rows={users}
            rowKey={(u) => u.id}
            loading={loading}
            caption="Discovered source-tenant users. Use the arrow keys to move between rows and Space to select."
            selection={{
              selected: selectedKeys,
              onChange: onSelectionChange,
              isSelectable: (u) => !isQueued(u),
              rowLabel: (u) => u.userPrincipalName,
            }}
            emptyState={
              <EmptyState
                icon={Search}
                message={
                  loadError
                    ? 'The directory could not be loaded.'
                    : debounced
                      ? `No users match “${debounced}”.`
                      : 'No users discovered yet. Connect a source tenant to begin.'
                }
                action={
                  debounced ? (
                    <Button variant="secondary" onClick={() => setSearch('')}>
                      Clear search
                    </Button>
                  ) : (
                    <ButtonLink to="/tenants" variant="primary" leftIcon={Users}>
                      Connect Tenant
                    </ButtonLink>
                  )
                }
              />
            }
          />
        </div>
        {cursor && !loading && (
          <div className="row" style={{ justifyContent: 'center', padding: 'var(--space-4)' }}>
            <Button
              variant="secondary"
              loading={loadingMore}
              loadingLabel="Loading…"
              onClick={() => void loadMore()}
            >
              Load more
            </Button>
          </div>
        )}
      </Card>

      {importOpen && (
        <CsvImportModal
          onClose={() => setImportOpen(false)}
          onImported={refreshQueue}
          onDone={() => setImportOpen(false)}
        />
      )}
    </div>
  );
}

function describeDiscoveryError(e: unknown): { title: string; message: string; noTenant: boolean } {
  // The Worker answers `validation` ("No source tenant is connected") when there
  // is nothing to discover from; graph/token errors mean a broken connection.
  if (e instanceof ApiError && (e.code === 'validation' || e.code === 'not_found')) {
    return {
      title: 'No source tenant connected',
      message: 'Connect and verify a source tenant before discovering users.',
      noTenant: true,
    };
  }
  if (e instanceof ApiError && (e.code === 'token_error' || e.code === 'graph_error')) {
    return {
      title: 'Directory unavailable',
      message: `${e.message}. Run a connection test on the source tenant to check its secret and consents.`,
      noTenant: true,
    };
  }
  return {
    title: 'Directory unavailable',
    message: describeError(e, 'Could not reach the directory.'),
    noTenant: false,
  };
}

/* ---- CSV import modal with line-level validation error table ---- */
function CsvImportModal({
  onClose,
  onImported,
  onDone,
}: {
  onClose: () => void;
  /** Some rows were accepted (refresh the queue count). */
  onImported: () => void;
  /** Everything was accepted (close the dialog). */
  onDone: () => void;
}) {
  const toast = useToast();
  const [csv, setCsv] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);

  const onFile = (file: File) => {
    setFileError(null);
    if (file.size > MAX_CSV_BYTES) {
      setFileError(`The file is ${(file.size / 1024 / 1024).toFixed(1)} MB. Split it into files under 2 MB.`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setCsv(String(reader.result ?? ''));
    reader.onerror = () => setFileError('The file could not be read.');
    reader.readAsText(file);
  };

  const submit = async () => {
    if (!csv.trim()) {
      setFileError('Paste CSV content or choose a file first.');
      return;
    }
    if (new Blob([csv]).size > MAX_CSV_BYTES) {
      setFileError('The CSV is larger than 2 MB. Split it into smaller imports.');
      return;
    }
    setSubmitting(true);
    setResult(null);
    try {
      const res = await usersApi.importCsv(csv);
      setResult(res);
      if (res.accepted > 0) onImported();
      if (res.rejected.length === 0) {
        toast.success(`${res.accepted} row${res.accepted === 1 ? '' : 's'} imported to the migration queue.`);
        onDone();
      } else {
        toast.error(
          `${res.rejected.length} row${res.rejected.length === 1 ? '' : 's'} rejected${
            res.accepted ? `, ${res.accepted} accepted` : ''
          }. Fix the flagged lines and re-import them.`,
          'Import completed with errors',
        );
      }
    } catch (e) {
      toast.error(describeError(e, 'Import failed.'), 'Import failed');
    } finally {
      setSubmitting(false);
    }
  };

  const rejectCols: Column<ImportResult['rejected'][number]>[] = [
    { key: 'line', header: 'Line', width: '64px', sortValue: (r) => r.line, cell: (r) => <span className="tabular-nums">{r.line}</span> },
    { key: 'reason', header: 'Reason', cell: (r) => r.reason },
    { key: 'raw', header: 'Row', mono: true, cell: (r) => r.raw ?? '—' },
  ];

  return (
    <Modal
      open
      onClose={onClose}
      dismissable={!submitting}
      wide
      title="Bulk CSV import"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            Close
          </Button>
          <Button
            variant="primary"
            leftIcon={Upload}
            onClick={() => void submit()}
            loading={submitting}
            loadingLabel="Validating…"
          >
            Validate & import
          </Button>
        </>
      }
    >
      <Banner tone="info" title="Expected columns">
        <span className="mono text-xs">
          SourceEmail, TargetEmail, MigrateExchange, MigrateOneDrive, AutoCreateTarget
        </span>{' '}
        — malformed rows, duplicate source addresses, and unresolvable targets are
        rejected with line numbers. Valid rows are queued even when others fail.
      </Banner>

      <div className="stack gap-3" style={{ marginTop: 'var(--space-4)' }}>
        <label className="field__label" htmlFor="csv-import-text">
          CSV content
        </label>
        <textarea
          id="csv-import-text"
          className="input mono"
          style={{ height: 160, padding: 'var(--space-3)', lineHeight: 1.5, resize: 'vertical' }}
          value={csv}
          onChange={(e) => {
            setCsv(e.target.value);
            setFileError(null);
          }}
          placeholder={CSV_TEMPLATE}
          spellCheck={false}
          aria-invalid={fileError ? true : undefined}
          aria-describedby={fileError ? 'csv-import-error' : undefined}
        />
        {fileError && (
          <span className="field__error" id="csv-import-error" role="alert">
            {fileError}
          </span>
        )}
        <div className="row gap-3 wrap">
          <input
            type="file"
            accept=".csv,text/csv"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onFile(f);
              e.target.value = ''; // allow re-choosing the same file after editing it
            }}
            aria-label="Choose CSV file"
          />
          <Button variant="ghost" size="sm" onClick={() => setCsv(CSV_TEMPLATE)}>
            Insert sample
          </Button>
        </div>
      </div>

      {result && (
        <div style={{ marginTop: 'var(--space-6)' }} aria-live="polite">
          <div className="row gap-3" style={{ marginBottom: 'var(--space-3)' }}>
            <Badge variant="success" icon={CheckCircle2}>{result.accepted} accepted</Badge>
            <Badge variant={result.rejected.length ? 'error' : 'neutral'} icon={FileWarning}>
              {result.rejected.length} rejected
            </Badge>
          </div>
          {result.rejected.length > 0 && (
            <DataGrid
              columns={rejectCols}
              rows={result.rejected}
              rowKey={(r, i) => `${r.line}-${i}`}
              caption="Rejected CSV rows"
              defaultSort={{ key: 'line', dir: 'asc' }}
            />
          )}
        </div>
      )}
    </Modal>
  );
}
