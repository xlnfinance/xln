#!/usr/bin/env bash
# Run from the isolated Linux working directory containing the four Bun bundles.
set -euo pipefail
umask 077
: "${XLNC_BESU_BIN:?}" "${JAVA_HOME:?}"
[[ $# == 2 && ($1 == day || $1 == smoke) ]] || { echo "Usage: bash ./day.sh <day|smoke> <fresh-directory>" >&2; exit 2; }
(( BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 501 )) || { echo "Bash 5.1+ required" >&2; exit 2; }
mode=$1
shift
mkdir -m 700 -- "$1"
dir=$(cd -- "$1" && pwd -P)
nodes=()
loader='' active=''
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$dir/day.log"; }

# Monitor the long sleep and every command for premature validator or loader exit.
stage() {
  local ended pid status=0
  for pid in "${nodes[@]}" ${loader:+"$loader"}; do kill -0 "$pid" || return 1; done
  "$@" &
  active=$!
  wait -n -p ended "$active" "${nodes[@]}" ${loader:+"$loader"} || status=$?
  [[ ${ended:-} == "$active" ]] || { echo "XLNC_WORKER_EXIT:${ended:-unknown}" >&2; return 1; }
  active=''
  return "$status"
}

stop() {
  local kind=$1 limit=$((SECONDS + $2)) pid status
  shift 2
  kill -TERM "$@" 2>/dev/null || result=1
  for pid in "$@"; do
    while kill -0 "$pid" 2>/dev/null && (( SECONDS < limit )); do sleep 1; done
    if kill -0 "$pid" 2>/dev/null; then kill -KILL "$pid"; result=1; fi
    status=0
    wait "$pid" || status=$?
    [[ $status == 0 || ($kind == jvm && $status == 143) ]] || result=1
  done
}

cleanup() {
  result=$?
  trap - EXIT
  trap '' TERM INT HUP
  set +e
  [[ -n $active ]] && stop stage 20 "$active"
  # Keep validators alive until the last in-flight receipt is confirmed.
  [[ -n $loader ]] && stop loader "$((5 * period))" "$loader"
  (( ${#nodes[@]} )) && stop jvm 30 "${nodes[@]}"
  df -Pk -- "$dir" >"$dir/filesystem-end.txt" || result=1
  du -sk -- "$dir" | tee "$dir/disk-kib.txt" || result=1
  log "XLNC_DAY_EXIT:$result" || result=1
  exit "$result"
}
trap cleanup EXIT
trap 'exit 143' TERM HUP
trap 'exit 130' INT

# Readiness only. The observer independently checks the pinned identities, quorum and state.
wait_blocks() {
  stage timeout -k 5 "$2" bun --no-env-file -e '
    const [phase, root, count] = Bun.argv.slice(-3);
    // Two extra slots cover the maximum permitted staleness at the previous shutdown.
    const floor = phase === "day" ? (await Bun.file(root + "/anchor.json").json()).tip.number + Number(count) + 2 : 1;
    const read = tag => Promise.all([19451,19452,19453,19454].map(async port => {
      const res = await fetch("http://127.0.0.1:" + port, {
        method:"POST", redirect:"error", signal:AbortSignal.timeout(2500),
        headers:{"content-type":"application/json"},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method:"eth_getBlockByNumber",params:[tag,false]})
      });
      const body = await res.json();
      if (!res.ok || body.id !== 1 || body.error || !body.result) throw Error("XLNC_RPC_" + port);
      return body.result;
    }));
    for (;;) {
      try {
        const height = Math.min(...(await read("latest")).map(b => Number(b.number)));
        if (Number.isSafeInteger(height) && height >= floor) {
          if (phase === "warm") {
            let parent;
            for (const n of [height-1, height]) {
              const blocks = await read("0x" + n.toString(16));
              if (!blocks.every(b => Number(b.number) === n && b.hash === blocks[0].hash &&
                  /^0x[a-f0-9]{64}$/i.test(b.hash) && (!parent || b.parentHash === parent) &&
                  Number(b.gasLimit) === 10000000 && Number(b.gasUsed) === 5000000 &&
                  b.transactions.length === 1)) throw Error("XLNC_WAIT_TARGET_BLOCKS");
              parent = blocks[0].hash;
            }
          }
          console.log("XLNC_READY:" + phase + ":" + height);
          break;
        }
      } catch (err) { console.error(err.message); }
      await Bun.sleep(2000);
    }
  ' "$1" "$dir" "$day_blocks"
}

stage timeout -k 10 90 bun --no-env-file ./devnet.js init "$dir"
period=$(bun --no-env-file -e '
  const { blockperiodseconds } = (await Bun.file(Bun.argv.at(-1)).json()).config.qbft;
  if (blockperiodseconds !== 30) throw Error("XLNC_DAY_WRONG_GENESIS");
  console.log(blockperiodseconds);
' "$dir/network/genesis.json")
day_blocks=$((86400 / period))
df -Pk -- "$dir" >"$dir/filesystem-start.txt"
log "XLNC_VALIDATORS_START"
for i in 1 2 3 4; do
  bun --no-env-file ./devnet.js run "$dir" "$i" >"$dir/validator-$i.log" 2>&1 &
  nodes+=("$!")
done
wait_blocks start 120
# Allow time for sequential contract deployments, registry binding and final RPC checks.
stage timeout -k 10 "$((15 * period))" bun --no-env-file ./deploy.js "$dir" >"$dir/deploy.log" 2>&1
log "XLNC_LOAD_START"
bun --no-env-file ./load.js "$dir" "$((25 * 3600 / period))" target >"$dir/load.log" 2>&1 &
loader=$!
wait_blocks warm 180
stage bun --no-env-file ./catch-up.js anchor "$dir" >"$dir/anchor.json"
log "XLNC_OBSERVER_OFFLINE"
if [[ $mode == smoke ]]; then
  stage sleep "$((3 * period))"
  stage bun --no-env-file ./catch-up.js smoke "$dir" >"$dir/smoke.json"
  stage bun --no-env-file -e '
    const r = await Bun.file(Bun.argv.at(-1)).json();
    if (r.mode !== "smoke" || r.dailyWindow !== false || r.fullDay !== false || r.targetGasDay !== false ||
      !(r.backlog > 0 && r.load.meanGasUsedRatio === 0.5 && r.elapsedMs > 0 && r.elapsedMs <= 600000))
      throw Error("XLNC_SMOKE_INCOMPLETE");
    console.log(JSON.stringify(r));
  ' "$dir/smoke.json"
  exit 0
fi
stage sleep 86400
wait_blocks day 1080
log "XLNC_DAY_START"
stage bun --no-env-file ./catch-up.js day "$dir" >"$dir/day.json"
stage bun --no-env-file -e '
  const [period, file] = Bun.argv.slice(-2);
  const r = await Bun.file(file).json();
  if (r.blockPeriodSeconds !== Number(period) || r.mode !== "day" || r.targetGasDay !== true || r.fullDay !== true ||
      !(r.backlog >= 86400 / r.blockPeriodSeconds && r.offlineMs >= 86400000 && r.elapsedMs > 0 && r.elapsedMs <= 600000))
    throw Error("XLNC_DAY_INCOMPLETE");
  console.log(JSON.stringify(r));
  if (r.interval.onSchedule !== true) throw Error("XLNC_MISSED_DAY_SLOT:" + r.interval.seconds);
' "$period" "$dir/day.json"
