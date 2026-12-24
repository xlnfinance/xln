#!/usr/bin/env bash
# Inlined by deploy-platform.sh, after the shared functions it calls, and run on the real-funds host. It starts
# EXPECTED_DEPLOY_SHA, or, when that is empty, the last healthy release before the running one.
#
# Every release is a folder of its own beside the checkout, with its packages, web files and TRON build. The folder
# that serves is not written to, so everything that can refuse a release does so while the old one still runs, and the
# way back needs neither a build nor the network. The files `healthy` and `previous` there hold one line each:
# <commit> <record sha256> <origin>.
set -eu
PATH="$PATH:$HOME/.bun/bin"
releases="$HOME/xln-releases"

if [ -n "$EXPECTED_DEPLOY_SHA" ]; then
  trap 'rm -f "$TVM_ARCHIVE" "$WEB_ARCHIVE"' EXIT
  # A new release must not take the last space of the one that serves.
  xln_require_free_disk mainnet-release "$HOME" "$STATE_ROOT"
  cd "$HOME/xln"
  git fetch --no-tags origin main
  [ "$(git rev-parse FETCH_HEAD)" = "$EXPECTED_DEPLOY_SHA" ] || { echo REMOTE_DEPLOY_NOT_MAIN_TIP >&2; exit 1; }
  # --force: a folder that somebody deleted by hand is still registered in Git.
  [ -d "$releases/$EXPECTED_DEPLOY_SHA" ] ||
    git worktree add --force --detach "$releases/$EXPECTED_DEPLOY_SHA" "$EXPECTED_DEPLOY_SHA"
  release="$EXPECTED_DEPLOY_SHA $RECORD_SHA256 $ORIGIN"
else
  [ -f "$releases/previous" ] || { echo "DEPLOY_MAINNET_NO_PREVIOUS_RELEASE:$releases/previous" >&2; exit 1; }
  release="$(cat "$releases/previous")"
fi

set -- $release
record="$STATE_ROOT/records/$2.json"
cd "$releases/$1"
# Two releases can pin two Bun versions, so each one reads its own.
PATH="$HOME/.local/share/xln/toolchains/bun-$(sed -n 's/^ *"packageManager": *"bun@\([^"]*\)".*/\1/p' package.json):$PATH"

if [ -n "$EXPECTED_DEPLOY_SHA" ]; then
  [ -z "$(git status --porcelain)" ] || { echo "REMOTE_DEPLOY_DIRTY_SOURCE:$PWD" >&2; exit 1; }
  tar -xzf "$TVM_ARCHIVE"
  bun install --frozen-lockfile
fi
# The plan reads every secret and the record. The preflight compares the contract code on both chains with this build.
bash scripts/operations/start-mainnet.sh --plan "$record" "$2" "$3"
bun core/node/orchestrator/orchestrator.ts --preflight-jurisdictions "$record"
if [ -n "$EXPECTED_DEPLOY_SHA" ]; then
  bash scripts/deployment/web-artifacts.sh install "$WEB_ARCHIVE"
  bash scripts/lib/limit-host-logs.sh
fi
# The new process would refuse a full disk only after the old one is gone, so the release refuses it first.
xln_require_free_disk mainnet-release "$HOME" "$STATE_ROOT"
if [ -n "$EXPECTED_DEPLOY_SHA" ]; then
  # A release that never became healthy is not a way back.
  if [ -f ../healthy ] && [ "$(cat ../healthy)" != "$release" ]; then mv ../healthy ../previous; fi
fi

export XLN_PROD_DEPLOY_STARTED_AT_MS="$(bun -e 'console.log(Date.now())')"
# A failed delete must stop here: the old process would answer the health check below for the new one.
if pm2 pid xln-mainnet | grep -Eqx '[0-9]+'; then pm2 delete xln-mainnet; fi
pm2 start scripts/operations/start-mainnet.sh --name xln-mainnet --interpreter bash --max-memory-restart 900M --no-treekill --kill-timeout 60000 --restart-delay 5000 -- "$record" "$2" "$3"
pm2 save
XLN_CHILD_FAILURE_RECEIPT_PATH="$STATE_ROOT/.control-plane/diagnostics/last-fatal.json" bun scripts/deployment/watch-prod-bootstrap.ts http://127.0.0.1:28080/api/health 900000

printf '%s\n' "$release" > ../healthy
if [ "$(cat ../previous 2>/dev/null)" = "$release" ]; then rm ../previous; fi
if [ -n "$EXPECTED_DEPLOY_SHA" ]; then
  for folder in "$releases"/*/; do
    # The release is healthy by now: a folder that Git does not know must not turn it into a failed one.
    grep -qs "^$(basename "$folder") " ../healthy ../previous || git worktree remove --force "${folder%/}" ||
      echo "DEPLOY_MAINNET_FOLDER_LEFT:$folder" >&2
  done
fi
echo "DEPLOY_MAINNET_RELEASE $release"
