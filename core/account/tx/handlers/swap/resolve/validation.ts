import { deriveSide } from '../../../../../books/swap/types';
import { UINT256_MAX } from '../../../../../protocol/boundary/integer-ranges';
import type { AccountState, SwapOffer } from '../../../../../types/account';
import { FINANCIAL } from '../../../../../config/constants';
import { createStructuredLogger, shortOrder } from '../../../../../support/logger';
import { accountTxValidationRejected } from '../../../apply-result';
import type { SwapResolveFailure, SwapResolveTx, ValidatedSwapResolve } from './types';
import { assertSwapNetAuthorization } from '../../../../swap/swap-net-authorization';

const swapResolveLog = createStructuredLogger('account.swap');

const failure = (events: string[], error: string): SwapResolveFailure => accountTxValidationRejected(error, events);

const findRestingOffer = (
  account: AccountState,
  { data }: SwapResolveTx,
  byLeft: boolean,
  events: string[],
): SwapOffer | SwapResolveFailure => {
  const offer = account.swapOffers.get(data.offerId);
  if (!offer) return failure(events, `Offer ${data.offerId} not found`);
  if (offer.crossJurisdiction) {
    return failure(events, 'Cross-jurisdiction offers settle through requestCrossJurisdictionClear/cross_pull_close');
  }
  if (byLeft === offer.makerIsLeft) return failure(events, 'Only counterparty can resolve swap');
  // A fill computed for one remainder must never land on another one.
  if (
    data.giveTokenId !== offer.giveTokenId ||
    data.wantTokenId !== offer.wantTokenId ||
    data.expectedRestingGiveAmount !== offer.giveAmount
  ) {
    return failure(events, 'Resting swap terms mismatch live offer');
  }
  return offer;
};

/** A resolve is a fill of two positive amounts, or a cancellation that moves nothing. */
const validateShape = ({ data }: SwapResolveTx, events: string[]): SwapResolveFailure | null => {
  const isFill = data.giveAmount > 0n && data.wantAmount > 0n;
  if (!isFill && (data.giveAmount !== 0n || data.wantAmount !== 0n)) {
    return failure(events, 'Swap fill amounts must both be positive');
  }
  if (!isFill && !data.cancelRemainder) return failure(events, 'Swap resolve without a fill must cancel the offer');
  if (data.feeAmount < 0n) return failure(events, 'Swap taker fee must be >= 0');
  if (!isFill && data.feeAmount > 0n) return failure(events, 'Swap taker fee requires a non-zero fill');
  return null;
};

const validateFill = (
  { data }: SwapResolveTx,
  offer: SwapOffer,
  byLeft: boolean,
  events: string[],
): SwapResolveFailure | null => {
  const { giveAmount, wantAmount } = data;
  for (const [leg, amount] of [['give', giveAmount], ['want', wantAmount]] as const) {
    if (amount < FINANCIAL.MIN_PAYMENT_AMOUNT || amount > UINT256_MAX) {
      return failure(
        events,
        `Filled ${leg} amount out of bounds: ${amount} (min ${FINANCIAL.MIN_PAYMENT_AMOUNT}, max ${UINT256_MAX})`,
      );
    }
  }
  if (giveAmount > offer.giveAmount) {
    return failure(events, `Execution give amount ${giveAmount} exceeds offer limit ${offer.giveAmount}`);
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
    return failure(
      events,
      `Execution violates maker limit price: offer=${data.offerId} makerIsLeft=${offer.makerIsLeft} ` +
        `offerGive=${offer.giveAmount} offerWant=${offer.wantAmount} ` +
        `filledGive=${giveAmount} filledWant=${wantAmount} lhs=${lhs} rhs=${rhs}`,
    );
  }
  return validateTimeInForce(data, offer, events);
};

/** The maker's signed IOC/FOK terms bind the resolving counterparty too.
 * A partial IOC must cancel its remainder; FOK permits only a full fill or
 * pure cancellation.
 */
const validateTimeInForce = (
  data: SwapResolveTx['data'],
  offer: SwapOffer,
  events: string[],
): SwapResolveFailure | null => {
  // Full execution is the base leg: a bid may spend less quote at a better price.
  const fullFill = deriveSide(offer.giveTokenId, offer.wantTokenId) === 1
    ? data.giveAmount === offer.giveAmount
    : data.wantAmount === offer.wantAmount;
  if (offer.timeInForce === 1 && !fullFill && !data.cancelRemainder) {
    return failure(events, `Swap offer ${data.offerId} is IOC: cancel the unfilled remainder`);
  }
  if (offer.timeInForce === 2 && !fullFill) {
    return failure(events, `Swap offer ${data.offerId} is FOK: partial fill is not allowed`);
  }
  return null;
};

export const validateSwapResolve = (
  account: AccountState,
  tx: SwapResolveTx,
  byLeft: boolean,
  events: string[],
): ValidatedSwapResolve | SwapResolveFailure => {
  const offer = findRestingOffer(account, tx, byLeft, events);
  if ('ok' in offer) return offer;
  const shapeFailure = validateShape(tx, events);
  if (shapeFailure) return shapeFailure;
  const { offerId, giveAmount, wantAmount, feeAmount, cancelRemainder } = tx.data;
  if (giveAmount > 0n) {
    const fillFailure = validateFill(tx, offer, byLeft, events);
    if (fillFailure) return fillFailure;
  }
  try {
    assertSwapNetAuthorization(offer, giveAmount, wantAmount, feeAmount, cancelRemainder);
  } catch (error) {
    return failure(events, error instanceof Error ? error.message : String(error));
  }
  return { offerId, offer, cancelRemainder, filledGive: giveAmount, filledWant: wantAmount, feeAmount };
};
