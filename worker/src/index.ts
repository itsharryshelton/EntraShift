/**
 * EntraShift control-plane Worker — entrypoint.
 *
 * Hono app: mounts `/auth` and `/api`; everything else falls through to the SPA (ASSETS).
 * A single global error handler emits the standard error envelope (api-spec).
 * A daily Cron Trigger runs retention/maintenance (src/scheduled.ts).
 *
 * SECURITY POSTURE (enforced here + in middleware):
 *  - No secrets in any response. Tenant client secrets live only as AES-256-GCM ciphertext in D1;
 *    the master key is a Worker Secret and never leaves the isolate.
 *  - UI plane: Entra SSO session (__Host- cookie, HttpOnly/Secure/SameSite=Strict) + CSRF on writes.
 *  - VM plane: Cloudflare Access service-token assertion on every /api/vm/* request.
 *  - Free-tier governor: Queues carry dispatch only; all state via D1; ≤1 progress write/job/30s.
 *  - Security headers on every Worker-served response; unknown /api and /auth paths are JSON 404s
 *    (never the SPA's index.html).
 */

import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppEnv, Env } from './env';
import { ApiError, err, type ErrorEnvelope } from './lib/errors';
import { countWorkerRequest } from './middleware/budget';
import { securityHeaders } from './middleware/headers';
import { apiRouter, authRouter } from './routes';
import { runScheduledMaintenance } from './scheduled';

const app = new Hono<AppEnv>();

app.use('*', securityHeaders);

// Count every /auth and /api request against the daily Workers budget (batched, fire-and-forget).
app.use('/auth/*', countWorkerRequest);
app.use('/api/*', countWorkerRequest);

app.route('/auth', authRouter);
app.route('/api', apiRouter);

// Unknown API/auth paths must be an error envelope, not the SPA shell with a 200.
app.all('/api/*', () => {
  throw err.notFound('No such API route');
});
app.all('/auth/*', () => {
  throw err.notFound('No such auth route');
});

// SPA fallthrough. With `run_worker_first` scoped to /api/* and /auth/* in wrangler.jsonc, static
// asset requests normally bypass the Worker entirely; this keeps behaviour correct if they don't.
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));

app.onError((error, c) => {
  let envelope: ErrorEnvelope;
  let status: number;
  if (error instanceof ApiError) {
    envelope = error.toEnvelope();
    status = error.status;
    if (error.retryAfterSec !== undefined) c.header('Retry-After', String(error.retryAfterSec));
    if (status >= 500) console.error(`API error ${error.code}: ${error.message}`);
  } else {
    // Unexpected: log server-side (message only — never request bodies or secrets) and return a
    // generic envelope with no stack trace or internal detail.
    console.error('Unhandled error:', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    envelope = { error: { code: 'internal', message: 'Internal server error' } };
    status = 500;
  }
  // c.json keeps headers already set on the context (Retry-After, cookie clears).
  return c.json(envelope, status as ContentfulStatusCode);
});

export { app };

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduledMaintenance(env, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;
