# Runtime Failure Taxonomy Scan

Last refreshed 2026-12-14.

Run the taxonomy checks from the repository root.

```bash
bun run security:failure-taxonomy
```

This is an executable source-shape and behavior scan for runtime failure
classification. It makes health/import/bootstrap/faucet/transport/settlement
regressions fail loudly instead of drifting back to string parsing or hidden
warnings.

## Runtime exception sites

The scan looks for TypeScript `throw` statements and calls named `reject` in
`core/runtime.ts` and `core/runtime/**/*.ts`. The latter include Promise
rejection callbacks and ingress validators. A rethrow counts as its own site.
The scan cannot infer errors from dependencies, aliased callbacks or rejected
awaits. It does not inspect Rust or the Node host.

Run `bun run security:failure-taxonomy --runtime-sites` for a tab-separated
list of source locations, enclosing declarations, decisions and test paths.
Use `bun run security:failure-taxonomy --unreviewed` to list only open sites.

| Review | Sites | Evidence to check |
| --- | ---: | --- |
| `drop` | 123 | The sender or caller can correct the rejected input. Unrelated accepted work survives. |
| `defer` | 18 | Capacity, an RPC read or a commit is pending. Recheck state before retrying. |
| `debug-assert` | 11 | Strict diagnostics, test captures and the loop's fail-fast rejection policy. |
| `fatal` | 594 | The owning operation must stop on contradictory internal state, invalid authority, or a failed durability boundary. |
| `drop/fatal` | 170 | The same check rejects invalid ingress but stops processing when committed or internally authorized data contradicts it. |
| `defer/fatal` | 4 | A live writer or pending external read can recover. A halted writer or contradictory committed result requires recovery. |
| `drop/defer` | 2 | A typed import contradiction rejects the request. Other materialization failures back off. |
| `debug-assert/fatal` | 1 | The loop surfaces a fail-fast diagnostic or propagates an unhandled frame failure. |
| Open | 0 | Any new site without a review fails the scan. |

Each paired row represents two call paths with different actions. Of 923
sites, 746 have one action and 177 depend on context.
A test path identifies the relevant suite. It does not establish branch
coverage or prove that the suite was run. In particular, a fatal decision
for an operation does not authorize halting a Runtime on malformed peer messages.
See [reject policy](../reject-policy.md) for loop policy and replay.

The review table in
[`runtime-exception-sites.ts`](../../core/scripts/checks/consensus/runtime-exception-sites.ts)
pins each reviewed group by count and a SHA-256 prefix over
source paths, declarations, local catch boundaries and printed expressions. Changing even one throw
in a reviewed group requires inspecting the changed site and its callers,
adding a regression when behavior changes and updating the relevant evidence
and signature. A successful scan means the inventory matches the review.
It cannot detect a changed caller or guard around an unchanged expression.

### Verified behavior

- A committed read waiting for a writer that halts with unpublished state
  returns a non-retryable adapter error. A live publication race retains its
  50 ms backoff. See [committed read barrier](../../core/__tests__/runtime/commit/runtime-committed-read-barrier.test.ts).
- Fatal loop reports preserve typed disposition and coded error identifiers
  even when the diagnostic starts with an unrelated code. See
  [Runtime lifecycle](../../core/__tests__/runtime/lifecycle/runtime-lifecycle.test.ts).
- The swap planner rejects invalid authorizations and insufficient source
  capacity. It marks a pending cross-jurisdiction target as retryable. See
  [swap command planning](../../core/__tests__/payments/swap/swap-command-plan.test.ts).

### Signed J transactions

The EVM parser accepts an unsigned signing payload. That payload has no
transaction hash. [The signed transaction guard](../../core/protocol/wire/tron-transaction.ts#L178)
requires a signature, a recovered payer and a 32-byte hash. TRON verifies
the native protobuf signature and uses its own hash. The stored bytes and
consensus inputs are unchanged.

[The prepared transaction decoder](../../core/runtime/decode/prepared-j-wire.ts)
checks the current wire and every competing EVM wire. Siblings must sign the
same execution with the same payer and nonce, and have distinct hashes.
An orphaned sibling cannot authorize a fresh attempt. The Runtime validates
the set on [snapshot restore](../../core/runtime/decode/j-schema.ts#L41) and
[before submission](../../core/runtime/j-submit/j-submit.ts#L438).
An invalid snapshot fails validation. A live invalid attempt gets a typed
terminal `J_PREPARED_WIRE_INVALID` result. The certified Entity batch stays
intact. Only validated hashes enter fee replacement and receipt lookup.
A temporarily unavailable RPC still yields a transient result and retains
the signed wires for reconciliation. See [prepared J batch regressions](../../core/__tests__/jurisdiction/submission/recovery/j-submit-prepared-reconciliation.test.ts).

### Decisions at propagation boundaries

| Site in `core/runtime` | Caller and action |
| --- | --- |
| [executeNormalizedEntityInput](../../core/runtime/admit/entity-input-replica.ts#L192) | `RuntimeEntityInputApplyError` preserves the cause. `rejectMalformedEntityInput` drops malformed live ingress. Replay, storage and unknown mutations fail closed. Typed retry and signed-dispute evidence cannot enter the discard branch. See [recovery tests](../../core/__tests__/runtime/ingress/recovery/runtime-input-recovery.test.ts). |
| [reducer](../../core/runtime/frame/intake/reducer.ts#L302) | Both rethrows leave `applyRuntimeInputPhases`. Strict scenarios suppress the second log. In live processing, `beginRuntimeFrameMutation` has already set the mutation flag. [handleRuntimeFrameFailure](../../core/runtime/frame/lifecycle/finish.ts#L35) restores undurable input and halts. Replay must stop at divergence. |
| [processRuntimeFrameOnce](../../core/runtime/frame/process.ts#L609) | Discarded ingress has already returned. `applyRejectedIngressPolicy` can surface a sender rejection under fail-fast. Otherwise [runRuntimeLoop](../../core/runtime/loop/loop-lifecycle.ts#L141) reports an unhandled error and halts. |
| [waitForPromiseBeforeTimeout](../../core/runtime/loop/loop-drain.ts#L29) | Shutdown waits for the loop or writer. Expiry returns false. A rejected promise aborts the drain and carries its original cause. |
| [announceJurisdiction](../../core/runtime/envelope/gossip/layer.ts#L124) | [Incoming P2P announcements](../../core/node/network/p2p/p2p.ts#L1909) exceeding the cap are dropped individually. A local [discovery load](../../core/runtime/envelope/p2p-lifecycle.ts#L184) aborts P2P setup. |
| [replaceJurisdictionRpc](../../core/runtime/recovery/j-rpc-replace.ts#L144) | Reject this owner command. Both a verification error and an aggregate containing a failed close reach [the caller](../../ui/src/components/NetworkRpcControls.tsx#L22). No automatic retry. The old adapter may already have been detached when ownership changes. |
| [closePreparedAdapter](../../core/runtime/j-submit/jurisdiction-import.ts#L316) | [recordImportFailure](../../core/runtime/j-submit/jurisdiction-import.ts#L460) checks the primary error even when close also failed. A `JurisdictionImportRejectedError` stops the import. An unavailable adapter or untyped close failure uses capped backoff. |
| [createJAdapterThroughPort](../../core/runtime/j-submit/live-jadapters.ts#L44) | A missing host port reaches the same materialization backoff. No result is committed. |
| [ensureLiveJAdapterThroughPort](../../core/runtime/j-submit/live-jadapters.ts#L32) | The same missing port during submission reaches [queueKnownFailure](../../core/runtime/j-submit/j-submit.ts#L276). A journaled batch, registry action or governance attempt gets terminal failure. Maintenance logs the failed request for manual retry. An unhandled type escapes. |
| [commitEvmFeeAuthorization](../../core/runtime/j-submit/evm/evm-fee-control.ts#L119) | The commit callback rejects a stale quote. A contradictory committed ceiling fails the operation. The separate enqueue catch releases its timer and callback. Persistence fencing or capacity can clear, a missing mempool is an invariant failure. |
| [evmPayerSigner](../../core/runtime/j-submit/evm/evm-replacement.ts#L167) | Mismatched payer during a wallet authorization rejects the command before signing. During preparation the failure reaches [the preparation task](../../core/runtime/j-submit/preparation-driver.ts#L66) or a journaled attempt. Automatic replacement does not reach this throw: without the payer it keeps the signed wire and sends it again. |
| [prepareEvmFeeReplacement](../../core/runtime/j-submit/evm/evm-replacement.ts#L106) | A different primary wire cannot authorize replacement. The submit loop records terminal failure for this attempt. RPC read failures have a separate retry branch. |
| [reconcileKnownBatchTransaction](../../core/runtime/j-submit/j-submit.ts#L504) | A mismatched known receipt reaches the terminal attempt path. [nextJSubmitState](../../core/runtime/j-submit/j-submit-result.ts#L225) records the failure without mutating the certified Entity batch. |

The inventory describes observed boundaries. A terminal J attempt stops
that attempt only. A failed frame mutation halts its Runtime. A rejected
wallet command reaches its caller. These scopes must remain distinct.

## Current Result

- `Contradiction` is fatal, non-retryable, and terminal when converted to a
  delivery failure.
- `TransientRace` is retryable and non-fatal.
- `ExpectedEmpty` is non-fatal, non-retryable, and safe to expose as empty
  product state.
- Runtime import readiness propagates typed fatal failures through
  `category`, `code`, `retryable`, `fatal`, and `failure` fields before it
  returns any manifest.
- Public health redaction exposes code/category/retryability/fatality while
  hiding internal failure messages.
- Faucet, proxy, bootstrap, market-maker, J-batch, delivery, prod-health, and
  runtime-import paths are all covered by a typed-failure source marker.
- Direct payment topology contradictions use fatal `DIRECT_PAYMENT_*`
  invariant errors instead of console output plus no-op returns.
- Direct payment debug traces use the structured `entity.payment` logger; the
  handler is guarded against raw `console.log` noise in core.
- Basic entity proposal/vote traces use the structured `entity.basic` logger;
  handlers are guarded against direct `console.*` noise in core.
- Entity factory creation/registration diagnostics use the structured
  `entity.factory` logger and are guarded against direct `console.*` noise.
- Entity consensus frame diagnostics and slow-profile notices use the
  structured `entity` logger and are guarded against direct `console.*` noise
  in core.
- Runtime entity-input replay/profile diagnostics use the structured
  `runtime.entity_inputs` logger and are guarded against direct `console.*`
  noise in core.
- Runtime storage DB open/close/block/recovery diagnostics use the structured
  `runtime.storage` logger and are guarded against direct `console.*` /
  `[storage-epoch]` noise in core.
- Runtime storage frame persistence telemetry uses structured
  `runtime.storage` `persist.frame` events and is guarded against direct
  `[PERSIST]` console output.
- Standalone relay startup diagnostics use the structured `relay.standalone`
  logger and are guarded against direct `[WS] Runtime relay` console output.
- Standalone watchtower startup/sweep diagnostics use the structured
  `watchtower.standalone` logger and are guarded against direct `[WATCHTOWER]`
  / `[PUSH-WATCH]` console sweep output.
- Push dispute-watch target failures use the structured
  `watchtower.dispute_watch` logger and are guarded against direct
  `[PUSH-WATCH] target` console output.
- Orchestrator lifecycle helper diagnostics for HTTP drain timeout, stale child
  lease cleanup, and parent-liveness loss use structured orchestrator loggers
  and are guarded against direct `console.*` helper output.
- Browser jurisdiction discovery treats missing `/api/jurisdictions` as a
  structured debug fallback, but malformed browser config fails loud with
  `JURISDICTIONS_BROWSER_CONFIG_INVALID`; the loader is guarded against direct
  `console.*` noise in core.
- Node jurisdiction config loading uses structured `runtime.jurisdiction_loader`
  diagnostics, keeps the missing-file default deterministic, and is guarded
  against direct `console.*` / `new Date()` fallback noise in core.
- Entity input merge conflict/dedup diagnostics use the structured
  `entity.input.merge` logger and are guarded against direct `console.*` noise
  in core.
- Account input/open-account failures use structured `account.handler` and
  `account.open` loggers; empty account inputs fail fast with `ACCOUNT_INPUT_EMPTY`.
- Account committed followup diagnostics use the structured `account.followup`
  logger and are guarded against direct `console.*` noise in core.
- Account frame proposal diagnostics and slow-profile notices use the structured
  `account` logger and are guarded against direct `console.*` noise in core.
- Account consensus commit/validation diagnostics use the structured `account`
  logger and are guarded against direct `console.*` noise in core.
- Account transaction applicator rejects impossible embedded `account_frame`
  payloads without direct console output; debug diagnostics use `account.tx`.
- Same-jurisdiction orderbook matching diagnostics use the structured
  `orderbook.same` logger and are guarded against direct `console.*` noise.
- Settlement operation compilation rejects unknown operation types with
  `SETTLEMENT_UNKNOWN_OP_TYPE` instead of warning and skipping malformed input.
- Entity j-batch operation traces use the structured `entity.jbatch` logger;
  compact batch handlers are guarded against direct `console.*` noise in core.
- R2C debug traces use the structured `entity.r2c` logger; the handler is
  guarded against raw `console.log` noise in core.
- HTLC payment traces and failures use the structured `entity.htlc` logger; the
  handler is guarded against direct `console.*` noise in core.
- Dispute start/finalize traces and failures use the structured
  `entity.dispute` logger; the handler is guarded against direct `console.*`
  noise in core.
- Settlement progress and warning traces use the structured `entity.settle`
  logger; the handler is guarded against direct `console.*` noise in core.
- Debt ledger divergence diagnostics use the structured `entity.debt` logger;
  operator-visible state messages are preserved without direct `console.*`
  noise in core.
- Account delta validation now fails loud with `ACCOUNT_DELTAS_*` errors for
  missing/malformed inputs instead of returning partial maps after `console.*`
  warnings.
- External wallet/faucet diagnostics use the structured `server.external_wallet`
  logger and are guarded against direct `[EXT-FAUCET]` / `[EXT-WALLET]`
  console output.
- Runtime adapter oversized-response diagnostics use the structured
  `runtime.radapter` logger and are guarded against direct `[RADAPTER]`
  console output.
- Runtime-import manifest refresh failures use structured `mesh.orchestrator`
  warnings and are guarded against direct `[MESH]` console output.
- Market snapshot enrichment failures use structured `mesh.orchestrator`
  warnings and are guarded against direct `[MESH]` console output.
- Orchestrator child stop timeout and unexpected child exit diagnostics use
  structured `mesh.orchestrator` logs and are guarded against direct `[MESH]`
  console output.
- Orchestrator custody bootstrap, SIGTERM-during-reset, and initial reset
  failure diagnostics use structured `mesh.orchestrator` logs and are guarded
  against direct `[MESH]` console output.
- Hub admin URL diagnostics use structured `mesh.hub` logs and are guarded
  against direct `[MESH-HUB] INSPECT_URL` console output.
- Hub/MM normal startup diagnostics use structured `mesh.hub` /
  `mesh.marketMaker` logs, leaving `RUNTIME_IMPORT_READY` as the dev-facing
  readiness summary instead of repeated raw `[MESH-HUB]` / `[MESH-MM]` lines.

## Scope of the result

- The taxonomy is still intentionally small: `ExpectedEmpty`,
  `TransientRace`, and `Contradiction`. If new categories are added, they must
  be reflected in `isRuntimeFailureSignal`, health redaction, import
  readiness, prod health smoke, and this scan.
- The scan proves wiring and key semantics. It does not replace product-level
  review of whether each individual operational failure code is assigned to
  the right category.
