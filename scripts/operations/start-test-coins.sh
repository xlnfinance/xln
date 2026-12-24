#!/bin/bash
# Testnet only: the simulated coin networks, real prices and the test market makers of our exchange.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

cd "$REPO_ROOT"
source "$REPO_ROOT/scripts/lib/start-common.sh"
xln_require_pinned_bun "$REPO_ROOT"

# The deployment gives the same BRIDGE_NATIVE_SOCKET and BRIDGE_NATIVE_ASSETS to the exchange.
export TEST_COINS_ROOT="$(dirname "$BRIDGE_NATIVE_SOCKET")"
export CUSTODY_DB_PATH="$XLN_RDB_ROOT/core/prod-mesh/custody/custody.sqlite"
# The keys of the test makers. Made on the first start; a reset of the testnet keeps this folder.
export TEST_MAKER_SEED_FILE="$XLN_RDB_ROOT/secrets/test-makers.seed"

exec "$XLN_START_BUN" custody/testnet/serve.ts
