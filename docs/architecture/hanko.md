# Hanko: Recursive Quorum Signatures

[← Index](../readme.md) | [Unified Financial Theory](../core/uft.md) | [J-Modules](contracts.md)

**Role:** Canonical specification of xln's Entity signature format, acyclic quorum verification, `ERC-1271` members, and byte packing

---

## 1. Wire formats

Every Entity action (certifying an `EntityFrame`, signing an Account proposal or dispute `ProofBody`, or authorizing `Depository.processBatch`) is authenticated by a Hanko witness ([`HankoVerifier.sol`](../../jurisdictions/solidity/HankoVerifier.sol), `core/hanko/signing.ts`).

| Implementation | Accepted Hanko inputs | Emission rule |
|---|---|---|
| Solidity (`HankoVerifier.sol`) | Multi-claim DAGs, up to `8` `ERC-1271` `memberSignatures` (even with zero EOA sigs), and `65`-byte `1-of-1` EOA shortcut | Read-only verifier on J |
| TypeScript (`core/hanko/claims.ts`, `signing.ts`) | Multi-claim EOA DAGs with `>= 1` EOA signature and empty `memberSignatures` | Emits one direct-member claim for `EntityFrame`; compacts `1-of-1` lazy EOA sigs to `65` bytes at J RPC submission (`rpc-submission.ts`) |

### 1.1 `1-of-1` lazy EOA form (`65` bytes)

When `hankoData.length == 65`, `HankoVerifier.verify` recovers the raw `secp256k1` signer (`r[32] || s[32] || v[1]`, no Ethereum message prefix, lower-half `s <= SECP256K1_HALF_ORDER`), derives `entityId = singleSignerEntityId(signer)`, and checks board membership without ABI wrapper overhead.

### 1.2 Recursive tuple (`abi.encode(HankoBytes)`, `<= 64 KiB`)

For `M-of-N` boards, contract signers, registered numbered Entities, and nested corporate boards (`Corp A → Corp B → Corp C`), `HankoData` ABI-encodes `HankoBytes`:

```solidity
struct HankoBytes {
  bytes32[] placeholders;    // Zone 0: non-signing members OR ERC-1271 contract addresses
  bytes packedSignatures;    // Zone 1: packed EOA R,S (64N bytes) + V bitfield (ceil(N/8) bytes)
  HankoClaim[] claims;       // Zone 2: acyclic topological Entity claims (<= 64 claims)
  bytes[] memberSignatures;  // Empty OR aligned 1:1 with placeholders (<= 8 non-empty ERC-1271 sigs)
}

struct HankoClaim {
  bytes32 entityId;
  uint256[] entityIndexes;       // Indexes into Zone 0 | Zone 1 | Zone 2 (< current claim)
  uint256[] weights;             // Voting power per member (uint16: 1..65535)
  uint256 threshold;             // Required quorum weight (uint16: 1..65535)
  uint32 boardChangeDelay;       // Matches Articles timelocks (contracts.md §3)
  uint32 controlChangeDelay;     // Hashed board metadata; no contract enforces it
  uint32 dividendChangeDelay;    // Hashed board metadata; no contract enforces it
}
```

---

## 2. Acyclic topological verification (`HankoVerifier.sol`)

```mermaid
flowchart LR
  Z0["Zone 0: 0 .. P−1<br/>Placeholders (0 weight)<br/>or ERC-1271 (<= 8, 1M gas cap)"] --> CL["Zone 2: P+S .. P+S+C−1<br/>Topological HankoClaim[]<br/>refClaim < claimIndex (DAG)"]
  Z1["Zone 1: P .. P+S−1<br/>Packed EOA R,S (64N B)<br/>+ V bitfield (ceil(N/8) B)"] --> CL
  CL --> ROOT["Root Claim (claims[C−1])<br/>Reconstructs boardHash<br/>Checks currentOnly / 7d grace"]
```

`HankoVerifier.verify(entities, hankoData, hash, currentOnly)` checks four conditions:

1. **At least one signature:** `signatureCount > 0` (recovered EOA signers) or `memberCount > 0` (`<= 8` non-empty `ERC-1271` contract signatures, each capped at `1,000,000` gas via `STATICCALL`).
2. **Disjoint index zones (`totalEntities <= 256`, `claims <= 64`, `membersPerClaim <= 256`, `totalMembers <= 1,024`) and `uint16` weights:** Every member weight and `threshold` lies in `1 .. 65535`; `entityIndexes[0]` must reference Zone `0` or Zone `1` with a non-zero address-shaped ID, never a nested claim; Zone `2` references strictly prior claims (`refClaim < claimIndex`), enforcing an acyclic DAG.
3. **Full reachability and no unused witness data:** Every placeholder, packed EOA signature, and intermediate `HankoClaim` must be reachable from the root claim (`HankoVerifier.verify`). Duplicate members or duplicate claim `entityId`s revert.
4. **Board hash check and `ERC-1271` state boundary:** Each claim reconstructs `boardHash = keccak256(abi.encode(Board))`. Lazy Entities (`currentBoardHash == 0`) require `claim.entityId == boardHash`. Registered Entities require `boardHash == currentBoardHash` when `currentOnly == true`, and also accept the single unexpired `7`-day grace slot (`previousBoardHash`) when `currentOnly == false` ([contracts.md §3](contracts.md#single-slot-historical-board-grace-window-and-rate-limit-tradeoff)). Because `ERC-1271` contract-member verification queries live contract state (`HankoVerifier.sol:68-70`) without triggering an `EntityRegistry` board rotation or `7`-day grace slot, boards using `ERC-1271` members must refresh bilateral `Account` proofs before revoking old contract keys.

```xln-sim
kind: hanko-dag
```

---

## 3. Off-chain certification and packed byte size

| Module | Responsibility |
|---|---|
| [`core/hanko/codec.ts`](../../core/hanko/codec.ts), [`claims.ts`](../../core/hanko/claims.ts) | `packHankoSignatures`, `unpackHankoSignatures`, `HankoBytes` assembly, ABI encoding (`abi.ts`), and DAG validation |
| [`core/hanko/signing.ts`](../../core/hanko/signing.ts) | Quorum collection, certified board lookup, and `verifyHankoForHash` |
| [`core/account/crypto.ts`](../../core/account/crypto.ts) | Deterministic key derivation from `runtimeSeed` (`BIP-39` / `HMAC-SHA256`) and raw digest signing (`signDigest`) |
| [`core/entity/consensus/`](../../core/entity/consensus) | Binary `EntityFrame` hashing (`stateRoot`, `authorityRoot`), leader rotation, and `hashesToSign` manifest |

For $N$ `secp256k1` signatures, `packedSignatures` concatenates $64N$ bytes of $(R, S)$ and $\lceil N / 8 \rceil$ bytes packing `yParity` (`v - 27` $\in \{0, 1\}$) with zeroed padding bits:

- `1` EOA lazy shortcut: `65` bytes (no ABI wrapper)
- `2` EOA packed array: `128 + 1 = 129` bytes
- `8` EOA packed array: `512 + 1 = 513` bytes
- `100` EOA packed array: `6400 + 13 = 6413` bytes
