import { fileURLToPath } from 'node:url';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// ESM-safe absolute paths (no __dirname under "type": "module").
const sharedDir = fileURLToPath(new URL('../shared', import.meta.url));
const migrationsDir = fileURLToPath(new URL('./migrations', import.meta.url));

/**
 * Tests run INSIDE workerd (the real Workers runtime) via @cloudflare/vitest-plugin, with a real
 * local D1 database that has every migration in ./migrations applied before each test file
 * (test/setup.ts). Nothing touches real Cloudflare resources: bindings are Miniflare-local and all
 * outbound fetches (Entra, Graph, JWKS) are stubbed per test (test/helpers.ts).
 *
 * Bindings are declared here rather than read from wrangler.jsonc so the suite does not depend on
 * the built web UI (assets directory) or on placeholder production vars.
 */
export default defineConfig(async () => {
  const migrations = await readD1Migrations(migrationsDir);
  return {
    resolve: {
      // Mirror the tsconfig path alias for the shared wire contract.
      alias: { '@shared': sharedDir },
    },
    plugins: [
      cloudflareTest({
        miniflare: {
          compatibilityDate: '2025-01-01',
          compatibilityFlags: ['nodejs_compat'],
          d1Databases: ['DB'],
          queueProducers: { JOB_QUEUE: 'entrashift-jobs' },
          bindings: {
            TEST_MIGRATIONS: migrations,
            PROJECT_NAME: 'Test Customer',
            ENTRA_TENANT_ID: '11111111-1111-4111-8111-111111111111',
            OIDC_CLIENT_ID: '22222222-2222-4222-8222-222222222222',
            OIDC_CLIENT_SECRET: 'test-oidc-secret',
            OIDC_REDIRECT_URI: 'https://entrashift.test/auth/callback',
            ALLOWED_GROUP_ID: '33333333-3333-4333-8333-333333333333',
            SESSION_TTL_SECONDS: '28800',
            MIN_POLL_INTERVAL_SEC: '30',
            CF_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com',
            CF_ACCESS_AUD: 'test-access-aud',
            // Fixed test-only key (base64 of 32 bytes 0x01..0x20). Never a real key.
            MASTER_ENCRYPTION_KEY: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=',
          },
        },
      }),
    ],
    test: {
      include: ['test/**/*.test.ts'],
      setupFiles: ['./test/setup.ts'],
    },
  };
});
