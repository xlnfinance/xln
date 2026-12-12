# xln and shared financial state

[← Index](readme.md) | [Unified Financial Theory](core/uft.md) | [Design Constraints](constraints.md)

**Role:** Architectural comparison of bilateral Account locality against shared-state rollups, validiums, full-reserve channels, and Interledger

---

## 1. Where ordinary financial agreement lives

The structural distinction across financial protocols is where routine agreement and evidence retention occur:

```mermaid
flowchart LR
  subgraph Shared["Shared-state pipeline (L1s, Rollups, Validiums)"]
    TX["Every user payment / swap"] --> SEQ["Shared sequencer / mempool"]
    SEQ --> DA["O(N) global execution & DA blobs"]
  end

  subgraph Local["Bilateral Account locality (UFT / xln)"]
    U1["Counterparty E₁"] <-->|"1 RTT ack_frame (0 gas, O(1) in N)"| U2["Counterparty E₂"]
    U1 -.->|"Net rebalance or dispute only"| JC["Jurisdiction (J)<br/>Depository · Court"]
  end
```

Keeping routine updates bilateral between the participating Entities while reserving `J` for registration, net rebalancing, and dispute adjudication yields five properties (see the 9-system comparison matrix in [uft.md §3](core/uft.md#3-comparison-with-prior-designs)):

1. Independent financial relationships progress across independent machines without global per-transfer ordering.
2. Counterparties and appointed Watchtowers retain their own signed `ProofBody` evidence without global per-payment data publication.
3. Receivers obtain inbound payment capacity by granting bounded credit ($L_R > 0$) rather than requiring 1:1 pre-locked counterparty float.
4. Entities authorize actions under weighted recursive `Hanko` quorums and bilateral `Clauses`.
5. Either party can enforce the latest signed outcome on `J` under the timing and gas hypotheses of [invariant.md §4](core/invariant.md#4-the-unilateral-exit-theorem).

A rollup can itself serve as an xln Jurisdiction `J`; doing so uses the rollup for custody and disputes rather than routing every bilateral `AccountFrame` through the rollup sequencer.

---

## 2. Closest prior work and xln's specific contribution

- **Full-reserve state channels (Lightning, Raiden, Sprites, Perun, Hydra):** Provide 2-of-2 collateral and local signed updates ($L_L = L_R = 0$), so receiving \$1 requires \$1 of counterparty collateral pre-locked in that channel or multi-party head.
- **Interledger (`ILPv4` / `BTP`):** Combines bilateral credit lines with routed hash-locked packets across ledgers ([Interledger BTP RFC 0023](https://interledger.org/developers/rfcs/bilateral-transfer-protocol/)), while delegating collateral custody and dispute adjudication to external settlement subprotocols.
- **Traditional clearing and BIS unified-ledger proposals:** The [BIS unified-ledger blueprint](https://www.bis.org/publications/aer-2023/chapter-iii) integrates central-bank reserves and tokenized assets on programmable platforms for chartered institutions, without defining an open off-chain bilateral credit-and-collateral account primitive.
- **xln (`RCPAN`):** Unites dedicated `[0, C]` 2-of-2 collateral, directional credit limits ($L_L, L_R$), bounded conditional `Clauses` (`Payment`, `Pull`, `Swap`, `TermLoan`), unilateral `R2C` top-ups, and per-token FIFO shortfall enforcement inside one signed `Account` primitive. Setting $L_L = L_R = 0$ recovers the full-reserve channel special case.

---

## 3. Shared-state rollups vs. bilateral programmability

Shared-state rollups publish batch transaction data to a common availability layer (e.g., [Arbitrum Rollup](https://docs.arbitrum.io/how-arbitrum-works/inside-arbitrum-nitro) on Ethereum blobs, or AnyTrust via an external data-availability committee). Validiums that withhold state witnesses prevent users from independently constructing exit proofs.

In xln, ordinary updates publish zero global calldata; a dispute publishes only the disputed `ProofBody` envelopes (the initial proof and any registered counter-proof, each $\le 176\text{ KiB}$) and Clause witnesses required by `Court.sol`. An AMM, dealer, or clearinghouse operates as an `Entity` running an `Orderbook` or `Lendbook` across bilateral `Accounts`—avoiding public mempool sandwiching while trading atomic shared-pool composability for hub liveness and resting-quote TTL management ([clauses-and-books.md §4.2](core/clauses-and-books.md#42-open-issues)).

For the three user protections (Proof, Collateral, Clauses) and their exact solvency limits, see [intro.md §5](intro.md#5-three-mechanisms-and-their-boundaries).

---

## 4. Physical limits and falsifiers

Locality does not imply unbounded throughput or zero coordination cost:

- Every Runtime, hub Entity, multi-hop route, per-Entity batch (`1` dispute finalization per `processBatch`), and `J` block gas ceiling imposes a finite physical limit.
- Parties or their delegated Watchtowers must retain their latest co-signed `ProofBody` bytes and achieve `J` inclusion before $T = S + W_L + W_R$.

Concrete architectural falsifiers that must be tested on production candidates:

1. **Dispute inclusion congestion:** Simultaneous mass exits against a defaulting hub exceeding `J` block gas across the challenge horizon $W_L + W_R$ ([uft.md §4](core/uft.md#4-isolating-run-dynamics-under-the-reservecredit-bound)).
2. **Evidence loss:** Counterparty or Watchtower failure to retain the latest signed `ProofBody` or `HashLadder` witness before deadline expiry.
3. **Credit underwriting loss:** Unsecured credit $(C, C + L_R]$ granted to an insolvent debtor that never replenishes same-token `Depository` reserves.
4. **Hub availability vs. shared pools:** Multi-account coordination stalls if a single hub goes offline, requiring multi-hub routing redundancy.

Architecture and release readiness remain separate: adoption is tracked via `MML edges` ([intro.md §3](intro.md#3-mission-mml)), and mainnet readiness is governed exclusively by [mainnet.md](mainnet.md).
