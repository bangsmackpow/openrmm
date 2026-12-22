# Milestone 5 - signing, hardening, and rollout runbook

Status: **unsigned GoVNC 2.0.0-dev.5 platform artifacts and agent 0.19.0 roll out in production for Windows, Linux and macOS**; code signing/notarization and the remaining manual real-host exit checks are still pending.

This runbook covers promoting GoVNC 2.0 and agent 0.18.2, optionally signing artifacts during staging, and rolling back safely. Production now serves the unsigned `2.0.0-dev.5` GoVNC platform manifest (all five platform entries plus viewer packages); native agent packages are built by CI and stage/verify through `stage:agent-packages`, but automatic Workers Builds currently omit ignored local package artifacts (tracked package storage is a follow-up). Production agent rollout is active and can be rolled back to GoVNC 1.3.8 using the snapshot/commit rollback below.

## Release gates

Do not stage or deploy GoVNC 2.0 platform artifacts until:

- [ ] `govnc/ROADMAP.md` Milestone 1 Windows agent and macOS hardware exit checks pass.
- [ ] Linux real X11 desktop capture/input/clipboard and Wayland refusal are validated through the agent.
- [ ] GoVNC `v2.x` tag/release exists with `govnc-release-manifest.json` for `windows-amd64`, `linux-amd64`, `linux-arm64`, `darwin-amd64`, and `darwin-arm64`.
- [ ] Agent package/service/self-update/TCC checks for Linux and macOS are recorded on real hosts.
- [ ] Signing identity/TCC decision is made (see below).

## Signing hooks

OpenRMM staging supports optional external signing/verification commands so certificate tooling stays outside the repository.

### Agent binaries

`pnpm stage:agent` runs `RMM_ARTIFACT_SIGN_COMMAND` for each built binary before computing its SHA-256 and writing both manifests. Available env vars:

- `RMM_ARTIFACT_KIND=agent`
- `RMM_ARTIFACT_VERSION`
- `RMM_ARTIFACT_PLATFORM` (`windows-amd64`, `linux-arm64`, etc.)
- `RMM_ARTIFACT_GOOS`, `RMM_ARTIFACT_GOARCH`
- `RMM_ARTIFACT_FILE` (absolute path to the built binary)

Example Windows Authenticode hook (PowerShell wrapper):

```powershell
$env:RMM_ARTIFACT_SIGN_COMMAND = 'powershell -NoProfile -Command "& { signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /f C:\certs\openrmm.pfx /p $env:PFX_PASSWORD $env:RMM_ARTIFACT_FILE }"'
pnpm stage:agent
```

For macOS/Linux agent artifacts, the same hook can invoke your signing helper based on `RMM_ARTIFACT_GOOS` (for example a detached GPG signature or future Developer ID support). Signing the macOS agent `.pkg` is a packaging step outside `stage-agent.mjs` today.

### GoVNC release artifacts

GoVNC artifacts are signed in the canonical `bangsmackpow/govnc` release workflow before release-manifest hashes are generated. OpenRMM `pnpm stage:govnc` verifies every referenced source artifact's size/SHA-256 and runs `RMM_ARTIFACT_VERIFY_COMMAND` before staging. Available env vars:

- `RMM_ARTIFACT_KIND=govnc`
- `RMM_ARTIFACT_VERSION`
- `RMM_ARTIFACT_PLATFORM`
- `RMM_ARTIFACT_FILE` (absolute path to the source release artifact)

Examples:

```bash
# Windows release directory on a Windows machine
export RMM_ARTIFACT_VERIFY_COMMAND='powershell -NoProfile -Command "if ($env:RMM_ARTIFACT_FILE -like \"*.exe\" -or $env:RMM_ARTIFACT_FILE -like \"*.msi\") { & { signtool verify /pa /all $env:RMM_ARTIFACT_FILE; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } } }"'

# Linux release directory
export RMM_ARTIFACT_VERIFY_COMMAND='bash scripts/verify-govnc-signature.sh "$RMM_ARTIFACT_FILE"'
```

When `RMM_ARTIFACT_VERIFY_COMMAND` is unset, staging still verifies manifest hashes/sizes but does not verify code signatures (pre-signing mode).

The canonical GoVNC release workflow has matching optional signing secrets:

- Windows: `WINDOWS_CERTIFICATE_BASE64`, `WINDOWS_CERTIFICATE_PASSWORD` (signs EXEs + MSI with `scripts/sign-windows.ps1`).
- macOS: `APPLE_DEVELOPER_ID_P12_BASE64`, `APPLE_DEVELOPER_ID_P12_PASSWORD`, optional `APPLE_DEVELOPER_ID_APPLICATION_IDENTITY` / `APPLE_DEVELOPER_ID_INSTALLER_IDENTITY`, `APPLE_TEAM_ID`, `APPLE_NOTARY_APPLE_ID`, `APPLE_NOTARY_PASSWORD` (signs binaries/apps, rebuilds signed packages/zips, notarizes and staples via `scripts/sign-darwin.sh`).
- Linux: `LINUX_GPG_PRIVATE_KEY_BASE64`, optional `LINUX_GPG_KEY_ID`, `LINUX_GPG_PASSPHRASE` (detached `.asc` signatures via `scripts/sign-linux.sh`).

## Native agent packages

CI builds native packages on real package toolchains:

- `agent-packages-linux`: compiles Linux amd64/arm64 agent binaries and builds `.deb` + `.rpm` with nFPM via
  `scripts/build-linux-agent-packages.sh`.
- `agent-packages-darwin`: builds a universal macOS agent and `OpenRMMAgent-<version>-universal.pkg` via
  `scripts/build-darwin-agent-pkg.sh`.

Upload those artifacts as `agent-packages-linux` / `agent-packages-darwin`. To stage them for download:

```bash
mkdir -p .local/agent-packages/<version>
# copy the five package files here, or set RMM_AGENT_PACKAGES_DIR to a directory containing them
pnpm stage:agent-packages
# optional signing hook runs per package before hashing:
# RMM_ARTIFACT_SIGN_COMMAND='...' pnpm stage:agent-packages
```

`stage-agent-packages` requires the complete set (`linux-amd64-deb`, `linux-amd64-rpm`, `linux-arm64-deb`,
`linux-arm64-rpm`, `darwin-universal-pkg`) when any package is present, stages them under `/download/packages/`
with `.sha256` files, and writes the signed `/download/rmm-agent-packages.json`. With no source packages it removes
stale staged package output and exits 0 unless `RMM_REQUIRE_AGENT_PACKAGES=1` is set. `pnpm verify:release` verifies
the package manifest signature and every package size/SHA-256 when present. The macOS agent package currently
installs the LaunchDaemon/agent only; `OpenRMMRemote.app` continues to be verified and staged at runtime from the
signed GoVNC manifest (stable `/Applications/OpenRMMRemote.app` path) rather than bundled into the agent `.pkg`.

## Portal viewer packages

`stage-govnc.mjs` writes the unchanged agent-signature payload (`rmm-govnc-manifest-v2`) and adds an optional, unsigned `viewers` list for portal download links when the release provides packages:

- Windows: `GoVNC.exe` plus `GoVNC-<version>-x64.msi`
- Linux amd64/arm64: `.deb` and `.rpm` package downloads
- macOS: `GoVNC-<version>-universal.zip` (`GoVNC.app`) instead of the raw binary

Older manifests without `viewers` still fall back to the per-platform client binaries, so existing staged 1.3.8 assets remain compatible. The modal maps these viewer entries to the operator's platform and keeps the remaining platforms under **Other viewer downloads**.

The portal fallback version in `apps/web/src/lib/govnc.ts` must match `scripts/govnc-release.json`. `stage-govnc.mjs` fails if the pin is bumped without updating `GOVNC_VERSION`.

## Unsigned validation builds (signing deferred)

Until certificates are purchased, produce full-platform unsigned candidate artifacts through the canonical GoVNC Release workflow's `workflow_dispatch` trigger:

1. Run `Release` in `bangsmackpow/govnc` on `main` with `version` set to the candidate version (for example `2.0.0-dev`). With no signing secrets configured, the workflow builds Windows, Linux amd64/arm64, and macOS universal artifacts unsigned. Manual runs do not publish a GitHub Release; they upload a flat `govnc-release-<version>` artifact containing `govnc-release-manifest.json`, `SHA256SUMS`, and every platform artifact.
2. Download and extract that artifact into `.local/govnc-release/<version>/` (the manifest, checksums, and artifacts must sit directly in that directory).
3. For a local staging trial without changing the commit, run `GOVNC_RELEASE_DIR=.local/govnc-release/<version> GOVNC_RELEASE_VERSION=<version> pnpm stage:govnc`. Restore `apps/web/public/govnc` afterwards.
4. For production promotion, continue with the promotion sequence below (bump the pin and `GOVNC_VERSION`, stage, verify, commit, deploy). Keep `2.0.0-dev` as an epoch-style unsigned candidate version until signed `v2.0.0` replaces it.

Local Mac-only builds remain available with `govnc/scripts/build-local-macos-release.sh [version]` (see `docs/macos-validation.md`) for host validation without CI. `SHA256SUMS` uses the same flat artifact basenames as the downloaded bundle and GitHub Release assets.

## Promotion sequence

1. Validate the GoVNC candidate locally/CI and download its release directory (a tagged GitHub Release, or a `workflow_dispatch` unsigned bundle as above).
2. Place the release files in `.local/govnc-release/<version>/` (or set `GOVNC_RELEASE_DIR`).
3. Bump `scripts/govnc-release.json` (`version` and `tag`) and update `GOVNC_VERSION` in `apps/web/src/lib/govnc.ts` to the same version.
4. Run `pnpm stage:govnc` (with `RMM_ARTIFACT_VERIFY_COMMAND` when signatures are available). This stages platform binaries/app bundles, viewer packages, legacy and v2 manifests.
5. Run `pnpm stage:agent` (with `RMM_ARTIFACT_SIGN_COMMAND` when signing). This builds/signs agent 0.18.0 binaries and writes legacy/v2 manifests.
6. Place built native packages under `.local/agent-packages/<version>/` and run `pnpm stage:agent-packages` (with `RMM_ARTIFACT_SIGN_COMMAND` when signing).
7. Run `pnpm verify:release`. It verifies legacy/v2 manifest signatures with the embedded Ed25519 key, version pins, package index signatures, and every referenced artifact's size and SHA-256.
8. Commit any intended GoVNC staged asset/version changes in `apps/web/public/govnc` and the pin/portal changes.
9. Deploy the Worker with `pnpm deploy` (`stage:agent` and `verify:release` run automatically). Verify the deployed endpoints:
   - `/govnc/manifest.json`
   - `/govnc/manifest-v2.json`
   - `/download/rmm-agent.json`
   - `/download/rmm-agent-manifest-v2.json`
   - one artifact download per platform.
10. Only after the GoVNC platform manifest is live, allow agent 0.18.0 to roll out to Linux/macOS. Unix agents advertise `remoteDesktop=true`, so a manifest without their platform entry fails sessions with “manifest-v2 has no server for …”.
11. Optionally raise `MIN_AGENT_VERSION` in `apps/web/src/server.ts` from `0.15.0` to nudge older online agents through the minute cron; restart the Worker deploy first.
12. Monitor remote-session failures/logs and agent update errors before deprecating legacy GoVNC 1.3.8 paths.

## Rollback

- **GoVNC manifest/assets:** restore the previous `scripts/govnc-release.json`, `apps/web/src/lib/govnc.ts` `GOVNC_VERSION`, and `apps/web/public/govnc` from the last known-good commit or release snapshot, then run `pnpm stage:agent && pnpm verify:release && pnpm deploy`. Restoring 1.3.8 keeps legacy `/govnc/manifest.json` and `GoVNC.exe`/`GoVNCServer.exe` working for Windows agents. Linux/macOS remote sessions fail closed with “no server” until 2.0 is re-promoted.
- **Agent rollout:** keep the previous staged agent binaries and manifests (`.local`/release snapshot). Agent self-update only downloads the active manifest, so pinning/re-deploying the previous staged manifests stops further upgrades; the updater already verifies signatures/version and rolls back failed swaps on Unix/Windows. Agents already upgraded to 0.18.0 remain protocol-compatible with the older GoVNC 1.3.8 manifest (Unix remote fails closed; telemetry/enrollment/scripts/terminal continue).
- **Do not point legacy `/govnc/manifest.json` at a Linux/macOS-only release.** `stage-govnc.mjs` requires `windows-amd64` while legacy Windows agents exist.

## Compatibility matrix

| Platform | Agent | GoVNC server | Portal viewer | Notes |
| --- | --- | --- | --- | --- |
| Windows 10 22H2+/11/Server 2019-2025 | 0.19.0 | 2.0.0-dev.5 Go unsigned | 2.0.0-dev.5 EXE/MSI | Windows viewer/server use the GUI subsystem (no console window), CreateDIBSection capture, repaired keyboard/pointer input, and the legacy-style toolbar/Tools menu; legacy Windows agents use `/govnc/manifest.json` and receive 2.0.0-dev.5; manual UAC/lock-screen/SAS validation still pending |
| Ubuntu 22.04/24.04, Debian 12/13 | 0.19.0 | 2.0.0-dev.5 Linux X11 | 2.0.0-dev.5 `.deb` (or standalone binary) | X11/Xorg only; require `xclip` or `xsel`; Wayland refused |
| Rocky/Alma/RHEL 9+ | 0.19.0 | 2.0.0-dev.5 Linux X11 | 2.0.0-dev.5 `.rpm` (or standalone binary) | X11/Xorg only; `dnf` patch inventory is read-only |
| macOS 14+ Intel + Apple Silicon | 0.19.0 | 2.0.0-dev.5 `OpenRMMRemote.app` | 2.0.0-dev.5 `GoVNC.app` zip (or standalone binary) | Grant Screen Recording/Accessibility to `/Applications/OpenRMMRemote.app`, not OpenRMM Agent; unsigned bundles may need re-grant after signing |

## Validation log

- **GoVNC viewer input/keyboard + legacy toolbar fix (2026-12-22):** GoVNC release run `51183464534` (`workflow_dispatch`, `version=2.0.0-dev.5`, `govnc` commit `3e546ea`) built the unsigned bundle: Windows `GoVNC.exe`/`GoVNCServer.exe` remain GUI-subsystem (PE subsystem 2) and hash-verified, alongside Linux amd64/arm64 `.deb`/`.rpm` and macOS universal viewer/server/helper bundles. This fixes the GoVNC 2.0 viewer regression where the remote desktop was visible but toolbar buttons did nothing and keyboard input was dropped: the canvas input region is clipped below the toolbar, key filters accept modifier combinations and Tab, the canvas keeps focus while connected, letters/digits/OEM keys map to correct shifted keysyms, Enter submits the toolbar and prompt editors, and the Windows server key injector sends extended-key flags/scan codes, tracks held keys, supports Unicode keysyms, and maps Ctrl/Alt/Super shortcuts through the active keyboard layout. The Gio viewer chrome was restored to the legacy compact dark bar with Host/Port/Password, accent Connect, Disconnect, View: Fit, Full screen, a dark Tools dropdown with Send keys submenu, the 27 px status bar (`VIEW ONLY`, dimensions, encoding/TLS, fps/throughput), About dialog, and platform UI font. Local `go vet ./...`, `go test ./...` passed; live Windows mock-server smoke verified toolbar Enter connect, password prompt/Enter, mouse/keyboard events, Tools → Send keys → Ctrl+Alt+Del, and live Windows `InjectKey` into a focused WinForms target (typing, Shift+letter, Ctrl+C, punctuation, arrow keys). The downloaded bundle matched `SHA256SUMS` (21 entries), `pnpm stage:govnc` staged all five platforms/7 viewer downloads, and `pnpm verify:release` verified GoVNC 2.0.0-dev.5 manifests and 17 artifacts plus agent 0.19.0 manifests/6 artifacts. Deployed as Worker version `dc4fdd97-ec62-46de-8d1b-022b68b1ac02`; both production URLs serve `2.0.0-dev.5` manifests with the deployed `GoVNC.exe`/`GoVNCServer.exe` hashes matching the signed manifests, and the local `%LOCALAPPDATA%\OpenRMM\GoVNC.exe` viewer was refreshed to the new GUI-subsystem build. Windows users must refresh their viewer once so `%LOCALAPPDATA%\OpenRMM\GoVNC.exe` is replaced; Windows agents fetch the new `GoVNCServer.exe` from the signed manifest on the next remote session.
- **Windows GUI-subsystem + DIB capture fix (2026-12-22):** GoVNC release run `51162034070` (`workflow_dispatch`, `version=2.0.0-dev.4`, `govnc` commit `e6e6cbb`) built the unsigned bundle with Windows `GoVNC.exe`/`GoVNCServer.exe` using the GUI subsystem (`-H=windowsgui`; PE subsystem 2, eliminating the command window that stayed open with the viewer) and Windows capture switched to a top-down 32-bpp `CreateDIBSection` + `GdiFlush` instead of `GetDIBits` on a bitmap still selected into its DC (fixing `capture unavailable: GetDIBits failed: The operation completed successfully`). CI/release now verify the Windows PE subsystem; local `go vet ./...`, `go test ./...`, and live Windows capture/cursor/clipboard smoke passed. The downloaded bundle matched `SHA256SUMS`, `pnpm stage:govnc` staged all five platforms/7 viewer downloads, and `pnpm verify:release` verified GoVNC 2.0.0-dev.4 manifests and 17 artifacts plus agent 0.19.0 manifests/6 artifacts. Windows users must refresh their viewer (download/run the new `GoVNC.exe` or MSI) once so `%LOCALAPPDATA%\OpenRMM\GoVNC.exe` is replaced; Windows agents fetch the new `GoVNCServer.exe` from the signed manifest on the next remote session.
- **macOS TCC identity + Unix self-update fixes (2026-12-22):** granting Screen Recording to OpenRMM Agent/`rmm-agent` did not satisfy the remote helper because the agent launched the nested server directly, inheriting the LaunchDaemon's TCC responsibility. Agent 0.18.2 launches `/Applications/OpenRMMRemote.app` through LaunchServices (`open -W -n -a ... --args --session-env <private file>`), and `govnc-server` loads that restricted env file and writes `GOVNC_PID_FILE` (`govnc` `e84eaab`, released as `2.0.0-dev.3`, workflow run `51131949149`, commit `ac04d85`). Permission errors now explicitly direct grants to `/Applications/OpenRMMRemote.app`. While rolling out via the minute nudge, two Unix-only issues were found and fixed: the built-in Update RMM agent script was PowerShell-only (now has a Bash `unixScript` selected for Linux/macOS by `nudgeOutdatedAgents`, with 2-minute failure cooldown), and the detached Unix updater helper was still killed with the stopped systemd/launchd service (now re-execs into a transient `systemd-run` unit on Linux or `launchctl submit` job on macOS; agent 0.18.2). Worker deployment `adc9b1b0-1604-437a-af5d-a4c47ae165bf` serves GoVNC `2.0.0-dev.3` and agent manifest `0.18.2`. Windows agents updated to 0.18.1 successfully during the first nudge; macOS/Linux still need the device online for the 0.18.2 update. On macOS remove any stale OpenRMM Agent Screen Recording/Accessibility grants and add `/Applications/OpenRMMRemote.app` to both lists. `sr1.builtnetworks.com` went offline when the old 0.18.0 updater stopped its service and the helper was killed before restart; run `sudo systemctl start openrmm-agent` there to bring it back for the 0.18.2 update.
- **GoVNC 2.0.0-dev.2 fix promotion + native agent packages (2026-12-22):** GoVNC Release workflow run `51126831866` (`version=2.0.0-dev.2`, commit `68e5bee`) built the unsigned fix bundle; extracted files matched `SHA256SUMS`, `pnpm stage:govnc` staged all five platforms/7 viewer downloads, and `pnpm verify:release` verified both GoVNC manifests/17 artifacts. Native agent packages from rmm CI run `51127773474` (commit `fe401a4`, all CI jobs green after the package-script/LF fixes) were downloaded, the amd64 `.deb` was inspected/extracted with version output `rmm-agent 0.18.0 (linux/amd64)`, and `pnpm stage:agent-packages` staged all five packages. Commit `b91a616` was deployed as Worker version `247e2799-2275-4632-8e47-d71eeca60e42`; production checks confirmed manifests version `2.0.0-dev.2`, the deployed Linux server binary hash matching the signed manifest, legacy manifest pointing to `2.0.0-dev.2` `GoVNCServer.exe`, the signed 0.18.0 package index with all five keys, and HTTP 200 for the macOS remote app zip, macOS agent `.pkg`, and Linux GoVNC `.deb`. Subsequent automatic Workers Builds omit the ignored `apps/web/public/download/packages` output, so the package index is absent in production until package artifacts are stored in the build checkout. Remaining manual validation: Mac TCC/capture/input, Linux X11 live session retry, Windows UAC/lock-screen/SAS, and real-host `.rpm`/`.pkg`/self-update checks.
- **Cross-platform remote desktop hardening (2026-12-22):** fixed a CI-exposed RFB server race/bug where an incremental `FramebufferUpdateRequest` replacing a pending full request could either leave a stale full flag causing a full-frame update storm or suppress the initial frame; the server now treats the incremental flag authoritatively and always sends the initial full frame (`govnc` `68e5bee`), verified with a deterministic regression test and 500 consecutive integration runs on WSL. Also fixed macOS helper pointer-transition ordering and `&` key mapping, pinned Windows desktop-switch/input goroutines to their OS thread with serialized clipboard access, and added 3-second timeouts to Linux clipboard commands (`govnc` `03f63ed`). GoVNC CI on `68e5bee` passed on Ubuntu, Windows, `macos-15-intel` (including Swift helper compile), Linux arm64 and legacy Windows. rmm CI was also fixed to invoke package scripts via `bash`, mark them executable, force LF line endings for Go/shell files via `.gitattributes`, and use `macos-15-intel` for the macOS package job. Linux agent `0.18.0` `.deb`/`.rpm` packages were rebuilt in WSL, the `.deb` was inspected/extracted, its binary reported `rmm-agent 0.18.0 (linux/amd64)`, and systemd service-mode startup created `0700` state / `0600` log files. Remaining: live Mac TCC/capture/input, real-host `.rpm`/`.pkg` and self-update checks, and signing/notarization.
- **Unsigned GoVNC 2.0.0-dev production promotion (2026-12-22):** promoted the verified CI bundle in commit `c02271f` after `pnpm test`, `pnpm typecheck`, `pnpm build` and `pnpm verify:release` (agent 0.18.0, GoVNC `2.0.0-dev`, 17 artifacts). Deployed Worker version `7e540157-96a1-4b9d-b7b9-b45148e97d74`; both `https://openrmm.curtislamasters.workers.dev` and `https://rmm.builtnetworks.com` serve `manifest-v2.json` with `windows-amd64`, `linux-amd64`, `linux-arm64`, `darwin-amd64`, `darwin-arm64` and 7 viewer entries, and the Linux server artifact returns HTTP 200. Production now has enrolled agent 0.18.0 hosts on Ubuntu 24.04.5 (`sr1.builtnetworks.com`) and macOS 27.3.1 arm64 (`Curtiss-MacBook-Air.local`, LaunchDaemon, telemetry and read-only softwareupdate scan healthy); retry remote sessions on both to validate backend capture/input/TCC behavior. Windows production agents now receive GoVNC 2.0.0-dev through the legacy manifest as well, so the manual UAC/lock-screen/SAS check remains important.
- **Unsigned GoVNC 2.0 dry-run bundle (2026-12-22):** GoVNC Release workflow run `51106031207` (`workflow_dispatch`, `version=2.0.0-dev`, commit `fce2be0`) built unsigned Windows EXE/MSI, Linux amd64/arm64 binaries + `.deb`/`.rpm`, and macOS universal viewer/server/helper apps + zips/pkgs, and uploaded the flat `govnc-release-2.0.0-dev` artifact (23 files). All `SHA256SUMS` entries matched. `pnpm stage:govnc` staged all five platforms and 7 viewer downloads, and a temporary pin plus `pnpm verify:release` verified both signed manifests and 17 GoVNC artifacts. The bundle remains in `.local/govnc-release/2.0.0-dev-ci` (ignored) and was subsequently promoted in production. The workflow’s macOS job moved from `macos-15` (scheduled ARM64 runner queue timed out after 15 minutes) to `macos-15-intel`, which cross-builds the universal binaries successfully.
- **Windows local E2E (2026-12-22):** full `pnpm e2e` passed against the local dev Worker with agent 0.18.0 and a locally built GoVNC `2.0.0-dev` server. The remote-session step launched the Go server through the agent, connected through the `RemoteSession` DO relay, and passed ZRLE frame decode, cursor pseudo-encoding, UTF-8 clipboard both ways, and endpoint pointer injection. Found and fixed two issues: the GoVNC Windows backend now opts into per-monitor DPI awareness before screen metrics/capture/SendInput (previously scaled displays caused mismatched capture/input coordinates), and an E2E assertion was updated to the current “Installable on this device” copy.
- **Linux live host connectivity (2026-12-22):** Ubuntu 24.04.5 LTS (`sr1.builtnetworks.com`, amd64) enrolled with agent 0.18.0, reported `systemd` + `bash` + `remoteDesktop` + `readOnlyPatchMonitoring`, uploaded CPU/memory/disk telemetry and a successful read-only apt patch inventory (58 updates, 1 security). Remote-session attempts before promotion failed with `govnc manifest-v2 has no server for linux-amd64` because production still served the pinned 1.3.8 Windows-only manifest; that block is cleared by the unsigned GoVNC 2.0.0-dev promotion above, and a live X11 session retry is the remaining check.

## Known gaps to finish in Milestone 5

- Configure real certificate secrets for the implemented Authenticode/macOS signing/notarization/Linux GPG workflow steps and invoke the agent staging sign hook in release automation.
- Validate signed `GoVNC.app`, `OpenRMMRemote.app`, and their packages on real hardware and settle the TCC identity decision before broad rollout.
- Real-host validation of packaged Linux `.deb`/`.rpm` install/service/self-update and macOS `.pkg` install/launchd/self-update paths (CI builds the packages, but live installs still need test hosts).
- Real-host validation of macOS collectors/`softwareupdate`/LaunchDaemon/TCC and Linux systemd/package/self-update paths.
- GoVNC viewer parity items listed in the canonical roadmap (Linux/macOS cursor pseudo-encoding, OS-layout input mapping, screenshot/Send keys/telemetry/preferences) and any Wayland scope decision.
