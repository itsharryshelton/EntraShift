/**
 * Per-test D1 isolation: wipe every binding's storage, then re-apply all migrations in
 * ./migrations (0001_init + later). Each test starts from a freshly-migrated, seeded database.
 */
import { applyD1Migrations, reset } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach, vi } from 'vitest';

beforeEach(async () => {
  vi.restoreAllMocks();
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
