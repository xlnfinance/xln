# XLN External Security Audit Brief

Review the candidate that will run in production. Use local test keys for the
two review packets. Never include private keys, seeds for live wallets, or
customer data in a report. Record the exact output of `git rev-parse HEAD` and
`git status --porcelain`. Release evidence requires a clean tree.

1. [Consensus and Hanko](consensus-hanko-scan.md) covers signed frames, duplicate
   delivery, board authority and signature domains.
2. [Contract governance and entitlement](contract-governance-scan.md) follows
   that authority into the Depository, voting checkpoints and final payouts.

For every row, record the reviewer, UTC date, observed result, relevant files,
test receipt and any unresolved question. Flag unverified rows explicitly.
The [release queue](../../todo.md) tracks the outstanding gates.

## Scope

Review these surfaces first:

- Runtime frame loop, ingress, and durable commit semantics.
- Entity consensus and account consensus proposer/receiver paths.
- Entity/account tx handlers that mutate balances, pulls, swaps, disputes, or J-batches.
- Storage projection, hydration, WAL replay, canonical hash verification, and restore fail-fast behavior.
- JAdapter RPC path from `processBatch` submission to event normalization and runtime ingestion.
- Cross-jurisdiction delayed-clearing route lifecycle and orderbook cleanup.
- Relay/direct transport trust boundaries, including encrypted-only ingress and hub-only direct endpoints.
- Hub lending pools, loan credit-limit effects, repayment followups, and
  no-liquidity terminal behavior.
- Production deploy, health, and release-gate scripts.
- Pay, same-J Swap and Cross-J Swap on EVM and native TRON through both web wallets,
  React at `/ui/` and Svelte at `/app`, including their browser tests.
- User-facing Lending coverage on the same chains and wallets. Trace origination,
  repayment and recovery against the shared Runtime.

Out of scope unless a scoped issue depends on it:

- Editorial product copy and non-production scenario demos.
- BrowserVM simulator internals, except where they could leak into production server/RPC Runtime state.
- Post-launch / cancelled surfaces outside launch scope (`XLNC`, Companies/IPO, Base, Electron/iOS/extension shells, and standalone custody daemons).

## Main Invariants

- Every financial state transition is deterministic and replayable from persisted runtime frames.
- A checkpoint and ordered runtime WAL inputs must restore the canonical runtime state exactly. Divergence stops startup before the loop begins.
- Every externally accepted input is eventually committed, explicitly rejected, deferred with visible reason, or treated as a fatal invariant violation.
- `runtime_input` and plaintext `entity_input` cannot enter runtime state from any network ingress.
- J-events are authenticated validator observations over the canonical event set, and real RPC settlement logs normalize to the same event hash consumed by runtime.
- Jurisdiction identity is stack identity (`chainId` plus depository address), never a text alias.
- Same-J swaps settle exact integer token amounts. A rounded uint16 ratio cannot
  prove a full execution. Cross-J pulls use the verified hash-ladder reveal.
- Anyone may write to the hash-ladder registry. A slot only rises and closes at
  its deadline, so a stranger can neither lower a payout nor halt a Runtime.
- Cross-j routes are written by the route lifecycle only; direct account tx helpers cannot bypass filled-route clearing rules.
- Direct same-chain and direct cross-j swaps are the executable swap surface.
  Multihop is a manual route recommendation only unless a future executable
  runner is explicitly reintroduced and tested.
- Lending no-liquidity is an expected terminal product state, not a protocol
  fatal; lending balance divergence or impossible pool/loan accounting is a
  fatal invariant violation.
- Production storage bypass flags and repair shortcuts are unavailable without explicit dev/test intent.

## Required Commands

The reviewer should run these commands from a clean checkout and include exact versions, commit hash, and logs in the report:

```bash
bun run gate:ci
bun run security:contract-governance
bun run security:consensus-hanko
bun run security:failure-taxonomy
bun run security:delivery-boundary
bun run security:canonical-identity
bun run security:canonical-fill
bun run security:swap-cancel-canonical
bun run test:e2e:coverage
bun run test:rpc-settlement
bun run soak:quick
bun run prod:health
```

Before mainnet approval, also run the full release bar:

```bash
bun run gate:release
bun run soak:release
bun run gate:core
bun run gate:paths
bun run gate:endurance
bun run gate:mainnet
```

The soak release command is deliberately long. `gate:mainnet` is the release
criterion: the core, paths and endurance layers on one clean SHA, including the
one-hour soak ([AGENTS.md](../../AGENTS.md), Mainnet gate layers). These are
operational evidence for restart/load stability, not unit-test substitutes.

## High-Risk Files

- `core/runtime.ts`
- `core/entity/consensus/input/consensus.ts`
- `core/entity/consensus/frame/application.ts`
- `core/account/consensus/index.ts`
- `core/entity/tx/apply.ts`
- `core/entity/tx/j-events.ts`
- `core/entity/tx/handlers/account/index.ts`
- `core/entity/tx/handlers/account-cross-j-followups.ts`
- `core/account/tx/handlers/settlement/pull.ts`
- `core/account/tx/handlers/swap/resolve/index.ts`
- `core/extensions/cross-j/index.ts`
- `core/extensions/cross-j/orderbook.ts`
- `core/node/storage/read/read.ts`
- `core/node/storage/read/projections.ts`
- `core/node/storage/canonical-hash.ts`
- `core/jurisdiction/adapter/rpc-public.ts`
- `core/jurisdiction/adapter/watcher/index.ts`
- `core/jurisdiction/adapter/events/event-observation.ts`
- `core/jurisdiction/adapter/events/history-ingress.ts`
- `core/books/lend/lifecycle.ts`
- `core/types/finance/lending.ts`
- `core/entity/tx/handlers/payments/lending.ts`
- `core/node/api/server/entities/lending.ts`
- `core/node/network/relay/router.ts`
- `core/node/network/p2p/p2p.ts`
- `core/node/network/p2p/direct-runtime-bun.ts`
- `core/node/network/p2p/ws-client.ts`
- `jurisdictions/solidity/Depository.sol`
- `jurisdictions/solidity/DepositoryOps.sol`
- `jurisdictions/solidity/HankoVerifier.sol`
- `jurisdictions/solidity/HashLadderRegistry.sol`
- `jurisdictions/solidity/EntityRegistry.sol`
- `jurisdictions/solidity/Court.sol`
- `jurisdictions/solidity/ClauseEvaluator.sol`

## Known Non-Goals

- Do not require an HSM or external signer to duplicate Runtime policy. Runtime
  is the deterministic RJEA policy-enforcement boundary; duplicating its
  stateful rules in key hardware creates a second policy engine that can drift.
  Optional HSM custody may reduce raw-key extraction risk, but it cannot protect
  against a compromised live Runtime that remains authorized to request
  signatures and is not a mainnet gate.
- Do not propose repair-on-restore or quarantine behavior for production storage corruption. Production should fail closed.
- Do not route cross-jurisdiction control messages through generic public P2P unless a new signed inter-runtime protocol is explicitly designed and reviewed.
- Do not treat "queued" HTTP responses as committed payments.
- Do not report missing executable multihop swaps as a current implementation
  bug without also noting the current product decision: direct swaps execute;
  multihop is advisory/manual only.
- Do not accept BrowserVM-only evidence for J-layer correctness. BrowserVM is a
  dev/demo simulator for now; the public-testnet gate is RPC/anvil only.

## Known Open Mainnet Blockers

- The current one-hour mainnet-preflight soak must complete uninterrupted from a
  clean tree.
- Real mainnet RPC endpoints, operator/tower funding, gas policy, incident
  drills, and alert thresholds must be explicit before uncapped launch.
- Independent external audit is required before real user funds, even when all
  internal gates are green.

## Auditor Deliverables

The final report must include:

- Verdict: `SAFE`, `SAFE-with-caveats`, or `UNSAFE`.
- Findings ordered by severity with file/line references.
- Concrete exploit or failure scenario for each finding.
- The violated invariant and root cause.
- Minimal root fix, not a repair workaround.
- Regression test required for each finding.
- False positives checked.
- Exact commands run and pass/fail status.

The report is not complete if it does not cover storage restore, J-event
authentication, cross-j route lifecycle, network ingress, and Lending.
