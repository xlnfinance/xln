# Recovery and non-custodial Watchtower protocol

Deterministic key derivation (`BrainVault`) restores an Entity's signing keys on a new device, but private keys alone cannot reconstruct off-chain bilateral `AccountState` or defend an offline user against a stale on-chain dispute. This specification defines the four-layer recovery and non-custodial Watchtower architecture implemented across `core/node/watchtower/`, `Depository.sol`, `DepositoryOps.sol`, and `EntityRegistry.sol`.

---

## 1. Four-layer recovery hierarchy

| Layer | Mechanism | Trust & Privacy Boundary |
|---|---|---|
| **Layer 0 · Identity** | `BrainVault` deterministic key derivation | Restores `runtimeId`, signer keys, Entity IDs, and domain-separated recovery keys locally; holds zero bilateral state. |
| **Layer 1 · Blind Backup** | Encrypted `K`-slot ring (`blind_backup`) | `AES-256-GCM` (`12 B` random IV, optional `gzip`) encrypted under `backupKey = keccak256("xln:recovery:key:v1|" || lower(runtimeId) || "|" || runtimeSeed)` (`K = 3` default, clamped `2..8`, `4 MiB` quota). Opaque to tower permanently; `< 60 s` restore target. |
| **Layer 2 · Watchtower Rescue** | `Depository.watchtowerCounterDispute`, `watchtowerStartDispute` & `registerHashLadderReveal` | Tower holds zero spend keys. A reveal port (§5) carries no authority at all. `delayed_last_resort` remedies stay `AES-256-GCM` sealed under `watchSeedKey` until `DisputeStarted` (unless co-hosted with a `board_expiry` upload for that same pair; see §2 & §3.2). |
| **Layer 3 · Peer Refresh** | Optional authenticated runtime/peer bundle fetch | Candidate bundles are verified locally against `stateHash`, both frame Hankos, `proofBodyHash`, and on-chain `account.nonce`; launch safety never depends on a hub answering. |

---

## 2. Cryptographic separation of backup and rescue payloads

Backup storage and dispute rescue share one daemon (`core/node/watchtower/standalone-server.ts`) using domain-separated `32`-byte `keccak256` keys (`core/node/storage/recovery/bundle/crypto.ts:21-157`):

$$\text{backupKey} = \text{keccak256}(\text{"xln:recovery:key:v1|"} \parallel \text{lower}(\text{runtimeId}) \parallel \text{"|"} \parallel \text{runtimeSeed})$$

$$\text{backupLookup} = \text{keccak256}(\text{"xln:recovery:lookup:v1|"} \parallel \text{lower}(\text{runtimeId}) \parallel \text{"|"} \parallel \text{runtimeSeed})$$

$$\text{actionLookup} = \text{keccak256}(\text{"xln:recovery:action-lookup:v1|"} \parallel \text{lower}(\text{runtimeId}) \parallel \text{"|"} \parallel \text{lower}(\text{entityId}) \parallel \text{"|"} \parallel \text{lower}(\text{counterentity}) \parallel \text{"|"} \parallel \text{runtimeSeed})$$

$$\text{watchSeedKey} = \text{keccak256}(\text{solidityPacked}(\text{"xln:tower:watch-seed-payload-key:v1"},\; \text{bytes32}(\text{normalizeAccountWatchSeed}(\text{watchSeed}))))$$

1. **Blind backup (`blind_backup`):** Encrypted with `AES-256-GCM` (`12 B` random IV) under `backupKey` and written to `slot = height mod K`. The tower observes only `(lookupKey, slot, height, byteSize, bundleHash, envelopeHash, timestamps)` and returns a signed `TowerReceipt` binding the exact opaque ciphertext envelope (`computeEncryptedRuntimeRecoveryEnvelopeHash`). Revealing an Account's `watchSeed` never derives `backupKey` or `backupLookup`.
2. **Delayed last-resort remedy (`delayed_last_resort`):** Overwrites the single latest action slot per watched `(entityId, counterentity)` pair. `encryptedRemedy` is `AES-256-GCM` encrypted (`alg: "watch-seed-aes-256-gcm"`, `12 B` random IV) under `watchSeedKey`. When a tower serves only `blind_backup` + `delayed_last_resort` (or watches a static lazy counterparty that never requires `board_expiry`), `watchSeed` remains secret until a `startDispute` transaction discloses `initialProofbody.watchSeed` (in public mempool calldata or an emitted `DisputeStarted` log). If the user also uploads a `board_expiry` appointment (`PUT /api/tower/board-expiry`) to that **same** tower for the same pair, `encodedInitialProof` discloses `watchSeed` to that tower pre-dispute; privacy-sensitive deployments separate `delayed_last_resort` and `board_expiry` onto distinct towers. Plaintext `delayed_last_resort` remedies are rejected at both HTTP ingress and store insertion. The remedy carries the payment secrets known at upload in its own `paymentSecrets` field (at most 32, the Account lock limit), apart from the dispute arguments. The tower publishes only a secret whose hash is an unrevealed `Payment` of the signed body that pays the watched side.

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

### 3.2 Retired-board expiry rescue (`Depository.watchtowerStartDispute`)

When a counterparty rotates its board (`EntityRegistry.BOARD_GRACE_PERIOD = 7 days`) and goes silent without refreshing bilateral signatures under its new board, its retired-board Hanko expires at `validUntil = retiredBoardValidUntil(counterentity, boardHash)`. Board-expiry appointments are uploaded via `PUT /api/tower/board-expiry` with readable `encodedInitialProof` (`params.sig` non-empty, `starterCounterArguments == ""`, `starterCounterProofCommitment == 0x0` per `DepositoryOps.sol:194-197`; discloses `watchSeed` to the receiving tower). `DepositoryOps.verifyWatchtowerStartDispute` (`Depository.sol:475-505`, `DepositoryOps.sol:182-243`) permits a pre-authorized tower to **initiate** unilateral exit strictly when:

1. `reg.verifyCurrentHankoSignature(params.sig, proofHash)` does **not** validate for `params.counterentity` (if the counterparty's signature still verifies under its current board, `watchtowerStartDispute` reverts `E2`—preventing premature dispute starts on healthy accounts);
2. `_deriveExpiringRetiredBoard` recovers `expiringBoardHash == retiredBoardHash` directly from the Hanko claims inside `params.sig`; and
3. `0 < expiryWindowSeconds <= 7 days` and `validUntil - expiryWindowSeconds <= block.timestamp < validUntil`.

Initiating `watchtowerStartDispute` verifies and locks the expiring retired-board proof into on-chain `AccountInfo` before `validUntil`; because the protected owner is the dispute starter (`ownerIsNonstarter == false`), subsequent post-timeout finalization (`>= T` for an unchallenged Pull-free initial proof, `>= T + W_nonStarter` if a Pull-free counter-proof was registered, or `>= max(T, D) + 1 + W_nonStarter` whenever the winning proof contains `Pull` Clauses) is executed by the owner's active board once online. Conversely, if a rotating counterparty initiates a stale dispute just before `validUntil - W_expiry` (suppressing `watchtowerStartDispute`) while the defending user holds only an unrefreshed retired-board counter-proof, the Watchtower's counter window opens at $S + (W_L + W_R) - W_{\text{lastResort}}$ and `Court.verifyDisputeProofHanko` requires `block.timestamp < validUntil` at counter-proof registration—requiring $W_{\text{expiry}} > (W_L + W_R - W_{\text{lastResort}}) + t_{\text{obs}} + \Delta_{\text{sweep}} + t_{\text{incl}}$ (see §4). Note also that `ERC-1271` contract-member validity reads live contract state (`HankoVerifier.sol:68-70`) without emitting `BoardActivated`, so boards with `ERC-1271` members must refresh bilateral `Account` proofs before revoking prior contract signers.

### 3.3 O(1) revocation fences and owner-rotation re-appointment

`EntityRegistry.sol` maintains global `watchtowerMinSequence[entityId]` and per-pair `watchtowerPairMinSequence[entityId][counterentity]`. Both `watchtowerCounterDispute` and `watchtowerStartDispute` revert if `appointmentSequence` is below either fence. Furthermore, because both entrypoints verify `ownerAuthorizationHanko` via `verifyCurrentHankoSignature` (`Court.sol:1380`, `DepositoryOps.sol:240`), **rotating the owner's own board immediately invalidates all prior Watchtower appointments**; the owner Runtime must upload refreshed appointments signed by the newly activated board immediately upon `BoardActivated`.

---

## 4. Inclusion timing inequalities and operational SLAs

Backup restore (`< 60 s` target for `/api/tower/restore` decryption and local hash/Hanko verification) is distinct from on-chain rescue liveness. Rescue liveness requires:

1. **Counter-dispute inclusion bound:** With own response window $W_{\text{own}}$, trailing tower window $W_{\text{lastResort}} < W_{\text{own}}$, event finality/observation delay $t_{\text{obs}}$, daemon sweep interval $\Delta_{\text{sweep}}$, and fee-bumped chain inclusion budget $t_{\text{incl}}$ (bounded by $\min(T,\; \text{validUntil})$ whenever the counter-proof itself relies on an unrefreshed retired-board Hanko):

$$\max(T - W_{\text{lastResort}},\; S + t_{\text{obs}}) + \Delta_{\text{sweep}} + t_{\text{incl}} < \min(T,\; \text{validUntil})$$

   Operational sweep cadence, receipt-confirmation retry guards, and per-chain `W_lastResort` SLOs are specified in [watchtower-services.md §4](watchtower-services.md#4-sweep-execution-rules-and-service-level-objectives).
2. **Board-expiry start and overlap bound:** With `BOARD_GRACE_PERIOD = 604,800 s` (7 days) and trailing `W_expiry` (default `172,800 s` / `48 h`), both direct expiry rescue and worst-case stale-dispute counter-rescue (started just before $\text{validUntil} - W_{\text{expiry}}$) confirm before $\text{validUntil}$ when:

$$W_{\text{expiry}} > (W_L + W_R - W_{\text{lastResort}}) + t_{\text{obs}} + \Delta_{\text{sweep}} + t_{\text{incl}} \quad \text{and} \quad W_{\text{expiry}} \le 604{,}800\text{ s}$$

3. **Restore candidate selection:** On device loss, the restoring client verifies `accountId`, `frame.stateHash`, both frame Hankos, `proofBodyHash`, `disputeHash`, both dispute Hankos, and on-chain `account.nonce`, selecting the highest valid committed height and refusing to initialize a blank `AccountState` silently when any discovered Account fails recovery.

---

## 5. Reveal ports for cross-network swaps

One hash ladder pays the hub on the Source network and the user on the Target network. When the hub claims on chain while the user is offline, somebody has to carry the reveal to the Target registry within the hour between $D_{\text{source}}$ and $D_{\text{target}}$. The registry takes it from anyone ([hashladder-registry-spec.md §3](hashladder-registry-spec.md#3-the-registry-is-open-to-every-writer)), so the wallet hands this job to its towers.

- **Order.** `PUT /api/tower/reveal-port` carries `{fullHash, partialRoot, sourceDeadline, source, target}`, where `source` and `target` are stack ids. The Target deadline is `sourceDeadline + 86,400`. There is no signature, key, Entity, amount or RPC URL. The order's content is its name, so nobody can replace or cancel it, and sending it again changes nothing. A tower takes orders that end within 33 days, and only while it can pay for all that it has accepted ([watchtower-services.md §4](watchtower-services.md#4-sweep-execution-rules-and-service-level-objectives)).
- **Privacy.** The tower learns that somebody at this network address has a live swap between two networks, its hash and its deadline. It does not learn whose swap it is or what it is worth.
- **Action.** While $D_{\text{source}} < t \le D_{\text{target}}$ the Source slot is final. The tower compares both slots. If Source is higher, it takes the witness from the `HashLadderRevealRegistered` event in the block that the Source slot names and sends `registerHashLadderReveal` to Target. The slots say what is left to carry, and the tower keeps the hashes of its open transactions, so a restart pays for nothing twice.
- **Delivery.** The user's Runtime relays the evidence while online. A configured tower can also submit it. Acknowledging the order only confirms acceptance at the current gas estimate. The Target registry must record the reveal by its deadline for this path to pay. Stay online until both networks settle.

Both wallets offer live swaps to configured towers through `offerRevealPorts`. The wallet only shows acceptance after a tower acknowledges the order. A backup receipt and a dispute appointment are independent of this relay.

## Wallet network history conflicts

Ordinary catch-up shows the current and target blocks. If the wallet reports that the connected
network disagrees with its finalized history, it has seen a different block hash at a height it
already confirmed. The notice names each affected network and block. Payments pause while your
signed accounts and transaction history stay readable.

1. Select **Review RPCs for every network** in the paused-wallet notice. Under **Settings → Runtime
   & Network → Networks**, compare the chain ID, Depository and EntityRegistry with the operator's
   deployment record. Compare the block hash at the reported height with an independent node or
   block explorer for that chain.
2. For an EVM network, enter a trusted endpoint under **Use another RPC for this chain**, then
   choose **Verify and use**. The wallet checks the network and its contracts and rechecks the
   saved history. Pay becomes available when all required networks have caught up. For native TRON,
   ask the operator to verify the FullNode, SolidityNode and JSON-RPC endpoints together.
3. If the operator replaced a test chain, keep the saved wallet and recovery material. Ask which
   endpoint still serves the original history and how to access the replacement deployment.
   Keep using the original record to review old signed accounts and receipts.
