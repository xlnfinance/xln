#!/usr/bin/env bash
# The size limits of the logs on a host that serves XLN: journald, nginx and the output of the PM2 processes. A stranger's
# request can write a line into them, so without a limit the logs end the host. Both rollouts call this before they end
# anything. It touches no process, port or store of either stack.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

etc=/etc

# A file is written only when it differs. An operator without root runs this script with sudo when a rollout asks for it:
# once at first, and again after a release that changes a limit. Every rollout has to be able to read what root wrote.
# Returns 0 only when it wrote the file.
umask 022
write_limit() {
  local path="$etc/$1" wanted="$2"
  if [ "$(cat "$path" 2>/dev/null)" = "$wanted" ]; then return 1; fi
  mkdir -p "${path%/*}" && printf '%s\n' "$wanted" > "$path" || {
    echo "HOST_LOG_LIMIT_NOT_WRITTEN:$path: run: sudo -H bash $PWD/scripts/lib/limit-host-logs.sh" >&2
    exit 1
  }
}

if write_limit systemd/journald.conf.d/xln-limits.conf '[Journal]
SystemMaxUse=200M
RuntimeMaxUse=64M
SystemKeepFree=1G
RuntimeKeepFree=32M
MaxFileSec=7day'; then
  systemctl restart systemd-journald || true
fi
journalctl --vacuum-size=200M || true

# The daily rotation of the system has no size limit. This one has its own state file, so neither disturbs the other.
write_limit xln/nginx-logrotate.conf "$(cat scripts/deployment/nginx/logrotate.conf)" || true
if write_limit cron.hourly/xln-nginx-logrotate '#!/bin/sh
exec /usr/sbin/logrotate --state /var/lib/logrotate/xln-nginx.status /etc/xln/nginx-logrotate.conf'; then
  chmod 755 "$etc/cron.hourly/xln-nginx-logrotate"
fi

if command -v pm2 >/dev/null 2>&1; then
  if ! pm2 ls --no-color 2>/dev/null | grep -q 'pm2-logrotate'; then
    pm2 install pm2-logrotate
  fi
  pm2 set pm2-logrotate:max_size 20M >/dev/null
  pm2 set pm2-logrotate:retain 5 >/dev/null
  pm2 set pm2-logrotate:compress true >/dev/null
  pm2 set pm2-logrotate:workerInterval 900 >/dev/null
  pm2 set pm2-logrotate:rotateInterval '0 0 * * *' >/dev/null
  pm2 set pm2-logrotate:rotateModule true >/dev/null
fi
