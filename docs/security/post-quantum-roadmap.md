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

## Shipped Status (December 2026)

- **FIPS 204 `ML-DSA-65`** (`@noble/post-quantum/ml-dsa.js`): deterministic keygen from BrainVault `derivePqSeed(root, { suite: 'ml-dsa-65', account, epoch })`, sign, and verify shipped in `core/protocol/crypto/pq-crypto.ts`.
- **FIPS 203 `ML-KEM-768` hybrid** (`X25519 + ML-KEM-768` + `HKDF-SHA256`): deterministic keygen from BrainVault `derivePqSeed(root, { suite: 'ml-kem-768', account, epoch })`, encapsulation, and decapsulation shipped in `core/protocol/crypto/pq-crypto.ts`.
- **Pure-hash `XMSS-Keccak256` ERC-1271** (`w = 16`, 67 chains, height `4..8`, default `H = 6`): shipped in `core/protocol/crypto/pq-crypto.ts` and standalone `jurisdictions/solidity/PostQuantumGuardian1271.sol` (`< 3 KB`, zero bytes added to `Depository.sol`, `Court.sol`, or `EntityRegistry.sol`). Supports mode `0x01` pure-EVM XMSS, mode `0x02` EIP-8051 `ML-DSA-65` precompile (when configured, zero silent fallback), and strictly monotonic `rotateEpoch` (`newEpoch == epoch + 1`).
- **Wallet UX**: `ui/src/components/PostQuantumShield.tsx` mounted on `ui/src/screens/Sovereignty.tsx` shows public fingerprints, `Hybrid X25519 + ML-KEM-768` readiness, live in-browser `ML-DSA-65` + `XMSS-Keccak256` sign/verify latency checks, and copyable `PostQuantumGuardian1271` constructor args.

### 2026 Cryptanalysis Lessons

- The 2026 HAWK-256 withdrawal reinforces preferring NIST-standardized FIPS suites (`ML-DSA-65`, `ML-KEM-768`) paired with a conservative pure-hash backup (`XMSS-Keccak256`) rather than ad-hoc experimental lattices.
- Crypto-agility via `PostQuantumGuardian1271.rotateEpoch` (domain-separated by `chainid`, contract address, and strictly incrementing `epoch`) allows seamless rotation to future precompile-backed schemes (`EIP-8051` / `FN-DSA` once FIPS 206 finalizes) without altering core contracts.

## Non-Goals (Avoid Premature Bloat)

- Do not ship unverified pure-Solidity lattice verifiers inside `HankoVerifier.sol` (would blow
  EIP-170 and dispute gas budgets before L1 precompiles settle).
- Do not break BrainVault V1 24-word root derivation; all PQ seeds derive deterministically from `root` via BLAKE3 `derive_key` mode over closed parameter-set suites in `brainvault/src/core/primitives/spec.ts`.
