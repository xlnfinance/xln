import { getSwapPairOrientation, getTokenInfo } from '@xln/core/account/utils';
import type { ObservedMarketQuoteBookRecord, ObservedMarketQuoteOrderRecord } from '@xln/core/account/credit-policy/types';
import { parseJurisdictionStackIdentity } from '@xln/core/jurisdiction/machine/jurisdiction-stack';
import type { RelayMarketSnapshotPayload, RelayMarketSource } from '@xln/core/node/network/relay/market/aggregate';
import type { MarketSideLevel } from '@xln/core/node/network/relay/market/snapshot';
import { decodeMarketWireResponse, encodeMarketWireMessage } from '@xln/core/node/network/relay/market/wire';
import { resolveOrderbookRelayWsUrl } from './orderbook-relay-url';

const POSITIVE_INT_TEXT_RE = /^[1-9]\d*$/;

const toObservedOrders = (
  levels: readonly MarketSideLevel[],
  debtorLower: string,
  seen: Set<string>,
  maxPlacedAtMs: number,
): ObservedMarketQuoteOrderRecord[] | null => {
  const out: ObservedMarketQuoteOrderRecord[] = [];
  for (const level of levels) {
    if (!POSITIVE_INT_TEXT_RE.test(level.price)) continue;
    // Aggregated size can include the debtor, expired, or future-dated orders at the same price.
    for (const quote of level.quotes ?? []) {
      const owner = quote.ownerId.trim().toLowerCase();
      const id = quote.orderId.trim().toLowerCase();
      if (
        !/^0x[0-9a-f]{64}$/.test(owner) ||
        owner === debtorLower ||
        !id ||
        id.startsWith(debtorLower + ':') ||
        !Number.isSafeInteger(quote.placedAt) ||
        quote.placedAt <= 0 ||
        quote.placedAt > maxPlacedAtMs ||
        !POSITIVE_INT_TEXT_RE.test(quote.qtyLots)
      ) {
        continue;
      }
      if (seen.has(id)) return null;
      seen.add(id);
      if (out.length < 64) {
        out.push({
          orderId: id,
          ownerId: owner,
          priceTicks: level.price,
          qtyLots: quote.qtyLots,
          placedAt: quote.placedAt,
        });
      }
    }
  }
  return out;
};

type MarketBook = Pick<RelayMarketSnapshotPayload, 'pairId' | 'jurisdictionRef' | 'bids' | 'asks'> & {
  sources: readonly Pick<RelayMarketSource, 'hubEntityId' | 'jurisdictionRef'>[];
};

/** Keep the source and complete stack attached until the credit book has been checked. */
export function observedQuoteBook(
  snapshot: MarketBook,
  hubEntityId: string,
  expectedRef: string,
  maxPlacedAtMs = Date.now(),
): ObservedMarketQuoteBookRecord | undefined {
  const debtor = hubEntityId.trim().toLowerCase();
  const normalizedRef = expectedRef.trim().toLowerCase();
  const [source] = snapshot.sources;
  if (!/^0x[0-9a-f]{64}$/.test(debtor) || !parseJurisdictionStackIdentity(normalizedRef) ||
      snapshot.jurisdictionRef.trim().toLowerCase() !== normalizedRef ||
      !source || snapshot.sources.length !== 1 || source.hubEntityId.trim().toLowerCase() !== debtor ||
      source.jurisdictionRef.trim().toLowerCase() !== normalizedRef) return undefined;
  const seen = new Set<string>();
  const bids = toObservedOrders(snapshot.bids, debtor, seen, maxPlacedAtMs);
  const asks = toObservedOrders(snapshot.asks, debtor, seen, maxPlacedAtMs);
  if (!bids || !asks || (bids.length === 0 && asks.length === 0)) return undefined;
  const parts = snapshot.pairId.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1] ||
      !POSITIVE_INT_TEXT_RE.test(parts[0]) || !POSITIVE_INT_TEXT_RE.test(parts[1])) return undefined;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a <= 0 || b <= 0 || a === b) return undefined;
  const pair = getSwapPairOrientation(a, b);
  if (pair.pairId !== snapshot.pairId) return undefined;
  return {
    pairId: pair.pairId,
    baseTokenDecimals: getTokenInfo(pair.baseTokenId).decimals,
    quoteTokenDecimals: getTokenInfo(pair.quoteTokenId).decimals,
    bids,
    asks,
  };
}

/**
 * Fetches fresh non-debtor resting orderbook quotes from the stack relay with a
 * tight deadline. Returns undefined cleanly when offline or unsupported.
 */
export async function fetchRelayObservedQuoteBooks(
  relayUrl: string | null | undefined,
  hubEntityId: string,
  expectedJurisdictionRef: string,
  pairIds: readonly string[] = ['1/2'],
  timeoutMs = 1_200,
): Promise<Record<string, ObservedMarketQuoteBookRecord> | undefined> {
  if (!relayUrl || typeof WebSocket === 'undefined' || pairIds.length === 0) return undefined;
  const expectedRef = expectedJurisdictionRef.trim().toLowerCase();
  if (!parseJurisdictionStackIdentity(expectedRef)) return undefined;
  const resolution = resolveOrderbookRelayWsUrl(
    relayUrl,
    typeof window === 'undefined' ? null : window.location,
  );
  const url = resolution.url;
  if (!url) return undefined;
  const debtorLower = hubEntityId.trim().toLowerCase();
  const wanted = new Set(pairIds);
  const collected: Record<string, ObservedMarketQuoteBookRecord> = {};

  return new Promise(resolve => {
    let done = false;
    let socket: WebSocket | null = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {
        // Closing an already-failed socket is harmless.
      }
      resolve(Object.keys(collected).length > 0 ? collected : undefined);
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      socket = new WebSocket(url);
    } catch {
      finish();
      return;
    }
    socket.onopen = () => {
      if (done || !socket) return;
      socket.send(
        encodeMarketWireMessage({
          type: 'market_subscribe',
          id: `credit_quotes_${Date.now()}`,
          replace: true,
          hubEntityIds: [debtorLower],
          pairs: [...pairIds],
          depth: 20,
        }),
      );
    };
    socket.onmessage = event => {
      if (done) return;
      try {
        const msg = decodeMarketWireResponse(typeof event.data === 'string' ? event.data : String(event.data));
        if (msg.type !== 'market_snapshot' || !wanted.has(msg.payload.pairId)) return;
        const book = observedQuoteBook(msg.payload, debtorLower, expectedRef, Date.now());
        if (!book) return;
        collected[book.pairId] = book;
        if (Object.keys(collected).length >= wanted.size) finish();
      } catch {
        // Ignore unrelated frames while waiting for matching snapshots.
      }
    };
    socket.onerror = finish;
    socket.onclose = finish;
  });
}
