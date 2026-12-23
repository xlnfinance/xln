#!/bin/bash
# Checks CrossJ.lean with the pinned Lean and nothing else: the proof imports no library.
# usage: [LEAN=/path/to/lean] proofs/lean/check.sh
set -euo pipefail
cd "$(dirname "$0")"
LEAN=${LEAN:-lean}
version=$(cut -d: -f2 lean-toolchain)
"$LEAN" --version | grep -qF "version ${version#v}," || { echo "LEAN_VERSION_MISMATCH: expected $version"; exit 1; }
out=$("$LEAN" CrossJ.lean) || { echo "$out"; exit 1; }
# Every line must be the axiom report of one theorem. A warning, a `sorry` or an axiom of ours is a failure.
allowed='(propext|Classical\.choice|Quot\.sound)'
bad=$(grep -vE "^'XLN\.CrossJ\.[a-z_]+' (does not depend on any axioms|depends on axioms: \[$allowed(, $allowed)*\])$" <<<"$out" || true)
[ -z "$bad" ] || { echo "LEAN_PROOF_NOT_CLEAN"; echo "$bad"; exit 1; }
echo "LEAN_PROOF_OK theorems=$(grep -c . <<<"$out") lean=$version"
