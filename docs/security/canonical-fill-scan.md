# Canonical Fill Scan

Last refreshed: 2026-12-22.

Run:

```bash
bun run security:canonical-fill
```

This executable scan protects the cross-jurisdiction fill boundary. The ratio is the only stored fill:
`cumulativeFillRatio` is a uint16, and both legs settle
`floor(total * ratio / 65535)` in the cooperative close, the ladder reveal and
the on-chain dispute. No second copy of a fill can disagree with it.

## Current Result

- `UINT16_MAX`, `MAX_SWAP_FILL_RATIO`, `HASHLADDER_MAX_FILL_RATIO`, and
  `CROSS_J_MAX_FILL_RATIO` agree on the same uint16 boundary.
- One function per engine turns a ratio into amounts. It rounds down exactly as
  `ClauseEvaluator` does.
- `executionSourceAmount` and `executionTargetAmount` keep what the book really
  traded. A fill notice carries only these amounts; one function per engine
  derives the ratio from them, so a notice cannot name a ratio the trades do not
  support. A trade smaller than one ratio step advances the amounts alone.
- A ratio outside the uint16 range, a skipped sequence number, a step that adds
  no money or a trade above the order stops the engine. A missing ratio means no
  fill.
- Debug/proof/gossip files use named constants instead of raw `65535` literals.
