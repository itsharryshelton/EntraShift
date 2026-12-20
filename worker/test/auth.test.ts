import { describe, expect, it } from 'vitest';
import {
  call,
  json,
  jsonResponse,
  login,
  makeSigningKey,
  mockFetch,
  now,
  signJwt,
  testEnv,
  ui,
  type FetchMock,
  type SigningKey,
} from './helpers';
import { safeRedirect } from '../src/routes/auth';

const TID = '11111111-1111-4111-8111-111111111111';
const CLIENT = '22222222-2222-4222-8222-222222222222';
const GROUP = '33333333-3333-4333-8333-333333333333';
const AUTHORITY = `https://login.microsoftonline.com/${TID}`;
const ISSUER = `${AUTHORITY}/v2.0`;

function cookieFrom(res: Response, name: string): string | null {
  for (const line of res.headers.getSetCookie()) {
    if (line.startsWith(`${name}=`)) return line;
  }
  return null;
}

function cookieValue(setCookie: string): string {
  return setCookie.split(';')[0]!.split('=').slice(1).join('=');
}

interface Kit {
  fm: FetchMock;
  key: SigningKey;
  /** The id_token the mocked token endpoint returns (set per test). */
  idTokenClaims: (nonce: string) => Record<string, unknown>;
  header?: Record<string, unknown>;
  signWith?: SigningKey;
}

async function setupEntra(overrides: Partial<Kit> = {}): Promise<Kit> {
  const fm = mockFetch();
  const key = await makeSigningKey('entra-1');
  const kit: Kit = {
    fm,
    key,
    idTokenClaims: (nonce) => ({
      iss: ISSUER,
      aud: CLIENT,
      tid: TID,
      exp: now() + 3600,
      iat: now(),
      nbf: now(),
      nonce,
      oid: 'user-oid-1',
      preferred_username: 'alice@msp.test',
      name: 'Alice',
      groups: [GROUP],
    }),
    ...overrides,
  };
  fm.on(`${AUTHORITY}/discovery/v2.0/keys`, () => jsonResponse({ keys: [key.jwk] }));
  let lastNonce = '';
  fm.on(`${AUTHORITY}/oauth2/v2.0/token`, async (req) => {
    const form = new URLSearchParams(await req.text());
    if (form.get('grant_type') !== 'authorization_code') return jsonResponse({ error: 'unsupported' }, 400);
    expect(form.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    const idToken = await signJwt(kit.signWith ?? key, kit.idTokenClaims(lastNonce), kit.header ?? {});
    return jsonResponse({ id_token: idToken });
  });
  (kit as Kit & { setNonce: (n: string) => void }).setNonce = (n: string) => (lastNonce = n);
  return kit;
}

/** /auth/login → returns the flow cookie + the state/nonce Entra would see. */
async function startLogin(e: ReturnType<typeof testEnv>, kit: Kit, redirectTo?: string) {
  const res = await call(e, `/auth/login${redirectTo !== undefined ? `?redirect_to=${encodeURIComponent(redirectTo)}` : ''}`);
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get('location')!);
  const flowCookie = cookieFrom(res, '__Host-es_auth')!;
  const state = loc.searchParams.get('state')!;
  const nonce = loc.searchParams.get('nonce')!;
  (kit as Kit & { setNonce: (n: string) => void }).setNonce(nonce);
  return { res, loc, flowCookie, state, nonce };
}

async function finishLogin(e: ReturnType<typeof testEnv>, flowCookie: string | null, state: string, extraCookie = '') {
  const cookie = [flowCookie ? `__Host-es_auth=${cookieValue(flowCookie)}` : '', extraCookie].filter(Boolean).join('; ');
  return call(e, `/auth/callback?code=auth-code&state=${encodeURIComponent(state)}`, { headers: cookie ? { cookie } : {} });
}

describe('GET /auth/login', () => {
  it('redirects to Entra with PKCE S256, state and nonce, and writes nothing to D1', async () => {
    const e = testEnv();
    const kit = await setupEntra();
    const { loc, flowCookie } = await startLogin(e, kit);
    expect(loc.origin + loc.pathname).toBe(`${AUTHORITY}/oauth2/v2.0/authorize`);
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256');
    expect(loc.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(loc.searchParams.get('scope')).toBe('openid profile email');
    expect(loc.searchParams.get('client_id')).toBe(CLIENT);
    expect(flowCookie).toMatch(/HttpOnly/i);
    expect(flowCookie).toMatch(/Secure/i);
    expect(flowCookie).toMatch(/SameSite=Lax/i);
    const flows = await e.DB.prepare('SELECT COUNT(*) AS n FROM auth_flow').first<{ n: number }>();
    expect(flows!.n).toBe(0);
  });

  it('is rate limited per client IP', async () => {
    const e = testEnv();
    await setupEntra();
    let last: Response | undefined;
    for (let i = 0; i < 31; i++) last = await call(e, '/auth/login', { headers: { 'cf-connecting-ip': '203.0.113.9' } });
    expect(last!.status).toBe(429);
    expect(last!.headers.get('retry-after')).toMatch(/^\d+$/);
    expect((await json(last!)).error.code).toBe('rate_limited');
  });
});

describe('GET /auth/callback', () => {
  it('validates the id_token, mints a __Host- session cookie and audits sign_in', async () => {
    const e = testEnv();
    const kit = await setupEntra();
    const { flowCookie, state } = await startLogin(e, kit, '/monitor?x=1');
    const res = await finishLogin(e, flowCookie, state);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/monitor?x=1');
    const sc = cookieFrom(res, '__Host-es_session')!;
    expect(sc).toMatch(/HttpOnly/i);
    expect(sc).toMatch(/Secure/i);
    expect(sc).toMatch(/SameSite=Strict/i);
    expect(sc).toMatch(/Path=\//);
    expect(sc).not.toMatch(/Domain=/i);
    expect(sc).toMatch(/Max-Age=28800/);

    const me = await call(e, '/api/me', { headers: { cookie: `__Host-es_session=${cookieValue(sc)}` } });
    expect(me.status).toBe(200);
    const body = await json(me);
    expect(body.upn).toBe('alice@msp.test');
    expect(body.groupOk).toBe(true);
    expect(body.csrfToken).toBeTypeOf('string');

    const audit = await e.DB.prepare("SELECT actor_upn FROM audit_log WHERE action = 'sign_in'").first<{ actor_upn: string }>();
    expect(audit!.actor_upn).toBe('alice@msp.test');
    // The flow cookie is single-use: cleared on the callback response.
    expect(cookieFrom(res, '__Host-es_auth')).toMatch(/Max-Age=0/);
  });

  it.each([
    ['protocol-relative', '//evil.example/x'],
    ['backslash', '/\\evil.example'],
    ['absolute', 'https://evil.example/'],
    ['encoded control char', '/ok\u0000'],
  ])('refuses an open redirect (%s)', async (_n, target) => {
    const e = testEnv();
    const kit = await setupEntra();
    const { flowCookie, state } = await startLogin(e, kit, target);
    const res = await finishLogin(e, flowCookie, state);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
  });

  it('safeRedirect keeps legitimate same-origin paths', () => {
    expect(safeRedirect('/jobs/123?tab=items#top')).toBe('/jobs/123?tab=items#top');
    expect(safeRedirect('//evil.example')).toBe('/');
    expect(safeRedirect('/\\evil.example')).toBe('/');
    expect(safeRedirect('javascript:alert(1)')).toBe('/');
    expect(safeRedirect(undefined)).toBe('/');
  });

  it('rejects a callback with no flow cookie (CSRF on login / expired state)', async () => {
    const e = testEnv();
    const kit = await setupEntra();
    const { state } = await startLogin(e, kit);
    const res = await finishLogin(e, null, state);
    expect(res.status).toBe(401);
    expect(kit.fm.count(`${AUTHORITY}/oauth2/v2.0/token`)).toBe(0);
  });

  it('rejects a state mismatch', async () => {
    const e = testEnv();
    const kit = await setupEntra();
    const { flowCookie } = await startLogin(e, kit);
    const res = await finishLogin(e, flowCookie, 'attacker-state');
    expect(res.status).toBe(401);
  });

  it('rejects a tampered flow cookie', async () => {
    const e = testEnv();
    const kit = await setupEntra();
    const { flowCookie, state } = await startLogin(e, kit);
    const v = cookieValue(flowCookie);
    const tampered = `__Host-es_auth=${v.slice(0, -2)}${v.endsWith('AA') ? 'BB' : 'AA'}`;
    const res = await finishLogin(e, tampered, state);
    expect(res.status).toBe(401);
  });

  it('rejects an expired flow cookie', async () => {
    const e = testEnv();
    const kit = await setupEntra();
    const { flowCookie, state } = await startLogin(e, kit);
    const realNow = Date.now;
    Date.now = () => realNow() + 11 * 60 * 1000;
    try {
      const res = await finishLogin(e, flowCookie, state);
      expect(res.status).toBe(401);
    } finally {
      Date.now = realNow;
    }
  });

  const bad: Array<[string, (c: Record<string, unknown>) => Record<string, unknown>]> = [
    ['wrong nonce', (c) => ({ ...c, nonce: 'replayed' })],
    ['missing nonce', (c) => ({ ...c, nonce: undefined })],
    ['wrong issuer', (c) => ({ ...c, iss: 'https://login.microsoftonline.com/99999999-9999-4999-8999-999999999999/v2.0' })],
    ['wrong audience', (c) => ({ ...c, aud: 'another-app' })],
    ['wrong tenant (tid)', (c) => ({ ...c, tid: '99999999-9999-4999-8999-999999999999' })],
    ['expired', (c) => ({ ...c, exp: now() - 3600 })],
    ['no exp', (c) => ({ ...c, exp: undefined })],
    ['not yet valid', (c) => ({ ...c, nbf: now() + 3600 })],
    ['no oid', (c) => ({ ...c, oid: undefined })],
  ];
  it.each(bad)('rejects an id_token with %s', async (_name, mutate) => {
    const e = testEnv();
    const kit = await setupEntra();
    const base = kit.idTokenClaims;
    kit.idTokenClaims = (n) => mutate(base(n));
    const { flowCookie, state } = await startLogin(e, kit);
    const res = await finishLogin(e, flowCookie, state);
    expect(res.status).toBe(401);
    expect(cookieFrom(res, '__Host-es_session')).toBeNull();
  });

  it('rejects an id_token signed by a key that is not in the tenant JWKS', async () => {
    const e = testEnv();
    const kit = await setupEntra();
    kit.signWith = await makeSigningKey('entra-1'); // same kid, different key material
    const { flowCookie, state } = await startLogin(e, kit);
    expect((await finishLogin(e, flowCookie, state)).status).toBe(401);
  });

  it('rejects alg confusion (HS256 header) and unknown kid', async () => {
    const e = testEnv();
    const kit = await setupEntra();
    kit.header = { alg: 'HS256' };
    let { flowCookie, state } = await startLogin(e, kit);
    expect((await finishLogin(e, flowCookie, state)).status).toBe(401);
    kit.header = { kid: 'unknown-kid' };
    ({ flowCookie, state } = await startLogin(e, kit));
    expect((await finishLogin(e, flowCookie, state)).status).toBe(401);
  });

  it('refuses users outside the MSP security group (403, no session)', async () => {
    const e = testEnv();
    const kit = await setupEntra();
    const base = kit.idTokenClaims;
    kit.idTokenClaims = (n) => ({ ...base(n), groups: ['44444444-4444-4444-8444-444444444444'] });
    const { flowCookie, state } = await startLogin(e, kit);
    const res = await finishLogin(e, flowCookie, state);
    expect(res.status).toBe(403);
    expect(cookieFrom(res, '__Host-es_session')).toBeNull();
    const n = await e.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it('resolves a group-claim overage through Graph checkMemberGroups', async () => {
    const e = testEnv();
    const kit = await setupEntra();
    const base = kit.idTokenClaims;
    kit.idTokenClaims = (n) => {
      const c = { ...base(n), _claim_names: { groups: 'src1' }, _claim_sources: { src1: { endpoint: 'x' } } };
      delete (c as Record<string, unknown>).groups;
      return c;
    };
    kit.fm.on(`${AUTHORITY}/oauth2/v2.0/token`, async (req) => {
      const form = new URLSearchParams(await req.text());
      if (form.get('grant_type') === 'client_credentials') return jsonResponse({ access_token: 'sso-app-token', expires_in: 3600 });
      return jsonResponse({ id_token: await signJwt(kit.key, kit.idTokenClaims((kit as any).nonceForTest)) });
    });
    let checked: unknown;
    kit.fm.on('https://graph.microsoft.com/v1.0/users/user-oid-1/checkMemberGroups', async (req) => {
      expect(req.headers.get('authorization')).toBe('Bearer sso-app-token');
      checked = await req.json();
      return jsonResponse({ value: [GROUP] });
    });
    const { flowCookie, state, nonce } = await startLogin(e, kit);
    (kit as any).nonceForTest = nonce;
    const res = await finishLogin(e, flowCookie, state);
    expect(res.status).toBe(302);
    expect(checked).toEqual({ groupIds: [GROUP] });
  });

  it('fails closed (403) when an overage cannot be resolved', async () => {
    const e = testEnv();
    const kit = await setupEntra();
    const base = kit.idTokenClaims;
    kit.idTokenClaims = (n) => {
      const c = { ...base(n), hasgroups: true };
      delete (c as Record<string, unknown>).groups;
      return c;
    };
    kit.fm.on(`${AUTHORITY}/oauth2/v2.0/token`, async (req) => {
      const form = new URLSearchParams(await req.text());
      if (form.get('grant_type') === 'client_credentials') return jsonResponse({ access_token: 't', expires_in: 3600 });
      return jsonResponse({ id_token: await signJwt(kit.key, kit.idTokenClaims((kit as any).nonceForTest)) });
    });
    kit.fm.on(/checkMemberGroups$/, () => jsonResponse({ error: { code: 'Authorization_RequestDenied' } }, 403));
    const { flowCookie, state, nonce } = await startLogin(e, kit);
    (kit as any).nonceForTest = nonce;
    const res = await finishLogin(e, flowCookie, state);
    expect(res.status).toBe(403);
    expect((await json(res)).error.detail).toMatch(/GroupMember\.Read\.All/);
  });

  it('only surfaces the Entra error CODE, never reflected free text', async () => {
    const e = testEnv();
    const res = await call(e, '/auth/callback?error=access_denied&error_description=%3Cscript%3Ealert(1)%3C/script%3E');
    expect(res.status).toBe(401);
    const body = await json(res);
    expect(body.error.detail).toBe('access_denied');
    expect(JSON.stringify(body)).not.toContain('script');
  });

  it('rotates: a new login destroys the session the browser already held', async () => {
    const e = testEnv();
    const old = await login(e, 'old@msp.test');
    const kit = await setupEntra();
    const { flowCookie, state } = await startLogin(e, kit);
    const res = await finishLogin(e, flowCookie, state, old.cookie);
    expect(res.status).toBe(302);
    expect((await call(e, '/api/me', { headers: { cookie: old.cookie } })).status).toBe(401);
  });
});

describe('sessions + CSRF', () => {
  it('requires a session on every /api route except app-info', async () => {
    const e = testEnv();
    expect((await call(e, '/api/me')).status).toBe(401);
    expect((await call(e, '/api/tenants')).status).toBe(401);
    expect((await call(e, '/api/app-info')).status).toBe(200);
    // Path confusion: '/api/vmfoo' must NOT be treated as the VM plane (session bypass).
    expect((await call(e, '/api/vmfoo')).status).toBe(401);
  });

  it('rejects expired sessions and non-members', async () => {
    const e = testEnv();
    const s = await login(e);
    await e.DB.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'").run();
    expect((await ui(e, s, 'GET', '/api/me')).status).toBe(401);
    const n = await login(e, 'outsider@msp.test', false);
    expect((await ui(e, n, 'GET', '/api/me')).status).toBe(403);
  });

  it('caps the session TTL at 8 hours even if configured higher', async () => {
    const e = testEnv({ SESSION_TTL_SECONDS: '999999' });
    await login(e);
    const row = await e.DB.prepare('SELECT created_at, expires_at FROM sessions').first<{ created_at: string; expires_at: string }>();
    expect(Date.parse(row!.expires_at) - Date.parse(row!.created_at)).toBeLessThanOrEqual(8 * 3600 * 1000 + 1000);
  });

  it('enforces the CSRF token on state-changing routes', async () => {
    const e = testEnv();
    const s = await login(e);
    const body = { perMailboxConcurrency: 3 };
    const missing = await ui(e, s, 'PATCH', '/api/config', body, { 'x-csrf-token': '' });
    expect(missing.status).toBe(403);
    expect((await json(missing)).error.code).toBe('csrf');
    const wrong = await ui(e, s, 'PATCH', '/api/config', body, { 'x-csrf-token': 'x'.repeat(32) });
    expect(wrong.status).toBe(403);
    const ok = await ui(e, s, 'PATCH', '/api/config', body);
    expect(ok.status).toBe(200);
  });

  it('refuses cross-site requests even with a valid token (fetch metadata / Origin)', async () => {
    const e = testEnv();
    const s = await login(e);
    const body = { perMailboxConcurrency: 3 };
    expect((await ui(e, s, 'PATCH', '/api/config', body, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await ui(e, s, 'PATCH', '/api/config', body, { 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect((await ui(e, s, 'PATCH', '/api/config', body, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await ui(e, s, 'PATCH', '/api/config', body, { origin: 'null' })).status).toBe(403);
  });

  it('logout requires CSRF and invalidates the session server-side', async () => {
    const e = testEnv();
    const s = await login(e);
    const noToken = await call(e, '/auth/logout', { method: 'POST', headers: { cookie: s.cookie } });
    expect(noToken.status).toBe(403);
    const res = await call(e, '/auth/logout', { method: 'POST', headers: { cookie: s.cookie, 'x-csrf-token': s.csrf } });
    expect(res.status).toBe(200);
    expect(cookieFrom(res, '__Host-es_session')).toMatch(/Max-Age=0/);
    expect((await ui(e, s, 'GET', '/api/me')).status).toBe(401);
    expect(await e.DB.prepare("SELECT action FROM audit_log WHERE action='sign_out'").first()).not.toBeNull();
  });

  it('per-session rate limit returns 429 with Retry-After', async () => {
    const e = testEnv();
    const s = await login(e);
    let last: Response | undefined;
    for (let i = 0; i < 121; i++) last = await ui(e, s, 'GET', '/api/budget');
    expect(last!.status).toBe(429);
    expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});

describe('error envelope + headers', () => {
  it('unknown API paths are a JSON 404 envelope, not the SPA', async () => {
    const e = testEnv();
    const s = await login(e);
    const res = await ui(e, s, 'GET', '/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect((await json(res)).error.code).toBe('not_found');
  });

  it('malformed JSON is a 400 validation envelope', async () => {
    const e = testEnv();
    const s = await login(e);
    const res = await ui(e, s, 'POST', '/api/jobs', '{not json', { 'content-type': 'application/json' });
    expect(res.status).toBe(400);
    expect((await json(res)).error.code).toBe('validation');
  });

  it('oversized bodies are refused', async () => {
    const e = testEnv();
    const s = await login(e);
    const res = await ui(e, s, 'PATCH', '/api/config', JSON.stringify({ pad: 'x'.repeat(20_000) }), { 'content-type': 'application/json' });
    expect(res.status).toBe(400);
  });

  it('unexpected errors do not leak messages or stacks', async () => {
    const e = testEnv({ MASTER_ENCRYPTION_KEY: 'bm90LWEta2V5' });
    const s = await login(e);
    const res = await ui(e, s, 'POST', '/api/tenants', {
      role: 'source',
      tenantId: '55555555-5555-4555-8555-555555555555',
      clientId: '66666666-6666-4666-8666-666666666666',
      clientSecret: 'super-secret-value',
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('super-secret-value');
    expect(text).not.toMatch(/at .*\.ts/);
  });

  it('sets security headers on API and SPA responses', async () => {
    const e = testEnv();
    const s = await login(e);
    const api = await ui(e, s, 'GET', '/api/me');
    expect(api.headers.get('x-content-type-options')).toBe('nosniff');
    expect(api.headers.get('x-frame-options')).toBe('DENY');
    expect(api.headers.get('cache-control')).toBe('no-store');
    expect(api.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(api.headers.get('strict-transport-security')).toContain('max-age=');
    const spa = await call(e, '/dashboard');
    expect(spa.status).toBe(200);
    expect(spa.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(spa.headers.get('content-security-policy')).toContain("script-src 'self'");
  });
});
