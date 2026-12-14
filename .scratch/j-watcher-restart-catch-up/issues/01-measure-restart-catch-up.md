# 01: Measure J watcher catch-up on the same WAL cut

Type: implementation
Completed: yes
Status: ready-for-agent
Blocked by: None

## What to build

Produce a repeatable read-only restart baseline for Hosted, Hub, and Market
Maker on Ethereum Sepolia and Arbitrum Sepolia. Determine how much elapsed time
goes to reauthenticating previously scanned history and how much goes to
authenticating new history. Use the existing watcher and readiness path.
[Parent spec](../spec.md)

## Acceptance criteria

- [x] Repeat the restart from independent working copies of one immutable
      checkpoint and WAL cut for all three roles. Keep the same `runId`, Runtime
      identities, candidate, RPC bindings, batching, and pacing. Pin one
      canonical comparison block by height and hash on each chain and record
      the actual startup targets. Confirm zero public submissions.
- [x] Report all six role/chain pairs. Record the restored local scan height,
      certified height, first RPC range, and verified blocks at or below and
      above the restored scan height. Report upstream HTTP requests, JSON-RPC
      calls by method, throttling, and retries for each portion.
- [x] Record observed WAL replay time, elapsed time through the restored scan
      boundary and fixed comparison block, per-chain catch-up readiness, and
      market readiness. Show the variation across trials. For unreached
      milestones, record elapsed time, last verified height, and first blocking
      condition. Label any projected times as estimates.
- [x] Explain which current Entity signer limits the shared certified cursor
      for each role and chain. Use signer heights and recorded evidence to
      distinguish an empty range, pending signature, delivery lag, and
      consensus delay. Mark any cause the evidence leaves unresolved.
- [x] Save the reproducible command, candidate identity, snapshot digests, and
      measurements under `docs/evidence/`. Use the measurements to recommend
      the next change, if warranted, and identify the phase it would shorten.

The gateway handoff and signed 60-second outage are tracked in
ticket 13 of the [MetaMask PoC](../../usdc-poc-metamask-only/spec.md).

## Evidence

The two trials reached all six fixed comparison milestones in 3,303.027 s and
3,315.891 s, with zero public submissions. Trial 1 captured a terminal Hub
failure after J catch-up when the source Pull close deadline had expired.
Trial 2 stopped at the fixed comparison boundary and recorded the remaining
live startup gaps. [Baseline and reproduction](../../../docs/evidence/j-watcher-restart-catch-up/readme.md)
