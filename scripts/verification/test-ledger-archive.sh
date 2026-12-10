#!/usr/bin/env bash
# Exercise the installed web archive against the production smoke stand.
set -euo pipefail
repo="$(cd "$(dirname "$0")/../.." && pwd)"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

if [[ $# == 0 ]]; then
  (cd "$repo" && bash scripts/build-runtime.sh && bun run --cwd frontend build &&
    NODE_ENV=production XLN_UI_STACK_ORIGIN= bun run --cwd ui build:hosted &&
    bash scripts/deployment/web-artifacts.sh pack "$stage/web.tar.gz")
  archive="$stage/web.tar.gz"
else
  archive="$(realpath "$1")"
fi

(cd "$stage" && bash "$repo/scripts/deployment/web-artifacts.sh" install "$archive")
cd "$repo"
XLN_LOCAL_PROD_SMOKE_DIR=.logs/gates/react-ledger-archive \
  XLN_LOCAL_PROD_SMOKE_WALLET_ARTIFACT_DIR="$stage/ui/dist" \
  XLN_LOCAL_PROD_SMOKE_WALLET_TESTS=e2e-ledger-entry.spec.ts bun run prod:smoke:local
