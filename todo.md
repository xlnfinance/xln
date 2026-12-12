# xln mainnet release status

This is the only live TODO/NEXT file. It is a fail-closed release queue, not a product
backlog; long-term work belongs in `docs/roadmap.md`. Scope and authority come from
[AGENTS.md](AGENTS.md) RELEASE SCOPE (2026-10-18, 2026-12-02); the current execution handoff is
[docs/night-work-plan.md](docs/night-work-plan.md). Delete an item when it is done.

## Mainnet v1 scope

Pay, same-J Swap, Cross-swap and Lending on EVM and native TRON (multi-token: USDC/USDT/WETH
and WTRX/USDC/USDT), with functional parity and owning E2E in both wallets: flagship React `ui/`
at `/ui/` and Svelte `frontend/` at `/app` sharing one canonical Runtime. TypeScript is the sole
launch engine. Open participation with users' own funds; no protocol monetary cap. Testnet
evidence never authorizes real-funds activation.

## Mainnet v1 blockers, in order

1. Clean single-SHA certification on Mac Studio / prod (never run heavy suites on the laptop; owner 2026-12-05) of stages 5–10 of `bun run gate:mainnet --include-soak --include-scale`: `test:e2e:full` (160/160), native TRON seven financial phases plus watchtower and watchtower restore, `test:watchtower:smoke`, `prod:health:capped-testnet`, `bench:radapter:hub100k:hot10k`, and uninterrupted 1h soak, with durable evidence under `docs/evidence/` (`gate:release` 43/43, `check` 45/45, `security:audit-pack`, and `DisputeGasAdmissionTest` 43/43 are green on `0e20b6cf7`).
2. Self-hosted controlled EVM (up to 3 EVM chains) and native TRON testnets on our production
   server (owner-controlled funds; no external public testnet faucets needed) on current bytecode
   with a real clock: three disputes (own collateral; counterparty owes beyond collateral -> exact
   payout plus debt row; stale dispute against an offline wallet -> watchtower counters) and
   secured/unsecured exits.
4. Production server upgrade (`xln.finance` -> 8 vCPU / 32 GB NVMe), deploy final green SHA, and
   pass post-deploy `bun run prod:health:capped-testnet`.
5. Real mainnet operations runbook drilled: chain/RPC, operator keys, watchtower gas policy,
   backup/restore and last-resort dispute drills, monitoring thresholds, rollback
   (`bun run deploy:mainnet` fail-closed non-destructive guard active since `daf591940`).
6. Runtime exception taxonomy closure: classify every remaining runtime exception as `drop`,
   `defer`, `debug-assert` or `fatal` with cited evidence (`A1` pre-commit reject, `B12`
   typed J-batch errors, `B5` coded error matching and `check-failure-taxonomy-scan.ts` active).
7. Honest GitHub CI green on `main` for 10 consecutive runs (`push: [main]` enabled in `aaa0e1d64`).
8. Expand `TS = Solidity` entitlement differential harness beyond HTLC timestamp and swap-dispute
   vectors (`a20d8e5ab`) and include consensus/Hanko + contract-governance manual-review packets
   for authorized reviewers.
9. Optional pre-mainnet ABI polish (owner sign-off if doing one final contract redeploy): relax
   `Court.sol` counter-dispute `ResponseSeconds` equality and drop dead ABI fields (`cooperative`,
   `starterCounterArguments`; `DepositoryOps` double Hanko decode/ecrecover already closed via
   `EntityRegistry.verifyHankoWithExpiry` while keeping `531 B` EIP-170 headroom).

## Post-launch v1.1 (not Mainnet v1 blockers)

- Rust (`rscore/`) H1 financial parity and history-reader counterexamples (post-launch high-TPS
  accelerator; TS is the sole v1 launch engine).
- Valid 1,000-user live TPS certification run on dedicated hardware under AGENTS.md rules
  (latest local run on `64689e03f`: 20,000/20,000 payments, 0 pending ACKs, 25.46s vs 25.00s).
- Architecture type-tightening wave (post-v1.1 zero-hurry refactor): expand branded IDs (`B1`),
  eliminate optional fields on `EntityState` (`B2`, state-root change) and schema-derived `AccountTx`/
  `EntityTx` unified hashing (`A3`, consensus-hash change), split `RuntimeReplica` (`B3`), unify
  `Result<T, E>` (`B4`), standardize entity naming/verbs (`A4/A5/C1/C5`).
- Independent multi-operator topology: two external market makers and three independent hub
  operators proving H2 failure while H1-H3 stays executable ([launch design](docs/launch-design.md)).
- Custom transformer clause on one Account with explicit counterparty acceptance (TS + Rust
  parity, no Solidity change), then hub mirror rule and route-wide install.
- Owner commercial adoption: 10 conversations with OTC/MM/payout firms -> >=2 written intents.

## Release evidence contract

A candidate is publishable only after all of the following are green on the same immutable SHA
and the independent contract/runtime audit reports no blocker:

- `bun run check`
- `bun run gate:release` (all 43 steps from step 1)
- `bun run gate:mainnet` (includes 1h uninterrupted soak + native TRON)
- post-deploy `bun run prod:health`
- green unit tests, deterministic scenarios and React + Svelte browser E2E on the same bytes

Any new blocker is added here immediately and removes release authority until fixed and re-gated.
