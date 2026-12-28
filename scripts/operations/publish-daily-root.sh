#!/usr/bin/env bash
# systemd serializes runs of xln-daily-root.service. Keep the previous manifest until the replacement is readable.
set -euo pipefail
umask 077
catalog=/var/lib/xln/rdb/core/prod-mesh/jurisdictions.json
published="${STATE_DIRECTORY:?Missing systemd state directory}/jurisdictions.json"
if [[ -L "$published" || ( -e "$published" && ! -f "$published" ) ]]; then
  echo 'XLN_DAILY_ROOT_INVALID_DESTINATION' >&2
  exit 1
fi

# Keep the collector's 0600 output in a private directory on the same filesystem as the nginx file.
work=$(mktemp -d "$STATE_DIRECTORY/.publish.XXXXXXXX")
next="$work/jurisdictions.json"
trap 'rm -f -- "$next.pending" "$next"; rmdir -- "$work"' EXIT
if [[ -f "$published" ]]; then
  cp -- "$published" "$next"
fi
bun --no-env-file tools/xlnc/sync/daily-root.ts "$catalog" "$next" http://127.0.0.1:8080
if [[ -f "$published" ]] && cmp -s -- "$published" "$next"; then
  exit 0
fi
chmod 0644 "$next"
mv -fT -- "$next" "$published"
