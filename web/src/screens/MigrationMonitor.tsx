/**
 * Screen 6 — Migration Monitor (branding §8.6, SoW Phase 4).
 *
 * A dense grid, one row per job: user, workload, status, a state-coloured
 * progress bar, phase, last update and row actions. Failures carry their
 * error in an expandable detail row and are grouped once in a "Needs
 * attention" card; throttled and paused jobs show as toolbar chips. Rows can
 * be selected for bulk Retry / Cancel, which call the per-job endpoints one
 * at a time and report the result per job.
 *
 * State is polled (no websockets) at `max(30s, minPollIntervalSec)`; actions
 * refresh immediately. Between polls the screen announces one sentence of
 * what changed ("2 jobs completed, 1 failed since the last refresh") in its
 * visually hidden status region; progress itself is never announced.
 *
 * Views (Active / Needs attention / Completed / All), workload and text
 * filters are synced to the URL (?view=&workload=&q=) so a filtered view can
 * be shared or bookmarked. The grid pages client-side at 50 rows.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Activity, Ban, Gauge, GitCompareArrows, Pause, RotateCcw, X } from 'lucide-react';
import {
  Badge,
  Banner,
  Button,
  ButtonLink,
  Card,
  ConfirmModal,
  DataGrid,
  EmptyState,
  Freshness,
  Input,
  PageHeader,
  ProgressBar,
  STATUS_META,
  Segmented,
  StatusBadge,
  Time,
  WorkloadPill,
  progressToneFor,
  statusRemediation,
  useNow,
  useToast,
  type Column,
} from '../components';
import { jobs as jobsApi, ApiError, describeError } from '../lib/api';
import { usePoll, getPollIntervalMs } from '../lib/usePoll';
import { useQueryState, useSetQuery } from '../lib/useQueryState';
import { formatDateTimeUtc, toPercent } from '../lib/format';
import type { Job, Workload } from '@shared/contracts';
import {
  FAILED,
  canCancel,
  canDelta,
  canRetry,
  compareJobs,
  deltaReady,
  describeStatusChanges,
  jobInView,
  pageCount,
  pageSlice,
  parseView,
  plural,
  progressText,
  runBulk,
  snapshot,
  statusPhase,
  type AttentionGroup,
  type BulkKind,
  type BulkOutcome,
  type MonitorView,
  type StatusSnapshot,
  attentionGroups,
} from './monitor/jobModel';
import { AttentionPanel } from './monitor/AttentionPanel';
import { BulkResult, bulkSummaryTitle } from './monitor/BulkResult';
import { Pagination } from './monitor/Pagination';
import './MigrationMonitor.css';

// Re-exported for existing callers/tests.
export { RETRYABLE, FAILED, jobInView } from './monitor/jobModel';
export type { MonitorView } from './monitor/jobModel';

interface BulkRequest {
  kind: BulkKind;
  jobs: Job[];
  title: string;
  /** Extra sentence for the confirmation (e.g. what is skipped). */
  note?: ReactNode;
}

const whoOf = (job: Job) => `${job.workload} job for ${job.sourceEmail}`;

export function MigrationMonitor() {
  const toast = useToast();
  const now = useNow();
  const jobsPoll = usePoll<Job[]>((s) => jobsApi.list(s));
  const [cancelTarget, setCancelTarget] = useState<Job | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [bulk, setBulk] = useState<BulkRequest | null>(null);
  const [bulkRunning, setBulkRunning] = useState(false);
  const [outcome, setOutcome] = useState<BulkOutcome | null>(null);
  const [page, setPage] = useState(1);
  const [announcement, setAnnouncement] = useState('');

  const [rawView, setView] = useQueryState('view', 'active');
  const [workloadFilter, setWorkloadFilter] = useQueryState('workload', 'all');
  const [search, setSearch] = useQueryState('q');
  const setQuery = useSetQuery();
  const view: MonitorView = parseView(rawView);

  const jobs = useMemo(() => jobsPoll.data ?? [], [jobsPoll.data]);
  const loaded = jobsPoll.data !== null;
  const loading = jobsPoll.loading && !loaded;

  const counts = useMemo(() => {
    const c: Record<MonitorView, number> = { active: 0, attention: 0, completed: 0, all: jobs.length };
    for (const j of jobs) {
      if (jobInView(j, 'active')) c.active += 1;
      if (jobInView(j, 'attention')) c.attention += 1;
      if (jobInView(j, 'completed')) c.completed += 1;
    }
    return c;
  }, [jobs]);

  const needle = search.trim().toLowerCase();
  const visible = useMemo(
    () =>
      jobs
        .filter(
          (j) =>
            jobInView(j, view) &&
            (workloadFilter === 'all' || j.workload === workloadFilter) &&
            (!needle ||
              j.sourceEmail.toLowerCase().includes(needle) ||
              (j.targetUpn ?? '').toLowerCase().includes(needle) ||
              (j.errorClass ?? '').toLowerCase().includes(needle)),
        )
        .sort(compareJobs),
    [jobs, view, workloadFilter, needle],
  );

  // Pagination: back to page 1 whenever the filters change; clamp when rows disappear.
  useEffect(() => setPage(1), [view, workloadFilter, needle]);
  const pages = pageCount(visible.length);
  const currentPage = Math.min(page, pages);
  const pageRows = useMemo(() => pageSlice(visible, currentPage), [visible, currentPage]);

  const throttled = useMemo(() => jobs.filter((j) => j.status === 'backing_off').length, [jobs]);
  const paused = useMemo(() => jobs.filter((j) => j.status === 'paused').length, [jobs]);
  // Bulk retry covers failures only: a cancelled job was stopped on purpose and is retried one by one.
  const failedJobs = useMemo(() => jobs.filter((j) => FAILED.has(j.status)), [jobs]);
  const groups = useMemo(() => attentionGroups(jobs), [jobs]);

  // ---- Screen-reader summary -------------------------------------------
  // Filters: "Showing 4 of 12 jobs." Polls: one sentence of what changed.
  const countsRef = useRef({ shown: 0, total: 0 });
  countsRef.current = { shown: visible.length, total: jobs.length };
  useEffect(() => {
    if (!loaded) return;
    setAnnouncement(`Showing ${countsRef.current.shown} of ${plural(countsRef.current.total, 'job')}.`);
  }, [loaded, view, workloadFilter, needle]);

  const lastSnapshot = useRef<StatusSnapshot | null>(null);
  useEffect(() => {
    if (!jobsPoll.data) return;
    const change = describeStatusChanges(lastSnapshot.current, jobsPoll.data);
    lastSnapshot.current = snapshot(jobsPoll.data);
    if (change) setAnnouncement(change);
    // Drop selections for jobs that no longer exist.
    const ids = new Set(jobsPoll.data.map((j) => j.id));
    setSelected((prev) => {
      const next = [...prev].filter((id) => ids.has(id));
      return next.length === prev.size ? prev : new Set(next);
    });
  }, [jobsPoll.data]);

  // ---- Actions ---------------------------------------------------------
  const setJobBusy = useCallback(
    (id: string, on: boolean) =>
      setBusy((prev) => {
        const next = new Set(prev);
        if (on) next.add(id);
        else next.delete(id);
        return next;
      }),
    [],
  );

  const runAction = async (
    job: Job,
    action: (id: string) => Promise<unknown>,
    ok: string,
    failTitle: string,
  ): Promise<boolean> => {
    setJobBusy(job.id, true);
    try {
      await action(job.id);
      toast.success(ok);
      jobsPoll.refresh();
      return true;
    } catch (e) {
      toast.error(describeError(e, `${failTitle}.`), failTitle);
      if (e instanceof ApiError && (e.code === 'conflict' || e.code === 'not_found')) jobsPoll.refresh();
      return false;
    } finally {
      setJobBusy(job.id, false);
    }
  };

  const doCancel = async () => {
    const job = cancelTarget;
    if (!job) return;
    const ok = await runAction(job, jobsApi.cancel, 'Cancellation requested.', 'Cancel failed');
    if (ok) setCancelTarget(null);
  };

  const runBulkRequest = async () => {
    if (!bulk) return;
    setBulkRunning(true);
    const result = await runBulk(bulk.kind, bulk.jobs, bulk.kind === 'retry' ? jobsApi.retry : jobsApi.cancel, {
      onStart: (j) => setJobBusy(j.id, true),
      onDone: (j) => setJobBusy(j.id, false),
    });
    setBulkRunning(false);
    setBulk(null);
    setOutcome(result);
    // Keep what did not go through selected, so it can be acted on again.
    const done = new Set(result.succeeded.map((j) => j.id));
    setSelected((prev) => new Set([...prev].filter((id) => !done.has(id))));
    const bad = result.failed.length + result.skipped.length;
    setAnnouncement(`${bulkSummaryTitle(result)}.${bad ? ` ${plural(bad, 'job')} did not go through.` : ''}`);
    jobsPoll.refresh();
  };

  const selectedJobs = useMemo(() => jobs.filter((j) => selected.has(j.id)), [jobs, selected]);
  const selectedRetry = selectedJobs.filter(canRetry);
  const selectedCancel = selectedJobs.filter(canCancel);

  const requestSelected = (kind: BulkKind) => {
    const targets = kind === 'retry' ? selectedRetry : selectedCancel;
    const left = selectedJobs.length - targets.length;
    setBulk({
      kind,
      jobs: targets,
      title: kind === 'retry' ? 'Retry selected jobs' : 'Cancel selected jobs',
      note: left
        ? `${plural(left, 'selected job')} can’t be ${kind === 'retry' ? 'retried' : 'cancelled'} in ${left === 1 ? 'its' : 'their'} current state and ${left === 1 ? 'is' : 'are'} skipped.`
        : undefined,
    });
  };

  const requestGroup = (g: AttentionGroup) =>
    setBulk({ kind: 'retry', jobs: g.jobs, title: `Retry “${STATUS_META[g.status].label}” jobs` });

  const filtersActive = view !== 'active' || workloadFilter !== 'all' || Boolean(needle);
  const busyAny = bulkRunning || busy.size > 0;

  // ---- Grid --------------------------------------------------------------
  const columns: Column<Job>[] = [
    {
      key: 'user',
      header: 'User',
      cell: (j) => (
        <div className="monitor-user">
          <span className="monitor-user__source" title={j.sourceEmail}>
            {j.sourceEmail}
          </span>
          <span className="monitor-user__target" title={j.targetUpn}>
            <span aria-hidden="true">→ </span>
            <span className="sr-only">to </span>
            {j.targetUpn}
          </span>
        </div>
      ),
    },
    {
      key: 'workload',
      header: 'Workload',
      cell: (j) => <WorkloadPill workload={j.workload} active />,
    },
    {
      key: 'status',
      header: 'Status',
      cell: (j) => (
        <div className="monitor-status">
          <StatusBadge status={j.status} />
          {deltaReady(j) && (
            <Badge variant="neutral" icon={GitCompareArrows}>
              Delta ready
            </Badge>
          )}
        </div>
      ),
    },
    {
      key: 'progress',
      header: 'Progress',
      cell: (j) => {
        const text = progressText(j);
        return (
          <div className="monitor-progress">
            <ProgressBar
              percent={toPercent(j.progressCurrent, j.progressTotal)}
              total={j.progressTotal}
              tone={progressToneFor(j.status)}
              meta={false}
              label={`${j.workload} migration for ${j.sourceEmail}`}
              className="monitor-progress__bar"
            />
            <span className="monitor-progress__text tabular-nums">{text || '—'}</span>
          </div>
        );
      },
    },
    {
      key: 'phase',
      header: 'Phase',
      cell: (j) => {
        if (FAILED.has(j.status) && j.errorClass) {
          return (
            <span className="monitor-phase monitor-phase--error mono" title={j.errorDetail ?? j.errorClass}>
              {j.errorClass}
            </span>
          );
        }
        const phase = j.phaseText ?? statusPhase(j.status);
        return (
          <span className="monitor-phase" title={phase}>
            {phase}
          </span>
        );
      },
    },
    {
      key: 'updated',
      header: 'Updated',
      cell: (j) => <Time value={j.updatedAt} now={now} className="monitor-updated" />,
    },
    {
      key: 'actions',
      header: <span className="sr-only">Actions</span>,
      actions: true,
      cell: (j) => {
        const isBusy = busy.has(j.id);
        const who = whoOf(j);
        return (
          <div className="monitor-actions">
            {canDelta(j) && (
              <Button
                variant="ghost"
                size="sm"
                leftIcon={GitCompareArrows}
                disabled={isBusy || bulkRunning}
                onClick={() => void runAction(j, jobsApi.delta, 'Delta pass queued.', 'Could not queue delta pass')}
                aria-label={`Queue delta pass: ${who}`}
              >
                Delta
              </Button>
            )}
            {canRetry(j) && (
              <Button
                variant="ghost"
                size="sm"
                leftIcon={RotateCcw}
                loading={isBusy}
                loadingLabel="Retrying…"
                disabled={bulkRunning && !isBusy}
                onClick={() =>
                  void runAction(
                    j,
                    jobsApi.retry,
                    j.status === 'cancelled' ? 'Job re-dispatched; it resumes from its checkpoint.' : 'Job re-dispatched.',
                    'Retry failed',
                  )
                }
                aria-label={`Retry ${who}`}
              >
                Retry
              </Button>
            )}
            {canCancel(j) && (
              <Button
                variant="danger-ghost"
                size="sm"
                leftIcon={Ban}
                disabled={isBusy || bulkRunning}
                onClick={() => setCancelTarget(j)}
                aria-label={`Cancel ${who}`}
              >
                Cancel
              </Button>
            )}
          </div>
        );
      },
    },
  ];

  const bulkCount = bulk?.jobs.length ?? 0;

  return (
    <div className="section-gap monitor">
      <PageHeader
        title="Migration Monitor"
        description="Live status for every migration job. Item-level failures are logged and skipped; they don’t fail the job."
        actions={
          <Freshness
            lastUpdated={jobsPoll.lastUpdated}
            stale={Boolean(jobsPoll.error)}
            settled={jobsPoll.settled}
            intervalSec={Math.round(getPollIntervalMs() / 1000)}
            onRefresh={jobsPoll.refresh}
          />
        }
      />

      {/* The one page banner: nothing to show because jobs could not load. */}
      {jobsPoll.error != null && !loaded && (
        <Banner tone="error" title="Couldn’t load migration jobs">
          {describeError(jobsPoll.error, 'Job status could not be loaded.')} The monitor keeps
          trying automatically.
        </Banner>
      )}

      <AttentionPanel groups={groups} onRetryGroup={requestGroup} busy={busyAny} />

      {jobs.length > 0 && (
        <div className="toolbar monitor-toolbar">
          <Segmented<MonitorView>
            label="Job view"
            value={view}
            onChange={(v) => setView(v)}
            options={[
              { value: 'active', label: 'Active', count: counts.active },
              { value: 'attention', label: 'Needs attention', count: counts.attention },
              { value: 'completed', label: 'Completed', count: counts.completed },
              { value: 'all', label: 'All', count: counts.all },
            ]}
          />
          <select
            className="select"
            aria-label="Filter by workload"
            value={workloadFilter}
            onChange={(e) => setWorkloadFilter(e.target.value)}
          >
            <option value="all">All workloads</option>
            <option value={'exchange' satisfies Workload}>Exchange</option>
            <option value={'onedrive' satisfies Workload}>OneDrive</option>
          </select>
          <div className="monitor-search" role="search">
            <Input
              type="search"
              data-page-search=""
              aria-label="Filter jobs by user or error class"
              placeholder="Filter by user or error…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          {filtersActive && (
            <Button variant="ghost" size="sm" leftIcon={X} onClick={() => setQuery({ view: null, workload: null, q: null })}>
              Reset
            </Button>
          )}
          {throttled > 0 && (
            <span
              className="monitor-chip"
              title="Microsoft 365 is rate-limiting these jobs. They slow down and recover on their own."
            >
              <Badge variant="warning" icon={Gauge}>
                {throttled} throttled
              </Badge>
              <span className="sr-only">
                : Microsoft 365 is rate-limiting {throttled === 1 ? 'this job' : 'these jobs'}; no action needed.
              </span>
            </span>
          )}
          {paused > 0 && (
            <span
              className="monitor-chip"
              title="Paused to stay within today's usage limit. Resumes when usage drops or at 00:00 UTC."
            >
              <Badge variant="warning" icon={Pause}>
                {paused} paused
              </Badge>
              <span className="sr-only">
                : paused to stay within today’s usage limit; {paused === 1 ? 'it resumes' : 'they resume'} automatically.
              </span>
            </span>
          )}
          <div className="grow" />
          {failedJobs.length > 0 && (
            <Button
              variant="secondary"
              leftIcon={RotateCcw}
              disabled={busyAny}
              onClick={() =>
                setBulk({
                  kind: 'retry',
                  jobs: failedJobs,
                  title: 'Retry all failed jobs',
                  note: 'Cancelled jobs are not included.',
                })
              }
            >
              Retry all failed ({failedJobs.length})
            </Button>
          )}
        </div>
      )}

      {outcome && <BulkResult outcome={outcome} onClose={() => setOutcome(null)} />}

      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>

      {loading ? (
        <Card flush>
          <DataGrid columns={columns} rows={[]} rowKey={(j) => j.id} loading skeletonRows={5} caption="Loading migration jobs" />
        </Card>
      ) : jobs.length === 0 ? (
        <Card>
          <EmptyState
            icon={Activity}
            message={
              jobsPoll.error
                ? 'Job status is unavailable until EntraShift can be reached again.'
                : 'No migration jobs yet. Queue jobs from Mapping & Provisioning to see live progress here.'
            }
            action={
              <ButtonLink to="/mapping" variant="primary">
                Go to Mapping
              </ButtonLink>
            }
          />
        </Card>
      ) : visible.length === 0 ? (
        <Card>
          <EmptyState
            icon={Activity}
            message={
              view === 'attention' && !needle && workloadFilter === 'all'
                ? 'Nothing needs attention. No failed, throttled or paused jobs.'
                : 'No jobs match the current view and filters.'
            }
            action={
              <Button variant="secondary" onClick={() => setQuery({ view: 'all', workload: null, q: null })}>
                Show all jobs
              </Button>
            }
          />
        </Card>
      ) : (
        <Card flush className="monitor-grid-card">
          {selected.size > 0 && (
            <div className="bulk-bar" role="status">
              <span className="bulk-bar__count">{selected.size} selected</span>
              <Button
                variant="ghost"
                size="sm"
                leftIcon={RotateCcw}
                disabled={selectedRetry.length === 0 || busyAny}
                onClick={() => requestSelected('retry')}
              >
                Retry selected ({selectedRetry.length})
              </Button>
              <Button
                variant="danger-ghost"
                size="sm"
                leftIcon={Ban}
                disabled={selectedCancel.length === 0 || busyAny}
                onClick={() => requestSelected('cancel')}
              >
                Cancel selected ({selectedCancel.length})
              </Button>
              <Button variant="ghost" size="sm" leftIcon={X} onClick={() => setSelected(new Set())}>
                Clear selection
              </Button>
            </div>
          )}
          <DataGrid
            columns={columns}
            rows={pageRows}
            rowKey={(j) => j.id}
            caption="Migration jobs"
            selection={{
              selected,
              onChange: setSelected,
              isSelectable: (j) => canRetry(j) || canCancel(j),
              rowLabel: (j) => whoOf(j),
            }}
            renderExpanded={(j) => (j.errorDetail || j.errorClass ? <ErrorDetail job={j} /> : null)}
            expandLabel={(j) => `Error details: ${whoOf(j)}`}
          />
          <Pagination page={currentPage} total={visible.length} onPage={setPage} />
        </Card>
      )}

      <ConfirmModal
        open={Boolean(cancelTarget)}
        onClose={() => setCancelTarget(null)}
        onConfirm={doCancel}
        loading={Boolean(cancelTarget) && busy.has(cancelTarget!.id)}
        title="Cancel migration job"
        confirmLabel="Cancel job"
        dismissLabel="Keep running"
        consequence={
          <>
            Cancelling the <strong>{cancelTarget?.workload}</strong> job for{' '}
            <strong>{cancelTarget?.sourceEmail}</strong> stops it at the engine&apos;s next
            check. Items already copied stay in the destination. You can retry a cancelled job
            later; it resumes from its last checkpoint.
          </>
        }
      />

      <ConfirmModal
        open={bulk?.kind === 'retry'}
        onClose={() => setBulk(null)}
        onConfirm={runBulkRequest}
        loading={bulkRunning}
        destructive={false}
        title={bulk?.title ?? 'Retry jobs'}
        confirmLabel={`Retry ${plural(bulkCount, 'job')}`}
        consequence={
          <>
            Re-dispatches <strong>{plural(bulkCount, 'job')}</strong>; each resumes from its last
            checkpoint. {bulk?.note} Fix the cause first: jobs that failed with{' '}
            <em>auth expired</em> or <em>permission revoked</em> fail again until the tenant
            connection is repaired. Each retry counts toward today&apos;s usage limit.
          </>
        }
      />

      <ConfirmModal
        open={bulk?.kind === 'cancel'}
        onClose={() => setBulk(null)}
        onConfirm={runBulkRequest}
        loading={bulkRunning}
        title={bulk?.title ?? 'Cancel jobs'}
        confirmLabel={`Cancel ${plural(bulkCount, 'job')}`}
        dismissLabel="Keep running"
        consequence={
          <>
            Stops <strong>{plural(bulkCount, 'job')}</strong> at the engine&apos;s next check.{' '}
            {bulk?.note} Items already copied stay in the destination. You can retry cancelled
            jobs later; each resumes from its last checkpoint.
          </>
        }
      />
    </div>
  );
}

/** Expanded row: the job's error, what to do about it, and when it happened. */
function ErrorDetail({ job }: { job: Job }) {
  const hint = statusRemediation(job.status);
  return (
    <dl className="monitor-detail">
      {job.errorClass && (
        <>
          <dt>Error</dt>
          <dd className="mono">{job.errorClass}</dd>
        </>
      )}
      {job.errorDetail && (
        <>
          <dt>Detail</dt>
          <dd className="mono monitor-detail__text">{job.errorDetail}</dd>
        </>
      )}
      {hint && (
        <>
          <dt>What to do</dt>
          <dd>{hint}</dd>
        </>
      )}
      <dt>Attempts</dt>
      <dd className="tabular-nums">{job.attempts}</dd>
      <dt>Last update</dt>
      <dd className="tabular-nums">{formatDateTimeUtc(job.updatedAt)}</dd>
    </dl>
  );
}
