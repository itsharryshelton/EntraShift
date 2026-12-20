import { describe, expect, it } from 'vitest';
import { accessKit, auditActions, call, json, jsonResponse, login, mockFetch, seedJob, seedUser, testEnv, ui, vm } from './helpers';
import { accrueUsage, flushUsage } from '../src/lib/budget';
import { runScheduledMaintenance } from '../src/scheduled';
import { serializeCsv } from '../src/lib/csv';
import worker from '../src/index';
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';

async function budgetRow(e: ReturnType<typeof testEnv>) {
  return e.DB.prepare('SELECT * FROM budget_counters').first<Record<string, number>>();
}

describe('budget governor', () => {
  it('meters with ONE batched upsert, not a write per request', async () => {
    const e = testEnv();
    const s = await login(e);
    for (let i = 0; i < 10; i++) await ui(e, s, 'GET', '/api/budget');
    // First request flushed (interval elapsed since isolate start); the rest are pending in memory.
    const row = await budgetRow(e);
    expect(row!.workers_requests).toBe(1);
    await flushUsage(e, true);
    expect((await budgetRow(e))!.workers_requests).toBe(10);
  });

  it('unauthenticated traffic does not write to D1 per request', async () => {
    const e = testEnv();
    await flushUsage(e, true);
    await call(e, '/api/me'); // first request after start → flush due
    const before = (await budgetRow(e))?.workers_requests ?? 0;
    for (let i = 0; i < 25; i++) await call(e, '/api/me');
    expect((await budgetRow(e))?.workers_requests ?? 0).toBe(before);
  });

  it('degrades at the soft threshold → EngineConfig.paused and budget.degraded', async () => {
    const e = testEnv();
    const fm = mockFetch();
    const kit = await accessKit(fm);
    accrueUsage({ d1Writes: 85_000 });
    await flushUsage(e, true);
    const cfg = await json(await vm(e, kit, 'GET', '/api/vm/config'));
    expect(cfg.paused).toBe(true);
    const s = await login(e);
    const b = await json(await ui(e, s, 'GET', '/api/budget'));
    expect(b.degraded).toBe(true);
    expect(b.d1Writes.limit).toBe(100_000);
    expect(b.d1Writes.used).toBeGreaterThanOrEqual(85_000);
  });

  it('hard cap: state-changing requests get 429 budget_exhausted; reads still work', async () => {
    const e = testEnv();
    accrueUsage({ queueOps: 10_000 });
    await flushUsage(e, true);
    const s = await login(e);
    const w = await ui(e, s, 'PATCH', '/api/config', { perMailboxConcurrency: 3 });
    expect(w.status).toBe(429);
    expect((await json(w)).error.code).toBe('budget_exhausted');
    expect((await ui(e, s, 'GET', '/api/config')).status).toBe(200);
  });

  it('a lowered soft fraction takes effect without waiting for the next flush', async () => {
    const e = testEnv();
    const s = await login(e);
    accrueUsage({ workers: 60_000 });
    await flushUsage(e, true);
    expect((await json(await ui(e, s, 'GET', '/api/budget'))).degraded).toBe(false);
    expect((await ui(e, s, 'PATCH', '/api/config', { budgetSoftFraction: 0.5 })).status).toBe(200);
    expect((await json(await ui(e, s, 'GET', '/api/budget'))).degraded).toBe(true);
  });
});

describe('/api/config', () => {
  it('validates every key before writing anything (no half-applied PATCH) and audits the diff', async () => {
    const e = testEnv();
    const s = await login(e);
    const bad = await ui(e, s, 'PATCH', '/api/config', { perMailboxConcurrency: 5, itemMaxRetries: 999 });
    expect(bad.status).toBe(400);
    expect((await json(await ui(e, s, 'GET', '/api/config'))).perMailboxConcurrency).toBe(2);

    const ok = await ui(e, s, 'PATCH', '/api/config', { perMailboxConcurrency: 5, paused: true, minPollIntervalSec: 60 });
    expect(ok.status).toBe(200);
    const cfg = await json(ok);
    expect(cfg).toMatchObject({ perMailboxConcurrency: 5, minPollIntervalSec: 60, paused: false, auditRetentionDays: 90 });
    const detail = await e.DB.prepare("SELECT detail FROM audit_log WHERE action = 'config_change'").first<{ detail: string }>();
    expect(detail!.detail).toContain('perMailboxConcurrency: 2 → 5');
  });

  it('rejects non-integers, sub-floor polls and audit retention below 30 days', async () => {
    const e = testEnv();
    const s = await login(e);
    for (const body of [{ minPollIntervalSec: 10 }, { perTenantConcurrency: 2.5 }, { auditRetentionDays: 1 }, { exchangeExportBatchSize: 21 }, { budgetSoftFraction: 'x' }]) {
      expect((await ui(e, s, 'PATCH', '/api/config', body)).status).toBe(400);
    }
    expect((await ui(e, s, 'PATCH', '/api/config', { nothing: 1 })).status).toBe(400);
  });
});

describe('scheduled maintenance (cron)', () => {
  it('prunes audit rows past retention, expired sessions and old budget rows', async () => {
    const e = testEnv();
    const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
    const recent = new Date(Date.now() - 10 * 86_400_000).toISOString();
    for (const [id, at] of [['a-old', old], ['a-new', recent]]) {
      await e.DB.prepare("INSERT INTO audit_log (id, actor_upn, action, created_at) VALUES (?, 'x', 'sign_in', ?)").bind(id, at).run();
    }
    await e.DB.prepare(
      "INSERT INTO sessions (id, actor_upn, actor_oid, csrf_token, created_at, expires_at) VALUES ('s1','x','o','c',?,?)",
    )
      .bind(old, old)
      .run();
    await e.DB.prepare("INSERT INTO budget_counters (day, updated_at) VALUES ('2020-01-01', '2020-01-01')").run();

    const r = await runScheduledMaintenance(e);
    expect(r).toMatchObject({ auditPruned: 1, sessionsPruned: 1, budgetDaysPruned: 1 });
    const ids = (await e.DB.prepare('SELECT id FROM audit_log').all<{ id: string }>()).results.map((x) => x.id);
    expect(ids).toEqual(['a-new']);
  });

  it('never prunes below the 30-day floor even if config was tampered with', async () => {
    const e = testEnv();
    await e.DB.prepare("UPDATE config SET value = '1' WHERE key = 'auditRetentionDays'").run();
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
    await e.DB.prepare("INSERT INTO audit_log (id, actor_upn, action, created_at) VALUES ('x', 'x', 'sign_in', ?)").bind(tenDaysAgo).run();
    expect((await runScheduledMaintenance(e)).auditPruned).toBe(0);
  });

  it('is wired to the Worker scheduled() handler', async () => {
    const e = testEnv();
    const old = new Date(Date.now() - 200 * 86_400_000).toISOString();
    await e.DB.prepare("INSERT INTO audit_log (id, actor_upn, action, created_at) VALUES ('x', 'x', 'sign_in', ?)").bind(old).run();
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: '17 3 * * *' }), e, ctx);
    await waitOnExecutionContext(ctx);
    expect(await e.DB.prepare('SELECT 1 FROM audit_log').first()).toBeNull();
  });
});

describe('/api/audit', () => {
  it('keyset pagination neither skips nor repeats rows that share a timestamp', async () => {
    const e = testEnv();
    const s = await login(e);
    const ts = '2026-06-01T00:00:00.000Z';
    for (let i = 0; i < 150; i++) {
      await e.DB.prepare("INSERT INTO audit_log (id, actor_upn, action, created_at) VALUES (?, 'x', 'sign_in', ?)")
        .bind(`id-${String(i).padStart(3, '0')}`, i < 120 ? ts : `2026-05-0${(i % 9) + 1}T00:00:00.000Z`)
        .run();
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await json(await ui(e, s, 'GET', `/api/audit?action=sign_in${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
      seen.push(...page.items.map((x: any) => x.id));
      cursor = page.cursor;
    } while (cursor);
    expect(seen).toHaveLength(150);
    expect(new Set(seen).size).toBe(150);
  });

  it('export is audited and neutralises spreadsheet formulas', async () => {
    const e = testEnv();
    const s = await login(e);
    await e.DB.prepare(
      "INSERT INTO audit_log (id, actor_upn, action, target, created_at) VALUES ('f', 'x', 'user_select', '=HYPERLINK(\"http://evil\")', ?)",
    )
      .bind(new Date().toISOString())
      .run();
    const res = await ui(e, s, 'GET', '/api/audit/export');
    const text = await res.text();
    expect(text).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(await auditActions(e)).toContain('audit_export');
  });

  it('serializeCsv leaves numbers alone but guards strings', () => {
    expect(serializeCsv(['a', 'b'], [[-5, '-cmd'], ['@x', '+y']])).toBe("a,b\r\n-5,'-cmd\r\n'@x,'+y\r\n");
  });
});

describe('reports + discovery', () => {
  it('per-user report derives succeeded/skipped/failed in one query', async () => {
    const e = testEnv();
    const s = await login(e);
    const u = await seedUser(e);
    const j = await seedJob(e, { migrationUserId: u, status: 'completed' });
    await e.DB.prepare(
      "UPDATE jobs SET progress_current = 10, bytes_done = 99, delta_passes = 2, started_at = '2026-01-01T00:00:00.000Z', completed_at = '2026-01-01T00:01:40.000Z' WHERE id = ?",
    )
      .bind(j)
      .run();
    for (const st of ['skipped', 'failed', 'failed']) {
      await e.DB.prepare("INSERT INTO job_items (id, job_id, item_id, status, error_class, error_detail, created_at) VALUES (?,?,?,?, 'x','y', 'now')")
        .bind(crypto.randomUUID(), j, 'i', st)
        .run();
    }
    const r = await json(await ui(e, s, 'GET', `/api/reports/${u}`));
    expect(r.workloads[0]).toEqual({
      workload: 'exchange',
      status: 'completed',
      itemsSucceeded: 7,
      itemsSkipped: 1,
      itemsFailed: 2,
      bytes: 99,
      durationSec: 100,
      deltaPasses: 2,
    });
    const csv = await ui(e, s, 'GET', `/api/reports/${u}/export`);
    expect(csv.headers.get('content-type')).toMatch(/text\/csv/);
    expect((await ui(e, s, 'GET', '/api/reports/nope')).status).toBe(404);
  });

  it('discovery escapes OData quotes, validates input and pages with the Graph skiptoken', async () => {
    const e = testEnv();
    const s = await login(e);
    const { encryptSecret, tenantSecretAad } = await import('../src/lib/crypto');
    const tid = '55555555-5555-4555-8555-555555555555';
    const cid = '66666666-6666-4666-8666-666666666666';
    const ct = await encryptSecret(e.MASTER_ENCRYPTION_KEY, 'x', tenantSecretAad({ role: 'source', tenantId: tid, clientId: cid }));
    await e.DB.prepare("INSERT INTO tenants (id, role, tenant_id, client_id, secret_ciphertext, secret_iv, created_at) VALUES ('t','source',?,?,?,?,'now')")
      .bind(tid, cid, ct.ciphertext, ct.iv)
      .run();
    const fm = mockFetch();
    fm.on(`https://login.microsoftonline.com/${tid}/oauth2/v2.0/token`, () => jsonResponse({ access_token: 'a', expires_in: 3599 }));
    let filter = '';
    fm.on('https://graph.microsoft.com/v1.0/users?', (req) => {
      filter = new URL(req.url).searchParams.get('$filter') ?? '';
      return jsonResponse({ value: [{ id: '1', userPrincipalName: 'o@x' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/users?$skiptoken=NEXT' });
    });
    const r = await json(await ui(e, s, 'GET', `/api/discovery/users?search=${encodeURIComponent("o'brien")}`));
    expect(filter).toContain("startswith(displayName,'o''brien')");
    expect(r).toEqual({ items: [{ id: '1', userPrincipalName: 'o@x' }], cursor: 'NEXT' });
    expect((await ui(e, s, 'GET', `/api/discovery/users?search=${'a'.repeat(200)}`)).status).toBe(400);
    // Token cached: paging does not re-run client credentials.
    await ui(e, s, 'GET', '/api/discovery/users?cursor=NEXT');
    expect(fm.count(`https://login.microsoftonline.com/${tid}/oauth2/v2.0/token`)).toBe(1);
  });

  it('discovery without a source tenant is a validation error', async () => {
    const e = testEnv();
    const s = await login(e);
    const r = await ui(e, s, 'GET', '/api/discovery/users');
    expect(r.status).toBe(400);
  });
});
