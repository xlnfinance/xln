# Night Work Plan (Single Handoff)

- **Current SHA:** `9ed440121` (`main`, pushing to `origin/main` with `docs/night-work-plan.md` follow-up)
- **Last Green Command:** `bun test core/__tests__/entity/consensus/leadership/audit-leadership-regressions.test.ts core/__tests__/jurisdiction/rpc/dispute-recovery-controller.test.ts core/__tests__/entity/consensus/ core/__tests__/rscore/ts-worker/ts-worker-parity.test.ts core/__tests__/cross-j/swap/cross-jurisdiction-swap-part-1.test.ts && bun run build && bun run check && bun run test:contracts:full` (`280 passing, 0 failing`)
- **First Red Command / Blocker:** `none` on fast local laptop verification; full post-final-edit `test:scenarios:core` & `bun run gate:ci` skipped locally per owner laptop-close instruction (`S1-7` `Court.sol`, `S2-5` hop delta vs finality lag, `S2-7` `ClauseEvaluator.sol` remain owner/contract decisions)
- **Artifact Path:** `docs/night-work-plan.md` (`docs/evidence/tempo-moderato-20261205/public-proof-smoke.json`, `docs/evidence/xlnc-20261010/dispute-budget-contracts.json`)
- **Next Single Command:** `bun run test:scenarios:core && bun run gate:ci`
- **Remaining Final Gates:**
  1. Cloud CI run on `origin/main` + full post-edit `bun run test:scenarios:core`, `bun run gate:ci`, and 2-leg Confirmation Quorum (`codex gpt-6.2-astra` + `research pro`)
  2. Owner protocol/Solidity decisions for `S1-7` (`Court.sol`), `S2-5` (10s hop delta vs finality lag), `S2-7` (`ClauseEvaluator.sol`)
  3. Off-laptop Mac Studio / prod: `run-mainnet-preflight-gate.ts --include-soak --include-scale`, native TRON 7-phase live flow, `xln.finance` VPS deploy & `/api/debug/incidents` `403` probe, 2-of-3 Foundation Hanko `release:snapshot`, live unaffiliated MML edges (`M > 0`)
