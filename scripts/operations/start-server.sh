#!/bin/bash
# XLN Server Startup Script for pm2
# This wraps the bun server with proper environment setup

set -euo pipefail

# This managed server is a production service. Preserve explicit test overrides.
export NODE_ENV=${NODE_ENV:-production}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

cd "$REPO_ROOT"
source "$REPO_ROOT/scripts/lib/start-common.sh"
source "$REPO_ROOT/scripts/lib/port-layout.sh"
xln_configure_start_policy "$REPO_ROOT"
xln_require_pinned_bun "$REPO_ROOT"
if [[ "${1:-}" == --local-growth && "$XLN_START_ASSERT_ONLY_ACTIVE" -ne 1 ]]; then
  echo 'LOCAL_GROWTH_REQUIRES_LEASED_STAND' >&2
  exit 1
fi

RPC_PORT="${ANVIL_PORT:-$(xln_rpc_port)}"
RPC2_PORT="${ANVIL2_PORT:-$(xln_rpc2_port)}"
API_PORT="${XLN_SERVER_PORT:-$(xln_web_port)}"
RDB_ROOT="${XLN_RDB_ROOT:-$REPO_ROOT/db}"
export XLN_MESH_API_PORT_BASE=${XLN_MESH_API_PORT_BASE:-18090}
export XLN_MESH_PUBLIC_PORT_BASE=${XLN_MESH_PUBLIC_PORT_BASE:-8090}
# Native H1 uses a separate internal P2P listener; 8090 belongs to nginx TLS.
if [[ "${XLN_HLT_ENGINE:-ts}" == "rust" ]]; then
  export XLN_RSCORE_DIRECT_PORT=${XLN_RSCORE_DIRECT_PORT:-18094}
fi
export XLN_MESH_CUSTODY_PORT=${XLN_MESH_CUSTODY_PORT:-$(xln_custody_port)}
export XLN_MESH_CUSTODY_DAEMON_PORT=${XLN_MESH_CUSTODY_DAEMON_PORT:-$(xln_custody_daemon_port)}

if [[ "$XLN_START_ASSERT_ONLY_ACTIVE" -eq 1 ]]; then
  xln_assert_ports_available start-server \
    "$API_PORT" "$XLN_MESH_CUSTODY_PORT" "$XLN_MESH_CUSTODY_DAEMON_PORT" \
    "$XLN_MESH_API_PORT_BASE" "$((XLN_MESH_API_PORT_BASE + 1))" \
    "$((XLN_MESH_API_PORT_BASE + 2))" "$((XLN_MESH_API_PORT_BASE + 3))"
  if [[ "${XLN_HLT_ENGINE:-ts}" == "rust" ]]; then
    xln_assert_ports_available start-server-native "$XLN_RSCORE_DIRECT_PORT"
  fi
  export XLN_SKIP_STALE_REAP=1
fi

export USE_ANVIL=true
export ANVIL_RPC="http://127.0.0.1:${RPC_PORT}"
export ANVIL_RPC2="${ANVIL_RPC2:-http://127.0.0.1:${RPC2_PORT}}"
export RPC_TRON="${RPC_TRON:-$ANVIL_RPC2}"
export PUBLIC_RPC=${PUBLIC_RPC:-https://xln.finance/rpc}
export INTERNAL_RELAY_URL=${INTERNAL_RELAY_URL:-ws://127.0.0.1:${API_PORT}/relay}
export PUBLIC_RELAY_URL=${PUBLIC_RELAY_URL:-wss://xln.finance/relay}
export PUBLIC_WS_BASE_URL=${PUBLIC_WS_BASE_URL:-wss://xln.finance}
export RELAY_URL=${RELAY_URL:-$INTERNAL_RELAY_URL}
# The managed xln.finance stack is an explicit public testnet faucet deployment.
export XLN_PUBLIC_FAUCET=${XLN_PUBLIC_FAUCET:-1}
export XLN_FAUCET_MAX_AMOUNT=${XLN_FAUCET_MAX_AMOUNT:-100}
export XLN_FAUCET_MAX_GAS_AMOUNT=${XLN_FAUCET_MAX_GAS_AMOUNT:-0.1}
XLN_RUNTIME_SEED_FILE=${XLN_RUNTIME_SEED_FILE:-$RDB_ROOT/secrets/main-runtime.seed}
export XLN_RUNTIME_SEED=${XLN_RUNTIME_SEED:-$(xln_read_or_create_operator_seed "$XLN_RUNTIME_SEED_FILE")}
XLN_MESH_ROOT_SEED_FILE=${XLN_MESH_ROOT_SEED_FILE:-$RDB_ROOT/secrets/mesh-root.seed}
export XLN_MESH_ROOT_SEED=${XLN_MESH_ROOT_SEED:-$(xln_read_or_create_operator_seed "$XLN_MESH_ROOT_SEED_FILE")}
xln_export_chain_mnemonic "$REPO_ROOT" "$RDB_ROOT"
export XLN_DB_PATH=${XLN_DB_PATH:-$RDB_ROOT/core/prod-main}
export XLN_USE_PREDEPLOYED_ADDRESSES=${XLN_USE_PREDEPLOYED_ADDRESSES:-true}
export XLN_JURISDICTIONS_PATH=${XLN_JURISDICTIONS_PATH:-$XLN_DB_PATH/jurisdictions.json}
export XLN_MESH_DB_ROOT=${XLN_MESH_DB_ROOT:-$RDB_ROOT/core/prod-mesh}
XLN_MESH_RESET_MARKER="$RDB_ROOT/core/.mesh-reset-once"
XLN_MESH_RESET_CLAIM="$RDB_ROOT/core/.mesh-reset-once.claimed"
export XLN_MESH_PRESERVE_STATE_ON_RESET=1
if [ -f "$XLN_MESH_RESET_MARKER" ]; then
  mv "$XLN_MESH_RESET_MARKER" "$XLN_MESH_RESET_CLAIM"
  export XLN_MESH_PRESERVE_STATE_ON_RESET=0
  echo "[start-server] MESH_RESET_CLAIMED marker=$XLN_MESH_RESET_CLAIM"
elif [ -f "$XLN_MESH_RESET_CLAIM" ] && [ ! -f "$XLN_MESH_DB_ROOT/jurisdictions.json" ]; then
  export XLN_MESH_PRESERVE_STATE_ON_RESET=0
  echo "[start-server] MESH_RESET_RETRY claim=$XLN_MESH_RESET_CLAIM"
elif [ -f "$XLN_MESH_RESET_CLAIM" ]; then
  rm -f "$XLN_MESH_RESET_CLAIM"
  echo "[start-server] MESH_RESET_FINALIZED db=$XLN_MESH_DB_ROOT"
else
  echo "[start-server] MESH_STATE_PRESERVED db=$XLN_MESH_DB_ROOT"
fi
if [[ "$XLN_START_ASSERT_ONLY_ACTIVE" -eq 1 && ( "${1:-}" == --local-bridge || "${1:-}" == --local-growth ) ]]; then
  # The leased browser stand owns its own wallet, Bridge and local shop.
  unset BRIDGE_ORIGIN BRIDGE_SHOP_RUNTIME
  wallet_url="http://127.0.0.1:$(xln_api_port)/ui/"
else
  export BRIDGE_ORIGIN=${BRIDGE_ORIGIN:-https://bridge.xln.finance}
  wallet_url="https://xln.finance/app"
fi
# Public radapter URL for the custody daemon (nginx custody.xln.finance/rpc -> 127.0.0.1:8088),
# so custody shows up + connects in the wallet's "Connect to live runtime" dropdown.
export XLN_CUSTODY_PUBLIC_RPC_URL=${XLN_CUSTODY_PUBLIC_RPC_URL:-wss://custody.xln.finance/rpc}
export XLN_STORAGE_WRITE_TIMEOUT_MS=${XLN_STORAGE_WRITE_TIMEOUT_MS:-60000}
# Managed testnet nodes rebuild from genesis during bootstrap. The generic
# five-frame developer cadence snapshots four CPU-heavy runtimes at once and
# can starve the authoritative WAL write. Keep bootstrap WAL-only; the first
# compact recovery snapshot is a steady-state concern.
# Chained Runtime work is latency-critical. Async persistence/network I/O yields
# naturally; operators may still set an explicit positive throttle if required.
export XLN_RUNTIME_TICK_DELAY_MS=${XLN_RUNTIME_TICK_DELAY_MS:-0}
export MARKET_MAKER_RUNTIME_TICK_DELAY_MS=${MARKET_MAKER_RUNTIME_TICK_DELAY_MS:-0}
export MARKET_MAKER_API_YIELD_MS=${MARKET_MAKER_API_YIELD_MS:-25}
export XLN_MAX_ENTITY_INPUTS_PER_RUNTIME_FRAME=${XLN_MAX_ENTITY_INPUTS_PER_RUNTIME_FRAME:-0}
export XLN_MAX_ENTITY_TXS_PER_RUNTIME_FRAME=${XLN_MAX_ENTITY_TXS_PER_RUNTIME_FRAME:-0}
export XLN_ORCHESTRATOR_STARTUP_TIMEOUT_MS=${XLN_ORCHESTRATOR_STARTUP_TIMEOUT_MS:-600000}
export XLN_HUB_BASELINE_TIMEOUT_MS=${XLN_HUB_BASELINE_TIMEOUT_MS:-600000}
export MARKET_MAKER_BOOTSTRAP_TIMEOUT_MS=${MARKET_MAKER_BOOTSTRAP_TIMEOUT_MS:-600000}
export MARKET_MAKER_BOOTSTRAP_STALL_TIMEOUT_MS=${MARKET_MAKER_BOOTSTRAP_STALL_TIMEOUT_MS:-60000}
export XLN_MARKET_MAKER_READY_TIMEOUT_MS=${XLN_MARKET_MAKER_READY_TIMEOUT_MS:-600000}
export XLN_MESH_BOOTSTRAP_STALL_TIMEOUT_MS=${XLN_MESH_BOOTSTRAP_STALL_TIMEOUT_MS:-60000}
export MARKET_MAKER_MAX_ENTITY_INPUTS_PER_RUNTIME_FRAME=${MARKET_MAKER_MAX_ENTITY_INPUTS_PER_RUNTIME_FRAME:-0}
export MARKET_MAKER_MAX_ENTITY_TXS_PER_RUNTIME_FRAME=${MARKET_MAKER_MAX_ENTITY_TXS_PER_RUNTIME_FRAME:-0}
export XLN_RUNTIME_PROCESS_SLOW_MS=${XLN_RUNTIME_PROCESS_SLOW_MS:-250}
export XLN_ENTITY_FRAME_SLOW_MS=${XLN_ENTITY_FRAME_SLOW_MS:-250}
export MARKET_MAKER_CROSS_MAX_TOKEN_PAIRS_PER_ROUTE=${MARKET_MAKER_CROSS_MAX_TOKEN_PAIRS_PER_ROUTE:-1000}
export ANVIL_TMPDIR=${ANVIL_TMPDIR:-${XLN_JDB_ROOT:-$REPO_ROOT/data}/tmp}
export XLN_MIN_DISK_FREE_BYTES=${XLN_MIN_DISK_FREE_BYTES:-$((5 * 1024 * 1024 * 1024))}

# QA evidence root: persistent on prod (outside the /root/xln checkout that the
# canonical platform deploy hard-resets + git-cleans), and the local .logs dir for dev. Detected
# by checkout path so the same script works on the Mac and on the server. Run artifacts
# + the history DB are uploaded here by scripts/deployment/deploy-qa-evidence.sh (bun run deploy:qa),
# decoupled from the code deploy.
if [ -z "${QA_EVIDENCE_ROOT:-}" ]; then
  if [ "$REPO_ROOT" = "/root/xln" ]; then
    QA_EVIDENCE_ROOT="/root/xln-qa-evidence"
  else
    QA_EVIDENCE_ROOT="$REPO_ROOT/.logs"
  fi
fi
export QA_EVIDENCE_ROOT
mkdir -p "$QA_EVIDENCE_ROOT/e2e-parallel"

mkdir -p "$XLN_DB_PATH"
mkdir -p "$XLN_MESH_DB_ROOT"
mkdir -p "$ANVIL_TMPDIR"
xln_ensure_jurisdictions_path "$XLN_JURISDICTIONS_PATH"

available_kb="$(df -Pk / | awk 'NR==2 { print $4 }')"
required_kb="$((XLN_MIN_DISK_FREE_BYTES / 1024))"
if [ "${available_kb:-0}" -lt "$required_kb" ]; then
  echo "[start-server] INSUFFICIENT_DISK_FREE available_kb=${available_kb:-0} required_kb=$required_kb" >&2
  exit 1
fi

# The orchestrator ends its own stale Hub and maker processes by their leases; these three listeners have none.
# 30 s is longer than the 25 s a child of the previous server can last after it (see xln_wait_ports_released).
xln_wait_ports_released start-server 30 "$API_PORT" "$XLN_MESH_CUSTODY_PORT" "$XLN_MESH_CUSTODY_DAEMON_PORT"

unset XLN_LOCAL_TEST_LEASE_MODE XLN_LOCAL_TEST_LEASE_POOL XLN_LOCAL_TEST_LEASE_BASE
unset XLN_LOCAL_TEST_LEASE_GUARD XLN_LOCAL_TEST_LEASE_OWNER_PID XLN_LOCAL_TEST_LEASE_REPO_ROOT

ORCHESTRATOR_ARGS=(
  core/node/orchestrator/orchestrator.ts
  --host 127.0.0.1
  --port "$API_PORT"
  --public-ws-base-url "$PUBLIC_WS_BASE_URL"
  --node-api-port-base "$XLN_MESH_API_PORT_BASE"
  --node-public-port-base "$XLN_MESH_PUBLIC_PORT_BASE"
  --relay-url "$RELAY_URL"
  --rpc-url "$ANVIL_RPC"
  --rpc2-url "$ANVIL_RPC2"
  --db-root "$XLN_MESH_DB_ROOT"
  --custody-port "$XLN_MESH_CUSTODY_PORT"
  --custody-daemon-port "$XLN_MESH_CUSTODY_DAEMON_PORT"
  --wallet-url "$wallet_url"
)
if [[ "${1:-}" == --local-growth ]]; then
  ORCHESTRATOR_ARGS+=(--local-growth)
fi
if [[ "${XLN_HLT_H1_ONLY:-0}" == "1" ]]; then
  if [[ "${XLN_HUB_COUNT:-}" != "1" ]]; then
    echo "XLN_HLT_H1_ONLY_REQUIRES_XLN_HUB_COUNT_1" >&2
    exit 1
  fi
  # Same-chain and mixed HLTs need the real MM to seed the canonical book.
  # Payments have no orderbook dependency and keep the smaller H1-only stack.
  if [[ "${XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE:-}" == "same" ||
        "${XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE:-}" == "mixed" ]]; then
    ORCHESTRATOR_ARGS+=(--mm)
  fi
else
  # The orchestrator reads a dedicated Custody seed from this file itself; no shell ever holds its value.
  ORCHESTRATOR_ARGS+=(--mm --custody --custody-seed-file "$RDB_ROOT/secrets/custody.seed")
fi

exec "$XLN_START_BUN" "${ORCHESTRATOR_ARGS[@]}"
