#!/usr/bin/env bash
# Publish the recorded user flows to the server, apart from the code deploy.
# The server only hands these files out at /qa-evidence/ and can never start a test.
#
#   ./scripts/deployment/deploy-qa-evidence.sh [--remote host] [--dry-run]
set -euo pipefail

REMOTE_HOST="root@xln.finance"
REMOTE_ROOT="/root/xln-qa-evidence/qa/flows"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LOCAL_ROOT="$REPO_ROOT/.logs/qa/flows"
rsync_opts=(-az --partial --stats)

while [ $# -gt 0 ]; do
  case "$1" in
    --remote) REMOTE_HOST="${2:?--remote needs a value}"; shift 2;;
    --dry-run) rsync_opts+=(--dry-run); shift;;
    *) echo "[qa-evidence] unknown arg: $1" >&2; exit 2;;
  esac
done

[ -f "$LOCAL_ROOT/index.json" ] || { echo "[qa-evidence] nothing recorded in $LOCAL_ROOT" >&2; exit 1; }

# Runs first, then the index that names them, then the runs it no longer names.
# The server writes the hourly walk (walk.json and runs/walk-*) itself, so that record stays.
ssh "$REMOTE_HOST" "mkdir -p '$REMOTE_ROOT/runs'"
rsync "${rsync_opts[@]}" "$LOCAL_ROOT/runs/" "$REMOTE_HOST:$REMOTE_ROOT/runs/"
rsync "${rsync_opts[@]}" "$LOCAL_ROOT/index.json" "$REMOTE_HOST:$REMOTE_ROOT/index.json"
rsync "${rsync_opts[@]}" --delete --exclude 'walk-*' "$LOCAL_ROOT/runs/" "$REMOTE_HOST:$REMOTE_ROOT/runs/"
echo "[qa-evidence] open https://xln.finance/qa"
