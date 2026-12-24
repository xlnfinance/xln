#!/bin/bash

XLN_START_ASSERT_ONLY_ACTIVE=0

xln_require_pinned_bun() {
  # Validate before opening stores or creating keys; preserve an app-scoped PATH.
  local requested_repo_root="$1" expected actual
  XLN_START_BUN="$(command -v bun)" || {
    echo "XLN_BUN_NOT_FOUND" >&2
    return 1
  }
  expected="$("$XLN_START_BUN" -p 'require(process.argv[1]).packageManager' "$requested_repo_root/package.json")" || return 1
  actual="$("$XLN_START_BUN" --version)" || return 1
  if [[ "$expected" != "bun@$actual" ]]; then
    echo "XLN_BUN_VERSION_MISMATCH:expected=$expected:actual=bun@$actual:binary=$XLN_START_BUN" >&2
    return 1
  fi
}

xln_validate_local_test_stack_base() {
  case "$1" in
    20000|20020|20040|20060|20080|20100|20120|20140|20160|20180|20200|20220|20240|20260|20280|20300) ;;
    *) echo "LOCAL_TEST_LEASE_BASE_INVALID:$1" >&2; return 1 ;;
  esac
}

xln_configure_start_policy() {
  local requested_repo_root="$1"
  local names=(
    XLN_LOCAL_TEST_LEASE_MODE XLN_LOCAL_TEST_LEASE_POOL XLN_LOCAL_TEST_LEASE_BASE
    XLN_LOCAL_TEST_LEASE_GUARD XLN_LOCAL_TEST_LEASE_OWNER_PID XLN_LOCAL_TEST_LEASE_REPO_ROOT
  )
  local present=0 name
  for name in "${names[@]}"; do [[ -n "${!name:-}" ]] && present=$((present + 1)); done
  [[ "$present" -gt 0 ]] || return 0
  if [[ "$present" -ne "${#names[@]}" ]]; then
    echo "LOCAL_TEST_LEASE_ENV_INCOMPLETE:${present}/${#names[@]}" >&2
    return 1
  fi
  if [[ "$XLN_LOCAL_TEST_LEASE_MODE" != "assert-only-v1" || "$XLN_LOCAL_TEST_LEASE_POOL" != "local-test-stack-v1" ]]; then
    echo "LOCAL_TEST_LEASE_POLICY_INVALID" >&2
    return 1
  fi
  local canonical_repo
  canonical_repo="$(cd "$requested_repo_root" 2>/dev/null && pwd -P)" || {
    echo "LOCAL_TEST_LEASE_REPO_INVALID:${requested_repo_root}" >&2
    return 1
  }
  if [[ "$XLN_LOCAL_TEST_LEASE_REPO_ROOT" != "$canonical_repo" ]]; then
    echo "LOCAL_TEST_LEASE_REPO_MISMATCH" >&2
    return 1
  fi
  if [[ ! "$XLN_LOCAL_TEST_LEASE_BASE" =~ ^[0-9]+$ || ! "$XLN_LOCAL_TEST_LEASE_GUARD" =~ ^[0-9]+$ \
    || ! "$XLN_LOCAL_TEST_LEASE_OWNER_PID" =~ ^[1-9][0-9]*$ ]]; then
    echo "LOCAL_TEST_LEASE_NUMBER_INVALID" >&2
    return 1
  fi
  xln_validate_local_test_stack_base "$XLN_LOCAL_TEST_LEASE_BASE" || return 1
  if [[ "$XLN_LOCAL_TEST_LEASE_GUARD" -ne $((XLN_LOCAL_TEST_LEASE_BASE + 19)) \
    || "$XLN_LOCAL_TEST_LEASE_OWNER_PID" -ne "$PPID" ]] || ! kill -0 "$XLN_LOCAL_TEST_LEASE_OWNER_PID" 2>/dev/null; then
    echo "LOCAL_TEST_LEASE_OWNER_INVALID" >&2
    return 1
  fi
  local guard_pids guard_status
  if guard_pids="$(/bin/sh "${BASH_SOURCE[0]%/*}/lsof.sh" -nP -a -sTCP:LISTEN -t -iTCP:"$XLN_LOCAL_TEST_LEASE_GUARD" 2>/dev/null)"; then
    guard_status=0
  else
    guard_status=$?
  fi
  if [[ "$guard_status" -ne 0 || "$(printf '%s\n' "$guard_pids" | sort -u)" != "$XLN_LOCAL_TEST_LEASE_OWNER_PID" ]]; then
    echo "LOCAL_TEST_LEASE_GUARD_INVALID:status=${guard_status}" >&2
    return 1
  fi
  XLN_PORT_BASE="$XLN_LOCAL_TEST_LEASE_BASE"
  export XLN_PORT_BASE
  XLN_START_ASSERT_ONLY_ACTIVE=1
}

xln_assert_port_available() {
  local port="$1" prefix="${2:-xln-start}" pids status
  if pids="$(/bin/sh "${BASH_SOURCE[0]%/*}/lsof.sh" -nP -a -sTCP:LISTEN -t -iTCP:"$port" 2>/dev/null)"; then
    status=0
  else
    status=$?
  fi
  if [[ "$status" -eq 1 && -z "$pids" ]]; then return 0; fi
  if [[ "$status" -ne 0 ]]; then
    echo "XLN_START_PORT_SCAN_FAILED:port=${port}:status=${status}" >&2
    return 1
  fi
  # Only the program is named: a command line can carry a secret.
  local holders="" pid
  for pid in $pids; do holders="$holders$pid($(ps -o comm= -p "$pid" 2>/dev/null | tr -d '\n')),"; done
  echo "XLN_START_PORT_BUSY:port=${port}:holders=${holders} prefix=${prefix}" >&2
  return 1
}

xln_assert_ports_available() {
  local prefix="$1" port
  shift
  for port in "$@"; do xln_assert_port_available "$port" "$prefix" || return 1; done
}

# A start refuses a disk with less free space than this (`assertMinDiskFree` in core/support/storage-monitor.ts), so
# a rollout asks the same question before it ends the stack that serves. The volume with the least space decides.
# Also sent to the hosts by deploy-platform.sh, so it uses nothing else of this file.
xln_require_free_disk() {
  local prefix="$1" required_kb="$((${XLN_MIN_DISK_FREE_BYTES:-5368709120} / 1024))" available_kb
  shift
  available_kb="$(df -Pk "$@" | awk 'NR > 1 && (least == "" || $4 < least) { least = $4 } END { print least + 0 }')" || true
  if [ "$available_kb" -ge "$required_kb" ]; then return 0; fi
  echo "[$prefix] INSUFFICIENT_DISK_FREE available_kb=$available_kb required_kb=$required_kb" >&2
  return 1
}

# Invariant I3: a start or a rollout never ends a process it finds by name, command line or port. Every child of
# a stack ends itself after losing its parent: it notices within 5 s and is gone at most 20 s later even when its
# own shutdown hangs (SHUTDOWN_HARD_DEADLINE_MS in core/support/process/parent-watch.ts), 25 s in all. Callers
# wait longer than that: 60 s in a rollout, 30 s in a managed start. A port that is still held then belongs to
# another stack, and the caller fails with the holder's pid and program for a person to decide.
xln_wait_ports_released() {
  local prefix="$1" deadline="$((SECONDS + $2))"
  shift 2
  while ! xln_assert_ports_available "$prefix" "$@" 2>/dev/null; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      xln_assert_ports_available "$prefix" "$@"
      return
    fi
    sleep 1
  done
}

xln_ensure_jurisdictions_path() {
  local jurisdictions_path="$1"
  local script_dir
  local repo_root
  local source_jurisdictions
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  repo_root="$(cd "$script_dir/../.." && pwd)"
  source_jurisdictions="$repo_root/jurisdictions/jurisdictions.json"
  mkdir -p "$(dirname "$jurisdictions_path")"
  if [ ! -f "$jurisdictions_path" ]; then
    cp "$source_jurisdictions" "$jurisdictions_path"
  fi
}

# Anvil's own mnemonic is public. On a host that others can reach it would hand them the Hubs, their gas and the contracts.
# A rollout that resets the chains writes the file. Without it only state inside this checkout or a temp folder may start.
xln_export_chain_mnemonic() {
  local repo_root="$1" state_path="$2"
  local mnemonic_path="${XLN_CHAIN_MNEMONIC_FILE:-}" temp_root="${TMPDIR:-/tmp}"
  if [ -z "$mnemonic_path" ]; then
    case "$state_path" in "$repo_root"/*|"${temp_root%/}"/*|/tmp/*) return 0 ;; esac
    echo "CHAIN_MNEMONIC_FILE_REQUIRED:state=$state_path" >&2
    return 1
  fi
  ANVIL_MNEMONIC="$(tr -d '\r\n' < "$mnemonic_path")"
  if [ "$(wc -w <<< "$ANVIL_MNEMONIC")" -lt 12 ] || [[ "$ANVIL_MNEMONIC" == "test test "* ]]; then
    echo "CHAIN_MNEMONIC_FILE_INVALID:$mnemonic_path" >&2
    return 1
  fi
  export ANVIL_MNEMONIC
}

xln_read_or_create_operator_seed() {
  local seed_path="$1"
  mkdir -p "$(dirname "$seed_path")"
  if [ ! -f "$seed_path" ]; then
    umask 077
    openssl rand -hex 32 > "$seed_path"
  fi
  chmod 600 "$seed_path"
  local seed
  seed="$(tr -d '\r\n' < "$seed_path")"
  if [ "${#seed}" -ne 64 ] || [[ ! "$seed" =~ ^[0-9a-fA-F]{64}$ ]]; then
    echo "operator seed file is invalid: $seed_path" >&2
    return 1
  fi
  printf '%s' "$seed"
}
