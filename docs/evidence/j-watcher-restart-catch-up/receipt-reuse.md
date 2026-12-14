# Receipt reuse on a three-Runtime restart

[Ticket 04](../../../.scratch/j-watcher-restart-catch-up/issues/04-measure-receipt-reuse.md) ·
[Measurements](#comparison) · [Local report archive](#local-report-archive) ·
[Historical recount](#attribution-and-safety-checks) · [Inputs](#candidate-and-controls)

**Cold had the shortest mean time to the two fixed blocks, 47 min 30 s.**
Warm took 48 min 27 s and Control took 55 min 36 s. Warm removed 98.70% of
the receipt RPC calls to each watcher's own target. Ethereum caught up in
12 min 12 s. Arbitrum determined the end time of all four cache runs.

Keep persistent LevelDB for this PoC when receipt quota or Ethereum recovery
matters. Relative to Cold, Warm saved another 2,409 receipt calls to the six
individual targets and 21 min 42 s on Ethereum. The two runs per mode give
no evidence of an additional overall elapsed-time saving from persistence.

## Comparison

Arithmetic means of two launches per mode, in the order shown below.
Each change uses the unrounded mean of the named reference. Times are seconds.
A dash indicates an undefined percentage against a zero baseline.
Window 1 (W1 in the traffic tables) ends separately for each role and network.
Window 2 (W2) ends with the sixth pair. Neither traffic window includes preflight.

| Metric | Control | Cold | Warm | Cold vs Control | Warm vs Control | Warm vs Cold |
|---|---:|---:|---:|---:|---:|---:|
| HTTP attempts W1 | 4,601.5 | 3,750 | 2,773.5 | −851.5 (−18.50%) | −1,828 (−39.73%) | −976.5 (−26.04%) |
| HTTP attempts W2 | 7,471 | 6,212 | 6,258.5 | −1,259 (−16.85%) | −1,212.5 (−16.23%) | +46.5 (+0.75%) |
| RPC methods W1 | 14,428.5 | 12,054.5 | 9,597.5 | −2,374 (−16.45%) | −4,831 (−33.48%) | −2,457 (−20.38%) |
| RPC methods W2 | 22,059.5 | 24,103.5 | 29,017.5 | +2,044 (+9.27%) | +6,958 (+31.54%) | +4,914 (+20.39%) |
| Receipt RPC W1 | 4,759 | 2,471 | 62 | −2,288 (−48.08%) | −4,697 (−98.70%) | −2,409 (−97.49%) |
| Receipt RPC W2 | 6,134.5 | 3,993 | 2,994.5 | −2,141.5 (−34.91%) | −3,140 (−51.19%) | −998.5 (−25.01%) |
| Ethereum | 3,336.119 | 2,033.870 | 731.753 | −1,302.248 (−39.03%) | −2,604.365 (−78.07%) | −1,302.118 (−64.02%) |
| Arbitrum | 2,764.590 | 2,850.063 | 2,907.333 | +85.474 (+3.09%) | +142.744 (+5.16%) | +57.270 (+2.01%) |
| Both fixed blocks | 3,336.119 | 2,850.063 | 2,907.333 | −486.055 (−14.57%) | −428.785 (−12.85%) | +57.270 (+2.01%) |
| Gateway peak RSS, MiB | 145.578 | 225.384 | 229.649 | +79.806 (+54.82%) | +84.071 (+57.75%) | +4.266 (+1.89%) |
| Child peak RSS, MiB | 0 | 105.086 | 94.906 | +105.086 (—) | +94.906 (—) | −10.180 (−9.69%) |
| Allocated disk, MiB | 0 | 76.994 | 100.967 | +76.994 (—) | +100.967 (—) | +23.973 (+31.14%) |
| Compressed sets, MiB | 0 | 75.772 | 99.377 | +75.772 (—) | +99.377 (—) | +23.605 (+31.15%) |

The [projection](../../../.scratch/j-watcher-restart-catch-up/finalized-headers.md#projected-external-http-attempts-through-each-fixed-comparison)
was 38.4–38.6% fewer HTTP attempts in the first window. Warm measured 39.73%
against the same candidate in Control. Cold captured the combined
effect of in-flight sharing, disk reuse during a launch and their overhead.
These three configurations cannot isolate the time contribution of each mechanism.

| Run | HTTP W1 / W2 | RPC W1 / W2 | Receipt RPC W1 / W2 | Ethereum | Arbitrum | Last pair | Fixed | Through stop |
|---|---:|---:|---:|---:|---:|---|---:|---:|
| control1 | 4,675 / 7,316 | 14,586 / 21,567 | 4,783 / 6,138 | 3,331.400 | 2,828.011 | MM ETH | 3,331.400 | 3,332.123 |
| cold1 | 3,712 / 6,069 | 12,019 / 23,819 | 2,449 / 3,965 | 2,032.457 | 2,815.686 | MM ARB | 2,815.686 | 2,816.550 |
| warm1 | 2,770 / 6,297 | 9,597 / 29,219 | 62 / 3,121 | 733.980 | 2,903.005 | Hosted ARB | 2,903.005 | 2,903.655 |
| warm2 | 2,777 / 6,220 | 9,598 / 28,816 | 62 / 2,868 | 729.526 | 2,911.661 | MM ARB | 2,911.661 | 2,912.355 |
| cold2 | 3,788 / 6,355 | 12,090 / 24,388 | 2,493 / 4,021 | 2,035.284 | 2,884.440 | Hosted ARB | 2,884.440 | 2,885.332 |
| control2 | 4,528 / 7,626 | 14,271 / 22,552 | 4,735 / 6,131 | 3,340.837 | 2,701.168 | Hosted ETH | 3,340.837 | 3,341.631 |

The fixed-time spreads were 9.437 s, 68.754 s and 8.656 s in Control,
Cold and Warm. Warm was 57.270 s slower on average than Cold, within the Cold
spread. The reverse order on the second pass limits simple time-of-day bias.
Public provider load, live heights, batching and queue order still varied.
These are measurements of this history and provider budget, with no claim
of a statistically resolved slowdown or a production service level.

## Why the two windows differ

| Network and mode | HTTP W1 | RPC W1 | Receipt RPC W1 | HTTP W2 | RPC W2 | Receipt RPC W2 |
|---|---:|---:|---:|---:|---:|---:|
| Ethereum Control | 1,383 | 10,974 | 3,197 | 1,775 | 13,976 | 4,070 |
| Ethereum Cold | 1,224 | 9,261.5 | 1,618.5 | 2,590 | 19,319 | 2,887 |
| Ethereum Warm | 1,108 | 7,696 | 53 | 3,382.5 | 24,945.5 | 2,697.5 |
| Arbitrum Control | 3,218.5 | 3,454.5 | 1,562 | 5,696 | 8,083.5 | 2,064.5 |
| Arbitrum Cold | 2,526 | 2,793 | 852.5 | 3,622 | 4,784.5 | 1,106 |
| Arbitrum Warm | 1,665.5 | 1,901.5 | 9 | 2,876 | 4,072 | 297 |

The faster roles kept running. Between the two cutoffs, Control added 2,869.5
HTTP sends, Cold added 2,462 and Warm added 3,485. Ethereum's head start
in Warm let it verify much more new history. Across both networks, W2 header
RPC calls rose from 13,588 to 23,714.5. That increase of 10,126.5 outweighed
3,140 fewer receipt calls. Batching bundled multiple RPC items into each send.
Use W1 to compare the cost of the same target history and W2 to budget
traffic for the entire launch up to the last pair.

### What governs elapsed time

- In Control the last Ethereum watcher spent 3,033.486 s on receipt requests,
  including 2,961.758 s before the first send. The measured median HyperRPC
  spacing was about 12.50 s. For each phase, overlapping wall intervals of
  that watcher count once.
- In Cold, Arbitrum range calls occupied 87.59% and 81.16% of the last
  watcher's elapsed time. In Warm this rose to 91.94% and 92.35%. Warm
  receipt requests on that watcher occupied just 0.431 s and 0.384 s.
- In Warm, 2,502.947 s and 2,513.963 s elapsed between Gateway range intake
  and first page dispatch, including the shared queue and pacing. HyperSync
  served 642 and 644 pages through W2. Median spacing was 4.501 s in both,
  while median upstream range service took 375 and 354 ms. Of those pages,
  90 and 91 came from Hub after its own target. The waiting time is measured
  exposure to that queue. It is not a forecast of the time recoverable.
- **Next experiment** — increase the Arbitrum watcher range from 512 to 1,024
  on the same history under the existing page quota and both fresh passes.
  Measure actual pages per range, queue time, timeouts, memory and verification
  time. Extra pagination could erase the benefit. No tuning was applied here.

## What was reused

The independent untimed preparation started empty. Only its Gateway preload
declined reservations above the two saved maxima. It declined 1,821 sets and
waited for 1,976 accepted writes to complete. Once closed, a copy was reopened
through the production child in 71 ms and checked by network, height and hash.
All lookups and encoded byte totals matched. A height without a receipt
request is outside the coverage denominator.

| Network | Inclusive preparation bounds | Requested and present | Unrequested heights | Gaps | Above cut | Compressed bytes |
|---|---|---:|---:|---:|---:|---:|
| 11155111 | 12,296,040–12,297,408 | 1,306 / 1,306 | 63 | 0 | 0 | 42,583,799 |
| 421614 | 336,048,102–336,105,263 | 670 / 670 | 56,492 | 0 | 0 | 1,471,650 |

The [archived inventory](#local-report-archive) includes individual block hashes, payload
digests and unrequested ranges. The reopened and closed seed used 44,737,944
file bytes and 44,810,240 allocated bytes. The entry SHA-256 was
`9c36b52823b7e7261e6bcf5c26270feb8d630b9993ddf4b50d5be21771c31288`.
Each Warm launch copied the same closed seed and verified its file manifest
SHA-256 `bd8cec38cc3b37d7750f9111afcb8f4b819277bad9e823e78fd277b4fe175048`.
Each Cold launch verified an empty directory.

| Run | Prior hits W1 | Current hits W1 | Joined W1 | Misses W1 | Prior hits all | Current hits all | Joined all | Misses all |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| cold1 | 0 | 1,706 | 580 | 2,443 | 0 | 3,507 | 973 | 3,983 |
| warm1 | 4,577 | 96 | 0 | 56 | 4,577 | 1,716 | 1,696 | 3,121 |
| warm2 | 4,577 | 96 | 0 | 56 | 4,577 | 1,424 | 2,202 | 2,879 |
| cold2 | 0 | 1,668 | 574 | 2,487 | 0 | 3,702 | 925 | 4,042 |

Each physical lookup belongs to its initiator. Other consumers joining the
same in-flight read appear under Joined. A hit comes from the seed until a
completed write replaces that identity. Control uses no cache lookups or
joins. The six direct attachment receipt calls per trial explain why 56
watcher misses produced 62 receipt RPC items in each Warm first window.

| Run | Local Gateway W2 | Settle W2 | IPC W2 | Accepted / written all | Written after own through last | Skipped all | Open ms | Lookup p50 / p95 ms | Put p50 / p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| control1 | 6,780 | 0 | 0 | 0 / 0 | 0 | 0 | — | — | — |
| cold1 | 6,806 | 303 | 10,902 | 3,412 / 3,412 | 1,409 | 1,516 | 3 | 0.81 / 59.49 | 28.35 / 61.56 |
| warm1 | 7,841 | 202 | 11,737 | 2,323 / 2,323 | 2,294 | 2,473 | 65 | 6.64 / 55.47 | 35.97 / 68.89 |
| warm2 | 7,760 | 207 | 11,210 | 2,330 / 2,330 | 2,299 | 2,697 | 67 | 7.94 / 55.49 | 31.71 / 67.19 |
| cold2 | 7,042 | 332 | 11,248 | 3,504 / 3,504 | 1,498 | 1,394 | 2 | 0.77 / 49.77 | 26.80 / 69.75 |
| control2 | 7,128 | 0 | 0 | 0 / 0 | 0 | 0 | — | — | — |

“All” includes shutdown. Local `xln_settleReceipts` calls include confirmations
and cancellations. IPC covers lookup and put, including queue time. Completed
writes use completion time and the first successful confirming role. Skips
were superseded or cancelled reservations. There were zero capacity skips,
outages, evictions, unavailable lookups or write failures. RSS figures are
separate process peaks including instrumentation. They need not coincide.
Disk allocation sums file blocks after close, including indexes, manifests
and logs. File size and allocation can differ. The measurements cover
these payload sizes only, well below the configured eviction limits.

## Six watcher positions

Each launch authenticated 137,543 role/network blocks, including 135,667
previously scanned blocks and 1,876 new blocks. The first header request
includes the certified predecessor. The first authenticated block follows it.

| Role | Chain | Certified | Saved scan | First header RPC | Repeated | New | Fixed |
|---|---|---:|---:|---|---:|---:|---:|
| Hosted | ETH | 12,296,054 | 12,297,359 | 12,296,054–12,296,069 | 1,305 | 81 | 12,297,440 |
| Hub | ETH | 12,296,950 | 12,297,408 | 12,296,950–12,296,965 | 458 | 32 | 12,297,440 |
| MM | ETH | 12,296,039 | 12,297,342 | 12,296,039–12,296,054 | 1,303 | 98 | 12,297,440 |
| Hosted | ARB | 336,048,695 | 336,105,263 | 336,048,695–336,049,207 | 56,568 | 512 | 336,105,775 |
| Hub | ARB | 336,086,263 | 336,105,191 | 336,086,263–336,086,775 | 18,928 | 584 | 336,105,775 |
| MM | ARB | 336,048,101 | 336,105,206 | 336,048,101–336,048,613 | 57,105 | 569 | 336,105,775 |

Times start at `funded-onchain.startedAt`, including preflight. Rates and
durations use each watcher's first `watcher.authenticated_range` containing
the milestone. Each chain time is the slowest of its three roles. Overall
time is the slower chain. The stop time includes final probes and shutdown.
WAL replay was 158.30–1,105.21 ms per Runtime. It runs once for both chains.

No pair had reached its live startup target at the fixed stop. J readiness
was pending in 36/36 cases and the market was still waiting for J in all
six launches. These timings cannot establish live readiness. Each row
below reports the last authenticated height and live target at that launch.
The elapsed observation limit for each row is “Through stop” in the run table.
Per-pair counts include shared requests and cannot be summed across roles.

| Run | Role | Chain | WAL ms | Saved s | Fixed s | Last verified | Live target | HTTP W1 / W2 | RPC W1 | Receipt RPC W1 | Prior / current / joined / miss W1 |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| control1 | Hosted | ETH | 361.56 | 2993.306 | 3205.706 | 12297494 | 12331322 | 546 / 566 | 4567 | 1342 | 0 / 0 / 0 / 0 |
| control1 | Hosted | ARB | 361.56 | 2810.239 | 2828.011 | 336115767 | 337461159 | 1367 / 1584 | 1464 | 665 | 0 / 0 / 0 / 0 |
| control1 | Hub | ETH | 862.59 | 1217.560 | 1279.897 | 12298262 | 12331322 | 274 / 686 | 1773 | 497 | 0 / 0 / 0 / 0 |
| control1 | Hub | ARB | 862.59 | 1030.517 | 1089.093 | 336129271 | 337461170 | 474 / 2224 | 508 | 221 | 0 / 0 / 0 / 0 |
| control1 | MM | ETH | 158.30 | 3105.840 | 3331.400 | 12297463 | 12331322 | 634 / 634 | 4792 | 1382 | 0 / 0 / 0 / 0 |
| control1 | MM | ARB | 158.30 | 2764.901 | 2791.813 | 336117221 | 337461168 | 1380 / 1622 | 1482 | 676 | 0 / 0 / 0 / 0 |
| cold1 | Hosted | ETH | 382.22 | 1985.175 | 2032.457 | 12298710 | 12331588 | 541 / 963 | 4063 | 838 | 0 / 504 / 293 / 544 |
| cold1 | Hosted | ARB | 382.22 | 2779.733 | 2802.138 | 336106039 | 337469934 | 1122 / 1127 | 1228 | 429 | 0 / 236 / 6 / 422 |
| cold1 | Hub | ETH | 879.52 | 1027.956 | 1102.863 | 12298710 | 12331588 | 215 / 713 | 1676 | 488 | 0 / 0 / 0 / 487 |
| cold1 | Hub | ARB | 879.52 | 1138.355 | 1201.310 | 336124663 | 337469945 | 492 / 1545 | 543 | 221 | 0 / 0 / 0 / 220 |
| cold1 | MM | ETH | 161.49 | 1920.542 | 1969.360 | 12298695 | 12331587 | 547 / 973 | 4100 | 870 | 0 / 473 / 276 / 593 |
| cold1 | MM | ARB | 161.49 | 2793.141 | 2815.686 | 336105957 | 337469936 | 884 / 884 | 989 | 183 | 0 / 493 / 5 / 177 |
| warm1 | Hosted | ETH | 477.62 | 687.505 | 733.980 | 12299574 | 12331813 | 458 / 1237 | 3226 | 1 | 1291 / 50 / 0 / 0 |
| warm1 | Hosted | ARB | 477.62 | 2884.777 | 2903.005 | 336106039 | 337477362 | 698 / 698 | 800 | 1 | 659 / 5 / 0 / 0 |
| warm1 | Hub | ETH | 1068.31 | 300.674 | 329.921 | 12299574 | 12331813 | 187 / 1050 | 1239 | 51 | 437 / 0 / 0 / 50 |
| warm1 | Hub | ARB | 1068.31 | 1084.327 | 1138.340 | 336128759 | 337477379 | 264 / 1450 | 294 | 7 | 214 / 0 / 0 / 6 |
| warm1 | MM | ETH | 223.95 | 682.910 | 723.547 | 12299575 | 12331812 | 463 / 1349 | 3231 | 1 | 1306 / 36 / 0 / 0 |
| warm1 | MM | ARB | 223.95 | 2808.284 | 2835.279 | 336107493 | 337477365 | 700 / 722 | 807 | 1 | 670 / 5 / 0 / 0 |
| warm2 | Hosted | ETH | 453.38 | 686.737 | 729.526 | 12299574 | 12332050 | 458 / 1259 | 3226 | 1 | 1291 / 50 / 0 / 0 |
| warm2 | Hosted | ARB | 453.38 | 2871.214 | 2893.640 | 336106039 | 337484647 | 704 / 709 | 800 | 1 | 659 / 5 / 0 / 0 |
| warm2 | Hub | ETH | 1058.01 | 305.942 | 335.908 | 12299574 | 12332050 | 187 / 1056 | 1239 | 51 | 437 / 0 / 0 / 50 |
| warm2 | Hub | ARB | 1058.01 | 1034.665 | 1088.675 | 336128759 | 337484664 | 258 / 1466 | 294 | 7 | 214 / 0 / 0 / 6 |
| warm2 | MM | ETH | 187.34 | 673.213 | 718.987 | 12299591 | 12332050 | 463 / 1278 | 3231 | 1 | 1306 / 36 / 0 / 0 |
| warm2 | MM | ARB | 187.34 | 2889.134 | 2911.661 | 336105957 | 337484650 | 707 / 707 | 808 | 1 | 670 / 5 / 0 / 0 |
| cold2 | Hosted | ETH | 450.36 | 1982.837 | 2035.284 | 12298742 | 12332292 | 540 / 973 | 4049 | 824 | 0 / 518 / 281 / 542 |
| cold2 | Hosted | ARB | 450.36 | 2866.436 | 2884.440 | 336106039 | 337491961 | 1146 / 1146 | 1246 | 446 | 0 / 219 / 0 / 445 |
| cold2 | Hub | ETH | 1105.21 | 978.473 | 1040.806 | 12298758 | 12332292 | 215 / 830 | 1676 | 488 | 0 / 0 / 0 / 487 |
| cold2 | Hub | ARB | 1105.21 | 1070.599 | 1142.592 | 336127735 | 337491974 | 499 / 1628 | 569 | 221 | 0 / 0 / 0 / 220 |
| cold2 | MM | ETH | 208.12 | 1967.783 | 2022.567 | 12298727 | 12332291 | 546 / 979 | 4100 | 870 | 0 / 473 / 291 / 578 |
| cold2 | MM | ARB | 208.12 | 2848.462 | 2870.934 | 336105957 | 337491962 | 922 / 927 | 1024 | 218 | 0 / 458 / 2 / 215 |
| control2 | Hosted | ETH | 427.43 | 3116.094 | 3340.837 | 12297462 | 12332515 | 546 / 546 | 4567 | 1342 | 0 / 0 / 0 / 0 |
| control2 | Hosted | ARB | 427.43 | 2665.021 | 2683.042 | 336121399 | 337501091 | 1364 / 1723 | 1464 | 665 | 0 / 0 / 0 / 0 |
| control2 | Hub | ETH | 1077.46 | 1165.934 | 1240.848 | 12298326 | 12332516 | 215 / 547 | 1676 | 488 | 0 / 0 / 0 / 0 |
| control2 | Hub | ARB | 1077.46 | 1075.343 | 1129.408 | 336121079 | 337501115 | 476 / 2517 | 508 | 221 | 0 / 0 / 0 / 0 |
| control2 | MM | ETH | 221.59 | 3003.504 | 3215.901 | 12297479 | 12332515 | 551 / 571 | 4573 | 1343 | 0 / 0 / 0 / 0 |
| control2 | MM | ARB | 221.59 | 2678.452 | 2701.168 | 336120805 | 337501094 | 1376 / 1722 | 1483 | 676 | 0 / 0 / 0 / 0 |

## Attribution and safety checks

[Ticket 01](readme.md#fixed-comparison) used an older candidate. Before
launching, `measurement/analysis/history.ts` verified the
[four log digests](readme.md#baseline-records), the per-method and page counts for all 12
role/network observations, and both rows of historical HTTP totals.

| Historical run | Own fixed | Last fixed | Preflight through last / later | Last fixed seconds |
|---|---:|---:|---:|---:|
| 1 | 4,566 | 7,457 | 59 / 4 | 3,303.027 |
| 2 | 4,548 | 7,547 | 59 / 4 | 3,315.891 |

The old trace recorded method names only for selected prefixes. The
new preload in `measurement/trace.ts` checks outgoing methods against a
read-only list and identifies HyperSync queries separately. It logs send
time before each physical external request and receives status separately.
It covers fetch and standalone ethers sends, including six startup sends
absent from the old instrumentation. Provider latency measures the interval
from send to transport response. Local Gateway duration includes queueing.
HyperSync service timing also covers response body processing.

- Each physical packet counts once, including retries, archive sends and
  individual HyperSync pages. A page contributes no JSON-RPC items. Local
  Gateway, archive proxy and IPC hops contribute no external sends.
- `measurement/analysis/traffic-trace.ts` checks network, height
  and block hash, then connects read and shared events by request number
  to the upstream dispatch. Control and archive sends use transport IDs.
  Joins after dispatch still count as consumers. A send belongs to the first
  window when any consumer's fixed time is at or after the send. Global
  method counts include the full packet. Individual counts attribute only
  the items served to that pair. Both networks sum exactly to the global
  HTTP, RPC and receipt counts.
- Each launch added 65 preflight sends through the last target and four
  final pin probes. Five additional non-preflight sends across all launches
  fell after the last cutoff. The complete audit covered 40,302 timed-run
  sends and 5,805 separate preparation sends. All returned HTTP 200.
  There were zero HTTP 429 responses, observed throttle warnings or retries
  following failed external HTTP sends. The trace did not decode every
  upstream JSON-RPC error inside HTTP 200.
- Five local Gateway requests returned JSON-RPC code 503 before the
  last target. In control1 three receipt requests expired after about 60 s,
  two before their own target. In cold2 one receipt request expired after
  about 60 s. None of the four dispatched an external send on that transport.
  A warm1 header batch returned 16 errors after 5 s. Later successful reads
  covered all 41 affected heights. These sends are included. In the JSON,
  `gatewayErrors` counts error items by request start, including replies
  during shutdown. `failedRepliesWithinWindow` requires a reply in the
  window and reports subsequent read coverage even when batches changed.
- No execution or C2R authority file was supplied. The Gateway denied all
  72 execution authority probes on main, current and history routes in the
  before/after checks. The traces count 108 local `xln_executionAuthority`
  calls including startup. All 48 current/history pin checks matched both the returned
  hash and the locally recomputed header hash before and after each trial.
  Zero public signing or submission attempts occurred. The preparation
  received the same route checks. No financial journey or signed outage ran.

## History and replay checks

`measurement/analysis/observation.ts` joins the
two fresh, independent passes, including predecessor headers and every
HyperSync page, to each successfully authenticated range. The in-memory
observer runs after the production receipt proofs, second pass and
expected-parent checks. All hits passed the same validation. Only
successful ranges enter the history comparison. Failed polls still
contribute to traffic and elapsed time.

- Across all launches, 2,229 ranges had 4,458 fresh passes. Clipping the
  last accepted range to the fixed block yielded 825,258 role/network
  blocks. For each of the six pairs the header sequence, selected receipt
  blocks, ordered authenticated log proofs and reorg decisions matched
  across all trials. Each launch had 4,676 receipt blocks and 65,880
  authenticated log records through the cutoffs. No rewind was observed.
  All 36 first-page comparisons matched the [ticket 02 trace](../../../.scratch/j-watcher-restart-catch-up/issues/02-watcher-receipt-hashes.md#public-read-only-trace-2026-12-13).
- `measurement/replay.ts` verified the 560-frame prefix
  with 106 ordered outputs and all six restored watcher positions.
  The original cut replayed 154 frames from checkpoints. The six stopped
  WALs replayed 250, 218, 248, 245, 226 and 251 frames per worker setting,
  1,438 in total including 514 beyond the original cut.
- On independent input copies `measurement/replay-worker.ts`
  checked actual pool sizes of one and four. Each corresponding frame
  matched on Runtime, Entity and Account roots, ordered events, effects,
  continuations and outbox digest. No divergent frame occurred. Live
  launches finish at different heights, so each worker comparison uses the
  same committed input for both passes. Only fixed histories are compared
  across launches.

## Candidate and controls

- Bun 1.4.3 on Darwin arm64, branch `testnets_deploy`, dirty HEAD
  `66ab63da35948488a2f7ebcc3783c8c8dc542d5d`. The 130-file production
  source digest was `2d34c2b267f1282dbcc6a65ab02e45b32f7ee38fcb5d29a8edc7db6d3cd57502`.
  Candidate fingerprint `071dcf4aedb002b0edfd174c9f91980f9579f9cbcea28360a76d8a12e531ead5`.
  `measurement/analysis/compare.ts` checks source and
  route equality, normalized launchers, chronology and input digests.
- The recovered archive manifest SHA-256 was
  `d4290e03cc5a7fdd15a8a6dfca8b930196b9cd1f35a1fc14c507ea5fab921fd1`.
  All 119 files were verified before copying and after execution. Each
  fresh trial used 36 verified database files per role. No original store
  was opened for writing. `measurement/launch.ts` checked
  three Runtime IDs, four operator signers, Hosted ownership, previous
  owner and binding between runs against the retained evidence. It read
  vaults in place. Offline Hosted replay was keyless.
- The archived preparation launcher and the previous run's publication
  journal were unavailable. The launch derives from the pinned trial-2
  script. It checks the previous owner and the new run binding against
  the [host-local inputs](#reproduction-on-the-measurement-host).
  The previous journal digest was not rechecked. The current launches
  verified their publication boundaries directly.
- After the original temporary files disappeared during the experiment,
  the launcher used a private copy of the same 11 verified inputs. Only the
  directory constant changed. The seed and control1 used the original input
  directory. The old four logs are no longer at the historical paths.
  Their verified hashes and recount remain in the historical JSON.
- Each launch restarted the Gateway. Control omitted `POC_RECEIPT_CACHE_DIR`
  from both Gateway and supervisor and disabled the cache. Cold and Warm
  used distinct directories, one fresh child per launch and an empty child
  environment. The parent used `receiptSession` to give Gateway settings
  to the supervisor and Gateway, and `sessionWatcherEnv` with only each
  role's own watcher credentials to the Runtimes. Both chain flags and
  actual `xln_getReceiptBatch` traffic were checked for every pair.
- The same bound RPC routes and archive process served all three modes.
  Ethereum used 32 blocks per poll, 16 headers per batch and HyperRPC
  receipt batches of up to 24 calls with 12.5 s spacing. Arbitrum used
  512 blocks per poll, HyperSync with 4.5 s spacing and one receipt per
  archive read, up to four concurrent per watcher. The standard header
  and receipt pacers were both set to 750 ms.
- The [shared receipt limits](../../runtime/usdc-poc-session.md#shared-historical-receipts)
  were 512 MiB and 32 MiB compressed by network, 64 MiB retained JSON,
  4,096 live IDs, 180 s pending lifetime, 96 outstanding writes, 512
  in-flight IPC requests, 3 s
  operations, 15 s startup and retry delays of 100, 200 and 400 ms.
  The warm cap was absent in every timed trial.

## Local report archive

The measurement host retains seven JSON files and 18 measurement scripts in
`docs/evidence/j-watcher-restart-catch-up/.tmp/reports-04/`.
In that directory, check that `shasum -a 256 manifest.sha256` returns
`0d4a381187b368fae7f07a9a987866b6a992e4ec63520c6103be0dcd1f809121`.
Then run `shasum -a 256 -c manifest.sha256` to verify all 25 files.

| File                          |   Bytes | SHA-256                                                            |
| ----------------------------- | ------: | ------------------------------------------------------------------ |
| `baseline.json`               |  74,228 | `4689bf5ea7caef323797b5902f201ee6de91163afe336e906b496d2b1294d71d` |
| `historical-counters.json`    |  20,484 | `a2f622fba9cf5179c7d385d8f9f9823fa43c74ba4c76ac9dad88c7c6f2434235` |
| `measurement-inputs.json`     |   1,050 | `9397fa4e24360a94eb853067b7441368c26a9c0781d8e0d7b832b74aec52a6d2` |
| `receipt-reuse.json`          | 884,787 | `77027ecb7310fc5bc39d82153a7df192ab7f4e125bad614e5c3934cd5f1bf360` |
| `shared-receipt-cache.json`   |   9,922 | `3cae372ee43844d59cc227a1b604ac31148055d18438245fe03ed571526dff31` |
| `warm-inventory.json`         | 577,429 | `61079b416d11e7c4a920e51d0c8ef7643387f94ce5f07b1ce9d8bb4b2d809784` |
| `watcher-receipt-hashes.json` |  26,763 | `5a01168b8c888de918d4b016ae27e82408eeede25268145fd4f1ad9c5c61cf2e` |

`receipt-reuse.json` also records the 18 script hashes under
`measurementSources`. Git ignores the archive and the working copies.

## Reproduction on the measurement host

Verify the [archive](#local-report-archive) first. Copy its `measurement/`
directory and the five JSON files other than `receipt-reuse.json` and
`warm-inventory.json` beside this report, preserving relative paths.
Run the working copies so that imports resolve and new exports leave the
originals intact.

`measurement/launch.ts` checks both the historical base commit
and the digest of the 130 source files. A clean checkout of the cache changes
alone cannot reproduce that combination. The measurement host retains the
exact source overlay in `.tmp/candidate-04/source/` and its file hashes in
`.tmp/candidate-04/sources.json`, relative to this report. Use that overlay
over the base recorded above with the measurement files in place. The
overlay includes the concurrent Hosted wallet changes. The overlapping
batch cancellation fix was made after these trials.

The launcher also reads three local records under
`docs/evidence/usdc-metamask-ticket13/` on that host.

- `recovery-public-runtime-restore.json` identifies the previous owner.
- `redeploy-13-02-fresh-anchors.json` binds the old and new runs.
- `redeploy-13-02-funding-renewed-executed.json` must match the funding digest.

Use the repository root, pinned sources, original vault location, configured
provider bindings, ignored archive, replay verification and private
`.tmp/inputs-04`. The measurement requires these private inputs. The published
files contain no vaults, credentials, request headers, settlement identifiers
or raw responses. Keep existing trial directories intact. The launcher
requires unused output paths and fails if a label already exists.

The historical recount originally ran as `measurement/history.ts` before the
analyzers moved into `measurement/analysis/`. To repeat that step, the
four historical logs must first be available at the paths in `baseline.json`.
The remaining collection commands below show the common form using the
explicit input directory. For the seed and control1 the original invocation
omitted this final argument. An earlier untimed seed attempt exited at
archive bind with `EADDRINUSE` before any upstream sends. It contributed
no inputs or measurements.

```sh
set -e
e=docs/evidence/j-watcher-restart-catch-up
t="$e/.tmp"
m="$e/measurement"
v="$HOME/Library/Application Support/XLN/usdc-poc-vaults/1e6c44e4-f0c6-46fe-976c-8e464fcb1041"
inputs="$PWD/$t/inputs-04"

# Historical logs only
bun --no-env-file "$m/analysis/history.ts"
```

Run each command to completion. The outer budget is 7,200 s for a launch
and 180 s for each replay or database inspection. The launcher has an
internal 7,140 s stop budget. In the following commands, `snapshot_report`
and `trial_report` are the verified JSON paths printed by the corresponding
replay, which creates a fresh private directory on each invocation.
Keep each `trial_report` with its corresponding stopped trial. The report
records the input manifest and WAL digests but carries no trial label.
For this series, each replay finished after its trial stopped and before
the next launch, in the order listed above.

```sh
run_restart_measurement() {
  local reason="$1" budget="$2"
  shift 2
  bun run stand:status &&
    bun run stand:run --reason "$reason" --timeout-ms "$budget" -- bun --no-env-file "$@"
}

run_restart_measurement watcher-04-snapshot 180000 "$m/replay.ts" snapshot "$v"
run_restart_measurement watcher-04-seed2 7200000 "$m/launch.ts" prepare "$v" seed2 "$inputs"
bun --no-env-file "$m/stopped.ts" seed2
w="$t/measure-04-seed2"
run_restart_measurement watcher-04-seed-inventory 180000 "$m/warm.ts" prepare \
  "$w/cache" "$w"/funded-readiness-*/gateway.log "$t/warm-04" "$t/warm-04.json"
bun --no-env-file "$m/analysis/trial.ts" seed2

# Repeat this block for control1, cold1, warm1, warm2, cold2, control2 in order.
label=control1
mode=${label%?}
w="$t/measure-04-$label"
run_restart_measurement "watcher-04-$label" 7200000 "$m/launch.ts" "$mode" "$v" "$label" "$inputs"
bun --no-env-file "$m/stopped.ts" "$label"
if [ "$mode" = warm ]
then
  run_restart_measurement "inspect-$label" 180000 "$m/warm.ts" inspect \
    "$w/cache" "$w"/funded-readiness-*/gateway.log "$w/inventory.json" "$t/warm-04.json"
elif [ "$mode" = cold ]
then
  run_restart_measurement "inspect-$label" 180000 "$m/warm.ts" inspect \
    "$w/cache" "$w"/funded-readiness-*/gateway.log "$w/inventory.json"
fi
run_restart_measurement "replay-$label" 180000 "$m/replay.ts" "$w" "$v"
bun --no-env-file "$m/analysis/trial.ts" "$label" "$trial_report"

# After the sixth block
bun --no-env-file "$m/analysis/compare.ts" 6 "$snapshot_report"
bun run stand:status
```

For the completed series the aggregate can be regenerated directly from
the six verified private metrics files and the saved snapshot replay.
The analyzer checks the launcher and log hashes before computing the means.

```sh
bun --no-env-file "$m/analysis/compare.ts" 6 "$t/replay-04-VLlVVy/verified.json"
```

In the [archived](#local-report-archive) `receipt-reuse.json`, `statistics` contains both
samples, means, spreads and changes. Under each trial, `pairs` holds timing,
positions, readiness and proof digests. `traffic.pairs` and `traffic.networks`
include method breakdowns, status counts and latency distributions.
`cache.pairs`, `cache.resources`, `cache.providerBatches` and `cadence`
cover cache events, disk/RSS, service and queue time. `metadata`, `safety`,
`replay` and `logsSha256` bind the inputs and checks. The measurements apply
to the recorded dirty candidate. They do not authorize a release.
