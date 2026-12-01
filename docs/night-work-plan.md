# Handoff

The only handoff. Replace this file on each handoff; never append history (git keeps it).
The live queue is [todo.md](../todo.md); scope and authority are in [AGENTS.md](../AGENTS.md).

- Main SHA: `475245c29` (2026-12-02; 7 commits on top of `2f7bd4ae4`: `f6717b93c`, `a20d8e5ab`, `44ee70061`, `aaa0e1d64`, `daf591940`, `b1c2e1288`, `475245c29`).
- Last green commands:
  - `bun run test:dispute:e2e:react` (2/2 PASS) and `bun run test:dispute:e2e:svelte` (1/1 PASS, `[local-prod-smoke] green` after restoring `events@3.3.0` alias in `frontend/vite.config.ts`).
  - `bun run security:audit-pack` (PASS), `bun run test:release-integrity` (PASS), `hardhat test test/dispute/DeltaTransformer.test.ts` (11/11 PASS), and 4-flow/security/TRON/lending/cross-j Bun suites (1,144/1,145 PASS; only external Anvil head-race fixture `rpc-state-proof-head-race.test.ts:142` did not trigger Anvil's race on this host's Anvil build while deterministic `readVerifiedGetProof` passed).
  - `bun core/scripts/operations/benchmark/profile-1000-tx-frame.ts`: 37,809 ms → 707 ms (53.5×, 1,414 TPS).
- First red command: 1,000-user 20s live TS W4 payment HLT (`HLT_PAYMENT_DRAIN_EXCEEDED:elapsedMs=26028:deadlineMs=25000`; 20,000/20,000 committed, 0 pending ACKs, `account-apply-done=25154ms`).
- Artifact path: local smoke workdir `/tmp/xln-hlt-pay-1000` (disposable).
- Untouched local worktree files (not ours): `.claude/launch.json`, `design/film/`, `output/`.

## Next single command

```bash
bun run gate:release
```

## Remaining final gates

Everything in [todo.md](../todo.md).
