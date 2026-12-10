# Release handoff

The live release queue is [todo.md](../todo.md). Observations below are dated 2026-12-10 UTC.

- **Source** — GitHub ran [build-and-test on `894926213`](https://github.com/xlnfinance/xln/actions/runs/48510158528). The public XLN test service reported `d6ff94cb1`. Its EVM chains 31337 and 31338 are simulators. Mainnet activation is pending.
- **Last passing checks** — A clean pre-push verification on `894926213` passed at 09:00 UTC. The integrated native watchtower and direct deployment checks on `35942384f` subsequently passed the same `bun run verify`, including 293 Hardhat tests. The full mainnet gate and one-hour soak remain outstanding.
- **First CI failure** — The [wallet job](https://github.com/xlnfinance/xln/actions/runs/48510158528/job/149026059847) lacked the Chromium headless shell needed by the discovery test. With the pinned shell installed into an empty local browser cache, all 239 wallet tests passed. The [prior E2E run](https://github.com/xlnfinance/xln/actions/runs/48504791341/job/149011369764) separately timed out after 20 s in direct credit. The same scenario passed locally in 10.6 s. Its assertions now identify the wallet, stage and source line.
- **Evidence** — The [operator runbook](deployment/ops-runbook.md) describes the read-only EVM and TVM preflight. The signed deployment records and live private TVM receipts still need to be collected for the launch candidate.
- **Next command** — Run `bun run gate:mainnet --include-soak --include-scale` on the release SHA on Mac Studio after verifying its GitHub CI. The Studio SSH host key is pinned. User authentication from the current laptop was rejected, so an authorized SSH profile is still required.
- **Remaining gates**
  - #1 Off-laptop certification of `gate:mainnet` stages 5-10, including seven financial and two watchtower native TRON phases, with durable evidence under `docs/evidence/`.
  - #2 Controlled EVM and native TRON testnets on the production server: three real-clock disputes and secured/unsecured exits on current bytecode.
  - #4 `xln.finance` upgrade to 8 vCPU / 32 GB NVMe, deploy of the final green SHA, post-deploy `bun run prod:health:capped-testnet`.
  - #5 Mainnet operations runbook drilled (open items listed in the runbook).
  - #6, #7, #8 Runtime exception taxonomy closure, 10 consecutive green `main` CI runs, wider `TS = Solidity` differential harness plus Hanko/governance packets.
