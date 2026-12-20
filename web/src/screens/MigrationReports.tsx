/**
 * Screen 7 — Reports (branding §8.7, SoW Phase 4).
 *
 * A summary of every user's outcome (derived from GET /api/jobs: a user's
 * outcome is their worst job), then a per-user drill-down: items succeeded /
 * skipped / failed, data volume, duration and delta passes, with CSV export.
 *
 * The user picker drives the report panel; the selected user, the picker
 * filter and the outcome filter are kept in the URL (?user=&q=&show=) so a
 * report link can be shared. The two panes sit side by side when the page is
 * wide enough and stack otherwise (a container query in MigrationReports.css).
 *
 * Not offered: an all-users CSV export and item-level error classes — the API
 * has no endpoint for either. The summary's error classes are job-level
 * (Job.errorClass of failed jobs).
 */
import { useEffect, useMemo, useState } from 'react';
import {
  FileBarChart2,
  Download,
  CheckCircle2,
  MinusCircle,
  XCircle,
  ArrowRight,
  RefreshCw,
  CircleDashed,
  Play,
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
  Segmented,
  STATUS_META,
  useToast,
  type BadgeVariant,
  type Column,
} from '../components';
import { useAsync } from '../lib/useAsync';
import { useQueryState } from '../lib/useQueryState';
import {
  migrationUsers as usersApi,
  reports as reportsApi,
  jobs as jobsApi,
  ApiError,
  describeError,
} from '../lib/api';
import { formatBytes, formatDuration, formatCount } from '../lib/format';
import type { Job, JobStatus, MigrationUser, PerUserReport } from '@shared/contracts';
import { jobsByUser, outcomeFor, summarize, worstStatus, type ReportSummary } from './migrationReports/summary';
import './MigrationReports.css';

type OutcomeFilter = 'all' | 'failed' | 'completed';
const OUTCOME_FILTERS: OutcomeFilter[] = ['all', 'failed', 'completed'];

export function MigrationReports() {
  const usersState = useAsync<MigrationUser[]>((s) => usersApi.list(s), []);
  const jobsState = useAsync<Job[]>((s) => jobsApi.list(s), []);
  const [selectedId, setSelectedId] = useQueryState('user');
  const [filter, setFilter] = useQueryState('q');
  const [rawShow, setShow] = useQueryState('show', 'all');
  const show: OutcomeFilter = (OUTCOME_FILTERS as string[]).includes(rawShow) ? (rawShow as OutcomeFilter) : 'all';

  const users = usersState.data ?? [];
  const jobs = jobsState.data;
  const worstByUser = useMemo(() => {
    const map = new Map<string, JobStatus | null>();
    if (!jobs) return map;
    const grouped = jobsByUser(jobs);
    for (const u of users) map.set(u.id, worstStatus(grouped.get(u.id) ?? []));
    return map;
  }, [users, jobs]);
  const summary = useMemo(() => (jobs ? summarize(users, jobs) : null), [users, jobs]);

  const needle = filter.trim().toLowerCase();
  const shown = users.filter((u) => {
    if (show !== 'all' && (!jobs || outcomeFor(worstByUser.get(u.id) ?? null) !== show)) return false;
    return (
      !needle ||
      u.sourceEmail.toLowerCase().includes(needle) ||
      (u.targetUpn ?? '').toLowerCase().includes(needle)
    );
  });
  const selectedExists = users.some((u) => u.id === selectedId);

  // Auto-select the first user once loaded (or when a stale ?user= is gone).
  useEffect(() => {
    if (users.length > 0 && (!selectedId || !selectedExists)) setSelectedId(users[0]!.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [users, selectedId, selectedExists]);

  return (
    <div className="section-gap rp">
      <PageHeader
        title="Reports"
        description="Outcomes for every user in the queue, with a per-workload breakdown you can export as CSV for handover or record-keeping."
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
          {describeError(usersState.error, 'EntraShift could not be reached.')}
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
        <>
          <SummaryCard
            summary={summary}
            loading={(usersState.loading && !usersState.data) || (jobsState.loading && !jobsState.data)}
            error={jobsState.error && !jobsState.data ? jobsState.error : null}
            onRetry={jobsState.reload}
          />

          <div className="rp-split">
            <Card
              title="Users"
              subtitle={users.length ? `${formatCount(users.length)} in the queue` : undefined}
              flush
              className="rp-users"
            >
              {usersState.loading && !usersState.data ? (
                <div className="rp-pad" aria-busy="true">
                  <span className="sr-only">Loading users…</span>
                  <div className="skeleton rp-skeleton-row" />
                  <div className="skeleton rp-skeleton-row" />
                </div>
              ) : (
                <>
                  <div className="rp-users__filters">
                    {users.length > 8 && (
                      <search className="rp-users__search">
                        <Input
                          type="search"
                          aria-label="Filter users"
                          placeholder="Filter users…"
                          value={filter}
                          onChange={(e) => setFilter(e.target.value)}
                          data-page-search
                        />
                      </search>
                    )}
                    {jobs && (
                      <Segmented<OutcomeFilter>
                        label="Show users"
                        value={show}
                        onChange={setShow}
                        options={[
                          { value: 'all', label: 'All', count: users.length },
                          { value: 'failed', label: 'Failed', count: summary?.failed ?? 0 },
                          { value: 'completed', label: 'Completed', count: summary?.completed ?? 0 },
                        ]}
                      />
                    )}
                  </div>
                  {shown.length === 0 ? (
                    <p className="text-sm muted rp-pad">
                      {needle ? `No users match “${filter}”.` : show === 'failed' ? 'No users have failed jobs.' : 'No users have completed yet.'}
                    </p>
                  ) : (
                    <ul aria-label="Migration users" className="rp-user-list">
                      {shown.map((u) => (
                        <li key={u.id}>
                          <button
                            type="button"
                            className="list-btn rp-user"
                            aria-current={selectedId === u.id ? 'true' : undefined}
                            onClick={() => setSelectedId(u.id)}
                            title={u.sourceEmail}
                          >
                            <span className="rp-user__email">{u.sourceEmail}</span>
                            {jobs && <UserStatus status={worstByUser.get(u.id) ?? null} />}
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
        </>
      )}
    </div>
  );
}

const TONE_CLASS: Record<BadgeVariant, string> = {
  neutral: 'rp-tone--neutral',
  info: 'rp-tone--info',
  success: 'rp-tone--success',
  warning: 'rp-tone--warning',
  error: 'rp-tone--error',
};

/** Worst job status as a quiet icon + label line under the user's address. */
function UserStatus({ status }: { status: JobStatus | null }) {
  if (status === null) {
    return (
      <span className={`rp-user__status ${TONE_CLASS.neutral}`}>
        <Icon icon={CircleDashed} size={14} />
        Not started
      </span>
    );
  }
  const meta = STATUS_META[status] ?? STATUS_META.failed;
  return (
    <span className={`rp-user__status ${TONE_CLASS[meta.variant]}`}>
      <Icon icon={meta.icon} size={14} />
      {meta.label}
    </span>
  );
}

function SummaryCard({
  summary,
  loading,
  error,
  onRetry,
}: {
  summary: ReportSummary | null;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  if (error) {
    return (
      <Banner
        tone="warning"
        title="Job outcomes unavailable"
        action={
          <Button variant="secondary" size="sm" leftIcon={RefreshCw} onClick={onRetry}>
            Retry
          </Button>
        }
      >
        {describeError(error, 'Jobs could not be loaded, so the summary and per-user status are hidden.')}
      </Banner>
    );
  }
  if (loading || !summary) {
    return (
      <Card title="Summary">
        <div aria-busy="true" className="rp-stats">
          <span className="sr-only">Loading summary…</span>
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="skeleton rp-skeleton-stat" />
          ))}
        </div>
      </Card>
    );
  }
  const of = `of ${formatCount(summary.users)} user${summary.users === 1 ? '' : 's'}`;
  return (
    <Card title="Summary">
      <dl className="rp-stats">
        <Stat label="Completed" value={formatCount(summary.completed)} sub={of} icon={CheckCircle2} tone={summary.completed ? 'success' : 'neutral'} />
        <Stat label="Failed" value={formatCount(summary.failed)} sub={of} icon={XCircle} tone={summary.failed ? 'error' : 'neutral'} />
        <Stat label="In progress" value={formatCount(summary.inProgress)} sub={of} icon={Play} tone="neutral" />
        <Stat label="Items processed" value={formatCount(summary.items)} sub="across all jobs" />
        <Stat label="Data moved" value={formatBytes(summary.bytes)} sub="across all jobs" />
      </dl>
      {summary.errorClasses.length > 0 && (
        <div className="rp-classes">
          <h3 className="rp-classes__title">Failure classes</h3>
          <ul className="rp-classes__list" aria-label="Failure classes of failed jobs">
            {summary.errorClasses.slice(0, 6).map((c) => (
              <li key={c.errorClass}>
                <span className="mono">{c.errorClass}</span>
                <span className="muted tabular-nums">
                  {' '}
                  · {formatCount(c.jobs)} job{c.jobs === 1 ? '' : 's'}
                </span>
              </li>
            ))}
            {summary.errorClasses.length > 6 && (
              <li className="muted">+{summary.errorClasses.length - 6} more</li>
            )}
          </ul>
        </div>
      )}
    </Card>
  );
}

function Stat({
  label,
  value,
  sub,
  icon,
  tone = 'neutral',
}: {
  label: string;
  value: string;
  sub: string;
  icon?: typeof CheckCircle2;
  tone?: BadgeVariant;
}) {
  return (
    <div className={`rp-stat ${TONE_CLASS[tone]}`} data-tone={tone}>
      <dt className="rp-stat__label">
        {icon && <Icon icon={icon} size={16} />}
        {label}
      </dt>
      <dd className="rp-stat__value">
        <span className="tabular-nums">{value}</span>
        <span className="rp-stat__sub">{sub}</span>
      </dd>
    </div>
  );
}

/** A count with its state icon; zero is neutral (no state colour). */
function CountCell({ n, icon, tone }: { n: number; icon: typeof CheckCircle2; tone: BadgeVariant }) {
  return (
    <span className={`rp-count ${TONE_CLASS[n ? tone : 'neutral']}`}>
      <Icon icon={icon} size={14} />
      {formatCount(n)}
    </span>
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
          <div className="skeleton rp-skeleton-title" />
          <div className="skeleton rp-skeleton-block" />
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
            : describeError(error, 'EntraShift could not be reached.')}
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
      align: 'end',
      sortValue: (w) => w.itemsSucceeded,
      cell: (w) => <CountCell n={w.itemsSucceeded} icon={CheckCircle2} tone="success" />,
    },
    {
      key: 'skipped',
      header: 'Skipped',
      align: 'end',
      sortValue: (w) => w.itemsSkipped,
      cell: (w) => <CountCell n={w.itemsSkipped} icon={MinusCircle} tone="warning" />,
    },
    {
      key: 'failed',
      header: 'Failed',
      align: 'end',
      sortValue: (w) => w.itemsFailed,
      cell: (w) => <CountCell n={w.itemsFailed} icon={XCircle} tone="error" />,
    },
    { key: 'bytes', header: 'Volume', align: 'end', sortValue: (w) => w.bytes, cell: (w) => formatBytes(w.bytes) },
    {
      key: 'duration',
      header: 'Duration',
      align: 'end',
      sortValue: (w) => w.durationSec,
      cell: (w) => formatDuration(w.durationSec),
    },
    {
      key: 'delta',
      header: 'Delta passes',
      align: 'end',
      sortValue: (w) => w.deltaPasses,
      cell: (w) => formatCount(w.deltaPasses),
    },
  ];

  return (
    <Card
      title={data.sourceEmail}
      subtitle={
        <span className="rp-target">
          → {data.targetUpn || <span className="muted">Target not resolved</span>}
        </span>
      }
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
      <div className="row gap-3 wrap rp-totals">
        <Badge variant={totals.succeeded ? 'success' : 'neutral'} icon={CheckCircle2}>
          {formatCount(totals.succeeded)} succeeded
        </Badge>
        <Badge variant={totals.skipped ? 'warning' : 'neutral'} icon={MinusCircle}>
          {formatCount(totals.skipped)} skipped
        </Badge>
        <Badge variant={totals.failed ? 'error' : 'neutral'} icon={XCircle}>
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
      <p className="panel-note rp-note">
        Skipped and failed items are logged individually (item ID, folder path, error
        class) and never fail the whole job. Version history is not migrated (latest
        version only).
      </p>
    </Card>
  );
}
