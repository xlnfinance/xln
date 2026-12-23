# xln test strategy

This directory contains the browser-facing tests and shared Playwright helpers. The current source of truth is the layered gate model below, not the removed proof-suite layout.

## Layers

| Layer | Purpose | Command |
| --- | --- | --- |
| L1 unit/component | Pure or near-pure core/frontend/native checks with no browser stack. Use for orderbook, serialization, storage projections, recovery builders, guards. | `bun run test:unit` |
| L2 runtime scenarios | Deterministic runtime behavior through scenario execution, including non-network and isolated RPC/relay paths. Use when behavior crosses entity/account/jurisdiction boundaries. | `bun run test:scenarios:parallel:isolated` |
| L3 browser e2e | Real user flows in Playwright against isolated local stacks. Use as a release gate after L1/L2 are green, not as the first debugger for a known narrow failure. | `bun run test:e2e:fast` |
| L4 contracts | Solidity jurisdiction contracts and core/contract proof compatibility. | `bun run test:contracts:full` |

## Payment changes

Run `bun run test:payments:fast` on the test host. It runs the balance, failure, refund,
replay and cross-jurisdiction suites, then eight isolated RPC scenarios without Playwright.
Use `bun run test:scenarios:payments` for just the RPC phase. Use the same Anvil build
as Studio (1.7.1). The debt-history check in `ahb` requires the chain history contract.

The cross-jurisdiction scenario first cancels an unmatched order and checks both holds.
It then matches two orders for 1,000 USDC and 0.4 WETH and checks both Runtime processes.
This covers an XLN swap. A withdrawal to an external chain needs its own receipt.

After a failure, rerun the exact failing case first. For a release run the full gates,
including the browser tests for actual wallet actions and recovery.

## Daily Commands

```bash
bun run gate
```

The gate starts with the three direct Entity timeout cases (offline recipient
on either side and direct refund), then runs the Runtime catalog. The CI unit
shards already own those three cases, so the CI scenarios job runs only the catalog.

For one browser flow during release diagnosis:

```bash
bun core/scripts/e2e/runners/run-e2e-parallel-isolated.ts \
  --pw-project=chromium \
  --pw-files='tests/e2e/swap/e2e-swap-isolated.spec.ts::two isolated users trade against each other through one hub orderbook without market maker liquidity' \
  --video=off --trace=off --screenshot=only-on-failure --max-failures=1
```

For one runtime scenario:

```bash
bun core/scenarios/run.ts dispute-lifecycle
bun core/scenarios/run.ts --set=smoke --workers=4
```

For one contract area:

```bash
cd jurisdictions && bunx hardhat test --grep ClauseEvaluator
```

## Test Placement

- Put user-click coverage in `tests/e2e-*.spec.ts`.
- Put shared Playwright operations in `tests/utils/`.
- Put runtime behavior without browser clicks in `core/scenarios/`.
- Put isolated runtime units in `core/__tests__/`.
- Put frontend pure utility tests in `tests/frontend/`.
- Put contract tests in `jurisdictions/test/`.

## Policy

- Start with the smallest executable probe that can fail: L1 for local logic, L2 scenario/soundcheck for bootstrap/runtime issues, then L3 browser e2e as the release gate.
- After a slow e2e exposes a bug, add the shortest deterministic regression below it: runtime scenario if the bug crosses machines, unit/component if the bug is local.
- For bootstrap bugs, use `bun run prod:bootstrap:fresh`, `bun run prod:bootstrap:clone`, or `bun run prod:bootstrap:hydrate` before any full e2e rerun. Inspect `bootstrap-events.jsonl` and `mm-bootstrap-events.jsonl` with `jq`.
- Keep Playwright assertions user-visible where possible. Use runtime debug reads only to prove consensus, persistence, or chain state that the UI cannot faithfully expose.
- Do not add silent skips. `core/__tests__/testing/infrastructure/test-skip-discipline.test.ts` enforces this.
- Always run `bun run check` before reporting completion.

## Current Fast Gates

- `bun run gate`, `bun run test`, `gate:quick` and `gate:ci` run the core Runtime catalog without browsers.
- The core set includes all new flows by default. The visual grid and load generators run at release.
- `bun run gate:ci:release` is the optional GitHub release matrix. Use `bun run gate:predeploy` on the final SHA for the release gate and full E2E.
- `bun run gate:release` adds deterministic replay, core E2E, RPC scenarios, and the storage benchmark.
- Production topology health is a post-deploy gate run by the mainnet/capped-testnet preflight.
