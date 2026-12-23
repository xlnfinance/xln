# Clauses and Books

[← Index](../readme.md) | [Prev: RCPAN Invariant](invariant.md) | [Next: RJEA Cascade →](rjea-architecture.md)

**Role:** Canonical specification of Account Clauses, Entity Books, and J-dispute timing

---

## 1. Three concerns, three layers

On Ethereum and shared-state rollups, a conditional financial operation (a routed payment, limit order, swap, or term loan) runs as a global state machine whose storage writes are sequenced and re-executed across all $N$ nodes.

That design combines three distinct layers:

1. Bilateral valuation (A): computing what Alice and Hub H owe each other under an agreed schedule or hash condition.
2. Multi-party coordination (E): matching Maker Alice with Taker M or pooling savers and borrowers inside a bank.
3. Custody enforcement (J): splitting locked collateral and recording debt only when a party stops cooperating.

Running all three on one shared VM exposes public mempool MEV, contends on shared state, and publishes every operation globally. UFT separates them into Account Clauses, Entity Books, and stateless J-evaluation:

```mermaid
flowchart LR
  subgraph OffChain["Normal operation: O(1) off-chain frames (0 gas)"]
    A1["Account (Alice, Hub H)<br/>Signed Clauses + Allowances"] <-->|"Local AccountTx[]"| BK["Hub Entity Books<br/>Paybook · Orderbook · Lendbook"]
    BK <-->|"Local AccountTx[]"| A2["Account (Hub H, Maker)<br/>Signed Clauses + Allowances"]
  end

  subgraph OnChain["Cooperation failure: stateless J evaluation"]
    CT["Court.sol<br/>Selects winning ProofBody<br/>Enforces per-group Allowances"] --> CE["ClauseEvaluator.sol<br/>Stateless evaluation of active Clauses"]
    CE --> DEP["Depository.sol<br/>Splits Collateral C + Records FIFO Debt"]
  end

  A1 -.->|"Only if cooperation stops"| CT
```

---

## 2. Sequential group allowances and dispute gas budget

Consider an Account between Left and Right (`leftEntity < rightEntity`) holding $n$ registered tokens (`tokenIds[0..n-1]`, strictly ascending, $n \le 128$). Before conditional clauses run, the base allocation vector is:

$$\vec{\Delta}^{(0)} = \vec{\Delta}_{\text{ondelta}} + \vec{\Delta}_{\text{offdelta}} \in \mathbb{Z}^n$$

`ProofBody` carries $M \le 32$ ordered `TransformerClause` groups ($g = 1 \dots M$). Each group specifies an evaluator address, an `encodedBatch`, and per-token Allowances $\vec{A}_{R,g}, \vec{A}_{L,g} \in \mathbb{N}_0^n$ sorted by `proof-builder.ts` (`Court._validateAllowances` checks `deltaIndex < n` and uniqueness):

- **Omission vs. clamping (`Court._applyTransformer`):** If token index $i$ is omitted from `allowances`, group $g$ must leave that token unchanged (`newDeltas[i] == deltas[i]`), or finalization reverts. For every listed index $i$, `Court` clamps group $g$'s net movement into $[-A_{R,g,i}, +A_{L,g,i}]$:

$$\vec{\Delta}^{(g)} = \operatorname{clamp}\!\Big(\vec{\Delta}^{(g-1)} + \vec{\delta}_g(t, w), \; \vec{\Delta}^{(g-1)} - \vec{A}_{R,g}, \; \vec{\Delta}^{(g-1)} + \vec{A}_{L,g}\Big)$$

- **Magnitude safety vs. exit liveness:** Allowances cap value movement on J. Because any revert or out-of-gas inside `ClauseEvaluator` reverts finalization for the Account, Runtime pre-sign admission (`core/account/validation/dispute-gas-budget.ts`) enforces worst-case batch gas over $n$ admitted tokens (reserving `200k` cold debt-write gas per token), $N_{\text{cond}}$ active hash/time conditions, and $K$ `TransformerClause` batch groups (the `3M + 200k·n` base envelope encompasses `Court._applyTransformer`'s post-evaluator settlement reserve $\min(100\text{k} + 200\text{k}\cdot n, \, 2\text{M})$):

$$3{,}000{,}000 + 200{,}000\,n + 10{,}000\,N_{\text{cond}} + (50{,}000 + 4{,}000\,n)\,K \le 5{,}000{,}000$$

  This `5M` admission cap bounds newly signed Accounts to $n \le 10$ tokens when Clause-free ($K = 0, N_{\text{cond}} = 0$) and $n \le 9$ tokens with one `TransformerClause` batch ($K = 1, N_{\text{cond}} = 1$), decreasing monotonically as $N_{\text{cond}}$ or $K$ grows.

```xln-sim
kind: allowance-clamp
```

### 2.1 `WideMath.fill` (Pull) and `SwapFill` (Swap)

Cross-Jurisdiction Pull Clauses quantize partial fills with `WideMath.fill` (`uint16` ratio $\rho \in \{0 \dots 65535\}$, where $\rho = 0$ denotes an unfilled leg). Same-Jurisdiction Swap Clauses verify integer `(give, want)` amounts (`SwapFill`) against a 512-bit limit-price cone over signed leg caps $(G_{\max}, W_{\max})$:

$$F(V, \rho) = \left\lfloor \frac{V \cdot \rho}{65535} \right\rfloor, \qquad \text{SwapFill}(g, w) \text{ valid iff } 0 < g \le G_{\max}, \; 0 < w \le W_{\max}, \; w \cdot G_{\max} \ge g \cdot W_{\max}$$

```text
Pull example (WideMath.fill):
  V = 1,000, ρ = 32768 → F(1000, 32768) = 500;  ρ = 32767 → F(1000, 32767) = 499.
  Incremental payouts subtract cumulative F(V, ρ_claimed).

Swap example (SwapFill):
  Signed caps: G_max = 100 A, W_max = 100 B (minimum unit rate W_max / G_max = 1 B per A).
  SwapFill(50, 55): 50 <= 100, 55 <= 100, and 55 * 100 >= 50 * 100 → settles (−50 A, +55 B).
  Invalid or price-violating calldata evaluates to (0, 0) without reverting sibling Clauses.
```

```xln-sim
kind: quantizer
```

```xln-sim
kind: swap-cone
```

### 2.2 The four launch Clauses (`ClauseEvaluator.sol`)

Symbol legend for on-chain Clause evaluation (`+` increases Left's $\Delta$, i.e. Right pays Left; `−` decreases Left's $\Delta$, i.e. Left pays Right):

| Symbol | Meaning |
|---|---|
| $D, \; t_{\text{reg}}$ | Unix-second deadline $D$ and `Depository.secretReveals[h]` timestamp $t_{\text{reg}}$ of the first reveal |
| $\rho_{\text{rev}}$ | Highest `uint16` ratio in `Depository.hashLadderReveals` for this ladder. A Source Pull reads zero if the slot rose more than one day after $t_S$ |
| $t_S, \; t_{\text{open}}, \; T_{\text{loan}}, \; T_{\text{late}}, \; t_{\text{acc}}$ | `disputeStartTimestamp` $t_S$ (seconds), and millisecond loan start, term duration, late buffer, and last accrual checkpoint |
| $A_0, \; R_0, \; \Delta t_{\text{ms}}$ | Checkpointed accrued interest $A_0$, division remainder $R_0 < 10000 T_{\text{loan}}$, and $\Delta t_{\text{ms}} = \max(0, \min(1000 t_S, t_{\text{open}} + T_{\text{loan}} + T_{\text{late}}) - t_{\text{acc}})$ |

| Clause | Token legs | Time domain | On-chain settlement shift $\vec{\delta}_k(t, w)$ | Witness source |
|---|---|---|---|---|
| Payment | $\pm V$ on token $i$ | Unix `s` ($D$) | $\pm V$ iff $t_{\text{reg}} \in (0, D]$ | `Depository.secretReveals[h]` (0 calldata) |
| Pull | $\pm V$ on token $i$ | Unix `s` since $t_S$ | $\pm F(V, \rho_{\text{rev}})$ | `Depository.hashLadderReveals` (0 calldata) |
| Swap | $\mp G_{\max}$ on $i$, $\pm W_{\max}$ on $j$ | Stateless | $(\mp g, \pm w)$ iff $0 < g \le G_{\max}, \, 0 < w \le W_{\max}, \, w G_{\max} \ge g W_{\max}$ (base leg $= 100\%$ if `FoK`), else $\vec{0}$ | Counterparty `SwapFill(give, want)` (`Uint512` check) |
| TermLoan | $\pm P$ on token $i$ | `ms` ($1000 t_S$) | $\pm\!\left(P + A_0 + \left\lfloor \frac{P \cdot \text{bps} \cdot \Delta t_{\text{ms}} + R_0}{10000 \cdot T_{\text{loan}}} \right\rfloor\right)$ | Frozen `disputeStartTimestamp` $t_S$ (0 calldata) |

Protocol upgrades can add closed-form Clause types to `ClauseEvaluator` without general VM storage or unbounded loops. Custom external evaluator bytecode is rejected by production admission.

---

## 3. Entity Books

A Book couples Clauses across Accounts during Stage 2 of a `RuntimeFrame`.

### 3.1 Paybook: multi-hop routed payments

Sender Alice derives canonical $h = \operatorname{keccak256}(\operatorname{abi.encode}(s))$ (`core/books/pay/payment-admission.ts`), seals preimage $s$ inside the payee's final onion layer, and locks a Payment Clause with Hub H at deadline $D_1$. After `(Alice, H)` commits in H's `EntityCandidate`, H's Paybook peels one onion layer and locks a downstream Payment Clause at staggered deadline $D_2 < D_1$ (`baseTimelock - hopIndex * minTimelockDeltaMs` in `core/protocol/htlc/utils.ts`). See [payment-spec.md](../implementation/payment-spec.md) for the 6-edge lock/reveal protocol, interactive 3D trail, and proposal-collision rules.

### 3.2 Orderbook: same-`J` and cross-`J` (`HashLadder`) exchange

1. Same-Jurisdiction matching: Maker A signs a resting Swap Clause with Hub H (`G_max = 1 ETH, W_max = 3,000 USDC`). Crossing orders on `(H, Taker)` emit `swap_resolve` transitions satisfying the maker's limit ratio; on dispute, `ClauseEvaluator.applySwap` verifies `SwapFill(give, want)` in `Uint512`.
2. Cross-Jurisdiction partial fills (Ethereum ↔ TRON): one single-shot `HashLadder` (`HashLadder.sol`) binds both Jurisdictions in four base-16 hash chains (on-chain reveals encode positive `uint16` fill ratios $\rho \in \{1 \dots 65535\}$, while $\rho = 0$ is the unfilled baseline). The order has no term. Two windows start with a dispute on its own chain (`core/extensions/cross-j/deadlines.ts`), and the user must be online for them:

$$E_{\text{source}} = S_{\text{source}} + 86{,}400\text{ s}, \qquad E_{\text{target}} = S_{\text{target}} + 259{,}200\text{ s}$$

The Target window is three steps of one day: the user starts Source, the hub reveals there, the user copies the ratio to Target. What one day has to cover:

| Part of one step | Typical duration | Operational note |
|---|---|---|
| Source chain finality | `~13 min` (ETH) / `~57 s` (TRON) | Ethereum 2-epoch finalized head / native TRON solidified block (`19` of `27` SRs) |
| Observation and inclusion | `~1–2 min` | `Depository.registerHashLadderReveal` by the user's Runtime ([hashladder-registry-spec.md](../hashladder-registry-spec.md)) |
| Clock skew, full blocks, a stopped node or chain | Remainder of `24 h` | The Target beneficiary loses if the ratio is not copied by $E_{\text{target}}$ |

```xln-trail
trail: swap
title: Dealer FX Orderbook Matching and On-Chain Closeout
caption: Replay bilateral WETH/USDC swaps across two currency legs with deterministic closeout of an unresponsive counterparty.
```

### 3.3 Lendbook: savings and term loans

In Lendbook ([lend.md](../lend.md)), Saver S holds a TermLoan Clause on `(S, Bank)` separate from Borrower B's TermLoan Clause on `(Bank, B)`, so a borrower default does not alter S's signed claim on the Bank. Funding checks `amount + outOwnCredit <= outCapacity` (`core/account/tx/handlers/balance/lending.ts`) so unused borrowing headroom cannot be contributed as funding capital. Saver exits follow four rules (`core/books/lend/lifecycle.ts`):

- Demand savings cooperative close: principal plus accrued interest up to the signed payout timestamp.
- Term savings early cooperative close (`accountTimestamp < maturity`): principal only, recorded in `closeOrder` at the signed `accountTimestamp` so a delayed ACK cannot upgrade an early exit to full coupon.
- Term savings matured cooperative close (`accountTimestamp >= maturity`): principal plus full scheduled coupon.
- Unilateral J dispute (`ClauseEvaluator.applyTermLoan`): principal plus linear interest frozen at `disputeStartTimestamp` $t_S$ (capped at `maturity + lateBufferMs`).

---

## 4. Dispute timing and open issues

### 4.1 Dispute clock and nonce epochs (`Court.sol`)

Let $S$ denote `disputeStartTimestamp`, $T = S + W_L + W_R$ the counter-proof deadline, $W_{\text{nonStarter}} \in \{W_L, W_R\}$ the non-starter's signed response window, $D$ the last deadline of a Payment or window end of a Pull on the winning state, and $\bar{t} = \max(T, D) + 1$ the reveal barrier. A proof without Payments and Pulls is *reveal-free*. An unrevealed Payment returns to its payer, and a Hub pays a forwarded one until its deadline, so nobody may finalize before $D$ has passed:

```xln-sim
kind: dispute-timeline
```

| Finalizing role and case (`Court.sol`) | Counter-proof required `< T` | Earliest `block.timestamp` |
|---|---|---|
| Non-starter, reveal-free (no registered counter-proof) | No (may pass newer reveal-free proof in `FinalDisputeProof`) | $S$ |
| Non-starter, reveal-free with registered counter-proof | Yes (`< T`) | $T = S + W_L + W_R$ |
| Starter, reveal-free initial state, no counter-proof | No | $T = S + W_L + W_R$ |
| Starter, reveal-free with registered counter-proof | Yes (`< T`, or Watchtower in `lastResortWindowSeconds`) | $T + W_{\text{nonStarter}}$ (`Court._starterMinFinalizeTime`) |
| Non-starter, winning state with a Payment or Pull | Yes (`< T`) if newer than initial | $\bar{t} = \max(T, D) + 1$ |
| Starter, winning state with a Payment or Pull | Yes (`< T`) if newer than initial | $\max(T, D) + 1 + W_{\text{nonStarter}}$ |

Unit harnesses may test zero response windows on `Court`; production Runtime enforces $W_L, W_R \ge 1\text{ s}$ and `MAX_BATCH_DISPUTE_FINALIZATIONS = 1` per `processBatch`.

- **Epoch-embedded nonces (`ACCOUNT_NONCE_EPOCH_BITS = 40`):** Bits `[52..40]` store a 13-bit dispute epoch (`0..8191`) and bits `[39..0]` store a 40-bit frame counter below `JS_SAFE_NONCE_MAX = 2^53 - 1`. Finalization advances `AccountInfo.nonce` to $\min(2^{53}-1, \, ((\text{settledNonce} \gg 40) + 1) \ll 40)$, invalidating every pre-dispute frame in the settled epoch; while `Depository` supports repeated epoch advances up to `2^53 - 1`, TypeScript Runtime (`core/account/consensus/dispute/policy.ts`) marks the `AccountReplica` terminal (`disputed`) on first finalization.
- **Counter-proof precedence (`Court._registerCounterDispute`):** A `CounterDisputeProof` (`nonce >= AccountInfo.nonce`) replaces the stored proof iff `newNonce > prevNonce`, or `newNonce == prevNonce` with `proposerIsLeft && !prevProposerIsLeft`.
- **Payment secrets:** Whoever knows a secret that pays it publishes the secret itself, by $D$, and never depends on the peer. An Account that prepares or runs a dispute reveals at once (`core/entity/scheduler/derived-deadlines.ts`), and the reveals of the disputed body leave in the batch ahead of the start (`core/entity/dispute-payment-reveals.ts`). `SecretRevealed` reaches every Runtime, so a forwarder learns the secret from any revealer and claims from its own payer.
- **Dual argument commitments and gas reserve:** Starter calldata ($\le 64\text{ KiB}$) freezes at $S$ for the initial proof and at most one newer counter-proof identity $H(N_{\text{counter}}, \text{proposerIsLeft}, \text{bodyHash})$; `otherArguments` belong to the non-starter at finalization. `Court._applyTransformer` reserves $\min(100{,}000 + 200{,}000\,n, \, 2{,}000{,}000)$ gas for post-evaluator settlement writes ([dispute-two-arguments-spec.md](../security/dispute-two-arguments-spec.md)).

### 4.2 Open issues

1. **Shift-only evaluator ABI ($\delta$ vs. absolute $\Delta$):** `ClauseEvaluator.applyBatch` currently receives and returns absolute `Int768[]` balances (`ondelta + offdelta`) and reads reveals from `msg.sender` via `STATICCALL`. Because every Clause computes a shift $\vec{\Delta}_{\text{out}} - \vec{\Delta}_{\text{in}}$ independent of $\vec{\Delta}_{\text{in}}$, a future `(encodedBatch, env, resolvedWitnesses) → SignedShift[]` ABI would make evaluation independent of `ondelta` and remove inner `STATICCALL`s.
2. **Execution optionality (`SwapFill` and `HashLadder`):** `TermLoan` freezes at `disputeStartTimestamp` $t_S$ and `Payment` preimages are binary hash-locks, leaving two bounded sources of unilateral optionality on uncancelled orders: (a) in cross-J `HashLadder` swaps, the hub holds an option on every resting order until the user cancels it, and in a dispute it picks the ratio within one day (accepted by the owner), and (b) in same-J `SwapFill(give, want)`, a starter taker freezes its fill at $S$, whereas a non-starter taker holds a free-look option across $\Delta t = t_{\text{finalize}} - S$ valued near the money at $\approx 0.4 \cdot \sigma \cdot \sqrt{\Delta t} \cdot \text{notional}$ ($\sigma = 60\%$ annualized):

| Account pair & challenge horizon $\Delta t = t_{\text{finalize}} - S$ | Option value at $\sigma = 60\%$ annualized | Operational mitigation |
|---|---|---|
| `48 h` (`T = 24 h + 24 h`, initial proof) | `~177 bps` of notional | Fold matched `(give, want)` fills into `offdelta` upon execution |
| `72 h` (`T + 24 h` when the non-starter registered a counter-proof) | `~217 bps` of notional | Avoid disputes on open resting quotes; fold fills immediately |
