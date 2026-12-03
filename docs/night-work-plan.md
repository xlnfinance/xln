# Night Work Plan (Single Handoff)

- **Current SHA:** `v0.1.33-rc.2` (commit pending push on `main`; previous `c788debf0`)
- **Last Green Command:** `bun run audit:mainnet --live` (**8/8 PASS**, `45/45` `bun run check`) & `bun scripts/release/build-xlnfinance-package.ts --skip-build --pack --smoke` (**PASS**, SHA-256 `3bda24f6f7ac2b617a76bbcf39d8ba901b903045c63507219cc4a534fd459450`)
- **First Red Command / Blocker:** Sepolia public deployer `0x3626d65B9418EA7f36F4403Cd489Cfc2AAe31Df2` balance `0 ETH` (faucets CAPTCHA-gated; needs ~`0.3` Sepolia ETH from owner)
- **Artifact Path:** `docs/evidence/release-v0.1.33-rc.2.md`, `docs/evidence/mainnet-preflight-20ad7102f.md`, `docs/evidence/audit-receipt-latest.json`
- **Next Single Command:** After funding `0x3626d65B9418EA7f36F4403Cd489Cfc2AAe31Df2` with ~`0.3` Sepolia ETH, run Sepolia deploy + 3-dispute drill (`docs/mainnet-acceptance-gate.md`), then run single-SHA 1h soak + Foundation Hanko 2-of-3 `release:snapshot` on Mac Studio.
- **Remaining Final Gates:**
  1. Public Sepolia deploy + 3 live dispute scenarios (contested + uncontested + watchtower counter-dispute)
  2. Single-SHA 43-step release acceptance + uninterrupted 1h soak on Mac Studio
  3. Foundation Hanko 2-of-3 signed `release:snapshot` + final `v0.1.33` tag
  4. Commercial MML pipeline: >=2 unaffiliated OTC / MM written intents on `@xln/sdk` OTC flow
