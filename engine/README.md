# EntraShift — Migration Engine (Azure VM compute plane)

Persistent Python service that performs the heavy lifting of an EntraShift
tenant-to-tenant migration: it pulls one user+workload job at a time, exports
from the source tenant and imports into the destination tenant over Microsoft
Graph, and reports all state back to the Cloudflare Worker control plane.

---

## Where it sits

```
( Cloudflare Worker: /api/vm/* )      [ Cloudflare Queues ]
        ^   |  short-lived Graph            |  job dispatch (HTTP pull,
        |   |  tokens, D1 state             |  scoped API token)
 Access |   v                               v
 service   +------------------ this engine ------------------+
 token     |  worker loop -> exchange/onedrive migrators     |
           +---------------------+---------------------------+
        Graph export |                     | Graph import
                     v                     v
             [ Source tenant ]     [ Destination tenant ]
```

Read the authoritative contracts before changing anything here:
- [`../shared/contracts.ts`](../shared/contracts.ts) — wire types (mirrored in
  [`entrashift_engine/contracts.py`](./entrashift_engine/contracts.py)).
- [`../shared/api-spec.md`](../shared/api-spec.md) — the `/api/vm/*` HTTP contract.

## Security model (must not be weakened)

- **No long-lived tenant secrets on the VM, ever.** Tenant client secrets live
  only in the Worker (AES-256-GCM envelope-encrypted in D1). The engine calls
  `POST /api/vm/token` and receives only **short-lived Graph access tokens**,
  held in memory and never persisted or logged.
- **The engine's own two credentials** — a Cloudflare Access *service token*
  and a queue-consume-scoped Cloudflare API token — come from **Azure Key Vault
  via managed identity** in production (`SECRETS_PROVIDER=keyvault`). The `env`
  provider is a **dev-only** fallback.
- **Least privilege.** All Graph access uses the source/destination App
  Registrations' **application permissions** with admin consent (see SoW §1).
  No global admin credentials.
- **Logs never contain credentials or message content.** The JSON-lines logger
  redacts known-sensitive keys and bearer tokens as a backstop; call sites must
  not pass secrets or item bodies in the first place.

## Free-tier discipline (hard constraint — SoW §1.1)

- **Queues carry job dispatch only.** All progress/state flows through D1 via
  `/api/vm/*`. The engine never writes back through Queues.
- **Never poll faster than 30 s.** `poll_interval_floor_sec` (client) and the
  Worker's server-side floor both enforce this.
- **≤ 1 progress write per job per 30 s.** Progress is batched and cumulative;
  `ControlPlaneClient.update_progress` suppresses over-frequent writes.
- **Item logs are batched**, never one HTTP call per item.

## Graph specifics

- **Exchange (EWS is forbidden).** `exportItems` (max **20 items/call**) +
  `createImportSession` upload; primary + archive mailboxes. Every pass lists
  all folders and runs `items/delta` per folder, so a delta pass picks up new
  mail in any folder. Destination folders are found or created under their
  mapped parent (well-known folders are reused). Delta changes import with
  `Mode=update` against the **destination** item id from the ledger.
- **OneDrive.** `/drives/{id}/root/delta` enumeration. Files are downloaded
  through the authenticated `/content` endpoint and **streamed** into upload
  sessions in 320 KiB-aligned chunks (default 10 MiB); a failed chunk resumes
  from `nextExpectedRanges`. Small files use a simple PUT. Names are
  remediated (invalid characters, reserved names, `_vti_`, path length) and
  logged per item; latest version only (no version history).
- **Throttling.** `Retry-After` is honoured on **every** 429/503 and never
  shortened (a wait longer than `graph_max_retry_after_sec` hands the job back
  to the queue as `backing_off`); 500/502/504 and network errors retry with
  exponential backoff + full jitter; a 401 refreshes the token once.
  Per-tenant + per-mailbox concurrency caps; an adaptive governor
  reduces concurrency and paces requests while a tenant is being throttled.

## Resume, re-runs and the item ledger

- **Checkpoint (D1, `jobs.checkpoint`)** — small cursor per job: delta page
  URL, folder map, finished folders, delta links. Written at most every
  `checkpoint_interval_sec`, always after the item logs it covers.
- **Item ledger (`state_dir/ledger.sqlite3`, local SQLite)** — maps every
  migrated source item to its destination id and version, scoped to the job
  and run. It lets a resumed pass skip what is already copied (no duplicate
  mail after a crash) and gives delta passes the destination id they need.
  Keep `state_dir` on persistent disk. If the ledger is lost, a resume
  re-copies items it cannot prove were copied; a re-issued full job starts a
  new run (fresh `run_id`) by design. Entries older than
  `ledger_retention_days` are pruned at start-up.
- **Deletions.** Exchange source deletions are counted and logged, never
  replayed. OneDrive file deletions are replayed only with
  `ENTRASHIFT_ONEDRIVE_REPLAY_DELETIONS=true` (it deletes destination copies);
  folder deletions are never replayed.
- **Expired delta tokens** (410 / `syncStateNotFound` / `resyncRequired`)
  restart enumeration of that folder or drive; the ledger prevents duplicates.

## Job outcomes and the queue message

| Outcome | Status written | Queue message |
|---|---|---|
| completed | `completed` | ack |
| cancelled (engineer, or job deleted) | none | ack |
| paused (config `paused`, `budget_exhausted`) | `paused` | retry after `job_requeue_delay_sec` |
| shutdown (SIGTERM) | none, job stays `running` | released at once (retry, delay 0) |
| throttled (long `Retry-After`) | `backing_off` | retry after the `Retry-After` |
| transient (network / 5xx / control plane down / `token_error`) | `backing_off`, `failed` after `job_max_transient_attempts` | retry later |
| failed (`auth_expired`, `permission_revoked`, `quota_exceeded`, `failed`) | that status | ack |

Graph tokens come from the Worker (`POST /api/vm/token`). A `token_invalid_client`
answer (424: Entra rejected the tenant's client secret) fails the job at once as
`auth_expired` with error class `TenantCredentialsRejected` and a "rotate the
client secret" reason; retrying cannot help. A `token_error` (502: Entra
unavailable or throttling) is transient and the job is re-queued.

A message is acked only after its final status is stored in D1. If that write
fails, the message is left for redelivery. Messages that cannot be parsed are
delayed `queue_poison_retry_delay_sec` and dropped after
`queue_poison_max_attempts`.

A message whose `dispatchSeq` is lower than the job's current `dispatchSeq`
is a stale redelivery (the job was retried, re-issued or given a delta pass
since): it is acked without any work. If the job's `dispatchSeq` moves past the
running message mid-job, the run stops like a cancellation and leaves the job
to the newer message, which resumes from the checkpoint.

Progress writes read the job first and stop the job if it was cancelled or
deleted (the Worker's progress endpoint overwrites `status`, so this check is
the engine's guard). The 30 s progress floor is never bypassed: a server 429
pushes the next write back rather than failing the job.

## Settings

All settings are environment variables prefixed `ENTRASHIFT_` (or `.env`).
See [`entrashift_engine/config.py`](./entrashift_engine/config.py) for the
full list and limits. Ones you are most likely to change:

| Setting | Default | Notes |
|---|---|---|
| `STATE_DIR` | `./state` | item ledger; must survive reboots |
| `LOG_DIR` | `./logs` | JSON-lines logs |
| `QUEUE_VISIBILITY_TIMEOUT_SEC` | 600 | lease length (max 43200) |
| `JOB_REQUEUE_DELAY_SEC` | 300 | delay before a paused/transient job is retried |
| `JOB_MAX_TRANSIENT_ATTEMPTS` | 5 | then the job is marked `failed` |
| `GRAPH_MAX_RETRIES` | 8 | retries per Graph call |
| `GRAPH_MAX_RETRY_AFTER_SEC` | 900 | longer waits requeue the job |
| `ONEDRIVE_UPLOAD_CHUNK_BYTES` | 10485760 | multiple of 327680, ≤ 60 MiB |
| `ONEDRIVE_REPLAY_DELETIONS` | false | destructive; opt in per deployment |
| `LEDGER_RETENTION_DAYS` | 365 | ledger pruning |

## Layout

```
engine/
├─ entrashift_engine/
│  ├─ contracts.py        # wire types (mirror of shared/contracts.ts)
│  ├─ config.py           # static settings (env / .env)
│  ├─ secrets.py          # Key Vault (managed identity) + env fallback
│  ├─ logging_setup.py    # JSON-lines rotating logs, credential redaction
│  ├─ control_plane.py    # client for /api/vm/* (CF Access headers, 30s floor)
│  ├─ queue_consumer.py   # Cloudflare Queues HTTP pull + ack/retry
│  ├─ checkpoint.py       # opaque resume state (survives reboot)
│  ├─ ledger.py           # local SQLite map source item -> destination item
│  ├─ job_context.py      # per-job deps + batched progress/item writes
│  ├─ graph/
│  │  ├─ client.py        # token-injecting HTTP client, Retry-After, typed errors
│  │  ├─ throttle.py      # concurrency semaphores + adaptive governor
│  │  └─ errors.py        # AuthExpired/PermissionRevoked/QuotaExceeded/...
│  ├─ exchange/
│  │  ├─ exporter.py      # exportItems (20/batch)
│  │  ├─ importer.py      # createImportSession + upload
│  │  └─ migrator.py      # folder/item delta orchestration, skip-and-log
│  ├─ onedrive/
│  │  ├─ migrator.py      # delta copy, streamed upload sessions, resume
│  │  └─ naming.py        # SharePoint name / path-length remediation
│  ├─ worker.py           # main async loop + graceful shutdown
│  └─ __main__.py         # entrypoint (entrashift-engine)
└─ tests/                 # pytest; Graph, Worker and Queue APIs faked with
                          # httpx.MockTransport (fakes.py), no network calls
```

## Run (development)

> Do **not** run installs or dev servers as part of automated setup — the
> commands below are for a human operator on a dev box or the VM.

```bash
cd engine
python -m venv .venv && . .venv/bin/activate      # (Windows: .venv\Scripts\activate)
pip install -e '.[dev]'          # add ',azure' on the VM for Key Vault support
cp .env.example .env             # fill in dev values; NEVER commit .env

# lint / type-check / test
ruff check .
mypy entrashift_engine
pytest

# run the engine
entrashift-engine                # or: python -m entrashift_engine
```

## Run (Azure VM, production-shaped)

1. Provision the VM with a **system-assigned managed identity** and grant it
   `get` on the Key Vault secrets `cf-access-client-id`,
   `cf-access-client-secret`, `cf-queue-api-token`.
2. Install with the Azure extra: `pip install -e '.[azure]'`.
3. Set `ENTRASHIFT_SECRETS_PROVIDER=keyvault` and `ENTRASHIFT_KEY_VAULT_URL=...`
   (plus the control-plane / queue ids) via the environment or a systemd unit —
   **no secrets on disk**.
4. Run under a supervisor (systemd) that delivers **SIGTERM** on stop; the
   engine stops at the next item boundary (cutting long backoff waits short),
   flushes item logs and the checkpoint, releases the queue lease and exits.
   The job is redelivered straight away and resumes from the checkpoint and
   ledger. Give the unit a stop timeout of at least `http_timeout_sec` plus a
   minute so an in-flight upload chunk can finish.
5. Put `ENTRASHIFT_STATE_DIR` on the VM's persistent data disk.

## Deployment gate

Deploying this engine against a real tenant requires the IT/security review
gate in [`../docs/deployment.md`](../docs/deployment.md#11-security-review-gate) to have passed. Flag an
IT/security review before connecting to production.
