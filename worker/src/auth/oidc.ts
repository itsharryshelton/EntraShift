/**
 * Entra ID SSO for the Web UI (SoW Phase 0).
 *
 * OpenID Connect Authorization-Code flow with PKCE (S256), handled entirely in the Worker.
 * Delegated scopes are `openid profile email` ONLY. Access is restricted to members of the
 * designated MSP security group, validated via the `groups` claim in the id_token.
 *
 * id_token validation: RS256 signature against the tenant JWKS, `iss` = the MSP tenant's v2.0
 * issuer, `aud` = OIDC_CLIENT_ID, `exp` (required) / `nbf` / `iat`, `nonce` = the value we issued,
 * and `tid` = ENTRA_TENANT_ID (a token from any other tenant is rejected even if it were signed
 * by Entra's common keys).
 *
 * Login state (state, PKCE verifier, nonce, post-login path) lives in a short-lived, AES-GCM
 * sealed, HttpOnly cookie — NOT in D1 — so the unauthenticated `/auth/login` endpoint performs no
 * database write (it previously let anyone burn the D1 write budget and grow `auth_flow`).
 *
 * Group-claim overage: when a user is in more groups than fit in the token (200 for JWTs), Entra
 * omits `groups` and emits `_claim_names.groups` (or `hasgroups`). We then resolve membership
 * server-side with the SSO app's OWN app-only token via Graph `POST /users/{oid}/checkMemberGroups`
 * (needs the application permissions `GroupMember.Read.All` + `User.ReadBasic.All` on the SSO app registration, admin
 * consented). If that is not possible the sign-in fails CLOSED with an explicit message.
 */

import type { Env } from '../env';
import { err } from '../lib/errors';
import { base64UrlEncode, opaqueToken } from '../lib/ids';
import { verifyRs256, type JwtClaims } from '../lib/jwt';
import { deriveSubKey, openWithKey, sealWithKey } from '../lib/crypto';

const SCOPES = 'openid profile email';
export const AUTH_FLOW_COOKIE = '__Host-es_auth';
export const AUTH_FLOW_TTL_SEC = 600; // 10 minutes for the round-trip.
const FLOW_KEY_INFO = 'entrashift/oidc-login-state';
const FLOW_AAD = 'entrashift:oidc-login-state:v1';

function authority(env: Env): string {
  return `https://login.microsoftonline.com/${encodeURIComponent(env.ENTRA_TENANT_ID)}`;
}

/** PKCE code_verifier (43–128 chars, high entropy) + its S256 challenge. */
export async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = opaqueToken(48); // 64 base64url chars
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = base64UrlEncode(new Uint8Array(digest));
  return { verifier, challenge };
}

/** Build the Entra authorize URL. `state` and `nonce` are correlated via the sealed flow cookie. */
export function buildAuthorizeUrl(env: Env, params: { state: string; nonce: string; challenge: string }): string {
  const url = new URL(`${authority(env)}/oauth2/v2.0/authorize`);
  url.searchParams.set('client_id', env.OIDC_CLIENT_ID);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', env.OIDC_REDIRECT_URI);
  url.searchParams.set('response_mode', 'query');
  url.searchParams.set('scope', SCOPES);
  url.searchParams.set('state', params.state);
  url.searchParams.set('nonce', params.nonce);
  url.searchParams.set('code_challenge', params.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('prompt', 'select_account');
  return url.toString();
}

/* ------------------------------------------------------------------ *
 * Sealed login-state cookie
 * ------------------------------------------------------------------ */

export interface AuthFlowState {
  state: string;
  codeVerifier: string;
  nonce: string;
  redirectTo: string;
  /** epoch seconds */
  exp: number;
}

export async function sealAuthFlow(env: Env, flow: AuthFlowState): Promise<string> {
  const key = await deriveSubKey(env.MASTER_ENCRYPTION_KEY, FLOW_KEY_INFO);
  return sealWithKey(key, JSON.stringify(flow), FLOW_AAD);
}

/** Open + validate the sealed flow cookie. Returns null if missing, tampered, or expired. */
export async function openAuthFlow(env: Env, sealed: string | undefined): Promise<AuthFlowState | null> {
  if (!sealed || sealed.length > 4096) return null;
  const key = await deriveSubKey(env.MASTER_ENCRYPTION_KEY, FLOW_KEY_INFO);
  const json = await openWithKey(key, sealed, FLOW_AAD);
  if (!json) return null;
  try {
    const f = JSON.parse(json) as Partial<AuthFlowState>;
    if (
      typeof f.state !== 'string' ||
      typeof f.codeVerifier !== 'string' ||
      typeof f.nonce !== 'string' ||
      typeof f.redirectTo !== 'string' ||
      typeof f.exp !== 'number'
    ) {
      return null;
    }
    if (Math.floor(Date.now() / 1000) > f.exp) return null;
    return f as AuthFlowState;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Code exchange + id_token validation
 * ------------------------------------------------------------------ */

interface TokenResponse {
  id_token?: string;
  error?: string;
  error_description?: string;
}

/** Exchange the auth code for tokens (confidential client — uses OIDC_CLIENT_SECRET). */
export async function exchangeCode(env: Env, code: string, codeVerifier: string): Promise<string> {
  const body = new URLSearchParams({
    client_id: env.OIDC_CLIENT_ID,
    client_secret: env.OIDC_CLIENT_SECRET,
    grant_type: 'authorization_code',
    code,
    redirect_uri: env.OIDC_REDIRECT_URI,
    code_verifier: codeVerifier,
    scope: SCOPES,
  });
  let res: Response;
  try {
    res = await fetch(`${authority(env)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
  } catch {
    throw err.token('OIDC code exchange failed', 'identity provider unreachable');
  }
  let json: TokenResponse = {};
  try {
    json = (await res.json()) as TokenResponse;
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok || !json.id_token) {
    // Entra error codes (e.g. invalid_grant) are safe to surface; never echo the request.
    throw err.token('OIDC code exchange failed', json.error ?? `HTTP ${res.status}`);
  }
  return json.id_token;
}

export interface VerifiedIdentity {
  upn: string;
  oid: string;
  displayName: string | null;
  groupOk: boolean;
}

function str(claims: JwtClaims, name: string): string | null {
  const v = claims[name];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** True if Entra signalled a group-claim overage instead of emitting `groups`. */
export function hasGroupOverage(claims: JwtClaims): boolean {
  const names = claims['_claim_names'];
  if (names && typeof names === 'object' && 'groups' in (names as Record<string, unknown>)) return true;
  return claims['hasgroups'] === true || claims['hasgroups'] === 'true';
}

/**
 * Resolve MSP-group membership for an overage user via Graph, using the SSO app's own app-only
 * token. Returns true/false, or throws a 403 explaining what is missing.
 */
async function checkGroupMembershipViaGraph(env: Env, oid: string): Promise<boolean> {
  const fail = () =>
    err.forbidden(
      'Group membership could not be verified',
      'Your account is in too many groups for the sign-in token. Ask an administrator to grant the SSO app ' +
        'GroupMember.Read.All + User.ReadBasic.All (application) or to configure group filtering on the app registration.',
    );
  let accessToken: string;
  try {
    const res = await fetch(`${authority(env)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.OIDC_CLIENT_ID,
        client_secret: env.OIDC_CLIENT_SECRET,
        grant_type: 'client_credentials',
        scope: 'https://graph.microsoft.com/.default',
      }),
    });
    const json = (await res.json()) as { access_token?: string };
    if (!res.ok || !json.access_token) throw fail();
    accessToken = json.access_token;
  } catch {
    throw fail();
  }
  try {
    const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(oid)}/checkMemberGroups`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ groupIds: [env.ALLOWED_GROUP_ID] }),
    });
    if (!res.ok) throw fail();
    const json = (await res.json()) as { value?: unknown };
    return Array.isArray(json.value) && json.value.map(String).includes(env.ALLOWED_GROUP_ID);
  } catch {
    throw fail();
  }
}

/**
 * Verify the id_token: RS256 signature (Entra JWKS), issuer, audience, nonce, exp, tid — and
 * REQUIRE the MSP security-group membership (inline `groups`, or Graph on overage).
 */
export async function validateIdToken(env: Env, idToken: string, expectedNonce: string): Promise<VerifiedIdentity> {
  const claims = await verifyRs256(idToken, {
    jwksUri: `${authority(env)}/discovery/v2.0/keys`,
    audience: env.OIDC_CLIENT_ID,
    issuer: `https://login.microsoftonline.com/${env.ENTRA_TENANT_ID}/v2.0`,
  });

  if (typeof claims.nonce !== 'string' || claims.nonce !== expectedNonce) {
    throw err.unauthorized('id_token nonce mismatch');
  }
  const tid = str(claims, 'tid');
  if (!tid || tid.toLowerCase() !== env.ENTRA_TENANT_ID.toLowerCase()) {
    throw err.unauthorized('id_token was issued for a different tenant');
  }

  const upn = str(claims, 'preferred_username') ?? str(claims, 'upn') ?? str(claims, 'email');
  const oid = str(claims, 'oid');
  const displayName = str(claims, 'name');
  if (!upn || !oid) throw err.unauthorized('id_token missing oid/upn claims');

  let groupOk: boolean;
  const groups = claims['groups'];
  if (Array.isArray(groups)) {
    groupOk = groups.map(String).includes(env.ALLOWED_GROUP_ID);
  } else if (hasGroupOverage(claims)) {
    groupOk = await checkGroupMembershipViaGraph(env, oid);
  } else {
    groupOk = false;
  }
  if (!groupOk) throw err.forbidden('Not a member of the required MSP security group');

  return { upn, oid, displayName, groupOk };
}
