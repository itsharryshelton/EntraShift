/**
 * UI-plane guard: requires a valid Entra SSO session and enforces CSRF on state-changing requests.
 * Applied to all /api/* routes EXCEPT /api/vm/* (which use the Access service-token guard).
 *
 * CSRF defences (layered):
 *  1. SameSite=Strict, `__Host-` prefixed session cookie (no cross-site sends, no subdomain
 *     cookie injection).
 *  2. Fetch-metadata: a browser request marked `Sec-Fetch-Site: cross-site|same-site` is refused for
 *     state-changing methods (and for the state-changing GET /api/passwords/download).
 *  3. Origin check: if a browser sends `Origin` on a state-changing request it must be this origin.
 *  4. The per-session CSRF token must be echoed in `X-CSRF-Token` (compared in constant time).
 */

import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import { SESSION_COOKIE, resolveSession } from '../auth/session';
import { err } from '../lib/errors';
import { timingSafeEqual } from '../lib/validate';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Reject cross-site browser requests (fetch metadata + Origin). Non-browser clients send neither. */
export function assertSameOriginRequest(c: Context<AppEnv>): void {
  const site = c.req.header('Sec-Fetch-Site');
  if (site && site !== 'same-origin' && site !== 'none') throw err.csrf('Cross-site request refused');
  const origin = c.req.header('Origin');
  if (origin && origin !== 'null') {
    let expected: string;
    try {
      expected = new URL(c.req.url).origin;
    } catch {
      throw err.csrf('Cross-site request refused');
    }
    if (origin !== expected) throw err.csrf('Cross-site request refused');
  } else if (origin === 'null') {
    throw err.csrf('Cross-site request refused');
  }
}

/** Constant-time check of the echoed CSRF token against the session's. */
export function assertCsrfToken(c: Context<AppEnv>, expected: string): void {
  const provided = c.req.header('X-CSRF-Token');
  if (!provided || !timingSafeEqual(provided, expected)) throw err.csrf();
}

export const requireSession = createMiddleware<AppEnv>(async (c, next) => {
  const raw = getCookie(c, SESSION_COOKIE);
  const session = await resolveSession(c.env, raw);
  if (!session) throw err.unauthorized('No valid session');
  if (!session.groupOk) throw err.forbidden('Not a member of the required MSP security group');
  c.set('session', session);

  const method = c.req.method.toUpperCase();
  if (!SAFE_METHODS.has(method)) {
    assertSameOriginRequest(c);
    assertCsrfToken(c, session.csrfToken);
  }

  await next();
});
