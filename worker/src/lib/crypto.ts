/**
 * Envelope encryption for the control plane (SoW Phase 0).
 *
 * AES-256-GCM under a single master key held ONLY as a Worker Secret
 * (`MASTER_ENCRYPTION_KEY`, base64 32 bytes). Tenant client secrets and temporary
 * provisioning passwords are stored in D1 as ciphertext + IV only — never plaintext,
 * never returned to the browser, never logged.
 *
 * SECURITY NOTES:
 *  - 12-byte random IV per encryption (GCM nonce). Never reuse an IV under the same key.
 *  - GCM auth tag is appended to the ciphertext by WebCrypto and verified on decrypt;
 *    a tampered ciphertext throws (integrity + confidentiality).
 *  - Ciphertext format v2 (`v2:<base64>`) BINDS the ciphertext to its context via GCM additional
 *    authenticated data (AAD) — e.g. `tenant:source:<tenantId>:<clientId>`. Someone with write
 *    access to D1 can no longer move a ciphertext between rows (e.g. swap the source and
 *    destination secrets, or paste one user's password into another's row): decryption under the
 *    wrong context fails. Legacy (pre-v2, un-prefixed) ciphertext still decrypts (no AAD) so
 *    existing deployments keep working; callers re-encrypt it to v2 on first use where possible.
 *  - The master key is imported non-extractable (cached per isolate) so it cannot be exported.
 *  - Purpose-specific sub-keys (e.g. the OIDC login-state cookie) are derived with HKDF so the
 *    master key itself is only ever used for the envelope.
 */

import { ApiError } from './errors';

const IV_BYTES = 12; // 96-bit nonce, the GCM standard.
const MASTER_KEY_BYTES = 32; // AES-256.
const V2_PREFIX = 'v2:';

export interface EnvelopeCiphertext {
  /** `v2:`-prefixed base64 AES-256-GCM ciphertext (includes the 16-byte auth tag); legacy = bare base64. */
  ciphertext: string;
  /** base64 12-byte random IV / nonce. */
  iv: string;
}

export function bytesToB64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const masterKeyCache = new Map<string, CryptoKey>();
const subKeyCache = new Map<string, CryptoKey>();

function rawMasterKey(masterKeyB64: string): Uint8Array {
  let raw: Uint8Array;
  try {
    raw = b64ToBytes(masterKeyB64 ?? '');
  } catch {
    throw new ApiError('internal', 'MASTER_ENCRYPTION_KEY is not valid base64');
  }
  if (raw.byteLength !== MASTER_KEY_BYTES) {
    throw new ApiError('internal', `MASTER_ENCRYPTION_KEY must decode to ${MASTER_KEY_BYTES} bytes (AES-256)`);
  }
  return raw;
}

async function importMasterKey(masterKeyB64: string): Promise<CryptoKey> {
  const hit = masterKeyCache.get(masterKeyB64);
  if (hit) return hit;
  const raw = rawMasterKey(masterKeyB64);
  // extractable=false → the key material can never be read back out of the isolate.
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  masterKeyCache.set(masterKeyB64, key);
  return key;
}

/** HKDF-SHA256 derived AES-256-GCM sub-key for a specific purpose (`info`). */
export async function deriveSubKey(masterKeyB64: string, info: string): Promise<CryptoKey> {
  const cacheKey = `${info}\u0000${masterKeyB64}`;
  const hit = subKeyCache.get(cacheKey);
  if (hit) return hit;
  const ikm = await crypto.subtle.importKey('raw', rawMasterKey(masterKeyB64), 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('entrashift/v1'), info: new TextEncoder().encode(info) },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  subKeyCache.set(cacheKey, key);
  return key;
}

/** AES-GCM seal under an arbitrary key → base64url(iv || ciphertext). Used for opaque cookies. */
export async function sealWithKey(key: CryptoKey, plaintext: string, aad: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) },
      key,
      new TextEncoder().encode(plaintext),
    ),
  );
  const out = new Uint8Array(iv.byteLength + ct.byteLength);
  out.set(iv, 0);
  out.set(ct, iv.byteLength);
  return bytesToB64(out).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Inverse of sealWithKey. Returns null on ANY failure (malformed, tampered, wrong key/aad). */
export async function openWithKey(key: CryptoKey, sealed: string, aad: string): Promise<string | null> {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(sealed)) return null;
    const b64 = sealed.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(sealed.length / 4) * 4, '=');
    const bytes = b64ToBytes(b64);
    if (bytes.byteLength <= IV_BYTES + 16) return null;
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, IV_BYTES), additionalData: new TextEncoder().encode(aad) },
      key,
      bytes.slice(IV_BYTES),
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

/**
 * Encrypt UTF-8 plaintext under the master key, bound to `aad` (the row/tenant context).
 * Returns `v2:`-prefixed base64 ciphertext (with tag) + base64 IV.
 */
export async function encryptSecret(masterKeyB64: string, plaintext: string, aad = ''): Promise<EnvelopeCiphertext> {
  const key = await importMasterKey(masterKeyB64);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) },
    key,
    new TextEncoder().encode(plaintext),
  );
  return { ciphertext: V2_PREFIX + bytesToB64(new Uint8Array(ct)), iv: bytesToB64(iv) };
}

/** True if this ciphertext predates AAD binding (should be re-encrypted on next use). */
export function isLegacyCiphertext(env: EnvelopeCiphertext): boolean {
  return !env.ciphertext.startsWith(V2_PREFIX);
}

/**
 * Decrypt back to UTF-8 plaintext. v2 ciphertext must be presented with the SAME `aad` it was
 * sealed with. Throws if the ciphertext/tag/IV/context fails verification.
 */
export async function decryptSecret(masterKeyB64: string, env: EnvelopeCiphertext, aad = ''): Promise<string> {
  const key = await importMasterKey(masterKeyB64);
  let plain: ArrayBuffer;
  try {
    const legacy = isLegacyCiphertext(env);
    const body = legacy ? env.ciphertext : env.ciphertext.slice(V2_PREFIX.length);
    const params: SubtleCryptoEncryptAlgorithm = legacy
      ? { name: 'AES-GCM', iv: b64ToBytes(env.iv) }
      : { name: 'AES-GCM', iv: b64ToBytes(env.iv), additionalData: new TextEncoder().encode(aad) };
    plain = await crypto.subtle.decrypt(params, key, b64ToBytes(body));
  } catch {
    // Wrong key, corrupted ciphertext, wrong context, or tampering — never leak which.
    throw new ApiError('internal', 'Secret decryption failed (bad key or corrupted ciphertext)');
  }
  return new TextDecoder().decode(plain);
}

/* ------------------------------------------------------------------ *
 * AAD contexts — one place so writers and readers can never disagree.
 * ------------------------------------------------------------------ */

export function tenantSecretAad(t: { role: string; tenantId: string; clientId: string }): string {
  return `entrashift:tenant-secret:${t.role}:${t.tenantId.toLowerCase()}:${t.clientId.toLowerCase()}`;
}

export function credentialAad(c: { id: string; migrationUserId: string; targetUpn: string }): string {
  return `entrashift:temp-password:${c.id}:${c.migrationUserId}:${c.targetUpn.toLowerCase()}`;
}

// Character classes for a complexity-valid Entra temporary password.
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I/O (ambiguous)
const LOWER = 'abcdefghijkmnopqrstuvwxyz'; // no l
const DIGIT = '23456789'; // no 0/1
const SYMBOL = '!@#$%^&*-_=+?';
const ALL = UPPER + LOWER + DIGIT + SYMBOL;

/** Unbiased CSPRNG integer in [0, n) via rejection sampling (n ≤ 256). */
function randomBelow(n: number): number {
  const max = 256 - (256 % n);
  const buf = new Uint8Array(1);
  let v: number;
  do {
    crypto.getRandomValues(buf);
    v = buf[0]!;
  } while (v >= max);
  return v % n;
}

/** Pick one char from `set` uniformly. */
function pick(set: string): string {
  return set[randomBelow(set.length)]!;
}

/**
 * Cryptographically-random temporary password that satisfies the Entra default policy
 * (>=8 chars, at least 3 of 4 character classes — we guarantee all 4).
 * Used with forceChangePasswordNextSignIn; delivered once via the password CSV, then purged.
 */
export function generateTempPassword(length = 20): string {
  if (length < 8) length = 8;
  if (length > 256) length = 256;
  // Guarantee one of each class, then fill the rest, then shuffle.
  const chars = [pick(UPPER), pick(LOWER), pick(DIGIT), pick(SYMBOL)];
  while (chars.length < length) chars.push(pick(ALL));
  // Fisher–Yates shuffle with CSPRNG so the guaranteed chars aren't positionally predictable.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomBelow(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  // Never START with a symbol: a leading = + - @ makes spreadsheets treat the cell in the
  // one-time password CSV as a formula (mangling the password), and a leading symbol is easy to
  // drop when copy-pasting. Rotate so a letter/digit leads (the class guarantees still hold).
  const firstAlnum = chars.findIndex((ch) => !SYMBOL.includes(ch));
  return [...chars.slice(firstAlnum), ...chars.slice(0, firstAlnum)].join('');
}
