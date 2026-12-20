/**
 * EntraShift — Shared contract between the Cloudflare Worker (control plane) and the
 * Azure VM migration engine (compute).
 *
 * This file is the single source of truth for job/status/workload shapes and the
 * request/response bodies exchanged over the VM ↔ control-plane API. The Worker imports
 * these types directly; the Python engine mirrors them in `engine/entrashift_engine/contracts.py`
 * and the human-readable contract lives in `shared/api-spec.md`.
 *
 * Keep all three in sync. Any change here is a breaking change to the wire protocol.
 */

/* ------------------------------------------------------------------ *
 * Enums
 * ------------------------------------------------------------------ */

/** Which side of the migration a tenant sits on. */
export type TenantRole = 'source' | 'destination';

/** Migration workloads. v1 covers Exchange Online and OneDrive for Business only. */
export type Workload = 'exchange' | 'onedrive';
export const WORKLOADS: Workload[] = ['exchange', 'onedrive'];

/**
 * Job lifecycle status. A "job" is one user + one workload.
 *
 * Distinct terminal-failure states (auth_expired, permission_revoked, quota_exceeded)
 * surface in the UI with remediation hints (SoW Phase 4, Error Reporting).
 */
export type JobStatus =
  | 'queued' // dispatched to Queues, not yet claimed by the engine
  | 'provisioning' // target user / OneDrive site being created
  | 'running' // full pass in progress
  | 'backing_off' // engine self-throttling (Retry-After / governor)
  | 'delta_pending' // full pass done, awaiting a delta pass
  | 'delta_running' // incremental (delta) pass in progress
  | 'completed'
  | 'cancelled'
  | 'paused' // budget governor paused non-essential work
  // ---- distinct failure states (remediation hints in UI) ----
  | 'auth_expired'
  | 'permission_revoked'
  | 'quota_exceeded'
  | 'failed'; // generic unrecoverable failure

export const TERMINAL_STATUSES: JobStatus[] = [
  'completed',
  'cancelled',
  'auth_expired',
  'permission_revoked',
  'quota_exceeded',
  'failed',
];

/** Distinct failure states (subset of TERMINAL_STATUSES). */
export const FAILURE_STATUSES: JobStatus[] = ['auth_expired', 'permission_revoked', 'quota_exceeded', 'failed'];

/**
 * States `POST /api/jobs/:id/retry` accepts: every failure state plus `cancelled`. A retry keeps
 * the checkpoint, so the engine resumes where the job stopped (a job whose last pass was a delta
 * pass is retried as a delta pass).
 */
export const RETRYABLE_STATUSES: JobStatus[] = [...FAILURE_STATUSES, 'cancelled'];

/** Per-item outcome for the skip-and-log record (item-level failures never fail the job). */
export type ItemStatus = 'skipped' | 'failed';

/** Mapping state of a discovered/imported user before jobs are queued. */
export type MappingStatus =
  | 'unmapped' // no target chosen yet
  | 'mapped' // matched to an existing destination user
  | 'auto_create' // will be provisioned on run
  | 'provisioned' // target created
  | 'invalid'; // target unresolvable / validation failed

/* ------------------------------------------------------------------ *
 * Core records (also the D1 row shapes, camelCased at the API layer)
 * ------------------------------------------------------------------ */

export interface MigrationUser {
  id: string;
  sourceEmail: string;
  targetEmail: string | null;
  /** Resolved target UPN on the destination primary domain (never assumes shared domain). */
  targetUpn: string | null;
  migrateExchange: boolean;
  migrateOneDrive: boolean;
  autoCreateTarget: boolean;
  includeArchive: boolean;
  mappingStatus: MappingStatus;
  createdAt: string; // ISO-8601 UTC
}

export interface Job {
  id: string;
  migrationUserId: string;
  sourceEmail: string;
  targetUpn: string;
  workload: Workload;
  status: JobStatus;
  /** Human-facing phase line, e.g. "Migrating Inbox [1.2 GB / 4.5 GB]". */
  phaseText: string | null;
  progressCurrent: number; // items processed
  progressTotal: number | null; // total items (null = unknown/estimating)
  bytesDone: number;
  bytesTotal: number | null;
  /** Opaque Graph delta token for the next incremental pass. */
  deltaToken: string | null;
  /**
   * Opaque, engine-defined resume state (last folder/item cursor), persisted via
   * CheckpointUpdate. Returned by GET /api/vm/jobs/:id so the engine resumes from the last
   * checkpoint after a VM reboot instead of restarting from zero. Null before the first checkpoint.
   */
  checkpoint: Record<string, unknown> | null;
  attempts: number;
  /**
   * Monotonic dispatch counter, bumped every time the control plane (re)dispatches the job
   * (create / re-issue, retry, delta). Matches `JobDispatchMessage.dispatchSeq` of the newest
   * message; a message with a LOWER seq is a stale redelivery and must be acked without work.
   */
  dispatchSeq: number;
  errorClass: string | null;
  errorDetail: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

/** A user (or one of its workloads) that POST /api/jobs did not start, and why. */
export interface JobSkip {
  migrationUserId: string;
  /** Set when only one workload was skipped (e.g. it already has an active job). */
  workload?: Workload;
  reason: string;
}

/** POST /api/jobs → 201. */
export interface CreateJobsResponse {
  /** The jobs created (or re-issued) and dispatched by this call. */
  created: Job[];
  /** Users / workloads that were not started, with the reason. */
  skipped: JobSkip[];
}

/** One CSV import row the Worker refused. */
export interface CsvImportRejection {
  /** 1-based line in the uploaded file where the row starts (line 1 is the header). */
  line: number;
  reason: string;
  /** The row's original text (no line ending), clipped to 500 characters. */
  raw: string;
}

/** POST /api/migration-users/import → 200. Valid rows are added even when others are rejected. */
export interface CsvImportResponse {
  /** Number of rows added to (or updated in) the migration queue. */
  accepted: number;
  rejected: CsvImportRejection[];
}

export interface JobItem {
  id: string;
  jobId: string;
  itemId: string;
  folderPath: string | null;
  status: ItemStatus;
  errorClass: string;
  errorDetail: string;
  createdAt: string;
}

/* ------------------------------------------------------------------ *
 * Queue message (Worker → Queues → VM). ONE small message per user+workload.
 * Keep this tiny — Queue ops are metered per 64 KB and capped at 10k/day.
 * All state/progress flows through D1, never back through Queues.
 * ------------------------------------------------------------------ */

export interface JobDispatchMessage {
  jobId: string;
  migrationUserId: string;
  workload: Workload;
  sourceEmail: string;
  targetUpn: string;
  includeArchive: boolean;
  /** 'full' | 'delta' — the engine requests the delta token from the control plane. */
  pass: 'full' | 'delta';
  /** Monotonic dispatch counter for idempotency / stale-message detection. */
  dispatchSeq: number;
}

/* ------------------------------------------------------------------ *
 * VM ↔ Control-plane API bodies
 * (all VM endpoints authenticated via Cloudflare Access service-token JWT)
 * ------------------------------------------------------------------ */

/** POST /api/vm/token — engine asks the Worker for a short-lived Graph access token. */
export interface VmTokenRequest {
  tenantRole: TenantRole;
  /** Graph scope, always the app-only default `https://graph.microsoft.com/.default`. */
  scope?: string;
}
export interface VmTokenResponse {
  accessToken: string; // short-lived; never persisted by the engine
  expiresAt: string; // ISO-8601 UTC
  tenantId: string;
}

/**
 * POST /api/vm/jobs/:id/progress — batched progress update.
 * The engine MUST NOT call this more than once per job per 30 s (D1 write budget).
 */
export interface ProgressUpdate {
  status: JobStatus;
  phaseText?: string;
  progressCurrent?: number;
  progressTotal?: number | null;
  bytesDone?: number;
  bytesTotal?: number | null;
  /** Persist the delta token when a pass completes so incremental passes can resume. */
  deltaToken?: string | null;
}

/** POST /api/vm/jobs/:id/checkpoint — durable resume point (survives VM reboot). */
export interface CheckpointUpdate {
  /** Opaque, engine-defined resume state (last folder/item cursor). Stored as JSON in D1. */
  checkpoint: Record<string, unknown>;
  progressCurrent: number;
  bytesDone: number;
}

/** POST /api/vm/jobs/:id/status — explicit status transition with optional error detail. */
export interface StatusUpdate {
  status: JobStatus;
  errorClass?: string;
  errorDetail?: string;
}

/** POST /api/vm/jobs/:id/items — batched item-level skip/fail log. */
export interface ItemLogBatch {
  items: Array<{
    itemId: string;
    folderPath?: string;
    status: ItemStatus;
    errorClass: string;
    errorDetail: string;
  }>;
}

/** GET /api/vm/config — engine runtime configuration (from D1 `config`). */
export interface EngineConfig {
  /** Minimum seconds between status polls / progress writes (server-enforced floor). */
  minPollIntervalSec: number;
  /** Concurrency caps — conservative defaults, tunable in Settings. */
  perMailboxConcurrency: number;
  perTenantConcurrency: number;
  /** Exchange export batch cap (Graph hard limit is 20). */
  exchangeExportBatchSize: number;
  /** OneDrive large-file upload session threshold in bytes (Graph: >4 MB). */
  onedriveUploadSessionThresholdBytes: number;
  /** Item retry budget before skip-and-log. */
  itemMaxRetries: number;
  /** True when the budget governor has paused non-essential work — engine should idle. */
  paused: boolean;
}

/** Lowest audit retention the Worker accepts: lowering it deletes evidence at the next prune. */
export const MIN_AUDIT_RETENTION_DAYS = 30;

/**
 * Bounds `PATCH /api/config` enforces for each tunable (inclusive). The Worker validates against
 * this table and the Settings screen validates against it before sending, so the two can't drift.
 * `GET /api/config` returns EngineConfig plus `auditRetentionDays`.
 */
export const CONFIG_BOUNDS = {
  minPollIntervalSec: { min: 30, max: 3600, integer: true }, // never below the 30s floor
  perMailboxConcurrency: { min: 1, max: 10, integer: true },
  perTenantConcurrency: { min: 1, max: 20, integer: true },
  exchangeExportBatchSize: { min: 1, max: 20, integer: true }, // Graph hard limit
  onedriveUploadSessionThresholdBytes: { min: 1_048_576, max: 268_435_456, integer: true },
  itemMaxRetries: { min: 0, max: 20, integer: true },
  auditRetentionDays: { min: MIN_AUDIT_RETENTION_DAYS, max: 365, integer: true },
  budgetSoftFraction: { min: 0.5, max: 0.99, integer: false },
} as const satisfies Record<string, { min: number; max: number; integer: boolean }>;

export type ConfigKey = keyof typeof CONFIG_BOUNDS;

/* ------------------------------------------------------------------ *
 * UI-facing summaries
 * ------------------------------------------------------------------ */

/** POST /api/tenants/:id/test — app-only token probe + per-scope admin-consent check. */
export interface TenantConnectionTest {
  tokenAcquired: boolean;
  tenantId: string;
  scopes: Array<{ scope: string; granted: boolean }>;
  missingConsents: string[];
  /**
   * Why the token could not be acquired (absent when `tokenAcquired`):
   *  - `token_invalid_client`: Entra rejected the stored credentials (wrong/expired client secret,
   *    unknown app or tenant). Retrying will not help — rotate the secret.
   *  - `token_error`: transient (Entra unreachable, 5xx, throttled). Try again later.
   */
  errorCode?: 'token_invalid_client' | 'token_error';
  /** Human-readable reason (Entra's AADSTS line, never the secret). */
  message?: string;
}

export interface FreeTierBudget {
  day: string; // YYYY-MM-DD (UTC)
  workers: { used: number; limit: number };
  d1Writes: { used: number; limit: number };
  queueOps: { used: number; limit: number };
  /** True once any counter crosses the soft threshold and the governor engaged. */
  degraded: boolean;
}

/** GET /api/metrics/throughput?window= — `24h` (hourly buckets) or `7d` (6-hour buckets). */
export type ThroughputWindow = '24h' | '7d';

export interface ThroughputPoint {
  /** Bucket start, ISO-8601 UTC (`YYYY-MM-DDTHH:00:00Z`). */
  start: string;
  /** Items migrated in the bucket (all workloads). */
  items: number;
  /** Bytes migrated in the bucket (all workloads). */
  bytes: number;
}

/**
 * Migration throughput over a window, from the hourly rollup the Worker keeps as engine progress
 * arrives. Zero-filled and oldest first; the last bucket is the current, still-filling one.
 */
export interface ThroughputSeries {
  window: ThroughputWindow;
  /** 3600 for `24h` (24 points), 21600 for `7d` (28 points, aligned to 00/06/12/18 UTC). */
  bucketSeconds: number;
  /** Start of the first bucket (inclusive), ISO-8601 UTC. */
  from: string;
  /** End of the last bucket (exclusive), ISO-8601 UTC. */
  to: string;
  points: ThroughputPoint[];
  totals: { items: number; bytes: number };
  byWorkload: Record<Workload, { items: number; bytes: number }>;
}

export interface PerUserReport {
  migrationUserId: string;
  sourceEmail: string;
  targetUpn: string;
  workloads: Array<{
    workload: Workload;
    status: JobStatus;
    itemsSucceeded: number;
    itemsSkipped: number;
    itemsFailed: number;
    bytes: number;
    durationSec: number | null;
    deltaPasses: number;
  }>;
}

/* ------------------------------------------------------------------ *
 * Error envelope
 * ------------------------------------------------------------------ */

/**
 * `error.code` values in the standard error envelope (api-spec.md). HTTP status per code:
 * unauthorized 401 · forbidden 403 · csrf 403 · rate_limited 429 · budget_exhausted 429 ·
 * not_found 404 · validation 400 · conflict 409 · graph_error 502 · token_error 502 ·
 * token_invalid_client 424 · internal 500.
 */
export type ApiErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'csrf'
  | 'rate_limited'
  | 'budget_exhausted'
  | 'not_found'
  | 'validation'
  | 'conflict'
  | 'graph_error'
  /** Transient Graph-token failure (Entra unreachable / 5xx / throttled): retry later. */
  | 'token_error'
  /** Entra rejected the tenant app credentials (bad/expired secret, unknown app/tenant): rotate the secret. */
  | 'token_invalid_client'
  | 'internal';

export interface ErrorEnvelope {
  error: { code: ApiErrorCode; message: string; detail?: string };
}

/* ------------------------------------------------------------------ *
 * Audit
 * ------------------------------------------------------------------ */

export type AuditAction =
  | 'sign_in'
  | 'sign_out'
  | 'tenant_connect'
  | 'tenant_disconnect'
  | 'tenant_test'
  | 'secret_rotate'
  | 'user_select'
  | 'csv_import'
  | 'mapping_change'
  | 'provision'
  | 'password_csv_download'
  | 'job_start'
  | 'job_cancel'
  | 'job_retry'
  | 'config_change'
  | 'audit_export';

export interface AuditEntry {
  id: string;
  actorUpn: string;
  action: AuditAction;
  target: string | null;
  detail: string | null;
  createdAt: string; // ISO-8601 UTC
}
