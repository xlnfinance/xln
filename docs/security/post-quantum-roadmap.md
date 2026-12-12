# XLN Post-Quantum Cryptography Roadmap

Verified status as of December 2026:
- No practical quantum break of secp256k1 or AES-256 exists. Nov 30, 2026 Lean-4 lattice papers
  were independently confirmed galactic (`> 2^1000` ops), while NIST IR 8547 deprecates 112-bit
  ECC by 2030 and disallows classical ECC by 2035.
- Immediate threat today is **Harvest-Now, Decrypt-Later (HNDL)** against long-lived confidential
  traffic and backups; signature forgery requires a fault-tolerant CRQC.

## Cryptographic Inventory & Threat Priority

| Priority | Surface | Current Primitive | Quantum Exposure | Migration Path |
|---|---|---|---|---|
| **P0 (Done in V1)** | BrainVault seed & recovery (`brainvault/`) | 24-word (256-bit) BIP-39 + Argon2id + BLAKE3 `derive_key` + `derivePqSeed(root, { suite, account, epoch })` | 128-bit Grover margin; 12-word (64-bit Grover) retired | Already shipped; V1 `root` unchanged, frozen FIPS 203/204/205 PQ suites (`ml-kem-768/1024`, `ml-dsa-44/65/87`, `slh-dsa-*`) with account/epoch indices and golden vectors; `FN-DSA` deferred until FIPS 206 finalizes |
| **P0 (Next)** | P2P / Relay transport (`core/network/p2p/ws-protocol.ts`, `core/protocol/crypto/p2p-crypto.ts`) | X25519 + HKDF-SHA256 + AES-256-GCM | **HNDL vulnerable** (ephemeral X25519 recorded today can be decrypted once CRQC arrives) | Hybrid `X25519 + ML-KEM-768` (FIPS 203) in WS handshake `sessionKey = HKDF(X25519_ss \|\| MLKEM_ss)` |
| **P1 (Done / Safe)** | Symmetric AEAD, HTLC preimages, Hash-Ladders, Merkle roots | AES-256-GCM, Keccak-256, SHA-256 | Quantum-safe (`2^128` Grover security) | Keep 256-bit keys/preimages; never shrink below 256 bits |
| **P2 (L1-gated)** | Bilateral `Hanko` & on-chain `HankoVerifier.sol` | `secp256k1` ECDSA (`ecrecover`) + ERC-1271 contracts | Shor breaks secp256k1 once CRQC arrives | Zero core-contract redesign needed: `HankoVerifier.sol` already supports `ERC-1271` contract signers (`isValidSignature`), enabling drop-in PQ verifier contracts (`FN-DSA-512` / `ML-DSA-44` on TRON PQ precompiles and Ethereum EIP-7932/8051/8141) |

## Non-Goals (Avoid Premature Bloat)

- Do not ship unverified pure-Solidity lattice verifiers inside `HankoVerifier.sol` (would blow
  EIP-170 and dispute gas budgets before L1 precompiles settle).
- Do not break BrainVault V1 24-word root derivation; all PQ seeds derive deterministically from `root` via BLAKE3 `derive_key` mode over closed parameter-set suites in `brainvault/src/core/primitives/spec.ts`.
