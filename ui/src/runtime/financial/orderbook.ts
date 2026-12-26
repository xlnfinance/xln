import { siteOrigin } from '@xln/core/support/site-origin';
import { useEffect, useMemo, useState } from 'react';
import type { StorageEntityCoreDoc } from '@xln/core/node/storage/types';
import type { RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapterPortableBookPage } from '@xln/core/node/api/runtime-adapter/read/compact-view';
import { decodeMarketWireResponse, encodeMarketWireMessage } from '@xln/core/node/network/relay/market/wire';
import type { RelayMarketSnapshotPayload } from '@xln/core/node/network/relay/market/aggregate';
import type { MarketSideLevel } from '@xln/core/node/network/relay/market/snapshot';
import { getSwapPairOrientation } from '@xln/core/account/utils';
import { getSwapLotScaleForDecimals } from '@xln/core/books/swap/types';
import { selectRelaySnapshot, selectOrderbookSource } from './relay-book-snapshot';
import {
  resolveOrderbookRelayWsUrl,
  type BrowserLocationLike,
} from '@xln/frontend/lib/components/Trading/orderbook-relay-url';
import { getAdapter } from '../adapter';
import { useAdapterRead } from '../hooks';
import { useApp } from '../store';
import type { CrossBookMarket } from './cross-book';
import { normalizeId } from './movement-projection';

export type BookLevel = {
  priceTicks: bigint;
  /** Base amount at this price, raw base units. */
  size: bigint;
  /** Cumulative base amount from the best price down to this level. */
  total: bigint;
  orders: number;
  /** True when one of this wallet's own offers rests here. */
  own: boolean;
  /** Proven maker identities; absent ownership never establishes external liquidity. */
  ownerIds: readonly string[];
  /** Proven Hub entity IDs quoting this level (single hub or merged relay book). */
  sourceHubEntityIds: readonly string[];
};

export type BookView = {
  pairId: string;
  baseTokenId: number;
  quoteTokenId: number;
  minTradeSize: bigint | null;
  /** Best price first on both sides. */
  bids: BookLevel[];
  asks: BookLevel[];
  spreadTicks: bigint | null;
  lastTradeTicks: bigint | null;
  status: 'live' | 'syncing' | 'no-market' | 'unavailable';
  source: 'hosted' | 'relay';
  updatedAt: number;
  error: string | null;
};

export { quoteAtBestLevel, smallestGiveAtPrice, swapMinimumError, swapPriceBandError } from './orderbook-quote';

// Hosted hub: the committed BookState through the canonical books read.

type HostedBookLevels = RuntimeAdapterPortableBookPage['items'][number]['book']['bidLevels'];

function hostedLevels(
  levels: HostedBookLevels,
  ownEntityId: string,
  lotScale: bigint,
  hubId: string,
): BookLevel[] {
  const own = normalizeId(ownEntityId);
  const sourceHubEntityIds = hubId ? [hubId] : [];
  let running = 0n;
  return levels.map(level => {
    const size = level.qtyLots * lotScale;
    running += size;
    return {
      priceTicks: level.priceTicks,
      size,
      total: running,
      orders: level.orderCount,
      ownerIds: level.ownerIds,
      sourceHubEntityIds,
      own: level.ownerIds.some(id => normalizeId(id) === own),
    };
  });
}

// Relay market stream for hubs this runtime does not host.

function relayLevels(levels: MarketSideLevel[], ownEntityId: string, lotScale: bigint): BookLevel[] {
  const own = normalizeId(ownEntityId);
  return levels.map(level => ({
    priceTicks: BigInt(level.price),
    size: BigInt(level.size) * lotScale,
    total: BigInt(level.total) * lotScale,
    orders: Number(level.orderCount ?? 1),
    ownerIds: level.ownerIds ?? [],
    sourceHubEntityIds: (level.sourceHubEntityIds ?? []).map(normalizeId).filter(Boolean),
    own: (level.ownerIds ?? []).some(id => normalizeId(id) === own),
  }));
}

const RELAY_STALE_MS = 15_000;
const RELAY_HANDSHAKE_CLOSE_GRACE_MS = 1_000;
const RELAY_RETRY_FIRST_MS = 1_000;
const RELAY_RETRY_LONGEST_MS = 30_000;

/** One current relay subscription for the selected hub and pair. */
function useRelayBook(input: {
  enabled: boolean;
  hubId: string;
  mergeHubs?: boolean;
  expectedJurisdictionRef?: string;
  relayUrl: string;
  pairId: string;
  depth: number;
  ownEntityId: string;
  lotScale: bigint;
  pageLocation?: BrowserLocationLike;
}) {
  const [latestSnapshot, setSnapshot] = useState<RelayMarketSnapshotPayload | null>(null);
  const [status, setStatus] = useState<BookView['status']>('syncing');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!input.enabled || !input.hubId || !input.pairId) return;
    setSnapshot(null);
    const resolution = resolveOrderbookRelayWsUrl(
      input.relayUrl,
      input.pageLocation ?? (typeof window === 'undefined' ? null : new URL(siteOrigin())),
    );
    if (!resolution.url) {
      setStatus('unavailable');
      setError(resolution.unavailableReason || 'RELAY_URL_UNAVAILABLE');
      return;
    }
    const url = resolution.url;
    let socket: WebSocket | null = null;
    let disposed = false;
    let seq = 0;
    let failures = 0;
    let silent = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const scheduleRetry = () => {
      if (disposed) return;
      clearTimeout(retry);
      retry = setTimeout(connect, Math.min(RELAY_RETRY_LONGEST_MS, RELAY_RETRY_FIRST_MS * 2 ** failures++));
    };
    const unavailable = (reason: string) => {
      if (disposed) return;
      clearTimeout(deadline);
      setSnapshot(null);
      setStatus('unavailable');
      setError(reason);
    };
    // Expiry must render even when the relay sends nothing and no other state changes.
    const awaitResponse = (remainingMs: number) => {
      clearTimeout(deadline);
      silent = false;
      deadline = setTimeout(() => {
        silent = true;
        unavailable('The market feed is not responding. Waiting for fresh prices.');
      }, remainingMs);
    };
    const release = (unused: WebSocket | null) => {
      if (unused?.readyState === WebSocket.CONNECTING) {
        // A market switch or Strict Mode cleanup can precede the opening handshake.
        // Let onopen close the unused socket, with a deadline if the relay never answers.
        setTimeout(() => unused.close(), RELAY_HANDSHAKE_CLOSE_GRACE_MS);
        return;
      }
      if (unused?.readyState !== WebSocket.OPEN) return;
      try {
        unused.send(
          encodeMarketWireMessage({
            type: 'market_unsubscribe',
            id: `market_unsub_${Date.now()}`,
            pairs: [input.pairId],
          }),
        );
      } finally {
        unused.close();
      }
    };
    const connect = () => {
      if (disposed) return;
      clearTimeout(retry);
      const previous = socket;
      const current = new WebSocket(url);
      socket = current;
      release(previous);
      awaitResponse(RELAY_STALE_MS);
      current.onopen = () => {
        if (disposed || socket !== current) {
          current.close();
          return;
        }
        current.send(
          encodeMarketWireMessage({
            type: 'market_subscribe',
            id: `market_sub_${Date.now()}_${++seq}`,
            replace: true,
            ...(input.mergeHubs ? {} : { hubEntityIds: [input.hubId] }),
            pairs: [input.pairId],
            depth: input.depth,
          }),
        );
      };
      current.onmessage = event => {
        if (socket !== current) return;
        // The market wire is tagged JSON text; the decoder parses it itself. Binary frames are not market messages.
        if (typeof event.data !== 'string') return;
        let message: ReturnType<typeof decodeMarketWireResponse>;
        try {
          message = decodeMarketWireResponse(event.data);
        } catch (decodeError) {
          unavailable(decodeError instanceof Error ? decodeError.message : String(decodeError));
          return;
        }
        if (message.type === 'market_snapshot') {
          const payload = selectRelaySnapshot(
            message.payload,
            input.hubId,
            input.pairId,
            input.mergeHubs === true,
            input.expectedJurisdictionRef,
          );
          if (!payload) return;
          const remainingMs = Math.min(RELAY_STALE_MS, RELAY_STALE_MS - (Date.now() - payload.updatedAt));
          if (remainingMs <= 0) {
            unavailable('The market prices are out of date. Waiting for fresh prices.');
            return;
          }
          failures = 0;
          awaitResponse(remainingMs);
          setSnapshot(payload);
          setError(null);
          setStatus('live');
        } else if (message.type === 'market_status') {
          failures = 0;
          clearTimeout(deadline);
          setSnapshot(null);
          setError(null);
          setStatus('no-market');
        } else if (message.type === 'error') {
          unavailable(message.error);
          scheduleRetry();
        }
      };
      current.onerror = () => {
        if (socket === current) unavailable('The market connection failed. Connecting again.');
      };
      current.onclose = () => {
        if (disposed || socket !== current) return;
        unavailable('The market connection closed. Connecting again.');
        scheduleRetry();
      };
    };
    // A sleeping phone loses the connection, often without a word. Nobody should wait for the next attempt then.
    const wake = () => {
      const lost = silent || (socket !== null && socket.readyState > WebSocket.OPEN);
      if (disposed || document.visibilityState !== 'visible' || !lost) return;
      failures = 0;
      connect();
    };
    setStatus('syncing');
    setError(null);
    connect();
    document.addEventListener('visibilitychange', wake);
    return () => {
      disposed = true;
      const last = socket;
      socket = null;
      clearTimeout(deadline);
      clearTimeout(retry);
      document.removeEventListener('visibilitychange', wake);
      release(last);
    };
  }, [input.enabled, input.hubId, input.mergeHubs, input.expectedJurisdictionRef, input.relayUrl, input.pageLocation, input.pairId, input.depth]);

  return useMemo(() => {
    if (!input.enabled) return null;
    // A retained response belongs to its published market, never the next render's labels or units.
    const snapshot = selectRelaySnapshot(
      latestSnapshot,
      input.hubId,
      input.pairId,
      input.mergeHubs === true,
      input.expectedJurisdictionRef,
    );
    const minimum = (
      snapshot?.sources.find(source => source.hubEntityId === input.hubId) ??
      snapshot?.sources[0]
    )?.minTradeSize;
    return {
      minTradeSize: minimum == null ? null : BigInt(minimum),
      bids: snapshot ? relayLevels(snapshot.bids, input.ownEntityId, input.lotScale) : [],
      asks: snapshot ? relayLevels(snapshot.asks, input.ownEntityId, input.lotScale) : [],
      spreadTicks: snapshot?.spread ? BigInt(snapshot.spread) : null,
      lastTradeTicks: snapshot?.lastTradePrice ? BigInt(snapshot.lastTradePrice) : null,
      status: !snapshot && status === 'live' ? ('syncing' as const) : status,
      updatedAt: snapshot?.updatedAt ?? 0,
      error,
    };
  }, [input.enabled, input.hubId, input.mergeHubs, input.expectedJurisdictionRef, input.pairId, input.ownEntityId, input.lotScale, latestSnapshot, status, error]);
}

/**
 * The hub's book for a token pair. A hub this runtime hosts (the sandbox, an
 * operator's own hub) is read from its accounts on every frame; any other hub
 * comes through the current relay market stream.
 */
export function useOrderbook(input: {
  enabled?: boolean;
  hubId: string;
  tokenA: number;
  tokenB: number;
  depth?: number;
  ownEntityId: string;
  summaries: readonly RuntimeAdapterEntitySummary[];
  relayUrl?: string;
  /** Packaged native hosts resolve trust against their compiled network origin. */
  relayPageLocation?: BrowserLocationLike;
  baseDecimals: number;
  /** A Cross venue is read from its canonical owner's committed relay book. */
  crossMarket?: CrossBookMarket;
  /** When true, subscribe across all connected hubs on the relay and show the merged orderbook. */
  mergeHubs?: boolean;
  /** Optional Jurisdiction identity scope to reject cross-Jurisdiction snapshots with equal pairIds. */
  expectedJurisdictionRef?: string;
}): BookView {
  const depth = input.depth ?? 12;
  const pair = useMemo(
    () => input.crossMarket ?? getSwapPairOrientation(input.tokenA, input.tokenB),
    [input.crossMarket, input.tokenA, input.tokenB],
  );
  const hubId = normalizeId(input.crossMarket?.hubId ?? input.hubId);
  const source = selectOrderbookSource({
    hubId,
    runtimeId: getAdapter()?.runtimeId ?? '',
    summaries: input.summaries,
    crossMarket: Boolean(input.crossMarket),
  });
  const active = input.enabled !== false;
  const query = useMemo(
    () => ({ pairId: pair.pairId, bookDepth: depth, ownerEntityId: input.ownEntityId }),
    [pair.pairId, depth, input.ownEntityId],
  );
  const hosted = useAdapterRead<RuntimeAdapterPortableBookPage>(
    active && hubId && source === 'hosted' ? `entity/${encodeURIComponent(hubId)}/books` : null,
    query,
  );
  const policy = useAdapterRead<StorageEntityCoreDoc>(
    active && hosted.data && hubId ? `entity/${encodeURIComponent(hubId)}` : null,
  );
  const height = useApp(s => s.height);
  const lotScale = getSwapLotScaleForDecimals(input.baseDecimals);
  const relay = useRelayBook({
    enabled: active && Boolean(hubId) && source === 'relay',
    hubId,
    ...(input.mergeHubs ? { mergeHubs: true } : {}),
    ...(input.expectedJurisdictionRef ? { expectedJurisdictionRef: input.expectedJurisdictionRef } : {}),
    relayUrl: input.relayUrl ?? '',
    ...(input.relayPageLocation ? { pageLocation: input.relayPageLocation } : {}),
    pairId: pair.pairId,
    depth,
    ownEntityId: input.ownEntityId,
    lotScale,
  });

  return useMemo<BookView>(() => {
    if (source === 'relay' && relay) {
      return {
        pairId: pair.pairId,
        baseTokenId: pair.baseTokenId,
        quoteTokenId: pair.quoteTokenId,
        source: 'relay',
        ...relay,
      };
    }
    const book = hosted.data?.items.find(item => item.pairId === pair.pairId)?.book;
    const bids = book ? hostedLevels(book.bidLevels, input.ownEntityId, lotScale, hubId) : [];
    const asks = book ? hostedLevels(book.askLevels, input.ownEntityId, lotScale, hubId) : [];
    const bestBid = bids[0]?.priceTicks ?? null;
    const bestAsk = asks[0]?.priceTicks ?? null;
    return {
      pairId: pair.pairId,
      baseTokenId: pair.baseTokenId,
      quoteTokenId: pair.quoteTokenId,
      minTradeSize: policy.data?.orderbookHubProfile?.minTradeSize ?? null,
      bids,
      asks,
      spreadTicks: bestBid !== null && bestAsk !== null && bestAsk >= bestBid ? bestAsk - bestBid : null,
      lastTradeTicks: book && book.tradeCount > 0 && book.lastTradePriceTicks > 0n ? book.lastTradePriceTicks : null,
      status: hosted.loading && !hosted.data ? 'syncing' : hosted.error ? 'unavailable' : 'live',
      source: 'hosted',
      updatedAt: height,
      error: hosted.error,
    };
  }, [
    relay,
    source,
    hosted.data,
    hosted.loading,
    hosted.error,
    policy.data,
    pair,
    input.ownEntityId,
    hubId,
    lotScale,
    height,
  ]);
}
