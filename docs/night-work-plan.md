# Release handoff

The [release queue](../todo.md) remains open. All December 14 measurements used
local test funds. Only a fresh full run on the same clean candidate can certify it.

- **Exchange** — The [measurement receipt](evidence/exchange-local-20261214.json)
  separates in-memory matching, signed Account operations and live settlement.
  The 10,000 settled trades/s target remains open. Use [the stand commands](parallel.md#7-commands).
- **Runtime** — The [exception inventory](security/failure-taxonomy-scan.md) covers
  928 explicit sites. Invalid signatures are rejected before broadcast and chain
  read errors remain retryable. The [review brief](security/external-audit-brief.md)
  links the contract and consensus reviews. A packet does not constitute sign-off.
- **Recovery** — All nine native TRON phases passed in sequence on a fresh private
  chain, including same-J restore and the offline watchtower replay. The standalone
  watchtower smoke passed. Re-run with the candidate to seal its evidence.
- **Compatibility** — Deploy the optional Rust process and its client together at
  ABI 41. TypeScript remains the launch engine. Keep signed commitments on recovery.
- **First external blocker** — The existing testnet fails Hub journal replay.
  On a fresh testnet check signed outbox order at cold restart before considering
  a release. The synthetic test passes. The deployed H2 failure is unverified.
- **Next command** — Run `bun run gate:mainnet --include-soak --include-scale` on a clean
  revision. Retain the first failed step, source identity and test receipts.

## Earlier local evidence

- **Artifact** — [Local stack receipt](evidence/local-stack-95c0c0c23.json) records the seven EVM and TVM sizes, private java-tron deployment hashes, deposit and signed withdrawal. Minimum runtime headroom was 531 bytes. The receipt covers two native phases only.
