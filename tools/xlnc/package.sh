#!/usr/bin/env bash
# Preserve the stack verifier's relative path to the exact compiled artifacts.
set -euo pipefail
[[ $# == 1 ]] || { echo "Usage: bash tools/xlnc/package.sh <fresh-directory>" >&2; exit 2; }
mkdir -m700 -- "$1"
out=$(cd "$1" && pwd -P)
cd "$(dirname "$0")/../.."
run="$out/core/jurisdiction/adapter/stack-manager"
art="$out/jurisdictions/artifacts"
mkdir -p "$run" "$art"
for task in tools/xlnc/{devnet,deploy,sync/load,sync/catch-up}; do
  bun build --no-env-file --target=bun --outfile="$run/${task##*/}.js" "$task.ts"
done
cp tools/xlnc/sync/day.sh "$run/"
cp -R jurisdictions/artifacts/build-info "$art/"
for name in Court DepositoryOps HashLadderRegistry HankoVerifier EntityRegistry Depository ClauseEvaluator; do
  mkdir -p "$art/solidity/$name.sol"
  cp "jurisdictions/artifacts/solidity/$name.sol/$name.json" "$art/solidity/$name.sol/"
done
echo "$run"
