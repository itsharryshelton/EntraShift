/**
 * Minimal RS256 JWT verification against a remote JWKS, using WebCrypto only.
 *
 * Used by:
 *  - auth/oidc.ts  — verify the Entra `id_token` (signature, iss, aud, exp, nonce, tid).
 *  - auth/access.ts — verify the Cloudflare Access `Cf-Access-Jwt-Assertion` (signature, iss, aud, exp).
 *
 * Hardening:
 *  - only RS256 is accepted (no `none`, no HS*, no alg confusion), and a `kid` is mandatory;
 *  - `exp` is REQUIRED (a token without an expiry is rejected), `nbf`/`iat` honoured with skew;
 *  - JWKS is cached in-isolate (10 min). An unknown `kid` triggers ONE forced refetch (key
 *    rotation) but no more than once per 60 s per JWKS URI, so a flood of forged tokens cannot turn
 *    into a flood of outbound JWKS fetches;
 *  - every failure (malformed segments, bad base64/JSON, non-RSA key) is a 401 ApiError — never a
 *    500 or a misleading 400.
 */

import { ApiError } from './errors';

export interface JwtHeader {
  alg: string;
  kid?: string;
  typ?: string;
}

/** Decoded, unverified claims. */
export type JwtClaims = Record<string, unknown> & {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  iat?: number;
  nonce?: string;
};

interface Jwk {
  kty: string;
  kid?: string;
  n?: string;
  e?: string;
  alg?: string;
  use?: string;
}

interface CachedJwks {
  keys: Jwk[];
  fetchedAt: number;
}

const JWKS_TTL_MS = 10 * 60 * 1000; // 10 minutes
const JWKS_MIN_REFETCH_MS = 60 * 1000; // forced refetch (unknown kid) at most once a minute
const MAX_TOKEN_LENGTH = 16 * 1024;
const jwksCache = new Map<string, CachedJwks>();
const keyCache = new Map<string, CryptoKey>();

/** Test hook: drop cached JWKS/keys. */
export function clearJwksCache(): void {
  jwksCache.clear();
  keyCache.clear();
}

function unauthorized(message: string): ApiError {
  return new ApiError('unauthorized', message);
}

function b64urlToBytes(b64url: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(b64url)) throw unauthorized('Malformed JWT');
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64url.length / 4) * 4, '=');
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    throw unauthorized('Malformed JWT');
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeSegment<T>(seg: string): T {
  try {
    const v = JSON.parse(new TextDecoder().decode(b64urlToBytes(seg))) as unknown;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object');
    return v as T;
  } catch {
    throw unauthorized('Malformed JWT');
  }
}

/** Decode (WITHOUT verifying) the header + claims of a JWT. */
export function decodeJwt(token: string): { header: JwtHeader; claims: JwtClaims } {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) throw unauthorized('Malformed JWT');
  const parts = token.split('.');
  if (parts.length !== 3) throw unauthorized('Malformed JWT');
  return { header: decodeSegment<JwtHeader>(parts[0]!), claims: decodeSegment<JwtClaims>(parts[1]!) };
}

async function fetchJwks(jwksUri: string, force: boolean): Promise<Jwk[]> {
  const cached = jwksCache.get(jwksUri);
  const age = cached ? Date.now() - cached.fetchedAt : Infinity;
  if (cached && (force ? age < JWKS_MIN_REFETCH_MS : age < JWKS_TTL_MS)) return cached.keys;

  let res: Response;
  try {
    res = await fetch(jwksUri, { headers: { accept: 'application/json' } });
  } catch {
    if (cached) return cached.keys; // transient network error — keep using the last good set
    throw unauthorized('Unable to fetch signing keys');
  }
  if (!res.ok) {
    if (cached) return cached.keys;
    throw unauthorized(`Unable to fetch signing keys (${res.status})`);
  }
  let keys: Jwk[];
  try {
    const body = (await res.json()) as { keys?: unknown };
    keys = Array.isArray(body.keys) ? (body.keys as Jwk[]) : [];
  } catch {
    if (cached) return cached.keys;
    throw unauthorized('Signing key set is malformed');
  }
  jwksCache.set(jwksUri, { keys, fetchedAt: Date.now() });
  return keys;
}

async function importRsaKey(jwksUri: string, jwk: Jwk): Promise<CryptoKey> {
  const cacheKey = `${jwksUri}#${jwk.kid}#${jwk.n}`;
  const hit = keyCache.get(cacheKey);
  if (hit) return hit;
  if (jwk.kty !== 'RSA' || !jwk.n || !jwk.e) throw unauthorized('Signing key is not an RSA key');
  if (jwk.use && jwk.use !== 'sig') throw unauthorized('Signing key is not a signature key');
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
  } catch {
    throw unauthorized('Signing key could not be imported');
  }
  keyCache.set(cacheKey, key);
  return key;
}

export interface VerifyOptions {
  jwksUri: string;
  /** Required audience. */
  audience: string;
  /** Required issuer (exact match). */
  issuer: string;
  /** Clock-skew tolerance in seconds. */
  clockSkewSec?: number;
}

/**
 * Verify an RS256 JWT: signature (against JWKS by `kid`), `exp` (required) / `nbf` / `iat`, `aud`,
 * and `iss`. Returns the verified claims. Throws ApiError('unauthorized') on any failure.
 */
export async function verifyRs256(token: string, opts: VerifyOptions): Promise<JwtClaims> {
  const { header, claims } = decodeJwt(token);
  if (header.alg !== 'RS256') throw unauthorized('Unsupported JWT alg');
  if (typeof header.kid !== 'string' || header.kid.length === 0) throw unauthorized('JWT has no key id');

  let keys = await fetchJwks(opts.jwksUri, false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    // Possibly a freshly rotated key — refetch once (rate-limited inside fetchJwks).
    keys = await fetchJwks(opts.jwksUri, true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) throw unauthorized('Signing key (kid) not found');

  const [h, p, s] = token.split('.');
  const signingInput = new TextEncoder().encode(`${h}.${p}`);
  const signature = b64urlToBytes(s!);
  const key = await importRsaKey(opts.jwksUri, jwk);
  const ok = await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, signature, signingInput);
  if (!ok) throw unauthorized('JWT signature verification failed');

  const skew = opts.clockSkewSec ?? 60;
  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number') throw unauthorized('JWT has no expiry');
  if (now > claims.exp + skew) throw unauthorized('JWT expired');
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || now + skew < claims.nbf)) {
    throw unauthorized('JWT not yet valid');
  }
  if (claims.iat !== undefined && (typeof claims.iat !== 'number' || claims.iat > now + skew)) {
    throw unauthorized('JWT issued in the future');
  }

  const auds = Array.isArray(claims.aud) ? claims.aud : typeof claims.aud === 'string' ? [claims.aud] : [];
  if (!opts.audience || !auds.includes(opts.audience)) throw unauthorized('JWT audience mismatch');

  if (!opts.issuer || claims.iss !== opts.issuer) throw unauthorized('JWT issuer mismatch');

  return claims;
}
