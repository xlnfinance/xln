#!/usr/bin/env bash

# xln platform deployment
# =======================
#
# Purpose
#   Build and roll out the xln application stack. This is the only live
#   application deployment implementation in the repository. Chain-contract
#   matrix deployments are separate commands under `jurisdictions/scripts/`.
#
# Canonical commands
#   bun run deploy                    Build locally; restart PM2 when available.
#   bun run deploy:fresh              Delete local db/log state, then rebuild.
#   bun run deploy:mainnet --remote <user@host> --origin https://<public host>
#                                     Start or update the real-funds stack; never clears state.
#   bun run deploy:mainnet:rollback --remote <user@host>
#                                     Put the last healthy release before the running one back.
#   bun run deploy:prod               Full remote public-testnet rollout; chains and stores stay.
#   bun run deploy:prod:frontend      Upload frontend without restarting Runtime.
#   bun run deploy:prod:runtime       Runtime-only public-testnet rollout; chains and stores stay.
#   bun run deploy:prod:reset-mesh    Full rollout that deletes the chains and every store first.
#
# Option model
#   --remote <user@host>   Operate on a remote checkout over SSH. When frontend
#                          is selected, build it locally and upload the artifact.
#   --fresh                Delete checkout-local `db/`, `db-tmp/`, and `logs/*.log`.
#   --frontend-only        Install web artifacts and production RPC proxy settings.
#   --runtime-only         Skip frontend compilation and deploy Runtime services.
#   --rpc-proxy-only       Validate/reload only production RPC proxy settings.
#   --production           Enable production paths, health gates, and state roots.
#   --code-only            Preserve existing production JDB/RDB mesh state (the default).
#   --reset-mesh           Delete and bootstrap production mesh state explicitly.
#   --mainnet              Roll out the stack attached to the pinned real-funds record
#                          (`XLN_MAINNET_PROFILE`, default jurisdictions/deployments/mainnet.json).
#   --origin <https url>   Public origin of the mainnet stack; required with `--mainnet`.
#   --mainnet-rollback     Start the last healthy real-funds release again, with its own web files,
#                          record and origin and with the state as it is now.
#
# Safety boundaries
#   * Remote deploy requires clean main and fast-forwards to the published SHA.
#   * Production persistence belongs under `${XLN_STATE_ROOT:-/var/lib/xln}`;
#     checkout-local state is migrated once and never treated as authoritative.
#   * `--reset-mesh` is the destructive production mode. Invariant I5: of the package scripts only
#     `deploy:prod:reset-mesh` passes it; `deploy:prod` keeps the chains and every store.
#   * Production frontend builds happen off-host to avoid starving live chains.
#
# Inputs and dependencies
#   Local builds require bash, Bun, Git, and the contract build dependencies.
#   Remote frontend rollout additionally requires SSH, SCP, and tar locally.
#   Production hosts require Bun, Git, curl, nginx, PM2, Foundry, and writable
#   xln state directories. Environment overrides are named `XLN_*` here.
#
# Outputs and failure contract
#   Runtime deployments refresh dependencies and the browser Runtime bundle. Frontend
#   output is rebuilt only when selected. PM2 processes restart when PM2 exists;
#   production mode also installs nginx config and enforces health gates.
#   RPC-proxy-only changes no application files, dependencies, processes or stores.
#   `set -euo pipefail` is the default. Required builds, migrations, process
#   starts, and health gates fail loud; optional cleanup probes are explicit.
#
# Location independence
#   This file may be invoked from any working directory. All repository paths
#   resolve from this file's own location before any validation or mutation.

set -euo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd -P)"
source "$REPO_ROOT/scripts/lib/start-common.sh"
if [ ! -f "$REPO_ROOT/package.json" ] || [ ! -d "$REPO_ROOT/core" ]; then
  echo "DEPLOY_REPOSITORY_ROOT_INVALID:path=$REPO_ROOT" >&2
  exit 1
fi
cd "$REPO_ROOT"

usage() {
  cat <<'EOF'
Usage: bun run deploy [options]

Options:
  --remote <user@host>  Operate remotely; selected frontend builds locally.
  --fresh               Delete local db/, db-tmp/, and logs/*.log.
  --frontend            Build frontend (default).
  --frontend-only       Upload frontend without restarting Runtime.
  --runtime-only        Skip frontend build; production requires an artifact.
  --rpc-proxy-only      Validate/reload only production RPC proxy settings.
  --production          Enable production state paths and health gates.
  --mainnet             Start or update the real-funds stack on --remote and prove its commit and
                        both chain ids through --origin. Refuses --reset-mesh and --fresh.
  --origin <https url>  Public origin of the mainnet stack.
  --mainnet-rollback    Put the last healthy real-funds release on --remote back; state stays.
  --code-only           Preserve production mesh state.
  --reset-mesh          Explicitly reset production mesh state.
  --allow-ancestor-rollback
                        Allow rolling back to a green main ancestor instead of tip only.
  -h, --help            Print this help without changing state.
EOF
}

REMOTE_HOST=""
FRESH=0
BUILD_FRONTEND=1
FRONTEND_ONLY=0
RPC_PROXY_ONLY=0
PRODUCTION=0
MAINNET="${XLN_MAINNET:-0}"
MAINNET_ORIGIN=""
MAINNET_RECORD_SHA256=""
MAINNET_ROLLBACK=0
RESET_PRODUCTION_MESH=0
ALLOW_ANCESTOR_ROLLBACK=0
CI_VERIFIED_SHA=""
PREBUILT_FRONTEND_ARCHIVE=""
PREBUILT_TVM_ARCHIVE=""
pause_production_explorer_backend() {
  command -v docker >/dev/null 2>&1 || return 0
  local container
  container="$(docker ps \
    --filter label=com.docker.compose.project=xln-explorer \
    --filter label=com.docker.compose.service=backend \
    --format '{{.Names}}' | head -1)"
  [ -n "$container" ] || return 0
  docker stop --timeout 30 "$container" >/dev/null
  echo "[deploy] stopped production explorer backend: $container"
}

cleanup_local_deploy_artifacts() {
  local archive
  for archive in "$PREBUILT_FRONTEND_ARCHIVE" "$PREBUILT_TVM_ARCHIVE"; do
    if [ -n "$archive" ]; then rm -f "$archive"; fi
  done
}

trap cleanup_local_deploy_artifacts EXIT

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --remote)
      if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
        echo "DEPLOY_REMOTE_HOST_REQUIRED" >&2
        usage >&2
        exit 1
      fi
      REMOTE_HOST="$2"
      shift 2
      ;;
    --push)
      echo "DEPLOY_PUSH_SEPARATE: publish main and wait for green push CI before deploying" >&2
      exit 1
      ;;
    --fresh)
      FRESH=1
      shift
      ;;
    --frontend)
      BUILD_FRONTEND=1
      shift
      ;;
    --frontend-only)
      BUILD_FRONTEND=1
      FRONTEND_ONLY=1
      shift
      ;;
    --runtime-only)
      BUILD_FRONTEND=0
      shift
      ;;
    --rpc-proxy-only)
      RPC_PROXY_ONLY=1
      BUILD_FRONTEND=0
      shift
      ;;
    --production)
      PRODUCTION=1
      shift
      ;;
    --mainnet)
      MAINNET=1
      PRODUCTION=1
      shift
      ;;
    --mainnet-rollback)
      MAINNET=1
      PRODUCTION=1
      MAINNET_ROLLBACK=1
      shift
      ;;
    --origin)
      MAINNET_ORIGIN="${2:-}"
      shift "$(( $# > 1 ? 2 : 1 ))"
      ;;
    --reset-mesh)
      RESET_PRODUCTION_MESH=1
      shift
      ;;
    --code-only)
      RESET_PRODUCTION_MESH=0
      shift
      ;;
    --allow-ancestor-rollback)
      ALLOW_ANCESTOR_ROLLBACK=1
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ "$MAINNET" = "1" ]; then
  if [ "$ALLOW_ANCESTOR_ROLLBACK" = "1" ]; then
    echo "DEPLOY_MAINNET_ROLLBACK_UNSUPPORTED: use bun run deploy:mainnet:rollback or a forward revert commit" >&2
    exit 1
  fi
  if [ "$RESET_PRODUCTION_MESH" = "1" ] || [ "$FRESH" = "1" ]; then
    echo "DEPLOY_MAINNET_RESET_FORBIDDEN: real-funds deployments must never pass --reset-mesh or --fresh" >&2
    exit 1
  fi
  # Web files and the Runtime are one release here: a wallet from another commit can sign wrong state.
  if [ "$BUILD_FRONTEND" != "1" ] || [ "$FRONTEND_ONLY" = "1" ] || [ "$RPC_PROXY_ONLY" = "1" ]; then
    echo "DEPLOY_MAINNET_PARTIAL_ROLLOUT_FORBIDDEN: mainnet rolls out web files and Runtime together" >&2
    exit 1
  fi
  if ! [[ "$REMOTE_HOST" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$ ]]; then
    echo "DEPLOY_MAINNET_TARGET_REQUIRED: pass --remote <user@host>" >&2
    exit 1
  fi
  if [ "$MAINNET_ROLLBACK" = "0" ] && ! [[ "$MAINNET_ORIGIN" =~ ^https://[a-z0-9.-]+$ ]]; then
    echo "DEPLOY_MAINNET_ORIGIN_REQUIRED: pass --origin https://<public host>" >&2
    exit 1
  fi
  xln_require_pinned_bun "$REPO_ROOT"
  if [ "$MAINNET_ROLLBACK" = "0" ]; then
    MAINNET_RECORD="${XLN_MAINNET_PROFILE:-jurisdictions/deployments/mainnet.json}"
    MAINNET_PROFILE_RESULT="$(bun core/scripts/operations/production/assert-mainnet-profile.ts "$MAINNET_RECORD")"
    echo "$MAINNET_PROFILE_RESULT"
    MAINNET_RECORD_SHA256="${MAINNET_PROFILE_RESULT##*sha256=}"
  fi
elif [ -n "$MAINNET_ORIGIN" ]; then
  echo "DEPLOY_ORIGIN_REQUIRES_MAINNET" >&2
  exit 1
fi

if [ "$RPC_PROXY_ONLY" = "1" ]; then
  if [ "$PRODUCTION" != "1" ] || [ "$FRESH" = "1" ] || [ "$RESET_PRODUCTION_MESH" = "1" ] || [ "$FRONTEND_ONLY" = "1" ] || [ "$BUILD_FRONTEND" = "1" ]; then
    echo "RPC_PROXY_ONLY_REQUIRES_PRODUCTION_WITHOUT_BUILD_OR_RESET" >&2
    exit 1
  fi
fi

if [ "$FRONTEND_ONLY" = "1" ] && [ -z "$REMOTE_HOST" ]; then
  echo "FRONTEND_ONLY_REQUIRES_REMOTE" >&2
  exit 1
fi

require_green_candidate() {
  ensure_clean_worktree_for_remote_deploy
  if [ "$(git rev-parse --abbrev-ref HEAD)" != main ]; then
    echo "REMOTE_DEPLOY_REQUIRES_MAIN" >&2
    exit 1
  fi
  if [ "$(git rev-parse --verify 'HEAD^{commit}')" != "$EXPECTED_DEPLOY_SHA" ]; then
    echo "REMOTE_DEPLOY_HEAD_CHANGED_DURING_BUILD" >&2
    exit 1
  fi
  local dirty
  dirty="$(git status --porcelain=v1 --untracked-files=all)"
  if [ -n "$dirty" ]; then
    echo "DEPLOY_DIRTY_SOURCE" >&2
    exit 1
  fi
  if [ "$CI_VERIFIED_SHA" != "$EXPECTED_DEPLOY_SHA" ]; then
    if [ "$ALLOW_ANCESTOR_ROLLBACK" = "1" ]; then
      bun scripts/verification/require-green-ci.ts --allow-ancestor "$EXPECTED_DEPLOY_SHA" || exit $?
    else
      bun scripts/verification/require-green-ci.ts "$EXPECTED_DEPLOY_SHA" || exit $?
    fi
    CI_VERIFIED_SHA="$EXPECTED_DEPLOY_SHA"
  fi
}

ensure_clean_worktree_for_remote_deploy() {
  bun "$REPO_ROOT/tools/release-snapshot/assert-clean.ts" "$REPO_ROOT"
}

ensure_committed_contract_artifacts() {
  local changes
  changes="$(git status --short -- frontend/static/contracts jurisdictions/artifacts jurisdictions/typechain-types)"
  if [ -n "$changes" ]; then
    echo "CONTRACT_ARTIFACTS_NOT_COMMITTED" >&2
    printf '%s\n' "$changes" >&2
    exit 1
  fi
}

build_hosted_wallet() {
  (
    cd "$REPO_ROOT/ui"
    bun install --frozen-lockfile
    NODE_ENV=production XLN_UI_STACK_ORIGIN= bun run build:hosted
  )
}

# A testnet rollout ends every orchestrator process on its host by name, so the two stacks never share one.
refuse_mainnet_host() {
  if pm2 pid xln-mainnet 2>/dev/null | grep -Eq '^[1-9][0-9]*$'; then
    echo "DEPLOY_TESTNET_HOST_RUNS_MAINNET: a testnet rollout would end the real-funds processes" >&2
    exit 1
  fi
}

# Runs on the target host before anything there changes.
MAINNET_STATE_ROOT=/var/lib/xln-mainnet
MAINNET_HOST_PREFLIGHT='set -eu
PATH="$PATH:$HOME/.bun/bin"
command -v pm2 >/dev/null || { echo DEPLOY_MAINNET_PM2_MISSING >&2; exit 1; }
for service in xln-server anvil anvil2; do
  if pm2 pid "$service" 2>/dev/null | grep -Eq "^[1-9][0-9]*$"; then
    echo "DEPLOY_MAINNET_HOST_RUNS_TESTNET:$service" >&2; exit 1
  fi
done
[ -d "$STATE_ROOT" ] || { echo "DEPLOY_MAINNET_STATE_ROOT_MISSING:$STATE_ROOT" >&2; exit 1; }
umask 077
mkdir -p "$STATE_ROOT/records"
cat > "$STATE_ROOT/records/$RECORD_SHA256.json"'

# $1 is the commit to start; empty means the last healthy release before the running one.
run_mainnet_host() {
  ssh "$REMOTE_HOST" "EXPECTED_DEPLOY_SHA='$1'; STATE_ROOT='$MAINNET_STATE_ROOT'; RECORD_SHA256='$MAINNET_RECORD_SHA256'; ORIGIN='$MAINNET_ORIGIN'
TVM_ARCHIVE='/tmp/${PREBUILT_TVM_ARCHIVE##*/}'; WEB_ARCHIVE='/tmp/${PREBUILT_FRONTEND_ARCHIVE##*/}'
$(declare -f xln_require_free_disk)
$(cat "$REPO_ROOT/scripts/operations/mainnet-release.sh")"
}

upload_mainnet_inputs() {
  ssh "$REMOTE_HOST" "STATE_ROOT='$MAINNET_STATE_ROOT'; RECORD_SHA256='$MAINNET_RECORD_SHA256'; $MAINNET_HOST_PREFLIGHT" < "$MAINNET_RECORD"
  # The host compares TRON contract code with this build. It is not committed, so it travels beside the web files.
  bun run contracts:tron:compile
  PREBUILT_TVM_ARCHIVE="$(mktemp "${TMPDIR:-/tmp}/xln-tvm-build.XXXXXX")"
  COPYFILE_DISABLE=1 tar -czf "$PREBUILT_TVM_ARCHIVE" jurisdictions/build-tron
  require_green_candidate
  scp "$PREBUILT_TVM_ARCHIVE" "$REMOTE_HOST:/tmp/$(basename "$PREBUILT_TVM_ARCHIVE")"
}

# Everything below is read from outside the host, through the address wallets use.
prove_mainnet_origin() {
  local port
  bun core/scripts/operations/production/prod-health-smoke.ts "$MAINNET_ORIGIN" \
    --expected-git-head "$EXPECTED_DEPLOY_SHA" --require-clean-source --expected-hubs 3 \
    --expected-chain-ids 1,728126428 --expected-towers 1 --tower-url "$MAINNET_ORIGIN/api/tower/healthz"
  for port in 8090 8091 8092 8093; do
    wait_for_public_ws "wss://${MAINNET_ORIGIN#https://}:$port/ws" "$((SECONDS + 30))" || {
      echo "DEPLOY_MAINNET_DIRECT_WS_UNREACHABLE:$port" >&2
      return 1
    }
  done
  echo "DEPLOY_MAINNET_OK commit=$EXPECTED_DEPLOY_SHA record=$MAINNET_RECORD_SHA256 origin=$MAINNET_ORIGIN"
}

build_remote_frontend_archive() {
  xln_require_pinned_bun "$REPO_ROOT"
  local deploy_build_number
  deploy_build_number="$(date -u +%Y%m%d%H%M%S)-$(git rev-parse --short HEAD)"
  echo "[deploy] building production frontend locally: $deploy_build_number"
  bun install --frozen-lockfile
  ./scripts/sync-contract-artifacts.sh
  ensure_committed_contract_artifacts
  ./scripts/build-runtime.sh
  (
    cd frontend
    bun install --frozen-lockfile
    XLN_BUILD_NUMBER="$deploy_build_number" bun run build
  )
  build_hosted_wallet
  PREBUILT_FRONTEND_ARCHIVE="$(mktemp "${TMPDIR:-/tmp}/xln-frontend-build.XXXXXX.tar.gz")"
  bash "$SCRIPT_DIR/web-artifacts.sh" pack "$PREBUILT_FRONTEND_ARCHIVE"
}

wait_for_rpc_chain() {
  local rpc_url="$1"
  local expected_chain_hex="$2"
  local deadline=$((SECONDS + 60))
  while [ "$SECONDS" -lt "$deadline" ]; do
    local body
    body="$(curl --max-time 10 -sS -X POST -H 'Content-Type: application/json' \
      --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
      "$rpc_url" || true)"
    if printf '%s' "$body" | grep -q "\"result\":\"$expected_chain_hex\""; then
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_for_anvil_state_checkpoint() {
  local state_file="$1"
  local deadline=$((SECONDS + 120))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if [ -s "$state_file" ] && bun -e 'JSON.parse(await Bun.file(process.argv[1]).text())' "$state_file" >/dev/null 2>&1; then
      echo "[deploy] durable Anvil checkpoint ready: $state_file"
      return 0
    fi
    sleep 2
  done
  echo "ANVIL_STATE_CHECKPOINT_TIMEOUT:file=${state_file}" >&2
  return 1
}

ensure_production_foundry() {
  local expected_version="${XLN_FOUNDRY_VERSION:-v1.10.1}"
  local expected_number="${expected_version#v}"
  export PATH="$HOME/.foundry/bin:$PATH"

  if anvil --version 2>/dev/null | head -1 | grep -Fq "Version: ${expected_number}"; then
    echo "[deploy] Foundry already pinned at ${expected_version}"
    return 0
  fi
  if ! command -v foundryup >/dev/null 2>&1; then
    echo "FOUNDRYUP_MISSING:expected=${expected_version}" >&2
    return 1
  fi

  if command -v pm2 >/dev/null 2>&1; then
    for service in anvil anvil2; do
      local service_pid
      service_pid="$(pm2 pid "$service" 2>/dev/null | tail -1 | tr -d '[:space:]')"
      if [[ "$service_pid" =~ ^[1-9][0-9]*$ ]]; then
        echo "[deploy] stopping ${service} pid=${service_pid} for Foundry upgrade"
        pm2 stop "$service" >/dev/null
        local stop_deadline=$((SECONDS + 60))
        while kill -0 "$service_pid" 2>/dev/null && [ "$SECONDS" -lt "$stop_deadline" ]; do
          sleep 1
        done
        if kill -0 "$service_pid" 2>/dev/null; then
          echo "FOUNDRY_UPGRADE_ANVIL_STOP_TIMEOUT:service=${service}:pid=${service_pid}" >&2
          return 1
        fi
      fi
    done
  fi

  echo "[deploy] upgrading Foundry to immutable release ${expected_version}"
  foundryup --install "$expected_version"
  hash -r
  for binary in anvil cast forge; do
    if ! "$binary" --version 2>/dev/null | head -1 | grep -Fq "${expected_number}"; then
      echo "FOUNDRY_VERSION_MISMATCH:binary=${binary}:expected=${expected_version}" >&2
      return 1
    fi
  done
  echo "[deploy] Foundry verified at ${expected_version}"
}

wait_for_public_rpc_chain() {
  local path="$1"
  local expected_chain_hex="$2"
  local deadline="$3"
  while [ "$SECONDS" -lt "$deadline" ]; do
    local body
    body="$(curl --max-time 10 -sS -X POST -H 'Content-Type: application/json' \
      --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
      "https://xln.finance${path}" || true)"
    if printf '%s' "$body" | grep -q "\"result\":\"$expected_chain_hex\""; then
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_for_public_rpc_placeholder() {
  local path="$1"
  local deadline="$2"
  while [ "$SECONDS" -lt "$deadline" ]; do
    local body
    local status
    body="$(curl --max-time 10 -sS -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' \
      --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
      "https://xln.finance${path}" || true)"
    status="$(printf '%s' "$body" | tail -1)"
    body="$(printf '%s' "$body" | sed '$d')"
    if [ "$status" = "503" ] && printf '%s' "$body" | grep -q 'RPC upstream is not configured'; then
      return 0
    fi
    if [ "$status" = "200" ] && printf '%s' "$body" | grep -q '"result"'; then
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_for_main_stack() {
  bun scripts/deployment/watch-prod-bootstrap.ts http://127.0.0.1:8080/api/health 0
}

wait_for_http_status() {
  local url="$1"
  local expected_status="$2"
  local deadline="$3"
  while [ "$SECONDS" -lt "$deadline" ]; do
    local status
    status="$(curl --max-time 10 -sS -o /dev/null -w '%{http_code}' "$url" || true)"
    if [ "$status" = "$expected_status" ]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_for_http_content_type() {
  local url="$1"
  local expected_substring="$2"
  local deadline="$3"
  while [ "$SECONDS" -lt "$deadline" ]; do
    local headers
    headers="$(curl --max-time 10 -sSI "$url" || true)"
    if printf '%s' "$headers" | grep -iq "^content-type: .*${expected_substring}"; then
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_for_public_ws() {
  local ws_url="$1"
  local deadline="$2"
  while [ "$SECONDS" -lt "$deadline" ]; do
    if bun -e "
      const url = process.argv[1];
      const timeoutMs = 5000;
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        process.exit(1);
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        try { ws.close(); } catch {}
        process.exit(0);
      };
      ws.onerror = () => {
        clearTimeout(timer);
        process.exit(1);
      };
    " "$ws_url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_for_public_direct_mesh() {
  local deadline=$((SECONDS + 120))
  local endpoints=(
    "wss://xln.finance:8090/ws"
    "wss://xln.finance:8091/ws"
    "wss://xln.finance:8092/ws"
    "wss://xln.finance:8093/ws"
  )
  for endpoint in "${endpoints[@]}"; do
    if ! wait_for_public_ws "$endpoint" "$deadline"; then
      echo "[deploy] public direct ws not reachable: $endpoint" >&2
      return 1
    fi
  done
  return 0
}

wait_for_public_production_stack() {
  local deadline=$((SECONDS + 300))
  wait_for_http_json_field \
    "https://xln.finance/api/health" \
    "return payload?.coreOk === true && payload?.systemOk === true && payload?.system?.runtime === true && payload?.system?.relay === true && payload?.hubMesh?.ok === true && payload?.marketMaker?.ok === true && payload?.bootstrapReserves?.ok === true && payload?.custody?.ok === true && Array.isArray(payload?.hubs) && payload.hubs.length >= 3;" \
    "$deadline" \
    || return 1

  wait_for_http_status "https://xln.finance/" "200" "$deadline" || return 1
  wait_for_http_status "https://xln.finance/ui/" "200" "$deadline" || return 1
  wait_for_http_content_type "https://xln.finance/ui/" "text/html" "$deadline" || return 1
  wait_for_http_json_field \
    "https://xln.finance/api/tower/healthz" \
    "return payload?.ok === true && payload?.service === 'xln-watchtower' && typeof payload?.towerId === 'string' && payload.towerId.length > 0;" \
    "$deadline" \
    || return 1
  wait_for_http_status "https://bridge.xln.finance/api/me" "401" "$deadline" || return 1
  wait_for_public_rpc_chain "/rpc" "0x7a69" "$deadline" || return 1
  wait_for_public_rpc_chain "/rpc2" "0x7a6a" "$deadline" || return 1
  for rpc_index in 3 4 5 6 7 8; do
    wait_for_public_rpc_placeholder "/rpc${rpc_index}" "$deadline" || return 1
  done
  return 0
}

wait_for_watchtower() {
  local deadline=$((SECONDS + 120))
  wait_for_http_json_field \
    "http://127.0.0.1:9100/api/tower/healthz" \
    "return payload?.ok === true && payload?.service === 'xln-watchtower' && typeof payload?.towerId === 'string' && payload.towerId.length > 0;" \
    "$deadline"
}

wait_for_http_json_field() {
  local url="$1"
  local js_expr="$2"
  local deadline="$3"
  while [ "$SECONDS" -lt "$deadline" ]; do
    local body
    body="$(curl --max-time 10 -fsS "$url" || true)"
    if [ -n "$body" ] && node -e "
      const payload = JSON.parse(process.argv[1]);
      const ok = (() => { ${js_expr} })();
      process.exit(ok ? 0 : 1);
    " "$body"; then
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_for_http_json_field_insecure() {
  local url="$1"
  local js_expr="$2"
  local deadline="$3"
  while [ "$SECONDS" -lt "$deadline" ]; do
    local body
    body="$(curl --max-time 10 -kfsS "$url" || true)"
    if [ -n "$body" ] && node -e "
      const payload = JSON.parse(process.argv[1]);
      const ok = (() => { ${js_expr} })();
      process.exit(ok ? 0 : 1);
    " "$body"; then
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_for_custody() {
  local deadline=$((SECONDS + 240))
  wait_for_http_json_field \
    "http://127.0.0.1:8080/api/health" \
    "return payload?.custody?.ok === true;" \
    "$deadline" \
    || return 1

  # It answers, and it answers nobody without a login.
  wait_for_http_status "http://127.0.0.1:8087/api/me" 401 "$deadline" || return 1
  wait_for_http_json_field \
    "http://127.0.0.1:8087/api/markets" \
    "return payload?.assets?.every(asset => asset.enabled === true);" \
    "$deadline"
}

configure_production_rpc_proxy() {
  local available="/etc/nginx/sites-available/xln" backup
  [ -f "$available" ] || { echo "NGINX_RPC_SITE_MISSING:$available" >&2; return 1; }
  backup="$(mktemp "${available}.rpc-backup.XXXXXX")"
  cp -p "$available" "$backup"
  if ! bun "$SCRIPT_DIR/nginx/configure-rpc-nginx.ts" "$available" || ! nginx -t; then
    cp -p "$backup" "$available"
    echo "NGINX_RPC_CONFIGURATION_REJECTED:restored=$backup" >&2
    return 1
  fi
  # A prior deploy may have stopped after writing but before reload. Identical
  # disk bytes do not establish the configuration of the active workers.
  if ! systemctl reload nginx; then
    cp -p "$backup" "$available"
    nginx -t && systemctl reload nginx
    echo "NGINX_RPC_RELOAD_FAILED:restored=$backup" >&2
    return 1
  fi
  echo "[deploy] RPC proxy reloaded without runtime restart; previous=$backup"
}

ensure_production_nginx_site_consistency() {
  local available="/etc/nginx/sites-available/xln"
  local enabled="/etc/nginx/sites-enabled/xln"

  [ -f "$available" ] || {
    echo "[deploy] missing nginx site: $available" >&2
    return 1
  }

  rm -f "$enabled"
  ln -s "$available" "$enabled"

  if ! grep -q 'location = /resetdb {' "$available"; then
    python3 - "$available" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text()
marker = """    location = /app {
        root /root/xln/frontend/build;
        try_files /index.html =404;
        default_type text/html;
        add_header Cache-Control "no-cache" always;
        add_header Content-Security-Policy "frame-ancestors 'self' https://xln.finance https://app.xln.finance https://custody.xln.finance https://localhost:* http://localhost:*" always;
    }

"""
block = """    location = /resetdb {
        default_type text/plain;
        add_header Cache-Control "no-store, max-age=0" always;
        add_header Clear-Site-Data '"*"' always;
        add_header Refresh "0;url=/ui/" always;
        return 200 "Resetting local data";
    }

"""
if marker in text:
    text = text.replace(marker, marker + block, 1)
    path.write_text(text)
PY
  fi

  if ! grep -q 'location /api/tower/' "$available"; then
    python3 - "$available" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text()
marker = "    location /api/ {\n"
block = """    location /api/tower/ {
        client_max_body_size 8m;
        proxy_pass http://127.0.0.1:9100;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400;
    }

"""
if marker in text and "location /api/tower/" not in text:
    text = text.replace(marker, block + marker, 1)
    path.write_text(text)
PY
  fi

  if ! grep -q 'location /api/recovery/' "$available"; then
    python3 - "$available" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text()
marker = "    location /api/ {\n"
block = """    location /api/recovery/ {
        proxy_pass http://127.0.0.1:9100;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400;
    }

"""
if marker in text and "location /api/recovery/" not in text:
    text = text.replace(marker, block + marker, 1)
    path.write_text(text)
PY
  fi

  bun "$SCRIPT_DIR/nginx/configure-rpc-nginx.ts" "$available"

  python3 - "$available" <<'PY'
from pathlib import Path
import re
import sys

path = Path(sys.argv[1])
text = path.read_text()
text = re.sub(r"\n    location /api/watchtower/ \{\n(?:        .*\n)*?    \}\n", "\n", text)
path.write_text(text)
PY

  # Route custody.xln.finance/rpc to the custody radapter daemon (:8088) so the wallet can connect
  # to the custody runtime. Idempotent: only injects when the /rpc upstream is missing.
  if ! grep -q 'proxy_pass http://127.0.0.1:8088;' "$available"; then
    python3 - "$available" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text()
anchor = "    server_name custody.xln.finance;"
idx = text.find(anchor)
if idx != -1:
    loc = text.find("    location / {", idx)
    if loc != -1:
        block = (
            "    location /rpc {\n"
            "        proxy_pass http://127.0.0.1:8088;\n"
            "        proxy_http_version 1.1;\n"
            "        proxy_set_header Upgrade $http_upgrade;\n"
            "        proxy_set_header Connection upgrade;\n"
            "        proxy_set_header Host $host;\n"
            "        proxy_set_header X-Real-IP $remote_addr;\n"
            "        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n"
            "        proxy_set_header X-Forwarded-Proto $scheme;\n"
            "        proxy_read_timeout 300s;\n"
            "        proxy_connect_timeout 75s;\n"
            "    }\n\n"
        )
        text = text[:loc] + block + text[loc:]
        path.write_text(text)
PY
  fi

  if ! grep -q 'proxy_pass http://127.0.0.1:8088;' "$available"; then
    echo "[deploy] custody /rpc daemon upstream missing from nginx config" >&2
    return 1
  fi

  if grep -q 'proxy_pass http://127.0.0.1:8545' "$available"; then
    echo "[deploy] public /rpc must proxy through orchestrator safety filter, not directly to anvil" >&2
    return 1
  fi

  if ! grep -q 'location ~ \^/rpc\[2-8\]\$' "$available"; then
    echo "[deploy] /rpc2-/rpc8 public proxy block missing from nginx config" >&2
    return 1
  fi

  if grep -q 'return 301 https://$server_name$request_uri;' "$available"; then
    echo "[deploy] invalid HTTP redirect target in nginx config: expected \$host, found \$server_name" >&2
    return 1
  fi

  if ! grep -q 'return 301 https://$host$request_uri;' "$available"; then
    echo "[deploy] HTTP redirect host rule missing from nginx config" >&2
    return 1
  fi

  if ! grep -q 'location = /resetdb {' "$available"; then
    echo "[deploy] /resetdb location missing from nginx config" >&2
    return 1
  fi

  if ! grep -Fq "add_header Clear-Site-Data '\"*\"' always;" "$available"; then
    echo "[deploy] Clear-Site-Data header missing from /resetdb nginx config" >&2
    return 1
  fi

  bun "$SCRIPT_DIR/configure-wallet-nginx.ts" "$available" || return 1

  nginx -t || return 1
  systemctl reload nginx

  local resetdb_headers=""
  local resetdb_header_ok=0
  for _attempt in 1 2 3 4 5; do
    resetdb_headers="$(curl -sSI --max-time 10 'https://xln.finance/resetdb' | tr -d '\r' || true)"
    if printf '%s\n' "$resetdb_headers" | grep -iq '^clear-site-data: "\*"$'; then
      resetdb_header_ok=1
      break
    fi
    sleep 1
  done
  if [ "$resetdb_header_ok" != "1" ]; then
    echo "[deploy] /resetdb Clear-Site-Data header not visible on public endpoint" >&2
    printf '%s\n' "$resetdb_headers" >&2
    return 1
  fi
}

# The exchange answers on its own origin only; its former address leads there.
ensure_production_bridge_site() {
  local available="/etc/nginx/sites-available/xln"
  python3 - "$available" <<'PY' || return 1
from pathlib import Path
import re
import sys

path = Path(sys.argv[1])
text = path.read_text()
start = text.index("    server_name custody.xln.finance;")
end = text.find("\nserver {", start)
end = len(text) if end == -1 else end
redirect = "    location / {\n        return 301 https://bridge.xln.finance$request_uri;\n    }\n"
site, count = re.subn(r"    location / \{\n(?:        .*\n)*?    \}\n", lambda _: redirect, text[start:end])
if count != 1:
    raise SystemExit("NGINX_CUSTODY_SITE_INVALID")
path.write_text(text[:start] + site + text[end:])
PY
  cat > /etc/nginx/conf.d/xln-bridge.conf <<'EOF'
server {
  listen 80;
  server_name bridge.xln.finance;
  include /etc/nginx/snippets/xln-edge.conf;
  return 301 https://bridge.xln.finance$request_uri;
}

server {
  listen 443 ssl http2;
  server_name bridge.xln.finance;
  include /etc/nginx/snippets/xln-edge.conf;
  ssl_certificate /etc/letsencrypt/live/xln.finance/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/xln.finance/privkey.pem;
  ssl_protocols TLSv1.2 TLSv1.3;
  add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
  add_header X-Content-Type-Options "nosniff" always;

  location / {
    proxy_pass http://127.0.0.1:8087;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
EOF
}

pretty_print_json() {
  printf '%s' "${1:-}" | bun -e '
    const raw = await Bun.stdin.text();
    try {
      console.log(JSON.stringify(JSON.parse(raw), null, 2));
    } catch {
      console.log(raw);
    }
  '
}

debug_dump_http_json() {
  local label="$1"
  local url="$2"
  local body

  echo "[deploy][debug] ${label}: ${url}"
  body="$(curl -ksS --max-time 10 "$url" || true)"
  if [ -z "$body" ]; then
    echo "[deploy][debug] ${label} unavailable"
    return 0
  fi
  pretty_print_json "$body"
}

debug_dump_http_head() {
  local label="$1"
  local url="$2"

  echo "[deploy][debug] ${label}: ${url}"
  curl -ksSI --max-time 10 "$url" || echo "[deploy][debug] ${label} unavailable"
}

# The listeners of the public testnet stack: main API, watchtower, custody, custody daemon and the four node APIs.
PRODUCTION_SERVICE_PORTS=(8080 9100 8087 8088 18090 18091 18092 18093)
PRODUCTION_CHAIN_PORTS=(8545 8546)

debug_dump_ports() {
  local port listeners=()
  for port in "${PRODUCTION_CHAIN_PORTS[@]}" "${PRODUCTION_SERVICE_PORTS[@]}"; do listeners+=("-iTCP:$port"); done
  echo "[deploy][debug] listening ports"
  lsof -nP "${listeners[@]}" -sTCP:LISTEN 2>/dev/null || true
}

debug_dump_pm2() {
  if ! command -v pm2 >/dev/null 2>&1; then
    return 0
  fi

  echo "[deploy][debug] pm2 list"
  pm2 ls || true
  # Invariant I6: a debug dump prints no process environment. `pm2 describe`, `env`, `prettylist` and `jlist` all
  # carry it, so only the fields named here leave the process list; jq's own errors can quote a value and are dropped.
  echo "[deploy][debug] pm2 processes"
  pm2 jlist 2>/dev/null | jq -r '
    .[] | select(.name == "xln-server" or .name == "xln-watchtower" or .name == "anvil" or .name == "anvil2")
    | "\(.name) status=\(.pm2_env.status) pid=\(.pid) restarts=\(.pm2_env.restart_time)"
      + " unstable_restarts=\(.pm2_env.unstable_restarts) exit_code=\(.pm2_env.exit_code)"
      + " up_since_ms=\(.pm2_env.pm_uptime) memory_restart=\(.pm2_env.max_memory_restart)"
      + " script=\(.pm2_env.pm_exec_path)"' 2>/dev/null || true
}

debug_dump_runtime_logs() {
  if ! command -v pm2 >/dev/null 2>&1; then
    return 0
  fi

  echo "[deploy][debug] pm2 logs xln-server"
  pm2 logs xln-server --lines 200 --nostream || true
  echo "[deploy][debug] pm2 logs anvil"
  pm2 logs anvil --lines 120 --nostream || true
  echo "[deploy][debug] pm2 logs anvil2"
  pm2 logs anvil2 --lines 120 --nostream || true
}

debug_dump_nginx() {
  if command -v nginx >/dev/null 2>&1; then
    echo "[deploy][debug] nginx -t"
    nginx -t || true
  fi

  if command -v systemctl >/dev/null 2>&1; then
    echo "[deploy][debug] systemctl status nginx"
    systemctl status nginx --no-pager --lines 60 || true
  fi
}

dump_production_debug_snapshot() {
  echo "[deploy][debug] ===== production debug snapshot ====="
  debug_dump_http_json "local main health" "http://127.0.0.1:8080/api/health"
  debug_dump_http_json "local main info" "http://127.0.0.1:8080/api/info"
  debug_dump_http_json "local watchtower health" "http://127.0.0.1:9100/api/tower/healthz"
  debug_dump_http_json "local custody daemon health" "http://127.0.0.1:8088/api/health"
  debug_dump_http_json "local custody me" "http://127.0.0.1:8087/api/me"
  debug_dump_http_json "public health" "https://xln.finance/api/health"
  debug_dump_http_head "public root" "https://xln.finance/"
  debug_dump_http_head "public wallet" "https://xln.finance/ui/"
  debug_dump_ports
  debug_dump_pm2
  debug_dump_runtime_logs
  debug_dump_nginx
  echo "[deploy][debug] ===== end production debug snapshot ====="
}

fail_deploy_with_debug() {
  local reason="$1"
  echo "[deploy] ${reason}" >&2
  dump_production_debug_snapshot >&2
  exit 1
}

run_or_fail_deploy() {
  local reason="$1"
  shift
  if ! "$@"; then
    fail_deploy_with_debug "$reason"
  fi
}

require_production_chain_mnemonic() {
  export XLN_CHAIN_MNEMONIC_FILE="${XLN_RDB_ROOT:-${XLN_STATE_ROOT:-/var/lib/xln}/rdb}/secrets/chain.mnemonic"
  if [ -s "$XLN_CHAIN_MNEMONIC_FILE" ]; then
    (xln_export_chain_mnemonic "$REPO_ROOT" "$XLN_CHAIN_MNEMONIC_FILE")
    return
  fi
  [ "$RESET_PRODUCTION_MESH" != "1" ] || return 0
  echo "CHAIN_MNEMONIC_MISSING: the running chains use public keys; roll out once with --reset-mesh" >&2
  return 1
}

# New keys for every new pair of chains, made only when the old chains are stopped and gone: wallets tell one
# chain from the next by its contract addresses, and old keys would deploy to the old addresses.
create_production_chain_mnemonic() {
  install -d -m 700 "$(dirname "$XLN_CHAIN_MNEMONIC_FILE")" \
    && (umask 077; bun -e "const { Wallet } = await import('ethers'); console.log(Wallet.createRandom().mnemonic.phrase)" > "$XLN_CHAIN_MNEMONIC_FILE.new") \
    && mv "$XLN_CHAIN_MNEMONIC_FILE.new" "$XLN_CHAIN_MNEMONIC_FILE"
}

start_production_anvil() {
  local name="$1"
  local script="$2"
  run_or_fail_deploy "failed to start ${name} via pm2" \
    pm2 start "$script" --name "$name" --interpreter bash \
      --kill-timeout 60000 --restart-delay 2000
}

ensure_production_anvil_memory_restart_disabled() {
  local name="$1"
  local script="$2"
  local configured_bytes
  configured_bytes="$(pm2 jlist | jq -r --arg name "$name" \
    '[.[] | select(.name == $name) | .pm2_env.max_memory_restart][0] // 0')"
  if [ "$configured_bytes" = "0" ]; then
    return 0
  fi
  echo "[deploy] disabling unsafe memory-triggered restart for ${name}: ${configured_bytes} -> 0"
  pm2 delete "$name" >/dev/null 2>&1 || true
  start_production_anvil "$name" "$script"
}

ensure_production_direct_hub_ports() {
  local h1_direct_upstream=18090
  if [[ "${XLN_HLT_ENGINE:-ts}" == "rust" ]]; then
    h1_direct_upstream=${XLN_RSCORE_DIRECT_PORT:-18094}
  fi
  if [[ ! "$h1_direct_upstream" =~ ^[1-9][0-9]*$ ]] || (( h1_direct_upstream > 65535 )); then
    echo "[deploy] invalid native H1 direct port: $h1_direct_upstream" >&2
    return 1
  fi
  install -Dm644 "$SCRIPT_DIR/nginx/edge-zones.conf" /etc/nginx/conf.d/00-xln-edge.conf || return 1
  install -Dm644 "$SCRIPT_DIR/nginx/edge-server.conf" /etc/nginx/snippets/xln-edge.conf || return 1
  install -Dm644 "$SCRIPT_DIR/nginx/edge-side.conf" /etc/nginx/snippets/xln-edge-side.conf || return 1
  sed "s/__H1_DIRECT_UPSTREAM__/${h1_direct_upstream}/" "$SCRIPT_DIR/nginx/direct-ports.conf" \
    > /etc/nginx/conf.d/xln-direct-ports.conf || return 1

  if command -v ufw >/dev/null 2>&1; then
    ufw allow 8090:8093/tcp >/dev/null 2>&1 || true
  fi

  nginx -t || return 1
  systemctl reload nginx
}

ensure_production_host_hygiene() {
  echo "[deploy] enforcing production log and memory hygiene"

  install -d -m 700 /var/lib/xln /var/lib/xln/jdb /var/lib/xln/jdb/tmp /var/lib/xln/rdb
  ensure_production_foundry

  # This pre-PM2 service predates the canonical production stack and points at
  # a non-existent /root/xln/news-api.ts. Leaving it enabled creates an
  # unbounded systemd crash loop on every boot (65k+ restarts observed).
  if [ -e /etc/systemd/system/xln-news-api.service ]; then
    systemctl disable --now xln-news-api.service
    rm -f /etc/systemd/system/xln-news-api.service
    systemctl daemon-reload
    systemctl reset-failed
  fi

  if command -v crontab >/dev/null 2>&1; then
    crontab -l 2>/dev/null | grep -v '/root/xln/auto-redeploy.sh' | crontab - 2>/dev/null || true
  fi

  bash "$REPO_ROOT/scripts/lib/limit-host-logs.sh" || return 1

  install -d /etc/cron.hourly
  cat > /etc/cron.hourly/xln-log-hygiene <<'EOF'
#!/bin/sh
find /root/.pm2/logs -type f -mtime +7 -delete 2>/dev/null || true
find /root/xln/logs -type f -mtime +7 -delete 2>/dev/null || true
find /root/xln/.logs -mindepth 1 -mtime +1 -exec rm -rf {} + 2>/dev/null || true
find /root/xln/playwright-report -mindepth 1 -mtime +1 -exec rm -rf {} + 2>/dev/null || true
find /root/xln/test-results -mindepth 1 -mtime +1 -exec rm -rf {} + 2>/dev/null || true
find /root/xln/e2e/test-results -mindepth 1 -mtime +1 -exec rm -rf {} + 2>/dev/null || true
find /root/xln/tests/test-results -mindepth 1 -mtime +1 -exec rm -rf {} + 2>/dev/null || true
find /root/.foundry/anvil/tmp -mindepth 1 -mmin +180 -exec rm -rf {} + 2>/dev/null || true
find /var/lib/xln/jdb/tmp -mindepth 1 -mmin +180 -exec rm -rf {} + 2>/dev/null || true
if [ -d /root/.foundry/anvil/tmp ]; then
  find /root/.foundry/anvil/tmp -mindepth 1 -exec rm -rf {} + 2>/dev/null || true
fi
journalctl --vacuum-size=200M >/dev/null 2>&1 || true
curl -fsS http://127.0.0.1:8080/api/health >/dev/null 2>&1 || true
EOF
  chmod +x /etc/cron.hourly/xln-log-hygiene

  cat > /etc/cron.hourly/xln-storage-guard <<'EOF'
#!/bin/sh
free_kb="$(df -Pk / | awk 'NR==2 { print $4 }')"
if [ "${free_kb:-0}" -lt $((10 * 1024 * 1024)) ]; then
  logger -t xln-storage-guard "low disk free: ${free_kb}KB"
fi

if ! XLN_JDB_ROOT=/var/lib/xln/jdb ANVIL_STORAGE_BUDGET_GIB=10 /root/xln/scripts/operations/enforce-anvil-storage-budget.sh >/dev/null 2>&1; then
  logger -t xln-storage-guard "anvil storage exceeded 10GiB after temp cleanup"
fi

journalctl --vacuum-size=200M >/dev/null 2>&1 || true
EOF
  chmod +x /etc/cron.hourly/xln-storage-guard

  cat > /etc/logrotate.d/xln-runtime-logs <<'EOF'
/root/xln/logs/*.log {
  daily
  rotate 5
  missingok
  notifempty
  copytruncate
  compress
  delaycompress
  maxsize 20M
}
EOF

find /root/.foundry/anvil/tmp -mindepth 1 -mmin +180 -exec rm -rf {} + 2>/dev/null || true
find /var/lib/xln/jdb/tmp -mindepth 1 -mmin +180 -exec rm -rf {} + 2>/dev/null || true
if [ -d /root/.foundry/anvil/tmp ]; then
  find /root/.foundry/anvil/tmp -mindepth 1 -exec rm -rf {} + 2>/dev/null || true
fi
}

# Invariant I2, rollout side: PM2 copies the environment of the shell that starts a process into that process and
# into its saved dump. A rollout with runtime seeds in its environment stops before it ends anything.
# `+set` asks only whether the variable exists; its value is never expanded, so a trace prints none of it.
refuse_runtime_seeds_in_environment() {
  local name
  for name in XLN_MESH_RUNTIME_SEEDS_JSON XLN_MESH_ROOT_SEED XLN_RUNTIME_SEED XLN_MESH_RADAPTER_AUTH_SEEDS_JSON; do
    if [ -n "${!name+set}" ]; then
      echo "ROLLOUT_ENVIRONMENT_CARRIES_RUNTIME_SEEDS: unset ${name}; the server reads seeds from its own files" >&2
      return 1
    fi
  done
}

# Invariant I3: a rollout ends only the PM2 processes of the stack it deploys. PM2 signals the orchestrator, the
# orchestrator stops its children, and a child that outlives it ends itself at most 25 s later, hung or not
# (parent-watch.ts); the rollout waits 60 s. Nothing here looks for a process by name, store path or port: test
# stands on this host run the same programs. A stack port that is still held afterwards fails the rollout with
# the holder's pid and program (`xln_wait_ports_released`).
end_pm2_process() {
  local name="$1" supervised
  # PM2 answers a failed delete and a name it never had the same way; only its own list tells them apart.
  pm2 delete "$name" >/dev/null 2>&1 || true
  supervised="$(pm2 jlist 2>/dev/null | jq --arg name "$name" '[.[] | select(.name == $name)] | length' 2>/dev/null)" || supervised=""
  case "$supervised" in
    0) return 0 ;;
    ''|*[!0-9]*) echo "ROLLOUT_PM2_LIST_UNREADABLE:$name" >&2 ;;
    *) echo "ROLLOUT_PM2_STILL_SUPERVISES:$name" >&2 ;;
  esac
  return 1
}

end_production_services() {
  local seconds="$1" name
  for name in xln-server xln-watchtower xln-custody xln-test-coins; do
    end_pm2_process "$name" || return 1
  done
  xln_wait_ports_released deploy "$seconds" "${PRODUCTION_SERVICE_PORTS[@]}"
}

# Invariant I1, rollout side: the seed files the next start will read must make the entity the Custody ledger
# holds. The claim program compares them without writing (custody/identity/claim.ts, `--check`); this shell
# passes the three paths `start-server.sh` uses and reads no seed. A ledger that does not exist yet passes.
prove_custody_identity() {
  local rdb_root="${XLN_RDB_ROOT:-${XLN_STATE_ROOT:-/var/lib/xln}/rdb}" refusal
  refusal="$("$XLN_START_BUN" custody/identity/claim.ts --check \
    "${XLN_MESH_DB_ROOT:-$rdb_root/core/prod-mesh}/custody/custody.sqlite" \
    "$rdb_root/secrets/custody.seed" "${XLN_MESH_ROOT_SEED_FILE:-$rdb_root/secrets/mesh-root.seed}" 2>&1 >/dev/null)" && return 0
  echo "ROLLOUT_CUSTODY_IDENTITY_UNPROVEN:${refusal##*$'\n'}" >&2
  return 1
}

# Everything that a reset deletes: the stores of the mesh, custody and the watchtower, and the states of both chains.
name_reset_state() {
  local rdb_root="$1" jdb_root="$2"
  RESET_STATE=("$rdb_root/core/prod-main" "$rdb_root/core/prod-mesh" "$rdb_root/custody/prod" "$rdb_root/custody-tmp"
    "$rdb_root/watchtower/prod-main" "$rdb_root/watchtower/push-main" "$jdb_root/anvil-state.json" "$jdb_root/anvil2-state.json")
}

# Each volume of the next start must have the space once the state of the reset that lies on it is gone.
require_free_disk_after_reset() {
  local required_kb="$((${XLN_MIN_DISK_FREE_BYTES:-5368709120} / 1024))" place path volume free_kb freed_kb doomed
  name_reset_state "$1" "$2"
  for place in / "$1" "$2"; do
    if [ ! -e "$place" ]; then continue; fi
    # INVARIANT(deploy-platform-ifs): Line 66 sets IFS=$'\n\t' (no space), while awk prints space-separated fields.
    # Bind IFS=' ' explicitly so free_kb is never read as empty/0 under the script's top-level IFS.
    IFS=' ' read -r volume free_kb <<< "$(df -Pk "$place" | awk 'NR == 2 { print $1, $4 }')"
    doomed=()
    for path in "${RESET_STATE[@]}"; do
      if [ -e "$path" ] && [ "$(df -Pk "$path" | awk 'NR == 2 { print $1 }')" = "$volume" ]; then doomed+=("$path"); fi
    done
    freed_kb=0
    # One call, so a file with two names counts once. The old release still writes, and a file may vanish meanwhile.
    if [ "${#doomed[@]}" -gt 0 ]; then freed_kb="$(du -skc "${doomed[@]}" 2>/dev/null | awk 'END { print $1 + 0 }')" || true; fi
    if [ "$((${free_kb:-0} + freed_kb))" -lt "$required_kb" ]; then
      echo "[deploy] INSUFFICIENT_DISK_FREE place=$place available_kb=${free_kb:-0} freed_by_reset_kb=$freed_kb required_kb=$required_kb" >&2
      return 1
    fi
  done
}

# The stack that serves is ended only after the next start is known to find its own ledger and enough free disk: a
# rollout that would leave Custody refused at its claim, or the server refused at its disk check, stops here with every
# process still running. A reset deletes that ledger and the stores that may be what fills the disk, so the space they
# take counts as free.
end_production_stack() {
  local rdb_root="${XLN_RDB_ROOT:-${XLN_STATE_ROOT:-/var/lib/xln}/rdb}" jdb_root="${XLN_JDB_ROOT:-${XLN_STATE_ROOT:-/var/lib/xln}/jdb}"
  if [ "$RESET_PRODUCTION_MESH" = "1" ]; then
    require_free_disk_after_reset "$rdb_root" "$jdb_root" || return 1
  else
    xln_require_free_disk deploy / "$rdb_root" "$jdb_root" || return 1
    prove_custody_identity || return 1
  fi
  end_production_services "$1"
}

# Invariant I4: a start that keeps failing is retried after 1 s, then 1.5 times later each time, at most every
# 15 s (PM2's own cap), and from 1 s again after 30 s of uptime. Without a delay one lasting failure was 150,000
# restarts in six hours. Every PM2 start of the server and the watchtower goes through these two functions.
# The orchestrator owns child quiesce/termination. PM2 must signal only it;
# 60s covers HTTP drain (5s), quiesce (5s), pause and two child deadlines (40s).
start_xln_server() {
  run_or_fail_deploy "failed to start xln-server via pm2" pm2 start scripts/operations/start-server.sh --name xln-server --interpreter bash --max-memory-restart 900M --no-treekill --kill-timeout 60000 --exp-backoff-restart-delay 1000
}

start_xln_watchtower() {
  run_or_fail_deploy "failed to start xln-watchtower via pm2" pm2 start scripts/operations/start-watchtower.sh --name xln-watchtower --interpreter bash --max-memory-restart 256M --exp-backoff-restart-delay 1000
}

# Two testnet releases stay on the host, as on mainnet: the one that serves and the healthy one before it. Of each,
# that is the folder in ~/xln-releases and the state its reset closed, `.switch-<commit>` beside the stores. The files
# `healthy` and `previous` name them. Only a release that these files named and that is now older than both is removed
# immediately. Any other SHA-named folder stays for the stale grace window (default 24h) counted from when it left
# `healthy`/`previous` (recorded in `.stale-since-<name>`) and is reported with `DEPLOY_TESTNET_FOLDER_LEFT`; once both
# that marker and any `.switch-<name>` directory are older than the window, it is pruned automatically.
keep_two_testnet_releases() {
  local releases="$HOME/xln-releases" healthy="" previous="" folder name active stale_marker switch_dir stale_hours="${XLN_TESTNET_STALE_RELEASE_HOURS:-24}" markers_ok=1
  mkdir -p "$releases"
  if [ -e "$releases/healthy" ] && ! healthy="$(cat "$releases/healthy" 2>/dev/null)"; then
    markers_ok=0
  fi
  if [ -e "$releases/previous" ] && ! previous="$(cat "$releases/previous" 2>/dev/null)"; then
    markers_ok=0
  fi
  if [ "$markers_ok" != "1" ]; then
    echo "DEPLOY_TESTNET_RELEASE_MARKER_UNREADABLE" >&2
    return 0
  fi
  if [ "$ALLOW_ANCESTOR_ROLLBACK" = "1" ]; then
    if [ "$previous" = "$EXPECTED_DEPLOY_SHA" ]; then rm -f "$releases/previous"; fi
  elif [ -n "$healthy" ] && [ "$healthy" != "$EXPECTED_DEPLOY_SHA" ]; then
    if [ -n "$previous" ] && ! [[ "$previous" =~ ^[0-9a-f]{40}$ ]]; then
      echo "DEPLOY_TESTNET_RELEASE_MARKER_INVALID:$previous" >&2
    elif [ -n "$previous" ] && [ "$previous" != "$healthy" ] && [ "$previous" != "$EXPECTED_DEPLOY_SHA" ]; then
      # The rollout is healthy by now: a folder that cannot be removed must not turn it into a failed one.
      rm -rf "${releases:?}/$previous" "$(dirname "$XLN_RDB_ROOT")/.switch-$previous" "$releases/.stale-since-$previous" || true
    fi
    printf '%s\n' "$healthy" > "$releases/previous"
  fi
  printf '%s\n' "$EXPECTED_DEPLOY_SHA" > "$releases/healthy"
  healthy="$(cat "$releases/healthy" 2>/dev/null)" || return 0
  if [ -e "$releases/previous" ]; then
    previous="$(cat "$releases/previous" 2>/dev/null)" || return 0
  else
    previous=""
  fi
  for active in "$healthy" "$previous" "$EXPECTED_DEPLOY_SHA"; do
    if [ -n "$active" ] && [[ "$active" =~ ^[0-9a-f]{40}(\.[A-Za-z0-9._-]+)?$ ]]; then
      rm -f -- "$releases/.stale-since-$active" || true
    fi
  done
  if ! [[ "$stale_hours" =~ ^[1-9][0-9]*$ ]]; then
    stale_hours=24
  fi
  for folder in "$releases"/*/; do
    folder="${folder%/}"
    name="${folder##*/}"
    if [ -d "$folder" ] && [ "$name" != "$healthy" ] && [ "$name" != "$previous" ] && [ "$name" != "$EXPECTED_DEPLOY_SHA" ]; then
      if [[ "$name" =~ ^[0-9a-f]{40}(\.[A-Za-z0-9._-]+)?$ ]]; then
        stale_marker="$releases/.stale-since-$name"
        switch_dir="$(dirname "$XLN_RDB_ROOT")/.switch-$name"
        if [ ! -f "$stale_marker" ]; then
          touch -- "$stale_marker" || true
          echo "DEPLOY_TESTNET_FOLDER_LEFT:$folder" >&2
        elif [ -n "$(find "$stale_marker" -maxdepth 0 -mmin "+$((stale_hours * 60))" 2>/dev/null)" ] && { [ ! -e "$switch_dir" ] || [ -n "$(find "$switch_dir" -maxdepth 0 -mmin "+$((stale_hours * 60))" 2>/dev/null)" ]; }; then
          if rm -rf -- "$folder" "$switch_dir" "$stale_marker"; then
            echo "DEPLOY_TESTNET_STALE_FOLDER_PRUNED:$folder" >&2
          else
            echo "DEPLOY_TESTNET_FOLDER_LEFT:$folder" >&2
          fi
        else
          echo "DEPLOY_TESTNET_FOLDER_LEFT:$folder" >&2
        fi
      else
        echo "DEPLOY_TESTNET_FOLDER_LEFT:$folder" >&2
      fi
    fi
  done
}

run_local_deploy() {
  refuse_mainnet_host
  xln_require_pinned_bun "$REPO_ROOT"

  if [ "$FRESH" = "1" ]; then
    if [ "$PRODUCTION" != "1" ]; then
      echo "[deploy] removing local runtime state"
      rm -rf db db-tmp
    else
      echo "[deploy] production state remains in the canonical external state root"
    fi
    find logs -type f -name '*.log' -delete 2>/dev/null || true
  fi

  echo "[deploy] installing root dependencies"
  bun install --frozen-lockfile

  if [ "${XLN_DEPLOY_USE_COMMITTED_CONTRACTS:-0}" = "1" ]; then
    echo "[deploy] using committed contract artifacts"
  else
    echo "[deploy] syncing contract artifacts"
    ./scripts/sync-contract-artifacts.sh
  fi

  echo "[deploy] building browser runtime bundle"
  ./scripts/build-runtime.sh

  if [ "$BUILD_FRONTEND" = "1" ]; then
    DEPLOY_BUILD_NUMBER="$(date -u +%Y%m%d%H%M%S)"
    if git rev-parse --short HEAD >/dev/null 2>&1; then
      DEPLOY_BUILD_NUMBER="${DEPLOY_BUILD_NUMBER}-$(git rev-parse --short HEAD)"
    fi
    echo "[deploy] building frontend"
    echo "[deploy] frontend version $DEPLOY_BUILD_NUMBER"
    (
      cd frontend
      bun install --frozen-lockfile
      XLN_BUILD_NUMBER="$DEPLOY_BUILD_NUMBER" bun run build
    )
    build_hosted_wallet
  else
    echo "[deploy] skipping frontend build (--runtime-only)"
    if [ "$PRODUCTION" = "1" ] && { [ ! -s frontend/build/index.html ] || [ ! -s ui/dist/index.html ]; }; then
      echo "PRODUCTION_WEB_ARTIFACT_MISSING: run a web deploy before runtime-only" >&2
      exit 1
    fi
  fi

  if command -v pm2 >/dev/null 2>&1; then
    echo "[deploy] restarting pm2 service"
    if [ "$PRODUCTION" = "1" ]; then
      run_or_fail_deploy "the chain keys are missing" require_production_chain_mnemonic
      if [ "$RESET_PRODUCTION_MESH" != "1" ]; then
        run_or_fail_deploy "the Custody identity is unproven" prove_custody_identity
      fi
      run_or_fail_deploy "failed to enforce production host hygiene" ensure_production_host_hygiene
      run_or_fail_deploy "failed to configure production direct hub ports" ensure_production_direct_hub_ports
      run_or_fail_deploy "failed to configure the exchange site" ensure_production_bridge_site
      run_or_fail_deploy "failed to enforce nginx site consistency" ensure_production_nginx_site_consistency
      run_or_fail_deploy "failed to pause production explorer backend" pause_production_explorer_backend
      mkdir -p logs
      run_or_fail_deploy "the disk is too full to start again, the Custody identity is unproven, this stack did not end or another process holds one of its ports" end_production_stack 60

      export XLN_STATE_ROOT="${XLN_STATE_ROOT:-/var/lib/xln}"
      export XLN_JDB_ROOT="${XLN_JDB_ROOT:-$XLN_STATE_ROOT/jdb}"
      export XLN_RDB_ROOT="${XLN_RDB_ROOT:-$XLN_STATE_ROOT/rdb}"
      install -d -m 700 "$XLN_STATE_ROOT" "$XLN_JDB_ROOT" "$XLN_RDB_ROOT"

      chmod -R go-rwx "$XLN_STATE_ROOT"

      if [ "$RESET_PRODUCTION_MESH" = "1" ]; then
        export XLN_MESH_PRESERVE_STATE_ON_RESET=1
        echo "[deploy] resetting production anvil + runtime + chain-bound watchtower state"
        # A running Anvil writes its state every minute and would bring the old chain back.
        run_or_fail_deploy "PM2 still runs the primary chain" end_pm2_process anvil
        run_or_fail_deploy "PM2 still runs the secondary chain" end_pm2_process anvil2
        run_or_fail_deploy "another process holds a chain port" xln_wait_ports_released deploy 60 "${PRODUCTION_CHAIN_PORTS[@]}"
        name_reset_state "$XLN_RDB_ROOT" "$XLN_JDB_ROOT"
        rm -rf "${RESET_STATE[@]}"
        install -d -m 700 "$XLN_RDB_ROOT/core"
        rm -f "$XLN_RDB_ROOT/core/.mesh-reset-once" "$XLN_RDB_ROOT/core/.mesh-reset-once.claimed"
        install -m 600 /dev/null "$XLN_RDB_ROOT/core/.mesh-reset-once"
        run_or_fail_deploy "failed to create the chain keys" create_production_chain_mnemonic
        # Asked again now that the space is really free. The new keys and the marker exist by now, so after a refusal here
        # an ordinary rollout finishes this reset and never starts new chains with the keys of the old ones.
        run_or_fail_deploy "the disk is too full to start again, even without the old stores" xln_require_free_disk deploy / "$XLN_RDB_ROOT" "$XLN_JDB_ROOT"
        start_production_anvil anvil scripts/operations/start-anvil.sh
        start_production_anvil anvil2 scripts/operations/start-anvil2.sh
      else
        export XLN_MESH_PRESERVE_STATE_ON_RESET=1
        echo "[deploy] restarting production services without resetting anvil/runtime state"
        if ! wait_for_rpc_chain "http://127.0.0.1:8545" "0x7a69"; then
          pm2 delete anvil >/dev/null 2>&1 || true
          start_production_anvil anvil scripts/operations/start-anvil.sh
        fi
        if ! wait_for_rpc_chain "http://127.0.0.1:8546" "0x7a6a"; then
          pm2 delete anvil2 >/dev/null 2>&1 || true
          start_production_anvil anvil2 scripts/operations/start-anvil2.sh
        fi
      fi
      run_or_fail_deploy "failed to disable primary Anvil memory-triggered restart" \
        ensure_production_anvil_memory_restart_disabled anvil scripts/operations/start-anvil.sh
      run_or_fail_deploy "failed to disable secondary Anvil memory-triggered restart" \
        ensure_production_anvil_memory_restart_disabled anvil2 scripts/operations/start-anvil2.sh
      if ! wait_for_rpc_chain "http://127.0.0.1:8545" "0x7a69"; then
        fail_deploy_with_debug "anvil did not become ready on :8545"
      fi
      if ! wait_for_rpc_chain "http://127.0.0.1:8546" "0x7a6a"; then
        fail_deploy_with_debug "anvil2 did not become ready on :8546"
      fi
      run_or_fail_deploy "unsafe Anvil PM2 supervision" bun scripts/operations/check-anvil-supervision.ts
      run_or_fail_deploy "primary Anvil did not persist a valid checkpoint" wait_for_anvil_state_checkpoint "$XLN_JDB_ROOT/anvil-state.json"
      run_or_fail_deploy "secondary Anvil did not persist a valid checkpoint" wait_for_anvil_state_checkpoint "$XLN_JDB_ROOT/anvil2-state.json"

      # Our own testnet has simulated coin networks. A real gateway would listen on this socket instead.
      # A killed market maker keeps its lease for 15 s. Without the delay PM2 spends its restarts before that.
      export BRIDGE_NATIVE_ASSETS=BTC,SOL,XRP,ZEC,DOGE,XMR,ADA,XLM,BCH,NEAR,LTC,TRX
      export BRIDGE_NATIVE_SOCKET="$XLN_RDB_ROOT/custody/prod/coins.sock"
      run_or_fail_deploy "failed to start xln-test-coins via pm2" pm2 start scripts/operations/start-test-coins.sh --name xln-test-coins --interpreter bash --max-memory-restart 512M --restart-delay 5000

      export XLN_PROD_DEPLOY_STARTED_AT_MS="$(bun -e 'console.log(Date.now())')"
      start_xln_server
      start_xln_watchtower
      if ! wait_for_watchtower; then
        fail_deploy_with_debug "official watchtower did not become healthy"
      fi
      if ! wait_for_main_stack; then
        fail_deploy_with_debug "main XLN stack did not become healthy"
      fi
      if ! wait_for_custody; then
        fail_deploy_with_debug "custody endpoints did not become healthy"
      fi
      if ! wait_for_public_direct_mesh; then
        fail_deploy_with_debug "public direct ws mesh did not become reachable"
      fi
      if ! wait_for_public_production_stack; then
        fail_deploy_with_debug "public production stack did not become healthy"
      fi
      keep_two_testnet_releases
    else
      # Recreate from the wrapper on every non-fresh deploy. Restarting the existing PM2
      # entry can preserve an old direct command/env and silently drop wrapper defaults.
      run_or_fail_deploy "the disk is too full to start again" xln_require_free_disk deploy /
      run_or_fail_deploy "PM2 still runs xln-server" end_pm2_process xln-server
      start_xln_server
    fi
    pm2 save
  else
    echo "[deploy] pm2 not found; build completed but process restart was skipped"
  fi
}

if [ "$MAINNET_ROLLBACK" = "1" ]; then
  # Everything the host needs is already there, so neither this checkout nor GitHub can hold the way back up.
  mainnet_release="$(run_mainnet_host "" | sed -n -e 'w /dev/stderr' -e 's/^DEPLOY_MAINNET_RELEASE //p')"
  IFS=' ' read -r EXPECTED_DEPLOY_SHA MAINNET_RECORD_SHA256 MAINNET_ORIGIN <<< "$mainnet_release"
  prove_mainnet_origin
  exit 0
fi

if [ -n "$REMOTE_HOST" ]; then
  ensure_clean_worktree_for_remote_deploy

  EXPECTED_DEPLOY_SHA="$(git rev-parse --verify 'HEAD^{commit}')"
  if ! [[ "$EXPECTED_DEPLOY_SHA" =~ ^[0-9a-f]{40}$ ]]; then
    echo "REMOTE_DEPLOY_HEAD_INVALID:$EXPECTED_DEPLOY_SHA" >&2
    exit 1
  fi

  require_green_candidate
  if [ "$MAINNET" = "1" ]; then
    upload_mainnet_inputs
    # Without it a wallet on another domain would send its recovery bundles to the testnet tower.
    export VITE_XLN_WATCHTOWER_URL="$MAINNET_ORIGIN"
  fi
  remote_frontend_archive=""
  if [ "$BUILD_FRONTEND" = "1" ]; then
    build_remote_frontend_archive
    require_green_candidate
    remote_frontend_archive="/tmp/$(basename "$PREBUILT_FRONTEND_ARCHIVE")"
    echo "[deploy] uploading prebuilt frontend to $REMOTE_HOST"
    scp "$PREBUILT_FRONTEND_ARCHIVE" "$REMOTE_HOST:$remote_frontend_archive"
  fi
  if [ "$MAINNET" = "1" ]; then
    require_green_candidate
    run_mainnet_host "$EXPECTED_DEPLOY_SHA"
    prove_mainnet_origin
    exit 0
  fi
  # Hosts keep the packageManager Bun beside an older system Bun; put it first
  # so the remote start guards and PM2 children run the pinned release.
  pinned_bun="$(bun -p 'require(process.argv[1]).packageManager' "$REPO_ROOT/package.json")"
  if ! [[ "$pinned_bun" =~ ^bun@[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "DEPLOY_PINNED_BUN_INVALID:$pinned_bun" >&2
    exit 1
  fi
  # The checkout and the web files change before the host runs its own script; a full disk must refuse before that.
  # A reset may be what frees the disk, so the host asks for it before it ends the stack: see end_production_stack.
  remote_disk_check=""
  if [ "$FRONTEND_ONLY" = "0" ] && [ "$RPC_PROXY_ONLY" = "0" ] && [ "$RESET_PRODUCTION_MESH" = "0" ]; then
    remote_disk_check="$(declare -f xln_require_free_disk)
xln_require_free_disk deploy /"
  fi
  # The same preservation guard runs in real-Git regression fixtures. Inline its
  # current bytes because the remote checkout still contains the previous release.
  remote_cmd="set -e; XLN_DIR=\"\"; if [ -d /root/xln ]; then XLN_DIR=/root/xln; elif [ -d \"\$HOME/xln\" ]; then XLN_DIR=\"\$HOME/xln\"; else echo 'REMOTE_DEPLOY_CHECKOUT_MISSING' >&2; exit 1; fi; cd \"\$XLN_DIR\"; PATH=\"\$PATH:\$HOME/.bun/bin\"; XLN_PINNED_BUN_DIR=\"\$HOME/.local/share/xln/toolchains/bun-${pinned_bun#bun@}\"; if [ -x \"\$XLN_PINNED_BUN_DIR/bun\" ]; then PATH=\"\$XLN_PINNED_BUN_DIR:\$PATH\"; fi; EXPECTED_DEPLOY_SHA='$EXPECTED_DEPLOY_SHA'; ALLOW_ANCESTOR_ROLLBACK='$ALLOW_ANCESTOR_ROLLBACK';
$(declare -f refuse_mainnet_host)
refuse_mainnet_host
$remote_disk_check
KEEP_CHAINS=$((1 - RESET_PRODUCTION_MESH))
$(cat "$SCRIPT_DIR/prepare-remote-main.sh")
EXTRA_ROLLBACK_ARG=''
if [ \"\$ALLOW_ANCESTOR_ROLLBACK\" = 1 ] && grep -q -- --allow-ancestor-rollback scripts/deployment/deploy-platform.sh; then EXTRA_ROLLBACK_ARG=--allow-ancestor-rollback; fi
"
  if [ -n "$remote_frontend_archive" ]; then
    remote_cmd="$remote_cmd bash scripts/deployment/web-artifacts.sh install '$remote_frontend_archive'; rm -f '$remote_frontend_archive';"
  fi
  if [ "$RPC_PROXY_ONLY" = "1" ]; then
    if [ "$ALLOW_ANCESTOR_ROLLBACK" = "1" ]; then
      remote_cmd="$remote_cmd ./scripts/deployment/deploy-platform.sh --rpc-proxy-only --production \${EXTRA_ROLLBACK_ARG:+\"\$EXTRA_ROLLBACK_ARG\"};"
    else
      remote_cmd="$remote_cmd ./scripts/deployment/deploy-platform.sh --rpc-proxy-only --production;"
    fi
  elif [ "$FRONTEND_ONLY" = "1" ]; then
    if [ "$PRODUCTION" = "1" ]; then
      if [ "$ALLOW_ANCESTOR_ROLLBACK" = "1" ]; then
        remote_cmd="$remote_cmd ./scripts/deployment/deploy-platform.sh --rpc-proxy-only --production \${EXTRA_ROLLBACK_ARG:+\"\$EXTRA_ROLLBACK_ARG\"};"
      else
        remote_cmd="$remote_cmd ./scripts/deployment/deploy-platform.sh --rpc-proxy-only --production;"
      fi
    fi
    remote_cmd="$remote_cmd test -s frontend/build/index.html; test -s ui/dist/index.html; echo '[deploy] web artifact installed without runtime restart';"
  else
    remote_cmd="$remote_cmd XLN_DEPLOY_USE_COMMITTED_CONTRACTS=1 ./scripts/deployment/deploy-platform.sh --runtime-only"
    if [ "$FRESH" = "1" ]; then
      remote_cmd="$remote_cmd --fresh"
    fi
    if [ "$PRODUCTION" = "1" ]; then
      remote_cmd="$remote_cmd --production"
    fi
    if [ "$RESET_PRODUCTION_MESH" = "1" ]; then
      remote_cmd="$remote_cmd --reset-mesh"
    else
      remote_cmd="$remote_cmd --code-only"
    fi
    if [ "$ALLOW_ANCESTOR_ROLLBACK" = "1" ]; then
      remote_cmd="$remote_cmd \${EXTRA_ROLLBACK_ARG:+\"\$EXTRA_ROLLBACK_ARG\"}"
    fi
  fi

  require_green_candidate
  echo "[deploy] running remote deploy on $REMOTE_HOST"
  ssh "$REMOTE_HOST" "$remote_cmd"
  if [ "$PRODUCTION" = "1" ] && [ "$FRONTEND_ONLY" = "0" ] && [ "$RPC_PROXY_ONLY" = "0" ]; then
    XLN_EXPECTED_GIT_HEAD="$EXPECTED_DEPLOY_SHA" XLN_EXPECTED_CODE_HASH="$EXPECTED_DEPLOY_SHA" \
      XLN_REQUIRE_SOURCE_MATCH=1 XLN_REQUIRE_CLEAN_SOURCE=1 bun run prod:health:capped-testnet
  fi
  exit 0
fi

if [ "$PRODUCTION" = "1" ]; then
  refuse_runtime_seeds_in_environment || exit 1
  EXPECTED_DEPLOY_SHA="$(git rev-parse --verify 'HEAD^{commit}')"
  require_green_candidate
fi

if [ "$RPC_PROXY_ONLY" = "1" ]; then
  configure_production_rpc_proxy
  exit 0
fi

if [ "$PRODUCTION" = "1" ] && [ "$BUILD_FRONTEND" = "1" ] && [ "${XLN_ALLOW_IN_PLACE_PRODUCTION_FRONTEND_BUILD:-0}" != "1" ]; then
  echo "PRODUCTION_FRONTEND_BUILD_FORBIDDEN: deploy from another host with --remote" >&2
  exit 1
fi

run_local_deploy
