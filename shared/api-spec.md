# EntraShift — Worker ↔ Engine / UI API contract

This is the authoritative HTTP contract. Type shapes referenced below (`VmTokenRequest`,
`ProgressUpdate`, …) are defined in [`contracts.ts`](./contracts.ts) and mirrored in
[`engine/entrashift_engine/contracts.py`](../engine/entrashift_engine/contracts.py).

All timestamps are ISO-8601 **UTC**. All request/response bodies are JSON unless noted.

## Auth model — two planes

| Caller | Mechanism | Applies to |
| :--- | :--- | :--- |
| **Engineer browser** | Entra ID SSO (OIDC Auth-Code + PKCE) → server-side session cookie (`HttpOnly; Secure; SameSite=Strict`). CSRF token required on state-changing routes. | `/auth/*`, `/api/*` (except `/api/vm/*`) |
| **Azure VM engine** | Cloudflare Access **service token** → Worker validates `Cf-Access-Jwt-Assertion` on every request. | `/api/vm/*` only |
| **VM → Queues** | Cloudflare API token scoped `queues:read`/consume — **direct to the Queues HTTP pull endpoint, not the Worker.** | Cloudflare Queues pull API |

No unauthenticated route exists except the sign-in redirect, the OIDC callback and the public
branding route `GET /api/app-info` (no secrets).

### Common rules
- **CSRF:** every state-changing request (`POST`/`PATCH`/`PUT`/`DELETE`) must carry the session's
  CSRF token in `X-CSRF-Token` (from `GET /api/me`) and come from the same origin
  (`Origin`/`Sec-Fetch-Site`); otherwise 403 `csrf`. `GET` routes never change state, except that
  `GET /api/audit/export` writes one audit row.
- **Rate limits:** 120 requests per session per minute on `/api/*`; 30 per IP per minute on
  `/auth/login` and `/auth/callback`. Over the limit → 429 `rate_limited` with `Retry-After`.
- **Free-tier budget:** once a daily hard cap is reached, every non-`GET` request on both planes
  (UI and `/api/vm/*`) is refused with 429 `budget_exhausted` until 00:00 UTC. Reads still work.
- **Request size caps** (over the cap → 400 `validation`):

  | Limit | Value |
  | :--- | :--- |
  | JSON body (default) | ≤ 256 KB |
  | `POST /api/migration-users` body | ≤ 1 MB, ≤ 1000 users (`MAX_USERS_PER_REQUEST`) |
  | CSV import body | ≤ 1 MB, ≤ 1000 accepted rows |
  | `POST /api/jobs` | 1–500 ids (`MAX_USERS_PER_JOB_REQUEST`) |
  | `POST /api/provision` | 1–100 ids (`MAX_USERS_PER_PROVISION`) |
  | `POST /api/vm/jobs/:id/items` | ≤ 500 items (`MAX_ITEMS_PER_BATCH`), body ≤ 2 MB |
  | `checkpoint` (serialised) / `deltaToken` | ≤ 512 KB each |

---

## Browser / UI routes

### Auth
| Method | Path | Purpose |
| :--- | :--- | :--- |
| GET | `/auth/login?redirect_to=` | Redirect to Entra authorize endpoint (PKCE challenge, state and nonce sealed in a short-lived `HttpOnly` flow cookie). Optional `redirect_to` is where the browser lands after sign-in: a same-origin path only (must start with a single `/`, ≤ 512 chars, no control characters or backslashes); anything else falls back to `/`. |
| GET | `/auth/callback` | Exchange code, validate group claim, mint session (any existing session is destroyed first), redirect to the sealed `redirect_to`. Rejects users outside the MSP security group (403 `forbidden`). |
| POST | `/auth/logout` | Destroy session (CSRF token required when a session exists) → `{ ok: true }`. |
| GET | `/api/me` | `{ upn, displayName, groupOk, csrfToken }` for the current session. `csrfToken` is echoed as `X-CSRF-Token` on writes. |
| GET | `/api/app-info` | **Public** (no session). `{ projectName, product }` — the deployment's customer/project name and the product name, so the UI shows which instance it is before sign-in. |

### Tenants (Phase 1)
| Method | Path | Body / Notes |
| :--- | :--- | :--- |
| GET | `/api/tenants` | List tenants: `[{ id, role, tenantId, clientId, displayName, secretExpiry, status, lastTestedAt, createdAt }]` (metadata only — **never** secret plaintext). `status` is `disconnected` \| `connected` \| `error`. |
| POST | `/api/tenants` | `{ role, tenantId, clientId, clientSecret, secretExpiry?, displayName? }` → **201** tenant metadata. `tenantId` is the tenant GUID or a verified domain, `clientId` the app (client) GUID, `clientSecret` ≤ 1024 chars, `secretExpiry` an ISO date (metadata so the UI can warn before it lapses), `displayName` ≤ 256 chars. One tenant per role: connecting a role again replaces it. Secret is AES-256-GCM encrypted in the Worker; only ciphertext + IV stored in D1. |
| POST | `/api/tenants/:id/test` | Acquires a fresh app-only token and probes required scopes → `TenantConnectionTest` (per-scope pass/fail + missing consents). When no token could be acquired, `errorCode` says why: `token_invalid_client` = Entra rejected the stored credentials (rotate the secret), `token_error` = transient. Always 200 for a completed probe. |
| POST | `/api/tenants/:id/secret` | Rotate secret (re-entry required; no reveal). `{ clientSecret, secretExpiry? }` (omit `secretExpiry` to keep the stored one) → updated tenant metadata. |
| DELETE | `/api/tenants/:id` | Disconnect (typed-confirmation gated in UI) → `{ ok: true }`. |

### Discovery & selection (Phase 2)
| Method | Path | Notes |
| :--- | :--- | :--- |
| GET | `/api/discovery/users?search=&cursor=` | Live source-tenant directory via Graph `User.Read.All` (Worker-side, paginated) → `{ items: [{ id, displayName, givenName, surname, userPrincipalName, mail, accountEnabled }], cursor }`. `search` ≤ 128 chars. 400 `validation` when no source tenant is connected. |
| POST | `/api/migration-users` | Add selected users. Body: `MigrationUser[]` (partial; `{ users: [...] }` also accepted), 1–1000 users, `sourceEmail` required and unique in the request. Upserts by `sourceEmail` → **201** the full queue (`MigrationUser[]`). |
| POST | `/api/migration-users/import` | CSV upload: the raw CSV text is the body (`Content-Type: text/csv`, ≤ 1 MB, ≤ 1000 accepted rows). Header (case-insensitive, in this order): `SourceEmail,TargetEmail,MigrateExchange,MigrateOneDrive,AutoCreateTarget`. Returns `CsvImportResponse` `{ accepted, rejected: [{ line, reason, raw }] }`: `line` is the file line the row starts on, `raw` the row's original text (clipped to 500 chars). Valid rows are added even when others are rejected. |
| GET | `/api/migration-users` | List the migration queue (`MigrationUser[]`). |
| DELETE | `/api/migration-users/:id` | Remove from queue → `{ ok: true }`. 409 `conflict` while the user has an active job. |

### Mapping & provisioning (Phase 3)
| Method | Path | Notes |
| :--- | :--- | :--- |
| PATCH | `/api/migration-users/:id/mapping` | `{ targetEmail?, targetUpn?, mappingStatus? }` → the updated `MigrationUser`. Resolves/validates target on destination primary domain. `mappingStatus` may be `unmapped`, `mapped`, `auto_create` or `invalid` (`provisioned` is server-owned). 409 `conflict` when the user is already provisioned or has an active job. |
| POST | `/api/provision` | `{ migrationUserIds }` (1–100 ids). Worker provisions target users (`User.ReadWrite.All`) via Graph `$batch`, sets random temp password + force-change, triggers OneDrive pre-provisioning → `{ provisioned: [{ migrationUserId, targetUpn }], failed: [{ migrationUserId, reason }], credentialsPending }`. |
| GET | `/api/passwords` | `{ pending }` — number of temp credentials awaiting the one-time download. Drives the UI's "credentials pending" reminder. |
| POST | `/api/passwords/download` | Body `{ "acknowledge": true }` (`?acknowledge=true` also accepted), CSRF token required. **One-time** `text/csv` of temp credentials (`TargetUpn,TemporaryPassword,ForceChangeAtNextSignIn`). The credentials are claimed and their ciphertext purged in one atomic D1 batch before the file is built, so concurrent requests cannot both receive them; audit-logged (`password_csv_download`). 400 without the acknowledgement; 404 `not_found` when nothing is pending. `Cache-Control: no-store`. |

### Jobs / migration control (Phase 4)
| Method | Path | Notes |
| :--- | :--- | :--- |
| POST | `/api/jobs` | `{ migrationUserIds }` (1–500 ids). Creates one job per user + selected workload (or re-issues a terminal job for a clean full pass) and enqueues one `JobDispatchMessage` each → **201 `CreateJobsResponse`** `{ created: Job[], skipped: [{ migrationUserId, workload?, reason }] }`. A user is skipped when not found, not `mapped`/`provisioned`, without a target UPN or a workload; a single workload is skipped (with `workload` set) when it already has an active job. 400 `validation` when nothing could be created (`detail` lists the reasons). |
| GET | `/api/jobs` | List jobs (Migration Monitor) → `Job[]`. |
| GET | `/api/jobs/:id` | Job detail → `Job`. |
| POST | `/api/jobs/:id/cancel` | Cancel (modal-confirmed) → `{ ok }`. 409 `conflict` when the job is already terminal. |
| POST | `/api/jobs/:id/retry` | Re-dispatch a job in a failure state (`auth_expired`, `permission_revoked`, `quota_exceeded`, `failed`) **or `cancelled`** (`RETRYABLE_STATUSES`). Keeps the checkpoint and delta token, so the engine resumes; bumps `attempts` and `dispatchSeq`. A job whose last pass was a delta pass goes back to `delta_pending` and is dispatched with `pass: 'delta'`; otherwise `queued` + `pass: 'full'`. → `{ ok }`; 409 `conflict` from any other status. |
| POST | `/api/jobs/:id/delta` | Queue a delta pass (`pass: 'delta'`) for a `completed` job → `{ ok }`; status becomes `delta_pending`. 409 `conflict` from any other status. |

### Job state rules
Every transition is a conditional D1 `UPDATE`, so concurrent requests (a double-clicked retry, a
cancel racing a progress write) cannot both succeed. An illegal transition → **409 `conflict`**.

| Who | Action | From | To |
| :--- | :--- | :--- | :--- |
| UI | create (`POST /api/jobs`) | no job, or a terminal job (re-issued for a clean full pass) | `queued` |
| UI | cancel | any non-terminal status | `cancelled` |
| UI | retry | `RETRYABLE_STATUSES` (failure states + `cancelled`) | `queued`, or `delta_pending` if the last pass was a delta pass |
| UI | delta | `completed` | `delta_pending` |
| VM | status / progress | any non-terminal status | any status **except `queued`** (control-plane owned → 400 `validation`) |

The engine can never move a job **out of** a terminal state (`TERMINAL_STATUSES`): its status and
progress writes to a terminal job get 409 `conflict` — so an engineer's cancel always wins over an
in-flight engine write. Re-sending the job's current terminal status is an idempotent no-op (200).
Checkpoint writes are accepted in any state (the engine flushes a last checkpoint before it reports
`cancelled`).

### Reports / audit / budget / settings (Phase 4/5)
| Method | Path | Notes |
| :--- | :--- | :--- |
| GET | `/api/reports/:migrationUserId` | `PerUserReport`. 404 `not_found` for an unknown user. |
| GET | `/api/reports/:migrationUserId/export` | CSV of the same report. |
| GET | `/api/audit?actor=&action=&from=&to=&cursor=` | Filterable audit log, newest first, 100 per page → `{ items: AuditEntry[], cursor }`. |
| GET | `/api/audit/export?actor=&action=&from=&to=` | CSV of all matching entries (used before retention pruning), at most 100 000 rows; `X-EntraShift-Truncated: true` when the cap cut it short. Audit-logged (`audit_export`). |
| GET | `/api/budget` | `FreeTierBudget` for the dashboard indicator. |
| GET | `/api/metrics/throughput?window=24h\|7d` | `ThroughputSeries` for the Dashboard sparkline (default `24h`). `24h` = 24 hourly buckets; `7d` = 28 six-hour buckets aligned to 00/06/12/18 UTC. Zero-filled, oldest first, last bucket = the current one; plus totals and per-workload totals. Built from the hourly rollup the Worker updates in the same D1 batch as each accepted engine progress/checkpoint write (positive deltas of `progressCurrent` / `bytesDone` only). Buckets are kept 8 days. 400 for any other `window`. |
| GET | `/api/config` | `EngineConfig` plus `auditRetentionDays` (default 90). |
| PATCH | `/api/config` | Partial `{ minPollIntervalSec?, perMailboxConcurrency?, perTenantConcurrency?, exchangeExportBatchSize?, onedriveUploadSessionThresholdBytes?, itemMaxRetries?, auditRetentionDays?, budgetSoftFraction? }` → the same shape as `GET`. Every recognised key is validated against `CONFIG_BOUNDS` (contracts.ts) before anything is written (one atomic batch): `minPollIntervalSec` 30–3600, `perMailboxConcurrency` 1–10, `perTenantConcurrency` 1–20, `exchangeExportBatchSize` 1–20, `onedriveUploadSessionThresholdBytes` 1 MiB–256 MiB, `itemMaxRetries` 0–20, `auditRetentionDays` 30–365 (`MIN_AUDIT_RETENTION_DAYS`), all integers; `budgetSoftFraction` 0.5–0.99. Unknown keys, including the governor-owned `paused`, are ignored; 400 `validation` if no recognised key is present. Audit-logged (`config_change`). |

**Rate limiting (Worker-enforced):** per-session request cap on UI endpoints; the budget governor
(counters in D1) degrades gracefully — pauses non-essential writes and flips `EngineConfig.paused`
before any Cloudflare cap is hit.

---

## VM / engine routes — `/api/vm/*` (Access service token required)

| Method | Path | Request → Response | Notes |
| :--- | :--- | :--- | :--- |
| GET | `/api/vm/config` | → `EngineConfig` | Polled at start-up and periodically (respecting `minPollIntervalSec`). |
| POST | `/api/vm/token` | `VmTokenRequest` → `VmTokenResponse` | Worker runs the client-credentials flow using the decrypted client secret and returns a **short-lived** Graph token. The client secret never leaves the Worker. `scope` may only be `https://graph.microsoft.com/.default` (400 otherwise). Errors: 404 `not_found` when no tenant is connected for `tenantRole`; 424 `token_invalid_client` when Entra rejects the credentials (no retry: the engine fails the job `auth_expired`); 502 `token_error` when transient (retry). |
| GET | `/api/vm/jobs/:id` | → `Job` | Fetch current job state (for resume after reboot), incl. `checkpoint` and `dispatchSeq`. |
| POST | `/api/vm/jobs/:id/status` | `StatusUpdate` → `{ ok }` | Explicit transition (e.g. `provisioning`→`running`, or a distinct failure state). `queued` is refused (400); a terminal job → 409 (see "Job state rules"). |
| POST | `/api/vm/jobs/:id/progress` | `ProgressUpdate` → `{ ok }` | **≤ 1 write / job / `minPollIntervalSec` (30 s).** Over-frequent calls → 429 `rate_limited` + `Retry-After`. Exception: a write that changes the status or carries a new `deltaToken` (a pass boundary) is accepted once ≥ 5 s have passed since the last write. Same status rules as `/status`. |
| POST | `/api/vm/jobs/:id/checkpoint` | `CheckpointUpdate` → `{ ok }` | Durable resume point (`checkpoint` ≤ 512 KB serialised). Accepted in any state. |
| POST | `/api/vm/jobs/:id/items` | `ItemLogBatch` → `{ inserted }` | Batched item-level skip/fail records, ≤ 500 per call. Free-text fields are clipped, not rejected. |

All non-`GET` VM routes are refused with 429 `budget_exhausted` once a daily free-tier hard cap is
reached; the engine pauses the job, as it does for `EngineConfig.paused`.

### Dispatch sequence (stale messages)
Every (re)dispatch — create / re-issue, retry, delta — bumps `Job.dispatchSeq` and sends a
`JobDispatchMessage` carrying the same value. Queues delivers at least once, so the engine compares
them when it claims a message:
- `message.dispatchSeq < job.dispatchSeq` → a stale redelivery: **ack it without doing any work**.
  So is a message for a job that is already terminal, or a `full` message for a job that is
  `delta_pending`.
- While running, the engine re-reads the job before each progress write; if `job.dispatchSeq` has
  moved past its message (e.g. the job was cancelled and retried before the engine saw the cancel),
  the newer message owns the job: the old run stops without writing a status and acks its message.

### Engine polling / write discipline (free-tier critical)
- **Never** poll faster than `minPollIntervalSec` (default 30 s). The Worker enforces a server-side
  floor and returns `429 Retry-After` if violated.
- Batch progress: at most one `progress` write per job per 30 s — report cumulative counts, not
  per-item.
- Item logs are batched (flush on size or interval), never one HTTP call per item.
- Job dispatch is the **only** thing that flows through Queues. Everything else is D1 via these
  endpoints.

### Graph usage constraints the engine must honour
- **EWS is forbidden.** Exchange uses Graph `exportItems` / `createImportSession` (v1.0), max
  **20 items per export call**; delta via `mailboxFolder: delta` + `mailboxItem: delta`.
- OneDrive uses the delta API for incremental passes; upload sessions for files > 4 MB; path/char
  remediation logged per item.
- Honour `Retry-After` on **every** 429/503 without exception; exponential backoff + jitter;
  per-mailbox and per-tenant concurrency caps; a governor that self-reduces concurrency before
  sustained throttling.

---

## Standard error envelope

```json
{ "error": { "code": "string_code", "message": "human readable", "detail": "optional" } }
```

`code` is one of `ApiErrorCode` (contracts.ts):

| `code` | HTTP | Meaning |
| :--- | :--- | :--- |
| `unauthorized` | 401 | No / expired session (UI) or Access assertion (VM). |
| `forbidden` | 403 | Signed in but not in the allowed group, or a non-service Access token on `/api/vm/*`. |
| `csrf` | 403 | Missing/invalid `X-CSRF-Token`, or a cross-site request on a state-changing route. |
| `rate_limited` | 429 | Per-session / per-IP limiter or the progress floor. Carries `Retry-After`. |
| `budget_exhausted` | 429 | A daily free-tier cap is reached; state-changing requests (UI and VM plane) are refused until 00:00 UTC. |
| `not_found` | 404 | Unknown route or record. |
| `validation` | 400 | Bad body / query (including request-size caps). |
| `conflict` | 409 | Illegal state transition (see "Job state rules"). |
| `graph_error` | 502 | A Worker-side Graph call failed. |
| `token_error` | 502 | **Transient** Graph-token failure: Entra unreachable, 5xx or throttled. Retry later. |
| `token_invalid_client` | 424 | Entra **rejected the tenant app credentials** (`invalid_client` / `unauthorized_client`, AADSTS7000215 bad secret, AADSTS7000222 expired secret, AADSTS700016 unknown app, AADSTS90002 unknown tenant). Retrying cannot help: rotate the client secret. The engine fails the job as `auth_expired` without retrying. |
| `internal` | 500 | Unexpected Worker error (details are only logged server-side). |
