/**
 * Tenant secret use — the only code path that turns stored ciphertext into a usable credential.
 *
 *  - decryptTenantSecret: AAD-bound decryption (lib/crypto.ts). A legacy (pre-AAD) ciphertext is
 *    transparently re-encrypted to the bound v2 format on first use.
 *  - tenantAppToken: client-credentials Graph token for a role, cached per isolate until 5 minutes
 *    before expiry. The cache key includes the tenant row id + IV, so rotating or replacing the
 *    secret invalidates it immediately, and the D1 lookup that precedes every cache hit means a
 *    DISCONNECTED tenant can never be served a cached token.
 */

import type { TenantRole } from '@shared/contracts';
import type { Env } from '../env';
import * as tenantsDb from '../db/tenants';
import { acquireAppToken, DEFAULT_SCOPE, type AppToken } from '../graph/client';
import { billUsage } from './budget';
import { decryptSecret, encryptSecret, isLegacyCiphertext, tenantSecretAad } from './crypto';
import { err } from './errors';

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const MAX_CACHE = 16;
const tokenCache = new Map<string, AppToken>();

/** Test hook. */
export function clearTokenCache(): void {
  tokenCache.clear();
}

export async function decryptTenantSecret(env: Env, m: tenantsDb.SecretMaterial): Promise<string> {
  const aad = tenantSecretAad(m);
  const env2 = { ciphertext: m.ciphertext, iv: m.iv };
  const secret = await decryptSecret(env.MASTER_ENCRYPTION_KEY, env2, aad);
  if (isLegacyCiphertext(env2)) {
    try {
      const up = await encryptSecret(env.MASTER_ENCRYPTION_KEY, secret, aad);
      await tenantsDb.upgradeCiphertext(env.DB, m.id, m.ciphertext, up.ciphertext, up.iv);
      billUsage(undefined, env, { d1Writes: 1 });
    } catch {
      // Best effort — the legacy row keeps working; we will try again next time.
    }
  }
  return secret;
}

/** App-only Graph token for the connected tenant in `role` (404 if none is connected). */
export async function tenantAppToken(
  env: Env,
  role: TenantRole,
  scope: string = DEFAULT_SCOPE,
): Promise<{ token: AppToken; tenantId: string }> {
  const m = await tenantsDb.getSecretMaterial(env.DB, role);
  if (!m) throw err.notFound(`No ${role} tenant connected`);
  const key = `${m.id}:${m.iv}:${m.tenantId}:${m.clientId}:${scope}`;
  const hit = tokenCache.get(key);
  if (hit && Date.parse(hit.expiresAt) - Date.now() > REFRESH_MARGIN_MS) return { token: hit, tenantId: m.tenantId };

  const secret = await decryptTenantSecret(env, m);
  const token = await acquireAppToken(m.tenantId, m.clientId, secret, scope);
  if (tokenCache.size >= MAX_CACHE) tokenCache.clear();
  tokenCache.set(key, token);
  return { token, tenantId: m.tenantId };
}
