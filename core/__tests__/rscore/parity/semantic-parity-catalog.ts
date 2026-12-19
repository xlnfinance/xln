import type { AccountTx } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';

type SemanticEvidence =
  | Readonly<{
      semanticEvidence: 'covered';
      evidence: readonly [string, ...string[]];
    }>
  | Readonly<{
      semanticEvidence: 'refused-native';
      evidence: readonly [string, ...string[]];
    }>
  | Readonly<{
      semanticEvidence: 'missing';
    }>;

export type AccountTxSemanticCatalogEntry<K extends AccountTx['type'] = AccountTx['type']> = Readonly<{
  layer: 'account';
  type: K;
  productionPath: string;
}> & SemanticEvidence;

export type EntityTxSemanticCatalogEntry<K extends EntityTx['type'] = EntityTx['type']> = Readonly<{
  layer: 'entity';
  type: K;
  productionPath: string;
}> & SemanticEvidence;

const covered = <K extends AccountTx['type']>(
  layer: 'account',
  type: K,
  productionPath: string,
  evidence: readonly [string, ...string[]],
): AccountTxSemanticCatalogEntry<K> => ({
  layer,
  type,
  productionPath,
  semanticEvidence: 'covered',
  evidence,
});

const coveredEntity = <K extends EntityTx['type']>(
  type: K,
  productionPath: string,
  evidence: readonly [string, ...string[]],
): EntityTxSemanticCatalogEntry<K> => ({
  layer: 'entity', type, productionPath, semanticEvidence: 'covered', evidence,
});

const refusedNativeEntity = <K extends EntityTx['type']>(
  type: K,
  productionPath: string,
  evidence: readonly [string, ...string[]],
): EntityTxSemanticCatalogEntry<K> => ({
  layer: 'entity', type, productionPath, semanticEvidence: 'refused-native', evidence,
});

const ACCOUNT_BALANCE_EVIDENCE = [
  'rscore/crates/engine/tests/monetary/balance_parity.rs',
] as const;
const ACCOUNT_HTLC_EVIDENCE = [
  'rscore/crates/engine/tests/htlc_parity.rs',
] as const;
const ACCOUNT_CREDIT_REQUEST_EVIDENCE = [
  'core/__tests__/rscore/parity/account/credit-request.test.ts',
  'rscore/crates/engine/tests/monetary/credit_request.rs',
  'rscore/fixtures/account-semantics/credit-request-v1.json',
] as const;
const ENTITY_CREDIT_REQUEST_EVIDENCE = [
  'core/__tests__/payments/invariants/credit-request.test.ts',
  'rscore/crates/entity-kernel/src/local_financial/payments/credit_request.rs',
  'rscore/crates/entity-kernel/src/account/credit_request.rs',
] as const;
const ACCOUNT_CROSS_J_EVIDENCE = [
  'core/__tests__/rscore/parity/account-cross-j-semantic-parity.test.ts',
  'rscore/crates/runtime/tests/account_cross_j_semantic_parity.rs',
  'rscore/fixtures/account-semantics/cross-j-v1.json',
] as const;
const ACCOUNT_REBALANCE_SETTLEMENT_EVIDENCE = [
  'core/__tests__/rscore/parity/account-rebalance-settlement-semantic-parity.test.ts',
  'rscore/crates/runtime/tests/account_rebalance_settlement_semantic_parity.rs',
  'rscore/fixtures/account-semantics/rebalance-settlement-v1.json',
] as const;
const ACCOUNT_J_EVENT_EVIDENCE = [
  'rscore/crates/engine/tests/j_event_claim_parity.rs',
] as const;
const CROSS_J_OPENING_LIFECYCLE_EVIDENCE = [
  'core/__tests__/rscore/parity/cross-j-opening-lifecycle.test.ts',
  'rscore/crates/runtime/src/machine/tests/cross_j_lifecycle_fixture.rs',
  'rscore/fixtures/cross-j-opening/lifecycle-v1.json',
  'rscore/fixtures/cross-j-opening/contested-v1.json',
  'rscore/fixtures/cross-j-opening/j-range-v1.json',
] as const;
const CROSS_J_ENTITY_KINDS_EVIDENCE = [
  'core/__tests__/rscore/parity/cross-j-opening-lifecycle.test.ts',
  'rscore/crates/entity-kernel/src/cross_j/group_d_parity.rs',
  'rscore/crates/entity-kernel/src/cross_j/group_d_parity/refusals.rs',
  'rscore/fixtures/cross-j-entity-kinds/group-d-v1.json',
  'rscore/fixtures/cross-j-entity-kinds/refusals-v1.json',
] as const;
const ENTITY_SAME_J_FINANCIAL_EVIDENCE = [
  'core/__tests__/rscore/parity/entity-same-j-financial-semantic-parity.test.ts',
  'rscore/crates/entity-kernel/src/local_financial/semantic_parity/same_j_semantic_parity.rs',
  'rscore/fixtures/entity-kernel/same-j-financial-v1.json',
] as const;
const ENTITY_ROUTING_SEMANTIC_EVIDENCE = [
  'core/__tests__/rscore/parity/entity-routing-semantic-parity.test.ts',
  'rscore/crates/entity-kernel/tests/entity_routing_semantic_parity.rs',
  'rscore/crates/entity-kernel/src/local_financial/semantic_parity/routing_semantic_parity.rs',
  'rscore/fixtures/entity-routing-semantics/parity-v1.json',
] as const;
const ENTITY_CONTROL_SEMANTIC_EVIDENCE = [
  'rscore/fixtures/entity-control-semantics/generate.ts',
  'rscore/crates/entity-kernel/tests/entity_control_semantic_parity.rs',
  'rscore/fixtures/entity-control-semantics/group-b-v1.json',
] as const;
const ENTITY_SETTLEMENT_SEMANTIC_EVIDENCE = [
  'rscore/fixtures/entity-settlement/generate.ts',
  'rscore/crates/entity-kernel/src/local_financial/semantic_parity/settlement_semantic_parity.rs',
  'rscore/fixtures/entity-settlement/settlement-v1.json',
] as const;
const MIXED_REPLAY_EVIDENCE = [
  'core/scripts/operations/hlt/replay/authority-evidence.ts',
  'core/scripts/operations/hlt/replay/commands/run-mixed-ts-rust-parity.ts',
] as const;
const ACCOUNT_SWAP_OFFER_EVIDENCE = [
  ...MIXED_REPLAY_EVIDENCE,
  'core/__tests__/account/transactions/account-swap-offer-id.test.ts',
  'rscore/crates/engine/tests/monetary/swap_offer_id.rs',
  'rscore/fixtures/account-semantics/swap-offer-id-v1.json',
] as const;

/**
 * Semantic parity inventory, in exact canonical AccountTx catalog order.
 * `covered` is deliberately narrower than codec support: it requires an
 * existing Rust execution assertion against an explicit TypeScript semantic
 * result. Wire vectors alone never advance this status.
 */
export const ACCOUNT_TX_SEMANTIC_CATALOG = [
  covered('account', 'direct_payment', 'core/account/tx/handlers/balance/direct-payment.ts', ACCOUNT_BALANCE_EVIDENCE),
  { layer: 'account', type: 'lending_fund', productionPath: 'core/account/tx/handlers/balance/lending.ts', semanticEvidence: 'covered', evidence: ['rscore/crates/engine/tests/lending_parity.rs', 'core/__tests__/rscore/parity/lending/complete.test.ts', 'rscore/fixtures/account-semantics/lending-edges.ts'] },
  { layer: 'account', type: 'lending_rate', productionPath: 'core/account/tx/handlers/balance/lending.ts', semanticEvidence: 'covered', evidence: ['rscore/crates/engine/tests/lending_parity.rs', 'core/__tests__/rscore/parity/lending/complete.test.ts', 'rscore/fixtures/account-semantics/lending-edges.ts'] },
  { layer: 'account', type: 'lending_borrow_request', productionPath: 'core/account/tx/handlers/balance/lending.ts', semanticEvidence: 'covered', evidence: ['rscore/crates/engine/tests/lending_parity.rs', 'core/__tests__/rscore/parity/lending/complete.test.ts', 'rscore/fixtures/account-semantics/lending-edges.ts'] },
  { layer: 'account', type: 'lending_repay', productionPath: 'core/account/tx/handlers/balance/lending.ts', semanticEvidence: 'covered', evidence: ['rscore/crates/engine/tests/lending_parity.rs', 'core/__tests__/rscore/parity/lending/complete.test.ts', 'rscore/fixtures/account-semantics/lending-edges.ts'] },
  { layer: 'account', type: 'lending_disburse', productionPath: 'core/account/tx/handlers/balance/lending.ts', semanticEvidence: 'covered', evidence: ['rscore/crates/engine/tests/lending_parity.rs', 'core/__tests__/rscore/parity/lending/complete.test.ts', 'rscore/fixtures/account-semantics/lending-edges.ts'] },
  { layer: 'account', type: 'lending_close_request', productionPath: 'core/account/tx/handlers/balance/lending.ts', semanticEvidence: 'covered', evidence: ['rscore/crates/engine/tests/lending_parity.rs', 'core/__tests__/rscore/parity/lending/complete.test.ts', 'rscore/fixtures/account-semantics/lending-edges.ts'] },
  { layer: 'account', type: 'lending_close_payout', productionPath: 'core/account/tx/handlers/balance/lending.ts', semanticEvidence: 'covered', evidence: ['rscore/crates/engine/tests/lending_parity.rs', 'core/__tests__/rscore/parity/lending/complete.test.ts', 'rscore/fixtures/account-semantics/lending-edges.ts'] },
  covered('account', 'add_delta', 'core/account/tx/handlers/balance/add-delta.ts', ACCOUNT_BALANCE_EVIDENCE),
  covered('account', 'set_credit_limit', 'core/account/tx/handlers/balance/set-credit-limit.ts', ACCOUNT_BALANCE_EVIDENCE),
  covered('account', 'credit_request', 'core/account/tx/handlers/balance/credit-request.ts', ACCOUNT_CREDIT_REQUEST_EVIDENCE),
  covered(
    'account',
    'request_collateral',
    'core/account/tx/handlers/rebalance/request-collateral.ts',
    ACCOUNT_REBALANCE_SETTLEMENT_EVIDENCE,
  ),
  covered('account', 'rebalance_refund', 'core/account/tx/handlers/rebalance/refund.ts', ACCOUNT_REBALANCE_SETTLEMENT_EVIDENCE),
  covered('account', 'rebalance_policy', 'core/account/tx/handlers/rebalance/policy.ts', MIXED_REPLAY_EVIDENCE),
  covered('account', 'htlc_lock', 'core/account/tx/handlers/htlc/lock.ts', ACCOUNT_HTLC_EVIDENCE),
  covered('account', 'htlc_resolve', 'core/account/tx/handlers/htlc/resolve.ts', ACCOUNT_HTLC_EVIDENCE),
  covered('account', 'cross_pull_lock', 'core/account/tx/handlers/settlement/pull.ts', ACCOUNT_CROSS_J_EVIDENCE),
  covered('account', 'cross_pull_close', 'core/account/tx/handlers/settlement/pull.ts', ACCOUNT_CROSS_J_EVIDENCE),
  covered('account', 'swap_offer', 'core/account/tx/handlers/swap/offer/index.ts', ACCOUNT_SWAP_OFFER_EVIDENCE),
  covered('account', 'swap_cancel_request', 'core/account/tx/handlers/swap/lifecycle/cancel.ts', MIXED_REPLAY_EVIDENCE),
  covered('account', 'swap_resolve', 'core/account/tx/handlers/swap/resolve/index.ts', MIXED_REPLAY_EVIDENCE),
  covered('account', 'settle_transition', 'core/account/tx/handlers/settlement/transition.ts', ACCOUNT_REBALANCE_SETTLEMENT_EVIDENCE),
  covered('account', 'j_event_claim', 'core/account/tx/handlers/j-events/claim.ts', ACCOUNT_J_EVENT_EVIDENCE),
] as const satisfies readonly AccountTxSemanticCatalogEntry[];

/** Semantic parity inventory, in exact canonical EntityTx catalog order. */
export const ENTITY_TX_SEMANTIC_CATALOG = [
  coveredEntity('accountInput', 'core/entity/tx/handlers/account/index.ts', MIXED_REPLAY_EVIDENCE),
  coveredEntity('admitCrossJurisdictionBookOrder', 'core/entity/tx/handlers/cross-j/book-order.ts', CROSS_J_OPENING_LIFECYCLE_EVIDENCE),
  coveredEntity('boardHandover', 'core/entity/tx/handlers/board-handover.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
  coveredEntity('chat', 'core/entity/tx/handlers/system/basic.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
  coveredEntity('chatMessage', 'core/entity/tx/handlers/system/basic.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
  coveredEntity('crossJurisdictionBookOrderRemoved', 'core/entity/tx/handlers/cross-j/book-order.ts', CROSS_J_ENTITY_KINDS_EVIDENCE),
  coveredEntity('crossJurisdictionFillNotice', 'core/entity/tx/handlers/cross-j/fill.ts', CROSS_J_ENTITY_KINDS_EVIDENCE),
  coveredEntity('crossJurisdictionForceSiblingDispute', 'core/entity/tx/handlers/cross-j/force-sibling-dispute.ts', CROSS_J_ENTITY_KINDS_EVIDENCE),
  coveredEntity('crossJurisdictionSalvage', 'core/entity/tx/handlers/cross-j/salvage.ts', CROSS_J_ENTITY_KINDS_EVIDENCE),
  coveredEntity('crossPullClose', 'core/entity/tx/handlers/payments/pull.ts', CROSS_J_ENTITY_KINDS_EVIDENCE),
  coveredEntity('directPayment', 'core/entity/tx/handlers/payments/direct-payment.ts', MIXED_REPLAY_EVIDENCE),
  coveredEntity('disputeFinalize', 'core/entity/tx/handlers/dispute/index.ts', MIXED_REPLAY_EVIDENCE),
  coveredEntity('disputeStart', 'core/entity/tx/handlers/dispute/index.ts', ENTITY_SETTLEMENT_SEMANTIC_EVIDENCE),
  coveredEntity('e2r', 'core/entity/tx/handlers/j-batch/e2r.ts', ENTITY_ROUTING_SEMANTIC_EVIDENCE),
  coveredEntity('entityCommand', 'core/entity/consensus/frame/application.ts#applyNestedEntityTx', CROSS_J_OPENING_LIFECYCLE_EVIDENCE),
  coveredEntity('entityRegistryActivateBoard', 'core/entity/tx/handlers/control-board-proposal.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
  coveredEntity('entityRegistryCancelAction', 'core/entity/tx/handlers/entity-registry-action.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
  coveredEntity('entityRegistryProposeControlBoard', 'core/entity/tx/handlers/control-board-proposal.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
  coveredEntity('entityRegistryReleaseControlShares', 'core/entity/tx/handlers/entity-registry-action.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
  coveredEntity('entityRegistryTransfer', 'core/entity/tx/handlers/entity-registry-action.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
  coveredEntity('extendCredit', 'core/entity/tx/handlers/account/lifecycle/admin.ts', MIXED_REPLAY_EVIDENCE),
  coveredEntity('htlcPayment', 'core/entity/tx/handlers/htlc/payment.ts', ENTITY_SAME_J_FINANCIAL_EVIDENCE),
  coveredEntity('initOrderbookExt', 'core/entity/tx/handlers/system/basic.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
  coveredEntity('j_abort_sent_batch', 'core/entity/tx/handlers/j-batch/j-abort-sent-batch.ts', ENTITY_ROUTING_SEMANTIC_EVIDENCE),
  // Signed Entity transition only. Native cold import is a separate capability.
  coveredEntity('j_anchor', 'core/entity/tx/j-anchor/j-anchor-finality.ts#applyJAnchor', [
    'core/__tests__/rscore/parity/jurisdiction/j-anchor.test.ts',
    'rscore/fixtures/j-anchor/generate.ts',
    'rscore/fixtures/j-anchor/parity-v1.json',
    'rscore/crates/runtime/tests/j_anchor_semantic_parity.rs',
  ]),
  coveredEntity('j_broadcast', 'core/entity/tx/handlers/j-batch/j-broadcast.ts', MIXED_REPLAY_EVIDENCE),
  coveredEntity('j_clear_batch', 'core/entity/tx/handlers/j-batch/j-clear-batch.ts', ENTITY_ROUTING_SEMANTIC_EVIDENCE),
  coveredEntity('j_event', 'core/entity/tx/apply.ts#handleJEventEntityTx', ENTITY_ROUTING_SEMANTIC_EVIDENCE),
  coveredEntity('j_rebroadcast', 'core/entity/tx/handlers/j-batch/j-rebroadcast.ts', ENTITY_ROUTING_SEMANTIC_EVIDENCE),
  coveredEntity('lendingApprove', 'core/entity/tx/handlers/payments/lending.ts', ['rscore/crates/entity-kernel/src/lendbook/tests.rs', 'rscore/crates/entity-kernel/src/local_financial/semantic_parity/same_j_semantic_parity.rs', 'core/__tests__/rscore/parity/lending/complete.test.ts']),
  coveredEntity('lendingBorrow', 'core/entity/tx/handlers/payments/lending.ts', ['rscore/crates/entity-kernel/src/lendbook/tests.rs', 'rscore/crates/entity-kernel/src/local_financial/semantic_parity/same_j_semantic_parity.rs', 'core/__tests__/rscore/parity/lending/complete.test.ts']),
  coveredEntity('lendingClosePosition', 'core/entity/tx/handlers/payments/lending.ts', ['rscore/crates/entity-kernel/src/lendbook/tests.rs', 'rscore/crates/entity-kernel/src/local_financial/semantic_parity/same_j_semantic_parity.rs', 'core/__tests__/rscore/parity/lending/complete.test.ts']),
  coveredEntity('lendingOffer', 'core/entity/tx/handlers/payments/lending.ts', ['rscore/crates/entity-kernel/src/lendbook/tests.rs', 'rscore/crates/entity-kernel/src/local_financial/semantic_parity/same_j_semantic_parity.rs', 'core/__tests__/rscore/parity/lending/complete.test.ts']),
  coveredEntity('lendingRepay', 'core/entity/tx/handlers/payments/lending.ts', ['rscore/crates/entity-kernel/src/lendbook/tests.rs', 'rscore/crates/entity-kernel/src/local_financial/semantic_parity/same_j_semantic_parity.rs', 'core/__tests__/rscore/parity/lending/complete.test.ts']),
  coveredEntity('lendingSetTerms', 'core/entity/tx/handlers/payments/lending.ts', ['rscore/crates/entity-kernel/src/lendbook/tests.rs', 'rscore/crates/entity-kernel/src/local_financial/semantic_parity/same_j_semantic_parity.rs', 'core/__tests__/rscore/parity/lending/complete.test.ts']),
  coveredEntity('mintReserves', 'core/entity/tx/handlers/j-batch/mint-reserves.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
  coveredEntity('openAccount', 'core/entity/tx/handlers/account/lifecycle/open-account.ts', ENTITY_SAME_J_FINANCIAL_EVIDENCE),
  coveredEntity('orderbookSweepCrossJurisdiction', 'core/entity/tx/handlers/cross-j/sweep.ts', CROSS_J_ENTITY_KINDS_EVIDENCE),
  coveredEntity('placeSwapOffer', 'core/entity/tx/handlers/payments/swap-requests.ts', ENTITY_SAME_J_FINANCIAL_EVIDENCE),
  coveredEntity('prepareCrossJurisdictionSwap', 'core/entity/tx/handlers/cross-j/setup.ts', CROSS_J_ENTITY_KINDS_EVIDENCE),
  coveredEntity('prepareDispute', 'core/entity/tx/handlers/dispute/index.ts', MIXED_REPLAY_EVIDENCE),
  coveredEntity('processHtlcTimeouts', 'core/entity/tx/handlers/htlc/direct.ts', ENTITY_ROUTING_SEMANTIC_EVIDENCE),
  coveredEntity('profile-update', 'core/entity/tx/handlers/system/basic.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
  coveredEntity('propose', 'core/entity/tx/handlers/system/basic.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
  coveredEntity('proposeAccountsNow', 'core/entity/tx/handlers/account/propose-accounts-now.ts', ['rscore/crates/entity-kernel/tests/resident_entity.rs', 'rscore/crates/runtime/tests/propose_accounts_now_admission.rs']),
  coveredEntity('proposeCancelSwap', 'core/entity/tx/handlers/payments/swap-requests.ts', ENTITY_SAME_J_FINANCIAL_EVIDENCE),
  coveredEntity('r2c', 'core/entity/tx/handlers/j-batch/r2c.ts', ENTITY_ROUTING_SEMANTIC_EVIDENCE),
  coveredEntity('r2e', 'core/entity/tx/handlers/j-batch/r2e.ts', ENTITY_ROUTING_SEMANTIC_EVIDENCE),
  coveredEntity('r2r', 'core/entity/tx/handlers/j-batch/r2r.ts', ENTITY_ROUTING_SEMANTIC_EVIDENCE),
  coveredEntity('registerCrossJurisdictionSwap', 'core/entity/tx/handlers/cross-j/setup.ts', CROSS_J_OPENING_LIFECYCLE_EVIDENCE),
  coveredEntity('removeCrossJurisdictionBookOrder', 'core/entity/tx/handlers/cross-j/book-order.ts', CROSS_J_ENTITY_KINDS_EVIDENCE),
  coveredEntity('requestCollateral', 'core/entity/tx/handlers/account/lifecycle/admin.ts', ENTITY_SAME_J_FINANCIAL_EVIDENCE),
  coveredEntity('requestCredit', 'core/entity/tx/handlers/account/credit-request.ts', ENTITY_CREDIT_REQUEST_EVIDENCE),
  coveredEntity('requestCrossJurisdictionClear', 'core/entity/tx/handlers/cross-j/clear.ts', CROSS_J_ENTITY_KINDS_EVIDENCE),
  coveredEntity('materializeCrossJurisdictionClear', 'core/entity/tx/handlers/cross-j/clear.ts', CROSS_J_ENTITY_KINDS_EVIDENCE),
  coveredEntity('materializeCrossJurisdictionSwap', 'core/entity/tx/handlers/cross-j/setup.ts', CROSS_J_OPENING_LIFECYCLE_EVIDENCE),
  coveredEntity('resolveHtlcLock', 'core/entity/tx/handlers/htlc/direct.ts', ENTITY_SAME_J_FINANCIAL_EVIDENCE),
  coveredEntity('runtimeOutput', 'core/entity/consensus/frame/application.ts#applyRuntimeOutput', ENTITY_ROUTING_SEMANTIC_EVIDENCE),
  coveredEntity('scheduledWake', 'core/entity/tx/handlers/system/scheduled-wake.ts', MIXED_REPLAY_EVIDENCE),
  refusedNativeEntity('setAccountCreditPolicy', 'core/entity/tx/handlers/account/lifecycle/admin.ts', ['rscore/crates/runtime/tests/entity_tx_wire_vectors.rs', 'rscore/crates/runtime/src/checkpoint/entity_checkpoint.rs', 'core/__tests__/account/credit-policy/usd-credit-policy.test.ts']),
  coveredEntity('setHubConfig', 'core/entity/tx/handlers/account/lifecycle/admin.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
  coveredEntity('setRebalancePolicy', 'core/entity/tx/handlers/account/lifecycle/admin.ts', ENTITY_SAME_J_FINANCIAL_EVIDENCE),
  coveredEntity('settle_approve', 'core/entity/tx/handlers/payments/settle.ts', ENTITY_SETTLEMENT_SEMANTIC_EVIDENCE),
  coveredEntity('settle_execute', 'core/entity/tx/handlers/payments/settle.ts', ENTITY_SETTLEMENT_SEMANTIC_EVIDENCE),
  coveredEntity('settle_propose', 'core/entity/tx/handlers/payments/settle.ts', ENTITY_SETTLEMENT_SEMANTIC_EVIDENCE),
  coveredEntity('settle_reject', 'core/entity/tx/handlers/payments/settle.ts', ENTITY_SETTLEMENT_SEMANTIC_EVIDENCE),
  coveredEntity('settle_update', 'core/entity/tx/handlers/payments/settle.ts', ENTITY_SETTLEMENT_SEMANTIC_EVIDENCE),
  coveredEntity('vote', 'core/entity/tx/handlers/system/basic.ts', ENTITY_CONTROL_SEMANTIC_EVIDENCE),
] as const satisfies readonly EntityTxSemanticCatalogEntry[];

type AccountCatalogType = (typeof ACCOUNT_TX_SEMANTIC_CATALOG)[number]['type'];
type EntityCatalogType = (typeof ENTITY_TX_SEMANTIC_CATALOG)[number]['type'];
type MissingAccountType = Exclude<AccountTx['type'], AccountCatalogType>;
type ExtraAccountType = Exclude<AccountCatalogType, AccountTx['type']>;
type MissingEntityType = Exclude<EntityTx['type'], EntityCatalogType>;
type ExtraEntityType = Exclude<EntityCatalogType, EntityTx['type']>;
const SEMANTIC_CATALOG_TYPES_ARE_EXHAUSTIVE:
  MissingAccountType extends never
    ? ExtraAccountType extends never
      ? MissingEntityType extends never
        ? ExtraEntityType extends never
          ? true
          : never
        : never
      : never
    : never = true;
void SEMANTIC_CATALOG_TYPES_ARE_EXHAUSTIVE;

export const TX_SEMANTIC_CATALOG = [
  ...ACCOUNT_TX_SEMANTIC_CATALOG,
  ...ENTITY_TX_SEMANTIC_CATALOG,
] as const;

export const missingSemanticEvidence = (): readonly string[] =>
  TX_SEMANTIC_CATALOG
    .filter(entry => entry.semanticEvidence === 'missing')
    .map(entry => `${entry.layer}:${entry.type}`);
