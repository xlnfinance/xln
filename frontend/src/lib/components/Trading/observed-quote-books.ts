import { getSwapPairOrientation } from '@xln/core/account/utils';
import type { ObservedMarketQuoteBookRecord, ObservedMarketQuoteOrderRecord } from '@xln/core/account/credit-policy/types';
import { entityTokenUsdAnchors, getJurisdictionIdentityRef } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import type { JurisdictionConfig, RuntimeAdapter } from '@xln/core/node/api/public/runtime-module';
import { asTokenId, MAX_TOKEN_ID } from '@xln/core/protocol/units';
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

type Creditor = {
  entityId: string;
  timestamp: number;
  config: { jurisdiction?: Pick<JurisdictionConfig, 'chainId' | 'depositoryAddress' | 'usdReferenceTokens'> };
};

type MarketBook = Pick<RelayMarketSnapshotPayload, 'pairId' | 'jurisdictionRef' | 'bids' | 'asks'> & {
  sources: readonly Pick<RelayMarketSource, 'hubEntityId' | 'jurisdictionRef'>[];
};

/** Keep the source and complete stack attached until the credit book has been checked. */
export function observedQuoteBook(
  snapshot: MarketBook,
  hubEntityId: string,
  expectedRef: string,
  creditor: Creditor,
): ObservedMarketQuoteBookRecord | undefined {
  const debtor = hubEntityId.trim().toLowerCase();
  const normalizedRef = expectedRef.trim().toLowerCase();
  const jurisdiction = creditor.config?.jurisdiction;
  if (!Number.isSafeInteger(creditor.timestamp) || creditor.timestamp < 0 ||
      getJurisdictionIdentityRef(jurisdiction) !== normalizedRef) return undefined;
  // An idle Entity's last frame can predate every live order. Screen future
  // orders here. The runtime checks the signed update against its frame time.
  const maxPlacedAtMs = Date.now();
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
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a <= 0 || b <= 0 || a > MAX_TOKEN_ID || b > MAX_TOKEN_ID || a === b) return undefined;
  const pair = getSwapPairOrientation(a, b);
  if (pair.pairId !== snapshot.pairId) return undefined;
  // Registry IDs are local to a Depository. Only committed reference rows prove
  // decimals here. An unverified asset must never borrow a catalog slot's scale.
  const anchor = entityTokenUsdAnchors(jurisdiction);
  const base = anchor(asTokenId(pair.baseTokenId));
  const quote = anchor(asTokenId(pair.quoteTokenId));
  if (base.kind !== 'anchored' || quote.kind !== 'anchored') return undefined;
  return {
    pairId: pair.pairId,
    baseTokenDecimals: base.decimals,
    quoteTokenDecimals: quote.decimals,
    bids,
    asks,
  };
}

type QuoteBooks = Record<string, ObservedMarketQuoteBookRecord>;

export async function fetchRelayObservedQuoteBooks(
  relayUrl: string | null | undefined,
  hubEntityId: string,
  expectedJurisdictionRef: string,
  adapter: RuntimeAdapter | null,
  entityId: string,
  pairIds: readonly string[] = ['1/2'],
  timeoutMs = 1_200,
): Promise<QuoteBooks | undefined> {
  const hub = hubEntityId.trim().toLowerCase();
  const books = await fetchRelayObservedQuoteBooksByHub(
    relayUrl, [hub], expectedJurisdictionRef, adapter, entityId, pairIds, timeoutMs,
  );
  return books.get(hub);
}

/** One creditor read and one deadline shared by the read and every relay subscription. */
export async function fetchRelayObservedQuoteBooksByHub(
  relayUrl: string | null | undefined,
  hubEntityIds: readonly string[],
  expectedJurisdictionRef: string,
  adapter: Pick<RuntimeAdapter, 'read'> | null,
  entityId: string,
  pairIds: readonly string[] = ['1/2'],
  timeoutMs = 1_200,
): Promise<Map<string, QuoteBooks>> {
  const books = new Map<string, QuoteBooks>();
  const expectedRef = expectedJurisdictionRef.trim().toLowerCase();
  if (!relayUrl || !adapter || !hubEntityIds.length || !pairIds.length ||
      !parseJurisdictionStackIdentity(expectedRef)) return books;
  const owner = entityId.trim().toLowerCase();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    const creditor = await Promise.race([
      adapter.read<Creditor>('entity/' + encodeURIComponent(owner)),
      deadline,
    ]);
    if (!creditor || creditor.entityId?.toLowerCase() !== owner ||
        getJurisdictionIdentityRef(creditor.config?.jurisdiction) !== expectedRef) return books;
    const { url } = resolveOrderbookRelayWsUrl(relayUrl, typeof window === 'undefined' ? null : window.location);
    if (!url || typeof WebSocket === 'undefined') return books;
    const hubs = new Set(hubEntityIds.map(id => id.trim().toLowerCase()));
    await Promise.all([...hubs].map(async hub => {
      const quotes = await subscribeToBooks(url, hub, expectedRef, creditor, pairIds, deadline);
      if (quotes) books.set(hub, quotes);
    }));
  } catch (error) {
    console.warn('Unable to verify the creditor market context. Skipping optional quotes.', error);
  } finally {
    clearTimeout(timer);
  }
  return books;
}

function subscribeToBooks(
  url: string,
  debtorLower: string,
  expectedRef: string,
  creditor: Creditor,
  pairIds: readonly string[],
  deadline: Promise<undefined>,
): Promise<QuoteBooks | undefined> {
  const wanted = new Set(pairIds);
  const collected: Record<string, ObservedMarketQuoteBookRecord> = {};

  return new Promise(resolve => {
    let done = false;
    let socket: WebSocket | null = null;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        socket?.close();
      } catch {
        // Closing an already-failed socket is harmless.
      }
      resolve(Object.keys(collected).length > 0 ? collected : undefined);
    };
    void deadline.then(finish);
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
        const book = observedQuoteBook(msg.payload, debtorLower, expectedRef, creditor);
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
