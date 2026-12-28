#!/usr/bin/env bash
# Preserve the stack verifier's relative path to the exact compiled artifacts.
set -euo pipefail
[[ $# == 1 ]] || { echo "Usage: bash tools/xlnc/package.sh <fresh-directory>" >&2; exit 2; }
mkdir -m700 -- "$1"
out=$(cd "$1" && pwd -P)
cd "$(dirname "$0")/../.."
run="$out/core/jurisdiction/adapter/stack-manager"
art="$out/jurisdictions/artifacts"
mkdir -p "$run" "$out/jurisdictions"
bun --no-env-file tools/xlnc/package-artifacts.ts "$art"
for task in tools/xlnc/{devnet,jurisdiction,deploy,reserve-payments/tokens,reserve-payments/reserve-payments,reserve-payments/credit,governance/operator-set,sync/load,sync/catch-up}; do
  bun build --no-env-file --target=bun --external=classic-level --external=secp256k1 --outfile="$run/${task##*/}.js" "$task.ts"
done
cp tools/xlnc/sync/day.sh "$run/"
echo "$run"
