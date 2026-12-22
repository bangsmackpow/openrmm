#!/usr/bin/env bash
set -euo pipefail

version="${1:?usage: build-linux-agent-packages.sh <version> [arch...]}"
shift
if [ "$#" -eq 0 ]; then
  set -- amd64
fi
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

for arch in "$@"; do
  bin="dist/linux/rmm-agent-linux-${arch}"
  if [ ! -f "$bin" ]; then
    echo "Missing agent binary: $bin" >&2
    exit 1
  fi
  cfg="dist/linux/nfpm-agent-${arch}.yaml"
  cat > "$cfg" <<EOF
name: openrmm-agent
arch: ${arch}
platform: linux
version: ${version}
release: "1"
section: admin
priority: optional
maintainer: BuiltNetwork <support@builtnetworks.com>
description: OpenRMM cross-platform endpoint agent (systemd service and CLI)
contents:
  - src: ${bin}
    dst: /usr/bin/rmm-agent
    file_info:
      mode: 0755
  - src: packaging/linux/openrmm-agent.service
    dst: /lib/systemd/system/openrmm-agent.service
    file_info:
      mode: 0644
overrides:
  deb:
    scripts:
      postinstall: packaging/linux/postinstall.sh
  rpm:
    scripts:
      postinstall: packaging/linux/postinstall.sh
EOF
  nfpm package --config "$cfg" --packager deb --target "dist/linux/openrmm-agent-${version}-${arch}.deb"
  nfpm package --config "$cfg" --packager rpm --target "dist/linux/openrmm-agent-${version}-${arch}.rpm"
done
