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
    # The dashboard has a single optional public receipt, independent of HTML.
    # Carry only the version understood by this build and discard the obsolete static feed.
    receipt=frontend/build/agentic/evidence-v1.json
    if [ -f "$stage/$receipt" ] && [ -f "$receipt" ] && [ ! -L frontend/build ] &&
       [ ! -L frontend/build/agentic ] && [ ! -L "$receipt" ]; then
      cp "$receipt" "$stage/$receipt"
    fi
    # These validated trees contain public assets only. A private build umask
    # must not make the installed site unreadable to the web server.
    find "$stage/frontend/build" "$stage/ui/dist" -type d -exec chmod 755 {} +
    find "$stage/frontend/build" "$stage/ui/dist" -type f -exec chmod 644 {} +
    # Reject incomplete/old artifacts before replacing either generated build.
    mkdir -p frontend ui
    rm -rf frontend/build ui/dist
    mv "$stage/frontend/build" frontend/build
    mv "$stage/ui/dist" ui/dist
    ;;
  *) echo "WEB_ARTIFACT_MODE_INVALID:$mode" >&2; exit 1 ;;
esac
