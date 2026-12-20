/**
 * Screen 7 — Migration Reports (branding §8.7, SoW Phase 4).
 *
 * Per-user drill-down: items succeeded / skipped / failed, error classes, data
 * volume, duration, and delta-pass summary — with CSV export. The user picker on
 * the left drives the report panel on the right; the selected user and the
 * picker filter are kept in the URL (?user=&q=) so a report link can be shared.
 */
import { useEffect, useState } from 'react';
import {
  FileBarChart2,
  Download,
  CheckCircle2,
  MinusCircle,
  XCircle,
  ArrowRight,
  RefreshCw,
} from 'lucide-react';
import {
  Card,
  PageHeader,
  Button,
  ButtonLink,
  Badge,
  StatusBadge,
  Banner,
  DataGrid,
  EmptyState,
  Input,
  WorkloadPill,
  Icon,
  useToast,
  type Column,
} from '../components';
import { useAsync } from '../lib/useAsync';
import { useQueryState } from '../lib/useQueryState';
import {
  migrationUsers as usersApi,
  reports as reportsApi,
  ApiError,
  describeError,
} from '../lib/api';
import { formatBytes, formatDuration, formatCount } from '../lib/format';
import type { MigrationUser, PerUserReport } from '@shared/contracts';

export function MigrationReports() {
  const usersState = useAsync<MigrationUser[]>((s) => usersApi.list(s), []);
  const [selectedId, setSelectedId] = useQueryState('user');
  const [filter, setFilter] = useQueryState('q');

  const users = usersState.data ?? [];
  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? users.filter(
        (u) =>
          u.sourceEmail.toLowerCase().includes(needle) ||
          (u.targetUpn ?? '').toLowerCase().includes(needle),
      )
    : users;
  const selectedExists = users.some((u) => u.id === selectedId);

  // Auto-select the first user once loaded (or when a stale ?user= is gone).
  useEffect(() => {
    if (users.length > 0 && (!selectedId || !selectedExists)) setSelectedId(users[0]!.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [users, selectedId, selectedExists]);

  return (
    <div className="section-gap">
      <PageHeader
        title="Migration Reports"
        description="Per-user outcome breakdown across workloads. Export any report as CSV for handover or record-keeping."
      />

      {usersState.error && (
        <Banner
          tone="error"
          title="Could not load users"
          action={
            <Button variant="secondary" size="sm" leftIcon={RefreshCw} onClick={usersState.reload}>
              Retry
            </Button>
          }
        >
          {describeError(usersState.error, 'The control plane is unreachable.')}
        </Banner>
      )}

      {!usersState.loading && !usersState.error && users.length === 0 ? (
        <Card>
          <EmptyState
            icon={FileBarChart2}
            message="No migrations to report on yet. Queue and run jobs to generate per-user reports."
            action={
              <ButtonLink to="/mapping" variant="primary" rightIcon={ArrowRight}>
                Go to Mapping
              </ButtonLink>
            }
          />
        </Card>
      ) : (
        <div className="grid-cards" style={{ gridTemplateColumns: '280px minmax(0, 1fr)', gap: 'var(--space-4)', alignItems: 'start' }}>
          <Card title="Users" subtitle={users.length ? `${formatCount(users.length)} in the queue` : undefined} flush>
            {usersState.loading && !usersState.data ? (
              <div style={{ padding: 'var(--space-4)' }} aria-busy="true">
                <span className="sr-only">Loading users…</span>
                <div className="skeleton" style={{ height: 40, marginBottom: 8 }} />
                <div className="skeleton" style={{ height: 40 }} />
              </div>
            ) : (
              <>
                {users.length > 8 && (
                  <div style={{ padding: 'var(--space-3) var(--space-3) 0' }} role="search">
                    <Input
                      type="search"
                      aria-label="Filter users"
                      placeholder="Filter users…"
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                    />
                  </div>
                )}
                {shown.length === 0 ? (
                  <p className="text-sm muted" style={{ padding: 'var(--space-4)' }}>
                    No users match “{filter}”.
                  </p>
                ) : (
                  <ul
                    aria-label="Migration users"
                    style={{ listStyle: 'none', margin: 0, padding: 'var(--space-2)', maxHeight: '70vh', overflowY: 'auto' }}
                  >
                    {shown.map((u) => (
                      <li key={u.id}>
                        <button
                          type="button"
                          className="list-btn"
                          aria-current={selectedId === u.id ? 'true' : undefined}
                          onClick={() => setSelectedId(u.id)}
                          title={u.sourceEmail}
                        >
                          <span className="text-sm" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 230 }}>
                            {u.sourceEmail}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </Card>

          {selectedId && selectedExists ? (
            <ReportPanel migrationUserId={selectedId} />
          ) : (
            <Card>
              <EmptyState icon={FileBarChart2} message="Select a user to view their migration report." />
            </Card>
          )}
        </div>
      )}
    </div>
  );
}

function ReportPanel({ migrationUserId }: { migrationUserId: string }) {
  const toast = useToast();
  const [exporting, setExporting] = useState(false);
  const { data, loading, error, reload } = useAsync<PerUserReport>(
    (s) => reportsApi.get(migrationUserId, s),
    [migrationUserId],
  );

  const exportCsv = async () => {
    setExporting(true);
    try {
      await reportsApi.exportCsv(migrationUserId);
    } catch (e) {
      toast.error(describeError(e, 'The report could not be exported.'), 'Export failed');
    } finally {
      setExporting(false);
    }
  };

  if (loading && !data) {
    return (
      <Card>
        <div aria-busy="true">
          <span className="sr-only">Loading report…</span>
          <div className="skeleton" style={{ height: 24, width: 240, marginBottom: 16 }} />
          <div className="skeleton" style={{ height: 120 }} />
        </div>
      </Card>
    );
  }

  if (error || !data) {
    const notFound = error instanceof ApiError && error.code === 'not_found';
    return (
      <Card>
        <Banner
          tone={notFound ? 'warning' : 'error'}
          title={notFound ? 'No report for this user' : 'Report unavailable'}
          action={
            notFound ? undefined : (
              <Button variant="secondary" size="sm" leftIcon={RefreshCw} onClick={reload}>
                Retry
              </Button>
            )
          }
        >
          {notFound
            ? 'This user is no longer in the migration queue.'
            : describeError(error, 'The control plane is unreachable.')}
        </Banner>
      </Card>
    );
  }

  const totals = data.workloads.reduce(
    (acc, w) => {
      acc.succeeded += w.itemsSucceeded;
      acc.skipped += w.itemsSkipped;
      acc.failed += w.itemsFailed;
      acc.bytes += w.bytes;
      return acc;
    },
    { succeeded: 0, skipped: 0, failed: 0, bytes: 0 },
  );

  const columns: Column<PerUserReport['workloads'][number]>[] = [
    {
      key: 'workload',
      header: 'Workload',
      cell: (w) => <WorkloadPill workload={w.workload} active />,
    },
    { key: 'status', header: 'Status', cell: (w) => <StatusBadge status={w.status} /> },
    {
      key: 'succeeded',
      header: 'Succeeded',
      sortValue: (w) => w.itemsSucceeded,
      cell: (w) => (
        <span className="row gap-1 tabular-nums">
          <Icon icon={CheckCircle2} size={14} color="var(--color-success-text)" />
          {formatCount(w.itemsSucceeded)}
        </span>
      ),
    },
    {
      key: 'skipped',
      header: 'Skipped',
      sortValue: (w) => w.itemsSkipped,
      cell: (w) => (
        <span className="row gap-1 tabular-nums">
          <Icon icon={MinusCircle} size={14} color="var(--color-warning-text)" />
          {formatCount(w.itemsSkipped)}
        </span>
      ),
    },
    {
      key: 'failed',
      header: 'Failed',
      sortValue: (w) => w.itemsFailed,
      cell: (w) => (
        <span className="row gap-1 tabular-nums">
          <Icon icon={XCircle} size={14} color="var(--color-error-text)" />
          {formatCount(w.itemsFailed)}
        </span>
      ),
    },
    { key: 'bytes', header: 'Volume', sortValue: (w) => w.bytes, cell: (w) => <span className="tabular-nums">{formatBytes(w.bytes)}</span> },
    {
      key: 'duration',
      header: 'Duration',
      sortValue: (w) => w.durationSec,
      cell: (w) => <span className="tabular-nums">{formatDuration(w.durationSec)}</span>,
    },
    {
      key: 'delta',
      header: 'Delta passes',
      cell: (w) => <span className="tabular-nums">{w.deltaPasses}</span>,
    },
  ];

  return (
    <Card
      title={data.sourceEmail}
      subtitle={<span className="mono text-xs">→ {data.targetUpn || 'target not resolved'}</span>}
      actions={
        <Button
          variant="secondary"
          size="sm"
          leftIcon={Download}
          loading={exporting}
          loadingLabel="Exporting…"
          disabled={data.workloads.length === 0}
          onClick={() => void exportCsv()}
        >
          Export CSV
        </Button>
      }
      flush
    >
      <div className="row gap-3 wrap" style={{ padding: 'var(--space-4) var(--space-6)' }}>
        <Badge variant="success" icon={CheckCircle2}>
          {formatCount(totals.succeeded)} succeeded
        </Badge>
        <Badge variant="warning" icon={MinusCircle}>
          {formatCount(totals.skipped)} skipped
        </Badge>
        <Badge variant="error" icon={XCircle}>
          {formatCount(totals.failed)} failed
        </Badge>
        <Badge variant="neutral">{formatBytes(totals.bytes)} total</Badge>
      </div>
      <DataGrid
        columns={columns}
        rows={data.workloads}
        rowKey={(w) => w.workload}
        caption={`Per-workload report for ${data.sourceEmail}`}
        emptyState={
          <EmptyState
            icon={FileBarChart2}
            message="No workload results recorded for this user yet. Results appear once jobs start."
          />
        }
      />
      <p className="panel-note" style={{ padding: 'var(--space-4) var(--space-6)' }}>
        Skipped/failed items are recorded at item level (item ID, folder path, error
        class) via the engine's skip-and-log; a failed item never fails the whole
        job. Version history is not migrated (latest version only).
      </p>
    </Card>
  );
}
