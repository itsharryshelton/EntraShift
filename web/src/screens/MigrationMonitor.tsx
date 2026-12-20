/**
 * Screen 6 — Migration Monitor (branding §8.6, SoW Phase 4).
 *
 * Per-user job rows with phase text + progress bars (§5.3), delta-pass badges,
 * an Amber throttle-state indicator when the engine is backing off, and
 * cancel/retry/delta actions. State is POLLED from D1 (no websockets) at the
 * configured floor — `max(30s, minPollIntervalSec)` — to respect the
 * Cloudflare Free Tier (SoW §1.1); all progress flows through D1, never back
 * through Queues. Actions refresh immediately so the engineer sees the result.
 *
 * Views (Active / Needs attention / Completed / All), workload and text
 * filters are synced to the URL (?view=&workload=&q=) so a filtered view can
 * be shared or bookmarked.
 */
import { useMemo, useState } from 'react';
import {
  Activity,
  Ban,
  RefreshCw,
  Gauge,
  GitCompareArrows,
  CircleSlash,
  X,
  RotateCcw,
} from 'lucide-react';
import {
  Card,
  PageHeader,
  Button,
  ButtonLink,
  Badge,
  StatusBadge,
  statusRemediation,
  ProgressBar,
  progressToneFor,
  Banner,
  ConfirmModal,
  WorkloadPill,
  EmptyState,
  Icon,
  Input,
  Freshness,
  Segmented,
  useToast,
} from '../components';
import { jobs as jobsApi, ApiError, describeError } from '../lib/api';
import { usePoll, getPollIntervalMs } from '../lib/usePoll';
import { useQueryState, useSetQuery } from '../lib/useQueryState';
import { formatRelative, toPercent } from '../lib/format';
import {
  FAILURE_STATUSES,
  RETRYABLE_STATUSES,
  TERMINAL_STATUSES,
  type Job,
  type JobStatus,
  type Workload,
} from '@shared/contracts';

const TERMINAL = new Set<JobStatus>(TERMINAL_STATUSES);
/** States the Worker's retry endpoint accepts: failures + cancelled (shared contract). */
export const RETRYABLE = new Set<JobStatus>(RETRYABLE_STATUSES);
/** Failure states: ranked first, shown with their error, and the scope of "Retry all failed". */
export const FAILED = new Set<JobStatus>(FAILURE_STATUSES);
const DELTA_ELIGIBLE = new Set<JobStatus>(['completed', 'delta_pending']);
const ATTENTION = new Set<JobStatus>([
  'auth_expired',
  'permission_revoked',
  'quota_exceeded',
  'failed',
  'backing_off',
  'paused',
]);

export type MonitorView = 'active' | 'attention' | 'completed' | 'all';
const VIEWS: MonitorView[] = ['active', 'attention', 'completed', 'all'];

export function jobInView(job: Job, view: MonitorView): boolean {
  switch (view) {
    case 'active':
      return !TERMINAL.has(job.status);
    case 'attention':
      return ATTENTION.has(job.status);
    case 'completed':
      return job.status === 'completed';
    default:
      return true;
  }
}

/** Sort: needs-attention first, then running, then by most recently updated. */
function rank(j: Job): number {
  if (FAILED.has(j.status)) return 0;
  if (j.status === 'backing_off' || j.status === 'paused') return 1;
  if (!TERMINAL.has(j.status)) return 2;
  return 3;
}

export function MigrationMonitor() {
  const toast = useToast();
  const jobsPoll = usePoll<Job[]>((s) => jobsApi.list(s));
  const [cancelTarget, setCancelTarget] = useState<Job | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [confirmRetryAll, setConfirmRetryAll] = useState(false);
  const [retryingAll, setRetryingAll] = useState(false);

  // Legacy links used ?view=failed; treat it as "needs attention".
  const [rawView, setView] = useQueryState('view', 'active');
  const [workloadFilter, setWorkloadFilter] = useQueryState('workload', 'all');
  const [search, setSearch] = useQueryState('q');
  const setQuery = useSetQuery();
  const view: MonitorView =
    rawView === 'failed' ? 'attention' : (VIEWS as string[]).includes(rawView) ? (rawView as MonitorView) : 'active';

  const jobs = jobsPoll.data ?? [];
  const loading = jobsPoll.loading && !jobsPoll.data;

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
        .sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt)),
    [jobs, view, workloadFilter, needle],
  );

  const throttled = jobs.filter((j) => j.status === 'backing_off');
  const paused = jobs.filter((j) => j.status === 'paused');
  // Bulk retry covers failures only: a cancelled job was stopped on purpose and is retried one by one.
  const retryable = jobs.filter((j) => FAILED.has(j.status));

  // One remediation banner per failure state (not per job).
  const remediation = useMemo(() => {
    const groups = new Map<JobStatus, Job[]>();
    for (const j of jobs) {
      if (statusRemediation(j.status) == null) continue;
      groups.set(j.status, [...(groups.get(j.status) ?? []), j]);
    }
    return [...groups.entries()];
  }, [jobs]);

  const setJobBusy = (id: string, on: boolean) =>
    setBusy((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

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
    const ok = await runAction(job, jobsApi.cancel, 'Job cancellation requested.', 'Cancel failed');
    if (ok) setCancelTarget(null);
  };

  const retryAll = async () => {
    setRetryingAll(true);
    let ok = 0;
    let failed = 0;
    for (const job of retryable) {
      setJobBusy(job.id, true);
      try {
        await jobsApi.retry(job.id);
        ok += 1;
      } catch (e) {
        failed += 1;
        if (e instanceof ApiError && ['budget_exhausted', 'rate_limited', 'unauthorized', 'forbidden'].includes(e.code)) {
          toast.error(describeError(e), 'Bulk retry stopped');
          setJobBusy(job.id, false);
          break;
        }
      } finally {
        setJobBusy(job.id, false);
      }
    }
    setRetryingAll(false);
    setConfirmRetryAll(false);
    if (ok) toast.success(`${ok} job${ok === 1 ? '' : 's'} re-dispatched.`);
    if (failed) toast.error(`${failed} job${failed === 1 ? '' : 's'} could not be retried.`, 'Some retries failed');
    jobsPoll.refresh();
  };

  const filtersActive = view !== 'active' || workloadFilter !== 'all' || Boolean(needle);

  return (
    <div className="section-gap">
      <PageHeader
        title="Migration Monitor"
        description="Live per-user job state, polled from D1. Item-level failures are skipped and logged; they never fail the whole mailbox job."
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

      {jobsPoll.error != null && !jobsPoll.data && (
        <Banner tone="error" title="Control plane unreachable">
          {describeError(jobsPoll.error, 'Job state could not be loaded.')} The monitor
          keeps retrying automatically.
        </Banner>
      )}

      {throttled.length > 0 && (
        <Banner tone="warning" title={`Engine backing off on ${throttled.length} job${throttled.length === 1 ? '' : 's'}`}>
          Microsoft Graph is throttling the migration. The engine is honouring
          Retry-After and self-reducing concurrency. Throughput is temporarily
          reduced — no action needed.
        </Banner>
      )}

      {paused.length > 0 && (
        <Banner tone="warning" title={`${paused.length} job${paused.length === 1 ? ' is' : 's are'} paused by the budget governor`}>
          Non-essential work is paused to stay inside the Cloudflare Free Tier. Jobs
          resume automatically when usage drops or the counters reset at 00:00 UTC.
        </Banner>
      )}

      {remediation.map(([status, group]) => (
        <Banner
          key={status}
          tone="error"
          title={`${group.length} job${group.length === 1 ? '' : 's'}: ${status.replace(/_/g, ' ')}`}
          action={
            status === 'auth_expired' || status === 'permission_revoked' ? (
              <ButtonLink to="/tenants" variant="secondary" size="sm">
                Tenant Connections
              </ButtonLink>
            ) : undefined
          }
        >
          {statusRemediation(status)}
          <span className="text-xs muted" style={{ display: 'block', marginTop: 'var(--space-1)' }}>
            {group.slice(0, 3).map((j) => j.sourceEmail).join(', ')}
            {group.length > 3 ? ` and ${group.length - 3} more` : ''}
          </span>
        </Banner>
      ))}

      {jobs.length > 0 && (
        <div className="toolbar" style={{ marginBottom: 0 }}>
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
          <div style={{ width: 260 }} role="search">
            <Input
              type="search"
              aria-label="Filter jobs by user or error class"
              placeholder="Filter by user or error…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          {filtersActive && (
            <Button
              variant="ghost"
              size="sm"
              leftIcon={X}
              onClick={() => setQuery({ view: null, workload: null, q: null })}
            >
              Reset
            </Button>
          )}
          <div className="grow" />
          {retryable.length > 0 && (
            <Button
              variant="secondary"
              leftIcon={RotateCcw}
              onClick={() => setConfirmRetryAll(true)}
              disabled={retryingAll}
            >
              Retry all failed ({retryable.length})
            </Button>
          )}
        </div>
      )}

      <p className="sr-only" aria-live="polite">
        {loading ? '' : `Showing ${visible.length} of ${jobs.length} jobs.`}
      </p>

      {loading ? (
        <div className="grid-cards" style={{ gap: 'var(--space-4)' }} aria-busy="true">
          <span className="sr-only">Loading jobs…</span>
          {Array.from({ length: 4 }).map((_, i) => (
            <Card key={i}>
              <div className="skeleton" style={{ height: 60 }} aria-hidden="true" />
            </Card>
          ))}
        </div>
      ) : jobs.length === 0 ? (
        <Card>
          <EmptyState
            icon={Activity}
            message={
              jobsPoll.error
                ? 'Job state is unavailable while the control plane is unreachable.'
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
        <ul className="grid-cards" style={{ gap: 'var(--space-4)', listStyle: 'none', padding: 0 }} aria-label="Migration jobs">
          {visible.map((job) => (
            <li key={job.id}>
              <JobRow
                job={job}
                busy={busy.has(job.id)}
                onCancel={() => setCancelTarget(job)}
                onRetry={() =>
                  void runAction(
                    job,
                    jobsApi.retry,
                    job.status === 'cancelled' ? 'Job re-dispatched; it resumes from its checkpoint.' : 'Job re-dispatched.',
                    'Retry failed',
                  )
                }
                onDelta={() => void runAction(job, jobsApi.delta, 'Delta pass queued.', 'Could not queue delta pass')}
              />
            </li>
          ))}
        </ul>
      )}

      <ConfirmModal
        open={Boolean(cancelTarget)}
        onClose={() => setCancelTarget(null)}
        onConfirm={doCancel}
        loading={Boolean(cancelTarget) && busy.has(cancelTarget!.id)}
        title="Cancel migration job"
        confirmLabel="Cancel job"
        consequence={
          <>
            Cancelling the <strong>{cancelTarget?.workload}</strong> job for{' '}
            <strong>{cancelTarget?.sourceEmail}</strong> stops the current pass at the
            engine&apos;s next poll. Items already migrated stay in the destination.
            You can retry a cancelled job later; it resumes from its last checkpoint.
          </>
        }
      />

      <ConfirmModal
        open={confirmRetryAll}
        onClose={() => setConfirmRetryAll(false)}
        onConfirm={retryAll}
        loading={retryingAll}
        destructive={false}
        title="Retry all failed jobs"
        confirmLabel={`Retry ${retryable.length} job${retryable.length === 1 ? '' : 's'}`}
        consequence={
          <>
            Re-dispatches <strong>{retryable.length}</strong> failed job
            {retryable.length === 1 ? '' : 's'}; each resumes from its last checkpoint.
            Cancelled jobs are not included. Fix the cause first —
            jobs failing with <em>auth expired</em> or <em>permission revoked</em> will
            fail again until the tenant connection is repaired. Each retry uses one
            queue operation from the daily free-tier budget.
          </>
        }
      />
    </div>
  );
}

function JobRow({
  job,
  busy,
  onCancel,
  onRetry,
  onDelta,
}: {
  job: Job;
  busy: boolean;
  onCancel: () => void;
  onRetry: () => void;
  onDelta: () => void;
}) {
  const pct = toPercent(job.progressCurrent, job.progressTotal);
  const isTerminal = TERMINAL.has(job.status);
  const canCancel = !isTerminal;
  const canRetry = RETRYABLE.has(job.status);
  const canDelta = DELTA_ELIGIBLE.has(job.status);
  const backingOff = job.status === 'backing_off';
  const who = `${job.workload} job for ${job.sourceEmail}`;

  return (
    <Card>
      <div className="stack gap-3">
        <div className="row spread gap-3 wrap">
          <div className="row gap-3" style={{ minWidth: 0 }}>
            <WorkloadPill workload={job.workload} active />
            <div className="stack" style={{ minWidth: 0 }}>
              <span style={{ fontWeight: 500 }}>{job.sourceEmail}</span>
              <span className="text-xs muted mono">→ {job.targetUpn}</span>
            </div>
          </div>
          <div className="row gap-2 wrap">
            {backingOff && (
              <Badge variant="warning" icon={Gauge}>
                Throttled — backing off
              </Badge>
            )}
            {/* Job (contracts.ts) carries a delta token, not a pass count —
                a stored token means a full pass completed and an incremental
                delta pass can resume from it. */}
            {job.deltaToken && (
              <Badge variant="neutral" icon={GitCompareArrows}>
                Delta ready
              </Badge>
            )}
            <StatusBadge status={job.status} />
          </div>
        </div>

        <ProgressBar
          percent={pct}
          tone={progressToneFor(job.status)}
          total={job.progressTotal}
          current={job.progressCurrent}
          phaseText={job.phaseText ?? statusPhase(job.status)}
          bytesDone={job.bytesDone}
          bytesTotal={job.bytesTotal}
          label={`${job.workload} migration for ${job.sourceEmail}`}
        />

        {job.errorDetail && FAILED.has(job.status) && (
          <p className="mono text-xs" style={{ color: 'var(--color-error-text)', wordBreak: 'break-word' }}>
            {job.errorDetail}
          </p>
        )}

        <div className="row spread gap-3 wrap">
          <span className="text-xs muted">
            {job.attempts > 0 && `Attempt ${job.attempts} · `}
            Updated {formatRelative(job.updatedAt)}
            {job.errorClass && (
              <>
                {' · '}
                <span className="mono" style={{ color: 'var(--color-error-text)' }}>
                  {job.errorClass}
                </span>
              </>
            )}
          </span>
          <div className="row gap-2">
            {canDelta && (
              <Button variant="ghost" size="sm" leftIcon={GitCompareArrows} disabled={busy} onClick={onDelta} aria-label={`Queue delta pass: ${who}`}>
                Delta pass
              </Button>
            )}
            {canRetry && (
              <Button variant="secondary" size="sm" leftIcon={RefreshCw} loading={busy} loadingLabel="Retrying…" onClick={onRetry} aria-label={`Retry ${who}`}>
                Retry
              </Button>
            )}
            {canCancel && (
              <Button variant="ghost" size="sm" leftIcon={Ban} disabled={busy} onClick={onCancel} aria-label={`Cancel ${who}`}>
                Cancel
              </Button>
            )}
            {isTerminal && !canRetry && !canDelta && (
              <span className="row gap-1 text-xs muted">
                <Icon icon={CircleSlash} size={14} />
                No actions
              </span>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}

/** Fallback phase text when the engine hasn't written one yet. */
function statusPhase(status: JobStatus): string {
  switch (status) {
    case 'queued':
      return 'Queued — awaiting engine pickup';
    case 'provisioning':
      return 'Provisioning target / OneDrive site…';
    case 'running':
      return 'Full pass in progress…';
    case 'backing_off':
      return 'Backing off (Graph throttling)…';
    case 'delta_pending':
      return 'Full pass complete — awaiting delta';
    case 'delta_running':
      return 'Delta pass in progress…';
    case 'completed':
      return 'Migration complete';
    case 'paused':
      return 'Paused by budget governor';
    case 'cancelled':
      return 'Cancelled';
    default:
      return '';
  }
}
