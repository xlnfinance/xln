/**
 * Account transaction applicator: routes one AccountTx to the handler that mutates one bilateral
 * account overlay, and checks what every kind of transaction has to respect.
 */

import type { AccountReplica, AccountTx } from '../../types/account';
import type { AccountConsensusContext } from '../consensus/context';
import type { HtlcEnforcementClock } from '../htlc-deadline';
import type { AccountDraftReplica } from '../state/account-state-draft';
import {
  accountTransitionView,
  beginAccountTransition,
  discardUncommittedTransition,
  publishAccountTransition,
} from '../state/candidate-overlay';
import { canProcessAccountTxForDisputeStatus } from '../consensus/dispute/policy';
import { toJHeight, toUnixMs } from '../../protocol/units';
import { ACCOUNT_TX_REJECTION_CODES, type ApplyAccountTxResult } from './apply-types';
import { accountTxRefused, accountTxRejected, senderCausedRejection, settlementFrozenRejection } from './apply-result';
import { accountDisputeGasCharge, disputeGasAdmissionError, previousDisputeGasCharge } from '../validation/dispute-gas-budget';
import { collectSameJurisdictionSwapOutputs } from './same-j-swap-output';
import { accountLendingRisk, lendingRiskAdmissionError } from '../validation/lending-risk';
import { handleAddDelta } from './handlers/balance/add-delta';
import { handleSetCreditLimit } from './handlers/balance/set-credit-limit';
import { handleDirectPayment } from './handlers/balance/direct-payment';
import { handleRequestCollateral } from './handlers/rebalance/request-collateral';
import { handleRebalancePolicy } from './handlers/rebalance/policy';
import { handleRebalanceRefund } from './handlers/rebalance/refund';
import { handleHtlcLock } from './handlers/htlc/lock';
import { handleHtlcResolve } from './handlers/htlc/resolve';
import { handleCrossPullClose, handlePullLock } from './handlers/settlement/pull';
import { handleSwapOffer } from './handlers/swap/offer';
import { handleSwapResolve } from './handlers/swap/resolve';
import { handleSwapCancelRequest } from './handlers/swap/lifecycle/cancel';
import { getSignedSettlementWorkspaceTxError, handleSettleTransition } from './handlers/settlement/transition';
import { handleJEventClaim } from './handlers/j-events/claim';
import { handleLendingAccountTx } from './handlers/balance/lending';
import { handleCreditRequest } from './handlers/balance/credit-request';

/** What a transaction may need besides the Account and its signed frame. */
export type AccountTxExecution = Readonly<{
  consensusContext?: AccountConsensusContext | undefined;
  counterpartyCertifiedBoardHash?: string | undefined;
  /** The parent Entity clock that judges an incoming htlc_resolve instead of the clock of the frame. */
  htlcEnforcementClock?: HtlcEnforcementClock | undefined;
}>;

const unsupportedAccountTx = (tx: never): never => {
  const type = typeof tx === 'object' && tx !== null ? Reflect.get(tx, 'type') : undefined;
  throw new Error(`ACCOUNT_TX_TYPE_UNSUPPORTED:${String(type ?? 'missing')}`);
};

/**
 * This is the only transaction router inside Account consensus. Each handler
 * receives the signed frame timestamp/J-height and mutates only this Account.
 * An incoming htlc_resolve alone receives the parent Entity enforcement clock
 * already used by peer-frame preflight, so admission and mutation cannot disagree.
 * Never substitute `account.currentHeight`: HTLC and cross-j expiry domains
 * use finalized jurisdiction height.
 */
const routeAccountTx = async (
  account: AccountDraftReplica,
  tx: AccountTx,
  byLeft: boolean,
  rawTimestamp: number,
  rawJHeight: number,
  { consensusContext, counterpartyCertifiedBoardHash, htlcEnforcementClock }: AccountTxExecution,
): Promise<ApplyAccountTxResult> => {
  const timestamp = toUnixMs(rawTimestamp);
  const jHeight = toJHeight(rawJHeight);
  if (!canProcessAccountTxForDisputeStatus(account.status)) {
    const message = `ACCOUNT_CLOSED_FOR_DISPUTE:status=${account.status};tx=${tx.type}`;
    return accountTxRejected({
      kind: 'account_closed_for_dispute',
      code: ACCOUNT_TX_REJECTION_CODES.closedForDispute,
      message,
      status: account.status,
      txType: tx.type,
    }, [message]);
  }
  const freezeError = getSignedSettlementWorkspaceTxError(account, tx);
  if (freezeError) return accountTxRejected(settlementFrozenRejection(tx.type, freezeError), [freezeError]);

  switch (tx.type) {
    case 'add_delta': return handleAddDelta(account.state, tx);
    case 'set_credit_limit': return handleSetCreditLimit(account.state, tx, byLeft);
    case 'credit_request': return handleCreditRequest(account, tx, byLeft);
    case 'direct_payment': return handleDirectPayment(account, tx, byLeft);
    case 'lending_rate':
    case 'lending_borrow_request':
    case 'lending_close_request':
    case 'lending_fund':
    case 'lending_disburse':
    case 'lending_repay':
    case 'lending_close_payout':
      return handleLendingAccountTx(account, tx, byLeft, timestamp);
    case 'request_collateral': return handleRequestCollateral(account, tx, byLeft, timestamp);
    case 'rebalance_refund': return handleRebalanceRefund(account, tx, byLeft);
    case 'rebalance_policy': return handleRebalancePolicy(account.state, tx, byLeft, timestamp);
    case 'j_event_claim':
      if (!consensusContext) throw new Error('ACCOUNT_J_CLAIM_EXECUTION_CONTEXT_REQUIRED');
      return handleJEventClaim(account, tx, byLeft, account.proofHeader.fromEntity, consensusContext);
    case 'htlc_lock': return handleHtlcLock(account, tx, byLeft, jHeight, timestamp);
    case 'htlc_resolve': {
      const clock = htlcEnforcementClock ?? { timestamp, jHeight };
      return handleHtlcResolve(account.state, tx, byLeft, clock.jHeight, clock.timestamp);
    }
    case 'cross_pull_lock': return handlePullLock(account.state, tx, byLeft, jHeight, timestamp);
    case 'cross_pull_close': return handleCrossPullClose(account.state, tx, byLeft);
    case 'swap_offer': return handleSwapOffer(account, tx, byLeft, jHeight);
    case 'swap_resolve': return handleSwapResolve(account, tx, byLeft);
    case 'swap_cancel_request': return handleSwapCancelRequest(account, tx, byLeft);
    case 'settle_transition':
      return handleSettleTransition(account, tx, byLeft, timestamp, consensusContext, counterpartyCertifiedBoardHash);
    default:
      return unsupportedAccountTx(tx);
  }
};

export async function applyAccountTx(
  account: AccountDraftReplica,
  accountTx: AccountTx,
  byLeft: boolean,
  currentTimestamp: number = 0,
  currentJHeight: number = 0,
  execution: AccountTxExecution = {},
): Promise<ApplyAccountTxResult> {
  const previousDisputeGas = previousDisputeGasCharge(account.state, accountTx);
  const previousLendingRisk = accountTx.type !== 'j_event_claim' &&
    (accountTx.type === 'lending_fund' || accountTx.type === 'lending_disburse' || (account.state.subcontracts?.size ?? 0) > 0)
    ? accountLendingRisk(account) : undefined;
  let result: ApplyAccountTxResult;
  try {
    result = await routeAccountTx(account, accountTx, byLeft, currentTimestamp, currentJHeight, execution);
  } catch (error) {
    // Every handler drafts token rows through createDeltaDraft. Converting its
    // sender-caused failures here covers payments, HTLC locks, swaps and
    // settlement alike; before, only add_delta/set_credit_limit caught them
    // and a peer payment on a 129th token row halted the Runtime. The caller
    // discards this tx's transition, so a partial draft never commits.
    const rejected = senderCausedRejection(error);
    if (!rejected) throw error;
    return rejected;
  }
  if (!result.ok) return result;
  const riskError = previousLendingRisk && lendingRiskAdmissionError(previousLendingRisk, accountLendingRisk(account));
  if (riskError) return accountTxRefused('exposure_capacity', riskError, [riskError]);
  const budgetError = disputeGasAdmissionError(previousDisputeGas, accountDisputeGasCharge(account.state), accountTx);
  if (budgetError) {
    // A lock of a cross-network order ends its order when any kind of room is missing, so all of them are one kind.
    const kind = accountTx.type === 'cross_pull_lock' ? 'exposure_capacity' : 'dispute_gas_budget_exceeded';
    return accountTxRefused(kind, budgetError, [budgetError]);
  }
  const swapOutputs = collectSameJurisdictionSwapOutputs(account, accountTx);
  return swapOutputs.length > 0
    ? { ...result, candidateEffects: [...(result.candidateEffects ?? []), ...swapOutputs] }
    : result;
}

/**
 * Account-machine boundary for caller-owned mutable Entity candidates. Financial
 * handlers still receive only the explicit draft; this wrapper owns its full
 * lifecycle and publishes the resulting bounded shell into the caller-owned
 * candidate object after a successful transition.
 */
export async function applyAccountTxToMutableReplica(
  account: AccountReplica,
  accountTx: AccountTx,
  byLeft: boolean,
  currentTimestamp?: number,
  currentJHeight?: number,
  execution?: AccountTxExecution,
): Promise<ApplyAccountTxResult> {
  const owner = beginAccountTransition(account);
  try {
    const result = await applyAccountTx(
      accountTransitionView(owner), accountTx, byLeft, currentTimestamp, currentJHeight, execution,
    );
    if (result.ok) publishAccountTransition(account, owner, 'mutableTx');
    return result;
  } finally {
    discardUncommittedTransition(owner);
  }
}
