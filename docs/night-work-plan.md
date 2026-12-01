# Handoff

The only handoff. Replace this file on each handoff; never append history (git keeps it).
The live queue is [todo.md](../todo.md); scope and authority are in [AGENTS.md](../AGENTS.md).

- Main SHA: `962e984d7` (plus this handoff sync; 2026-12-02: TS sole launch engine, shared Wallet Runtime Bridge + Shell Switcher, redesigned Flagship React `/ui/` wallet, revived Svelte `/app`, upgraded landing `/`).
- Last green commands:
  - `bun run check` (EXIT 0: `check:short` 3/3, `check:src` 38/38 incl. `eslint-ratchet` + `soundcheck:fast` 10/10 + `unused-surface` 0 debt + `no-legacy` + Foundry invariants + `frozen-core:check` UNCHANGED, `check:frontend` `svelte-check` 0 errors/0 warnings + static build PASS, `check:ui-types` 0 errors).
  - `bun run security:audit-pack` (EXIT 0 PASS).
  - `bun run gate:quick` (7/7 PASS: 808/808 runtime core tests, 38/38 `check:src`, 67/67 release integrity + 1/1 Hardhat, bilateral same-height collision, `frozen-core:check` UNCHANGED).
  - `bun run test:dispute:e2e:react` (2/2 PASS) and `bun run test:dispute:e2e:svelte` (1/1 PASS, `[local-prod-smoke] green`) on the redesigned React flagship `/ui/` and revived Svelte `/app`.
  - `bun test frontend/src/lib/wallet-shells/registry.test.ts ui/src/runtime/retired-testnet-reset.test.ts` (5/5 PASS).
- First red command: 1,000-user 20s live TS payment HLT drain (`HLT_PAYMENT_DRAIN_EXCEEDED:elapsedMs=25649:deadlineMs=25000`; 20,000/20,000 committed, 0 pending ACKs, `account-apply-done=25455ms`).
- Artifact path: none required.
- Untouched local worktree files (not ours): `.claude/launch.json`, `design/film/`, `output/`.

## Next single command

```bash
ssh-add ~/.ssh/id_ed25519_xln_github && git push origin main
```

## Remaining final gates

Everything in [todo.md](../todo.md).
