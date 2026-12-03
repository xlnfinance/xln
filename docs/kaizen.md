# XLN Kaizen Engine

Continuous, autonomous, net-negative improvement loop for `xln`. Every cycle
verifies the previous increment, audits a fresh surface on the 10-surface
Coverage Wheel with a multi-family expert board, fixes confirmed defects and
deletes unnecessary complexity, then commits and pushes only after full green
verification.

## 1. Loop Contract

1. **Verify previous diff**: every board opens by checking the latest commit SHA
   for regressions before exploring new territory.
2. **Rotate the Coverage Wheel**: pick the stalest surface across all 10 layers
   of the repository so security, core consensus, TVM, wallets, and CI gates all
   receive equal attention.
3. **Multi-family expert board**: dispatch 2–3 distinct personas across distinct
   model families (`codex:gpt-6.2-astra`, `claude:claude-opus-5-5`,
   `claude:claude-sonnet-4-6`, plus local verification) in read-only mode on an
   immutable git SHA.
4. **2-of-3 Quorum & Source Verification**: never trust an unverified claim. Every
   proposed fix must be reproduced or proven directly in source code; confirmed
   protocol bugs and net-negative simplifications land autonomously, while real
   protocol forks pause for owner approval.
5. **Net-Negative & Elegance Rule**: prefer deleting duplicate code, dead
   fields, and redundant layers over adding guards. Every non-obvious invariant
   gets a crisp WHY-comment explaining why this design and not another.
6. **Green-Only Releases**: every commit passes its owning unit/contract/UI
   suites plus `bun run check` before pushing to `origin/main`.

## 2. 10-Surface Coverage Wheel

| # | Surface ID | Scope |
|---|---|---|
| 1 | `contracts` | `jurisdictions/contracts/` (Solidity, EIP-170, dispute/debt/Hanko) |
| 2 | `consensus` | `core/account/consensus/`, `core/entity/consensus/`, `core/runtime/frame/` |
| 3 | `exchange` | `core/swapbook/`, `core/entity/tx/handlers/account/orderbook/`, `core/extensions/cross-j/` |
| 4 | `lending-rebalance` | `core/account/tx/handlers/balance/lending.ts`, `core/account/tx/handlers/rebalance/`, `core/lendbook/` |
| 5 | `storage-recovery` | `core/storage/`, `core/watchtower/` |
| 6 | `network-relay` | `core/network/`, `core/protocol/crypto/` |
| 7 | `jurisdictions-tvm` | `core/jurisdiction/adapter/` (EVM + native TRON) |
| 8 | `wallet-react` | `ui/src/` (flagship institutional React wallet shell) |
| 9 | `wallet-svelte` | `frontend/src/` (competing Svelte wallet shell) |
| 10 | `gates-tooling` | `core/scripts/checks/`, `tools/`, `core/scenarios/` |

## 3. Rotating Expert Board Personas

- **`red-team`**: adversarial cryptographer & protocol breaker; hunts fund loss,
  replay, signer/authority bypass, griefing, and race conditions with concrete
  attack steps.
- **`assassin`**: complexity & LOC assassin; hunts dead code, duplicated math,
  over-abstractions, and bytecode/bundle bloat with concrete deletion targets.
- **`architect`**: fintech product & UX truthfulness auditor; hunts precision
  loss, misleading status labels, broken states, and high-leverage UX wins.
- **`verifier`**: determinism, WAL & crash-recovery verifier; audits pure RJEA
  transitions, positional output ordering, and fail-closed conflict handling.
- **`gatekeeper`**: test, CI gate & scenario optimizer; hunts untested security
  boundaries, slow/redundant checks, and missing regression vectors.

## 4. Safety & Budget Guardrails

- **Rolling paid-model cap**: `tools/advisor/kaizen.ts` enforces the hard \$10.00 per
  rolling 60-minute cap across paid CLI runs in `/tmp/xln-kaizen-budget.jsonl`.
  Reservations are recorded before dispatch; unresolved holds stay counted until
  they age out naturally.
- **Preflight smoke test**: any model used for the first time runs
  `bun run kaizen smoke --model <provider:model>` on a known arithmetic check.
- **No silent model substitution**: if a requested model errors or hits budget,
  the board reports the exact failure instead of swapping models quietly.

## 5. CLI Usage

```bash
# Inspect rolling 60m spend and the 10-surface coverage wheel
bun run kaizen status

# Smoke-test a model before first use
bun run kaizen smoke --model claude:claude-sonnet-4-6

# Dispatch a 3-seat multi-model read-only board on a surface
bun run kaizen board --surface consensus --verify HEAD --budget 1.5
```
