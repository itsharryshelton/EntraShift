/**
 * Per-test isolation: wipe every binding's storage, re-apply all migrations in ./migrations
 * (0001_init + later), and reset every per-isolate cache the Worker keeps (config, usage
 * counters, JWKS, Graph tokens, rate-limit buckets) so tests cannot leak state into each other.
 */
import { applyD1Migrations, reset } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach, vi } from 'vitest';
import { invalidateConfigCache } from '../src/db/config';
import { resetPendingUsage } from '../src/lib/budget';
import { clearJwksCache } from '../src/lib/jwt';
import { clearTokenCache } from '../src/lib/tenantSecrets';
import { resetRateLimits } from '../src/middleware/ratelimit';

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  invalidateConfigCache();
  resetPendingUsage();
  clearJwksCache();
  clearTokenCache();
  resetRateLimits();
});
