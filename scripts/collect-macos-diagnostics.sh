#!/bin/sh
# Collects macOS OpenRMM validation diagnostics into a single text file.
# Usage: [sudo] scripts/collect-macos-diagnostics.sh [output-file]
set -u

out="${1:-artifacts/macos-validation-$(date +%Y%m%d-%H%M%S).txt}"
mkdir -p "$(dirname "$out")"
state_dir="/Library/Application Support/OpenRMM"
remote_app="/Applications/OpenRMMRemote.app"

{
  echo "== Generated =="
  date
  echo
  echo "== System =="
  sw_vers 2>&1 || true
  uname -a 2>&1 || true
  echo
  echo "== Agent state directory =="
  ls -la "$state_dir" 2>&1 || true
  ls -la "$state_dir/remote" 2>&1 || true
  ls -la "$state_dir/remote/logs" 2>&1 | tail -n 15 || true
  if [ -f "$state_dir/remote/darwin-app.sha256" ]; then
    echo "darwin-app.sha256: $(cat "$state_dir/remote/darwin-app.sha256" 2>&1)"
  fi
  echo
  echo "== LaunchDaemon =="
  launchctl print system/com.builtnetwork.openrmm.agent 2>&1 | head -n 120 || true
  echo
  echo "== Agent log (tail) =="
  tail -n 160 "$state_dir/agent.log" 2>&1 || true
  echo
  echo "== Display =="
  system_profiler SPDisplaysDataType 2>/dev/null | head -n 60 || true
  echo
  echo "== Remote app bundle =="
  ls -la "$remote_app/Contents" "$remote_app/Contents/MacOS" 2>&1 || true
  plutil -p "$remote_app/Contents/Info.plist" 2>&1 || true
  ls -la "$remote_app/Contents/_CodeSignature" 2>&1 || true
  if [ -f "$state_dir/remote/govnc-remote-darwin.zip" ]; then
    shasum -a 256 "$state_dir/remote/govnc-remote-darwin.zip" 2>&1 || true
  fi
  codesign -dv --verbose=4 "$remote_app" 2>&1 || true
  codesign --verify --deep --strict --verbose=2 "$remote_app" 2>&1 || true
  echo
  echo "== Latest remote session logs =="
  ls -t "$state_dir/remote/logs"/rem_*.log 2>/dev/null | head -n 3 | while IFS= read -r log; do
    echo "--- $log ---"
    tail -n 120 "$log" 2>&1 || true
  done
  echo
  echo "== Viewer apps =="
  ls -ld /Applications/GoVNC.app "$HOME/Applications/GoVNC.app" 2>&1 || true
  echo
  echo "== Remote processes and listeners =="
  ps ax -o pid,command 2>/dev/null | grep -E 'govnc-server|govnc-helper' | grep -v grep || echo "no govnc server/helper processes"
  lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -E 'govnc' || echo "no govnc TCP listeners"
  echo
  echo "== Recent unified log for govnc/TCC =="
  log show --last 15m --style compact --predicate 'process == "govnc-server" OR process == "govnc-helper" OR subsystem == "com.apple.TCC" OR eventMessage CONTAINS[c] "OpenRMMRemote"' 2>/dev/null | tail -n 150 || true
} > "$out" 2>&1

echo "Wrote $out"
