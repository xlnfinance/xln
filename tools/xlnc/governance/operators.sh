#!/usr/bin/env bash
# One simulated local EVM, one disposable set of role keys, no broadcast.
set -euo pipefail
umask 077
: "${XLNC_REHEARSAL_DIR:?Set XLNC_REHEARSAL_DIR to a new absolute directory}"
[[ $XLNC_REHEARSAL_DIR = /* && ! -e $XLNC_REHEARSAL_DIR && ! -L $XLNC_REHEARSAL_DIR ]] ||
  { echo "XLNC_REHEARSAL_DIR must be a fresh absolute path" >&2; exit 1; }
unset DEPLOYER_PRIVATE_KEY
cd jurisdictions
../node_modules/.bin/hardhat test mocha --no-compile test/governance/company/XLNCGovernance.test.ts
test -s "$XLNC_REHEARSAL_DIR/manifest.json"
