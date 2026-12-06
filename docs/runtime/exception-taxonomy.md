# Runtime exception taxonomy

Owner canon for how a failure leaves the Runtime → Entity → Account cascade.
The scanner is `bun run check:exception-taxonomy`
(`core/scripts/checks/policy/check-exception-taxonomy.ts`).
`core/scripts/checks/consensus/` is already at the folder-width cap of 10, so
this scanner lives under `core/scripts/checks/policy/`.

`security:failure-taxonomy` is a different gate. It checks the
`ExpectedEmpty` / `TransientRace` / `Contradiction` signal used by health,
import, and faucet code. This document classifies who may halt, who may
retry, and which source shapes are forbidden.

The transition types the failure and keeps environment reads out of `core/entity/`
and `core/account/`. Inside `core/runtime/`, the single intentional policy
boundary `core/runtime/frame/intake/discard.ts` (`rejectedIngressPolicy`) reads
`NODE_ENV` / `XLN_REJECT_FAIL_FAST` once per frame after commit through
`ingressRejectMode()` / `rejectFailFast()` in
`core/support/process/runtime-process.ts`. See [reject-policy.md](../reject-policy.md).

`FailureDisposition` in `core/protocol/errors/failure-taxonomy.ts` is
`reject | retry | dispute | halt_runtime`. `reject` is class A. `retry` is
class D. `dispute` is a signed disagreement
(`entityInputFailureDisposition('signed-dispute')`): not a sender reject and
not a halt. `halt_runtime` is class C.

## A. Deterministic typed sender reject

A malformed remote input or one bad transaction from a signer is a rejection.
It is not a Runtime fault and it is not a storage failure.

- The Entity frame types it as `MalformedEntityFrameInputError`
  (`disposition: 'reject'`) in `core/entity/tx/processing/invariant-errors.ts`.
- `core/runtime/mempool/entity-inputs.ts` `evictRejectedProposalTx` removes
  that one mempool transaction and leaves every sibling transaction in the
  signer's queue. The cap `ENTITY_FLUSH_EVICTION_CAP` is a deferral of this
  Runtime's own work, not a rejected sender.
- `core/runtime/frame/intake/discard.ts` `discardRejectedEntityInput` drops
  only the matching ingress origin and keeps every other `RuntimeTx` and
  `EntityInput`.
- `applyRejectedIngressPolicy` runs after commit, once per frame. Fail-fast
  (tests, dev, CI) throws `haltRuntimeFailure('REMOTE_INPUT_REJECTED')`.
  Production log-and-drop keeps serving. A `deferral` origin never surfaces.
- `restoreUndurableRuntimeInput` in `core/runtime/frame/intake/recovery.ts`
  takes the attempted input as `frame.inputForRequeue ?? context.runtimeInput`.
  `discardMalformedRemoteInput === false` does not discard: the retained input
  is null and the original error stands. Otherwise the discard helper returns
  null to keep that error, or a retained input when the rejected origin was
  dropped. A discarded path replaces the error through `context.discardedError`.

## B. Transport / peer misbehavior

A bad peer closes that peer's session. It does not drop unrelated peers and
it does not halt the Hub in production.

- `core/node/network/p2p/transport-peer-failure-policy.ts`
  `applyTransportPeerFailurePolicy` logs the failure, then either fail-fast
  halts in tests or closes only the session the caller passed in.
- `core/node/network/p2p/p2p.ts` `reportRelayClientError` refuses to close the
  shared relay when one sender's envelope is rejected
  (`P2P_INBOUND_ENTITY_INPUT_REJECTED`). Honest counterparties stay connected.
- `closePeerSession` in `core/node/network/p2p/direct-runtime-bun.ts` retires one
  direct session.

## C. Storage / WAL / consensus invariant failure

Corrupt WAL, an unknown commit, or a divergent root stops the affected
Runtime with the original error attached. Nothing catches it and continues.

- `StorageFailureError` is `disposition: 'halt_runtime'`
  (`core/protocol/errors/failure-taxonomy.ts`).
- `entityInputFailureDisposition('storage' | 'state-machine-invariant' | 'local-bug')`
  is `halt_runtime`. A string match must not downgrade these to a sender reject.
- `core/runtime/frame/lifecycle/storage-failure.ts`
  `handleRuntimeFrameStorageFailure`: `unknown` and `conflict` call
  `haltRuntimeRequiresOperator` and leave the mutated State for recovery.
  There is no in-memory rollback and no success return past an unproven WAL
  append. `not-committed` is the one status that has not claimed durability.

## D. Recoverable external / jurisdiction / RPC failure

A transient RPC, hub, or history race is `disposition: 'retry'`
(`retryFailure`). It is not a sender reject and it is not a halt.

- `core/node/network/p2p/ws-client.ts` throws `retryFailure('P2P_NO_PUBKEY')`.
- `core/node/network/p2p/direct-runtime-bun.ts` throws
  `retryFailure('DIRECT_CONTROL_FRAME_DROPPED')`.
- Jurisdiction history uses `retryFailure('J_PREFIX_LOCAL_HISTORY_BEHIND')`
  in `core/entity/consensus/j-prefix/prefix-round.ts`.
- Health/import signals of category `TransientRace` are the operational view
  of this class (`classifyRuntimeTransportFailure`, `J_SUBMIT_TRANSIENT`).
  They must not be stored as an RJEA reject.

## Forbidden source shapes

The scanner parses TypeScript. Comments and string literals are not matches.

- An empty `catch`, a comment-only `catch`, or a `catch` whose statements
  only `return` `undefined` / `null` / `void 0`, under `core/runtime/`,
  `core/entity/`, or `core/account/`.
- A silent rejection handler: `.catch`, `['catch']`, or the second argument of
  `.then`, including `.then(undefined, handler)`. The handler is silent when
  it is empty or returns only `undefined` / `null` / `void 0`.
  `() => void console.error(error)` is not silent. A same-file helper that
  forwards a parameter into that slot is included. A handler passed through
  another module is not seen. A `const` binding covers its whole block, so an
  inner `const swallow` hides the outer one for every use in that block.
- An environment read inside a transition file (`core/runtime/frame/`,
  `core/entity/`, `core/account/`): `process.env`, `nodeProcess.env`,
  `globalThis.process.env`, an alias, a destructured `env`, a computed key,
  or the identifier `runtimeProcessEnv` (`runtimeProcessEnv['XLN_…']`, an
  optional chain, or `flags.runtimeProcessEnv['XLN_X']`). Exported functions
  of `runtime-process.ts` and `runtime-flags.ts` are collected from their
  bodies and from calls among those functions. A call to one of them is the
  same hit, including an import alias. A method call such as
  `flags.readRuntimeEnv()` is not. Retired names
  (`runtimeApplyProfileEnabled`, `runtimeApplySlowMs`,
  `runtimeProcessProfileEnabled`, `runtimeProcessSlowMs`,
  `runtimeFrameLogEnabled`, `accountCausalTraceEnabled`) are not readers.
  `ingressRejectMode` is discovered and reported. `INTENTIONAL_POLICY_BOUNDARY`
  is one debt row: `core/runtime/frame/intake/discard.ts`
  `rejectedIngressPolicy` `process-env`. `classifyFindings` consumes that row
  once, with the baseline. Removing the call is `STALE_DEBT`. A call from any
  other function is `UNEXPLAINED`. That call reads
  `NODE_ENV` / `XLN_REJECT_FAIL_FAST`. `nodeProcess` is the clock object
  (`cpuUsage`, `getBuiltinModule`), not an env function. The loop and workers
  are outside that set. `processRuntime` in `core/runtime/composition.ts`
  reads `readRuntimeFrameObservation()` once per frame and passes the snapshot in.
  `globalThis[nonLiteral]` is not treated as `process`.
- `new Error(...)` or `Error(...)`, or either form through an alias of `Error`, inside the Runtime reject
  handlers `core/runtime/frame/intake/discard.ts`,
  `core/runtime/frame/intake/admission.ts` (`rejectRuntimeInput`),
  `core/runtime/mempool/entity-inputs.ts`, and
  `core/runtime/loop/loop-failure.ts`.
  Those handlers throw `FailureDispositionError` (via `haltRuntimeFailure` /
  `rejectFailure`) or a named rejection type. A bare `Error` there is an
  untyped halt.

## Baseline debt outside this track

These sites are real and were inspected on `e426837e6`. This track does not
edit `core/entity/**` or `core/account/**`. The scanner names each one. A new
hit fails. A deleted hit fails until the debt row is removed.

| File | Function | Rule |
|---|---|---|
| `core/entity/consensus/proposal/start.ts` | `startEarlyManifestSignatures` | swallow-promise (1) |
| `core/entity/state/engine-leaf/verify.ts` | `RSCORE_CUTOVER_VERIFY` | process-env (1) |
| `core/entity/tx/handlers/account/index.ts` | `ACCOUNT_INPUT_PROFILE` | process-env (2) |
| `core/entity/tx/handlers/account/index.ts` | `ACCOUNT_INPUT_SLOW_MS` | process-env (1) |
| `core/entity/tx/handlers/account/index.ts` | `accountInputProfileEnabled` | process-env (2) |
| `core/entity/tx/handlers/account/index.ts` | `configured` | process-env (1) |
| `core/account/consensus/proposal/propose.ts` | `ACCOUNT_PROPOSAL_PROFILE` | process-env (1) |
| `core/account/consensus/proposal/propose.ts` | `ACCOUNT_PROPOSAL_SLOW_MS` | process-env (1) |
| `core/entity/consensus/input/admission.ts` | `admitEntityTransactions` | process-env (1) |
| `core/entity/consensus/input/consensus.ts` | `ENTITY_PROPOSAL_TRACE` | process-env (1) |
| `core/entity/consensus/frame/profile.ts` | `ENTITY_FRAME_PROFILE` | process-env (3) |
| `core/entity/consensus/frame/profile.ts` | `ENTITY_FRAME_SLOW_MS` | process-env (1) |
| `core/entity/consensus/proposal/selection.ts` | `logReplicaMetaSelection` | process-env (1) |
| `core/entity/consensus/state-root.ts` | `entityRootProfileEnabled` | process-env (1) |
| `core/entity/consensus/state-root.ts` | `auditEntityStateRootAtCheckpoint` | process-env (1) |
| `core/account/commitment/state-root.ts` | `explicitProfile` | process-env (1) |
| `core/entity/tx/j-events-htlc/index.ts` | `decodeClauseEvaluatorArgs` | empty-catch (2) |
| `core/entity/consensus/leader/bft-round.ts` | `computeSafeAuthorityBoardHash` | empty-catch (1) |
| `core/entity/consensus/leader/bft-round.ts` | `resolvePendingHandoverConfig` | empty-catch (1) |
| `core/entity/consensus/leader/bft-votes.ts` | `projectCommittedLockedQC` | empty-catch (1) |
| `core/account/crypto.ts` | `recoverAddressFromDigestSignature` | empty-catch (1) |
| `core/account/crypto.ts` | `addressFromPublicKey` | empty-catch (1) |
| `core/entity/consensus/frame/profile.ts` | `entityFrameProfileEnabled` | process-env (1) |
| `core/entity/consensus/frame/profile.ts` | `entityFrameSlowMs` | process-env (1) |
| `core/account/consensus/proposal/propose.ts` | `accountProposalProfileEnabled` | process-env (1) |
| `core/account/consensus/proposal/propose.ts` | `accountProposalSlowMs` | process-env (1) |

`startEarlyManifestSignatures` attaches `.catch(() => undefined)` so the
early signature promise is not an unhandled rejection before
`signProposalManifest` awaits it. `RSCORE_CUTOVER_VERIFY` changes whether the
Entity re-derives the engine leaf, from `XLN_RSCORE_CUTOVER_TRUST_ENGINE`.
The other `process-env` rows are proposal, frame, and account profile flags.
Direct `process.env` / `nodeProcess.env` reads were recorded on `e426837e6`.
`readRuntimeEnv` calls in the Entity and Account state roots
(`XLN_ENTITY_STATE_ROOT_PROFILE`, `XLN_ENTITY_STATE_ROOT_AUDIT`,
`XLN_ACCOUNT_STATE_ROOT_PROFILE`) are the same out-of-track debt: this track
does not edit those files. `isRuntimePerfProfileEnabled` and
`readRuntimePerfSlowMs` inside `entityFrameProfileEnabled`,
`entityFrameSlowMs`, `accountProposalProfileEnabled`, and
`accountProposalSlowMs` are the same class. The empty-catch groups return `undefined` or `null` for malformed bytes or missing
dev-alias/handover board context; they are not Runtime catches.

## Env reads that are not transition violations

Inspected, not debt, because they are outside the transition roots:

- `core/runtime/loop/loop-routing.ts` `INGRESS_PROFILE`
- `core/runtime/workers/account/provider.ts` `TS_WORKER_VALIDATE_POST_DOCS`
- `core/runtime/admit/entity-input-contract.ts` `XLN_ENTITY_INPUT_PROFILE`
- `core/runtime/composition.ts` `readRuntimeFrameObservation` once per `processRuntime`
- `core/runtime/frame/process-profile.ts` keeps `nodeProcess` for `cpuUsage` only.
- `core/runtime/mempool/input-queue.ts` `shouldLogRuntimeInputDebug` reads
  `globalThis.process.env['XLN_RUNTIME_INPUT_DEBUG']`. The queue is outside
  the transition roots. `requireRuntimeMempool` throws `RUNTIME_MEMPOOL_MISSING`
  and paused ingress throws `RUNTIME_INPUT_INGRESS_AFTER_PERSISTENCE_PAUSE`
  as a bare `Error`. Capacity throws `RuntimeMempoolCapacityError`. These are
  queue failures, not sender rejects.

### Pre-existing indirect reads reached from `frame/` (outside Blocker #6)

- `core/runtime/frame/process.ts` `processRuntimeFrameOnce` calls
  `ensureRuntimeConfig` in `core/runtime/replica/environment.ts`. That helper
  reads `XLN_STORAGE_EPOCH_MAX_BYTES`, `XLN_STORAGE_SNAPSHOT_PERIOD_FRAMES`, and
  `XLN_STORAGE_MATERIALIZE_PERIOD_FRAMES` through `readPositiveInteger` and
  `readRuntimeEnv`. The reader sits outside the transition file, so the call
  is not a scanner hit and is not a second profile snapshot.
- `core/runtime/frame/intake/reducer.ts` `applyRuntimeInputPhases` calls
  `installTsAccountWorkerAuthority` in `core/runtime/workers/account/provider.ts`.
  That function reads `XLN_TS_ACCOUNT_WORKERS` and `XLN_HUB_NAME` from
  `globalThis.process` via `Reflect.get`. The body is outside the transition
  roots. `XLN_TS_ACCOUNT_WORKERS=0` keeps the inline TypeScript executor.
