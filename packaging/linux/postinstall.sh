#!/bin/sh
set -e

if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable openrmm-agent.service >/dev/null 2>&1 || true
  if [ -f /var/lib/openrmm/identity.json ] || [ -f /var/lib/openrmm/bootstrap.json ]; then
    systemctl restart openrmm-agent.service >/dev/null 2>&1 || true
  else
    echo "OpenRMM Agent installed and enabled. Enroll or place bootstrap.json in /var/lib/openrmm, then:"
    echo "  sudo systemctl restart openrmm-agent.service"
  fi
fi

exit 0
