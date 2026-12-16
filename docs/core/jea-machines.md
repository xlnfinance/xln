# Jurisdiction, Entity, and Account Machines

[← Index](../readme.md) | [Prev: Unified Financial Theory](uft.md) | [Next: RCPAN Invariant →](invariant.md)

**Role:** State-machine decomposition of traditional banking and programmable blockchains

---

## 1. The three machines

An economy registers assets, authorizes organizations, and settles bilateral obligations. Three state machines perform these functions:

```mermaid
sequenceDiagram
  participant A as Alice (Entity E₁)
  participant H as Hub (Entity E₂)
  participant M as Merchant (Entity E₃)
  participant J as Jurisdiction (Depository + Court)

  Note over A,M: Off-chain bilateral frames (0 gas)
  A->>H: ack_frame (Payment Clause + Hanko)
  H->>M: ack_frame (Payment Clause + Hanko)
  M->>H: Preimage s + ack_frame (fold into offdelta)
  H->>A: Preimage s + ack_frame (fold into offdelta)

  Note over A,J: Periodic net rebalancing
  H->>J: processBatch (C2R / settlements → R2C)
  J-->>H: AccountSettled + ReserveUpdated

  Note over A,J: Unilateral dispute exit
  A->>J: t = S: processBatch(InitialDisputeProof)
  H-->>J: t < T: optional CounterDisputeProof
  A->>J: t >= earliest finalize: processBatch(FinalDisputeProof)
  J-->>A: DisputeFinalized (Collateral C + reserve sweep + FIFO debt)
```

### 1.1 The Jurisdiction machine (`J`)

A J-machine holds asset custody, registers Entities, settles net positions, and adjudicates disputes.

Traditional finance splits J across four separate ledgers:

1. Central bank: issues base money and holds commercial-bank reserves.
2. Real-Time Gross Settlement (RTGS): Fedwire, Eurosystem T2, and BOJ-NET settle central-bank reserves on a gross basis between chartered banks.
3. Central Securities Depositories (CSDs): DTC, Euroclear, and Clearstream record equities and bonds.
4. Title registries: municipal ledgers record real estate and non-fungible property.

Keeping cash and securities on separate ledgers routes cross-ledger trades through escrow agents, clearing funds, and reconciliation windows (or charter-only platforms such as T2S). A programmable chain (Ethereum, TRON, Arbitrum, or a programmable central-bank ledger) is a replicated J-machine holding multi-asset reserves, corporate share registries, 2-of-2 collateral, and dispute adjudication under one state root. For xln's Solidity module layout and per-batch limits, see [contracts.md](../architecture/contracts.md).

### 1.2 The Entity machine (`E`)

An E-machine is an economic principal acting in its own name: an individual, merchant, bank, broker, market maker, clearinghouse, fund, or corporation.

On J, end-user wallets and hubs execute the same Entity rules with no on-chain privilege. Neither hubs nor user wallets auto-grant unsecured credit on account open (`CREDIT_REQUEST_CAP_USD = 0n` in `core/account/config/defaults.ts`); credit is extended explicitly via `set_credit_limit`. Off-chain inside Runtime, `profile.isHub` selects two operator defaults:

| Setting | Hub default | User default | Source |
|---|---|---|---|
| Dispute response window (between two Hubs LEFT takes the long one) | `1 h` | `24 h` | `core/account/config/dispute-config.ts` |
| Multi-account coordination | Runs Paybook, Orderbook, Lendbook | Client intents | `core/books/` |

A single key, a `3-of-5` board, or nested corporate Entities all authorize transitions with a Hanko witness ([hanko.md](../architecture/hanko.md)).

### 1.3 The Account machine (`A`)

An A-machine is the signed bilateral contract between two Entities (`Left < Right`):

- Tracks per-token net allocations ($\Delta = \text{ondelta} + \text{offdelta}$), directional credit limits ($L_L, L_R$), and active Clauses.
- Advances off-chain via signed `ack_frame` and `ack` messages without touching J.
- Applies on-chain `AccountSettled` events by updating each Entity's J-reserve at once and activating a bilateral `j_event_claim` once both counterparties' observations match; `DisputeStarted` and `DisputeFinalized` apply unilaterally via `external_finality`.
- Retains the latest co-signed `ProofBody` and counterparty signature so either party (or an appointed Watchtower on an offline user's behalf) can start or counter a dispute on J ([contracts.md](../architecture/contracts.md)).

---

## 2. Runtime is not a financial layer

Live replicas of Entities and Accounts execute inside Runtime (`core/runtime/`):

| Plane | Owner | Authority and durability |
|---|---|---|
| Authority | J · E · A | J block finality, E Hanko quorum, and A bilateral signatures |
| Execution | Runtime (R) | Three-stage frame barrier (`JOIN`), path-keyed WAL commit before Outbox dispatch, worker sharding, J-watcher ingestion |

Moving an Entity from a browser tab to a server swaps its Runtime host without changing its `EntityId`, Account state, or Hanko verification rules ([rjea-architecture.md](rjea-architecture.md)).

---

## 3. Net batching vs. unilateral exit on `J`

J block space is reserved for net liquidity movement and dispute resolution under the operation ceilings in `DepositoryOps.sol` ([contracts.md §1–2](../architecture/contracts.md#1-module-topology-and-bytecode-ceilings)):

- Routine rebalancing: opposing user flows cancel off-chain. Periodically, a hub submits `Depository.processBatch` transactions collecting net-spender withdrawals (`C2R`, `settlements`) and funding net-receiver collateral (`R2C`), with `BatchScratch` bridging any early `R2R`/`Settlement` outflows ahead of `C2R` inflows when initial token debt is zero.
- Unilateral exit: if a counterparty stops cooperating on A, the other party submits its retained `ProofBody` to `Court` / `Depository`. Once eligible to finalize ([clauses-and-books.md §4.1](clauses-and-books.md#41-dispute-clock-and-nonce-epochs-courtsol)), `Depository` releases `[0, C]` collateral across all tokens in the winning state, sweeps spendable same-token debtor reserves, and records any unpaid shortfall in `_debts` ([invariant.md §3.3](invariant.md#33-three-settlement-regions)).
