# xln documentation

Documentation index for Unified Financial Theory (UFT) and the xln state-machine implementation. Every entry below maps directly to a live catalog document; dated release receipts and byte-specific audit snapshots live separately in the evidence archive.

```mermaid
flowchart LR
  J["Jurisdiction (J)<br/>Depository · Court · EntityRegistry"] <-->|"Batched net rebalance and disputes"| E["Entity (E)<br/>Hanko quorums · Pay / Order / Lend Books"]
  E <-->|"Off-chain bilateral frames (0 gas)"| A["Account (A)<br/>Locked collateral C + bounded credit L"]
```

---

## Start here

1. [intro.md](intro.md) — Five-minute overview of J / E / A, Reserve–Credit Accounts, and the 2050 MML goal
2. [core/uft.md](core/uft.md) — Unified Financial Theory: J / E / A decomposition, mechanism tradeoffs, governance, and limits of proof
3. [core/jea-machines.md](core/jea-machines.md) — Decomposition of central banks, RTGS (T2, Fedwire), CSDs (DTC), blockchains, hubs, and bilateral accounts
4. [core/invariant.md](core/invariant.md) — Reserve–Credit Account invariant (RCPAN), unilateral `R2C`, wide-integer domains, and the Unilateral Exit Theorem
5. [core/clauses-and-books.md](core/clauses-and-books.md) — Executable Clauses (`WideMath.fill`, `SwapFill`, `TermLoan`), Entity Books, dispute clocks, and taker optionality
6. [core/rjea-architecture.md](core/rjea-architecture.md) — Deterministic `Runtime → Entity → Account → Jurisdiction` transition cascade
7. [glossary.md](glossary.md) — Canonical term mapping (TradFi ↔ DeFi ↔ UFT) and RJEA replica/state vocabulary

---

## Theory

- [core/qa.md](core/qa.md) — Architectural questions and answers
- [constraints.md](constraints.md) — Design constraints for local bilateral execution and programmable Jurisdictions
- [competitors.md](competitors.md) — Mechanism comparison with rollups, validiums, payment channels, and Interledger
- [architecture/bilaterality.md](architecture/bilaterality.md) — Independent bilateral state locality versus shared global ordering
- [architecture/why-evm.md](architecture/why-evm.md) — Execution requirements for EVM and native TRON Jurisdictions
- [research/provable-account-mechanisms.md](research/provable-account-mechanisms.md) — Byte-level comparison with Lightning, Raiden, Hydra, Sprites, Nitro, Perun, and Interledger
- [research/btp-and-simplicity.md](research/btp-and-simplicity.md) — Interledger BTP comparison
- [research/channel-protocol-shapes.md](research/channel-protocol-shapes.md) — Twelve channel protocol shapes compared with xln Accounts

---

## Architecture

- [architecture/contracts.md](architecture/contracts.md) — On-chain J-modules (`Depository`, `Court`, `EntityRegistry`, `ClauseEvaluator`, `DepositoryOps`, `BatchScratch`)
- [architecture/hanko.md](architecture/hanko.md) — Recursive weighted Hanko quorum signatures and packed wire layout
- [money-domain.md](money-domain.md) — `uint256`, `Int512`, and `Int768` wide-integer domain bounds
- [merkle.md](merkle.md) — Incremental radix Merkle commitments over durable state rows
- [protocol-codecs.md](protocol-codecs.md) — Deterministic wire and storage codecs
- [parallel.md](parallel.md) — Logical Account sharding and worker-pool execution

---

## Specifications

- [implementation/payment-spec.md](implementation/payment-spec.md) — Routed Paybook transfers, HTLC locks, and onion envelopes
- [hashladder-registry-spec.md](hashladder-registry-spec.md) — Single-shot base-16 `HashLadder` witness registry and `86,400 s` cross-Jurisdiction settlement
- [rebalance.md](rebalance.md) — Bilateral `rebalance_policy`, prepaid `request_collateral` (`R → C`), `rebalance_refund`, and `C → R` settlement workspaces
- [lend.md](lend.md) — Common-pool Lendbook savings, named credit facilities, and `TermLoan` integer interest accrual
- [recovery-watchtower-protocol.md](recovery-watchtower-protocol.md) — BrainVault recovery bundles, blind encrypted backup, and non-custodial Watchtower rescue
- [watchtower-services.md](watchtower-services.md) — Watchtower daemon surfaces, appointment sequence fences, and sweep/restore SLAs
- [counterfactual-transformers.md](counterfactual-transformers.md) — `ClauseLab` compiler preview boundary and bounded dispute-gas admission

---

## Runtime and client

- [runtime/overview.md](runtime/overview.md) and [runtime/jadapter.md](runtime/jadapter.md) — Runtime subsystem map and Jurisdiction observation/publication boundary
- [wal.md](wal.md) — Normative storage graph, Patricia collections, authoritative Runtime WAL, and crash recovery
- [radapter.md](radapter.md) and [external-wallet-state.md](external-wallet-state.md) — Wallet Runtime Bridge serving the wallet (`/ui/`) and the network observer (`/app?observer=1`)

---

## Security, operations, and launch gates

- [consensus-invariants.md](consensus-invariants.md) — Normative bilateral consensus invariants (`byLeft`, asset admission, `HashLadder` authority, zero automatic credit)
- [security/dispute-two-arguments-spec.md](security/dispute-two-arguments-spec.md) — Dual starter-argument dispute commitments and four-regime finalization floors
- [security/frozen-core.md](security/frozen-core.md), [security/external-audit-brief.md](security/external-audit-brief.md), and [security-bounty.md](security-bounty.md) — Frozen-core verification, external audit brief, and Attack-the-Hub bounty scope
- [fints.md](fints.md) and [fintech-type-safety-protocol.md](fintech-type-safety-protocol.md) — Normative TypeScript state-machine and boundary validation standards
- [debug.md](debug.md) and [deployment/ops-runbook.md](deployment/ops-runbook.md) — Consensus frame diffing and production operations runbook
- [status.md](status.md), [mainnet.md](mainnet.md), and [mainnet-acceptance-gate.md](mainnet-acceptance-gate.md) — Engineering status and binary mainnet acceptance criteria
