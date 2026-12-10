# Night Work Plan (Single Handoff)

The release queue is [todo.md](../todo.md); this file carries only the six fields below.

- **Current SHA:** `ba8c7614d` (`main`, 2026-12-10). The working tree is shared and dirty, so no clean-tree or release-candidate claim exists for this SHA. The previous handoff SHA `359d59ba0` is 16 commits behind.
- **Last Green Command:** none on `ba8c7614d`. Last recorded results: `bun run check` 45/45, `frozen-core:check` unchanged (`0x4eccf449...`), fast lending/dispute/recovery/notification/CLI suites, `security:audit-pack`, `test:watchtower:smoke`, `test:rpc-settlement` at `359d59ba0`; `gate:release` 43/43, `check` 45/45, `security:audit-pack` and `DisputeGasAdmissionTest` 43/43 at `0e20b6cf7` (92 commits earlier, per todo.md). Neither set was re-run on this SHA.
- **First Red Command / Blocker:** not measured on `ba8c7614d`. Last recorded: `bun run check:brainvault` 78/81 on the 18-core laptop (three failures only in standalone `brainvault/tests/core.test.ts`, which assumes 32 cores).
- **Artifact Path:** [docs/deployment/ops-runbook.md](deployment/ops-runbook.md#mainnet-operations-real-funds) (network classes, signing authority, SHA/bytecode proof, recovery drill, open items).
- **Next Single Command:** on the Mac Studio, from a clean checkout of the final pushed SHA: `bun run stand:status && bun run gate:mainnet` (the script already adds `--include-soak --include-scale`; never run it on the laptop). `deploy:prod*` resets public-testnet state and is not a mainnet step; the real-funds path is `deploy:mainnet` (non-destructive).
- **Remaining Final Gates (todo.md numbers; it has no item 3):**
  - #1 Off-laptop certification of `gate:mainnet` stages 5-10 with durable evidence under `docs/evidence/`.
  - #2 Controlled EVM and native TRON testnets on the production server: three real-clock disputes and secured/unsecured exits on current bytecode.
  - #4 `xln.finance` upgrade to 8 vCPU / 32 GB NVMe, deploy of the final green SHA, post-deploy `bun run prod:health:capped-testnet`.
  - #5 Mainnet operations runbook drilled (open items listed in the runbook).
  - #6, #7, #8 Runtime exception taxonomy closure, 10 consecutive green `main` CI runs, wider `TS = Solidity` differential harness plus Hanko/governance packets.</Content>
