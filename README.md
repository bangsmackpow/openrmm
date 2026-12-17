# OpenRMM — BuiltNetwork RMM

Windows-first remote monitoring and management, built around two ideas:

1. **Speed:** press Run in the browser and PowerShell is already executing on the endpoint. The agent holds a persistent WebSocket; no polling queue sits in the hot path.
2. **One software lifecycle:** install and update are the same policy/reconciler. If RMM deployed it, RMM keeps it current.

> **Current status — Milestone 1 is live.** Production console: **https://rmm.builtnetworks.com** (first-run admin setup is still open). Working end to end: admin bootstrap, Better Auth sessions, workspace tenancy, one-time enrollment, hosted one-line Windows installer, automatic bootstrap enrollment, persistent realtime command channel, PowerShell execution with live output, exit codes, timeouts, latency telemetry, and a Windows service that starts at boot. Software deployment, monitoring/event ingestion, email alerts, and remote-desktop integration are next (see [Roadmap](#roadmap)).

## What works today

- **Console** — TanStack Start + React on Cloudflare Workers at `apps/web`, branded for BuiltNetwork.
- **Auth & tenancy** — Better Auth email/password with the organization plugin. The first account becomes the full admin; public sign-up closes afterwards. Every app row carries `tenant_id`.
- **Self-contained enrollment** — generate a one-time token in **Devices → Enroll device**, copy the one-line installer command, and run it in an elevated PowerShell on the endpoint. It downloads `rmm-agent.exe` over HTTPS, verifies its SHA-256 checksum, installs the `OpenRMMAgent` service, enrolls with the token, and deletes the bootstrap file.
- **Windows service** — `OpenRMMAgent` runs under LocalSystem with automatic startup, failure recovery, single-generation log rotation, and clean shutdown. Logs: `C:\ProgramData\OpenRMM\agent.log`.
- **Realtime gateway** — a Durable Object holds each agent's control WebSocket and console subscriptions. Commands are pushed directly; output, acks, and exit events stream back live.
- **Go agent** — PowerShell 7 (`pwsh`) by default, Windows PowerShell 5.1 fallback, explicit 5.1 selection, timeout with process-tree termination, 256 KiB output cap, reconnect with jittered backoff, buffered exit frames, duplicate-job protection.
- **Timing** — every job records created → dispatched → received → started → completed. The device page shows push, ack, total time-to-start, run time, and exit code. Cold-start time-to-start has measured 446 ms–1.09 s; a warm runspace pool is still planned.
- **Tests** — protocol schemas, gateway ticket crypto, console formatters, Go executor tests (auto engine, explicit 5.1, non-zero exit, timeout/kill, bootstrap state), and a Playwright E2E script that drives the real UI and the staged agent binary.

## Quick start (local)

Tested with Node 26, pnpm 12, Go 1.27, Chrome on Windows 11.

Prerequisites: Node 22+, pnpm 12+, Go 1.26+, Git. Chrome or Edge is needed only for the E2E script.

```powershell
pnpm install

# Local secrets: copy the example and replace both secret values
Copy-Item apps\web\.dev.vars.example apps\web\.dev.vars
#   BETTER_AUTH_SECRET=<32+ random bytes>
#   REALTIME_TICKET_SECRET=<different 32+ random bytes>
#   BETTER_AUTH_URL=http://localhost:3000

# Create the local D1 schema
pnpm db:migrate:local

# Builds/stages the Windows agent, then starts the console + gateway on http://localhost:3000
pnpm dev
```

Open <http://localhost:3000>. On a fresh local database, create the first admin account, name the workspace, and you land on the overview.

The production console follows the same flow at <https://rmm.builtnetworks.com>; first-run setup is still open there.

### Connecting a Windows endpoint

**Production / normal use:** Devices → Enroll device → Generate enrollment token. Copy the generated command and run it in an **elevated PowerShell** on the endpoint:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm 'https://openrmm.curtislamasters.workers.dev/install.ps1'))) -Server 'https://openrmm.curtislamasters.workers.dev' -Token 'rmm_enr_...'"
```

The endpoint needs outbound HTTPS (443) to the agent origin above. The device appears **Online** in Devices within a few seconds and reconnects automatically after reboots.

The console stays at `https://rmm.builtnetworks.com`, but installers, downloads, agent enrollment/WebSockets, and the console's realtime WebSocket use `https://openrmm.curtislamasters.workers.dev`. The `builtnetworks.com` zone has **Bot Fight Mode** enabled, which issues managed challenges to PowerShell and other non-browser clients; the workers.dev origin is not subject to that zone rule. The console generates the correct one-line command automatically.

**Manual / development enrollment** (no service install):

```powershell
pnpm stage:agent

# In the console: Devices → Enroll device → Generate enrollment token
.\apps\web\public\download\rmm-agent.exe enroll --server http://localhost:3000 --token rmm_enr_... --name "My PC" --state-dir .\.local\agent
.\apps\web\public\download\rmm-agent.exe run --server http://localhost:3000 --state-dir .\.local\agent
```

Without `--state-dir`, state lives in `C:\ProgramData\OpenRMM\` on Windows.

**Installed-agent management** on an endpoint:

```powershell
Get-Service OpenRMMAgent
Get-Content C:\ProgramData\OpenRMM\agent.log -Tail 30

# Uninstall the service and program; add -Purge to also delete identity and logs
powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm 'https://openrmm.curtislamasters.workers.dev/install.ps1'))) -Uninstall"
```

### Hosted downloads

Served by the Worker from `apps/web/public` (staged fresh on every `pnpm dev` / `pnpm deploy`):

- `/install.ps1` — install, upgrade, and uninstall script
- `/download/rmm-agent.exe` — Windows x64 agent
- `/download/rmm-agent.exe.sha256` — checksum verified by the installer

The current agent build is SHA-256-verified but **not Authenticode-signed** yet; signing requires a Windows code-signing certificate and a signing step in `scripts/stage-agent.mjs`.

## Tests

```powershell
pnpm test            # protocol schemas + console unit tests
pnpm typecheck       # protocol + web TypeScript
pnpm agent:test      # Go agent tests (PowerShell execution, state/bootstrap)
pnpm build           # production bundle for the Worker
pnpm stage:agent     # build + stage rmm-agent.exe and its SHA-256

# Browser E2E (needs a running dev server and Chrome/Edge)
pnpm e2e
```

`pnpm e2e` signs in with (or creates) `admin@builtnetwork.test` / `E2E-Strong-Passphrase-2026!` in the local database, issues an enrollment token, writes the same `bootstrap.json` the installer writes, starts the staged agent, asserts that bootstrap enrollment saves `identity.json` and removes `bootstrap.json`, then runs two PowerShell commands through the UI and checks output, exit codes, and latency. Screenshots go to `artifacts/`.

To reset local state for a clean first-run flow, stop the dev server, remove `apps/web/.wrangler/state`, and run `pnpm db:migrate:local`. Never use the E2E credentials outside local development.

## Repository layout

```text
apps/web/                  TanStack Start console + Cloudflare Worker
  public/install.ps1       Installer/upgrader/uninstaller served at /install.ps1
  public/download/         Generated agent + SHA-256 (gitignored, staged before dev/deploy)
  src/server.ts            Custom Worker entry: /agent/v1/*, /realtime/connect, TanStack
  src/server/gateway/      Agent API, Gateway Durable Object, HMAC tickets, crypto helpers
  src/server/functions/    Authenticated server functions (devices, jobs, workspace)
  src/db/                  Drizzle schema (Better Auth + app tables) and migrations
  src/routes/              Login, setup, overview, devices, device command console
  src/lib/                 Auth client, formatters, realtime WebSocket hook
packages/protocol/         Zod message + HTTP schemas shared by console/gateway
agent/                     Go Windows agent
  cmd/rmm-agent/           CLI, daemon loop, Windows service handler
  internal/executor/       PowerShell 7/5.1 runner, streaming, timeout + tree kill
  internal/agent/          WebSocket client, enrollment, reconnect logic
  internal/state/          identity.json + bootstrap.json persistence
  internal/protocol/       Wire messages (mirrors packages/protocol)
scripts/e2e.mjs            Playwright-core end-to-end test
scripts/stage-agent.mjs    Cross-compile Windows x64 agent into public/download + checksum
docs/architecture.md       Architecture decisions, software lifecycle design, event profile, roadmap
```

## Architecture at a glance

```text
Browser console ──WSS──► Gateway Durable Object ◄──persistent WSS── Go agent (OpenRMMAgent service)
   (TanStack Start)          │   (presence, jobs, live events)          │
                             │                                          ├─ PowerShell 7 executor (auto)
                             ▼                                          └─ Windows PowerShell 5.1 fallback
                       D1 (control data) + HMAC console tickets
```

- **One Cloudflare Worker** hosts the console, Better Auth, API routes, gateway Durable Object, and static assets including `/install.ps1` and the staged agent. Modules are separated so the agent gateway can become its own Worker/service later.
- **D1** stores auth tables, organizations (tenants), members, devices, enrollment tokens, jobs, and audit events. Job output is stored on the job row (256 KiB cap).
- **Durable Object** is the source of truth for live agent presence and routes realtime frames. It is not the durable store for jobs.
- **Enrollment flow:** installer writes `C:\ProgramData\OpenRMM\bootstrap.json` (server, one-time token, name) and starts the LocalSystem service. On startup the agent exchanges the token via `POST /agent/v1/enroll`, saves `identity.json`, deletes `bootstrap.json`, then connects with `Authorization: Bearer <deviceId>.<secret>` over WSS.
- **State directory permissions:** `install.ps1` restricts `C:\ProgramData\OpenRMM` to SYSTEM and local Administrators with `icacls`.
- **Console realtime** uses five-minute HMAC tickets minted by an authenticated server function and verified before the WebSocket upgrade reaches the Durable Object.

See [docs/architecture.md](docs/architecture.md) for the software lifecycle design, Windows event profile, security decisions, and roadmap.

## Deployment

**Live production:** <https://rmm.builtnetworks.com>

- Worker: `openrmm` (TanStack Start, Better Auth, agent API, gateway DO, and static downloads).
- Database: D1 `openrmm-db` (`afa61831-aafc-4a06-95e0-86499cdc21b7`, ENAM), migrated with `pnpm db:migrate:remote`.
- Custom domain (console): `rmm.builtnetworks.com` in zone `builtnetworks.com`. Preview URLs are disabled.
- Agent/install/realtime origin: `https://openrmm.curtislamasters.workers.dev`, set via Worker var `AGENT_ORIGIN`. The zone's Bot Fight Mode challenges PowerShell/non-browser clients on the custom domain, so machine traffic uses workers.dev; the console stays branded.
- Secrets set in Cloudflare (never in the repo): `BETTER_AUTH_SECRET`, `REALTIME_TICKET_SECRET`, `BETTER_AUTH_URL=https://rmm.builtnetworks.com`.

To ship an update:

```powershell
pnpm test
pnpm typecheck
pnpm agent:test
pnpm deploy                       # stages agent (x64 Windows) + builds + wrangler deploy
# If the schema changed first:
pnpm db:migrate:remote
```

`wrangler.jsonc` uses the production D1 id; local development data is stored separately under `apps/web/.wrangler` and is keyed by that id, so a fresh clone needs `pnpm db:migrate:local` once.

The repo name is `openrmm`; the product UI is branded BuiltNetwork RMM. No license file has been chosen yet.

## Security notes / current limitations

- PowerShell runs as the agent's process identity — **LocalSystem** for the installed service. Treat the console as remote code execution; protect admin credentials and MCP/Cloudflare access accordingly.
- Enrollment tokens are one-time, tenant-scoped, hashed in D1, and valid for 24 hours. The installer writes the token to `bootstrap.json` on a SYSTEM/Administrators-only directory; the service deletes it after a successful enrollment and never logs it. A failed install may leave it behind until expiry — delete `bootstrap.json` when retrying or run the uninstaller with `-Purge`.
- Agent download is checksum-verified against a SHA-256 file served by the same Worker. **Authenticode signing is not configured yet**, so Windows will show an unknown publisher and SmartScreen may warn until a certificate is available.
- Jobs are pushed over an authenticated agent socket, but job payloads are not individually signed yet. Planned: Ed25519 device identity, signed jobs, signed agent updates, optional device approval.
- The device secret is stored in `identity.json` in an ACL-restricted directory. Windows DPAPI/CNG protection and certificate pinning are planned.
- There is no invitation or role-management UI yet (Better Auth organization/RBAC/two-factor tables are already in the schema). First-run signup is single-admin only.
- The gateway is a single `global` Durable Object; sharding by region/tenant comes when the fleet grows.
- PowerShell 7 is used if installed but is **not installed automatically yet**; that lands with the software lifecycle engine.
- No MSI is provided yet — the PowerShell installer is the supported install path. MSI packaging can wrap the same service setup later for GPO/Intune.
- Linux/macOS agents and Bash exist in the protocol/UI scaffolding but are not built or tested yet.

## Roadmap

1. **Software lifecycle (next):** app recipes/catalog (Chrome Enterprise, Firefox ESR, custom MSI/EXE), desired-state policies, direct package downloads with hash verification, progress/state reporting, automatic updates, and PowerShell 7 auto-install through the same pipeline. ArtCraft packaging specifics are deferred.
2. **Scripts & schedules:** versioned script repository, approved revisions, scheduled and alert-triggered runs, a true interactive terminal session.
3. **Monitoring & events:** CPU/memory/disk metrics over 30–60 s intervals, curated Windows event profile with correlation rules, offline detection, email alerts with dedupe/cooldowns, Analytics Engine for recent metrics and R2 for archives.
4. **Agent hardening:** Authenticode signing, MSI packaging, signed auto-update, DPAPI secret storage, warm PowerShell runspace pool, Server Core validation.
5. **Tenancy & identity:** invitation flow, technician/viewer roles, 2FA/passkey UI, audit views, rate limits, per-tenant quotas.
6. **Remote desktop:** integrate [`bangsmackpow/managed`](https://github.com/bangsmackpow/managed) (Rust agent, Cloudflare `SessionRoom` DO, Realtime TURN, React viewer) through shared device identity, session tickets, RBAC, and audit.
7. **Later:** Linux (RHEL/Debian) and recent macOS agents, own infrastructure/microservice split, MSP ergonomics, OS patch management, reporting/API integrations.
