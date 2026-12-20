/**
 * WORKER-SIDE Microsoft Graph client.
 *
 * The Worker holds the ONLY copy of tenant client secrets (envelope-encrypted in D1). It:
 *   - runs the OAuth2 client-credentials flow per tenant (app-only, `.default` scope),
 *   - performs directory discovery + provisioning inline (light, no bulk data),
 *   - hands the VM engine SHORT-LIVED Graph access tokens (see routes/vm.ts).
 *
 * The engine NEVER receives a tenant client secret — only transient access tokens.
 * SECURITY: tokens/secrets are never logged; Graph error bodies are surfaced without echoing auth.
 *
 * Least-privilege application permissions per role (SoW Phase 1). Directory.ReadWrite.All is
 * deliberately EXCLUDED in favour of the narrower User.ReadWrite.All.
 */

import type { TenantConnectionTest, TenantRole } from '@shared/contracts';
import { ApiError, err } from '../lib/errors';
import { decodeJwt } from '../lib/jwt';
import { isTenantIdentifier } from '../lib/validate';

const GRAPH = 'https://graph.microsoft.com/v1.0';
export const DEFAULT_SCOPE = 'https://graph.microsoft.com/.default';

/** Required application permissions per tenant role (the connection test probes these). */
export const REQUIRED_SCOPES: Record<TenantRole, string[]> = {
  source: ['User.Read.All', 'MailboxItem.Export.All', 'MailboxFolder.Read.All', 'MailboxSettings.Read', 'Files.Read.All'],
  destination: [
    'User.ReadWrite.All',
    'MailboxItem.ImportExport.All',
    'MailboxFolder.ReadWrite.All',
    'Files.ReadWrite.All',
    'Sites.FullControl.All',
  ],
};

export interface AppToken {
  accessToken: string;
  expiresAt: string; // ISO-8601 UTC
}

/** What the engineer must do about the stored credentials. */
const ROTATE_HINT = 'Rotate the client secret in Tenant Connections (or check the tenant and client IDs).';

/**
 * AADSTS codes that mean "these stored credentials will never work" rather than "try again":
 * wrong/expired secret (7000215, 7000222), app not found in the tenant (700016), app disabled
 * (7000112), unknown or invalid tenant (90002, 900023).
 */
const BAD_CREDENTIAL_AADSTS = /\bAADSTS(7000215|7000222|700016|7000112|90002|900023)\b/;

/**
 * True when Entra's token-endpoint error means the app credentials themselves are bad, so
 * retrying is pointless until the secret (or tenant/client id) is changed.
 */
export function isInvalidClientError(error: string | undefined, description: string | undefined): boolean {
  if (error === 'invalid_client' || error === 'unauthorized_client') return true;
  return BAD_CREDENTIAL_AADSTS.test(description ?? '');
}

/**
 * Client-credentials token acquisition. Plaintext secret used transiently, never stored/logged.
 *
 * Throws `token_invalid_client` (424) when Entra rejects the credentials (bad or expired secret,
 * unknown app or tenant) and `token_error` (502) for transient failures (Entra unreachable, 5xx,
 * throttling, malformed responses) that are worth retrying.
 */
export async function acquireAppToken(
  tenantId: string,
  clientId: string,
  clientSecret: string,
  scope: string = DEFAULT_SCOPE,
): Promise<AppToken> {
  // tenantId lands in the token URL path: refuse anything that is not a GUID / domain.
  if (!isTenantIdentifier(tenantId)) {
    throw err.tokenInvalidClient('Tenant app credentials were rejected', `invalid tenant id. ${ROTATE_HINT}`);
  }
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'client_credentials',
    scope,
  });
  let res: Response;
  try {
    res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
  } catch {
    throw err.token('Graph client-credentials token acquisition failed', 'identity provider unreachable');
  }
  let json: { access_token?: string; expires_in?: number; error_description?: string; error?: string } = {};
  try {
    json = (await res.json()) as typeof json;
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok || !json.access_token) {
    // AADSTS error text names the failing tenant/app and reason (e.g. expired secret); it never
    // contains the secret itself. First line only, bounded.
    const detail = (json.error_description ?? json.error ?? `HTTP ${res.status}`).split(/\r?\n/)[0]!.slice(0, 300);
    if (res.status < 500 && isInvalidClientError(json.error, json.error_description)) {
      throw err.tokenInvalidClient(
        'Entra ID rejected the tenant app credentials (wrong or expired client secret, or unknown app/tenant)',
        `${detail} — ${ROTATE_HINT}`,
      );
    }
    throw err.token('Graph client-credentials token acquisition failed', detail);
  }
  const expiresIn = Number.isFinite(json.expires_in) ? Number(json.expires_in) : 3600;
  // Shave 60s so the engine never uses a token within a minute of expiry.
  return { accessToken: json.access_token, expiresAt: new Date(Date.now() + Math.max(expiresIn - 60, 60) * 1000).toISOString() };
}

/** The application permissions actually granted appear as `roles` in the app-only access token. */
export function grantedRoles(accessToken: string): string[] {
  try {
    const { claims } = decodeJwt(accessToken);
    const roles = (claims as { roles?: unknown }).roles;
    return Array.isArray(roles) ? roles.map(String) : [];
  } catch {
    return [];
  }
}

export type ConnectionTestResult = TenantConnectionTest;

/**
 * Acquire an app-only token and report per-scope pass/fail + missing admin consents, by inspecting
 * the `roles` claim (the authoritative record of which application permissions were consented).
 */
export async function testConnection(
  tenantId: string,
  clientId: string,
  clientSecret: string,
  role: TenantRole,
): Promise<ConnectionTestResult> {
  const required = REQUIRED_SCOPES[role];
  try {
    const token = await acquireAppToken(tenantId, clientId, clientSecret);
    const roles = grantedRoles(token.accessToken);
    const scopes = required.map((scope) => ({ scope, granted: roles.includes(scope) }));
    const missingConsents = scopes.filter((s) => !s.granted).map((s) => s.scope);
    return { tokenAcquired: true, tenantId, scopes, missingConsents };
  } catch (e) {
    // Token itself failed: bad credentials (rotate the secret) or a transient Entra problem.
    const invalidClient = e instanceof ApiError && e.code === 'token_invalid_client';
    const message =
      e instanceof ApiError ? (e.detail ? `${e.message}: ${e.detail}` : e.message) : 'Token acquisition failed';
    return {
      tokenAcquired: false,
      tenantId,
      scopes: required.map((scope) => ({ scope, granted: false })),
      missingConsents: required,
      errorCode: invalidClient ? 'token_invalid_client' : 'token_error',
      message: message.slice(0, 500),
    };
  }
}

/** Extract Graph's `error.code: message` from an error body (bounded; never echoes auth). */
function graphErrorDetail(body: unknown, fallback: string): string {
  const e = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  if (e && (typeof e.code === 'string' || typeof e.message === 'string')) {
    return `${String(e.code ?? 'error')}: ${String(e.message ?? '')}`.slice(0, 500);
  }
  return fallback.slice(0, 500);
}

async function graphGet<T>(accessToken: string, url: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' } });
  } catch {
    throw err.graph('Microsoft Graph is unreachable');
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    throw err.graph(`Graph GET ${new URL(url).pathname} failed (${res.status})`, graphErrorDetail(parsed, text));
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw err.graph('Microsoft Graph returned a malformed response');
  }
}

/* ------------------------------------------------------------------ *
 * JSON batching ($batch, ≤20 requests per call) — keeps bulk operations within the Workers Free
 * plan's 50-subrequests-per-invocation limit.
 * ------------------------------------------------------------------ */

export interface BatchRequest {
  id: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Relative to /v1.0, e.g. `/users?$filter=...` (query must already be encoded). */
  url: string;
  body?: unknown;
}

export interface BatchResponse {
  id: string;
  status: number;
  body: unknown;
}

export const GRAPH_BATCH_MAX = 20;

export async function graphBatch(accessToken: string, requests: BatchRequest[]): Promise<Map<string, BatchResponse>> {
  if (requests.length === 0) return new Map();
  if (requests.length > GRAPH_BATCH_MAX) throw new Error(`graphBatch: at most ${GRAPH_BATCH_MAX} requests`);
  let res: Response;
  try {
    res = await fetch(`${GRAPH}/$batch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        requests: requests.map((r) => ({
          id: r.id,
          method: r.method,
          url: r.url,
          ...(r.body !== undefined ? { body: r.body, headers: { 'content-type': 'application/json' } } : {}),
        })),
      }),
    });
  } catch {
    throw err.graph('Microsoft Graph is unreachable');
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw err.graph(`Graph $batch failed (${res.status})`, text.slice(0, 500));
  }
  let json: { responses?: Array<{ id?: unknown; status?: unknown; body?: unknown }> };
  try {
    json = (await res.json()) as typeof json;
  } catch {
    throw err.graph('Microsoft Graph returned a malformed batch response');
  }
  const out = new Map<string, BatchResponse>();
  for (const r of json.responses ?? []) {
    if (typeof r.id === 'string') out.set(r.id, { id: r.id, status: Number(r.status) || 0, body: r.body ?? null });
  }
  return out;
}

export function batchErrorDetail(r: BatchResponse | undefined): string {
  if (!r) return 'no response from Graph';
  return graphErrorDetail(r.body, `HTTP ${r.status}`);
}

export interface GraphUser {
  id: string;
  displayName: string | null;
  givenName: string | null;
  surname: string | null;
  userPrincipalName: string;
  mail: string | null;
  accountEnabled: boolean;
}

interface GraphUserList {
  value: GraphUser[];
  '@odata.nextLink'?: string;
}

const USER_SELECT = 'id,displayName,givenName,surname,userPrincipalName,mail,accountEnabled';

/** Live source-directory discovery, paginated. `cursor` is an opaque $skiptoken. */
export async function discoverUsers(
  accessToken: string,
  opts: { search?: string; cursor?: string; pageSize?: number } = {},
): Promise<{ users: GraphUser[]; nextCursor: string | null }> {
  const params = new URLSearchParams();
  params.set('$select', USER_SELECT);
  params.set('$top', String(opts.pageSize ?? 25));
  if (opts.search) {
    const s = opts.search.replace(/'/g, "''"); // escape single quotes for OData (URLSearchParams encodes the rest)
    params.set('$filter', `startswith(displayName,'${s}') or startswith(userPrincipalName,'${s}') or startswith(mail,'${s}')`);
  }
  if (opts.cursor) params.set('$skiptoken', opts.cursor);

  const data = await graphGet<GraphUserList>(accessToken, `${GRAPH}/users?${params.toString()}`);
  let nextCursor: string | null = null;
  const next = data['@odata.nextLink'];
  if (next) {
    try {
      nextCursor = new URL(next).searchParams.get('$skiptoken');
    } catch {
      nextCursor = null;
    }
  }
  return { users: Array.isArray(data.value) ? data.value : [], nextCursor };
}

/** Relative `/users?...` query that finds a user by mail or UPN (OData-quoted, URL-encoded). */
export function userByEmailPath(email: string): string {
  const q = email.replace(/'/g, "''");
  const params = new URLSearchParams();
  params.set('$select', USER_SELECT);
  params.set('$filter', `mail eq '${q}' or userPrincipalName eq '${q}'`);
  params.set('$top', '1');
  // URLSearchParams encodes '+' (e.g. user+tag@x.com) as %2B and spaces as '+'; Graph accepts both.
  return `/users?${params.toString()}`;
}

/** Look up a single user by mail or UPN. */
export async function getUserByEmail(accessToken: string, email: string): Promise<GraphUser | null> {
  const data = await graphGet<GraphUserList>(accessToken, `${GRAPH}${userByEmailPath(email)}`);
  return data.value?.[0] ?? null;
}

/** The destination tenant's default (primary) verified domain, e.g. `contoso.com`. */
export async function getDefaultDomain(accessToken: string): Promise<string | null> {
  const data = await graphGet<{ value?: Array<{ id?: string; isDefault?: boolean; isVerified?: boolean }> }>(
    accessToken,
    `${GRAPH}/domains?$select=id,isDefault,isVerified`,
  );
  const d = (data.value ?? []).find((x) => x.isDefault && x.isVerified !== false);
  return d?.id ?? null;
}

export interface ProvisionInput {
  userPrincipalName: string;
  displayName: string;
  givenName: string | null;
  surname: string | null;
  mailNickname: string;
  password: string;
}

/**
 * Create a destination user (User.ReadWrite.All) with a forced password change at next sign-in.
 * The random temp password is supplied by the caller (generated + envelope-encrypted upstream).
 */
export async function provisionUser(accessToken: string, input: ProvisionInput): Promise<{ id: string; userPrincipalName: string }> {
  const res = await fetch(`${GRAPH}/users`, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      accountEnabled: true,
      displayName: input.displayName,
      givenName: input.givenName,
      surname: input.surname,
      mailNickname: input.mailNickname,
      userPrincipalName: input.userPrincipalName,
      passwordProfile: { password: input.password, forceChangePasswordNextSignIn: true },
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw err.graph(`Provisioning ${input.userPrincipalName} failed (${res.status})`, text.slice(0, 500));
  }
  const json = (await res.json()) as { id: string; userPrincipalName: string };
  return { id: json.id, userPrincipalName: json.userPrincipalName };
}

/**
 * Trigger OneDrive personal-site pre-provisioning. Reading the user's drive root causes SharePoint
 * to provision the site for a licensed user. Best-effort: a not-yet-licensed user returns an error
 * we swallow (the engine retries later). For guaranteed pre-provisioning use the
 * SharePoint Admin `SPHostedSharePointSitesRequest` endpoint — documented in the deployment guide.
 */
export async function preProvisionOneDrive(accessToken: string, userId: string): Promise<boolean> {
  try {
    await graphGet(accessToken, `${GRAPH}/users/${encodeURIComponent(userId)}/drive/root`);
    return true;
  } catch {
    return false;
  }
}
