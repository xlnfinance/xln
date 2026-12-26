import type { AccountReplica } from '../../../../../../types/account';
import { effectiveAccountOutCapacity } from '../../../../../../account/validation/lending-risk';
import {
  baseAmountFromLotsForDecimals, quoteAmountFromWeightedLotsForDecimals, deriveSide,
  type ApplyCommandOptions,
} from '../../../../../../books/swap';
import {
  awaitsTokenDebit,
  queuedTokenDebit,
  requireSameOfferMeta,
  type SameOrderbookPass,
} from './pass';

/** Command-local reservations disappear with a rejected FOK/fee preview. */
export const sameMatchCapacity = (pass: SameOrderbookPass): NonNullable<ApplyCommandOptions['admitMatch']> => {
  const consumed = new Map<string, bigint>();
  const { queuedDebits } = pass;

  // Our resolve is appended behind everything already in this mempool, and the proposal applies it
  // in that order. An earlier debit the resolve ignores would fail it, and a failed resolve halts
  // the Hub; a debit that gets dropped instead only leaves spare room.
  const queuedDebit = (account: AccountReplica, accountId: string, tokenId: number, payerIsLeft: boolean): bigint => {
    const key = `${accountId}:${tokenId}:${payerIsLeft ? 'L' : 'R'}`;
    let total = queuedDebits.get(key);
    if (total === undefined) {
      total = queuedTokenDebit(account, [...account.mempool, ...pass.stagedAccountTxs(accountId)], tokenId, payerIsLeft);
      queuedDebits.set(key, total);
    }
    return total;
  };

  const syncQueuedDebits = (): void => {
    for (; pass.nextDebitTx < pass.accountTxs.length; pass.nextDebitTx += 1) {
      const entry = pass.accountTxs[pass.nextDebitTx];
      if (!entry) continue;
      const { accountId, tx } = entry;
      if (tx.type !== 'swap_resolve' || tx.data.wantAmount === 0n) continue;
      const account = pass.hubState.accounts.get(accountId);
      const queuedOffer = account?.state.swapOffers.get(tx.data.offerId);
      if (!account || !queuedOffer) continue;
      const payerIsLeft = !queuedOffer.makerIsLeft;
      const queued = queuedDebit(account, accountId, queuedOffer.wantTokenId, payerIsLeft);
      queuedDebits.set(`${accountId}:${queuedOffer.wantTokenId}:${payerIsLeft ? 'L' : 'R'}`, queued + tx.data.wantAmount);
    }
  };

  const leg = (orderId: string, price: bigint, qty: bigint, reserve: boolean) => {
    const offer = requireSameOfferMeta(pass, orderId);
    const account = pass.hubState.accounts.get(offer.accountId);
    if (!account) throw new Error(`ORDERBOOK_ACCOUNT_LOOKUP_FAILED:${offer.accountId}`);
    const ask = deriveSide(offer.giveTokenId, offer.wantTokenId) === 1;
    const baseDecimals = ask ? offer.giveTokenDecimals : offer.wantTokenDecimals;
    const quoteDecimals = ask ? offer.wantTokenDecimals : offer.giveTokenDecimals;
    const amount = ask
      ? quoteAmountFromWeightedLotsForDecimals(baseDecimals, quoteDecimals, price * qty)
      : baseAmountFromLotsForDecimals(baseDecimals, qty);
    const payerIsLeft = !offer.makerIsLeft;
    const key = `${offer.accountId}:${offer.wantTokenId}:${payerIsLeft ? 'L' : 'R'}`;
    const available = awaitsTokenDebit(pass, offer.accountId, account, offer.wantTokenId)
      ? 0n
      : effectiveAccountOutCapacity(account, offer.wantTokenId, payerIsLeft, {
          includeSwapOffers: (account.state.subcontracts?.size ?? 0) > 0,
          excludeOfferId: offer.offerId,
        }) - queuedDebit(account, offer.accountId, offer.wantTokenId, payerIsLeft);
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
