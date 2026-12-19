# Agent workflow

[AGENTS.md](../AGENTS.md) owns policy. Personas supply questions for a specific review.
The integrator owns shared types, dependencies, manifests, locks, toolchain updates and publication.
Coordinate OpenCode maintenance with its owner. Preserve CLI provenance and authentication routes.
For dependency changes preserve prior locks and sources, reconcile upstream patches, regenerate
artifacts and record before/after hashes. Repeat financial, recovery and browser evidence.

## Readability ownership

Gemini Neon XHigh owns readability edits across handwritten Solidity and the
TypeScript reference implementation in `core/`. Work directly on one bounded
set of files at a time. Keep generated files under their existing generators.
Codex reviews each diff and verifies the affected behavior on the server.
Antigravity coordinates file ownership and integrates accepted commits.
Contract changes still require artifact, gas and bytecode checks. The author
cannot supply an independent vote on their own work.

## Review procedure

- Work from a stable diff or immutable SHA. Provide a redacted, self-contained packet with
  the invariant, question, reproduction and expected result. Reviewers have read-only scope.
- Use subscriptions first. Verify each exact model on a known answer before dispatch.
  Use fresh sessions, finite deadlines and no silent provider, account or model substitution.
- The sole integrator reserves all paid calls before dispatch across providers, agents, retries
  and harnesses. The aggregate cap is USD 10 per rolling hour. Unresolved holds retain the
  full reserved maximum across hours, agents and restarts. Preserve historical charges and holds.
  No new purchases or external messages without authorization.
- Record actual identity, scope, verdict, evidence and cost. Unknown cost stays unknown.
  Count only explicit independent approvals. Reviews and leaderboard scores cannot certify a release.
- Optional advisor CLI: `bun run advisor --help`, `bun tools/advisor.ts ask path/to/job.json`,
  `bun tools/advisor.ts record path/to/evaluation.json`, `bun tools/advisor.ts stats --task architecture`.
  Preserve historical evidence and provisional status. Use exact blob hashes and SHA for packets.
- Keep a single [handoff](night-work-plan.md) with revision, last green, first failure,
  artifact, next command and remaining gates. Update the [queue](../todo.md) for open work only.

## Verification

- Runtime, Entity and Account have separate trust boundaries. Keep committed state separate from
  live replicas. Commit Account inputs before Entity-owned shard work and outbound proposals.
  Keep local admission out of routing. Use authenticated relay for users without direct endpoints.
- Keep only the latest finalized state and in-flight work in memory. Avoid scanning history during
  consensus, settlement or refresh. Recover from the checkpoint, ordered WAL and flat outbox.
  Require an owner, root membership, non-derivability, crash necessity and a recovery test for new durable data.
- Count routed payments once on the commercial edge. Exclude hub hops and affiliated transfers.
- Prefer functions under 30 lines and files under 300. Enforced limits remain in `bun run check`.
- A scheduler requires a verified native heartbeat. Do not replace it with cron or claim inactive work.


- For consensus changes, document signer, authority, nonce, sequence and a counterexample.
  Compare complete state on both sides at the first divergent frame. See [debugging](debug.md),
  [transformers](counterfactual-transformers.md) and [hash ladders](hashladder-registry-spec.md).
- Replay: record one immutable production WAL early; replay the same checkpoint/WAL through TS
  W1 and W4 comparing every R/E/A root and ordered event/effect/outbox digest per frame. Fix only
  the first divergent frame, add its named regression vector, repeat until exact.
  Transaction-kind completeness is a final audit per concrete `AccountTx`/`EntityTx`, never
  A/B/C groups. Compilation or replay alone never establishes live financial parity.
- TPS is valid only from the production H1 live path with >=1,000 active sovereign user Runtimes
  (200 per OS process), a full 20 s window at >=1,000 offered payments/s, >=1,000 committed
  economic operations, zero transport loss and zero pending Account ACKs after the 5 s drain,
  `XLN_HLT_ENGINE=ts`, real WAL/fsync and the stand lock held throughout. Replay, smoke,
  microbenchmarks, AccountTx/s and submitted/enqueued counts are never TPS; startup is separate.
- Performance work starts from a valid baseline: unique-operation ledger, live phase wall times,
  Amdahl ceiling; change only a measured >5% phase. Prefer deleting duplicate
  encode/hash/materialization/scan or batching before adding state. Worker trials run
  sequentially on independent DB copies ([`parallel.md`](parallel.md)).
