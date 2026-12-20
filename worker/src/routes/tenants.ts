/**
 * Tenant connection routes (`/api/tenants`, SoW Phase 1).
 *
 * SECURITY: the client secret is AES-256-GCM encrypted in the Worker, bound (AAD) to its role,
 * tenant id and client id; only ciphertext + IV are stored in D1. Responses return metadata ONLY —
 * never the secret, never the ciphertext. There is no reveal; rotation requires re-entry.
 */

import { Hono } from 'hono';
import type { TenantRole } from '@shared/contracts';
import type { AppEnv } from '../env';
import { err } from '../lib/errors';
import { uuid } from '../lib/ids';
import { nowIso } from '../lib/time';
import { encryptSecret, tenantSecretAad } from '../lib/crypto';
import { billUsage } from '../lib/budget';
import { audit } from '../lib/audit';
import { decryptTenantSecret } from '../lib/tenantSecrets';
import { isGuid, isTenantIdentifier, optIsoDate, optString, readJsonObject, reqString } from '../lib/validate';
import { testConnection } from '../graph/client';
import * as tenantsDb from '../db/tenants';

export const tenantsRouter = new Hono<AppEnv>();

const MAX_SECRET_LENGTH = 1024;

function isRole(v: unknown): v is TenantRole {
  return v === 'source' || v === 'destination';
}

/** GET /api/tenants — metadata only. */
tenantsRouter.get('/', async (c) => {
  return c.json(await tenantsDb.list(c.env.DB));
});

/** POST /api/tenants — connect a tenant (encrypts + stores the secret). */
tenantsRouter.post('/', async (c) => {
  const body = await readJsonObject(c, 16 * 1024);
  if (!isRole(body.role)) throw err.validation("role must be 'source' or 'destination'");
  if (!isTenantIdentifier(body.tenantId)) throw err.validation('tenantId must be the Entra tenant GUID (or a verified domain)');
  if (!isGuid(body.clientId)) throw err.validation('clientId must be the App Registration (client) GUID');
  const clientSecret = reqString(body.clientSecret, 'clientSecret', MAX_SECRET_LENGTH);
  const role = body.role;
  const tenantId = body.tenantId.toLowerCase();
  const clientId = body.clientId.toLowerCase();

  const { ciphertext, iv } = await encryptSecret(
    c.env.MASTER_ENCRYPTION_KEY,
    clientSecret,
    tenantSecretAad({ role, tenantId, clientId }),
  );
  await tenantsDb.upsert(c.env.DB, {
    id: uuid(),
    role,
    tenantId,
    clientId,
    secretCiphertext: ciphertext,
    secretIv: iv,
    secretExpiry: optIsoDate(body.secretExpiry, 'secretExpiry'),
    displayName: optString(body.displayName, 'displayName', 256),
    createdAt: nowIso(),
  });

  await audit(c.env.DB, c.get('session').actorUpn, 'tenant_connect', `${role}:${tenantId}`, `client ${clientId}`);
  billUsage(c.executionCtx, c.env, { d1Writes: 2 });

  // Return the stored tenant (metadata only) — never the secret.
  return c.json(await tenantsDb.getByRole(c.env.DB, role), 201);
});

/** POST /api/tenants/:id/test — probe token acquisition + required admin consents. */
tenantsRouter.post('/:id/test', async (c) => {
  const id = c.req.param('id');
  const material = await tenantsDb.getSecretMaterialById(c.env.DB, id);
  if (!material) throw err.notFound('Tenant not found');

  // Decrypt transiently, run the probe (always a FRESH token — this tests the secret), discard.
  const secret = await decryptTenantSecret(c.env, material);
  const result = await testConnection(material.tenantId, material.clientId, secret, material.role);

  const status = result.tokenAcquired && result.missingConsents.length === 0 ? 'connected' : 'error';
  await tenantsDb.setStatus(c.env.DB, id, status, nowIso());
  await audit(
    c.env.DB,
    c.get('session').actorUpn,
    'tenant_test',
    `${material.role}:${material.tenantId}`,
    !result.tokenAcquired
      ? result.errorCode === 'token_invalid_client'
        ? 'credentials rejected (rotate the client secret)'
        : 'token acquisition failed (transient)'
      : result.missingConsents.length
        ? `missing: ${result.missingConsents.join(', ')}`
        : 'ok',
  );
  billUsage(c.executionCtx, c.env, { d1Writes: 2 });

  return c.json(result);
});

/** POST /api/tenants/:id/secret — rotate the secret (re-entry; no reveal). */
tenantsRouter.post('/:id/secret', async (c) => {
  const id = c.req.param('id');
  const tenant = await tenantsDb.getById(c.env.DB, id);
  if (!tenant) throw err.notFound('Tenant not found');

  const body = await readJsonObject(c, 8 * 1024);
  const clientSecret = reqString(body.clientSecret, 'clientSecret', MAX_SECRET_LENGTH);
  const secretExpiry = body.secretExpiry === undefined ? tenant.secretExpiry : optIsoDate(body.secretExpiry, 'secretExpiry');

  const { ciphertext, iv } = await encryptSecret(c.env.MASTER_ENCRYPTION_KEY, clientSecret, tenantSecretAad(tenant));
  await tenantsDb.rotateSecret(c.env.DB, id, ciphertext, iv, secretExpiry);

  await audit(c.env.DB, c.get('session').actorUpn, 'secret_rotate', `${tenant.role}:${tenant.tenantId}`, null);
  billUsage(c.executionCtx, c.env, { d1Writes: 2 });

  // Return updated metadata (never the secret) — client types this as TenantSummary.
  return c.json(await tenantsDb.getById(c.env.DB, id));
});

/** DELETE /api/tenants/:id — disconnect (typed-confirmation gated in the UI). */
tenantsRouter.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const tenant = await tenantsDb.getById(c.env.DB, id);
  if (!tenant) throw err.notFound('Tenant not found');

  await tenantsDb.remove(c.env.DB, id);
  await audit(c.env.DB, c.get('session').actorUpn, 'tenant_disconnect', `${tenant.role}:${tenant.tenantId}`, null);
  billUsage(c.executionCtx, c.env, { d1Writes: 2 });

  return c.json({ ok: true });
});
