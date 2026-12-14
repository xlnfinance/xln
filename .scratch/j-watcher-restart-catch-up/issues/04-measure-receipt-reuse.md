# 04: Measure cold and warm restarts on the original WAL

Type: implementation
Category: enhancement
Completed: yes
Status: ready-for-agent
Blocked by: 03

## What to build

Measure the [shared receipt cache](03-shared-receipt-cache.md) against
[ticket 01](01-measure-restart-catch-up.md) for all three roles on both
networks. Repeat each of three configurations on the same candidate and
input history. All three use the same watcher and provider paths.

| Configuration | Starting state | Comparison |
|---|---|---|
| Control | Receipt caching and sharing disabled | Cost of fetching receipts for each watcher |
| Cold | Sharing enabled, empty cache | Change from control due to reuse within the launch and cache overhead |
| Warm | Sharing enabled, identical populated cache for each repeat | Additional change from cold due to prior writes |

Report changes in HTTP traffic and elapsed time separately.

### Inputs on the measurement host

Use the verified copy of the [ticket 01 history](../../../docs/evidence/j-watcher-restart-catch-up/readme.md#cursor-and-market-readiness).
The original temporary store directories are incomplete. The recovered
LevelDB files have different directory digests. All 560 WAL frames and
106 ordered outputs through the restored heads matched both retained trials.
TS replay from the checkpoints matched across one and four workers for
154 frames and all six watcher positions.

The following paths are local to the measurement host. Keep private data
out of Git and published evidence.

- Under `docs/evidence/j-watcher-restart-catch-up/.tmp/`, verify
  `local-originals/manifest.sha256` before copying `local-originals/snapshot/`.
  The manifest SHA-256 is `d4290e03cc5a7fdd15a8a6dfca8b930196b9cd1f35a1fc14c507ea5fab921fd1`.
  See `replay-verification/summary.json` and
  `replay-verification/parity-S7vcQr/vault-check.json` for the checks.
- Use the [recorded run ID](../../../docs/evidence/j-watcher-restart-catch-up/readme.md#baseline-records)
  to select `~/Library/Application Support/XLN/usdc-poc-vaults/<runId>/`
  for `hub`, `mm` and `user-technical-vault`. Offline Hosted replay is keyless.
  The live Hosted server needs its technical seed. Verify the three Runtime
  IDs and four operator signers against the baseline. Keep vaults out of
  trial copies, the Gateway and the cache child.
- Adapt copies of `local-originals/scripts/trial-2/run.mts` and
  `local-originals/scripts/trace.ts`. The [original preparation command](../../../docs/evidence/j-watcher-restart-catch-up/readme.md#reproduction-on-the-measurement-host)
  depends on a missing launcher. The parent of trial 2's `launch.logRoot`
  contains the preparation files, catalogs, funding inputs and
  `arb-archive.mts`. Verify their bindings before use. Pass the vault root
  explicitly to the launcher and update its role-specific reads. Preserve
  the archived scripts and snapshot.

The old launcher also reads a previous run's `preparation.json` and
`egress.jsonl` from temporary paths that no longer exist. Preserve the
owner comparison using the [host-local owner and run binding records](../../../docs/evidence/j-watcher-restart-catch-up/receipt-reuse.md#reproduction-on-the-measurement-host).
The [historical journal digest](../../../docs/evidence/j-watcher-restart-catch-up/readme.md#baseline-records)
documents the earlier run only. Verify each new run's publication boundary
directly and record which historical checks could be reproduced.

### Two windows for upstream HTTP attempts

Count physical sends from launch using the same three roles in both windows.
Include retries and HyperSync pages. Report preflight separately. Read
`gateway.log` and `arb-archive.log` under each trial's `launch.logRoot` and
verify [the recorded log digests](../../../docs/evidence/j-watcher-restart-catch-up/readme.md#baseline-records).
These four traces are still outside the snapshot archive.

| End of window | Ticket 01 trial 1 | Ticket 01 trial 2 |
|---|---:|---:|
| Each role and network reaches its own fixed target | 4,566 | 4,548 |
| The last of the six pairs reaches its fixed target | 7,457 | 7,547 |

Faster watchers keep fetching and warming the cache after their own target.
The [38.4–38.6% projection](../finalized-headers.md#projected-external-http-attempts-through-each-fixed-comparison)
applies only to the first window. Use these counts to check attribution on
the old traces. They set no performance threshold for new runs.

## Acceptance criteria

- [x] Run repeated control, cold and warm comparisons sequentially under the
      stand lock. Start every launch from a fresh verified copy of the cut.
      Keep the candidate, roles, `runId`, routes, pacing and batch sizes
      fixed. Verify the source manifest again after the trials.
- [x] Verify a read-only Gateway with no execution authority on either
      network across the main, current and history routes. Check all
      upstream traces for signing and submission attempts, including
      preflight and the archive process. Require zero public submissions.
- [x] Before and after each trial check both [fixed heights and hashes](../../../docs/evidence/j-watcher-restart-catch-up/readme.md#fixed-comparison)
      against the recorded pins on current and historical routes. Record
      actual live startup targets separately. Verify the launcher enables
      the [watcher interface](02-watcher-receipt-hashes.md) for all six pairs.
- [x] Parse `{height, blockHash}` in the trace and correlate each upstream
      attempt with every consumer. Count it once globally, even for a shared
      batch. For the first window include it once if any served pair is still
      inside its window at send time. Separate local confirmations and IPC
      from external HTTP. Reproduce both rows above from the original logs.
- [x] Prepare a separate warm directory outside timed runs. Admit only
      watcher-confirmed writes up to the highest saved scan on each network
      (Ethereum 12,297,408 and Arbitrum 336,105,263). Wait for write results,
      close and reopen the database through the child, then record network,
      height, hash and gaps. Give each warm repeat a copy of that closed
      database. A completed cold run can already contain newer blocks.
- [x] Restart the Gateway for each trial and its child for each cache run.
      Verify an empty directory for cold runs and identical contents for warm runs.
      Distinguish prior-launch hits, current-launch hits, shared in-flight
      reads and skipped stores. Report warming beyond individual targets.
- [x] For all six role and network pairs, report saved and certified heights,
      first RPC range, repeated and new blocks, receipt hits and misses,
      HTTP attempts, RPC method counts, retries, throttling and elapsed time.
      Report HTTP totals for both windows and work after individual targets.
      Record cache outages, open time, IPC time, peak memory, actual disk
      usage and tested limits.
- [x] Compare authenticated observations and reorg decisions on the fixed
      history. Verify both fresh header passes. On identical committed inputs
      compare TS W1 and W4 roots, ordered events, effects and outbox digests
      per frame. Investigate the first divergence before attributing any
      improvement to caching.
- [x] Report WAL replay, J readiness and market readiness separately.
      For an unreached milestone give elapsed time, last verified height
      and first failure. Save candidate identity, input digests, commands,
      results and run-to-run variation under
      [restart evidence](../../../docs/evidence/j-watcher-restart-catch-up/readme.md).

Keep the signed 60-second outage and authorized public journey with
ticket 13 of the [MetaMask PoC](../../usdc-poc-metamask-only/spec.md).

## Comments

### 2026-12-14 — verified on the original WAL

The [report and commands](../../../docs/evidence/j-watcher-restart-catch-up/receipt-reuse.md)
cover all nine criteria. The [local archive](../../../docs/evidence/j-watcher-restart-catch-up/receipt-reuse.md#local-report-archive)
holds the six trial records and the warm inventory.

1. The stand ran Control, Cold, Warm, Warm, Cold and Control in sequence.
   All six used independent copies of the same cut. All 119 archive files,
   the 130-file candidate digest, route bindings and role identities matched.
   The final manifest SHA-256 matched the expected value.
2. The Gateway denied all 72 authority probes immediately before and after the
   six trials. There were 108 local authority calls including startup. The audit covered 40,302
   external sends in trial traces and 5,805 during warm preparation,
   including preflight and archive. Zero public signing or submission attempts.
3. All 48 before/after pin checks matched. All 36 role/network observations
   used the watcher receipt interface. The report separates live targets,
   authenticated heights and fixed milestones.
4. The [four-log recount](../../../docs/evidence/j-watcher-restart-catch-up/receipt-reuse.md#attribution-and-safety-checks)
   matched 4,566 / 4,548 and 7,457 / 7,547. Shared consumers are joined
   at physical send time for both windows. The historical temporary logs
   disappeared after verification. Repeating that recount requires restoring
   them. All 11 launch inputs matched the hashes in the [archived](../../../docs/evidence/j-watcher-restart-catch-up/receipt-reuse.md#local-report-archive)
   `measurement-inputs.json` after their directory changed.
5. The [independent seed](../../../docs/evidence/j-watcher-restart-catch-up/receipt-reuse.md#what-was-reused)
   reopened through the child with 1,976/1,976 confirmed sets, zero gaps
   and zero sets above either saved maximum. Both Warm copies matched the
   closed directory digest.
6. Six new Gateways and four new cache children ran in the timed series.
   Both Cold starts were empty. Both Warm starts yielded 4,577 prior hits
   through the individual targets. All accepted writes completed. The
   report separates shared reads, skips, hits and later warming.
7. Mean individual-window HTTP attempts fell 18.50% Cold and 39.73% Warm.
   Whole-window attempts fell 16.85% and 16.23%. The JSON includes method
   counts, local failures, latency, IPC and memory/disk measurements.
8. All 2,229 authenticated ranges had both fresh passes. Ordered fixed
   histories matched with no rewinds. TS W1 and W4 matched on 154 original
   replay frames and 1,438 frames across the six stopped WALs.
9. Mean fixed times were 3,336.119 / 2,850.063 / 2,907.333 s. Live replay
   took 158.30–1,105.21 ms. The fixed stop preceded J and market readiness.
   Every missing milestone includes the observed time, last verified height
   and blocker. The signed outage and financial journey remain with ticket 13.

The measurement TypeScript check passed. The full check passed with 38
parallel gates outside the process-restricted sandbox. The command-scoped
Git setting applies to the advisor fixture's temporary repository. The XLN
candidate remains an uncommitted measurement on the existing branch.

```sh
bun run stand:status
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false bun run check
git diff --check
bun run stand:status
```
