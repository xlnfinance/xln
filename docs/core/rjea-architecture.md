# Runtime → Entity → Account → Jurisdiction

[← Index](../readme.md) | [Prev: Clauses & Books](clauses-and-books.md) | [Next: Glossary →](../glossary.md)

**Role:** Canonical implementation cascade and code-ownership reference
**Status:** Live

xln is a hierarchy of deterministic financial state machines. Every layer follows the same transition direction while owning a distinct consensus and commit boundary. The financial model is Jurisdiction → Entity → Account (`J / E / A`); Runtime (`R`) hosts and coordinates `E` and `A` replicas as the execution envelope ([intro.md](../intro.md)).

## Vocabulary

| Layer | Live replica | Committed state | Input | Transaction | Frame | Output |
|---|---|---|---|---|---|---|
| Runtime | `RuntimeReplica` | `RuntimeState` | `RuntimeInput` | `RuntimeTx` | `RuntimeFrame` | `RuntimeOutput` |
| Entity | `EntityReplica` | `EntityState` | `EntityInput` | `EntityTx` | `EntityFrame` | `EntityOutput` |
| Account | `AccountReplica` | `AccountState` | `AccountInput` | `AccountTx` | `AccountFrame` | `AccountOutput` |
| Jurisdiction | `JAdapter` | `JState` | `JInput` | `JTx` | J block | `JEvent` |

The common transition shape is:

```text
(replica, input) → { replica, outputs }
```

- An input controls one machine; transactions inside the input request that machine's state transitions.
- Deterministic outputs bubble to the parent machine.
- Only Runtime converts committed outputs into external effects, and only after the enclosing `RuntimeFrame` is durable in WAL.
- Entity application outputs commit destination Entity plus payload rather than validator topology; Runtime maps them to signer-addressed `EntityInput` values inside the Runtime candidate before WAL commit.
- The shared vocabulary never implies a shared base class or generic reducer across Runtime, Entity, and Account.

## State is not the machine

`*State` holds only deterministic data committed by its frame. `*Replica` is the live container holding committed `*State` plus transient coordination fields (mempools, candidates, precommits, bilateral ACK/resend state, watchdogs, and WAL/socket handles); `*Machine` names transition logic, never a state interface.

```text
RuntimeReplica
  committed: RuntimeState
  mempool: RuntimeInput
  WAL / outbox / lifecycle

EntityReplica
  committed: EntityState
  mempool: EntityTx[]
  candidate / precommits / certificate

AccountReplica
  committed: AccountState
  mempool: AccountTx[]
  candidate / pending ACK / resend metadata
```

## Nested input cascade

```text
RuntimeInput
  ├─ RuntimeTx[]
  ├─ routed EntityInput[] (including certified j_event observations from J-watchers)
  └─ optional JInput[] (jTxs queued toward local J simulator/machine)

EntityInput
  ├─ EntityTx[]
  └─ Entity consensus evidence

EntityTx
  ├─ Entity-owned operation (including certified j_event ingestion)
  ├─ accountInput
  │    └─ child AccountInput
  │         └─ ack | ack_frame | dispute | board_hanko_refresh
  ├─ J-event Account follow-up
  │    ├─ AccountSettled → updates Entity J-reserve + queues bilateral j_event_claim
  │    └─ DisputeStarted / DisputeFinalized → applies unilateral external_finality inside Account
  └─ financial intent
       └─ produces AccountTx[] locally for a future AccountFrame
```

The Account wire entrypoint is one discriminated union (`ack_frame` with an optional `ack` is the sole proposal-carrying variant):

```typescript
type AccountInput =
  | { kind: 'ack' /* acknowledgement (wire tag 1) */ }
  | { kind: 'ack_frame' /* optional ACK first, then proposal (wire tag 0) */ }
  | { kind: 'dispute' /* dispute Hanko */ }
  | { kind: 'board_hanko_refresh' /* certified board refresh */ };
```

Every branch enters `applyAccountInput`. Local `AccountTx[]` admission and jurisdiction finality use the same transition without serializing as an `EntityTx.accountInput`.

## Commit models

### Runtime

Runtime has one writer and no external proposer consensus. It snapshots one mempool, executes three ordered frame stages, and commits at WAL:

```mermaid
flowchart LR
  S1["Stage 1: Inbound AccountInputs<br/>Materialize committed AccountState<br/>into EntityCandidate"] --> S2["Stage 2: Entity Books<br/>Paybook · Orderbook · Lendbook<br/>by canonical shards"]
  S2 --> S3["Stage 3: Local AccountTx[]<br/>+ Outbound Proposals across<br/>4,096 Shards (Input-Slot JOIN)"]
  S3 --> WAL["WAL Commit<br/>Path-keyed durable checkpoint<br/>+ flat Outbox"]
  WAL --> IO["External Effects<br/>P2P / Relay dispatch<br/>+ J RPC submission"]
```

| Crash boundary (`core/node/storage/commit/commit.ts`) | Durable state | Recovery action |
|---|---|---|
| Before WAL commit | Candidate not durable | Discard candidate or halt/reload by error class; emit no network or J effects |
| After WAL commit | Frame finalized | Restore durable head and republish outbox (Account duplicate detection suppresses re-apply) |
| Ambiguous commit outcome | Indeterminate | Fail-stop with diagnostic evidence; inspect durable head before restart |

Session MAC, encryption, and envelope signatures authenticate transport delivery only. They do not replace Hanko, `AccountState` roots, or bilateral ACK; `core/node/network/p2p/ws-protocol.ts` forbids transport receipts from closing a financial outbox.

### Entity

The proposer executes a candidate without replacing committed `EntityState`. Validators replay the transactions and sign the frame and secondary hash manifest; the candidate installs after certification. Single-signer Entity uses the same pipeline with a local certificate.

### Account

Account is bilateral for off-chain proposals and cooperative `AccountSettled` claims: a proposer builds an `AccountFrame` from local `AccountTx[]`, and the counterparty replays and validates it (`AccountSettled` updates each Entity's J-reserve at once and activates `j_event_claim` when both observations match). For `DisputeStarted` and `DisputeFinalized` (`core/account/settlement/j-finality.ts`), Entity routes `external_finality` unilaterally into Account so a counterparty cannot stall an on-chain freeze or exit by withholding an ACK.

An `AccountInput` may acknowledge one frame and propose the next frame in the same message; the ACK and proposal bind different state epochs and retain separate commitments.

## Determinism and performance

```text
(previous machine, input) → byte-identical next machine and outputs
```

- Use controlled frame timestamps, never wall-clock time, inside state transitions.
- Preserve input and transaction order; sort only where protocol rules require it (`Left < Right`, ascending token IDs).
- Never read live contracts or RPC inside reducers; authenticated events enter through inputs.
- Clone only touched candidate or child state; a frame touching one Account must not clone unrelated replicas.
- Rejoin Stage-3 worker outputs across the `4,096` logical Account shards by original input-slot position, never worker completion time.
- Bind `AccountState` to `(Left < Right)` and `(chainId, depositoryAddress)` rather than ticker strings; `core/account/commitment/state-root.ts` uses flat digests for small full-section checks and `keccak` Merkle trees where inclusion proofs are required.
- Verify crash recovery via $\operatorname{recover}(\text{graph}[M], \text{acceptedInputs}[M+1 \dots H]) = \text{live}[H]$ across per-frame Runtime/Entity/Account roots and ordered event/effect/outbox digests.

## Financial terms

See [glossary.md](../glossary.md) for the canonical definitions of `Account`, `Clause`, `Book`, `J-modules`, and `Runtime`.

## Folder ownership

- `core/runtime/`: Runtime machine, WAL boundary, and output planning.
- `core/entity/`: Entity transactions, candidate execution, and validator consensus.
- `core/account/`: Account transactions, bilateral consensus, Clauses, and financial state roots.
- `core/books/`: Financial books (`pay/`, `swap/`, `lend/`) shared by Entity coordination and Account Clause math.
- `core/jurisdiction/machine/`: Pure Jurisdiction state machine and event normalization.
- `core/node/`: Host I/O layer (`api/`, `network/`, `orchestrator/`, `storage/`, `watchtower/`), outside state-machine transitions.
- `jurisdictions/solidity/`: On-chain Jurisdiction Solidity modules.
- `ui/` and `frontend/`: the wallet (`/ui/`) and the site with the network observer (`/app?observer=1`).
- `core/qa/`: Replay, harness, and diagnostic utilities outside state-machine folders.

Bilateral Account value moves only through Account transaction handlers; direct J-reserve movements execute in `Depository.sol` via certified Entity J-batches. Entity authorizes and routes; Runtime orchestrates and persists.
