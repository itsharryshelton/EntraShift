/**
 * D1 access for `provisioned_credentials` — temporary provisioning passwords.
 *
 * SECURITY (SoW Phase 3): passwords are envelope-encrypted (AES-256-GCM under the master key)
 * and held ONLY until the one-time CSV download, then the ciphertext is purged (nulled). Every
 * provisioned account is force-change-at-next-sign-in so the exposure window is a single sign-in.
 */

interface CredRowRaw {
  id: string;
  migration_user_id: string;
  target_upn: string;
  password_ciphertext: string | null;
  password_iv: string | null;
  created_at: string;
  downloaded_at: string | null;
}

export interface PendingCredential {
  id: string;
  migrationUserId: string;
  targetUpn: string;
  ciphertext: string;
  iv: string;
}

export async function insert(
  db: D1Database,
  c: { id: string; migrationUserId: string; targetUpn: string; ciphertext: string; iv: string; createdAt: string },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO provisioned_credentials (id, migration_user_id, target_upn, password_ciphertext, password_iv, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(c.id, c.migrationUserId, c.targetUpn, c.ciphertext, c.iv, c.createdAt)
    .run();
}

/** Count of credentials awaiting the one-time download (drives the UI gate). */
export async function countPending(db: D1Database): Promise<number> {
  const row = await db
    .prepare(
      'SELECT COUNT(*) AS n FROM provisioned_credentials WHERE downloaded_at IS NULL AND password_ciphertext IS NOT NULL',
    )
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Atomically CLAIM every pending credential and PURGE its ciphertext, returning the ciphertext as
 * it was at claim time. Both statements run in one D1 batch (a single transaction):
 *   1. UPDATE … SET downloaded_at = now WHERE downloaded_at IS NULL … RETURNING ciphertext
 *      (the ciphertext columns are untouched by this statement, so RETURNING yields them);
 *   2. overwrite the ciphertext + IV of exactly those rows.
 * Two concurrent downloads can therefore never both receive the passwords — the second sees
 * nothing pending — and the plaintext-equivalent is gone from D1 before the response is built.
 *
 * NOTE: `password_ciphertext`/`password_iv` are declared NOT NULL in 0001_init.sql, so they are
 * overwritten with '' rather than NULL. `downloaded_at` is the authoritative "already delivered"
 * gate used by countPending/claimAndPurge.
 */
export async function claimAndPurge(db: D1Database, downloadedAt: string): Promise<PendingCredential[]> {
  const [claimed] = await db.batch<CredRowRaw>([
    db
      .prepare(
        `UPDATE provisioned_credentials SET downloaded_at = ?1
         WHERE downloaded_at IS NULL AND password_ciphertext IS NOT NULL AND password_ciphertext <> ''
         RETURNING id, migration_user_id, target_upn, password_ciphertext, password_iv, created_at, downloaded_at`,
      )
      .bind(downloadedAt),
    db
      .prepare(
        `UPDATE provisioned_credentials SET password_ciphertext = '', password_iv = ''
         WHERE downloaded_at = ?1 AND password_ciphertext <> ''`,
      )
      .bind(downloadedAt),
  ]);
  const rows = (claimed?.results ?? []).slice().sort((a, b) => a.created_at.localeCompare(b.created_at));
  return rows.map((r) => ({
    id: r.id,
    migrationUserId: r.migration_user_id,
    targetUpn: r.target_upn,
    ciphertext: r.password_ciphertext!,
    iv: r.password_iv!,
  }));
}

/** Insert statement (for atomic batches with the mapping update + audit row). */
export function insertStmt(
  db: D1Database,
  c: { id: string; migrationUserId: string; targetUpn: string; ciphertext: string; iv: string; createdAt: string },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO provisioned_credentials (id, migration_user_id, target_upn, password_ciphertext, password_iv, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(c.id, c.migrationUserId, c.targetUpn, c.ciphertext, c.iv, c.createdAt);
}
