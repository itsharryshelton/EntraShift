/**
 * Job lifecycle rules — the single place that decides which transitions are legal.
 *
 *   UI (engineer)                         VM (engine)
 *   ─────────────                         ───────────
 *   create     : (none | terminal) → queued          any non-terminal → any status except `queued`
 *   cancel     : non-terminal      → cancelled       terminal → (same status only; idempotent no-op)
 *   retry      : failure | cancelled → queued (delta_pending if the last pass was a delta pass)
 *   delta      : completed         → delta_pending
 *
 * A terminal job can only be restarted by the UI (create/retry/delta). The engine can never move a
 * job OUT of a terminal state — so an engineer's cancel always wins over an in-flight engine write,
 * and a stale dispatch cannot resurrect a finished job.
 *
 * Every transition is enforced inside a conditional UPDATE (db/jobs.ts), so concurrent requests
 * (double-clicked retry, cancel racing a progress write) cannot both succeed.
 */

import { FAILURE_STATUSES as SHARED_FAILURE, RETRYABLE_STATUSES, TERMINAL_STATUSES, type JobStatus } from '@shared/contracts';

export const ALL_STATUSES: readonly JobStatus[] = [
  'queued',
  'provisioning',
  'running',
  'backing_off',
  'delta_pending',
  'delta_running',
  'completed',
  'cancelled',
  'paused',
  'auth_expired',
  'permission_revoked',
  'quota_exceeded',
  'failed',
];

export const TERMINAL: ReadonlySet<JobStatus> = new Set(TERMINAL_STATUSES);
export const FAILURE_STATUSES: readonly JobStatus[] = SHARED_FAILURE;
/** Statuses an engineer may retry (failures + cancelled); the checkpoint is kept, so work resumes. */
export const RETRYABLE: readonly JobStatus[] = RETRYABLE_STATUSES;
/** Statuses that start (or restart) work and therefore stamp `started_at` if unset. */
export const STARTED_STATUSES: readonly JobStatus[] = ['provisioning', 'running', 'delta_running'];
/** Statuses the engine may NOT report — they are owned by the control plane. */
export const CONTROL_PLANE_ONLY: ReadonlySet<JobStatus> = new Set<JobStatus>(['queued']);

export function isJobStatus(v: unknown): v is JobStatus {
  return typeof v === 'string' && (ALL_STATUSES as readonly string[]).includes(v);
}

export function isTerminal(s: JobStatus): boolean {
  return TERMINAL.has(s);
}

/** SQL literal list for an IN (...) clause built ONLY from the constant enums above. */
export function sqlList(statuses: readonly JobStatus[]): string {
  return statuses.map((s) => `'${s}'`).join(',');
}

export const TERMINAL_SQL = sqlList(TERMINAL_STATUSES);
export const FAILURE_SQL = sqlList(FAILURE_STATUSES);
export const RETRYABLE_SQL = sqlList(RETRYABLE);
export const STARTED_SQL = sqlList(STARTED_STATUSES);
