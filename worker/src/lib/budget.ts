/**
 * Free-tier budget governor (SoW §1.1 — a HARD design constraint).
 *
 * Counters live in D1 (`budget_counters`, one row per UTC day):
 *   - workers_requests : Worker invocations
 *   - d1_writes        : D1 row writes
 *   - queue_ops        : Queue dispatch operations
 *
 * At `budgetSoftFraction` (default 0.85) of any Cloudflare cap we DEGRADE: flip `degraded`,
 * which makes `EngineConfig.paused = true` so the engine idles — BEFORE any real Cloudflare limit
 * is hit. At 100% we hard-block state-changing requests with `budget_exhausted`.
 *
 * METERING COST: usage is accumulated IN MEMORY per isolate and flushed to D1 in ONE upsert,
 * at most once every FLUSH_INTERVAL_MS (or sooner once enough writes are pending). Previously
 * every request plus every billed write cost its own counter upsert (+ a config read), which
 * roughly doubled the D1 write cost of the app and let unauthenticated traffic write to D1.
 * Trade-off: an isolate evicted between flushes loses up to FLUSH_INTERVAL_MS of counts — the
 * counters are an early-warning estimate, the Cloudflare dashboard is authoritative.
 *
 * Confirm these thresholds against the live Cloudflare account plan before production use.
 */

import type { EngineConfig, FreeTierBudget } from '@shared/contracts';
import type { Env } from '../env';
import * as budgetDb from '../db/budget';
import { getAllConfigCached, num } from '../db/config';

export interface UsageDeltas {
  workers?: number;
  d1Writes?: number;
  queueOps?: number;
}

interface Limits {
  workers: number;
  d1Writes: number;
  queueOps: number;
  softFraction: number;
}

const FLUSH_INTERVAL_MS = 15_000;
const FLUSH_PENDING_WRITES = 100;

const pending = { workers: 0, d1Writes: 0, queueOps: 0 };
let lastFlushAt = 0;

async function limits(env: Env): Promise<Limits> {
  const cfg = await getAllConfigCached(env.DB);
  return {
    workers: num(cfg, 'workersDailyLimit', 100_000),
    d1Writes: num(cfg, 'd1WritesDailyLimit', 100_000),
    queueOps: num(cfg, 'queueOpsDailyLimit', 10_000),
    softFraction: num(cfg, 'budgetSoftFraction', 0.85),
  };
}

function isDegradedAtSoft(row: budgetDb.BudgetRow, l: Limits): boolean {
  return (
    row.workersRequests >= l.workers * l.softFraction ||
    row.d1Writes >= l.d1Writes * l.softFraction ||
    row.queueOps >= l.queueOps * l.softFraction
  );
}

/**
 * Increment today's counters by `deltas` (ONE upsert) and (re)evaluate the degrade flag.
 * Returns the current degraded state.
 */
export async function recordUsage(env: Env, deltas: UsageDeltas): Promise<boolean> {
  const row = await budgetDb.increment(env.DB, deltas);
  const l = await limits(env);
  const degradedNow = isDegradedAtSoft(row, l);
  if (degradedNow !== row.degraded) await budgetDb.setDegraded(env.DB, degradedNow);
  return degradedNow;
}

/** Add usage to this isolate's pending counters (no I/O). */
export function accrueUsage(deltas: UsageDeltas): void {
  pending.workers += deltas.workers ?? 0;
  pending.d1Writes += deltas.d1Writes ?? 0;
  pending.queueOps += deltas.queueOps ?? 0;
}

/** Flush pending counters to D1 if due (or `force`). Never throws; restores counts on failure. */
export async function flushUsage(env: Env, force = false): Promise<void> {
  const due =
    force ||
    Date.now() - lastFlushAt >= FLUSH_INTERVAL_MS ||
    pending.d1Writes + pending.queueOps >= FLUSH_PENDING_WRITES;
  if (!due) return;
  const taken = { ...pending };
  if (taken.workers === 0 && taken.d1Writes === 0 && taken.queueOps === 0) return;
  pending.workers = 0;
  pending.d1Writes = 0;
  pending.queueOps = 0;
  lastFlushAt = Date.now();
  try {
    await recordUsage(env, taken);
  } catch {
    accrueUsage(taken); // try again on a later request
  }
}

/** Test hook: discard pending counters. */
export function resetPendingUsage(): void {
  pending.workers = 0;
  pending.d1Writes = 0;
  pending.queueOps = 0;
  lastFlushAt = 0;
}

/**
 * Record D1 writes / queue ops a route performed against the daily budget. Accrued in memory and
 * flushed (batched) by the usage middleware after the response — never adds latency or a write
 * of its own. `ctx` is accepted for call-site compatibility.
 */
export function billUsage(
  _ctx: { waitUntil(promise: Promise<unknown>): void } | undefined,
  _env: Env,
  deltas: { d1Writes?: number; queueOps?: number },
): void {
  accrueUsage(deltas);
}

/** True once the governor has engaged (soft threshold crossed). Drives `EngineConfig.paused`. */
export async function isPaused(env: Env): Promise<boolean> {
  const row = await budgetDb.getToday(env.DB);
  if (row.degraded) return true;
  // Recompute defensively in case a threshold was lowered mid-day.
  return isDegradedAtSoft(row, await limits(env));
}

/** True when any counter has reached its HARD Cloudflare cap — refuse further writes. */
export async function isHardExhausted(env: Env): Promise<boolean> {
  const row = await budgetDb.getToday(env.DB);
  const l = await limits(env);
  return row.workersRequests >= l.workers || row.d1Writes >= l.d1Writes || row.queueOps >= l.queueOps;
}

/** Dashboard summary. */
export async function getBudget(env: Env): Promise<FreeTierBudget> {
  const row = await budgetDb.getToday(env.DB);
  const l = await limits(env);
  return {
    day: row.day,
    workers: { used: row.workersRequests, limit: l.workers },
    d1Writes: { used: row.d1Writes, limit: l.d1Writes },
    queueOps: { used: row.queueOps, limit: l.queueOps },
    degraded: row.degraded || isDegradedAtSoft(row, l),
  };
}

/** Effective server-side poll/progress floor: never below the deployment floor (env), never below 30 s. */
export function floorSeconds(env: Env, configured: number): number {
  const envFloor = Number(env.MIN_POLL_INTERVAL_SEC);
  return Math.max(30, Number.isFinite(envFloor) ? envFloor : 30, Number.isFinite(configured) ? configured : 30);
}

/** Assemble the engine runtime config from the `config` table + the current pause state. */
export async function getEngineConfig(env: Env): Promise<EngineConfig> {
  const cfg = await getAllConfigCached(env.DB);
  return {
    // Report the floor the server actually enforces so a well-behaved engine never hits a 429.
    minPollIntervalSec: floorSeconds(env, num(cfg, 'minPollIntervalSec', 30)),
    perMailboxConcurrency: num(cfg, 'perMailboxConcurrency', 2),
    perTenantConcurrency: num(cfg, 'perTenantConcurrency', 4),
    exchangeExportBatchSize: Math.min(num(cfg, 'exchangeExportBatchSize', 20), 20),
    onedriveUploadSessionThresholdBytes: num(cfg, 'onedriveUploadSessionThresholdBytes', 4_194_304),
    itemMaxRetries: num(cfg, 'itemMaxRetries', 5),
    paused: await isPaused(env),
  };
}
