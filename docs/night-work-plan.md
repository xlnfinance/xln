# Release handoff

## XLNC · isolated candidate outside v1

- Contract revision `c4ff92f7b916d121c1220bb95876c7e5af297ffb` passed eight governance cases. Keep the three-day minimum lifetime and the operator's explicit consent to a changed server key. Both have regression tests.
- The contract-profile QBFT build passed header checks and the first solo run reached height 5 at 30 seconds. The [runbook](xlnc.md#reproduce-on-a-dedicated-test-host) includes reproduction commands. Use `xln-macs check --rev "$(git rev-parse HEAD)"` for the integrated candidate on Studio.
- Studio exposed the baseline issuer collateral admission failure. The current trade fixture exercises a separate genesis allocation and secondary seller. Keep primary issuance and the three-review gate open. GLM preflight returned provider code 1113.
- Keep the [acceptance work](xlnc.md#acceptance-before-public-operation) open. No shared launch, executable updater, wallet migration, publication or real-funds authority.

## Hosted release

- **Revision** — 2026-12-19 14:12 UTC. GitHub main and the clean testnet backend matched `6cc2125e53bf3cd74f11e13d3a3354d49f8f4359`. The local deployment guard was not live.
- **Last green** — The unchanged `3b2ec13d3` fix passed 21 local core scenarios and 323 React tests. On main, both [Core](https://github.com/xlnfinance/xln/actions/runs/50496950027/job/155811634712) and [React](https://github.com/xlnfinance/xln/actions/runs/50496950027/job/155811634925) passed. Local harness checks passed `bun run check` and 157 focused tests.
- **First unresolved check** — [Push CI #2145](https://github.com/xlnfinance/xln/actions/runs/50496950027) was still running after rollout. Earlier [#2144](https://github.com/xlnfinance/xln/actions/runs/50492746184) failed `ahb` settlement and React discovery. Neither server health nor individual jobs certify the release.
- **Evidence** — GitHub jobs above and local `.logs/scenarios-parallel/20261219-210614-387/`. No complete mainnet receipt.
- **Next command** — `bun scripts/verification/require-green-ci.ts 6cc2125e53bf3cd74f11e13d3a3354d49f8f4359`. If main advanced, refresh the candidate, CI and served identities.
- **Remaining** — [Queue](../todo.md), integrate guard, gate core, verify exact push CI, predeploy, authorized testnet rollout, served assets and live health, full mainnet gate including recovery and endurance. No mainnet authorization.
