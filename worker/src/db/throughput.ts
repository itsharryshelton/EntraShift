/**
 * Hourly throughput rollup (`throughput_hourly`, migration 0003) — the Dashboard's trend series.
 *
 * Writes never cost a round trip of their own: `rollupStmt` builds an UPSERT that db/jobs.ts runs
 * FIRST in the same D1 batch as an engine progress / checkpoint UPDATE. Because a batch is one
 * transaction and the UPSERT reads the job row before the UPDATE changes it, the delta is exactly
 * "new cumulative value − previous cumulative value". Only positive deltas count: a reset (job
 * re-issued, engine restarted lower) adds nothing, and the UPSERT writes no row at all when there
 * is nothing to add.
 */

import type { ThroughputPoint, ThroughputSeries, ThroughputWindow, Workload } from '@shared/contracts';
import { WORKLOADS } from '@shared/contracts';

/** Buckets older than this are pruned by the daily cron (the widest window is 7 days). */
export const THROUGHPUT_RETENTION_DAYS = 8;

const HOUR_MS = 3_600_000;

/** `YYYY-MM-DDTHH:00:00Z` — the hour bucket an ISO timestamp falls in. */
export function hourBucket(iso: string): string {
  return `${iso.slice(0, 13)}:00:00Z`;
}

/**
 * UPSERT of the progress delta for job `?{idParam}` into the current hour bucket.
 *
 * @param where    the exact WHERE clause (without `WHERE`) of the UPDATE it accompanies, written
 *                 against the same numbered parameters, so the rollup happens iff the UPDATE does.
 * @param pcParam  parameter number holding the new progress_current (NULL = unchanged).
 * @param bdParam  parameter number holding the new bytes_done (NULL = unchanged).
 * @param hourParam parameter number holding the hour bucket.
 */
export function rollupSql(where: string, pcParam: number, bdParam: number, hourParam: number): string {
  const pc = `COALESCE(?${pcParam}, progress_current)`;
  const bd = `COALESCE(?${bdParam}, bytes_done)`;
  return `INSERT INTO throughput_hourly (hour, workload, items, bytes)
          SELECT ?${hourParam}, workload, MAX(${pc} - progress_current, 0), MAX(${bd} - bytes_done, 0)
          FROM jobs
          WHERE ${where} AND (${pc} > progress_current OR ${bd} > bytes_done)
          ON CONFLICT (hour, workload) DO UPDATE SET
            items = items + excluded.items,
            bytes = bytes + excluded.bytes`;
}

/** Statement: delete buckets older than the retention window (daily cron). */
export function pruneStmt(db: D1Database, now: Date): D1PreparedStatement {
  const cutoff = hourBucket(new Date(now.getTime() - THROUGHPUT_RETENTION_DAYS * 86_400_000).toISOString());
  return db.prepare('DELETE FROM throughput_hourly WHERE hour < ?').bind(cutoff);
}

const WINDOWS: Record<ThroughputWindow, { bucketHours: number; buckets: number }> = {
  '24h': { bucketHours: 1, buckets: 24 },
  '7d': { bucketHours: 6, buckets: 28 },
};

export function isThroughputWindow(v: unknown): v is ThroughputWindow {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(WINDOWS, v);
}

/**
 * The zero-filled series for a window, oldest bucket first. `24h` = 24 hourly buckets ending with
 * the current (partial) hour; `7d` = 28 six-hour buckets aligned to 00/06/12/18 UTC, ending with
 * the current one. One indexed range read (≤ 7 × 24 × 2 rows).
 */
export async function series(db: D1Database, window: ThroughputWindow, now = new Date()): Promise<ThroughputSeries> {
  const { bucketHours, buckets } = WINDOWS[window];
  const bucketMs = bucketHours * HOUR_MS;
  const toMs = Math.floor(now.getTime() / bucketMs) * bucketMs + bucketMs;
  const fromMs = toMs - buckets * bucketMs;
  const from = hourBucket(new Date(fromMs).toISOString());
  const to = hourBucket(new Date(toMs).toISOString());

  const { results } = await db
    .prepare('SELECT hour, workload, items, bytes FROM throughput_hourly WHERE hour >= ? AND hour < ?')
    .bind(from, to)
    .all<{ hour: string; workload: Workload; items: number; bytes: number }>();

  const points: ThroughputPoint[] = Array.from({ length: buckets }, (_, i) => ({
    start: hourBucket(new Date(fromMs + i * bucketMs).toISOString()),
    items: 0,
    bytes: 0,
  }));
  const byWorkload = Object.fromEntries(WORKLOADS.map((w) => [w, { items: 0, bytes: 0 }])) as ThroughputSeries['byWorkload'];
  const totals = { items: 0, bytes: 0 };
  for (const r of results) {
    const i = Math.floor((Date.parse(r.hour) - fromMs) / bucketMs);
    const p = points[i];
    if (!p) continue;
    p.items += r.items;
    p.bytes += r.bytes;
    totals.items += r.items;
    totals.bytes += r.bytes;
    const w = byWorkload[r.workload];
    if (w) {
      w.items += r.items;
      w.bytes += r.bytes;
    }
  }
  return { window, bucketSeconds: bucketMs / 1000, from, to, points, totals, byWorkload };
}
