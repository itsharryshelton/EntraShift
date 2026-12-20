/**
 * VM / engine plane (`/api/vm/*`, SoW Phase 4). Cloudflare Access service-token required
 * (applied at the router mount in routes/index.ts). This is the engine's ONLY channel back to
 * the control plane — all progress/state flows through D1 here, never back through Queues.
 *
 * SECURITY: `/token` runs the client-credentials flow using the decrypted tenant secret and
 * returns a SHORT-LIVED Graph access token. The tenant client secret NEVER leaves the Worker, and
 * only the Graph app-only `.default` scope can be requested.
 *
 * Job writes follow lib/jobState.ts: the engine cannot move a job out of a terminal state (409),
 * cannot report control-plane-owned states (`queued`), and progress writes are floored at one per
 * job per `minPollIntervalSec` (429 + Retry-After), enforced atomically in the UPDATE.
 */

import { Hono } from 'hono';
import type { JobStatus, TenantRole, VmTokenResponse } from '@shared/contracts';
import type { AppEnv } from '../env';
import { err } from '../lib/errors';
import { billUsage, floorSeconds, getEngineConfig } from '../lib/budget';
import { CONTROL_PLANE_ONLY, isJobStatus } from '../lib/jobState';
import { tenantAppToken } from '../lib/tenantSecrets';
import {
  clip,
  isPlainObject,
  optCount,
  optNullableCount,
  readJsonObject,
} from '../lib/validate';
import { DEFAULT_SCOPE } from '../graph/client';
import { getAllConfigCached, num } from '../db/config';
import * as jobsDb from '../db/jobs';
import * as jobItemsDb from '../db/jobItems';

export const vmRouter = new Hono<AppEnv>();

/** Max item-log rows per POST /items (one D1 batch). */
export const MAX_ITEMS_PER_BATCH = 500;
/** Opaque blobs persisted verbatim (D1 rows are capped at 2 MB). */
const MAX_CHECKPOINT_BYTES = 512 * 1024;
const MAX_DELTA_TOKEN_CHARS = 512 * 1024;

function isRole(v: unknown): v is TenantRole {
  return v === 'source' || v === 'destination';
}

function engineStatus(v: unknown): JobStatus {
  if (!isJobStatus(v)) throw err.validation('status must be a valid JobStatus');
  if (CONTROL_PLANE_ONLY.has(v)) throw err.validation(`status '${v}' is set by the control plane only`);
  return v;
}

function transitionError(r: { reason: 'not_found' | 'conflict'; current?: JobStatus }): never {
  if (r.reason === 'not_found') throw err.notFound('Job not found');
  throw err.conflict(`Job is '${r.current}' (terminal); the engine cannot change it`);
}

/** GET /api/vm/config — engine runtime configuration (includes governor `paused`). */
vmRouter.get('/config', async (c) => {
  return c.json(await getEngineConfig(c.env));
});

/** POST /api/vm/token — short-lived Graph token for a tenant role. Secret never leaves the Worker. */
vmRouter.post('/token', async (c) => {
  const body = await readJsonObject(c, 4 * 1024);
  if (!isRole(body.tenantRole)) throw err.validation("tenantRole must be 'source' or 'destination'");
  if (body.scope !== undefined && body.scope !== null && body.scope !== DEFAULT_SCOPE) {
    // Never mint tokens for other resources (ARM, Key Vault, …) with the tenant's app secret.
    throw err.validation(`scope must be '${DEFAULT_SCOPE}'`);
  }

  const { token, tenantId } = await tenantAppToken(c.env, body.tenantRole, DEFAULT_SCOPE);
  const res: VmTokenResponse = { accessToken: token.accessToken, expiresAt: token.expiresAt, tenantId };
  return c.json(res);
});

/** GET /api/vm/jobs/:id — current job state (for resume after reboot). */
vmRouter.get('/jobs/:id', async (c) => {
  const job = await jobsDb.getById(c.env.DB, c.req.param('id'));
  if (!job) throw err.notFound('Job not found');
  return c.json(job);
});

/** POST /api/vm/jobs/:id/status — explicit status transition (incl. distinct failure states). */
vmRouter.post('/jobs/:id/status', async (c) => {
  const id = c.req.param('id');
  const body = await readJsonObject(c, 16 * 1024);
  const status = engineStatus(body.status);
  const errorClass = typeof body.errorClass === 'string' ? clip(body.errorClass, 200) : null;
  const errorDetail = typeof body.errorDetail === 'string' ? clip(body.errorDetail, 4000) : null;

  const r = await jobsDb.vmSetStatus(c.env.DB, id, status, errorClass, errorDetail);
  if (!r.ok) transitionError(r);
  billUsage(c.executionCtx, c.env, { d1Writes: 1 });
  return c.json({ ok: true });
});

/**
 * POST /api/vm/jobs/:id/progress — batched progress. At most one write per job per
 * minPollIntervalSec (429 + Retry-After otherwise); see db/jobs.ts writeProgress for the
 * pass-boundary allowance.
 */
vmRouter.post('/jobs/:id/progress', async (c) => {
  const id = c.req.param('id');
  const body = await readJsonObject(c, MAX_DELTA_TOKEN_CHARS + 16 * 1024);
  const status = engineStatus(body.status);
  if (body.deltaToken !== undefined && body.deltaToken !== null && typeof body.deltaToken !== 'string') {
    throw err.validation('deltaToken must be a string or null');
  }
  if (typeof body.deltaToken === 'string' && body.deltaToken.length > MAX_DELTA_TOKEN_CHARS) {
    throw err.validation('deltaToken is too large');
  }
  if (body.phaseText !== undefined && body.phaseText !== null && typeof body.phaseText !== 'string') {
    throw err.validation('phaseText must be a string');
  }

  const cfg = await getAllConfigCached(c.env.DB);
  const floor = floorSeconds(c.env, num(cfg, 'minPollIntervalSec', 30));
  const r = await jobsDb.writeProgress(
    c.env.DB,
    id,
    {
      status,
      phaseText: typeof body.phaseText === 'string' ? clip(body.phaseText, 500) : undefined,
      progressCurrent: optCount(body.progressCurrent, 'progressCurrent'),
      progressTotal: optNullableCount(body.progressTotal, 'progressTotal'),
      bytesDone: optCount(body.bytesDone, 'bytesDone'),
      bytesTotal: optNullableCount(body.bytesTotal, 'bytesTotal'),
      deltaToken: body.deltaToken as string | null | undefined,
    },
    floor,
  );
  if (!r.ok) {
    if (r.reason === 'floor') {
      throw err.rateLimited(`Progress updates limited to 1 per ${floor}s for this job`, undefined, r.retryAfterSec);
    }
    transitionError(r);
  }
  billUsage(c.executionCtx, c.env, { d1Writes: 1 + r.rollupRows });
  return c.json({ ok: true });
});

/** POST /api/vm/jobs/:id/checkpoint — durable resume point (survives VM reboot). */
vmRouter.post('/jobs/:id/checkpoint', async (c) => {
  const id = c.req.param('id');
  const body = await readJsonObject(c, MAX_CHECKPOINT_BYTES + 4 * 1024);
  if (!isPlainObject(body.checkpoint)) throw err.validation('checkpoint object is required');
  const checkpointJson = JSON.stringify(body.checkpoint);
  if (checkpointJson.length > MAX_CHECKPOINT_BYTES) throw err.validation('checkpoint is too large');
  const progressCurrent = optCount(body.progressCurrent, 'progressCurrent') ?? 0;
  const bytesDone = optCount(body.bytesDone, 'bytesDone') ?? 0;

  // Allowed in any state (the engine flushes a final checkpoint right before reporting cancelled).
  const written = await jobsDb.updateCheckpoint(c.env.DB, id, checkpointJson, progressCurrent, bytesDone);
  if (!written) throw err.notFound('Job not found');
  billUsage(c.executionCtx, c.env, { d1Writes: 1 + written.rollupRows });
  return c.json({ ok: true });
});

/** POST /api/vm/jobs/:id/items — batched item-level skip/fail log. */
vmRouter.post('/jobs/:id/items', async (c) => {
  const id = c.req.param('id');
  const body = await readJsonObject(c, 2 * 1024 * 1024);
  if (!Array.isArray(body.items)) throw err.validation('items[] is required');
  if (body.items.length > MAX_ITEMS_PER_BATCH) {
    throw err.validation(`items[] may contain at most ${MAX_ITEMS_PER_BATCH} entries per call`);
  }

  const items: jobItemsDb.ItemLogInput[] = body.items.map((raw, i) => {
    if (!isPlainObject(raw)) throw err.validation(`items[${i}] must be an object`);
    if (typeof raw.itemId !== 'string' || raw.itemId.length === 0) throw err.validation(`items[${i}].itemId is required`);
    if (raw.status !== 'skipped' && raw.status !== 'failed') throw err.validation(`items[${i}].status must be 'skipped' or 'failed'`);
    if (raw.folderPath !== undefined && raw.folderPath !== null && typeof raw.folderPath !== 'string') {
      throw err.validation(`items[${i}].folderPath must be a string`);
    }
    // Free text from the engine is clipped, not rejected, so one long Graph error cannot drop a batch.
    return {
      itemId: clip(raw.itemId, 1024),
      folderPath: typeof raw.folderPath === 'string' ? clip(raw.folderPath, 2048) : undefined,
      status: raw.status,
      errorClass: clip(typeof raw.errorClass === 'string' ? raw.errorClass : 'Unknown', 200),
      errorDetail: clip(typeof raw.errorDetail === 'string' ? raw.errorDetail : '', 4000),
    };
  });

  if (!(await jobsDb.getInternal(c.env.DB, id))) throw err.notFound('Job not found');
  const inserted = await jobItemsDb.insertBatch(c.env.DB, id, items);
  billUsage(c.executionCtx, c.env, { d1Writes: inserted });
  return c.json({ inserted });
});
