# macOS validation runbook (unsigned local test build)

Purpose: validate agent 0.18.2 + GoVNC 2.0 on a real Mac **today** without waiting for code-signing certificates. Everything here uses an unsigned/ad-hoc local test build and a local OpenRMM dev Worker.

> This is not a production release. Ad-hoc signed bundles may require Screen Recording/Accessibility re-grants later when Developer ID signing is introduced. Do not commit local release artifacts or staged local GoVNC assets.

## Prerequisites

- macOS 14+ (Sonoma or later) logged into a real GUI desktop console session.
- Xcode Command Line Tools: `xcode-select --install`.
- Go 1.26+, Node 22+, pnpm 12.29.0.
- Checkout of `rmm` and the canonical `govnc` repository side by side (for example `~/dev/rmm` and `~/dev/govnc`).
- The existing `.local/artifact-signing.key` from your development machine, copied securely to `~/dev/rmm/.local/artifact-signing.key` (or set `RMM_SIGNING_KEY_FILE`). This key must match the public key embedded in the agent so staged manifests and GoVNC server downloads verify.
- If you want to test package installation, ensure `pkgbuild` is available (included with Xcode CLT).

Create a local branch in `rmm` so staged GoVNC changes cannot be committed accidentally:

```bash
cd ~/dev/rmm
git switch -c mac-validation
cp /path/from/usb/artifact-signing.key .local/artifact-signing.key
chmod 600 .local/artifact-signing.key
pnpm install --frozen-lockfile
```

Configure local Worker secrets:

```bash
cp apps/web/.dev.vars.example apps/web/.dev.vars
```

Edit `apps/web/.dev.vars`:

- `BETTER_AUTH_SECRET` and `REALTIME_TICKET_SECRET`: any 32+ byte random strings.
- `DATA_ENCRYPTION_KEY`: any random 32+ byte string.
- `JOB_SIGNING_PRIVATE_KEY`: contents of `.local/artifact-signing.key` (same Ed25519 seed so signed jobs verify).
- `BETTER_AUTH_URL=http://localhost:3000`
- `AGENT_ORIGIN=http://localhost:3000`

Then prepare local D1:

```bash
pnpm db:migrate:local
```

## 1. Build the local unsigned GoVNC release on the Mac

```bash
cd ~/dev/govnc
chmod +x scripts/build-local-macos-release.sh
scripts/build-local-macos-release.sh 2.0.0-dev
```

This builds:

- `build/local-macos-release/2.0.0-dev/govnc-darwin-universal`
- `govnc-server-darwin-universal` and `govnc-helper-darwin-universal`
- Ad-hoc signed `GoVNC.app` and `OpenRMMRemote.app` zips/packages
- Cross-built Windows placeholders required by the legacy manifest
- `govnc-release-manifest.json`

Confirm the apps verify locally:

```bash
codesign --verify --deep --strict --verbose=2 build/local-macos/GoVNC.app
codesign --verify --deep --strict --verbose=2 build/local-macos/OpenRMMRemote.app
```

## 2. Stage local Worker assets

Temporarily point the release pin and portal fallback version at the local candidate: set `version` in
`scripts/govnc-release.json` to `2.0.0-dev` and `GOVNC_VERSION` in `apps/web/src/lib/govnc.ts` to `2.0.0-dev`.
Do not commit these edits (`verify:release` checks the staged manifests against the pin).

```bash
cd ~/dev/rmm
GOVNC_RELEASE_DIR="$PWD/../govnc/build/local-macos-release/2.0.0-dev" \
GOVNC_RELEASE_VERSION=2.0.0-dev \
pnpm stage:govnc
pnpm stage:agent
pnpm verify:release
```

`stage:govnc` rewrites tracked files in `apps/web/public/govnc/`. Also do not commit those; restore all local staging edits later with:

```bash
git checkout main -- apps/web/public/govnc scripts/govnc-release.json apps/web/src/lib/govnc.ts
```

`verify:release` should report agent 0.18.2 and GoVNC 2.0.0-dev verified. Native package verification is skipped unless packages are staged.

## 3. Start the local OpenRMM Worker and create an enrollment token

```bash
cd ~/dev/rmm
pnpm dev
```

Open `http://localhost:3000` in Safari/Chrome on the Mac. Complete first-admin/workspace setup if this is a fresh local database, then go to **Devices -> Enroll device** and create a one-time token.

## 4. Install and validate agent 0.18.2

### Option A: one-line installer (recommended first)

In another terminal:

```bash
curl -fsSL http://localhost:3000/install.sh | sudo sh -s -- \
  --server http://localhost:3000 \
  --token 'rmm_enr_...' \
  --name 'Mac Test'
```

Verify service, logs, and device state:

```bash
sudo launchctl print system/com.builtnetwork.openrmm.agent | head -80
sudo tail -n 100 "/Library/Application Support/OpenRMM/agent.log"
ls -la "/Library/Application Support/OpenRMM"
```

Expected:

- Device appears Online in the console within a few seconds.
- Agent version `0.18.2`, OS `darwin`, architecture `arm64` or `amd64`.
- Capabilities include `serviceManager: launchd`, `bashVersion`, `remoteDesktop`, `readOnlyPatchMonitoring`, `terminal`.
- CPU/memory/disk metrics and history populate.
- Patches page shows read-only macOS update inventory (run **Scan now** if needed).
- A Bash script/terminal session works; then exercise file transfer `/tmp/rmm`.

### Option B: test the native `.pkg`

```bash
cd ~/dev/rmm
mkdir -p dist/darwin
(cd agent && CGO_ENABLED=0 GOOS=darwin GOARCH=amd64 go build -trimpath -o ../dist/darwin/rmm-agent-darwin-amd64 ./cmd/rmm-agent)
(cd agent && CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -o ../dist/darwin/rmm-agent-darwin-arm64 ./cmd/rmm-agent)
lipo -create dist/darwin/rmm-agent-darwin-amd64 dist/darwin/rmm-agent-darwin-arm64 -output dist/darwin/rmm-agent-darwin-universal
chmod +x dist/darwin/rmm-agent-darwin-universal
scripts/build-darwin-agent-pkg.sh 0.18.2

# Stop/uninstall the installer-based test first, or use a clean state dir below.
sudo installer -pkg dist/darwin/OpenRMMAgent-0.18.2-universal.pkg -target /
sudo /usr/local/bin/rmm-agent enroll \
  --server http://localhost:3000 \
  --token 'rmm_enr_...' \
  --name 'Mac Pkg Test' \
  --state-dir "/Library/Application Support/OpenRMM"
sudo launchctl bootstrap system /Library/LaunchDaemons/com.builtnetwork.openrmm.agent.plist
```

Check `/Library/LaunchDaemons/com.builtnetwork.openrmm.agent.plist` exists with mode `0644`, state dir is `0700` root-owned, and `agent.log` is written.

## 5. Validate GoVNC 2.0 remote desktop

1. Confirm you are logged into the Mac's **GUI console desktop** (not only SSH); `/dev/console` must belong to your logged-in user.
2. In the console, open the Mac device -> **Remote access**.
3. First session should extract `/Applications/OpenRMMRemote.app` and then report missing **Screen Recording** and/or **Accessibility** permission. Check `/Library/Application Support/OpenRMM/remote/logs/rem_*.log` for the concrete `fatal:` reason.
4. Open **System Settings -> Privacy & Security -> Screen Recording** and grant **OpenRMM Remote** (`/Applications/OpenRMMRemote.app`). If it is not listed, click **+** and add `/Applications/OpenRMMRemote.app` explicitly. Then do the same under **Accessibility**. **Do not grant Screen Recording or Accessibility to OpenRMM Agent / `rmm-agent`** — macOS attributes these permissions to the app bundle launched via LaunchServices, and a grant on the agent process does not satisfy the helper’s TCC check (remove any stale OpenRMM Agent entries with **-** if present).
5. Retry **Remote access**. Verify the session modal shows the endpoint TLS fingerprint and waits for the viewer.
6. On the same Mac, download the macOS viewer from the modal (**Download GoVNC 2.0.0-dev (macOS … app)**), unzip to `/Applications/GoVNC.app`, run it once so it registers `govnc://`, then click **Open in GoVNC**.
7. Verify:
   - [ ] Native-resolution screen capture updates live.
   - [ ] Mouse move/click/drag/scroll and keyboard text/modifiers work.
   - [ ] Clipboard works in both directions.
   - [ ] Screenshot button writes a PNG under `~/Pictures/GoVNC` (or `GOVNC_SCREENSHOT_DIR`).
   - [ ] Send keys menu works (Alt+Tab may be intercepted locally; test at least Super/Ctrl+Esc/Ctrl+Alt+Del behavior as applicable).
   - [ ] Full-screen auto-hide toolbar shows at the top edge and hides after inactivity.
   - [ ] Status bar shows fps and in/out throughput.
   - [ ] Preferences persist after quitting/reopening GoVNC (fit, view-only, clipboard, fullscreen, auto-hide).
   - [ ] Ending the session kills `govnc-server` and `govnc-helper`; no `govnc` TCP listener remains.
   - [ ] Runtime directory `/tmp/openrmm-remote-*` is cleaned up; log is archived under `/Library/Application Support/OpenRMM/remote/logs/`.
8. Replace/re-extract the app (or increment local version) and observe TCC behavior. Record whether macOS asks for permissions again. This is expected to matter again when Developer ID signing changes the bundle identity.

Optional reset if stale TCC entries confuse testing:

```bash
sudo tccutil reset ScreenCapture com.builtnetwork.openrmm.remote
sudo tccutil reset Accessibility com.builtnetwork.openrmm.remote
```

## 6. Collect diagnostics

For a quick check while a failure is on screen:

```bash
sudo tail -n 80 "/Library/Application Support/OpenRMM/remote/logs/"rem_*.log
sudo log show --last 5m --style compact --predicate 'process == "govnc-server" OR process == "govnc-helper" OR subsystem == "com.apple.TCC"'
```

Run the full collector after testing (save the output file and send it back):

```bash
cd ~/dev/rmm
sudo scripts/collect-macos-diagnostics.sh "$HOME/Desktop/openrmm-macos-validation-$(date +%Y%m%d-%H%M%S).txt"
```

The default output path is `artifacts/macos-validation-<timestamp>.txt`; the explicit Desktop path avoids root-owned repository artifact directories. The report includes system info, LaunchDaemon state, agent log tail, remote logs, app signing/verification details, process/listener checks, and recent unified logs.

## 7. Expected cleanups / known limitations

- This local build is ad-hoc signed, not Developer ID signed/notarized. Production signing is deferred.
- macOS captures the main display with the cursor embedded in frames; Linux X11 uses RFB cursor pseudo-encoding via XFIXES.
- Non-US keyboard layouts still need real-host validation.
- Local GoVNC staging overwrites `apps/web/public/govnc`, and validation temporarily edits the release pin/portal version; restore before committing:
  ```bash
  git checkout main -- apps/web/public/govnc scripts/govnc-release.json apps/web/src/lib/govnc.ts
  ```
- Uninstall the test agent when done:
  ```bash
  curl -fsSL http://localhost:3000/install.sh | sudo sh -s -- \
    --server http://localhost:3000 --uninstall --purge
  ```
  For the package test, also remove any manually enrolled state if desired.
