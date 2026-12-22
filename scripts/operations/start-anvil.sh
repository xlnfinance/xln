#!/bin/bash
# XLN Anvil - Persistent Testnet Blockchain
# Usage: ./start-anvil.sh [--reset]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
source "$REPO_ROOT/scripts/lib/start-common.sh"
source "$REPO_ROOT/scripts/lib/port-layout.sh"
JDB_ROOT="${XLN_JDB_ROOT:-$REPO_ROOT/data}"
ANVIL_STATE="${ANVIL_STATE:-$JDB_ROOT/anvil-state.json}"
xln_export_chain_mnemonic "$REPO_ROOT" "$ANVIL_STATE"
ANVIL_LOG="${ANVIL_LOG:-$REPO_ROOT/logs/anvil.log}"
# Transactions mine immediately; only idle heartbeat blocks use this interval.
# This keeps testnet UX fast without emitting 86,400 empty blocks per day.
ANVIL_BLOCK_TIME=10
ANVIL_PORT="${ANVIL_PORT:-$(xln_rpc_port)}"
ANVIL_CHAIN_ID="${ANVIL_CHAIN_ID:-31337}"
ANVIL_TMPDIR="${ANVIL_TMPDIR:-$JDB_ROOT/tmp/anvil-$ANVIL_CHAIN_ID}"
ANVIL_FOUNDRY_DIR="${ANVIL_FOUNDRY_DIR:-$ANVIL_TMPDIR/foundry}"
ANVIL_PRUNE_HISTORY="${ANVIL_PRUNE_HISTORY:-128}"
ANVIL_STATE_INTERVAL="${ANVIL_STATE_INTERVAL:-60}"

assert_port_available() {
    local port="$1"
    local pids
    pids="$(/bin/sh "$REPO_ROOT/scripts/lib/lsof.sh" -ti TCP:${port} -sTCP:LISTEN 2>/dev/null || true)"
    if [ -n "$pids" ]; then
        echo "ANVIL_PORT_ALREADY_BOUND:port=${port}:pids=${pids}" >&2
        return 1
    fi
}

RESET_REQUESTED=0
case "${1:-}" in
    '') ;;
    --reset) RESET_REQUESTED=1 ;;
    *)
        echo "ANVIL_ARGUMENT_INVALID:${1}" >&2
        exit 1
        ;;
esac
if [ "$#" -gt 1 ]; then
    echo "ANVIL_ARGUMENT_COUNT_INVALID:${#}" >&2
    exit 1
fi

# A process supervisor persists argv across host reboots. Never let a production
# PM2 entry retain --reset and silently erase the chain whenever the host starts.
if [ "$RESET_REQUESTED" = "1" ] && [[ "$ANVIL_STATE" == /var/lib/xln/* ]] && [ "${XLN_ALLOW_ANVIL_RESET_ONCE:-0}" != "1" ]; then
    echo "ANVIL_PRODUCTION_RESET_REQUIRES_ONE_SHOT_AUTHORIZATION:state=${ANVIL_STATE}" >&2
    exit 1
fi

# Keep the supervisor's pinned Anvil ahead of an older user installation.
export PATH="$PATH:$HOME/.bun/bin:$HOME/.local/share/pnpm:$HOME/.foundry/bin"
export TMPDIR="$ANVIL_TMPDIR"
export FOUNDRY_DIR="$ANVIL_FOUNDRY_DIR"

# Create directories if missing
mkdir -p "$(dirname "$ANVIL_STATE")" "$(dirname "$ANVIL_LOG")" "$ANVIL_TMPDIR" "$ANVIL_FOUNDRY_DIR"
ANVIL_STORAGE_ALLOW_CLEANUP=1 "$REPO_ROOT/scripts/operations/enforce-anvil-storage-budget.sh"

# Reset is intended for local development. Production deploys delete an exact
# state file before creating PM2 entries without destructive arguments.
if [ "$RESET_REQUESTED" = "1" ]; then
    echo "🔄 Resetting anvil state..."
    rm -f "$ANVIL_STATE"
fi

assert_port_available "$ANVIL_PORT"

if [ -f "$ANVIL_STATE" ]; then
    echo "📂 Loading state from $ANVIL_STATE"
else
    echo "🆕 Starting fresh anvil (no state file)"
fi

ANVIL_CHAIN_ARGS=(--mixed-mining)
if [ -n "${ANVIL_MNEMONIC:-}" ]; then
    ANVIL_CHAIN_ARGS+=(--accounts 0)
    while IFS= read -r funded_account; do
        [ -n "$funded_account" ] && ANVIL_CHAIN_ARGS+=(--fund-accounts "${funded_account}:10000")
    done < <(REPO_ROOT="$REPO_ROOT" bun -e '
      import { getIndexedAccountPath, HDNodeWallet, Mnemonic } from "ethers";
      const { revealWalletOf } = await import(`${process.env.REPO_ROOT}/core/node/watchtower/reveal-port/wallet.ts`);
      const m = Mnemonic.fromPhrase(process.env.ANVIL_MNEMONIC ?? "");
      const accounts = Array.from({ length: 10 }, (_, i) => HDNodeWallet.fromMnemonic(m, getIndexedAccountPath(i)));
      // start-watchtower.sh takes account 5, and its tower pays for reveals from a second wallet.
      for (const { address } of [...accounts, revealWalletOf(accounts[5])]) console.log(address);
    ')
    unset ANVIL_MNEMONIC
fi

# A private dispute stand can begin in the past while host authentication clocks
# stay real. Never override a persisted chain's genesis.
if [ -n "${ANVIL_GENESIS_TIMESTAMP:-}" ]; then
    if [[ ! "$ANVIL_GENESIS_TIMESTAMP" =~ ^[0-9]+$ ]] || [ -f "$ANVIL_STATE" ]; then
        echo "ANVIL_GENESIS_TIMESTAMP_REQUIRES_FRESH_CHAIN" >&2
        exit 1
    fi
    ANVIL_CHAIN_ARGS+=(--timestamp "$ANVIL_GENESIS_TIMESTAMP")
fi

# --disable-default-create2-deployer: Anvil injects the CREATE2 deployer
# 0x4e59b44847b379578588920cA78FbF26c0B4956C at every process start, before
# loading --state, but anvil_reset drops it. A dump taken without it would then
# reload as dump + deployer under the dumped header, so eth_getProof(head) stops
# proving header.stateRoot and every J watcher fail-stops. Without injection a
# --state reload equals the dump. No XLN deployment uses that factory.
# exec makes Anvil the supervised process. A logging pipeline would leave PM2
# monitoring this shell, so max_memory_restart could never observe Anvil RSS.
# Anvil obeys anvil_* and evm_* from whoever reaches its port; wallets go through the filtered /rpc.
exec anvil --host 127.0.0.1 --port "$ANVIL_PORT" \
      --chain-id "$ANVIL_CHAIN_ID" \
      --quiet \
      "${ANVIL_CHAIN_ARGS[@]}" \
      --block-time "$ANVIL_BLOCK_TIME" \
      --block-gas-limit 60000000 \
      --prune-history "$ANVIL_PRUNE_HISTORY" \
      --cache-path "$ANVIL_TMPDIR" \
      --state "$ANVIL_STATE" \
      --state-interval "$ANVIL_STATE_INTERVAL" \
      --disable-default-create2-deployer \
      >> "$ANVIL_LOG" 2>&1
