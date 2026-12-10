# Release handoff

The live release queue is [todo.md](../todo.md). Observations below are dated 2026-12-10 UTC.

- **Source** — The [GitHub run on `161a5b046`](https://github.com/xlnfinance/xln/actions/runs/48516822868) completed at 10:05 UTC. The public service reported `d6ff94cb1` on two simulated EVM chains (31337 and 31338). Mainnet activation is pending.
- **Last passing checks** — Six of seven public CI jobs passed on `161a5b046`, including both wallet build/type jobs, Unit Tests and Contracts. Clean local verification on `00d1ee24d` passed 300 Hardhat tests. The Mac Studio release gate and one-hour soak remain outstanding.
- **Wallet recovery** — [The Linux E2E on `161a5b046`](https://github.com/xlnfinance/xln/actions/runs/48516822868/job/149054830183) timed out after 20 seconds reading Alice’s settled 20 USDC balance after reopening. The earlier [Chromium and unit failures](https://github.com/xlnfinance/xln/actions/runs/48510158528) passed on this run. Subsequent local production builds moved route preparation outside the durable writer and retried retained outputs when peer profiles became available. The [measured browser runs](evidence/wallet-credit-recovery-20261210.json) cover four cold reopens, four reloads and a controlled relay interruption. The next Linux run must exercise this correction.
- **Evidence** — The [operator runbook](deployment/ops-runbook.md) describes the read-only EVM and TVM preflight. The signed deployment records and live private TVM receipts still need to be collected for the launch candidate.
- **Next command** — Run `bun run gate:mainnet --include-soak --include-scale` on the release SHA on Mac Studio after verifying its GitHub CI. The Studio SSH host key is pinned. User authentication from the current laptop was rejected, so an authorized SSH profile is still required.
- **Remaining gates**
  - #1 Off-laptop certification of `gate:mainnet` stages 5-10, including seven financial and two watchtower native TRON phases, with durable evidence under `docs/evidence/`.
  - #2 Controlled EVM and native TRON testnets on the production server: three real-clock disputes and secured/unsecured exits on current bytecode.
  - #4 `xln.finance` upgrade to 8 vCPU / 32 GB NVMe, deploy of the final green SHA, post-deploy `bun run prod:health:capped-testnet`.
  - #5 Mainnet operations runbook drilled (open items listed in the runbook).
  - #6, #7, #8 Runtime exception taxonomy closure, 10 consecutive green `main` CI runs, wider `TS = Solidity` differential harness plus Hanko/governance packets.
