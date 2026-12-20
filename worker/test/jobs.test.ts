import { describe, expect, it } from 'vitest';
import { auditActions, countD1, jobRow, json, login, seedJob, seedUser, testEnv, ui } from './helpers';

describe('POST /api/jobs', () => {
  it('creates one job per user+workload, dispatches one message each and audits job_start', async () => {
    const e = testEnv();
    const s = await login(e);
    const a = await seedUser(e, { migrateExchange: true, migrateOneDrive: true });
    const b = await seedUser(e, { migrateExchange: true, mappingStatus: 'provisioned' });
    const res = await ui(e, s, 'POST', '/api/jobs', { migrationUserIds: [a, b] });
    expect(res.status).toBe(201);
    const body = await json<{ created: any[]; skipped: any[] }>(res);
    expect(body.skipped).toEqual([]);
    const jobs = body.created;
    expect(jobs).toHaveLength(3);
    expect(jobs.every((j) => j.status === 'queued')).toBe(true);
    expect(e.queue.sent).toHaveLength(3);
    for (const m of e.queue.sent) {
      expect(m).toMatchObject({ pass: 'full', dispatchSeq: 1 });
      expect(jobs.map((j) => j.id)).toContain(m.jobId);
    }
    expect((await auditActions(e)).filter((x) => x === 'job_start')).toHaveLength(2);
  });

  it('stays within free-plan limits for a large selection (constant D1 round-trips, ≤100 msgs per sendBatch)', async () => {
    const e = testEnv();
    const s = await login(e);
    const ids: string[] = [];
    for (let i = 0; i < 150; i++) ids.push(await seedUser(e, { migrateExchange: true }));
    let batches = 0;
    const orig = e.queue.sendBatch;
    e.queue.sendBatch = async (m) => {
      batches++;
      expect(m.length).toBeLessThanOrEqual(100);
      return orig(m);
    };
    const d1 = countD1(e);
    const res = await ui(e, s, 'POST', '/api/jobs', { migrationUserIds: ids });
    expect(res.status).toBe(201);
    expect((await json<{ created: any[] }>(res)).created.length).toBe(150);
    expect(d1.trips).toBeGreaterThan(3);
    expect(d1.trips).toBeLessThan(15); // was ~4 per job + billing writes (> 600 for 150 users)
    expect(batches).toBe(2);
    expect(e.queue.sent).toHaveLength(150);
  });

  it('skips unmapped / invalid / auto_create-not-yet-provisioned users and never resets an active job', async () => {
    const e = testEnv();
    const s = await login(e);
    const unmapped = await seedUser(e, { mappingStatus: 'unmapped' });
    const invalid = await seedUser(e, { mappingStatus: 'invalid' });
    const pending = await seedUser(e, { mappingStatus: 'auto_create', autoCreateTarget: true });
    const r1 = await ui(e, s, 'POST', '/api/jobs', { migrationUserIds: [unmapped, invalid, pending] });
    expect(r1.status).toBe(400);
    expect(e.queue.sent).toHaveLength(0);

    const running = await seedUser(e);
    const jobId = await seedJob(e, { migrationUserId: running, status: 'running' });
    await e.DB.prepare('UPDATE jobs SET progress_current = 500 WHERE id = ?').bind(jobId).run();
    const r2 = await ui(e, s, 'POST', '/api/jobs', { migrationUserIds: [running] });
    expect(r2.status).toBe(400);
    const row = await jobRow(e, jobId);
    expect(row.status).toBe('running');
    expect(row.progress_current).toBe(500);
  });

  it('returns the skipped users and workloads with their reasons next to the created jobs', async () => {
    const e = testEnv();
    const s = await login(e);
    const ok = await seedUser(e, { migrateExchange: true });
    const unmapped = await seedUser(e, { mappingStatus: 'unmapped' });
    const both = await seedUser(e, { migrateExchange: true, migrateOneDrive: true });
    await seedJob(e, { migrationUserId: both, workload: 'exchange', status: 'running' });
    const res = await ui(e, s, 'POST', '/api/jobs', { migrationUserIds: [ok, unmapped, both, 'ghost'] });
    expect(res.status).toBe(201);
    const body = await json<{ created: any[]; skipped: any[] }>(res);
    expect(body.created.map((j) => `${j.migrationUserId}:${j.workload}`).sort()).toEqual([`${both}:onedrive`, `${ok}:exchange`].sort());
    expect(body.skipped).toEqual(
      expect.arrayContaining([
        { migrationUserId: unmapped, reason: expect.stringMatching(/mapping is 'unmapped'/) },
        { migrationUserId: both, workload: 'exchange', reason: 'exchange job already in progress' },
        { migrationUserId: 'ghost', reason: 'not found' },
      ]),
    );
    expect(body.skipped).toHaveLength(3);
  });

  it('re-issues a finished job with a bumped dispatchSeq and a clean slate', async () => {
    const e = testEnv();
    const s = await login(e);
    const u = await seedUser(e);
    const jobId = await seedJob(e, { migrationUserId: u, status: 'completed' });
    await e.DB.prepare(`UPDATE jobs SET progress_current = 9, checkpoint = '{"a":1}', delta_token = 'd' WHERE id = ?`).bind(jobId).run();
    const res = await ui(e, s, 'POST', '/api/jobs', { migrationUserIds: [u] });
    expect(res.status).toBe(201);
    const row = await jobRow(e, jobId);
    expect(row).toMatchObject({ status: 'queued', dispatch_seq: 2, progress_current: 0, checkpoint: null, delta_token: null });
    expect(e.queue.sent[0]).toMatchObject({ jobId, dispatchSeq: 2 });
  });

  it('marks jobs failed (not stuck queued) when the queue send fails', async () => {
    const e = testEnv();
    const s = await login(e);
    const u = await seedUser(e);
    e.queue.fail = true;
    const res = await ui(e, s, 'POST', '/api/jobs', { migrationUserIds: [u] });
    expect(res.status).toBe(500);
    const row = await e.DB.prepare('SELECT status, error_class FROM jobs WHERE migration_user_id = ?').bind(u).first();
    expect(row).toMatchObject({ status: 'failed', error_class: 'DispatchError' });
  });

  it('validates the body', async () => {
    const e = testEnv();
    const s = await login(e);
    expect((await ui(e, s, 'POST', '/api/jobs', {})).status).toBe(400);
    expect((await ui(e, s, 'POST', '/api/jobs', { migrationUserIds: [] })).status).toBe(400);
    expect((await ui(e, s, 'POST', '/api/jobs', { migrationUserIds: [1, 2] })).status).toBe(400);
    expect((await ui(e, s, 'POST', '/api/jobs', { migrationUserIds: Array(501).fill('x') })).status).toBe(400);
  });
});

describe('job lifecycle (cancel / retry / delta)', () => {
  it('cancel: non-terminal → cancelled (audited); terminal → 409', async () => {
    const e = testEnv();
    const s = await login(e);
    const id = await seedJob(e, { status: 'running' });
    expect((await ui(e, s, 'POST', `/api/jobs/${id}/cancel`)).status).toBe(200);
    const row = await jobRow(e, id);
    expect(row.status).toBe('cancelled');
    expect(row.completed_at).toBeTruthy();
    expect(await auditActions(e)).toContain('job_cancel');
    expect((await ui(e, s, 'POST', `/api/jobs/${id}/cancel`)).status).toBe(409);
    const done = await seedJob(e, { status: 'completed' });
    expect((await ui(e, s, 'POST', `/api/jobs/${done}/cancel`)).status).toBe(409);
    expect((await jobRow(e, done)).status).toBe('completed');
    expect((await ui(e, s, 'POST', '/api/jobs/missing/cancel')).status).toBe(404);
  });

  it('retry: from failure states and cancelled; bumps attempts + dispatchSeq; keeps the checkpoint', async () => {
    const e = testEnv();
    const s = await login(e);
    const id = await seedJob(e, { status: 'auth_expired' });
    await e.DB.prepare(`UPDATE jobs SET checkpoint = '{"c":1}', error_class = 'AuthExpired', completed_at = '2026-01-01T00:00:00.000Z' WHERE id = ?`).bind(id).run();
    expect((await ui(e, s, 'POST', `/api/jobs/${id}/retry`)).status).toBe(200);
    const row = await jobRow(e, id);
    expect(row).toMatchObject({ status: 'queued', attempts: 1, dispatch_seq: 2, error_class: null, completed_at: null, checkpoint: '{"c":1}' });
    expect(e.queue.sent).toEqual([expect.objectContaining({ jobId: id, pass: 'full', dispatchSeq: 2 })]);
    expect(await auditActions(e)).toContain('job_retry');

    for (const st of ['queued', 'running', 'completed', 'delta_pending', 'paused']) {
      const j = await seedJob(e, { status: st });
      expect((await ui(e, s, 'POST', `/api/jobs/${j}/retry`)).status).toBe(409);
    }
  });

  it('retry: a cancelled job resumes from its checkpoint under a new dispatchSeq', async () => {
    const e = testEnv();
    const s = await login(e);
    const id = await seedJob(e, { status: 'running' });
    await e.DB.prepare(`UPDATE jobs SET checkpoint = '{"cursor":{"run_id":"r1"}}', progress_current = 40, bytes_done = 4096 WHERE id = ?`)
      .bind(id)
      .run();
    expect((await ui(e, s, 'POST', `/api/jobs/${id}/cancel`)).status).toBe(200);
    expect((await ui(e, s, 'POST', `/api/jobs/${id}/retry`)).status).toBe(200);
    const row = await jobRow(e, id);
    expect(row).toMatchObject({
      status: 'queued',
      dispatch_seq: 2,
      attempts: 1,
      completed_at: null,
      progress_current: 40,
      bytes_done: 4096,
      checkpoint: '{"cursor":{"run_id":"r1"}}',
    });
    expect(e.queue.sent).toEqual([expect.objectContaining({ jobId: id, pass: 'full', dispatchSeq: 2 })]);
    const detail = await e.DB.prepare("SELECT detail FROM audit_log WHERE action = 'job_retry'").first<{ detail: string }>();
    expect(detail!.detail).toMatch(/was cancelled/);
  });

  it('retry: a job whose delta pass failed or was cancelled is retried as a delta pass', async () => {
    const e = testEnv();
    const s = await login(e);
    for (const st of ['failed', 'cancelled']) {
      const id = await seedJob(e, { status: 'completed' });
      await e.DB.prepare(`UPDATE jobs SET delta_token = 'tok' WHERE id = ?`).bind(id).run();
      expect((await ui(e, s, 'POST', `/api/jobs/${id}/delta`)).status).toBe(200);
      await e.DB.prepare(`UPDATE jobs SET status = ? WHERE id = ?`).bind(st, id).run();
      e.queue.sent.length = 0;
      expect((await ui(e, s, 'POST', `/api/jobs/${id}/retry`)).status).toBe(200);
      expect(await jobRow(e, id)).toMatchObject({ status: 'delta_pending', dispatch_seq: 3, delta_token: 'tok' });
      expect(e.queue.sent).toEqual([expect.objectContaining({ jobId: id, pass: 'delta', dispatchSeq: 3 })]);
    }
  });

  it('retry race: a double-click dispatches once', async () => {
    const e = testEnv();
    const s = await login(e);
    const id = await seedJob(e, { status: 'failed' });
    const rs = await Promise.all([ui(e, s, 'POST', `/api/jobs/${id}/retry`), ui(e, s, 'POST', `/api/jobs/${id}/retry`)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(e.queue.sent).toHaveLength(1);
  });

  it('delta: only from completed; dispatches pass=delta and counts the pass', async () => {
    const e = testEnv();
    const s = await login(e);
    const id = await seedJob(e, { status: 'completed' });
    expect((await ui(e, s, 'POST', `/api/jobs/${id}/delta`)).status).toBe(200);
    const row = await jobRow(e, id);
    expect(row).toMatchObject({ status: 'delta_pending', delta_passes: 1, dispatch_seq: 2, completed_at: null });
    expect(e.queue.sent[0]).toMatchObject({ jobId: id, pass: 'delta' });
    // A second delta while one is pending would double-dispatch: refused.
    expect((await ui(e, s, 'POST', `/api/jobs/${id}/delta`)).status).toBe(409);
    const running = await seedJob(e, { status: 'running' });
    expect((await ui(e, s, 'POST', `/api/jobs/${running}/delta`)).status).toBe(409);
  });

  it('list + detail', async () => {
    const e = testEnv();
    const s = await login(e);
    const id = await seedJob(e, { status: 'running' });
    expect((await json<any[]>(await ui(e, s, 'GET', '/api/jobs'))).map((j) => j.id)).toEqual([id]);
    expect((await json(await ui(e, s, 'GET', `/api/jobs/${id}`))).id).toBe(id);
    expect((await ui(e, s, 'GET', '/api/jobs/nope')).status).toBe(404);
  });
});
