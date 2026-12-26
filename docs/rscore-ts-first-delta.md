# Rust (`rscore`) Parity Delta (TS-First R4 Checklist)

Status: Planning checklist for post-acceptance `rscore/` parity. No `rscore/` files are edited in this patch series.
Base comparison: `4b0eb4a73..HEAD` (including `13dcb1c53` and subsequent Wave 2 fixes).

## 1. Crypto — Strict EIP-2 Low-S Enforcement (Priority 1)

- [ ] **Digest recovery must reject high-S (`s > n/2`)**:
  - TS: `core/account/crypto.ts` (`recoverDigestSignerAddress` rejects `hasHighS()`).
  - Rust target: `rscore/crates/crypto/src/ecdsa.rs` (`recover_signer_address` must enforce `s <= SECP256K1_HALF_ORDER`).
- [ ] **P2P hello/frame signature recovery must reject high-S**:
  - TS: `core/node/network/p2p/auth/hello-auth.ts` (`recoverHelloAddress`).
  - Rust target: `rscore/crates/runtime/src/transport/crypto.rs` (`verify_peer_signature` inherits `ecdsa.rs`).

## 2. Cross-J Reveal Carrier — Clock-Skew-Safe & Deadlock-Free (Priority 2)

- [ ] Add `MAX_CLOCK_SKEW_SECONDS = 300` (`core/extensions/cross-j/deadlines.ts` -> `rscore/crates/engine/src/cross_j_route.rs`).
- [ ] Exclude `status === 'intent'` from open target swap claims (`core/runtime/registration/reveal-carrier.ts` -> `rscore/crates/entity-kernel/src/cross_j/reveal_carry.rs`).
- [ ] Skip claims whose Target dispute finalization has empty `transformers` (`rscore/crates/runtime/src/processor/live.rs`).
- [ ] Resolve confirmed Source dispute start for `claimWindowEnd` vs `carryFrom = min(claimWindowEnd, unconfirmedWindowEnd)`.
- [ ] Update `awaits_fill` to compare against `carryFrom` and `claimWindowEnd`.
- [ ] Scan all open claims regardless of local clock with per-slot `earliestSlotWindowEnd`.
- [ ] Separate `preWindowPolls` throttle from `pauses`/`attempts` and gate `sendCopy` on confirmed or latest Source time.
- [ ] Mirror carrier regression vectors in `rscore/crates/runtime/src/processor/tests/reveals/carrier.rs`.

## 3. Gossip Profile Caps, Byte Budgets & Eviction (Priority 3)

- [ ] Enforce `MAX_GOSSIP_PROFILES = 50_000`, `MAX_GOSSIP_PROFILES_PER_RUNTIME = 1_000`, `MAX_GOSSIP_PROFILE_BYTES = 256 MiB`, and `MAX_GOSSIP_PROFILE_BYTES_PER_RUNTIME = 16 MiB` (`core/config/constants.ts`, `core/runtime/envelope/gossip/layer.ts` -> `rscore/crates/runtime/src/processor/routing.rs`).
- [ ] Evict oldest unreferenced profiles first (wallets before hubs); preserve open-session newcomer first route.

## 4. Inbound Byte Accounting & Backpressure (Priority 3)

- [ ] Add `MAX_RUNTIME_MEMPOOL_PEER_BYTES = 256 MiB` (`core/runtime/mempool/input-queue.ts` -> `rscore/crates/runtime/src/processor/live.rs` and `transport/inbound/`).
- [ ] Check open-network bytes against running bytes only, waiting/fenced bytes against running + held, and mixed envelopes against running + open + waiting.
- [ ] Include peer bytes in hub pressure calculation and market-maker direct WS ingress.

## 5. XLNC-Kind Chain IDs & QBFT Header Hash (Priority 4)

- [ ] Recognize `XLNC_NETWORK_IDS` range `3_913_370_000..=3_913_379_999` alongside `391_337` (`core/jurisdiction/adapter/chain-ids.ts` -> `rscore/crates/runtime/src/j_submit/calldata.rs`).
- [ ] Enforce QBFT header validation rules (`core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash.ts`) if Rust validates XLNC-kind headers directly.

## 6. Cross-J, Entity Consensus, Storage & RPC Guards (R4 + Wave 2)

- [ ] Buy-side sub-step fair-spend floor in `cooperativeCrossJurisdictionSourceSpend` (`core/extensions/cross-j/index.ts`).
- [ ] Reject duplicate-`pullId` `cross_pull_lock` at admission (`core/account/input/local-tx-admission.ts`).
- [ ] Single-shot `crossPullClose` conflict check when `status === 'clearing'` (`core/entity/tx/handlers/payments/pull.ts`).
- [ ] Strict `fillRatio` validation (`0..=65535`, safe integer) and monotonic `partialRatio` enforcement (`core/protocol/htlc/hash-ladder.ts`).
- [ ] Stop counter-lock retries past dispute timeout (`core/entity/tx/handlers/dispute/finalize.ts`).
- [ ] Per-entity `keepLastReveals` scoping so co-hosted Entities never mask each other's reveals (`core/jurisdiction/adapter/events/event-observation.ts`).
- [ ] Ignore replaced-board `PrepareQC` while preserving `CommitQC` finality; guard `advanceBftRound` against `BFT_COMMIT_QC_CONFLICT` and conflicting `PrepareQC`; normalize `pendingPrepareQC.boardHash` (`core/entity/consensus/leader/bft-round.ts`, `core/entity/consensus/proposal/start.ts`).
- [ ] Guard `shouldStartProposal` on `commitQC`, reject conflicting `commitQC.frameHash`, and bound nested `preparedFrame` validation depth (`core/entity/consensus/`).
- [ ] RPC revert classifier `NON_REVERT_PLACEHOLDER_PATTERN` + narrowed Solidity `panic` matching (`core/protocol/errors/j-adapter-failure.ts`).
- [ ] Clear remembered `lastWrittenFrame` cache whenever an in-place WAL base replacement runs (`core/node/storage/wal/runtime-machine-graph.ts`, `core/node/storage/index.ts`, `core/node/storage/database/restore-import.ts`).
- [ ] Verify `account-worker-determinism` parity on Rust's resident execution path.
- [ ] Verify `release_hold` rejects negative amounts (`rscore/crates/engine/src/state/delta.rs`).
