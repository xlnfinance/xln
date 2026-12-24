import type { AccountOutput, AccountTx } from '../../types/account';
import type { AccountDraftReplica } from '../state/account-state-draft';
import type { AccountConsensusContext } from '../consensus/context';
import { getAccountPerspective } from '../state/perspective';
import type { HtlcEnforcementClock } from '../htlc-deadline';
import { canProcessAccountTxForDisputeStatus } from '../consensus/dispute/policy';
import type { ApplyAccountTxResult } from './apply-types';
import {
  accountTxRejected,
  closedForDisputeRejection,
  settlementFrozenRejection,
} from './apply-result';
import { toJHeight, toUnixMs, type JHeight, type UnixMs } from '../../protocol/units';
import { handleAddDelta } from './handlers/balance/add-delta';
import { handleSetCreditLimit } from './handlers/balance/set-credit-limit';
import { handleDirectPayment } from './handlers/balance/direct-payment';
import { handleRequestCollateral } from './handlers/rebalance/request-collateral';
import { handleRebalancePolicy } from './handlers/rebalance/policy';
import { handleRebalanceRefund } from './handlers/rebalance/refund';
import { handleHtlcLock } from './handlers/htlc/lock';
import { handleHtlcResolve } from './handlers/htlc/resolve';
import {
  handleCrossPullClose,
  handlePullLock,
} from './handlers/settlement/pull';
import { handleSwapOffer } from './handlers/swap/offer';
import { handleSwapResolve } from './handlers/swap/resolve';
import { handleSwapCancelRequest } from './handlers/swap/lifecycle/cancel';
import {
  getSignedSettlementWorkspaceTxError,
  handleSettleTransition,
} from './handlers/settlement/transition';
import { handleJEventClaim } from './handlers/j-events/claim';
import { handleLendingAccountTx } from './handlers/balance/lending';
import { handleCreditRequest } from './handlers/balance/credit-request';

type MutationContext = {
  account: AccountDraftReplica;
  tx: AccountTx;
  byLeft: boolean;
  timestamp: UnixMs;
  jHeight: JHeight;
  consensusContext?: AccountConsensusContext;
  htlcEnforcementClock?: HtlcEnforcementClock;
  candidateEffects: AccountOutput[];
  myEntityId: string;
  counterparty: string;
};

const unsupportedAccountTx = (tx: never): never => {
  const type = typeof tx === 'object' && tx !== null ? Reflect.get(tx, 'type') : undefined;
  throw new Error(`ACCOUNT_TX_TYPE_UNSUPPORTED:${String(type ?? 'missing')}`);
};

const applyCollateralRequest = (context: MutationContext): ApplyAccountTxResult => {
  if (context.tx.type !== 'request_collateral') {
    throw new Error('ACCOUNT_TX_ROUTE_MISMATCH:request_collateral');
  }
  const tokenId = Number(context.tx.data.tokenId);
  const previousRequested = context.account.state.requestedRebalance.get(tokenId) ?? 0n;
  const result = handleRequestCollateral(
    context.account,
    context.tx,
    context.byLeft,
    context.timestamp,
  );
  if (!result.ok) return result;
  const requested = context.account.state.requestedRebalance.get(tokenId) ?? 0n;
  if (previousRequested > 0n || requested <= 0n) return result;
  const feeState = context.account.state.requestedRebalanceFeeState.get(tokenId);
  if (!feeState) throw new Error(`REQUEST_COLLATERAL_COMMITTED_FEE_STATE_MISSING:${tokenId}`);
  // Account effects are inert values until the enclosing Entity transition
  // commits them. Collect them during deterministic validation as well: the
  // receiver can then publish the already-validated transition without
  // executing the same financial transaction a second time. A rejected draft
  // drops this array together with its overlay, so validation cannot emit an
  // external effect on its own.
  context.candidateEffects.push({
    kind: 'runtimeEvent',
    eventName: 'request_collateral_committed',
    data: {
      entityId: context.myEntityId,
      accountId: context.counterparty,
      tokenId,
      requestedAmount: requested.toString(),
      prepaidFee: feeState.feePaidUpfront.toString(),
      requestedAt: feeState.requestedAt,
    },
  });
  return result;
};

/** The frame settles interest and early exits itself, so its transaction names only a limit. The person sees what moved. */
const applyLendingPayment = (
  { account, byLeft, timestamp, candidateEffects, myEntityId, counterparty }: MutationContext,
  tx: Extract<AccountTx, { type: 'lending_fund' | 'lending_disburse' | 'lending_repay' | 'lending_close_payout' }>,
): ApplyAccountTxResult => {
  const { hubEntityId, tokenId } = tx.data;
  const offdelta = () => account.state.deltas.get(tokenId)?.offdelta ?? 0n;
  const before = offdelta();
  const result = handleLendingAccountTx(account, tx, byLeft, timestamp);
  const moved = offdelta() - before;
  if (result.ok && moved !== 0n && hubEntityId !== myEntityId) {
    candidateEffects.push({ kind: 'runtimeEvent', eventName: 'LendingSettled', data: {
      entityId: myEntityId,
      counterpartyId: counterparty,
      txType: tx.type,
      orderId: 'loanId' in tx.data ? tx.data.loanId : tx.data.positionId,
      tokenId,
      amount: moved < 0n ? -moved : moved,
    } });
  }
  return result;
};

const applyHtlcResolve = async (context: MutationContext): Promise<ApplyAccountTxResult> => {
  if (context.tx.type !== 'htlc_resolve') {
    throw new Error('ACCOUNT_TX_ROUTE_MISMATCH:htlc_resolve');
  }
  const clock = context.htlcEnforcementClock ?? {
    timestamp: context.timestamp,
    jHeight: context.jHeight,
  };
  return handleHtlcResolve(
    context.account.state,
    context.tx,
    context.byLeft,
    clock.jHeight,
    clock.timestamp,
  );
};

const applyJEventClaim = (context: MutationContext): ApplyAccountTxResult => {
  if (context.tx.type !== 'j_event_claim') {
    throw new Error('ACCOUNT_TX_ROUTE_MISMATCH:j_event_claim');
  }
  if (!context.consensusContext) {
    throw new Error('ACCOUNT_J_CLAIM_EXECUTION_CONTEXT_REQUIRED');
  }
  return handleJEventClaim(
    context.account,
    context.tx,
    context.byLeft,
    context.myEntityId,
    context.candidateEffects,
    context.consensusContext,
  );
};

/**
 * This is the only transaction router inside Account consensus. Each handler
 * receives the signed frame timestamp/J-height and mutates only this Account.
 * An incoming htlc_resolve alone receives the parent Entity enforcement clock
 * already used by peer-frame preflight, so admission and mutation cannot disagree.
 * Never substitute `account.currentHeight`: HTLC and cross-j expiry domains
 * use finalized jurisdiction height.
 */
export const applyAccountTxMutation = async (
  account: AccountDraftReplica,
  tx: AccountTx,
  byLeft: boolean,
  rawTimestamp: number,
  rawJHeight: number,
  isValidation: boolean,
  consensusContext: AccountConsensusContext | undefined,
  counterpartyCertifiedBoardHash: string | undefined,
  candidateEffects: AccountOutput[],
  htlcEnforcementClock?: HtlcEnforcementClock,
): Promise<ApplyAccountTxResult> => {
  const timestamp = toUnixMs(rawTimestamp);
  const jHeight = toJHeight(rawJHeight);
  const myEntityId = account.proofHeader.fromEntity;
  const { counterparty } = getAccountPerspective(account.state, myEntityId);
  const context: MutationContext = {
    account,
    tx,
    byLeft,
    timestamp,
    jHeight,
    ...(consensusContext ? { consensusContext } : {}),
    ...(htlcEnforcementClock ? { htlcEnforcementClock } : {}),
    candidateEffects,
    myEntityId,
    counterparty,
  };
  if (!canProcessAccountTxForDisputeStatus(account.status)) {
    const rejection = closedForDisputeRejection(account.status, tx.type);
    return accountTxRejected(rejection, [rejection.message]);
  }
  const freezeError = getSignedSettlementWorkspaceTxError(account, tx);
  if (freezeError) {
    return accountTxRejected(
      settlementFrozenRejection(tx.type, freezeError),
      [freezeError],
    );
  }

  switch (tx.type) {
    case 'add_delta': return handleAddDelta(account.state, tx);
    case 'set_credit_limit': return handleSetCreditLimit(account.state, tx, byLeft);
    case 'credit_request': return handleCreditRequest(account, tx, byLeft);
    case 'direct_payment': return handleDirectPayment(account, tx, byLeft);
    case 'lending_rate':
    case 'lending_borrow_request':
    case 'lending_close_request':
      return handleLendingAccountTx(account, tx, byLeft, timestamp);
    case 'lending_fund':
    case 'lending_disburse':
    case 'lending_repay':
    case 'lending_close_payout':
      return applyLendingPayment(context, tx);
    case 'request_collateral': return applyCollateralRequest(context);
    case 'rebalance_refund': return handleRebalanceRefund(account, tx, byLeft);
    case 'rebalance_policy': return handleRebalancePolicy(account.state, tx, byLeft, timestamp);
    case 'j_event_claim': return applyJEventClaim(context);
    case 'htlc_lock': return handleHtlcLock(account, tx, byLeft, jHeight, timestamp);
    case 'htlc_resolve': return applyHtlcResolve(context);
    case 'cross_pull_lock': return handlePullLock(account.state, tx, byLeft, jHeight, timestamp);
    case 'cross_pull_close': return handleCrossPullClose(account.state, tx, byLeft);
    case 'swap_offer': return handleSwapOffer(account, tx, byLeft, jHeight, isValidation);
    case 'swap_resolve': return handleSwapResolve(account, tx, byLeft, jHeight, isValidation);
    case 'swap_cancel_request':
      return handleSwapCancelRequest(account, tx, byLeft, jHeight, isValidation);
    case 'settle_transition':
      return handleSettleTransition(
        account,
        tx,
        byLeft,
        timestamp,
        consensusContext,
        counterpartyCertifiedBoardHash,
      );
    default:
      return unsupportedAccountTx(tx);
  }
};
