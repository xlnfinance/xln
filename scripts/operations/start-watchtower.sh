#!/bin/bash
# XLN standalone watchtower startup script.
# Runs as a separate process from the main core/node/orchestrator so backup and
# rescue logs stay isolated from consensus/runtime logs.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

cd "$REPO_ROOT"
source "$REPO_ROOT/scripts/lib/start-common.sh"
xln_require_pinned_bun "$REPO_ROOT"
RDB_ROOT="${XLN_RDB_ROOT:-$REPO_ROOT/db}"

export XLN_WATCHTOWER_PORT="${XLN_WATCHTOWER_PORT:-9100}"
export XLN_WATCHTOWER_HOST="${XLN_WATCHTOWER_HOST:-127.0.0.1}"
export XLN_WATCHTOWER_DB_PATH="${XLN_WATCHTOWER_DB_PATH:-$RDB_ROOT/watchtower/prod-main}"
export XLN_WATCHTOWER_MAX_BYTES="${XLN_WATCHTOWER_MAX_BYTES:-4194304}"
export XLN_WATCHTOWER_MAX_BUNDLES="${XLN_WATCHTOWER_MAX_BUNDLES:-3}"
export XLN_WATCHTOWER_ID="${XLN_WATCHTOWER_ID:-xln-official-watchtower}"
export XLN_WATCHTOWER_SWEEP_INTERVAL_MS="${XLN_WATCHTOWER_SWEEP_INTERVAL_MS:-30000}"
export XLN_WATCHTOWER_ALLOWED_RPC_URLS="${XLN_WATCHTOWER_ALLOWED_RPC_URLS:-http://127.0.0.1:8545/,http://127.0.0.1:8546/,https://xln.finance/rpc,https://xln.finance/rpc2,https://xln.finance/rpc3,https://xln.finance/rpc4,https://xln.finance/rpc5,https://xln.finance/rpc6,https://xln.finance/rpc7,https://xln.finance/rpc8}"
# The tower is red while its signer cannot pay for one answer on these chains.
export XLN_WATCHTOWER_FEE_RPCS="${XLN_WATCHTOWER_FEE_RPCS:-31337=http://127.0.0.1:8545/,31338=http://127.0.0.1:8546/}"
export XLN_WATCHTOWER_ENABLE_LAST_RESORT="${XLN_WATCHTOWER_ENABLE_LAST_RESORT:-1}"
# Reveals and Depository allowlist are scoped to the stacks of this deployment.
# The server writes jurisdictions.json after startup; the watchtower reads it lazily.
export XLN_JURISDICTIONS_PATH="${XLN_JURISDICTIONS_PATH:-${XLN_MESH_DB_ROOT:-$RDB_ROOT/core/prod-mesh}/jurisdictions.json}"
export XLN_WATCHTOWER_MAX_NEW_KEYS_PER_IP="${XLN_WATCHTOWER_MAX_NEW_KEYS_PER_IP:-64}"
# Operator-trusted self-hosted TVM chain ids (comma-separated). Public TRON ids are built in.
export XLN_WATCHTOWER_TRON_CHAIN_IDS="${XLN_WATCHTOWER_TRON_CHAIN_IDS:-}"
export XLN_WATCHTOWER_OPERATOR_API="${XLN_WATCHTOWER_OPERATOR_API:-0}"

# Push-wake (detect DisputeStarted -> notify victim device). Default OFF so the
# tower keeps its current behavior until an operator opts in and wires a sender.
export XLN_PUSH_ENABLE="${XLN_PUSH_ENABLE:-0}"
export XLN_PUSH_DB_PATH="${XLN_PUSH_DB_PATH:-$RDB_ROOT/watchtower/push-main}"
export XLN_PUSH_SWEEP_INTERVAL_MS="${XLN_PUSH_SWEEP_INTERVAL_MS:-15000}"
# After an outage longer than the backfill limit: "fail" keeps the sweep red, "advance-to-retained" skips the lost blocks.
export XLN_PUSH_BACKFILL_OVERFLOW="${XLN_PUSH_BACKFILL_OVERFLOW:-fail}"
# When XLN_PUSH_WEBHOOK_URL is set the tower POSTs notifications there (fan out to
# APNs/FCM); otherwise it falls back to a console sender (logs only).
export XLN_PUSH_WEBHOOK_URL="${XLN_PUSH_WEBHOOK_URL:-}"
export XLN_PUSH_WEBHOOK_TOKEN="${XLN_PUSH_WEBHOOK_TOKEN:-}"

mkdir -p "$(dirname "$XLN_WATCHTOWER_DB_PATH")"
if [ -z "${XLN_WATCHTOWER_PRIVATE_KEY:-}" ]; then
  # A tower without gas stores appointments and can never act on one. Both chains fund this account at genesis.
  xln_export_chain_mnemonic "$REPO_ROOT" "$RDB_ROOT"
  XLN_WATCHTOWER_PRIVATE_KEY="$("$XLN_START_BUN" -e "const { deriveAnvilDevPrivateKey } = await import('./core/node/orchestrator/support/anvil-dev-accounts.ts'); console.log(deriveAnvilDevPrivateKey(5))")"
  export XLN_WATCHTOWER_PRIVATE_KEY
  unset ANVIL_MNEMONIC
fi
xln_wait_ports_released start-watchtower 20 "$XLN_WATCHTOWER_PORT"

WATCHTOWER_ARGS=(
  core/node/watchtower/standalone-server.ts
  --host "$XLN_WATCHTOWER_HOST"
  --port "$XLN_WATCHTOWER_PORT"
  --db "$XLN_WATCHTOWER_DB_PATH"
  --quota-bytes "$XLN_WATCHTOWER_MAX_BYTES"
  --max-bundles "$XLN_WATCHTOWER_MAX_BUNDLES"
  --sweep-interval-ms "$XLN_WATCHTOWER_SWEEP_INTERVAL_MS"
)

if [ "$XLN_WATCHTOWER_ENABLE_LAST_RESORT" = "1" ]; then
  WATCHTOWER_ARGS+=(--enable-last-resort-agent)
fi

if [ "$XLN_WATCHTOWER_OPERATOR_API" = "1" ]; then
  WATCHTOWER_ARGS+=(--enable-operator-api)
fi

if [ "$XLN_PUSH_ENABLE" = "1" ]; then
  WATCHTOWER_ARGS+=(--enable-push-wake)
fi

exec "$XLN_START_BUN" "${WATCHTOWER_ARGS[@]}"
