/**
 * Screen 2 — Dashboard (branding §8.2).
 * Connection status cards (§5.1), active-migration count, data moved, recent
 * errors summary, and the free-tier budget indicator (Workers/D1/Queues daily
 * usage). Job state is polled from the Worker (no websockets, SoW §1.1) at the
 * configured floor (EngineConfig.minPollIntervalSec, never below 30s).
 *
 * Throughput sparkline: the Worker does not yet expose a throughput time
 * series, so the card shows the real cumulative "data moved" figure and says
 * plainly that the trend is unavailable. `THROUGHPUT_SERIES` is the single
 * seam where a real series will plug into <Sparkline>.
 */
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Gauge,
  PlugZap,
  RefreshCw,
} from 'lucide-react';
import {
  Card,
  PageHeader,
  StatusCard,
  Sparkline,
  StatusBadge,
  Banner,
  Button,
  ButtonLink,
  EmptyState,
  Freshness,
  WorkloadPill,
} from '../components';
import { useAsync } from '../lib/useAsync';
import { usePoll, getPollIntervalMs } from '../lib/usePoll';
import {
  tenants as tenantsApi,
  jobs as jobsApi,
  budget as budgetApi,
  describeError,
  type TenantSummary,
} from '../lib/api';
import { formatBytes, formatCount, formatRelative } from '../lib/format';
import type { Job, FreeTierBudget, TenantRole } from '@shared/contracts';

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

/**
 * Throughput time series for the sparkline. Null until the Worker exposes a
 * real series — the UI must never synthesise one.
 */
const THROUGHPUT_SERIES: number[] | null = null;

export function Dashboard() {
  const tenantsState = useAsync<TenantSummary[]>((s) => tenantsApi.list(s), []);
  const budgetState = useAsync<FreeTierBudget>((s) => budgetApi.get(s), []);
  const jobsPoll = usePoll<Job[]>((s) => jobsApi.list(s));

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

  const byRole = (role: TenantRole) =>
    tenantsState.data?.find((t) => t.role === role);

  return (
    <div className="section-gap">
      <PageHeader
        title="Dashboard"
        description="Live overview of tenant connectivity, active migrations, and free-tier budget."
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
          title="Free-tier budget governor engaged"
          action={
            <ButtonLink to="/settings" variant="secondary" size="sm">
              Review settings
            </ButtonLink>
          }
        >
          A daily Cloudflare usage counter crossed its soft threshold. Non-essential
          writes are paused and the engine is idling to stay inside Free Tier.
        </Banner>
      )}

      {throttling > 0 && (
        <Banner
          tone="warning"
          title={`Engine is self-throttling on ${throttling} job${throttling === 1 ? '' : 's'}`}
        >
          Microsoft Graph is throttling the migration (Retry-After honoured).
          Throughput is reduced but the migration is not stalled.
        </Banner>
      )}

      {paused > 0 && !budgetState.data?.degraded && (
        <Banner tone="warning" title={`${paused} job${paused === 1 ? ' is' : 's are'} paused by the budget governor`}>
          Work resumes automatically when daily usage drops below the soft threshold
          or the counters reset at 00:00 UTC.
        </Banner>
      )}

      {/* Connection status cards (§5.1) */}
      {tenantsState.error && !tenantsState.data ? (
        <Banner
          tone="error"
          title="Could not load tenant connections"
          action={
            <Button variant="secondary" size="sm" leftIcon={RefreshCw} onClick={tenantsState.reload}>
              Retry
            </Button>
          }
        >
          {describeError(tenantsState.error, 'The control plane is unreachable.')}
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
                tenantId={t?.tenantId}
                clientId={t?.clientId}
                secretExpiry={t?.secretExpiry}
                action={
                  <ButtonLink
                    to="/tenants"
                    variant={t ? 'secondary' : 'primary'}
                    size="sm"
                    leftIcon={PlugZap}
                  >
                    {t ? 'Manage' : 'Connect'}
                  </ButtonLink>
                }
              />
            );
          })}
        </div>
      )}

      {/* Metrics + budget */}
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
                {THROUGHPUT_SERIES ? (
                  <Sparkline data={THROUGHPUT_SERIES} ariaLabel="Throughput trend" />
                ) : (
                  <span className="metric__sub">
                    Cumulative across all jobs. A throughput trend is not available
                    yet — the control plane does not record a time series.
                  </span>
                )}
              </>
            ) : (
              <MetricPlaceholder failed={Boolean(jobsPoll.error)} />
            )}
          </div>
        </Card>

        <Card title="Free-tier budget" subtitle="Cloudflare daily usage (UTC)">
          {budgetState.data ? (
            <div className="stack gap-3">
              <BudgetMeter label="Workers requests" used={budgetState.data.workers.used} limit={budgetState.data.workers.limit} />
              <BudgetMeter label="D1 writes" used={budgetState.data.d1Writes.used} limit={budgetState.data.d1Writes.limit} />
              <BudgetMeter label="Queue ops" used={budgetState.data.queueOps.used} limit={budgetState.data.queueOps.limit} />
            </div>
          ) : budgetState.error ? (
            <div className="stack gap-3">
              <span className="text-sm muted">
                {describeError(budgetState.error, 'Budget counters are unavailable.')}
              </span>
              <div>
                <Button variant="secondary" size="sm" leftIcon={RefreshCw} onClick={budgetState.reload}>
                  Retry
                </Button>
              </div>
            </div>
          ) : (
            <div className="stack gap-2" aria-busy="true">
              <span className="sr-only">Loading budget counters…</span>
              <div className="skeleton" style={{ height: 14 }} />
              <div className="skeleton" style={{ height: 14 }} />
              <div className="skeleton" style={{ height: 14 }} />
            </div>
          )}
        </Card>
      </div>

      {/* Recent errors */}
      <Card
        title="Recent errors"
        subtitle="Distinct failure states surface remediation hints in the Monitor"
        actions={
          <ButtonLink
            to={recentErrors.length ? '/monitor?view=failed' : '/monitor'}
            variant="ghost"
            size="sm"
            leftIcon={Activity}
          >
            Open Monitor
          </ButtonLink>
        }
        flush
      >
        {!jobsLoaded && jobsPoll.error ? (
          <div style={{ padding: 'var(--space-6)' }}>
            <Banner tone="error" title="Control plane unreachable">
              {describeError(jobsPoll.error, 'Could not load job state.')} The dashboard
              retries automatically.
            </Banner>
          </div>
        ) : !jobsLoaded ? (
          <div className="stack gap-2" style={{ padding: 'var(--space-6)' }} aria-busy="true">
            <span className="sr-only">Loading recent errors…</span>
            <div className="skeleton" style={{ height: 20 }} />
            <div className="skeleton" style={{ height: 20 }} />
          </div>
        ) : recentErrors.length === 0 ? (
          <EmptyState
            icon={CheckCircle2}
            message={
              jobs.length
                ? 'No job failures reported. Everything is running cleanly.'
                : 'No migration jobs yet. Failures will be summarised here.'
            }
          />
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {recentErrors.slice(0, 6).map((j) => (
              <li
                key={j.id}
                className="row spread gap-3"
                style={{
                  padding: 'var(--space-3) var(--space-6)',
                  borderBottom: '1px solid var(--color-border)',
                }}
              >
                <div className="row gap-3 grow" style={{ minWidth: 0 }}>
                  <WorkloadPill workload={j.workload} active />
                  <span className="grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {j.sourceEmail}
                  </span>
                  {j.errorClass && (
                    <span className="mono text-xs muted">{j.errorClass}</span>
                  )}
                  <span className="text-xs muted">{formatRelative(j.updatedAt)}</span>
                </div>
                <StatusBadge status={j.status} />
              </li>
            ))}
            {recentErrors.length > 6 && (
              <li className="text-sm muted" style={{ padding: 'var(--space-3) var(--space-6)' }}>
                +{recentErrors.length - 6} more failed job
                {recentErrors.length - 6 === 1 ? '' : 's'} in the Monitor.
              </li>
            )}
          </ul>
        )}
      </Card>

      <p className="panel-note row gap-2">
        <Gauge size={14} strokeWidth={1.75} aria-hidden="true" />
        Figures are read-only summaries from D1. Job state refreshes on the
        configured poll floor to respect Cloudflare Free Tier limits.
      </p>
    </div>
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
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const tone = pct >= 85 ? 'danger' : pct >= 70 ? 'warn' : '';
  return (
    <div className="meter">
      <div className="meter__head">
        <span className="text-sm">{label}</span>
        <span className="text-xs muted tabular-nums">
          {formatCount(used)} / {formatCount(limit)} ({pct}%)
        </span>
      </div>
      <div
        className="meter__track"
        role="meter"
        aria-label={`${label} used today`}
        aria-valuemin={0}
        aria-valuemax={limit > 0 ? limit : 100}
        aria-valuenow={limit > 0 ? Math.min(used, limit) : 0}
        aria-valuetext={`${formatCount(used)} of ${formatCount(limit)} (${pct}%)`}
      >
        <div className={`meter__fill ${tone ? `meter__fill--${tone}` : ''}`} style={{ width: `${pct}%` }} />
      </div>
      {pct >= 85 && (
        <span className="meter__note">
          <AlertTriangle size={12} strokeWidth={1.75} aria-hidden="true" />
          {pct >= 100
            ? 'Daily cap reached — writes are paused until 00:00 UTC.'
            : 'Approaching daily cap — governor may pause non-essential writes.'}
        </span>
      )}
    </div>
  );
}
