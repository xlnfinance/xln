# Release handoff

## Verified on 20 December 2026 at 13:52 UTC

GitHub main was `035316084f002397bec0977b6969a8c374f51719`. [Push CI #2146](https://github.com/xlnfinance/xln/actions/runs/50515612476) succeeded for that revision. The [public testnet](https://xln.finance/api/health) reported backend `6cc2125e53bf3cd74f11e13d3a3354d49f8f4359`, three hubs online, healthy core, system, custody and market maker. Check again before promotion.

RC11 (`f2c1edeba`) failed the runtime clock and gas send-site checks. The [completed work log](completed-testnet-work.md) records the fixes and focused evidence. Studio exercised the three-hub journey at 1280 and 390 pixels and the two-device board invitation before integration. Earlier results cover only the code executed.

## Promotion sequence

Use the [release checklist](../todo.md) for outstanding work. Verify a clean candidate against current main. Collect the core gate, Rust checks, browser acceptance and six independent reviews on that commit. Push only when approved, verify the exact push CI, then run the [deployment checks](deployment/deployment.md) including `bun run gate:predeploy`.

For the public testnet use a fresh stand, retain the previous stand and verify its backup and rollback path. Keep keys and custody identity intact. Compare both served wallets, dashboard and backend with the candidate. Check deposits, transfers, both simulated jurisdictions and the separate XLNC devnet. Sepolia and mainnet are separate decisions.

## XLNC · isolated candidate outside v1

- Contract revision `c4ff92f7b916d121c1220bb95876c7e5af297ffb` passed eight governance cases. Keep the three-day minimum lifetime and the operator's explicit consent to a changed server key. Both have regression tests.
- The contract-profile QBFT build passed header checks and the first solo run reached height 5 at 30 seconds. The [runbook](xlnc.md#reproduce-on-a-dedicated-test-host) includes reproduction commands. Use `xln-macs check --rev "$(git rev-parse HEAD)"` for the integrated candidate on Studio.
- Studio exposed the baseline issuer collateral admission failure. The current trade fixture exercises a separate genesis allocation and secondary seller. Keep primary issuance and the three-review gate open. GLM preflight returned provider code 1113.
- Keep the [acceptance work](xlnc.md#acceptance-before-public-operation) open. No shared launch, executable updater, wallet migration, publication or real-funds authority.
