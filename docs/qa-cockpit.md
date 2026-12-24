# qa cockpit

`/qa` is the control panel of the browser tests. The left side lists what a person does with
xln, grouped by purpose, with the last result. The right side shows the chosen flow as a
sequence of steps.

Each step has one sentence about what the person does, its start and duration, the pictures at
its end and what the machines committed meanwhile. Runtime, Entity, Account and chain lines
open into the raw facts. A failed step opens by itself with the error, the last picture and
the browser console. Arrow keys move through the steps and the video follows them.

## Run

`bun run qa` serves [the page](http://127.0.0.1:4183/qa) on loopback with its buttons: Run for
a flow, a group or everything, Run and watch for a visible browser, and Stop. The same from a terminal:

```
bun run qa:flow pay
bun run qa:flow payments
bun run qa:flow all
```

Runs go one at a time through the [stand lock](stand-ownership.md) and wait for other work on the
machine. Run and watch needs a desktop session. A stopped run leaves the previous evidence in place.
A failure here does not enter `.logs/qa/selective-reruns.json`, so it cannot block a release run,
and a pass here does not clear that ledger.

## Boundary

Only `bun run qa`, `bun run qa:flow` and `bun run qa:walk` can start tests. The page server accepts requests
from its own page on `127.0.0.1` and nothing else. A build contains neither the buttons nor the server,
and the financial production servers have no endpoint that starts, stops or changes a test.
They only hand out recorded files under `/qa-evidence/`. They do not mount `/api/qa/*`.

`bun run deploy:qa` uploads the recorded flows to `/root/xln-qa-evidence/qa/flows`, outside the
checkout that a deploy resets. `deploy:qa:dry` lists the files.

`qa:walk` runs one flow, `live-walk`, against a hosted wallet. The testnet server starts it
[every hour](deployment/ops-runbook.md#hourly-walk-through-the-hosted-wallet) and writes the record itself.
An upload leaves that record alone, and the page shows the newer one of the two.

## Credentials

A spec that contains `video: 'off'` is never recorded. The page shows its steps, times and result, and
says why there are no pictures. Machine lines, console text, error text and the run output are left out too.
The control reads the spec itself and compares it with the files on disk. If such a test left a picture,
the run fails and its recording is deleted. Use the switch in every spec that shows a real or reusable secret.

## Add a flow

Flows live in `core/qa/flow/catalog.ts`, each with the specs that prove it. `check:e2e-categories`
fails when a browser spec is in no flow, a listed test does not exist or a title was forgotten.
Every flow also needs three to six plain sentences: what the person does, what xln does in answer,
what is signed or saved and when the chain is touched. The page shows them above the recording.

A spec gets recorded without extra code. Specs in `ui/tests/` import `test` from `./test`, specs in
`tests/` from `tests/global-setup.mts`. Start each step with a plain sentence:

```ts
await flowStep('Enter the amount and confirm the payment');
```

A step lasts until the next sentence. `test.step` starts one too. The recorder is off unless the
control sets `XLN_FLOW_DIR`, so release gates run without it. Machine lines need a build with
diagnostics. The plain release build has none, and those flows show pictures only.

| Path | Purpose |
| --- | --- |
| `core/qa/flow/catalog.ts` | Flows and their specs |
| `core/qa/flow/control.ts` | Queue, commands and evidence of a run |
| `core/qa/flow/serve.ts` | Loopback endpoints of the page |
| `scripts/qa/live-walk.ts` | One walk through a hosted wallet and its record `walk.json` |
| `tests/utils/flow/recorder.mts` | Recording of steps, pictures, videos and machines |
| `.logs/qa/flows/index.json` | Newest run of each flow |
| `.logs/qa/flows/runs/<id>/` | `run.json` with its pictures and videos |

The release runner keeps its own history in `.logs/qa-history.sqlite` for performance
comparison. Its data model is `core/qa/report.ts`. The page does not read it.

## Load tests

`/qa/load` shows short Rust load recordings. On the local server it reads the last 50 from
`.logs/qa/hlt/probes/`. In a build it opens JSON files chosen by the reader.

With a fresh release build of `rscore/target/release/xlnrs`, run `bun run qa:probe 2`.
Use `bun run qa:probe 4` to exercise the 32-offer window. Each run uses a fresh local
database, 10 orders per wallet per second and eight Rust workers.

| Command | Wallets | Wallets per worker (max) | Offer window | Expected swaps |
| --- | ---: | ---: | ---: | ---: |
| `bun run qa:probe 2` | 1,200 | 67 | 450 ms | 12,000 |
| `bun run qa:probe 4` | 1,200 | 67 | 450 ms | 24,000 |
| `bun run qa:probe 4 --throughput` | 2,000 | 100 | 850 ms | 40,000 |

The throughput preset spreads 2,000 wallets over 10 processes. At 10 orders per
second the first 850 ms window normally groups nine orders. After settlement
the remaining 31 fit within the 32-offer limit. A late ACK can still exhaust
the window. Count failed runs and compare repetitions of the same preset.

The command prints the temporary work directory. Keep it private: it includes synthetic test
material for replay. Only the compact recording belongs in the viewer.

The chart shows cumulative hub matches. Only a completed receipt supplies the final
bilateral count. The average includes drain and readback, with a floor of the offered
window. Telemetry for probes uses a 100 ms interval. The 20-second release run still
uses 1,000 ms. Short runs and offline replays cannot qualify as release TPS.

Use `bun run qa:probe:parity 4 --throughput` for one fresh probe followed by
TypeScript and Rust replays at 1, 4 and 8 workers. For the smallest workload
use `bun run qa:probe:parity 2`. All six replays use the same captured frames.
Worker trials run sequentially, outside the live timer. Only a successful
comparison prints `HLT_PROBE_PARITY_OK` with the frame count, the number of
settled swaps and the local report path. Keep the stand private.

For manual comparison, pass `--probe` first to the native WAL fixture
`replay.ts` and `compare.ts` in `core/__tests__/fixtures/hlt/parity/native-wal/`.
Use the same probe directory for every replay. The comparator consumes six paths in
order, TypeScript W1/W4/W8 followed by Rust W1/W4/W8. It rejects mixed modes.

## Local package verification

Run `bun run release:launcher:pack --local-smoke` under the stand lock, with
port 8080 free and dependencies installed. The smoke test installs the archive
offline, starts the dev daemon, writes a command, checks recovery after restart
and opens an isolated second dev store. The first RPC connection must succeed
as soon as the daemon reports readiness. The distribution workflow uses
`release:launcher:verify` to cover both the public testnet and dev mode.
