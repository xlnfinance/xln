# Night Work Plan (Single Handoff)

- **Current SHA:** `8e964b1ec` (`main`, pushed to `origin/main` with `docs/night-work-plan.md` follow-up)
- **Last Green Command:** `bun run contracts:sync && bun tools/soundcheck.ts && bun run build && bun run check:ui-types && bun run test:contracts:full && (cd jurisdictions && forge test) && bun run test:scenarios:core && bun run stand:run --reason phase2-release-gate -- bun core/scripts/release/run-release-gate.ts --profile=ci --from=3` (EIP-170 all <= 24,576 B: `EntityRegistry=24326`, `Depository=24112`, `Court=24087`, `ClauseEvaluator=8442`, `DepositoryBounds=7430`, `HankoVerifier=5251`, `HashLadderRegistry=1266`; Forge `22/22` suites `191/191`; core scenarios `21/21`; release-gate `3..34` ALL GREEN; `frozen-core:check` UNCHANGED)
- **First Red Command / Blocker:** `none` on Phase 2 mainnet contracts/runtime/watchtower deliverables; local `check:no-legacy` still skips/ignores only unrelated WIP in `frontend/src/lib/network3d/AccountBarRenderer.ts:53`
- **Artifact Path:** `docs/night-work-plan.md` (`docs/evidence/tempo-moderato-20261205/public-proof-smoke.json`, `docs/evidence/xlnc-20261010/dispute-budget-contracts.json`)
- **Next Single Command:** Run Final 3-AI Audit Quorum (`gpt-6.2-astra` + `grok-4.7` + Gemini Pro) on `origin/main` SHA, then implement & verify Phase 3 Download/Install Landing Revamp
- **Remaining Final Gates:**
  1. Final 3-AI Code Audit Quorum on immutable `main` SHA + GitHub Actions CI green on `main`
  2. Phase 3 Download/Install Landing Revamp (Web Wallet, Browser Extension, Desktop & Mobile Apps, CLI / Self-Hosted Server with visual security tradeoffs) + browser/F12 verification
  3. Off-laptop Mac Studio / prod: `run-mainnet-preflight-gate.ts --include-soak --include-scale`, native TRON 7-phase live flow, `xln.finance` VPS deploy & `/api/debug/incidents` `403` probe, 2-of-3 Foundation Hanko `release:snapshot`, live unaffiliated MML edges (`M > 0`)
