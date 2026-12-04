# Night Work Plan (Single Handoff)

- **Current SHA:** `0e20b6cf7` (`main`, pushed to `origin/main`; docs/evidence commit pending on top)
- **Last Green Command:** `bun run gate:release` (**43/43 PASS**, incl. `check` 45/45, deterministic money 62/62, `security:audit-pack`, Foundry/Hardhat suites, replay oracle, RPC/cross-J/MM-mesh scenarios, all owning React `/ui/` + Svelte `/app` E2E) & `DisputeGasAdmissionTest` (**43/43 PASS**, max phase `4,631,781 < 5,000,000` gas)
- **First Red Command / Blocker:** None on `0e20b6cf7`. Heavy stages 5–10 of `gate:mainnet` (`test:e2e:full` 160/160, native TRON 7-phase, 100k radapter bench, 1h soak) must run ONLY on `xln.finance` prod or Mac Studio (owner 2026-12-05: laptop runs only `check`, unit/smoke tests and basic E2E).
- **Artifact Path:** `docs/evidence/xlnc-20261010/dispute-budget-contracts.json`, `docs/evidence/release-v0.1.33-rc.2.md`
- **Next Single Command (on Mac Studio / prod ONLY):** `bun core/scripts/release/run-mainnet-preflight-gate.ts --include-soak --include-scale --out .logs/mainnet-preflight-$(git rev-parse --short HEAD).json`
- **Remaining Final Gates:**
  1. Heavy stages 5–10 of `gate:mainnet` (`test:e2e:full` 160/160, 7-phase native TRON, watchtower smoke, `prod:health:capped-testnet`, `bench:radapter:hub100k:hot10k`, 1h uninterrupted soak) on Mac Studio / prod
  2. Self-hosted controlled EVM (up to 3 EVM chains) + native TRON deploy on `xln.finance` with 3 live real-clock dispute drills
  3. Foundation Hanko 2-of-3 signed `release:snapshot` + live unaffiliated MML edges (`M > 0`)
