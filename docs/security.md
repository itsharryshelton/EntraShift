# EntraShift — Security Model & Secret Handling

This describes what the code does today. File references are to `worker/src/` unless noted;
[`worker/README.md`](../worker/README.md#security-model-worker-side) has the implementation view.

## 1. Assets we protect

| Asset                                             | Sensitivity           | Where it lives                                                                                 |
| :--------------------------------------------------| :----------------------| :-----------------------------------------------------------------------------------------------|
| Master encryption key                             | Critical              | Cloudflare **Worker Secret** only (`MASTER_ENCRYPTION_KEY`)                                    |
| Tenant client secrets (source + dest app regs)    | Critical              | AES-256-GCM **ciphertext + IV**, bound to their row, in D1 (`tenants`); plaintext only transiently in Worker memory |
| Temporary provisioning passwords                  | Critical, short-lived | AES-256-GCM, bound to their row, in D1 (`provisioned_credentials`); purged when the one-time CSV is claimed |
| Short-lived Graph access tokens                   | High, minutes-lived   | Worker isolate memory (cache) + VM memory; never persisted                                     |
| OIDC client secret (UI app)                       | High                  | Worker Secret (`OIDC_CLIENT_SECRET`)                                                           |
| Cloudflare Access service token + Queue API token | High                  | **Azure Key Vault**, read by the VM's managed identity                                         |
| Session cookies                                   | High                  | Browser (`__Host-es_session`, HttpOnly/Secure/SameSite=Strict); only a SHA-256 hash of the token in D1 |
| Sign-in state (PKCE verifier, state, nonce)       | Medium, 10 min        | Browser, in an AES-GCM sealed HttpOnly cookie (`__Host-es_auth`); never in D1                  |
| Migration content (mail, files)                   | High (customer data)  | In transit through the VM only; not stored at rest by EntraShift                               |
| Engine item ledger (item ids, version tags)       | Low–medium            | SQLite on the VM's persistent disk (`state_dir`); no content, no credentials                   |
| Audit log                                         | Medium                | D1 (`audit_log`), 90-day retention by default (30–365, configurable)                           |

---

## 2. Trust boundaries

```
[ Browser ]  --Entra SSO session (cookie)-->  [ Cloudflare Worker ]  <--D1--  state/secrets(ciphertext)
                                                     |  Worker Secret: master key, OIDC secret
                                                     |  Queue producer (dispatch only)
        Access service-token JWT (Cf-Access-Jwt-Assertion)
                                                     v
                                            [ Azure VM engine ]  <--Key Vault (managed identity)-- CF tokens
                                                     |  short-lived Graph tokens from Worker (POST /api/vm/token)
                             Graph export <----------+----------> Graph import
                          [ Source tenant ]                    [ Destination tenant ]
```

Two authentication planes (api-spec), wired in `routes/index.ts`:

- **Engineer browser → `/api/*`, `/auth/*`:** Entra ID SSO (OIDC Auth-Code + PKCE) → server-side
  session cookie; CSRF token plus same-origin checks on every state-changing request (§5).
- **Azure VM → `/api/vm/*` only:** Cloudflare Access **service token**; the Worker validates the
  `Cf-Access-Jwt-Assertion` on every request (§6). The UI session guard skips exactly `/api/vm`
  and `/api/vm/…`, nothing else.
- **VM → Cloudflare Queues:** scoped queue API token, direct to the Queues HTTP pull API (not
  through the Worker).

Routes reachable without a session or Access token: `/auth/login`, `/auth/callback`, and
`GET /api/app-info` (the customer label and product name only, no secrets). `POST /auth/logout`
only acts when a valid session, CSRF token and same-origin request are present. Unknown `/api/*`
and `/auth/*` paths return a JSON 404, never the SPA.

---

## 3. Envelope encryption (the core secret-handling design)

Neither store alone is sufficient: D1 is not a secrets store, and Worker Secrets cannot hold values
a user types into the UI at runtime. The **envelope pattern** combines them (SoW Phase 0;
`lib/crypto.ts`):

1. A single **master key** (base64 32-byte AES-256) is generated at deployment
   ([`New-MasterKey`](./scripts/) scripts) and set as the Worker Secret `MASTER_ENCRYPTION_KEY`. It
   is imported into WebCrypto as **non-extractable**, never in source, never returned by any API.
2. When an engineer enters a tenant client secret, the **Worker** encrypts it with
   **AES-256-GCM** (12-byte random IV per encryption; the GCM tag authenticates it) under the
   master key.
3. **v2 envelope, bound to its row.** Ciphertext is stored as `v2:<base64>` and sealed with GCM
   additional authenticated data (AAD) describing where it belongs:
   - tenant secrets: `entrashift:tenant-secret:<role>:<tenantId>:<clientId>`;
   - temporary passwords: `entrashift:temp-password:<credential id>:<migration user id>:<target UPN>`.

   Decryption must present the same context, so someone with write access to D1 cannot move a
   ciphertext to another row (for example swap the source and destination secrets, or copy one
   user's password onto another's row): it simply fails to decrypt. Failures never say why.
4. **Legacy upgrade.** Ciphertext written before v2 (no prefix, no AAD) still decrypts. A legacy
   tenant secret is re-encrypted to v2 the first time it is used (`lib/tenantSecrets.ts`), with a
   conditional update so a concurrent rotation is never overwritten. After that, an older Worker
   build cannot read it.
5. Only the **ciphertext + IV** are written to D1 (`tenants.secret_ciphertext`, `secret_iv`).
   Plaintext exists only in Worker memory during token acquisition.
6. The UI gets **metadata only** — tenant id, client id, display name, status, last test time
   and the secret expiry date. There is **no reveal function**; rotation requires re-entry.

**Consequence:** a D1 compromise yields only ciphertext. Decryption additionally requires the master
key, which lives only in the Worker Secret store. The engine never receives a tenant secret — it
gets only **short-lived Graph access tokens** minted by the Worker (`POST /api/vm/token`), which
runs the client-credentials flow server-side. App tokens are cached per isolate until 5 minutes
before expiry; the cache key includes the tenant row id and IV, and each use first reads the
tenant row, so a rotated or disconnected tenant is never served an old token.

**Purpose-specific sub-keys.** The sign-in state cookie is sealed with a separate AES-256-GCM key
derived from the master key with HKDF-SHA256 (`info = entrashift/oidc-login-state`), so the master
key itself is only used for the envelope.

---

## 4. Sign-in and sessions

**OIDC (`auth/oidc.ts`, `routes/auth.ts`).**

- Authorization Code + PKCE (S256), confidential client, scopes `openid profile email` only.
- **Sealed login state.** `/auth/login` puts the PKCE verifier, `state`, `nonce` and return path
  in an AES-GCM sealed, HttpOnly, Secure cookie `__Host-es_auth` (SameSite=Lax so it survives the
  redirect back from Entra; 10-minute expiry inside the sealed payload). Nothing is written to D1,
  so unauthenticated traffic cannot grow a table or spend the D1 write budget. The callback clears
  the cookie whatever the outcome (single use) and compares `state` in constant time.
- **id_token validation:** RS256 against the tenant JWKS (`kid` required, `alg` must be RS256),
  issuer = the MSP tenant's v2.0 issuer, `aud` = `OIDC_CLIENT_ID`, `exp` required, `nbf`/`iat`
  checked, `nonce` = the sealed value, and `tid` = `ENTRA_TENANT_ID` (so `ENTRA_TENANT_ID` must be
  the tenant GUID).
- **Group check:** the `groups` claim must contain `ALLOWED_GROUP_ID`. On group-claim overage the
  Worker asks Graph (`POST /users/{oid}/checkMemberGroups`) with the SSO app's own app-only token,
  which needs `GroupMember.Read.All` + `User.ReadBasic.All` (application) on that app. If that
  fails for any reason the sign-in is refused (fail closed).
- **Redirects:** the post-login path must be a same-origin relative path; absolute,
  protocol-relative (`//`), backslash and control-character targets fall back to `/`.
- **Errors:** an IdP error reflects only Entra's short error *code*, never free text.

**Sessions (`auth/session.ts`).**

- Cookie `__Host-es_session`: HttpOnly, Secure, SameSite=Strict, Path=/, no Domain. The `__Host-`
  prefix makes the browser refuse the cookie unless this exact origin set it over HTTPS, so a
  sibling subdomain cannot plant or overwrite it (session fixation / cookie tossing).
- The cookie holds a random token; D1 stores only its SHA-256 hash as the session id, so reading
  D1 does not yield a usable cookie.
- Absolute lifetime ≤ 8 h whatever `SESSION_TTL_SECONDS` says. A new session is minted (and any
  existing one destroyed) on every sign-in. Expired rows are deleted on access and by the daily
  cron.
- Group membership is checked **at sign-in**. Removing an engineer from the MSP group takes effect
  at their next sign-in (at most 8 h); delete their session row or wait for expiry to cut it short.

**Development bypass (`auth/devbypass.ts`).** `DEV_AUTH_BYPASS=true` mints a session for a
synthetic identity, but only when the request host is `localhost`/`127.0.0.1`/`[::1]`; on any other
host the flag is ignored and an error is logged. It must never be set on a deployed Worker (it is a
security-gate check in [deployment.md](./deployment.md#11-security-review-gate)).

---

## 5. Request forgery, rate limits and the budget governor

**CSRF (`middleware/session.ts`).** Every non-GET/HEAD/OPTIONS UI request must pass, in order:

1. the `__Host-` SameSite=Strict session cookie (not sent cross-site);
2. **fetch metadata:** if `Sec-Fetch-Site` is present it must be `same-origin` or `none`;
3. **Origin:** if `Origin` is present it must equal the Worker's own origin; `Origin: null` is
   refused;
4. the per-session **CSRF token** (from `GET /api/me`) echoed in `X-CSRF-Token`, compared in
   constant time.

`POST /api/passwords/download` is state-changing like any other write: it enforces all four
steps and requires `acknowledge=true`. Clients that send neither
`Sec-Fetch-Site` nor `Origin` (non-browsers) still need the session cookie and the CSRF token.

**Rate limits (`middleware/ratelimit.ts`).** 120 requests/min per session on the UI API and
30/min per client IP on `/auth/login` and `/auth/callback`, as fixed one-minute windows. They are
**per isolate** and in memory (no D1 cost), so they are a best-effort brake on runaway clients, not
an exact global limit; responses are `429` with `Retry-After`. The bucket table is bounded so a
flood of distinct keys cannot exhaust memory.

**Request caps.** JSON bodies are limited to 256 KB by default and less on most routes (4–16 KB);
user upsert and CSV import ≤ 1 MB; checkpoints and delta tokens ≤ 512 KB; jobs ≤ 500 users per request, provisioning
≤ 100, user upsert/import ≤ 1,000 rows, job items ≤ 500 per batch.

**Budget governor (`lib/budget.ts`, `middleware/budget.ts`).** Daily Workers requests, D1 writes
and queue operations are counted in isolate memory and flushed to `budget_counters` in one upsert
at most every 15 s. At `budgetSoftFraction` (default 0.85) of any free-tier cap the deployment
degrades: `EngineConfig.paused = true`, so the engine stops taking work. At 100% every
state-changing request on both planes gets `429 budget_exhausted`; reads keep working. Progress
writes from the VM are limited to one per job per `minPollIntervalSec` (≥ 30 s) by a single
conditional UPDATE, so concurrent posts cannot both pass. The counters are an estimate (an evicted
isolate can lose up to 15 s of counts); the Cloudflare dashboard is authoritative.

---

## 6. VM plane: Access service tokens only

`auth/access.ts` validates the `Cf-Access-Jwt-Assertion` on every `/api/vm/*` request:

- RS256 signature against `<team domain>/cdn-cgi/access/certs` (`kid` required). Keys are cached
  for 10 minutes; an unknown `kid` triggers at most one refetch per minute.
- `aud` contains `CF_ACCESS_AUD`; `iss` is the team domain; `exp` required; `nbf`/`iat` checked.
- **Service tokens only.** The token must carry `common_name` (the service token's Client ID) and
  **no** `email`. An interactive Access user is refused even if the Access policy would admit
  them.
- **Optional allow-list:** if `CF_ACCESS_SERVICE_TOKEN_IDS` is set, `common_name` must be one of
  those Client IDs, so only the engine's own token works even if the Access policy is broadened.
- **Fails closed:** while `CF_ACCESS_TEAM_DOMAIN` is not an `https://<team>.cloudflareaccess.com`
  URL, or either it or `CF_ACCESS_AUD` is empty or a `REPLACE…` placeholder, every VM call is
  refused.

Cloudflare Access in front of `/api/vm` is the first gate; the Worker's check is defence in depth
in case the Access application is misconfigured. The engine's VM-side credentials come from Key
Vault via managed identity; the engine re-reads a credential after it is rejected, so rotation does
not need a restart.

---

## 7. Response headers and CSP

`middleware/headers.ts` adds to every response the Worker produces:
`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
`Strict-Transport-Security: max-age=31536000; includeSubDomains`,
`Cross-Origin-Opener-Policy: same-origin`, and a `Permissions-Policy` that disables camera,
microphone, geolocation, payment and USB.

- `/api/*` and `/auth/*`: `Content-Security-Policy: default-src 'none'; frame-ancestors 'none';
  base-uri 'none'`, `Cross-Origin-Resource-Policy: same-origin`, and `Cache-Control: no-store`
  unless the route set its own (the password CSV sets `no-store, no-cache, must-revalidate,
  private`).
- SPA responses that pass through the Worker get `SPA_CSP`: `default-src 'self'`,
  `script-src 'self'` (no inline script), `style-src 'self' 'unsafe-inline'`,
  `img-src`/`font-src 'self' data:`, `connect-src 'self'`, `object-src 'none'`,
  `base-uri 'none'`, `frame-ancestors 'none'`,
  `form-action 'self' https://login.microsoftonline.com`.

**Gap:** with `run_worker_first` limited to `/api/*` and `/auth/*`, static assets — including
`index.html` served for client-side routes — come straight from Workers Static Assets and do not
pass through this middleware. They get the same headers from `web/public/_headers`, which Vite
copies into the build. Both are generated from one source (`shared/securityHeaders.ts`), and
`web/src/securityHeaders.test.ts` fails if they drift or an inline script is reintroduced.

Errors: unexpected exceptions return a generic `internal` envelope with no stack or detail; the
message goes only to `console.error`.

---

## 8. Temporary passwords and the one-time CSV (accepted interim risk)

Auto-provisioned destination users get a random temporary password with
**force-change-at-next-sign-in** (SoW Phase 3). Delivery is a **one-time CSV download** to the
engineer:

- Passwords are 20 characters from a CSPRNG with unbiased sampling, contain all four character
  classes, and never start with a symbol.
- They are held **envelope-encrypted and row-bound** (§3) in D1 until downloaded.
- **Atomic one-time claim.** The download runs one D1 batch (a single transaction) that marks every
  pending credential `downloaded_at` and returns its ciphertext, then overwrites that ciphertext
  and IV with empty strings. Two concurrent downloads cannot both receive the passwords — the
  second finds nothing pending — and the ciphertext is gone from D1 before the CSV is built. A
  password that fails to decrypt is listed with an empty value and named in the audit entry so it
  can be reset by hand.
- The download is **audit-logged** (`password_csv_download`) and served with `no-store` caching.
- The UI download modal states the file contains credentials and is a one-time download, gated by an
  acknowledge checkbox (branding §7.4); the API also requires `acknowledge=true`.

**Residual risk:** the CSV itself is plaintext credentials on the engineer's machine once
downloaded — EntraShift cannot protect it after that point. Engineers must handle and delete it per
the organisation's credential-handling policy. This is an **interim** approach; a follow-up (e.g.
per-user secure hand-off, or push to a password manager) should be evaluated at the security review.

---

## 9. CSV exports and formula injection

Every CSV the Worker produces (audit export, reports, password CSV) goes through `serializeCsv`
(`lib/csv.ts`). A **string** cell that starts with `=`, `+`, `-`, `@`, tab or carriage return is
prefixed with an apostrophe, so a hostile value from a tenant (for example a display name or
address like `=HYPERLINK(...)`) cannot run as a formula when an engineer opens the export in Excel.
Numbers are written as-is, and cells with quotes, commas or line breaks are quoted per RFC 4180.
Because temporary passwords never start with a symbol, the escaping never alters a password.

---

## 10. Key threats & mitigations

| Threat | Mitigation |
| :--- | :--- |
| D1 database exfiltration | Secrets stored only as AES-256-GCM ciphertext; master key not in D1; session ids are hashes. |
| D1 tampering (row swap) | v2 envelope binds each ciphertext to its role/tenant/client or credential row via AAD (§3). |
| Master key disclosure | Held only as a Worker Secret, imported non-extractable; never logged, never in source, never returned by API. Rotation = re-enter secrets (see §12). |
| Stolen browser session | `__Host-` HttpOnly/Secure/SameSite=Strict cookie; ≤ 8 h absolute expiry; server-side session store; rotated on sign-in. |
| CSRF / cross-site requests | SameSite=Strict + `Sec-Fetch-Site` + `Origin` checks + constant-time CSRF token (§5). |
| Login CSRF / flow tampering | Sealed single-use login-state cookie; `state` and `nonce` checked; PKCE S256. |
| Open redirect | Post-login path restricted to same-origin relative paths. |
| Unauthorised UI access | Entra SSO restricted to the MSP security group, enforced at both Entra (assignment required) and the Worker (group claim, or Graph on overage; fail closed). |
| Forged VM requests | `/api/vm/*` requires a valid Access **service-token** JWT (`aud`, issuer, expiry, no `email`, optional Client-ID allow-list); fails closed when unconfigured (§6). |
| Clickjacking / content injection | `X-Frame-Options: DENY`, CSP `frame-ancestors 'none'` on Worker responses; static assets via `web/public/_headers`. |
| Spreadsheet formula injection | CSV cells neutralised on export (§9). |
| Double delivery of passwords | Atomic claim-and-purge in one D1 transaction (§8). |
| Over-privileged Graph access | Least-privilege application permissions (SoW §1; [app-registrations.md](./app-registrations.md)); `Directory.ReadWrite.All` excluded; mailbox scoping via ApplicationAccessPolicy / RBAC for Applications. |
| Long-lived secret on the VM | VM never holds a tenant secret — only short-lived Graph tokens from the Worker; CF/Queue tokens live in Key Vault (managed identity), not on disk. |
| Free-tier exhaustion / DoS-by-usage | Unauthenticated routes write nothing to D1; per-session/per-IP rate limits; ≤ 1 progress write/job/30 s (atomic); Queues carry dispatch only; budget governor pauses work at the soft threshold and blocks writes at the cap (§5). |
| Credential leakage via logs | Audit log and engine logs contain no credentials or message content (SoW §5); the engine's logger also redacts sensitive keys and bearer tokens as a backstop. |
| Secret sprawl on rotation | Each credential independently revocable; procedures in [deployment.md](./deployment.md#10-credential-rotation). |
| EWS deprecation dependency | EWS is **forbidden**; Exchange uses Graph `exportItems`/`createImportSession` (v1.0) + delta. |

---

## 11. Data handling & retention

- **Migration content** (mail/files) flows through the VM in transit only; EntraShift does not store
  message content or file bytes at rest. Item-level errors log item id/folder/error class — **not**
  content.
- **Engine item ledger** (`state_dir/ledger.sqlite3` on the VM): source item id → destination item
  id and version tag per job run, used for exact resume and delta updates. No content and no
  credentials; entries are pruned after `ENTRASHIFT_LEDGER_RETENTION_DAYS` (default 365).
- **Deletions:** Exchange source deletions are never replayed into the destination. OneDrive file
  deletions are replayed only when `ENTRASHIFT_ONEDRIVE_REPLAY_DELETIONS=true`; folder deletions
  never.
- **Audit log** (D1): every administrative action with actor UPN, UTC timestamp, action, target;
  read-only viewer; rolling retention of `auditRetentionDays` (default **90**, minimum 30, maximum
  365) enforced by the daily cron. Export it (CSV) before rows age out.
- **Sessions** are deleted when expired (on access and by the daily cron); **budget counters**
  keep 90 days.
- **Engine logs** (VM): structured JSON-lines, rotating, no credentials or content.

---

## 12. Master-key rotation (handle with care)

The master key is a single point of decryptability, and it also derives the sign-in cookie key.
Rotating it is **not** a drop-in secret swap:

1. Generate a new key (`New-MasterKey`).
2. There is no re-encryption tool: after the swap every stored tenant secret fails to decrypt and
   must be **re-entered via the UI** (Tenant Connections → rotate). Download any pending temporary
   passwords **before** the swap; afterwards they cannot be recovered and those accounts need a
   manual reset.
3. `wrangler secret put MASTER_ENCRYPTION_KEY` with the new value. Sign-in attempts in progress at
   that moment fail and must be retried; existing sessions are unaffected.
4. Verify Tenant Connections test passes for both tenants.

If the master key is **lost**, all stored tenant secrets are unrecoverable and must be re-entered.
Never rotate without a re-entry plan, and never keep the old key after rotation completes.
