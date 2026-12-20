/**
 * Screen 4 — User Discovery (branding §8.4, SoW Phase 2).
 *
 * Live source-tenant directory discovery (Graph User.Read.All, Worker-side and
 * paginated), a hybrid spreadsheet/dashboard grid (§5.2), and CSV bulk import
 * with a line-level validation error table.
 *
 * Selection: the bulk bar (shown while users are selected) holds the workload
 * choice for every selected user and the "Add N to queue" action. A row's own
 * workload pills override the bulk choice for that user (see
 * ./userDiscovery/selection.ts).
 *
 * Correctness notes:
 *  - Selections remember the discovered user record, so users picked before a
 *    new search are still added correctly (the grid only holds the current page).
 *  - Every directory request carries a generation number; responses from a
 *    superseded search or "Load more" are discarded, so pages never mix.
 *  - "Load more" pages are de-duplicated by user id.
 *  - Users already in the migration queue are marked and can't be re-selected.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Users, Search, Upload, UserPlus, ArrowRight, X, CheckCircle2, UserX, RotateCcw } from 'lucide-react';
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
  EmptyState,
  Icon,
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
} from '../lib/api';
import { formatCount } from '../lib/format';
import { useQueryState } from '../lib/useQueryState';
import {
  DEFAULT_BULK,
  effectiveWorkloads,
  hasOverrides,
  resolveSelection,
  selectionToPayload,
  setBulkWorkload,
  toggleRowWorkload,
  type Picked,
  type WorkloadKey,
  type Workloads,
} from './userDiscovery/selection';
import { CsvImportModal } from './userDiscovery/CsvImportModal';
import './UserDiscovery.css';

export { selectionToPayload } from './userDiscovery/selection';
export type { Selection } from './userDiscovery/selection';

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

  const [picked, setPicked] = useState<Record<string, Picked>>({});
  const [bulk, setBulk] = useState<Workloads>(DEFAULT_BULK);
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

  const toggleRow = (u: DiscoveredUser, key: WorkloadKey) =>
    setPicked((prev) => toggleRowWorkload(prev, bulk, u, key));

  const resetRow = (id: string) =>
    setPicked((prev) => (prev[id] ? { ...prev, [id]: { ...prev[id]!, overrides: {} } } : prev));

  const toggleBulk = (key: WorkloadKey) => {
    const next = setBulkWorkload(picked, bulk, key, !bulk[key]);
    setPicked(next.picked);
    setBulk(next.bulk);
  };

  const selection = useMemo(() => resolveSelection(picked, bulk), [picked, bulk]);
  const payload = useMemo(() => selectionToPayload(selection), [selection]);
  const selectedKeys = useMemo(() => new Set(Object.keys(picked)), [picked]);
  const selectedCount = selectedKeys.size;
  const withoutWorkload = selectedCount - payload.length;
  const hiddenSelected = useMemo(() => {
    const visible = new Set(users.map((u) => u.id));
    return Object.keys(picked).filter((id) => !visible.has(id)).length;
  }, [picked, users]);

  /** Grid checkbox / select-all: a newly selected row follows the bulk choice. */
  const onSelectionChange = (next: Set<string>) =>
    setPicked((prev) => {
      const copy: Record<string, Picked> = {};
      for (const id of next) {
        const existing = prev[id];
        if (existing) {
          copy[id] = existing;
          continue;
        }
        const user = users.find((u) => u.id === id);
        if (user) copy[id] = { user, overrides: {} };
      }
      return copy;
    });

  const clearSelection = () => {
    setPicked({});
    setBulk(DEFAULT_BULK);
  };

  const addSelected = async () => {
    if (payload.length === 0) return;
    setAdding(true);
    try {
      await usersApi.add(payload);
      toast.success(
        `${payload.length} user${payload.length === 1 ? '' : 's'} added to the migration queue.`,
      );
      clearSelection();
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
          <span className="ud-name">{u.displayName}</span>
          <span className="ud-email">{u.userPrincipalName}</span>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      sortValue: (u) => (isQueued(u) ? 2 : u.accountEnabled ? 0 : 1),
      cell: (u) => {
        const inQueue = isQueued(u);
        if (u.accountEnabled && !inQueue) return null;
        return (
          <div className="row gap-2 wrap">
            {!u.accountEnabled && (
              <Badge variant="neutral" icon={UserX}>
                Disabled
              </Badge>
            )}
            {inQueue && (
              <Badge variant="neutral" icon={CheckCircle2}>
                In queue
              </Badge>
            )}
          </div>
        );
      },
    },
    {
      key: 'workloads',
      header: 'Workloads',
      cell: (u) => {
        const p = picked[u.id];
        const disabled = isQueued(u);
        const w = p ? effectiveWorkloads(bulk, p.overrides) : { exchange: false, onedrive: false, archive: false };
        const custom = hasOverrides(p);
        return (
          <div className="row gap-2 wrap" role="group" aria-label={`Workloads for ${u.userPrincipalName}`}>
            <WorkloadPill
              workload="exchange"
              active={w.exchange}
              disabled={disabled}
              onToggle={() => toggleRow(u, 'exchange')}
            />
            <WorkloadPill
              workload="onedrive"
              active={w.onedrive}
              disabled={disabled}
              onToggle={() => toggleRow(u, 'onedrive')}
            />
            <label className="checkbox-row ud-archive" data-off={!w.exchange || undefined}>
              <input
                type="checkbox"
                checked={w.archive}
                disabled={!w.exchange || disabled}
                onChange={() => toggleRow(u, 'archive')}
              />
              Archive
            </label>
            {custom && (
              <span className="ud-custom">
                <span>Custom</span>
                <button
                  type="button"
                  className="icon-btn--bare ud-custom__reset"
                  aria-label={`Use the bulk workload choice for ${u.userPrincipalName}`}
                  title="Use the bulk choice"
                  onClick={() => resetRow(u.id)}
                >
                  <Icon icon={RotateCcw} size={14} />
                </button>
              </span>
            )}
          </div>
        );
      },
    },
  ];

  return (
    <div className="section-gap">
      <PageHeader
        title="User Discovery"
        description="Find users in the source tenant and choose what to migrate for each, or import a mapping CSV. Users you add go to the migration queue for mapping."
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
        <div className="toolbar ud-toolbar">
          <search className="ud-search">
            <Input
              aria-label="Search users by name or UPN"
              type="search"
              placeholder="Search by name or UPN…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              data-page-search
            />
          </search>
          <div className="row gap-3 grow ud-toolbar__end">
            {selectedCount === 0 && (
              <span className="text-sm muted">Select users to add them to the migration queue.</span>
            )}
            {queued && (
              <Badge variant="neutral" icon={Users}>
                {formatCount(queued.size)} in queue
              </Badge>
            )}
          </div>
        </div>

        {selectedCount > 0 && (
          <div className="bulk-bar ud-bulk" role="region" aria-label="Selected users">
            <span className="bulk-bar__count" role="status">
              {selectedCount} selected
              {hiddenSelected > 0 && ` (${hiddenSelected} not in the current results)`}
            </span>
            <div className="row gap-2 wrap" role="group" aria-label="Workloads for all selected users">
              <span className="text-sm muted" aria-hidden="true">
                Migrate
              </span>
              <WorkloadPill workload="exchange" active={bulk.exchange} onToggle={() => toggleBulk('exchange')} />
              <WorkloadPill workload="onedrive" active={bulk.onedrive} onToggle={() => toggleBulk('onedrive')} />
              <label className="checkbox-row ud-archive" data-off={!bulk.exchange || undefined}>
                <input
                  type="checkbox"
                  checked={bulk.archive}
                  disabled={!bulk.exchange}
                  onChange={() => toggleBulk('archive')}
                />
                Archive
              </label>
            </div>
            {withoutWorkload > 0 && (
              <span className="text-sm muted">
                {withoutWorkload === selectedCount
                  ? 'Choose at least one workload.'
                  : `${withoutWorkload} without a workload won’t be added.`}
              </span>
            )}
            <div className="row gap-2 ud-bulk__actions">
              <Button variant="ghost" size="sm" leftIcon={X} onClick={clearSelection}>
                Clear selection
              </Button>
              <Button
                variant="primary"
                size="sm"
                leftIcon={UserPlus}
                disabled={payload.length === 0}
                loading={adding}
                loadingLabel="Adding…"
                onClick={() => void addSelected()}
              >
                {`Add ${payload.length} to queue`}
              </Button>
            </div>
          </div>
        )}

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
        {cursor && !loading && (
          <div className="ud-more">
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
