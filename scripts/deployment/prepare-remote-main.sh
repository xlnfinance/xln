#!/usr/bin/env bash
# Inlined by deploy-platform.sh before installing artifacts or restarting services.
# Never discard local source or replace the operator's configured Git remote.
set -eu

: "${EXPECTED_DEPLOY_SHA:?REMOTE_DEPLOY_HEAD_REQUIRED}"
case "$EXPECTED_DEPLOY_SHA" in
  *[!0-9a-f]*|'') echo 'REMOTE_DEPLOY_HEAD_INVALID' >&2; exit 1 ;;
esac
[ "${#EXPECTED_DEPLOY_SHA}" = 40 ] || { echo 'REMOTE_DEPLOY_HEAD_INVALID' >&2; exit 1; }

assert_remote_main_clean() {
  [ "$(git rev-parse --show-toplevel)" = "$(pwd -P)" ] || {
    echo 'REMOTE_DEPLOY_REPOSITORY_ROOT_INVALID' >&2; exit 1;
  }
  [ "$(git symbolic-ref --quiet --short HEAD)" = main ] || {
    echo 'REMOTE_DEPLOY_REQUIRES_MAIN' >&2; exit 1;
  }
  remote_index_entries="$(git ls-files -v)" || {
    echo 'REMOTE_DEPLOY_INDEX_UNREADABLE' >&2; exit 1;
  }
  if printf '%s\n' "$remote_index_entries" | LC_ALL=C grep -Eq '^[a-zS] '; then
    echo 'REMOTE_DEPLOY_HIDDEN_INDEX_PATHS' >&2; exit 1
  fi
  remote_worktree_status="$(git status --porcelain=v1 --untracked-files=all)" || {
    echo 'REMOTE_DEPLOY_STATUS_UNREADABLE' >&2; exit 1;
  }
  [ -z "$remote_worktree_status" ] || {
    echo 'REMOTE_DEPLOY_DIRTY_SOURCE' >&2; exit 1;
  }
}

assert_remote_main_clean
git fetch --no-tags origin main
git cat-file -e "$EXPECTED_DEPLOY_SHA^{commit}"
git merge-base --is-ancestor "$EXPECTED_DEPLOY_SHA" FETCH_HEAD || {
  echo 'REMOTE_DEPLOY_HEAD_NOT_PUBLISHED' >&2; exit 1;
}
if [ "${ALLOW_ANCESTOR_ROLLBACK:-0}" != 1 ] && [ "$(git rev-parse FETCH_HEAD)" != "$EXPECTED_DEPLOY_SHA" ]; then
  echo 'REMOTE_DEPLOY_NOT_MAIN_TIP' >&2; exit 1
fi
if git merge-base --is-ancestor HEAD "$EXPECTED_DEPLOY_SHA"; then
  # The host refuses to start over chains that carry other contracts. Find out while the old release still runs.
  if [ "${KEEP_CHAINS:-0}" = 1 ] && ! git diff --quiet HEAD "$EXPECTED_DEPLOY_SHA" -- jurisdictions/solidity; then
    echo 'REMOTE_DEPLOY_CONTRACTS_CHANGED: the running chains keep the old ones; only a rollout that replaces the chains can take these' >&2
    exit 1
  fi
  assert_remote_main_clean
  # Ignored credentials can collide with a newly tracked path. Git's default merge
  # overwrites ignored files; explicitly refuse that collision without moving HEAD.
  git -c merge.autostash=false merge --ff-only --no-overwrite-ignore "$EXPECTED_DEPLOY_SHA"
elif [ "${ALLOW_ANCESTOR_ROLLBACK:-0}" = 1 ] && git merge-base --is-ancestor "$EXPECTED_DEPLOY_SHA" HEAD; then
  if [ "${KEEP_CHAINS:-0}" = 1 ] && ! git diff --quiet HEAD "$EXPECTED_DEPLOY_SHA" -- jurisdictions/solidity; then
    echo 'REMOTE_DEPLOY_CONTRACTS_CHANGED: the running chains keep the old ones; only a rollout that replaces the chains can take these' >&2
    exit 1
  fi
  assert_remote_main_clean
  ignored_tmp=""
  diff_tmp=""
  trap 'rm -f "$ignored_tmp" "$diff_tmp"' EXIT
  ignored_tmp="$(mktemp "${TMPDIR:-/tmp}/xln-ignored.XXXXXX")"
  diff_tmp="$(mktemp "${TMPDIR:-/tmp}/xln-diff.XXXXXX")"
  git ls-files -z --others --ignored --exclude-standard --directory > "$ignored_tmp" || {
    echo 'REMOTE_DEPLOY_IGNORED_CHECK_FAILED' >&2; exit 1;
  }
  if [ -s "$ignored_tmp" ]; then
    git diff -z --name-only HEAD "$EXPECTED_DEPLOY_SHA" > "$diff_tmp" || {
      echo 'REMOTE_DEPLOY_IGNORED_CHECK_FAILED' >&2; exit 1;
    }
    while IFS= read -r -d '' changed_path; do
      [ -n "$changed_path" ] || continue
      while IFS= read -r -d '' ignored_path; do
        ignored_clean="${ignored_path%/}"
        [ -n "$ignored_clean" ] || continue
        case "$ignored_clean" in
          "$changed_path"|"$changed_path"/*) echo 'REMOTE_DEPLOY_IGNORED_COLLISION' >&2; exit 1 ;;
        esac
        case "$changed_path" in
          "$ignored_clean"/*) echo 'REMOTE_DEPLOY_IGNORED_COLLISION' >&2; exit 1 ;;
        esac
      done < "$ignored_tmp"
    done < "$diff_tmp"
  fi
  rm -f "$ignored_tmp" "$diff_tmp"
  trap - EXIT
  # The release that is left is no way back. This is said here, because the script of the older release may know nothing
  # of the files that deploy-platform.sh (keep_two_testnet_releases) keeps.
  left_release="$(git rev-parse HEAD)"
  git -c merge.autostash=false reset --keep "$EXPECTED_DEPLOY_SHA"
  healthy_release="${HOME:-}/xln-releases/healthy"
  if [ "$(cat "$healthy_release" 2>/dev/null)" = "$left_release" ]; then rm -f "$healthy_release"; fi
else
  echo 'REMOTE_DEPLOY_NON_FAST_FORWARD' >&2; exit 1
fi
assert_remote_main_clean
[ "$(git rev-parse HEAD)" = "$EXPECTED_DEPLOY_SHA" ] || {
  echo 'REMOTE_DEPLOY_HEAD_CHANGED' >&2; exit 1;
}
