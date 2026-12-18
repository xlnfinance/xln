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
  echo "XLN_START_PORT_BUSY:port=${port}:pids=$(printf '%s' "$pids" | tr '\n' ',') prefix=${prefix}" >&2
  return 1
}

xln_assert_ports_available() {
  local prefix="$1" port
  shift
  for port in "$@"; do xln_assert_port_available "$port" "$prefix" || return 1; done
}

xln_kill_by_port() {
  if [[ "$XLN_START_ASSERT_ONLY_ACTIVE" -eq 1 ]]; then
    echo "LOCAL_TEST_PROCESS_KILL_FORBIDDEN:port" >&2
    return 1
  fi
  local port="$1"
  local prefix="${2:-xln-start}"
  local pids
  pids="$(/bin/sh "${BASH_SOURCE[0]%/*}/lsof.sh" -ti TCP:${port} -sTCP:LISTEN 2>/dev/null || true)"
  if [ -n "$pids" ]; then
    echo "[${prefix}] killing stale listeners on :${port} -> ${pids}"
    echo "$pids" | xargs kill -9 2>/dev/null || true
  fi
}

xln_kill_by_pattern() {
  if [[ "$XLN_START_ASSERT_ONLY_ACTIVE" -eq 1 ]]; then
    echo "LOCAL_TEST_PROCESS_KILL_FORBIDDEN:pattern" >&2
    return 1
  fi
  local pattern="$1"
  local prefix="${2:-xln-start}"
  local pids
  pids="$(pgrep -f -- "$pattern" 2>/dev/null || true)"
  if [ -n "$pids" ]; then
    echo "[${prefix}] killing stale process pattern '$pattern' -> ${pids}"
    echo "$pids" | xargs kill -TERM 2>/dev/null || true
    sleep 1
    pids="$(pgrep -f -- "$pattern" 2>/dev/null || true)"
    if [ -n "$pids" ]; then
      echo "$pids" | xargs kill -KILL 2>/dev/null || true
    fi
  fi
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
  xln_read_operator_seed "$seed_path"
}

xln_read_operator_seed() {
  local seed_path="$1"
  chmod 600 "$seed_path"
  local seed
  seed="$(tr -d '\r\n' < "$seed_path")"
  if [ "${#seed}" -ne 64 ] || [[ ! "$seed" =~ ^[0-9a-fA-F]{64}$ ]]; then
    echo "operator seed file is invalid: $seed_path" >&2
    return 1
  fi
  printf '%s' "$seed"
}

# Invariant: Custody keeps one identity for as long as its seed file exists. The managed start reads a dedicated
# Custody seed only from that file, so a PM2 process made anew cannot lose it. The file is never created here:
# without it Custody derives from the mesh root seed, and a new file would move a derived Custody to a new identity.
# An environment override that differs from the file stops the start; nothing chooses between two keys.
xln_export_custody_seed_override() {
  local seed_path="$1" seed override
  [ -f "$seed_path" ] || return 0
  seed="$(xln_read_operator_seed "$seed_path")" || return 1
  override="{\"CUSTODY\":\"$seed\"}"
  if [ -n "${XLN_MESH_RUNTIME_SEEDS_JSON:-}" ] && [ "$XLN_MESH_RUNTIME_SEEDS_JSON" != "$override" ]; then
    echo "CUSTODY_SEED_SOURCES_DISAGREE:$seed_path differs from XLN_MESH_RUNTIME_SEEDS_JSON" >&2
    return 1
  fi
  export XLN_MESH_RUNTIME_SEEDS_JSON="$override"
}

# Invariant: a rollout may replace the supervised process only when the next start gets the same seed override the
# running one holds in its PM2 environment. It runs before anything is stopped and prints no seed.
xln_require_custody_seed_kept() {
  local seed_path="$1" running next
  # A daemon that `jlist` itself has to launch prints its banner into the JSON.
  pm2 ping >/dev/null 2>&1 || return 1
  running="$(pm2 jlist | jq -r '[.[] | select(.name == "xln-server") | .pm2_env.XLN_MESH_RUNTIME_SEEDS_JSON // ""][0] // ""' 2>/dev/null)" || return 1
  next="$(xln_export_custody_seed_override "$seed_path" && printf '%s' "${XLN_MESH_RUNTIME_SEEDS_JSON:-}")" || return 1
  if [ -n "$running" ] && [ "$running" != "$next" ]; then
    echo "CUSTODY_SEED_OVERRIDE_WOULD_BE_LOST: xln-server runs with a seed override that $seed_path does not reproduce" >&2
    return 1
  fi
}

# The programs a stack runs from its store: the orchestrator and the nodes it starts.
XLN_STACK_ENTRYPOINTS="core/node/orchestrator/orchestrator.ts core/node/orchestrator/hub-node.ts core/node/orchestrator/mm-node.ts rscore/target/release/xlnrs"

# Invariant: a stack owns the process tree under its supervisor PID and every process that runs one of its own
# programs on its store, and nothing else. A program name alone is not enough: test stands on the same host run the
# same programs from other stores. The store alone is not enough: a backup, a log reader or a database shell names
# it too. Prints `pid args` lines; the caller and its ancestors are never listed.
xln_stack_processes() {
  # An empty or relative store would match every absolute path on the host.
  if [[ "$2" != /?* || "$2" == */ ]]; then
    echo "STACK_STORE_PATH_INVALID:$2" >&2
    return 1
  fi
  ps -ww -eo pid=,ppid=,args= | awk -v root="$1" -v store="$2" -v self="$$" -v programs="$XLN_STACK_ENTRYPOINTS" '
    function grow(set,   n, grew) {
      do {
        grew = 0
        for (n = 1; n <= NR; n++) if (!(pid[n] in set) && (parent[pid[n]] in set)) { set[pid[n]] = 1; grew = 1 }
      } while (grew)
    }
    function ends_with(text, tail) { return length(text) >= length(tail) && substr(text, length(text) - length(tail) + 1) == tail }
    BEGIN { program_count = split(programs, program, " ") }
    {
      pid[NR] = $1; parent[$1] = $2; row[$1] = $1
      on_store = 0; stack_program = 0
      for (i = 3; i <= NF; i++) {
        row[$1] = row[$1] " " $i
        if ($i == store || index($i, store "/") == 1) on_store = 1
        for (k = 1; k <= program_count; k++) if ($i == program[k] || ends_with($i, "/" program[k])) stack_program = 1
      }
      if (on_store && stack_program) own[$1] = 1
    }
    END {
      if (root > 1 && root in row) own[root] = 1
      grow(own)
      mine[self] = 1
      grow(mine)
      for (p = self; (p in row) && !(p in above); p = parent[p]) { above[p] = 1; mine[p] = 1 }
      for (p in own) if (!(p in mine)) print row[p]
    }' | sort
}

# Ends what `xln_stack_processes` recorded before the supervisor was stopped, plus the stack's programs still on the store.
# A recorded PID counts only while its command line is unchanged, so a reused PID is left alone.
xln_end_stack_processes() {
  local recorded="$1" store="$2" named pids
  named="$(xln_stack_processes "" "$store")" || return 1
  pids="$({
    comm -12 <(printf '%s\n' "$recorded") <(ps -ww -eo pid=,args= | awk '{ $1 = $1; print }' | sort)
    printf '%s\n' "$named"
  } | awk '{ print $1 }' | sort -u | tr '\n' ' ')"
  [ -n "${pids// /}" ] || return 0
  echo "[deploy] ending stack processes: $pids"
  # shellcheck disable=SC2086
  kill -TERM $pids 2>/dev/null || true
  sleep 1
  # shellcheck disable=SC2086
  kill -KILL $pids 2>/dev/null || true
}

# Invariant: a diagnostic prints no PM2 environment. The seeds live there, and `pm2 describe`, `pm2 env` and
# `pm2 prettylist` print it. Only the fields named here leave the process list; jq's own errors can quote a value
# and are dropped.
xln_pm2_process_summary() {
  pm2 jlist 2>/dev/null | jq -r '
    .[] | select(.name as $name | $ARGS.positional | index($name))
    | "\(.name) status=\(.pm2_env.status) pid=\(.pid) restarts=\(.pm2_env.restart_time)"
      + " unstable_restarts=\(.pm2_env.unstable_restarts) exit_code=\(.pm2_env.exit_code)"
      + " up_since_ms=\(.pm2_env.pm_uptime) memory_restart=\(.pm2_env.max_memory_restart)"
      + " script=\(.pm2_env.pm_exec_path)"' --args "$@" 2>/dev/null
}
