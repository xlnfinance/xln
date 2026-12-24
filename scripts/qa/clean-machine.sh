#!/usr/bin/env bash
# The way of a stranger with an empty computer: the console line, an own node, its owner, an Account with a hub,
# test money, a payment, a restart, the same balance. Needs Docker and nothing of this project on the machine.
#
#   bash scripts/qa/clean-machine.sh                      the published node against https://xln.finance
#   bash scripts/qa/clean-machine.sh <file or address>    another xlnfinance.tgz
#
# XLN_PROOF_STAND=<host:port>  a stand that answers as xln.finance inside the machine, for a rehearsal. The machine then
#                             reaches nothing but that stand and the npm registry, so it cannot touch the live service.
# XLN_PROOF_HUB_PORTS='…'    the ports of its hubs, which a node calls directly
# XLN_PROOF_SHARDS=1          the smallest level of the keys, to save half a minute; 1000 by default, as in the wallet
set -euo pipefail
here=$(cd "$(dirname "$0")/clean-machine" && pwd)
out=${XLN_PROOF_OUT:-$PWD/clean-machine-$(date -u +%Y%m%dT%H%M%SZ)}
package=${1:-}
run=(--rm --init --cpus 4 --memory 6g -v "$out:/out" -e "XLN_PROOF_SHARDS=${XLN_PROOF_SHARDS:-1000}")
if [[ -z $package ]]; then
  sha=$(curl -fsS https://xln.finance/testnet-release.json | sed -nE 's/.*"sha" *: *"([0-9a-f]{40})".*/\1/p' | head -1)
  [[ -n $sha ]] || { echo 'https://xln.finance/testnet-release.json names no published node.'; exit 1; }
  package=https://github.com/xlnfinance/xln/releases/download/testnet-${sha:0:9}/xlnfinance.tgz
elif [[ -f $package ]]; then
  run+=(-v "$(cd "$(dirname "$package")" && pwd)/$(basename "$package"):/package/xlnfinance.tgz:ro")
  package=http://127.0.0.1:9000/xlnfinance.tgz
fi
mkdir -p "$out" && chmod 777 "$out"
docker build -q -t xln-clean-machine "$here" > /dev/null
echo "Package: $package"
echo "Pictures and logs: $out"
if [[ -n ${XLN_PROOF_STAND:-} ]]; then
  # The machine has no network. Two socket files of the gate are its only way out.
  gate=$(mktemp -d) && chmod 777 "$gate"
  name=xln-clean-gate-$$
  trap 'docker logs "$name" 2>&1 | sort | uniq -c; docker rm -f "$name" > /dev/null; rm -rf "$gate"' EXIT
  docker run -d --name "$name" --network host -v "$gate:/gate" xln-clean-machine node /tools/gate.mjs "$XLN_PROOF_STAND" ${XLN_PROOF_HUB_PORTS:-} > /dev/null
  run+=(--network none --add-host xln.finance:127.0.0.1 -v "$gate:/gate" -e XLN_PROOF_STAND)
fi
docker run "${run[@]}" -e "XLN_PROOF_PACKAGE=$package" xln-clean-machine
