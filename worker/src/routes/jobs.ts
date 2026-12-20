/**
 * Jobs / migration control (`/api/jobs`, SoW Phase 4).
 *
 * Creating jobs is the ONLY thing that touches Queues: one tiny `JobDispatchMessage` per
 * user+workload. All subsequent state/progress flows through D1 (never back through Queues),
 * to stay inside the 10k-ops/day free-tier budget.
 *
 * Free-plan invocation limits (50 D1 queries, 50 subrequests): job creation is done in a constant
 * number of round-trips regardless of how many users are selected — one read per 90 users, ONE D1
 * batch for every job row + audit row, and `sendBatch` (≤100 messages per call) for dispatch.
 *
 * State rules live in lib/jobState.ts; every transition here is a conditional UPDATE, so a
 * double-clicked retry or a cancel racing the engine cannot both succeed.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Job, JobDispatchMessage, Workload } from '@shared/contracts';
import type { AppEnv } from '../env';
import { ApiError, err } from '../lib/errors';
import { uuid } from '../lib/ids';
import { nowIso } from '../lib/time';
import { billUsage } from '../lib/budget';
import { audit } from '../lib/audit';
import { chunk, idList, readJsonObject } from '../lib/validate';
import { isTerminal } from '../lib/jobState';
import * as jobsDb from '../db/jobs';
import * as usersDb from '../db/migrationUsers';
import * as auditDb from '../db/audit';

export const jobsRouter = new Hono<AppEnv>();

/** Max migration users per POST /api/jobs (keeps one request inside free-plan limits). */
export const MAX_USERS_PER_JOB_REQUEST = 500;
const QUEUE_BATCH_MAX = 100;

/** Dispatch messages (≤100 per sendBatch call) and bill the queue ops. */
async function dispatch(c: Context<AppEnv>, msgs: JobDispatchMessage[]): Promise<void> {
  try {
    for (const part of chunk(msgs, QUEUE_BATCH_MAX)) {
      await c.env.JOB_QUEUE.sendBatch(part.map((body) => ({ body })));
      billUsage(c.executionCtx, c.env, { queueOps: part.length });
    }
  } catch (e) {
    // Do not leave rows 'queued' forever with no message behind them.
    await jobsDb.markDispatchFailed(c.env.DB, msgs.map((m) => m.jobId));
    console.error('Queue dispatch failed:', e instanceof Error ? e.message : String(e));
    throw new ApiError('internal', 'Queue dispatch failed; the affected jobs were marked failed and can be retried');
  }
}

function transitionError(r: { reason: 'not_found' | 'conflict'; current?: string }, action: string): never {
  if (r.reason === 'not_found') throw err.notFound('Job not found');
  throw err.conflict(`Cannot ${action} a job in status '${r.current}'`);
}

/** POST /api/jobs — create one job per user+selected-workload; enqueue a dispatch each. */
jobsRouter.post('/', async (c) => {
  const body = await readJsonObject(c);
  const ids = idList(body.migrationUserIds, 'migrationUserIds', MAX_USERS_PER_JOB_REQUEST);
  const actor = c.get('session').actorUpn;
  const now = nowIso();

  const users = await usersDb.getByIds(c.env.DB, ids);
  const byId = new Map(users.map((u) => [u.id, u]));
  const existing = await jobsDb.statusesForUsers(c.env.DB, users.map((u) => u.id));
  const activeKey = new Set(existing.filter((j) => !isTerminal(j.status)).map((j) => `${j.migrationUserId}:${j.workload}`));

  const skipped: Array<{ migrationUserId: string; reason: string }> = [];
  const planned: Array<{ userId: string; workload: Workload; stmtIndex: number }> = [];
  const stmts: D1PreparedStatement[] = [];
  const auditStmts: D1PreparedStatement[] = [];

  for (const id of ids) {
    const user = byId.get(id);
    if (!user) {
      skipped.push({ migrationUserId: id, reason: 'not found' });
      continue;
    }
    if (user.mappingStatus !== 'mapped' && user.mappingStatus !== 'provisioned') {
      skipped.push({ migrationUserId: id, reason: `mapping is '${user.mappingStatus}' — map or provision the target first` });
      continue;
    }
    const targetUpn = user.targetUpn ?? user.targetEmail;
    if (!targetUpn) {
      skipped.push({ migrationUserId: id, reason: 'no resolved target UPN — map first' });
      continue;
    }
    const workloads: Workload[] = [];
    if (user.migrateExchange) workloads.push('exchange');
    if (user.migrateOneDrive) workloads.push('onedrive');
    if (workloads.length === 0) {
      skipped.push({ migrationUserId: id, reason: 'no workload selected' });
      continue;
    }
    const started: Workload[] = [];
    for (const workload of workloads) {
      if (activeKey.has(`${id}:${workload}`)) {
        skipped.push({ migrationUserId: id, reason: `${workload} job already in progress` });
        continue;
      }
      planned.push({ userId: id, workload, stmtIndex: stmts.length });
      stmts.push(jobsDb.createStmt(c.env.DB, { id: uuid(), migrationUserId: id, workload, dispatchSeq: 1, createdAt: now }));
      started.push(workload);
    }
    if (started.length) {
      auditStmts.push(
        auditDb.insertStmt(c.env.DB, {
          id: uuid(),
          actorUpn: actor,
          action: 'job_start',
          target: user.sourceEmail,
          detail: `workloads: ${started.join(', ')}`,
          createdAt: now,
        }),
      );
    }
  }

  if (stmts.length === 0) {
    // Nothing could be started — say why instead of a silent empty 201.
    throw err.validation('No jobs were created', skipped.map((s) => `${s.migrationUserId}: ${s.reason}`).join('; ').slice(0, 2000));
  }

  // ONE atomic batch: every job row + every audit row.
  const results = await c.env.DB.batch<{ id: string; dispatch_seq: number }>([...stmts, ...auditStmts]);
  const msgs: JobDispatchMessage[] = [];
  for (const p of planned) {
    const row = results[p.stmtIndex]?.results?.[0];
    if (!row) {
      // Lost a race: another request activated this job between our read and our write.
      skipped.push({ migrationUserId: p.userId, reason: `${p.workload} job already in progress` });
      continue;
    }
    const user = byId.get(p.userId)!;
    msgs.push({
      jobId: row.id,
      migrationUserId: p.userId,
      workload: p.workload,
      sourceEmail: user.sourceEmail,
      targetUpn: (user.targetUpn ?? user.targetEmail)!,
      includeArchive: user.includeArchive,
      pass: 'full',
      dispatchSeq: row.dispatch_seq,
    });
  }
  billUsage(c.executionCtx, c.env, { d1Writes: msgs.length + auditStmts.length });

  await dispatch(c, msgs);

  if (skipped.length) console.warn('POST /api/jobs skipped some users:', JSON.stringify(skipped).slice(0, 2000));
  // Client contract: POST /api/jobs → Job[] (the created jobs).
  const created: Job[] = await jobsDb.getByIds(c.env.DB, msgs.map((m) => m.jobId));
  return c.json(created, 201);
});

/** GET /api/jobs — Migration Monitor list. */
jobsRouter.get('/', async (c) => {
  return c.json(await jobsDb.listAll(c.env.DB));
});

/** GET /api/jobs/:id — job detail. */
jobsRouter.get('/:id', async (c) => {
  const job = await jobsDb.getById(c.env.DB, c.req.param('id'));
  if (!job) throw err.notFound('Job not found');
  return c.json(job);
});

/** POST /api/jobs/:id/cancel — cancel (engine sees the status on its next poll and stops). */
jobsRouter.post('/:id/cancel', async (c) => {
  const id = c.req.param('id');
  const job = await jobsDb.getById(c.env.DB, id);
  if (!job) throw err.notFound('Job not found');

  const r = await jobsDb.cancel(c.env.DB, id);
  if (!r.ok) transitionError(r, 'cancel');

  await audit(c.env.DB, c.get('session').actorUpn, 'job_cancel', job.sourceEmail, `${job.workload} (was ${job.status})`);
  billUsage(c.executionCtx, c.env, { d1Writes: 2 });
  return c.json({ ok: true });
});

/** Shared re-dispatch for retry/delta. */
async function redispatch(c: Context<AppEnv>, job: Job, dispatchSeq: number, pass: 'full' | 'delta'): Promise<void> {
  const user = await usersDb.getById(c.env.DB, job.migrationUserId);
  await dispatch(c, [
    {
      jobId: job.id,
      migrationUserId: job.migrationUserId,
      workload: job.workload,
      sourceEmail: job.sourceEmail,
      targetUpn: job.targetUpn,
      includeArchive: user?.includeArchive ?? false,
      pass,
      dispatchSeq,
    },
  ]);
}

/**
 * POST /api/jobs/:id/retry — re-dispatch a failed or cancelled job. The checkpoint is kept, so the
 * engine resumes where the job stopped; a job whose last pass was a delta pass is retried as a delta
 * pass (a full-pass message would skip every folder the full pass already finished).
 */
jobsRouter.post('/:id/retry', async (c) => {
  const id = c.req.param('id');
  const job = await jobsDb.getById(c.env.DB, id);
  if (!job) throw err.notFound('Job not found');

  const r = await jobsDb.prepareRetry(c.env.DB, id);
  if (!r.ok) transitionError(r, 'retry');
  billUsage(c.executionCtx, c.env, { d1Writes: 1 });

  await redispatch(c, job, r.dispatchSeq!, r.pass ?? 'full');

  await audit(
    c.env.DB,
    c.get('session').actorUpn,
    'job_retry',
    job.sourceEmail,
    `${job.workload} ${r.pass ?? 'full'} pass (was ${job.status})`,
  );
  billUsage(c.executionCtx, c.env, { d1Writes: 1 });
  return c.json({ ok: true });
});

/** POST /api/jobs/:id/delta — queue an incremental (delta) pass for a completed job. */
jobsRouter.post('/:id/delta', async (c) => {
  const id = c.req.param('id');
  const job = await jobsDb.getById(c.env.DB, id);
  if (!job) throw err.notFound('Job not found');

  const r = await jobsDb.prepareDelta(c.env.DB, id);
  if (!r.ok) transitionError(r, 'queue a delta pass for');
  billUsage(c.executionCtx, c.env, { d1Writes: 1 });

  await redispatch(c, job, r.dispatchSeq!, 'delta');

  // No dedicated 'delta' audit action in the contract; recorded as job_start with a delta note.
  await audit(c.env.DB, c.get('session').actorUpn, 'job_start', job.sourceEmail, `${job.workload} delta pass`);
  billUsage(c.executionCtx, c.env, { d1Writes: 1 });
  return c.json({ ok: true });
});
