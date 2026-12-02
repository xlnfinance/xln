# XLN Testnet Release Candidate `v0.1.33-rc.1`

- **Date:** 2026-12-03
- **Production URL:** https://xln.finance (Flagship React `/ui/`, Svelte `/app`, Editorial Landing `/boring`, Telemetry `/status`)
- **Note:** `v0.1.33` (final non-RC tag) remains reserved for the Foundation Hanko 2-of-3 signed `release:snapshot` cut on Mac Studio.

## Highlights Since `v0.1.31` / `20143d867`

1. **Solidity & Protocol Security Hardening (`cc7317c12`, `a2a47a9a3`):**
   - Closed 16 confirmed findings across triple self-audit and Codex `gpt-6.2-astra` (`ultra`) review.
   - Dedicated `ControlSharesReleasedByControl` event fixing `entityActionNonces` watcher / `eth_getProof` slot 5 desync; CEI ordering before ERC-1155 `_safeTransferFrom`; ERC-721 `ownerOf == msg.sender` and `recipient != address(this)` custody guards.
   - O(1) `sstore(queue.slot, 0)` debt-queue length reset in `Account.sol` & `Depository.sol` eliminating O(N) Yul IR cleanup gas DoS (`Account.sol` `22,834 B`, `+1,742 B` EIP-170 margin).
   - `MAX_BOARD_MEMBERS = 255`, overflow-safe reserve control majority, `externalTokenId == 0` ERC-20 guard, `DeltaTransformer.applyPayment` `deltaIndex` check before early return.
2. **SDK, Core & Ownership Hardening (`cc7317c12`, `a2a47a9a3`):**
   - Rejected ambiguous dual-recipient `xln://pay/<A>?target=<B>`, duplicate query parameters, and `jId > 64` in `@xln/sdk` and `frontend/src/lib/utils/xlnInvoice.ts`.
   - ASCII-only `realm` sanitization in HTTP 402 challenges; canonical wallet origin in `createXlnClient`.
   - Verified `internalTokenId` metadata and receipt `tokenId` on external deposits.
3. **Permanent Continuous Audit & Production Gates (`cc7317c12`, `a2a47a9a3`):**
   - `bun run audit:mainnet --live`: 7-pillar automated gate (`docs/evidence/audit-receipt-latest.json`) covering EIP-170 margins, Foundry 22/22 suites (176/176 tests), Hardhat Governance 81/81, `eth_getProof` 15/15, SDK/Ownership 12/12, full `bun run check` 45/45, and live production SLA 8/8.
   - `bun run qa:prod-smoke`: live production HTTP/gzip/cache/Watchtower/relay-leak verifier.
4. **Parallel Editorial Landing Page at `/boring` (`ba944b169`, `06b72c4fc`):**
   - Full-bleed print-editorial landing page at https://xln.finance/boring with interactive bilateral collateral/credit & unilateral court-exit simulator, 3-layer isometric cutaway, live `/api/health` + `/api/tower/healthz` heartbeat, `0` console errors, `0` horizontal overflow on desktop & mobile.
5. **Portable `xlnfinance` Launcher & CLI Fixes:**
   - Lazy-loaded `solc` and `WideMath.sol` in `core/runtime/custom-contracts/compiler.ts` + `--external=solc` in `scripts/release/build-xlnfinance-package.ts`, removing the hardcoded build-path leak and cutting bundled `server.js` from `18.87 MB` to `9.54 MB`.
   - Fixed `packages/npm/xlnfinance/lib/state.js` to absolutize `tronFullHost`, `tronSolidityHost`, and `tronEventServer` alongside `rpc` when syncing live `/api/jurisdictions`.

## Verified Artifacts & Gates

- `bun run audit:mainnet --live`: **PASS (7/7)** (`docs/evidence/audit-receipt-latest.json`)
- `bun run check`: **PASS (45/45)**
- `bun run qa:prod-smoke`: **PASS (8/8)** on https://xln.finance
- `bun scripts/release/build-xlnfinance-package.ts --skip-build --pack --smoke`: **PASS** (offline install + daemon boot + BrainVault derivation + owner-lane recovery denial)
  - Artifact: `packages/npm/xlnfinance/xlnfinance-0.1.31.tgz` (`18.11 MB`, `238` files)
  - SHA-256: `d0366dafb9a80df306f0e2d6371b5f4d03f9aad7b704b5d42b369f095aab9bda`
