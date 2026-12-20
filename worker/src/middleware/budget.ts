/**
 * Free-tier budget middleware (SoW §1.1):
 *  - countWorkerRequest : counts the request and flushes batched usage counters (via waitUntil).
 *  - budgetGuard        : refuses state-changing requests once a hard Cloudflare cap is reached.
 *
 * The ≤1 progress write / job / 30 s floor is enforced atomically in the progress UPDATE itself
 * (db/jobs.ts `writeProgress`) — a read-then-write middleware let concurrent calls both pass.
 */

import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../env';
import { err } from '../lib/errors';
import { accrueUsage, flushUsage, isHardExhausted } from '../lib/budget';

/**
 * Count one Worker request against the daily budget and flush pending counters if due. Runs after
 * the response is produced (waitUntil) so it never adds latency; the flush is batched, so most
 * requests cost NO D1 write for metering.
 */
export const countWorkerRequest = createMiddleware<AppEnv>(async (c, next) => {
  try {
    await next();
  } finally {
    accrueUsage({ workers: 1 });
    const flush = flushUsage(c.env);
    try {
      c.executionCtx.waitUntil(flush);
    } catch {
      // No ExecutionContext (e.g. a direct app.request() in tooling) — flush inline.
      await flush;
    }
  }
});

/** Block writes once a hard cap is hit. GET/HEAD (reads) are always allowed. */
export const budgetGuard = createMiddleware<AppEnv>(async (c, next) => {
  const method = c.req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    if (await isHardExhausted(c.env)) {
      throw err.budgetExhausted('Daily Cloudflare free-tier cap reached; writes are paused');
    }
  }
  await next();
});
