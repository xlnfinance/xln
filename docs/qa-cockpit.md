# qa cockpit

QA tooling browses development evidence: run history, per-run artifacts, screenshots,
performance measurements and failure triage. All execution belongs to the development
stand. The financial production servers do not mount `/api/qa/*`.

## Short local runs

Open `/tools` for network status, health, QA recordings and review history. The default
`/qa` view reads local diagnostic JSON and plays local WebM or MP4 video. It makes no QA API
requests. The existing `/qa?view=cockpit`, `/qa/hlt` and `/runs` controls need a separate QA API.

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

The command prints the temporary work directory and stores a compact JSON recording
in `.logs/qa/hlt/probes/`. Keep the work directory private. It includes synthetic test
material for replay. Only the compact recording belongs in the viewer.

Run `bun run qa:recordings` and open [the local dashboard](http://127.0.0.1:4183/qa)
to load up to 50 recent recordings. Use Refresh after a run. The local reader is enabled
only on the explicit loopback development server. Normal builds use file selection.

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

## Where

- Recordings and cockpit route: `frontend/src/routes/qa/+page.svelte`
- Run drill-down: `frontend/src/routes/runs/+page.svelte` (QA API required)
- API client: `frontend/src/lib/qa/apiClient.ts`
- Local recordings use `core/qa/hlt/probe-record.ts`. The E2E data model, database and scanners live in `core/qa/report.ts`.

## Storage layout

Defined in `core/qa/report.ts`. Roots derive from `QA_EVIDENCE_ROOT` (default `./.logs`; prod = `/root/xln-qa-evidence`, set by `scripts/operations/start-server.sh` via checkout-path detection so it lives **outside** the git checkout that `bun run deploy` hard-resets):

- `QA_LOGS_ROOT` = `$QA_EVIDENCE_ROOT/e2e-parallel/<runId>/` — per-run artifacts (videos, traces, shard logs, screenshots)
- `QA_HISTORY_DB_PATH` = `$QA_EVIDENCE_ROOT/qa-history.sqlite` — the run index behind the runs list
- `QA_STORY_SCREENSHOTS_ROOT` = `tests/e2e/screenshots/` — curated UI gallery, **tracked in git**, ships with the code deploy (not via the evidence upload)

## API surface (`/api/qa/*`)

`runs` (history list) · `run` + `run/perf` (one run detail + perf) · `artifact?runId=&path=` (serves a file from a run dir; videos/traces/logs) · `stories` + `story-image?source=&path=` (gallery: `e2e-screenshots` from the tracked root, `qa-run` from run dirs) · `catalog` · `history` (+ `history/backfill`) · `retention` · `restart` / `restart/abort` / `restart-audit` (admin). These describe the standalone tooling handler, not endpoints on the financial host.

When a dedicated QA handler is hosted, read-only routes and authenticated maintenance
follow `core/qa/api.ts`. It is intentionally absent from financial production startup.
Only mutating maintenance actions require `XLN_QA_ADMIN_TOKEN`; supplying an invalid
token fails instead of silently downgrading access.

## UI sections

Evidence Summary · Evidence Playlist + Artifacts Below Playback · Application Screens (curated gallery) · All Test Surfaces · Deterministic Scenarios · Canonical Ledger · Failure Inbox (triage by failure class) · Browser Health · Benchmarks · Maintenance (backfill / retention / restart).

## Generate + publish evidence

1. Run e2e locally to produce artifacts under `.logs/e2e-parallel/<runId>/` and append to the history DB:
   - `bun run test:e2e:full` (full suite, `video=retain-on-failure`)
   - `bun run test:e2e:release` (release gate)
   - For green-pass videos use `--video=on` (passing tests retain no video under `retain-on-failure`).
2. Publish to prod, decoupled from code deploy:
   - `bun run deploy:qa` (latest run + history DB), or `deploy:qa --run <id>` / `--latest N` / `--db-only` / `--dry-run`
   - Script: `scripts/deployment/deploy-qa-evidence.sh` (rsync over ssh to `/root/xln-qa-evidence`).

## Notes

- Evidence survives `bun run deploy:fresh` because the prod root is outside the `/root/xln` checkout.
- Curated screenshots deploy with code; videos/run artifacts deploy with `deploy:qa`.
- Videos exist only for **failed** runs under `retain-on-failure`.
