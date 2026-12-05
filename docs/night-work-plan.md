# Night Work Plan (Single Handoff)

- **Current SHA:** `fb8b6099a` (`main`, pushed to `origin/main`; audit security-hardening + helper-dedup commit pending on top)
- **Last Green Command:** `bun run check` (**PASS**, 0 errors) & `bun test` (**86/86 PASS**, 41,376 expect() across 5 audit regression suites + `ts-worker`)
- **First Red Command / Blocker:** None on laptop scope. Heavy stages 5–10 of `gate:mainnet` (`test:e2e:full` 160/160, native TRON 7-phase, 100k radapter bench, 1h soak) and live deploy must run ONLY on `xln.finance` prod or Mac Studio (owner 2026-12-05).
- **Artifact Path:** `docs/evidence/tempo-moderato-20261205/public-proof-smoke.json`, `docs/evidence/xlnc-20261010/dispute-budget-contracts.json`
- **Next Single Command (on Mac Studio / prod ONLY):** `bun core/scripts/release/run-mainnet-preflight-gate.ts --include-soak --include-scale --out .logs/mainnet-preflight-$(git rev-parse --short HEAD).json`
- **Remaining Final Gates:**
  1. Heavy stages 5–10 of `gate:mainnet` (`test:e2e:full` 160/160, 7-phase native TRON, watchtower smoke, `prod:health:capped-testnet`, `bench:radapter:hub100k:hot10k`, 1h uninterrupted soak) on Mac Studio / prod
  2. Self-hosted controlled EVM (up to 3 EVM chains) + native TRON deploy on `xln.finance` with 3 live real-clock dispute drills
  3. Foundation Hanko 2-of-3 signed `release:snapshot` + live unaffiliated MML edges (`M > 0`)
