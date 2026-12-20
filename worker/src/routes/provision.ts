/**
 * Automated provisioning (`POST /api/provision`, SoW Phase 3).
 *
 * For each auto-create user: create the destination user from source metadata (User.ReadWrite.All),
 * set a random temp password with force-change-at-next-sign-in, trigger OneDrive pre-provisioning,
 * and hold the password envelope-encrypted (AAD-bound to the credential row) until the one-time CSV
 * download.
 *
 * Free-plan limits: Graph calls go through JSON `$batch` (20 users per call) and D1 writes are one
 * batch per chunk, so a request costs ~3 Graph subrequests + 1 D1 batch per 20 users rather than
 * ~3 + ~6 per user (which exceeded the 50-per-invocation limits after a handful of users).
 *
 * SECURITY: the temp password is generated in the Worker, sent to Graph once, and stored ONLY as
 * AES-256-GCM ciphertext. It is never returned in this response and never logged.
 */

import { Hono } from 'hono';
import type { MigrationUser } from '@shared/contracts';
import type { AppEnv } from '../env';
import { ApiError, err } from '../lib/errors';
import { uuid } from '../lib/ids';
import { nowIso } from '../lib/time';
import { credentialAad, encryptSecret, generateTempPassword } from '../lib/crypto';
import { billUsage } from '../lib/budget';
import { tenantAppToken } from '../lib/tenantSecrets';
import { chunk, idList, readJsonObject } from '../lib/validate';
import {
  GRAPH_BATCH_MAX,
  batchErrorDetail,
  graphBatch,
  userByEmailPath,
  type BatchResponse,
  type GraphUser,
} from '../graph/client';
import * as usersDb from '../db/migrationUsers';
import * as credsDb from '../db/credentials';
import * as auditDb from '../db/audit';

export const provisionRouter = new Hono<AppEnv>();

/** Max users per POST /api/provision (≈15 Graph subrequests; well inside the free-plan 50). */
export const MAX_USERS_PER_PROVISION = 100;

/** mailNickname allows only a restricted ASCII set (no @, spaces, brackets, quotes…). */
export function mailNicknameFor(upn: string): string {
  const local = upn.split('@')[0] ?? '';
  const cleaned = local.replace(/[^A-Za-z0-9._-]/g, '').replace(/^\.+|\.+$/g, '').slice(0, 64);
  return cleaned || `user${crypto.getRandomValues(new Uint32Array(1))[0]}`;
}

interface Planned {
  user: MigrationUser;
  upn: string;
}

provisionRouter.post('/', async (c) => {
  const body = await readJsonObject(c);
  const ids = idList(body.migrationUserIds, 'migrationUserIds', MAX_USERS_PER_PROVISION);
  const actor = c.get('session').actorUpn;

  const failed: Array<{ migrationUserId: string; reason: string }> = [];
  const provisioned: Array<{ migrationUserId: string; targetUpn: string }> = [];

  const users = new Map((await usersDb.getByIds(c.env.DB, ids)).map((u) => [u.id, u]));
  const planned: Planned[] = [];
  for (const id of ids) {
    const user = users.get(id);
    if (!user) failed.push({ migrationUserId: id, reason: 'not found' });
    else if (user.mappingStatus === 'provisioned') failed.push({ migrationUserId: id, reason: 'already provisioned' });
    else if (!user.autoCreateTarget) failed.push({ migrationUserId: id, reason: 'not marked for auto-create' });
    else {
      const upn = user.targetUpn ?? user.targetEmail;
      if (!upn) failed.push({ migrationUserId: id, reason: 'no resolved target UPN' });
      else planned.push({ user, upn });
    }
  }
  if (planned.length === 0) return c.json({ provisioned, failed, credentialsPending: false });

  // Destination token is required; the source token is optional (metadata enrichment only).
  const dest = await tenantAppToken(c.env, 'destination').catch((e: unknown) => {
    if (e instanceof ApiError && e.code === 'not_found') {
      throw err.validation('No destination tenant is connected');
    }
    throw e;
  });
  const srcAccess = await tenantAppToken(c.env, 'source')
    .then((t) => t.token.accessToken)
    .catch(() => null);

  for (const part of chunk(planned, GRAPH_BATCH_MAX)) {
    // 1) Source metadata (one $batch) — best effort.
    let srcResponses = new Map<string, BatchResponse>();
    if (srcAccess) {
      srcResponses = await graphBatch(
        srcAccess,
        part.map((p, i) => ({ id: String(i), method: 'GET' as const, url: userByEmailPath(p.user.sourceEmail) })),
      ).catch(() => new Map<string, BatchResponse>());
    }

    // 2) Create destination users (one $batch). Passwords exist only in memory until encrypted.
    const passwords = part.map(() => generateTempPassword());
    const createReqs = part.map((p, i) => {
      const src = (srcResponses.get(String(i))?.body as { value?: GraphUser[] } | undefined)?.value?.[0];
      return {
        id: String(i),
        method: 'POST' as const,
        url: '/users',
        body: {
          accountEnabled: true,
          displayName: src?.displayName ?? p.user.sourceEmail.split('@')[0]!,
          givenName: src?.givenName ?? null,
          surname: src?.surname ?? null,
          mailNickname: mailNicknameFor(p.upn),
          userPrincipalName: p.upn,
          passwordProfile: { password: passwords[i]!, forceChangePasswordNextSignIn: true },
        },
      };
    });
    let created: Map<string, BatchResponse>;
    try {
      created = await graphBatch(dest.token.accessToken, createReqs);
    } catch (e) {
      const reason = e instanceof Error ? e.message : 'Graph request failed';
      for (const p of part) failed.push({ migrationUserId: p.user.id, reason });
      continue;
    }

    // 3) Persist every created user's credential + mapping + audit in ONE atomic D1 batch.
    const now = nowIso();
    const stmts: D1PreparedStatement[] = [];
    const okThisChunk: Array<{ p: Planned; graphId: string }> = [];
    for (let i = 0; i < part.length; i++) {
      const p = part[i]!;
      const r = created.get(String(i));
      if (!r || r.status < 200 || r.status >= 300) {
        const reason = batchErrorDetail(r);
        failed.push({ migrationUserId: p.user.id, reason });
        stmts.push(
          auditDb.insertStmt(c.env.DB, { id: uuid(), actorUpn: actor, action: 'provision', target: p.upn, detail: `FAILED: ${reason}`, createdAt: now }),
        );
        continue;
      }
      const credId = uuid();
      const enc = await encryptSecret(
        c.env.MASTER_ENCRYPTION_KEY,
        passwords[i]!,
        credentialAad({ id: credId, migrationUserId: p.user.id, targetUpn: p.upn }),
      );
      stmts.push(
        credsDb.insertStmt(c.env.DB, { id: credId, migrationUserId: p.user.id, targetUpn: p.upn, ciphertext: enc.ciphertext, iv: enc.iv, createdAt: now }),
        usersDb.updateMappingStmt(c.env.DB, p.user.id, { targetEmail: p.user.targetEmail, targetUpn: p.upn, mappingStatus: 'provisioned' }),
        auditDb.insertStmt(c.env.DB, { id: uuid(), actorUpn: actor, action: 'provision', target: p.upn, detail: 'created + credential stored', createdAt: now }),
      );
      okThisChunk.push({ p, graphId: String((r.body as { id?: unknown } | null)?.id ?? '') });
    }
    passwords.fill('');

    try {
      if (stmts.length) await c.env.DB.batch(stmts);
      billUsage(c.executionCtx, c.env, { d1Writes: stmts.length });
    } catch (e) {
      // The accounts exist in the destination but their passwords could not be stored. Do not
      // report them as provisioned; the engineer must reset those passwords in Entra.
      console.error('Provisioning: credential persistence failed:', e instanceof Error ? e.message : String(e));
      for (const { p } of okThisChunk) {
        failed.push({
          migrationUserId: p.user.id,
          reason: 'created in destination, but the temporary password could not be stored — reset it in Entra',
        });
      }
      continue;
    }
    for (const { p } of okThisChunk) provisioned.push({ migrationUserId: p.user.id, targetUpn: p.upn });

    // 4) Best-effort OneDrive personal-site pre-provisioning (one $batch, failures ignored).
    const driveReqs = okThisChunk
      .filter((x) => x.graphId)
      .map((x, i) => ({ id: String(i), method: 'GET' as const, url: `/users/${encodeURIComponent(x.graphId)}/drive/root` }));
    if (driveReqs.length) await graphBatch(dest.token.accessToken, driveReqs).catch(() => undefined);
  }

  // Client contract: ProvisionResult { provisioned, failed, credentialsPending }.
  return c.json({ provisioned, failed, credentialsPending: provisioned.length > 0 });
});
