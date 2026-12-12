# Questions and answers

[← Index](../readme.md) | [Unified Financial Theory →](uft.md)

---

## Why were UFT and xln created?

Full-reserve channels require 1:1 pre-locked counterparty collateral to receive funds, while custodial ledgers provide credit without user-verifiable state; xln unifies dedicated 2-of-2 collateral and bounded bilateral credit inside one signed Account ([invariant.md](invariant.md)).

---

## What is the thesis?

Financial systems decompose into three deterministic state machines: Jurisdictions (J), Entities (E), and Accounts (A). Bitcoin (2008) replicated the Jurisdiction ledger, while user Accounts at exchanges and fintechs remained unsigned rows in operator databases. xln implements the signed Account: dual Hanko signatures, 2-of-2 J-collateral, bilateral credit limits, and conditional Clauses ([uft.md](uft.md)).

---

## What does MML mean?

By 2050 (`MML`), xln aims to make more than 51% of active bilateral financial accounts between unaffiliated Entities signed and disputable on programmable Jurisdictions; exact counting exclusions and the `MML edges` metric live in [intro.md §3](../intro.md#3-mission-mml) and [xln1000.md](../xln1000.md).

---

## How does xln differ from a rollup or Lightning?

xln keeps routine financial updates bilateral (`O(1)` in unrelated nodes) rather than broadcasting every transfer to a shared rollup sequencer (`O(N)`), while removing the inbound pre-funding constraint of collateral-only channels ($L_L = L_R = 0$) by allowing receivers to grant bounded credit ($L_R > 0$) to hubs. See the 9-system matrix in [uft.md §3](uft.md#3-comparison-with-prior-designs) and [competitors.md](../competitors.md).

---

## Why keep hubs?

Hubs (banks, brokers, exchanges, market makers) pool liquidity, underwrite credit, match orderbooks, and net opposing cashflows. The failure mode in custodial finance is unsigned accounts and opaque balance sheets rather than intermediation itself; xln removes unilateral custody control from hubs through retained bilateral Hanko proofs, dedicated `[0, C]` 2-of-2 collateral, and bounded credit limits ([intro.md §5](../intro.md#5-three-mechanisms-and-their-boundaries)).

---

## Does allowing credit weaken cryptographic proof?

No: `[0, C]` collateral remains 1:1 secured on-chain regardless of credit lines, while opted-in unsecured exposure follows the finalization-ordered reserve sweep and FIFO debt rules in [uft.md §4](uft.md#4-isolating-run-dynamics-under-the-reservecredit-bound) and [invariant.md §3.3](invariant.md#33-three-settlement-regions).

---

## Why use Account, Clause, and Book instead of "smart contract"?

To keep bilateral agreement (`Account`), stateless dispute shifts (`Clause`), and multi-account Entity markets (`Book`) distinct from shared global VM storage; see [clauses-and-books.md](clauses-and-books.md) and [glossary.md](../glossary.md).

---

## Which Jurisdictions are supported?

Launch Jurisdictions are Ethereum and native TRON; compatible programmable Jurisdictions share the same adapter boundary once finality depth, observation, and dispute execution are verified ([why-evm.md](../architecture/why-evm.md)).

---

## Has scale or mainnet readiness been demonstrated?

No. Independent Accounts transact without global broadcast, while single hubs, multi-hop routes, per-batch finalization ceilings, and J block gas impose finite physical limits. Reported TPS counts only committed economic operations under the live multi-process benchmark gate (`H1`), and mainnet release is gated exclusively by the evidence bar in [mainnet.md](../mainnet.md) and [status.md](../status.md).
