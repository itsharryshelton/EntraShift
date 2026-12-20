import { describe, expect, it } from 'vitest';
import {
  auditActions,
  countD1,
  fakeGraphToken,
  json,
  jsonResponse,
  login,
  mockFetch,
  parseCsvRows,
  seedUser,
  testEnv,
  ui,
  type FetchMock,
} from './helpers';
import { decryptSecret, encryptSecret, generateTempPassword, tenantSecretAad } from '../src/lib/crypto';

const DST_TID = '77777777-7777-4777-8777-777777777777';
const SRC_TID = '55555555-5555-4555-8555-555555555555';
const CLIENT = '66666666-6666-4666-8666-666666666666';

async function connect(e: ReturnType<typeof testEnv>, role: 'source' | 'destination') {
  const tenantId = role === 'source' ? SRC_TID : DST_TID;
  const ct = await encryptSecret(e.MASTER_ENCRYPTION_KEY, `${role}-secret`, tenantSecretAad({ role, tenantId, clientId: CLIENT }));
  await e.DB.prepare(
    `INSERT INTO tenants (id, role, tenant_id, client_id, secret_ciphertext, secret_iv, status, created_at)
     VALUES (?,?,?,?,?,?,'connected',?)`,
  )
    .bind(crypto.randomUUID(), role, tenantId, CLIENT, ct.ciphertext, ct.iv, new Date().toISOString())
    .run();
}

function graphTokens(fm: FetchMock) {
  for (const tid of [SRC_TID, DST_TID]) {
    fm.on(`https://login.microsoftonline.com/${tid}/oauth2/v2.0/token`, () =>
      jsonResponse({ access_token: `tok-${tid}`, expires_in: 3599 }),
    );
  }
}

/** Graph $batch mock: creates succeed unless the UPN starts with "fail". */
function graphBatchMock(fm: FetchMock, created: Array<Record<string, any>>) {
  fm.on('https://graph.microsoft.com/v1.0/$batch', async (req) => {
    const body = (await req.json()) as { requests: Array<{ id: string; method: string; url: string; body?: any }> };
    expect(body.requests.length).toBeLessThanOrEqual(20);
    return jsonResponse({
      responses: body.requests.map((r) => {
        if (r.method === 'POST' && r.url === '/users') {
          if (r.body.userPrincipalName.startsWith('fail')) {
            return { id: r.id, status: 400, body: { error: { code: 'Request_BadRequest', message: 'domain not verified' } } };
          }
          created.push(r.body);
          return { id: r.id, status: 201, body: { id: `obj-${created.length}`, userPrincipalName: r.body.userPrincipalName } };
        }
        if (r.method === 'GET' && r.url.startsWith('/users?')) {
          return { id: r.id, status: 200, body: { value: [{ displayName: 'Source Name', givenName: 'Src', surname: 'Name' }] } };
        }
        return { id: r.id, status: 200, body: {} };
      }),
    });
  });
}

describe('POST /api/provision → POST /api/passwords/download', () => {
  it('provisions via Graph $batch, stores AAD-bound ciphertext, and the CSV is one-time', async () => {
    const e = testEnv();
    const s = await login(e);
    await connect(e, 'source');
    await connect(e, 'destination');
    const fm = mockFetch();
    graphTokens(fm);
    const created: Array<Record<string, any>> = [];
    graphBatchMock(fm, created);

    const ok = await seedUser(e, { mappingStatus: 'auto_create', autoCreateTarget: true, targetUpn: 'new.user@dest.test' });
    const bad = await seedUser(e, { mappingStatus: 'auto_create', autoCreateTarget: true, targetUpn: 'fail@dest.test' });
    const notAuto = await seedUser(e, { mappingStatus: 'mapped' });

    const res = await ui(e, s, 'POST', '/api/provision', { migrationUserIds: [ok, bad, notAuto] });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.provisioned).toEqual([{ migrationUserId: ok, targetUpn: 'new.user@dest.test' }]);
    expect(body.failed.map((f: any) => f.migrationUserId).sort()).toEqual([bad, notAuto].sort());
    expect(body.failed.find((f: any) => f.migrationUserId === bad).reason).toMatch(/domain not verified/);
    expect(body.credentialsPending).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(created[0]!.passwordProfile.password.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

    // Created with force-change + enriched source metadata + a sanitised mailNickname.
    expect(created[0]).toMatchObject({
      userPrincipalName: 'new.user@dest.test',
      displayName: 'Source Name',
      mailNickname: 'new.user',
      passwordProfile: { forceChangePasswordNextSignIn: true },
    });
    const password = created[0]!.passwordProfile.password as string;

    // Stored only as v2 ciphertext; mapping → provisioned; audited.
    const cred = await e.DB.prepare('SELECT * FROM provisioned_credentials').first<Record<string, string>>();
    expect(cred!.password_ciphertext!.startsWith('v2:')).toBe(true);
    expect(cred!.password_ciphertext).not.toContain(password);
    expect((await e.DB.prepare('SELECT mapping_status FROM migration_users WHERE id = ?').bind(ok).first())!.mapping_status).toBe('provisioned');
    expect((await auditActions(e)).filter((a) => a === 'provision')).toHaveLength(2); // success + failure

    expect((await json(await ui(e, s, 'GET', '/api/passwords'))).pending).toBe(1);

    // Acknowledge flag required.
    expect((await ui(e, s, 'POST', '/api/passwords/download')).status).toBe(400);
    expect((await ui(e, s, 'POST', '/api/passwords/download', { acknowledge: false })).status).toBe(400);
    // The old side-effecting GET is gone (and must never purge anything).
    expect((await ui(e, s, 'GET', '/api/passwords/download?acknowledge=true')).status).toBe(404);
    expect((await json(await ui(e, s, 'GET', '/api/passwords'))).pending).toBe(1);

    const dl = await ui(e, s, 'POST', '/api/passwords/download', { acknowledge: true });
    expect(dl.status).toBe(200);
    expect(dl.headers.get('cache-control')).toMatch(/no-store/);
    expect(dl.headers.get('content-disposition')).toMatch(/attachment/);
    const rows = parseCsvRows(await dl.text());
    expect(rows[0]).toEqual(['TargetUpn', 'TemporaryPassword', 'ForceChangeAtNextSignIn']);
    expect(rows[1]).toEqual(['new.user@dest.test', password, 'true']);

    // Purged: ciphertext gone, second download 404, audited.
    const after = await e.DB.prepare('SELECT password_ciphertext, password_iv, downloaded_at FROM provisioned_credentials').first<Record<string, string>>();
    expect(after).toMatchObject({ password_ciphertext: '', password_iv: '' });
    expect(after!.downloaded_at).toBeTruthy();
    expect((await ui(e, s, 'POST', '/api/passwords/download', { acknowledge: true })).status).toBe(404);
    expect(await auditActions(e)).toContain('password_csv_download');
    expect((await json(await ui(e, s, 'GET', '/api/passwords'))).pending).toBe(0);
  });

  it('concurrent downloads: exactly one receives the passwords', async () => {
    const e = testEnv();
    const s = await login(e);
    const u = await seedUser(e, { mappingStatus: 'provisioned' });
    for (let i = 0; i < 3; i++) {
      const id = crypto.randomUUID();
      const { credentialAad } = await import('../src/lib/crypto');
      const enc = await encryptSecret(e.MASTER_ENCRYPTION_KEY, `pw-${i}`, credentialAad({ id, migrationUserId: u, targetUpn: `u${i}@d.test` }));
      await e.DB.prepare(
        'INSERT INTO provisioned_credentials (id, migration_user_id, target_upn, password_ciphertext, password_iv, created_at) VALUES (?,?,?,?,?,?)',
      )
        .bind(id, u, `u${i}@d.test`, enc.ciphertext, enc.iv, new Date(Date.now() + i).toISOString())
        .run();
    }
    const [a, b] = await Promise.all([
      ui(e, s, 'POST', '/api/passwords/download', { acknowledge: true }),
      ui(e, s, 'POST', '/api/passwords/download?acknowledge=true'),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 404]);
    const winner = a.status === 200 ? a : b;
    const rows = parseCsvRows(await winner.text());
    expect(rows.slice(1).map((r) => r[1])).toEqual(['pw-0', 'pw-1', 'pw-2']);
  });

  it('requires the CSRF token and a same-origin request, and refusals purge nothing', async () => {
    const e = testEnv();
    const s = await login(e);
    const u = await seedUser(e, { mappingStatus: 'provisioned' });
    const id = crypto.randomUUID();
    const { credentialAad } = await import('../src/lib/crypto');
    const enc = await encryptSecret(e.MASTER_ENCRYPTION_KEY, 'pw', credentialAad({ id, migrationUserId: u, targetUpn: 'u@d.test' }));
    await e.DB.prepare(
      'INSERT INTO provisioned_credentials (id, migration_user_id, target_upn, password_ciphertext, password_iv, created_at) VALUES (?,?,?,?,?,?)',
    )
      .bind(id, u, 'u@d.test', enc.ciphertext, enc.iv, new Date().toISOString())
      .run();
    const ack = { acknowledge: true };
    const cases: Array<Record<string, string>> = [
      { 'x-csrf-token': '' }, // missing token
      { 'x-csrf-token': 'wrong' },
      { 'sec-fetch-site': 'cross-site' },
      { origin: 'https://evil.example' },
    ];
    for (const headers of cases) {
      const res = await ui(e, s, 'POST', '/api/passwords/download', ack, headers);
      expect(res.status).toBe(403);
      expect((await json(res)).error.code).toBe('csrf');
    }
    expect((await json(await ui(e, s, 'GET', '/api/passwords'))).pending).toBe(1);
  });

  it('does a constant number of Graph + D1 round trips for 40 users', async () => {
    const e = testEnv();
    const s = await login(e);
    await connect(e, 'destination');
    const fm = mockFetch();
    graphTokens(fm);
    graphBatchMock(fm, []);
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) ids.push(await seedUser(e, { mappingStatus: 'auto_create', autoCreateTarget: true, targetUpn: `p${i}@dest.test` }));
    const d1 = countD1(e);
    const res = await ui(e, s, 'POST', '/api/provision', { migrationUserIds: ids });
    expect((await json(res)).provisioned).toHaveLength(40);
    const external = fm.calls.length;
    expect(external).toBeLessThanOrEqual(1 + 2 * 2); // 1 token + 2 chunks × (create + drive)
    expect(d1.trips).toBeLessThan(15);
  });

  it('already-provisioned users are not re-created', async () => {
    const e = testEnv();
    const s = await login(e);
    await connect(e, 'destination');
    const fm = mockFetch();
    graphTokens(fm);
    const u = await seedUser(e, { mappingStatus: 'provisioned', autoCreateTarget: true });
    const res = await json(await ui(e, s, 'POST', '/api/provision', { migrationUserIds: [u] }));
    expect(res.failed[0].reason).toBe('already provisioned');
    expect(fm.calls).toHaveLength(0);
  });

  it('generated passwords never start with a spreadsheet formula trigger', () => {
    for (let i = 0; i < 500; i++) expect(generateTempPassword()).toMatch(/^[A-Za-z0-9]/);
  });
});

describe('PATCH /api/migration-users/:id/mapping', () => {
  it("'mapped' with an explicit UPN is verified against the destination directory", async () => {
    const e = testEnv();
    const s = await login(e);
    await connect(e, 'destination');
    const fm = mockFetch();
    graphTokens(fm);
    fm.on('https://graph.microsoft.com/v1.0/users?', (req) => {
      const f = new URL(req.url).searchParams.get('$filter')!;
      return jsonResponse({ value: f.includes("'real+tag@dest.test'") ? [{ userPrincipalName: 'real+tag@dest.test' }] : [] });
    });
    const u = await seedUser(e, { mappingStatus: 'unmapped', targetUpn: null, targetEmail: null });
    const ghost = await json(await ui(e, s, 'PATCH', `/api/migration-users/${u}/mapping`, { targetUpn: 'ghost@dest.test', mappingStatus: 'mapped' }));
    expect(ghost.mappingStatus).toBe('invalid');
    // '+' in the address must survive URL encoding (was sent raw and decoded as a space).
    const real = await json(await ui(e, s, 'PATCH', `/api/migration-users/${u}/mapping`, { targetEmail: 'real+tag@dest.test', mappingStatus: 'mapped' }));
    expect(real).toMatchObject({ mappingStatus: 'mapped', targetUpn: 'real+tag@dest.test' });
    expect(await auditActions(e)).toContain('mapping_change');
  });

  it("'auto_create' sets the auto-create flag and derives the UPN on the destination primary domain", async () => {
    const e = testEnv();
    const s = await login(e);
    await connect(e, 'destination');
    const fm = mockFetch();
    graphTokens(fm);
    fm.on('https://graph.microsoft.com/v1.0/domains', () =>
      jsonResponse({ value: [{ id: 'old.test', isDefault: false }, { id: 'newco.com', isDefault: true, isVerified: true }] }),
    );
    const u = await seedUser(e, { sourceEmail: 'jane.doe@oldco.com', mappingStatus: 'unmapped', targetUpn: null, targetEmail: null });
    const r = await json(await ui(e, s, 'PATCH', `/api/migration-users/${u}/mapping`, { targetEmail: null, targetUpn: null, mappingStatus: 'auto_create' }));
    expect(r).toMatchObject({ mappingStatus: 'auto_create', autoCreateTarget: true, targetUpn: 'jane.doe@newco.com' });
    const off = await json(await ui(e, s, 'PATCH', `/api/migration-users/${u}/mapping`, { mappingStatus: 'unmapped' }));
    expect(off).toMatchObject({ autoCreateTarget: false, mappingStatus: 'unmapped', targetUpn: null });
  });

  it("refuses client-set 'provisioned', freezes provisioned users, and blocks edits during an active job", async () => {
    const e = testEnv();
    const s = await login(e);
    const u = await seedUser(e, { mappingStatus: 'mapped' });
    expect((await ui(e, s, 'PATCH', `/api/migration-users/${u}/mapping`, { mappingStatus: 'provisioned' })).status).toBe(400);
    const p = await seedUser(e, { mappingStatus: 'provisioned' });
    expect((await ui(e, s, 'PATCH', `/api/migration-users/${p}/mapping`, { mappingStatus: 'unmapped' })).status).toBe(409);
    const { seedJob } = await import('./helpers');
    await seedJob(e, { migrationUserId: u, status: 'running' });
    expect((await ui(e, s, 'PATCH', `/api/migration-users/${u}/mapping`, { mappingStatus: 'unmapped' })).status).toBe(409);
  });
});

describe('/api/migration-users', () => {
  it('ignores client ids and refuses server-owned mapping states', async () => {
    const e = testEnv();
    const s = await login(e);
    const res = await ui(e, s, 'POST', '/api/migration-users', [
      { id: 'attacker-chosen', sourceEmail: 'a@src.test', migrateExchange: true, mappingStatus: 'unmapped' },
    ]);
    expect(res.status).toBe(201);
    const list = await json<any[]>(res);
    expect(list[0].id).not.toBe('attacker-chosen');
    expect((await ui(e, s, 'POST', '/api/migration-users', [{ sourceEmail: 'b@src.test', mappingStatus: 'provisioned' }])).status).toBe(400);
    expect((await ui(e, s, 'POST', '/api/migration-users', [{ sourceEmail: 'not-an-email' }])).status).toBe(400);
    expect(await auditActions(e)).toContain('user_select');
  });

  it('re-adding a provisioned user does not un-provision it', async () => {
    const e = testEnv();
    const s = await login(e);
    await seedUser(e, { sourceEmail: 'p@src.test', mappingStatus: 'provisioned', targetUpn: 'p@dst.test' });
    await ui(e, s, 'POST', '/api/migration-users', [{ sourceEmail: 'p@src.test', mappingStatus: 'unmapped' }]);
    const row = await e.DB.prepare("SELECT mapping_status, target_upn FROM migration_users WHERE source_email = 'p@src.test'").first();
    expect(row).toMatchObject({ mapping_status: 'provisioned', target_upn: 'p@dst.test' });
  });

  it('CSV import returns line-level results and audits', async () => {
    const e = testEnv();
    const s = await login(e);
    const csv = 'SourceEmail,TargetEmail,MigrateExchange,MigrateOneDrive,AutoCreateTarget\na@s.test,a@d.test,true,false,false\nbad,,true,true,false\n';
    const res = await ui(e, s, 'POST', '/api/migration-users/import', csv, { 'content-type': 'text/csv' });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.accepted).toBe(1);
    expect(body.rejected).toEqual([
      { line: 3, reason: expect.stringMatching(/Malformed SourceEmail/), raw: 'bad,,true,true,false' },
    ]);
    expect(await auditActions(e)).toContain('csv_import');
  });

  it('cannot delete a user whose job is running', async () => {
    const e = testEnv();
    const s = await login(e);
    const { seedJob } = await import('./helpers');
    const u = await seedUser(e);
    await seedJob(e, { migrationUserId: u, status: 'running' });
    expect((await ui(e, s, 'DELETE', `/api/migration-users/${u}`)).status).toBe(409);
    await e.DB.prepare("UPDATE jobs SET status = 'completed'").run();
    expect((await ui(e, s, 'DELETE', `/api/migration-users/${u}`)).status).toBe(200);
  });
});

describe('/api/tenants', () => {
  it('stores only AAD-bound ciphertext, never returns secret material, and audits', async () => {
    const e = testEnv();
    const s = await login(e);
    const res = await ui(e, s, 'POST', '/api/tenants', {
      role: 'source',
      tenantId: SRC_TID,
      clientId: CLIENT,
      clientSecret: 'my~client~secret',
      secretExpiry: '2027-01-01',
    });
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(text).not.toContain('my~client~secret');
    expect(text).not.toMatch(/ciphertext|secret_iv|"iv"/i);
    const t = JSON.parse(text);
    expect(t).toMatchObject({ role: 'source', tenantId: SRC_TID, status: 'disconnected', secretExpiry: '2027-01-01T00:00:00.000Z' });
    const row = await e.DB.prepare('SELECT secret_ciphertext, secret_iv FROM tenants').first<{ secret_ciphertext: string; secret_iv: string }>();
    expect(
      await decryptSecret(e.MASTER_ENCRYPTION_KEY, { ciphertext: row!.secret_ciphertext, iv: row!.secret_iv }, tenantSecretAad({ role: 'source', tenantId: SRC_TID, clientId: CLIENT })),
    ).toBe('my~client~secret');
    const list = await (await ui(e, s, 'GET', '/api/tenants')).text();
    expect(list).not.toContain('v2:');
    expect(await auditActions(e)).toContain('tenant_connect');
  });

  it('validates ids so nothing odd reaches the token URL path', async () => {
    const e = testEnv();
    const s = await login(e);
    const base = { role: 'source', clientId: CLIENT, clientSecret: 'x' };
    for (const tenantId of ['../../evil', 'a/b', 'x?y=1', '']) {
      expect((await ui(e, s, 'POST', '/api/tenants', { ...base, tenantId })).status).toBe(400);
    }
    expect((await ui(e, s, 'POST', '/api/tenants', { ...base, tenantId: SRC_TID, clientId: 'nope' })).status).toBe(400);
    expect((await ui(e, s, 'POST', '/api/tenants', { ...base, tenantId: SRC_TID, role: 'admin' })).status).toBe(400);
  });

  it('connection test reports missing consents from the token roles', async () => {
    const e = testEnv();
    const s = await login(e);
    await connect(e, 'source');
    const fm = mockFetch();
    fm.on(`https://login.microsoftonline.com/${SRC_TID}/oauth2/v2.0/token`, () =>
      jsonResponse({ access_token: fakeGraphToken(['User.Read.All', 'Files.Read.All']), expires_in: 3599 }),
    );
    const id = (await e.DB.prepare("SELECT id FROM tenants WHERE role='source'").first<{ id: string }>())!.id;
    const r = await json(await ui(e, s, 'POST', `/api/tenants/${id}/test`));
    expect(r.tokenAcquired).toBe(true);
    expect(r.missingConsents).toEqual(['MailboxItem.Export.All', 'MailboxFolder.Read.All', 'MailboxSettings.Read']);
    const t = await e.DB.prepare('SELECT status, last_tested_at FROM tenants WHERE id = ?').bind(id).first<Record<string, string>>();
    expect(t!.status).toBe('error');
    expect(t!.last_tested_at).toBeTruthy();
    expect(await auditActions(e)).toContain('tenant_test');
  });

  it('connection test tells the engineer to rotate a rejected secret', async () => {
    const e = testEnv();
    const s = await login(e);
    await connect(e, 'source');
    const fm = mockFetch();
    fm.on(`https://login.microsoftonline.com/${SRC_TID}/oauth2/v2.0/token`, () =>
      jsonResponse({ error: 'invalid_client', error_description: 'AADSTS7000222: The provided client secret keys are expired.' }, 401),
    );
    const id = (await e.DB.prepare("SELECT id FROM tenants WHERE role='source'").first<{ id: string }>())!.id;
    const res = await ui(e, s, 'POST', `/api/tenants/${id}/test`);
    expect(res.status).toBe(200);
    const r = await json(res);
    expect(r.tokenAcquired).toBe(false);
    expect(r.errorCode).toBe('token_invalid_client');
    expect(r.message).toMatch(/AADSTS7000222/);
    const row = await e.DB.prepare("SELECT detail FROM audit_log WHERE action = 'tenant_test'").first<{ detail: string }>();
    expect(row!.detail).toMatch(/rotate the client secret/);
  });

  it('connection test reports a transient Entra failure as token_error', async () => {
    const e = testEnv();
    const s = await login(e);
    await connect(e, 'source');
    const fm = mockFetch();
    fm.on(`https://login.microsoftonline.com/${SRC_TID}/oauth2/v2.0/token`, () => new Response('upstream down', { status: 503 }));
    const id = (await e.DB.prepare("SELECT id FROM tenants WHERE role='source'").first<{ id: string }>())!.id;
    const r = await json(await ui(e, s, 'POST', `/api/tenants/${id}/test`));
    expect(r.tokenAcquired).toBe(false);
    expect(r.errorCode).toBe('token_error');
  });

  it('rotation re-encrypts (no reveal) and disconnect removes the row; both audited', async () => {
    const e = testEnv();
    const s = await login(e);
    await connect(e, 'source');
    const before = (await e.DB.prepare("SELECT id, secret_ciphertext FROM tenants WHERE role='source'").first<Record<string, string>>())!;
    const r = await ui(e, s, 'POST', `/api/tenants/${before.id}/secret`, { clientSecret: 'rotated!' });
    expect(r.status).toBe(200);
    expect(await r.text()).not.toContain('rotated!');
    const after = (await e.DB.prepare('SELECT secret_ciphertext, secret_iv FROM tenants WHERE id = ?').bind(before.id).first<Record<string, string>>())!;
    expect(after.secret_ciphertext).not.toBe(before.secret_ciphertext);
    expect(await decryptSecret(e.MASTER_ENCRYPTION_KEY, { ciphertext: after.secret_ciphertext!, iv: after.secret_iv! }, tenantSecretAad({ role: 'source', tenantId: SRC_TID, clientId: CLIENT }))).toBe('rotated!');
    expect((await ui(e, s, 'DELETE', `/api/tenants/${before.id}`)).status).toBe(200);
    expect(await e.DB.prepare('SELECT 1 FROM tenants').first()).toBeNull();
    const acts = await auditActions(e);
    expect(acts).toContain('secret_rotate');
    expect(acts).toContain('tenant_disconnect');
  });
});
