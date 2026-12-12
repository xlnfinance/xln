# RCPAN invariant

[← Index](../readme.md) | [Prev: J / E / A Machines](jea-machines.md) | [Next: Clauses & Books →](clauses-and-books.md)

**Role:** Canonical specification of the Reserve–Credit Bound (`−L_L ≤ Δ ≤ C + L_R`), wide-integer bounds, and J settlement trichotomy

---

## 1. Orientation and the Reserve–Credit Bound

Every Account in the Reserve–Credit Provable Account Network (RCPAN) connects two Entities. Compare their 32-byte Entity IDs lexicographically: the smaller ID is Left (`L`) and the larger is Right (`R`). Orientation depends only on the two IDs, never on which wallet views the Account (`byLeft` invariant in [consensus-invariants.md](../consensus-invariants.md)).

For each token in the Account, Left's net allocation is:

$$\Delta = \text{ondelta} + \text{offdelta}$$

- `ondelta` (`Int512` in `Depository._collaterals`): cumulative on-chain J settlements, `CollateralToReserve` (`C2R`), and left-side `ReserveToCollateral` (`R2C`) deposits. Right-side `R2C` increases `collateral` without changing `ondelta`.
- `offdelta` (`Int512` in `ProofBody`): cumulative off-chain shifts co-signed by both Entities.

$\Delta$ measures Left's position: Right paying Left increases $\Delta$; Left paying Right decreases $\Delta$. `deriveDelta` ([`core/account/utils.ts`](../../core/account/utils.ts)) computes directional balances and remaining headroom from `(collateral, ondelta, offdelta, leftCreditLimit, rightCreditLimit)`. Account handlers (`core/account/validation/lending-risk.ts`, `core/account/tx/handlers/balance/set-credit-limit.ts`) enforce the Reserve–Credit Bound on every transition that increases credit exposure, counting active holds, `signedProgramMovement`, and Clause allowances:

$$-L_L \le \Delta \le C + L_R$$

```text
Left Entity (L)                 0              C                Right Entity (R)
       [────────────────────────╪══════════════╪───────────────────────]
       ◄──────── −L_L ──────────┤      C       ├───────── +L_R ────────►
          Right lends to Left     2-of-2 Locked    Left lends to Right
          (Left owes Right)       J-Collateral     (Right owes Left)

  1. Credit-Only Account (C = 0):             [---.---]       −L_L ≤ Δ ≤ L_R
  2. Collateral-Only Account (L_L = L_R = 0):    [.===]        0 ≤ Δ ≤ C
  3. Reserve–Credit Account (C ≥ 0, L ≥ 0):   [---.===---]    −L_L ≤ Δ ≤ C + L_R
```

---

## 2. Credit direction, inbound capacity, and unilateral `R2C`

Field names identify the borrowing side:

- `leftCreditLimit` ($L_L$): set unilaterally by Right, allowing Left to borrow ($\Delta < 0$).
- `rightCreditLimit` ($L_R$): set unilaterally by Left, allowing Right to borrow ($\Delta > C$).

In a collateral-only channel ($L_L = L_R = 0$), a user with $C = \$12{,}000$ of self-funded collateral ($\Delta = \$12{,}000$) has zero inbound capacity until the hub locks its own capital into that channel. Under the Reserve–Credit Bound, inbound capacity is credit the receiver grants to the hub:

1. Initial lock ($C = 12{,}000, L_L = 0, L_R = 2{,}000, \Delta = 12{,}000$): Left deposits \$12,000 via left-side `R2C` (`collateral = 12,000, ondelta = +12,000, offdelta = 0`).
2. Incoming salary ($\$2{,}000$): Right routes \$2,000 to Left (`offdelta = +2,000`), advancing $\Delta$ to $+14{,}000 \le 12{,}000 + 2{,}000$. Left holds \$12,000 in locked collateral plus \$2,000 in signed hub debt.
3. Unilateral hub top-up: during batch rebalancing, the hub (Right) submits right-side `R2C` for \$2,000 (`Court.processR2C`). `collateral` rises from $\$12{,}000$ to $\$14{,}000$ while `ondelta` (`+12,000`) and $\Delta$ (`+14,000`) stay unchanged, converting the \$2,000 credit draw into collateral without a co-signed settlement.

Lowering $L_L$ or $L_R$ restricts new credit-increasing transitions ($\text{headroom} = \max(0, L - \text{usedCredit})$ net of holds and allowances) while preserving existing signed positions where $\Delta > C + L_R$ or $\Delta < -L_L$:

```text
Example 1 (deriveDelta capacity):
  C = 100, Δ = 40, L_L = 30, L_R = 50, leftHold = 10, rightHold = 0
  Left  outCapacity = 40 + 30 − 10 = 60
  Right outCapacity = (100 − 40) + 50 − 0 = 110

Example 2 (pure mutual credit):
  C = 0, L_L = 3, L_R = 3
  Left → Right of 2 gives Δ = −2; Right → Left of 3 nets off-chain to Δ = +1.
```

---

## 3. Settlement trichotomy and wide-integer bounds

### 3.1 Why `J` does not store credit limits

In [`Depository.sol`](../../jurisdictions/solidity/Depository.sol) (`_applyAccountDelta`), neither `leftCreditLimit` nor `rightCreditLimit` exists on-chain. Both Entities signed `offdelta` with their Hanko witnesses; signing `offdelta` is consent to that exposure. A second on-chain limit check would diverge from off-chain consent after subsequent `ondelta` custody shifts or unilateral credit-limit reductions.

### 3.2 Wide-integer staging (`uint256` → `Int512` → `Int768`)

To support the full ERC-20 `uint256` domain without artificial `MAX_MONEY` policy caps, custody movements stay in `uint256` / `SignedAmount`, stored `ondelta` and signed `offdelta` widen to `Int512` ($\lvert\text{ondelta}\rvert < 2^{310} \ll 2^{511}$ over $N_{\text{settle}} < 2^{53}$ cumulative settlements), dispute Clause clamping widens to `Int768`, and FIFO debt queues use `Uint512` entries with a `Uint768` aggregate. Full bit layouts and boundary proofs live in [money-domain.md](../money-domain.md).

### 3.3 Three settlement regions

Given final post-Clause allocation $\Delta_{\text{final}}$ and locked collateral $C$:

```xln-sim
kind: settlement-regions
```

| Region | Left reserve credit | Right reserve credit | Shortfall and per-token FIFO J-debt |
|---|---|---|---|
| $\Delta_{\text{final}} \le 0$ | `0` | $C$ | Left owes Right $-\Delta_{\text{final}}$: swept from `_reserves[Left][token]`, remainder pushed to `_debts[Left][token]` |
| $0 < \Delta_{\text{final}} < C$ | $\Delta_{\text{final}}$ | $C - \Delta_{\text{final}}$ | `0` (settled 1:1 from locked 2-of-2 collateral) |
| $\Delta_{\text{final}} \ge C \;\land\; \Delta_{\text{final}} > 0$ | $C$ | `0` | Right owes Left $\Delta_{\text{final}} - C$: swept from `_reserves[Right][token]`, remainder pushed to `_debts[Right][token]` |

### 3.4 Shortfall example and FIFO debt (`Court.enforceDebts`)

Suppose Left finalizes a dispute at $C = \$12{,}000\text{ USDC}$ and $\Delta_{\text{final}} = \$14{,}000\text{ USDC}$. `Depository._settleShortfall` first services any senior debts of Right via `_enforceDebts`; suppose \$500 USDC remains spendable in `_reserves[Right][USDC]`:

1. Left receives \$12,000 from collateral $C$ plus \$500 from `_reserves[Right][USDC]` (\$12,500 credited to `_reserves[Left][USDC]`).
2. The remaining \$1,500 enters `_debts[Right][USDC]` tagged `(creditor = Left, amount = 1,500, createdBlock, createdSeq)`.

Queue behavior:

- Debt applies only to future J-reserve inflows of that token in that `Depository`, accrues zero on-chain interest, and cannot seize other tokens or external wallets.
- `_spendableReserve` subtracts `debtOutstanding` so debtors cannot spend around senior FIFO creditors.
- Internal sweeps before outbound spends (`R2R`, `R2C`, `ReserveToExternalToken`) or debtor-debiting `Settlement` diffs process up to `DEBT_ENFORCEMENT_CHUNK = 32` entries per call; standalone `Depository.enforceDebts(debtor, tokenId, maxIterations)` accepts any `maxIterations` (`0` runs up to block gas).
- Paying or forgiving (`Depository._forgiveDebt`) the final debt entry resets the queue array to length `0`.

---

## 4. The Unilateral Exit Theorem

Let $W_{\text{own}}$ denote the party's signed response window (`leftResponseSeconds` or `rightResponseSeconds`, defaults in [jea-machines.md §1.2](jea-machines.md#12-the-entity-machine-e)). Let $W_{\text{lastResort}}$ denote `lastResortWindowSeconds`, the trailing slice $[T - W_{\text{lastResort}}, T)$ of the challenge window ($T = S + W_L + W_R$) authorized for Watchtower counter-proof submission (`Court.sol` enforces $0 < W_{\text{lastResort}} \le W_L + W_R$; Runtime policy configures $W_{\text{lastResort}} < W_{\text{own}}$ to preserve a user-exclusive window).

### Hypotheses

- **H1 (Pre-sign gas admission):** State $N$ (`ProofBody <= 176 KiB`, `encodedBatch <= 256 KiB` total across `TransformerClause[]`, standard packed-ECDSA Hanko quorum; ERC-1271 contract-member `STATICCALL` budgets up to `8 × 1M` gas in `HankoVerifier.sol` are funded separately by the batch submitter) passed Runtime admission (`dispute-gas-budget.ts`: `ClauseEvaluator`, unique in-range allowances, and `200k` cold debt-write reservation per token within the `5M` stock proof budget).
- **H2 (Timely inclusion):** $W_L, W_R \ge 1\text{ s}$, and the defending party or its delegated Watchtower (`Depository.watchtowerCounterDispute`) achieves J block inclusion strictly before $T = S + W_L + W_R$ (and before $\min(T,\; \text{validUntil})$ whenever the counter-proof itself relies on an unrefreshed retired-board Hanko; $\max(T - W_{\text{lastResort}}, S + t_{\text{obs}}) + \Delta_{\text{sweep}} + t_{\text{incl}} < \min(T,\; \text{validUntil})$), followed by finalization inclusion at or after the applicable clock floor ($T$, or $\max(T, \max_k D_k) + 1$ with active `Pull` Clauses, plus $W_{\text{nonStarter}}$ whenever the starter finalizes a registered counter-proof or any `Pull`-bearing proof; [clauses-and-books.md §4.1](clauses-and-books.md#41-dispute-clock-and-nonce-epochs-courtsol)).
- **H3 (Board quorum integrity and expiry rescue):** Neither party's active Board nor any displaced Board inside its `7`-day `BOARD_GRACE_PERIOD` has had a signing quorum compromised without prior on-chain settlement; if a counterparty rotates its Board and goes silent without refreshing bilateral signatures, the holder or its Watchtower (`Depository.watchtowerStartDispute`) submits unilateral exit inside $[\text{validUntil} - W_{\text{expiry}}, \text{validUntil})$ before the retired-board Hanko expires ([recovery-watchtower-protocol.md §3.2](../recovery-watchtower-protocol.md#32-retired-board-expiry-rescue-depositorywatchtowerstartdispute)).

### Enforced on-chain lemmas

| Lemma | Invariant on J | Contract function and test |
|---|---|---|
| L1 · Epoch Nonce Floor | Advances `AccountInfo.nonce` to next `2^40` epoch; rejects older epochs | `Depository._disputeFinalizeInternal` · [`dispute-finalization.test.ts`](../../core/__tests__/security/dispute/dispute-finalization.test.ts) |
| L2 · State Precedence | `newNonce > prevNonce` ordering with Left tie-break | `Court._registerCounterDispute` · [`dispute-finalization.test.ts`](../../core/__tests__/security/dispute/dispute-finalization.test.ts) |
| L3 · Evaluator Reserve | `<= 5M` pre-sign batch cap; reserves post-evaluator write gas ([clauses-and-books.md §4.1](clauses-and-books.md#41-dispute-clock-and-nonce-epochs-courtsol)) | `Court._applyTransformer` · [`DisputeGasAdmission.t.sol`](../../jurisdictions/test/foundry/stress/DisputeGasAdmission.t.sol) |
| L4 · Wide Conservation | `Int768` clamping ($\lvert\Delta\rvert < 2^{512}$) partitions $C$ without remainder | `Depository._applyAccountDelta` · [`WideTransformer.t.sol`](../../jurisdictions/test/foundry/math/WideTransformer.t.sol), [`WideMath.t.sol`](../../jurisdictions/test/foundry/math/WideMath.t.sol) |
| L5 · FIFO Debt Sweep | `_spendableReserve` subtracts `debtOutstanding`; FIFO queue sweep | `Depository._settleShortfall` · [`DebtLifecycle.invariants.t.sol`](../../jurisdictions/test/foundry/DebtLifecycle.invariants.t.sol) |

### Properties

- **Property 4A (State Safety):**
  - *Requires:* H1, H3 · *Uses:* L1, L2.
  - *Claim:* Once state $N$ is accepted on-chain (`startDispute` or `processCounterDisputes`), no counterparty can finalize an older state $M < N$; stale epochs revert and `Court._registerCounterDispute` accepts only higher `(nonce, isLeft)` states signed by an uncompromised board.
- **Property 4B (Exit Liveness under Bounded Censorship):**
  - *Requires:* H1, H2, H3 · *Uses:* L3, L4, L5.
  - *Claim:* Unilateral finalization completes within the `5M` stock proof gas budget (plus any caller-funded `ERC-1271` member `STATICCALL` allowance up to `8 × 1M` when contract board members are used) and settles every token in `ProofBody` by the §3.3 trichotomy, crediting `[0, C]` collateral 1:1, sweeping spendable same-token reserves, and queueing any remainder in FIFO `_debts`.

```xln-trail
trail: dispute-lifecycle
title: Unilateral Dispute Exit and Challenge Window Finality
caption: Replay a silent counterparty closeout: ProofBody submission, challenge window expiry, and on-chain Depository payout.
```
