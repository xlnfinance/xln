# XLN System Invariants

**Role:** Canonical, machine-auditable specification of every cross-layer invariant across Jurisdiction contracts, TypeScript core (`core/`), Rust engine (`rscore/`), Merkle/WAL storage, networking/relay, BrainVault custody, and React UI (`ui/`).

**Normative companion documents:** [FinTS](fints.md) · [RJEA Architecture](core/rjea-architecture.md) · [RCPAN Invariant](core/invariant.md) · [Bilateral Consensus Invariants](consensus-invariants.md) · [WAL & Recovery](wal.md) · [Runtime Storage Map](runtime/storage.md) · [Reject Policy](reject-policy.md).

---

## 0. Audit Protocol (For Any Model or Security Auditor)

When instructed **"check invariants"** (or **"audit codebase against `docs/invariants.md`"**), execute this exact protocol:

1. **Respect the safety hierarchy (`docs/fints.md §1`):**
   1. Financial and authority correctness
   2. Deterministic `Runtime -> Entity -> Account` replay
   3. Canonical hashes, state roots, wire bytes, and WAL bytes
   4. Crash safety and recovery
   5. Compile-time typing precision
   6. Ergonomics and aesthetics
2. **Respect status tags:**
   - `ENFORCED` — Implemented and guarded by code/tests/checks today; any violation is a **bug**.
   - `PARTIAL` — Enforced on primary path, with explicitly documented residual gap; hunt both regressions on the enforced path and concrete fixes for the gap.
   - `TARGET` — Owner-approved architectural destination not yet fully migrated; evaluate drift against the target without inventing false regressions.
3. **Never confuse prose with code:** Read the owning implementation, existing checks in `core/scripts/checks/`, and tests before filing a finding. Where docs and code disagree, state the exact `file:line` and concrete counterexample.
4. **Report format:** Output one strict table:
   `| ID | Status | Verdict (PASS / FAIL / DRIFT) | Location (file:line) | Counterexample / Fix |`
   No filler, no stylistic nits, no speculative vulnerabilities without a concrete trace.
5. **Failure classes:**
   - `FAIL-STOP` — Consensus, Merkle/storage integrity, hash mismatch, or broken internal invariant: MUST halt loudly; never swallow or fall back.
   - `REJECT` — Untrusted user or inbound peer frame or malformed wire frame: MUST reject individually with structured reason; MUST NEVER crash Runtime or corrupt other Entities/Accounts.

---

## 1. Canonical JEA Architecture, Uniform Naming & Machine Symmetry

### `INV-ARCH-01` · Strict Four-Machine JEA Ontology `[ENFORCED]`
- XLN consists of exactly four machine layers: **Jurisdiction (`J`)**, **Entity (`E`)**, **Account (`A`)**, orchestrated by one **Runtime (`R`)**.
- **Canonical vocabulary:** Use `Jurisdiction`, `Entity`, `Account`, `Runtime`, `Depository`, `Hanko`, `Clause`, `ProofBody`, `Watchtower`, `Relay`. Legacy terminology is prohibited in source, UI, and canonical docs (`core/scripts/checks/architecture/check-canonical-vocabulary.ts`).
- **Single canonical version:** No parallel `v2` protocols, compatibility shims, stubs, or silent fallback paths (`core/scripts/checks/policy/check-no-legacy.ts`).

### `INV-ARCH-02` · Symmetric Five-Tuple Machine Interface `[ENFORCED]`
Every state machine layer exposes the exact same five-part naming and structural contract while keeping trust boundaries strictly separate (never merge the three layers behind one generic base reducer):

| Layer | Live Replica | Committed State | Input | Transaction | Frame |
|---|---|---|---|---|---|
| Runtime (`R`) | `RuntimeReplica` | `RuntimeState` | `RuntimeInput` | `RuntimeTx` | `RuntimeFrame` |
| Entity (`E`) | `EntityReplica` | `EntityState` | `EntityInput` | `EntityTx` | `EntityFrame` |
| Account (`A`) | `AccountReplica` | `AccountState` | `AccountInput` | `AccountTx` | `AccountFrame` |

- Pure transition signature at every layer:
  `(replica, validatedInput, deterministicContext) -> { replica, outputs }`
- **Falsifier:** Any reducer mutating external state, invoking wall-clock/network/disk I/O, or naming peer concepts inconsistently (`fromKey`/`toKey` instead of `fromRuntimeId`/`toRuntimeId`, `hubIds` instead of `hubEntityIds`, `entityStateHash` pointing to `lockedFrame.hash`).

### `INV-ARCH-03` · Three-Tier Commitment Boundary `[ENFORCED]`
1. **Bilateral (`accountStateRoot`):** `AccountState` financial fields (deltas, credit limits, Clauses, settlement state). Must match byte-for-byte between Left and Right Entities.
2. **Entity-owned (`EntityReplica` / Entity Merkle leaf):** `AccountReplica` coordination envelope (`pendingFrame`, ACK/resend coordination, proof cursors) + Entity consensus metadata.
3. **Runtime-only (ephemeral, NEVER committed):** Live mempools, retry timers, WebSocket connections, worker handles, WAL handles, in-memory caches (`core/scripts/checks/policy/check-no-active-infra-in-state-machine.ts`, `core/scripts/checks/consensus/check-single-runtime-mempool.ts`).
- Moving any field across tiers is a formal protocol migration requiring cross-engine parity and testnet store reset.

### `INV-ARCH-04` · Three-Stage Deterministic Cascade & Positional Order `[ENFORCED]`
- Execution strictly cascades `Runtime -> Entity -> Account` in deterministic order.
- Outputs preserve exact positional order; duplicate inputs are idempotent; effects are emitted **only** by Runtime **only after** atomic WAL commit (`core/scripts/checks/consensus/check-delivery-boundary-scan.ts`).

### `INV-ARCH-05` · Flexible Core, Guarded UI `[ENFORCED]`
- Core state machines remain maximally composable and flexible (e.g., permitting disjoint board quorums on rotation or arbitrary valid Entity compositions); product guardrails against user footguns live in the UI/entry layer unless an invariant protects financial conservation, consensus safety, or bounded exit gas.

### `INV-ARCH-06` · Single Owner for Account Dispute Proofs & Nonces `[TARGET]`
- Target canonical shape for `AccountReplica`: replace scattered optional proof fields and mutable `proofHeader` identity duplication with immutable `(ownerEntityId, counterpartyEntityId)` plus one atomic `disputeProofs = { own?, peer?, nextNonce }` owner (`own.hanko` stays outside the Entity leaf to prevent cyclic commitment).

---

## 2. Determinism & Fintech Strict Typing (FinTS)

### `INV-DET-01` · Zero Ambient Nondeterminism in Reducers `[ENFORCED]`
- Inside `core/runtime`, `core/entity`, `core/account`, `core/protocol`, and `rscore/crates/{engine,entity-kernel,protocol,hanko,batch}`: **FORBIDDEN** — `Date.now()`, `new Date()`, `Math.random()`, `crypto.randomBytes()`, `performance.now()`, `process.env` branching, `WeakMap`/`WeakSet`, unsorted map/set iteration affecting hashes/outputs (`core/scripts/checks/architecture/check-determinism.ts`, `core/scripts/checks/policy/check-no-weak-collections.ts`).
- All timestamps and Jurisdiction heights enter strictly as validated frame context (`frameTimestamp`, `frameJHeight`).

### `INV-DET-02` · Exact Arbitrary-Width Integer Money `[ENFORCED]`
- All monetary values, balances, reserves, collaterals, deltas, credit limits, fees, and prices use exact integers (`BigInt` in TS; `Int512`/`Int768`/`Uint512`/`Uint768` in Solidity and Rust).
- **FORBIDDEN:** IEEE-754 `number`/`f64` arithmetic in any financial or settlement calculation, manual delta math bypassing `deriveDelta(delta, isLeft)`, or unguarded `JSON.stringify` on BigInt (always use `safeStringify` and `buffersEqual`; `core/scripts/checks/policy/check-no-manual-delta-math.ts`).

### `INV-DET-03` · Untrusted-At-Entry Validation & Sealed Brand Minting `[ENFORCED]`
- Every wire packet, JSON HTTP body, LevelDB row, RPC response, recovery bundle, and env var enters typed as `unknown`.
- Parsers MUST verify exact keys, numeric/byte bounds, canonical hex/case normalization, container kind (`Map` vs `Object` vs `Array` vs `Set`), and cross-field invariants BEFORE constructing a branded protocol type.
- **FORBIDDEN:** `JSON.parse(...) as T`, generic `deserialize<T>`, `any`, or unverified type assertions (`core/scripts/checks/architecture/check-unsafe-types.ts`, `core/scripts/checks/fints/check-brand-minting.ts`, `core/scripts/checks/fints/check-decoder-authority.ts`, `core/scripts/checks/fints/check-fints-negative-types.ts`, `core/scripts/checks/policy/check-no-vacuous-validation.ts`).

### `INV-DET-04` · Closed Result Types & Fail-Loud Error Taxonomy `[ENFORCED]`
- Consensus and financial functions return closed discriminated unions, never boolean-plus-optional-payload bags.
- Errors are NEVER swallowed (`catch {}` is forbidden). Every error maps cleanly to `REJECT` (isolated peer/user fault) or `FAIL-STOP` (consensus/storage/invariant fault; `core/scripts/checks/consensus/check-failure-taxonomy-scan.ts`).

### `INV-DET-05` · Synchronous Atomic Multi-Leg / Pool Inputs (Zero Orphans) `[ENFORCED]`
- Paired/multi-pool inputs (such as cross-Jurisdiction atomic swap legs `applyAtomicEntityInputPair` / Rust `cross_j_pairs.rs`) commit together or not at all.
- If any leg or pool component is missing or malformed, reject the entire input synchronously, log the malformed-input diagnostic loudly, and NEVER leave an orphan half-state.

### `INV-DET-06` · Canonical Perspective (`byLeft`) & Four-Site Account Symmetry `[ENFORCED]`
- Left is ALWAYS the lexicographically smaller 32-byte Entity ID (`leftEntity < rightEntity`).
- Every `AccountTx` handler uses frame-committed `byLeft`, NEVER viewer perspective (`isOurFrame`).
- Proposer validation, Proposer commit, Receiver validation, and Receiver commit execute identical deterministic inputs and yield byte-identical `AccountStateRoot` (`core/scripts/checks/consensus/check-frame-candidate-isolation.ts`, `core/scripts/checks/consensus/check-canonical-identity-scan.ts`).

---

## 3. Jurisdiction Contracts (Solidity — EVM & Native TRON)

### `INV-J-01` · EIP-170 Bytecode Size Ceiling (with 500 B Safety Margin) `[ENFORCED]`
- Every deployable contract (`EntityRegistry`, `EntityRegistryOps`, `Depository`, `DepositoryOps`, `Court`, `HankoVerifier`, `ClauseEvaluator`, `PostQuantumGuardian1271`, `XLNCGovernance`) MUST stay strictly `<= 24,076 B` runtime bytecode (`EIP-170 24,576 B - MIN_RUNTIME_MARGIN 500 B`, enforced by `check-contract-artifact-immutables.ts`) under production profile (`solc 0.8.37`, `optimizer_runs = 1`, `via_ir = true`, `evm_version = cancun`). Every Foundry supply harness must stay `<= 24,576 B`.
- `EntityRegistryOps` and `DepositoryOps` execute via `DELEGATECALL` and carry zero cyclic library links.

### `INV-J-02` · RCPAN Settlement Trichotomy & Wide Conservation `[ENFORCED]`
- Given post-Clause allocation $\Delta_{\text{final}} = \text{ondelta} + \text{offdelta}_{\text{final}}$ (`Int768` clamped) and locked collateral $C$:
  - $\Delta_{\text{final}} \le 0$: Left gets `0`, Right gets $C$, Left owes $-\Delta_{\text{final}}$;
  - $0 < \Delta_{\text{final}} < C$: Left gets $\Delta_{\text{final}}$, Right gets $C - \Delta_{\text{final}}$, debt `0`;
  - $\Delta_{\text{final}} \ge C \land \Delta_{\text{final}} > 0$: Left gets $C$, Right gets `0`, Right owes $\Delta_{\text{final}} - C$.
- Conservation holds without remainder across the full `uint256`/`Int512`/`Int768` domain (`DepositoryConservationInvariants`, `WideMathTest`, `WideTransformerTest`).
- Credit limits (`leftCreditLimit`, `rightCreditLimit`) NEVER exist on-chain; bilateral `offdelta` Hanko signatures are the sole on-chain consent.

### `INV-J-03` · Bounded Unilateral Dispute Exit Gas `[ENFORCED]`
- Pre-sign admission caps stock proof execution within `5,000,000` gas (`ProofBody <= 176 KiB`, `encodedBatch <= 256 KiB`, `MAX_DISPUTE_STARTER_ARGUMENT_BYTES = 32 KiB`, bounded total batch ops `<= 50`, bounded `R2C` pairs).
- Every dispute finalizes in at most three transactions (`start`, optional `counter`, `finalize`) with no multi-round interactive Merkle games.
- Internal debt sweeps process at most `DEBT_ENFORCEMENT_CHUNK = 32` entries; standalone `enforceDebts` supports arbitrary chunking (`BatchBoundsTest`, `DisputeGasAdmissionTest`, `DisputeCounterGasTest`, `check-exit-gas-bytecode.ts`).

### `INV-J-04` · Nonce Epoch Floor, State Precedence & Watchtower Window `[ENFORCED]`
- Finalizing a dispute advances `AccountInfo.nonce` to the next `2^40` epoch; stale epochs revert.
- `Court._registerCounterDispute` accepts only strictly higher `(nonce, isLeft)` states (Left wins equal-nonce collisions).
- Watchtowers can **ONLY** counter-dispute (`watchtowerCounterDispute`), NEVER start a dispute (`watchtowerStartDispute` is forbidden). Watchtower window is strictly bounded by `shared = duration / 2`, leaving the first half owner-exclusive (`check-contract-governance-scan.ts`).

### `INV-J-05` · Estate-Wide Debt Freeze & FIFO Debt Enforcement `[ENFORCED]`
- When `activeDebts[entity] > 0`, **ALL** voluntary outbound reserve moves (`R2R` and `R2E`) revert `E3()` across EVERY token (not merely the defaulted token), preventing asset stripping while insolvent (`Wave2CContractUpgradesTest`).
- Same-token inflows sweep FIFO senior creditors via `_enforceDebts` before any spend (`_spendableReserve` subtracts `debtOutstanding`).
- `BatchScratch` clears before external token transfers (strict Checks-Effects-Interactions).

### `INV-J-06` · Single On-Chain Authority for Cross-J `HashLadderRegistry` `[ENFORCED]`
- `HashLadderRegistry` is the sole on-chain settlement authority for cross-Jurisdiction `Pull` Clauses.
- One ratio disclosed per ladder; monotonic maximum (a lower reveal is a no-op; one witness never derives a higher ratio); 24 h Source reveal window + 72 h Target carry window; formally verified in `proofs/lean/CrossJ.lean` and `HashLadderInvariants`.

### `INV-J-07` · Entity Governance Priority, Checkpoints & Anti-Dilution `[ENFORCED]`
- Strict authority priority: `CONTROL > BOARD > DIVIDEND > FOUNDATION`.
- All share-based voting (`CONTROL` and `DIVIDEND`) evaluates at historical checkpoint `block.timestamp - 1` (flash-loan-proof). Treasury and issuer's own Depository reserves NEVER count as circulating supply or voting weight (`DGCL §160(c)` parity).
- **Anti-dilution (`C` and `D`):** Once external Class C (`CONTROL`) or Class D (`DIVIDEND`) shares circulate, Board unilateral `releaseControlShares` and `entityTransferTokens` revert `ControlAuthorityRequired()`.
- **Timelocked CONTROL release:** `releaseControlSharesByControl` queues a `PendingControlRelease` behind `articles.controlDelay` (1 day), cancellable by fresh `>50%` CONTROL majority (`cancelControlShareRelease`) and executable only after maturity (`executeControlShareRelease`).
- **Class D Depository voting:** `checkDividendShareMajority` tallies both ERC-1155 and idle Depository reserve balances for lazy and numbered Entities with zero double counting.
- **Hub proxy voting:** Single-count collateral attestation capped by `heldAtSnapshot`, pair-deduplicated, bounded to `MAX_VOTE_HUBS = 5` distinct hubs.

### `INV-J-08` · Sovereign Foundation Opt-In & Retired Board Counter-Dispute Defense `[ENFORCED]`
- Newly registered numbered Entities are sovereign by default (`foundationDelay == 0`). Opt-in Foundation recovery (`>= 60 days`) is chosen only at birth (`registerNumberedEntityWithDelay`); `extendFoundationDelay` is strictly monotonic (towards longer delay or permanent `0` renunciation) and advances any pending Foundation proposal's `activateAt`.
- `BOARD_GRACE_PERIOD = 7 days` applies to bilateral starts and `PostQuantumGuardian1271` rotation grace.
- A rotation from A to B starts a seven-day window. During that window A can still authorize a bilateral dispute start. Batches and Board-authorized governance actions require the current Board.
- `activateBoard` reverts with `BoardGracePeriodActive()` while `block.timestamp < entity.previousBoardValidUntil`. This applies to CONTROL and FOUNDATION proposals too. Even an emergency replacement of B must wait for this window to close. Other proposal delays still apply.
- At expiry, `Court._disputeStart` rejects A through `verifyHankoSignature`. Only a counter-dispute can still use A, through `Court._registerCounterDisputeValidated` and `EntityRegistry.verifyCounterDisputeHanko`, and only while B remains current. C may already be scheduled to replace B at the exact expiry time. **There is no guaranteed time after grace to use A.**
- Eligibility is checked on submission. Once C replaces B, only B and C qualify for counter-disputes. Starting a dispute does not preserve A. A counterparty relying on A should obtain a fresh proof from B or submit the necessary evidence before expiry.
- Known limits of this design, accepted for the testnet:
  - **A person offline across two rotations.** Two rotations can be seven days apart. Whoever holds only proofs signed by A, and returns after C has replaced B, can no longer answer a dispute with them.
  - **A leaked retired board.** The counter-dispute right of A has no expiry time while B is current. If the keys of A leaked, an accomplice can bring a forged newer state. It takes the collateral of that Account and the Entity's free reserves, and the rest becomes a debt that later income pays (`INV-J-05`). During the first seven days the accomplice can start such a dispute itself, also for a pair without an Account. After that it can only answer a dispute that the Entity starts against it. The right of A ends when C replaces B, and shareholders cannot do that during the seven days after a rotation. After a leak, move free reserves out before the rotation, replace B again when the seven days are over, and until then start no dispute with a counterparty that may hold the keys of A. Nothing protects the collateral during the first seven days.
- `Wave2CContractUpgradesTest::test_expiredRetiredBoardAllowedOnlyForCounterDisputeDefense` checks the ordinary verifier's rejection and submits a successful counter-dispute. It does not submit a batch, a new dispute or a governance action authorized by the expired Board. `test_counterDisputeKeepsOnlyTheImmediatelyPreviousBoard` checks the verifier after two rotations.

### `INV-J-09` · Contract Access Control & Reproducible Artifacts `[ENFORCED]`
- Zero `tx.origin`, `selfdestruct`, `Ownable`, `onlyOwner`, `onlyFoundation`. Production writes enter exclusively via Hanko-authorized `processBatch()`; Foundation actions carry domain + `chainid` + `boardEpoch` + action nonce (`check-contract-governance-scan.ts`, `check-onchain-hanko-ast.ts`).
- Every Solidity edit MUST synchronize Hardhat artifacts and TypeChain via `cd jurisdictions && bun run compile` (`check-contract-artifact-drift.ts`, `check-contract-artifact-reproducibility.ts`, `check-stack-interface-drift.ts`).

---

## 4. Entity & Account Consensus Machines

### `INV-E-01` · Board-Activation Frame Isolation `[ENFORCED]`
- An Entity frame NEVER combines a counterparty `BoardActivated` event with an Account transition for that counterparty.
- Own `BoardActivated` occupies one dedicated frame carrying exact event bytes matching the new board hash, certified by the new board.

### `INV-E-02` · Anti-Equivocation Seat Hold & Observer Isolation `[ENFORCED]`
- No seat signs two distinct frames at the same height (`core/entity/consensus/authority/member-sync.ts`).
- After restore, invitation, board rotation, or higher proven frame, a seat enters hold and signs nothing until synced (proven highest frame + peer responses, or 6 silence probes × 10 s; new board requires old-quorum non-equivocation promises or 24 h + 6 probes).
- Observers (`<= 16`, `setObservers`) receive certified frames and full state, NEVER sign, NEVER count towards quorum, and NEVER block holds.

### `INV-A-01` · Unsolicited Custody Never Admits `Delta` Rows `[ENFORCED]`
- `AccountSettled` updates already-admitted token rows but NEVER creates a new `Delta` row. Only bilateral `AccountTx` admits token rows, protecting the `5M` dispute gas budget from third-party dust griefing.

### `INV-A-02` · Prospective Credit Limits & Canonical Order/Fill Semantics `[ENFORCED]`
- Lowering `leftCreditLimit`/`rightCreditLimit` restricts new credit-increasing transitions without invalidating already co-signed debt.
- Orderbook fills, cancellations, and swaps preserve exact canonical fill & cancel invariants (`check-canonical-fill-scan.ts`, `check-swap-cancel-canonical-scan.ts`, `check-j-event-catalog.ts`).

### `INV-A-03` · Inter-Hub Relay Liquidity Visibility `[ENFORCED]`
- Hub-to-hub Accounts stay open for active multi-hop relay routing; Hubs publish all inter-hub links with account capacity rounded to `$100` / `$1,000` buckets.

### `INV-A-04` · Clean Runtime-to-Runtime Account Authority Context `[PARTIAL]`
- Account consensus stages MUST evaluate against one immutable `AccountAuthorityView` per stage (entity clock, J height, certified board root, stack), keeping `allowPreviousBoard` and credit policy explicit per call. Worker vs inline execution mode MUST be fixed per owner lifecycle so resident worker roots never diverge.

---

## 5. Storage, Unified Merkle Tree, WAL & 10 KB Cell Contract

### `INV-S-01` · Whole-Runtime Structural Merkle Folding `[ENFORCED]`
- The entire durable Runtime state (R + every local E replica + every A record + outbox index) folds structurally into ONE typed Patricia/Radix Merkle tree (`PersistentRadixValueMap` -> `KEY_RUNTIME_MACHINE_BRANCH` / `KEY_RUNTIME_MACHINE_LEAF` in `core/node/storage/wal/runtime-machine-graph.ts`, mirrored in `rscore/crates/runtime/src/storage/`).
- Containers (`object`, `array`, `map`, `set`) become typed Patricia paths; atoms live in leaves. Every frame commits one `RuntimeMachineGraphRoot` and leaf count.
- **Logical-value hashing invariant:** The Merkle root hashes the **logical canonical value**, NEVER the physical chunking layout.

### `INV-S-02` · Strict 10 KB Physical KV Cell Ceiling `[ENFORCED]`
- Every physical key-value entry stored in the KV engine (LevelDB on Node/Bun/Rust, IndexedDB via `browser-level` in browser, or future RocksDB/MDBX) MUST be strictly `< 10,000` bytes (`MAX_PHYSICAL_STORAGE_VALUE_BYTES = 10_000`, `BOUNDED_VALUE_CHUNK_PAYLOAD_BYTES = 9_000` in `core/node/storage/codec/bounded-value.ts` and `rscore/crates/runtime/src/storage/native/bounded.rs`).
- Any encoded logical value `>= 10,000` bytes splits deterministically into:
  1. One owner manifest row (`{ kind: 'boundedValue', version: 1, byteLength, chunkCount, digest }`), plus
  2. `chunkCount` continuation rows keyed `keyBoundedValueChunk(ownerKey, uint32BE(index))`.
- Reassembly verifies exact chunk presence, exact per-chunk byte length, and exact cryptographic `digest`. Any missing/corrupt chunk is `FAIL-STOP`.

### `INV-S-03` · Atomic WAL-Before-Effects Commit `[ENFORCED]`
- Every Runtime frame, replay context, deduplicated outbox payload references (in strict positional order), and HEAD pointer commit atomically to WAL **before** any network message or Jurisdiction transaction is dispatched.

### `INV-S-04` · Rebuildable Current & Deterministic Historical Replay `[ENFORCED]`
- `-storage-current` and `history/` projections are strictly rebuildable from WAL + verified snapshots.
- Reading any historical committed height `h` selects the newest verified base `<= h`, replays WAL through `h` without emitting effects or moving `H`, and reconstructs exact state + outbox (`storage-real-crash-recovery.test.ts`, `browser-wallet-restore-cadence.test.ts`).

### `INV-S-05` · Clean Restore Cursor Reset `[ENFORCED]`
- Restoring or importing a snapshot/backup MUST reset in-memory write cursors (`lastWrittenFrame`) and caches so subsequent live commits never collide with pre-restore heights.

### `INV-S-06` · Vendor-Agnostic KV Engine Contract `[ENFORCED]`
- Durability depends ONLY on the `RuntimeDbLike` ordered KV interface (`get`, `put`, `del`, atomic `batch`, lexicographic `keys` range iteration) + `INV-S-01`/`INV-S-02`.
- **Platform matrix:** Browser & Chrome Extension run **IndexedDB** via `browser-level` (RocksDB is native C++ and cannot run inside browser/extension sandboxes). Server TS/Rust and Native Mobile (iOS/Android) share LevelDB (`classic-level` / `rusty-leveldb`) for v1 TS↔Rust on-disk interchangeability, and MAY swap cleanly to **RocksDB** after v1 behind the exact same 10 KB Merkle cell contract without changing a single protocol hash or state root.

### `INV-S-07` · Loud Rejection of Obsolete or Damaged Storage `[ENFORCED]`
- Unknown schema versions, missing referenced chunks/rows, or hash mismatches fail loudly at open/read time; silent fallback to empty state is forbidden.

---

## 6. Networking, Relay, P2P & Multi-Hub Orderbook

### `INV-N-01` · Authenticated Session & Strict Replay Protection `[ENFORCED]`
- One-time recipient-bound `hello`, AEAD/MAC encrypted envelopes, strictly monotonic `encSeq`, immediate pre-auth socket close on `HELLO_AUTH_INVALID` (`4003`), unconditional `helloTimer` arming on `open()`.

### `INV-N-02` · Cheap-Before-Expensive Admission & Non-Evicting Precheck `[ENFORCED]`
- Validate frame size, staleness/timestamp, read-only directory capacity (`canMakeRoom` / `gossipProfilePrecheckRefusal`), and per-Runtime/per-session gossip budgets (`gossipBudget` on `direct-runtime-bun.ts`) **before** cryptographic signature verification and **before** evicting any existing peer entry.

### `INV-N-03` · Zero Peer-Triggered Synchronous `fsync` Amplification `[ENFORCED]`
- Untrusted peer frame refusals MUST NOT trigger synchronous disk `fsync` per packet on the shared relay/Runtime event loop.
- `relay/router.ts` defaults `persistIncident = false`, and `relay/ws-handler.ts` gates parse, market, and peer exceptions behind once-per-session flags (`parseIncidentPersisted`, `marketIncidentPersisted`, `peerIncidentPersisted`).

### `INV-N-04` · Eclipse-Resistant Directory Eviction `[ENFORCED]`
- Gossip directories (`50,000` profiles, `1,000/Runtime`, `128` community jurisdictions) protect newcomers' first route via fair eviction: `relay/store.ts` evicts disconnected Runtimes first (wallets before hubs), then oldest excess profiles of connected Runtimes holding `> 1` profile (preserving every Runtime's last route), matching `gossip/layer.ts`.

### `INV-N-05` · Symmetric Client/Server Bounds & SSRF Guard `[PARTIAL]`
- Server sockets enforce bounded `maxPayloadLength`, `MAX_PENDING_HELLOS_PER_IP = 32` (`direct-runtime-bun.ts`), inbound frame queues, and `bufferedAmount` backpressure. Client-side symmetric queue/payload caps, bounded `directClients`, and strict non-private `wsUrl` admission remain open targets.

### `INV-N-06` · Fault-Isolated Multi-Hub Orderbook & Event-Driven Sync `[ENFORCED]`
- Failure of one Hub does NOT drop a subscriber's merged orderbook; healthy hubs continue publishing via `Promise.allSettled` while degraded hubs are logged and all-hub failure throws (`relay/market/subscription-lifecycle.ts`, `relay/market/cap/market-cap-controller.ts`).
- Profile/route sync uses `inReplyTo` correlation and `O(1)` `runtimeId` indexing rather than fixed retry sleeps (`40/80/160 ms`) or `O(N^2)` route scans.

---

## 7. Rust Engine (`rscore`) & Cross-Engine Parity

### `INV-RS-01` · Byte-for-Byte TypeScript ↔ Rust Parity `[PARTIAL]`
- For the joint testnet and mainnet release, TypeScript and Rust (`rscore`) MUST produce byte-identical `AccountStateRoot`, `EntityFrame` hashes, `Hanko` verifications, `CrossJ` atomic pair transitions, `boundedValue` 10 KB manifests/chunks, and LevelDB recovery outcomes on the exact same commit (`bun run rscore:check`, `core/scripts/checks/rscore/check-rscore-parity.ts`).
- *Note:* Owner temporarily paused Rust parity during TS core refactoring; parity resumes as a mandatory release gate before joint testnet/mainnet promotion.

### `INV-RS-02` · Deterministic Multi-Core Parallelism `[TARGET]`
- In Rust hub mode, independent Accounts execute in parallel across configured CPU cores (default `2/3` or config cap), feed PSL/orderbook events deterministically, and close the Entity round with bit-identical positional outputs regardless of thread count (`1` vs `N` cores) or task scheduling order.

### `INV-RS-03` · Zero `unwrap()` on Untrusted Input & Minimal Audited `unsafe` `[ENFORCED]`
- Untrusted wire, RPC, or inbound peer frames NEVER panic (`unwrap()`/`expect()` forbidden on external input paths); panics/halts are reserved for `FAIL-STOP` local consensus/storage corruption. Financial/consensus crates stay safe Rust.

---

## 8. BrainVault & Post-Quantum Custody

### `INV-BV-01` · Frozen V1 Derivation Determinism & Cross-Backend Parity `[ENFORCED]`
- BrainVault V1 derivation produces bit-identical `masterKey` across JS, WebGPU, C native, and Rust native backends for identical `(password, salt, params)`.
- Native shard derivation honors exact `multiplier` (`resolveNativeKdfParams`), GPU output passes CPU spot-check (`verifyAcceleratorSamples`), workers cap at `32`, and shard memory validates `<= 0xffff_ffff` with OOM protection.

### `INV-BV-02` · Ephemeral PQ Root Isolation & Zeroization `[ENFORCED]`
- `onMasterKey` receives an isolated wipeable 32-byte copy of the frozen V1 `masterKey`.
- Browser UI holds PQ roots strictly in volatile memory (`sessionPqRoots`), wipes them on `lockAll` / `removeVault` / `clearSessionPqRoot` / derivation failure, and NEVER persists them to storage or stdout.

### `INV-BV-03` · `PostQuantumGuardian1271` Grace Isolation `[ENFORCED]`
- `rotateEpoch` grants a 7-day grace window for previous-epoch ERC-1271 app signatures (`isValidSignature`), while strictly rejecting previous-epoch signatures for any subsequent `rotateEpoch`.

### `INV-BV-04` · Hardened Static Distribution (`brainvault/site/`) `[ENFORCED]`
- `brainvault/site/` enforces strict CSP, COOP/CORP/Permissions-Policy, `Cache-Control: no-transform`, zero third-party script execution, keyboard a11y, and verified `docs/manifest.sha256`.

---

## 9. Frontend, React Wallet UI & UX Parity

### `INV-UI-01` · Zero Financial Logic in UI Components `[ENFORCED]`
- React (`ui/src/`) contains zero independent balance, delta, fee, or consensus arithmetic; it projects Runtime/Store views and dispatches typed intents through one shared Runtime, watcher, and store.

### `INV-UI-02` · Zero-Wait Local Flows & 10-Locale External i18n `[ENFORCED]`
- Creating a local test wallet requires zero on-chain round trips and zero artificial sleeps.
- English is canonical default; all 10 locales live as clean external language files covering the wallet surface.

### `INV-UI-03` · Strict Svelte Retirement Gate `[PARTIAL]`
- `frontend/src/` (Svelte) MUST NOT be deleted until 100% functional parity is proven in React (`ui/`): shared Runtime closure extracted from `frontend/src/`, `TimeMachineBar` + `SolvencyPanel` + `ReplicaInspector` gaps + Pro panels (`Console`, `RuntimeIO`, `Architect`, `Gossip`) + public/docs routes migrated or staticized, and full E2E/CI green.
- Monochrome Graph 3D scenario player (`/graph3d`, Pro mode) is already live in React with zero `three.js` bloat (`35.26 kB` / `10.70 kB` gzip).

### `INV-UI-04` · Visual & Accessibility Quality Bar `[ENFORCED]`
- Zero overlapping dropdowns/popovers, >= 4.5:1 text contrast in both dark and light modes, zero uncaught console errors, full keyboard navigation, and bounded component file size (`core/scripts/checks/policy/check-frontend-file-size.ts`, `core/scripts/checks/policy/check-flow-e2e-coverage.ts`).

### `INV-UI-05` · Mathematical Design Guidelines & Microsecond Screen SLA `[ENFORCED]`
- UI adheres to the 10 mathematical layout/geometry rules in [`docs/design-guidelines.md`](design-guidelines.md) (concentric corner radii, 4-module QR quiet zone, 3-column alignment, monotone chart clamping, base-centered 3D orbit pivot, safe framing above drawers/scrubbers).
- Route transitions record microsecond-precision first-paint latencies in `window.__xlnPerf` (`ui/src/runtime/perf-bench.ts`); any screen exceeding `1,000 ms` emits a `perf_investigate` diagnostic.

### `INV-UI-06` · Dumb-Pipe Browser & Location-Transparent `RuntimeAdapter` `[PARTIAL]`
- The browser/UI is strictly a dumb pipe: it ONLY queues signed commands/transactions into a Runtime through `RuntimeAdapter` and renders committed Runtime projections received via `RuntimeAdapter`.
- The UI MUST remain agnostic to whether the Runtime runs locally embedded in-browser (`EmbeddedRuntimeAdapter`), as a local daemon (`localhost`), or on a remote server (`RemoteRuntimeAdapter`).
- Direct reads or mutations on `getEmbeddedEnv()` are forbidden in new UI code and tracked for full removal once corresponding `RuntimeAdapter` reads/commands exist.

---

## 10. Executable Verification Matrix

| Scope | Automated Command / Gate | Key Guard Scripts (`core/scripts/checks/`) |
|---|---|---|
| Full TS repo & FinTS | `bun run check` | `architecture/*`, `fints/*`, `policy/*`, `consensus/*`, `repository/*` |
| Solidity sizes & invariants | `cd jurisdictions && forge build --sizes && forge test` | `contracts/check-contract-governance-scan.ts`, `check-onchain-hanko-ast.ts`, `check-exit-gas-bytecode.ts` |
| Solidity artifacts & TypeChain | `cd jurisdictions && bun run compile` | `contracts/check-contract-artifact-drift.ts`, `check-contract-artifact-reproducibility.ts` |
| Storage Merkle & 10 KB cells | `bun test core/__tests__/storage/durability/` | `consensus/check-delivery-boundary-scan.ts` |
| Networking & Relay | `bun test core/__tests__/network/relay/ core/__tests__/network/p2p/` | `consensus/check-failure-taxonomy-scan.ts` |
| Rust parity (`rscore`) | `bun run rscore:check` | `rscore/check-rscore-parity.ts` |
| BrainVault & site | `cd brainvault && bun test && bun run site/check.ts` | `docs/manifest.sha256` |
| React UI & Graph 3D | `cd ui && bun run check && bun run test:unit && bun run build` | `policy/check-frontend-file-size.ts`, `policy/check-flow-e2e-coverage.ts` |
| Core release gate | `bun run gate:core` | Full pre-push gate |
| Mainnet release gate | `bun run gate:mainnet` | All 3 layers + receipts in `docs/evidence/` |
