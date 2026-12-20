/**
 * Pure job logic for the Migration Monitor: view membership, ranking,
 * progress text, the "Needs attention" grouping, the poll-to-poll status diff
 * that feeds the screen-reader summary, pagination and the sequential bulk
 * runner. Kept free of React so it can be unit tested directly.
 */
import {
  FAILURE_STATUSES,
  RETRYABLE_STATUSES,
  TERMINAL_STATUSES,
  type Job,
  type JobStatus,
} from '@shared/contracts';
import { ApiError, describeError } from '../../lib/api';
import { formatBytes, formatCount, toPercent } from '../../lib/format';

export const TERMINAL = new Set<JobStatus>(TERMINAL_STATUSES);
/** States the Worker's retry endpoint accepts: failures + cancelled (shared contract). */
export const RETRYABLE = new Set<JobStatus>(RETRYABLE_STATUSES);
/** Failure states: ranked first, grouped under "Needs attention", the scope of "Retry all failed". */
export const FAILED = new Set<JobStatus>(FAILURE_STATUSES);
export const DELTA_ELIGIBLE = new Set<JobStatus>(['completed', 'delta_pending']);
const ATTENTION = new Set<JobStatus>([...FAILURE_STATUSES, 'backing_off', 'paused']);

export type MonitorView = 'active' | 'attention' | 'completed' | 'all';
export const VIEWS: MonitorView[] = ['active', 'attention', 'completed', 'all'];

/** Rows per page (client-side pagination). */
export const PAGE_SIZE = 50;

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

/** Legacy links used ?view=failed; treat it as "needs attention". Unknown values fall back to active. */
export function parseView(raw: string): MonitorView {
  if (raw === 'failed') return 'attention';
  return (VIEWS as string[]).includes(raw) ? (raw as MonitorView) : 'active';
}

/** Sort rank: failures first, then throttled/paused, then in flight, then finished. */
export function rank(j: Job): number {
  if (FAILED.has(j.status)) return 0;
  if (j.status === 'backing_off' || j.status === 'paused') return 1;
  if (!TERMINAL.has(j.status)) return 2;
  return 3;
}

export function compareJobs(a: Job, b: Job): number {
  return rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt);
}

export const canCancel = (j: Job) => !TERMINAL.has(j.status);
export const canRetry = (j: Job) => RETRYABLE.has(j.status);
export const canDelta = (j: Job) => DELTA_ELIGIBLE.has(j.status);
/** A stored delta token on a finished full pass: an incremental pass can resume from it. */
export const deltaReady = (j: Job) => Boolean(j.deltaToken) && j.status === 'completed';

/** Fallback phase text when the engine hasn't written one yet. */
export function statusPhase(status: JobStatus): string {
  switch (status) {
    case 'queued':
      return 'Waiting to start';
    case 'provisioning':
      return 'Preparing the destination mailbox or OneDrive';
    case 'running':
      return 'Copying items';
    case 'backing_off':
      return 'Slowed down by Microsoft 365 throttling';
    case 'delta_pending':
      return 'Full copy done; ready for a delta pass';
    case 'delta_running':
      return 'Copying changes since the last pass';
    case 'completed':
      return 'Migration complete';
    case 'paused':
      return "Paused to stay within today's usage limit";
    case 'cancelled':
      return 'Cancelled';
    default:
      return '';
  }
}

/** Two byte counts sharing a unit read as "1.2/4.5 GB"; otherwise "512 MB / 4.5 GB". */
function bytesPair(done: number, total: number | null): string {
  if (total == null) return formatBytes(done);
  const a = formatBytes(done);
  const b = formatBytes(total);
  const ua = a.split(' ')[1];
  const ub = b.split(' ')[1];
  return ua && ua === ub ? `${a.split(' ')[0]}/${b}` : `${a} / ${b}`;
}

/** Compact progress text for a grid cell: "42% · 1.2/4.5 GB". Empty when nothing is known. */
export function progressText(job: Job): string {
  const pct = toPercent(job.progressCurrent, job.progressTotal);
  const parts: string[] = [];
  if (pct != null) parts.push(`${pct}%`);
  if (job.bytesDone > 0 || job.bytesTotal != null) {
    parts.push(bytesPair(job.bytesDone, job.bytesTotal));
  } else if (job.progressCurrent > 0) {
    parts.push(
      `${formatCount(job.progressCurrent)}${job.progressTotal != null ? `/${formatCount(job.progressTotal)}` : ''} items`,
    );
  }
  return parts.join(' · ');
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/* ---- Needs attention ---- */

export interface AttentionGroup {
  status: JobStatus;
  jobs: Job[];
}

/** Order the groups by how actionable they are: credentials first, generic failures last. */
const GROUP_ORDER: JobStatus[] = ['auth_expired', 'permission_revoked', 'quota_exceeded', 'failed'];

/** One group per failure state that has jobs, newest job first within each group. */
export function attentionGroups(jobs: readonly Job[]): AttentionGroup[] {
  const by = new Map<JobStatus, Job[]>();
  for (const j of jobs) {
    if (!FAILED.has(j.status)) continue;
    const list = by.get(j.status) ?? [];
    list.push(j);
    by.set(j.status, list);
  }
  return GROUP_ORDER.filter((s) => by.has(s)).map((status) => ({
    status,
    jobs: by.get(status)!.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  }));
}

/* ---- Screen-reader summary of what changed between polls ---- */

export type StatusSnapshot = ReadonlyMap<string, JobStatus>;

export function snapshot(jobs: readonly Job[]): Map<string, JobStatus> {
  return new Map(jobs.map((j) => [j.id, j.status]));
}

type ChangeKind = 'completed' | 'failed' | 'cancelled' | 'throttled' | 'paused' | 'started';

function changeKind(prev: JobStatus | undefined, next: JobStatus): ChangeKind | null {
  if (prev === next) return null;
  if (next === 'completed') return 'completed';
  if (FAILED.has(next) && (prev === undefined || !FAILED.has(prev))) return 'failed';
  if (next === 'cancelled') return 'cancelled';
  if (next === 'backing_off') return 'throttled';
  if (next === 'paused') return 'paused';
  const waiting = prev === 'queued' || prev === 'delta_pending';
  if (waiting && (next === 'provisioning' || next === 'running' || next === 'delta_running')) return 'started';
  return null;
}

const KIND_ORDER: ChangeKind[] = ['completed', 'failed', 'cancelled', 'throttled', 'paused', 'started'];

/**
 * One sentence describing status changes between two polls, e.g.
 * "2 jobs completed, 1 failed since the last refresh." Empty when nothing
 * notable changed (or on the first load, when there is no previous poll).
 * Jobs that appear new in a terminal failure state count as failed.
 */
export function describeStatusChanges(prev: StatusSnapshot | null, next: readonly Job[]): string {
  if (!prev) return '';
  const counts = new Map<ChangeKind, number>();
  for (const j of next) {
    const before = prev.get(j.id);
    // Brand-new jobs only matter when they arrive already failed.
    if (before === undefined && !FAILED.has(j.status)) continue;
    const kind = changeKind(before, j.status);
    if (kind) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const parts = KIND_ORDER.filter((k) => counts.has(k)).map((k, i) => {
    const n = counts.get(k)!;
    // Only the first clause names the noun: "2 jobs completed, 1 failed".
    return i === 0 ? `${plural(n, 'job')} ${k}` : `${n} ${k}`;
  });
  if (!parts.length) return '';
  return `${parts.join(', ')} since the last refresh.`;
}

/* ---- Pagination ---- */

export function pageCount(total: number, size = PAGE_SIZE): number {
  return Math.max(1, Math.ceil(total / size));
}

export function pageSlice<T>(rows: readonly T[], page: number, size = PAGE_SIZE): T[] {
  const p = Math.min(Math.max(1, page), pageCount(rows.length, size));
  return rows.slice((p - 1) * size, p * size);
}

/* ---- Bulk actions ---- */

export type BulkKind = 'retry' | 'cancel';

export interface BulkOutcome {
  kind: BulkKind;
  succeeded: Job[];
  failed: { job: Job; message: string }[];
  /** Not attempted because the run stopped early. */
  skipped: Job[];
  /** Why the run stopped early (account-wide errors), if it did. */
  stoppedReason: string | null;
}

/** Errors that will fail every remaining job the same way: stop instead of hammering the API. */
const STOP_CODES = new Set(['budget_exhausted', 'rate_limited', 'unauthorized', 'forbidden']);

/**
 * Run `action` for each job, one at a time (the per-job endpoints are the
 * only API; sequential keeps the request rate polite). Item failures are
 * collected, not thrown.
 */
export async function runBulk(
  kind: BulkKind,
  targets: readonly Job[],
  action: (id: string) => Promise<unknown>,
  hooks: { onStart?: (job: Job) => void; onDone?: (job: Job) => void } = {},
): Promise<BulkOutcome> {
  const out: BulkOutcome = { kind, succeeded: [], failed: [], skipped: [], stoppedReason: null };
  for (let i = 0; i < targets.length; i++) {
    const job = targets[i]!;
    hooks.onStart?.(job);
    try {
      await action(job.id);
      out.succeeded.push(job);
    } catch (e) {
      const message = describeError(e, kind === 'retry' ? 'Retry failed.' : 'Cancel failed.');
      out.failed.push({ job, message });
      if (e instanceof ApiError && STOP_CODES.has(e.code)) {
        out.stoppedReason = message;
        out.skipped = targets.slice(i + 1);
        break;
      }
    } finally {
      hooks.onDone?.(job);
    }
  }
  return out;
}
