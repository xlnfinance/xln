# Release handoff

The [release queue](../todo.md) remains open. Local results on 2026-12-13 cover test funds only.

- **Candidate** — `95c0c0c23` is the last revision with a complete local contract run. The subsequent Merkle change `fcbc2ffc0` passed 41 focused tests. It requires fresh release evidence.
- **Last green run** — On clean `95c0c0c23`, `bun run check`, 311 Hardhat tests, 213 Foundry tests, 90 focused TypeScript tests, 97 custody tests, six recovery tests and two watchtower cases passed. A signed mixed-token batch matched the old contract on all 13 logs, balances, nonce and two revert codes. All 3,240 settlement comparisons agreed.
- **Artifact** — [Local stack receipt](evidence/local-stack-95c0c0c23.json) records the seven EVM and TVM sizes, private java-tron deployment hashes, deposit and signed withdrawal. Minimum runtime headroom was 531 bytes. The receipt covers two native phases only.
- **First open gate** — Full single-revision release certification is pending. No current green CI streak or production activation is claimed. The [archived Sepolia check](evidence/evm-bytecode-sepolia-20261210.json) refers to the retired stack.
- **Next command** — Run `bun run gate:release` on the frozen candidate before the full mainnet rehearsal.
- **Remaining gates** — Both wallets' financial journeys, the remaining native TRON phases, scale and one-hour soak, controlled real-clock disputes and exits, production health, the [operations drill](deployment/ops-runbook.md), exception taxonomy, ten green CI runs and broader TypeScript/Solidity parity remain in [todo.md](../todo.md).
