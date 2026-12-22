# Monitoring v3 - endpoint checks, presets, and Windows collector fixes

Status: **first Monitoring v3 slice implemented in agent 0.19.0 and the web console**; no database migration is required.

Monitoring v3 extends the existing policy-pushed endpoint checks (`monitoring_checks` -> `monitoringAgentCheckSchema`) with certificate, backup freshness, Windows scheduled-task, and Windows Defender checks, plus one-click application presets for common Windows server roles. It also fixes Windows PowerShell multi-line script execution used by the new probes and the existing Windows event collector.

## New endpoint check kinds

All checks are evaluated on the endpoint every collection cycle by the existing edge check state machine (`check:<id>` transitions, open/resolve alerts, severity from the tenant check row).

| Kind | Platforms | Target | `expected` | Behaviour |
| --- | --- | --- | --- | --- |
| `certificate` | Windows, Linux, macOS | `host[:port]`, default port 443; IPv6 in brackets | Warning threshold in days, default `30` (1-3650) | Connects over TLS 1.2+ (no trust-chain validation, so self-signed/internal certificates can be monitored), reads the leaf certificate, and fails when expired, not yet valid, or remaining lifetime is at or below the threshold. Detail includes subject/common name, expiry, days remaining, and threshold. |
| `backup_file` | Windows, Linux, macOS | Absolute file or directory path | Maximum age in hours, default `24` (1-8760) | Stats the path and compares the newest modification time with the threshold. For a directory, recursively finds the newest regular file (up to 50,000 entries); an empty directory fails. Missing paths fail. |
| `scheduled_task` | Windows | Task name or path, e.g. `\Backup\Nightly` or `MyTask` | empty | Uses `Get-ScheduledTask` + `Get-ScheduledTaskInfo`. Fails when the task is missing, disabled, or its last run result is a non-zero failure (running and never-run results `267009`/`267011` are treated as healthy). Includes the last run time and result code in the alert detail. |
| `defender` | Windows | `full`, `realtime`, or `signatures` | Max signature age in days for `full`/`signatures`, default `7` (1-365); ignored for `realtime` | Uses `Get-MpComputerStatus`. `realtime` requires real-time protection; `signatures` checks signature age; `full` requires antivirus enabled, real-time protection enabled, and fresh signatures. Reports each failing aspect plus the signature version/age. |

Normalization lives in `apps/web/src/lib/monitoring-checks.ts` (`normalizeMonitoringCheckTarget`). The agent probes live in `agent/internal/telemetry/checks.go` (cross-platform certificate/backup) and `agent/internal/telemetry/checks_windows.go` (scheduled task/Defender via PowerShell). On non-Windows agents the Windows-only kinds fail closed with an explicit "only supported on Windows agents" detail; the server also filters them out of non-Windows device policies just like `service`/`process`.

New kinds require **agent 0.19.0+**. Older agents report an unsupported-kind check failure if one is pushed before they update. `MIN_AGENT_VERSION` stays at `0.18.2` for this slice so hosts in the middle of Linux/macOS remote-desktop validation are not force-nudged; agents receive 0.19.0 through the normal 6-hour signed manifest polling after the manifest is deployed.

## Application presets

`MONITORING_CHECK_PRESETS` in `apps/web/src/lib/monitoring-checks.ts` defines one-click check bundles using the existing service/process/port/TCP checks:

| Preset | Checks |
| --- | --- |
| Microsoft SQL Server | `MSSQLSERVER` service, `sqlservr` process, local port `1433` |
| Microsoft IIS | `W3SVC` service, `w3wp` process, local port `80` |
| Active Directory Domain Services | `NTDS`, `Netlogon`, `KDC` services, `127.0.0.1:389` TCP |
| DNS Server | `DNS` service, `127.0.0.1:53` TCP |
| DHCP Server | `DHCPServer` service |
| Hyper-V | `vmms` and `vmcompute` services, `vmms` process |

The Monitoring page **Add preset** dialog applies a preset to all endpoints or a single device through `applyMonitoringPresetFn`. Existing workspace checks with the same name are skipped; new checks are created enabled and pushed once. A `monitoring.preset_applied` audit event records created/skipped counts, scope, and push status.

## Windows PowerShell fixes

Windows PowerShell 5.1 silently drops stdout for multi-line scripts fed through `-Command -` on stdin. New scheduled-task/Defender checks use `-EncodedCommand` (UTF-16LE base64) and pass the scheduled-task target through an environment variable (`RMM_CHECK_TARGET`) instead of interpolating it into script text. The existing Windows event collector in `agent/internal/telemetry/collect_windows.go` was switched to the same encoded-command path, and all scripts suppress the progress stream. The check cycle allows 30 seconds per probe with a 25-second PowerShell timeout (cold module loads for `Get-ScheduledTask`/`Get-MpComputerStatus` measured 5-7 seconds on a test host); network probes keep their 6-second timeout.

## Validation and tests

- `apps/web/src/lib/monitoring-checks.test.ts` covers normalization/validation for every kind and verifies every preset normalizes to unique, valid check names/targets.
- `agent/internal/telemetry/checks_probes_test.go` covers certificate expiry thresholds (fresh, within threshold, expired, refused, invalid target) against a local TLS listener and backup file/directory freshness.
- `agent/internal/telemetry/checks_windows_test.go` covers the encoded PowerShell round trip and scheduled-task/Defender status evaluation; live probes were also exercised against `Get-ScheduledTask` and `Get-MpComputerStatus` on Windows.

## Deferred from this slice

- Disk health and per-disk I/O throughput/busy metrics in `MetricSample`, rollups, and the Monitoring/device UI.
- Event/metric correlation rules (for example suppressing noisy disk alerts during a known backup window or correlating service failures with event IDs).
- Additional presets for non-Windows server roles and configurable preset check thresholds.
