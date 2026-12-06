# Night Work Plan (Single Handoff)

- **Current SHA:** `pending core sprint push` (`main`, base `9380c9afe`)
- **Last Green Command:** `bun run frozen-core:check && bun run soundcheck:fast && bun run check:unused-surface && bun run check:production-function-size && bun run check:state-machine-size && bun run check:runtime-types && bun run test:contracts:full && (cd jurisdictions && forge test) && bun run test:scenarios:core && bun run test:rpc-settlement && bun run test:persistence:cli && bun run test:watchtower:smoke && bun run prod:bootstrap:soundcheck` (`frozen-core` UNCHANGED `0x4eccf449...`, `soundcheck` 10/10, `unused-surface` debt=0, `runtime-types` 0 errors, Hardhat `286/286`, Forge `191/191`, core scenarios `21/21`, `RUNTIME_CORE_TESTS` `792/792`, `prod:bootstrap:soundcheck` green)
- **First Red Command / Blocker:** `none` in core sprint (`check:no-legacy`, `check:folder-width tools/advisor`, `check:svelte`, and `dev-anvil-shutdown` fail locally only on unrelated uncommitted frontend/advisor WIP and port `8080` Vite process `44930`, not committed)
- **Artifact Path:** [docs/night-work-plan.md](file:///Users/ra/xln/docs/night-work-plan.md)
- **Next Single Command:** Monitor GH Actions CI (`build-and-test.yml`) to 100% green and complete Final 3-AI Core Audit Quorum on the pushed core SHA
- **Remaining Final Gates:**
  1. GH Actions CI green on pushed core sprint SHA (`Contracts`, `Runtime Checks`, `Frontend Build`, `React Wallet Types`, `Unit Tests`, `Core scenarios`, `E2E Tests`)
  2. Final 3-AI Core Audit Quorum (`codex` + `claude` + Gemini Pro `research`) on pushed core SHA
  3. Owner decisions Q1–Q4 + off-laptop Studio deploy: `run-mainnet-preflight-gate.ts --include-soak --include-scale`, native TRON 7-phase live flow, `xln.finance` VPS deploy & `release:snapshot`
