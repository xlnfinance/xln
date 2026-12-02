# Core audit, 2026-11-14

Four read-only passes at `da08764cc`: bilateral Account consensus, TypeScript against Solidity
settlement, Runtime halts and effect ordering, repository consistency. Each row was checked
against the code; "reproduced" means a test demonstrates it.

## Fixed and landed

| Finding | Fix | Test |
|---|---|---|
| A peer could halt a Runtime by sending back our committed head with its own ACK Hanko while our successor was pending (untyped `DUPLICATE_ACK_CURRENT_FRAME_HANKO_INVALID`). | `4d59c8901`: typed `ACCOUNT_INPUT_FRAME_HANKO_INVALID` reject. | `core/__tests__/security/policy/peer-own-head-replay.test.ts` (red without the fix) |
| Dispute-proof replay after finalization: a pre-dispute proof with a higher nonce was settled a second time against the emptied account ([evidence](../dispute-replay-20261114/readme.md)). | `4a10c6973`: finalization moves the Account nonce to the next dispute epoch, mirrored in TS and Rust. | `jurisdictions/test/dispute/Depository-part-2.ts`, "a pre-dispute proof with a higher nonce cannot be settled a second time after finalization" |
| A hub restarted from a checkpoint halted on its first swap offer: the canonical J replica snapshot dropped `tokenRegistry`, which same-J matching reads (regression from `3cd8c5380`). | `4280df1eb`: the snapshot and its schema keep the registry. | `core/__tests__/jurisdiction/history/jreplica-token-registry-snapshot.test.ts` |


## Decided and verified (2026-12-02)

- **Beneficiary HTLC timeout**: fixed in `f6717b93c` (`core/account/consensus/dispute/deadline-policy.ts`,
  `core/account/tx/handlers/htlc/resolve.ts`, `rscore/crates/engine/src/consensus/incoming/deadline.rs`);
  preflight now rejects `reason: 'timeout'` before local/frame expiry instead of opening a dispute.
- **HTLC expiry by J height**: aligned TS (`core/account/htlc-deadline.ts`, `deadline-policy.ts`,
  `core/entity/scheduler/derived-deadlines.ts`) and Rust (`deadline.rs`, `htlc/transition.rs`,
  `resident_consensus.rs`) to enforce `timelock` (`revealedUntilTimestamp`) only, matching
  `DeltaTransformer.applyPayment` with zero Solidity edits. Verified by
  `jurisdictions/test/dispute/DeltaTransformerParity.test.ts` and `fixpay-safety.test.ts`.
- **Swap fill in a dispute without cooperative `outCapacity`**: owner decision (2026-12-02) keeps
  `DeltaTransformer.applySwap` unchanged (no `frozen-core` churn). Verified by
  `jurisdictions/test/dispute/DeltaTransformerParity.test.ts`: a 100% taker fill transfers the
  maker's give-side collateral and records exact unpaid want-side shortfall as FIFO debt matching
  `deriveDisputeTokenFinalization`.
- **`registerServerJurisdiction` token registry**: fixed in `f6717b93c` (`core/api/server/index.ts`,
  `core/runtime/j-submit/jurisdiction-import.ts`).
- **Early savings exit pays more through a dispute than cooperatively** (principal plus pro-rata
  interest against principal only). Documented as intended in `lending-covenant.ts`.
- **Remote intra-runtime cross-J `runtimeOutput` DoS / spoof (`registerCrossJurisdictionSwap`,
  `admitCrossJurisdictionBookOrder`, and all other 10 intra-runtime cross-J EntityTxs)**:
  confirmed and fixed in `core/runtime/delivery/topology/entity-routing.ts` (`d8aea32a9` plus
  follow-up covering every non-`prepareCrossJurisdictionSwap` `isCrossJurisdictionIntraRuntimeTx`
  including `crossJurisdictionForceSiblingDispute`, `removeCrossJurisdictionBookOrder`,
  `crossJurisdictionFillNotice`, `crossPullClose`). Regressions in
  `core/__tests__/runtime/transport/runtime-output-routing.test.ts`.
- **`cross_pull_lock` Account-layer route binding**: confirmed and fixed in TS
  (`core/extensions/cross-j/pull-binding.ts`) and Rust (`rscore/crates/engine/src/cross_j_route.rs`);
  both legs enforce strict non-throwing `tokenId`, positive `amount`, distinct endpoints, and
  payer-direction `signedAmount` against the canonical route. Regressions in
  `core/__tests__/cross-j/swap/cross-jurisdiction-security.test.ts` and
  `rscore/crates/engine/src/tx/handlers/cross_j.rs`.
- **Post-commit dispatch skipping frame reject policy**: confirmed and fixed in
  `core/runtime/frame/process.ts` (`d8aea32a9`; post-commit throw runs `applyRejectedIngressPolicy`
  for the committed frame before rethrowing). Regression in
  `core/__tests__/entity/consensus/leadership/entity-proposal-runtime-isolation.test.ts`.
- **Settlement Hanko nonce validation against local cursors**
  (`core/account/tx/handlers/settlement/transition.ts`): verified safe. Stale incoming settlement
  Hankos (`suppliedNonce < requiredNonce`, `basis: 'account'`) are caught by
  `isRefreshableStaleIncomingSettlementHanko` (`core/account/consensus/index.ts`) and rejected with
  typed `ACCOUNT_INPUT_FRAME_STALE_SETTLEMENT_HANKO` for refresh without halting; once the first
  Hanko commits into `workspace.nonceAtSign`, both peers validate strictly against
  `workspace.nonceAtSign` (`basis: 'workspace'`), and `hanko.ts` rejects `MAX_SAFE_INTEGER`
  exhaustion before storage.

## Leads not yet verified

- **The token registry is frozen at import time**: tokens listed afterwards are zero-fill cancelled.
- **Swap dispute rounding** floors both legs at 1/65535 and charges no taker fee.

## Consistency, still open

- `tools/xln1000/axes/canonical.ts` and `journeys.ts` label Svelte and Rust frozen, count only
  React specs, and point at a moved scenario (`core/scenarios/payments/lock-ahb.ts`). Manifests are
  owner-only.
- `core/runtime/config/account-execution.ts` rejects `XLN_HLT_ENGINE=rust` as retired.
- Token id 1 is typed `USDT` in `core/jurisdiction/gossip/announcement.ts` and the stack manager;
  the catalog has id 1 = USDC.
- `ui/package.json` and `rscore/Cargo.toml` are 0.1.0 while `VERSION` is 0.1.31.
- Fee and price formulas duplicated in the wallets: `ui/src/runtime/financial/manage.ts`
  (`collateralFee`), two hop-fee formulas in `frontend/src/lib/components/Entity/`, and
  `swap-order-math.ts` constants.
- `docs/wal.md` describes a storage API and config keys that do not exist;
  `docs/consensus-invariants.md` names `processAccountTx` and `account-consensus.ts`.
- 55 lines in 26 files still state the mission as 51% of world GDP.
