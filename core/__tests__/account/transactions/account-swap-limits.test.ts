import { describe, expect, test } from 'bun:test';

import { LIMITS } from '../../../config/constants';
import type { PullCommitment, SwapOffer } from '../../../types/account';
import { handleSwapOffer } from '../../../account/tx/handlers/swap/offer/index';
import { handleSwapCancelRequest } from '../../../account/tx/handlers/swap/lifecycle/cancel';
import { getNewPullSlotError } from '../../../account/tx/handlers/settlement/pull';
import { makeAccount, putTestAccountPull, putTestAccountSwapOffer } from '../../helpers/cross-j';

const offer = (offerId: string): SwapOffer => ({
  offerId,
  giveTokenId: 1,
  giveAmount: 1n,
  wantTokenId: 2,
  wantAmount: 1n,
  maxFee: 0n,
  minNetReceive: 1n,
  makerIsLeft: true,
  createdHeight: 1,
} as SwapOffer);

const pull = (orderId: string, leg: 'source' | 'target', amount: bigint): PullCommitment => ({
  pullId: `${leg}-${orderId}`,
  amount,
  crossJurisdiction: { orderId, routeHash: `0x${'11'.repeat(32)}`, leg },
} as PullCommitment);

const open = (account: ReturnType<typeof makeAccount>, offerId: string) => handleSwapOffer(account, {
  type: 'swap_offer',
  data: {
    offerId, giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 1n,
    wantTokenId: 2, wantTokenDecimals: 6, wantAmount: 1n, maxFee: 0n, minNetReceive: 1n,
  },
} as Parameters<typeof handleSwapOffer>[1], true, 2);

const message = (result: Awaited<ReturnType<typeof open>>): string => {
  if (result.ok) throw new Error('expected a refusal');
  return result.rejection.message;
};

describe('places for orders in one Account', () => {
  test('one more same-chain offer than the limit is refused and changes nothing', async () => {
    const limit = LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS;
    const account = makeAccount('left', 'right');
    for (let index = 0; index < limit; index += 1) putTestAccountSwapOffer(account, offer(`offer-${index}`));
    expect(message(await open(account, 'overflow'))).toContain(`max ${limit}`);
    expect(account.state.swapOffers.size).toBe(limit);
  });

  test('one more cross-chain lock than the limit is refused', () => {
    const limit = LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS;
    const account = makeAccount('left', 'right');
    for (let index = 0; index < limit; index += 1) {
      expect(getNewPullSlotError(account.state, `pull-${index}`, `cross-${index}`)).toBeNull();
      putTestAccountPull(account, `pull-${index}`, pull(`cross-${index}`, 'source', -1n));
    }
    expect(getNewPullSlotError(account.state, 'overflow', 'overflow')).toContain(`max ${limit}`);
  });

  test('one order id names one live order: an offer or a lock, never both', async () => {
    const withLock = makeAccount('left', 'right');
    putTestAccountPull(withLock, 'source-same', pull('same', 'source', -1n));
    expect(message(await open(withLock, 'same'))).toBe('Offer same already exists');
    expect(getNewPullSlotError(withLock.state, 'other', 'same')).toBe('Order same already exists');

    const withOffer = makeAccount('left', 'right');
    putTestAccountSwapOffer(withOffer, offer('same'));
    expect(getNewPullSlotError(withOffer.state, 'source-same', 'same')).toBe('Order same already exists');
  });

  test('only the payer of the source lock can ask to cancel a cross-chain order', async () => {
    const account = makeAccount('left', 'right');
    putTestAccountPull(account, 'source-paid', pull('paid-by-left', 'source', -1n));
    putTestAccountPull(account, 'target-paid', pull('target-only', 'target', -1n));
    const cancel = (offerId: string, byLeft: boolean) =>
      handleSwapCancelRequest(account, { type: 'swap_cancel_request', data: { offerId } }, byLeft, 1);
    expect(await cancel('paid-by-left', true)).toMatchObject({ ok: true });
    expect(message(await cancel('paid-by-left', false))).toBe('Only maker can cancel swap offer');
    expect(message(await cancel('target-only', true))).toBe('Offer target-only not found');
  });
});
