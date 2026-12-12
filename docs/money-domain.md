# Wide-integer money domain

[← Index](readme.md) | [RCPAN Invariant](core/invariant.md) | [J-Modules](architecture/contracts.md)

**Role:** Specification of overflow-free `uint256 → Int512 → Int768` arithmetic across reserves, Account proofs, Clauses, and FIFO debt queues

---

## 1. Why `int256` and artificial `MAX_MONEY` ceilings fail

In `Court.prepareSettlementDeltas`, `ondelta + offdelta` is computed before evaluating signed `TransformerClause` groups. Under a single-word `int256` evaluator ABI:

- Suppose an Account signs `offdelta = 2^255 - 1` at `ondelta = 0`, and Left subsequently deposits `1` unit via unilateral left-side `R2C` (`ondelta = +1`).
- The true pre-Clause balance is now `2^255`, which overflows signed `int256` even though every off-chain and on-chain step was valid when executed.

Artificial `MAX_MONEY` policy caps (`2^200` or `2^254`) restrict valid ERC-20 `uint256` token balances and fail at boundary compositions. xln eliminates protocol monetary caps by staging integer widths across custody, proofs, and dispute evaluation ([`WideMath.sol`](../jurisdictions/solidity/math/WideMath.sol), [`Types.sol`](../jurisdictions/solidity/Types.sol)).

---

## 2. Staged width hierarchy (`WideMath.sol`)

```mermaid
flowchart LR
  W1["Custody & Single Transfers<br/>uint256 · SignedAmount<br/>Magnitude < 2^256 (no −0)"] --> W2["Account Custody & Proof Offsets<br/>Int512 (high: int256, low: uint256)<br/>|ondelta| < 2^310 << 2^511"]
  W2 --> W3["Dispute Clause Evaluation<br/>Int768 (3-word signed)<br/>ondelta + offdelta + 32 Allowances"]
  W3 --> W4["FIFO Shortfall Ledger<br/>Uint512 entry · Uint768 total<br/>Depository._debts"]
```

| Type (`Types.sol`) | Layout | Where used | Invariant |
|---|---|---|---|
| `uint256` | Native 256-bit unsigned | External ERC-20 transfers, `_reserves`, Account `collateral` | Full ERC-20 range without policy truncation |
| `SignedAmount` | `{ bool negative; uint256 magnitude }` | Single transfer and `Settlement` diffs | Rejects negative zero (`negative && magnitude == 0`) |
| `Int512` | `{ int256 high; uint256 low }` ($high \cdot 2^{256} + low$) | Stored `_collaterals.ondelta` and signed `ProofBody.offdeltas` | Reachable $\lvert\text{ondelta}\rvert \le (2n+1)(2^{256}-1) < 2^{310} \ll 2^{511}$ for $n < 2^{53}$ |
| `Int768` | `{ int256 high; uint256 middle; uint256 low }` | `Court.prepareSettlementDeltas`, `ClauseEvaluator.applyBatch`, `Allowances` | Holds `ondelta + offdelta` plus `32` full-width group shifts ($< 2^{512} \ll 2^{767}$) without overflow |
| `Uint512` / `Uint768` | 2-word / 3-word unsigned | Per-entry FIFO `_debts` (`Uint512`) and `debtOutstanding` aggregate (`Uint768`) | Aggregates shortfalls across full-width disputes without wrapping or saturation |

---

## 3. Verification suites

- [`WideMath.t.sol`](../jurisdictions/test/foundry/math/WideMath.t.sol) and [`WideTransformer.t.sol`](../jurisdictions/test/foundry/math/WideTransformer.t.sol): boundary tests across `INT256_MAX`, `abs(INT256_MIN)`, signed proof followed by left `R2C`, sequential `Allowance` clamping, 512-bit `SwapFill` cross-multiplication, and multi-word debt aggregation.
- [`SettlementDeltasHarness.sol`](../jurisdictions/test/foundry/helpers/SettlementDeltasHarness.sol): differential settlement harness mirrored by TypeScript wide-bigint checks in `core/account/`.
