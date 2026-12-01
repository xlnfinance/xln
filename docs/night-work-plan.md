# Handoff

The only handoff. Replace this file on each handoff; never append history (git keeps it).
The live queue is [todo.md](../todo.md); scope and authority are in [AGENTS.md](../AGENTS.md).

- Main SHA: `3fdc81e80` (plus this handoff sync; 2026-12-02: bespoke XLN obsidian-sage flagship React `/ui/` redesign with luminous `RCPAN · Δ` bilateral scale + always-visible Watchtower/Security enforcement card, O(1) mempool admission + fused plain outbound TS Account worker pass `a56800cf0`, dedicated prod SSH key `~/.ssh/id_ed25519_xln_prod` configured for `xln.finance`).
- Last green commands:
  - `bun run check` (EXIT 0 on `3fdc81e80`: `check:short` 3/3, `check:src` 38/38 incl. `eslint-ratchet` + `soundcheck:fast` 10/10 + `unused-surface` 0 debt + `no-legacy` + Foundry invariants + `frozen-core:check` UNCHANGED, `check:frontend` `svelte-check` 0 errors/0 warnings + static build PASS, `check:ui-types` 0 errors).
  - `bun run gate:quick` (7/7 PASS: 808+ runtime core tests, 38/38 `check:src`, 67/67 release integrity + Hardhat, bilateral same-height collision, `frozen-core:check` UNCHANGED).
  - Live owning browser E2E on redesigned React `/ui/` and revived Svelte `/app`: `test:dispute:e2e:react` (PASS), `test:recovery:e2e:react` (PASS), `test:notifications:e2e:react` (PASS), `test:recovery:e2e:svelte` (PASS), plus `bun test core/__tests__/rscore/ts-worker/` (67/67 PASS).
  - Live visual browser verification of redesigned `http://localhost:8080/ui/` (Gate + unlocked Home, obsidian-sage palette, `RCPAN · Δ` scale + Δ notch, Watchtower/Security card, 0 console/page/network errors): PASS.
- First red command: 1,000-user 20s live TS payment HLT drain (`25,709 ms` vs `25,000 ms` limit on this single 18-core laptop; 20,000/20,000 committed, 0 pending ACKs, `hostAcceptedElapsedMs=20,030 ms`; profiling proved the 5 `load-host` processes = 1,000 simulated user runtimes burn ~340s CPU fighting H1 on the same laptop).
- Artifact path: none required.
- Untouched local worktree files (not ours): `.claude/launch.json`, `design/film/`, `output/`.

## Next single command

```bash
ssh-add ~/.ssh/id_ed25519_xln_github && git push origin main
```

## Remaining final gates

Everything in [todo.md](../todo.md).
