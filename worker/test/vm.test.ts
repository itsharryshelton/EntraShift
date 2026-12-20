import { describe, expect, it } from 'vitest';
import {
  ACCESS_CERTS,
  accessKit,
  call,
  json,
  jsonResponse,
  jobRow,
  login,
  makeSigningKey,
  mockFetch,
  now,
  seedJob,
  signJwt,
  testEnv,
  ui,
  vm,
} from './helpers';
import { encryptSecret, tenantSecretAad } from '../src/lib/crypto';

describe('Cloudflare Access JWT on /api/vm/*', () => {
  it('accepts a valid service-token assertion', async () => {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    const res = await vm(e, kit, 'GET', '/api/vm/config');
    expect(res.status).toBe(200);
    const cfg = await json(res);
    expect(cfg.minPollIntervalSec).toBe(30);
    expect(cfg.paused).toBe(false);
  });

  it('rejects a missing assertion and ignores browser sessions', async () => {
    const e = testEnv();
    mockFetch();
    expect((await call(e, '/api/vm/config')).status).toBe(401);
    const s = await login(e);
    expect((await ui(e, s, 'GET', '/api/vm/config')).status).toBe(401);
  });

  const bad: Array<[string, Record<string, unknown>]> = [
    ['wrong audience', { aud: ['some-other-app'] }],
    ['wrong issuer', { iss: 'https://evil.cloudflareaccess.com' }],
    ['expired', { exp: now() - 600 }],
    ['no expiry', { exp: undefined }],
    ['issued in the future', { iat: now() + 3600 }],
  ];
  it.each(bad)('rejects an assertion with %s', async (_n, claims) => {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    const res = await call(e, '/api/vm/config', { headers: { 'cf-access-jwt-assertion': await kit.token(claims) } });
    expect(res.status).toBe(401);
  });

  it('rejects an assertion signed by a foreign key with the same kid', async () => {
    const e = testEnv();
    const fm = mockFetch();
    await accessKit(fm);
    const forged = await signJwt(await makeSigningKey('access-key-1'), {
      aud: ['test-access-aud'],
      iss: 'https://team.cloudflareaccess.com',
      exp: now() + 300,
      common_name: 'x',
    });
    expect((await call(e, '/api/vm/config', { headers: { 'cf-access-jwt-assertion': forged } })).status).toBe(401);
  });

  it('rejects garbage tokens with 401 (not 400/500)', async () => {
    const e = testEnv();
    const fm = mockFetch();
    await accessKit(fm);
    for (const t of ['abc', 'a.b.c', '!!!.###.$$$', `${btoa('{"alg":"none"}')}.e30.`]) {
      const res = await call(e, '/api/vm/config', { headers: { 'cf-access-jwt-assertion': t } });
      expect(res.status).toBe(401);
    }
  });

  it('only accepts SERVICE tokens — an interactive Access user is refused', async () => {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    const t = await kit.token({ common_name: undefined, email: 'someone@msp.test', sub: 'user-sub' });
    expect((await call(e, '/api/vm/config', { headers: { 'cf-access-jwt-assertion': t } })).status).toBe(403);
  });

  it('enforces the optional service-token allow-list', async () => {
    const e = testEnv({ CF_ACCESS_SERVICE_TOKEN_IDS: 'the-engine.access, another.access' });
    const fm = mockFetch();
    const kit = await accessKit(fm);
    const other = await kit.token({ common_name: 'some-other-token.access' });
    expect((await call(e, '/api/vm/config', { headers: { 'cf-access-jwt-assertion': other } })).status).toBe(403);
    const mine = await kit.token({ common_name: 'the-engine.access' });
    expect((await call(e, '/api/vm/config', { headers: { 'cf-access-jwt-assertion': mine } })).status).toBe(200);
  });

  it('fails closed when Access is not configured', async () => {
    const e = testEnv({ CF_ACCESS_TEAM_DOMAIN: 'https://REPLACE.cloudflareaccess.com' });
    const fm = mockFetch();
    const kit = await accessKit(fm);
    expect((await vm(e, kit, 'GET', '/api/vm/config')).status).toBe(401);
    expect(fm.count(ACCESS_CERTS)).toBe(0);
  });

  it('caches the JWKS and refetches once on an unknown kid (key rotation)', async () => {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    await vm(e, kit, 'GET', '/api/vm/config');
    await vm(e, kit, 'GET', '/api/vm/config');
    expect(fm.count(ACCESS_CERTS)).toBe(1);

    const rotated = await makeSigningKey('access-key-2');
    fm.on(ACCESS_CERTS, () => jsonResponse({ keys: [kit.key.jwk, rotated.jwk] }));
    // Within the 60s refetch guard an unknown kid is NOT refetched (forged-kid flood protection)…
    const t2 = await signJwt(rotated, { aud: ['test-access-aud'], iss: 'https://team.cloudflareaccess.com', exp: now() + 60, common_name: 'x' });
    expect((await call(e, '/api/vm/config', { headers: { 'cf-access-jwt-assertion': t2 } })).status).toBe(401);
    expect(fm.count(ACCESS_CERTS)).toBe(1);
    // …after it, the rotated key is picked up with a single refetch.
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      expect((await call(e, '/api/vm/config', { headers: { 'cf-access-jwt-assertion': t2 } })).status).toBe(200);
    } finally {
      Date.now = realNow;
    }
    expect(fm.count(ACCESS_CERTS)).toBe(2);
  });
});

const SRC_TID = '55555555-5555-4555-8555-555555555555';
const SRC_CLIENT = '66666666-6666-4666-8666-666666666666';

async function seedTenant(e: ReturnType<typeof testEnv>, role: 'source' | 'destination', secret = 'tenant-secret', legacy = false) {
  const t = { role, tenantId: SRC_TID, clientId: SRC_CLIENT };
  let ct: { ciphertext: string; iv: string };
  if (legacy) {
    const raw = Uint8Array.from(atob(e.MASTER_ENCRYPTION_KEY), (ch) => ch.charCodeAt(0));
    const k = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const c = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, new TextEncoder().encode(secret)));
    ct = { ciphertext: btoa(String.fromCharCode(...c)), iv: btoa(String.fromCharCode(...iv)) };
  } else {
    ct = await encryptSecret(e.MASTER_ENCRYPTION_KEY, secret, tenantSecretAad(t));
  }
  const id = crypto.randomUUID();
  await e.DB.prepare(
    `INSERT INTO tenants (id, role, tenant_id, client_id, secret_ciphertext, secret_iv, status, created_at)
     VALUES (?,?,?,?,?,?,'connected',?)`,
  )
    .bind(id, role, SRC_TID, SRC_CLIENT, ct.ciphertext, ct.iv, new Date().toISOString())
    .run();
  return id;
}

const TOKEN_URL = `https://login.microsoftonline.com/${SRC_TID}/oauth2/v2.0/token`;

describe('POST /api/vm/token', () => {
  it('mints a short-lived Graph token with the decrypted secret and caches it', async () => {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    await seedTenant(e, 'source', 's3cret!');
    let seenSecret = '';
    fm.on(TOKEN_URL, async (req) => {
      const f = new URLSearchParams(await req.text());
      seenSecret = f.get('client_secret')!;
      expect(f.get('scope')).toBe('https://graph.microsoft.com/.default');
      return jsonResponse({ access_token: 'graph-at', expires_in: 3599 });
    });
    const r1 = await vm(e, kit, 'POST', '/api/vm/token', { tenantRole: 'source' });
    expect(r1.status).toBe(200);
    const b = await json(r1);
    expect(b).toMatchObject({ accessToken: 'graph-at', tenantId: SRC_TID });
    expect(Date.parse(b.expiresAt)).toBeGreaterThan(Date.now());
    expect(JSON.stringify(b)).not.toContain('s3cret!');
    expect(seenSecret).toBe('s3cret!');
    await vm(e, kit, 'POST', '/api/vm/token', { tenantRole: 'source' });
    expect(fm.count(TOKEN_URL)).toBe(1);
  });

  it('refuses any scope other than Graph .default', async () => {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    await seedTenant(e, 'source');
    const res = await vm(e, kit, 'POST', '/api/vm/token', { tenantRole: 'source', scope: 'https://management.azure.com/.default' });
    expect(res.status).toBe(400);
    expect(fm.count(TOKEN_URL)).toBe(0);
  });

  it('validates the role and reports a missing tenant as 404', async () => {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    expect((await vm(e, kit, 'POST', '/api/vm/token', { tenantRole: 'admin' })).status).toBe(400);
    expect((await vm(e, kit, 'POST', '/api/vm/token', { tenantRole: 'destination' })).status).toBe(404);
  });

  it('a disconnected tenant is never served from the token cache', async () => {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    const id = await seedTenant(e, 'source');
    fm.on(TOKEN_URL, () => jsonResponse({ access_token: 'graph-at', expires_in: 3599 }));
    expect((await vm(e, kit, 'POST', '/api/vm/token', { tenantRole: 'source' })).status).toBe(200);
    await e.DB.prepare('DELETE FROM tenants WHERE id = ?').bind(id).run();
    expect((await vm(e, kit, 'POST', '/api/vm/token', { tenantRole: 'source' })).status).toBe(404);
  });

  it('upgrades a legacy (pre-AAD) ciphertext to the AAD-bound format on first use', async () => {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    const id = await seedTenant(e, 'source', 'legacy-secret', true);
    let seen = '';
    fm.on(TOKEN_URL, async (req) => {
      seen = new URLSearchParams(await req.text()).get('client_secret')!;
      return jsonResponse({ access_token: 'graph-at', expires_in: 3599 });
    });
    expect((await vm(e, kit, 'POST', '/api/vm/token', { tenantRole: 'source' })).status).toBe(200);
    expect(seen).toBe('legacy-secret');
    const row = await e.DB.prepare('SELECT secret_ciphertext FROM tenants WHERE id = ?').bind(id).first<{ secret_ciphertext: string }>();
    expect(row!.secret_ciphertext.startsWith('v2:')).toBe(true);
  });

  it('a ciphertext swapped into another role row cannot be decrypted (AAD binding)', async () => {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    await seedTenant(e, 'source', 'source-secret');
    const dst = await seedTenant(e, 'destination', 'dest-secret');
    // An attacker with D1 write access copies the SOURCE ciphertext into the DESTINATION row.
    await e.DB.prepare(
      `UPDATE tenants SET secret_ciphertext = (SELECT secret_ciphertext FROM tenants WHERE role='source'),
         secret_iv = (SELECT secret_iv FROM tenants WHERE role='source') WHERE id = ?`,
    )
      .bind(dst)
      .run();
    fm.on(TOKEN_URL, () => jsonResponse({ access_token: 'x', expires_in: 3599 }));
    const res = await vm(e, kit, 'POST', '/api/vm/token', { tenantRole: 'destination' });
    expect(res.status).toBe(500);
    expect(fm.count(TOKEN_URL)).toBe(0);
  });

  it('a non-JSON identity-provider error is a token_error, not a 400', async () => {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    await seedTenant(e, 'source');
    fm.on(TOKEN_URL, () => new Response('<html>502 Bad Gateway</html>', { status: 502 }));
    const res = await vm(e, kit, 'POST', '/api/vm/token', { tenantRole: 'source' });
    expect(res.status).toBe(502);
    expect((await json(res)).error.code).toBe('token_error');
  });

  it('bad or expired client credentials are token_invalid_client (424), not a retryable token_error', async () => {
    const cases = [
      { status: 401, body: { error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.' } },
      { status: 401, body: { error: 'invalid_client', error_description: 'AADSTS7000222: The provided client secret keys are expired.' } },
      { status: 400, body: { error: 'unauthorized_client', error_description: 'AADSTS700016: Application not found in the directory.' } },
      { status: 400, body: { error: 'invalid_request', error_description: 'AADSTS90002: Tenant not found.' } },
    ];
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    for (const c of cases) {
      await seedTenant(e, 'source', `secret-${c.status}`);
      fm.on(TOKEN_URL, () => jsonResponse(c.body, c.status));
      const res = await vm(e, kit, 'POST', '/api/vm/token', { tenantRole: 'source' });
      expect(res.status).toBe(424);
      const body = await json(res);
      expect(body.error.code).toBe('token_invalid_client');
      expect(body.error.detail).toMatch(/AADSTS/);
      expect(body.error.detail).toMatch(/Rotate the client secret/);
      expect(JSON.stringify(body)).not.toContain(`secret-${c.status}`);
      await e.DB.prepare('DELETE FROM tenants').run();
    }
  });

  it('Entra throttling or 5xx stays a transient token_error', async () => {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    for (const [status, body] of [
      [429, { error: 'temporarily_unavailable', error_description: 'AADSTS50196: loop detected' }],
      [503, { error: 'temporarily_unavailable', error_description: 'AADSTS90033: transient error' }],
      [500, { error: 'invalid_client', error_description: 'AADSTS7000215: odd 5xx' }],
    ] as const) {
      await seedTenant(e, 'source');
      fm.on(TOKEN_URL, () => jsonResponse(body, status));
      const res = await vm(e, kit, 'POST', '/api/vm/token', { tenantRole: 'source' });
      expect(res.status).toBe(502);
      expect((await json(res)).error.code).toBe('token_error');
      await e.DB.prepare('DELETE FROM tenants').run();
    }
  });
});

describe('VM job writes', () => {
  async function setup() {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    return { e, fm, kit };
  }

  it('GET /api/vm/jobs/:id returns the Job shape incl. checkpoint', async () => {
    const { e, kit } = await setup();
    const id = await seedJob(e, { status: 'running' });
    await e.DB.prepare(`UPDATE jobs SET checkpoint = '{"cursor":"abc"}' WHERE id = ?`).bind(id).run();
    const res = await vm(e, kit, 'GET', `/api/vm/jobs/${id}`);
    const job = await json(res);
    expect(job).toMatchObject({ id, status: 'running', checkpoint: { cursor: 'abc' }, workload: 'exchange', dispatchSeq: 1 });
    expect((await vm(e, kit, 'GET', '/api/vm/jobs/nope')).status).toBe(404);
  });

  it('GET /api/vm/jobs/:id exposes the current dispatchSeq (engine drops older messages)', async () => {
    const { e, kit } = await setup();
    const id = await seedJob(e, { status: 'running' });
    await e.DB.prepare('UPDATE jobs SET dispatch_seq = 7 WHERE id = ?').bind(id).run();
    expect((await json(await vm(e, kit, 'GET', `/api/vm/jobs/${id}`))).dispatchSeq).toBe(7);
  });

  it('a corrupt stored checkpoint does not make the job unreadable', async () => {
    const { e, kit } = await setup();
    const id = await seedJob(e, { status: 'running' });
    await e.DB.prepare(`UPDATE jobs SET checkpoint = '{broken' WHERE id = ?`).bind(id).run();
    const res = await vm(e, kit, 'GET', `/api/vm/jobs/${id}`);
    expect(res.status).toBe(200);
    expect((await json(res)).checkpoint).toBeNull();
  });

  describe('status transitions', () => {
    it('validates the status enum and refuses control-plane-only states', async () => {
      const { e, kit } = await setup();
      const id = await seedJob(e, { status: 'queued' });
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/status`, { status: 'hacked' })).status).toBe(400);
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/status`, { status: 'queued' })).status).toBe(400);
    });

    it('queued → running stamps started_at; → completed stamps completed_at', async () => {
      const { e, kit } = await setup();
      const id = await seedJob(e, { status: 'queued' });
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/status`, { status: 'running' })).status).toBe(200);
      let row = await jobRow(e, id);
      expect(row.started_at).toBeTruthy();
      expect(row.completed_at).toBeNull();
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/status`, { status: 'completed' })).status).toBe(200);
      row = await jobRow(e, id);
      expect(row.status).toBe('completed');
      expect(row.completed_at).toBeTruthy();
    });

    it('the engine cannot resurrect a cancelled job (cancel wins), but re-reporting it is idempotent', async () => {
      const { e, kit } = await setup();
      const id = await seedJob(e, { status: 'cancelled' });
      const res = await vm(e, kit, 'POST', `/api/vm/jobs/${id}/status`, { status: 'completed' });
      expect(res.status).toBe(409);
      expect((await json(res)).error.code).toBe('conflict');
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/status`, { status: 'cancelled' })).status).toBe(200);
      expect((await jobRow(e, id)).status).toBe('cancelled');
    });

    it('records the distinct failure state with clipped error detail', async () => {
      const { e, kit } = await setup();
      const id = await seedJob(e, { status: 'running' });
      const res = await vm(e, kit, 'POST', `/api/vm/jobs/${id}/status`, {
        status: 'permission_revoked',
        errorClass: 'Forbidden',
        errorDetail: 'x'.repeat(10_000),
      });
      expect(res.status).toBe(200);
      const row = await jobRow(e, id);
      expect(row.status).toBe('permission_revoked');
      expect(row.error_detail.length).toBe(4000);
    });

    it('404 for an unknown job', async () => {
      const { e, kit } = await setup();
      expect((await vm(e, kit, 'POST', '/api/vm/jobs/missing/status', { status: 'running' })).status).toBe(404);
    });
  });

  describe('progress floor (≤1 write / job / 30 s)', () => {
    it('accepts the first write and 429s a second one inside the window with Retry-After', async () => {
      const { e, kit } = await setup();
      const id = await seedJob(e, { status: 'running' });
      const p = { status: 'running', progressCurrent: 10, bytesDone: 100 };
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, p)).status).toBe(200);
      const r2 = await vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { ...p, progressCurrent: 11 });
      expect(r2.status).toBe(429);
      expect((await json(r2)).error.code).toBe('rate_limited');
      const ra = Number(r2.headers.get('retry-after'));
      expect(ra).toBeGreaterThan(25);
      expect(ra).toBeLessThanOrEqual(30);
      expect((await jobRow(e, id)).progress_current).toBe(10);
    });

    it('allows the next write once the floor has elapsed', async () => {
      const { e, kit } = await setup();
      const id = await seedJob(e, { status: 'running', lastProgressAt: new Date(Date.now() - 31_000).toISOString() });
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'running', progressCurrent: 5 })).status).toBe(200);
    });

    it('is atomic: two concurrent writes → exactly one succeeds', async () => {
      const { e, kit } = await setup();
      const id = await seedJob(e, { status: 'running' });
      const rs = await Promise.all([
        vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'running', progressCurrent: 1 }),
        vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'running', progressCurrent: 2 }),
        vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'running', progressCurrent: 3 }),
      ]);
      expect(rs.map((r) => r.status).sort()).toEqual([200, 429, 429]);
    });

    it('lets a pass-boundary write (status change or new delta token) through after 5 s, never sooner', async () => {
      const { e, kit } = await setup();
      const id = await seedJob(e, { status: 'running', lastProgressAt: new Date(Date.now() - 2_000).toISOString() });
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'backing_off' })).status).toBe(429);
      await e.DB.prepare('UPDATE jobs SET last_progress_at = ? WHERE id = ?').bind(new Date(Date.now() - 6_000).toISOString(), id).run();
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'backing_off' })).status).toBe(200);
      await e.DB.prepare('UPDATE jobs SET last_progress_at = ? WHERE id = ?').bind(new Date(Date.now() - 6_000).toISOString(), id).run();
      // Same status, same (no) delta token → still floored.
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'backing_off' })).status).toBe(429);
      // Same status but a NEW delta token (pass complete) → allowed.
      const r = await vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'backing_off', deltaToken: 'delta-1' });
      expect(r.status).toBe(200);
      expect((await jobRow(e, id)).delta_token).toBe('delta-1');
    });

    it('honours a raised minPollIntervalSec and advertises the enforced floor', async () => {
      const { e, kit } = await setup();
      await e.DB.prepare("UPDATE config SET value = '120' WHERE key = 'minPollIntervalSec'").run();
      const id = await seedJob(e, { status: 'running', lastProgressAt: new Date(Date.now() - 60_000).toISOString() });
      const r = await vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'running' });
      expect(r.status).toBe(429);
      expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(55);
      expect((await json(await vm(e, kit, 'GET', '/api/vm/config'))).minPollIntervalSec).toBe(120);
    });

    it('never lets the deployment floor be undercut by config', async () => {
      const { e, kit } = await setup();
      await e.DB.prepare("UPDATE config SET value = '5' WHERE key = 'minPollIntervalSec'").run();
      expect((await json(await vm(e, kit, 'GET', '/api/vm/config'))).minPollIntervalSec).toBe(30);
    });

    it('refuses progress on a terminal job (409) — an engineer cancel is not overwritten', async () => {
      const { e, kit } = await setup();
      const id = await seedJob(e, { status: 'cancelled' });
      const r = await vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'running', progressCurrent: 9 });
      expect(r.status).toBe(409);
      expect((await jobRow(e, id)).status).toBe('cancelled');
    });

    it('validates numeric fields', async () => {
      const { e, kit } = await setup();
      const id = await seedJob(e, { status: 'running' });
      for (const bad of [{ progressCurrent: -1 }, { bytesDone: 1.5 }, { progressTotal: 'many' }, { deltaToken: 42 }]) {
        expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'running', ...bad })).status).toBe(400);
      }
    });

    it('404 for an unknown job', async () => {
      const { e, kit } = await setup();
      expect((await vm(e, kit, 'POST', '/api/vm/jobs/missing/progress', { status: 'running' })).status).toBe(404);
    });
  });

  describe('checkpoint', () => {
    it('persists the resume point (also on a cancelled job) and validates size/shape', async () => {
      const { e, kit } = await setup();
      const id = await seedJob(e, { status: 'cancelled' });
      const ok = await vm(e, kit, 'POST', `/api/vm/jobs/${id}/checkpoint`, { checkpoint: { folder: 'Inbox', cursor: 7 }, progressCurrent: 7, bytesDone: 70 });
      expect(ok.status).toBe(200);
      const row = await jobRow(e, id);
      expect(JSON.parse(row.checkpoint)).toEqual({ folder: 'Inbox', cursor: 7 });
      expect(row.progress_current).toBe(7);
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/checkpoint`, { checkpoint: [1, 2] })).status).toBe(400);
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/checkpoint`, { checkpoint: { big: 'x'.repeat(600_000) } })).status).toBe(400);
      expect((await vm(e, kit, 'POST', '/api/vm/jobs/missing/checkpoint', { checkpoint: {} })).status).toBe(404);
    });
  });

  describe('items', () => {
    it('inserts a batch and reports the count', async () => {
      const { e, kit } = await setup();
      const id = await seedJob(e, { status: 'running' });
      const items = Array.from({ length: 50 }, (_, i) => ({
        itemId: `item-${i}`,
        folderPath: '/Inbox',
        status: i % 2 ? 'failed' : 'skipped',
        errorClass: 'TooLarge',
        errorDetail: i === 0 ? 'y'.repeat(9000) : 'too big',
      }));
      const res = await vm(e, kit, 'POST', `/api/vm/jobs/${id}/items`, { items });
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({ inserted: 50 });
      const n = await e.DB.prepare('SELECT COUNT(*) AS n, MAX(LENGTH(error_detail)) AS m FROM job_items WHERE job_id = ?').bind(id).first<{ n: number; m: number }>();
      expect(n).toEqual({ n: 50, m: 4000 });
    });

    it('bounds the batch size and validates each item', async () => {
      const { e, kit } = await setup();
      const id = await seedJob(e, { status: 'running' });
      const one = { itemId: 'a', status: 'skipped', errorClass: 'x', errorDetail: 'y' };
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/items`, { items: Array(501).fill(one) })).status).toBe(400);
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/items`, { items: [{ ...one, status: 'ok' }] })).status).toBe(400);
      expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/items`, { items: [{ ...one, itemId: '' }] })).status).toBe(400);
      expect((await vm(e, kit, 'POST', '/api/vm/jobs/missing/items', { items: [one] })).status).toBe(404);
    });
  });
});

