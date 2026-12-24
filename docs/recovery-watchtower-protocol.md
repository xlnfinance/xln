# Recovery and non-custodial Watchtower protocol

Deterministic key derivation (`BrainVault`) restores an Entity's signing keys on a new device, but private keys alone cannot reconstruct off-chain bilateral `AccountState` or defend an offline user against a stale on-chain dispute. This specification defines the four-layer recovery and non-custodial Watchtower architecture implemented across `core/node/watchtower/`, `Depository.sol`, `DepositoryOps.sol`, and `EntityRegistry.sol`.

---

## 1. Four-layer recovery hierarchy

| Layer | Mechanism | Trust & Privacy Boundary |
|---|---|---|
| **Layer 0 · Identity** | `BrainVault` deterministic key derivation | Restores `runtimeId`, signer keys, Entity IDs, and domain-separated recovery keys locally; holds zero bilateral state. |
| **Layer 1 · Blind Backup** | Encrypted `K`-slot ring (`blind_backup`) | `AES-256-GCM` (`12 B` random IV, optional `gzip`) encrypted under `backupKey = keccak256("xln:recovery:key:v1|" || lower(runtimeId) || "|" || runtimeSeed)` (`K = 3` default, clamped `2..8`, `4 MiB` quota). Opaque to tower permanently; `< 60 s` restore target. |
| **Layer 2 · Watchtower Rescue** | `Depository.watchtowerCounterDispute` | Tower holds zero spend keys. `delayed_last_resort` remedies stay `AES-256-GCM` sealed under `watchSeedKey` until `DisputeStarted`. |
| **Layer 3 · Peer Refresh** | Optional authenticated runtime/peer bundle fetch | Candidate bundles are verified locally against `stateHash`, both frame Hankos, `proofBodyHash`, and on-chain `account.nonce`; launch safety never depends on a hub answering. |

---

## 2. Cryptographic separation of backup and rescue payloads

Backup storage and dispute rescue share one daemon (`core/node/watchtower/standalone-server.ts`) using domain-separated `32`-byte `keccak256` keys (`core/node/storage/recovery/bundle/crypto.ts:21-157`):

$$\text{backupKey} = \text{keccak256}(\text{"xln:recovery:key:v1|"} \parallel \text{lower}(\text{runtimeId}) \parallel \text{"|"} \parallel \text{runtimeSeed})$$

$$\text{backupLookup} = \text{keccak256}(\text{"xln:recovery:lookup:v1|"} \parallel \text{lower}(\text{runtimeId}) \parallel \text{"|"} \parallel \text{runtimeSeed})$$

$$\text{actionLookup} = \text{keccak256}(\text{"xln:recovery:action-lookup:v1|"} \parallel \text{lower}(\text{runtimeId}) \parallel \text{"|"} \parallel \text{lower}(\text{entityId}) \parallel \text{"|"} \parallel \text{lower}(\text{counterentity}) \parallel \text{"|"} \parallel \text{runtimeSeed})$$

$$\text{watchSeedKey} = \text{keccak256}(\text{solidityPacked}(\text{"xln:tower:watch-seed-payload-key:v1"},\; \text{bytes32}(\text{normalizeAccountWatchSeed}(\text{watchSeed}))))$$

1. **Blind backup (`blind_backup`):** Encrypted with `AES-256-GCM` (`12 B` random IV) under `backupKey`. Each upload names the `bundleHash` of the copy that it replaces at this tower, or the zero hash, and the owner's signature covers that name. The tower accepts it only over its newest copy, otherwise it answers with the hash that it holds. It compares no heights, because the log of an empty wallet grows by itself too. The tower observes only `(lookupKey, slot, height, byteSize, bundleHash, envelopeHash, timestamps)` and returns a signed `TowerReceipt` binding the exact opaque ciphertext envelope (`computeEncryptedRuntimeRecoveryEnvelopeHash`). Revealing an Account's `watchSeed` never derives `backupKey` or `backupLookup`.
2. **Delayed last-resort remedy (`delayed_last_resort`):** Overwrites the single latest action slot per watched `(entityId, counterentity)` pair. `encryptedRemedy` is `AES-256-GCM` encrypted (`alg: "watch-seed-aes-256-gcm"`, `12 B` random IV) under `watchSeedKey`. `watchSeed` remains secret until a `startDispute` transaction discloses `initialProofbody.watchSeed` (in public mempool calldata or an emitted `DisputeStarted` log). Plaintext `delayed_last_resort` remedies are rejected at both HTTP ingress and store insertion. The remedy carries the payment secrets known at upload in its own `paymentSecrets` field (at most 32, the Account lock limit), apart from the dispute arguments. The tower publishes only a secret whose hash is an unrevealed `Payment` of the signed body that pays the watched side.

---

## 3. On-chain Watchtower guards (`Depository.sol` & `EntityRegistry.sol`)

Policy-only delays fail if a colluding tower submits a pre-signed payload early. All three delegation invariants are enforced on-chain before any state mutation:

```mermaid
sequenceDiagram
  participant P as Counterparty
  participant J as Depository / Court / EntityRegistry
  participant T as Watchtower Daemon
  participant U as Offline User

  P->>J: startDispute(stale ProofBody, reveals watchSeed at S)
  J-->>T: DisputeStarted(entity, counterentity, nonce, watchSeed, T)
  Note over T,U: User-exclusive window [S, T - W_lastResort): tower notifies, cannot submit
  T->>T: At t >= T - W_lastResort: decrypt encryptedRemedy with watchSeed
  T->>J: watchtowerCounterDispute(entityId, finalProof, W_lastResort, seq, ownerHanko)
  Note over J: Checks seq >= minSeq, t + W_lastResort >= T, finalNonce > activeNonce
  T->>J: At t >= T: watchtowerCounterDispute(entityId, finalProof, ...) finalizes locked proof
```

### 3.1 Trailing counter-dispute rescue (`Depository.watchtowerCounterDispute`)

`Depository.watchtowerCounterDispute` (`Depository.sol:433-472`) delegates pre-timeout locking to `Court.registerWatchtowerCounterDispute` (`Court.sol:1335-1398`):

- **Not-before window & non-starter guard:** Reverts unless `!params.cooperative`, `ownerIsNonstarter` (`Court.sol:1349,1355`), `0 < lastResortWindowSeconds <= T - S` (Runtime policy sets $W_{\text{lastResort}} < W_{\text{own}}$ to preserve user-exclusive response time $[S,\; T - W_{\text{lastResort}})$), and `block.timestamp + lastResortWindowSeconds >= account.disputeTimeout`.
- **Counter-only authority & calldata scope:** Reverts unless `params.sig` is non-empty and the co-signed `ProofBody` strictly defeats the active dispute (`finalNonce > activeNonce`, or equal-nonce canonical `LEFT` proposal overriding `RIGHT`). `ownerAuthorizationHanko` binds `finalProofbodyHash` (`Court.sol:1367-1378`) rather than dynamic `otherArguments`; any discretionary `SwapFill` witness supplied by the tower remains strictly clamped by the signed limit-price cone and per-group `Allowances`. A Watchtower cannot same-proof finalize the starter's state or spend reserves.
- **Post-timeout completion:** Once pre-locked before $T$, calling `Depository.watchtowerCounterDispute` at `block.timestamp >= T` (or `>= max(T, D) + 1` when the locked counter-proof contains active `Pull` Clauses) with the same `FinalDisputeProof` (including `params.sig` for `Court.registerWatchtowerCounterDispute` authentication) causes `Depository.sol:461-463` to clear `executable.sig = ""` internally and invoke `_disputeFinalizeInternal`.

### 3.2 No tower starts a dispute

Whoever starts a dispute chooses the state it starts with. A tower with that right could agree with the counterparty, start with an old state and take the user's money. So the contract has no such call, and a tower only answers a dispute that is already open.

When a counterparty changes its board, its old signatures stay valid for `7` days (`EntityRegistry.BOARD_GRACE_PERIOD`). The user's own Runtime handles this: it exchanges new signatures, or starts the dispute itself when the counterparty has been silent for a day. A dispute started within the seven days can be finalized after them. The user must be online at least a day before that time ends, so that the transaction still lands. A user who is not keeps an old signature that the contract no longer accepts for a new dispute.

`ERC-1271` contract members are read from live contract state without a `BoardActivated` event, so a board with such members must refresh its Account proofs before it revokes a contract signer.

### 3.3 O(1) revocation fences and owner-rotation re-appointment

`EntityRegistry.sol` maintains global `watchtowerMinSequence[entityId]` and per-pair `watchtowerPairMinSequence[entityId][counterentity]`. `watchtowerCounterDispute` reverts if `appointmentSequence` is below either fence. Furthermore, because it verifies `ownerAuthorizationHanko` via `verifyCurrentHankoSignature`, **rotating the owner's own board immediately invalidates all prior Watchtower appointments**; the owner Runtime must upload refreshed appointments signed by the newly activated board immediately upon `BoardActivated`.

---

## 4. Inclusion timing inequalities and operational SLAs

Backup restore (`< 60 s` target for `/api/tower/restore` decryption and local hash/Hanko verification) is distinct from on-chain rescue liveness. Rescue liveness requires:

1. **Counter-dispute inclusion bound:** With own response window $W_{\text{own}}$, trailing tower window $W_{\text{lastResort}} < W_{\text{own}}$, event finality/observation delay $t_{\text{obs}}$, daemon sweep interval $\Delta_{\text{sweep}}$, and fee-bumped chain inclusion budget $t_{\text{incl}}$ (bounded by $\min(T,\; \text{validUntil})$ whenever the counter-proof itself relies on an unrefreshed retired-board Hanko):

$$\max(T - W_{\text{lastResort}},\; S + t_{\text{obs}}) + \Delta_{\text{sweep}} + t_{\text{incl}} < \min(T,\; \text{validUntil})$$

   Operational sweep cadence, receipt-confirmation retry guards, and per-chain `W_lastResort` SLOs are specified in [watchtower-services.md §4](watchtower-services.md#4-sweep-execution-rules-and-service-level-objectives).
2. **Restore candidate selection:** On device loss, the restoring client verifies `accountId`, `frame.stateHash`, both frame Hankos, `proofBodyHash`, `disputeHash`, both dispute Hankos, and on-chain `account.nonce`, selecting the highest valid committed height and refusing to initialize a blank `AccountState` silently when any discovered Account fails recovery.

---

## 5. No tower in cross-network swaps

A cross-network swap needs its user online. A tower neither starts its dispute nor carries its reveal: one that may start a dispute can agree with the hub, start it with an old state and give the user's money away ([hashladder-registry-spec.md §2](hashladder-registry-spec.md#2-an-order-has-no-term-a-dispute-has-windows)). A backup restores the recorded state and extends no window. Both wallets tell the user to stay online until the swap ends.

## Wallet network history conflicts

Ordinary catch-up shows the current and target blocks. Every network opens by itself: one whose node
gives no usable answer has its own notice, is asked again by itself and pauses payments only there.
If the wallet reports that the connected network disagrees with its finalized history, it has seen a
different block hash at a height it already confirmed. The notice names each affected network and
block. Payments there pause while your signed accounts and transaction history stay readable.

1. Select **Review RPCs for every network** in the paused-wallet notice. Under **Settings → Runtime
   & Network → Networks**, compare the chain ID, Depository and EntityRegistry with the operator's
   deployment record. Compare the block hash at the reported height with an independent node or
   block explorer for that chain.
2. For an EVM network, enter a trusted endpoint under **Use another RPC for this chain**, then
   choose **Verify and use**. The wallet checks the network and its contracts and rechecks the
   saved history. Pay becomes available on a network when that network has caught up. For native TRON,
   ask the operator to verify the FullNode, SolidityNode and JSON-RPC endpoints together.
3. If the operator replaced a test chain, keep the saved wallet and recovery material. Ask which
   endpoint still serves the original history and how to access the replacement deployment.
   Keep using the original record to review old signed accounts and receipts.
