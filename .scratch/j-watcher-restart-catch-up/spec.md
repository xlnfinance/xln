# Faster J watcher catch-up after restart

**Status** — Tickets 01–05 complete. [Ticket 06](issues/06-investigate-shared-finalized-headers.md#answer)
is resolved. On 2026-12-16 the owner retained the receipt cache,
complete empty-range resume and both live header passes on every range
still read. The [remaining optimizations](#deferred-optimizations) are deferred.

In [four fixed-target trials](../../docs/evidence/j-watcher-restart-catch-up/empty-ranges.md)
on the same refreshed WAL copies, resuming after verified empty ranges
cut mean scan time from 1,347.6 s to 77.1 s. The trials stopped before
market readiness. History without matching coverage still needs a first
authenticated read.

The [six restart trials](../../docs/evidence/j-watcher-restart-catch-up/receipt-reuse.md)
compare Control, Cold and Warm on the [original history](issues/01-measure-restart-catch-up.md).
The [cache process boundary](#gateway-owned-cache-process),
[Gateway ownership of upstream reads](#gateway-fetches-missing-data),
[parent-child IPC](#parent-child-ipc), [automatic cache recovery](#automatic-cache-recovery),
[SSD storage](#disposable-ssd-cache), [LevelDB](#leveldb-for-the-cache),
[eviction policy](#eviction-by-block-height), [receipt encoding](#receipt-encoding),
[watcher-supplied block hashes](#watcher-supplied-block-hashes) and
[cache writes after validation](#cache-writes-after-validation) are agreed.
[Trial settings](issues/03-shared-receipt-cache.md#experimental-limits) cover byte limits, restart attempts and timeouts.

Reduce the time needed to restore hosted, Hub and Market Maker (MM) Runtimes on
Ethereum Sepolia and Arbitrum Sepolia. Keep the same WAL, `runId`, financial
state, and signing and publication rules. Ticket 13 of the [MetaMask PoC](../usdc-poc-metamask-only/spec.md)
retains its existing public acceptance criteria.

## Current restart behavior

The Runtime restores its checkpoint and replays the WAL, including recorded
local J observations. The shared watcher cursor advances through the common
Entity-certified prefix. After a restart, the watcher audits the chain and
rebuilds the missing in-memory dispute-reference data. It can skip a
continuous, authenticated empty interval through the common stored tip
when the current consumers, filters, anchors and hashes match. The
[coverage check](../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-coverage.ts#L74-L118)
rejects partial evidence. In that case the watcher rereads from the
required certified boundary. A header hash alone cannot establish
which logs were checked. Skipping a read grants no spending authority.
[Watcher recovery](../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-poll.ts#L207)
· [Durable cursor](../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-poll.ts#L48)
· [Hosted recovery spec](../usdc-poc-metamask-only/spec.md#hosted-runtime-and-reconnect)

Before ticket 05, in one read-only public restart, WAL replay took **206–330 ms** across the three
roles. Hosted reread **356** previously scanned blocks on Ethereum Sepolia and
**28,328** on Arbitrum Sepolia. On Arbitrum, the recovered local scan reached
`335851410`, the certified height was `335823082`, and the first new RPC range
started at `335823083`. These counts isolate repeated reads within a larger
startup backlog. The measurement host retains the earlier trace in
`docs/evidence/usdc-metamask-ticket13/batched-warm-status-public-b-startup.json`.

## Deferred optimizations

Reopen these ideas only if the cost persists after ticket 05.
Compare the same closed WAL copies and fixed targets. Separate new
heights, unbound history and repeated work. Report scan time, worker
startup and market readiness separately.

- **Long verified prefixes.** Skip whole polls only when the next fresh
  poll can pass the last stored height. One of 120 distinct partial
  intervals qualified, for MM on Arbitrum. The eligible local example
  saved 71% of scan time. Measure how often this occurs on real restarts.
- **Partial recovery across polls.** A restored command can trigger a vote
  before the first poll. Check committed events as well as hashes. Any
  change to when commands can vote requires an owner decision.
- **Clean shutdown.** Measure complete polls lost at exit and include
  the cost of the extra WAL frame. Saving every remainder added two HTTP
  attempts and changed two of four vote boundaries in local trials.
- **Shared finalized headers.** Measure natural overlap and disk reuse
  separately on each network. Keep proofs and filtering local. Replacing
  a live pass requires [network-specific approval](issues/06-investigate-shared-finalized-headers.md#answer).
- **Batched reads and scheduling.** Measure startup waits behind other
  roles' polls under existing pacing. If end reads are approved, batch
  the original ends in each pass. Checking only the group tip can miss
  an intermediate conflict.

Stop on a missing event, changed vote, incorrect rewind, replay mismatch
or premature readiness. Do not add savings from overlapping trials.

### Keep the Runtimes running when the publication gateway changes

Exercise the existing external-gateway mode for the transition from read-only
preflight to authorized execution. Keep the Runtime processes, original WALs
and bound read routes live. Verify the gateway handoff with these processes in
place and require the exact owner authorization before enabling publication.
This can remove the handoff restart between A and B. The 60-second server stop
with a signature pending remains part of B. [External gateway mode](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/session/index.ts#L53)
· [Execution authority loading](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/execution-writer.ts#L17)

### Cache historical RPC data outside the Runtime

Start with complete receipt sets in the [shared SSD cache](#disposable-ssd-cache).
Require the expected chain, height and block hash for every hit. Keep both
header observations fresh through the bound trusted RPC. Evaluate header
reuse separately. The existing authenticated reader checks both cached
and upstream data for header hashes, parent linkage, range completeness
and receipt roots. A cache miss uses the same bound upstream and verification
path. [Header and receipt validation](../../core/jurisdiction/adapter/receipt/reader.ts#L98)
· [Range linkage](../../core/jurisdiction/adapter/receipt/reader.ts#L169)

The cache holds transport data only. The WAL owns J observations and certified
progress. Current chain heads, authority, nonce, fee and balance checks use live
sources. A cached range from a replaced branch must yield to the watcher's
ordinary reorg handling. This option reduces network work for repeated ranges.
The watcher still needs to read blocks that have appeared since shutdown.
[Runtime storage rules](../../AGENTS.md#storage-and-recovery)

### Check whether canonical certification can advance sooner

Compare the authenticated height, locally recorded scan height and certified
height of each current Entity signer. Identify whether the shared cursor is held
by an expected empty range, a pending signature, delivery or consensus progress.
Where the existing certification path permits progress, measure the effect of
getting it committed before shutdown. A proposed change to what qualifies for
certification is a separate protocol decision. [Shared certified height](../../core/jurisdiction/adapter/watcher/observe/watcher-replica.ts#L138)

### Compare RPC throughput on newly encountered blocks

Measure the bound provider and any candidate read binding on the same historical
ranges. Change batch size, pacing or the upstream binding one at a time. Record
verified blocks per second, upstream request counts, throttling and retries.
Use the result to tell whether faster reads also help the portion beyond the
cached range.

## Verification

- Start with a read-only comparison from the same immutable WAL cut and a fixed
  target on both chains. Run with an empty cache and a populated cache. Report
  separately for hosted, Hub and MM the saved and certified heights, first RPC
  range, repeated and newly verified blocks, cache hits, upstream calls and
  retries. Include WAL replay time, per-chain catch-up time and time to market
  readiness. Repeat the comparison to quantify run-to-run variation.
- Exercise an empty range, a relevant receipt at a range boundary, a cache miss,
  incomplete or corrupted receipts, and a reorg after a previously observed
  range. Require the same validated observations and reorg decisions as the
  baseline. The existing fork and private-suffix tests provide starting cases.
  [Watcher recovery tests](../../core/__tests__/jurisdiction/rpc/dispute-recovery-controller.test.ts#L101)
  · [Restart range test](../../core/__tests__/jurisdiction/watchers/j-watcher-backlog-drain.test.ts#L652-L667)
- On both networks, request the same height concurrently with matching and
  different hashes. Share only identical reads. Verify a partial hit returns
  the original order, a full hit makes zero upstream receipt calls and both
  header passes stay fresh. A replacement block must never receive receipts
  from the previous branch, even when the earlier request finishes late.
- A failed proof, a changed second header pass or cancellation must never
  trigger a write. Another watcher may independently validate and confirm
  the same response. Late confirmations cannot publish a different response.
- Stop the cache child during a receipt lookup. Verify that the Gateway,
  relay and all three Runtimes stay up, the interrupted read completes via
  the bound RPC and cache hits resume after the child is ready. Repeat with
  successive child exits to verify the restart limit and visible outage.
- Restart the stand with the same cache directory and verify reuse on both
  networks. Interrupt a cache write and verify that no partial receipt set
  is served after restart. Repeat with an empty cache directory against
  the same WAL cut and fixed chain history. Require identical authenticated
  observations and reorg decisions. Record actual disk use including indexes.
- Fill one network's budget while another Runtime reads older blocks.
  Verify that only the lowest heights in the full network are evicted,
  the other network is unaffected and a historical miss cannot displace
  newer entries. Restart at capacity and check byte accounting after a
  same-height replacement with a different payload size. Exercise both
  single-row and split entries. Reject corrupt compressed data and missing
  parts before the watcher can advance.
- Compare replay roots and ordered outbox digests on the same committed input.
  Repeat the pending-signature 60-second stop using the original WAL. Verify the
  original `runId`, an eligible recovery signature, the readiness boundary for
  new spending and WAL-before-publication ordering. Report the two readiness
  times separately. [Accepted recovery checks](../usdc-poc-metamask-only/issues/06-recovery-acceptance-and-latency.md#answer)

## Proposed order

1. [02 — Pass the expected block hash to the Gateway](issues/02-watcher-receipt-hashes.md).
   Cover polling and dispute reference recovery on both networks without
   extra upstream header calls.
2. [03 — Share receipt sets across Runtimes](issues/03-shared-receipt-cache.md).
   Connect the Gateway to the LevelDB child and persist only responses
   confirmed by the watcher.
3. [04 — Measure restart with the same WAL](issues/04-measure-receipt-reuse.md).
   Compare cold and warm runs for all three roles against the
   [two read-only trials](../../docs/evidence/j-watcher-restart-catch-up/readme.md#rpc-evidence).
4. [05 — Resume the J watcher after a verified empty range](issues/05-resume-empty-j-ranges.md).
   Bind empty authenticated ranges to the observed contracts, signers and
   filters in the existing WAL and checkpoint. Reauthenticate unbound ranges.
   Compare repeated restarts from copies of the same closed, refreshed WAL.
   Preserve the certified cursor, dispute recovery and reorg handling.
5. [06 — Investigate shared finalized headers](issues/06-investigate-shared-finalized-headers.md#answer).
   Keep the existing observation policy on both networks. The ticket
   identifies the local archive of experiments 06–23.

Keep both fresh header observations in production. Evaluate changes separately using the
[finality research](finalized-headers.md#two-tip-reads-with-transaction-list-checks).
The USDC browser ticket 13 gateway handoff is a separate question. Preserve the
[relay lifecycle](../../docs/runtime/usdc-poc-session.md#L230-L235) and the
existing authorization requirements for public transactions.

## Comments

### Gateway-owned cache process

**Owner decision, 2026-12-13.** The Gateway starts and stops one local child
process shared by Hosted, Hub and MM. Use private IPC without another HTTP
listener. The child owns disposable storage, compression and eviction. The
Gateway owns provider bindings, pacing, request sharing, relay and authorized
publication. Pass only the cache configuration and public historical data to
the child. Keep credentials, publication authority and Runtime stores out of
its interface. Process separation alone does not restrict filesystem access.

The watcher verifies every observation. An empty cache must allow the same
history to be authenticated from the bound providers. The cache owns no
cursor, certification, recovery state or decision about canonicality.
The [sizing estimates](finalized-headers.md#cache-sizing-for-three-runtimes)
cover a larger data set than the initial receipt experiment.

### Gateway fetches missing data

**Owner decision, 2026-12-13 (Q1 A).** The Gateway owns all upstream reads
for Ethereum Sepolia and Arbitrum Sepolia. The cache child only looks up and
stores public historical data. It never contacts an RPC provider.

For a partial hit, the Gateway requests only the missing receipt sets through
the [existing provider routes](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway.ts#L209-L255).
It shares identical pending reads across roles and returns the combined result
in request order. The watcher applies the same checks to every receipt set.
Both fresh header observations stay independent of cache lookups and pending
receipt reads. An IPC failure is distinct from a cache miss.

### Parent-child IPC

**Owner decision, 2026-12-13 (Q2 A).** The Gateway opens the built-in IPC
channel when it spawns the cache child. Only these two processes exchange
cache requests and replies. The child needs no listening socket or port.

The PoC already uses [this channel](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/session/processes.ts#L19-L22)
for [short control messages](../../jurisdictions/scripts/usdc-cross-j-preflight/execution/flow/supervised.ts#L73-L98).
Measure transfer time and peak memory with real receipt batches. The Gateway
supervises its own child. The [session supervisor](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/session/processes.ts#L37-L43)
treats any registered child's exit as a session error.

### Automatic cache recovery

**Owner decision, 2026-12-13 (Q3 A).** On an unexpected cache child exit,
the Gateway reports the outage and keeps the relay and session running.
It resolves interrupted lookups and new reads through the same bound RPC
providers, preserving request sharing, pacing, deadlines and watcher checks.
The Gateway makes a bounded number of restart attempts and resumes caching
only when the replacement child is ready. If attempts run out, the outage
stays visible and RPC reads continue.

Invalid data and storage integrity errors remain explicit failures. Reject
the affected read without advancing the watcher or treating the failure as
a cache miss. The restart budget, retry timing and IPC timeout threshold
remain open.

### Disposable SSD cache

**Owner decision, 2026-12-13 (Q4 A).** For this PoC, the cache child keeps
public historical RPC data on local SSD in a dedicated directory outside
Runtime stores. Reuse complete entries across child, Gateway and stand
restarts. This extends the [earlier in-memory proposal](../../docs/runtime/rpc-catchup-optimization.md#reuse-verified-immutable-data-in-memory)
only for this external cache. Deleting the cache must leave checkpoint
and WAL recovery unchanged. The Gateway can fetch the data again from
the bound providers.

**Proposed layout.** Use a stable network namespace, data kind and block
height as the physical key. Store the block hash with the payload as
[verification data](../../docs/fints.md#L543-L544). A well-formed entry
from a different branch at the same height cannot satisfy the lookup.
Fetch the expected block through the Gateway. A damaged entry or failed
validation follows the integrity error policy.

### Eviction by block height

**Owner decision, 2026-12-13 (Q6 A).** Limit compressed receipt payload
bytes independently for Ethereum Sepolia and Arbitrum Sepolia. On overflow,
evict complete receipt sets in ascending block height within that network
until the data fits. Include the incoming set in this ordering. When it
would be evicted immediately, serve the request without caching that set.

Keep entries across downtime without a TTL. Neither a newer chain head
nor the progress of a faster Runtime triggers cleanup. [Restart traces](finalized-headers.md#cost-of-pruning-on-startup)
show how much older history a lagging Runtime can still need. The
[initial budget estimates](finalized-headers.md#receipt-retention-during-restart)
are experimental. Measure total SSD usage separately from payload bytes.

### LevelDB for the cache

**Owner decision, 2026-12-13 (Q5 B).** Use LevelDB through the existing
[`level` dependency](../../package.json#L350). Only the cache child opens
this dedicated database. Keep it separate from every Runtime database,
checkpoint and WAL.

**Proposed implementation.** Within each network and data kind, encode
heights as [fixed-width big-endian integers](../../core/storage/keys.ts#L139-L143)
so iteration starts with the lowest height. Replace or evict a complete
receipt set and all its parts in one batch. Recompute compressed payload
totals on open and adjust them after successful writes. Measure the cost
of this scan at capacity.

### Receipt encoding

**Owner decision, 2026-12-13 (Q7 A).** The cache child encodes each block's
complete, ordered receipt array with [XLN MessagePack](../../core/storage/codec/codec.ts#L10-L17)
and compresses it with Zstd for LevelDB. On a hit, the child decompresses
and decodes the array. The watcher still [authenticates the receipts](../../core/jurisdiction/adapter/receipt/reader.ts#L396-L414)
against the fresh header and checks the range again. The format applies
only to the disposable cache.

The [isolated storage check](finalized-headers.md#leveldb-receipt-storage-check)
used Zstd level 3 and the existing [bounded value codec](../../core/storage/codec/bounded-value.ts#L60-L90).
Use level 3 for the first trial and measure end-to-end read latency before
tuning compression.

### Watcher-supplied block hashes

**Owner decision, 2026-12-13 (Q8 A).** For Ethereum Sepolia and Arbitrum
Sepolia the watcher sends the Gateway an ordered list of `{height, blockHash}`
pairs from the [first fresh header pass](../../core/jurisdiction/adapter/receipt/reader.ts#L461-L472).
Carry the expected hash through both [batch](../../core/jurisdiction/adapter/receipt/reader.ts#L407-L423)
and [single-block](../../core/jurisdiction/adapter/receipt/reader.ts#L274-L275)
reads on the internal PoC interface. The Gateway derives the network from
the bound route. No additional upstream header lookup is needed.

The Gateway includes the expected hash in each IPC lookup and shares
pending reads only for the same network, height and hash. On disk, compare
the stored hash with the expected hash before returning a hit. A different
branch is a miss. Never label an upstream result with a requested hash
that conflicts with its contents. Keep the existing provider request
formats, [receipt validation](../../core/jurisdiction/adapter/receipt/reader.ts#L212-L263)
and [second fresh header pass](../../core/jurisdiction/adapter/receipt/reader.ts#L488-L492).
Standard RPC callers and native TRON keep their current behavior.

### Cache writes after validation

**Owner decision, 2026-12-13 (Q9 A).** On a miss, the Gateway temporarily
holds the exact provider response in bounded memory and returns it to
the watcher. Only after the watcher authenticates all receipt sets and
[checks the second fresh header pass](../../core/jurisdiction/adapter/receipt/reader.ts#L488-L492)
may it confirm those responses to the Gateway. The Gateway then sends
the confirmed sets to the cache child for storage. Every cache hit still
goes through the same watcher checks.

**Proposed implementation.** Bind each pending result to an opaque
identifier for that exact response and Gateway instance. Confirm the
identifiers for a successful range in one local message. A height and
block hash alone cannot distinguish two different responses for the same
block. Release unconfirmed data on expiry or shutdown. Ignore duplicate
confirmations for an already stored response. A stale confirmation cannot
replace a newer entry. Confirmation never advances a cursor, certifies
a block or changes Runtime WAL or publication rules.
