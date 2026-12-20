# EntraShift — Control Plane (Cloudflare Worker)

TypeScript · [Hono](https://hono.dev) · Cloudflare Workers (D1 + Queues producer + static ASSETS + one cron trigger).

The control plane is the light, edge half of EntraShift: Web UI/API, Entra ID SSO, tenant-secret
envelope encryption, D1 job state, one-message-per-job Queue dispatch, VM authentication, and the
free-tier budget governor. **No mailbox/file bytes ever flow through the Worker** — heavy lifting is
the Azure VM engine's job (see [`../engine`](../engine)).

---

## Architecture (this component)

```
src/
  index.ts            Hono app; security headers; mounts /auth + /api; JSON 404 for unknown API
                      paths; SPA fallthrough to ASSETS; global error envelope; exports fetch + scheduled
  scheduled.ts        daily maintenance (cron): audit retention, expired sessions, old budget rows
  env.ts              Env bindings/secrets/vars + per-request Variables
  lib/
    crypto.ts         AES-256-GCM envelope (v2: AAD-bound) + HKDF sub-keys + temp-password generator
    tenantSecrets.ts  decrypt tenant secrets (lazy legacy upgrade) + per-isolate app-token cache
    jwt.ts            RS256 JWKS verification (OIDC id_token + Cloudflare Access), cached keys
    validate.ts       size-capped body readers + field validators
    jobState.ts       job status sets (terminal / failure / started) shared by SQL and code
    csv.ts            CSV parse/serialise (formula-injection safe) + bulk-import validator
    errors.ts         ApiError + standard error envelope (+ Retry-After)
    audit.ts          audit_log append
    budget.ts         free-tier governor (batched counters, degrade, paused, hard cap, poll floor)
    ids.ts / time.ts  uuid/opaque tokens/hashing · ISO-8601 UTC helpers
  db/                 typed D1 query modules (camelCased records matching contracts.ts)
  auth/
    oidc.ts           PKCE (S256), sealed login-state cookie, code exchange, id_token validation,
                      group check (incl. overage via Graph checkMemberGroups)
    session.ts        server-side sessions (__Host- cookie, HttpOnly/Secure/SameSite=Strict, ≤8h) + CSRF token
    access.ts         Cf-Access-Jwt-Assertion validation for /api/vm/* (service tokens only)
  middleware/         session + CSRF/origin · Access token · rate limits · budget guard · security headers
  graph/client.ts     Worker-side Graph: client-credentials tokens, discovery, connection test,
                      $batch helper (used by provisioning), UPN resolution
  routes/             one module per api-spec section, wired in routes/index.ts
migrations/           0001_init.sql (never edited) · 0002_indexes.sql (query-efficiency indexes) ·
                      0003_throughput.sql (hourly throughput rollup for the Dashboard)
test/                 Vitest inside workerd with a real local D1 (see "Tests")
```

The HTTP contract implemented here is [`../shared/api-spec.md`](../shared/api-spec.md); the record
shapes are [`../shared/contracts.ts`](../shared/contracts.ts). Both are the source of truth — this
Worker matches them exactly so the VM engine and Web UI interoperate.

## Configure

1. **D1** - create the database and set its id in `wrangler.jsonc`, then apply **all** migrations
   (`0002_indexes.sql` and `0003_throughput.sql` are additive; existing databases just need the
   apply re-run):
   ```sh
   wrangler d1 create entrashift          # copy database_id into wrangler.jsonc
   npm run db:migrate                      # local
   npm run db:migrate:remote               # remote
   ```
2. **Queue**:
   ```sh
   wrangler queues create entrashift-jobs
   ```
3. **Vars** - fill the placeholders in `wrangler.jsonc`:
   - `ENTRA_TENANT_ID` — the MSP tenant's **GUID** (not a domain). It is used for the token
     endpoint, the expected `iss`, and the `tid` check.
   - `OIDC_CLIENT_ID`, `OIDC_REDIRECT_URI`, `ALLOWED_GROUP_ID`.
   - `CF_ACCESS_TEAM_DOMAIN` (`https://<team>.cloudflareaccess.com`) and `CF_ACCESS_AUD`. The VM
     API **fails closed** while either is missing or still a `REPLACE…` placeholder.
   - `CF_ACCESS_SERVICE_TOKEN_IDS` (optional) — comma-separated service-token Client IDs allowed on
     `/api/vm/*`. Empty means "any service token the Access application admits".
4. **Secrets** (never committed):
   ```sh
   # 32-byte AES-256 master key, base64:
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" | wrangler secret put MASTER_ENCRYPTION_KEY
   wrangler secret put OIDC_CLIENT_SECRET
   ```
   For local dev, copy `.dev.vars.example` → `.dev.vars`.
5. **Entra app registration (UI SSO)** — OIDC auth-code + PKCE, redirect URI = `OIDC_REDIRECT_URI`,
   delegated `openid profile email`, and `groupMembershipClaims` set so the `groups` claim carries
   `ALLOWED_GROUP_ID` (prefer a group-filtered claim). If a user is in too many groups Entra sends
   an *overage* marker instead of the list; the Worker then asks Graph
   (`POST /users/{oid}/checkMemberGroups`) with an app token for the same registration, which
   needs the **application** permissions `GroupMember.Read.All` + `User.ReadBasic.All` (admin-consented). Without it,
   overage users are refused (fail closed).
6. **Source/destination app registrations** — as in the deployment guide. Additionally, the
   destination app needs `Domain.Read.All` for `auto_create` mapping (the Worker derives
   `<local-part>@<default verified domain>` from `GET /domains`).
7. **Cloudflare Access** — protect `/api/vm/*` with a service-token application; set `CF_ACCESS_AUD`
   to that app's audience tag and `CF_ACCESS_TEAM_DOMAIN` to your team domain. Tokens carrying an
   `email` claim (interactive users) are refused on the VM API.
8. **Cron** — `wrangler.jsonc` declares one trigger (`17 3 * * *`, daily 03:17 UTC) that runs
   `scheduled.ts`. It uses 1 of the 5 free-tier cron triggers.
9. **Static asset headers** — static files (and `index.html` for client-side routes) are served by
   Workers Static Assets *without* running the Worker, so they take their headers from
   `web/public/_headers`, which Vite copies into `web/dist` (wrangler reads it as header rules; it
   is not served as a file). See "Security headers".

## Local development

Run everything from `worker/` (that is where `wrangler.jsonc` lives; `wrangler dev` from the repo
root fails with "Missing entry-point").

```powershell
cd worker
npm ci
Copy-Item .dev.vars.example .dev.vars        # then edit it:
#   MASTER_ENCRYPTION_KEY = node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
#   DEV_AUTH_BYPASS="true"  (uncomment) to sign in as dev@localhost without Entra SSO
npx wrangler d1 migrations apply entrashift --local
npm --prefix ../web ci; npm --prefix ../web run build   # the Worker serves ../web/dist
npx wrangler dev                              # http://localhost:8787
```

For UI work with hot reload, keep `wrangler dev` running and also run `npm run dev` in `web/`
(http://localhost:5173). Vite proxies `/api` and `/auth` to the Worker and rewrites `Origin` so
the Worker's CSRF origin check passes.

Without real tenant app registrations, anything that calls Microsoft Graph (tenant test,
discovery, provisioning) fails; the rest of the UI works against the local D1. The daily cron
doesn't fire under `wrangler dev` (and `/__scheduled` is caught by the SPA fallback); its
behaviour is covered by `test/governance.test.ts`.

## Develop / test / deploy

```sh
npm ci
npm run typecheck
npm test             # Vitest inside workerd (see below)
npm run dev          # wrangler dev (local D1/Queue)
npm run deploy       # pipeline only
```

### Tests

Tests run inside the Workers runtime through `@cloudflare/vitest-plugin` (the successor of
`@cloudflare/vitest-pool-workers`). `vitest.config.ts` gives every test file a **real local D1**
with `migrations/*.sql` applied, a Queue producer binding, and test-only vars (including a fixed
test master key). `test/setup.ts` resets D1 and every per-isolate cache (config, JWKS, app tokens,
rate limits, pending usage) before each test.

Microsoft endpoints are never contacted: `test/helpers.ts#mockFetch` intercepts `fetch` and fails
loudly on any unmatched URL. Helpers mint RS256 keys/JWKS for Entra id_tokens and Cloudflare Access
assertions, create sessions, and drive the UI API with the cookie + CSRF + same-origin headers.

| File | Covers |
| --- | --- |
| `auth.test.ts` | login/PKCE, sealed flow cookie, callback (state, nonce, iss, aud, tid, exp/nbf, kid, alg, group + overage), open redirect, sessions, CSRF/origin, logout, rate limits, error envelope, security headers |
| `vm.test.ts` | Access JWT (aud/iss/exp/iat/kid, interactive users, allow-list, fail-closed config, JWKS cache), token minting + cache + AAD, job status machine, progress floor (atomic, burst rule), checkpoints, items |
| `jobs.test.ts` | bulk create + batched dispatch, skip rules, dispatch failure, cancel/retry/delta races, list/detail |
| `provisioning.test.ts` | provisioning → one-time password CSV (incl. concurrent download), mapping verification + auto-UPN, users/CSV import, tenants |
| `governance.test.ts` | budget batching/degrade/hard cap, config PATCH, cron maintenance, audit pagination + export, reports, discovery |
| `crypto.test.ts`, `csv.test.ts` | envelope format/AAD/legacy, CSV parsing + formula escaping |

## Security model (Worker side)

- **Sessions** — cookie `__Host-es_session` (HttpOnly, Secure, SameSite=Strict, Path=/), opaque id
  stored hashed in D1, ≤8 h absolute TTL, rotated on every login, revalidated against the allowed
  group at login.
- **Login state** — PKCE verifier, `state`, `nonce` and the return path live in a short-lived
  (10 min) AES-GCM-sealed cookie `__Host-es_auth` (key derived from the master key with HKDF), so an
  unauthenticated `/auth/login` performs **no D1 write**. `redirect` is restricted to same-origin
  paths.
- **CSRF** — every non-GET UI request needs the session's CSRF token (`X-CSRF-Token`, compared in
  constant time) **and** must be same-origin (`Sec-Fetch-Site` same-origin/none; `Origin`, if
  present, must equal the Worker's origin; `Origin: null` is refused). The password CSV download
  purges plaintext, so it is a `POST` and gets exactly these checks.
- **Tenant secrets** — AES-256-GCM, format `v2:<base64>`, with AAD binding each ciphertext to its
  role, tenant id and client id (a row swapped between tenants will not decrypt). Pre-v2
  ciphertexts still decrypt and are re-encrypted on first use. Temporary passwords are bound to
  their credential row in the same way and are purged in the same D1 batch that claims them, so
  the CSV is truly one-time even under concurrent downloads.
- **VM API** — only Cloudflare Access *service tokens* (`common_name`, no `email`); RS256 only, `kid`
  required, `exp` required, `iat` not in the future. JWKS are cached for 10 min; an unknown `kid`
  triggers at most one refetch per minute.
- **Rate limits** — per session 120 req/min on `/api/*`, per IP 30 req/min on `/auth/login` and
  `/auth/callback`. These are per-isolate (best effort, no D1/KV cost); 429 responses carry
  `Retry-After`.
- **Request caps** — JSON bodies ≤256 KB (CSV import ≤1 MB, checkpoints/delta tokens ≤512 KB);
  jobs ≤500 users per call, provisioning ≤100, user upsert ≤1000, job items ≤500 per batch.
- **Errors** — unexpected exceptions return a generic `internal` envelope; details go only to
  `console.error`. OIDC errors reflect only the IdP's error *code*.

### Security headers

All Worker responses get `X-Content-Type-Options`, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer`, HSTS, `Cross-Origin-Opener-Policy` and a restrictive
`Permissions-Policy`. API/auth responses also get `Content-Security-Policy: default-src 'none'`,
`Cross-Origin-Resource-Policy: same-origin` and `Cache-Control: no-store`. The SPA gets `SPA_CSP`
(`script-src 'self'`, so the UI has no inline scripts — the pre-paint theme script is
`web/public/theme-init.js`; `form-action` allows `login.microsoftonline.com`).

The values live once, in `shared/securityHeaders.ts`. The middleware imports them; directly served
assets get them from `web/public/_headers`, and `web/src/securityHeaders.test.ts` fails if that file
drifts from the shared constants or if `index.html` gains an inline script.

## Free-tier budget governor

- **Metering is batched.** Each request accrues counters in isolate memory; they are written as
  one D1 upsert at most every 15 s (or once 100 D1 writes are pending), via `waitUntil`. Counts
  can lag by ≤15 s and an isolate eviction can lose a few seconds of counts — an accepted
  trade-off versus one D1 write per request.
- **Soft threshold** (`budgetSoftFraction`, default 0.85) → `budget.degraded` and
  `EngineConfig.paused = true`; the engine stops dequeuing.
- **Hard cap** (100% of any daily limit) → every state-changing request (UI and VM API) gets 429
  `budget_exhausted`; reads keep working. D1 itself rejects writes past the free limit, so this
  just fails early with a clear error. The engine should treat it as "paused", not as a job failure.
- **Progress floor** — `POST /api/vm/jobs/:id/progress` is accepted at most once per
  `minPollIntervalSec` (never below 30 s) per job; the check-and-write is a single conditional
  UPDATE, so concurrent posts cannot both pass. Too-early posts get 429 + `Retry-After`.
  *Burst rule:* a post that changes `status` or carries a new `deltaToken` (a pass boundary) is
  accepted ≥5 s after the last one, so a fast pass can't lose its final state.
- **Config** is cached per isolate for 30 s; `PATCH /api/config` invalidates the cache.

## Maintenance (cron)

`scheduled.ts` runs once a day in a single D1 batch:

- deletes `audit_log` rows older than `auditRetentionDays` (enforced minimum **30** days, maximum 365),
- deletes expired sessions and any leftover `auth_flow` rows,
- deletes `budget_counters` days older than 90 days,
- deletes `throughput_hourly` buckets older than 8 days.

## Throughput rollup

`throughput_hourly` (migration 0003) holds one row per UTC hour and workload with the items and
bytes migrated in that hour. It is written in the **same D1 batch** as an accepted engine progress
or checkpoint write: an `INSERT … SELECT … ON CONFLICT DO UPDATE` placed before the job `UPDATE`,
with the same `WHERE` clause, adds the increase in `progress_current` / `bytes_done` since the
previous write. Negative deltas (a re-issued job, an engine that restarted lower) add nothing, and
when nothing grew no row is written. So it costs no extra round trip and at most one extra D1 row
write per accepted engine write (metered by the budget governor).
`GET /api/metrics/throughput?window=24h|7d` reads it (one indexed range read, ≤ 336 rows).

## Notes / assumptions

- The Web UI build (`../web/dist`) is served via the `ASSETS` binding with SPA fallback; build the
  UI before deploying.
- `itemsSucceeded` in reports is derived (`progressCurrent − skipped − failed`, floored at 0).
- OneDrive pre-provisioning (in `routes/provision.ts`) uses a batched drive-root touch as a
  best-effort trigger. It is not guaranteed: if a destination OneDrive is not ready when its job
  starts, the engine fails that job and it can be retried.
- Provisioning uses Graph `$batch` (20 requests per call): for 100 users that is ~15 Graph
  subrequests instead of ~300, which keeps the call within the free-tier 50-subrequest limit.
- A job can only be re-created, retried or delta'd through conditional state transitions; a
  terminal job can never be moved back to a running state by the engine.
