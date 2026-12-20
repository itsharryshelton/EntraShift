# EntraShift — Deployment Guide

End-to-end deployment of the EntraShift control plane (Cloudflare Worker + D1 + Queues + one
Cron Trigger), the Web UI, and the Azure VM migration engine. Follow the sections in order for a
new deployment. For an existing deployment, go to
[Upgrading an existing deployment](#upgrading-an-existing-deployment).

One EntraShift deployment serves **one customer** (one tenant pair): give each customer its own
Worker `name`, its own D1 database and its own `PROJECT_NAME` in `worker/wrangler.jsonc`.

## Contents

0. [Prerequisites](#0-prerequisites)
1. [App registrations](#1-app-registrations)
2. [Cloudflare: D1 database + migrations](#2-cloudflare-d1-database--migrations)
3. [Cloudflare: Queue (job dispatch only)](#3-cloudflare-queue-job-dispatch-only)
4. [Cloudflare: Worker Secrets and vars](#4-cloudflare-worker-secrets-and-vars)
5. [Cloudflare Access: service token + application (aud)](#5-cloudflare-access-service-token--application-aud)
6. [Build the Web UI + deploy the Worker](#6-build-the-web-ui--deploy-the-worker)
7. [Azure VM: provision + install the engine as a systemd service](#7-azure-vm-provision--install-the-engine-as-a-systemd-service)
8. [Azure Key Vault: store VM credentials + managed identity](#8-azure-key-vault-store-vm-credentials--managed-identity)
9. [Free-tier guardrails](#9-free-tier-guardrails)
10. [Credential rotation](#10-credential-rotation)
11. [Security review gate](#11-security-review-gate)
12. [Upgrading an existing deployment](#upgrading-an-existing-deployment)

---

## 0. Prerequisites

| Tool | Use |
| :--- | :--- |
| Node.js 22 and npm | Build the Web UI; run `wrangler` (installed per project by `npm ci` in `worker/`) |
| A Cloudflare account (Free plan) with **Zero Trust** enabled (free tier, ≤ 50 seats) | Worker hosting + Access |
| PowerShell 7+ with the `Microsoft.Graph` module | App-registration and master-key scripts |
| `openssl` (or PowerShell, or Node) | Master-key generation |
| Azure subscription + `az` CLI | The migration-engine VM + Key Vault |
| Python 3.11+ on the VM | The engine (`requires-python >= 3.11`) |
| Two Microsoft 365 **test** tenants | Source + destination (do **not** use production before the gates) |

Clone the repo. All commands below use paths relative to the repo root unless noted. Commands in
`worker/` use the project's own wrangler through `npx wrangler` (or the `npm run` scripts in
`worker/package.json`), after `npm ci` in that folder:

```bash
cd worker
npm ci
npx wrangler login        # once per machine
```

---

## 1. App registrations

Create the three app registrations **first** — the Worker vars and secrets reference them. Follow
[app-registrations.md](./app-registrations.md):

1. **MSP-tenant UI SSO app** → gives you `OIDC_CLIENT_ID`, `ENTRA_TENANT_ID` (the tenant
   **GUID**), `ALLOWED_GROUP_ID`, and the `OIDC_CLIENT_SECRET` you will set in §4. It needs the
   application permissions `GroupMember.Read.All` + `User.ReadBasic.All` (admin-consented) so
   engineers in many groups (group-claim overage) can still sign in.
2. **Source migration app** and **destination migration app** → their tenant/client IDs + secrets
   are entered later in the UI (Tenant Connections), **not** in `wrangler.jsonc`. The destination
   app includes `Domain.Read.All` for `auto_create` mapping.

---

## 2. Cloudflare: D1 database + migrations

Create the D1 database and capture its id:

```bash
cd worker
npx wrangler d1 create entrashift
```

`wrangler d1 create` prints a `database_id`. Paste it into
[`worker/wrangler.jsonc`](../worker/wrangler.jsonc), replacing `REPLACE_WITH_D1_DATABASE_ID`:

```jsonc
"d1_databases": [
  { "binding": "DB", "database_name": "entrashift",
    "database_id": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
    "migrations_dir": "migrations" }
]
```

Apply **all pending** schema migrations from [`worker/migrations/`](../worker/migrations). Wrangler
records which ones a database has already run, so the same command is used for a new database and
for upgrades:

```bash
npm run db:migrate            # local (Miniflare) database for `npm run dev`
npm run db:migrate:remote     # the real D1 database

# See what has been applied / is pending:
npx wrangler d1 migrations list entrashift --remote
```

The first migration seeds the `config` table with conservative engine defaults (poll floor 30 s,
concurrency caps, batch sizes, audit retention, free-tier limits). Verify:

```bash
npx wrangler d1 execute entrashift --remote --command "SELECT key, value FROM config ORDER BY key;"
```

Migration files are append-only: an applied migration is never edited; changes come as a new
numbered file.

---

## 3. Cloudflare: Queue (job dispatch only)

Queues carries **only** job-dispatch messages — one small `JobDispatchMessage` per user+workload.
All progress/state flows through D1 (SoW §1.1; free-tier budget: 10,000 queue ops/day).

```bash
npx wrangler queues create entrashift-jobs
# The VM reads the queue over HTTP, so enable an HTTP pull consumer on it:
npx wrangler queues consumer http add entrashift-jobs
# Note the queue's ID for the engine (ENTRASHIFT_CF_QUEUE_ID, §7.3):
npx wrangler queues list
```

The producer binding (`JOB_QUEUE` → `entrashift-jobs`) is already declared in `wrangler.jsonc`. The
VM **does not** use a Worker consumer binding — it pulls via the Queues **HTTP pull API** with a
scoped API token (§8), so no per-message Worker invocation is spent.

Create the queue-consume API token (Cloudflare dashboard → **My Profile → API Tokens → Create
Token** → custom token): permission **Account → Queues → Edit**, limited to this account only,
nothing else. Store the token in Azure Key Vault (§8) — it never goes into the Worker or the repo.

---

## 4. Cloudflare: Worker Secrets and vars

Secrets are set with `wrangler secret put` and are **never** written to `wrangler.jsonc`, source, or
the browser (SoW Phase 0). Run these from `worker/`.

### 4.1 Generate the master encryption key

The envelope master key is a base64 32-byte (256-bit) AES-256 key. Generate it and set it in one
step so the plaintext never lands on disk or in shell history:

```bash
# bash / Git Bash:
openssl rand -base64 32 | tr -d '\r\n' | npx wrangler secret put MASTER_ENCRYPTION_KEY

# or via the provided script (strips CR/LF and checks the length itself):
../docs/scripts/New-MasterKey.sh | tr -d '\r\n' | npx wrangler secret put MASTER_ENCRYPTION_KEY
```

```powershell
# PowerShell 7 — uses a CSPRNG, not Get-Random. -SetSecret runs wrangler in worker/ for you:
../docs/scripts/New-MasterKey.ps1 -SetSecret
# or print-then-pipe:
../docs/scripts/New-MasterKey.ps1 | npx wrangler secret put MASTER_ENCRYPTION_KEY
```

`-SetSecret` calls `wrangler` from `PATH`; if wrangler is only installed in `worker/node_modules`,
use the print-then-pipe form.

> There is exactly **one** master key per deployment. It encrypts tenant secrets and temporary
> passwords, and (through an HKDF-derived sub-key) seals the sign-in state cookie. If it is lost,
> every stored tenant secret becomes undecryptable and must be re-entered; rotating it requires
> re-entering tenant secrets via the UI. See [security.md](./security.md#12-master-key-rotation-handle-with-care).

### 4.2 Set the OIDC client secret

From the MSP-tenant UI SSO app (§1):

```bash
npx wrangler secret put OIDC_CLIENT_SECRET
# paste the UI app-registration client secret when prompted
```

### 4.3 Fill in the non-secret vars

Edit the `vars` block in `wrangler.jsonc` with real values:

| Var | Value |
| :--- | :--- |
| `PROJECT_NAME` | Customer / engagement label shown across the UI (one deployment per customer) |
| `ENTRA_TENANT_ID` | MSP tenant **GUID** (not a domain name — it must match the id_token `tid` claim) |
| `OIDC_CLIENT_ID` | UI SSO app client id |
| `OIDC_REDIRECT_URI` | `https://<your-worker-host>/auth/callback` (must match the app reg) |
| `ALLOWED_GROUP_ID` | MSP security group object id |
| `SESSION_TTL_SECONDS` | `28800` (8 h; the Worker caps it at 8 h whatever you set) |
| `MIN_POLL_INTERVAL_SEC` | `30` (never below 30) |
| `CF_ACCESS_TEAM_DOMAIN` | `https://<your-team>.cloudflareaccess.com` (from §5) |
| `CF_ACCESS_AUD` | the Access application **aud** tag (from §5) |
| `CF_ACCESS_SERVICE_TOKEN_IDS` | *Optional, recommended:* comma-separated **Client IDs** of the Access service token(s) the engine uses (from §5.1). Empty = any service token the Access application admits. |

The VM API **fails closed** (every `/api/vm/*` call is refused) while `CF_ACCESS_TEAM_DOMAIN` or
`CF_ACCESS_AUD` is missing or still a `REPLACE…` placeholder.

For local development copy `worker/.dev.vars.example` to `worker/.dev.vars` (git-ignored) and fill
it in; `npm run dev` reads it.

Confirm no secrets ended up in `wrangler.jsonc`:

```bash
npx wrangler secret list        # should show MASTER_ENCRYPTION_KEY, OIDC_CLIENT_SECRET
```

### 4.4 Cron Trigger (daily maintenance)

`wrangler.jsonc` declares one Cron Trigger, `17 3 * * *` (daily at 03:17 UTC). It runs
`worker/src/scheduled.ts` in a single D1 batch:

- deletes `audit_log` rows older than `auditRetentionDays` (default 90; Settings allows 30–365),
- deletes expired sessions and leftover legacy `auth_flow` rows,
- deletes `budget_counters` history older than 90 days.

It is deployed with the Worker; there is nothing else to configure. It uses **1** of the Free
plan's Cron Triggers, which are counted per account: if other Workers in the account already use
them all, the deploy fails. Engineers should export the audit log (Audit Log → Export) before rows
age out.

---

## 5. Cloudflare Access: service token + application (aud)

The VM authenticates to the Worker's `/api/vm/*` endpoints with a **Cloudflare Access service
token**. The Worker validates the `Cf-Access-Jwt-Assertion` header on every request (RS256
signature, `aud`, issuer = your team domain, expiry) and accepts **only service tokens**: a token
for an interactive Access user (one that carries an `email` claim) is refused even if it passes the
Access policy.

### 5.1 Create the service token

Cloudflare **Zero Trust → Access → Service Auth → Service Tokens → Create Service Token**:

- Name: `entrashift-vm`
- Copy the **Client ID** and **Client Secret** — the secret is shown once. Both go into Azure Key
  Vault (§8), not the repo. The VM sends them as `CF-Access-Client-Id` / `CF-Access-Client-Secret`
  headers; Access mints the JWT the Worker validates.
- Put the **Client ID** (not the secret) in `CF_ACCESS_SERVICE_TOKEN_IDS` (§4.3). The Worker then
  accepts only this token on `/api/vm/*`, even if the Access policy is later broadened.

### 5.2 Create the Access application (self-hosted) covering `/api/vm/*`

Zero Trust → **Access → Applications → Add an application → Self-hosted**:

- Application domain: your Worker host, path `/api/vm` (e.g. `entrashift.example.com/api/vm`).
- **Identity providers:** disable interactive IdPs for this app — it is machine-to-machine.
- **Policy:** action **Service Auth**, include **Service Token → `entrashift-vm`** (only). This makes
  the app reachable *only* with that service token.
- After saving, open the application → copy the **Application Audience (AUD) tag**.

Set the Worker vars accordingly:

- `CF_ACCESS_AUD` = the AUD tag above.
- `CF_ACCESS_TEAM_DOMAIN` = `https://<your-team>.cloudflareaccess.com`.

The Worker fetches the Access public keys from `<team-domain>/cdn-cgi/access/certs` (cached for
10 minutes) and verifies the JWT. Browser/UI routes (`/api/*`, `/auth/*`) remain gated by Entra SSO
sessions — only `/api/vm/*` uses the service token.

---

## 6. Build the Web UI + deploy the Worker

The Worker serves the built React SPA (`web/dist`) as static assets and handles `/api/*` +
`/auth/*` (see the `assets` block in `wrangler.jsonc`).

```bash
# 1. Build the UI (produces web/dist):
cd web
npm ci
npm run build       # tsc --noEmit + vite build

# 2. Deploy the Worker (from worker/):
cd ../worker
npm ci
npm run deploy      # = wrangler deploy
```

`wrangler deploy` uploads the Worker and the `web/dist` assets, binds D1 (`DB`), the queue producer
(`JOB_QUEUE`) and `ASSETS`, and registers the Cron Trigger. Smoke-test:

```bash
curl -i https://<your-worker-host>/auth/login     # → 302 to Entra authorize + Set-Cookie: __Host-es_auth=…
curl -i https://<your-worker-host>/api/me         # → 401 JSON error envelope when not signed in
curl -i https://<your-worker-host>/api/vm/config  # → refused without the Access service token
```

API responses should carry `Content-Security-Policy: default-src 'none'`,
`X-Frame-Options: DENY`, `Cache-Control: no-store` and HSTS. Then sign in through the browser as an
MSP-group member and confirm the dashboard loads with the free-tier budget indicator.

> **Static asset headers.** Workers Static Assets serves `web/dist` (including `index.html` for
> client-side routes) **without running the Worker**, so the Worker's SPA Content-Security-Policy
> does not reach those responses. Static assets get the same headers only from a `_headers` file
> in the build output (`web/public/_headers`, mirroring `SPA_CSP` in
> `worker/src/middleware/headers.ts`; both come from `shared/securityHeaders.ts`). After deploying,
> check that `index.html` is served with the `Content-Security-Policy` header.

> **Public URL / DNS is a security-review-gated step.** For test deployments keep the hostname
> private or behind Access. Do not attach a production/customer-facing hostname before the
> [Security review gate](#11-security-review-gate) passes — and flag DNS/public-endpoint
> changes to IT/security for sign-off.

---

## 7. Azure VM: provision + install the engine as a systemd service

The migration engine is a persistent Python service on an Azure VM in/near the destination
environment (SoW §1, §3). It pulls jobs from the Queue, requests short-lived Graph tokens from the
Worker, reports progress/checkpoints to D1 via `/api/vm/*`, and keeps a local SQLite **item
ledger** (source item → destination item) in its `state_dir`.

### 7.1 Provision the VM (system-assigned managed identity enabled)

```bash
az group create --name entrashift-rg --location uksouth

az vm create \
  --resource-group entrashift-rg \
  --name entrashift-engine \
  --image Ubuntu2404 \
  --size Standard_D2s_v5 \
  --assign-identity \
  --admin-username azureuser \
  --generate-ssh-keys \
  --public-ip-address ""            # no public IP; reach it via bastion/private networking
```

Ubuntu 24.04 ships Python 3.12; Ubuntu 22.04's Python 3.10 is too old for the engine.
`--assign-identity` enables the **system-assigned managed identity** used to read Key Vault (§8).
Keep the VM off the public internet (no public IP; use Azure Bastion or a private jump host). It
needs only **outbound** HTTPS to Cloudflare (Worker + Queues API), Microsoft Graph,
`login.microsoftonline.com` and Key Vault.

### 7.2 Persistent state disk (item ledger)

The engine's `state_dir` holds `ledger.sqlite3`, which lets a resumed or delta pass skip items it
has already copied and update the right destination item. Put it on **persistent** disk:

- Use the OS disk or an attached managed **data disk** (for example mounted at `/var/lib/entrashift`).
  **Never** the Azure temporary/resource disk (`/mnt` on most Linux images), which is wiped on
  redeploy, resize or host maintenance, and never a network share (SQLite needs local file locking).
- Size: the ledger stores ids and version tags only (no content). Plan roughly 1 GB per million
  migrated items and folders as a starting estimate, and watch actual growth on the pilot. Entries
  older than `ENTRASHIFT_LEDGER_RETENTION_DAYS` (default 365) are pruned at engine start-up.
- Back it up with the VM (Azure Backup, or scheduled snapshots of the data disk). If the ledger is
  lost, the engine still works: a resume re-copies items it cannot prove were copied, so expect
  some duplicate mail rather than data loss.

### 7.3 Install the engine

```bash
# On the VM:
sudo apt-get update && sudo apt-get install -y python3-venv
sudo useradd --system --home /opt/entrashift --shell /usr/sbin/nologin entrashift
sudo mkdir -p /opt/entrashift/engine
sudo chown -R entrashift:entrashift /opt/entrashift

# Copy the engine/ directory to /opt/entrashift/engine (scp/rsync via bastion), then install it
# with the Azure extra (Key Vault + managed identity support):
sudo -u entrashift python3 -m venv /opt/entrashift/venv
sudo -u entrashift /opt/entrashift/venv/bin/pip install '/opt/entrashift/engine[azure]'
```

The engine reads its dynamic config from `GET /api/vm/config` (poll floor, concurrency caps, batch
sizes, `paused`) — do not hardcode those. Its static settings are `ENTRASHIFT_*` environment
variables (full list and limits: [`engine/entrashift_engine/config.py`](../engine/entrashift_engine/config.py),
template: [`engine/.env.example`](../engine/.env.example), guide: [`engine/README.md`](../engine/README.md)).
Credentials are **not** settings: the engine reads them from Key Vault via managed identity (§8).

### 7.4 systemd unit

Create `/etc/systemd/system/entrashift-engine.service`:

```ini
[Unit]
Description=EntraShift migration engine
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=entrashift
Group=entrashift
WorkingDirectory=/opt/entrashift/engine
# Non-secret config only. All CREDENTIALS are fetched from Azure Key Vault via managed
# identity — never place service tokens or API tokens in this file or in env.
Environment=ENTRASHIFT_CONTROL_PLANE_BASE_URL=https://entrashift.example.com
Environment=ENTRASHIFT_CF_ACCOUNT_ID=<cloudflare-account-id>
Environment=ENTRASHIFT_CF_QUEUE_ID=<queue-id-from-wrangler-queues-list>
Environment=ENTRASHIFT_SECRETS_PROVIDER=keyvault
Environment=ENTRASHIFT_KEY_VAULT_URL=https://entrashift-kv.vault.azure.net/
Environment=ENTRASHIFT_STATE_DIR=/var/lib/entrashift
Environment=ENTRASHIFT_LOG_DIR=/var/log/entrashift
# Destructive, opt-in: replay OneDrive file deletions seen on delta passes.
# Environment=ENTRASHIFT_ONEDRIVE_REPLAY_DELETIONS=true
# systemd creates these (owned by User=) and keeps them writable under ProtectSystem=strict.
# If /var/lib/entrashift is a mounted data disk, mount it before starting the service.
StateDirectory=entrashift
LogsDirectory=entrashift
ExecStart=/opt/entrashift/venv/bin/python -m entrashift_engine
Restart=on-failure
RestartSec=10
# SIGTERM: the engine stops at the next item boundary, flushes item logs + checkpoint and
# releases the queue lease. Allow at least http_timeout_sec (120 s) + a minute.
KillSignal=SIGTERM
TimeoutStopSec=180
# Hardening (prototype baseline — review before production):
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now entrashift-engine
sudo systemctl status entrashift-engine
journalctl -u entrashift-engine -f     # the engine also writes rotating JSON-lines logs to $ENTRASHIFT_LOG_DIR/engine.jsonl
```

**Resume after a reboot or restart.** Each job resumes from its last D1 checkpoint
(`GET /api/vm/jobs/:id` → `checkpoint`) plus the local ledger, so already-copied items are skipped
(SoW Phase 4). D1 is authoritative for job state; the ledger is a local record of what the engine
wrote to the destination.

**Deletions.** Exchange source deletions are counted and logged, **never replayed**. OneDrive file
deletions are replayed (the destination copy is deleted) only with
`ENTRASHIFT_ONEDRIVE_REPLAY_DELETIONS=true`; OneDrive folder deletions are never replayed. Leave it
off unless the customer has asked for deletions to follow the source.

---

## 8. Azure Key Vault: store VM credentials + managed identity

The VM's credentials live in **Azure Key Vault**, read by the VM's managed identity — never on disk
in the engine (SoW Phase 0). Three independently revocable secrets:

```bash
# Create the vault (RBAC authorization model).
az keyvault create --name entrashift-kv --resource-group entrashift-rg \
  --location uksouth --enable-rbac-authorization true

# Store the Cloudflare Access service token (from §5.1) and the Queue-consume API token (from §3).
az keyvault secret set --vault-name entrashift-kv --name cf-access-client-id     --value "<CF-Access-Client-Id>"
az keyvault secret set --vault-name entrashift-kv --name cf-access-client-secret --value "<CF-Access-Client-Secret>"
az keyvault secret set --vault-name entrashift-kv --name cf-queue-api-token      --value "<Queue-Consume-API-Token>"
```

The secret names are fixed in [`engine/entrashift_engine/secrets.py`](../engine/entrashift_engine/secrets.py).
Grant the VM's managed identity **read-only** access (least privilege — `Key Vault Secrets User`,
not an admin role):

```bash
VM_MI=$(az vm show -g entrashift-rg -n entrashift-engine --query identity.principalId -o tsv)
KV_ID=$(az keyvault show -g entrashift-rg -n entrashift-kv --query id -o tsv)
az role assignment create --assignee "$VM_MI" \
  --role "Key Vault Secrets User" --scope "$KV_ID"
```

With `ENTRASHIFT_SECRETS_PROVIDER=keyvault`, the engine uses `DefaultAzureCredential` (managed
identity) to read those three secrets from `ENTRASHIFT_KEY_VAULT_URL`, caching each for 5 minutes
(`ENTRASHIFT_SECRETS_CACHE_TTL_SEC`) and re-reading one after it is rejected, so a rotated secret is
picked up without a restart. The `env` provider is for development only.

> **Security posture recap:** the VM never holds a long-lived Graph/tenant secret. It obtains only
> **short-lived Graph access tokens** from the Worker (`POST /api/vm/token`); the tenant client
> secrets stay AES-256-GCM encrypted in D1 and are decrypted only transiently in Worker memory
> (SoW Phase 0).

---

## 9. Free-tier guardrails

These are hard design constraints (SoW §1.1), verified as part of the security gate:

- **Workers:** the engine polls no faster than `minPollIntervalSec` (≥ 30 s, client-side floor).
  The Worker enforces the floor on **progress writes**: at most one per job per
  `minPollIntervalSec`, else `429 Retry-After` (a status change or new delta token may follow after
  5 s). The UI polls; there are no per-user websockets. UI API calls are limited to 120/min per
  session and sign-in to 30/min per IP (per isolate, best effort).
- **D1:** cumulative progress counts, not per item; item logs are batched (≤ 500 per call); usage
  metering is batched (one D1 upsert per ≤ 15 s per isolate); audit log pruned daily by the cron
  (§4.4); unauthenticated `/auth/login` writes nothing to D1.
- **Queues:** **job dispatch only** — one small message per user+workload; everything else via D1.
- **Budget governor:** `budget_counters` (D1) tracks daily Workers/D1/Queue usage. At the soft
  threshold (`budgetSoftFraction`, default 0.85 of each cap) it flips `degraded` and sets
  `EngineConfig.paused=true`, so the engine stops taking work. At 100% of any cap every
  state-changing request (UI and VM API) gets `429 budget_exhausted`; reads keep working. The
  counters are an early-warning estimate; the Cloudflare dashboard is authoritative.

---

## 10. Credential rotation

Each credential is independently revocable (SoW Phase 0). Rotation procedures:

| Credential | Rotate by |
| :--- | :--- |
| **Master encryption key** | Not a drop-in swap: see [security.md §12](./security.md#12-master-key-rotation-handle-with-care). In practice: set the new key, then re-enter every tenant secret in the UI. Pending temporary passwords become unrecoverable (reset them in the destination). |
| **OIDC client secret** | New secret on the UI app reg (or `New-EntraShiftAppRegistrations.ps1 -Role sso -RotateSecret`) → `npx wrangler secret put OIDC_CLIENT_SECRET` → delete the old secret. |
| **Tenant client secrets** | Regenerate on the migration app reg with `New-EntraShiftAppRegistrations.ps1 -Role <source/destination> -RotateSecret`, then EntraShift UI → Tenant Connections → rotate (re-entry required; no reveal) → delete the old secret. |
| **Cloudflare Access service token** | Create a new service token in Zero Trust; add it to the Access policy; add its Client ID to `CF_ACCESS_SERVICE_TOKEN_IDS` (if set) and deploy; update the two Key Vault secrets; remove the old token. The engine re-reads Key Vault within 5 minutes or on rejection. |
| **Queue-consume API token** | Roll the Cloudflare API token; update the Key Vault secret; the engine picks it up on its next rejection or within 5 minutes. |

After any rotation, confirm the affected component still authenticates (UI sign-in, Tenant
Connections test, or `journalctl -u entrashift-engine`).

---

## 11. Security review gate

Blocking before any production tenant or public hostname (SoW §5). At minimum:

- [ ] Every item in the [app-registrations checklist](./app-registrations.md#5-post-setup-checklist).
- [ ] `DEV_AUTH_BYPASS` is **not** set anywhere in the deployed Worker's vars or secrets.
- [ ] `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` set; `CF_ACCESS_SERVICE_TOKEN_IDS` set to the
      engine's token Client ID; `/api/vm/*` refuses requests without it.
- [ ] `npx wrangler secret list` shows only `MASTER_ENCRYPTION_KEY` and `OIDC_CLIENT_SECRET`; nothing
      secret in `wrangler.jsonc`.
- [ ] Static assets carry the SPA Content-Security-Policy (`web/public/_headers`, §6).
- [ ] The engine VM has no public IP, uses `ENTRASHIFT_SECRETS_PROVIDER=keyvault`, and its
      `state_dir` is on persistent, backed-up disk.
- [ ] Mailbox scoping applied where the customer requires it; metering confirmed.
- [ ] [security.md](./security.md) reviewed, including the accepted temporary-password CSV risk.

---

## Upgrading an existing deployment

For a deployment created from an earlier release. Do the steps in order while no jobs are
running (let them finish, or cancel them).

### U1. Update the code and dependencies

```bash
git pull
cd worker && npm ci && cd ../web && npm ci && cd ..
```

### U2. Apply pending D1 migrations

```bash
cd worker
npx wrangler d1 migrations list entrashift --remote   # shows what is pending
npm run db:migrate:remote                             # applies all pending migrations, in order
```

Migrations are additive (indexes, new tables/columns); applied files are never edited. Apply
them **before** deploying the new Worker, which expects the new schema.

### U3. Review vars

In `worker/wrangler.jsonc`:

- **`ENTRA_TENANT_ID` must be the MSP tenant GUID.** A domain name now fails every sign-in (the
  id_token `tid` claim is checked against it).
- **New, optional: `CF_ACCESS_SERVICE_TOKEN_IDS`** — the engine's service-token Client ID(s). Set it
  (§5.1). The VM API now accepts **only** Access service tokens; an Access policy that also lets
  people in no longer gives them the VM API.
- `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` must be real values: the VM API fails closed on
  placeholders.
- Keep your `database_id`, `PROJECT_NAME` and other values when merging the updated file.

### U4. Add the new app permissions and re-consent

- **UI SSO app (MSP tenant):** add `GroupMember.Read.All` and `User.ReadBasic.All`
  (**application**) and grant admin consent:

  ```powershell
  ./docs/scripts/New-EntraShiftAppRegistrations.ps1 -Role sso -AppId <OIDC_CLIENT_ID> -TenantId <MSP_TENANT_ID> -GrantAdminConsent
  ```

- **Destination app:** add `Domain.Read.All` (**application**) and grant admin consent:

  ```powershell
  ./docs/scripts/New-EntraShiftAppRegistrations.ps1 -Role destination -TenantId <DEST_TENANT_ID> -GrantAdminConsent
  ```

  (Re-running against the existing app reconciles it; no new secret is minted without
  `-RotateSecret`.) Or add them by hand in the portal and click **Grant admin consent**. A newly
  added permission does nothing until consent is granted again. See
  [app-registrations.md](./app-registrations.md).

### U5. Deploy the Worker (adds the Cron Trigger)

```bash
cd web && npm run build && cd ../worker && npm run deploy
```

The deploy registers the daily Cron Trigger (`17 3 * * *`, §4.4). It needs one free Cron Trigger
slot in the account.

What users and data notice after the deploy:

- **Everyone signs in again.** The session cookie is now `__Host-es_session` (the old `es_session`
  cookie is ignored), and sign-in state lives in a sealed cookie instead of the `auth_flow` table.
- **Tenant secrets are upgraded lazily.** Each stored tenant secret is re-encrypted to the new
  AAD-bound `v2:` format the first time it is used. Nothing to do — but **after that, an older
  Worker build cannot decrypt it**: rolling back past this release means re-entering tenant
  secrets in the UI.
- Temporary passwords created before the upgrade still download normally.

### U6. Upgrade the engine

1. Stop it: `sudo systemctl stop entrashift-engine` (it finishes the current item and releases
   its lease).
2. Copy the new `engine/` to `/opt/entrashift/engine` and reinstall:
   `sudo -u entrashift /opt/entrashift/venv/bin/pip install --upgrade '/opt/entrashift/engine[azure]'`
   (check `python3 --version` is 3.11 or newer first).
3. Update the systemd unit to match §7.4. In particular:
   - set **`ENTRASHIFT_STATE_DIR`** to a persistent, backed-up location and add
     `StateDirectory=` (§7.2). Without it the ledger is written to `./state` under the working
     directory, which `ProtectSystem=strict` makes read-only;
   - use the real setting names (`ENTRASHIFT_CONTROL_PLANE_BASE_URL`, `ENTRASHIFT_CF_ACCOUNT_ID`,
     `ENTRASHIFT_CF_QUEUE_ID`, `ENTRASHIFT_SECRETS_PROVIDER=keyvault`, `ENTRASHIFT_KEY_VAULT_URL`);
     earlier versions of this guide showed names the engine does not read;
   - set `TimeoutStopSec=180`;
   - decide on `ENTRASHIFT_ONEDRIVE_REPLAY_DELETIONS` (default off).
4. Review the other new settings in [`engine/README.md`](../engine/README.md#settings) (queue
   lease, requeue delay, transient-failure limit, Graph `Retry-After` ceiling, upload chunk size,
   ledger retention). The defaults suit most deployments.
5. `sudo systemctl daemon-reload && sudo systemctl start entrashift-engine`, then watch
   `journalctl -u entrashift-engine -f`.

### U7. Verify

- Sign in to the UI; Tenant Connections → **Test connection** for both tenants.
- Map one user as `auto_create` with no target and check the derived UPN uses the destination's
  default domain (this exercises `Domain.Read.All`).
- Run a small pilot job and confirm progress appears on the Migration Monitor.
- The next day, check the Worker logs for the `scheduled_maintenance` event.
