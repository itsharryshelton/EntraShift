/**
 * Security response headers for everything the Worker itself serves (`/api/*`, `/auth/*`, and the
 * SPA fallthrough when it runs through the Worker).
 *
 * NOTE: with `run_worker_first` scoped to /api/* and /auth/* (wrangler.jsonc), static SPA assets are
 * served directly by Workers Static Assets and never pass through this middleware. Their headers
 * (incl. the CSP) belong in the web build's `_headers` file — see worker/README.md.
 */

import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../env';

/** CSP for the SPA when it is served through the Worker (mirrors the recommended `_headers`). */
export const SPA_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self' https://login.microsoftonline.com",
].join('; ');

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
  hh.set('X-Content-Type-Options', 'nosniff');
  hh.set('X-Frame-Options', 'DENY');
  hh.set('Referrer-Policy', 'no-referrer');
  hh.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  hh.set('Cross-Origin-Opener-Policy', 'same-origin');
  hh.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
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
