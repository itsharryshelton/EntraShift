/** D1 access for `audit_log`. Append + filtered query + pruning (90-day retention). */

import type { AuditAction, AuditEntry } from '@shared/contracts';

interface AuditRowRaw {
  id: string;
  actor_upn: string;
  action: string;
  target: string | null;
  detail: string | null;
  created_at: string;
}

function map(r: AuditRowRaw): AuditEntry {
  return {
    id: r.id,
    actorUpn: r.actor_upn,
    action: r.action as AuditAction,
    target: r.target,
    detail: r.detail,
    createdAt: r.created_at,
  };
}

/** Bound audit INSERT, so callers can fold audit rows into the same atomic D1 batch as the change. */
export function insertStmt(db: D1Database, entry: AuditEntry): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO audit_log (id, actor_upn, action, target, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      entry.id,
      entry.actorUpn.slice(0, 320),
      entry.action,
      entry.target === null ? null : entry.target.slice(0, 512),
      entry.detail === null ? null : entry.detail.slice(0, 2000),
      entry.createdAt,
    );
}

export async function insert(db: D1Database, entry: AuditEntry): Promise<void> {
  await insertStmt(db, entry).run();
}

export interface AuditQuery {
  actor?: string;
  action?: string;
  from?: string; // ISO
  to?: string; // ISO
  /**
   * Opaque keyset cursor `<created_at>|<id>` of the last row of the previous page. A bare
   * `<created_at>` (the old format) is still accepted.
   */
  cursor?: string;
  limit?: number;
}

/** Filterable, keyset-paginated query (newest first). Returns rows + next cursor. */
export const AUDIT_PAGE_MAX = 5000;

export async function query(db: D1Database, q: AuditQuery): Promise<{ entries: AuditEntry[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(q.limit ?? 100, 1), AUDIT_PAGE_MAX);
  const where: string[] = [];
  const binds: unknown[] = [];
  if (q.actor) {
    where.push('actor_upn = ?');
    binds.push(q.actor);
  }
  if (q.action) {
    where.push('action = ?');
    binds.push(q.action);
  }
  if (q.from) {
    where.push('created_at >= ?');
    binds.push(q.from);
  }
  if (q.to) {
    where.push('created_at <= ?');
    binds.push(q.to);
  }
  if (q.cursor) {
    // Keyset on (created_at, id): rows sharing a timestamp across a page boundary are neither
    // skipped nor repeated (created_at alone dropped them).
    const sep = q.cursor.lastIndexOf('|');
    if (sep > 0) {
      where.push('(created_at < ? OR (created_at = ? AND id < ?))');
      const ts = q.cursor.slice(0, sep);
      binds.push(ts, ts, q.cursor.slice(sep + 1));
    } else {
      where.push('created_at < ?');
      binds.push(q.cursor);
    }
  }
  const sql = `SELECT * FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY created_at DESC, id DESC LIMIT ?`;
  binds.push(limit + 1);
  const { results } = await db
    .prepare(sql)
    .bind(...binds)
    .all<AuditRowRaw>();

  const hasMore = results.length > limit;
  const page = results.slice(0, limit).map(map);
  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? `${last.createdAt}|${last.id}` : null;
  return { entries: page, nextCursor };
}

/** Delete rows older than the cutoff ISO timestamp. Returns rows removed. */
export async function pruneOlderThan(db: D1Database, cutoffIso: string): Promise<number> {
  const res = await db.prepare('DELETE FROM audit_log WHERE created_at < ?').bind(cutoffIso).run();
  return res.meta.changes ?? 0;
}
