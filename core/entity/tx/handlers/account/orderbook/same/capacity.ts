import { deriveDelta } from '../../../../../../account/utils';
import { createDefaultDelta } from '../../../../../../account/state/delta';
import {
  baseAmountFromLotsForDecimals, quoteAmountFromWeightedLotsForDecimals, deriveSide,
  type ApplyCommandOptions,
} from '../../../../../../books/swap';
import {
  buildLiveSameOfferMeta,
  hasPendingFrameTokenDebit,
  type SameOrderbookPass,
} from './pass';

/** Command-local reservations disappear with a rejected FOK/fee preview. */
export const sameMatchCapacity = (pass: SameOrderbookPass): NonNullable<ApplyCommandOptions['admitMatch']> => {
  const consumed = new Map<string, bigint>();
  const queuedDebits = new Map<string, bigint>();
  let scannedTxCount = 0;

  const syncQueuedDebits = (): void => {
    for (; scannedTxCount < pass.accountTxs.length; scannedTxCount += 1) {
      const entry = pass.accountTxs[scannedTxCount];
      if (!entry) continue;
      const { accountId, tx } = entry;
      if (tx.type !== 'swap_resolve' || tx.data.fillRatio === 0) continue;
      const account = pass.hubState.accounts.get(accountId);
      const queuedOffer = account?.state.swapOffers.get(tx.data.offerId);
      if (!queuedOffer) continue;
      // Matcher resolutions always bind exact execution amounts.
      if (tx.data.executionWantAmount === undefined) throw new Error('ORDERBOOK_RESOLVE_EXECUTION_MISSING');
      const debitKey = `${accountId}:${queuedOffer.wantTokenId}`;
      queuedDebits.set(debitKey, (queuedDebits.get(debitKey) ?? 0n) + tx.data.executionWantAmount);
    }
  };

  const leg = (orderId: string, price: bigint, qty: bigint, reserve: boolean) => {
    const offer = pass.orderbookOfferMeta.get(orderId) ?? buildLiveSameOfferMeta(pass, orderId);
    if (!offer) throw new Error(`ORDERBOOK_SAME_SNAPSHOT_MISSING:${orderId}`);
    const account = pass.hubState.accounts.get(offer.accountId);
    if (!account) throw new Error(`ORDERBOOK_ACCOUNT_LOOKUP_FAILED:${offer.accountId}`);
    const ask = deriveSide(offer.giveTokenId, offer.wantTokenId) === 1;
    const baseDecimals = ask ? offer.giveTokenDecimals : offer.wantTokenDecimals;
    const quoteDecimals = ask ? offer.wantTokenDecimals : offer.giveTokenDecimals;
    const amount = ask
      ? quoteAmountFromWeightedLotsForDecimals(baseDecimals, quoteDecimals, price * qty)
      : baseAmountFromLotsForDecimals(baseDecimals, qty);
    const key = `${offer.accountId}:${offer.wantTokenId}`;
    const available = hasPendingFrameTokenDebit(account, offer.wantTokenId)
      ? 0n
      : deriveDelta(
          account.state.deltas.get(offer.wantTokenId) ?? createDefaultDelta(offer.wantTokenId),
          !offer.makerIsLeft,
        ).outCapacity - (queuedDebits.get(key) ?? 0n);
    return { key, amount, available: available - (reserve ? consumed.get(key) ?? 0n : 0n) };
  };
  return (maker, takerOrderId, price, qty, reserve = true) => {
    syncQueuedDebits();
    const makerLeg = leg(maker.orderId, price, qty, reserve);
    if (makerLeg.amount > makerLeg.available) return 'cancel-maker';
    const takerLeg = leg(takerOrderId, price, qty, reserve);
    if (takerLeg.amount > takerLeg.available) return 'cancel-taker';
    // Check both counterparties before reserving either: no one-sided resolve.
    if (reserve) for (const entry of [makerLeg, takerLeg]) consumed.set(entry.key, (consumed.get(entry.key) ?? 0n) + entry.amount);
    return 'fill';
  };
};
