/**
 * Auth routes (`/auth/*`). The ONLY routes reachable without a session are `/auth/login` and
 * `/auth/callback` (the OIDC redirect + return). Everything else requires a session.
 *
 * Neither unauthenticated route writes to D1 until a fully validated identity exists: login state
 * travels in a sealed, HttpOnly, SameSite=Lax cookie (it must survive the cross-site redirect back
 * from login.microsoftonline.com), and both routes are rate limited per client IP.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import { err } from '../lib/errors';
import { opaqueToken } from '../lib/ids';
import { billUsage } from '../lib/budget';
import { audit } from '../lib/audit';
import { timingSafeEqual } from '../lib/validate';
import {
  AUTH_FLOW_COOKIE,
  AUTH_FLOW_TTL_SEC,
  buildAuthorizeUrl,
  createPkcePair,
  exchangeCode,
  openAuthFlow,
  sealAuthFlow,
  validateIdToken,
} from '../auth/oidc';
import { SESSION_COOKIE, createSession, destroySession, resolveSession, sessionCookieOptions } from '../auth/session';
import { DEV_IDENTITY, devBypassActive } from '../auth/devbypass';
import { assertCsrfToken, assertSameOriginRequest } from '../middleware/session';
import { ipRateLimit } from '../middleware/ratelimit';

/**
 * Same-origin relative redirect only. Rejects protocol-relative (`//evil.com`), backslash
 * (`/\evil.com`, which browsers normalise to `//`), absolute URLs, and control characters.
 */
export function safeRedirect(target: string | undefined | null): string {
  if (!target || target.length > 512) return '/';
  if (!target.startsWith('/') || target.startsWith('//') || target.startsWith('/\\')) return '/';
  if (/[\u0000-\u001f\u007f\\]/.test(target)) return '/';
  try {
    const base = 'https://entrashift.invalid';
    const u = new URL(target, base);
    if (u.origin !== base) return '/';
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return '/';
  }
}

const flowCookieOptions = {
  httpOnly: true,
  secure: true,
  // Lax (not Strict): the callback is a top-level cross-site navigation from Entra.
  sameSite: 'Lax' as const,
  path: '/',
  maxAge: AUTH_FLOW_TTL_SEC,
};

function clearFlowCookie(c: Context<AppEnv>): void {
  deleteCookie(c, AUTH_FLOW_COOKIE, { path: '/', secure: true, httpOnly: true, sameSite: 'Lax' });
}

/** Invalidate any session the browser already holds (rotation on login; no fixation/carry-over). */
async function dropExistingSession(c: Context<AppEnv>): Promise<void> {
  const existing = getCookie(c, SESSION_COOKIE);
  if (existing) {
    await destroySession(c.env, existing);
    billUsage(c.executionCtx, c.env, { d1Writes: 1 });
  }
}

export const authRouter = new Hono<AppEnv>();

// Unauthenticated endpoints: per-IP rate limit (in-memory, no D1 cost).
authRouter.use('/login', ipRateLimit);
authRouter.use('/callback', ipRateLimit);

/** GET /auth/login — start the PKCE auth-code flow. */
authRouter.get('/login', async (c) => {
  // ⚠️ DEV ONLY: localhost SSO bypass (auth/devbypass.ts). Double-gated + fails closed off
  // localhost. Mints a normal server-side session for a synthetic dev identity, skipping Entra.
  if (devBypassActive(c.env, new URL(c.req.url))) {
    await dropExistingSession(c);
    const session = await createSession(c.env, DEV_IDENTITY);
    setCookie(c, SESSION_COOKIE, session.rawToken, sessionCookieOptions(c.env));
    await audit(c.env.DB, DEV_IDENTITY.upn, 'sign_in', DEV_IDENTITY.upn, 'DEV_AUTH_BYPASS (localhost)');
    billUsage(c.executionCtx, c.env, { d1Writes: 2 });
    console.warn('⚠️ DEV_AUTH_BYPASS: minted a local dev session without Entra SSO. NOT FOR PRODUCTION.');
    return c.redirect(safeRedirect(c.req.query('redirect_to')), 302);
  }

  const { verifier, challenge } = await createPkcePair();
  const state = opaqueToken(24);
  const nonce = opaqueToken(24);
  const sealed = await sealAuthFlow(c.env, {
    state,
    codeVerifier: verifier,
    nonce,
    redirectTo: safeRedirect(c.req.query('redirect_to')),
    exp: Math.floor(Date.now() / 1000) + AUTH_FLOW_TTL_SEC,
  });
  setCookie(c, AUTH_FLOW_COOKIE, sealed, flowCookieOptions);
  return c.redirect(buildAuthorizeUrl(c.env, { state, nonce, challenge }), 302);
});

/** GET /auth/callback — validate the response, enforce the group claim, mint the session. */
authRouter.get('/callback', async (c) => {
  const flow = await openAuthFlow(c.env, getCookie(c, AUTH_FLOW_COOKIE));
  // Single use: the flow cookie is cleared whatever the outcome.
  clearFlowCookie(c);

  const url = new URL(c.req.url);
  const oauthError = url.searchParams.get('error');
  if (oauthError) {
    // Surface only Entra's error CODE (a short token), never reflected free text.
    const code = /^[a-z_]{1,64}$/.test(oauthError) ? oauthError : 'error';
    throw err.unauthorized('Sign-in failed', code);
  }
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state || code.length > 4096 || state.length > 256) throw err.validation('Missing code or state');

  if (!flow) throw err.unauthorized('Sign-in state is missing or expired; please sign in again');
  if (!timingSafeEqual(state, flow.state)) throw err.unauthorized('Sign-in state mismatch; please sign in again');

  const idToken = await exchangeCode(c.env, code, flow.codeVerifier);
  const identity = await validateIdToken(c.env, idToken, flow.nonce); // throws if not in MSP group

  await dropExistingSession(c);
  const session = await createSession(c.env, identity);
  setCookie(c, SESSION_COOKIE, session.rawToken, sessionCookieOptions(c.env));

  await audit(c.env.DB, identity.upn, 'sign_in', identity.upn, null);
  billUsage(c.executionCtx, c.env, { d1Writes: 2 }); // session insert + audit

  return c.redirect(safeRedirect(flow.redirectTo), 302);
});

/** POST /auth/logout — destroy the session. Verifies session + CSRF explicitly (not behind the UI guard). */
authRouter.post('/logout', async (c) => {
  const raw = getCookie(c, SESSION_COOKIE);
  const session = await resolveSession(c.env, raw);
  if (session) {
    assertSameOriginRequest(c);
    assertCsrfToken(c, session.csrfToken);
    await destroySession(c.env, raw);
    await audit(c.env.DB, session.actorUpn, 'sign_out', session.actorUpn, null);
    billUsage(c.executionCtx, c.env, { d1Writes: 2 });
  }
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true, httpOnly: true, sameSite: 'Strict' });
  return c.json({ ok: true });
});
