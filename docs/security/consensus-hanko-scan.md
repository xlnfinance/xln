# Consensus And Hanko Production Scan

Last refreshed: 2026-07-14.

Run:

```bash
bun run security:consensus-hanko
```

This is an executable source-shape scan for current consensus and Hanko
production-review invariants. It is not a replacement for adversarial protocol
tests, formal vectors, or independent review.

## Current Result

- Account frame receive keeps `jHeight=0` valid by using nullish fallback, not
  boolean `||`, across proposer, ACK, receiver validation, and receiver commit
  paths.
- Receiver validation runs on a clone before committing the same frame on real
  state, and commit failure throws instead of silently accepting divergence.
- Account frame hashes bind `jHeight`, canonical jurisdiction event bodies,
  deltas, and tx data through the domain-separated canonical Merkle codec.
- Entity mempool admission is checked before cloning and before
  immutable scheduled-wake prioritization, so oversized batches fail before
  the working mempool is rebuilt.
- Proposer-only HTLC reveal materialization and deterministic cross-J
  materialization run before locally authored transactions receive their
  command envelope; validators never authorize proposer-supplied side effects.
- Entity frame commits verify precommit signature bundles before applying the
  signed frame, build quorum Hankos for signed hashes, attach Hanko witnesses to
  entity/J outputs, and remove committed txs from the mempool.
- Batch Hanko uses the `XLN` EIP-712 domain with version `1`, chain ID, and
  Depository address. The typed message binds the authorizing Entity, nonce,
  and hash of the complete `(bytes32, Batch)` payload.
- Hanko verification rejects zero-EOA envelopes and validates lazy-entity board
  reconstruction before accepting the expected target entity.

## Open Manual Review

- `core/hanko/signing.ts` still uses dynamic imports inside signing and
  verification helpers. Current consensus callers are statically imported, but
  the helper internals should be reviewed before treating this path as fully
  static.
- Entity-frame v5 payloads and consensus state roots still use the tagged
  canonical JSON codec. Binary canonical encoding remains a separate protocol
  migration.
- Multi-validator M-of-N Hanko collection should still be adversarially tested
  against duplicate, reordered, invalid, and threshold-edge signature bundles.
