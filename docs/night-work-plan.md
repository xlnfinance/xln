# Night Work Plan (Single Handoff)

- **Current SHA:** `7e2bc5e2b` (`main`, pushed to `origin/main`; 2-leg Confirmation Quorum PASS: Codex `gpt-6.2-astra` `P0=0 P1=0 P2=1` + Research `pro` `P0=0 P1=0 P2=0`)
- **Last Green Command:** `bun run build && bun run check` (`SOUNDCHECK_OK gates=10`, `PARALLEL_CHECKS_OK gates=39`, `check:svelte` 0/0, `check:ui-types` PASS) + L1 targeted (`92/92 PASS`) + 6 fast CLI gates under `stand:run` (`test:persistence:cli`, `test:dispute:fast` 29/29, `test:lending:fast` 79/79, `test:recovery:fast` 59/59, `test:notifications:fast` 16/16, `test:rpc-settlement`) + all 5 Playwright Browser E2E suites (`react-core-e2e-1` 10/10, `react-core-e2e-2` 7/7 incl. `e2e-local-password.spec.ts`, `test:dispute:e2e` 2+1, `test:recovery:e2e` 1+1, `test:notifications:e2e` 2+4 — total `28/28 passed, 0 failed, 0 skipped`)
- **First Red Command / Blocker:** `none` on laptop scope (`0 failures` across all targeted L1, `build`, `check`, 6 fast CLI, and 5 Browser E2E gates). Heavy stages 5–10 of `gate:mainnet`, 10x CI, live prod deploy, and `/api/debug/incidents` 403 must run off-laptop on Mac Studio / prod.
- **Artifact Path:** `docs/night-work-plan.md` (`docs/evidence/tempo-moderato-20261205/public-proof-smoke.json`, `docs/evidence/xlnc-20261010/dispute-budget-contracts.json`)
- **Next Single Command (on Mac Studio / prod ONLY):** `bun core/scripts/release/run-mainnet-preflight-gate.ts --include-soak --include-scale --out .logs/mainnet-preflight-$(git rev-parse --short HEAD).json`
- **Remaining Final Gates (off-laptop Mac Studio / prod):**
  1. Stages 5–10 on Mac Studio / staging: `test:e2e:full` (16-shard), native TRON 7-phase live flow, `bench:radapter:hub100k:hot10k`, 1h uninterrupted soak, and H1 >=1,000 TPS under `stand:run` lock
  2. Live real-clock dispute drills, self-hosted controlled EVM + native TRON production deploy, `/api/debug/incidents` `403` production probe, and 10x CI soak
  3. Foundation Hanko 2-of-3 signed `release:snapshot` + live unaffiliated MML edges (`M > 0`)
