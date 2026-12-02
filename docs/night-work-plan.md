# Handoff

The only handoff. Replace this file on each handoff; never append history (git keeps it).
The live queue is [todo.md](../todo.md); scope and authority are in [AGENTS.md](../AGENTS.md).

- Main SHA: `5daace4c2` (plus this handoff sync; 2026-12-02: audited `d8aea32a9`, closed remaining 10 remote intra-runtime cross-J P2P bypasses, hardened non-throwing TS/Rust `pull-binding`, verified settlement Hanko nonce lead #1 safe, bespoke XLN obsidian-sage React `/ui/` redesign `3fdc81e80`, direct prod SSH `xln.finance` verified).
- Last green commands:
  - `bun run security:audit-pack` (8/8 PASS) and `bun run check` (EXIT 0 on `5daace4c2`: `check:short` 3/3, `check:src` 38/38, `soundcheck:fast` 10/10, `frozen-core:check` UNCHANGED, `check:frontend` `svelte-check` 0 errors/0 warnings + static build PASS, `check:ui-types` 0 errors).
  - `bun test core/__tests__/cross-j/ core/__tests__/runtime/transport/runtime-output-routing.test.ts core/__tests__/entity/consensus/leadership/entity-proposal-runtime-isolation.test.ts core/__tests__/security/` (**582/582 PASS**, 73 files).
  - `cargo test --manifest-path rscore/Cargo.toml --workspace` (**100% PASS, 0 fail**).
  - `bun run gate:quick` (7/7 PASS on `3fdc81e80` / `a56800cf0`), plus live Playwright E2E: `test:dispute:e2e:react`, `test:recovery:e2e:react`, `test:notifications:e2e:react`, `test:recovery:e2e:svelte` (all PASS) and live browser check of redesigned `/ui/` (PASS, 0 errors).
- Prod `xln.finance` read-only status (2026-12-02): SSH `root@xln` OK (`1 vCPU`, `7.7 GB RAM`, `47 GB` disk at `92%` / `3.8 GB` free); `/root/xln` is on old `ffff30b4f`; `xln-server` is crash-looping on `INSUFFICIENT_DISK_FREE available_kb=3889444 required_kb=5242880` due to `11.5 GB` old artifacts (`/root/xln-deployment-evidence` `7.3 GB`, `/root/xln-qa-evidence` `4.2 GB`). Waiting for owner go-ahead before touching prod.
- First red command: 1,000-user 20s live TS payment HLT drain (`25,709 ms` vs `25,000 ms` limit on this single 18-core laptop; 20,000/20,000 committed, 0 pending ACKs, `hostAcceptedElapsedMs=20,030 ms`; profiling proved the 5 `load-host` processes = 1,000 simulated user runtimes burn ~340s CPU fighting H1 on the same laptop).
- Artifact path: none required.
- Untouched local worktree files (not ours): `.claude/launch.json`, `design/film/`, `output/`.

## Next single command

```bash
ssh-add ~/.ssh/id_ed25519_xln_github && git push origin main
```

## Remaining final gates

Everything in [todo.md](../todo.md).
