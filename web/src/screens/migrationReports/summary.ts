/**
 * Migration Reports roll-ups, derived on the client from GET /api/jobs (there
 * is no all-users report endpoint). A "job" is one user + one workload, so a
 * user's outcome is their worst job.
 */
import { FAILURE_STATUSES, type Job, type JobStatus, type MigrationUser } from '@shared/contracts';

const FAILED = new Set<JobStatus>(FAILURE_STATUSES);

/** Lower is worse. Failures first, then stalled work, cancelled, running, done. */
export function statusSeverity(status: JobStatus): number {
  if (FAILED.has(status)) return 0;
  switch (status) {
    case 'backing_off':
    case 'paused':
      return 1;
    case 'cancelled':
      return 2;
    case 'queued':
    case 'provisioning':
    case 'running':
    case 'delta_running':
      return 3;
    case 'delta_pending':
      return 4;
    default:
      return 5; // completed
  }
}

/** The worst status among a user's jobs, or null when they have none. */
export function worstStatus(jobs: readonly Job[]): JobStatus | null {
  let worst: JobStatus | null = null;
  for (const j of jobs) {
    if (worst === null || statusSeverity(j.status) < statusSeverity(worst)) worst = j.status;
  }
  return worst;
}

export type UserOutcome = 'failed' | 'in_progress' | 'completed' | 'cancelled' | 'not_started';

/**
 * Outcome from a worst status. Matches the Migration Monitor: anything not
 * terminal (including delta pending, backing off, paused) is in progress, and
 * only `completed` counts as completed.
 */
export function outcomeFor(status: JobStatus | null): UserOutcome {
  if (status === null) return 'not_started';
  if (FAILED.has(status)) return 'failed';
  if (status === 'completed') return 'completed';
  if (status === 'cancelled') return 'cancelled';
  return 'in_progress';
}

export function jobsByUser(jobs: readonly Job[]): Map<string, Job[]> {
  const map = new Map<string, Job[]>();
  for (const j of jobs) {
    const list = map.get(j.migrationUserId);
    if (list) list.push(j);
    else map.set(j.migrationUserId, [j]);
  }
  return map;
}

export interface ReportSummary {
  users: number;
  completed: number;
  failed: number;
  inProgress: number;
  /** Items processed across all jobs (Job.progressCurrent). */
  items: number;
  /** Bytes moved across all jobs (Job.bytesDone). */
  bytes: number;
  /** Error classes of failed jobs, most frequent first. */
  errorClasses: Array<{ errorClass: string; jobs: number }>;
}

export function summarize(users: readonly MigrationUser[], jobs: readonly Job[]): ReportSummary {
  const byUser = jobsByUser(jobs);
  const s: ReportSummary = {
    users: users.length,
    completed: 0,
    failed: 0,
    inProgress: 0,
    items: 0,
    bytes: 0,
    errorClasses: [],
  };
  for (const u of users) {
    const outcome = outcomeFor(worstStatus(byUser.get(u.id) ?? []));
    if (outcome === 'completed') s.completed += 1;
    else if (outcome === 'failed') s.failed += 1;
    else if (outcome === 'in_progress') s.inProgress += 1;
  }
  const classes = new Map<string, number>();
  for (const j of jobs) {
    s.items += j.progressCurrent || 0;
    s.bytes += j.bytesDone || 0;
    if (FAILED.has(j.status) && j.errorClass) {
      classes.set(j.errorClass, (classes.get(j.errorClass) ?? 0) + 1);
    }
  }
  s.errorClasses = [...classes]
    .map(([errorClass, n]) => ({ errorClass, jobs: n }))
    .sort((a, b) => b.jobs - a.jobs || a.errorClass.localeCompare(b.errorClass));
  return s;
}
