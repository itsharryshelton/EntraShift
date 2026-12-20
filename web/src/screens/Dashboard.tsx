/**
 * Screen 2 — Dashboard (branding §8.2).
 * Which tenants are connected (by name), how much data is moving, what has
 * failed, and today's usage against the free plan's daily limits. Calm when
 * healthy: throttled or paused jobs are a note on the Active migrations tile,
 * not a banner; failures get a list that links straight into the Monitor, and
 * no failures is one compact line.
 *
 * Job state is polled (no websockets, SoW §1.1) at the configured floor
 * (EngineConfig.minPollIntervalSec, never below 30s).
 *
 * Throughput: GET /api/metrics/throughput returns a zero-filled series from
 * the Worker's hourly rollup (24 h hourly, or 7 d in 6-hour buckets). It
 * changes slowly, so it is refreshed at most every 5 minutes, piggybacking on
 * the jobs poll (which already pauses in hidden tabs). The UI never
 * synthesises points: with no data it says so.
 */
import { ArrowRight, CheckCircle2, Gauge, PlugZap, RefreshCw, Activity } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Card,
  PageHeader,
  StatusCard,
  Sparkline,
  StatusBadge,
  Banner,
  Button,
  ButtonLink,
  Freshness,
  Icon,
  WorkloadPill,
  Segmented,
  Meter,
  Time,
  useNow,
} from '../components';
import { useAsync } from '../lib/useAsync';
import { usePoll, getPollIntervalMs } from '../lib/usePoll';
import {
  tenants as tenantsApi,
  jobs as jobsApi,
  budget as budgetApi,
  metrics as metricsApi,
  describeError,
  type TenantSummary,
} from '../lib/api';
import { formatBytes, formatCount } from '../lib/format';
import type { Job, FreeTierBudget, TenantRole, ThroughputSeries, ThroughputWindow } from '@shared/contracts';
import './Dashboard.css';

export const ACTIVE_STATUSES = new Set<Job['status']>([
  'queued',
  'provisioning',
  'running',
  'backing_off',
  'delta_pending',
  'delta_running',
]);

export const FAILURE_STATUSES = new Set<Job['status']>([
  'auth_expired',
  'permission_revoked',
  'quota_exceeded',
  'failed',
]);

/** The throughput trend changes hourly: refresh it at most this often. */
export const THROUGHPUT_REFRESH_MS = 5 * 60_000;

/** Recent errors listed before "+n more". */
const RECENT_ERRORS = 6;

const WINDOW_LABEL: Record<ThroughputWindow, string> = {
  '24h': 'last 24 hours',
  '7d': 'last 7 days',
};

/** Where a failed job opens in the Monitor: the attention view, filtered to that user. */
export function monitorLinkFor(job: Pick<Job, 'sourceEmail'>): string {
  const p = new URLSearchParams({ view: 'attention', q: job.sourceEmail });
  return `/monitor?${p.toString()}`;
}

/**
 * Headline for a throughput series: "1.8 GB/h peak · 12.4 GB in 24h".
 * The peak is the busiest bucket expressed per hour (7-day buckets are 6 h).
 */
export function throughputHeadline(series: ThroughputSeries): string {
  const peak = Math.max(0, ...series.points.map((p) => p.bytes));
  const hours = series.bucketSeconds / 3600 || 1;
  return `${formatBytes(peak / hours)}/h peak · ${formatBytes(series.totals.bytes)} in ${series.window}`;
}

const rangeFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function RangeEnd({ iso }: { iso: string }) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return (
    <time dateTime={d.toISOString()} className="tabular-nums">
      {rangeFormat.format(d)}
    </time>
  );
}

export function Dashboard() {
  const tenantsState = useAsync<TenantSummary[]>((s) => tenantsApi.list(s), []);
  const budgetState = useAsync<FreeTierBudget>((s) => budgetApi.get(s), []);
  const jobsPoll = usePoll<Job[]>((s) => jobsApi.list(s));
  const [trendWindow, setTrendWindow] = useState<ThroughputWindow>('24h');
  const trend = useAsync<ThroughputSeries>((s) => metricsApi.throughput(trendWindow, s), [trendWindow]);
  const trendLoadedAt = useRef(Date.now());
  const reloadTrend = trend.reload;
  useEffect(() => {
    if (Date.now() - trendLoadedAt.current < THROUGHPUT_REFRESH_MS) return;
    trendLoadedAt.current = Date.now();
    reloadTrend();
  }, [jobsPoll.settled, reloadTrend]);

  const jobs = jobsPoll.data ?? [];
  const jobsLoaded = jobsPoll.data !== null;
  const activeCount = jobs.filter((j) => ACTIVE_STATUSES.has(j.status)).length;
  const completedCount = jobs.filter((j) => j.status === 'completed').length;
  const recentErrors = jobs
    .filter((j) => FAILURE_STATUSES.has(j.status))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const throttling = jobs.filter((j) => j.status === 'backing_off').length;
  const paused = jobs.filter((j) => j.status === 'paused').length;
  const bytesMoved = jobs.reduce((sum, j) => sum + (j.bytesDone ?? 0), 0);

  const byRole = (role: TenantRole) => tenantsState.data?.find((t) => t.role === role);
  const sourceName = byRole('source')?.displayName?.trim();
  const destName = byRole('destination')?.displayName?.trim();

  return (
    <div className="section-gap dashboard">
      <PageHeader
        title="Dashboard"
        description={
          sourceName && destName ? (
            <span className="dash-pair">
              Migrating <strong>{sourceName}</strong>
              <Icon icon={ArrowRight} size={16} className="dash-pair__arrow" />
              <span className="sr-only"> to </span>
              <strong>{destName}</strong>
            </span>
          ) : (
            'Tenant connections, migration progress and today’s usage at a glance.'
          )
        }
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

      {budgetState.data?.degraded && (
        <Banner
          tone="warning"
          title="Nearing today’s usage limit"
          action={
            <ButtonLink to="/settings" variant="secondary" size="sm">
              Review settings
            </ButtonLink>
          }
        >
          Background work is paused so EntraShift stays within its free daily limits. It
          resumes when usage drops or the counters reset at 00:00 UTC.
        </Banner>
      )}

      {/* Connection status cards (§5.1): tenant names first, IDs in the details. */}
      {tenantsState.error && !tenantsState.data ? (
        <Banner
          tone="error"
          title="Couldn’t load tenant connections"
          action={
            <Button variant="secondary" size="sm" leftIcon={RefreshCw} onClick={tenantsState.reload}>
              Retry
            </Button>
          }
        >
          {describeError(tenantsState.error, 'Tenant connections could not be loaded.')}
        </Banner>
      ) : (
        <div className="grid-cards grid-2">
          {(['source', 'destination'] as TenantRole[]).map((role) => {
            const t = byRole(role);
            const loading = tenantsState.loading && !tenantsState.data;
            return (
              <StatusCard
                key={role}
                role={role}
                status={loading ? 'loading' : (t?.status ?? 'disconnected')}
                displayName={t?.displayName}
                tenantId={t?.tenantId}
                clientId={t?.clientId}
                secretExpiry={t?.secretExpiry}
                lastTestedAt={t ? t.lastTestedAt : undefined}
                action={
                  <ButtonLink to="/tenants" variant={t ? 'secondary' : 'primary'} size="sm" leftIcon={PlugZap}>
                    {t ? 'Manage' : 'Connect'}
                  </ButtonLink>
                }
              />
            );
          })}
        </div>
      )}

      <ThroughputCard
        window={trendWindow}
        onWindowChange={(w) => {
          trendLoadedAt.current = Date.now();
          setTrendWindow(w);
        }}
        series={trend.data}
        error={trend.error}
        onRetry={trend.reload}
      />

      {/* Metrics + usage */}
      <div className="grid-cards grid-3">
        <Card>
          <div className="metric">
            <span className="metric__label">Active migrations</span>
            {jobsLoaded ? (
              <>
                <span className="metric__value">{formatCount(activeCount)}</span>
                <span className="metric__sub">
                  {formatCount(completedCount)} completed · {formatCount(jobs.length)} job
                  {jobs.length === 1 ? '' : 's'} total
                </span>
                {(throttling > 0 || paused > 0) && (
                  <Link to="/monitor?view=attention" className="dash-slow-note">
                    <Icon icon={Gauge} size={14} />
                    {[
                      throttling > 0 && `${throttling} slowed by Microsoft 365`,
                      paused > 0 && `${paused} paused for the daily limit`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Link>
                )}
              </>
            ) : (
              <MetricPlaceholder failed={Boolean(jobsPoll.error)} />
            )}
          </div>
        </Card>

        <Card>
          <div className="metric">
            <span className="metric__label">Data moved</span>
            {jobsLoaded ? (
              <>
                <span className="metric__value">{formatBytes(bytesMoved)}</span>
                <span className="metric__sub">Total across all jobs.</span>
              </>
            ) : (
              <MetricPlaceholder failed={Boolean(jobsPoll.error)} />
            )}
          </div>
        </Card>

        <Card title="Daily usage" subtitle="Free plan limits · resets 00:00 UTC">
          {budgetState.data ? (
            <div className="stack gap-3">
              <BudgetMeter label="API requests" used={budgetState.data.workers.used} limit={budgetState.data.workers.limit} />
              <BudgetMeter label="Database writes" used={budgetState.data.d1Writes.used} limit={budgetState.data.d1Writes.limit} />
              <BudgetMeter label="Queue operations" used={budgetState.data.queueOps.used} limit={budgetState.data.queueOps.limit} />
            </div>
          ) : budgetState.error ? (
            <div className="stack gap-3">
              <span className="text-sm muted">
                {describeError(budgetState.error, 'Usage counters are unavailable.')}
              </span>
              <div>
                <Button variant="secondary" size="sm" leftIcon={RefreshCw} onClick={budgetState.reload}>
                  Retry
                </Button>
              </div>
            </div>
          ) : (
            <div className="stack gap-2" aria-busy="true">
              <span className="sr-only">Loading usage counters…</span>
              <div className="skeleton" style={{ height: 14 }} />
              <div className="skeleton" style={{ height: 14 }} />
              <div className="skeleton" style={{ height: 14 }} />
            </div>
          )}
        </Card>
      </div>

      <RecentErrors
        loaded={jobsLoaded}
        error={jobsPoll.error}
        failures={recentErrors}
        totalJobs={jobs.length}
      />
    </div>
  );
}

/** Full-width throughput card: headline, window switch in the header, chart with its time range. */
export function ThroughputCard({
  window,
  onWindowChange,
  series,
  error,
  onRetry,
}: {
  window: ThroughputWindow;
  onWindowChange: (w: ThroughputWindow) => void;
  series: ThroughputSeries | null;
  error: unknown;
  onRetry: () => void;
}) {
  // A stale series from the other window must not be shown under this label.
  const current = series && series.window === window ? series : null;
  const empty = current != null && current.totals.bytes === 0 && current.totals.items === 0;
  const bucket = current?.bucketSeconds === 3600 ? 'hour' : '6 hours';
  return (
    <Card
      title="Throughput"
      className="dash-throughput"
      subtitle={
        current ? (
          <>
            Data migrated per {bucket} · <RangeEnd iso={current.from} /> – <RangeEnd iso={current.to} /> UTC
          </>
        ) : (
          `Data migrated, ${WINDOW_LABEL[window]}`
        )
      }
      actions={
        <Segmented
          label="Throughput window"
          value={window}
          options={[
            { value: '24h', label: '24h' },
            { value: '7d', label: '7d' },
          ]}
          onChange={onWindowChange}
        />
      }
    >
      {current ? (
        empty ? (
          <p className="dash-throughput__empty">No data moved in the {WINDOW_LABEL[window]}.</p>
        ) : (
          <div className="dash-throughput__body">
            <div className="dash-throughput__summary">
              <p className="dash-throughput__headline tabular-nums">{throughputHeadline(current)}</p>
              <p className="metric__sub">
                {formatCount(current.totals.items)} item{current.totals.items === 1 ? '' : 's'} in the{' '}
                {WINDOW_LABEL[window]}
              </p>
            </div>
            <div className="dash-throughput__chart">
              <Sparkline
                data={current.points.map((p) => p.bytes)}
                times={current.points.map((p) => p.start)}
                formatValue={(v) => formatBytes(v)}
                valueLabel="Data migrated"
                height={88}
                ariaLabel={`Bytes migrated per ${bucket}, ${WINDOW_LABEL[window]}: ${formatBytes(current.totals.bytes)} in total`}
              />
            </div>
          </div>
        )
      ) : error ? (
        <p className="dash-throughput__empty row gap-2">
          {describeError(error, 'The throughput trend is unavailable.')}
          <Button variant="ghost" size="sm" onClick={onRetry}>
            Retry
          </Button>
        </p>
      ) : (
        <>
          <span className="sr-only">Loading throughput…</span>
          <div className="skeleton dash-throughput__skeleton" aria-hidden="true" />
        </>
      )}
    </Card>
  );
}

/** Failed jobs, newest first, each linking into the Monitor; one compact line when there are none. */
function RecentErrors({
  loaded,
  error,
  failures,
  totalJobs,
}: {
  loaded: boolean;
  error: unknown;
  failures: Job[];
  totalJobs: number;
}) {
  const now = useNow();
  const noFailId = useId();

  if (loaded && failures.length === 0) {
    return (
      <section className="dash-nofail" aria-labelledby={noFailId}>
        <Icon icon={CheckCircle2} size={20} className="dash-nofail__icon" />
        <h2 id={noFailId} className="dash-nofail__title">
          No failures
        </h2>
        <span className="dash-nofail__text">
          {totalJobs
            ? `All ${formatCount(totalJobs)} job${totalJobs === 1 ? ' is' : 's are'} running cleanly or finished.`
            : 'No migration jobs yet. Failures will be listed here.'}
        </span>
        {totalJobs > 0 && (
          <ButtonLink to="/monitor" variant="ghost" size="sm" leftIcon={Activity} className="dash-nofail__action">
            Open Monitor
          </ButtonLink>
        )}
      </section>
    );
  }

  return (
    <Card
      title="Recent errors"
      subtitle="Failed jobs, newest first. Open one to see its error and retry it in the Monitor."
      actions={
        <ButtonLink to="/monitor?view=attention" variant="ghost" size="sm" leftIcon={Activity}>
          Open Monitor
        </ButtonLink>
      }
      flush
    >
      {!loaded && error ? (
        <div style={{ padding: 'var(--space-6)' }}>
          <Banner tone="error" title="Couldn’t load job status">
            {describeError(error, 'Job status could not be loaded.')} The dashboard keeps trying
            automatically.
          </Banner>
        </div>
      ) : !loaded ? (
        <div className="stack gap-2" style={{ padding: 'var(--space-6)' }} aria-busy="true">
          <span className="sr-only">Loading recent errors…</span>
          <div className="skeleton" style={{ height: 20 }} />
          <div className="skeleton" style={{ height: 20 }} />
        </div>
      ) : (
        <ul className="dash-errors">
          {failures.slice(0, RECENT_ERRORS).map((j) => (
            <li key={j.id} className="dash-errors__row">
              <WorkloadPill workload={j.workload} active />
              <Link to={monitorLinkFor(j)} className="dash-errors__user" title={`Open ${j.sourceEmail} in the Monitor`}>
                {j.sourceEmail}
              </Link>
              {j.errorClass && <span className="mono dash-errors__class">{j.errorClass}</span>}
              <Time value={j.updatedAt} now={now} className="dash-errors__time" />
              <StatusBadge status={j.status} />
            </li>
          ))}
          {failures.length > RECENT_ERRORS && (
            <li className="dash-errors__more">
              <Link to="/monitor?view=attention">
                +{failures.length - RECENT_ERRORS} more failed job
                {failures.length - RECENT_ERRORS === 1 ? '' : 's'} in the Monitor
              </Link>
            </li>
          )}
        </ul>
      )}
    </Card>
  );
}

function MetricPlaceholder({ failed }: { failed: boolean }) {
  return failed ? (
    <span className="metric__sub">Unavailable — retrying automatically.</span>
  ) : (
    <>
      <span className="sr-only">Loading…</span>
      <div className="skeleton metric__skeleton" aria-hidden="true" />
    </>
  );
}

export function BudgetMeter({ label, used, limit }: { label: string; used: number; limit: number }) {
  return (
    <Meter
      label={label}
      ariaLabel={`${label} used today`}
      value={used}
      max={limit}
      note={(_level, pct) =>
        pct >= 100
          ? 'Daily limit reached — background work is paused until 00:00 UTC.'
          : 'Approaching the daily limit — background work may pause.'
      }
    />
  );
}
