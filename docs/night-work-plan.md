# Handoff

The only handoff. Replace this file on each handoff; never append history (git keeps it).
The live queue is [todo.md](../todo.md); scope and authority are in [AGENTS.md](../AGENTS.md).

- Main and origin: handoff on top of `3c9277e32` (2026-11-19).
- Last green command: pre-push full verify on `3c9277e32` (`VERIFY_PASS`), then on the same bytes
  `cargo test --workspace` (51 suites) and `core/__tests__/{security,jurisdiction,entity,account}`
  (1,440 tests). This covers the dispute epoch in the Account nonce (`4a10c6973`).
- First red command: none known.
- Not merged: `origin/testnets_deploy` (22 commits by another author, 13 behind main).

Owner decisions of 2026-11-14 and 2026-11-19: [owner-profile.md](owner-profile.md#decisions-2026-11-14-and-2026-11-19).

## Next single command

```bash
bun run stand:status
```

## Remaining final gates

Everything in [todo.md](../todo.md).
