# XLN Release Evidence — `v0.1.33-rc.2` (Pre-Mainnet / Testnet RC)

- **Date:** 2026-12-04
- **Release Class:** Verified Pre-Mainnet / Testnet Release Candidate (`v0.1.33-rc.2`)
- **Note on `v0.1.33`:** Final non-RC tag `v0.1.33` remains reserved for the Foundation Hanko 2-of-3 signed `release:snapshot` cut on Mac Studio after Sepolia 3-dispute drill + 1h soak.

## Included Upgrades Since `v0.1.33-rc.1` (`6de7f11af`)

1. **Mainnet Security Hardening (13 confirmed fixes from defensive Codex `gpt-6.2-astra` audit + regressions):**
   - **Lending:** `handleLendingOfferEntityTx` returns typed `rejectFailure` instead of throwing raw `Error` (`halt_runtime`) on unenabled token, bad intent ID, or non-positive amount.
   - **P2P / Relay:** Rejects pre-auth frames before `helloAcknowledged`, ignores duplicate `hello_ack` before mutating session keys/replay timestamp, binds direct peer from configured `helloAudience`, and isolates relayed `P2P_INBOUND_ENTITY_INPUT_REJECTED:` faults so one bad sender never tears down a shared relay socket.
   - **Watchtower:** `{ sync: true }` fsync before issuing signed receipts; slot-0 monotonic `proofNonce`/`appointmentSequence` rejection (`TOWER_APPOINTMENT_PROOF_STALE`); `getLatest` never returns action-only records as `blind_backup`; independent backup TTL pruner; `counterSubmissionIsMoot` safe when `selectedNonce === 0n`; `35s` TRON tx-send timeout; per-chain Depository allowlist enforcement (`assertWatchtowerDepositoryAllowed`).
   - **Watchtower Post-Revocation Re-Appointment (`v0.1.33-rc.2`):** `LastResortEntityContext.watchtowerMinSequence` ensures `appointmentSequence = Math.max(claim.proofNonce, watchtowerMinSequence)` so revoking a tower never blocks appointing a replacement tower for an active proof, and `buildWatchtowerReceiptMessage` cryptographically binds `appointmentSequence` into `towerSignature`.
   - **Orchestrator & Launcher:** Keep `AbortController` active through `response.text()`, pick online managed hub for `verifyProfile`, and raise `pairPackedRuntime` smoke deadline to 25s for WAN testnet RPC boot.
2. **Commercial MML SDK Surface (`@xln/sdk`, `packages/sdk/otc.ts`):**
   - Zero-dependency, exact-BigInt institutional OTC desk workflow: `createOtcQuoteRequest`, `createOtcFirmQuote` (SHA-256 digest + `impliedRateTicks`), `signOtcAccept`, `verifyOtcAccept` (expiry/tamper/minReceive fail-closed), `buildOtcReconciliationReceipt` (settled only when both legs settle; strictly enforces unaffiliated-Entity MML attribution `mmlEligibleObligationUsdCents = 0n` for affiliated/unsettled fills), and formula-safe `formatOtcReconciliationCsv`.
3. **Contracts & Verification Gates:**
   - Wired `security:audit-pack` (8/8 AST/Hanko/Governance scans) as Pillar 7 of `bun run audit:mainnet`.
   - Expanded `TS == Solidity` differential harness (`DeltaTransformer.test.ts`, 13/13 PASS: TermLoan fractional remainder, late cap, both sides, mixed 3-token HTLC+Swap+Pull+TermLoan+FIFO batch).
   - Verified native `java-tron 4.8.2.1` TVM 7/7 phases, React `/ui/` + Svelte `/app` Playwright E2E, and `check:determinism` 20/20 scenarios (`workers=1,4`).

## Verified Gate Receipts

| Gate | Result | Details |
|---|---|---|
| `bun run audit:mainnet --live` | **PASS (8/8)** | Bytecode margins >=500B, Foundry 176/176, Hardhat 81/81, Storage Proofs 15/15, `@xln/sdk` + UI Parity 13/13, `bun run check` 45/45, Security Audit Pack 8/8, Live Prod SLA 8/8 |
| Targeted SDK + Watchtower + Epoch-4 Regressions | **PASS (41/41)** | 216 assertions across `sdk.test.ts`, `audit-epoch4-regressions.test.ts`, `watchtower-last-resort.test.ts`, `watchtower-standalone.test.ts` |
| `xlnfinance` Launcher Offline Pack & Smoke | **PASS** | `xlnfinance-0.1.31.tgz` (`18.10 MB`, 238 files): offline install, daemon boot, BrainVault `0x085509050d1A7c061eeDD0dF1084A9766E153b0c` (`103ms`), owner-lane denial, admin write `1->2`, restart restore `3`, dev isolated |

## Packed Release Artifacts (SHA-256)

| Artifact | Size | SHA-256 |
|---|---|---|
| `packages/npm/xlnfinance/xlnfinance-0.1.31.tgz` | `18.10 MB` | `3bda24f6f7ac2b617a76bbcf39d8ba901b903045c63507219cc4a534fd459450` |
| `@xln/sdk` (`xln-sdk-0.1.0.tgz`) | `11.61 KB` | `3cb1537d71173925b7062531bfa6617e063072789ba4379e534066daea3444b3` |

## Remaining Owner-Gated Items Before Final `v0.1.33` / Mainnet

1. **Sepolia 3-Dispute Drill:** Dedicated deployer `~/.xln-sepolia-deployer.json` (`0x3626d65B9418EA7f36F4403Cd489Cfc2AAe31Df2`) requires ~`0.3` Sepolia ETH (faucets are CAPTCHA-gated).
2. **Mac Studio Single-SHA 1h Soak & 43-Step Acceptance + Foundation Hanko 2-of-3 Sign:** `bun run release:snapshot` + `v0.1.33` non-RC tag.
3. **Commercial MML Pipeline:** 10 OTC desk / MM conversations -> >=2 signed bilateral credit intents on `@xln/sdk` OTC flow.
