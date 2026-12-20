/**
 * Typed API client for the EntraShift control-plane Worker.
 *
 * Contract: shared/api-spec.md + shared/contracts.ts (imported below). Route
 * paths and body shapes here MUST match those files exactly so the UI, Worker,
 * and engine interoperate.
 *
 * SECURITY (org policy + SoW Phase 0):
 *   - Browser auth is a server-side session cookie (HttpOnly; Secure;
 *     SameSite=Strict). We therefore send `credentials: 'include'` and NEVER
 *     store any token in JS/localStorage — the front-end holds no secrets.
 *   - State-changing requests carry a CSRF token in the `X-CSRF-Token` header.
 *     The token is delivered by GET /api/me (readable by JS, but only usable by
 *     the same origin session) and refreshed once on 403 `csrf`.
 *   - The UI never sees tenant client secrets or Graph tokens; those live only
 *     in the Worker (envelope-encrypted in D1).
 *
 * Cross-cutting error handling lives here so every screen behaves the same:
 *   - 401 `unauthorized`  → `entrashift:unauthorized` event → sign-in screen.
 *   - 403 `forbidden`     → `entrashift:forbidden` event → access-denied screen.
 *   - 429 `rate_limited`  → ApiError.retryAfterSec parsed from `Retry-After`.
 *   - 429 `budget_exhausted` → `entrashift:budget-exhausted` event → shell banner.
 */

import type {
  MigrationUser,
  Job,
  AuditEntry,
  AuditAction,
  FreeTierBudget,
  PerUserReport,
  EngineConfig,
  TenantRole,
  TenantConnectionTest,
  CreateJobsResponse,
  ThroughputSeries,
  ThroughputWindow,
  ApiErrorCode as SharedApiErrorCode,
} from '@shared/contracts';
import { saveBlob, filenameFromDisposition } from './download';

/* ------------------------------------------------------------------ *
 * Error envelope (api-spec.md "Standard error envelope")
 * ------------------------------------------------------------------ */

export type ApiErrorCode =
  | SharedApiErrorCode
  | 'network' // client-synthesized: request never reached the Worker
  | 'unknown';

const KNOWN_CODES: ReadonlySet<string> = new Set<SharedApiErrorCode>([
  'unauthorized',
  'forbidden',
  'csrf',
  'rate_limited',
  'budget_exhausted',
  'not_found',
  'validation',
  'conflict',
  'graph_error',
  'token_error',
  'token_invalid_client',
  'internal',
]);

export interface ApiErrorBody {
  error: { code: string; message: string; detail?: string };
}

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly detail?: string;
  /** Seconds to wait before retrying (from `Retry-After`), when the Worker sent one. */
  readonly retryAfterSec: number | null;
  constructor(
    code: ApiErrorCode,
    message: string,
    status: number,
    detail?: string,
    retryAfterSec: number | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.detail = detail;
    this.retryAfterSec = retryAfterSec;
  }
}

/** True for fetch/AbortController cancellations (never shown to the user). */
export function isAbortError(e: unknown): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    (e as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * Parse a `Retry-After` header: either delta-seconds or an HTTP-date.
 * Returns whole seconds (≥ 0), or null when absent / unparseable.
 */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

export function httpToCode(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return 'validation';
    case 401:
      return 'unauthorized';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 429:
      return 'rate_limited';
    default:
      return status >= 500 ? 'internal' : 'unknown';
  }
}

function normaliseCode(raw: unknown, status: number): ApiErrorCode {
  return typeof raw === 'string' && KNOWN_CODES.has(raw)
    ? (raw as ApiErrorCode)
    : httpToCode(status);
}

/**
 * One user-facing sentence for any thrown value. Screens use this instead of
 * `e.message` so rate limits, budget caps and expired sessions read the same
 * everywhere. Never includes response bodies beyond the envelope message.
 */
export function describeError(e: unknown, fallback = 'Something went wrong.'): string {
  if (!(e instanceof ApiError)) return fallback;
  switch (e.code) {
    case 'rate_limited':
      return e.retryAfterSec != null
        ? `Too many requests. Try again in ${e.retryAfterSec}s.`
        : 'Too many requests. Wait a moment and try again.';
    case 'budget_exhausted':
      return 'The daily Cloudflare free-tier cap has been reached, so writes are paused until the counters reset at 00:00 UTC.';
    case 'unauthorized':
      return 'Your session has expired. Sign in again to continue.';
    case 'forbidden':
      return 'Your account is not authorised for this action.';
    case 'csrf':
      return 'The request could not be verified. Reload the page and try again.';
    case 'network':
      return 'Could not reach the control plane. Check your connection and try again.';
    case 'token_invalid_client':
      return 'Entra ID rejected the tenant app credentials (wrong or expired client secret). Rotate the secret in Tenant Connections.';
    default:
      return e.message || fallback;
  }
}

/* ------------------------------------------------------------------ *
 * Cross-cutting API events (session expiry, access loss, budget cap)
 * ------------------------------------------------------------------ */

export const API_EVENTS = {
  unauthorized: 'entrashift:unauthorized',
  forbidden: 'entrashift:forbidden',
  budgetExhausted: 'entrashift:budget-exhausted',
} as const;

function emit(name: string): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(name));
}

/* ------------------------------------------------------------------ *
 * Session / CSRF (GET /api/me)
 * ------------------------------------------------------------------ */

export interface Me {
  upn: string;
  displayName: string;
  groupOk: boolean;
  /** CSRF token for state-changing requests (see security note above). */
  csrfToken: string;
}

const API_BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/$/, '');

let csrfToken: string | null = null;
let csrfInFlight: Promise<unknown> | null = null;

/** Test hook: forget the cached CSRF token. */
export function _resetCsrfForTests(): void {
  csrfToken = null;
  csrfInFlight = null;
}

function url(path: string): string {
  return `${API_BASE}${path}`;
}

export const UNSAFE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

interface RequestOptions {
  method?: string;
  /** JSON-serialised request body. */
  body?: unknown;
  /** Raw text body sent as-is (e.g. CSV), with `contentType`. */
  rawBody?: string;
  contentType?: string;
  /** Abort signal for cancellation / polling teardown. */
  signal?: AbortSignal;
  /** Accept header override (CSV downloads). */
  accept?: string;
  /** Set when we're retrying after refreshing the CSRF token (prevents loops). */
  _isRetry?: boolean;
}

/** Fetch the CSRF token once, even when several writes start at the same time. */
async function ensureCsrf(): Promise<void> {
  if (csrfToken) return;
  if (!csrfInFlight) {
    csrfInFlight = getMe()
      .catch(() => undefined) // failure surfaces on the real request
      .finally(() => {
        csrfInFlight = null;
      });
  }
  await csrfInFlight;
}

/**
 * Low-level send: CSRF, credentials, error envelope parsing and the
 * cross-cutting events. Resolves with the OK Response; throws ApiError.
 */
async function send(path: string, opts: RequestOptions = {}): Promise<Response> {
  const method = (opts.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = { Accept: opts.accept ?? 'application/json' };
  const unsafe = UNSAFE_METHODS.has(method);

  if (opts.rawBody !== undefined) headers['Content-Type'] = opts.contentType ?? 'text/plain';
  else if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  // Attach the CSRF token on every state-changing call (fetch it lazily if missing).
  if (unsafe) {
    if (!opts._isRetry) await ensureCsrf();
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
  }

  let res: Response;
  try {
    res = await fetch(url(path), {
      method,
      headers,
      credentials: 'include', // session cookie
      cache: 'no-store',
      signal: opts.signal,
      body:
        opts.rawBody !== undefined
          ? opts.rawBody
          : opts.body !== undefined
            ? JSON.stringify(opts.body)
            : undefined,
    });
  } catch (e) {
    if (isAbortError(e)) throw e;
    throw new ApiError('network', 'Could not reach the control plane.', 0);
  }

  if (res.ok) return res;

  const parsed = safeJson(await res.text().catch(() => '')) as ApiErrorBody | undefined;
  const code = normaliseCode(parsed?.error?.code, res.status);
  const message =
    (typeof parsed?.error?.message === 'string' && parsed.error.message) ||
    res.statusText ||
    'Request failed';

  // One transparent retry if the CSRF token went stale.
  if (code === 'csrf' && unsafe && !opts._isRetry) {
    csrfToken = null;
    await getMe().catch(() => undefined);
    return send(path, { ...opts, _isRetry: true });
  }

  const isMe = path.startsWith('/api/me');
  if (code === 'unauthorized' && !isMe) emit(API_EVENTS.unauthorized);
  // `forbidden` is only raised by the session guard (account left the MSP group).
  if (code === 'forbidden' && !isMe) emit(API_EVENTS.forbidden);
  if (code === 'budget_exhausted') emit(API_EVENTS.budgetExhausted);

  throw new ApiError(
    code,
    message,
    res.status,
    parsed?.error?.detail,
    parseRetryAfter(res.headers.get('Retry-After')),
  );
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const res = await send(path, opts);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? safeJson(text) : undefined) as T;
}

/** GET a file and hand it to the browser's download manager (no plaintext kept). */
async function downloadFile(
  path: string,
  fallbackName: string,
  accept = 'text/csv',
): Promise<void> {
  const res = await send(path, { accept });
  const blob = await res.blob();
  const name = filenameFromDisposition(res.headers.get('Content-Disposition')) ?? fallbackName;
  saveBlob(blob, name);
}

function safeJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ *
 * Endpoint bindings — grouped to mirror api-spec.md
 * ------------------------------------------------------------------ */

/** GET /api/me — session identity + CSRF token. Caches the token module-side. */
export async function getMe(signal?: AbortSignal): Promise<Me> {
  const me = await request<Me>('/api/me', { signal });
  if (me?.csrfToken) csrfToken = me.csrfToken;
  return me;
}

/**
 * Public per-deployment branding (GET /api/app-info — no auth). One EntraShift Worker serves
 * ONE customer; this names which one, so the UI can make it obvious before and after sign-in.
 * Non-sensitive display data only.
 */
export interface AppInfo {
  projectName: string;
  product: string;
}
export function getAppInfo(signal?: AbortSignal): Promise<AppInfo> {
  return request<AppInfo>('/api/app-info', { signal });
}

/**
 * Only same-origin absolute paths are safe to hand back to the Worker as a
 * post-login target ("//host" is protocol-relative, i.e. another origin).
 */
export function safeReturnPath(path: string | null | undefined): string | null {
  if (!path || !path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) {
    return null;
  }
  if (path.startsWith('/auth/')) return null;
  return path;
}

/**
 * Full-page redirect into the Entra SSO flow (api-spec: GET /auth/login).
 * `returnTo` brings the engineer back to the screen they were on after a
 * session expiry.
 */
export function signInRedirect(returnTo?: string): void {
  const safe = safeReturnPath(returnTo);
  const qs = safe && safe !== '/' ? `?redirect_to=${encodeURIComponent(safe)}` : '';
  window.location.assign(url(`/auth/login${qs}`));
}

export async function signOut(): Promise<void> {
  try {
    await request<void>('/auth/logout', { method: 'POST' });
  } finally {
    csrfToken = null;
  }
}

/* ---- UI-facing tenant metadata (never plaintext secrets) ---- */
export interface TenantSummary {
  id: string;
  role: TenantRole;
  tenantId: string;
  clientId: string;
  displayName: string | null;
  secretExpiry: string | null; // ISO UTC
  status: 'disconnected' | 'connected' | 'error';
  lastTestedAt: string | null;
}

export interface ScopeCheck {
  scope: string;
  granted: boolean;
  purpose?: string;
}
/** POST /api/tenants/:id/test result (shared contract; `purpose` is UI-only decoration). */
export type TenantTestResult = Omit<TenantConnectionTest, 'scopes'> & { scopes: ScopeCheck[] };

export const tenants = {
  list: (signal?: AbortSignal) => request<TenantSummary[]>('/api/tenants', { signal }),
  create: (body: {
    role: TenantRole;
    tenantId: string;
    clientId: string;
    clientSecret: string;
    /** Optional expiry metadata (YYYY-MM-DD) so the console can warn before it lapses. */
    secretExpiry?: string;
  }) => request<TenantSummary>('/api/tenants', { method: 'POST', body }),
  test: (id: string) =>
    request<TenantTestResult>(`/api/tenants/${encodeURIComponent(id)}/test`, {
      method: 'POST',
    }),
  rotateSecret: (id: string, body: { clientSecret: string; secretExpiry?: string }) =>
    request<TenantSummary>(`/api/tenants/${encodeURIComponent(id)}/secret`, {
      method: 'POST',
      body,
    }),
  disconnect: (id: string) =>
    request<void>(`/api/tenants/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

/* ---- Discovery & selection ---- */
export interface DiscoveredUser {
  id: string;
  displayName: string;
  userPrincipalName: string;
  mail: string | null;
  accountEnabled: boolean;
}
export interface Paged<T> {
  items: T[];
  cursor: string | null;
}
export interface ImportResult {
  accepted: number;
  rejected: Array<{ line: number; reason: string; raw?: string }>;
}

export const discovery = {
  users: (params: { search?: string; cursor?: string } = {}, signal?: AbortSignal) => {
    const q = new URLSearchParams();
    if (params.search) q.set('search', params.search);
    if (params.cursor) q.set('cursor', params.cursor);
    const qs = q.toString();
    return request<Paged<DiscoveredUser>>(
      `/api/discovery/users${qs ? `?${qs}` : ''}`,
      { signal },
    );
  },
};

export const migrationUsers = {
  list: (signal?: AbortSignal) =>
    request<MigrationUser[]>('/api/migration-users', { signal }),
  add: (users: Array<Partial<MigrationUser>>) =>
    request<MigrationUser[]>('/api/migration-users', { method: 'POST', body: users }),
  /**
   * CSV import — the raw CSV text is the request body (the Worker reads it
   * with `c.req.text()` and validates line-by-line). Wrapping it in JSON made
   * every line fail validation.
   */
  importCsv: (csv: string) =>
    request<ImportResult>('/api/migration-users/import', {
      method: 'POST',
      rawBody: csv,
      contentType: 'text/csv; charset=utf-8',
    }),
  remove: (id: string) =>
    request<void>(`/api/migration-users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  updateMapping: (
    id: string,
    body: {
      targetEmail?: string | null;
      targetUpn?: string | null;
      mappingStatus: MigrationUser['mappingStatus'];
    },
  ) =>
    request<MigrationUser>(
      `/api/migration-users/${encodeURIComponent(id)}/mapping`,
      { method: 'PATCH', body },
    ),
};

/* ---- Provisioning ---- */
export interface ProvisionResult {
  provisioned: Array<{ migrationUserId: string; targetUpn: string }>;
  failed: Array<{ migrationUserId: string; reason: string }>;
  /** True once temp credentials exist and are pending a one-time CSV download. */
  credentialsPending: boolean;
}

/** GET /api/passwords */
export interface PasswordsPending {
  pending: number;
}

export const provisioning = {
  provision: (migrationUserIds: string[]) =>
    request<ProvisionResult>('/api/provision', {
      method: 'POST',
      body: { migrationUserIds },
    }),
  /** GET /api/passwords — how many temp credentials await the one-time download. */
  pending: (signal?: AbortSignal) => request<PasswordsPending>('/api/passwords', { signal }),
  /**
   * One-time temp-password CSV (§7.4): POST /api/passwords/download with
   * `{ acknowledge: true }` (+ the CSRF token, as for every write). The Worker
   * purges the plaintext from D1 as it serves the file. Returned as a Blob and
   * handed straight to the download manager, so the credentials never become a
   * JS string, React state, or the DOM.
   */
  downloadPasswords: async (acknowledge: true, signal?: AbortSignal): Promise<Blob> => {
    const res = await send('/api/passwords/download', {
      method: 'POST',
      body: { acknowledge },
      accept: 'text/csv',
      signal,
    });
    return res.blob();
  },
};

/* ---- Jobs / monitor ---- */
export const jobs = {
  /** POST /api/jobs → the created jobs plus the users/workloads skipped, with reasons. */
  create: (migrationUserIds: string[]) =>
    request<CreateJobsResponse>('/api/jobs', { method: 'POST', body: { migrationUserIds } }),
  list: (signal?: AbortSignal) => request<Job[]>('/api/jobs', { signal }),
  get: (id: string, signal?: AbortSignal) =>
    request<Job>(`/api/jobs/${encodeURIComponent(id)}`, { signal }),
  cancel: (id: string) =>
    request<{ ok: true }>(`/api/jobs/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
    }),
  retry: (id: string) =>
    request<{ ok: true }>(`/api/jobs/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
    }),
  delta: (id: string) =>
    request<{ ok: true }>(`/api/jobs/${encodeURIComponent(id)}/delta`, {
      method: 'POST',
    }),
};

/* ---- Reports / audit / budget / config ---- */
export const reports = {
  get: (migrationUserId: string, signal?: AbortSignal) =>
    request<PerUserReport>(
      `/api/reports/${encodeURIComponent(migrationUserId)}`,
      { signal },
    ),
  /** GET /api/reports/:id/export — CSV, saved through the download manager. */
  exportCsv: (migrationUserId: string) =>
    downloadFile(
      `/api/reports/${encodeURIComponent(migrationUserId)}/export`,
      `entrashift-report-${today()}.csv`,
    ),
};

export interface AuditQuery {
  actor?: string;
  action?: AuditAction | '';
  /** ISO-8601 UTC lower bound (inclusive). */
  from?: string;
  /** ISO-8601 UTC upper bound (inclusive). */
  to?: string;
  cursor?: string;
}

function auditParams(params: AuditQuery, withCursor: boolean): string {
  const q = new URLSearchParams();
  if (params.actor) q.set('actor', params.actor);
  if (params.action) q.set('action', params.action);
  if (params.from) q.set('from', params.from);
  if (params.to) q.set('to', params.to);
  if (withCursor && params.cursor) q.set('cursor', params.cursor);
  const qs = q.toString();
  return qs ? `?${qs}` : '';
}

export const audit = {
  list: (params: AuditQuery = {}, signal?: AbortSignal) =>
    request<Paged<AuditEntry>>(`/api/audit${auditParams(params, true)}`, { signal }),
  /** GET /api/audit/export — CSV of every entry matching the filters. */
  exportCsv: (params: AuditQuery = {}) =>
    downloadFile(`/api/audit/export${auditParams(params, false)}`, `entrashift-audit-${today()}.csv`),
};

export const budget = {
  get: (signal?: AbortSignal) => request<FreeTierBudget>('/api/budget', { signal }),
};

export const metrics = {
  /** GET /api/metrics/throughput — zero-filled series from the Worker's hourly rollup. */
  throughput: (window: ThroughputWindow, signal?: AbortSignal) =>
    request<ThroughputSeries>(`/api/metrics/throughput?window=${encodeURIComponent(window)}`, { signal }),
};

/**
 * GET /api/config returns EngineConfig plus the audit retention window (the
 * api-spec lists retention under the same endpoint).
 */
export type AppConfig = EngineConfig & { auditRetentionDays?: number };
/** Fields the UI may PATCH. `paused` is governor-owned and never sent. */
export type AppConfigPatch = Partial<Omit<AppConfig, 'paused'>>;

export const config = {
  get: (signal?: AbortSignal) => request<AppConfig>('/api/config', { signal }),
  update: (patch: AppConfigPatch) =>
    request<AppConfig>('/api/config', { method: 'PATCH', body: patch }),
};

/* ------------------------------------------------------------------ *
 * Polling helper (SoW §1.1 / api-spec: UI polls, no websockets).
 * ------------------------------------------------------------------ */

/** The Worker's server-side floor: nothing polls faster than this. */
export const MIN_POLL_MS = 30_000;

export interface PollHandle {
  stop: () => void;
  /** Fetch now (e.g. after a user action), then resume the normal cadence. */
  refresh: () => void;
}

export interface PollOptions {
  /** Skip ticks while the tab is hidden and catch up when it is shown (default true). */
  pauseWhenHidden?: boolean;
}

/**
 * Poll `fn` on an interval. Fires immediately, then waits `interval` after
 * each completion, so requests never overlap. The interval is clamped to the
 * 30s floor and may be a getter (it is re-read before every wait, so a new
 * `minPollIntervalSec` applies without restarting). A 429 with Retry-After
 * pushes the next tick out at least that far. Hidden tabs don't poll.
 */
export function poll<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  onResult: (result: T) => void,
  onError: (err: unknown) => void,
  interval: number | (() => number) = MIN_POLL_MS,
  options: PollOptions = {},
): PollHandle {
  const pauseWhenHidden = options.pauseWhenHidden ?? true;
  let stopped = false;
  let inFlight = false;
  let refreshQueued = false;
  let missedWhileHidden = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | null = null;

  const intervalMs = () =>
    Math.max(MIN_POLL_MS, typeof interval === 'function' ? interval() : interval);

  const isHidden = () =>
    pauseWhenHidden && typeof document !== 'undefined' && document.visibilityState === 'hidden';

  const schedule = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void tick(), ms);
  };

  const tick = async (force = false) => {
    if (stopped) return;
    if (inFlight) {
      refreshQueued = refreshQueued || force;
      return;
    }
    if (!force && isHidden()) {
      missedWhileHidden = true;
      return;
    }
    if (timer) clearTimeout(timer);
    inFlight = true;
    controller = new AbortController();
    let retryAfterMs = 0;
    try {
      const result = await fn(controller.signal);
      if (!stopped) onResult(result);
    } catch (err) {
      if (stopped || isAbortError(err)) return;
      if (err instanceof ApiError && err.retryAfterSec != null) {
        retryAfterMs = err.retryAfterSec * 1000;
      }
      onError(err);
    } finally {
      inFlight = false;
      controller = null;
      if (!stopped) {
        if (refreshQueued) {
          refreshQueued = false;
          schedule(Math.max(0, retryAfterMs));
        } else {
          // Read the interval after the request so a floor change made
          // meanwhile (Settings save) applies to this wait.
          schedule(Math.max(intervalMs(), retryAfterMs));
        }
      }
    }
  };

  const onVisibility = () => {
    if (!isHidden() && missedWhileHidden) {
      missedWhileHidden = false;
      void tick();
    }
  };
  if (pauseWhenHidden && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }

  void tick(true);

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      controller?.abort();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    },
    refresh() {
      void tick(true);
    },
  };
}
