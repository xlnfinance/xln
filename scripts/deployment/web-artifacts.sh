#!/usr/bin/env bash
# One web artifact for the observer and the hosted React wallets.
set -euo pipefail

mode="${1:?WEB_ARTIFACT_MODE_REQUIRED}"
archive="${2:?WEB_ARTIFACT_ARCHIVE_REQUIRED}"

validate_web_builds() {
  local root="$1" file bundle links wallet
  local wallets=(ui/dist)
  # All new builds ship Ledger. An archive from before Ledger can still be restored.
  if [ "$mode" = pack ] || [ -e "$root/ui/dist/ui2" ]; then
    wallets+=(ui/dist/ui2)
  fi
  for file in frontend/build/index.html frontend/build/runtime.js frontend/build/account-worker.js; do
    [ -s "$root/$file" ] || { echo "WEB_ARTIFACT_MISSING:$file" >&2; return 1; }
  done
  for wallet in "${wallets[@]}"; do
    for file in index.html runtime.js account-worker.js; do
      [ -s "$root/$wallet/$file" ] || { echo "WEB_ARTIFACT_MISSING:$wallet/$file" >&2; return 1; }
    done
    for bundle in runtime.js account-worker.js; do
      cmp -s "$root/frontend/build/$bundle" "$root/$wallet/$bundle" || {
        echo "WEB_ARTIFACT_RUNTIME_MISMATCH:$bundle:$wallet" >&2; return 1;
      }
    done
  done
  links="$(find "$root/frontend/build" "$root/ui/dist" -type l -print -quit)" || return 1
  [ -z "$links" ] || {
    echo 'WEB_ARTIFACT_SYMLINK_FORBIDDEN' >&2; return 1;
  }
}

validate_archive_paths() {
  tar -tzf "$archive" | while IFS= read -r file; do
    case "/$file/" in
      *'/../'*|*'/./'*|*'\'*) echo "WEB_ARTIFACT_PATH_INVALID:$file" >&2; exit 1 ;;
    esac
    case "$file" in
      frontend/build|frontend/build/*|ui/dist|ui/dist/*) ;;
      *) echo "WEB_ARTIFACT_PATH_INVALID:$file" >&2; exit 1 ;;
    esac
  done
  tar -tvzf "$archive" | while IFS= read -r entry; do
    case "$entry" in
      [-d]*) ;;
      *) echo 'WEB_ARTIFACT_LINK_OR_SPECIAL_FILE_FORBIDDEN' >&2; exit 1 ;;
    esac
  done
}

case "$mode" in
  pack)
    validate_web_builds "$PWD"
    COPYFILE_DISABLE=1 tar -czf "$archive" frontend/build ui/dist
    ;;
  install)
    validate_archive_paths
    stage="$(mktemp -d "$PWD/.xln-web-install.XXXXXX")"
    trap 'rm -rf "$stage"' EXIT
    tar -xzf "$archive" -C "$stage"
    validate_web_builds "$stage"
    # These validated trees contain public assets only. A private build umask
    # must not make the installed site unreadable to the web server.
    find "$stage/frontend/build" "$stage/ui/dist" -type d -exec chmod 755 {} +
    find "$stage/frontend/build" "$stage/ui/dist" -type f -exec chmod 644 {} +
    # Reject incomplete/old artifacts before replacing either generated build.
    mkdir -p frontend ui
    prev="$(mktemp -d "$PWD/.xln-web-prev.XXXXXX")"
    trap 'rm -rf "$stage" "$prev"' EXIT
    frontend_moved=0
    ui_moved=0
    restore_prev() {
      if [ "$ui_moved" -eq 1 ]; then
        rm -rf ui/dist
        [ -d "$prev/ui-dist" ] && mv "$prev/ui-dist" ui/dist
      fi
      if [ "$frontend_moved" -eq 1 ]; then
        rm -rf frontend/build
        [ -d "$prev/frontend-build" ] && mv "$prev/frontend-build" frontend/build
      fi
    }
    trap 'rc=$?; if [ "$rc" -ne 0 ]; then restore_prev; fi; rm -rf "$stage" "$prev"' EXIT
    # Preserve published installer artifacts inside stage BEFORE the live swap so downloads and manifests stay atomic.
    if [ -L "frontend/build/downloads" ]; then
      echo 'WEB_ARTIFACT_SYMLINK_FORBIDDEN' >&2; exit 1
    fi
    if [ -d "frontend/build/downloads" ] && [ ! -e "$stage/frontend/build/downloads" ]; then
      bad_dl="$(find frontend/build/downloads \( ! -type f ! -type d \) -print -quit)" || exit 1
      [ -z "$bad_dl" ] || { echo 'WEB_ARTIFACT_SYMLINK_FORBIDDEN' >&2; exit 1; }
      cp -Rp frontend/build/downloads "$stage/frontend/build/downloads"
      find "$stage/frontend/build/downloads" -type d -exec chmod 755 {} +
      find "$stage/frontend/build/downloads" -type f -exec chmod 644 {} +
    fi
    for manifest in macos-release.json testnet-release.json; do
      if [ -L "frontend/build/$manifest" ]; then
        echo 'WEB_ARTIFACT_SYMLINK_FORBIDDEN' >&2; exit 1
      fi
      if [ -f "frontend/build/$manifest" ] && grep -q '"sha"' "frontend/build/$manifest"; then
        if [ ! -f "$stage/frontend/build/$manifest" ] || ! grep -q '"sha"' "$stage/frontend/build/$manifest"; then
          cp -p "frontend/build/$manifest" "$stage/frontend/build/$manifest"
          chmod 644 "$stage/frontend/build/$manifest"
        fi
      fi
    done
    [ -d frontend/build ] && mv frontend/build "$prev/frontend-build"
    mv "$stage/frontend/build" frontend/build
    frontend_moved=1
    [ -d ui/dist ] && mv ui/dist "$prev/ui-dist"
    mv "$stage/ui/dist" ui/dist
    ui_moved=1
    ;;
  *) echo "WEB_ARTIFACT_MODE_INVALID:$mode" >&2; exit 1 ;;
esac
