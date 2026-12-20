/**
 * Test harness: drives the real Hono app (src/index.ts) inside workerd against the real local D1,
 * with outbound fetch (Entra, Graph, Access JWKS) replaced by an in-test router.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { vi } from 'vitest';
import type { JobDispatchMessage } from '@shared/contracts';
import worker from '../src/index';
import type { Env } from '../src/env';
import { createSession } from '../src/auth/session';

export const ORIGIN = 'https://entrashift.test';

/* ------------------------------------------------------------------ *
 * Env with spy-able Queue + ASSETS
 * ------------------------------------------------------------------ */

export interface FakeQueue {
  sent: JobDispatchMessage[];
  fail: boolean;
  send: (m: JobDispatchMessage) => Promise<void>;
  sendBatch: (msgs: Array<{ body: JobDispatchMessage }>) => Promise<void>;
}

export function fakeQueue(): FakeQueue {
  const q: FakeQueue = {
    sent: [],
    fail: false,
    async send(m) {
      if (q.fail) throw new Error('queue down');
      q.sent.push(m);
    },
    async sendBatch(msgs) {
      if (q.fail) throw new Error('queue down');
      q.sent.push(...msgs.map((m) => m.body));
    },
  };
  return q;
}

export function testEnv(overrides: Partial<Env> = {}): Env & { queue: FakeQueue } {
  const queue = fakeQueue();
  const base = env as unknown as Env;
  const e: Env = {
    DB: base.DB,
    JOB_QUEUE: queue as unknown as Env['JOB_QUEUE'],
    ASSETS: { fetch: async () => new Response('<!doctype html><title>spa</title>', { headers: { 'content-type': 'text/html' } }) } as unknown as Fetcher,
    MASTER_ENCRYPTION_KEY: base.MASTER_ENCRYPTION_KEY,
    OIDC_CLIENT_SECRET: base.OIDC_CLIENT_SECRET,
    PROJECT_NAME: base.PROJECT_NAME,
    ENTRA_TENANT_ID: base.ENTRA_TENANT_ID,
    OIDC_CLIENT_ID: base.OIDC_CLIENT_ID,
    OIDC_REDIRECT_URI: base.OIDC_REDIRECT_URI,
    ALLOWED_GROUP_ID: base.ALLOWED_GROUP_ID,
    SESSION_TTL_SECONDS: base.SESSION_TTL_SECONDS,
    MIN_POLL_INTERVAL_SEC: base.MIN_POLL_INTERVAL_SEC,
    CF_ACCESS_TEAM_DOMAIN: base.CF_ACCESS_TEAM_DOMAIN,
    CF_ACCESS_AUD: base.CF_ACCESS_AUD,
    ...overrides,
  };
  return Object.assign(e, { queue });
}

/** Send a request through the Worker and wait for its waitUntil work (usage flush etc.). */
export async function call(e: Env, path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export async function json<T = any>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/* ------------------------------------------------------------------ *
 * Sessions
 * ------------------------------------------------------------------ */

export interface TestSession {
  cookie: string;
  csrf: string;
  upn: string;
}

export async function login(e: Env, upn = 'eng@msp.test', groupOk = true): Promise<TestSession> {
  const s = await createSession(e, { upn, oid: `oid-${upn}`, displayName: 'Engineer', groupOk });
  return { cookie: `__Host-es_session=${s.rawToken}`, csrf: s.csrfToken, upn };
}

/** Authenticated UI request (cookie + CSRF + same-origin headers like a browser would send). */
export async function ui(
  e: Env,
  s: TestSession,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const headers: Record<string, string> = { cookie: s.cookie, 'sec-fetch-site': 'same-origin', ...extraHeaders };
  if (method !== 'GET' && method !== 'HEAD') {
    headers['x-csrf-token'] ??= s.csrf;
    headers.origin ??= ORIGIN;
  }
  let payload: BodyInit | undefined;
  if (body !== undefined) {
    if (typeof body === 'string') payload = body;
    else {
      payload = JSON.stringify(body);
      headers['content-type'] = 'application/json';
    }
  }
  // Allow callers to drop a default header by passing ''.
  for (const [k, v] of Object.entries(headers)) if (v === '') delete headers[k];
  return call(e, path, { method, headers, body: payload });
}

/* ------------------------------------------------------------------ *
 * RSA signing keys + JWT minting (Entra id_tokens, Access assertions)
 * ------------------------------------------------------------------ */

export interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  jwk: JsonWebKey & { kid: string };
}

export async function makeSigningKey(kid: string): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  return { kid, privateKey: pair.privateKey, jwk: { kty: 'RSA', n: pub.n, e: pub.e, kid, use: 'sig', alg: 'RS256' } };
}

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function signJwt(
  key: SigningKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): Promise<string> {
  const h = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.kid, ...header }));
  const p = b64url(JSON.stringify(claims));
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, key.privateKey, new TextEncoder().encode(`${h}.${p}`)),
  );
  return `${h}.${p}.${b64url(sig)}`;
}

export const now = () => Math.floor(Date.now() / 1000);

/** An unsigned (alg=none style) or garbage-signed app-only Graph access token with `roles`. */
export function fakeGraphToken(roles: string[]): string {
  return `${b64url(JSON.stringify({ alg: 'none' }))}.${b64url(JSON.stringify({ roles }))}.sig`;
}

/* ------------------------------------------------------------------ *
 * Outbound fetch router
 * ------------------------------------------------------------------ */

export type Handler = (req: Request) => Response | Promise<Response>;

export interface FetchMock {
  calls: Request[];
  on(match: string | RegExp, handler: Handler): FetchMock;
  count(match: string | RegExp): number;
}

/** Replace global fetch. Unmatched URLs fail the test loudly (no accidental real network). */
export function mockFetch(): FetchMock {
  const routes: Array<{ match: string | RegExp; handler: Handler }> = [];
  const calls: Request[] = [];
  const matches = (m: string | RegExp, url: string) => (typeof m === 'string' ? url.startsWith(m) : m.test(url));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    calls.push(req.clone());
    // Last registration wins, so tests can override defaults.
    for (let i = routes.length - 1; i >= 0; i--) {
      const r = routes[i]!;
      if (matches(r.match, req.url)) return r.handler(req);
    }
    throw new Error(`Unexpected outbound fetch in test: ${req.method} ${req.url}`);
  });
  const m: FetchMock = {
    calls,
    on(match, handler) {
      routes.push({ match, handler });
      return m;
    },
    count(match) {
      return calls.filter((c) => matches(match, c.url)).length;
    },
  };
  return m;
}

export const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/* ------------------------------------------------------------------ *
 * Cloudflare Access
 * ------------------------------------------------------------------ */

export const ACCESS_TEAM = 'https://team.cloudflareaccess.com';
export const ACCESS_CERTS = `${ACCESS_TEAM}/cdn-cgi/access/certs`;

export interface AccessKit {
  key: SigningKey;
  token(claims?: Record<string, unknown>): Promise<string>;
}

/** Install the Access JWKS route and return a minting helper for valid service-token assertions. */
export async function accessKit(fm: FetchMock): Promise<AccessKit> {
  const key = await makeSigningKey('access-key-1');
  fm.on(ACCESS_CERTS, () => jsonResponse({ keys: [key.jwk] }));
  return {
    key,
    token: (claims = {}) =>
      signJwt(key, {
        aud: ['test-access-aud'],
        iss: ACCESS_TEAM,
        exp: now() + 300,
        iat: now(),
        common_name: 'engine-client-id.access',
        type: 'app',
        sub: '',
        ...claims,
      }),
  };
}

/** VM-plane request with a valid Access assertion. */
export async function vm(e: Env, kit: AccessKit, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { 'cf-access-jwt-assertion': await kit.token() };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return call(e, path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

/* ------------------------------------------------------------------ *
 * Seed data
 * ------------------------------------------------------------------ */

let seq = 0;
export async function seedUser(
  e: Env,
  over: Partial<{
    id: string;
    sourceEmail: string;
    targetEmail: string | null;
    targetUpn: string | null;
    migrateExchange: boolean;
    migrateOneDrive: boolean;
    autoCreateTarget: boolean;
    mappingStatus: string;
  }> = {},
): Promise<string> {
  const id = over.id ?? crypto.randomUUID();
  seq++;
  await e.DB.prepare(
    `INSERT INTO migration_users (id, source_email, target_email, target_upn, migrate_exchange, migrate_onedrive,
       auto_create_target, include_archive, mapping_status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(
      id,
      over.sourceEmail ?? `user${seq}@source.test`,
      over.targetEmail === undefined ? `user${seq}@dest.test` : over.targetEmail,
      over.targetUpn === undefined ? `user${seq}@dest.test` : over.targetUpn,
      over.migrateExchange === false ? 0 : 1,
      over.migrateOneDrive ? 1 : 0,
      over.autoCreateTarget ? 1 : 0,
      0,
      over.mappingStatus ?? 'mapped',
      new Date().toISOString(),
    )
    .run();
  return id;
}

export async function seedJob(
  e: Env,
  over: Partial<{ id: string; migrationUserId: string; workload: string; status: string; lastProgressAt: string | null }> = {},
): Promise<string> {
  const id = over.id ?? crypto.randomUUID();
  const userId = over.migrationUserId ?? (await seedUser(e));
  const t = new Date().toISOString();
  await e.DB.prepare(
    `INSERT INTO jobs (id, migration_user_id, workload, status, dispatch_seq, last_progress_at, created_at, updated_at)
     VALUES (?,?,?,?,1,?,?,?)`,
  )
    .bind(id, userId, over.workload ?? 'exchange', over.status ?? 'queued', over.lastProgressAt ?? null, t, t)
    .run();
  return id;
}

export async function jobRow(e: Env, id: string): Promise<Record<string, any>> {
  return (await e.DB.prepare('SELECT * FROM jobs WHERE id = ?').bind(id).first())!;
}

export async function auditActions(e: Env): Promise<string[]> {
  const { results } = await e.DB.prepare('SELECT action FROM audit_log ORDER BY created_at').all<{ action: string }>();
  return results.map((r) => r.action);
}

/**
 * Wrap env.DB so every D1 ROUND TRIP (stmt.first/all/run/raw, db.batch, db.exec) is counted —
 * the unit the Workers Free plan limits (50 per invocation; a batch counts as one).
 */
export function countD1(e: Env): { readonly trips: number } {
  const real = e.DB;
  const counter = { trips: 0 };
  const wrapStmt = (st: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(st, {
      get(t, k) {
        const v = (t as any)[k];
        if (k === 'bind') return (...a: unknown[]) => wrapStmt(v.apply(t, a));
        if (k === 'first' || k === 'all' || k === 'run' || k === 'raw') {
          return (...a: unknown[]) => {
            counter.trips++;
            return v.apply(t, a);
          };
        }
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
  const unwrap = (st: any) => st;
  (e as any).DB = new Proxy(real, {
    get(t, k) {
      if (k === 'prepare') return (sql: string) => wrapStmt(t.prepare(sql));
      if (k === 'batch') {
        return (stmts: D1PreparedStatement[]) => {
          counter.trips++;
          return t.batch(stmts.map(unwrap));
        };
      }
      if (k === 'exec') {
        return (q: string) => {
          counter.trips++;
          return t.exec(q);
        };
      }
      const v = (t as any)[k];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return counter;
}

export { parseCsv as parseCsvRows } from '../src/lib/csv';
