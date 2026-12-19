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
| Cloudflare products | TanStack Start on Workers; Better Auth; D1; Durable Objects (`Gateway` + per-session `RemoteSession`); R2 (`openrmm-output` for large job output); Email Service `send_email` binding (`EMAIL`). Analytics Engine and Queues are future scale-offload options. |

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
6. Gateway DO updates D1 and broadcasts events to all console sockets for the tenant. The `jobs` row stores at most a 16 KiB preview; larger final outputs are written to R2 (`OUTPUTS` bucket `openrmm-output`) and loaded on demand from the console. Live chunks bypass the database.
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
| `enrollment_tokens` | 24-hour tokens; only SHA-256 hashes are stored. Tenant-scoped, created by an admin; `max_uses` (1 single-use, 0 unlimited, >1 limited), `use_count`, `revoked_at`. |
| `devices` | Tenant device inventory: name, hostname, OS/version, arch, agent version, capabilities JSON, secret hash, LAN IPv4 (agent 0.6.0+), WAN IPv4 + observed time (from `CF-Connecting-IP`), optional `site_id`, last seen. Secrets are never returned by read APIs. |
| `sites`, `device_notes` | Workspace-scoped sites; per-device operator notes encrypted at rest (AES-GCM with `DATA_ENCRYPTION_KEY`). |
| `device_groups`, `device_group_memberships` | Custom static/smart groups and explicit membership rows. Predefined OS groups are code-defined from OS/build/caption. |
| `software_releases`, `device_software` | Latest known release per catalog app; desired/observed software state per device keyed by `(device_id, app_id)` with `source` (`manual`/`policy`/`auto`) so policy reconciliation never removes manual or auto-install rows. |
| `software_policies` | Persistent software deployment rules: app, target type (`all`/`site`/`group`/`device`), target id, enabled, creator/timestamps. |
| `jobs` | Durable command records and a 16 KiB output preview + optional `output_r2_key` for full output in R2, timestamps, engine used, exit code, duration, error, creator, `cancel_requested_at`. Statuses include `cancelling` and `cancelled`. |
| `custom_scripts` | Workspace-shared scripts saved from the Scripts page (name unique per tenant, description, script, engine, timeout, creator). Built-in runbooks live in `apps/web/src/server/scripts/builtins.ts`. |
| `device_patch_status` | Latest Windows Update inventory per device: state/error, last successful scan, source, OS caption/build, reboot required/scheduled restart time, missing counts (total/security/critical/drivers/other), capped missing JSON (with per-update server-side `firstSeenAt` for policy deferral), recent installed hotfixes. |
| `patch_operations` | Scheduled and active patch install operations: tenant/device, requester (including `system:patch-policy`), status (`scheduled`/`waiting`/`queued`/`dispatched`/`running`/`cancelling`/terminal), UTC `scheduled_for`, reboot mode (`never`/`if_required`), hydrated target JSON, stage/progress/message/error, per-update results JSON, timestamps. One active/scheduled operation per device is enforced in the server function. |
| `patch_policies` | Persistent automatic patch rules: target type/id, enabled, precedence, deferral days, update scope (`security_critical`/`all_non_driver`), reboot mode, creator/timestamps. |
| `remote_sessions` | On-demand VNC session lifecycle: tenant/device/operator, status (`requested`, `starting`, `active`, `ended`, `expired`, `failed`), hashed server token, expiry, started/ended timestamps and reason. |
| `device_health` | One latest health sample per device (heartbeat overwrite; read by Monitoring). |
| `metric_rollups` | Agent-computed 5-minute aggregates keyed by `(device_id, bucket_start)`; retention 30 days. |
| `monitoring_policies` | Per-tenant monitoring policy JSON + revision; absent rows fall back to protocol defaults. |
| `alerts` | Current alert state per device/rule fingerprint, including optional `evidence_json` from edge transitions. |
| `alert_counters` | Legacy server-side CPU/memory streak counters (used for older agents that send raw samples). |
| `audit_events` | Append-only audit metadata: enrollment token creation, workspace creation, command dispatch/failure. |

R2 is wired for large job output (`OUTPUTS`). Queues and Analytics Engine bindings are intentionally not in `wrangler.jsonc` yet.

## Security model (current)

- **Users:** Better Auth email/password sessions. The first account bootstraps the owner; afterwards public sign-up is rejected unless the email has a pending workspace invitation. Invitation links are one-time, 7-day tokens accepted by the matching email; admins can revoke pending invitations. Users can hold memberships in multiple organizations and switch the active workspace; `getAppContext` resolves the active organization from the session (falling back to the first membership) and every server function/DO scopes by that tenant id.
- **Roles:** `owner` and `admin` can manage members, roles, invitations, workspace name, and enrollment tokens; `member` (labelled Technician) can operate devices, software, scripts, patches, monitoring, terminal, and remote access. Better Auth's organization permission checks protect member role changes/removal and the last owner. Audit events record workspace create/rename/switch, member invite/accept/role change/remove, enrollment tokens, jobs, software, patches, terminal and remote sessions.
- **Agents:** enrollment tokens are hashed, tenant-scoped, expire after 24 hours, and are single-use (`max_uses=1`) by default. Reusable tokens (`max_uses=0` unlimited or `>1` limited) can be generated for multi-endpoint scripts; they are claimed atomically with a conditional `UPDATE ... RETURNING`, remain visible in the active-token list with usage counts until exhausted/expired/revoked, and can be revoked. Each enrollment still issues a unique device identity. The installer writes the token into a SYSTEM/Administrators-only `bootstrap.json`; on first start the service exchanges it for a device identity, saves `identity.json`, and deletes the bootstrap file. The device secret is 32 random bytes, shown only at enrollment, stored as SHA-256 in D1, and sent as `Authorization: Bearer <deviceId>.<secret>` over TLS. Compare is constant-time.
- **Installer:** `install.ps1` requires elevation, verifies the downloaded agent against a SHA-256 file from the same origin, stops/recreates the service, preserves an existing identity on upgrades, and supports `-Uninstall [-Purge]`. The binary is not Authenticode-signed yet.
- **Agent auto-update:** the installed Windows service (v0.5.0+) polls `/download/rmm-agent.json` every 6 hours with a 1–6 minute startup delay, downloads `/download/rmm-agent.exe?sha256=…` when the manifest version is newer, verifies SHA-256 and the staged binary's `version` output, then launches the staged binary as a detached `apply-update` helper and stops the service. The helper waits for the old process to exit, renames the installed exe to `.old`, moves the staged exe into place, starts `OpenRMMAgent`, and rolls back to `.old` if the service does not reach Running; it logs to `C:\ProgramData\OpenRMM\update.log`. Auto-update is disabled for console/E2E runs. The manifest and binary are trusted over HTTPS + SHA-256 until Authenticode signing and signed manifests are added.
- **Console realtime:** server function mints a five-minute HMAC-SHA256 ticket containing tenant and user ids; `/realtime/connect` verifies it before forwarding to the DO.
- **Remote access:** sessions are created only by an authenticated admin via `startRemoteSessionFn` for an online device; the server token is hashed in D1, the viewer ticket is a short-lived HMAC ticket bound to session/tenant/operator, and the `RemoteSession` DO accepts one server + one viewer socket, buffers at most 256 KiB before the viewer attaches, closes both sides on disconnect/expiry, and is addressed by session id. GoVNCServer is launched only for a session, runs in the active session with a duplicate of the agent's LocalSystem token assigned to that session via `TokenSessionId` (CreateProcessAsUser for the LocalSystem service; console agent mode runs directly), opens no listening port, and is killed on viewer disconnect, operator end, agent disconnect, or session expiry (30-minute default, 120 max). Its capture worker and input thread follow the current input desktop (`Default`/`Winlogon`) so lock screen and UAC prompts are visible and controllable. Input is queued to a dedicated MTA thread that calls `SetThreadDesktop` and injects with `SendInput` (plain typing uses `KEYEVENTF_UNICODE`, plus Unicode keysyms); Ctrl+Alt+Del is intercepted and signaled to the agent's Session-0 SAS listener (`Global\OpenRMM-GoVNC-SAS`, SYSTEM-only DACL), which calls `SendSAS(FALSE)` and temporarily enables the `SoftwareSASGeneration` Services bit for active VNC sessions, restoring the prior policy after the last session ends (agent 0.10.3+). Clipboard sync runs on a separate STA thread pinned to Default and is paused when the input desktop is not `Default` or the foreground window is `LockApp.exe`/`LogonUI.exe`. Early GoVNCServer exits report their log's `fatal:` reason back to the portal. RFB security type None is used inside the authenticated TLS WebSocket tunnel and no endpoint consent prompt is shown in v1.
- **Windows patch management:** `startPatchInstallFn`/`schedulePatchInstallFn` validate the device belongs to the tenant, require a successful scan, hydrate targets from the device's stored missing-update list (so arbitrary UpdateIDs cannot be injected), and enforce at most one scheduled/active operation per device. Install-now requires the device online; schedules are stored as UTC and dispatched by the minute cron `runPatchTick` via the Gateway DO, with a 30-minute offline retry grace before `missed`. Scan uploads at `POST /agent/v1/patches` use device credentials and are validated with the shared Zod schema; failed scans keep the previous inventory, successful scans preserve each update's `firstSeenAt`. Admin-only patch policy CRUD (`patch_policies`) targets devices/sites/groups/all, and the minute cron `runPatchPolicyTick` computes each device's highest-precedence matching enabled policy and dispatches eligible missing updates (never drivers, after deferral) on online devices via normal `patch_operations` rows with a six-hour per-device cooldown. Reboot requests/cancels are sent only to the connected agent, update `reboot_scheduled_at`, and are audited. The embedded PowerShell scripts run as LocalSystem only through the authenticated agent control socket and honor existing WSUS/Windows Update policies.
- **Interactive terminal:** `startTerminalFn` (admin-only) verifies the device is online and mints a short-lived HMAC ticket with scope `terminal` bound to terminal/device/tenant/operator/engine. `/terminal/connect?ticket=…` verifies the ticket and forwards the WebSocket to the Gateway DO as a `terminal` attachment; the DO sends `terminal_open` to the matching agent control socket, routes `terminal_input` / `terminal_interrupt` / `terminal_close` frames, and relays `terminal_opened` / `terminal_output` / `terminal_exit` only to the terminal socket whose tenant/device/terminal id match. The agent's `terminal.Manager` spawns `pwsh`/`powershell` as a LocalSystem child with piped stdio (`-NoExit -Command <init>` so stdin stays an interactive REPL with prefs applied), strips ANSI statefully, kills the process tree on close/interrupt/control disconnect, and reports exit codes. Terminal sessions are ephemeral (no D1 table); audit events record session starts. Requires agent 0.8.0+.
- **Hygiene:** unknown/foreign job frames are ignored by the DO after ownership checks; the agent ignores jobs addressed to another device/tenant; hung commands are killed as a process tree.
- **Job cancellation:** the device console and Scripts page call `cancelJobFn` → Gateway DO `cancelJob(tenantId, jobId)` → `cancel` frame to the connected agent. Agent 0.6.0+ tracks active job contexts and kills the process tree; its exit frame carries `canceled: true` and D1 records `cancelled`. Jobs not yet started are canceled directly. The minute cron reconciles stale active jobs (`timed_out` after timeout + 2 min grace; unacknowledged `cancelling` becomes `failed` after 90 s). Older agents ignore the cancel frame; their jobs are reconciled by the sweep.
- **Addresses:** LAN IPv4 comes from the agent (default-route source via UDP route lookup, fallback active non-loopback adapter; excludes loopback/APIPA/multicast). WAN IPv4 is captured from `CF-Connecting-IP` at enrollment, agent connect, and telemetry only when changed. Devices table shows LAN; device detail shows LAN and public IP.

### Known gaps to close before broader use

- Server-signed job payloads and agent Ed25519 identity (currently the authenticated socket is the trust boundary).
- Windows DPAPI/CNG storage for the device secret.
- Production rate limiting / abuse controls on `/agent/v1/enroll` and auth routes (Cloudflare WAF or a D1-backed limiter).
- Email verification and password reset (invite links currently gate new account creation; a pending invitation's email can be signed up before the invitee accepts).
- 2FA/passkey authenticator setup UI (plugin and schema are present).
- Authenticode signing of the hosted agent and signed agent auto-update (SHA-256 download verification is in place; Ed25519 update manifests are planned).
- MSI packaging for GPO/Intune deployment (the PowerShell installer is the current path).
- Per-tenant rate limits and quotas.
- Email delivery for workspace invitations (currently copy-link only).
- CSP and end-to-end encryption inside the remote relay tunnel (RFB currently relies on the TLS WebSocket tunnel).

## Software lifecycle (v1 implemented)

Status: **v1 is implemented and deployed.** Built-in apps are Chrome stable (x64 MSI), Firefox ESR (x64 MSI), and PowerShell 7 (stable x64 ZIP, auto-installed on every endpoint).

### How v1 works

- **Catalog:** static definitions in `apps/web/src/server/software/catalog.ts` plus latest releases in `software_releases`. Vendor feeds are refreshed on the Software page and by a Worker cron every six hours: Chrome versionhistory API, Mozilla `firefox_versions.json` + `firefox-esr-msi-latest-ssl` redirect, GitHub latest PowerShell release.
- **Desired state:** `device_software` rows mean “this app is deployed to this device at its latest catalog version,” with `source` recording `manual`, `policy`, or `auto`. Manual deploys upsert rows with `source='manual'` and call the Gateway DO `refreshAllSoftware()`; on every agent `hello` the DO ensures PowerShell 7 is desired (`source='auto'`), retargets all rows to latest releases, and pushes a `{type:"software", apps:[…]}` manifest.
- **Software policies:** `software_policies` rows target all devices, a site, a group (static, smart, or predefined OS), or a device. `reconcileSoftwarePolicies` computes the union of matching device/app pairs from enabled policies using live site assignment and group evaluation, inserts `source='policy'` rows, and deletes policy-sourced rows that no longer match while leaving manual/auto rows untouched. Reconciliation runs on policy CRUD, group/site changes, device site assignment, catalog refresh, and from the Gateway DO on agent `hello` (smart-group membership can change when the endpoint reports a new OS/build). Removing/disabling a policy stops managing/updating the app but does not uninstall it.
- **Agent reconcile:** Go `internal/software` manager detects versions (MSI uninstall registry for Chrome/Firefox, versioned app pointer for PowerShell 7), compares numerically, and if missing/older: downloads directly from the vendor over HTTPS (800 MiB cap), verifies integrity, silently installs with `msiexec /qn /norestart` (retries 1618), re-detects, and reports phases back via `software_status`. Failures cool down for 10 minutes/reconnect; there are no automatic reboots. Non-elevated agents fail fast with a clear message.
- **Integrity:** MSI installers require a valid Authenticode signature whose subject contains the publisher (`Google LLC`, `Mozilla Corporation`). PowerShell 7 ZIP entries are extracted to `C:\Program Files\OpenRMM\apps\powershell7\<version>`, the extracted `pwsh.exe` must have a valid `Microsoft Corporation` Authenticode signature, and the ZIP SHA-256 is checked when the release publishes one. The pointer file `current.json` activates the version atomically. The executor prefers this managed `pwsh` and falls back to system `pwsh` then 5.1.
- **UI:** Software page shows catalog cards with latest versions, deployment target selector, per-device status/progress/errors, a **Software policies** panel (target label, match count, enable/disable/edit/delete, policy badge on policy-sourced deployments), and live updates through the gateway WebSocket `software.update` events (plus polling fallback). Software policy CRUD is admin-only; manual deployment remains available to technicians.

### Not in v1 (later increments)

- Uninstall, version pinning/rollback, maintenance windows, rings, concurrency limits, R2-mirrored artifacts, custom MSI/EXE uploads.
- No old PowerShell version cleanup yet (old extracted directories remain on disk).
- Self-updating app mode (`app_managed`) is not implemented; RMM-managed installs are assumed for all three built-ins.
- ArtCraft distribution details are deferred: public ArtCraft suite vs Launcher vs individual MSI; which apps; signing; mirroring permission; whether the Launcher should own updates.
- winget/Chocolatey adapters remain options for the long tail, not the foundation.

## Monitoring & Windows event profile (v1 implemented)

Status: **Phase 2 edge-first telemetry is implemented.** The gateway pushes a per-tenant `monitoring_policy` (thresholds, streak samples, enabled event logs, 60 s collection, 5-minute rollup; defaults in protocol, optional row in `monitoring_policies`) on every agent `hello` and can push updates over the control socket. Agent 0.4.0 evaluates CPU/memory/disk rules locally with hysteresis, keeps a ~15-minute in-memory ring buffer of samples/events, and uploads state transitions with evidence immediately, then 5-minute rollups and a latest-health heartbeat every 5 minutes (curated events upload when seen). The server validates transition rule keys, owns alert lifecycle/dedupe/email, stores evidence on alerts, and still evaluates legacy agents' raw 60-second samples server-side using the tenant policy. Direct event rules stay server-evaluated. Latest health lives in `device_health` (one row/device); 5-minute history lives in `metric_rollups` (30-day retention); curated events live in `events` (30-day retention, deduped by device/channel/record id); `alerts` holds current state; `alert_counters` remains for legacy agents. A minute cron opens/resolves offline alerts and prunes retention. Email is sent through Cloudflare Email Service (`env.EMAIL.send`) on accepted open transitions only; a sender domain such as `rmm.builtnetworks.com` must be onboarded to Email Service, and missing configuration or send errors (including `E_SENDER_DOMAIN_*` / `E_RECIPIENT_*`) set `notify_error` and never fail ingestion.

Implemented metric/offline rules (policy defaults): low disk (<10% free or <5 GiB), sustained CPU ≥90% (3 samples), sustained memory ≥95% (3 samples), offline ≥3 minutes. Implemented direct event rules: WHEA-Logger 18; Disk 7/11; Ntfs 55; Defender 1116/1117/5001/5007; Security 4740/1102; Kernel-Power 41 + EventLog 6008 + WER/BugCheck 1001 collapsed into one `unexpected_shutdown` alert. Event/hardware alerts are manually resolved; metric/offline alerts auto-resolve. Everything else collected is stored for the Major events list without paging.

Original low-noise collection profile (implemented for telemetry):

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

## Fleet UI, software views, and Scripts (implemented)

- **Devices table:** one row per computer with a health bubble (green = online + fresh sample + no open alerts, yellow = warning alert or stale health, red = offline or critical alert, gray = never connected), LAN IP, CPU/RAM/worst-disk snapshot (last sample preserved for offline devices), and Install software / Run script / Terminal / Remote access actions. It refreshes every 30 s while visible plus gateway presence events. Device detail shows LAN/public IP, installed vs. installable catalog software, the interactive terminal, the command console, job history, and a Windows updates card.
- **Software page:** default view is a searchable table of catalog applications with latest version and installed-device count (`installedVersion` from managed deployments); expanding a row keeps per-device deploy controls. `/software?device=<id>` is a device-scoped view with Installed on this computer, In progress / needs attention, and Installable sections with Install/Retry/Update buttons. Counts currently cover the managed catalog, not arbitrary installed software inventory.
- **Scripts page:** `/scripts?device=<id>` with device selector, library dropdown of built-in diagnostics/maintenance runbooks + saved custom scripts (`custom_scripts`), editable script body, engine/timeout controls, Run (with confirmation for mutating built-ins), Save as custom script, Delete custom scripts, recent runs, streaming output, and Cancel. Built-in scripts include system summary, network config, disk health, top processes, logged-on users, installed software inventory, pending reboot, Windows Update status, Defender status, recent critical/error events, stopped automatic services, connectivity test, flush DNS, clear temp, backup registry, chkdsk scan, sfc /scannow, DISM RestoreHealth, spooler restart, and spooler clear/restart.
- **Cancellation + reconciliation:** see Security model above; cancellation requires agent 0.6.0+ and the minute cron cleans up stale jobs.
- **Windows patches page:** `/patches` shows fleet patch summary cards, a per-device Windows Update inventory table (missing counts, status, Scan now/View updates), the selected device's missing updates grouped by Microsoft category with Drivers separated, checkboxes and Select security & critical preset, Recently installed hotfixes, install/schedule/reboot dialogs, active/scheduled and recent operation lists with Run now/Reschedule/Cancel and live progress/results, and a local-timezone schedule picker; the device detail page includes a Windows updates card linking to `/patches?device=<id>`.
- **Device detail:** shows LAN/public IP, installed vs. installable catalog software, the interactive terminal, the command console, job history, and Windows updates summary.
- **Clean script output:** the executor prepends a PowerShell prelude that sets `$PSStyle.OutputRendering = 'PlainText'` (when available), `$ProgressPreference = 'SilentlyContinue'`, and `NO_COLOR`/`TERM=dumb`, then strips remaining ANSI/VT escape sequences statefully from stdout/stderr (agent 0.6.1+). The Gateway DO also runs a best-effort `stripAnsi` over live output frames and final output so older agents don't show colour-code artifacts. Built-in scripts pipe formatted tables through `Out-String -Width 200` to avoid interleaved asynchronous formatter output and width truncation.

## Interactive terminal (agent 0.8.0+, implemented)

The interactive terminal reuses the agent control WebSocket and Gateway Durable Object rather than a separate service:

- **Transport:** browser opens `/terminal/connect?ticket=…` with a 5-minute HMAC ticket minted by `startTerminalFn` (claims: terminal id, device id, tenant, operator, engine). The Gateway DO attaches the socket as `kind:"terminal"` and forwards `terminal_open` to the device's agent socket. Browser frames are validated with `terminalClientMessageSchema` (`input`, `interrupt`, `close`); agent frames (`terminal_opened`, `terminal_output`, `terminal_exit`) are routed back only to the matching terminal socket.
- **Agent side:** `agent/internal/terminal` resolves the engine through the executor (`pwsh` 7 → Windows PowerShell 5.1 by default, explicit 5.1 selectable), spawns the shell hidden with piped stdin/stdout/stderr as the service identity, sets `NO_COLOR`/`TERM=dumb` and `$PSStyle.OutputRendering='PlainText'`/`$ProgressPreference='SilentlyContinue'`, streams stdout/stderr through a stateful ANSI stripper, and kills the process tree on `terminal_close`, browser close, control-socket loss, or agent shutdown. `terminal_interrupt` kills the current tree and restarts a fresh shell with the same terminal id.
- **UI:** device detail page **Interactive PowerShell** panel and Devices table **Terminal** action (navigates to `/devices/<id>?terminal=1` and auto-starts). Supports engine selection, live output with capped scrollback, up/down command history, Clear, Interrupt, and Disconnect/Reconnect. Sessions are ephemeral (no D1 table); `terminal.session_started` is audited.

## Windows patch management (agent 0.9.0+, implemented)

Windows patch management is a dedicated control-plane feature (not a script job) because scans/installs return structured data, can run longer than the job timeout, and may reboot/disconnect the endpoint:

- **Agent (`agent/internal/patch`):** embeds `scan.ps1`/`install.ps1` and runs them with the resolved PowerShell 7 → 5.1 engine as LocalSystem. `scan.ps1` uses `Microsoft.Update.Session`/`IUpdateSearcher.Search("IsInstalled=0 and IsHidden=0 and BrowseOnly=0")` for software and driver updates, reads Microsoft categories/severity/KB IDs/size/reboot behaviour/downloaded state, OS caption+build+UBR, WUA `SystemInfo.RebootRequired` plus common registry pending-reboot indicators, and recent hotfixes. `install.ps1` resolves selected UpdateIDs from a fresh search, accepts EULAs, downloads and installs through `IUpdateDownloader`/`IUpdateInstaller`, maps per-update result codes (succeeded / succeededWithErrors / failed / aborted / skipped) and HResults, and emits stage/result JSON lines. Agent `patch.Manager` uploads scan payloads to `POST /agent/v1/patches` with device credentials, streams `patch_operation_status` frames over the control socket (terminal statuses are durable/queued across reconnects), runs one install at a time, supports cancellation via process-tree kill and reports `cancelled`, triggers a post-install rescan, and schedules/cancels restarts with `shutdown.exe /r /t 60` / `/a` when requested. `RMM_PATCH_TEST=1` swaps in a deterministic fake backend for E2E tests so real Windows Update is never touched locally.
- **Server and scheduler:** D1 stores latest inventory in `device_patch_status`, operations in `patch_operations`, and policies in `patch_policies`. `apps/web/src/server/functions/patches.ts` exposes list/detail queries plus scan/install/schedule/reschedule/run-now/cancel/reboot/cancel-reboot server functions; `patch-policies.ts` exposes admin-only policy CRUD. Each action validates tenant ownership and writes audit events. The Gateway DO handles `patch_operation_status` frames (scoped to the agent's device/tenant), updates operations (including `reboot_scheduled_at`), and broadcasts lightweight `patch.operation` / `patch.status` notifications to tenant console sockets. The existing every-minute Worker cron calls `runPatchTick` (dispatches due `scheduled` operations, marking them `waiting` while offline and `missed` after the 30-minute grace; reconciles unreported `dispatched`/`running`/`cancelling` operations to `interrupted`/`cancelled` after >5 min offline or >4 h online) and `runPatchPolicyTick` (selects each device's highest-precedence matching enabled policy, evaluates updates eligible by scope/deferral from stored `firstSeenAt`, skips drivers/active operations/pending reboots/offline devices, creates and dispatches a `patch_operations` row with `requested_by='system:patch-policy'`, and cools down six hours per device after an attempt; a failed dispatch marks the operation failed without cooldown because it was never dispatched). Policy views/target matching live in client-safe `src/lib/policy-targets.ts` and `src/lib/patch-policies.ts`, while page data loaders live in `src/server/software/page-data.ts` and `src/server/patches/page-data.ts` so server-only imports are not pulled into client bundles.
- **UI:** `/patches` has fleet summary cards, a **Patch policies** panel (target, scope, deferral, precedence, restart, match count, enable/disable/edit/delete), a device table with missing counts, effective policy badge, status, and Scan now/View updates actions, a per-device panel grouped by Microsoft category (Drivers isolated with a warning and excluded from the security/critical preset) with checkboxes, first-seen times and Recently installed hotfixes, install/schedule/reschedule/reboot dialogs with local-timezone datetime inputs converted to UTC, active/scheduled and recent operation lists with Run now/Reschedule/Cancel, progress, per-update result summaries, and live 60-second restart countdown/cancel. The device detail page has a **Windows updates** summary card with last scan, OS build, missing counts, reboot state, Scan now, Restart device, active operation status, and View patches link.
- **Phase 2 not implemented:** patch alerts/email notifications, recurring schedules/maintenance windows, install deadlines, and patch reporting/export.

## Remote access (GoVNC v1, implemented)

GoVNC is vendored under `govnc/` (MIT, originally a portable WinForms .NET Framework 4.8 VNC viewer) and extended into a client/server pair:

- **Client (`GoVNC.exe`)**: existing RFB/VeNCrypt viewer plus a `--relay <wss-url>` WebSocket transport (`src/WsStream.cs`) and a per-user `govnc://` URL handler registered in HKCU. The portal's Remote access button tries to pop GoVNC through `govnc://connect?relay=…`; running GoVNC once on the operator PC registers the handler. Clipboard sync remains enabled (`both`).
- **Server (`GoVNCServer.exe`)**: headless RFB 3.8 server in the active user session; ZRLE (Raw fallback) virtual-screen capture, cursor shapes, UTF-8 clipboard sync, and `SendInput` mouse/keyboard injection (including Unicode keysyms and Ctrl+Alt+Del via the agent's `SendSAS` bridge); outbound WebSocket relay only (`GOVNC_RELAY_URL` / `GOVNC_RELAY_AUTH` env), max-duration watchdog. No listening socket, no installed service.
- **Relay/control**: `/agent/v1/remote/connect` (device session token) and `/remote/connect` (operator ticket) forward WebSockets to a per-session `RemoteSession` Durable Object. The agent receives `remote_session` over its control socket, downloads/verifies `GoVNCServer.exe` from `/govnc/manifest.json`, launches it (direct in console mode; `CreateProcessAsUser` into the active console session when running as LocalSystem), and reports started/failed status back to the Gateway DO.
- **Capture preflight and diagnostics (GoVNC 1.3.0+):** `GoVNCServer` runs capture on a dedicated MTA thread created before any WebSocket/UI work so `SetThreadDesktop` can follow the active input desktop without `ERROR_BUSY` from thread-owned windows. Capture uses direct GDI `BitBlt(SRCCOPY | CAPTUREBLT)` into a reusable byte buffer with `CopyFromScreen` fallback; detailed diagnostics include process session, active console session, window station, thread/input desktop names, and `OpenInputDesktop`/`SetThreadDesktop` Win32 errors. Initial capture runs before the relay WebSocket connects, so a desktop capture failure exits before creating a relay session and reports the specific reason to the portal. Agent 0.10.1+ retains the latest 30 `remote\logs\rem_*.log` files for field diagnosis.
- **Encoding, capture loop, cursor and clipboard (GoVNC 1.3.1+):** the server parses `SetEncodings` and selects ZRLE (`16`) for GoVNC clients (Raw fallback). `server/ZrleEncoder.cs` implements TRLE tiles (solid/packed palette/palette RLE/plain RLE/raw) plus a connection-wide fixed-Huffman LZ77 DEFLATE encoder with an empty stored block as the Z_SYNC_FLUSH boundary per rectangle; the client's existing ZRLE decoder consumes the stream. Updates are event-driven (`AutoResetEvent` on FramebufferUpdateRequest), send all dirty 64×64 tiles as one batched FramebufferUpdate, cap cadence (~8 ms after a sent update, ~20 ms polling while an incremental request is pending), and log session stats (duration/updates/bytes/encoding). Cursor changes are captured on the capture worker via `GetCursorInfo`/`GetIconInfo`/`GetDIBits` and sent as RFB Cursor (`-239`) pseudo-rectangles (shape/hotspot/empty hidden cursor). Clipboard text negotiates UTF-8 via a client-advertised `-31001` pseudo-encoding acknowledged by a zero-size pseudo-rectangle; server/client use UTF-8 when negotiated and fall back to ISO-8859-1 otherwise, cap at 1 MiB (trimming on UTF-8 character boundaries), poll `GetClipboardSequenceNumber` every 100 ms, and retry on clipboard contention without dropping pending text. Secure/lock-screen clipboard remains disabled.
- **Lock-screen input and Ctrl+Alt+Del (GoVNC 1.3.5 / agent 0.10.3):** input no longer calls legacy `mouse_event`/`keybd_event` from the RFB reader thread. A dedicated MTA input thread reopens the active input desktop before input, attaches with `SetThreadDesktop`, and injects `INPUT` structures through `SendInput`; plain printable keys are sent with `KEYEVENTF_UNICODE` (independent of `VkKeyScanEx`/keyboard layout on the secure desktop), and non-ASCII keysyms use Unicode as well. When Ctrl+Alt are held and Delete is pressed, modifiers are released and the server signals `Global\OpenRMM-GoVNC-SAS` in kernel32; the agent's LocalSystem Session-0 listener calls `SendSAS(FALSE)`. While any VNC session is active the agent enables the `SoftwareSASGeneration` Services bit (preserving already-allowed policy bits) and restores the prior value when the last session ends.
- **Portal/viewer flow:** the session modal polls D1/DO status every second while starting, waits for `serverConnected` before auto-opening `govnc://`, displays a prominent failure/ended reason, and offers **Try again** to start a fresh session. GoVNC's relay transport retries transient WebSocket failures (with backoff), gives actionable messages for 401/403 tickets and 404/410 ended/unavailable sessions, and logs connection failures to `%TEMP%\OpenRMM-GoVNC.log`. The Devices fleet row actions are icon-only buttons with tooltips/accessibility labels (`Install software`, `Run script`, `Terminal`, `Remote access`).
- **Limits / known gaps:** RFB traffic is protected only by TLS WebSocket transport, not inner VeNCrypt/TLS; no endpoint consent dialog; server uses ZRLE (Raw fallback) only — no Hextile/Tight/JPEG encoding or CopyRect optimization yet; multi-monitor/virtual desktop is captured as one framebuffer; clipboard is paused on secure/locked desktops; Ctrl+Alt+Del at the sign-in secure desktop depends on the Windows `SendSAS`/`SoftwareSASGeneration` policy path (unsupported on Server Core without `sas.dll`); session selection prefers an active console user then an active RDP user; multiple simultaneous sessions are not individually selectable; no file transfer/audio. Built executables are committed under `apps/web/public/govnc` (Cloudflare's Linux build cannot run Windows `csc.exe`); rebuild locally with `govnc/build.ps1` + `pnpm stage:govnc`.

[`bangsmackpow/managed`](https://github.com/bangsmackpow/managed) remains the future WebRTC richer remote-desktop option if needed:

- Rust `LocalSystem` Windows service (DXGI/GDI capture, SendInput/SendSAS, Winlogon/UAC switching, clipboard, WebRTC DTLS-SRTP + SCTP data channels).
- Cloudflare Worker with short-lived HMAC tokens, Realtime TURN credentials, and a hibernatable `SessionRoom` Durable Object for signaling/audit; React viewer.

Integration direction: keep the screen-sharing data plane separate from the command gateway. Share RMM device identity/enrollment, RBAC, session tickets, and audit. Do not route remote-desktop media through the command Gateway DO. Decide later whether it ships as a companion service or a module inside the OpenRMM agent.

## Agent self-update command and built-in runbook

Agent 0.10.0 adds `rmm-agent update [--state-dir <dir>] [--delay-seconds <n>]` and the built-in **Update RMM agent** maintenance script. The command loads `identity.json`, fetches `/download/rmm-agent.json` with `Cache-Control: no-cache`, exits 0 when already current, or downloads and SHA-256/version-verifies `rmm-agent.update.exe`, then spawns the staged binary as a detached `apply-update` helper. In one-shot mode the helper waits for the CLI process to exit, delays ~8 seconds (so the invoking console job can finish and report its result), stops `OpenRMMAgent`, swaps `rmm-agent.exe` (keeping `.old` backup), starts the service, and rolls back/restarts the old binary if the new service fails to start. The existing service auto-update path is unchanged (it stops itself and uses the helper without `--stop-service`/`--delay-seconds`). Job scripts receive `RMM_AGENT_PATH`, `RMM_STATE_DIR`, and `RMM_AGENT_SERVICE_MODE` environment variables from the agent so the runbook can locate the binary/state dir and skip the service check in console/E2E mode.

## Future split (own infrastructure / microservices)

When the product outgrows one Worker, natural boundaries are: auth/tenancy, devices/presence, command gateway, scripts/schedules, software catalog/reconciler, telemetry/alerting, notifications, audit. The Go agent speaks a versioned JSON WebSocket protocol independent of Cloudflare, so the gateway can be replaced by a self-hosted Go/container service; D1 can move to Postgres behind repositories; R2 is S3-compatible. Do not split until scaling or compliance forces it.

## Hosting origins (production)

- **Console / auth:** `https://rmm.builtnetworks.com` (custom domain on zone `builtnetworks.com`).
- **Installer, downloads, agent API, realtime WebSocket:** `https://openrmm.curtislamasters.workers.dev`, exposed to the client through the `AGENT_ORIGIN` variable / server functions.

The zone has Bot Fight Mode enabled (`botManagement_get`: `fight_mode: true`), which issues managed challenges to PowerShell, Go, and other non-browser clients. A WAF skip rule cannot reliably bypass Bot Fight Mode, so machine traffic uses the Worker's workers.dev hostname while the browser console remains on the branded domain. If the zone later moves to a plan/configuration that allows skip rules for bot management (or the app gets its own zone), `AGENT_ORIGIN` can point at a branded hostname; install commands and the realtime hook read it from the server, so no agent code changes are needed.
