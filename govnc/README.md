# GoVNC (vendored and extended for OpenRMM)

This directory is a vendored copy of [bangsmackpow/govnc](https://github.com/bangsmackpow/govnc) 1.1.0 (MIT, see
`LICENSE`), extended into a client/server pair for OpenRMM remote support:

- `src/WsStream.cs` adds a WebSocket binary-stream transport; `GoVNC.exe --relay <wss-url>` connects to an
  OpenRMM `RemoteSession` relay instead of a TCP host.
- Running `GoVNC.exe` normally registers a per-user `govnc://` URL handler (HKCU, no admin required) so the
  portal's **Remote access** button can pop the viewer. Supported URI:
  `govnc://connect?relay=<urlencoded wss relay URL>`.
- `server/GoVncServer.cs` is the new on-demand headless RFB 3.8 server (`GoVNCServer.exe`): GDI virtual-screen
  capture, 64×64 dirty-tile Raw updates, mouse/keyboard injection, clipboard sync, outbound relay WebSocket only.
  It has no listening socket and is expected to be launched only by the OpenRMM agent for an approved session.
  It requires an active logged-in interactive Windows desktop session.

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
