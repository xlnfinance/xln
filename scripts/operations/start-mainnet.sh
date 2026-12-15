#!/usr/bin/env bash
# Start the stack that holds real funds, on the two existing chains named by one pinned record.
#
#   start-mainnet.sh [--plan] <record.json> <record-sha256> <https://public-origin>
#
# `--plan` validates every secret and the record, prints the accounts to fund and stops. A second
# start keeps all state. This script never creates a secret, never clears a store and never ends
# another process; a custodial exchange is not part of it until its signer is configured.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$REPO_ROOT"
source "$REPO_ROOT/scripts/lib/start-common.sh"
xln_require_pinned_bun "$REPO_ROOT"

fail() { echo "$1" >&2; exit 1; }

PLAN=0
if [ "${1:-}" = "--plan" ]; then PLAN=1; shift; fi
[ "$#" -eq 3 ] || fail "MAINNET_START_ARGUMENTS_REQUIRED:[--plan] <record.json> <record-sha256> <https://public-origin>"
RECORD="$1"
RECORD_SHA256="$2"
ORIGIN="$3"
[[ "$ORIGIN" =~ ^https://[a-z0-9.-]+$ ]] || fail "MAINNET_ORIGIN_INVALID:$ORIGIN"

STATE_ROOT="${XLN_MAINNET_STATE_ROOT:-/var/lib/xln-mainnet}"
SECRET_DIR="${XLN_MAINNET_SECRET_DIR:-/etc/xln-mainnet}"
API_PORT=28080
NODE_API_PORT_BASE=28090
DIRECT_PUBLIC_PORT_BASE=8090
export XLN_WATCHTOWER_PORT=28100

# A secret that another account can read or replace protects nothing.
require_private() {
  [ -n "$(find "$1" -maxdepth 0 -type "$2" -user "$(id -u)" -perm "$3" 2>/dev/null)" ] ||
    fail "MAINNET_PRIVATE_PATH_REQUIRED:$1:type=$2:owner=$(id -un):mode=$3"
}

read_secret() {
  require_private "$SECRET_DIR/$1" f 600
  local value
  value="$(tr -d '\r\n' < "$SECRET_DIR/$1")"
  [[ "$value" =~ ^[0-9a-f]{64}$ ]] || fail "MAINNET_SECRET_INVALID:$SECRET_DIR/$1:expected 64 lowercase hex characters"
  printf '%s' "$value"
}

read_secret_set() {
  local kind="$1" name value json=""
  for name in h1 h2 h3 mm; do
    value="$(read_secret "$name.$kind")" || exit 1
    json="$json,\"$name\":\"$value\""
  done
  printf '{%s}' "${json#,}"
}

require_private "$STATE_ROOT" d 700
require_private "$SECRET_DIR" d 700
require_private "$RECORD" f 600
XLN_MESH_RUNTIME_SEEDS_JSON="$(read_secret_set seed)"
XLN_MESH_RADAPTER_AUTH_SEEDS_JSON="$(read_secret_set access)"
XLN_WATCHTOWER_PRIVATE_KEY="0x$(read_secret watchtower.key)"
XLN_ORCHESTRATOR_OPERATOR_TOKEN="$(read_secret operator.token)"
export XLN_MESH_RUNTIME_SEEDS_JSON XLN_MESH_RADAPTER_AUTH_SEEDS_JSON
export XLN_WATCHTOWER_PRIVATE_KEY XLN_ORCHESTRATOR_OPERATOR_TOKEN

if [ "$PLAN" = 1 ]; then
  exec "$XLN_START_BUN" core/node/orchestrator/orchestrator.ts --plan-attached "$RECORD" --record-sha256 "$RECORD_SHA256"
fi

xln_assert_ports_available start-mainnet "$API_PORT"
export NODE_ENV=production
export PUBLIC_RELAY_URL="wss://${ORIGIN#https://}/relay"
export XLN_OPERATOR_APP_URL="$ORIGIN/app"
export XLN_DEBUG_INCIDENT_JOURNAL_PATH="$STATE_ROOT/debug-incidents.jsonl"
# Public chains confirm in minutes, so a start may wait longer than a local one.
export XLN_STORAGE_WRITE_TIMEOUT_MS=60000
export XLN_ORCHESTRATOR_STARTUP_TIMEOUT_MS=600000
export XLN_HUB_BASELINE_TIMEOUT_MS=600000
export XLN_MARKET_MAKER_READY_TIMEOUT_MS=600000
export MARKET_MAKER_BOOTSTRAP_TIMEOUT_MS=600000

exec "$XLN_START_BUN" core/node/orchestrator/orchestrator.ts \
  --attached-record "$RECORD" --attached-record-sha256 "$RECORD_SHA256" \
  --host 127.0.0.1 --port "$API_PORT" \
  --relay-url "ws://127.0.0.1:$API_PORT/relay" --public-ws-base-url "wss://${ORIGIN#https://}" \
  --node-api-port-base "$NODE_API_PORT_BASE" --node-public-port-base "$DIRECT_PUBLIC_PORT_BASE" \
  --db-root "$STATE_ROOT" --wallet-url "$ORIGIN/app" --mm
