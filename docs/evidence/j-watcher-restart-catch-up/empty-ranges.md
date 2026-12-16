# Verified empty ranges after a J watcher restart

On 2026-12-15 the three Runtimes reached six fixed Sepolia heights in
**77.1265 s** on average after resuming from verified local history. Rebuilding
from the certified heights took **1,347.6345 s** on the same closed stores.
The difference was 1,270.508 s (94.28%, 17.47×). Two runs per configuration
measure this one cut. All four stopped during `j-catchup`. Time to a usable
market, new spending or a MetaMask request remains unmeasured.

[Ticket 05](../../../.scratch/j-watcher-restart-catch-up/issues/05-resume-empty-j-ranges.md)
covers restart only. [MetaMask PoC ticket 13](../../../.scratch/usdc-poc-metamask-only/spec.md#verification-and-acceptance)
retains the financial journey and the outage with a pending signature.
The runs below sent zero public transactions and left the original stores unchanged.

## Why the first restart still reads history

The [receipt cache](receipt-reuse.md) avoids fetching receipt sets again.
On restart the watcher also rebuilds local dispute references. Previously,
that step always clamped scan progress to the certified height. Even cached
receipts required two fresh reads of the corresponding headers and verification
of the receipt proofs. A cached receipt alone says nothing about which owners,
tokens or signers the watcher checked.

Run `7257936b-b728-4f9e-afa0-39cce788e18c` supplied the
[13-03 cut and six reference rows](../../../.scratch/j-watcher-restart-catch-up/issues/05-resume-empty-j-ranges.md#reference-measurement).
The original Hosted, Hub and MM WALs contained 171, 274 and 203 frames.
All 473 observations above certification lacked the source and filter binding.
All six role and network pairs had continuous headers, zero local event blocks and no active
disputes. Every row below was excluded for the same missing binding.
A newly registered token can make an old transfer relevant even when its
block hash stays the same.

| Role   | Network  | First block read | Saved but unbound | Seen but unsaved | New   |
| ------ | -------- | ---------------- | ----------------- | ---------------- | ----- |
| Hosted | Ethereum | 12336904         | 2020              | 90               | 23    |
| Hosted | Arbitrum | 337677680        | 61440             | 0                | 18139 |
| Hub    | Ethereum | 12337745         | 1247              | 23               | 16    |
| Hub    | Arbitrum | 337710755        | 45555             | 0                | 727   |
| MM     | Ethereum | 12336907         | 2016              | 92               | 16    |
| MM     | Arbitrum | 337677800        | 64000             | 0                | 15232 |
| Total  | Both     |                  | 176278            | 205              | 34153 |

Preparation took 1,253.451 s to the original fixed targets. It authenticated
210,636 role-specific blocks including all 176,483 repeats. Earlier finishers
kept reading while the last watcher caught up. After shutdown, an independent
restore found **231,552** covered heights at WAL frames 229, 305 and 261.
This closed copy supplied all four trials. The preparation launcher detected
source changes between its two inventories. A local validation file changed
before Runtime startup and tests changed during preparation. This launch
supplied data only. Its full trace included one transport error beyond
the fixed window. All four timed trials used stable source inventories.
The original PoC stores still require their own first authenticated pass.

## Recovery rule

- The [authenticated EVM ingress](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-ingress.ts)
  records the filter digest on an empty `observeJRange`. The
  [checkpoint](../../../core/jurisdiction/machine/local-history/empty-rpc-ranges.ts)
  keeps compact intervals in validator-private `jHistory.emptyRpcRanges`.
  Each interval needs actual header coverage. Pruning and rewind remove
  unusable evidence. Missing evidence grants no coverage.
- The [scope](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-coverage.ts)
  binds the Ethereum trie source, chain, contracts, deployment and depth,
  event catalog, token registry, tracked owners and baselines, current signer
  configuration and relevant HashLadder pull selectors. A change to decoder
  or relevance semantics outside these fields requires a new scope domain.
- Let C be the common certified height and H the minimum continuous restored
  height. The [poll](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-poll.ts)
  requires the durable cursor and each anchor at C, coverage of every height
  in (C,H], matching hashes and a safe head at or above H. A sparse history,
  active dispute, event, pending certification or inconsistent audience
  prevents reuse. Normal dispute recovery still runs.
- The [canonical audit](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-canonical.ts#L749)
  checks authority and chain boundaries. The watcher checks the consumers
  again after I/O, including at the safe head. It binds the first new block
  to the verified H hash and checks the registry again before admission.
  Cancellation publishes no recovered scan. Only scan progress can resume.
  Existing rules govern certification, signatures, readiness and spending.

## Repeated comparison

Each run started from an independent byte copy of the same three closed
Runtime databases and the same closed receipt cache. The stand lock covered
each launch. Order was candidate, control, control, candidate from 14:48 to
15:36 UTC. Both configurations used the same writer. The control loaded the
original poll at the production module path. Each of its three processes
logged the expected file hash once. The candidate used the current poll.

The Ethereum and Arbitrum poll limits were 32 and 2,048 blocks respectively.
Header batches used 16 and receipt batches used 24. Both used 750 ms pacing.
HyperSync used 4.5 s pacing. The current and history routes agreed on all
six target hashes before and after each trial. The local gateway rejected
all 60 execution authority probes across preparation and the four trials.
All five processes per launch exited cleanly.

The targets add one poll to the previous observed heights. Count each
height once per role and network. Both controls started at C + 1 and
reread the sum of the Skipped and Unsaved columns. Both candidates started
at H + 1 and reread just the Unsaved column. All four read the New column.
Every final range ended exactly on its fixed target.

| Role   | Network  | C         | H         | Control first       | Resume first        | Target    | Skipped | Unsaved | New  |
| ------ | -------- | --------- | --------- | ------------------- | ------------------- | --------- | ------- | ------- | ---- |
| Hosted | Arbitrum | 337677679 | 337759599 | 337677680–337679727 | 337759600–337761647 | 337761647 | 81920   | 0       | 2048 |
| Hosted | Ethereum | 12336903  | 12339207  | 12336904–12336935   | 12339208–12339239   | 12339303  | 2304    | 64      | 32   |
| Hub    | Ethereum | 12337744  | 12339408  | 12337745–12337776   | 12339409–12339440   | 12339504  | 1664    | 64      | 32   |
| Hub    | Arbitrum | 337710754 | 337774242 | 337710755–337712802 | 337774243–337776290 | 337776290 | 63488   | 0       | 2048 |
| MM     | Ethereum | 12336906  | 12339210  | 12336907–12336938   | 12339211–12339242   | 12339274  | 2304    | 32      | 32   |
| MM     | Arbitrum | 337677799 | 337757671 | 337677800–337679847 | 337757672–337759719 | 337759719 | 79872   | 0       | 2048 |

Of 237,952 heights per trial, the candidate skipped 231,552 (97.31%),
reread 160 and authenticated 6,240 new heights. Controls reread 231,712.
There were no range or receipt requests inside a resumed interval.
Required boundary and authority checks remained in place.

| Role   | Network  | Target    | Canonical hash                                                       |
| ------ | -------- | --------- | -------------------------------------------------------------------- |
| Hosted | Arbitrum | 337761647 | `0xbc9cce651f11a095cfbedad5007df92404edbe91f93921063b6a05e415cab79b` |
| Hosted | Ethereum | 12339303  | `0x2c526b153bf406eac1c52d1c9402180101a9215cd8c1bed03687fff131ea0cb9` |
| Hub    | Ethereum | 12339504  | `0x7f130b30b82bc0bcc0d8d0b93d4c4ee4193bbaf3a71e24b3bee618c2b67ed2aa` |
| Hub    | Arbitrum | 337776290 | `0xb921c9edd6f8dfdb34886855e066fc1d585bbc0b1948781a7e5d1210c51f7ad6` |
| MM     | Ethereum | 12339274  | `0x982e45e838121617329bf715a0382b826156293d4a73f8719b8e84d32b44faff` |
| MM     | Arbitrum | 337759719 | `0x1e729f28df173f1bdbb93ccf3b93fd29d3997c1b614058d0894d9db6a8a94234` |

## Time and upstream traffic

Fixed time runs from launch of the Runtimes until the last of the six
watchers authenticates its target. The two control measurements differed
by 47.005 s and the two candidate measurements by 1.755 s. The public
networks advanced throughout. Market sampling ran every 30 s and at the
last target. None of the four runs reached market readiness by that cutoff.

HTTP attempts, JSON-RPC calls, HyperSync pages, receipt cache hits and
retries below end at each watcher's own target. Shared upstream sends count
once globally. Hits count receipt sets served from disk. Passes count fresh
header passes. Full HTTP includes preflight, later reads and final checks.

| Trial | Fixed s  | HTTP | RPC   | Pages | Hits | Retries | Poll retries | Ranges | Passes | Full HTTP |
| ----- | -------- | ---- | ----- | ----- | ---- | ------- | ------------ | ------ | ------ | --------- |
| c1    | 76.249   | 253  | 773   | 8     | 268  | 0       | 0            | 11     | 22     | 359       |
| b1    | 1371.137 | 2917 | 15833 | 284   | 9407 | 0       | 0            | 317    | 634    | 3444      |
| b2    | 1324.132 | 2920 | 15833 | 287   | 9407 | 0       | 0            | 317    | 634    | 3234      |
| c2    | 78.004   | 253  | 773   | 8     | 268  | 0       | 0            | 11     | 22     | 367       |

Mean HTTP attempts fell from 2,918.5 to 253 (91.33%). RPC calls fell from
15,833 to 773 (95.12%). The lower cache hit count reflects omitted lookups.
Each launch had 49 misses. All upstream responses in the individual target
windows were HTTP 200. No retry or poll retry occurred in those windows.

Counting all watchers until the **last** target instead gives 327, 3,410,
3,194 and 333 HTTP attempts and 1,021, 17,617, 17,109 and 1,044 RPC calls
in trial order. Local requests started in that longer window included
2, 22, 3 and 4 gateway 503 errors respectively. Those error replies arrived
after the cutoff. No failed reply completed within the window.

### Per role and network

| Trial | Role   | Network  | Fixed s  | HTTP | RPC  | Pages | Hits | Misses | Retries | Passes |
| ----- | ------ | -------- | -------- | ---- | ---- | ----- | ---- | ------ | ------- | ------ |
| c1    | Hosted | Arbitrum | 32.494   | 26   | 26   | 2     | 26   | 0      | 0       | 2      |
| c1    | Hosted | Ethereum | 61.967   | 50   | 236  | 0     | 94   | 0      | 0       | 6      |
| c1    | Hub    | Ethereum | 76.249   | 57   | 269  | 0     | 61   | 28     | 0       | 6      |
| c1    | Hub    | Arbitrum | 41.501   | 47   | 47   | 2     | 0    | 21     | 0       | 2      |
| c1    | MM     | Ethereum | 48.454   | 45   | 169  | 0     | 63   | 0      | 0       | 4      |
| c1    | MM     | Arbitrum | 36.879   | 28   | 26   | 4     | 24   | 0      | 0       | 2      |
| b1    | Hosted | Arbitrum | 1371.137 | 284  | 303  | 102   | 1277 | 0      | 0       | 82     |
| b1    | Hosted | Ethereum | 1308.710 | 768  | 5489 | 0     | 2216 | 0      | 0       | 150    |
| b1    | Hub    | Ethereum | 1029.985 | 575  | 4062 | 0     | 1602 | 28     | 0       | 110    |
| b1    | Hub    | Arbitrum | 1082.843 | 247  | 261  | 80    | 880  | 21     | 0       | 64     |
| b1    | MM     | Ethereum | 1305.718 | 763  | 5422 | 0     | 2185 | 0      | 0       | 148    |
| b1    | MM     | Arbitrum | 1289.778 | 280  | 296  | 102   | 1247 | 0      | 0       | 80     |
| b2    | Hosted | Arbitrum | 1319.774 | 285  | 303  | 103   | 1277 | 0      | 0       | 82     |
| b2    | Hosted | Ethereum | 1312.329 | 768  | 5489 | 0     | 2216 | 0      | 0       | 150    |
| b2    | Hub    | Ethereum | 1017.434 | 575  | 4062 | 0     | 1602 | 28     | 0       | 110    |
| b2    | Hub    | Arbitrum | 1171.248 | 249  | 261  | 82    | 880  | 21     | 0       | 64     |
| b2    | MM     | Ethereum | 1288.163 | 763  | 5422 | 0     | 2185 | 0      | 0       | 148    |
| b2    | MM     | Arbitrum | 1324.132 | 280  | 296  | 102   | 1247 | 0      | 0       | 80     |
| c2    | Hosted | Arbitrum | 33.884   | 26   | 26   | 2     | 26   | 0      | 0       | 2      |
| c2    | Hosted | Ethereum | 63.648   | 50   | 236  | 0     | 94   | 0      | 0       | 6      |
| c2    | Hub    | Ethereum | 78.004   | 57   | 269  | 0     | 61   | 28     | 0       | 6      |
| c2    | Hub    | Arbitrum | 42.912   | 47   | 47   | 2     | 0    | 21     | 0       | 2      |
| c2    | MM     | Ethereum | 44.824   | 45   | 169  | 0     | 63   | 0      | 0       | 4      |
| c2    | MM     | Arbitrum | 38.391   | 28   | 26   | 4     | 24   | 0      | 0       | 2      |

### RPC methods

The columns give upstream `eth_blockNumber`, `eth_call`, `eth_chainId`,
`eth_getBlockByNumber`, `eth_getBlockReceipts`, `eth_getCode` and
`eth_getProof` counts in that order. HyperSync pages appear separately above.

| Trial | Role   | Network  | Height | Call | Chain | Header | Receipts | Code | Proof |
| ----- | ------ | -------- | ------ | ---- | ----- | ------ | -------- | ---- | ----- |
| c1    | Hosted | Arbitrum | 2      | 7    | 1     | 5      | 1        | 4    | 6     |
| c1    | Hosted | Ethereum | 4      | 11   | 1     | 209    | 1        | 4    | 6     |
| c1    | Hub    | Ethereum | 4      | 16   | 1     | 209    | 29       | 4    | 6     |
| c1    | Hub    | Arbitrum | 2      | 7    | 1     | 5      | 22       | 4    | 6     |
| c1    | MM     | Ethereum | 3      | 14   | 1     | 140    | 1        | 4    | 6     |
| c1    | MM     | Arbitrum | 2      | 7    | 1     | 5      | 1        | 4    | 6     |
| b1    | Hosted | Arbitrum | 42     | 85   | 1     | 164    | 1        | 4    | 6     |
| b1    | Hosted | Ethereum | 76     | 153  | 1     | 5248   | 1        | 4    | 6     |
| b1    | Hub    | Ethereum | 56     | 118  | 1     | 3848   | 29       | 4    | 6     |
| b1    | Hub    | Arbitrum | 33     | 67   | 1     | 128    | 22       | 4    | 6     |
| b1    | MM     | Ethereum | 75     | 156  | 1     | 5179   | 1        | 4    | 6     |
| b1    | MM     | Arbitrum | 41     | 83   | 1     | 160    | 1        | 4    | 6     |
| b2    | Hosted | Arbitrum | 42     | 85   | 1     | 164    | 1        | 4    | 6     |
| b2    | Hosted | Ethereum | 76     | 153  | 1     | 5248   | 1        | 4    | 6     |
| b2    | Hub    | Ethereum | 56     | 118  | 1     | 3848   | 29       | 4    | 6     |
| b2    | Hub    | Arbitrum | 33     | 67   | 1     | 128    | 22       | 4    | 6     |
| b2    | MM     | Ethereum | 75     | 156  | 1     | 5179   | 1        | 4    | 6     |
| b2    | MM     | Arbitrum | 41     | 83   | 1     | 160    | 1        | 4    | 6     |
| c2    | Hosted | Arbitrum | 2      | 7    | 1     | 5      | 1        | 4    | 6     |
| c2    | Hosted | Ethereum | 4      | 11   | 1     | 209    | 1        | 4    | 6     |
| c2    | Hub    | Ethereum | 4      | 16   | 1     | 209    | 29       | 4    | 6     |
| c2    | Hub    | Arbitrum | 2      | 7    | 1     | 5      | 22       | 4    | 6     |
| c2    | MM     | Ethereum | 3      | 14   | 1     | 140    | 1        | 4    | 6     |
| c2    | MM     | Arbitrum | 2      | 7    | 1     | 5      | 1        | 4    | 6     |

## History and replay

For each candidate, the comparison joined the preparation history through H
to its new observations at H + 1. The preparation header sequence had to
match the independently restored WAL digest and the join had to match H.
All six ordered histories matched both controls through the targets. Together
they covered 237,952 block occurrences, 9,456 blocks with receipt checks
and 154,270 log entries. Eight decoded events were irrelevant to the current
consumers. Zero relevant events and zero rewinds occurred. Each of the 656
authenticated ranges across the four runs had both fresh header passes.

The first six numeric columns below describe live checkpoint replay per
Runtime. The final column counts offline frames replayed for **each** of
TS W1 and W4 across all three Runtimes on that trial's stopped stores.

| Trial | Hosted ms | Hub ms | MM ms | Hosted frames | Hub frames | MM frames | Frames per worker setting |
| ----- | --------- | ------ | ----- | ------------- | ---------- | --------- | ------------------------- |
| c1    | 305.9     | 237.8  | 525.9 | 25            | 4          | 60        | 800                       |
| b1    | 316.1     | 271.5  | 570.5 | 25            | 4          | 60        | 806                       |
| b2    | 306.7     | 253.5  | 545.7 | 25            | 4          | 60        | 802                       |
| c2    | 294.1     | 247.0  | 529.5 | 25            | 4          | 60        | 801                       |

Offline replay checked the original 648-frame prefix, including the three
initial checkpoint frames. Execution started after each initial checkpoint.
The preparation WAL replayed 792 frames per worker setting. For each stopped
WAL the two worker settings agreed on every replayed Runtime, Entity and
Account root and ordered event, effect and outbox digest. Different launches
can append different frames. Cross-launch equality covers the authenticated
histories above.

Hosted replay used no signer. A fully keyless replay of the operator history
failed at Hub frame 4 with `RUNTIME_ENTITY_INPUT_APPLY_FAILED`. Replaying
Hub and MM offline with their existing local operator material restored
the original execution context. No browser wallet key or public write was
used. Replay inputs remained byte-identical.

## Candidate and evidence

Bun 1.4.3 ran the TypeScript working tree over
`0849e2f368110a71722d5a2441b3bf955641ad0b`. This was an uncommitted
measurement. The manifest covers 115 modified or untracked source and JSON
files under `core/` and `jurisdictions/` in addition to the base commit.
The original poll and the control preload have separate hashes.

| Input or record                                 | SHA-256                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------ |
| Source manifest serialized with `safeStringify` | `f7ab776fadd18a9c8ececb3b16ea8cff937a6c386d6437321f1b7f6b3d68e0b9` |
| Original poll                                   | `abf8a960c3bbe96e416d37492bf36bd8cfaaf0d12dc7a42ca96b7f76e5b36014` |
| Control preload                                 | `e7b637fa70321ae33c4b70307612c0e9233338d77baceff573b0fde2dccaa35d` |
| Route fingerprint                               | `cf32c1d7a927b593bb918b6d36b688b444cd6a02f1d302f70c95846988e79f4a` |
| Original inventory, 153 files                   | `6ad476335dcf9a538fe37ef2c97cd3bc7437dcdde1d6e9d3679df9019172d4fc` |
| Refreshed inventory, including receipt cache    | `64c70dc31d697dbcbf11ccdcf1c48fd6324df18a6e48c399dfe2feac6a76f992` |
| `trials/out/seed/repeat.json`                   | `956e27afb637a95e3f5837aaf6f1302538599112ceef166994650cae692f186c` |
| `seed-frontiers.json`                           | `6548d5c3b43fdf5442c0bb3c54c10fbfd1f4d4719cbfd9b8078794c16c068e7f` |
| `seed-history.json`                             | `2081554ac5c753216ebb781a273ab730c270ca74983013099eadf50d1dddaf20` |
| `seed-replay-operators/verified.json`           | `38ca8c287d1fd3158c31f401729334bb5b2ad2ea108da387a8ec33dc3d9055ec` |
| `trials/out/summary.json`                       | `8445ca44421d3e9b09a4bf6cceba20d1199dea97b1f9b3e24af750f20221d876` |
| `trials/out/match-c1-b1-b2-c2.json`             | `ec3dd8ee6ca950dabdb95e49ef78b297f7f91afd7a4e0d899265a28e83eecd31` |
| `scripts.sha256`, 21 measurement files          | `8b49c09101c65f021cf800fd7d7ab9310c0d4b5883beb2e455582b2b103505d4` |

Output inventories cover the stopped stores and receipt cache. The last
column hashes the corresponding `<trial>-replay-operators/verified.json`.

| Trial | Output cut SHA-256                                                 | Replay verification SHA-256                                        |
| ----- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| c1    | `5ba66e84122a7a95ddaac75641705a86cec6adb00995facc6bfa718a06e235e3` | `87dd1e86b9dd90350b94f398bfd4362f8618f672561ebbeeafcc68d115afe587` |
| b1    | `74bf7c4d5b10420ffd3b9aff9830b7aeacffe199b6e0d11be6889d91e29736dd` | `27598cc8a8e667a482ef5e7b35290507997845fa047f0dc402290527771d322f` |
| b2    | `958f02c820eef4b0061f43a139fb5fbd389d7f6a2b35cb126a1488a9c36635a6` | `aa812f8a95d60d8b1da58a26dfa9ccdc1bfb36e87a4e081e164aad14281f7810` |
| c2    | `cdd60fadc513c5620cd4fa8cafd2c6e0b6f25b48be40445a93b9b6df8c9b6b47` | `7d97c81c6c0a72f133bf3f48237c616c9884f508a21ff5b3ec3a8ff3c08ee937` |

## Reproduction on the measurement host

The private directory `docs/evidence/j-watcher-restart-catch-up/.tmp/05/`
holds the scripts, logs, inventories, original copy in `cut/`, per-frame
evidence and stopped stores. The launchers also require the
original 13-03 catalogs and local operator vaults. Keep these files private.
To verify the saved reports without opening stores, run from the project root.

```sh
d=docs/evidence/j-watcher-restart-catch-up/.tmp/05
(cd "$d" && shasum -a 256 -c scripts.sha256)
bun --no-env-file "$d/tables.mts"
```

The following commands record the measurement sequence. They require a
fresh private copy of the scripts and original cut at the same relative
depth with unused output paths. The launchers refuse to overwrite results.
Running preparation again will produce a different cut as the networks
advance. To repeat the fixed comparison on these exact inputs, preserve
the closed `trials/out/seed/` directory and its two proof files and start
with the four trials.

```sh
set -eu
umask 077
d=docs/evidence/j-watcher-restart-catch-up/.tmp/05
run_watcher_trial() {
  bun run stand:status
  bun run stand:run --reason "05 $1 read-only restart" --timeout-ms 7200000 -- \
    bun --no-env-file "$d/trials/run.ts" "$@"
}
run_watcher_trial seed before-03
bun --no-env-file "$d/trials/analyze.ts" seed
bun run stand:status
bun run stand:run --reason "05 verify refreshed cut" --timeout-ms 180000 -- \
  bun --no-env-file "$d/proof.ts" seed
run_watcher_trial c1 seed
run_watcher_trial b1 seed "$PWD/$d/baseline.ts"
run_watcher_trial b2 seed "$PWD/$d/baseline.ts"
run_watcher_trial c2 seed
for label in c1 b1 b2 c2
do
  bun --no-env-file "$d/trials/analyze.ts" "$label" "$PWD/$d/seed-frontiers.json"
done
bun --no-env-file "$d/compare.ts" summary c1 b1 b2 c2
bun --no-env-file "$d/match.mts" c1 b1 b2 c2
for label in seed c1 b1 b2 c2
do
  bun run stand:status
  bun run stand:run --reason "05 $label offline W1 and W4 verification" --timeout-ms 180000 -- \
    bun --no-env-file "$d/replay/run.ts" "$d/cut" "$d/$label-replay-operators" \
      "$d/trials/out/$label" --prewarm-operators
done
bun --no-env-file "$d/tables.mts"
bun run stand:status
```

## Regression checks

The [controller tests](../../../core/__tests__/jurisdiction/rpc/dispute-recovery-controller.test.ts#L99)
compare an unbound suffix with a verified one at the safe head. They cover
an event exactly once at H + 1, an imported signer, reorgs, cancellation,
a pending prefix round and the next committed certification. The
[resume tests](../../../core/__tests__/jurisdiction/rpc/rpc-watcher-resume.test.ts)
also change the live registry during receipt verification. That regression
initially admitted height 43. Rechecking before admission leaves the scan
unpublished. The [history tests](../../../core/__tests__/jurisdiction/history/j-history-empty-rpc-ranges.test.ts)
cover gaps, overlapping scopes, pruning, rewind and corrupt records.
[Dispute recovery](../../../core/__tests__/jurisdiction/rpc/dispute-recovery.test.ts)
checks pre-crash start evidence and hash-only finalization.

The final focused run passed 210 tests with 3,919 assertions in 5.14 s.
The complete integration suite passed 57 tests with 1,448 assertions in
188.72 s under the lock. An earlier 180 s wrapper had expired during this
suite. The complete rerun used an eight-minute overall budget with the same
test deadlines. The full check passed 3 short gates and 38 parallel gates,
including frozen core and the 10 FinTS soundcheck gates. The temporary
Git setting applies to fixture repositories during that command only.

```sh
bun --no-env-file test \
  core/__tests__/jurisdiction/rpc/dispute-recovery-controller.test.ts \
  core/__tests__/jurisdiction/rpc/dispute-recovery.test.ts \
  core/__tests__/jurisdiction/rpc/dispute-event-body.test.ts \
  core/__tests__/jurisdiction/rpc/rpc-watcher-resume.test.ts \
  core/__tests__/jurisdiction/history/j-history-empty-rpc-ranges.test.ts \
  core/__tests__/jurisdiction/history/j-history-{consensus,pruning}.test.ts \
  core/__tests__/jurisdiction/history/j-prefix-consensus.test.ts \
  core/__tests__/jurisdiction/watchers/j-watcher-{poll-policy,drain-planning,receipt-batching}.test.ts \
  core/__tests__/jurisdiction/adapter/jadapter-watcher-ingress.test.ts
bun run stand:status
bun run stand:run --reason "05 l2-final isolated WAL verification" --timeout-ms 480000 -- \
  bun --no-env-file test \
  core/__tests__/network/jurisdiction/usdc/cache/ \
  core/__tests__/network/jurisdiction/usdc/usdc-watcher-gateway.test.ts \
  core/__tests__/network/jurisdiction/usdc/usdc-watcher-transport.test.ts \
  core/__tests__/jurisdiction/watchers/j-watcher-receipt-root.test.ts \
  core/__tests__/jurisdiction/watchers/j-watcher-backlog-drain.test.ts
bun run stand:status
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false bun run check
git diff --check
bun run stand:status
```
