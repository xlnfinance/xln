/**
 * Swap Cancel Request Handler
 * The maker can only REQUEST cancellation: the Hub ends a same-chain offer with swap_resolve
 * and a cross-chain order with the close of its Pull. No hold is released here.
 */

import type { AccountReplica, AccountTx } from '../../../../../types/account';
import { createStructuredLogger, shortOrder } from '../../../../../support/logger';
import { findLiveSourcePull } from '../../../../../extensions/cross-j/pull-binding';
import type { ApplyAccountTxResult } from '../../../apply-types';
import { accountTxSwapCancelRequested, accountTxValidationRejected } from '../../../apply-result';

const swapCancelLog = createStructuredLogger('account.swap');

export async function handleSwapCancelRequest(
  account: AccountReplica,
  accountTx: Extract<AccountTx, { type: 'swap_cancel_request' }>,
  byLeft: boolean,
  _currentHeight: number,
  isValidation: boolean = false
): Promise<ApplyAccountTxResult> {
  const { offerId } = accountTx.data;
  const events: string[] = [];

  const offer = account.state.swapOffers.get(offerId);
  const pull = offer ? undefined : findLiveSourcePull(account.state, offerId);
  if (!offer && !pull) {
    return accountTxValidationRejected(`Offer ${offerId} not found`, events);
  }
  // The maker of a cross-chain order is the payer of its source Pull.
  if (byLeft !== (offer?.makerIsLeft ?? (pull !== undefined && pull.amount < 0n))) {
    return accountTxValidationRejected(`Only maker can cancel swap offer`, events);
  }

  events.push(`📨 Swap cancel requested: ${offerId.slice(0, 8)}...`);
  swapCancelLog.debug('cancel_request.accepted', { offer: shortOrder(offerId, 8), phase: isValidation ? 'validation' : 'commit' });
  return accountTxSwapCancelRequested(events, offerId);
}
