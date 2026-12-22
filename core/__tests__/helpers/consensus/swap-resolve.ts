import type { AccountTx, SwapOffer } from '../../../types/account';

type SwapResolveTx = Extract<AccountTx, { type: 'swap_resolve' }>;
type RestingTerms = Pick<SwapOffer, 'offerId' | 'giveTokenId' | 'wantTokenId' | 'giveAmount'>;

/** A resolve against the remainder `offer` has right now; without a fill it is a cancellation. */
export const swapResolveTx = (
  offer: RestingTerms,
  fill: Partial<Omit<SwapResolveTx['data'], 'offerId'>> = {},
): SwapResolveTx => ({
  type: 'swap_resolve',
  data: {
    offerId: offer.offerId,
    giveTokenId: offer.giveTokenId,
    wantTokenId: offer.wantTokenId,
    expectedRestingGiveAmount: offer.giveAmount,
    giveAmount: 0n,
    wantAmount: 0n,
    feeAmount: 0n,
    cancelRemainder: fill.giveAmount === undefined,
    ...fill,
  },
});

/** For tests that only need some well-formed resolve in a queue or a frame. */
export const queuedSwapCancellation = (offerId: string): SwapResolveTx =>
  swapResolveTx({ offerId, giveTokenId: 1, wantTokenId: 2, giveAmount: 1n });
