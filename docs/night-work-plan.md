# Night Work Plan (Single Handoff)

- **Current SHA:** `pending Phase 2.5 push` (`main`)
- **Last Green Command:** `bun run frozen-core:check && bun run soundcheck:fast && bun run check:unused-surface && bun run check:j-event-catalog && bun run check:production-function-size && bun run check:state-machine-size && bun run check:runtime-types && bun run check:no-legacy && bun core/scripts/checks/contracts/check-onchain-hanko-ast.ts && bun core/scripts/checks/contracts/check-contract-governance-scan.ts && bun core/scripts/checks/contracts/check-contract-artifact-drift.ts && bun core/scripts/checks/contracts/check-contract-artifact-immutables.ts && bun run test:contracts:full && (cd jurisdictions && forge test) && bun run test:scenarios:core` (Final 3-AI Audit Quorum P1/P2 fixes + CI fixes verified: `frozen-core` UNCHANGED, `soundcheck` 10/10, `unused-surface` debt=0, `runtime-types` 0 errors, `no-legacy` 3897 files OK, Forge `22/22` suites `191/191`, core scenarios `21/21` in 28.5s)
- **First Red Command / Blocker:** `none` on Phase 2.5 fixes; moving to Phase 3 (`/install` Superlogical Rex bento revamp + visual verify)
- **Artifact Path:** `docs/night-work-plan.md`
- **Next Single Command:** Implement Phase 3 `/install` revamp, verify `(cd frontend && bun run check && bun run build:static) && (cd ui && bun run check)` + `tests/sites/install-site.spec.ts` + browser visual inspection
- **Remaining Final Gates:**
  1. GH Actions CI green on pushed Phase 2.5 SHA
  2. Phase 3 Download/Install Landing Revamp (`/install`) + browser/F12 verification + CI push
  3. Off-laptop Mac Studio / prod: `run-mainnet-preflight-gate.ts --include-soak --include-scale`, native TRON 7-phase live flow, `xln.finance` VPS deploy & `/api/debug/incidents` `403` probe, 2-of-3 Foundation Hanko `release:snapshot`, live unaffiliated MML edges (`M > 0`)
