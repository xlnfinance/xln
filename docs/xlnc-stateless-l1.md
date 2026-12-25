# XLNC Stateless Full-Node Layer-1 RFC

Status: Design draft (post-testnet architecture; no consensus changes in v1)
Scope: Jurisdiction settlement layer (`XLNC`, chain ID `391337` and `3913370000..3913379999`)

## 1. Goal

Make every XLN device — browser tab, phone, desktop wallet, or headless hub — a **stateless full node by default** with:

- **< 30 MB resident memory** for the Jurisdiction verification engine,
- **Zero full-state archive** required on the client device,
- **Layer-1 traffic strictly limited to deposits, withdrawals, board activations, and disputes** (all ordinary Pay, same-J Swap, Cross-swap, and Lending traffic stays off-chain inside bilateral Account consensus),
- **Independent cryptographic verification** of every finalized Jurisdiction header, Hanko-signed dispute outcome, and inclusion proof without trusting any RPC endpoint.

## 2. Canonical JEA Terminology & Boundary

- **Jurisdiction (`J`)**: Settlement chain hosting `Depository.sol`, `Court.sol`, `EntityRegistry.sol`, `HashLadderRegistry.sol`, and `ClauseEvaluator.sol`.
- **Entity (`E`)**: Sovereign signer quorum (1-of-1 wallet or weighted threshold board) registered in `EntityRegistry.sol`.
- **Account (`A`)**: Bilateral state machine between two Entities ordered by `leftEntity < rightEntity`.
- **Runtime (`R`)**: Local deterministic host that persists WAL frames, runs Entity/Account transitions, verifies Jurisdiction headers, and dispatches effects only after WAL commit.

Ordinary transactions never touch `XLNC`. `XLNC` executes only:
1. Foundation bootstrap, Entity registration, and board activation (`EntityRegistry`).
2. Custody deposit / cooperative exit / withdrawal (`Depository`).
3. Dispute start, counter-proof registration, hash-ladder reveal, and finalization (`Court` + `HashLadderRegistry`).

## 3. Target Memory Budget (< 30 MB Default Client)

| Component | Target RAM | Bound mechanism |
| --- | ---: | --- |
| Header chain ring + QBFT validator sets | `<= 4 MB` | Rolling finality checkpoints + max 31 validators per epoch |
| Certified board Merkle cache (own + counterparties) | `<= 4 MB` | Path-keyed sparse proofs (`CertifiedBoardState`), bounded LRU |
| Active Account proof witnesses & pending J submits | `<= 4 MB` | Only open bilateral Accounts + active disputes |
| Verified gossip route table (peer subset) | `<= 6 MB` | Eviction prioritizing unreferenced wallets; hub discovery index |
| WASM / native crypto verifier (secp256k1, Keccak, SHA-256) | `<= 4 MB` | Shared stateless instance, zero private-key caching |
| Runtime working set & frame staging | `<= 8 MB` | Incremental dirty-node diffing, bounded per-frame input bytes |
| **Total budget** | **`<= 30 MB`** | Enforced by device-profile limits |

## 4. Stateless Verification Model

### 4.1 Header & Finality Verification

1. Anchor to a pinned checkpoint `(height, headerHash, validatorSetRoot, epoch)`.
2. Verify QBFT extra-data structure (`1..31` unique lowercase validator addresses, optional membership vote, bounded extra length) and `>= 2/3 + 1` validator commit seals over `jurisdictionHeaderHash`.
3. Validate `stateRoot`, `receiptsRoot`, and `parentHash` links across each epoch step.
4. Reject mismatched chain IDs, unknown validator sets, or unsealed heads before exposing finalized events to `Entity` or `Account`.

### 4.2 Verkle / Sparse-Merkle Witness Execution

Block producers and archival RPC relays attach compact state witnesses covering only the slots read by dispute and registry transactions:

- `Depository` bilateral reserve slot `(leftEntity, rightEntity, tokenId)`.
- `Court` active dispute record `(accountKey)`.
- `EntityRegistry` board record `(entityId, boardEpoch)` and previous-board grace timestamp.
- `HashLadderRegistry` pull reveal slot `(stackId, ladderHash)`.

Clients never store global state tries. Every RPC answer is accepted only when accompanied by a Merkle/Verkle witness verified against the finalized header's `stateRoot` (or `receiptsRoot` for finalized log streams).

### 4.3 On-Demand Proof Serving & Censorship Resistance

- Any archival node or hub can serve stateless witnesses over HTTP/WS or P2P relay. Witnesses are self-authenticating against `stateRoot`, so untrusted servers cannot forge balances or suppress finalized logs silently.
- Clients query at least two independent header sources (primary RPC + watchtower/relay quorum header feed) to detect equivocation or eclipse attacks.
- If a primary RPC withholds a witness or returns stale height past the finality deadline, the Runtime automatically rotates to secondary endpoints without halting consensus.

## 5. Dispute-Only Throughput & Block Parameters

Because ordinary payments, swaps, and loans stay off-chain:

- **Block gas target**: sized exclusively for `Depository` settlement batches and bounded `Court` disputes (`PROCESS_BATCH_GAS_LIMIT = 5_000_000`, `MAX_HANKO_MEMBER_SIGNATURES = 8`).
- **Finality**: deterministic single-slot QBFT finality (no probabilistic reorgs; instant settlement safety once sealed).
- **Fee stability**: gas fees denominated in protocol units with predictable ceiling per dispute proof, ensuring every offline watchtower appointment can pre-fund worst-case exit gas without guesswork.
- **Data availability**: witnesses and dispute proofs carry compact ABI-encoded payloads; expired historical receipts prune locally once finalized past the dispute window + safety margin.

## 6. Relationship to Watchtowers & Encrypted Backups

- A sleeping mobile wallet delegates encrypted, unlinkable dispute/last-resort appointments to independent watchtowers.
- Even when offline, the device's encrypted Runtime snapshot (WAL + checkpoint + board cache) restores deterministically into a fresh `< 30 MB` stateless node on any browser or phone using only the owner's recovery secret.
- Watchtowers verify the same `stateRoot`-backed witnesses before submitting counter-proofs or hash-ladder reveals.

## 7. Migration Phases (Post-Joint Testnet)

1. **Phase A (Current)**: Keep `XLNC` chain-ID range recognition and strict QBFT header hash validation on TS (`rpc-header-hash.ts`), mirror in Rust (`rscore`).
2. **Phase B**: Serve compact `eth_getProof` / log-inclusion witnesses from archival nodes alongside standard RPC and verify proofs inside `core/jurisdiction/adapter/rpc/` for every `AccountSettled`, `BoardActivated`, and `Dispute*` event.
3. **Phase C**: Add dual-source header cross-check (RPC + P2P gossip header attestation) so eclipse/withholding raises a loud security incident instead of stalling dispute timers.
4. **Phase D**: Switch default wallet/mobile profile to stateless mode (`<= 30 MB` caps across gossip table, memo slots, and worker heap) once real-device memory soak confirms headroom.

## 8. Non-Goals

- Arbitrary general-purpose smart contracts (`opaque custom contracts stay closed`).
- Running EVM/TVM full archival state on end-user devices.
- Changing v1 `Depository.sol` or `Court.sol` ABI contracts prior to dedicated mainnet acceptance.
