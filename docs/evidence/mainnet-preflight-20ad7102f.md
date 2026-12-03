# XLN Mainnet Preflight Evidence (`20ad7102f`)

- **Date:** 2026-12-03
- **Verified Commit:** `20ad7102f` on `main` (pushed to `origin/main`)
- **Launch Scope:** Pay, same-J Swap, Cross-swap, Lending on EVM and native TRON (`java-tron 4.8.2.1`) via React `/ui/` and Svelte `/app` on canonical TypeScript engine.

## Executed & Passed Gates on `20ad7102f`

| Gate | Command | Result |
|------|---------|--------|
| Source & Static Policy | `bun run check` | **PASS (45/45)** (`svelte-check` 0 errors/0 warnings, `soundcheck:fast` 10/10, `frozen-core:check` OK) |
| 8-Pillar Mainnet Audit | `bun run audit:mainnet --live` | **PASS (8/8)** (EIP-170 margins, Foundry 22 suites / 176 tests, Hardhat Gov 81 tests, `eth_getProof` 15 assertions, SDK 12 tests, `check` 45/45, `security:audit-pack` 8/8, `qa:prod-smoke` 8/8) |
| Money Invariants | `bun test derive-delta-property fx-admission env-events-audit-commit capped-testnet-gate prod-health-smoke` | **PASS (62/62, 20,787 assertions)** |
| Security Audit Pack | `bun run security:audit-pack` | **PASS (8/8 scans)** (AST Hanko inventory updated for `DepositoryBounds`) |
| Release Integrity | `bun run test:release-integrity` | **PASS (67/67, 626 assertions)** |
| Foundation Release Hanko | `bun run foundation-release:verify` | **PASS (`0.1.31`)** |
| Full Solidity Suite | `bun run test:contracts:full` | **PASS (277/277 mocha, 0 fail)** |
| Signed Exit Gas Budget | `forge test Dispute(GasAdmission|IngressGas|CounterGas)Test|FundingExitTest` + `check-exit-gas-bytecode.ts` | **PASS (`EXIT_GAS_PRODUCTION_BYTECODE_OK contracts=8`)** |
| RPC Settlement Parity | `bun run test:rpc-settlement` | **PASS** |
| Real WS P2P Relay | `bun run test:p2p:relay` | **PASS** |
| Consensus Collision & Coverage | `bun run test:consensus:collision` + `bun run test:e2e:coverage` | **PASS** |
| WAL Persistence CLI | `bun run test:persistence:cli` | **PASS (`verifyFromGenesis ok: true`)** |
| Watchtower Smoke | `bun run test:watchtower:smoke` | **PASS** |
| Immutable WAL Determinism Oracle | `bun run check:determinism` | **PASS (20/20 scenarios, `workers=1,4` exact root parity)** |
| All Deterministic Scenarios | `bun core/scenarios/run.ts --set=all` + `cross-j --mode=rpc` + `mm-mesh --mode=rpc` | **PASS (25/25 in 50.1s)** |
| Core / Lending / Cross-J / TRON / Watchtower / Native Unit Suite | `gate:release` step 4 (76 files) | **PASS (710/710, 4,555 assertions in 101.1s)** |
| Native TRON 4-Flow + Restore | `compile-tron.cjs` + 7-phase `scripts/tron/native-stand.ts` on local `java-tron 4.8.2.1` | **PASS (7/7 phases: `deploy-graph`, `economic`, `runtime-import`, `cross-network`, `cross-swap`, `same-j`, `same-j-restore` `NATIVE_SAME_J_VERIFIED`)** |
| React Browser E2E (All 4 Flows) | `prod:smoke:local` with `e2e-payment`, `e2e-lending-availability`, `e2e-swap` + `e2e-lending`, `e2e-cross-swap` | **PASS (`6/6` + `3/3`, `0 skipped`, `local-prod-smoke green`)** |
| Svelte `/app` Browser E2E | `prod:smoke:local` with `e2e-production-wallet.spec.ts` | **PASS (`6/6`, `0 skipped`, `local-prod-smoke green`)** |
| System Parallel Scenarios | `bun run test:system:parallel` (`processbatch`, `rebalance`, `settle-rebalance`, `lock-ahb`) | **PASS (4/4 in 5.5s)** |
| `TS == Solidity` Differential Harness | `hardhat test test/dispute/DeltaTransformer.test.ts` (HTLC + Swap + Cross-J Pull + TermLoan fractional remainder + FIFO debt) | **PASS (13/13 in 57ms)** |
| Live Production Health | `prod:health:capped-testnet` on `https://xln.finance` | **PASS (`3/3 hubs`, `1/1 watchtower`, `0 open incidents`, `0 degraded`, `offers-ready`)** |

## Fixes Landed During This Mainnet Pass

- `4a1bc86f3`: Synced `check-contract-governance-scan.ts`, `check-onchain-hanko-ast.ts`, and `check-consensus-hanko-scan.ts` with `depositoryControlBalanceAt` and `DepositoryBounds.computeBatchHankoHash`; wired `security:audit-pack` into `bun run audit:mainnet` (8/8 pillars).
- `20ad7102f`: Updated `Depository-part-1.ts` for CRIT-3 unsolicited ERC-1155 rejection (`E11`) and slimmed settlement custom error (`E4`); advanced `company-ipo/takeover.ts` by `+2s` past the T-1 anti-flash-loan checkpoint boundary so `check:determinism` passes 20/20.

## Remaining Hard Blockers Before Mainnet Activation

1. **Uninterrupted 1-hour soak + single-SHA full `gate:release` (all 43 steps) + `test:e2e:full` + `radapter` 100k scale** on dedicated machine (Mac Studio).
2. **Public Sepolia testnet deploy on current bytecode + 3 real-clock disputes** (`todo.md` #3; requires funded Sepolia test ETH signer).
3. **Production upgrade & final SHA deploy** (`xln.finance` currently 4 vCPU / 7.7 GiB RAM / 106 GiB free on `06b72c4fc`; `todo.md` #4 targets 8 vCPU / 32 GB NVMe + final green SHA) + Foundation Hanko 2-of-3 signed `v0.1.33`.
4. **Runtime exception taxonomy closure (`todo.md` #6), 10 consecutive green GitHub CI runs (`todo.md` #7), and `audits/registry.json` evidence refresh.**
