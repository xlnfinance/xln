import { haltRuntimeFailure } from "../../../../../../protocol/errors/failure-taxonomy";

import { createStructuredLogger, shortOrder } from '../../../../../../support/logger';
import { compareCanonicalText } from '../../../../../../books/swap/swap-execution';
import {
  buildCrossJurisdictionCancelInstruction,
  buildCrossJurisdictionFillInstruction,
  crossJurisdictionExecutionAmounts,
  type CrossJurisdictionFillInstruction,
} from '../../../../../../extensions/cross-j/orderbook';
import { crossJurisdictionAssetKey } from '../../../../../../extensions/cross-j/market';
import { parseNamespacedOrderId } from '../helpers';
import { removeCrossBookOrderAfterFill } from './book';
import { requireCrossMarketOffer } from './pass';
import type { CrossOrderbookPass } from './types';

const orderbookCrossLog = createStructuredLogger('orderbook.cross');

const assertCrossFillConservation = (netByAsset: ReadonlyMap<string, bigint>): void => {
  const mismatches = [...netByAsset.entries()]
    .filter(([, net]) => net !== 0n)
    .sort(([left], [right]) => compareCanonicalText(left, right));
  if (mismatches.length > 0) {
    throw haltRuntimeFailure("CROSS_J_TRADE_CONSERVATION_FAILED", `CROSS_J_TRADE_CONSERVATION_FAILED:` +
      mismatches.map(([asset, net]) => `${asset}=${net}`).join(','));
  }
};

/**
 * Fill progress is Hub-internal. The matcher records exact progress per order;
 * the Entity frame applies it to the admitted route (book owner) and to the
 * source Hub route mirror, and the ladder reveal at close settles both
 * Account legs. Nothing here enters a bilateral Account frame.
 */
export const finalizeCrossOrderbookFills = (pass: CrossOrderbookPass): void => {
  const planned: { pairId: string; instruction: CrossJurisdictionFillInstruction }[] = [];
  // Conservation is over every executed amount, also below one uint16 step (Rust nets the same set).
  const netByAsset = new Map<string, bigint>();
  // Preserve positional trade-execution insertion order rather than sorting by
  // orderId (RJEA positional-output invariant).
  for (const [orderId, fill] of pass.aggregatedFills) {
    const meta = requireCrossMarketOffer(pass, orderId);
    const execution = crossJurisdictionExecutionAmounts(meta, fill);
    if (execution) {
      const sourceKey = crossJurisdictionAssetKey(meta.route.source.jurisdiction, meta.route.source.tokenId);
      const targetKey = crossJurisdictionAssetKey(meta.route.target.jurisdiction, meta.route.target.tokenId);
      netByAsset.set(sourceKey, (netByAsset.get(sourceKey) ?? 0n) - execution.executionSourceAmount);
      netByAsset.set(targetKey, (netByAsset.get(targetKey) ?? 0n) + execution.executionTargetAmount);
    }
    const { accountId, offerId } = parseNamespacedOrderId(
      orderId,
      'ORDERBOOK_CROSS_J_MALFORMED_FILL_ORDER',
    );
    // The taker's remainder is cancelled even when nothing of it traded.
    const instruction = buildCrossJurisdictionFillInstruction(accountId, offerId, orderId, meta, fill) ?? (fill.cancelRemainder ? buildCrossJurisdictionCancelInstruction(accountId, offerId, orderId, meta.route) : null);
    if (instruction) planned.push({ pairId: meta.pairId, instruction });
  }
  assertCrossFillConservation(netByAsset);
  for (const { pairId, instruction } of planned) {
    orderbookCrossLog.debug('fill', {
      account: shortOrder(instruction.accountId, 12),
      offer: shortOrder(instruction.offerId, 12),
      cancel: instruction.cancelRemainder,
      seq: instruction.fillSeq,
    });
    if (instruction.cancelRemainder) removeCrossBookOrderAfterFill(pass, pairId, instruction.orderId, 'cross-fill-terminal');
    pass.crossJurisdictionFills.push(instruction);
  }
};
