# Unified Financial Theory: Jurisdictions, Entities, and Accounts

[← Index](../readme.md) | [Prev: Five-Minute Intro](../intro.md) | [Next: J / E / A Machines →](jea-machines.md)

**Role:** The J / E / A state-machine model, institutional mapping, comparison matrix, and risk boundaries
**Scope:** Architectural model and assumptions. Release status lives in [status.md](../status.md) and [mainnet.md](../mainnet.md).

---

> **Abstract.**
> Unified Financial Theory (UFT) decomposes financial infrastructure into three deterministic state machines: Jurisdictions (J), Entities (E), and Accounts (A).
> Each Account combines two-party on-chain collateral—recoverable without operator consent after the dispute finalization floor ($T = S + W_L + W_R$, or $\max(T, \max_k D_k) + 1$ with active `Pull` Clauses, plus $W_{\text{nonStarter}}$ where `Court._starterMinFinalizeTime` applies)—with bilateral credit limits that allow inbound payments without pre-locked counterparty funds.
> Unsecured credit remains subject to debtor solvency and `createdSeq` FIFO priority assigned at on-chain dispute finalization (after senior `_debts` service and spendable reserve sweep); bankruptcy law, close-out netting, and financial licensing remain governed by national statutes.

## 1. Background

Around 1100 AD, the English Exchequer recorded obligations by cutting notches across a hazelwood stick and splitting it lengthwise.[^1] The creditor held the stock and the debtor held the foil; neither party could alter the record alone.

Double-entry bookkeeping (codified by Pacioli in 1494) let commercial banks clear payments through bilateral credit and netting, while moving the ledger inside the institution.[^2] Most modern accounts at exchanges, prime brokers, and fintech intermediaries remain unsigned rows in an operator's database. When an operator halts withdrawals (MF Global 2011, FTX 2022, Synapse 2024), the account holder has neither a co-signed obligation record nor dedicated collateral recoverable without custodian cooperation. Statutory deposit insurance socializes depository failures up to statutory caps (FDIC reserves stand near 1.35–1.40 cents per insured dollar), leaving uninsured commercial balances and non-bank ledgers exposed to freeze and insolvency administration.[^3]

Bitcoin (2008) replicated the settlement ledger without a single institutional keeper.[^4] Exchanges and lenders built on blockchains still hold user balances inside private databases. Payment channels (Lightning, Raiden) add 2-of-2 on-chain collateral and dual signatures,[^5] yet cannot receive more than the counterparty has locked in advance: a \$2,000 salary payment into your self-funded \$12,000 channel fails unless the hub pre-locks \$2,000 of its own capital.

```mermaid
flowchart LR
  T["Split tally (1100)<br/>Two-party notched wood"] --> W
  B["Commercial banking<br/>Bilateral credit · internal ledger"] --> W
  J["Blockchains (2008)<br/>Replicated ledger · O(N) broadcast"] --> W
  W["Reserve–Credit Account (xln)<br/>Co-signed state · J-collateral C · credit L"]
```

Existing designs each supply part of an account:

- Classical banking: bilateral credit and netting, with no user-verifiable proof ($C = 0$).
- Payment channels: cryptographic proof and locked collateral, with no inbound capacity above pre-funded escrow ($L_L = L_R = 0$).
- Shared-state blockchains and rollups: every transaction is broadcast to $N$ nodes, trading throughput and privacy for shared global execution.

UFT models traditional banking, payment channels, and shared-state chains as parameter choices of one three-layer hierarchy (J / E / A) and one bilateral inequality.

---

## 2. The J / E / A reduction

Two systems that hold state, verify authority, and settle obligations by the same transition rule are instances of the same machine. Across central-bank settlement ledgers, commercial banks, securities depositories, blockchains, and xln, financial state decomposes into three layers, each governed by:

$$(\text{State}, \text{Input}) \longrightarrow (\text{State}', \text{Outputs})$$

```mermaid
flowchart TB
  subgraph JLayer["Jurisdiction (J): custody and dispute court"]
    ER["EntityRegistry<br/>Numbered Entities · Hanko quorums · B/C/D shares"]
    DEP["Depository and Court<br/>Reserves · 2-of-2 collateral · FIFO debt · disputes"]
    CE["ClauseEvaluator<br/>Stateless dispute Clause evaluator"]
  end

  subgraph EALayer["Entity (E) and Account (A) graph"]
    EA["Entity: Alice<br/>1-of-1 signer"] <-->|"Account (Alice, Hub)<br/>−L_L ≤ Δ ≤ C + L_R"| EH["Entity: Hub<br/>M-of-N Board · Pay / Order / Lend Books"]
    EH <-->|"Account (Hub, Enterprise)<br/>−L_L ≤ Δ ≤ C + L_R"| EC["Entity: Enterprise<br/>Nested Hanko · B/C/D equity"]
  end

  EA -.->|"R2C / C2R / dispute"| DEP
  EH -.->|"Batched net rebalance"| DEP
  EC -.->|"Governance and reserves"| ER
```

| Layer | Role | Traditional finance | Crypto systems |
|---|---|---|---|
| Jurisdiction (J) | Asset registry, reserve custody, net settlement, dispute court | Central bank + RTGS (Fedwire, T2, BOJ-NET) + CSD (DTC, Euroclear) + title registry | Bitcoin, Ethereum, TRON, Arbitrum |
| Entity (E) | Economic principal with governance, reserves, and multi-account policy | Individuals, banks, brokers, corporations, CCPs, funds | EOAs, multisig safes, DAOs, AMM pools |
| Account (A) | Bilateral contract governing balances, collateral, credit limits, and clauses | Deposits, nostro/vostro accounts, ISDA margin annexes, repos | Payment channels, state channels, escrows |

On-chain J contract modules are specified in [contracts.md](../architecture/contracts.md). Runtime (R) sits beneath J / E / A to host WAL storage, worker shards, timers, and sockets without holding financial authority ([rjea-architecture.md](rjea-architecture.md)).

```xln-trail
trail: settle
title: Bilateral Netting and Single-Diff Depository Settlement
caption: Two banks clear off-chain obligations in O(1) frames and settle only the net difference on Depository.
```

### Falsifiable institutional mapping

Traditional finance splits one logical J across separate cash, securities, and title ledgers ([jea-machines.md §1.1](jea-machines.md#11-the-jurisdiction-machine-j)).[^6] This three-layer reduction is falsifiable: a counterexample would be a financial mechanism whose custody, authority, and settlement cannot be expressed by `(J, E, A)`.

| Mechanism | `(J, E, A)` mapping | Scope boundary |
|---|---|---|
| CCPs and waterfalls (PFMI 4, 13) | Clearinghouse E faces each member on an A, holds initial margin in $C$, and draws default-fund replenishment via Lendbook facility Clauses. | Cycle-clearing without a coordinating E or shared J batch lies outside single-Account scope. |
| Delivery-vs.-Payment (PFMI 12) | Same-J DvP is a two-leg Swap Clause. Cross-J exchange links two Pull Clauses under one `HashLadder` witness. | Source reveal cutoff is dispute-relative ($E_{\text{source}} = S_{\text{source}} + 86{,}400\text{ s}$); Target dispute finalization waits up to $E_{\text{target}} = S_{\text{target}} + 259{,}200\text{ s}$ while the Target reveal query remains open-ended (`type(uint256).max`), so a timely Source reveal remains claimable on Target once carried. |
| RTGS credit, omnibus, cash | Intraday lines map to credit limits $L_L, L_R$ or repo Clauses; omnibus custody is an A between custodians; cash is a bearer J asset. | Statutory lender-of-last-resort authority remains external to J. |
| AMM liquidity pools | Quoting moves from global J bytecode into an E-owned Orderbook over bilateral Accounts, avoiding public mempool sandwiching. | Trades shared-pool atomic composability for hub availability; resting quotes need short TTL cancellation ([clauses-and-books.md §4.2](clauses-and-books.md#42-open-issues)). |

Wholesale RTGS systems settle interbank wires while orders of magnitude more card, payroll, and commercial entries clear in bilateral bank accounts beneath them. Retail transaction volume belongs on A; J settles net balances and disputes.

> **Finality and regulatory boundary (PFMI Principle 8 · EU SFD · UCC Art. 4A):**
> 1. Operational irrevocability (A): dual Hanko ACK commits an off-chain obligation in one round-trip; neither party can unilaterally revoke it.
> 2. Technical settlement finality (J): on-chain reserve or collateral transfer is irreversible once the `Depository` block passes chain finality depth (Ethereum finalized epoch; native TRON solidified block).
> 3. Legal and prudential scope: on-chain settlement enforces technical custody priority. Statutory finality, insolvency close-out netting (`createdSeq` FIFO differs from *pari passu* bankruptcy), and banking or credit licensing remain governed by national law.

---

## 3. Comparison with prior designs

| System | Unrelated-node work | Inbound credit | Unilateral exit | Primary limit |
|---|---|---|---|---|
| Central Bank / RTGS (Fedwire, T2) | `O(1)` central | Charter credit | Legal only | Closed access; separated from commercial contracts |
| Commercial banks and CEXs | `O(1)` unicast | Yes | No | Custodian can freeze; insolvency is opaque |
| Monolithic L1s | `O(N)` broadcast | On-chain balance | Yes | Node hardware cost; public mempool MEV; TPS ceiling |
| Shared-state rollups | Global DA write | On-rollup balance | Delayed / sequencer | Shared blob ceiling; sequencer ordering trust |
| Validiums / AnyTrust | `O(1)` external | On-rollup balance | Fails if DA withheld | Exit proofs require committee state availability |
| Full-reserve channels and Hydra | `O(1)` unicast / head | No ($L_L = L_R = 0$) | Yes (`[0, C]`) | Cannot receive \$1 without \$1 pre-locked counterparty collateral |
| Interledger (ILPv4 / BTP) | `O(1)` unicast | Yes | No built-in court | Routing protocol only; delegates settlement and disputes[^7] |
| Global DeFi pools (Uniswap / Aave) | `O(N)` broadcast | Pool-locked TVL | Yes | No unbacked bilateral credit; public mempool MEV |
| Reserve–Credit Accounts (xln) | `O(1)` unicast | Yes ($L_L, L_R$) | Yes (`[0, C]` + FIFO debt) | Unsecured $(C, C+L_R]$ faces debtor default and FIFO race; mass exit bounded by J block gas |

Here $N$ is the number of non-participating nodes in the Jurisdiction. `O(1)` means zero work by unrelated nodes for a bilateral update; an $h$-hop payment takes `O(h)` participant steps and a $k$-tx frame takes `O(k)` participant work ([competitors.md](../competitors.md)).

---

## 4. Isolating run dynamics under the Reserve–Credit Bound

Under fractional-reserve banking (Diamond–Dybvig, 1983),[^8] depositors hold unearmarked claims against a shared asset pool, creating run incentives across their entire balance. The Reserve–Credit Bound ([invariant.md](invariant.md)) partitions an Account into `[0, C]` dedicated collateral and opted-in credit exposure:

- The `[0, C]` slice sits in 2-of-2 J custody with no counterparty-solvency exposure, provided concurrent dispute transactions fit into J block gas within the response window.
- Unsecured shortfalls receive their `createdSeq` FIFO rank **at on-chain dispute finalization** (not at off-chain signing), after servicing pre-existing senior `_debts` and sweeping remaining spendable same-token reserves ([invariant.md §3.3–3.4](invariant.md#33-three-settlement-regions)).[^9] Because uncollateralized creditors of an impaired hub still face a first-finalizer race for unencumbered reserves, automated `request_collateral` rebalancing requests `R → C` collateralization once unsecured debt reaches `r2cRequestSoftLimit` (\$500 default); the exposure remains unsecured until the hub's `ReserveToCollateral` batch confirms on-chain ([rebalance.md](../rebalance.md)).

| Metric or component | On-chain value or rule | Operational and prudential note |
|---|---|---|
| Baseline dispute (`start + finalize`) | `~1.59M` gas (`666k + 929k`) | Measured Foundry baseline (`DisputeGasAdmissionTest`) |
| 32-Clause dispute (`start + finalize`) | `~1.88M` gas (`<= 5M`/phase TS cap) | At `60M` gas / `12 s` reference (`432B` gas/day), `10%–50%` block share clears `~23.0k–114.9k` exits / `24 h` (a trailing `2 h` `W_lastResort` burst at `10%` share holds `~3.6B` gas, bounding ~`0.75M–1.0M`-gas counter-registrations to `~3.6k–4.8k` tx unless `W_lastResort` is staggered across `[2 h, 6 h]`) |
| Locked collateral ($C$) | Dedicated 2-of-2 escrow | Encumbered bilateral margin (excluded from unencumbered HQLA pools) |
| Credit limits ($L_L, L_R$) | Off-chain admission cap (`0n` auto-grant default) | Caps new draws only; already-signed obligations persist |
| Queued shortfall (`_debts`) | Finalization-ordered `createdSeq` FIFO | Technical custody priority; subject to statutory preference law off-chain |

```xln-trail
trail: bank-default
title: Bank Default: Dedicated Collateral Exit vs. First-to-Finalize FIFO Debt
caption: Hub halts with zero liquid reserve across three creditors: Carol's [0, C] collateral exits intact while unsecured claims enter the Depository FIFO queue.
```

> **Limit of proof.** A signed proof fixes the exact obligation owed; on-chain dispute finalization assigns its `createdSeq` FIFO queue rank, and only locked `[0, C]` collateral guarantees immediate 1:1 payout. Unsecured credit depends on the debtor's future same-token J-reserve inflows. If an insolvent debtor abandons the Jurisdiction, unpaid FIFO claims remain uncollected. Pooled proof-of-reserves does not replace dedicated two-party collateral.

---

## 5. Bilateral programmability: Clauses and Books

A globally replicated VM script is not a bilateral contract. UFT separates off-chain bilateral `Accounts` from stateless dispute `Clauses` (clamped by per-group `Allowances`) and Entity-owned multi-account `Books` (`Paybook`, `Orderbook`, `Lendbook`); formal transition rules, `WideMath.fill` vs. 2D `SwapFill`, and resting-order option bounds are specified in [clauses-and-books.md](clauses-and-books.md) and indexed in [glossary.md](../glossary.md).

---

## 6. Organizations: Hanko and Board / Control / Dividend (`B / C / D`) governance

An Entity is not a single private key. Organizations outlive individual signers and rotate boards without closing their Accounts, separating executive signing (`Board`), Class A voting equity (`Control`), and Class B economic equity (`Dividend`).

```mermaid
flowchart TD
  SH_C["Class A CONTROL shareholders<br/>Fixed-supply ERC-1155 · Depository checkpoints"] -->|"Proposes Board after controlDelay"| BRD
  SH_D["Class B DIVIDEND shareholders<br/>Fixed-supply ERC-1155 · holder checkpoints"] -.->|"Optional >50% override after dividendDelay"| BRD
  FND["Foundation Entity #1<br/>Recovery proposal after foundationDelay"] -.->|"Lowest-priority fallback (until renounced)"| BRD

  subgraph BRD["Active Entity Board (weighted quorum)"]
    S1["Director EOA 1"]
    S2["Director EOA 2"]
    SUB["Subsidiary Entity HankoClaim"]
  end

  BRD -->|"Single Hanko witness"| ACT["Authorizes EntityFrames, Accounts, and J-batches"]
```

| Entity mode | `EntityId` derivation | On-chain J witness | Board rotation |
|---|---|---|---|
| Lazy Entity (`0` gas) | `keccak256(abi.encode(Board))` | `65`-byte raw EOA signature (`1-of-1`) or `HankoBytes` ([hanko.md](../architecture/hanko.md)) | Static (`EntityId` commits to the board hash) |
| Registered Entity (`EntityRegistry.sol`) | Sequential number (`#2, #3, ...`) | `HankoBytes` verified against `currentBoardHash` (plus one `7`-day grace slot on disputes; one rotation per grace window) | Rotates `currentBoardHash` without changing `EntityId` |

Registered Entities separate daily signing (`Board`, weighted `uint16` quorum) from fixed-supply Class A voting shares (`Control`, `> 50%` circulating supply at `block.timestamp - 1` excluding treasury and self-held `Depository` reserves)[^10] and fixed-supply Class B economic shares (`Dividend`). Nonce lanes, preemption priority, and containment controls for the `7`-day retired-board grace window are specified in [contracts.md §3](../architecture/contracts.md#3-corporate-governance-board-control-dividend).

---

## 7. Scope, workloads, and assumptions

- Target workloads: shared-state L2s serve one-off retail transfers without counterparty liveness. xln targets (1) co-signed client accounts at exchanges, brokers, and banks, (2) repeated bilateral clearing and treasury netting, (3) Ethereum ↔ native TRON partial-fill swaps via `HashLadder`, and (4) high-frequency machine/API payment streams at zero marginal gas.
- Unilateral exit hypotheses: recovering the latest signed state on J requires Runtime pre-sign gas admission, timely J inclusion within the response window, and uncompromised active and grace-period board quorums ([invariant.md §4](invariant.md#4-the-unilateral-exit-theorem)). Simultaneous mass exits share J block gas and per-batch finalization limits ([contracts.md §1](../architecture/contracts.md#1-module-topology-and-bytecode-ceilings)).
- Economic threshold: unilateral dispute yields net recovery above zero wherever the secured claim exceeds total dispute gas fees; periodic `R2C`/`C2R` batching amortizes settlement fees across net flow ([intro.md §2](../intro.md#2-cost-and-latency), [rebalance.md](../rebalance.md)).
- Launch scope and mission: launch Jurisdictions (Ethereum and native TRON; [why-evm.md](../architecture/why-evm.md)) and the 2050 MML mission are defined in [intro.md](../intro.md#3-mission-mml) and tracked in [xln1000.md](../xln1000.md).

---

## References and notes

[^1]: Jenkinson, H. (1911), *Exchequer Tallies*, Archaeologia 62; Jenkinson, H. (1925), *Medieval Tallies, Public and Private*, Archaeologia 74; Baxter, W. T. (1989), *Early Accounting: The Tally and Checkerboard*, The Accounting Historians Journal.
[^2]: Pacioli, L. (1494), *Summa de arithmetica, geometria, proportioni et proportionalita* (*Particularis de Computis et Scripturis*).
[^3]: Federal Deposit Insurance Corporation (FDIC), *Deposit Insurance Fund Reserve Ratio* (1.35% statutory minimum under 12 U.S.C. §1817(b)(3)(B), ~1.40% in late 2025).
[^4]: Nakamoto, S. (2008), *Bitcoin: A Peer-to-Peer Electronic Cash System*.
[^5]: Poon, J. & Dryja, T. (2016), *The Bitcoin Lightning Network: Scalable Off-Chain Instant Payments*; Miller, A. et al. (2017), *Sprites and State Channels* (arXiv:1702.05812); Chakravarty, M. M. T. et al. (2020), *Hydra: Fast Isomorphic State Channels*.
[^6]: Bank for International Settlements (2023), *Annual Economic Report, Chapter III*; CPMI-IOSCO (2012), *Principles for Financial Market Infrastructures* (Principles 1, 4, 8, 12, 13).
[^7]: Thomas, S. & Schwartz, E. (2015), *A Protocol for Interledger Payments*; Interledger RFC 0023 (*Bilateral Transfer Protocol*).
[^8]: Diamond, D. W. & Dybvig, P. H. (1983), *Bank Runs, Deposit Insurance, and Liquidity*, Journal of Political Economy.
[^9]: [`Depository.sol`](../../jurisdictions/solidity/Depository.sol) (`_applyAccountDelta`, `_settleShortfall`, `_forgiveDebt`) and [`Court.sol`](../../jurisdictions/solidity/Court.sol) (`enforceDebts`).
[^10]: Compare Delaware General Corporation Law §160(c) on treasury-share disenfranchisement; enforced on-chain via `_controlTreasuryCheckpoints` in [`EntityRegistry.sol`](../../jurisdictions/solidity/EntityRegistry.sol).
