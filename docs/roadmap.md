# XLN Roadmap

**[← Index](readme.md)** | **[Release Blockers (`todo.md`)](../todo.md)** | **[Live Status](https://xln.finance/status)** | **[Mainnet Bar](mainnet.md)** | **[Bug Bounty](security-bounty.md)**

## Live Progress Scorecard (2026-12-03)

| Layer | Focus | Completed | Progress |
|---|---|---:|---|
| **Layer 1 · Cryptographic Trust & Safety** | RJEA determinism, FinTS, 43/43 release gate, TVM 7/7, `EntityProvider` P0 hardening, Foundry fuzzing, Sepolia real-clock drill | **7 / 10** | `███████░░░ 70%` |
| **Layer 2 · MML & Revenue Engine** | `USDT-TRC20 ↔ USDC/WETH-ERC20` clearing, `@xln/sdk`, HTTP 402 AI-agent payments, Hub-in-a-Box, MM bot SDK | **7 / 8** | `█████████░ 88%` |
| **Layer 3 · Civilization Scale** | Desktop App (macOS/Win/Linux), Mobile (Android/iOS), B/C/D Corporate Stack (Delaware/Ireland superiority), Delta Transformers | **3 / 8** | `████░░░░░░ 38%` |
| **Total Roadmap** | **All 3 Layers** | **17 / 26** | `███████░░░ 65%` |

---

### Layer 1 · Cryptographic Trust & Safety (`7/10 · 70%`)

- [x] **Deterministic RJEA Engine (TS canonical)** — W1 vs W4 `check:determinism` 20/20 PASS, `tokenRegistry` WAL determinism, `localeCompare` eliminated (`69c518d15`)
- [x] **43/43 Release Gate (`gate:release`)** — clean single-SHA pass across React `/ui/` and Svelte `/app` (`eac56ef79`)
- [x] **Genuine Native TRON (TVM) Proof** — 7/7 phases verified on pinned `java-tron 4.8.2.1`
- [x] **100k-Account Scale (`bench:radapter:hub100k:hot10k`)** — 7.2s pass, 386 MiB RSS, 1.2 ms cold lookup, 7–12 ms durable write
- [x] **Production Server Upgrade & Telemetry** — `xln.finance` upgraded to 4 dedicated vCPU / 8 GB RAM / 150 GB NVMe + live `/status` (`2267a34cb`)
- [x] **Repo Hygiene & Anti-Bloat Gate** — 23 dead files (-8,796 LOC) removed, `check:repo-bloat` >2 MiB gate active (`4c7a0323d`)
- [ ] **Full 160/160 Isolated E2E (`test:e2e:full`) + 1h Soak (`gate:mainnet`)** — 31/31 heavy MM shards green; finishing full 160/160 & 60-min soak
- [x] **`EntityProvider.sol` P0 Governance Hardening** — EIP-7201 checkpointed `CONTROL` voting (anti-flash-loan via `Depository.reserveBalanceAt`), single-snapshot same-tier cancel, DGCL §160(c)/Irish CA s.109 treasury + own-reserve exclusion, anti-dilution `releaseControlSharesByControl`, permissionless `syncControlReserveToken`, Entity #1 Foundation apex + monotonic `extendFoundationDelay` (`10/10` adversarial Foundry exploits)
- [ ] **10M-Step Foundry Invariant Fuzzing** — `Depository.sol` + `Account.sol` + `HankoVerifier.sol` + `EntityProvider.sol` conservation proofs
- [ ] **Public Sepolia 3-Dispute Real-Clock Drill & Attack-the-Hub Bounty** — live on-chain dispute proofs + multi-provider Watchtower

### Layer 2 · MML & Revenue Engine (`7/8 · 88%`)

- [x] **4 Core Financial Flows (EVM + TVM)** — Pay, Same-J Swap, Cross-Swap (`USDT-TRC20 ↔ USDC/WETH-ERC20`), and Lending wired to one canonical Runtime
- [x] **Multi-Shell Flagship Wallet (`/ui/` + `/app`)** — Obsidian+Sage React `/ui/` with Protocol X-Ray (`RCPAN · Δ`) + Svelte `/app` Network Observer + web security notice
- [x] **Universal `@xln/sdk` Foundation** — zero-dependency client + canonical `#pay/` and `xln://` invoice builders (`packages/sdk/`)
- [x] **Public Attack-the-Hub Bounty Specification** — clear scope, tiers, and repro format (`docs/security-bounty.md`)
- [x] **AI-Agent `HTTP 402` Micropayment Middleware** — 5-line Fetch/Bun/MCP `withXlnHttp402` middleware (`packages/sdk/http402.ts`, unit-tested)
- [x] **Hub-in-a-Box (`docker compose up`)** — 5-minute turnkey independent hub + watchtower operator deployment kit (`deploy/hub-in-a-box/`)
- [x] **External Market Maker Bot SDK** — exact BigInt inventory-skew quoting engine (`packages/sdk/mm-bot.ts`, unit-tested)
- [ ] **Mainnet v1 Live Launch & First Commercial MML** — Ethereum + TRON open launch, live unaffiliated-edge MML counter
- [ ] **Pay an invoice from another asset** — one-click quote + cross-asset swap-and-pay for invoices denominated in a different asset

### Layer 3 · Civilization Scale (`3/8 · 38%`)

- [x] **Native Desktop App (`native/desktop/`, Electron)** — macOS/Windows/Linux sandboxed shell with `/ui/` + `/app` + `/status`, OS Keychain (`safeStorage`), `xln://`, and live upstream proxy (`2267a34cb`)
- [x] **Recursive `HankoVerifier.sol` Corporate DAG** — zero-transfer-agent multi-tier entity signing (Holding → Subsidiary → SPV)
- [x] **B/C/D Corporate-Law Parity Audit** — complete engineering & Delaware DGCL / Irish Companies Act 2014 gap specification
- [ ] **Signed Native Desktop Installers** — notarized macOS `.dmg` (arm64+x64), Windows `.exe`, Linux `.AppImage`/`.deb`
- [ ] **Native Mobile Apps (Android APK + iOS)** — Capacitor builds tested on physical hardware (FiiO M33 Android + iPhone)
- [ ] **B/C/D Corporate Stack v1.1** — `declareDividend` T+0 record-date payouts, ≥75% Special Resolutions, charter amendments & anti-dilution
- [ ] **Rust H1 High-TPS Accelerator (`rscore/`)** — >5,000 live committed ops/s per hub node with WAL/fsync
- [ ] **Delta Transformers v1.1** — programmable escrow, recurring subscriptions, B2B factoring, and decentralized hub insurance pools
- [ ] **Post-anchor jHistory header compaction** — prune old jurisdiction header history once anchored on-chain
- [ ] **Mobile key-free push wake & contact caps** — silent wake notifications without server key access plus bounded contact/peer caps

---

This file is the strategic roadmap.

It is intentionally different from:
- `../todo.md` — current blockers and active work
- `mainnet.md` — the release bar for real-user-fund launch

## Strategic Goal

XLN should become the default bounded-risk alternative to centralized exchange
and custodial settlement exposure.

The bet is simple:
- users and institutions want CEX-like speed and UX
- they do not want unbounded custodial risk
- bilateral provable-credit settlement is the right architecture for that gap

## Strategic Constraints

These should stay visible because they shape the roadmap more than preferences do.

1. **The near-term market is crypto-first, not all of global finance.**
   XLN can ship today on EVM-based J-machines. It does not need CBDCs to matter.

2. **The first wedge is bounded-risk settlement, not universal composability.**
   XLN wins where bilateral state is natural: payments, settlement, treasury, and hub-mediated flows.

3. **Adoption will be ratcheted by trust failures elsewhere.**
   CEX blowups, opaque custody, and proofless balance-sheet risk are market-making events for XLN.

## Product Path

### Phase 1 — Working crypto settlement network

Focus:
- make the bilateral runtime, payment flow, and recovery story real enough for serious testnet/prod-like use
- harden the runtime, J-layer integration, and operator surfaces

What success looks like:
- the system is usable by real technical users
- failures are observable and recoverable
- launch blockers are integration/safety issues, not missing core concepts

### Phase 2 — Limited real-money network

Focus:
- launch with explicit boundaries
- small limits, strong observability, explicit supported assets and flows
- emphasize bounded-risk settlement rather than “replace all finance” rhetoric

What success looks like:
- early adopters can move value with a materially better risk profile than leaving funds on a CEX
- the operational model survives real usage
- trust is earned through boring reliability, not novelty claims

### Phase 3 — Institutional and hub network expansion

Focus:
- more hubs
- better treasury/custody flows
- stronger entity governance and board semantics
- richer recovery and compliance-grade auditability

What success looks like:
- XLN is a credible settlement rail for exchanges, market makers, treasury operators, and other high-value actors

### Phase 4 — Broader financial integration

Focus:
- extend from crypto-native settlement into wider financial interoperability when the right J-machines exist
- keep the same bilateral model; do not regress into shared-state architecture just to chase surface area

What success looks like:
- XLN becomes the obvious bilateral settlement layer wherever programmable enforcement exists

## Market Sequence

### 1. Crypto traders and custody-sensitive users

Why first:
- the pain is already obvious
- the users already understand counterparty risk
- the alternative today is mostly “trust the venue”

Value proposition:
- same broad class of UX as a centralized venue
- better risk segmentation
- proofs and bounded exposure instead of blind omnibus trust

### 2. Stablecoin-heavy businesses and operators

Why next:
- they already move value on-chain
- they already feel settlement friction and operational cost
- they benefit from off-chain bilateral velocity with explicit on-chain enforcement

Value proposition:
- faster bilateral settlement
- less needless on-chain churn
- better auditability than informal custody/trader workflows

### 3. Inter-hub / inter-venue settlement

Why later:
- this needs credibility, uptime, and governance maturity
- the savings are large, but the trust bar is much higher

Value proposition:
- bounded bilateral exposure
- less pre-funded capital drag
- explicit proofs and dispute paths

## CBDC Optionality

CBDCs are an upside branch, not the core plan.

If programmable fiat rails appear on EVM-compatible or equivalently expressive
J-machines, XLN can extend naturally.

If they do not, XLN is still valuable as crypto-native financial infrastructure.

That means the roadmap should never depend on CBDCs for near-term relevance.

## What This Roadmap Does Not Try To Do

- it does not duplicate the active blocker list from `todo.md`
- it does not restate the launch gates from `mainnet.md`
- it does not promise timelines that outrun the current engineering reality

## Post-launch engineering backlog

These items are valuable but are not allowed to obscure the active mainnet
blocker list:

- CandidateExecution/FrameDraft copy-on-write execution, Account transition
  journals, cached Entity Account-section commitments and extraction of the
  large consensus facades after byte-identical differential evidence.
- Event-driven dirty Account/book/deadline indexes, stable proposable queues,
  one-signature representation reuse and internal verified-witness reuse.
- Runtime-level CrossJCoordinator plus separate immutable CrossJTerms and
  versioned CrossJProgress reducers.
- Cross-j evidence simplification after release: one pure verified-evidence
  decoder shared by consumers without sharing their authority checks; one
  committed-route transition reducer; and a minimal canonical progress tuple
  with UI/debug projections derived from it.
- Rebuildable cross-j lookup indexes and consolidated telemetry formatting.
  Indexes remain non-authoritative, bootstrap from committed state, and are
  checked against canonical state; opening/progress/close retain distinct typed
  validators instead of a generic financial transaction.
- A centrally tested dispute-evidence budget derived from the canonical ABI and
  Account resource limits, so future limit or ABI changes cannot make honestly
  signed state exceed jurisdiction calldata bounds.
- Explicit bilateral special-confirm recovery for a finalized disputed Account,
  with a new domain-separated confirmation, immutable finalized J-nonce binding,
  and complete stale proof/draft cleanup. Until that protocol is designed,
  audited, and activated, finalized disputed Accounts remain permanently closed;
  ordinary `openAccount` never replaces them and no compatibility reopen path exists.
- Rich browser physical-storage inspector, unified QA/Health cockpit,
  shareable detached history viewer and additional failure-inbox UX.
- Complete BrowserVM-only catalog parity for the non-release `lock-ahb` and
  `dispute-transformer` runners before exposing either as a browser preset.
  Their dispute start/finalization uses the canonical scenario clock and receipt
  evidence, but later multi-entity history fanout can still reject with
  `J_PREFIX_LOCAL_PREFIX_MISMATCH`; RPC/mainnet and the shipped hub-collapse
  Scenario Player flow are independently green.
- Persist the original signed swap `maxFee` and `minNetReceive` in terminal
  swap-history projections so closed-order UI and audits retain the user's
  authorization envelope. This is audit metadata only and must not introduce
  another fee formula or change execution authority.
- A future fresh typed mutable-path schema for generic oversized Entity/Book
  records. There will be no compatibility reader before mainnet.
- Replace the fixed per-Entity Account-count ceiling with load-priced admission,
  but only after paged Account hydration and bounded iteration are proven. The
  Hub publishes a signed ten-minute policy epoch; a new Account open binds the
  exact Hub, requester, bilateral pair and epoch to either adaptive Hashcash or
  a bond paid through an existing Account. Existing Accounts remain usable.
  Difficulty rises with Account count and measured reducer/WAL/network load;
  exact retries deduplicate, while new attempts consume per-peer budgets. Track
  per-Account transactions/second and deterministic machine cost, with separate
  operator-set budgets for Hub-to-Hub relationships. This is long-term DoS
  admission work, not a justification for a larger in-memory hard cap today.

## Next product milestone — universal jurisdiction Stack Manager

- Add a dedicated Settings tab for deploying one canonical jurisdiction stack
  to an arbitrary EVM RPC. Show the active BrainVault signer, chain id, native
  gas balance, refresh/funding guidance, estimated deployment cost and exact
  resulting contract addresses before the jurisdiction is saved locally.
- Expose basic network/name inputs first and keep admin, token catalog, dispute
  defaults, fee/risk limits and deployment verification in collapsed Advanced.
- Build one typed `deployStack()` orchestration library used by both the UI and
  Bun CLI. Foundation deployment becomes a configuration of that same path.
  Deployment manifests carry an explicit stack version (`V1` for the current
  contracts); versions select immutable deployed bytecode, never compatibility
  behavior inside the live Runtime path.
- Persist a deployed stack only after chain-id binding, bytecode/link-reference
  verification and receipt finality. Adding it to local jurisdiction discovery
  must not mutate any Entity consensus configuration implicitly.
- Publish community stacks to Gossip under the deployer's signer authority.
  Publish an `official` jurisdiction only with Foundation Hanko; no other signer
  can announce or replace Foundation jurisdiction metadata.

## Company formation, IPO and takeover

- Orchestrate one company-formation action that creates the company Entity,
  registers it, opens its Account with the selected hub, and proves restart
  persistence. Cover a 1/1 founder and a 2/2 board on a phone and a Mac.
- Credit 100 billion C (control) and 100 billion D (dividend) to the company
  reserve at first release. B (board seats and weights) belongs in the board hash.
  F (Foundation, entity 1) has last priority in the replacement cascade. The listing
  hub receives no ownership. The existing registry fixes both supplies.
- Create CONTROL/USDT and DIVIDEND/USDT books automatically. The company may
  sell treasury shares, make ordinary payments and buy shares back with ordinary
  treasury bids; founders invest through ordinary buyer Accounts.
- Allow a holder proving more than 50% of CONTROL to schedule on-chain board
  replacement without approval from the old board. Preserve the existing
  seven-day historical-proof grace instead of invalidating old proofs early.
- Build the deterministic scenario first, then real E2E/UI coverage for issuance,
  partial sales, multiple buyers, company payment, buyback, failed/successful
  takeover, delayed rotation, replay and continued trading. Save and inspect
  screenshots for founder, investor, company treasury and governance states.

## Human-audit source context and lean LLM bundles

- Add a concise 3–4 line header to each production `core/` source file:
  purpose, key authority/invariant, principal entrypoints and audit importance
  `/100`. Do not comment obvious helpers or restate types; function-level `why`
  comments are reserved for financial, consensus, storage, crypto and other
  non-obvious authority boundaries.
- Extend `scripts/debug/gpt.cjs` with a second deterministic audit profile that
  includes the same mandatory Runtime/WAL/storage/Merkle/crypto manifest but
  removes comments with a parser/tokenizer rather than regular expressions.
  Preserve licenses and compiler directives. Keep the ordinary annotated bundle
  so reviewers can compare implementation alone against documented intent.
- Gate both bundle manifests for required critical files, exact source hashes and
  deterministic output. Audit comment quality separately from protocol code so
  documentation changes cannot silently alter the clean-code evidence bundle.
