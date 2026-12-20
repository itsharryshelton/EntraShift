/**
 * Audit log viewer + export (`/api/audit`, SoW Phase 5).
 * Read-only, filterable, keyset-paginated. Export produces the CSV used before 90-day pruning.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { serializeCsv } from '../lib/csv';
import { err } from '../lib/errors';
import { billUsage } from '../lib/budget';
import { audit } from '../lib/audit';
import * as auditDb from '../db/audit';

export const auditRouter = new Hono<AppEnv>();

/** Export pages of AUDIT_PAGE_MAX rows each (20 × 5000 = 100k rows max per export). */
const EXPORT_MAX_PAGES = 20;

function filter(c: Context<AppEnv>, name: string, max = 320): string | undefined {
  const v = c.req.query(name);
  if (!v) return undefined;
  if (v.length > max) throw err.validation(`${name} is too long`);
  return v;
}

function filters(c: Context<AppEnv>) {
  return {
    actor: filter(c, 'actor'),
    action: filter(c, 'action', 64),
    from: filter(c, 'from', 64),
    to: filter(c, 'to', 64),
  };
}

/** GET /api/audit?actor=&action=&from=&to=&cursor= */
auditRouter.get('/', async (c) => {
  const { entries, nextCursor } = await auditDb.query(c.env.DB, { ...filters(c), cursor: filter(c, 'cursor', 128) });
  // Client contract: Paged<T> = { items, cursor }.
  return c.json({ items: entries, cursor: nextCursor });
});

/** GET /api/audit/export — CSV of all matching entries (page through internally). */
auditRouter.get('/export', async (c) => {
  const f = filters(c);
  const all: Array<Array<string | null>> = [];
  let cursor: string | null = null;
  let truncated = false;
  // Bounded: ≤ EXPORT_MAX_PAGES D1 queries (free plan allows 50 per invocation).
  for (let page = 0; ; page++) {
    if (page >= EXPORT_MAX_PAGES) {
      truncated = true;
      break;
    }
    const res = await auditDb.query(c.env.DB, { ...f, cursor: cursor ?? undefined, limit: auditDb.AUDIT_PAGE_MAX });
    for (const e of res.entries) all.push([e.createdAt, e.actorUpn, e.action, e.target, e.detail]);
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
  }

  const csv = serializeCsv(['CreatedAt', 'ActorUpn', 'Action', 'Target', 'Detail'], all);

  await audit(
    c.env.DB,
    c.get('session').actorUpn,
    'audit_export',
    null,
    `exported ${all.length} entries${truncated ? ' (truncated — narrow the date range)' : ''}`,
  );
  billUsage(c.executionCtx, c.env, { d1Writes: 1 });

  return new Response(csv, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="entrashift-audit.csv"',
      'x-entrashift-truncated': truncated ? 'true' : 'false',
    },
  });
});
