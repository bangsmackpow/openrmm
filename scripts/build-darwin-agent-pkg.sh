#!/usr/bin/env bash
set -euo pipefail

version="${1:?usage: build-darwin-agent-pkg.sh <version>}"
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

bin="dist/darwin/rmm-agent-darwin-universal"
if [ ! -f "$bin" ]; then
  echo "Missing universal agent binary: $bin" >&2
  exit 1
fi

pkgroot="build/darwin/agent-pkgroot"
rm -rf "$pkgroot"
mkdir -p "$pkgroot/usr/local/bin" "$pkgroot/Library/LaunchDaemons"
cp "$bin" "$pkgroot/usr/local/bin/rmm-agent"
chmod 755 "$pkgroot/usr/local/bin/rmm-agent"
cp packaging/darwin/com.builtnetwork.openrmm.agent.plist "$pkgroot/Library/LaunchDaemons/"
chmod 644 "$pkgroot/Library/LaunchDaemons/com.builtnetwork.openrmm.agent.plist"
chmod +x packaging/darwin/postinstall packaging/darwin/preuninstall
mkdir -p dist/darwin
pkgbuild \
  --root "$pkgroot" \
  --identifier com.builtnetwork.openrmm.agent \
  --version "$version" \
  --scripts packaging/darwin \
  --install-location / \
  "dist/darwin/OpenRMMAgent-${version}-universal.pkg"
