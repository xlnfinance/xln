# 06: Investigate shared finalized headers

Type: research
Label: wayfinder:research
Status: resolved
Owner: Codex
Blocked by: None

## Question

Can Hosted, Hub and MM share finalized EVM headers while each Runtime
independently verifies its J observations?

## Answer

**Keep both full live passes on both networks.** The owner retained
this policy on 2026-12-16. [Ticket 05](05-resume-empty-j-ranges.md)
already skips fully verified empty intervals with matching filters.
On a first scan, another role had supplied 124 of 276 whole windows
before the request, subject to finality. On a restart of the same six
Entities, none of 12 windows qualified despite 2,898 repeated positions.

### What each finalized tag can establish

- **Ethereum Sepolia.** The primary reports its finalized checkpoint
  view. On 16 blocks, two live end reads with verified transaction bytes
  took 9.740 s cold versus 8.617 s for full reads. Warm reuse took
  4.474 s versus 8.663 s. Cold fills can outweigh the saving.
- **Arbitrum Sepolia.** The tested interpretation covers L1-finalized
  batch ordering. It does not establish a confirmed L2 state assertion.
  On four selected 2,048-block windows, warm reuse reduced HyperSync
  pages from ten to zero and still required 28 live RPC methods.

These isolated trials forced overlap. Neither measured startup to all
six targets. End reads can miss temporary unavailability inside a range.
A production change requires a decision for each network. Preserve chain,
parent and finality checks, transaction identity, receipt proofs and
per-role filters. A cached reply cannot count as a fresh observation.

## Comments

[Deferred work](../spec.md#deferred-optimizations) ·
[Prior analysis](../finalized-headers.md) ·
[Restart measurements](../../../docs/evidence/j-watcher-restart-catch-up/empty-ranges.md)

The measurement host retains the complete research for tickets 06–23
under `docs/evidence/j-watcher-restart-catch-up/.tmp/research-06-23/`.
The 45 original files are stored by repository path under `files/`.
Verify with `(cd files && shasum -a 256 -c ../manifest.sha256)`.
The manifest SHA-256 is
`cebf47095eef3b14b48606e17e1e06f04cf7d6543c5051e5f5a161cb576ca214`.
