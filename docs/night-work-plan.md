# Night Work Plan (Single Handoff)

- **Current SHA:** `cf011215b` (`main`, pushed to `origin/main`; B2 + 3/3 quorum doc-purge + helper-dedup commit pending on top)
- **Last Green Command:** `bun run check` (**PASS**, 0 errors) & `bun test core/__tests__/entity/consensus/leadership/ core/__tests__/runtime/mempool/` (**51/51 PASS** incl. B2 double-failover) & `bunx playwright test tests/e2e-visual-pipeline.spec.ts` (**18/18 PASS**, Liquid Glass UI)
- **First Red Command / Blocker:** None on laptop scope. Heavy stages 5–10 of `gate:mainnet` (`test:e2e:full` 160/160, native TRON 7-phase, 100k radapter bench, 1h soak) and live deploy must run ONLY on `xln.finance` prod or Mac Studio (owner 2026-12-05).
- **Artifact Path:** `docs/evidence/tempo-moderato-20261205/public-proof-smoke.json`, `docs/evidence/xlnc-20261010/dispute-budget-contracts.json`
- **Next Single Command (on Mac Studio / prod ONLY):** `bun core/scripts/release/run-mainnet-preflight-gate.ts --include-soak --include-scale --out .logs/mainnet-preflight-$(git rev-parse --short HEAD).json`
- **Remaining Final Gates:**
  1. Heavy stages 5–10 of `gate:mainnet` (`test:e2e:full` 160/160, 7-phase native TRON, watchtower smoke, `prod:health:capped-testnet`, `bench:radapter:hub100k:hot10k`, 1h uninterrupted soak) on Mac Studio / prod
  2. Self-hosted controlled EVM (up to 3 EVM chains) + native TRON deploy on `xln.finance` with 3 live real-clock dispute drills
  3. Foundation Hanko 2-of-3 signed `release:snapshot` + live unaffiliated MML edges (`M > 0`)
