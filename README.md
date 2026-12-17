# OpenRMM — BuiltNetwork RMM

Windows-first remote monitoring and management, built around two ideas:

1. **Speed:** press Run in the browser and PowerShell is already executing on the endpoint. The agent holds a persistent WebSocket; no polling queue sits in the hot path.
2. **One software lifecycle:** install and update are the same policy/reconciler. If RMM deployed it, RMM keeps it current.

> **Current status — Milestone 1 is live.** Production console: **https://rmm.builtnetworks.com** (first-run admin setup is still open). The first vertical slice works end to end: admin bootstrap, Better Auth sessions, workspace tenancy, enrollment tokens, Go Windows agent, persistent realtime command channel, PowerShell execution with live output, exit codes, timeouts, and latency telemetry. Software deployment, monitoring/log ingestion, email alerts, the Windows service/MSI, and remote-desktop integration are next (see [Roadmap](#roadmap)).

## What works today

- **Console** — TanStack Start + React on Cloudflare Workers at `apps/web`, branded for builtnetwork.com.
- **Auth & tenancy** — Better Auth email/password with the organization plugin. The first account becomes the full admin; public sign-up closes afterwards. Every app row carries `tenant_id`.
- **Enrollment** — generate a one-time token in **Devices → Enroll device**; the agent exchanges it for a device id + secret.
- **Realtime gateway** — a Durable Object holds each agent's control WebSocket and console subscriptions. Commands are pushed directly; output, acks, and exit events stream back live.
- **Go Windows agent** — `rmm-agent enroll`, `run`, `status`. Uses PowerShell 7 (`pwsh`) by default and falls back to Windows PowerShell 5.1 when 7 is not installed. Explicit 5.1 selection is supported. Scripts run as the agent's account (LocalSystem when installed as a service), with a timeout, process-tree termination, and a 256 KiB output cap.
- **Timing** — every job records created → dispatched → received → started → completed timestamps. The device page shows push, ack, total time-to-start, run time, and exit code. In the local E2E run, time-to-start was **446–465 ms** (cold PowerShell start, no warm pool yet).
- **Tests** — protocol schemas, gateway ticket crypto, console formatters, Go executor tests (auto engine, explicit 5.1, non-zero exit, timeout/kill), plus a Playwright E2E script that drives the real UI and real Go agent.

## Quick start (local)

Tested with Node 26, pnpm 12, Go 1.27, Chrome on Windows 11.

Prerequisites: Node 22+, pnpm 12+, Go 1.24+, Git. Chrome or Edge is needed only for the E2E script.

```powershell
pnpm install

# Local secrets: copy the example and replace both secret values
Copy-Item apps\web\.dev.vars.example apps\web\.dev.vars
#   BETTER_AUTH_SECRET=<32+ random bytes>
#   REALTIME_TICKET_SECRET=<different 32+ random bytes>
#   BETTER_AUTH_URL=http://localhost:3000

# Create the local D1 schema
pnpm db:migrate:local

# Start the console + agent gateway on http://localhost:3000
pnpm dev
```

Open <http://localhost:3000>. On a fresh local database, create the first admin account, name the workspace, and you land on the overview.

The production console follows the same flow at <https://rmm.builtnetworks.com>; first-run setup is still open there and is reserved for you.

### Connect the Windows agent

```powershell
pnpm agent:build

# In the console: Devices → Enroll device → Generate enrollment token
.\agent\bin\rmm-agent.exe enroll --server http://localhost:3000 --token rmm_enr_... --name "My PC" --state-dir .\.local\agent
.\agent\bin\rmm-agent.exe run --server http://localhost:3000 --state-dir .\.local\agent
```

The agent appears online in **Devices** within a few seconds. Open it, type a PowerShell command, and press **Run command** (or `Ctrl+Enter`).

Without `--state-dir`, the identity is stored at `C:\ProgramData\BuiltNetwork\RMM\identity.json` (requires the permissions to write there).

## Tests

```powershell
pnpm test            # protocol schemas + console unit tests
pnpm typecheck       # protocol + web TypeScript
pnpm agent:test      # Go agent tests (PowerShell execution on Windows)
pnpm build           # production bundle for the Worker

# Browser E2E (needs a running dev server, built agent binary, Chrome/Edge)
pnpm e2e
```

`pnpm e2e` creates (or signs in with) `admin@builtnetwork.test` / `E2E-Strong-Passphrase-2026!` in the local database, issues an enrollment token, enrolls and starts the real agent, runs two PowerShell commands through the UI, asserts output/exit codes/latency, and writes screenshots to `artifacts/`.

To reset local state for a clean first-run flow, stop the dev server and remove `apps/web/.wrangler/state`, then re-run `pnpm db:migrate:local`. Never use the E2E credentials outside local development.

## Repository layout

```text
apps/web/                  TanStack Start console + Cloudflare Worker
  src/server.ts            Custom Worker entry: /agent/v1/*, /realtime/connect, TanStack
  src/server/gateway/      Agent API, Gateway Durable Object, HMAC tickets, crypto helpers
  src/server/functions/    Authenticated server functions (devices, jobs, workspace)
  src/db/                  Drizzle schema (Better Auth + app tables) and migrations
  src/routes/              Login, setup, overview, devices, device command console
  src/lib/                 Auth client, formatters, realtime WebSocket hook
packages/protocol/         Zod message + HTTP schemas shared by console/gateway
agent/                     Go Windows agent (enroll/run/status, executor, protocol, state)
scripts/e2e.mjs            Playwright-core end-to-end test
docs/architecture.md       Architecture decisions, protocol, data model, roadmap
```

## Architecture at a glance

```text
Browser console ──WSS──► Gateway Durable Object ◄──persistent WSS── Go agent
   (TanStack Start)          │   (presence, jobs, live events)          │
                             │                                          ├─ PowerShell 7 executor (auto)
                             ▼                                          └─ Windows PowerShell 5.1 fallback
                       D1 (control data) + HMAC console tickets
```

- **One Cloudflare Worker** hosts the console, Better Auth, API routes, the gateway Durable Object, and the Worker entrypoint. For a solo developer and 20–300 endpoints this is the simplest deployable unit; modules are separated so the agent gateway can become its own Worker/service later.
- **D1** stores auth tables, organizations (tenants), members, devices, enrollment tokens, jobs, and audit events. Job output is stored on the job row (capped at 256 KiB, with full streaming to the console).
- **Durable Object** is the source of truth for live agent presence and routes all realtime frames. It is deliberately not the durable store for jobs.
- **Agent authentication** is currently a per-device secret (`Authorization: Bearer <deviceId>.<secret>`) sent over HTTPS/WSS and stored hashed in D1. Server-signed jobs and device keypairs are the next security milestone.
- **Console realtime** uses short-lived HMAC tickets minted by an authenticated server function; tickets are verified before the WebSocket upgrade reaches the Durable Object.

See [docs/architecture.md](docs/architecture.md) for the software lifecycle design, event profile, decisions, and roadmap.

## Deployment

**Live production:** <https://rmm.builtnetworks.com>

- Worker: `openrmm` (single Worker hosting TanStack Start, Better Auth, agent API, and the `Gateway` Durable Object).
- Database: D1 `openrmm-db` (id in `apps/web/wrangler.jsonc`), migrated with `pnpm db:migrate:remote`.
- Custom domain: `rmm.builtnetworks.com` (zone `builtnetworks.com`); canonical origin only, workers.dev is disabled.
- Secrets set in Cloudflare (never in the repo): `BETTER_AUTH_SECRET`, `REALTIME_TICKET_SECRET`, `BETTER_AUTH_URL=https://rmm.builtnetworks.com`.

To ship an update:

```powershell
pnpm test
pnpm typecheck
pnpm build
pnpm deploy                       # builds apps/web and runs wrangler deploy
# If the schema changed first:
pnpm db:migrate:remote
```

`wrangler.jsonc` still keeps local development values separate in `.dev.vars`; production values are only in Cloudflare secrets. The repo name is `openrmm`; the product UI is branded BuiltNetwork RMM. No license file has been chosen yet.

## Security notes / current limitations

- PowerShell runs as the agent's process identity. In a terminal that is your user; the eventual service install uses **LocalSystem**. Commands are powerful—treat the console as remote code execution.
- Jobs are pushed over an authenticated agent socket, but the job payload is not yet individually signed by the server. Planned: Ed25519 device identity, signed jobs, signed agent updates, one-time enrollment with optional approval.
- The agent secret is stored in an ACL-restricted JSON file (`identity.json`). Windows DPAPI/CNG protection is planned.
- The first account closes public sign-up, but there is no invitation or role-management UI yet (Better Auth organization/RBAC tables are already in the schema).
- The gateway is a single `global` Durable Object; sharding by region/tenant comes when the fleet grows.
- PowerShell 7 is used if present but is **not installed automatically yet**. That lands with the software lifecycle engine.
- The agent runs as a console process for now; Windows service registration, MSI packaging, auto-update, and installer signing are pending.
- Linux/macOS agents and Bash exist in the protocol/UI scaffolding but are not built or tested yet.

## Roadmap

1. **Software lifecycle (next):** app recipes/catalog (Chrome Enterprise, Firefox ESR, custom MSI/EXE), desired-state policies, direct R2/CDN downloads with hash verification, progress/state reporting, automatic updates, and PowerShell 7 auto-install through the same pipeline. ArtCraft packaging specifics are deferred.
2. **Scripts & schedules:** versioned script repository, approved revisions, scheduled and alert-triggered runs, a true interactive terminal session.
3. **Monitoring & events:** CPU/memory/disk metrics over 30–60s intervals, curated Windows event profile with correlation rules, offline detection, email alerts with dedupe/cooldowns, Analytics Engine for recent metrics and R2 for archives.
4. **Agent production hardening:** Windows service, MSI, code signing, signed auto-update, DPAPI secret storage, warm PowerShell runspace pool, Server Core support.
5. **Tenancy & identity:** invitation flow, technician/viewer roles, 2FA/passkey UI, audit views, rate limits, per-tenant quotas.
6. **Remote desktop:** integrate [`bangsmackpow/managed`](https://github.com/bangsmackpow/managed) (Rust agent, Cloudflare `SessionRoom` DO, Realtime TURN, React viewer) through shared device identity, session tickets, RBAC, and audit.
7. **Later:** Linux (RHEL/Debian) and recent macOS agents, own infrastructure/microservice split, multi-tenant MSP ergonomics, OS patch management, reporting/API integrations.
