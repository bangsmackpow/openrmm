# GoVNC (vendored and extended for OpenRMM)

This directory is the vendored legacy Windows C# **1.3.8** reference copy (MIT, see `LICENSE`) of
[bangsmackpow/govnc](https://github.com/bangsmackpow/govnc), extended into a WebSocket-relay client/server pair
for OpenRMM remote support. Canonical development — including the Go 2.0 cross-platform viewer/server rewrite
(Milestone 1 implemented and CI/release-dry-run verified, pending manual macOS TCC and Windows agent UAC/lock/
SAS validation) — lives in the canonical repository. Production remains pinned to 1.3.8; see its
[ROADMAP.md](https://github.com/bangsmackpow/govnc/blob/main/ROADMAP.md) for the next steps. Do not add new
features to this vendored copy; make changes upstream and re-stage.

Legacy Windows 1.3.8 extensions:

- `src/WsStream.cs` adds a WebSocket binary-stream transport; `GoVNC.exe --relay <wss-url>` connects to an
  OpenRMM `RemoteSession` relay instead of a TCP host.
- Running `GoVNC.exe` normally copies it to `%LOCALAPPDATA%\OpenRMM\GoVNC.exe` and registers a per-user
  `govnc://` URL handler (HKCU, no admin required) pointing at that stable path, so downloading and running a
  newer viewer replaces the handler target instead of leaving Windows pointed at an old copy. Running
  `GoVNC.exe --register-protocol` does the same without opening the UI. Supported URI (relay/ticket/fingerprint
  live in the fragment so they are never sent in an HTTP request; legacy query links are also parsed):
  `govnc://connect#relay=<urlencoded wss relay URL with #ticket=...&fingerprint=...>`. The portal enables **Open
  in GoVNC** after the endpoint connects and shows update help if no viewer attaches within 6 seconds, and its
  **Download GoVNC 1.3.8** link is cache-busted (`/govnc/GoVNC.exe?v=1.3.8`) to avoid stale browser caches.
  GoVNC 1.3.7 added the stable self-install/registration and compatibility fixes for old handlers.
  GoVNC 1.3.8 reuses ZRLE/frame buffers, avoids per-tile allocations and full-frame copies, fixes
  per-session output-buffer growth, and uses larger relay chunks with a reusable receive buffer.
- Browsers block scripted external-protocol launches without a user click, so the portal does not auto-open
  `govnc://`; the operator clicks **Open in GoVNC** directly.
- `server/GoVncServer.cs` is the new on-demand headless RFB 3.8 server (`GoVNCServer.exe`, 1.3.6+): GDI
  virtual-screen capture, ZRLE/Raw updates, mouse/keyboard injection, clipboard sync, outbound relay WebSocket
  only, and **VeNCrypt 0.2 X509None (TLS 1.2)** with an ephemeral self-signed certificate per session. The
  certificate SHA-256 fingerprint is written for the agent (`GOVNC_TLS_FINGERPRINT_FILE`) and logged as
  `tls-fingerprint=<hex>`; the viewer pins it from `--tls-fingerprint` or the relay URL fragment. It has no
  listening socket and is expected to be launched only by the OpenRMM agent for an approved session. It
  requires an active logged-in interactive Windows desktop session.

## Build

Requires Windows and the .NET Framework 4.x `csc.exe` that ships with Windows:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File build.ps1
```

Outputs `dist\GoVNC.exe` and `dist\GoVNCServer.exe`. From the repository root, stage them into the Worker assets:

```powershell
pnpm stage:govnc
```

The staged executables and `manifest.json` are committed under `apps/web/public/govnc` because Cloudflare's
Linux build image cannot run Windows `csc.exe`.
