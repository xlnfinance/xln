import { halt } from '../../../../processing/failures';
import {
  commitBookOverlay,
  forkBookState,
  getBookOrder,
  materializeCommittedRemainder,
  OrderbookCapacityError,
  reduceBookOrderQuantity,
  type BookOrderState,
} from '../../../../../../books/swap';
import { BookPageSequenceExhaustedError } from '../../../../../../books/swap/pages/page';
import { compareCanonicalText } from '../../../../../../books/swap/swap-execution';
import { applyCrossJurisdictionFillProgress } from '../../../../../../extensions/cross-j';
import { buildCrossJurisdictionFillProgressData } from '../../../../../../extensions/cross-j/fill-notice';
import {
  buildCrossJurisdictionFillInstruction,
  buildCrossJurisdictionMarketOffer,
  type CrossJurisdictionFillInstruction,
  type CrossMarketOffer,
} from '../../../../../../extensions/cross-j/orderbook';
import { crossJurisdictionAssetKey } from '../../../../../../extensions/cross-j/market';
import { createStructuredLogger, shortOrder } from '../../../../../../support/logger';
import { aggregateTradeFills, crossMarketOfferLots, parseNamespacedOrderId } from '../helpers';
import { removeCrossBookOrder } from './book';
import { requireCrossMarketOffer } from './pass';
import type { CrossOrderbookPass, PreparedCrossOffer } from './types';

const orderbookCrossLog = createStructuredLogger('orderbook.cross');

const assertCrossFillConservation = (netByAsset: ReadonlyMap<string, bigint>): void => {
  const mismatches = [...netByAsset.entries()]
    .filter(([, net]) => net !== 0n)
    .sort(([left], [right]) => compareCanonicalText(left, right));
  if (mismatches.length > 0) {
    throw halt('CROSS_J_TRADE_CONSERVATION_FAILED', mismatches.map(([asset, net]) => `${asset}=${net}`).join(','));
  }
};

/**
 * One command can hit several makers. Keep its first-trade order for notices,
 * but release completed rows before appending the taker's one possible remainder.
 * The next command sees the same exact progress and rounded lots as a new frame.
 */
export const projectCrossTrades = (
  pass: CrossOrderbookPass,
  { committedBook, namespacedOrderId: takerId }: PreparedCrossOffer,
  trades: Parameters<typeof aggregateTradeFills>[0],
  staleMakers: readonly Readonly<BookOrderState>[],
  cancelTakerRemainder: boolean,
): boolean => {
  const book = forkBookState(committedBook);
  for (const maker of staleMakers) removeCrossBookOrder(book, maker);
  const planned: { instruction: CrossJurisdictionFillInstruction; market?: CrossMarketOffer }[] = [];
  const netByAsset = new Map<string, bigint>();
  let remainder: Parameters<typeof materializeCommittedRemainder>[1] | undefined;
  for (const [orderId, fill] of aggregateTradeFills(trades)) {
    const meta = requireCrossMarketOffer(pass, orderId);
    const { accountId, offerId } = parseNamespacedOrderId(orderId, 'ORDERBOOK_CROSS_J_MALFORMED_FILL_ORDER');
    const instruction = buildCrossJurisdictionFillInstruction(accountId, offerId, orderId, meta, {
      ...fill,
      cancelRemainder: orderId === takerId && cancelTakerRemainder,
    });
    if (!instruction) throw halt('CROSS_J_FILL_PROGRESS_INVALID', offerId);
    const { source, target } = meta.route;
    const debit = crossJurisdictionAssetKey(source.jurisdiction, source.tokenId);
    const credit = crossJurisdictionAssetKey(target.jurisdiction, target.tokenId);
    netByAsset.set(debit, (netByAsset.get(debit) ?? 0n) - instruction.executionSourceAmount);
    netByAsset.set(credit, (netByAsset.get(credit) ?? 0n) + instruction.executionTargetAmount);
    const next = applyCrossJurisdictionFillProgress(
      meta.route, buildCrossJurisdictionFillProgressData(instruction), pass.hubState.timestamp,
    );
    if (!next) throw halt('CROSS_J_FILL_PROGRESS_INVALID', offerId);
    const row = getBookOrder(book, orderId);
    if (instruction.cancelRemainder || next.status !== 'partially_filled') {
      if (row) removeCrossBookOrder(book, row);
      planned.push({ instruction });
      continue;
    }
    const market = buildCrossJurisdictionMarketOffer(
      { ...meta.offer, crossJurisdiction: next }, pass.hubState.entityId,
    );
    if (!market) throw halt('CROSS_J_BOOK_PROGRESS_MARKET_INVALID', offerId);
    planned.push({ instruction, market });
    const qtyLots = crossMarketOfferLots(market);
    if (row) {
      if (row.qtyLots !== qtyLots) commitBookOverlay(reduceBookOrderQuantity(book, orderId, qtyLots));
    } else {
      if (orderId !== takerId) throw halt('CROSS_J_BOOK_PROGRESS_ORDER_MISSING', offerId);
      remainder = { orderId, ownerId: market.makerId, side: market.side, priceTicks: market.priceTicks, qtyLots };
    }
  }
  assertCrossFillConservation(netByAsset);
  if (remainder) {
    // A better ask can leave enough signed dust for another whole lot at the bid.
    // Refuse the entire command if the preview missed that slot and no slot remains.
    try {
      commitBookOverlay(materializeCommittedRemainder(book, remainder));
    } catch (error) {
      if (error instanceof OrderbookCapacityError || error instanceof BookPageSequenceExhaustedError) return false;
      throw error;
    }
  }
  commitBookOverlay(book);
  for (const { instruction, market } of planned) {
    const { orderId, accountId, offerId, cancelRemainder, fillSeq } = instruction;
    if (market) pass.crossLiveOfferMeta.set(orderId, market);
    pass.crossJurisdictionFills.push(instruction);
    pass.seenOrderIds.add(orderId);
    orderbookCrossLog.debug('fill', {
      account: shortOrder(accountId, 12), offer: shortOrder(offerId, 12), cancel: cancelRemainder, seq: fillSeq,
    });
  }
  return true;
};
