/**
 * D1 access for `jobs` — one row per (migration_user, workload). D1 is the source of truth
 * for job state; the VM reports progress/checkpoints here (never back through Queues).
 *
 * The public `Job` shape (contracts.ts) joins in `source_email` + `target_upn` from
 * migration_users so the engine and UI have everything they need in one record.
 *
 * Every state change is a single CONDITIONAL statement (lib/jobState.ts documents the rules), so
 * the transition check and the write are atomic: there is no read-then-write window for a
 * concurrent cancel / retry / progress call to slip through.
 */

import type { Job, JobStatus, Workload } from '@shared/contracts';
import { nowIso } from '../lib/time';
import { chunk } from '../lib/validate';
import { RETRYABLE_SQL, STARTED_SQL, TERMINAL_SQL, isTerminal } from '../lib/jobState';
import { hourBucket, rollupSql } from './throughput';

interface JobRowRaw {
  id: string;
  migration_user_id: string;
  workload: string;
  status: string;
  phase_text: string | null;
  progress_current: number;
  progress_total: number | null;
  bytes_done: number;
  bytes_total: number | null;
  delta_token: string | null;
  checkpoint: string | null;
  attempts: number;
  dispatch_seq: number;
  delta_passes: number;
  last_progress_at: string | null;
  error_class: string | null;
  error_detail: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
  // joined
  source_email: string;
  target_upn: string | null;
}

const SELECT_JOIN = `SELECT j.*, m.source_email AS source_email, m.target_upn AS target_upn
                     FROM jobs j JOIN migration_users m ON m.id = j.migration_user_id`;

function parseCheckpoint(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null; // a corrupt checkpoint must not make the job unreadable
  }
}

function map(r: JobRowRaw): Job {
  return {
    id: r.id,
    migrationUserId: r.migration_user_id,
    sourceEmail: r.source_email,
    targetUpn: r.target_upn ?? '',
    workload: r.workload as Workload,
    status: r.status as JobStatus,
    phaseText: r.phase_text,
    progressCurrent: r.progress_current,
    progressTotal: r.progress_total,
    bytesDone: r.bytes_done,
    bytesTotal: r.bytes_total,
    deltaToken: r.delta_token,
    checkpoint: parseCheckpoint(r.checkpoint),
    attempts: r.attempts,
    dispatchSeq: r.dispatch_seq,
    errorClass: r.error_class,
    errorDetail: r.error_detail,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    startedAt: r.started_at,
    completedAt: r.completed_at,
  };
}

/** Internal fields not exposed on the wire but needed for floor/dispatch bookkeeping. */
export interface JobInternal {
  id: string;
  status: JobStatus;
  dispatchSeq: number;
  deltaPasses: number;
  lastProgressAt: string | null;
  deltaToken: string | null;
}

export async function getById(db: D1Database, id: string): Promise<Job | null> {
  const raw = await db.prepare(`${SELECT_JOIN} WHERE j.id = ?`).bind(id).first<JobRowRaw>();
  return raw ? map(raw) : null;
}

export async function getByIds(db: D1Database, ids: string[]): Promise<Job[]> {
  const out: Job[] = [];
  for (const part of chunk(ids, 90)) {
    const { results } = await db
      .prepare(`${SELECT_JOIN} WHERE j.id IN (${part.map(() => '?').join(',')}) ORDER BY j.created_at DESC`)
      .bind(...part)
      .all<JobRowRaw>();
    out.push(...results.map(map));
  }
  return out;
}

export async function getInternal(db: D1Database, id: string): Promise<JobInternal | null> {
  const raw = await db
    .prepare('SELECT id, status, dispatch_seq, delta_passes, last_progress_at, delta_token FROM jobs WHERE id = ?')
    .bind(id)
    .first<Pick<JobRowRaw, 'id' | 'status' | 'dispatch_seq' | 'delta_passes' | 'last_progress_at' | 'delta_token'>>();
  if (!raw) return null;
  return {
    id: raw.id,
    status: raw.status as JobStatus,
    dispatchSeq: raw.dispatch_seq,
    deltaPasses: raw.delta_passes,
    lastProgressAt: raw.last_progress_at,
    deltaToken: raw.delta_token,
  };
}

export async function listAll(db: D1Database): Promise<Job[]> {
  const { results } = await db.prepare(`${SELECT_JOIN} ORDER BY j.created_at DESC`).all<JobRowRaw>();
  return results.map(map);
}

export async function listByMigrationUser(db: D1Database, migrationUserId: string): Promise<Job[]> {
  const { results } = await db
    .prepare(`${SELECT_JOIN} WHERE j.migration_user_id = ? ORDER BY j.workload`)
    .bind(migrationUserId)
    .all<JobRowRaw>();
  return results.map(map);
}

export interface JobReportRow {
  job: Job;
  deltaPasses: number;
  skipped: number;
  failed: number;
}

/** One query: a user's jobs with delta-pass count and item skip/fail counts (per-user report). */
export async function reportRowsForUser(db: D1Database, migrationUserId: string): Promise<JobReportRow[]> {
  const { results } = await db
    .prepare(
      `SELECT j.*, m.source_email AS source_email, m.target_upn AS target_upn,
         (SELECT COUNT(*) FROM job_items i WHERE i.job_id = j.id AND i.status = 'skipped') AS skipped_n,
         (SELECT COUNT(*) FROM job_items i WHERE i.job_id = j.id AND i.status = 'failed') AS failed_n
       FROM jobs j JOIN migration_users m ON m.id = j.migration_user_id
       WHERE j.migration_user_id = ? ORDER BY j.workload`,
    )
    .bind(migrationUserId)
    .all<JobRowRaw & { skipped_n: number; failed_n: number }>();
  return results.map((r) => ({ job: map(r), deltaPasses: r.delta_passes, skipped: r.skipped_n, failed: r.failed_n }));
}

/** Status of every job belonging to the given migration users (one query per 90 ids). */
export async function statusesForUsers(
  db: D1Database,
  migrationUserIds: string[],
): Promise<Array<{ migrationUserId: string; workload: Workload; status: JobStatus }>> {
  const out: Array<{ migrationUserId: string; workload: Workload; status: JobStatus }> = [];
  for (const part of chunk(migrationUserIds, 90)) {
    const { results } = await db
      .prepare(`SELECT migration_user_id, workload, status FROM jobs WHERE migration_user_id IN (${part.map(() => '?').join(',')})`)
      .bind(...part)
      .all<{ migration_user_id: string; workload: string; status: string }>();
    for (const r of results) {
      out.push({ migrationUserId: r.migration_user_id, workload: r.workload as Workload, status: r.status as JobStatus });
    }
  }
  return out;
}

/** True if the user has any job that is not in a terminal state. */
export async function hasActiveJob(db: D1Database, migrationUserId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS x FROM jobs WHERE migration_user_id = ? AND status NOT IN (${TERMINAL_SQL}) LIMIT 1`)
    .bind(migrationUserId)
    .first();
  return row !== null;
}

export interface CreateJobInput {
  id: string;
  migrationUserId: string;
  workload: Workload;
  dispatchSeq: number;
  createdAt: string;
}

/**
 * Statement: create a queued job, or RE-ISSUE an existing one for this user+workload — but only
 * if the existing job is terminal (never reset a job the engine is still working on). RETURNING
 * yields `id, dispatch_seq` when a row was written, nothing when the existing job is active.
 */
export function createStmt(db: D1Database, j: CreateJobInput): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO jobs (id, migration_user_id, workload, status, dispatch_seq, created_at, updated_at)
       VALUES (?, ?, ?, 'queued', ?, ?, ?)
       ON CONFLICT(migration_user_id, workload) DO UPDATE SET
         status = 'queued',
         dispatch_seq = jobs.dispatch_seq + 1,
         -- A re-issued FULL job starts clean: wipe stale run-state so progress/reports/duration
         -- reflect the new pass (retry/delta use their own paths and preserve delta_token).
         phase_text = NULL,
         progress_current = 0,
         progress_total = NULL,
         bytes_done = 0,
         bytes_total = NULL,
         delta_token = NULL,
         checkpoint = NULL,
         attempts = 0,
         delta_passes = 0,
         last_progress_at = NULL,
         started_at = NULL,
         completed_at = NULL,
         error_class = NULL,
         error_detail = NULL,
         updated_at = excluded.updated_at
       WHERE jobs.status IN (${TERMINAL_SQL})
       RETURNING id, dispatch_seq`,
    )
    .bind(j.id, j.migrationUserId, j.workload, j.dispatchSeq, j.createdAt, j.createdAt);
}

/** Single-job convenience wrapper around createStmt. Returns null if an active job exists. */
export async function create(db: D1Database, j: CreateJobInput): Promise<{ id: string; dispatchSeq: number } | null> {
  const row = await createStmt(db, j).first<{ id: string; dispatch_seq: number }>();
  return row ? { id: row.id, dispatchSeq: row.dispatch_seq } : null;
}

export type TransitionResult = { ok: true; dispatchSeq?: number } | { ok: false; reason: 'not_found' | 'conflict'; current?: JobStatus };

async function explainMiss(db: D1Database, id: string): Promise<TransitionResult> {
  const cur = await getInternal(db, id);
  return cur ? { ok: false, reason: 'conflict', current: cur.status } : { ok: false, reason: 'not_found' };
}

/**
 * Engine-reported status change. Allowed from any non-terminal state. Re-reporting the SAME
 * terminal status is an idempotent no-op; any other change to a terminal job is a conflict.
 */
export async function vmSetStatus(
  db: D1Database,
  id: string,
  status: JobStatus,
  errorClass: string | null,
  errorDetail: string | null,
): Promise<TransitionResult> {
  const now = nowIso();
  const row = await db
    .prepare(
      `UPDATE jobs SET
         status = ?1,
         error_class = ?2,
         error_detail = ?3,
         started_at = CASE WHEN started_at IS NULL AND ?1 IN (${STARTED_SQL}) THEN ?4 ELSE started_at END,
         completed_at = CASE WHEN ?1 IN (${TERMINAL_SQL}) THEN ?4 ELSE NULL END,
         updated_at = ?4
       WHERE id = ?5 AND status NOT IN (${TERMINAL_SQL})
       RETURNING id`,
    )
    .bind(status, errorClass, errorDetail, now, id)
    .first<{ id: string }>();
  if (row) return { ok: true };
  const miss = await explainMiss(db, id);
  if (!miss.ok && miss.reason === 'conflict' && miss.current === status) return { ok: true }; // idempotent
  return miss;
}

export interface ProgressInput {
  status: JobStatus;
  phaseText?: string;
  progressCurrent?: number;
  progressTotal?: number | null;
  bytesDone?: number;
  bytesTotal?: number | null;
  deltaToken?: string | null;
}

export type ProgressResult =
  | { ok: true; rollupRows: number }
  | { ok: false; reason: 'not_found' | 'conflict'; current?: JobStatus }
  | { ok: false; reason: 'floor'; retryAfterSec: number };

/**
 * Batched progress write with the server-side floor enforced ATOMICALLY in the UPDATE:
 *  - at most one write per job per `floorSec` (default 30 s);
 *  - EXCEPT a write that carries a status transition or a new delta token (pass boundaries — at
 *    most a handful per pass), which may come sooner but still no more than once per `burstSec`.
 *    This keeps the engine's forced boundary flushes (e.g. "pass complete" + delta token) from
 *    being dropped with a 429, without reopening per-item write rates;
 *  - never on a terminal job (an engineer's cancel wins over in-flight engine writes).
 *
 * The hourly throughput rollup (db/throughput.ts) runs first in the SAME batch with the same WHERE
 * clause, so it records the progress delta exactly when the write is accepted — no extra round trip.
 * `rollupRows` (0 or 1) is the extra D1 row written, for budget metering.
 */
export async function writeProgress(
  db: D1Database,
  id: string,
  p: ProgressInput,
  floorSec: number,
  burstSec = 5,
): Promise<ProgressResult> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const floorCutoff = new Date(nowMs - floorSec * 1000).toISOString();
  const burstCutoff = new Date(nowMs - burstSec * 1000).toISOString();
  const hasDelta = p.deltaToken !== undefined ? 1 : 0;
  // ?1 status · ?3 progress_current · ?6 bytes_done · ?9/?10 delta token · ?12 id · ?13/?14 cutoffs
  const where = `id = ?12
         AND status NOT IN (${TERMINAL_SQL})
         AND (
           last_progress_at IS NULL
           OR last_progress_at <= ?13
           OR (
             last_progress_at <= ?14
             AND (status <> ?1 OR (?9 = 1 AND ?10 IS NOT NULL AND COALESCE(delta_token, '') <> ?10))
           )
         )`;
  const params = [
    p.status,
    p.phaseText ?? null,
    p.progressCurrent ?? null,
    p.progressTotal !== undefined ? 1 : 0,
    p.progressTotal ?? null,
    p.bytesDone ?? null,
    p.bytesTotal !== undefined ? 1 : 0,
    p.bytesTotal ?? null,
    hasDelta,
    p.deltaToken ?? null,
    now,
    id,
    floorCutoff,
    burstCutoff,
  ];
  const [rollup, update] = await db.batch<{ id: string }>([
    db.prepare(rollupSql(where, 3, 6, 15)).bind(...params, hourBucket(now)),
    db
      .prepare(
        `UPDATE jobs SET
           status = ?1,
           phase_text = COALESCE(?2, phase_text),
           progress_current = COALESCE(?3, progress_current),
           progress_total = CASE WHEN ?4 = 1 THEN ?5 ELSE progress_total END,
           bytes_done = COALESCE(?6, bytes_done),
           bytes_total = CASE WHEN ?7 = 1 THEN ?8 ELSE bytes_total END,
           delta_token = CASE WHEN ?9 = 1 THEN ?10 ELSE delta_token END,
           started_at = CASE WHEN started_at IS NULL AND ?1 IN (${STARTED_SQL}) THEN ?11 ELSE started_at END,
           last_progress_at = ?11,
           updated_at = ?11
         WHERE ${where}
         RETURNING id`,
      )
      .bind(...params),
  ]);
  if (update?.results?.[0]) return { ok: true, rollupRows: rollup?.meta.changes ? 1 : 0 };

  const cur = await getInternal(db, id);
  if (!cur) return { ok: false, reason: 'not_found' };
  if (isTerminal(cur.status)) {
    return { ok: false, reason: 'conflict', current: cur.status };
  }
  const last = cur.lastProgressAt ? Date.parse(cur.lastProgressAt) : nowMs;
  const retryAfterSec = Math.max(1, Math.ceil((last + floorSec * 1000 - nowMs) / 1000));
  return { ok: false, reason: 'floor', retryAfterSec };
}

/**
 * Durable resume point (survives VM reboot). Its progress counters feed the throughput rollup the
 * same way a progress write does (same batch), since the engine checkpoints just before reporting
 * progress and the later write would otherwise see no delta. Returns null if the job does not
 * exist, else the extra rollup rows written (0 or 1) for budget metering.
 */
export async function updateCheckpoint(
  db: D1Database,
  id: string,
  checkpointJson: string,
  progressCurrent: number,
  bytesDone: number,
): Promise<{ rollupRows: number } | null> {
  const now = nowIso();
  // ?1 checkpoint · ?2 progress_current · ?3 bytes_done · ?4 now · ?5 id · ?6 hour
  const [rollup, update] = await db.batch<{ id: string }>([
    db.prepare(rollupSql('id = ?5', 2, 3, 6)).bind(checkpointJson, progressCurrent, bytesDone, now, id, hourBucket(now)),
    db
      .prepare('UPDATE jobs SET checkpoint = ?1, progress_current = ?2, bytes_done = ?3, updated_at = ?4 WHERE id = ?5 RETURNING id')
      .bind(checkpointJson, progressCurrent, bytesDone, now, id),
  ]);
  if (!update?.results?.[0]) return null;
  return { rollupRows: rollup?.meta.changes ? 1 : 0 };
}

/** Engineer cancel: any non-terminal job → cancelled. */
export async function cancel(db: D1Database, id: string): Promise<TransitionResult> {
  const now = nowIso();
  const row = await db
    .prepare(
      `UPDATE jobs SET status = 'cancelled', completed_at = ?1, updated_at = ?1
       WHERE id = ?2 AND status NOT IN (${TERMINAL_SQL}) RETURNING id`,
    )
    .bind(now, id)
    .first<{ id: string }>();
  return row ? { ok: true } : explainMiss(db, id);
}

/**
 * Re-dispatch a failed or cancelled job: → queued (or delta_pending when the job's last pass was a
 * delta pass, i.e. delta_passes > 0 — re-issuing a job resets that counter); bump dispatch_seq +
 * attempts; clear the error, completion stamp and progress-floor stamp. The checkpoint and delta
 * token are KEPT so the engine resumes where it stopped. `pass` tells the caller which pass to
 * dispatch.
 */
export async function prepareRetry(
  db: D1Database,
  id: string,
): Promise<TransitionResult & { pass?: 'full' | 'delta' }> {
  const now = nowIso();
  const row = await db
    .prepare(
      `UPDATE jobs SET status = CASE WHEN delta_passes > 0 THEN 'delta_pending' ELSE 'queued' END,
         attempts = attempts + 1, dispatch_seq = dispatch_seq + 1,
         error_class = NULL, error_detail = NULL, completed_at = NULL, last_progress_at = NULL, updated_at = ?
       WHERE id = ? AND status IN (${RETRYABLE_SQL}) RETURNING dispatch_seq, delta_passes`,
    )
    .bind(now, id)
    .first<{ dispatch_seq: number; delta_passes: number }>();
  if (!row) return explainMiss(db, id);
  return { ok: true, dispatchSeq: row.dispatch_seq, pass: row.delta_passes > 0 ? 'delta' : 'full' };
}

/** Queue a delta pass: completed → delta_pending; bump dispatch_seq + delta_passes. */
export async function prepareDelta(db: D1Database, id: string): Promise<TransitionResult> {
  const now = nowIso();
  const row = await db
    .prepare(
      `UPDATE jobs SET status = 'delta_pending', dispatch_seq = dispatch_seq + 1, delta_passes = delta_passes + 1,
         error_class = NULL, error_detail = NULL, completed_at = NULL, last_progress_at = NULL, updated_at = ?
       WHERE id = ? AND status = 'completed' RETURNING dispatch_seq`,
    )
    .bind(now, id)
    .first<{ dispatch_seq: number }>();
  return row ? { ok: true, dispatchSeq: row.dispatch_seq } : explainMiss(db, id);
}

/**
 * The queue send failed after the row was moved to queued/delta_pending: fail the job visibly so it
 * is not stuck forever waiting for a message that was never sent (the engineer can retry).
 */
export async function markDispatchFailed(db: D1Database, ids: string[]): Promise<void> {
  const now = nowIso();
  for (const part of chunk(ids, 90)) {
    await db
      .prepare(
        `UPDATE jobs SET status = 'failed', error_class = 'DispatchError',
           error_detail = 'Queue dispatch failed; retry the job', completed_at = ?, updated_at = ?
         WHERE id IN (${part.map(() => '?').join(',')})`,
      )
      .bind(now, now, ...part)
      .run();
  }
}
