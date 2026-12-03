# XLN Full 43-Step `gate:release` Certification Receipt — `737f02dcb`

- **Date:** 2026-12-04
- **Certified SHA:** `737f02dcb06847f38f10a13c8f25f0344e5a3449`
- **Command:** `bun run gate:release` (all 43 steps from step 1, single continuous run under stand lock)
- **Result:** **PASS (43/43 steps, 0 failed, 0 skipped)**
- **Total Wall Time:** ~17m 40s

## Step Summary (43/43 PASS)

| # | Step | Result | Duration |
|---|---|---|---|
| 1 | frontend generated aliases | pass | 0.4s |
| 2 | source checks (`check:src`) | pass | 14.5s |
| 3 | release integrity tests | pass | 10.7s |
| 4 | runtime core unit tests | pass | 93.0s |
| 5 | bilateral same-height collision | pass | 1.6s |
| 6 | diff whitespace check | pass | 0.0s |
| 7 | flow E2E coverage contract | pass | 0.0s |
| 8 | frontend check (`svelte-check` + build) | pass | 12.3s |
| 9 | contract full suite (`test:contracts:full`) | pass | 45.4s |
| 10 | signed exit gas budget | pass | 0.5s |
| 11 | RPC settlement parity | pass | 4.3s |
| 12 | security audit pack | pass | 0.7s |
| 13 | storage WAL smoke | pass | 1.2s |
| 14 | watchtower smoke | pass | 0.9s |
| 15 | bootstrap soundcheck | pass | 30.1s |
| 16 | bootstrap epoch rotation | pass | 16.4s |
| 17 | deterministic replay oracle (`check:determinism`) | pass | 77.7s |
| 18 | real WebSocket P2P relay | pass | 2.8s |
| 19 | all deterministic scenarios | pass | 52.3s |
| 20 | RPC system scenarios | pass | 5.9s |
| 21 | cross-j system scenario | pass | 6.0s |
| 22 | MM mesh system scenario | pass | 15.2s |
| 23 | hub 10k storage benchmark | pass | 1.1s |
| 24 | frozen core final | pass | 0.1s |
| 25 | Foundation release Hanko | pass | 0.1s |
| 26 | React payment and admission E2E | pass | 69.4s |
| 27 | React direct credit E2E | pass | 23.7s |
| 28 | React collateral and signed credit request E2E | pass | 29.1s |
| 29 | React ordinary swap E2E | pass | 25.2s |
| 30 | React swap cancellation E2E | pass | 26.1s |
| 31 | React cross swap E2E | pass | 40.5s |
| 32 | React partial cross swap E2E | pass | 24.7s |
| 33 | React dispute E2E | pass | 47.1s |
| 34 | React offline protection E2E | pass | 30.5s |
| 35 | React file recovery E2E | pass | 42.6s |
| 36 | React tower recovery E2E | pass | 37.1s |
| 37 | React lending E2E | pass | 66.1s |
| 38 | React onboarding and ownership E2E | pass | 30.6s |
| 39 | React production build | pass | 0.7s |
| 40 | React production artifact E2E | pass | 26.6s |
| 41 | Svelte payment, swap notification and onboarding E2E | pass | 53.1s |
| 42 | Svelte cross-swap and lending E2E | pass | 36.0s |
| 43 | Svelte dispute and tower recovery E2E | pass | 49.3s |

## Post-Audit Security Note (Codex `gpt-6.2-astra ultra` on `737f02dcb`)

An independent read-only audit on `737f02dcb` identified 3 confirmed Solidity HIGH findings and 6 confirmed TS Core HIGH findings (documented in owner report). Final mainnet release requires closing those HIGH items and re-running `gate:release` + 1h uninterrupted soak + Sepolia 3-dispute drill + Foundation Hanko 2-of-3 signature on the post-fix SHA.
