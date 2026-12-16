# xln in five minutes

[← Index](readme.md) | [Next: Unified Financial Theory →](core/uft.md)

**Role:** Five-minute overview of J / E / A, the 2050 MML mission, and Reserve–Credit Accounts

xln implements bilateral financial accounts co-signed by both parties, backed by 2-of-2 on-chain collateral and bounded credit limits. Payments, swaps, and loans clear off-chain; on-chain transactions handle entity registration, funding, net rebalancing, and disputes.

---

## 1. Three state machines (`J / E / A`)

- Jurisdiction (J): the settlement court and depository that registers Entities, holds collateral, and resolves disputes. Central banks and RTGS serve this role in traditional finance; Ethereum (`eth_getProof` anchors) and native TRON (`tron-rpc-attested` solidified-block observation) form xln's launch Jurisdictions ([why-evm.md](architecture/why-evm.md)); release gates live in [mainnet.md](mainnet.md).
- Entity (E): any economic principal acting in its own name (individual, merchant, bank, exchange, corporation, or fund). Authority is proved by recursive Hanko signatures ([hanko.md](architecture/hanko.md)), and multi-account markets run in Books ([clauses-and-books.md](core/clauses-and-books.md)).
- Account (A): the bilateral contract between two Entities (`Left < Right`), holding net balances, collateral, credit limits, and conditional Clauses ([invariant.md](core/invariant.md)).

Unified Financial Theory (UFT) is the state-machine model; the Reserve–Credit Provable Account Network (RCPAN) is the Account protocol; Runtime (R) hosts replicas, WAL durability, and networking with no financial authority ([rjea-architecture.md](core/rjea-architecture.md)).

---

## 2. Cost and latency

| Operation | Execution path | Marginal J gas | Recovery and cost rule |
|---|---|---|---|
| Off-chain 2-hop payment | Two bilateral frames per hop (`htlc_lock` + `htlc_resolve`; `1` frame for trusted `direct_payment`) | 0 gas | Operator-set hub fee + amortized batch gas (rail only; excludes fiat ramps) |
| Batched hub rebalance | Periodic `processBatch` ([contracts.md](architecture/contracts.md)) | Amortized over net flow | Intra-batch inflows offset outflows; `< 1%` fee drag when rebalanced at `~100×` tx fee |
| Unilateral J dispute exit | Two txs on timeout (`start` → `finalize`; [uft.md §4](core/uft.md#4-isolating-run-dynamics-under-the-reservecredit-bound)) | Bounded pre-sign budget | `[0, C]` collateral paid 1:1; unsecured shortfall sweeps spendable reserve + FIFO debt |

---

## 3. Mission (`MML`)

MML (Roman numeral for 2050): by 2050, make more than 51% of active bilateral financial accounts between unaffiliated Entities signed and disputable on programmable Jurisdictions.

- Counts once: a hub-routed payment counts once, on the commercial edge between unaffiliated Entities.
- Excludes: empty accounts, self-transfers, market-maker wash loops, and internal hub routing hops.
- No double-counting: J-reserves and the A-claims resting on them are never summed together.
- Value-weighted proxy (`MML edges`): viewer-invariant USD-days of verified unaffiliated obligations on public Jurisdictions, weighting collateral-backed balances (`securedUsd`) at `1.0×` and unsecured credit claims (`unsecuredUsd`) at `0.5×` ([xln1000.md](xln1000.md)).

---

## 4. Reserve–Credit Accounts

Every credit-increasing transition on an Account satisfies $-L_L \le \Delta \le C + L_R$, combining locked 2-of-2 J-collateral $[0, C]$ with directional credit limits $L_L, L_R$ (full derivation and orientation rules in [invariant.md](core/invariant.md)):

```xln-sim
kind: reserve-credit
```

```xln-trail
trail: ahb
title: Routed Payments, Rebalancing, and Hub Failure
caption: Step through Alice → Hub → Bob across collateral and credit legs in the 3D state machine.
```

---

## 5. Three mechanisms and their boundaries

1. Proof: retained bilateral Hanko signatures prove the latest agreed state and permit unilateral J exit if a counterparty stops cooperating (after the response window on timeouts, or immediately at $S$ for direct non-starter finalization of a proof without Payments and Pulls without a registered counter-proof; [clauses-and-books.md §4.1](core/clauses-and-books.md#41-dispute-clock-and-nonce-epochs-courtsol)).
2. Collateral ($C$): only balances inside `[0, C]` are backed 1:1 by locked on-chain collateral; unsecured shortfalls receive FIFO `createdSeq` priority at on-chain dispute finalization after senior `_debts` service ([uft.md §4](core/uft.md#4-isolating-run-dynamics-under-the-reservecredit-bound)).
3. Clauses: stateless conditional terms (Payment, Pull, Swap, TermLoan) update off-chain at zero gas and evaluate on J (`ClauseEvaluator.sol`) within signed Allowances and a pre-sign gas budget only during dispute ([clauses-and-books.md](core/clauses-and-books.md)).
