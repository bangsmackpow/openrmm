# Architecture & Decisions

This document records the decisions behind Milestone 1 and the design direction agreed for the next milestones. It should be updated when those decisions change.

## Goals and constraints

| Area | Decision |
| --- | --- |
| Customer | Internal IT and very small MSPs. Start with one tenant and one full-admin tier. Plan for small shops (5–50 seats) and MSPs around 200–300 seats within 12 months. |
| Initial fleet | 20 endpoints. Cloudflare-native is sufficient for this scale; do not add microservices or heavy infrastructure yet. |
| Platform | Windows first: Windows 10 22H2+, Windows 11, Server 2019/2022/2025. Server Core is supported for the agent, scripts, and monitoring, but not GUI software. Linux (RHEL/Debian) and recent macOS (last ~5 years) come later. |
| Language | Go for the agent; TypeScript for console, gateway, auth, and data layer. Bash is Protocol-reserved for the Linux/macOS agent. |
| Latency | Console push → execution start on an online endpoint should be well under one second (p50 target; p95 under one second). Current measured cold-start local path: ~450 ms. If execution cannot start, the console receives a clear failure/acknowledgement rather than silent delay. |
| Scripts | PowerShell 7 (`pwsh`) is the default engine; Windows PowerShell 5.1 is the guaranteed fallback. Explicit 5.1 execution is selectable. No secret parameters in the initial push. |
| Notifications | Email only, sent to a support address. More channels later through an adapter. |
| Installation | PowerShell one-line installer and hosted agent download first. MSI packaging can wrap the same service setup later for GPO/Intune-style deployment. |
| Long-term shape | Cloudflare is the starting platform, not a permanent constraint. Keep service boundaries, the agent protocol, and storage portable enough to move to owned infrastructure and microservices later. |
| Cloudflare products | TanStack Start on Workers; Better Auth; D1; Durable Objects. Analytics Engine, R2, Queues, and Email are for the next slices. |

## Current implementation (Milestone 1)

```text
Browser (TanStack Start console)
   │  HTTPS: Better Auth + server functions
   │  WSS: realtime ticket (HMAC)
   ▼
Cloudflare Worker (apps/web/src/server.ts)
   ├─ /api/auth/*, server functions ──► D1 (Better Auth + app tables)
   ├─ /agent/v1/enroll, /agent/v1/connect
   ├─ /realtime/connect
   └─ static assets: /install.ps1, /download/rmm-agent.exe + .sha256
          │
          ▼
   Gateway Durable Object ("global")
   ├─ agent control sockets (presence, hello, ack, output, exit)
   ├─ console sockets (job.update, job.output, job.exit, device.presence)
   └─ jobs/job state in D1

Go agent (OpenRMMAgent Windows service, LocalSystem)
   ├─ install: public/install.ps1 verifies SHA-256, writes bootstrap.json, registers/starts service
   ├─ bootstrap: one-time token → POST /agent/v1/enroll → identity.json, bootstrap.json removed
   ├─ run: persistent WSS /agent/v1/connect; reconnect with jittered backoff
   └─ executor: pwsh 7 (auto) → Windows PowerShell 5.1 fallback; timeout + tree kill
```

Agent files live in `C:\Program Files\OpenRMM\rmm-agent.exe`; state and logs live in
`C:\ProgramData\OpenRMM\` (`bootstrap.json`, `identity.json`, `agent.log`), ACL-restricted by the
installer to SYSTEM and local Administrators. Service restarts use SCM recovery actions
(5 s / 15 s / 60 s, reset after 24 h).

### Realtime command sequence

1. Admin opens a device page. **Run command** calls the `runCommandFn` server function.
2. Server function resolves the tenant from the Better Auth session, validates the device belongs to the tenant, inserts a `jobs` row (`queued`), then calls `Gateway.dispatchJob` via Durable Object RPC.
3. The Gateway DO finds the device's attached agent socket (if any), marks the job `dispatched`, and sends `{type:"job", protocolVersion, job}`.
4. If the device is offline, the DO returns `delivered:false`; the server marks `delivery_failed` with “Device is offline — command was not queued.” **Interactive commands are never queued.**
5. Agent:
   - verifies protocol version and job identity fields, deduplicates by job id;
   - sends `ack: received`;
   - resolves engine, writes the script to a temp file (UTF-8 BOM for 5.1), spawns `pwsh`/`powershell` hidden;
   - sends `ack: started` with engine and PID;
   - streams `output` frames (non-durable) and finally sends a durable `exit` frame containing exit code, duration, timed-out flag, error, and the complete output (capped at 256 KiB).
6. Gateway DO updates D1 and broadcasts events to all console sockets for the tenant. Only the final exit output is written to D1; live chunks bypass the database.
7. The console page renders latency stages from D1 timestamps: created → dispatched → started → completed, plus exit code.

If the agent's socket drops mid-job, acks/exits are buffered in memory and flushed on reconnect; live output chunks may be dropped, but the final exit carries full output. Jobs are not duplicated because the agent remembers job IDs for 10 minutes. A process restart loses in-flight work.

### Latency observations

- The local E2E runs measured ~4 ms from server insert to dispatch and ~446 ms–1.09 s total from created to process start with a cold `pwsh.exe` spawn on Windows 11 (varies with machine load).
- Cold spawn is currently the largest component. A warm runspace pool is planned for the interactive terminal and high-frequency quick commands, but the one-second target is already met on this machine for short commands.
- **Open question / rule:** the "30–60s" cadence applies to metrics, heartbeat, and update checks—not console command dispatch.

## Data model

All application tables include `tenant_id` (the Better Auth organization id). Cross-tenant checks are performed in the server function/DO layer because D1 has no row-level security.

| Table | Purpose |
| --- | --- |
| `user`, `session`, `account`, `verification`, `organization`, `member`, `invitation`, `twoFactor` | Better Auth core + organization + two-factor plugins. |
| `enrollment_tokens` | One-time, 24-hour tokens; only SHA-256 hashes are stored. Tenant-scoped, created by an admin. |
| `devices` | Tenant device inventory: name, hostname, OS/version, arch, agent version, capabilities JSON, secret hash, last seen. Secrets are never returned by read APIs. |
| `jobs` | Durable command records and full output (256 KiB cap), timestamps, engine used, exit code, duration, error, creator. |
| `audit_events` | Append-only audit metadata: enrollment token creation, workspace creation, command dispatch/failure. |

R2, Queues, and Analytics Engine bindings are intentionally not in `wrangler.jsonc` yet.

## Security model (current)

- **Users:** Better Auth session cookies. First account can sign up only while `user` is empty; afterwards public sign-up is rejected. Workspace creation is a separate `/setup` step and is allowed only while no organization exists.
- **Roles:** member roles `owner`/`admin` are required by `requireAdmin`; only the initial owner is created today. Invitation/SSO/technician tiers are planned.
- **Agents:** enrollment tokens are one-time, hashed, and expire after 24 hours. The installer writes the token into a SYSTEM/Administrators-only `bootstrap.json`; on first start the service exchanges it for a device identity, saves `identity.json`, and deletes the bootstrap file. The device secret is 32 random bytes, shown only at enrollment, stored as SHA-256 in D1, and sent as `Authorization: Bearer <deviceId>.<secret>` over TLS. Compare is constant-time.
- **Installer:** `install.ps1` requires elevation, verifies the downloaded agent against a SHA-256 file from the same origin, stops/recreates the service, preserves an existing identity on upgrades, and supports `-Uninstall [-Purge]`. The binary is not Authenticode-signed yet.
- **Console realtime:** server function mints a five-minute HMAC-SHA256 ticket containing tenant and user ids; `/realtime/connect` verifies it before forwarding to the DO.
- **Hygiene:** unknown/foreign job frames are ignored by the DO after ownership checks; the agent ignores jobs addressed to another device/tenant; hung commands are killed as a process tree.

### Known gaps to close before broader use

- Server-signed job payloads and agent Ed25519 identity (currently the authenticated socket is the trust boundary).
- Windows DPAPI/CNG storage for the device secret.
- Production rate limiting / abuse controls on `/agent/v1/enroll` and auth routes.
- Invitation-based user creation; currently the sign-up hook blocks every user once the first exists.
- 2FA/passkey setup UI (plugin and schema are present).
- Authenticode signing of the hosted agent and signed agent auto-update (SHA-256 download verification is in place; Ed25519 update manifests are planned).
- MSI packaging for GPO/Intune deployment (the PowerShell installer is the current path).
- Per-tenant rate limits and quotas.

## Software lifecycle design (next milestone)

Status: **design only, not implemented.** The goal is one engine for both installation and updates.

### Model

- **Catalog recipe** (app + channel + platform/arch): artifact location, SHA-256, vendor signature policy, silent install/update/uninstall args, detection rule, version source, running-process/close behavior, reboot requirement, provenance (`rmm` or `self`).
- **Desired-state policy:** target devices/groups → app + channel + `latest_approved` or pinned version + update mode + schedule/ring/concurrency. RMM-installed apps are owned and reconciled; pre-existing installations are untouched unless “manage existing” is selected.
- **Reconciler:** agent software manager compares detected version with desired version. Missing → install; older than desired → update; removed/downgraded while managed → restore. Updates are just a newer approved version in the same policy.
- **Self-updating apps:** explicit `app_managed` mode (Chrome/Google Update, Firefox maintenance service, ArtCraft Launcher) where RMM verifies minimum version and relies on/triggers the vendor updater. Do not run RMM and app updaters blindly against the same install.
- **Artifacts:** stored in R2/CDN with immutable content hashes. Agent downloads directly from CDN with resume/range support and bounded concurrency, not through the gateway or Durable Object. If an app was not downloaded from RMM, verify the vendor signature before install.
- **PowerShell 7:** treated as an RMM-managed prerequisite package, installed system-wide via the signed MSI and kept updated through the same engine. The agent keeps working on 5.1 if 7 is unavailable.

### Open items

- ArtCraft distribution details are deferred: public ArtCraft suite vs Launcher vs individual MSI; which apps; signing; mirroring permission; whether the Launcher should own updates.
- Default channels proposed: Chrome Enterprise stable; Firefox ESR. x64 first, ARM64 later.
- Update defaults proposed: auto-update RMM-managed apps to latest approved; no forced browser close or automatic reboot initially; rings/pinning added when needed; rollback is best-effort (vendors often do not support downgrades).
- Custom MSI/EXE upload with admin-supplied recipe comes after built-in apps. winget/Chocolatey adapters are possible for the long tail, not the foundation.

## Windows event profile (planned)

Log ingestion is not wired yet. Proposed default low-noise profile:

| Events | Handling |
| --- | --- |
| Kernel-Power 41, EventLog 6008, BugCheck 1001 | Correlate per boot into one unexpected shutdown/BSOD incident. |
| WHEA-Logger 18 | Immediate critical: uncorrected hardware error. |
| WHEA-Logger 17/19/47 | Correlated: repeated corrected hardware errors or alongside a crash. |
| Disk 7, Disk 11, Ntfs 55 | First occurrence alert on fixed disks: bad block, controller error, corruption. |
| Disk 51, storage-provider 153 | Repeated/correlated; filter provider and ignore removable media. |
| Service Control Manager 7031/7034 | Correlate per service (e.g. 3 in 10 min); immediate only for a short critical-service allowlist. |
| Application Error 1000, WER 1001 | Correlate per application (crash loop). |
| WindowsUpdateClient 20 | Record one; alert on repeated failures for the same update/consecutive failures. |
| Defender 1116, 1117, 5001 | Immediate: malware/action taken; real-time protection disabled. |
| Security 4740, 1102 | Immediate if local audit policy emits them. |
| Security 4625 | Aggregate/threshold only (e.g. 10 in 5 min for one account, 20+ across accounts). |
| System 7045 / Security 4697 | Record only; RMM itself installs services. |
| 1074, 6005, 6006, 7036, 4624, informational | Ignore by default. |

Service stopped, low disk, CPU/memory pressure, pending reboot, and offline status are state/metric checks, not event alerts.

## Remote desktop integration

[`bangsmackpow/managed`](https://github.com/bangsmackpow/managed) already implements an attended Windows remote desktop/data plane:

- Rust `LocalSystem` Windows service (DXGI/GDI capture, SendInput/SendSAS, Winlogon/UAC switching, clipboard, WebRTC DTLS-SRTP + SCTP data channels).
- Cloudflare Worker with short-lived HMAC tokens, Realtime TURN credentials, and a hibernatable `SessionRoom` Durable Object for signaling/audit; React viewer.

Integration direction: keep the screen-sharing data plane separate from the command gateway. Share RMM device identity/enrollment, RBAC, session tickets, and audit. Do not route remote-desktop media through the command Gateway DO. Decide later whether it ships as a companion service or a module inside the OpenRMM agent.

## Future split (own infrastructure / microservices)

When the product outgrows one Worker, natural boundaries are: auth/tenancy, devices/presence, command gateway, scripts/schedules, software catalog/reconciler, telemetry/alerting, notifications, audit. The Go agent speaks a versioned JSON WebSocket protocol independent of Cloudflare, so the gateway can be replaced by a self-hosted Go/container service; D1 can move to Postgres behind repositories; R2 is S3-compatible. Do not split until scaling or compliance forces it.

## Hosting origins (production)

- **Console / auth:** `https://rmm.builtnetworks.com` (custom domain on zone `builtnetworks.com`).
- **Installer, downloads, agent API, realtime WebSocket:** `https://openrmm.curtislamasters.workers.dev`, exposed to the client through the `AGENT_ORIGIN` variable / server functions.

The zone has Bot Fight Mode enabled (`botManagement_get`: `fight_mode: true`), which issues managed challenges to PowerShell, Go, and other non-browser clients. A WAF skip rule cannot reliably bypass Bot Fight Mode, so machine traffic uses the Worker's workers.dev hostname while the browser console remains on the branded domain. If the zone later moves to a plan/configuration that allows skip rules for bot management (or the app gets its own zone), `AGENT_ORIGIN` can point at a branded hostname; install commands and the realtime hook read it from the server, so no agent code changes are needed.
