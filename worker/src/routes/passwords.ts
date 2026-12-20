/**
 * Temporary-password delivery (`/api/passwords`, SoW Phase 3).
 *
 * ONE-TIME CSV download to the engineer. The pending credentials are CLAIMED and their ciphertext
 * PURGED in one atomic D1 batch before the CSV is built (db/credentials.ts claimAndPurge), so two
 * concurrent requests can never both receive the passwords. Requires an explicit acknowledge flag
 * (the UI shows a credential-handling warning + checkbox). The download is audit-logged.
 *
 * This is a state-changing GET (contract), so it gets the CSRF defences a POST would: cross-site
 * fetch-metadata/Origin are refused, and if the client sends X-CSRF-Token it must be valid.
 *
 * SECURITY: after download the passwords are unrecoverable from the control plane. Every account is
 * force-change-at-next-sign-in, so the exposure window is a single first sign-in. The CSV itself
 * contains live credentials — the engineer must handle and delete it per credential-handling policy.
 */

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { err } from '../lib/errors';
import { nowIso } from '../lib/time';
import { credentialAad, decryptSecret } from '../lib/crypto';
import { serializeCsv } from '../lib/csv';
import { billUsage } from '../lib/budget';
import { audit } from '../lib/audit';
import { assertCsrfToken, assertSameOriginRequest } from '../middleware/session';
import * as credsDb from '../db/credentials';

export const passwordsRouter = new Hono<AppEnv>();

/** GET /api/passwords — how many credentials await the one-time download (drives the UI gate). */
passwordsRouter.get('/', async (c) => {
  return c.json({ pending: await credsDb.countPending(c.env.DB) });
});

/** GET /api/passwords/download?acknowledge=true — one-time CSV, purged before it is returned. */
passwordsRouter.get('/download', async (c) => {
  assertSameOriginRequest(c);
  if (c.req.header('X-CSRF-Token') !== undefined) assertCsrfToken(c, c.get('session').csrfToken);
  if (c.req.query('acknowledge') !== 'true') {
    throw err.validation('Download requires acknowledge=true (the file contains live credentials)');
  }

  const claimed = await credsDb.claimAndPurge(c.env.DB, nowIso());
  if (claimed.length === 0) throw err.notFound('No temporary passwords are pending download');
  billUsage(c.executionCtx, c.env, { d1Writes: claimed.length * 2 });

  const rows: Array<Array<string | boolean>> = [];
  const undecryptable: string[] = [];
  for (const cred of claimed) {
    try {
      const password = await decryptSecret(c.env.MASTER_ENCRYPTION_KEY, { ciphertext: cred.ciphertext, iv: cred.iv }, credentialAad(cred));
      rows.push([cred.targetUpn, password, true]);
    } catch {
      // Already purged; the account needs a manual password reset. Never fail the whole file.
      undecryptable.push(cred.targetUpn);
      rows.push([cred.targetUpn, '', true]);
    }
  }
  const csv = serializeCsv(['TargetUpn', 'TemporaryPassword', 'ForceChangeAtNextSignIn'], rows);

  await audit(
    c.env.DB,
    c.get('session').actorUpn,
    'password_csv_download',
    null,
    `downloaded ${claimed.length} credential(s)` +
      (undecryptable.length ? `; ${undecryptable.length} could not be decrypted (reset manually): ${undecryptable.join(', ')}` : ''),
  );
  billUsage(c.executionCtx, c.env, { d1Writes: 1 });

  return new Response(csv, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="entrashift-temp-passwords.csv"',
      // Never cache credentials at any layer.
      'cache-control': 'no-store, no-cache, must-revalidate, private',
      pragma: 'no-cache',
    },
  });
});
