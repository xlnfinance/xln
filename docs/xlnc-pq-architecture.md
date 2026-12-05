# XLNC & Hybrid Post-Quantum Architecture

XLN scales across multiple sovereign jurisdictions without forcing a premature custom L1 before launch liquidity, while preparing both protocol transport and smart-contract governance for post-quantum (PQ) threats.

## 1. Multi-Jurisdiction Rollout

- **Launch v1 (`ETH` + `TRON` + `Tempo`):** Deploy identical canonical contracts ([Depository.sol](file:///Users/ra/xln/jurisdictions/solidity/Depository.sol), [EntityRegistry.sol](file:///Users/ra/xln/jurisdictions/solidity/EntityRegistry.sol), [Court.sol](file:///Users/ra/xln/jurisdictions/solidity/Court.sol), [ClauseEvaluator.sol](file:///Users/ra/xln/jurisdictions/solidity/ClauseEvaluator.sol), [HankoVerifier.sol](file:///Users/ra/xln/jurisdictions/solidity/HankoVerifier.sol)) across Ethereum, native TRON, and Tempo (`chainId: 42431` Moderato demo). Hubs bridge capital via bilateral credit lines and hash-ladder swaps across jurisdictions without trusted cross-chain bridges.
- **v2 Sovereign Jurisdiction (`XLNC`):** Fork **Paradigm Reth 2.0 + `evm2`** (Rust high-throughput execution + JIT EVM) as an XLN-native high-frequency clearing jurisdiction (`J_xln`), rather than competing with general-purpose L1s on day one.

## 2. Hybrid Post-Quantum Security (No Precompile Wait)

Pure on-chain `ML-DSA-65` (`~3.3 KB` sigs) or `SLH-DSA` (`8–17 KB`) burns millions of gas on standard EVMs without precompiles and abandons classical hardness assumptions if lattice cryptanalysis advances. XLN deploys **hybrid classical + PQ agility** in two stages:

| Layer | Phase 1 (v1 ETH / TRON / Tempo) | Phase 2 (XLNC Reth 2.0 + `evm2`) |
|---|---|---|
| **P2P Transport** | Hybrid `X25519 + ML-KEM-768` (FIPS 203) key exchange against harvest-now-decrypt-later | Same hybrid KEM + PQ-authenticated relay handshakes |
| **Entity Governance** | Dormant `CREATE2` `ERC-1271` PQ Guardian slot inside `Entity` board via [HankoVerifier.sol](file:///Users/ra/xln/jurisdictions/solidity/HankoVerifier.sol) (`0` extra happy-path bytes/gas; opt-in activation if ECDSA breaks) | Native **EIP-7932** PQ signature precompiles (`ML-DSA-65` FIPS 204, `SLH-DSA` FIPS 205, **EIP-7885** NTT) |
| **Jurisdiction Dispute** | Standard `65`-byte ECDSA `Hanko`; PQ guardian `STATICCALL` (`<=1M` gas) only on emergency rotation | Native `HankoVerify` precompile + enshrined stablecoin dispute gas (`\$0.01` exits) |
| **Off-chain E/A Consensus** | Classical ECDSA + monotonic `height` ready for compact stateful hash signatures (`XMSS`/`WOTS+`) | Native hybrid + hash-based attestations inside `XLNC` validators |

## 3. XLNC Enshrined Extensions (Reth 2.0 + `evm2`)

1. **EIP-7932 PQ Precompile Suite:** Verification precompiles for `ML-DSA` and conservative hash-based `SLH-DSA`, bounding dispute signature verification inside a `5M` gas budget at ~`3k–15k` effective gas.
2. **Native `HankoVerify` Precompile:** Single-call threshold + weighted multisig verification matching `HankoVerifier.sol` parity, cutting multi-hop Entity governance and dispute calldata overhead.
3. **Stablecoin Dispute Fee Lane:** Reserved priority fee/gas payment in whitelisted stablecoins so solvent users can always reclaim collateral or settle hash-ladders during market spikes without holding volatile native gas.
