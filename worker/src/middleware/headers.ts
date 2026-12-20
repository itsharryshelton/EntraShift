/**
 * Security response headers for everything the Worker itself serves (`/api/*`, `/auth/*`, and the
 * SPA fallthrough when it runs through the Worker).
 *
 * NOTE: with `run_worker_first` scoped to /api/* and /auth/* (wrangler.jsonc), static SPA assets are
 * served directly by Workers Static Assets and never pass through this middleware. They get the
 * same headers from `web/public/_headers`. Both use the constants in `shared/securityHeaders.ts`
 * (a web test fails if `_headers` drifts from them).
 */

import { createMiddleware } from 'hono/factory';
import { BASE_SECURITY_HEADERS, SPA_CSP } from '@shared/securityHeaders';
import type { AppEnv } from '../env';

export { SPA_CSP };

/** API responses are data, never documents: lock them down completely. */
const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";

export const securityHeaders = createMiddleware<AppEnv>(async (c, next) => {
  await next();
  const path = c.req.path;
  const isApi = path.startsWith('/api/') || path === '/api' || path.startsWith('/auth/');
  // Responses may have immutable headers (e.g. from ASSETS.fetch) — copy before mutating.
  try {
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
  } catch {
    c.res = new Response(c.res.body, c.res);
  }
  const hh = c.res.headers;
  for (const [name, value] of Object.entries(BASE_SECURITY_HEADERS)) hh.set(name, value);
  if (isApi) {
    hh.set('Content-Security-Policy', API_CSP);
    hh.set('Cross-Origin-Resource-Policy', 'same-origin');
    // Nothing the API returns may be cached by a browser or intermediary (session data, CSRF
    // tokens, credentials CSV).
    if (!hh.has('Cache-Control')) hh.set('Cache-Control', 'no-store');
  } else {
    if (!hh.has('Content-Security-Policy')) hh.set('Content-Security-Policy', SPA_CSP);
  }
});
