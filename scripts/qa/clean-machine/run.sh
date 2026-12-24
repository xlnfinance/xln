#!/usr/bin/env bash
# Runs inside the empty machine. The only thing of xln here is the package that the console line fetches.
set -euo pipefail
[[ ! -e ~/.local/state/xlnfinance ]] || { echo 'This machine is not clean.'; exit 1; }
started=$SECONDS
say() { echo; echo "[$((SECONDS - started)) s] $*"; }
[[ ! -f /package/xlnfinance.tgz ]] || { python3 -m http.server 9000 --bind 127.0.0.1 --directory /package > /dev/null 2>&1 & }
if [[ -n ${XLN_PROOF_STAND:-} ]]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=xln.finance -addext subjectAltName=DNS:xln.finance \
    -keyout ~/stand.key -out ~/stand.crt 2> /dev/null
  export NODE_EXTRA_CA_CERTS=$HOME/stand.crt
  node /tools/stand.mjs ~/stand.key ~/stand.crt &
  export XLN_PROOF_LINE=$!
fi
sleep 1
xln() {
  if [[ -n ${XLN_PROOF_STAND:-} ]]; then
    HTTPS_PROXY=http://127.0.0.1:3128 NO_PROXY=localhost,127.0.0.1,xln.finance bunx --bun "xlnfinance@$XLN_PROOF_PACKAGE" "$@"
  else
    bunx --bun "xlnfinance@$XLN_PROOF_PACKAGE" "$@"
  fi
}
# The walk starts the node again after it killed it.
export -f xln
finish() {
  local code=$?
  cp ~/.local/state/xlnfinance/testnet/xln.log /out/ 2> /dev/null || true
  (( code == 0 )) && say 'PASS' || say "FAIL ($code)"
}
trap finish EXIT
# The launcher prints the link that works once, because this machine has no browser of its own to open.
open_wallet() { xln > ~/launcher.log 2>&1 || { cat ~/launcher.log; return 1; }; link=$(grep -oE 'http://localhost:[0-9]+/[^ ]*#[^ ]+' ~/launcher.log); }

say "bunx --bun xlnfinance@$XLN_PROOF_PACKAGE"
open_wallet
say 'The node runs. Its owner is created.'
node /tools/walk.mjs owner "$link"
open_wallet
say 'Account, test money and a payment.'
node /tools/walk.mjs pay "$link"
say 'Stop and start again.'
xln stop
xln status | grep -x 'xln is stopped'
open_wallet
node /tools/walk.mjs again "$link"
xln hub status
