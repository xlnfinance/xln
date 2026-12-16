# J watcher restart baseline

Two read-only trials ran on independent copies of one checkpoint and WAL cut for
Hosted, Hub and Market Maker. Both authenticated **137,543 role/chain
blocks** through the same two fixed comparison blocks, including **135,667
repeated** and **1,876 new**. The last milestone took **3,303.027 s** and
**3,315.891 s**, a spread of **12.864 s**. Live Runtime replay took
**261–1,276 ms**. The second trial ended at the fixed comparison milestone
after the terminal Hub failure in the first trial. Both launches used the
verified 134-file candidate over `66ab63da35948488a2f7ebcc3783c8c8dc542d5d`.
The gateway was read-only and public submissions were zero in both trials.
[Archived baseline.json](receipt-reuse.md#local-report-archive)

## Fixed comparison

- Sepolia `12297440`, `0x84b58e839ee1df28a2361f03b50eb790ac9710d717cb4c72ec8350d61a72a696`.
- Arbitrum Sepolia `336105775`, `0x70bb18b6dc436d4b0d40a23968d7715535764240ae1fbdf55427acd962ef46f6`.

Each hash matched on the bound current and historical routes before both runs
and again after authentication. Counts are by role and chain. The repeated
portion ends at the contiguous scan recovered from the input WAL. Times start at
the launcher and end at the first verified range containing the milestone. They
include launcher preflight and shared RPC load. A range can span the saved scan
boundary.

| Role   | Chain            |   Certified |  Saved scan | Repeated | New to comparison | Trial 1, saved / fixed (s) | Trial 2, saved / fixed (s) |
| ------ | ---------------- | ----------: | ----------: | -------: | ----------------: | -------------------------: | -------------------------: |
| Hosted | Sepolia          |  12,296,054 |  12,297,359 |    1,305 |                81 |      3,078.204 / 3,303.027 |      3,078.406 / 3,303.281 |
| Hosted | Arbitrum Sepolia | 336,048,695 | 336,105,263 |   56,568 |               512 |      2,736.511 / 2,750.076 |      2,716.297 / 2,734.307 |
| Hub    | Sepolia          |  12,296,950 |  12,297,408 |      458 |                32 |      1,114.969 / 1,189.913 |      1,140.890 / 1,215.729 |
| Hub    | Arbitrum Sepolia | 336,086,263 | 336,105,191 |   18,928 |               584 |      1,020.017 / 1,069.526 |      1,031.486 / 1,089.964 |
| MM     | Sepolia          |  12,296,039 |  12,297,342 |    1,303 |                98 |      3,053.353 / 3,278.086 |      3,091.011 / 3,315.891 |
| MM     | Arbitrum Sepolia | 336,048,101 | 336,105,206 |   57,105 |               569 |      2,763.525 / 2,786.071 |      2,698.267 / 2,720.789 |

The small new suffix is the common comparison interval chosen for this experiment.
The live startup targets, authenticated target milestones, readiness events and
last verified heights are recorded separately for each run. Hub and MM emit one
J-readiness event for both chains. The Market Maker's Arbitrum startup
target in trial 2 was 336,154,493.

## Cursor and market readiness

Replay of an independent read-only copy found one eligible Entity signer per
role and chain. All six had a contiguous empty suffix above certification with
zero pending J event blocks in range. The data in the WAL therefore supported
the observed gap with no pending J event in the restored history. In-flight
consensus state from before shutdown is outside this WAL inspection. The exact
signer IDs and heights are in `sourceSignerState`.
[Readiness checks](../../../core/jurisdiction/adapter/operations/backlog-drain-status.ts#L101)

In trial 1, Hub reached both live J targets and then halted while proposing the
source Pull close. The first fatal was `CROSS_J_PULL_CLOSE_PROPOSAL_FAILED` at
**4,194.243 s**. Account proposal validation reported
`Cross-j source close deadline exceeded` and discarded the proposal before
commit. Hosted and MM were still scanning toward their live heads at shutdown.
Trial 2 stopped after confirming the last fixed comparison block and rechecking
both pins. Its remaining readiness milestones are recorded with their last
verified heights. An earlier run on the same initial cut observed market
readiness in **3,409.099 s** with earlier live targets.
The measurement host retains that earlier result in
`docs/evidence/usdc-metamask-ticket13/redeploy-13-02-accounts-ready-source-fee-blocker.json`.

## RPC evidence

The loopback-only trace associates each gateway request with its Runtime role
and each external HTTP attempt with its gateway request. The JSON separates HTTP
attempts, JSON-RPC items, response status and exact-shaped attempts after a
failed transport. HyperSync pages are counted as HTTP and inherit the enclosing
range. Calls without height attribution and batches spanning the boundary have
their own buckets. Upstream service timings end at response headers. A JSON-RPC
error in an HTTP 200 response is outside the HTTP status counter.

Hosted Sepolia receipt batches for repeated blocks had median end-to-end gateway
response times of **32.32 s** and **32.70 s**, with 80 completed samples per
trial. In each trial, 2,874 distinct role/height pairs for repeated Sepolia
receipts referred to 1,297 distinct heights across the three roles. A paired
experiment can measure whether sharing complete receipt sets by block hash
reduces this repeated work while retaining both fresh canonical header passes
and receipt validation. The market-readiness halt occurred in Account proposal
validation.

## Baseline records

The [local archive](receipt-reuse.md#local-report-archive) holds `baseline.json`
and `historical-counters.json`. Both trials used run ID
`1e6c44e4-f0c6-46fe-976c-8e464fcb1041`. The SHA-256 of the historical
publication journal before and after the baseline was
`d41f58e9be6b11551a7dda5aa19298e05c73ad855f30f5935cd6c1ff4818cea2`.
The [recount](receipt-reuse.md#attribution-and-safety-checks) verified these
log digests before the temporary logs expired.

| Trial | Log               | SHA-256                                                            |
| ----- | ----------------- | ------------------------------------------------------------------ |
| 1     | `gateway.log`     | `4f8d55fa99b48e312b66d3a0b705bd185799aec0a1d08aff0c55b75e8561e0bf` |
| 1     | `arb-archive.log` | `9cecfd97d05d0dd663d89eb2d5e1c63177b0e13ce39ec97ef0935a5e0075351e` |
| 2     | `gateway.log`     | `d3a402ea8c531e719c8e1eceae0c22184268b2f019149a170d420161a13156f0` |
| 2     | `arb-archive.log` | `78d56ca3170e1fb90add1d41130b8a4c01682b0e2d8d80fbc13ed095f36bbacf` |

## Reproduction on the measurement host

The commands below record the original baseline. The temporary preparation
launcher is no longer available. For the recovered cut, use the
[ticket 04 procedure](receipt-reuse.md#reproduction-on-the-measurement-host).

The command exercised the existing Hosted server, Hub and MM launchers, the
read-only gateway and the bound historical RPC routes. The immutable store
source and digest per role are in the JSON evidence. The private snapshot,
operator vaults and retained measurement scripts live on the measurement host.
Use `prepare.py` with `trace.ts` in a fresh private directory when making new
working copies. Each trial starts from the immutable cut before opening its own
stores. The local script hashes and original run directories are recorded in the
JSON evidence.

```sh
measured_root=/private/tmp/xln-jwatch-01.XPyBQbkn
probe_root=$(mktemp -d /private/tmp/xln-jwatch-01-rerun.XXXXXXXX)
cp -p "$measured_root/prepare.py" "$measured_root/trace.ts" "$measured_root/check-pins.mts" "$probe_root/"
python3 "$probe_root/prepare.py"
funding_record=docs/evidence/usdc-metamask-ticket13/redeploy-13-02-funding-renewed-executed.json
bun run stand:status
bun run stand:run --reason 'J watcher restart 01 trial 1 read-only' \
  --timeout-ms 7200000 -- bun --no-env-file "$probe_root/trial-1/run.mts" \
  --run "$funding_record"
bun run stand:status
bun run stand:run --reason 'J watcher restart 01 trial 2 read-only' \
  --timeout-ms 7200000 -- bun --no-env-file "$probe_root/trial-2/run.mts" \
  --run "$funding_record"
```

Run the trials sequentially. In this measurement, the first trial was stopped
after the Hub fatal and the second after all six lanes crossed the fixed blocks.
Run `check-pins.mts` against the leased gateway before stopping the comparison
trial. The previous section defines the timing boundaries.

[Ticket 01](../../../.scratch/j-watcher-restart-catch-up/issues/01-measure-restart-catch-up.md)

## Receipt reuse on the original WAL

[Ticket 04 measurements and reproduction](receipt-reuse.md) compare two
Control, two Cold and two Warm launches on the same candidate. The last
fixed comparison took 3,336.119 s, 2,850.063 s and 2,907.333 s on average.
Warm reduced HTTP attempts by 39.73% to individual targets and by 16.23%
to the final target. Arbitrum header pacing governed the cache runs.
The [historical recount](receipt-reuse.md#attribution-and-safety-checks)
covers the original baseline. The [local report archive](receipt-reuse.md#local-report-archive)
includes the six trial records, closed seed inventory and measurement scripts.

## Verified empty ranges on a repeated restart

[Ticket 05 measurements and reproduction](empty-ranges.md) cover the first
authentication of a copy of the 13-03 stores and four subsequent starts
from a common refreshed cut. Resuming at the first unread block skipped
231,552 of 237,952 heights. The mean time to the last fixed target fell
from 1,347.6 s to 77.1 s. The runs stopped before market readiness.
