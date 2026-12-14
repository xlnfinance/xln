# 03: Share watcher-confirmed receipts across Hosted, Hub and MM

Type: implementation
Category: enhancement
Completed: yes
Status: ready-for-agent
Blocked by: 02

## What to build

Use the [block identities from ticket 02](02-watcher-receipt-hashes.md) to
reuse complete receipt sets on both Sepolia networks through a single
[Gateway-owned child](../spec.md#gateway-owned-cache-process). Keep provider
access, pacing and request sharing in the Gateway. Use private parent-child
IPC. The child owns a separate disposable LevelDB on SSD and receives only
cache configuration and public historical data.

### When a response can be stored

On a miss, retain the exact provider response in bounded Gateway memory
when space permits. The watcher [checks all receipts and reads the headers again](../../../core/jurisdiction/adapter/receipt/reader.ts#L461-L492).
Its caller still has to check cancellation and the expected chain.

- For [polling](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-read-scope.ts#L157-L178),
  confirm the range only after the expected parent check succeeds.
- For [dispute recovery](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-reference-recovery.ts#L31-L64),
  link the pages and check the final tip against the supplied anchor before
  confirming retained responses. Expired responses can be skipped.
- Recheck cancellation immediately before [confirmation](../spec.md#cache-writes-after-validation).
  Bind each identifier to the Gateway instance, exact response and requesting
  watcher. [Provider request IDs](../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/hyperrpc-receipts.ts#L11-L27)
  repeat across batches. Sharing a fetch leaves each watcher responsible for
  its own validation. Keep identifiers and pending data out of Runtime state,
  WAL and cursor decisions.

The Gateway can accept a confirmation or report that it skipped storage.
The child reports the write result separately. A verified range can finish
while the write is pending. [Ticket 04](04-measure-receipt-reuse.md) needs
to distinguish a shared pending read, a completed write and a later disk hit.

## Acceptance criteria

- [x] Show a cold fill and a subsequent shared hit on both networks. A full
      hit causes zero upstream watcher receipt calls. For partial hits, fetch
      only missing sets and restore the original positions. Share concurrent reads
      only when network, height and expected hash match. Keep both header
      passes fresh and independent on a hit.
- [x] Test a nonempty [mixed-fork range](../../../core/__tests__/jurisdiction/watchers/j-watcher-receipt-root.test.ts#L155-L181),
      a bad proof, cancellation just after the second pass, a wrong parent,
      a broken page link and a wrong final tip. With no independent valid
      confirmation, reopen the database and verify no new hits for these
      responses. Preserve the existing reorg and finalized mismatch decisions.
- [x] Confirming the same response twice is idempotent. Expired, cancelled
      and previous-process identifiers cannot publish another response,
      even at the same height and hash. A late old-branch reply or confirmation
      cannot replace a newer entry. Cancel one of two consumers and let the
      other finish and confirm the shared read. Reject a confirmation from
      an unrelated caller. A public RPC request cannot authorize storage.
- [x] Request [two sequential chunks](../../../core/jurisdiction/adapter/receipt/reader.ts#L408-L414)
      with room to retain only one. Serve the excess without a confirmation
      ID, count the skipped store and finish both header passes. Waiting for
      the first confirmation would block the range that must produce it.
      Bound pending bytes, identifiers and queued writes. Verify release on
      expiry, cancellation and shutdown even when no confirmation arrives.
- [x] Lose a confirmation reply and separately stop the child during a write.
      Report each failure. The watcher finishes the verified range once,
      without refetching it or halting. After reopening, each affected
      entry is either complete or absent.
- [x] Store [MessagePack and Zstd receipt sets](../spec.md#receipt-encoding).
      Verify every hit against fresh headers. Treat a valid entry for a
      replaced branch as a miss. Surface corruption, invalid receipts or
      missing chunks as integrity errors without advancing the watcher or
      retrying the bad read as a miss. Bound allocations before assembling
      or decompressing a value. Include a corrupt length in the tests.
- [x] Race a [multi-row read](../../../core/storage/codec/bounded-value.ts#L95-L130)
      against same-height replacement and eviction. The reader sees one
      complete version or a miss. For the PoC, serialize each full read with
      mutations in the child. An atomic write batch alone leaves a gap
      between reading the manifest and its chunks.
- [x] Exercise [eviction](../spec.md#eviction-by-block-height) separately
      per network, including replacement, out-of-order reads, crash during
      write and reopen at capacity. Verify whole-set deletion and accurate
      compressed byte counts. Record actual disk use and peak memory.
- [x] Exercise [automatic child recovery](../spec.md#automatic-cache-recovery)
      during reads, on IPC timeout and at restart exhaustion. Report outages
      separately from misses. Keep the relay and Runtimes running. Complete
      interrupted lookups through the bound, paced RPC path. Ignore late
      replies from the old child and resume reuse only after readiness.
- [x] Stop the [Gateway](../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway.ts#L272-L287)
      during a write with SIGTERM and SIGKILL in separate runs. Disable
      respawn on shutdown and bound the wait for child exit. On IPC disconnect
      or [parent loss](../../../core/support/process/parent-watch.ts#L43-L68)
      the child exits. Reopen the same directory with one owner, no orphan
      and no retained lock. Check the child's environment and IPC for
      accidental inheritance of RPC credentials, vaults or signing authority.

Use the [proposed trial sizes](../finalized-headers.md#cost-of-pruning-on-startup)
as a starting point. Record the limits, IPC deadlines and restart policy
tested. Keep the [isolated storage check](../finalized-headers.md#leveldb-receipt-storage-check)
separate from end-to-end Gateway evidence.

## Evidence

2026-12-13, `testnets_deploy`, dirty base
`66ab63da35948488a2f7ebcc3783c8c8dc542d5d`. The [archived report](../../../docs/evidence/j-watcher-restart-catch-up/receipt-reuse.md#local-report-archive)
`shared-receipt-cache.json` includes the SHA-256 of the serialized 130-entry
`candidateSources()` map.
The [session guide](../../../docs/runtime/usdc-poc-session.md#shared-historical-receipts)
describes managed and external launch, role credentials, control mode and log fields.
All live fixtures used isolated Anvil chains. No public transaction, financial
journey, original-WAL trial or release certification was performed.

### Gateway and watcher

The [Gateway test](../../../core/__tests__/network/jurisdiction/usdc/usdc-watcher-gateway.test.ts)
ran real adapters under three role identities against both archive routes.
Each cell covers the same six identities on that network, one dispute recovery
set and five polling sets. Attachment traffic and later retry probes are
excluded. Each upstream receipt method here used one HTTP attempt.

| Network | Hosted role, cold | Hub, same Gateway | MM, restarted Gateway |
|---|---|---|---|
| Ethereum Sepolia 11155111 | 6 misses, 6 upstream, 6 accepted, 6 completed | 6 hits, 0 upstream | 6 hits, 0 upstream |
| Arbitrum Sepolia 421614 | 6 misses, 6 upstream, 6 accepted, 6 completed | 6 hits, 0 upstream | 6 hits, 0 upstream |

1. [Proof comparison](../../../core/__tests__/network/jurisdiction/usdc/cache/reuse.test.ts)
   independently matched the direct authenticated range including logs and
   proofs. All six role/network pairs read 5 + 5 fresh headers. Each chain
   used 3, 0 and 0 upstream receipt calls. The [TLS transport test](../../../core/__tests__/network/jurisdiction/usdc/usdc-watcher-transport.test.ts)
   used two HyperRPC requests for three sets, one request for only the missing
   final set, then zero. Original positions matched the direct read.
2. [Confirmation fences](../../../core/__tests__/network/jurisdiction/usdc/cache/confirmation-fences.test.ts)
   rejected a bad root, both parent mismatches, cancellation after the second
   pass, a nonempty mixed fork, a broken second page and both tip mismatches
   per chain. The watcher preserved provisional and finalized error codes.
   All 16 retained results were cancelled, with zero submissions. After
   reopening, both lookups missed and the valid ranges carried proofs.
3. [Concurrent consumers](../../../core/__tests__/network/jurisdiction/usdc/cache/consumers.test.ts)
   shared matching reads and kept conflicting hashes and networks separate.
   Cancelling one consumer allowed the other to confirm. Delayed old-fork
   responses and confirmations never replaced either new fork. Wrong role,
   scope, route and absent credentials failed. Expired, cancelled, stale and
   previous-process IDs skipped storage. A repeat confirmed no second write.
4. A 3,330-byte budget held the first two sets (1,666 and 1,664 bytes).
   The next 2,920-byte result arrived without an ID and produced a byte-limit
   skip. No chunk waited for confirmation. Limits of one ID, 400 ms lifetime
   and one outstanding write exercised refusal and release. Cancellation,
   expiry and orderly shutdown returned reservations to zero.
5. [Lifecycle checks](../../../core/__tests__/network/jurisdiction/usdc/cache/lifecycle.test.ts)
   dropped a confirmation reply after acceptance, then interrupted a separate
   dispatched write. The warning and failed write were visible. Each range
   finished once. A later explicit read recovered the first complete set
   and fetched only the two absent sets (interruption and queue pressure).
6. [Store checks](../../../core/__tests__/network/jurisdiction/usdc/cache/store.test.ts)
   covered the manifest, missing and extra chunks, hash, digest, lengths,
   Zstd frame and receipt coordinates. A valid other branch missed. A
   corrupted length failed with a sticky integrity error and zero upstream
   attempts. A well-formed envelope with incorrect trie data failed fresh
   root verification without refetch.
7. Multi-row reads raced replacement and eviction on both networks under
   one FIFO in the child. Reads saw complete sets or absence. An atomic
   synchronous LevelDB batch deletes old rows and writes the new version.
8. The store tests exercised out-of-order admission, replacement, independent
   lowest-height eviction and restart accounting. The separate historical
   sample below covers reduced capacity, physical usage and process death.
9. [Supervisor checks](../../../core/__tests__/network/jurisdiction/usdc/cache/supervisor.test.ts)
   and the Gateway exercised a 3 s timeout and child loss. The Arbitrum test
   interrupted four groups of three lookups. Only the original three lookups
   counted as misses. All 18 archive attempts respected pacing, including the
   final three after exhaustion. Three ready replacements resumed disk hits.
   The [funded restore test](../../../core/__tests__/market/startup/usdc-session/receipt-outage.ts)
   killed four generations with reads outstanding. Five reads succeeded,
   the relay socket stayed open and the same Gateway and three Runtime
   processes remained live. Two more session launches each read the same four
   completed MM sets with four hits and zero upstream receipt attempts.
   Network, height and hash matched each earlier write.
10. SIGTERM and SIGKILL during dispatched writes each left no live child or
    retained lock within 4 s. The next Gateway opened the same directory on
    attempt zero. No shutdown respawn occurred. The child reported an empty
    environment. Only parent PID and cache directory accompany the entry
    point. The strict IPC schema admits lookup and put with public block
    identity and, for put, receipts. No role capabilities or RPC bindings
    are sent. The child watches disconnect and parent liveness every 500 ms.

The two Gateway launches peaked at 66,568,192 and 66,600,960 bytes RSS.
The child peaked at 42,500,096 and 44,335,104 bytes respectively. The second
launch also ran retry probes. Peak retained response bytes were 8,330.
At cold close and warm open the payload was 3,313 bytes on Ethereum
and 3,324 on Arbitrum. Files totalled 8,077 and 8,412 bytes, with 20 and
24 KiB allocated.

### Isolated historical sample

Eight retained public input files supplied 64 sets per chain, 8,634 Ethereum
and 246 Arbitrum receipts, offline. The JSON records the digest of the files
concatenated in Ethereum then Arbitrum order, parts 0 through 3. All 128 sets
matched after child restart. The harness submitted groups of up to 24 and 4
sets respectively. IPC latency includes serialization and queue time.

| Network | Compressed bytes | Put p95 / max, ms | Hit p95 / max, ms |
|---|---:|---:|---:|
| Ethereum Sepolia | 2,052,553 | 65.13 / 69.30 | 46.23 / 47.41 |
| Arbitrum Sepolia | 158,454 | 1.22 / 1.33 | 1.41 / 1.62 |

Child startup including spawn took 37.12 ms empty and 45.11 ms populated.
Database open took 2 and 12 ms. Child peak RSS was 121,946,112 bytes on fill
and 123,748,352 bytes on reopen. Files occupied 2,247,635 bytes with
2,265,088 allocated on reopen. The offline parent holding all source arrays
peaked at 175,161,344 bytes.

A separate direct store run inserted in reverse order. Opening at exact
sample capacity took 9.53 ms and lookup of all 128 sets took 46.10 ms.
Halving each limit removed the lowest 31 sets per chain. The remaining 33
per chain used exactly 1,005,656 and 78,933 compressed bytes across reopen.
Allocated space remained 2,269,184 bytes before compaction. This process
including all inputs and comparisons peaked at 262,029,312 bytes.

A third run committed one set per network in separate directories, dispatched
63 more and killed the child as soon as the LevelDB log grew. On automatic
reopen Ethereum had 2 exact sets and 62 absent, Arbitrum 3 exact and 61
absent. Every acknowledged write survived. One Arbitrum write persisted
without an acknowledgement. Neither database returned a partial set.

### Experimental limits

- The largest measured 24-set and 4-set JSON groups used 10,756,321 and
  226,749 bytes. A 64 MiB retained-response budget covers three such pairs
  plus queued responses. It bounds retained bytes only. The 96-write limit
  covers three groups of 28. The 4,096-ID ceiling bounds long recoveries.
  The 180 s lifetime spans three 60 s batch deadlines. Longer recoveries
  can skip expired writes. There is no disk TTL.
- The largest JSON set was 858,900 bytes. Limit encoded and compressed
  sizes separately to 16 MiB, validate the row sequence and digest before
  decoding and cap Zstd output and window. Use XLN MessagePack, Zstd level
  3 and rows of at most 9,000 bytes. Keep the 512 MiB and 32 MiB compressed
  payload trials. The full 544 MiB was not saturated.
- The 3 s operation deadline exceeds the observed 69.30 ms maximum with
  room for contention. Allow 15 s to open and scan larger stores. Cap IPC
  at 512 pending operations. Allow 1 s for local acceptance without waiting
  for fsync. Retry child launch three times per Gateway at 100, 200 and
  400 ms. Retire the old generation before restarting. Shutdown escalates
  after 1.5 s with a 2.5 s total wait. These are trial settings. Ticket 04
  owns production-history latency, traffic and memory comparisons.

### Verification commands

Each stand started in the free slot. Fixture operations used local accounts.
The regression selection includes the watcher, transport, TRON, recovery,
funding and shutdown cases from ticket 02.

```sh
t=core/__tests__/network/jurisdiction/usdc
j=core/__tests__/jurisdiction
m=core/__tests__/market/startup
bun run stand:status
bun run stand:run --reason watcher-03-focused-final --timeout-ms 240000 -- bun test \
  "$t"/cache/*.test.ts "$t/usdc-watcher-gateway.test.ts" "$t/usdc-watcher-transport.test.ts"
bun run stand:status
bun run stand:run --reason watcher-03-core-final --timeout-ms 180000 -- bun test \
  "$j/watchers/j-watcher-receipt-root.test.ts" "$j/watchers/j-watcher-receipt-batching.test.ts" \
  "$j/rpc/dispute-recovery-controller.test.ts" "$j/rpc/dispute-recovery.test.ts" \
  "$j/watchers/j-watcher-poll-policy.test.ts" "$j/rpc/rpc-batch-timeout.test.ts" \
  "$j/rpc/rpc-throttle-classification.test.ts" "$j/adapter/jadapter-watcher-ingress.test.ts" \
  "$j/adapter/tron/tron-finality.test.ts" "$j/adapter/state-anchor/out-debt-storage-anchor.test.ts" \
  "$t/usdc-cross-j-preflight.test.ts" "$t/usdc-gateway-shutdown.test.ts"
bun run stand:status
bun run stand:run --reason watcher-03-drain-final --timeout-ms 360000 -- bun test \
  "$j/watchers/j-watcher-backlog-drain.test.ts"
bun run stand:status
bun run stand:run --reason watcher-03-restore-checked --timeout-ms 690000 -- bun test \
  "$m/usdc-funded-restore.test.ts" "$m/usdc-operator-funding.test.ts"
```

These additional probes used host-local temporary scripts and retained
public data. The repository test paths above do not require these files.

```sh
d=/private/tmp/xln-jwatch-03.00Va2s5i
s=/private/tmp/xln-jwatch-store-03.SWurRSbP
p=/private/tmp/xln-receipt-measure.Ods0a4
bun run stand:status
bun run stand:run --reason watcher-03-store --timeout-ms 60000 -- bun --no-env-file "$s/sample.mts"
bun run stand:status
bun run stand:run --reason watcher-03-128 --timeout-ms 30000 -- bun --no-env-file "$p/measure.mts" >"$p/stdout" 2>"$p/stderr"
bun --no-env-file "$p/stats.mts"
bun run stand:status
bun run stand:run --reason watcher-03-crash --timeout-ms 30000 -- bun --no-env-file "$d/crash.mts" >"$d/crash.log" 2>&1
bun --no-env-file "$d/checked-summary.mts"
bun run tsc --project "$d/tsconfig.json"
bun --no-env-file "$d/diagnostics.mts"
```

The optional strict TypeScript probe includes tests and scripts outside the
normal runtime profile. It reported one TS2540 on the entity proposal fixture
and eight TS7016 for deployment CJS imports. The compiler comparison used
HEAD contents in memory and matched all nine by path, code, source line and
message. There were zero new diagnostics.

### Final verification

| Group | Tests passed | Assertions | Seconds |
|---|---:|---:|---:|
| focused-final | 31 | 586 | 96.93 |
| core-final | 158 | 4277 | 4.98 |
| drain-final | 4 | 105 | 75.33 |
| restore-checked | 3 | 148 | 337.11 |

All 196 tests passed across 23 files with 5,116 assertions. The first
aggregate check found two new uses of JSON.stringify in test code.
Switching both to safeStringify left the production files and lint baseline
unchanged. All four test groups ran again with the same final source digest.
The earlier offline sample and crash probes used the same storage and
supervisor code. The full check passed with the original 315 ESLint entries.
The advisor fixture used process inspection and command-scoped Git settings
for its temporary repository. The XLN index and HEAD remained unchanged. A final process check
found zero Gateway or receipt child processes. The stand slot was free.

```sh
bun run stand:status
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false bun run check
bun core/scripts/checks/architecture/check-eslint-ratchet.ts
git diff --check
bun --no-env-file "$d/verify-ticket.mts"
bun run stand:status
```

All 36 local links in this ticket and the session guide resolved. The
verification also checked whitespace and final newlines in 23 files,
the six route/role comparisons and the source and Knip digests.
Ticket 04 can start with the verified input copies and role configuration
described in its own instructions. This result measures receipt reuse only.

### Overlapping batch cancellation

The [HyperRPC regression](../../../core/__tests__/network/jurisdiction/usdc/usdc-watcher-transport.test.ts)
holds the first block while a second watcher joins it and requests another
block. The first watcher cancels its confirmation after receiving the shared
block. The second watcher can still confirm both blocks after verification.
The Gateway accepted one of two sets before the fix and both afterwards.
A third watcher read both sets without another upstream request. This check
ran on local Anvil after the [six timed launches](04-measure-receipt-reuse.md).
