# Payment and HTLC flow

[← Index](../readme.md) | [RJEA Cascade](../core/rjea-architecture.md) | [Clauses & Books](../core/clauses-and-books.md)

**Role:** Implementation guide for direct payments, multi-hop HTLC routing, proposal collisions, and rebalance requests
**Status:** Live

This guide traces financial operations through the nested `Runtime → Entity → Account` cascade. For the layer matrix, `AccountInput` union (`ack`, `ack_frame`, `dispute`, `board_hanko_refresh`), and WAL commit stages, read [rjea-architecture.md](../core/rjea-architecture.md) first.

---

## 1. Core reducer invariants

1. Bilateral balances change only inside the Account reducer (`core/account/tx/`).
2. Entity authorizes intent, selects the Account, and routes committed child outputs; it never mutates Account balances directly.
3. Runtime owns ingress, WAL persistence, and external network/J delivery; external effects dispatch only after WAL commit.
4. Reducers read deterministic `*State` and `*Input` values only—never live RPC, contracts, sockets, private keys, or wall-clock time.
5. Both counterparties independently derive and verify the same `AccountState` root.

An `EntityTx` is not an `AccountTx`: it either produces local `AccountTx[]` admission (for Entity-initiated intents) or carries one wire `AccountInput` in `EntityTx.accountInput`. Both enter `applyAccountInput`.

---

## 2. Canonical Entity-to-Account operations

| Product | Public `EntityTx` intent | Emitted `AccountTx` and terminal path |
|---|---|---|
| Trusted direct payment | `directPayment` | `direct_payment` (immediate signed delta shift when trusted gateway delivery is selected) |
| Routed HTLC payment (`instant` / `async`) | `htlcPayment` | `htlc_lock` along prepared onion route → `htlc_resolve` on preimage reveal (or deterministic timeout) |
| Same-J swap | `placeSwapOffer` | `swap_offer` resting Clause → matched fills commit via `swap_resolve` |
| Cross-J swap | `prepareCrossJurisdictionSwap` + `registerCrossJurisdictionSwap` | Paired source and target `cross_pull_lock` legs bound to one `HashLadder` → `cross_pull_close` |
| Bilateral credit policy | `extendCredit` | `set_credit_limit` updating directional `leftCreditLimit` or `rightCreditLimit` |
| Bank lending & savings | `lendingOffer`, `lendingBorrow`, `lendingRepay`, `lendingClosePosition` | `lending_fund`, `lending_borrow_request`, `lending_repay`, `lending_close_request` + bilateral commit follow-ups |

---

## 3. Direct and multi-hop HTLC execution

### 3.1 Direct payment

When trusted delivery is selected, the Entity handler validates the route and emits `direct_payment` on the next hop's Account. The Account reducer resolves canonical `Left < Right` orientation, checks available headroom via `deriveDelta`, rejects insufficient capacity before mutation, shifts `offdelta`, and proposes an `AccountFrame`. Downstream forwarding runs only after the upstream child `AccountFrame` commits. The payer's `senderAmount` covers the published fee of the gateway (`quoteHtlcPaymentRoute`, as for a hashlock payment); the gateway passes on exactly `amount`. What it cannot pass on yet stays in the receiver's Account queue, at most 1,000 payments per receiver.

### 3.2 Six-edge multi-hop HTLC lock and reveal

Each hop commits an `htlc_lock` containing a unique lock ID, shared `hashlock`, token and amount, deterministic Account deadline, and the next onion-encrypted envelope (immediately reducing spendable capacity via Account holds):

```mermaid
sequenceDiagram
  participant U as Payer (User)
  participant H1 as Hub H1
  participant H2 as Hub H2
  participant R as Recipient

  Note over U,R: Forward lock phase (staggered deadlines D₁ > D₂ > D₃)
  U->>H1: 1. Commit htlc_lock (D₁, onion(H2, R, s))
  H1->>H2: 2. Commit htlc_lock (D₂, onion(R, s))
  H2->>R: 3. Commit htlc_lock (D₃, final offer + s)

  Note over U,R: Backward reveal phase (folds lock into offdelta)
  R->>H2: 4. Commit htlc_resolve (preimage s)
  H2->>H1: 5. Commit htlc_resolve (preimage s)
  H1->>U: 6. Commit htlc_resolve (preimage s)
```

```xln-trail
trail: lock-ahb
title: Multi-Hop Hash-Locked Payment Lifecycle
caption: Step through forward lock holds and backward preimage settlement across bilateral accounts in 3D.
```

Deadlines are controlled frame/J-height values, never local wall-clock timers. A timeout releases a lock only when committed deterministic time permits it; transport retries resend the exact signed `AccountInput` without creating a new payload.

---

## 4. Bilateral proposal collision (`Left` tie-break)

Account proposals do not expire locally: once a Hanko leaves a replica, it is resent unchanged until acknowledged or superseded by a collision at equal frame height. When both counterparties propose height $h$ simultaneously, the lower `EntityId` (`Left`) wins deterministically:

```mermaid
flowchart TB
  COL["Simultaneous proposals at AccountFrame height h<br/>Left proposes Frame_L · Right proposes Frame_R"] --> WIN["Canonical tie-break: Left < Right<br/>Left's valid Frame_L wins height h"]
  WIN --> RST["Right restores last committed AccountState (h − 1)<br/>Accepts and ACKs Frame_L at height h"]
  RST --> MEM["Right restores its losing AccountTx[]<br/>to mempool in original positional order"]
  MEM --> NEXT["Right reapplies queued AccountTx[]<br/>in a new proposal at height h + 1"]
```

This rule matches the `Left` tie-break enforced on-chain by `Court._registerCounterDispute`, ensuring off-chain consensus and on-chain dispute precedence agree at equal height.

---

## 5. Jurisdiction ingress and rebalance protocol

Account settlement and dispute requests leave the state machine as deterministic outputs and are submitted by Runtime only after WAL commit. Finalized contract observations return through one authenticated pipeline:

```text
chain log → JEventIngress → JEvent → JurisdictionEvent → certified JurisdictionEventBlock → RuntimeInput → EntityTx → Account
```

Rebalance follows an explicit Account protocol:

1. User commits `request_collateral` referencing the exact fee-policy version.
2. Hub waits until the committed request reaches its soft rebalance threshold, then submits one atomic `Depository.processBatch`.
3. Finalized `AccountSettled` events update both replicas' J-reserves and queue matching `j_event_claim` transitions.
4. Rejected or expired requests refund prepaid fees via an explicit `AccountTx` (missing fee state rejects the batch before mutation).

---

## 6. Source and test reading order

1. `core/types/entity-tx.ts` and `core/types/account.ts` — `EntityTx`, `AccountInput`, `AccountTx`, `AccountFrame`, `AccountState`, `AccountReplica`.
2. `core/entity/tx/handlers/payments/direct-payment.ts` and `core/entity/tx/handlers/htlc/payment.ts` — direct and onion-routed intent handlers.
3. `core/account/consensus/index.ts`, `core/account/tx/apply.ts`, `core/account/tx/mutation.ts` — bilateral consensus, validation, and mutation dispatch.
4. `core/runtime/frame/process.ts` — three-stage `RuntimeFrame` barrier and WAL boundary.
5. Verification suites: `core/__tests__/finance/state/derive-delta-property.test.ts`, `core/__tests__/account/consensus/account-frame-integrity.test.ts`, and `core/__tests__/runtime/commit/runtime-frame-atomicity.test.ts`.
