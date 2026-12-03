# Handoff

The only handoff. Replace this file on each handoff; never append history (git keeps it).
The live queue is [todo.md](../todo.md); scope and authority are in [AGENTS.md](../AGENTS.md).

- Main SHA: `20ad7102f` (plus this handoff/evidence sync; `xln.finance` live on `06b72c4fc`, 4 vCPU / 7.7 GiB RAM / 106 GiB free, `prod:health:capped-testnet` PASS with 3/3 hubs, 1/1 watchtower, 0 open incidents).
- Last green commands:
  - `bun run audit:mainnet --live` (**8/8 PASS**: EIP-170 margins, Foundry 22/22 suites / 176 tests, Hardhat Gov 81 tests, `eth_getProof` 15 assertions, SDK 12 tests, `bun run check` 45/45, `security:audit-pack` 8/8, `qa:prod-smoke` 8/8).
  - `bun run test:contracts:full` (**277/277 PASS**), `signed-exit-gas` + `check-exit-gas-bytecode` (**8/8 contracts**), `test:rpc-settlement` (**PASS**), `test:p2p:relay` (**PASS**), `test:release-integrity` (**67/67 PASS**), `foundation-release:verify` (**PASS**), `test:persistence:cli` (**PASS**), `test:watchtower:smoke` (**PASS**).
  - `bun run check:determinism` (**20/20 scenarios PASS**, `workers=1,4` exact WAL parity).
  - `bun core/scenarios/run.ts --set=all` + `cross-j --mode=rpc` + `mm-mesh --mode=rpc` (**25/25 PASS in 50.1s**).
  - `gate:release` step 4 core/lending/cross-j/TRON/watchtower/native unit suite (**710/710 PASS**, 76 files, 4,555 assertions).
  - Native TRON 7-phase preflight on local `java-tron 4.8.2.1` with freshly compiled TVM bytecode (**7/7 PASS**: `deploy-graph`, `economic`, `runtime-import`, `cross-network`, `cross-swap`, `same-j`, `same-j-restore` `NATIVE_SAME_J_VERIFIED`).
  - React browser E2E (`prod:smoke:local`): `e2e-payment` + `e2e-lending-availability` + `e2e-swap` (**6/6 PASS**) and `e2e-lending` + `e2e-cross-swap` (**3/3 PASS**).
  - Live `prod:health:capped-testnet` on `https://xln.finance` (**PASS**, 3/3 hubs, 1/1 tower, 0 open incidents, `offers-ready`).
- First red command / error: `bun run audit:gate:release` blocked on stale `audits/registry.json` fingerprints/evidence (33 stale entries + 9 older `CONFIRMED` findings whose fixes/tests now pass on `main` and need registry re-attestation) and unrun 1-hour soak (`soak:capped-testnet`) + public Sepolia current-bytecode deploy.
- Artifact path: [docs/evidence/mainnet-preflight-20ad7102f.md](evidence/mainnet-preflight-20ad7102f.md) and [docs/evidence/audit-receipt-latest.json](evidence/audit-receipt-latest.json).
- Untouched local worktree files (not ours): `.claude/launch.json`, `design/film/`, `cache/`, `output/`.

## Next single command

```bash
bun run gate:mainnet
```

## Remaining final gates

Everything in [todo.md](../todo.md) (1h uninterrupted soak, full 43-step single-SHA `gate:release` + `test:e2e:full` + `radapter` 100k scale on Mac Studio, public Sepolia deploy + 3 live disputes, `xln.finance` 8 vCPU/32 GB upgrade + final deploy + `v0.1.33` Foundation Hanko signature, runtime exception taxonomy closure, 10 green GitHub CI runs).
