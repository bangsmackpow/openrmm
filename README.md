# OpenRMM — BuiltNetwork RMM

Windows-first remote monitoring and management, built around two ideas:

1. **Speed:** press Run in the browser and PowerShell is already executing on the endpoint. The agent holds a persistent WebSocket; no polling queue sits in the hot path.
2. **One software lifecycle:** install and update are the same policy/reconciler. If RMM deployed it, RMM keeps it current.

> **Current status - Milestones 1 & 2 are live, plus remote access v1, Windows patch management v1, policy targeting, full software inventory/uninstall verification, and Windows vulnerability assessment.** Production console: **https://rmm.builtnetworks.com**. Working end to end: admin bootstrap, Better Auth sessions, workspace tenancy, one-time/reusable enrollment, hosted one-line Windows installer, automatic bootstrap enrollment, persistent realtime command channel, PowerShell execution with live output, exit codes, timeouts, cancellation, interactive PowerShell terminal sessions from the web UI, a LocalSystem Windows service with self-updating agent, software install/update management with persistent policies targeting devices/sites/groups/all devices (Chrome, Firefox ESR, PowerShell 7), full machine-wide installed-software inventory with typed-device-name uninstall confirmation and verified post-uninstall rescan, Windows Update patch inventory with manual/scheduled installs, automatic per-site/group/device patch policies with precedence and deferral, and restart controls, Windows OS CVE assessment from the Microsoft Security Update Guide and third-party application advisories from NVD for supported catalog apps with one-click OS patch or app-update remediation, edge-evaluated endpoint health telemetry, curated major Windows events, alert evaluation, Cloudflare Email Service notifications, and on-demand GoVNC remote sessions over a Cloudflare WebSocket relay. Per-tenant quotas/rate limits, SSO/passkeys, and generic third-party app coverage remain future increments.

## What works today

- **Security hardening** - durable D1 rate limits on auth/two-factor/password-reset/verification/organization/invite/enrollment endpoints, per-account password lockout (8 failures/15 min), 2FA account lockout (5/15 min), 12-hour sessions with hourly rotation and fresh-session checks, CSP + COOP/security headers, Ed25519-signed agent/GoVNC update manifests and pushed jobs, application-level AES-256-GCM encryption for job scripts/output, saved scripts, and audit metadata (`DATA_ENCRYPTION_KEY`), Windows DPAPI protection for endpoint `identity.json` device secrets, goVNC VeNCrypt TLS with certificate pinning, tickets moved out of URL query strings, and daily retention cleanup (jobs/R2 output 30 days, audit 1 year, expired sessions/verifications/rate-limit rows). Remaining hardening items are listed under [Security notes / current limitations](#security-notes--current-limitations).

- **Console** - TanStack Start + React on Cloudflare Workers at `apps/web`, branded for BuiltNetwork.
- **Auth, tenancy & multi-user** - Better Auth email/password with the organization plugin. The first account becomes the full owner and public sign-up closes afterwards; additional accounts can only be created with the unguessable invitation id from a pending invitation for that email (`x-invite-id` header). Users can belong to multiple tenants, switch/create/rename workspaces from **Team & access**, and see only devices/data scoped to the active workspace. Roles are **Owner/Admin** (workspace management, members, roles, enrollment tokens, sites, groups, software/patch policies, vulnerability catalog sync, audit log, and fleet operations) and **Technician** (`member`, fleet operations including software deployment, software inventory scans/uninstall, scripts, patches, terminal, monitoring and remote access; site assignment and device notes; cannot manage members, create enrollment tokens, or manage site/group/policy definitions). Invitations create a one-time 7-day link at `/accept-invitation?id=...`; new invitees can create an account or existing users can sign in and accept. Invitations are emailed when `AUTH_EMAIL_FROM`/`ALERT_EMAIL_FROM` and the `EMAIL` binding are configured, and always shown as a copyable link. **Account security** (`/security`) supports authenticator-app 2FA with QR setup, one-time backup codes, 2FA login challenge, password change with other-session revocation, and email verification; `/forgot-password` + `/reset-password` handle one-time 1-hour password reset when email delivery is configured. `/admin` (platform admins from `PLATFORM_ADMIN_EMAILS`) can create tenants, add/invite members, and move devices between tenants with all tenant-scoped data.
- **Self-contained enrollment** — generate a token in **Devices → Enroll device**, copy the one-line installer command, and run it in an elevated PowerShell on the endpoint. Tokens are **single-use** by default or can be made **reusable** (optional device limit, 24-hour expiry, revocable from the active-token list) for rolling out the same command across multiple endpoints. The installer downloads `rmm-agent.exe` over HTTPS, verifies its SHA-256 checksum, installs the `OpenRMMAgent` service, enrolls with the token, and deletes the bootstrap file; each endpoint still gets its own device identity.
- **Windows service** — `OpenRMMAgent` runs under LocalSystem with automatic startup, failure recovery, single-generation log rotation, and clean shutdown. Logs: `C:\ProgramData\OpenRMM\agent.log`.
- **Agent auto-update** - the installed Windows service polls `GET /download/rmm-agent.json` every 6 hours (with a 1-6 minute startup delay). Manifests are Ed25519-signed (`scripts/signing.mjs`; public key embedded in `agent/internal/signing/signing.go`) and the binary is verified against the signed SHA-256 and its `version` output before a detached copy swaps the executable and restarts `OpenRMMAgent`; if the new service does not start, the previous binary (`.old`) is restored. Auto-update is disabled for console/E2E runs. Agent 0.10.0 adds the one-shot `rmm-agent update` command used by the built-in **Update RMM agent** script. **Agents older than 0.5.0 need one manual reinstall to receive auto-update.** Release signing key: `.local/artifact-signing.key` (ignored, base64 32-byte Ed25519 seed) or `RMM_SIGNING_PRIVATE_KEY`; Cloudflare Workers Builds uses the build-time secret of the same name. Logs: `C:\ProgramData\OpenRMM\update.log`.
- **Realtime gateway** — a Durable Object holds each agent's control WebSocket and console subscriptions. Commands are pushed directly; output, acks, and exit events stream back live.
- **Go agent** — PowerShell 7 (`pwsh`) by default, Windows PowerShell 5.1 fallback, explicit 5.1 selection, timeout with process-tree termination, operator cancellation, 256 KiB output cap, plain-text output (PowerShell ANSI table/color formatting disabled via prelude and residual VT escape sequences stripped from streams), reconnect with jittered backoff, buffered exit frames, duplicate-job protection, primary LAN IPv4 reporting.
- **Devices** - the default fleet table shows one row per computer: colour health bubble (green healthy / yellow warning / red offline or critical / gray never seen), computer name, LAN IP, CPU/RAM/worst-disk snapshot (last sample retained for offline computers), and compact icon-only actions for **Install software**, **Run script**, **Terminal**, and **Remote access** (each with a descriptive tooltip and accessible label). Clicking a computer opens its detail page with the same quick action buttons in the header plus LAN/public IP, site assignment and encrypted notes, installed-software inventory with verified uninstall, catalog software status, Patches/Windows updates card, interactive PowerShell, command console, and history. Feature panels use tighter spacing, smaller radii, and flatter borders throughout the console.
- **Sites, notes, groups & audit log** - **Sites** (`/sites`) are workspace-scoped locations; devices are assigned to a site from the device detail page and the Devices table can filter by site or group and shows the site column. Each device has encrypted **notes** editable from the device page. **Groups** (`/groups`) include read-only predefined OS groups that auto-populate from OS/build/caption data (All Windows, Windows 7/10/11, Server 2016/2019/2022/2025) plus custom static-membership and rule-based smart groups (match all/any across OS family, OS name, OS version, site, hostname, name, architecture, agent version). Owners/admins have a searchable **Audit log** (`/audit`) with action/actor filters, decrypted metadata details, and pagination.
- **Interactive PowerShell terminal (agent 0.8.0+)** - **Terminal** on an online device opens a persistent interactive PowerShell session in the browser (agent picks `pwsh` 7 with 5.1 fallback, or select Windows PowerShell 5.1). Commands run one line at a time in the same shell, so variables, functions, and the current directory persist between entries; output streams live with ANSI sequences stripped, command history works with up/down arrows, and **Interrupt** kills the current process tree and restarts the shell (Ctrl+C equivalent). Sessions are ephemeral and are not stored in D1; the endpoint shell is killed when the browser disconnects, the control connection drops, or the operator clicks **Disconnect**. Audit events record terminal session starts. See [Interactive terminal](#interactive-terminal).
- **Windows patch management (agent 0.9.0+)** - a top-level **Patches** page and a **Windows updates** card on each device inventory missing updates via the built-in Windows Update Agent COM API (software and drivers separated by Microsoft category), install selected updates now or schedule them for a specific local date/time, choose whether to restart automatically after install, and request/cancel a standalone restart with a 60-second countdown. **Patch policies** target all devices, a site, a group, or a device with configurable update scope, deferral days, precedence, restart behavior, optional maintenance windows (local weekdays/times/timezone, including overnight windows), and install deadlines; each minute the scheduler auto-installs eligible updates on online matching devices after the deferral period while inside the maintenance window (drivers are never auto-installed). Scheduled installs are dispatched by the minute Worker cron with a 30-minute offline retry grace window; operations are tracked per device with live stage/result updates and audit events. A five-minute security posture tick opens `patch_overdue` alerts when security updates pass the effective deadline; **Reports** shows patch compliance and CSV exports, and **Workspace settings** configures deadlines and alert recipients. See [Windows patch management](#windows-patch-management).
- **Scripts** - a Scripts page with the computer preselected, curated built-in diagnostics and maintenance runbooks (system summary, network config, disk health, processes, users, installed software, pending reboot, Windows Update, Defender, recent errors, stopped services, connectivity, update RMM agent, flush DNS, clear temp, backup registry, chkdsk, sfc, DISM, spooler restart/clear), a script editor, workspace-shared custom script save/delete, recent runs, live output, and **Cancel** for running scripts. Maintenance scripts confirm before running. **Update RMM agent** triggers the one-shot updater immediately and warns that the agent service restart may interrupt other jobs on the endpoint.
- **Output storage** — the `jobs` row keeps a bounded 16 KiB preview; larger outputs are written to R2 (`openrmm-output`) and loaded on demand from the device page's **Load full output** button.
- **Timing** — every job records created → dispatched → received → started → completed. The device page shows push, ack, total time-to-start, run time, and exit code. Cold-start time-to-start has measured 446 ms–1.09 s; a warm runspace pool is still planned.
- **Software lifecycle** — a **Software** page lists catalog applications with the number of devices where each is installed, and a per-computer view (`/software?device=…`) shows what is installed vs. in progress vs. still installable (searchable for larger catalogs). It deploys and updates **Google Chrome**, **Mozilla Firefox ESR**, and **PowerShell 7**. Persistent **software policies** target all devices, a site, a group (including predefined OS and smart groups), or one device; policy-sourced deployments reconcile automatically when site assignment or group membership changes, while manual deployments are preserved. Device pages also include a full **Installed software inventory** (agent 0.12.0+): machine-wide apps from the 64-bit/32-bit uninstall registry, automatic scans every 12 hours plus **Scan software now**, search, catalog-match badges with **Update** actions, and **Uninstall** with typed computer-name confirmation, server-side confirmation validation, tracked uninstall operations, and verified removal through a post-uninstall registry check and inventory rescan. A device's desired state is pushed over its existing control socket; the agent downloads, verifies, installs, re-detects, and reports progress live. New catalog releases automatically retarget managed devices, so install and update are the same pipeline. PowerShell 7 is seeded automatically for every endpoint. See [Software lifecycle](#software-lifecycle).
- **Vulnerability assessment** — a **Vulnerabilities** page (`/vulnerabilities`) syncs the latest Microsoft Security Update Guide release (release advisories and affected-product fixed builds for deployed Windows versions) with a 24-hour cache, admin **Sync advisories** action, and 6-hour cron/lazy first-load sync, and syncs NVD advisories for supported third-party catalog apps present in inventory (Google Chrome, Mozilla Firefox/Firefox ESR, PowerShell 7) with a 24-hour cache, hourly cron, and background refresh. Each device with an OS build revision is matched to its Windows product and assessed against fixed builds; installed apps are matched against NVD version ranges. Open/resolved OS and application findings show severity/CVSS, installed vs fixed build/version, exploit/public-disclosure metadata, advisory/KB links, and links to the endpoint's patch or software workflow; the findings table supports an OS/Applications type filter and header status shows synced products/advisory counts. Each open finding offers **Remediate** (OS: installs the matching missing Windows update; managed app: retargets the catalog app to its latest release and marks the finding remediating), **Acknowledge**, **Accept risk** (admin, with required justification note, exempt from SLA alerts), and **Reopen**; findings resolve automatically when the installed build reaches the fixed build or the next inventory scan reports an unaffected version, and patch/inventory uploads reassess that device immediately. The five-minute security posture tick raises `vulnerability_sla` alerts for open critical/important findings past the workspace SLA. Applications outside the supported managed catalog are not guessed and remain uncovered rather than producing heuristic findings. See [Vulnerability assessment](#vulnerability-assessment).
- **Security posture, approvals & reporting** - **Workspace settings** (`/settings`, Owner/Admin) configure per-tenant alert email recipients, minimum email severity, security alert email opt-out, optional enforced 2FA, optional two-person approval for software uninstalls, and patch-deadline/CVE-SLA day thresholds. **Approvals** (`/approvals`) queues high-risk requests; a different Owner/Admin must approve before an uninstall dispatches. **Reports** (`/reports`) combines Windows patch compliance, CVE remediation progress, per-device posture (Critical / At risk / Needs attention / Healthy / Unknown), top open CVEs by affected devices, and one-click CSV exports (posture, patch compliance, vulnerability findings, installed software inventory; export actions are audited and cells neutralized against spreadsheet formula injection).
- **Monitoring & alerts** - agents evaluate health thresholds locally from server-pushed policy, upload state transitions with evidence, 5-minute rollups, and curated major Windows events. A **Monitoring** page (refreshing every 30 s while visible) shows endpoint health, major events, and open/resolved alerts; email notifications go to workspace-configured recipients (falling back to Worker `ALERT_EMAIL_TO`) through Cloudflare Email Service. See [Monitoring & alerts](#monitoring--alerts).
- **Remote access (v1, on-demand VNC)** - **Remote access** on an online device starts a short-lived (30 min) session through the portal. The agent downloads the Ed25519-verified/sha256-checked `GoVNCServer.exe`, launches it only for that session in the active session (including the Winlogon/UAC secure desktop so lock-screen and sign-in work), and the server connects outbound to a per-session Cloudflare `RemoteSession` Durable Object relay - no listening port or persistent VNC service is installed. GoVNC 1.3.6+ uses **VeNCrypt X509None (TLS 1.2)** inside the relay with a fresh self-signed certificate per session; the endpoint reports its SHA-256 fingerprint and the viewer pins it, so the relay only sees ciphertext. GoVNC 1.3.7 adds stable self-install/protocol registration and a versioned viewer download to fix operators left with an old viewer/handler after the hardened link format changed. Viewer tickets are short-lived HMAC tokens delivered in the URL fragment and sent as an `Authorization: Bearer` header (never a query string). The operator's GoVNC viewer (`apps/web/public/govnc/GoVNC.exe`, v1.3.7) connects through the same relay. Running it once copies it to `%LOCALAPPDATA%\OpenRMM\GoVNC.exe` and registers a per-user `govnc://` handler to that stable path. The session modal waits for the endpoint to connect and report its TLS fingerprint, then enables **Open in GoVNC** (users click it because browsers block scripted external-protocol launches); if no viewer connects after 6 seconds it explains how to update an older GoVNC using the cache-busted **Download GoVNC 1.3.7** link. The modal also offers **Copy command**, status polling, and **End session**. Sessions end when the viewer disconnects, the operator ends them, or they expire, and the endpoint process is killed. Clipboard sync is on for the normal desktop and automatically paused on the secure/locked desktop; no endpoint consent prompt (per current policy). GoVNC 1.3.5 injects input with `SendInput` on a dedicated thread that follows the active desktop, including `Winlogon` (plain typing uses Unicode injection), and Ctrl+Alt+Del is forwarded to the agent's SYSTEM/Session-0 `SendSAS` bridge (agent 0.10.3+); see [Remote access](#remote-access).
- **Tests** - protocol schemas, gateway ticket crypto (realtime/remote/terminal), console formatters, email/alert-rule/built-in-script unit tests, policy target resolution and patch-policy scope/deferral/precedence tests (including maintenance-window, deadline, alert-settings, KB-matching, device-posture, and CSV-injection helpers), Windows product/CVE catalog and KB remediation selection tests, patch inventory helpers and status/operation mapping tests, Go executor tests (auto engine, explicit 5.1, non-zero exit, timeout/kill, ANSI stripping, bootstrap state), Go software/telemetry/updater/netinfo tests (including one-shot update staging and detached-helper args), Go software-inventory test-mode scans/uninstall verification, interactive terminal tests (state persistence, exit codes, interrupt/restart), patch manager tests (scan upload payload, fake install results/post-install rescan, cancel, automatic reboot scheduling), and a Playwright E2E script that drives the real UI and staged agent through commands, Software, Scripts (built-in Update RMM agent, cancel, custom save/delete), Monitoring, stateful interactive PowerShell with interrupt/restart, Windows patch inventory/install/scheduled cron dispatch/cancel/restart countdown/device card, full software inventory + typed-confirmation verified uninstall + post-uninstall rescan, and an on-demand remote VNC session/relay test that negotiates ZRLE, verifies the compressed initial frame, cursor pseudo-encoding, Unicode clipboard round-trip both ways, and mouse pointer injection on the endpoint desktop.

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

Served by the Worker from `apps/web/public` (agent downloads staged fresh on every `pnpm dev` / `pnpm deploy`):

- `/install.ps1` — install, upgrade, and uninstall script
- `/download/rmm-agent.exe` — Windows x64 agent (current staged version 0.12.0)
- `/download/rmm-agent.exe.sha256` — checksum verified by the installer
- `/download/rmm-agent.json` — Ed25519-signed agent auto-update manifest
- `/govnc/manifest.json` - signed GoVNC client/server manifest (version 1.3.7); `/govnc/GoVNC.exe` and `/govnc/GoVNCServer.exe` are staged from `govnc/`, and the portal downloads `/govnc/GoVNC.exe?v=1.3.7` to avoid stale browser caches

The current executables are SHA-256-verified and their update manifests are Ed25519-signed, but they are **not Authenticode-signed** yet; signing requires a Windows code-signing certificate and a signing step in `scripts/stage-agent.mjs` / `scripts/stage-govnc.mjs`.

## Software lifecycle

Built-in catalog (versions and download URLs come from vendor release feeds):

| App | Channel | Installer | Detection | Integrity check |
| --- | --- | --- | --- | --- |
| Google Chrome | Stable · Enterprise | Official x64 MSI | Uninstall registry `Google Chrome` | Authenticode signer contains `Google LLC` |
| Mozilla Firefox ESR | ESR · x64 | Official Mozilla ESR MSI | Uninstall registry `Mozilla Firefox*` | Authenticode signer contains `Mozilla Corporation` |
| PowerShell 7 | Stable · x64 | Official GitHub release ZIP | OpenRMM app pointer under `C:\Program Files\OpenRMM\apps\powershell7` | SHA-256 when published by the release **and** Authenticode signer `Microsoft Corporation` on extracted `pwsh.exe` |

How it works:

- **Deploy:** pick an app and a device (or all enrolled devices) on the Software page. That creates a `device_software` row with `source='manual'` and pushes the desired manifest to online agents; offline agents receive it on their next connection.
- **Policies:** create persistent **Software policies** targeting all devices, a site, a group, or a device. Each policy row records its target and app; reconciliation computes the union of matching device/app pairs from all enabled policies, inserts `source='policy'` rows (status `pending`), and removes policy-sourced rows that are no longer matched. Manual deployments (`source='manual'`) and auto-install rows (`source='auto'`, PowerShell 7) are never removed by policy reconciliation. Reconcile runs on policy changes, group/site changes, device site assignment, device hello (so OS/build changes update smart-group membership), catalog refresh, and tenant device moves. Deleting or disabling a policy stops managing/updating the app but does not uninstall copies already on endpoints.
- **Reconcile:** the agent detects the installed version, compares it with the target, and if missing/older (and running elevated) downloads, verifies, installs, re-detects, and reports `downloading → verifying → installing → installed` (or `failed` / `reboot_required`). Developer shells that aren't elevated report a clear failure without downloading.
- **Update:** `software_releases` holds the latest known version per app. Every flag refresh, every six-hour cron, and every agent connection retargets managed rows to the latest release and pushes the new manifest, so updates use the same path as installs. Failures are retried on reconnect/next reconcile; no automatic reboots.
- **PowerShell 7:** PowerShell 7.7+ no longer ships an MSI, so OpenRMM installs the official ZIP into a versioned app directory and activates `pwsh.exe` through a pointer. The executor prefers the managed binary, then falls back to a system `pwsh`, then Windows PowerShell 5.1. Other applications that expect `pwsh` on `PATH` are not modified.
- **Catalog refresh:** vendor feeds are queried by the Worker (Chrome versionhistory API, Mozilla product-details + MSI redirect, GitHub latest release + optional `hashes.sha256`). A failed feed keeps the previous release and is shown as a warning. Manual **Refresh versions** is on the Software page; cron runs at minute 23 every six hours.
- **Installed-software inventory & uninstall (agent 0.12.0+):** the agent scans `HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall` and `HKLM\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall` (skipping `SystemComponent=1` and parent-key update entries) on connect, every 12 hours, after uninstalls, and on **Scan software now**, uploading to `POST /agent/v1/software/inventory`. The device page shows the inventory with search, installed version, publisher, size, installed date, catalog match/update badge, and active catalog **Update** action. **Uninstall** requires typing the exact computer name; the server re-validates it, rejects uninstalls for auto-installed apps and policy-managed apps (remove the policy first), removes a matching manual catalog deployment so desired state cannot reinstall it, dispatches one uninstall at a time to an online agent, and records the operation. The agent resolves the registry entry locally, runs `msiexec /x <ProductCode> /qn /norestart` for MSI entries or the registered Quiet/UninstallString otherwise (elevated only), polls the registry up to 60 seconds, reports `running → succeeded` only when the entry disappeared (`verification_failed` if it remains, `failed` on command error), and triggers a post-uninstall inventory rescan. The Gateway interrupts active uninstall operations on agent disconnect; the minute cron sweeps stale operations. All uninstalls and scan requests are audited.
- **Current limits:** no version pinning/rollback, maintenance windows, custom MSI uploads, or generic arbitrary-software update sources yet; inventory covers classic uninstall-registry entries (not Microsoft Store/MSIX or per-user installs); Chrome/Firefox use MSI only; old PowerShell extraction folders are kept (they may be in use by running scripts) until a cleanup feature is added. The installed agent must be updated to 0.12.0+ before it understands software manifests or reports full inventory.

## Monitoring & alerts

**Edge monitoring policy (agent 0.4.0+):** on connect the gateway pushes the tenant's `monitoring_policy` (thresholds, streak count, enabled event logs, 60 s collection interval, 5-minute rollup interval; defaults apply when no row exists in `monitoring_policies`). The agent evaluates CPU/memory/disk rules locally with hysteresis and uploads **state transitions** (open/resolved) with recent metric/event evidence from an in-memory ring buffer. State transitions trigger an immediate upload; otherwise the agent uploads a 5-minute rollup plus the latest-health heartbeat (and any new curated events) to `POST /agent/v1/telemetry` using its device credentials. The server remains the alert lifecycle and email authority: it validates allowed rule keys, stores/updates `alerts` with evidence, dedupes and emails on open transitions only. Older agents that send raw 60-second samples without `policyRevision` are still accepted and evaluated server-side using the same policy.

**Metrics collected (Windows):**
- CPU usage via `GetSystemTimes` deltas
- Physical memory total/available via `GlobalMemoryStatusEx`
- Fixed local disks via `GetLogicalDriveStrings` + `GetDiskFreeSpaceEx`

**Storage model:** `device_health` keeps one latest row per device (overwritten), `metric_rollups` keeps one 5-minute aggregate per device/bucket (avg/min/max CPU, avg/max memory used, minimum free bytes per disk), and `events` keeps curated events. Raw 60-second `metric_samples` rows are no longer stored. Failed uploads stay buffered in memory (up to 500 events, 288 rollups, 128 transitions) and retry on the next cycle; payloads are JSON over HTTPS, capped at 512 KiB.

**Major event profile** (Windows PowerShell `Get-WinEvent`, 150-second lookback with server-side dedupe by device/channel/record id):

| Log | Collected |
| --- | --- |
| System | Levels 1–2 (Critical/Error), plus Warning IDs 7, 11, 17, 18, 19, 47, 51, 129, 153 |
| Application | Levels 1–2 (Critical/Error) |
| Security | IDs 4740 (account locked out) and 1102 (audit log cleared), when auditing emits them |
| Microsoft-Windows-Windows Defender/Operational | IDs 1116, 1117, 5001, 5007 |

The Windows PowerShell child gets a clean `PSModulePath` so collection also works when the agent is launched from a PowerShell 7 shell.

**Built-in alert rules:**

| Rule | Trigger | Resolution |
| --- | --- | --- |
| Low disk | Any fixed volume below 10% free **or** under 5 GiB free (first sample) | Automatic when the volume recovers |
| High CPU | CPU ≥ 90% for 3 consecutive samples | Automatic once a sample is below threshold |
| High memory | Used memory ≥ 95% for 3 consecutive samples | Automatic once a sample is below threshold |
| Device offline | No live agent socket and last contact ≥ 3 minutes ago | Automatic when the agent reconnects and telemetry arrives |
| Fatal hardware error | WHEA-Logger 18 | Manual **Resolve** in the console |
| Disk error / NTFS corruption | Disk 7/11, Ntfs 55 | Manual |
| Unexpected shutdown / BSOD | Kernel-Power 41, EventLog 6008, BugCheck 1001 — collapsed into one `unexpected_shutdown` alert per device | Manual |
| Defender | 1116/1117 (malware, critical) and 5001/5007 (protection changed, warning) | Manual |
| Account lockout / audit log cleared | Security 4740 / 1102 | Manual |

Other collected events (service 7031/7034, Application Error 1000, Windows Update 20, WDI corrected hardware errors, Disk 51/153, etc.) are stored and shown in **Monitoring → Major events** but do not page by default yet.

**Job cancellation and stale-job reconciliation:** running scripts can be canceled from the Scripts page or device console. The Gateway DO sends a `cancel` frame to the agent, which kills the PowerShell process tree and reports a `cancelled` job; agent 0.6.0+ is required for live cancellation. Jobs not yet started are canceled directly. If an agent never reports a final result (offline/crashed or an older agent that ignores cancel), the minute cron marks the job `timed_out`/`failed` once its timeout plus a 2-minute grace (or a 90-second cancel grace) elapses so nothing stays "running" forever.

**Addresses:** agents 0.6.0+ report their primary LAN IPv4 (default-route source, excluding loopback/APIPA); the Devices table shows it (older agents show `—`). The Worker records the public/WAN IP from the `CF-Connecting-IP` header on enrollment, agent connect, and telemetry; the device detail page shows both LAN and public IP.

**Email notifications:** Cloudflare Email Service outbound via the Worker `send_email` binding `EMAIL` (`env.EMAIL.send(...)`, no API key). The sender domain (for example `rmm.builtnetworks.com`) must be onboarded to Cloudflare Email Service for this account; Cloudflare manages its bounce MX/SPF/DKIM records. Emails are sent once per open alert: repeated occurrences while an alert is open update the alert detail without resending. Missing configuration or send errors (including `E_SENDER_DOMAIN_*` / `E_RECIPIENT_*`) are recorded on the alert (`notify_error`) and shown in the UI; telemetry ingest never fails because email failed. Recovery emails are not sent in v1. Recipients come from the workspace **Settings** page when configured (otherwise falling back to the Worker-level `ALERT_EMAIL_TO`); workspace settings also set a minimum severity for email and can suppress patch/vulnerability alert emails while still recording those alerts in the console. The sender comes from `ALERT_EMAIL_FROM`. A five-minute security posture tick opens/resolves `patch_overdue` alerts (missing security updates past the effective policy/workspace deadline) and `vulnerability_sla` alerts (open critical/important findings older than the SLA, exempting accepted-risk findings).

Set the sender/recipient values with Wrangler (or the dashboard) after onboarding the sender domain:

```powershell
"OpenRMM Alerts <alerts@rmm.builtnetworks.com>" | pnpm --filter @rmm/web exec wrangler secret put ALERT_EMAIL_FROM
"support@yourdomain.com" | pnpm --filter @rmm/web exec wrangler secret put ALERT_EMAIL_TO
```

Local development simulates the `EMAIL` binding in Wrangler (messages are logged rather than sent). Use `remote: true` on the binding temporarily if you need real sends from local dev.

**Workers cron (three schedules):**
- `* * * * *` - offline detection, stale-alert/stale-job cleanup, scheduled patch dispatch + stale patch reconciliation, patch policy auto-install (`runPatchPolicyTick`, respecting maintenance windows), stale software-uninstall sweep (`runSoftwareTick`), agent update nudges, retention pruning, and every five minutes the security posture tick (`runSecurityPostureTick`: overdue patch + CVE SLA alerts)
- `23 */6 * * *` — software catalog refresh, policy reconciliation, and Windows vulnerability catalog/assessment sync (`runVulnerabilityTick`)
- `11 * * * *` - hourly third-party advisory sync (`runThirdPartyTick`, one due product per run, 24-hour NVD cache, then application assessment)

**Retention:** 5-minute metric rollups 30 days; major events 30 days; resolved alerts 30 days; open alerts remain until resolved; `device_health` keeps the latest sample per device. Correlation rules (failed-logon aggregation, service crash loops, update failure counts) and a per-tenant policy editor UI are not implemented yet (the `monitoring_policies` plumbing and policy push are in place). Metric storage is D1 for the current 20–300 seat target and should move to a time-series store if the fleet grows much larger.

## Remote access

Remote access v1 uses VNC with an on-demand server and a WebSocket relay:

```text
Operator GoVNC (govnc://#relay=...) --WSS Authorization: Bearer--> /remote/connect (no query ticket)
   inner VeNCrypt TLS 1.2 (viewer pins certificate SHA-256)
                                                            |
                                             RemoteSession Durable Object (per session)
                                                            |  relays TLS-encrypted RFB binary frames
Device OpenRMMAgent --launches--> GoVNCServer.exe --WSS--> /agent/v1/remote/connect?session=...
                                   (logged-in user's desktop, outbound only)
```

- **Nothing runs by default:** no VNC service is installed or listening; `GoVNCServer.exe` is started only when a signed-in workspace member clicks **Remote access** for an online device and is killed on viewer disconnect, operator **End session**, agent disconnect, or the 30-minute expiry.
- **Outbound relay only:** the endpoint never opens a local TCP port; both the server and viewer connect outbound over TLS WebSockets to a per-session `RemoteSession` Durable Object with one server and one viewer socket, a size-bounded pre-viewer buffer, idle/close teardown, and an expiry alarm.
- **Session credentials & end-to-end transport:** the server uses a per-session random token (stored hashed in D1); the viewer uses a short-lived HMAC ticket (max 5 minutes) bound to session + tenant + operator. Tickets are placed in the `govnc://` / relay URL **fragment** (never sent in an HTTP request) and GoVNC sends them in `Authorization: Bearer`; browser realtime/terminal WebSockets send them via `Sec-WebSocket-Protocol` (`rmm.v1`, `rmm.ticket.<token>`). Each server request ends any previous live session for that device. GoVNC 1.3.6 / `GoVNCServer.exe` negotiate VeNCrypt 0.2 X509None with an ephemeral self-signed TLS 1.2 certificate per session; the endpoint sends the certificate SHA-256 through `remote_session_status`, D1 stores it (`remote_sessions.tls_fingerprint`), and GoVNC pins it (`--tls-fingerprint` embedded in the relay fragment). The relay Durable Object therefore relays ciphertext only.
- **Endpoint isolation & lock screen:** when running as the LocalSystem service, the agent duplicates its own SYSTEM token, assigns it to the active session (`TokenSessionId`) and launches `GoVNCServer.exe` into that session via `CreateProcessAsUser` (preferring an active console user, falling back to an active RDP user session, then the console logon screen). `GoVNCServer` (1.3.5+) owns capture on a dedicated MTA worker thread with no windows or COM state, follows the current input desktop (`Default` or `Winlogon`/secure desktop), captures with direct GDI `BitBlt(SRCCOPY | CAPTUREBLT)` into a reusable buffer and falls back to `Graphics.CopyFromScreen`. Input has its own MTA thread that attaches to the active input desktop and injects keys/mouse through `SendInput` (plain printable input uses `KEYEVENTF_UNICODE`, with Unicode keysyms and a lock-screen-safe mouse path); clipboard sync runs on a separate Default-desktop STA thread paused on secure/locked desktops. Ctrl+Alt+Del is intercepted before injection and sent to the agent's Session-0 SAS listener (`Global\OpenRMM-GoVNC-SAS`, SYSTEM-only DACL), which calls `SendSAS(FALSE)`; the LocalSystem agent enables the `SoftwareSASGeneration` Services bit only while a VNC session is active and restores the prior policy after the last session ends. Capture **preflight runs before the relay WebSocket connects**; failures include session/activeConsole/window-station/thread-desktop/input-desktop/Win32 diagnostics in the fatal reason reported to the portal. Agent 0.10.3+ runs the SAS bridge and keeps the last 30 GoVNC session logs under `C:\ProgramData\OpenRMM\remote\logs`.
- **Transport performance, cursor & clipboard (GoVNC 1.3.1+):** the server negotiates `SetEncodings` and uses **ZRLE** for GoVNC viewers (standard 64×64 TRLE tiles + connection-wide zlib stream with sync flush; `Raw` fallback), reducing a typical 1920×1200 initial frame from ~9 MB raw to ~150–200 KB. The update loop is event-driven (wakes on FramebufferUpdateRequest, coalesces requests, reuses one allocation-free capture buffer, caps update cadence, and logs session stats such as updates/bytes/encoding). Cursor shape changes are sent with the RFB Cursor (`-239`) pseudo-encoding so operators see the remote I-beam/resize/hand cursor; clipboard text uses UTF-8 on the normal desktop via an advertised `-31001` capability with Latin-1 fallback, up to 1 MiB, with faster clipboard-sequence polling and contention retry without dropping a pending change. Clipboard remains disabled on the secure desktop and on the Windows 11 lock screen (detected via input desktop or foreground `LockApp.exe`/`LogonUI.exe`). `GoVNC.exe` still prefers `ZRLE`/`Hextile`/`Raw` and updates `RemoteView` scaling as before (HighQualityBilinear fit, exact 1:1 when unscaled).
- **Viewer (GoVNC 1.3.7):** GoVNC (vendored source in `govnc/`, MIT) adds a WebSocket relay transport (`--relay <wss-url>`). Running `GoVNC.exe` normally copies itself to `%LOCALAPPDATA%\OpenRMM\GoVNC.exe` and registers the per-user `govnc://` handler to that stable path, so downloading and running a newer viewer updates the same handler target instead of leaving Windows pointed at an old copy in Downloads. The session modal polls until the endpoint server connects and reports its TLS fingerprint, then enables **Open in GoVNC**; it does not rely on a scripted launch because browsers block automatic external-protocol launches without a user click. If the viewer has not connected after 6 seconds, the modal explains that an older GoVNC may be installed and offers a cache-busted **Download GoVNC 1.3.7** link; running it once updates the handler. If the server fails, the modal shows **Remote session failed** with the concrete reason and a **Try again** button. The viewer retries transient relay network failures briefly and reports clear messages for rejected/expired tickets (401/403) and ended/unavailable sessions (404/410); operator-side diagnostics are appended to `%TEMP%\OpenRMM-GoVNC.log` (or `GOVNC_CLIENT_LOG`). The modal also offers **Copy command** and a **Download GoVNC** link whose URL is versioned (`/govnc/GoVNC.exe?v=1.3.7`) to defeat cached old binaries.
- **Audit:** `remote.session_requested` and `remote.session_ended` are written to `audit_events`; `remote_sessions` stores lifecycle/status/expiry and a hashed server token.

**Build GoVNC:** requires Windows and the .NET Framework `csc.exe`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File govnc\build.ps1
pnpm stage:govnc     # copies dist\GoVNC.exe + GoVNCServer.exe + manifest.json into apps/web/public/govnc
```

The compiled executables are committed under `apps/web/public/govnc` because Cloudflare's Linux build image cannot run Windows `csc.exe`; `scripts/stage-agent.mjs` builds the Go agent separately.

## Interactive terminal

The **Terminal** action on the Devices table (or **Start terminal** on a device page) opens an ephemeral interactive PowerShell session:

```text
Browser terminal panel --WSS /terminal/connect (ticket in Sec-WebSocket-Protocol)--> Gateway Durable Object
                                                              | terminal_open / input / interrupt / close
Device OpenRMMAgent <--agent control WebSocket--> Gateway
  |-- child pwsh.exe / powershell.exe (piped stdin/stdout/stderr, runs as LocalSystem)
```

Terminal tickets are delivered in `Sec-WebSocket-Protocol` (not query strings); browser realtime events use the same scheme. Terminal frames are protected by the authenticated agent WebSocket and TLS to the Cloudflare edge, but do not yet have an additional browser-agent application-layer E2E key.

- **Persistent REPL:** `pwsh` 7 is preferred with Windows PowerShell 5.1 fallback (or force 5.1). The shell starts with `-NoExit` and reads commands from stdin, so variables, functions, `Set-Location`, and module state persist between submitted lines. Output streams live over the agent WebSocket; ANSI/VT sequences are stripped for plain-text display.
- **Interrupt:** **Interrupt** (or Ctrl+C on an empty input) kills the PowerShell process tree and immediately starts a fresh shell with the same terminal id — a reliable stop for stuck native commands like `ping -t`.
- **Auth & isolation:** `startTerminalFn` requires a signed-in workspace member, verifies the device belongs to the tenant and is online, and mints a short-lived HMAC ticket (scope `terminal`, bound to terminal/device/tenant/operator/engine). The ticket is verified at `/terminal/connect` before the WebSocket reaches the Gateway DO, which routes frames only between the ticket's device/tenant and the matching terminal socket.
- **Ephemeral lifecycle:** terminal sessions are not stored in D1; no PowerShell process runs unless an operator starts a terminal. The shell is killed on **Disconnect**, browser socket close, agent control disconnect/reconnect, or agent shutdown. `terminal.session_started` is written to `audit_events`. Requires agent 0.8.0+.

## Windows patch management

The **Patches** page inventories Windows Update on each endpoint, installs selected updates manually or on a schedule, and controls restarts:

```text
Operator Patches page — scan / install now / schedule / cancel / reboot
        │ Gateway DO RPC + control socket frames
Device OpenRMMAgent (patch.Manager) ── embedded PowerShell + Windows Update Agent COM API
        │ POST /agent/v1/patches (scan inventory), patch_operation_status frames (progress/results)
   D1: device_patch_status, patch_operations, patch_policies + minute cron runPatchTick / runPatchPolicyTick
```

- **Scanning:** the agent runs an automatic scan shortly after connecting and every 12 hours, plus **Scan now**. The embedded PowerShell script uses `Microsoft.Update.Session` (no third-party module) to report missing software and driver updates (UpdateID/revision, KBs, title, Microsoft categories, MSRC severity, size, reboot behaviour, downloaded state) plus OS build and reboot-pending state, then uploads the inventory to `POST /agent/v1/patches`. Failed scans mark `state='error'` and keep the last successful inventory. On successful uploads the server preserves each update's `firstSeenAt` timestamp in the stored `missing_json` so policy deferrals measure how long an update has been missing on that device. WSUS/Windows Update policy on the endpoint is respected.
- **Drivers:** driver updates are returned and shown in a separate **Drivers** category with a warning; they are never selected by **Select security & critical** and are unchecked by default.
- **Install options:** select updates in the per-device panel and either **Install selected** now or **Schedule**. Both offer **Restart automatically if required** (unchecked by default): after updates finish, the endpoint schedules `shutdown /r /t 60` with a native notice and the UI shows a live countdown plus **Cancel restart** (`shutdown /a`). Leaving it unchecked keeps the device online in **Reboot required** state. A standalone **Restart device** action with confirmation is also available on the Patches page and device card.
- **Scheduling:** scheduled operations are stored with a UTC `scheduled_for` (chosen in the operator's browser timezone) and dispatched by the existing every-minute Worker cron (`runPatchTick`). If the device is offline at the scheduled time, the operation shows **Waiting for device** and retries for 30 minutes before being marked **Missed**; scheduled operations can be **Run now**, **Reschedule**, or **Cancel**, and running installs can be canceled (agent kills the process tree and reports `cancelled`). One active/scheduled operation per device is enforced. Stale active operations are reconciled to `interrupted` when the agent stays offline, or timed out after 4 hours online.
- **Patch policies:** admins manage persistent rules on `/patches` targeting all devices, a site, a group, or one device. Each policy selects an update scope (**Security & critical updates** or **All non-driver updates**), deferral days (0-30, measured from each update's `firstSeenAt`), precedence (0-999), reboot behavior (`never` / `if_required`), an optional **maintenance window** (allowed weekdays, local start/end times, IANA time zone; windows crossing midnight work, and no window means any time), a per-policy **install deadline** in days (0 uses the workspace deadline from Settings), and enabled state. Every device uses its highest-precedence matching enabled policy; equal precedence favors the more specific target (device, then group, then site, then all devices), then the most recently updated policy. Each minute `runPatchPolicyTick` evaluates online devices with a successful scan: updates eligible after deferral are installed automatically inside the maintenance window via a normal `patch_operations` row (`requested_by='system:patch-policy'`, capped at 100 per operation with critical/security prioritized), skipped when the device has an active operation or runtime reboot pending, and retried no sooner than 6 hours after an attempt. Drivers are never auto-installed. Security updates still missing past the effective deadline surface as `patch_overdue` alerts and mark the device **Critical** in Reports/Approval posture views.
- **Agent/API:** agent 0.9.0+ handles `patch_scan`, `patch_install`, `patch_cancel`, `patch_reboot`, `patch_reboot_cancel`, reports `patch_operation_status` frames (stages, progress, per-update results), and runs at most one install at a time. `RMM_PATCH_TEST=1` enables a deterministic fake scan/install/reboot backend for local E2E tests without touching Windows Update.
- **UI:** `/patches` shows fleet summary cards, a **Patch policies** panel, a device table with missing counts/effective policy/status/actions, a per-device update panel grouped by Microsoft category with checkboxes, first-seen times and Recently installed hotfixes, active/scheduled and recent operation lists, and install/schedule/reboot/reschedule dialogs. Device detail has a **Windows updates** card with last scan, OS build, missing counts, reboot state, **Scan now**, **Restart device**, **View patches**, and pending active operation status.
- **Audit:** `patch.scan_requested`, `patch.install_requested`, `patch.install_scheduled`, `patch.install_rescheduled`, `patch.install_canceled`, `patch.reboot_requested`, `patch.reboot_canceled`, `patch.policy_created`, `patch.policy_updated`, `patch.policy_deleted`, `patch.policy_auto_install`.
- **Remediation loop & reporting:** patch scans now immediately reassess that device against the cached Microsoft vulnerability catalog (when the release catalog is under 24 hours old), so a patched endpoint resolves findings right after its post-install scan. `/reports` provides patch compliance %, open CVE counts, 30-day remediation rate, patch operation success rate, per-device combined posture, and CSV exports; `/settings` configures alert recipients, deadlines, and 2FA/uninstall-approval policies. Remaining patch gaps: broader third-party update sources beyond the managed catalog and richer recurring schedule/report-delivery options.

## Vulnerability assessment

The **Vulnerabilities** page (`/vulnerabilities`) assesses Windows OS CVEs from the Microsoft Security Update Guide (MSRC SUG v2 OData API) and supported third-party application advisories from the NVD CVE API:

```text
Microsoft MSRC SUG API (release advisories + affectedProduct fixed builds)
        - 24h cache - admin Sync advisories / 6h cron / lazy first page load
   D1: vuln_sync_state, vuln_advisories, vuln_affected_products
        - runVulnerabilityTick compares each device installed OS build with fixed builds

NVD CVE API (virtualMatchString per supported product: Chrome, Firefox/ESR, PowerShell 7)
        - 24h cache - hourly cron / background refresh on page load or Sync advisories
   D1: third_party_sync_state, third_party_advisories (version ranges/exact versions)
        - third-party assessment matches device_software_inventory versions
   D1: device_vulnerability_status, device_vulnerabilities (OS + application findings)
        - /vulnerabilities page + /patches or /software links + reports + audit
```

- **Catalog sync:** fetches the latest release's non-Mariner customer-action advisories (title, description, severity, CVSS, impact, exploited/publicly-disclosed flags) and, for each Windows product used by enrolled devices, that product's affected CVE rows including their KB articles and fixed build numbers. Data is cached for 24 hours; a new release replaces the previous catalog rows (historical findings keep their own snapshots). Only the latest release is kept in the catalog tables to bound D1 growth.
- **Product matching:** devices with a four-part OS build from `device_patch_status.os_build` (falling back to a four-part `devices.os_version` when no patch scan exists) are matched by architecture/build/caption to `Windows 10 Version <ver> for <arch>`, `Windows 11 Version <ver> for <arch>` (builds mapped to 21H2, 22H2, 23H2, 24H2, 25H2, 26H1, or 26H2), `Windows Server 2019`, `Windows Server 2022`, or `Windows Server 2025`. Devices with no scan, an unsupported OS/build mapping, or a build without a revision are listed with an explanatory assessment status rather than guessed findings.
- **Finding evaluation:** for each affected-product CVE, the standard Security Update KB article is preferred over Hotpatch entries; if the device's installed build is lower than the fixed build (same major/minor/build prefix), an open finding is upserted with the installed/fixed builds, KB list, severity, CVSS, impact, and advisory text, preserving `detected_at`. Findings absent on the next assessment are marked `resolved` with `resolved_at`; devices whose assessment inputs (build, release, product, catalog sync time) are unchanged are skipped to keep cron work small.
- **Third-party application advisories (Phase 1):** `server/vulnerabilities/nvd.ts` syncs NVD CVE data for supported product mappings present in the fleet's software inventory: **Google Chrome** (`google:chrome`), **Mozilla Firefox ESR** (`mozilla:firefox_esr`), **Mozilla Firefox** (`mozilla:firefox`), and **PowerShell 7** (`microsoft:powershell`). Product matching uses the uninstall registry name/version; managed Firefox deployments are treated as ESR even if the registry name omits "ESR" because the software catalog deploys ESR; unmanaged Firefox without an ESR marker uses the regular Firefox advisory product. NVD configurations are flattened into version ranges (`start/endIncluding/Excluding`) and exact-version lists; unversioned wildcard CPE matches are ignored rather than flagging every version. Synced rows replace only after a complete fetch, use a 24-hour cache, are rate-limited (5 requests/30 s without a key; optional `NVD_API_KEY` raises the limit), and advance one product per background invocation while an hourly cron (`11 * * * *`) drains stale products. Severity is normalized to Critical/Important/Moderate/Low. `third-party-assess.ts` runs globally after a product sync completes and per device after successful software inventory upload (cached checks stay read-only), upserts application findings keyed by device + product + CVE (preserving workflow/detected time), resolves findings when an app is upgraded/removed, and stores current installed/fixed versions, vendor, and app id. OS and application assessments filter to their own finding type, so one pipeline cannot resolve the other's findings. Supported apps absent from the inventory are not synced; unsupported installed apps are not guessed and remain visibly uncovered. See `NVD_API_KEY` in Deployment if syncing several products frequently.
- **Remediation & workflow:** every open finding has a **Remediate** action. For Windows OS findings, the server maps the fixing KB(s) to missing updates in the device's latest Windows Update scan, creates a normal `patch_operations` install (reboot mode `never`), dispatches it over the Gateway, and marks the finding `remediating` with its patch operation id; patch upload immediately reassesses that device against the cached OS catalog, resolving the finding once the build reaches the fixed build. For application findings linked to a managed catalog app, Remediate retargets the app's `device_software` desired-state row to the latest catalog release (queued for offline devices, pushed immediately with `refreshAllSoftware` for online agents) and records `remediation_ref` (`appId@version`); the next successful inventory scan reassesses the device and resolves the finding when the installed version is no longer affected. Applications not in the managed catalog can be acknowledged/accepted-risk but cannot be auto-updated and show as manual remediation. Findings also track operator workflow: **Acknowledge** (member), **Accept risk** (Owner/Admin, requiring a justification note; exempts the finding from CVE SLA alerts but keeps it visible and count-able as accepted risk), and **Reopen** (clears patch-op/remediation links). Accepted-risk notes and workflow transitions are audited (`vulnerability.workflow_updated`, `vulnerability.remediation_requested`).
- **UI:** the page header shows MSRC and third-party catalog sync status/product/advisory counts; filters cover search, severity, device, **finding type (All / Windows OS / Applications)**, and status. OS findings link their primary KB and **Open patches**; application findings link the NVD advisory and **Open software**, show installed vs fixed app versions and managed-catalog status, and show a Remediate button disabled for non-catalog apps. The OS device-assessment table remains OS-specific; the findings table covers both types. Findings are paginated with workflow badges/actions and admin **Sync advisories** triggers an MSRC refresh plus background third-party sync. Audit records `vulnerability.catalog_synced`.
- **Alerting and SLA:** the five-minute security posture tick opens a `vulnerability_sla` alert per device when open critical/important findings (OS or application, not accepted-risk) have been open longer than the workspace **Vulnerability remediation SLA** (default 7 days, 0 disables), and resolves it automatically when findings resolve, are accepted, or the threshold is raised. Reports split open findings into OS vs application, show top vulnerable applications by affected devices, and include OS/app counts in device posture and CSV exports.
- **Scope note:** OS assessment covers Windows builds from MSRC SUG. Third-party assessment covers the supported managed catalog products above only; generic coverage for arbitrary installed applications and third-party app update sources beyond the managed catalog are future work. NVD sync requires outbound Worker HTTPS access to `services.nvd.nist.gov`; without `NVD_API_KEY` it obeys the public 5-requests/30-second limit.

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

`pnpm e2e` signs in with (or creates) `admin@builtnetwork.test` / `E2E-Strong-Passphrase-2026!` in the local database, issues an enrollment token, writes the same `bootstrap.json` the installer writes, starts the staged agent (with deterministic `RMM_PATCH_TEST=1` and `RMM_SOFTWARE_TEST=1` backends), asserts that bootstrap enrollment saves `identity.json` and removes `bootstrap.json`, then runs PowerShell commands through the UI (including a large-output command that verifies the D1 preview + R2 full-output flow), checks exit codes and latency, checks the Devices table, device Software view, catalog Software table, Scripts page (built-in run, live cancellation of a sleeping job, custom script save/delete), Monitoring, runs stateful interactive PowerShell commands plus Interrupt/restart through `/terminal/connect`, verifies Windows Update scan/install/scheduled cron dispatch/cancel/restart countdown and the device patch card, verifies full installed-software inventory + typed-computer-name uninstall confirmation + post-uninstall rescan, and starts/relays/ends an on-demand remote VNC session through the RemoteSession Durable Object (including pinned VeNCrypt TLS, ZRLE frame, cursor, and Unicode clipboard round-trip). Screenshots go to `artifacts/`. The vulnerability catalog/UI is additionally covered by unit tests and was exercised locally against the live MSRC SUG API.

To reset local state for a clean first-run flow, stop the dev server, remove `apps/web/.wrangler/state`, and run `pnpm db:migrate:local`. Never use the E2E credentials outside local development.

## Repository layout

```text
apps/web/                  TanStack Start console + Cloudflare Worker
  public/install.ps1       Installer/upgrader/uninstaller served at /install.ps1
  public/download/         Generated agent + SHA-256 (gitignored, staged before dev/deploy)
  src/server.ts            Custom Worker entry: /agent/v1/*, /realtime/connect, /terminal/connect, /remote/connect, TanStack
  src/server/gateway/      Agent API, Gateway + RemoteSession Durable Objects, HMAC tickets, crypto, patch upload API
  src/server/functions/    Authenticated server functions (devices, jobs, workspace, software, scripts, remote, terminal, patches)
  src/server/patches/      Patch row/view helpers, page data, patch policy evaluation, minute-cron scheduler/stale sweep/policy auto-install
  src/components/          Shared UI components (InteractiveTerminal, JobStatusBadge, PatchRebootBanner)
  src/server/scripts/      Built-in diagnostic/maintenance runbooks
  src/server/software/     Catalog definitions, policy reconciliation, inventory data/tick, page data, version comparison, vendor feed sync
  src/server/vulnerabilities/ MSRC SUG catalog sync, Windows product mapping, CVE assessment tick, page data
  src/server/monitoring/   Alert engine, Cloudflare Email Service adapter, policy, offline tick + retention
  src/db/                  Drizzle schema (Better Auth + app tables) and migrations
  src/routes/              Login, setup, overview, devices, device command console
  src/lib/                 Auth client, formatters, realtime WebSocket hook
packages/protocol/         Zod message + HTTP schemas shared by console/gateway
agent/                     Go Windows agent
  cmd/rmm-agent/           CLI, daemon loop, Windows service handler
  internal/executor/       PowerShell 7/5.1 runner, streaming, timeout + tree kill
  internal/agent/          WebSocket client, enrollment, reconnect logic
  internal/software/       Desired-state reconcile, download/hash, MSI + ZIP installers
  internal/softwareinv/    Installed-software registry inventory, verified uninstall, test-mode backend
  internal/apps/           Versioned portable app pointer under Program Files\OpenRMM\apps
  internal/state/          identity.json + bootstrap.json persistence
  internal/telemetry/      CPU/memory/disk + curated event collectors, edge rules, rollups, uploader
  internal/netinfo/        Primary LAN IPv4 detection for device display
  internal/remote/         On-demand GoVNCServer download/launch, user-session creation, watchdog
  internal/terminal/       Ephemeral interactive PowerShell/Bash shells for the web terminal
  internal/patch/          Windows Update scan/install scripts, reboot scheduling, test-mode backend
  internal/updater/        Agent manifest check, verified download, Windows helper swap/restart
govnc/                     Vendored GoVNC client + new GoVNCServer source and build script
apps/web/public/govnc/     Committed GoVNC.exe, GoVNCServer.exe, manifest.json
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
- **D1** stores auth tables, organizations (tenants), members, devices, enrollment tokens, jobs, telemetry, alerts, and audit events. Job rows keep a 16 KiB output preview; full outputs above that threshold live in R2 bucket `openrmm-output` and are fetched on demand.
- **R2** (`OUTPUTS` binding) holds large job outputs. Raw metric retention cleanup now deletes per device via the `(device_id, ts)` primary key, and the redundant time indexes were dropped to reduce D1 write amplification.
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
- Secrets set in Cloudflare (never in the repo): `BETTER_AUTH_SECRET`, `REALTIME_TICKET_SECRET`, `BETTER_AUTH_URL=https://rmm.builtnetworks.com`, `DATA_ENCRYPTION_KEY` (AES-256-GCM job/script/audit encryption), `JOB_SIGNING_PRIVATE_KEY` (base64 Ed25519 seed used to sign jobs; public key embedded in agent 0.11.0+). Email sender/recipient values (`AUTH_EMAIL_FROM`, `ALERT_EMAIL_FROM`, `ALERT_EMAIL_TO`) are configured separately in the Worker; `PLATFORM_ADMIN_EMAILS` is a Worker var.
- Build-time Cloudflare Workers Builds secret: `RMM_SIGNING_PRIVATE_KEY` (same base64 Ed25519 seed; signs the staged `rmm-agent.json` manifest during `pnpm stage:agent`). The local fallback is `.local/artifact-signing.key` (gitignored). Generate a seed with Node/PowerShell (`[Convert]::ToBase64String((1..32 | % { Get-Random -Maximum 256 }))` or crypto.randomBytes) and keep it safe: changing it requires embedding the new public key in the agent and re-signing GoVNC's staged manifest.
- Platform tenant manager: `/admin` is restricted to `PLATFORM_ADMIN_EMAILS` (comma-separated emails; currently `curtis@builtnetworks.com` in `wrangler.jsonc`). It creates tenants, adds existing accounts, generates invite links, and moves devices with jobs/software/inventory/uninstall operations/patches/health/alerts/sessions/vulnerability data. Moving the device clears its site assignment, removes old device-group memberships, internal notes, policy-sourced software rows, and device-targeted software/patch policies before reconciling both workspaces; online agents are evicted and reconnect into the target tenant automatically.
- Email alerts: `EMAIL` `send_email` binding (configured in `wrangler.jsonc`); set `ALERT_EMAIL_FROM`. Workspace Owners/Admins can configure per-tenant alert recipients, minimum severity, and security alert email toggles on `/settings`; Worker-level `ALERT_EMAIL_TO` remains the fallback when a workspace has no recipients. Auth/invite email uses `AUTH_EMAIL_FROM` (falls back to `ALERT_EMAIL_FROM`); without it, invite links remain copyable and password-reset/verification pages explain that email delivery is not configured.
- Device identity: agent 0.11.0+ encrypts `deviceSecret` in `identity.json` with Windows DPAPI (current service account scope) and transparently migrates existing plaintext identities on load.
- Release signing key: create `.local/artifact-signing.key` containing a base64 32-byte Ed25519 seed before running `pnpm stage:agent`/`pnpm stage:govnc` locally; the matching public key is `agent/internal/signing/signing.go` `PublicKeyBase64`.
- Crons: `* * * * *` (monitoring/alert/offline tick, patch dispatch/stale sweep, patch-policy auto-install with maintenance windows, stale software-uninstall sweep, agent update nudges, daily retention cleanup at minute 17 UTC, and every five minutes the security posture tick for overdue-patch/CVE-SLA alerts), `23 */6 * * *` (software catalog sync + policy reconciliation + Windows OS vulnerability catalog/assessment sync), `11 * * * *` (third-party NVD advisory sync, one due product per run). Schema is through `0016_third_party_vulnerabilities.sql` (generalized OS/application findings, third-party advisory catalog/sync state, prior 0015 workspace settings/approvals/maintenance/workflow columns). Optional `NVD_API_KEY` Worker secret raises the NVD rate limit; without it sync follows the public 5-requests/30-second limit.

To ship an update:

```powershell
pnpm test
pnpm typecheck
pnpm agent:test
pnpm db:migrate:remote              # when the schema changed first
pnpm deploy                         # if deploying manually: stages signed manifests + builds + wrangler deploy
# Pushing to main also triggers Cloudflare Workers Builds (uses the RMM_SIGNING_PRIVATE_KEY build secret).
```

To release an agent update, bump `AgentVersion` in `agent/internal/agent/agent.go`, then run `pnpm stage:agent`/`pnpm deploy` so `rmm-agent.json` (with an Ed25519 signature) and the binary checksum are regenerated and served. Agents 0.5.0+ pick it up automatically within six hours; the console shows the new `agent_version` after they reconnect. GoVNC client/server changes require `govnc/build.ps1` then `pnpm stage:govnc` (which signs `apps/web/public/govnc/manifest.json`).

`wrangler.jsonc` uses the production D1 id; local development data is stored separately under `apps/web/.wrangler` and is keyed by that id, so a fresh clone needs `pnpm db:migrate:local` once.

The repo name is `openrmm`; the product UI is branded BuiltNetwork RMM. No license file has been chosen yet.

## Security notes / current limitations

- PowerShell runs as the agent's process identity — **LocalSystem** for the installed service. Treat the console as remote code execution; protect admin credentials and MCP/Cloudflare access accordingly.
- Enrollment tokens are one-time, tenant-scoped, hashed in D1, and valid for 24 hours. The installer writes the token to `bootstrap.json` on a SYSTEM/Administrators-only directory; the service deletes it after a successful enrollment and never logs it. A failed install may leave it behind until expiry — delete `bootstrap.json` when retrying or run the uninstaller with `-Purge`.
- Agent downloads and auto-updates are protected by **Ed25519-signed manifests** (agent 0.11.0+; GoVNC server manifest verified by the agent) plus SHA-256 verification and rollback if the restarted service fails. **Authenticode signing is not configured yet**, so Windows will show an unknown publisher and SmartScreen may warn until a code-signing certificate is available.
- Pushed PowerShell jobs are **Ed25519-signed** by the Worker (`JOB_SIGNING_PRIVATE_KEY`) and verified by agent 0.11.0+ against the embedded public key; unsigned/tampered jobs are rejected. The worker refuses to dispatch unsigned jobs when the signing key is missing.
- Device secrets in `identity.json` are encrypted with **Windows DPAPI** (current service account scope) by agent 0.11.0+; existing plaintext identities migrate automatically on load and stay in an ACL-restricted state directory.
- **Security controls** - Better Auth session cookies are `HttpOnly`, `SameSite=Lax`, and `Secure` on HTTPS; passwords are hashed by Better Auth with a minimum 12-character length; sessions expire after 12 hours, rotate hourly, and use a 5-minute signed cookie cache. Tenant checks live in every server function and Durable Object attachment handler; device/enrollment secrets are stored as SHA-256 hashes and compared in constant time. D1-backed rate limits cover sign-in/sign-up, 2FA, password reset, email verification, organization/invite routes, invitation accept, and agent enrollment; repeated password failures lock that account for 15 minutes after 8 attempts and 2FA failures lock after 5. HTTP responses carry a tailored CSP (`script-src 'self' 'unsafe-inline'`), `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, COOP, HSTS on HTTPS, and `install.ps1` only allows `http://` for loopback development. Job scripts/output, saved custom scripts, device notes, and audit metadata are AES-256-GCM encrypted at application level with `DATA_ENCRYPTION_KEY`; daily retention removes terminal jobs/R2 outputs after 30 days, audit rows after 1 year, and expired sessions/verifications/rate-limit rows. Software inventory uploads use device bearer credentials and bounded Zod validation; uninstall requests require a workspace member, server-side exact computer-name confirmation, block auto-installed/policy-managed catalog apps, dispatch only a registry scope/key (never a server-supplied command), run elevated via the LocalSystem service, verify registry removal, and are audited. Workspace **Settings** adds admin-managed alert recipients/minimum severity, enforced 2FA (members without an enrolled authenticator can only open Security to enroll), optional second-admin approval for uninstalls (`approval_requests`; requester cannot approve their own request), and patch/vulnerability SLA thresholds; every change is audited. CSV exports neutralize spreadsheet formula injection and record `report.exported`.
- **Remaining hardening / limitations:** Authenticode signing still needs a Windows code-signing certificate; Better Auth stores bearer session tokens in D1 (mitigated by shorter rotating sessions and tightly scoped D1 access, not token hashing); PowerShell/software/patches still run as LocalSystem with full-fleet access for technicians (no per-command allow/deny lists or approval workflow for scripts/terminal/remote access yet - only the workspace-wide 2FA requirement and uninstall approval setting exist); interactive terminal frames do not yet have browser-agent application-layer E2E encryption (VNC has VeNCrypt TLS + pinning); email verification/reset/invites require configuring the Cloudflare `EMAIL` binding and sender address; agent, console, and relay TLS terminates at the Cloudflare edge; CSP allows inline scripts/styles. Per-tenant settings cover alert recipients, minimum severity, security email opt-out, 2FA enforcement, uninstall approval, and patch/CVE deadlines/SLA; per-tenant quotas/rate limits and SSO/passkeys are not implemented.
- Software installation/uninstallation requires an elevated agent (the installed service is LocalSystem; a manual console agent launched from a normal shell reports that administrator rights are required). Vendor installers run silently with no forced browser close or reboot; `3010`/`1641` are reported as reboot required. Uninstall uses the application's registered Windows Installer product code or QuietUninstallString/UninstallString; it covers classic uninstall-registry entries (not Microsoft Store/MSIX apps or per-user profiles), cannot be canceled from the UI once dispatched (agent timeout 20 minutes; Gateway interrupts on disconnect), and refuses catalog apps managed by an enabled software policy or auto-install (remove the policy first; a matching manual catalog deployment is removed automatically).
- The agent still uses a system PowerShell 7 when no OpenRMM-managed copy exists; automatic PowerShell 7 installation is part of the software reconcile path and takes effect on the next job.
- Vulnerability assessment covers Windows OS builds from the latest Microsoft Security Update Guide release plus supported third-party managed catalog apps (Chrome, Firefox/ESR, PowerShell 7) from NVD. One-click remediation (Windows patch operation or managed app catalog update), workflow statuses, CVE SLA alerts, posture reporting, and automatic resolution after scans are implemented. Generic third-party coverage for arbitrary installed apps, third-party app update sources beyond the catalog, and scheduled report delivery remain future work. Catalog sync requires outbound Worker HTTPS access to `api.msrc.microsoft.com` and `services.nvd.nist.gov`; NVD's public rate limit means a product can take multiple background runs and several products sync over successive hourly ticks unless `NVD_API_KEY` is configured.
- Patch maintenance windows and deadlines are stored per policy; alert delivery and SLA timing depend on the five-minute posture tick and a configured email sender/binding. Reports export the workspace's current data on demand (no scheduled report emails yet). Two-person uninstall approval requires at least two admins to be useful; in a single-admin workspace enabling it blocks self-approved uninstalls by design.
- Linux/macOS agents and Bash exist in the protocol/UI scaffolding but are not built or tested yet.

## Roadmap

1. **Software lifecycle — v1 shipped:** catalog recipes, desired-state deployment, automatic updates, PowerShell 7 auto-install, persistent software policies targeting devices/sites/groups/all devices with reconciliation, full installed-software inventory, catalog-app update actions, and typed-computer-name verified uninstall are live (agent 0.12.0). Next increments: version pinning/rollback, maintenance windows, custom MSI/EXE uploads, old PowerShell cleanup, and generic update sources (winget/Chocolatey adapters are options).
2. **Monitoring & events - v1 shipped:** edge-evaluated health telemetry, 5-minute rollups, curated Windows events, built-in alert rules, offline detection, retention, Cloudflare Email Service notifications, workspace alert recipients/preferences, and security posture alerts (patch deadline, CVE SLA) are live. Next increments: correlation rules (failed-logon aggregation, service/app crash loops, update failures), per-tenant monitoring policy editor UI, recovery emails, time-series rollups beyond 30 days.
3. **Agent & execution hardening - mostly shipped:** Ed25519-signed jobs/updates, DPAPI device secret storage, signed GoVNC manifests, GoVNC VeNCrypt TLS pinning, and the GoVNC 1.3.7 stable self-install/protocol handler registration are live (agent 0.12.0 / GoVNC 1.3.7). Next: Authenticode certificate/signing, MSI packaging, warm PowerShell runspace pool, Server Core validation, optional device approval, granular technician permissions and per-action approval workflows.
4. **Tenancy & identity - hardened v1 shipped:** multi-workspace tenants, invitation links, roles, `/admin` platform tenant manager, durable rate limits/lockout, 2FA UI + backup codes, password reset, email verification, invitation emails (when configured), encrypted job/script/audit data, security page, enforced 2FA workspace policy, two-person uninstall approval, and per-tenant alert recipients are live. Next: per-command/software technician permissions, approval workflows beyond uninstall, per-tenant quotas, SSO, and passkeys.
5. **Remote access - hardened v1 shipped:** on-demand GoVNC over the RemoteSession DO relay with inner VeNCrypt X509None TLS + pinned ephemeral certificate fingerprint (relay sees ciphertext), tickets in fragments/headers instead of query strings, ZRLE/cursor/Unicode clipboard/lock-screen input, audit, and expiry. GoVNC 1.3.7 fixes stale operator viewers by self-installing to a stable path and cache-busting the download; the portal surfaces a clear Open-in-GoVNC flow and viewer-update help instead of auto-launching a dead session. Next: endpoint consent prompt, browser-based viewer, multi-monitor support, further encoding performance, terminal E2E key exchange, and later the managed WebRTC data plane if needed.
6. **Windows patch management - shipped (Action1-style foundations):** Windows Update inventory, per-device manual and scheduled installs with restart options/countdown, driver category separation, automatic patch policies targeting devices/sites/groups/all devices with update scope, deferral days, precedence, reboot behavior, six-hour retry cooldown, maintenance windows, install deadlines, overdue-patch alerts, compliance reporting, and per-device posture are live. Next: broader third-party application update sources, recurring schedule/report delivery options, and approve-before-install controls beyond auto-install policies.
7. **Vulnerability assessment - shipped (Windows OS + supported third-party apps, Action1-style remediation loop):** Microsoft Security Update Guide OS catalog sync, Windows 10/11/Server product/build matching, NVD third-party advisories for supported managed catalog apps (Chrome, Firefox/ESR, PowerShell 7), cross-type open/resolved findings with installed/fixed version or build, one-click Remediate (OS patch operation or managed app update), Acknowledge / Accept risk / Reopen workflow, CVE SLA alerts, automatic resolution after patched/inventory scans, OS/application reports with top vulnerable applications, admin sync, hourly third-party sync and 6-hour/lazy OS sync are live. Next: generic third-party coverage beyond the supported catalog apps, richer vulnerability analytics, and additional third-party update sources.
8. **Later:** Linux (RHEL/Debian) and recent macOS agents, own infrastructure/microservice split, MSP ergonomics, scheduled report delivery/API integrations.
