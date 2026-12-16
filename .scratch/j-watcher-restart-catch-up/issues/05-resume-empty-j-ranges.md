# 05: Resume the J watcher after a verified empty range

Type: implementation
Category: enhancement
Completed: yes
Status: ready-for-agent
Blocked by: 04

## What to build

After a restart, let the EVM watcher continue at the first unread block when
the restored checkpoint and WAL prove that it already authenticated a continuous
range with no events relevant to the same consumers. Keep the Entity-certified
height and financial permissions unchanged. Work in the existing watcher path
for Hosted, Hub and Market Maker (MM) on Ethereum Sepolia and Arbitrum Sepolia.
[Parent spec](../spec.md) · [Receipt cache measurements](04-measure-receipt-reuse.md)

The [controller](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-controller.ts#L52)
already reads local progress. Before this change, on the first [poll](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-poll.ts#L202),
rebuilding the in-memory dispute references brought that position back to the
common certified height. Simply removing the clamp can lose evidence needed by
a later dispute finalization. A saved block hash alone cannot establish which
logs were checked.

## Reference measurement

Run `7257936b-b728-4f9e-afa0-39cce788e18c` (13-03) used three original WALs.
The table shows the history restored before attempt 3 and its startup
targets. Count each height once per role and chain. The WAL frame numbers
identify the cut after attempt 2.

| Role   | WAL frame | Chain    |   Certified | Saved continuous | Startup target | Saved above certified |
| ------ | --------: | -------- | ----------: | ---------------: | -------------: | --------------------: |
| Hosted |       171 | Ethereum |  12,336,903 |       12,338,923 |     12,339,036 |                 2,020 |
| Hosted |       171 | Arbitrum | 337,677,679 |      337,739,119 |    337,757,258 |                61,440 |
| Hub    |       274 | Ethereum |  12,337,744 |       12,338,991 |     12,339,030 |                 1,247 |
| Hub    |       274 | Arbitrum | 337,710,754 |      337,756,309 |    337,757,036 |                45,555 |
| MM     |       203 | Ethereum |  12,336,906 |       12,338,922 |     12,339,030 |                 2,016 |
| MM     |       203 | Arbitrum | 337,677,799 |      337,741,799 |    337,757,031 |                64,000 |

Of 210,636 startup blocks, 176,483 overlapped the ranges seen in attempt 2.
Offline replay found 176,278 continuous saved heights above certification
(83.7% of the total). Their hash sequences matched after the successful
restart. All six intervals had zero local event blocks and no active disputes.
The other 205 repeated heights were absent from the saved ranges. Read them
again. The 83.7% is an upper bound on this cut's reusable coverage. Measure
actual eligibility and elapsed time independently.

The measurement host retains the cut in
`docs/evidence/usdc-metamask-ticket13/.tmp/accept-13-03/controller/before-03/`.
From that directory, `find . -type f | LC_ALL=C sort | xargs shasum -a 256 | shasum -a 256`
gave `6ad476335dcf9a538fe37ef2c97cd3bc7437dcdde1d6e9d3679df9019172d4fc`
over 153 files. The local reports `fresh-13-03-controller-stall.json` and
`fresh-13-03-controller.json` under `docs/evidence/usdc-metamask-ticket13/`
give the observed ranges and targets. Recompute saved heights from independent
copies of the cut. Keep the originals closed and private.

## Recovery rule

Let `C` be the common Entity-certified height for this watcher. Let `H` be
the minimum [continuous local height](../../../core/jurisdiction/adapter/watcher/observe/watcher-replica.ts#L153)
restored from durable history across its current signers. A sparse receipt can
raise `scannedThroughHeight` past a gap. [Live scan tips](../../../core/runtime/mempool/j-scan-carry.ts)
can disappear on a crash.

Limit reuse to `H > C` with the durable watcher cursor and all relevant
certified anchors at `C`. Allow a first range at `H + 1` only if the
following facts hold.

- The original authenticated observations cover every block in `(C, H]`
  for the same chain, contracts, signers and relevant event filters, including
  tracked owners and tokens. Establish coverage from existing evidence.
  An empty event map after pruning or a matching tip alone is insufficient.
- The [canonical audit](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-canonical.ts#L749)
  validates the authority evidence, certified anchors and local boundary.
  Bind the next range to the verified hash at `H` and respect the safe head.
- After asynchronous reads, recheck the signers, filters, heights and hashes
  before reporting progress, including when there is no new range to read.
  If anything changed, recompute coverage for the current consumers.
- The interval contains no relevant events, pending finality work or
  [dispute references](../../../core/jurisdiction/adapter/events/dispute/reference-state.ts)
  needed after restart. Preserve recovery for active disputes. A later
  `DisputeFinalized` may depend on bytes from an earlier `DisputeStarted`.

If coverage is uncertain or the interval is ineligible, use normal authenticated
reading from the required boundary. Keep integrity failures, availability
retries and reorg decisions distinct. Do not introduce a second durable cursor,
a header cache, a new signing rule or a new source of authority. If proving
coverage requires a protocol or storage change, document the exact missing
evidence and bring that decision to the owner.

## Acceptance criteria

- [x] Reproduce the current reread with the production watcher. For a proven
      empty interval, observe no historical range or receipt fetch inside
      `(C, H]` beyond required audit and parent checks. Verify the first new
      range begins at `H + 1`, including a relevant event at that height exactly
      once. Cover a restart already at the safe head.
- [x] Demonstrate that resuming local reads alone cannot advance the durable
      cursor, certify an Entity, clear a pending signature, authorize spending
      or bypass [readiness checks](../../../core/jurisdiction/adapter/operations/backlog-drain-status.ts#L170-L183).
      Resume normal certification on the next eligible Entity input.
- [x] Exercise an unsaved tail, sparse evidence, signers at different heights,
      changed filters and a relevant event inside the range. Import a lagging
      signer during the audit when `H` equals the safe head. Verify the new
      signer cannot inherit another signer's progress and the first missing
      block is read. Explain every excluded interval in the six reference rows.
- [x] Extend the [restart regression](../../../core/__tests__/jurisdiction/rpc/dispute-recovery-controller.test.ts#L99)
      to distinguish proven empty history from missing dispute evidence.
      Recover a start before a crash and a hash-only finalization afterwards.
      Match exact evidence and ordering. Missing or corrupt evidence must
      prevent premature progress.
- [x] Test a replaced local branch, a conflicting certified anchor, a change
      during the second header pass and cancellation. Preserve the existing
      rewind and fail-stop boundaries. Keep [both fresh header observations](../../../core/jurisdiction/adapter/receipt/reader.ts#L468),
      parent linkage and receipt proofs for every range read, including cache hits.
- [x] Compare baseline and candidate sequentially under the stand lock on
      fresh verified copies of the same cut. Repeat with identical starting
      cache contents, fixed comparison heights and hashes, routes, pacing
      and poll limits (32 Ethereum, 2,048 Arbitrum). Use read-only public
      RPCs with zero submissions. Report per pair the first range, skipped,
      repeated and new blocks, HyperSync pages, HTTP attempts, RPC methods,
      receipt hits, retries, WAL replay, catch-up and market readiness.
      Separate fixed targets from live readiness and report variation.
- [x] Match authenticated events and reorg outcomes against the baseline.
      Replay identical committed inputs with TS W1 and W4, checking every
      R/E/A root and ordered event, effect and outbox digest per frame.
      Run focused checks and `bun run check`. Record candidate identity,
      input digests, commands, results and limitations under
      [restart evidence](../../../docs/evidence/j-watcher-restart-catch-up/readme.md).

The authorized public journey and the 60-second outage with a pending
signature remain in ticket 13 of the [MetaMask PoC](../../usdc-poc-metamask-only/spec.md#verification-and-acceptance).

## Comments

### Owner decision on 2026-12-15

The original 13-03 cut has 648 hash-linked Runtime frames. All 176,278
saved heights appear in the headers of 473 observations above the certified
anchors. Those inputs record the selected events, height and hash, but omit
the actual token registry, tracked owners, route selectors and source of the
observation. The [registry reader](../../../core/jurisdiction/adapter/rpc-watcher-inputs.ts#L98)
queries the latest token list on every poll. Registering a token can make an
earlier transfer visible to a wallet that already has a balance baseline.
The canonical hash of that earlier block stays the same.

The owner approved binding authenticated empty intervals to their source and
filters in the existing `observeJRange` WAL input and validator-private
`jHistory` checkpoint. A range without that evidence still requires normal
authentication. The scope belongs to the validator and has no role in
signatures or financial authority. There is no additional durable cursor.

Authenticate a copy of the original cut once, stop the Runtimes, and use
independent copies of that closed result for the repeated comparison.
Use the same writer and receipt cache in both cases. The control uses the
original poll that always restarts at the certified height. Only the candidate
may resume beyond it. Measure the first pass separately and never attribute
a skip to the original unbound observations.

### Verification on 2026-12-15

[Measurements, hashes and reproduction](../../../docs/evidence/j-watcher-restart-catch-up/empty-ranges.md)
cover all seven criteria on the working tree over
`0849e2f368110a71722d5a2441b3bf955641ad0b`.

1. The original six intervals had no scope binding. A separate refresh on a
   copy authenticated all 210,636 heights through the original targets.
   On the refreshed cut, both controls started at C + 1 and both candidates
   at H + 1. The controller admitted a new event at H + 1 exactly once.
2. At the safe head only scan progress resumed. The durable cursor, pending
   signature and reserves stayed unchanged. The next eligible Entity input
   certified the prefix. All four live comparisons ended in `j-catchup`.
3. Tests cover gaps, volatile tips, a lagging or newly imported signer,
   relevant events, a new owner and a registry change during authentication.
   Both candidates reread the entire unsaved tail of 160 heights.
4. Dispute recovery matched continuous finalization evidence and order.
   Missing or corrupt start evidence failed before publication.
5. The reorg, conflicting anchor, second-pass fork and cancellation checks
   passed. All 656 ranges read during comparison had two fresh header passes.
6. Both candidates skipped 231,552 of 237,952 heights. Mean time to the last
   fixed target fell from 1,347.6345 s to 77.1265 s. RPC calls fell from
   15,833 to 773. The comparison used zero public signing or submission attempts.
7. Ordered histories matched across four trials. Offline W1 and W4 matched
   for all four stopped WALs and the preparation WAL. Hosted ran keyless.
   Hub and MM used their local operator material. All 267 focused tests and
   `bun run check` passed. No live market readiness time was measured.
