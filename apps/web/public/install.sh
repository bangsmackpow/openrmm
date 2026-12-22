#!/bin/sh
# OpenRMM cross-platform agent installer for Linux and macOS.
#
# Downloads the platform agent binary, verifies its SHA-256 checksum, enrolls
# the endpoint with a one-time/reusable enrollment token, installs the systemd
# service (Linux) or LaunchDaemon (macOS), and starts it.
set -eu

SERVER="https://openrmm.curtislamasters.workers.dev"
TOKEN=""
NAME=""
STATE_DIR=""
UNINSTALL=0
PURGE=0
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage:
  install.sh --token <token> [--server <url>] [--name <display name>] [--state-dir <dir>]
  install.sh --uninstall [--purge] [--state-dir <dir>]
  install.sh --dry-run [--token <token>] [--server <url>]

Options:
  --server <url>       Control-plane origin (default: https://openrmm.curtislamasters.workers.dev)
  --token <token>      Enrollment token from Devices -> Enroll device (rmm_enr_...)
  --name <name>        Display name for this device (defaults to hostname)
  --state-dir <dir>    State directory (default: /var/lib/openrmm on Linux,
                       /Library/Application Support/OpenRMM on macOS)
  --uninstall          Stop and remove the agent service and binary
  --purge              With --uninstall, also delete identity and logs
  --dry-run            Show what would be done without changing anything
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --server)
      [ "$#" -ge 2 ] || { echo "Missing value for --server" >&2; exit 2; }
      SERVER=$2
      shift 2
      ;;
    --server=*)
      SERVER=${1#*=}
      shift
      ;;
    --token)
      [ "$#" -ge 2 ] || { echo "Missing value for --token" >&2; exit 2; }
      TOKEN=$2
      shift 2
      ;;
    --token=*)
      TOKEN=${1#*=}
      shift
      ;;
    --name)
      [ "$#" -ge 2 ] || { echo "Missing value for --name" >&2; exit 2; }
      NAME=$2
      shift 2
      ;;
    --name=*)
      NAME=${1#*=}
      shift
      ;;
    --state-dir)
      [ "$#" -ge 2 ] || { echo "Missing value for --state-dir" >&2; exit 2; }
      STATE_DIR=$2
      shift 2
      ;;
    --state-dir=*)
      STATE_DIR=${1#*=}
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    --purge)
      PURGE=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# Trim surrounding whitespace from token/name.
TOKEN=$(printf '%s' "$TOKEN" | tr -d '[:space:]')
NAME=$(printf '%s' "$NAME" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')

OS_NAME=$(uname -s 2>/dev/null || echo unknown)
case "$OS_NAME" in
  Linux) PLATFORM=linux ;;
  Darwin) PLATFORM=darwin ;;
  *)
    echo "Unsupported operating system '$OS_NAME'. This installer supports Linux and macOS." >&2
    exit 1
    ;;
esac

ARCH_NAME=$(uname -m 2>/dev/null || echo unknown)
case "$ARCH_NAME" in
  x86_64|amd64) ARCH=amd64 ;;
  arm64|aarch64) ARCH=arm64 ;;
  *)
    echo "Unsupported architecture '$ARCH_NAME'. Supported architectures: amd64 (x86_64) and arm64 (aarch64/arm64)." >&2
    exit 1
    ;;
esac

if [ "$PLATFORM" = "linux" ]; then
  DEFAULT_STATE_DIR="/var/lib/openrmm"
  BIN_PATH="/usr/local/bin/rmm-agent"
  SERVICE_UNIT="/etc/systemd/system/openrmm-agent.service"
  SERVICE_NAME="openrmm-agent.service"
  LAUNCHD_LABEL=""
  PLIST_PATH=""
  LOG_DIR=""
else
  DEFAULT_STATE_DIR="/Library/Application Support/OpenRMM"
  BIN_PATH="/usr/local/bin/rmm-agent"
  SERVICE_UNIT=""
  SERVICE_NAME="com.builtnetwork.openrmm.agent"
  LAUNCHD_LABEL="com.builtnetwork.openrmm.agent"
  PLIST_PATH="/Library/LaunchDaemons/com.builtnetwork.openrmm.agent.plist"
  LOG_DIR="/Library/Logs/OpenRMM"
fi
[ -n "$STATE_DIR" ] || STATE_DIR=$DEFAULT_STATE_DIR
if [ -z "$NAME" ]; then
  NAME=$(hostname 2>/dev/null || uname -n 2>/dev/null || echo unknown-host)
fi

# Normalize and validate the control-plane origin.
server=$SERVER
while [ "${server%/}" != "$server" ]; do
  server=${server%/}
done
case "$server" in
  https://*)
    rest=${server#https://}
    ;;
  http://*)
    rest=${server#http://}
    case "$rest" in
      localhost|localhost:*|127.0.0.1|127.0.0.1:*|"[::1]"|"[::1]":*) ;;
      *)
        echo "Invalid --server value '$SERVER'. Use https:// for remote servers; http:// is only allowed for localhost development." >&2
        exit 1
        ;;
    esac
    ;;
  *)
    echo "Invalid --server value '$SERVER'. Expected an origin such as https://rmm.builtnetworks.com." >&2
    exit 1
    ;;
esac
case "$rest" in
  ""|*/*|*\?*|*#*)
    echo "Invalid --server value '$SERVER'. Use an origin without a path, query, or fragment." >&2
    exit 1
    ;;
esac

require_root() {
  if [ "$(id -u)" -ne 0 ]; then
    echo "Root privileges are required. Re-run with sudo (for example: curl -fsSL '$server/install.sh' | sudo sh -s -- ...)." >&2
    exit 1
  fi
}

if [ "$UNINSTALL" = "1" ]; then
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] Would stop and remove the OpenRMM agent service."
    echo "[dry-run] Would remove $BIN_PATH."
    if [ "$PURGE" = "1" ]; then
      echo "[dry-run] Would remove device identity and logs in $STATE_DIR."
    fi
    exit 0
  fi
  require_root

  if [ "$PLATFORM" = "linux" ]; then
    if command -v systemctl >/dev/null 2>&1; then
      systemctl disable --now openrmm-agent.service >/dev/null 2>&1 || true
      systemctl stop openrmm-agent.service >/dev/null 2>&1 || true
    fi
    rm -f "$SERVICE_UNIT"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl daemon-reload >/dev/null 2>&1 || true
    fi
  else
    if command -v launchctl >/dev/null 2>&1; then
      launchctl bootout "system/$LAUNCHD_LABEL" >/dev/null 2>&1 || true
    fi
    rm -f "$PLIST_PATH"
  fi
  rm -f "$BIN_PATH"

  if [ "$PURGE" = "1" ]; then
    rm -rf "$STATE_DIR"
  fi

  echo "OpenRMM agent uninstalled."
  if [ "$PURGE" != "1" ] && [ -d "$STATE_DIR" ]; then
    echo "Device identity and logs were kept in $STATE_DIR. Use --uninstall --purge to remove them."
  fi
  exit 0
fi

already_enrolled=0
if [ -f "$STATE_DIR/identity.json" ]; then
  already_enrolled=1
fi
if [ "$already_enrolled" = "0" ]; then
  if [ -z "$TOKEN" ]; then
    echo "A one-time enrollment token is required. Generate one in the console under Devices -> Enroll device." >&2
    exit 1
  fi
  case "$TOKEN" in
    rmm_enr_*) ;;
    *)
      echo "The enrollment token does not look valid. Copy the full rmm_enr_... value from the console and try again." >&2
      exit 1
      ;;
  esac
fi

if [ "$DRY_RUN" = "1" ]; then
  echo "[dry-run] No changes were made."
  echo "  Platform:         $PLATFORM/$ARCH"
  echo "  Server:           $server"
  echo "  Binary path:      $BIN_PATH"
  echo "  State dir:        $STATE_DIR"
  echo "  Device name:      $NAME"
  if [ "$already_enrolled" = "1" ]; then
    echo "  Already enrolled: yes"
    echo "  Enrollment token: not needed (identity exists)"
  else
    echo "  Already enrolled: no"
    echo "  Enrollment token: provided"
  fi
  echo "  Agent URL:        $server/download/rmm-agent-$PLATFORM-$ARCH"
  if [ "$PLATFORM" = "linux" ]; then
    echo "  Service:          systemd ($SERVICE_UNIT)"
  else
    echo "  Service:          LaunchDaemon ($PLIST_PATH)"
  fi
  exit 0
fi

require_root

tmpdir=$(mktemp -d "${TMPDIR:-/tmp}/openrmm-install.XXXXXX")
cleanup() {
  rm -rf "$tmpdir"
}
trap cleanup EXIT HUP INT TERM

download_file() {
  url=$1
  dest=$2
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 15 --max-time 300 "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -T 30 -O "$dest" "$url"
  else
    echo "Neither curl nor wget is installed; cannot download $url." >&2
    exit 1
  fi
}

# --- Download and verify the agent binary -----------------------------------
agent_url="$server/download/rmm-agent-$PLATFORM-$ARCH"
hash_url="$agent_url.sha256"
agent_file="$tmpdir/rmm-agent"
hash_file="$tmpdir/rmm-agent.sha256"

echo "Downloading OpenRMM agent from $agent_url ..."
if ! download_file "$hash_url" "$hash_file"; then
  echo "Could not download the agent checksum from $hash_url." >&2
  exit 1
fi
expected_hash=$(tr -d '\r' < "$hash_file" | sed -n '1s/[[:space:]].*//p' | tr 'A-F' 'a-f')
case "$expected_hash" in
  ""|*[!0-9a-f]*)
    echo "The agent checksum file was not in the expected SHA-256 format." >&2
    exit 1
    ;;
esac
if [ "${#expected_hash}" -ne 64 ]; then
  echo "The agent checksum file was not in the expected SHA-256 format." >&2
  exit 1
fi

if ! download_file "$agent_url" "$agent_file"; then
  echo "Could not download the agent binary from $agent_url." >&2
  exit 1
fi
if command -v sha256sum >/dev/null 2>&1; then
  actual_hash=$(sha256sum "$agent_file" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
  actual_hash=$(shasum -a 256 "$agent_file" | awk '{print $1}')
elif command -v openssl >/dev/null 2>&1; then
  actual_hash=$(openssl dgst -sha256 "$agent_file" | awk '{print $NF}')
else
  echo "No SHA-256 tool (sha256sum, shasum, or openssl) is available to verify the download." >&2
  exit 1
fi
actual_hash=$(printf '%s' "$actual_hash" | tr 'A-F' 'a-f')
if [ "$actual_hash" != "$expected_hash" ]; then
  echo "Agent checksum verification failed. Expected $expected_hash but downloaded $actual_hash. Installation was aborted." >&2
  exit 1
fi
echo "Agent checksum verified."

# --- Stop an existing service and replace the binary ------------------------
if [ "$PLATFORM" = "linux" ]; then
  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    systemctl stop openrmm-agent.service >/dev/null 2>&1 || true
  fi
else
  if command -v launchctl >/dev/null 2>&1; then
    launchctl bootout "system/$LAUNCHD_LABEL" >/dev/null 2>&1 || true
  fi
fi

mkdir -p "$(dirname "$BIN_PATH")"
install -m 0755 "$agent_file" "$BIN_PATH"

# --- Prepare a root-only state directory ------------------------------------
mkdir -p "$STATE_DIR"
chmod 0700 "$STATE_DIR"
chown 0:0 "$STATE_DIR" 2>/dev/null || true

# --- Enroll unless an identity already exists -------------------------------
if [ "$already_enrolled" = "0" ]; then
  echo "Enrolling this endpoint with $server ..."
  if ! RMM_SERVICE_MODE=1 "$BIN_PATH" enroll --server "$server" --token "$TOKEN" --name "$NAME" --state-dir "$STATE_DIR"; then
    echo "Enrollment failed. Check that the enrollment token is valid and that this endpoint can reach $server." >&2
    exit 1
  fi
else
  echo "Existing device identity found in $STATE_DIR; skipping enrollment."
fi
rm -f "$STATE_DIR/bootstrap.json"

# --- Install and start the service supervisor -------------------------------
service_status="installed and running"
if [ "$PLATFORM" = "linux" ]; then
  mkdir -p "$(dirname "$SERVICE_UNIT")"
  cat > "$SERVICE_UNIT" <<EOF
[Unit]
Description=OpenRMM Agent
Documentation=https://rmm.builtnetworks.com
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$BIN_PATH run --state-dir "$STATE_DIR"
Environment="RMM_STATE_DIR=$STATE_DIR"
Restart=always
RestartSec=2
KillMode=mixed
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 "$SERVICE_UNIT"

  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    systemctl daemon-reload
    if ! systemctl enable openrmm-agent.service >/dev/null 2>&1; then
      echo "Could not enable openrmm-agent.service." >&2
      exit 1
    fi
    if ! systemctl restart openrmm-agent.service; then
      echo "openrmm-agent.service failed to start. Inspect: journalctl -u openrmm-agent -n 50 --no-pager" >&2
      exit 1
    fi
    started=0
    i=0
    while [ "$i" -lt 10 ]; do
      if systemctl is-active --quiet openrmm-agent.service; then
        started=1
        break
      fi
      sleep 1
      i=$((i + 1))
    done
    if [ "$started" != "1" ]; then
      echo "openrmm-agent.service is not active. Inspect: journalctl -u openrmm-agent -n 50 --no-pager" >&2
      exit 1
    fi
  else
    service_status="installed (service not started)"
    echo "systemd is not running on this host; the binary and service unit are installed but not started."
    echo "Start the agent manually with: $BIN_PATH run --state-dir '$STATE_DIR'"
  fi
else
  mkdir -p "$LOG_DIR"
  chmod 0755 "$LOG_DIR"
  chown 0:0 "$LOG_DIR" 2>/dev/null || true
  state_dir_xml=$(printf '%s' "$STATE_DIR" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g')
  mkdir -p "$(dirname "$PLIST_PATH")"
  cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LAUNCHD_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$BIN_PATH</string>
    <string>run</string>
    <string>--state-dir</string>
    <string>$state_dir_xml</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>RMM_SERVICE_MODE</key>
    <string>1</string>
    <key>RMM_STATE_DIR</key>
    <string>$state_dir_xml</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/launchd.err.log</string>
</dict>
</plist>
EOF
  chmod 0644 "$PLIST_PATH"
  chown 0:0 "$PLIST_PATH" 2>/dev/null || true

  if command -v launchctl >/dev/null 2>&1; then
    if ! launchctl bootstrap system "$PLIST_PATH"; then
      echo "Failed to bootstrap the $LAUNCHD_LABEL LaunchDaemon." >&2
      exit 1
    fi
  else
    service_status="installed (service not started)"
    echo "launchctl is not available; the binary and LaunchDaemon plist are installed but not started."
    echo "Load it manually with: launchctl bootstrap system '$PLIST_PATH'"
  fi
fi

echo ""
echo "OpenRMM agent $service_status."
echo "  Binary:   $BIN_PATH"
echo "  Server:   $server"
if [ "$PLATFORM" = "linux" ]; then
  echo "  Service:  openrmm-agent.service (systemd)"
else
  echo "  Service:  $LAUNCHD_LABEL (LaunchDaemon)"
fi
echo "  State:    $STATE_DIR"
echo "  Log file: $STATE_DIR/agent.log"
if [ "$already_enrolled" = "1" ]; then
  echo "  Existing device identity was preserved; no re-enrollment was needed."
else
  echo "  The endpoint should appear Online in Devices within a few seconds."
fi
echo "  The binary is checksum-verified but not code-signed yet."
