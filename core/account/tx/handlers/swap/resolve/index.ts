/**
 * Same-jurisdiction swap settlement.
 *
 * The Account reducer validates immutable maker terms first, applies both
 * token deltas and holds atomically on the Account candidate, then updates or
 * closes the remaining order. Cross-j offers use their separate ACK protocol.
 */

import type { AccountTx, SwapOffer } from '../../../../../types/account';
import type { AccountDraftReplica } from '../../../../state/account-state-draft';
import { FINANCIAL } from '../../../../../config/constants';
import { deriveSide, requantizeRemainingSwapBaseAtPriceForDimensions } from '../../../../../books/swap/types';
import { deriveSwapOffdeltaChanges } from '../../../../../books/swap/swap-execution';
import { UINT256_MAX } from '../../../../../protocol/boundary/integer-ranges';
import { deriveTransferOffdeltaChange } from '../../../../../protocol/transform/delta-movement';
import { createStructuredLogger, shortOrder } from '../../../../../support/logger';
import { assertSwapNetAuthorization, requantizeSwapNetAuthorization } from '../../../../swap/swap-net-authorization';
import { deriveDelta } from '../../../../utils';
import type { ApplyAccountTxResult } from '../../../apply-types';
import { accountTxApplied, accountTxRefused, accountTxValidationRejected } from '../../../apply-result';
import { commitDeltaDraft, createDeltaDraft, getOffdeltaRepresentationError } from '../../../delta-utils';
import { getHold, releaseHold } from '../../../hold-utils';

const swapResolveLog = createStructuredLogger('account.swap');

type SwapResolveTx = Extract<AccountTx, { type: 'swap_resolve' }>;

const fillError = (data: SwapResolveTx['data'], offer: SwapOffer, byLeft: boolean): string | undefined => {
  const { giveAmount, wantAmount } = data;
  for (const [leg, amount] of [['give', giveAmount], ['want', wantAmount]] as const) {
    if (amount < FINANCIAL.MIN_PAYMENT_AMOUNT || amount > UINT256_MAX) {
      return `Filled ${leg} amount out of bounds: ${amount} (min ${FINANCIAL.MIN_PAYMENT_AMOUNT}, max ${UINT256_MAX})`;
    }
  }
  if (giveAmount > offer.giveAmount) {
    return `Execution give amount ${giveAmount} exceeds offer limit ${offer.giveAmount}`;
  }
  const lhs = wantAmount * offer.giveAmount;
  const rhs = giveAmount * offer.wantAmount;
  if (lhs < rhs) {
    swapResolveLog.debug('maker_limit_violation', {
      offer: shortOrder(data.offerId, 8),
      byLeft,
      offerGive: offer.giveAmount.toString(),
      offerWant: offer.wantAmount.toString(),
      filledGive: giveAmount.toString(),
      filledWant: wantAmount.toString(),
    });
    return `Execution violates maker limit price: offer=${data.offerId} makerIsLeft=${offer.makerIsLeft} ` +
      `offerGive=${offer.giveAmount} offerWant=${offer.wantAmount} ` +
      `filledGive=${giveAmount} filledWant=${wantAmount} lhs=${lhs} rhs=${rhs}`;
  }
  // The maker's signed IOC/FOK terms bind the resolving counterparty too. A partial IOC must cancel its
  // remainder; FOK permits only a full fill or pure cancellation.
  // Full execution is the base leg: a bid may spend less quote at a better price.
  const fullFill = deriveSide(offer.giveTokenId, offer.wantTokenId) === 1
    ? giveAmount === offer.giveAmount
    : wantAmount === offer.wantAmount;
  if (offer.timeInForce === 1 && !fullFill && !data.cancelRemainder) {
    return `Swap offer ${data.offerId} is IOC: cancel the unfilled remainder`;
  }
  if (offer.timeInForce === 2 && !fullFill) return `Swap offer ${data.offerId} is FOK: partial fill is not allowed`;
  return undefined;
};

/** A resolve is a fill of two positive amounts, or a cancellation that moves nothing. */
const resolveError = (data: SwapResolveTx['data'], offer: SwapOffer, byLeft: boolean): string | undefined => {
  if (byLeft === offer.makerIsLeft) return 'Only counterparty can resolve swap';
  // A fill computed for one remainder must never land on another one.
  if (
    data.giveTokenId !== offer.giveTokenId ||
    data.wantTokenId !== offer.wantTokenId ||
    data.expectedRestingGiveAmount !== offer.giveAmount
  ) return 'Resting swap terms mismatch live offer';
  const isFill = data.giveAmount > 0n && data.wantAmount > 0n;
  if (!isFill && (data.giveAmount !== 0n || data.wantAmount !== 0n)) return 'Swap fill amounts must both be positive';
  if (!isFill && !data.cancelRemainder) return 'Swap resolve without a fill must cancel the offer';
  if (data.feeAmount < 0n) return 'Swap taker fee must be >= 0';
  if (!isFill && data.feeAmount > 0n) return 'Swap taker fee requires a non-zero fill';
  const error = isFill ? fillError(data, offer, byLeft) : undefined;
  if (error) return error;
  try {
    assertSwapNetAuthorization(offer, data.giveAmount, data.wantAmount, data.feeAmount, data.cancelRemainder);
  } catch (authorizationError) {
    return authorizationError instanceof Error ? authorizationError.message : String(authorizationError);
  }
  return undefined;
};

/** What stays in the book after this resolve: the smaller offer, or why none does. */
const remainingOffer = (
  offer: SwapOffer,
  { giveAmount, wantAmount, cancelRemainder }: SwapResolveTx['data'],
): { offer: SwapOffer } | { closed: string } | { error: string } => {
  const remainingGive = offer.giveAmount - giveAmount;
  if (remainingGive === 0n) return { closed: 'fully filled' };
  if (cancelRemainder) return { closed: 'cancelled' };
  const requantized = requantizeRemainingSwapBaseAtPriceForDimensions(
    offer.giveTokenId,
    offer.wantTokenId,
    deriveSide(offer.giveTokenId, offer.wantTokenId) === 1 ? remainingGive : offer.wantAmount - wantAmount,
    offer.priceTicks,
    { giveTokenDecimals: offer.giveTokenDecimals, wantTokenDecimals: offer.wantTokenDecimals },
  );
  if (!requantized) return { closed: 'filled remainder dropped below lot size' };
  const { effectiveGive, effectiveWant } = requantized;
  if (effectiveGive > remainingGive) {
    return { error: `Swap remainder exceeds held give: remaining=${remainingGive} required=${effectiveGive}` };
  }
  try {
    const { maxFee, minNetReceive } = requantizeSwapNetAuthorization(offer, effectiveGive, effectiveWant);
    // Patricia leaves are immutable by identity. A partial fill must replace the
    // resting offer instead of mutating the object returned by `get()`: changing
    // that frozen leaf would either throw after bilateral ACK or leave its parent
    // hash stale. Same-j offers have no nested cross-j route, so this bounded
    // scalar copy is the complete canonical replacement value.
    return { offer: { ...offer, giveAmount: effectiveGive, wantAmount: effectiveWant, maxFee, minNetReceive } };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
};

export async function handleSwapResolve(
  { state }: AccountDraftReplica,
  { data }: SwapResolveTx,
  byLeft: boolean,
): Promise<ApplyAccountTxResult> {
  const { offerId, giveAmount, wantAmount, feeAmount } = data;
  const offer = state.swapOffers.get(offerId);
  if (!offer) return accountTxValidationRejected(`Offer ${offerId} not found`);
  const invalid = resolveError(data, offer, byLeft);
  if (invalid) return accountTxValidationRejected(invalid);

  const { makerIsLeft, giveTokenId, wantTokenId } = offer;
  const giveDelta = createDeltaDraft(state, giveTokenId);
  const wantDelta = createDeltaDraft(state, wantTokenId);
  const takerCapacity = deriveDelta(wantDelta, !makerIsLeft).outCapacity;
  if (wantAmount > takerCapacity) {
    return accountTxRefused('exposure_capacity',
      `Counterparty insufficient capacity on token ${wantTokenId}: needs ${wantAmount}, has ${takerCapacity}`,
    );
  }
  const makerSide = makerIsLeft ? 'left' : 'right';
  const held = getHold(giveDelta, makerSide);
  if (held < offer.giveAmount) {
    return accountTxValidationRejected(`Hold underflow: current=${held} < required=${offer.giveAmount}`);
  }
  const events: string[] = [];
  if (giveAmount > 0n) {
    const change = deriveSwapOffdeltaChanges(makerIsLeft, giveAmount, wantAmount);
    giveDelta.offdelta += change.give;
    wantDelta.offdelta += change.want;
    events.push(`💱 Swap filled: ${giveAmount} token${giveTokenId} for ${wantAmount} token${wantTokenId}`);
  }
  if (feeAmount > 0n) {
    wantDelta.offdelta += deriveTransferOffdeltaChange(makerIsLeft, feeAmount);
    events.push(`💸 Swap taker fee: ${feeAmount} token${wantTokenId}`);
  }
  const unrepresentable = getOffdeltaRepresentationError(state, giveDelta) ?? getOffdeltaRepresentationError(state, wantDelta);
  if (unrepresentable) return accountTxValidationRejected(unrepresentable);

  const remaining = remainingOffer(offer, data);
  if ('error' in remaining) return accountTxRefused('validation', remaining.error, events);
  // The hold follows the offer: what no longer rests in the book is free again.
  const restingGive = 'offer' in remaining ? remaining.offer.giveAmount : 0n;
  const releaseError = releaseHold(giveDelta, makerSide, offer.giveAmount - restingGive,
    (current, required) => `Hold underflow: current=${current} < required=${required}`);
  if (releaseError) return accountTxRefused('validation', releaseError, events);
  commitDeltaDraft(state, giveDelta);
  commitDeltaDraft(state, wantDelta);
  if ('offer' in remaining) {
    state.swapOffers.put(offerId, remaining.offer);
    events.push(`📊 Swap offer ${offerId.slice(0, 8)}... partially filled, ${restingGive} remaining`);
  } else {
    state.swapOffers.del(offerId);
    events.push(`📊 Swap offer ${offerId.slice(0, 8)}... ${remaining.closed}`);
  }
  return accountTxApplied(events);
}
