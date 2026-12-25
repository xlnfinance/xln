import { haltRuntimeFailure } from '../../../../../protocol/errors/failure-taxonomy';

import type { EntityState } from '../../../../types';
import { type BookState, type OrderbookExtState } from '../../../../../books/swap';
import { createStructuredLogger } from '../../../../../support/logger';
import { sortSwapOffersForOrderbook, swapKey, type WorkingOrderbookOffer } from '../../../../../books/swap/swap-execution';
import { type CrossJurisdictionFillInstruction } from '../../../../../extensions/cross-j/orderbook';
import { CATALOG_TOKENS } from '../../../../../jurisdiction/machine/config/default-tokens';
import { type AccountTxTarget } from './queue';
import type { MatchResult } from './offers';
import { splitWorkingOrderbookOffers, type OrderbookProcessOptions } from './helpers';
import { finalizeCrossOrderbookFills } from './cross/fills';
import { processCrossOrderbookOffer } from './cross/offer';
import { createCrossOrderbookPass } from './cross/pass';
import type { CrossOrderbookProcessInput } from './cross/types';
import { createSameOrderbookPass, zeroFillCancelTotal, type SameOrderbookProcessInput } from './same/pass';
import { processSameOrderbookOffer, resumeCrossedSameOrderbookPair } from './same/offer';

const orderbookSameLog = createStructuredLogger('orderbook.same');

const finalBookUpdates = (
  updates: readonly { pairId: string; book: BookState }[],
): { pairId: string; book: BookState }[] => {
  // A matching pass may apply hundreds of offers to one hot pair. Intermediate
  // immutable books are private working states; publishing each one rebuilt
  // the same Patricia path and storage marker once per order. Commit exactly
  // the final state of every touched pair, preserving first-touch pair order.
  const byPair = new Map<string, BookState>();
  for (const update of updates) byPair.set(update.pairId, update.book);
  return Array.from(byPair, ([pairId, book]) => ({ pairId, book }));
};

const processCrossJurisdictionOrderbookOffers = (input: CrossOrderbookProcessInput): void => {
  const pass = createCrossOrderbookPass(input);
  for (const offer of input.crossJurisdictionSwapOffers) {
    processCrossOrderbookOffer(pass, offer);
  }
  finalizeCrossOrderbookFills(pass);
};

const processSameAccountOrderbookOffers = (
  input: SameOrderbookProcessInput,
  resumePairIds: readonly string[],
): void => {
  const pass = createSameOrderbookPass(input);
  for (const offer of input.sameAccountSwapOffers) {
    processSameOrderbookOffer(pass, offer);
  }
  for (const pairId of Array.from(new Set(resumePairIds)).sort()) {
    if (!pairId.startsWith('cross:')) resumeCrossedSameOrderbookPair(pass, pairId);
  }
  const zeroFillCancels = zeroFillCancelTotal(pass);
  if (pass.pairSweepCount === 0 && zeroFillCancels === 0) return;
  // Bounded reason categories, so one line explains every offer this pass
  // destroyed without a fill. Self-trade prevention and price bands are normal
  // market outcomes, so this stays a debug aggregate: neither a per-offer line
  // nor a warning for an expected result belongs in a live Hub log.
  orderbookSameLog.debug('pass.summary', {
    offers: input.sameAccountSwapOffers.length,
    pairSweep: pass.pairSweepCount,
    zeroFillCancels,
    byReason: Object.fromEntries(
      Array.from(pass.zeroFillCancels).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    ),
  });
};

/**
 * Shared orderbook matcher for both same-chain and cross-chain swaps.
 *
 * Hard invariants:
 * - same-chain rows require an offer already stored in account.swapOffers
 * - cross-chain rows require an admitted cross book route
 * - same-chain fills settle with account-level swap_resolve
 * - cross-chain fills are Hub-internal progress (never an Account tx); the
 *   hash-ledger pull close settles both legs at the final ratio
 * - cross-chain partial fills keep the existing book row alive; terminal fills
 *   and explicit cancels remove it permanently
 * - never refresh/repair a book row from route data; admitted cross routes may
 *   only validate existing row metadata and produce fill progress
 *
 * The orderbook is one hot-cache matcher. Same/cross differ only in
 * materialization and post-match settlement.
 */
export function processOrderbookSwaps(
  hubState: EntityState,
  swapOffers: WorkingOrderbookOffer[],
  options: OrderbookProcessOptions,
): MatchResult {
  const accountTxs: AccountTxTarget[] = [];
  const crossJurisdictionFills: CrossJurisdictionFillInstruction[] = [];
  const bookUpdates: { pairId: string; book: BookState }[] = [];
  const ext = hubState.orderbookExt as OrderbookExtState | undefined;
  if (!ext) return { accountTxs, crossJurisdictionFills, bookUpdates };
  const splitOffers = splitWorkingOrderbookOffers(swapOffers);
  const sameAccountSwapOffers = sortSwapOffersForOrderbook(splitOffers.sameAccountSwapOffers);
  const crossJurisdictionSwapOffers = sortSwapOffersForOrderbook(splitOffers.crossJurisdictionSwapOffers);
  const minTradeSize = ext.hubProfile?.minTradeSize ?? 0n;
  const swapTakerFeeBpsRaw = hubState.hubRebalanceConfig?.swapTakerFeeBps;
  const swapTakerFeeBps = Number.isFinite(Number(swapTakerFeeBpsRaw))
    ? Math.max(0, Math.min(10_000, Math.floor(Number(swapTakerFeeBpsRaw))))
    : 0;
  // Pair books stay hot within this pass so same-tick offers see each other's exact fills.
  // The book is a deterministic projection of Account offers and admitted cross routes, not a second owner of order lifecycle.
  const bookCache = new Map<string, BookState>();
  // Cross-j orders settle through fill notices and pull clearing. The book
  // row is never refreshed from route data: the admitted route must match it exactly.
  const rejectInvalidCrossOffer = (accountId: string, offerId: string, reason: string): never => {
    throw haltRuntimeFailure(
      'ORDERBOOK_LIVE_PROJECTION_REJECT',
      `ORDERBOOK_LIVE_PROJECTION_REJECT: account=${accountId} offer=${offerId} reason=${reason}`,
    );
  };
  processCrossJurisdictionOrderbookOffers({
    hubState,
    ext,
    crossJurisdictionSwapOffers,
    bookCache,
    bookUpdates,
    crossJurisdictionFills,
    rejectInvalidCrossOffer,
  });
  processSameAccountOrderbookOffers(
    {
      hubState,
      ext,
      sameAccountSwapOffers,
      tokenDecimals: new Map(options.tokenRegistry.map(token => [token.tokenId, token.decimals])),
      // Only a committed reference row whose asset matches the catalog slot may
      // opt into the built-in pair policy mid; an unrelated asset listed at id 1
      // (for example TRX at slot 1) stays unanchored for policy-mid bounds and
      // keeps exact wire parity with Rust `swapbook/policy.rs`.
      anchoredTokenIds: new Set(
        (hubState.config.jurisdiction?.usdReferenceTokens ?? [])
          .filter(row => CATALOG_TOKENS[row.tokenId - 1]?.symbol === row.asset)
          .map(row => row.tokenId),
      ),
      minTradeSize,
      swapTakerFeeBps,
      bookCache,
      bookUpdates,
      accountTxs,
      // Seed resolutions already staged in Stage 2 (e.g. same-frame swap_cancel_request)
      // so matching never queues a duplicate swap_resolve that halts Stage-3 workers.
      queuedSwapResolutions: new Set(sameAccountSwapOffers.flatMap(({ accountId }) =>
        (options.stagedAccountTxs?.(accountId) ?? []).flatMap(tx =>
          tx.type === 'swap_resolve' ? [swapKey(accountId, tx.data.offerId)] : []))),
      stagedAccountTxs: options.stagedAccountTxs ?? (() => []),
    },
    options.resumeSamePairIds ?? [],
  );

  return {
    accountTxs,
    crossJurisdictionFills,
    bookUpdates: finalBookUpdates(bookUpdates),
  };
}
