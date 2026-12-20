# EntraShift

Custom **Tenant-to-Tenant (M365 → M365) migration tool**. Securely connects a source and
destination Microsoft 365 tenant, discovers/maps users, and migrates Exchange Online and
OneDrive for Business workloads.
<img width="2560" height="1279" alt="msedge_1P369MtfSw" src="https://github.com/user-attachments/assets/48768af6-15bb-4dd7-8e3d-d8da11756d18" />

---

## Architecture

The control plane (light, edge) is decoupled from the migration engine (heavy, persistent) to
avoid serverless timeout/CPU limits and to keep all Cloudflare usage inside the **Free Tier**.

```
[ Engineer Browser ] --Entra ID SSO (MSP tenant)--> ( Cloudflare Worker: UI/API )
                                                          |            |
                                                    [ D1: state,   [ Queues:
                                                      mappings,      job dispatch ]
                                                      audit log ]        |
                                                          ^              | (HTTP pull,
                                     (progress/checkpoints,|             |  scoped API token)
                                      Access service token)              v
[ Source Tenant ] <== Graph export ==  [ Azure VM Engine ]  == Graph import ==> [ Dest Tenant ]
                                        (creds: Azure Key Vault)
```

| Layer | Tech | Directory | Responsibility |
| :--- | :--- | :--- | :--- |
| **Control plane / Worker** | TypeScript · Hono · Cloudflare Workers | [`worker/`](./worker) | Web UI/API, Entra SSO, secret envelope encryption, D1 state, Queue dispatch, VM auth, free-tier budget governor, daily maintenance cron |
| **Web UI** | React · Vite · TypeScript | [`web/`](./web) | The 9 admin console screens; design system; built to static assets served by the Worker |
| **Migration engine / Compute** | Python · Microsoft Graph | [`engine/`](./engine) | Persistent worker service on an Azure VM: pulls jobs, exports/imports mail + files, throttling/backoff, checkpointing, local item ledger for exact resume |
| **Shared contract** | TypeScript + Markdown | [`shared/`](./shared) | Job/status/workload enums and the Worker↔Engine API contract both sides implement |
| **Database** | SQL (D1) | [`worker/migrations/`](./worker/migrations) | D1 schema migrations (job state, mappings, audit log, budget counters) |
| **Docs & scripts** | Markdown · PowerShell | [`docs/`](./docs) | App Registration setup, deployment + upgrades, security model, RBAC scoping |

### Why the split matters (`compute` vs `worker`)

- **The Worker never does heavy lifting.** No mailbox/file bytes flow through it. It holds state,
  dispatches one small queue message per user+workload, and hands the VM short-lived Graph tokens.
- **The Engine never holds long-lived secrets.** Tenant client secrets live only in the Worker
  (envelope-encrypted in D1, decrypted transiently in memory). The Engine requests short-lived
  Graph access tokens from the Worker over an authenticated channel.
- **All progress flows through D1, never back through Queues** — Queues carries dispatch only, to
  stay inside the 10k-ops/day free-tier budget.

See [`shared/api-spec.md`](./shared/api-spec.md) for the exact contract and
[`branding-guidelines.md`](./branding-guidelines.md) for the design system. References such as
"SoW §1" in the code and docs point to the project's scope-of-work document, which is kept outside
this repository.

## Repository layout

```
.
├─ worker/          # Cloudflare Worker control plane (TypeScript)
│  ├─ src/          #   auth, crypto, db, routes, middleware, cron
│  ├─ migrations/   #   D1 SQL schema (append-only, numbered)
│  └─ test/         #   Vitest inside workerd with a real local D1
├─ web/             # React + Vite SPA (design system + 9 screens, Vitest tests)
├─ engine/          # Python migration engine (Azure VM) + pytest suite
├─ shared/          # Worker↔Engine contract (TS types + API spec)
├─ docs/            # App Reg setup, deployment + upgrades, security model, scripts
├─ .github/         # CI workflow + Dependabot
└─ branding-guidelines.md
```

## Getting started

Each app has its own README with setup and run instructions:

- [`worker/README.md`](./worker/README.md) — **local development** (run `wrangler dev` from `worker/`), deploy the control plane, bind D1/Queues, set secrets
- [`web/README.md`](./web/README.md) — build the UI
- [`engine/README.md`](./engine/README.md) — run the migration engine on the Azure VM
- [`docs/deployment.md`](./docs/deployment.md) — end-to-end deployment, the security review gate,
  and **upgrading an existing deployment**
- [`docs/app-registrations.md`](./docs/app-registrations.md) — the three Entra ID app registrations
  and their least-privilege permissions
- [`docs/security.md`](./docs/security.md) — security model and secret handling

## Tests

Each part has its own suite; none of them contacts Microsoft or Cloudflare (Graph, Entra, Access
and the Queues API are faked). CI runs all three on every push and pull request
([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)).

| Part | Run from | Commands | What it uses |
| :--- | :--- | :--- | :--- |
| Worker | `worker/` | `npm ci` · `npm run typecheck` · `npm test` | Vitest inside workerd (`@cloudflare/vitest-plugin`) with a real local D1 and all migrations applied |
| Web UI | `web/` | `npm ci` · `npm run typecheck` · `npm test` · `npm run build` | Vitest + React Testing Library (jsdom); the API client is mocked |
| Engine | `engine/` | `pip install -e ".[dev]"` · `ruff check .` · `mypy entrashift_engine` · `pytest` | pytest with `httpx.MockTransport` fakes; Python 3.11+ |

<img width="2560" height="1279" alt="msedge_Ubw5Dc9Grn" src="https://github.com/user-attachments/assets/dbdc609b-c3c3-48c0-a401-e2f6209d244b" />


## Security posture (summary)

- No global admin credentials, ever. Access is via Entra ID **App Registrations with
  application permissions + admin consent**, scoped least-privilege (see SoW §1 and
  [`docs/app-registrations.md`](./docs/app-registrations.md)).
- Tenant client secrets are **AES-256-GCM envelope-encrypted** under a master key held only as a
  Cloudflare Worker Secret, and each ciphertext is bound to its own row; only ciphertext is stored
  in D1; secrets are never returned to the browser and never logged.
- Web UI gated by Entra ID SSO (OIDC Authorization Code + PKCE), restricted to an MSP security
  group; server-side `__Host-` HttpOnly/Secure/SameSite=Strict sessions, CSRF tokens plus
  same-origin checks on every change, and security headers on Worker responses.
- The engine's API accepts only a Cloudflare Access **service token**; the engine never holds a
  tenant secret, only short-lived Graph tokens.

Full detail: [`docs/security.md`](./docs/security.md).
- EWS is **not used** (disabled by Microsoft from Oct 2026) — Exchange runs on the Graph mailbox
  import/export APIs.
