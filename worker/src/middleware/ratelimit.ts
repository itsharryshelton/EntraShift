/**
 * Request caps (SoW §1.1 — explicit Worker rate limiting).
 *
 *  - rateLimit   : per-session cap on authenticated UI endpoints.
 *  - ipRateLimit : per-client-IP cap on the unauthenticated `/auth/login` + `/auth/callback`.
 *
 * Fixed-window counters kept in isolate memory (no D1 writes — keeping the limiter itself off the
 * D1 budget). Workers may run across multiple isolates, so this is a best-effort per-isolate cap,
 * not a globally exact one; the D1 budget governor is the authoritative backstop. The bucket map
 * is bounded so a flood of distinct keys cannot grow isolate memory without limit.
 */

import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../env';
import { err } from '../lib/errors';

const WINDOW_MS = 60_000; // 1-minute window
export const SESSION_MAX_PER_WINDOW = 120; // generous for an admin console; blocks runaway loops
export const IP_MAX_PER_WINDOW = 30; // sign-in round-trips per IP per minute
const MAX_BUCKETS = 10_000;

interface Bucket {
  count: number;
  resetAt: number;
}

class FixedWindowLimiter {
  private buckets = new Map<string, Bucket>();
  constructor(private readonly max: number) {}

  /** Returns 0 if allowed, else seconds until the window resets. */
  hit(key: string, now = Date.now()): number {
    let b = this.buckets.get(key);
    if (!b || now >= b.resetAt) {
      if (this.buckets.size >= MAX_BUCKETS) this.prune(now);
      b = { count: 0, resetAt: now + WINDOW_MS };
      this.buckets.set(key, b);
    }
    b.count++;
    return b.count > this.max ? Math.max(1, Math.ceil((b.resetAt - now) / 1000)) : 0;
  }

  private prune(now: number): void {
    for (const [k, b] of this.buckets) if (now >= b.resetAt) this.buckets.delete(k);
    // Still full of live keys (a flood): drop the oldest half rather than grow unbounded.
    if (this.buckets.size >= MAX_BUCKETS) {
      let n = Math.floor(this.buckets.size / 2);
      for (const k of this.buckets.keys()) {
        if (n-- <= 0) break;
        this.buckets.delete(k);
      }
    }
  }

  reset(): void {
    this.buckets.clear();
  }
}

const sessionLimiter = new FixedWindowLimiter(SESSION_MAX_PER_WINDOW);
const ipLimiter = new FixedWindowLimiter(IP_MAX_PER_WINDOW);

/** Test hook. */
export function resetRateLimits(): void {
  sessionLimiter.reset();
  ipLimiter.reset();
}

export const rateLimit = createMiddleware<AppEnv>(async (c, next) => {
  const session = c.get('session');
  const key = session?.id ?? `ip:${c.req.header('cf-connecting-ip') ?? 'anon'}`;
  const retryAfter = sessionLimiter.hit(key);
  if (retryAfter) {
    throw err.rateLimited(`Per-session request cap (${SESSION_MAX_PER_WINDOW}/min) exceeded`, undefined, retryAfter);
  }
  await next();
});

export const ipRateLimit = createMiddleware<AppEnv>(async (c, next) => {
  const retryAfter = ipLimiter.hit(c.req.header('cf-connecting-ip') ?? 'anon');
  if (retryAfter) throw err.rateLimited('Too many sign-in attempts; try again shortly', undefined, retryAfter);
  await next();
});
