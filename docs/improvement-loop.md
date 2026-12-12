# Release verification and evidence loop

Release authority is governed exclusively by the binary evidence-coverage gate in [mainnet-acceptance-gate.md](mainnet-acceptance-gate.md) and the mainnet readiness bar in [mainnet.md](mainnet.md).

---

## 1. Canonical launch scope

- **Execution engine:** TypeScript (`core/`) is canonical and the sole launch engine. Rust (`rscore/`) is a secondary post-launch throughput accelerator and never a launch blocker for TypeScript.
- **Wallet shells:** A shared canonical Runtime, Jurisdiction watcher, and storage engine power two competing web wallet shells—flagship React (`ui/` at `/ui/`) and Classic Svelte (`frontend/` at `/app`).
- **Required financial journeys:** Pay, same-Jurisdiction Swap, Cross-Jurisdiction Swap (`HashLadder`), and Lending (`Lendbook`) across EVM (Ethereum) and native TRON. Every journey requires both fast browserless financial scenarios and full owning browser E2E verification. Two EVM simulators never establish native TVM support, and testnet evidence never authorizes real-funds activation.

Governing rule: **a financial capability is considered implemented only when both its cooperative execution path and its unilateral failure/recovery path pass verification.**

---

## 2. Verification sequence

1. **Immutable candidate binding:** Every verification receipt binds to an exact clean-tree Git SHA, deployed contract bytecode digest, command invocation, and durable output artifact. Pre-update receipts never certify a modified candidate.
2. **Smallest failing boundary first:** Isolate regressions at the narrowest deterministic vector or first divergent WAL replay frame (`L1`), verify the production-equivalent scenario (`L2`), then run the full repository static and unit/integration gate (`L3: bun run check`).
3. **Exclusive benchmark lock:** Throughput (`H1`), recorder, replay, and heavy live-economic measurements execute sequentially under a single host stand lock so resource contention never distorts latency or drop counts.
4. **Release package completeness:** A mainnet release candidate requires synchronized Solidity artifacts, deterministic WAL crash-recovery verification, Watchtower backup-restore and stale-dispute counter drills, an uninterrupted 1-hour preflight soak, and independent external security audit sign-off prior to real-funds deployment.
