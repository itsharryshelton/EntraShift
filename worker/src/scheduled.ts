/**
 * Daily maintenance (Cron Trigger, see `triggers.crons` in wrangler.jsonc).
 *
 * One cheap pass, all in a single D1 batch:
 *  - audit_log: rolling retention (`auditRetentionDays`, default 90, never below 30) — the
 *    "90-day pruning" the api-spec refers to. Engineers export first via GET /api/audit/export.
 *  - sessions: delete expired rows (previously only removed opportunistically at login).
 *  - auth_flow: delete expired rows (legacy table; login state now lives in a sealed cookie).
 *  - budget_counters: keep 90 days of history.
 *  - throughput_hourly: keep THROUGHPUT_RETENTION_DAYS (8) of hourly buckets (the widest Dashboard
 *    window is 7 days).
 *
 * Deleted rows count as D1 writes; the totals are billed to the budget governor.
 */

import type { Env } from './env';
import { getAllConfig, num } from './db/config';
import { accrueUsage, flushUsage } from './lib/budget';
import { pruneStmt as pruneThroughputStmt } from './db/throughput';
import { MIN_AUDIT_RETENTION_DAYS } from '@shared/contracts';

export { MIN_AUDIT_RETENTION_DAYS };
const BUDGET_HISTORY_DAYS = 90;

export interface MaintenanceResult {
  auditPruned: number;
  sessionsPruned: number;
  authFlowsPruned: number;
  budgetDaysPruned: number;
  throughputBucketsPruned: number;
}

export async function runScheduledMaintenance(env: Env, now = new Date()): Promise<MaintenanceResult> {
  const cfg = await getAllConfig(env.DB);
  const retentionDays = Math.max(MIN_AUDIT_RETENTION_DAYS, num(cfg, 'auditRetentionDays', 90));
  const nowIso = now.toISOString();
  const auditCutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
  const budgetCutoff = new Date(now.getTime() - BUDGET_HISTORY_DAYS * 86_400_000).toISOString().slice(0, 10);

  const [audit, sessions, flows, budget, throughput] = await env.DB.batch([
    env.DB.prepare('DELETE FROM audit_log WHERE created_at < ?').bind(auditCutoff),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(nowIso),
    env.DB.prepare('DELETE FROM auth_flow WHERE expires_at < ?').bind(nowIso),
    env.DB.prepare('DELETE FROM budget_counters WHERE day < ?').bind(budgetCutoff),
    pruneThroughputStmt(env.DB, now),
  ]);
  const result: MaintenanceResult = {
    auditPruned: audit?.meta.changes ?? 0,
    sessionsPruned: sessions?.meta.changes ?? 0,
    authFlowsPruned: flows?.meta.changes ?? 0,
    budgetDaysPruned: budget?.meta.changes ?? 0,
    throughputBucketsPruned: throughput?.meta.changes ?? 0,
  };
  const writes =
    result.auditPruned + result.sessionsPruned + result.authFlowsPruned + result.budgetDaysPruned + result.throughputBucketsPruned;
  accrueUsage({ workers: 1, d1Writes: writes });
  await flushUsage(env, true);
  console.log(JSON.stringify({ event: 'scheduled_maintenance', retentionDays, ...result }));
  return result;
}
