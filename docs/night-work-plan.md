# Night Work Plan (Single Handoff)

The release queue is [todo.md](../todo.md); this file carries only the six fields below.

- **Current SHA:** CI evidence is for `ba8c7614d` (2026-12-10). Local `main` and `origin/main` are both `5ae18490e` (docs-only commit plus `325fa724b`, a watchtower fix, after it). The working tree is shared and dirty, so no clean-tree or release-candidate claim exists.
- **Last Green Command:** GitHub CI run [48500744302](https://github.com/xlnfinance/xln/actions/runs/48500744302) on `ba8c7614d`: six jobs green, including unit and both build/type jobs. Older recorded results, not re-run on this SHA: `check` 45/45, `security:audit-pack`, fast suites at `359d59ba0`; `gate:release` 43/43 and `DisputeGasAdmissionTest` 43/43 at `0e20b6cf7`.
- **First Red Command / Blocker:** full E2E job [148997793930](https://github.com/xlnfinance/xln/actions/runs/48500744302/job/148997793930) in the same run: `bootstrap-soundcheck` hydrate failed before the UI started, `stage=hubMesh`, 20039 ms against the 20000 ms limit. Root cause not yet investigated. Secondary, older: `check:brainvault` 78/81 on the 18-core laptop (standalone `brainvault/tests/core.test.ts` assumes 32 cores).
- **Artifact Path:** [docs/deployment/ops-runbook.md](deployment/ops-runbook.md#mainnet-operations-real-funds).
- **Next Single Command:** reproduce the red job locally under the stand lock (assumed to be the same entry point as CI; confirm in the job log): `bun run stand:status && bun run stand:run --reason bootstrap-hydrate -- bun run prod:bootstrap:hydrate`, then fix only the first divergence (hubMesh readiness took 39 ms over its budget; do not just raise the limit without a measured cause). The off-laptop `bun run gate:mainnet` stays blocked on the Mac Studio below.
- **Mac Studio status:** SSH alias exists and the server key pin is confirmed, but this machine has no configured user identity, so no connection or certification run is possible yet. Needs the owner to provide or authorize a key; do not create or copy credentials without that.
- **Remaining Final Gates (todo.md numbers; it has no item 3):**
  - #1 Off-laptop certification of `gate:mainnet` stages 5-10 with durable evidence under `docs/evidence/`.
  - #2 Controlled EVM and native TRON testnets on the production server: three real-clock disputes and secured/unsecured exits on current bytecode.
  - #4 `xln.finance` upgrade to 8 vCPU / 32 GB NVMe, deploy of the final green SHA, post-deploy `bun run prod:health:capped-testnet`.
  - #5 Mainnet operations runbook drilled (open items listed in the runbook).
  - #6, #7, #8 Runtime exception taxonomy closure, 10 consecutive green `main` CI runs (this run has one red job), wider `TS = Solidity` differential harness plus Hanko/governance packets.
