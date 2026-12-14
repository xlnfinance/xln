# Reusing finalized headers during J watcher restart

**Open decision.** Two live reads of the range tip bind the header ancestry
under a trusted RPC. Transaction identities need another check. For a warm,
finalized range, evaluate [two tip reads with transaction list checks](#two-tip-reads-with-transaction-list-checks)
against the simpler option of a full second pass. Both [current
observations must be fresh](../../docs/runtime/usdc-poc-session.md#L133-L141),
so changing either requires an explicit decision. The [watcher requirement](../../core/config/constants.ts#L224-L229)
and [batching test](../../core/__tests__/jurisdiction/watchers/j-watcher-receipt-batching.test.ts#L24-L38)
cover the complete range. [Restart scope](spec.md#cache-historical-rpc-data-outside-the-runtime)

## What the RPC reports

- **Ethereum Sepolia.** [`eth_getBlockByNumber("finalized", false)`](https://ethereum.org/developers/docs/apis/json-rpc/#eth_getblockbynumber)
  returns the node’s latest finalized execution block with transaction hashes.
  The consensus client supplies the [finalized block hash](https://github.com/ethereum/execution-apis/blob/main/src/engine/paris.md#forkchoicestatev1)
  through fork choice. [Checkpoint votes](https://ethereum.org/developers/docs/consensus-mechanisms/pos/#finality)
  determine finality, which can stall.
- **Arbitrum Sepolia.** For [the same tag](https://docs.arbitrum.io/build-decentralized-apps/troubleshooting-building),
  Nitro finds the [last known batch posted at or before Ethereum Sepolia’s finalized height](https://github.com/OffchainLabs/nitro/blob/b72783f5a8cccaf59884d78a1b1c1c0a073fa631/arbnode/inbox_reader.go#L212-L250)
  and maps its [last message to an L2 block hash](https://github.com/OffchainLabs/nitro/blob/b72783f5a8cccaf59884d78a1b1c1c0a073fa631/arbnode/consensus_execution_syncer.go#L109-L159).
  A node can [cap the result at local validator progress](https://github.com/OffchainLabs/nitro/blob/b72783f5a8cccaf59884d78a1b1c1c0a073fa631/execution/gethexec/sync_monitor.go#L290-L332)
  or [lack finality data](https://github.com/OffchainLabs/nitro/blob/b72783f5a8cccaf59884d78a1b1c1c0a073fa631/system_tests/finality_data_test.go#L230-L282).
  [Assertion confirmation](https://docs.arbitrum.io/get-started/faq) has its own challenge period.
  The tag alone cannot establish that this period has elapsed.

## Read-only checks on the two bound RPCs

At 2026-12-13 12:53 UTC both configured URL fingerprints matched the
[trial launch inputs](../../docs/evidence/j-watcher-restart-catch-up/readme.md#reproduction-on-the-measurement-host).
Both chain IDs matched. A second read by number returned the same finalized
hash. Both [comparison hashes](../../docs/evidence/j-watcher-restart-catch-up/readme.md#fixed-comparison)
still matched below finality. These samples describe the probe time. The
original trials did not record the finalized tag at launch.

| Network | Latest | Finalized | Gap in blocks | Timestamp gap |
|---|---:|---:|---:|---:|
| Ethereum Sepolia | 12,329,162 | 12,329,084 | 78 | 960 s |
| Arbitrum Sepolia | 337,387,571 | 337,384,501 | 3,070 | 1,073 s |

At 12:54 UTC I read Hosted’s first historical ranges including their parents.
The [XLN verifier](../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash.ts#L45-L75)
recomputed every header hash. All 544 parent links matched. Independent
reads by height on the bound current RPC matched the first and last hashes
of each range. This checks data compatibility on two examples only.

| Source | Inclusive range | Headers | Last hash |
|---|---|---:|---|
| Ethereum RPC | 12,296,054–12,296,086 | 33 | `0x0274e7e14516b8d40eee3e4c26d1ddf633cebdea93dc73d2f8281140ce584084` |
| [Arbitrum HyperSync](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/hypersync-headers.ts#L87-L97) | 336,048,695–336,049,207 | 513 | `0xd205c98aab5bce07c034e8c9208770db4bd89b74f0c90d1333bde4a9f7879424` |

## Option with a full second pass

1. Read the chain ID and finalized height and hash from the bound RPC.
   [Standard RPC requires trust in the provider](https://ethereum.org/developers/docs/nodes-and-clients/light-clients/)
   for canonicality and finality. Report missing, regressing or inconsistent
   answers and suspend reuse. Never substitute a fixed confirmation count.
   The [watcher’s scan target and certified Entity parent](../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-poll.ts#L143-L186)
   remain independent of this cutoff.
2. For a completely cached range ending at or below the cutoff, fetch the
   canonical block at the exact end height from the same primary RPC. Use
   the [current route](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway.ts#L195-L220)
   explicitly since [numeric reads can rotate](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/arbitrum-header-rpc.ts#L11-L26).
   Walk back by height on the bound chain to the predecessor, requiring
   the expected parent hash at every step. Check all
   [hashes, heights and links](../../core/jurisdiction/adapter/receipt/reader.ts#L92-L188).
   An old fork can pass a height cutoff. A finalized hash above the range
   needs a continuous chain of links to authenticate that range on its own.
3. Keep [receipt authentication and the complete fresh second pass](../../core/jurisdiction/adapter/receipt/reader.ts#L461-L492)
   in the reader. Compare transaction hashes in order against that live
   response for receipt-bearing blocks. The [existing comparison](../../core/jurisdiction/adapter/receipt/reader.ts#L190-L242)
   omits this cross-pass check. A shared cache could change a transaction
   hash in both the list and the receipt. The [receipt encoding](../../core/jurisdiction/machine/receipt-codec/index.ts#L105-L125)
   excludes that hash and the header commits to a transaction trie root.
   The [event identity](../../core/jurisdiction/machine/events/event-normalization.ts#L71-L81) includes it.
4. On a normal miss or a range crossing the cutoff, read the full range
   live. Keep the [head and reorg audit](../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-poll.ts#L182-L213),
   [authority, proofs, fees, balances and nonces](spec.md#cache-historical-rpc-data-outside-the-runtime)
   live. Reject malformed or inconsistent evidence before advancing.
   Preserve [certified-parent failure and ordinary rewind behavior](../../core/jurisdiction/adapter/rpc-public.ts#L118-L125).
   The [gateway range request](../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-block-range.ts#L52-L55)
   carries no phase. Only the reader can identify the post-receipt boundary.

## Two tip reads with transaction list checks

**Guarantee under review.** For the two EVM chains, assume an honest, current
RPC for canonicality and ordered transaction lists. Require a fully cached
window through height T at or below the observed finality cutoff. Treat the
cache as untrusted. Keep the existing live path for the rest and for TRON.

1. Read [block T by number](https://ethereum.org/developers/docs/apis/json-rpc/#eth_getblockbynumber)
   from the bound primary. Check number, reported hash and recomputed hash.
   The exact height stays fixed throughout the observation.
2. Walk every cached header down to the expected predecessor. Recompute
   each hash, require consecutive heights and verify all links. Given
   collision resistance, the hash of T fixes its parent hash. Inductively,
   this binds every earlier header in the window, including bloom and
   state, transaction and receipt roots. Preserve the [receipt checks](../../core/jurisdiction/adapter/receipt/reader.ts#L212-L258)
   for every positive bloom. Retain the exact order of headers and logs.
3. Only after receipt verification completes, read T again **by number**
   from the same primary, even for an empty range of events. Request every
   other receipt-bearing block by its already verified hash in batches.
   Include T in the final batch. Recompute the returned hashes and compare
   ordered transaction lists with the lists used to check receipts. Do this
   before [event decoding](../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-ingress.ts#L152-L164).
   Avoid sharing a prior in-flight response across this boundary.
4. Reject incomplete evidence and conflicting lists. If the canonical tip
   changes, discard the window and preserve the [watcher’s retry and fatal
   classifications](../../core/jurisdiction/adapter/rpc-public.ts#L237-L246).
   Keep the [certified parent check](../../core/jurisdiction/adapter/rpc-public.ts#L118-L125),
   [dispute recovery](../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-reference-recovery.ts#L24-L49)
   and [pre-admission checks](../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-ingress.ts#L228-L243).

**Limits.** A stale RPC can repeat the same old hash. Reading a block by
hash alone says nothing about whether it remains canonical. Both designs
sample the chain at discrete instants. The new design also changes which
upstream faults are observable. The [missing interior block test](../../core/__tests__/jurisdiction/watchers/j-watcher-receipt-batching.test.ts#L24-L38)
rejects a partial second response. The smaller request would never ask for
that block if the bloom were negative. Its cached copy must still be present,
valid and linked. Exact equivalence under provider failure is false.

**Transaction identity.** [EIP-2718](https://eips.ethereum.org/EIPS/eip-2718#specification)
uses separate tries for transactions and receipts. See also the
[type 2 receipt payload](https://eips.ethereum.org/EIPS/eip-1559#specification).
Fresh lists rely on the provider for transaction identities. A stronger
proof uses signed bytes and the transaction trie. XLN already [rebuilds that
trie for debt evidence](../../core/jurisdiction/adapter/rpc/state-anchor/rpc-debt-provenance.ts#L36-L73).
The [PoC provider](../../jurisdictions/scripts/usdc-cross-j-preflight/provider.ts#L32-L56)
does not expose the two raw lookup and count methods used by that code.

### Small live check

At 2026-12-13 13:01 UTC I used the current two-pass reader on two historical
USDC samples, followed by separate reads on the bound primary before and
after local verification. The final batch requested one block by hash and
the end block by number on each network. Both tip hashes and all four lists
matched. The [production receipt codec](../../core/jurisdiction/machine/receipt-codec/index.ts#L144-L179)
gave identical roots after removing transaction hash metadata from local
copies of the receipts and logs. Omitting the RPC transaction list also left
each computed header hash unchanged. The reader still requires these fields.

| Network | Inclusive window without predecessor | Receipts | Logs | Watched logs with proofs verified |
|---|---|---:|---:|---:|
| Ethereum Sepolia | 12,296,055–12,296,056 | 224 | 504 | 2 |
| Arbitrum Sepolia | 336,048,973–336,048,975 | 5 | 32 | 4 |

This checked RPC support and commitments. It did not run a modified watcher,
change the WAL or reproduce a reorg.

## Projected external HTTP attempts through each fixed comparison

| Warm cache scenario | Trial 1 | Trial 2 | HyperSync pages left |
|---|---:|---:|---:|
| [Measured baseline](../../docs/evidence/j-watcher-restart-catch-up/readme.md#rpc-evidence) | 4,566 | 4,548 | 547 / 550 |
| Receipts only | 2,811 | 2,791 | 547 / 550 |
| Receipts and first header pass | 2,608 | 2,586 | 280 / 281 |
| Receipts, two tip reads and fresh transaction lists | 2,506 | 2,488 | 12 / 12 |
| Two tip reads, receipts and [warm transaction bytes](#verifying-transactionsroot-locally) | 2,402 | 2,379 | 12 / 12 |

I checked the four gateway and archive logs against the [recorded digests](../../docs/evidence/j-watcher-restart-catch-up/readme.md#baseline-records).
The 12 role and chain totals agree with the recorded HTTP counts. Recount
upstream sends from launch through each lane’s fixed crossing. Count all
pages per gateway transport. Leave retries, audits and other traffic intact.

- Assume the same canonical hashes, no evictions and a shared cache warm
  through the highest contiguous saved scan across the three roles on each
  chain. Assume finality covers those scans. For receipts, merge overlapping
  reads and remove an HTTP packet only when every block is covered. Exclude
  the six deployment reads. This saves 1,755 / 1,757 attempts.
- Pair consecutive full header passes by role and identical inclusive
  bounds. Include the predecessor. Only count entire ranges through
  12,297,408 and 336,105,263. In trial order, Ethereum has 103 / 98 eligible
  ranges costing 299 / 294 HTTP attempts per pass. Arbitrum has 258 / 258
  ranges costing 267 / 269 first-pass pages and 268 / 269 second-pass pages.
- Charge one finalized read per chain and one live tip read per replaced
  pass per range. Keep existing chain identity checks. First-pass reuse saves
  another 203 / 205 HTTP attempts. Arbitrum trades most saved pages for
  single-block reads on a different route. Its [4.5-second page spacing](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/hypersync-headers.ts#L135-L139)
  makes queue time worth measuring separately.

The second observation with independent lists covers 2,990 Ethereum and
1,540 Arbitrum receipt-bearing blocks per trial, counting each role. Add T
once per range, deduplicate within that range and split into batches of 16.
This costs 196 Ethereum and 269 Arbitrum HTTP requests per trial, adding
104 / 109 to the tip-only estimate. Most Arbitrum savings concern HyperSync
queueing. The projected net reduction on Arbitrum from header changes alone
is 7 / 10 HTTP requests.

The estimate requires batch transport. The [gateway](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway.ts#L209-L255)
splits arrays on `/current/*`. Its standard header route preserves batches.
The [Arbitrum router](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/arbitrum-header-rpc.ts#L11-L26)
keeps mixed and hash-only queries on the primary. Pin every standalone
numeric read explicitly, including seven standalone post-receipt reads
on Arbitrum in each trial. Verify the binding before relying on this model.

The [smaller second observation](../../docs/runtime/rpc-catchup-optimization.md#investigate-a-smaller-second-ethereum-header-observation)
still requires an owner decision. No elapsed time or production equivalence
was established. Compare cold and warm runs on the [same WAL](spec.md#verification)
and test a replaced branch, stale tip, missing predecessor, altered bloom,
paired transaction hash substitution and a reorg during receipt reads.

## Verifying transactionsRoot locally

**Candidate for an experiment on Ethereum and Arbitrum Sepolia.** Keep
both fresh reads of T and the complete local header walk. For every block
requiring receipts, bind the ordered canonical transaction bytes to the
expected chain, height and block hash. Treat those bytes as untrusted on
every read. No verified flag, cursor or new WAL field is needed.

1. Rebuild the [transaction trie](https://ethereum.org/developers/docs/data-structures-and-encoding/patricia-merkle-trie/#transactions-trie)
   using `RLP(index)` as the key and canonical transaction bytes as the value.
   Compare the root with the [hash-bound header](../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash.ts#L46-L54).
   Reuse the trie construction in [debt provenance](../../core/jurisdiction/adapter/rpc/state-anchor/rpc-debt-provenance.ts#L36-L73)
   once per block. A list of transaction hashes cannot reconstruct this root.
2. Derive each transaction hash from those bytes for the supported types.
   Check its index, block, ordered header list, receipt and log metadata.
   Verify the complete [receipt trie](../../core/jurisdiction/machine/receipt-codec/index.ts#L155-L205)
   against the same header. Reject gaps, mismatches and unsupported encodings
   before admission. [EIP-1186](https://eips.ethereum.org/EIPS/eip-1186)
   covers accounts and storage. It cannot provide this transaction proof.
3. Keep the final uncached read by number after both trie checks. A trie
   root alone cannot establish canonicality. Retain the current full live
   path on windows outside the finalized, fully covered header prefix.

### Public RPC and local verification, 2026-12-13

The two bound primary RPCs returned full transactions for
`eth_getBlockByHash(hash, true)`, which the [gateway](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway.ts#L51)
can batch. Both returned HTTP 400 and JSON-RPC -32600 for a single
`eth_getRawTransactionByBlockHashAndIndex` request and -32600 inside a
batch. The distinct method `eth_getRawTransactionByHash` returned exact
bytes for five samples. The latter requires one RPC method per transaction
and is outside the [PoC allowlist](../../jurisdictions/scripts/usdc-cross-j-preflight/provider.ts#L32-L56).

| Network | Distinct blocks | Hashes checked | Types observed | Matching roots |
|---|---:|---:|---|---:|
| Ethereum Sepolia | 17 | 2,057 | 0, 2, 3, 4 | 17 |
| Arbitrum Sepolia | 18 | 65 | 0, 2, 106 | 18 |

I serialized the standard types with ethers 6.17.0 using normalized fields.
For [Nitro internal transactions](https://github.com/OffchainLabs/go-ethereum/blob/master/core/types/arb_types.go#L535-L562)
I used `0x6a || RLP([chainId, input])`. The [Nitro hash rules](https://github.com/OffchainLabs/go-ethereum/blob/master/core/types/transaction.go#L588-L604)
have a legacy exception. No general support for unobserved types is implied.
The sample combined the four [earlier blocks](#small-live-check) with the
first 16 distinct misses from one eligible page per network in trial 1.
Ethereum block 12,296,055 occurred in both samples.

For the four earlier blocks I verified 229 transaction proofs and 229
receipt proofs at matching indices, checking all 536 log identities.
Omitting the final transaction, swapping two entries and using hashes as
leaves gave mismatched roots in all 12 checks. A mixed two-block request
through [sendRpcBatch](../../core/jurisdiction/adapter/rpc-utils.ts#L157-L208)
directly to each primary succeeded. Each subsequent fresh end hash matched.
The gateway and a modified watcher were outside this test.

### Cost of loading transaction bytes

Both RPCs answered the 16-block batches. Sizes below measure reserialized
JSON results without compression or envelopes. The last column measures
the sum of binary transaction lengths. These are sample sizes, not bounds.

| Network | Hash lists with headers | Full blocks | Binary transactions |
|---|---:|---:|---:|
| Ethereum Sepolia | 196,331 B | 3,759,922 B | 1,389,937 B |
| Arbitrum Sepolia | 29,455 B | 102,812 B | 24,641 B |

In the [same two traces](#projected-external-http-attempts-through-each-fixed-comparison),
4,530 receipt-bearing block reads in eligible windows cover 1,965 distinct
heights, 1,296 on Ethereum and 669 on Arbitrum. The model assumes identical
canonical hashes, shared in-flight transaction downloads, no eviction and
a maximum of 16 calls per batch. Only headers and receipts start warm in
the first two rows.

| Transaction cache on eligible windows | Trial 1 HTTP | Trial 2 HTTP |
|---|---:|---:|
| Empty, fetch full blocks separately | 2,607 | 2,608 |
| Empty, combine misses with the first live end read | 2,425 | 2,419 |
| Populated, recompute both roots locally | 2,402 | 2,379 |

For separate loading, assign each height to the first requesting range and
sum `ceil(misses / 16)` within each range. This adds 205 / 229 HTTP attempts.
For combined loading, group the union of missing heights and T, including
T exactly once by number. Fetch the other blocks by hash. Charge only
packets beyond the first already counted read. This adds 23 / 40 attempts.
Both schedules are estimates. Keep the second read fresh and independent.

With transaction bytes already available, the projected saving against
fresh lists is 104 / 109 HTTP attempts and 4,428 / 4,432 JSON-RPC methods.
HyperSync stays at 12 pages. Measure response size, CPU, peak memory,
timeouts and restart latency on the original WAL before choosing this
over fresh lists. The existing two-pass requirement remains in force.

## Cache sizing for three Runtimes

**Scope.** The [SSD decision](spec.md#disposable-ssd-cache) covers a
disposable cache outside Runtime. The estimates below include headers,
receipt sets and transaction data. Measure the initial receipt-only
cache separately, including disk overhead and peak process memory.
For comparison, the proposed five-hour [in-memory experiment](../../docs/runtime/rpc-catchup-optimization.md#reuse-verified-immutable-data-in-memory)
would allow 512 MiB for the process with 256 MiB for compressed values.
Its contents survive a Runtime restart only while the cache process stays up.

### Historical sample

Both [trials](../../docs/evidence/j-watcher-restart-catch-up/readme.md#fixed-comparison)
covered the same distinct heights through the end of each role’s last
requested window, including predecessors. Assume one canonical hash per
height. On 2026-12-13 I read the endpoint timestamps from the bound RPCs.

| Network | Inclusive heights | Duration | Headers | Complete receipt sets |
|---|---|---:|---:|---:|
| Ethereum Sepolia | 12,296,039–12,297,462 | 18,204 s | 1,424 | 1,356 |
| Arbitrum Sepolia | 336,048,101–336,106,231 | 17,966 s | 58,131 | 676 |

For each network I sampled 64 evenly spaced positions in the sorted list
of distinct heights with receipt reads. I verified the [header hash](../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash.ts#L46-L75)
and both trie roots on all 128 blocks, covering 8,880 transactions and
28,639 logs. I sampled 16 other Ethereum headers and 2,023 other Arbitrum
headers. The latter came from four 513-header windows after excluding
receipt-bearing blocks. I used each group’s mean size times its distinct
block count. Workload changes, other watched addresses and forks can
change the estimate.

| Projected five-hour payload in MiB | Ethereum | Arbitrum | Total |
|---|---:|---:|---:|
| RLP headers and ordered transaction hash lists | 6.72 | 36.55 | 43.27 |
| Canonical transaction bytes | 125.88 | 1.94 | 127.82 |
| [Encoded receipts](../../core/jurisdiction/machine/receipt-codec/index.ts#L144-L179) | 151.16 | 4.41 | 155.57 |
| Receipt and log references, counts and lengths | 57.01 | 1.83 | 58.84 |
| Binary total | 340.77 | 44.73 | 385.50 |
| Binary compressed per block with Zstd level 3 | 101.75 | 29.44 | 131.19 |
| JSON compressed per block with Zstd level 3 | 117.51 | 44.81 | 162.32 |

The binary estimate includes the [transaction list and metadata](../../core/jurisdiction/adapter/receipt/reader.ts#L118-L130)
even where derivable. Each receipt and log keeps its block and transaction
hashes, height and transaction index. The JSON estimate includes full RPC
transaction objects only on receipt-bearing blocks. Values exclude keys
and allocator overhead. The smaller saved-scan prefix needs about 127 MiB
of compressed binary values.

### Isolated RSS measurements

I ran three fresh Bun 1.4.3 processes per format, sequentially under the
stand lock. Each Map held 59,555 distinct fixed-width keys and independent
copies of the measured buffers, cycling within each group. The burst held
two sets of 16 full Ethereum blocks, 24 Ethereum receipt sets and 513
Arbitrum headers each, with 29.8 MiB of JSON input and parsed objects.
This models the [two queue slots](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/header-read-queue.ts#L24-L30).
It excludes the production gateway, the three Runtimes and their trie work.

| Format | Values | Filled process RSS | Peak process RSS |
|---|---:|---:|---:|
| Zstd binary | 131.3 MiB | 173.7–174.2 MiB | 266.2–270.3 MiB |
| Zstd JSON | 162.4 MiB | 210.4–210.5 MiB | 305.5–307.6 MiB |

Extrapolating each chain by elapsed block time gives 625 MiB binary or
773 MiB JSON per day after compression. Seven days give 4.27 GiB or
5.29 GiB of values. These figures describe the data volume that a disk
design would also need to accommodate before indexing and storage overhead.
For a 24-hour RAM experiment, start with a 1 GiB value budget and 2 GiB
process allowance. Only the five-hour working set was exercised.

## Receipt retention during restart

The [first cache experiment](spec.md#disposable-ssd-cache) only needs complete
receipt sets. I used the 64 blocks per chain from the [historical sample](#historical-sample),
checked block and transaction identities against the saved block bodies,
serialized each set with `safeStringify` and compressed it separately with
Zstd level 3. All 128 sets decompressed byte for byte. The projections use
the mean per set times the distinct count across all three roles, scaled
by the observed duration on each chain. They exclude keys, database overhead
and temporary space used for cleanup.

| Network | Compressed bytes in 64 sets | Sets in about 5 hours | Estimated MiB in that range | Estimated MiB per day |
|---|---:|---:|---:|---:|
| Ethereum Sepolia | 2,220,206 | 1,356 | 44.86 | 212.92 |
| Arbitrum Sepolia | 165,852 | 676 | 1.67 | 8.03 |

### Cost of pruning on startup

I checked the four gateway and archive logs against the [baseline digests](../../docs/evidence/j-watcher-restart-catch-up/readme.md#baseline-records).
For each trial, select distinct MM receipt heights above certification
through its saved scan, using requests sent through the fixed comparison.
Assume all those sets were cached before shutdown. The table counts sets
that would be lost if the cache kept only the last N heights ending at
the MM startup target, or deleted everything through the
[Hub certified height](../../docs/evidence/j-watcher-restart-catch-up/readme.md#fixed-comparison).

| Network | Repeated MM sets | Example N | Lost in trial 1 | Lost in trial 2 | Lost at Hub cutoff in either trial |
|---|---:|---:|---:|---:|---:|
| Ethereum Sepolia | 1,245 | 1,500 | 760 | 1,090 | 869 |
| Arbitrum Sepolia | 669 | 60,000 | 369 | 568 | 456 |

For example, the [second Arbitrum startup target](../../docs/evidence/j-watcher-restart-catch-up/readme.md#fixed-comparison)
was 336,154,493. The example window starts at 336,094,494 while MM resumes
at 336,048,102. These are modeled losses in receipt coverage. HTTP batches,
concurrent reads and refill timing determine actual upstream traffic.

**Proposed trial limits.** Test the [agreed eviction policy](spec.md#eviction-by-block-height)
with 512 MiB of compressed receipt sets for Ethereum Sepolia and 32 MiB for
Arbitrum Sepolia. Measure actual SSD usage, including indexes and temporary
files, during eviction and after restart.

### LevelDB receipt storage check

I tested the [LevelDB decision](spec.md#leveldb-for-the-cache) under the
stand lock in an isolated temporary database. The sample was the same
128 receipt sets with 8,880 transactions. For each block I encoded the
receipt array with [XLN MessagePack](../../core/storage/codec/codec.ts#L10-L17),
compressed it with Zstd level 3 and stored the block hash and compressed
bytes together using the [bounded value codec](../../core/storage/codec/bounded-value.ts#L60-L90).

| Network | Sets | Compressed payload bytes | Sets split across rows | Physical rows |
|---|---:|---:|---:|---:|
| Ethereum Sepolia | 64 | 2,052,757 | 63 | 320 |
| Arbitrum Sepolia | 64 | 158,454 | 1 | 66 |

The largest physical value was 9,000 bytes. MessagePack and Zstd used
2,211,211 payload bytes versus 2,386,058 for the [JSON and Zstd sample](#receipt-retention-during-restart),
a 7.3% reduction before envelopes, keys and database overhead.

I inserted the sets in reverse height order for each network. After
reopening, both ranges iterated in ascending order, both payload totals
matched and all 128 decoded sets matched the originals under `safeStringify`.
I [deleted the oldest Ethereum set](../../core/storage/codec/bounded-value.ts#L206-L221)
at height 12,296,050 in one batch. After a second reopen, all four physical
rows were absent and the other 127 sets still matched. This check covered
clean reopen and deletion. Crash recovery, IPC, full-cache startup cost and
watcher latency remain unmeasured.
