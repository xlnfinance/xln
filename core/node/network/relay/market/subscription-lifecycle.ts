import { classifyWebSocketSendResult } from '../../websocket-send-result';
import { sendRelayPayload } from '../admission';
import { RPC_MARKET_PUBLISH_MS, type MarketSnapshotPayload } from './snapshot';
import { aggregateMarketSnapshots } from './aggregate';
import { normalizeMarketEntityId } from './identifiers';
import { encodeMarketWireMessage } from './wire';
import type {
  MarketHandlerMessage,
  MarketSocket,
  MarketSubscription,
  MarketSubscriptionContext,
} from './subscription-types';

const MAX_PUBLISH_FETCH_CACHE = 512;

export const sendError = (
  ws: MarketSocket,
  inReplyTo: string | undefined,
  error: string,
  code?: string,
): void => {
  sendRelayPayload(ws, encodeMarketWireMessage({
    type: 'error',
    ...(inReplyTo ? { inReplyTo } : {}),
    ...(code ? { code } : {}),
    error,
  }));
};

const marketErrorCode = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && /^E_[A-Z0-9_]+$/.test(code) ? code : undefined;
};

const marketErrorMessage = (error: unknown): string =>
  error instanceof Error && error.message
    ? error.message
    : 'Failed to send market snapshot';

const reportHandlerError = <WS extends MarketSocket>(
  context: MarketSubscriptionContext<WS>,
  error: unknown,
  message: MarketHandlerMessage,
): void => {
  if (!context.options.onHandlerError) {
    console.error('MARKET_HANDLER_EXCEPTION', error);
    return;
  }
  try {
    context.options.onHandlerError(error, message);
  } catch (reportingError) {
    console.error('MARKET_HANDLER_ERROR_REPORT_FAILED', reportingError);
  }
};

const sendErrorOrReport = <WS extends MarketSocket>(
  context: MarketSubscriptionContext<WS>,
  ws: WS,
  inReplyTo: string | undefined,
  error: unknown,
  message: MarketHandlerMessage,
): void => {
  try {
    sendError(ws, inReplyTo, marketErrorMessage(error), marketErrorCode(error));
  } catch (sendFailure) {
    reportHandlerError(context, sendFailure, message);
  }
};

export const cleanupSubscription = <WS extends MarketSocket>(
  context: MarketSubscriptionContext<WS>,
  ws: WS,
): void => {
  if (context.subscriptions.delete(ws)) {
    context.limiter.remove(context.options.getClientIp(ws));
  }
  if (context.subscriptions.size > 0 || !context.publisherTimer) return;
  clearInterval(context.publisherTimer);
  context.publisherTimer = null;
};

export const clearSubscriptions = <WS extends MarketSocket>(
  context: MarketSubscriptionContext<WS>,
): void => {
  context.subscriptions.clear();
  context.limiter.clear();
  context.tradeObservations.clear();
  context.inFlightFetches.clear();
  context.snapshotRequestsInFlight.clear();
  if (context.publisherTimer) clearInterval(context.publisherTimer);
  context.publisherTimer = null;
  context.publisherInFlight = false;
};

export const connectedHubIds = <WS extends MarketSocket>(context: MarketSubscriptionContext<WS>): string[] =>
  Array.from(new Set(
    context.options.getConnectedHubEntityIds()
      .map(normalizeMarketEntityId)
      .filter((value): value is string => value !== null),
  )).sort();

export const sendSnapshot = async <WS extends MarketSocket>(
  context: MarketSubscriptionContext<WS>,
  ws: WS,
  subscription: MarketSubscription,
  fetchCache?: Map<string, Promise<MarketSnapshotPayload[]>>,
): Promise<boolean> => {
  let sentAny = false;
  const pairIds = Array.from(subscription.pairIds).sort();
  const connected = connectedHubIds(context);
  if (subscription.followsConnectedHubs) subscription.hubIds = new Set(connected);
  const subscribedHubIds = subscription.followsConnectedHubs
    ? connected
    : Array.from(subscription.hubIds).filter(hubEntityId => connected.includes(hubEntityId));
  const pairsCacheKey = pairIds.join(',');
  const settled = await Promise.allSettled(
    subscribedHubIds.map(hubEntityId => {
      const key = `${hubEntityId}:${pairsCacheKey}:${subscription.depth}`;
      if (fetchCache) {
        let cached = fetchCache.get(key);
        if (!cached) {
          cached = Promise.resolve(context.options.fetchSnapshots(hubEntityId, pairIds, subscription.depth));
          if (fetchCache.size < MAX_PUBLISH_FETCH_CACHE) fetchCache.set(key, cached);
        }
        return cached;
      }
      let shared = context.inFlightFetches.get(key);
      if (!shared) {
        shared = Promise.resolve(context.options.fetchSnapshots(hubEntityId, pairIds, subscription.depth)).finally(() => {
          if (context.inFlightFetches.get(key) === shared) context.inFlightFetches.delete(key);
        });
        context.inFlightFetches.set(key, shared);
      }
      return shared;
    }),
  );
  // Degrade gracefully when one hub fails (while logging degraded hubs per INV-N-06);
  // if every subscribed hub rejects, fail loudly so callers report unavailability
  // instead of a misleading `no_market`.
  const rejected = settled.flatMap((result, index) =>
    result.status === 'rejected' ? [{ hubEntityId: subscribedHubIds[index] ?? 'unknown', reason: result.reason }] : [],
  );
  for (const failure of rejected) {
    console.warn('MARKET_SNAPSHOT_HUB_DEGRADED', {
      hubEntityId: failure.hubEntityId,
      error: failure.reason instanceof Error ? failure.reason.message : String(failure.reason),
    });
  }
  if (subscribedHubIds.length > 0 && rejected.length === subscribedHubIds.length) {
    if (rejected.length === 1 && rejected[0]) throw rejected[0].reason;
    throw new AggregateError(
      rejected.map(item => (item.reason instanceof Error ? item.reason : new Error(String(item.reason)))),
      'MARKET_ALL_HUBS_UNAVAILABLE',
    );
  }
  const snapshots: MarketSnapshotPayload[] = settled.flatMap(result =>
    result.status === 'fulfilled' ? result.value : [],
  );
  if (context.subscriptions.get(ws) !== subscription) return false;
  const observedAt = Date.now();
  for (const pairId of pairIds) {
    const pairSnapshots = snapshots.filter(snapshot => snapshot.pairId === pairId);
    if (pairSnapshots.length === 0) continue;
    const jurisdictionRefs = Array.from(new Set(pairSnapshots.map(snapshot => snapshot.jurisdictionRef))).sort();
    for (const jurisdictionRef of jurisdictionRefs) {
      const scopedSnapshots = pairSnapshots.filter(snapshot => snapshot.jurisdictionRef === jurisdictionRef);
      const payload = aggregateMarketSnapshots(
        scopedSnapshots,
        subscription.depth,
        observedAt,
        context.tradeObservations,
      );
      subscription.seq += 1;
      const sendResult = sendRelayPayload(ws, encodeMarketWireMessage({
        type: 'market_snapshot',
        id: `market_${observedAt}_${subscription.seq}`,
        timestamp: observedAt,
        payload,
      }));
      if (classifyWebSocketSendResult(sendResult) === 'dropped') {
        cleanupSubscription(context, ws);
        return false;
      }
      sentAny = true;
    }
  }
  return sentAny;
};

export const sendNoMarketStatus = (
  ws: MarketSocket,
  subscription: MarketSubscription,
  inReplyTo?: string,
): void => {
  sendRelayPayload(ws, encodeMarketWireMessage({
    type: 'market_status',
    ...(inReplyTo ? { inReplyTo } : {}),
    status: 'no_market',
    data: {
      hubEntityIds: Array.from(subscription.hubIds),
      pairs: Array.from(subscription.pairIds),
      depth: subscription.depth,
    },
  }));
};

export const handleSnapshotFailure = <WS extends MarketSocket>(
  context: MarketSubscriptionContext<WS>,
  ws: WS,
  message: MarketHandlerMessage,
  inReplyTo: string | undefined,
  error: unknown,
): void => {
  cleanupSubscription(context, ws);
  reportHandlerError(context, error, message);
  sendErrorOrReport(context, ws, inReplyTo, error, message);
};

const publishSnapshots = async <WS extends MarketSocket>(
  context: MarketSubscriptionContext<WS>,
): Promise<void> => {
  if (context.publisherInFlight || context.subscriptions.size === 0) return;
  context.publisherInFlight = true;
  try {
    const fetchCache = new Map<string, Promise<MarketSnapshotPayload[]>>();
    for (const [ws, subscription] of Array.from(context.subscriptions.entries())) {
      if (context.subscriptions.get(ws) !== subscription) continue;
      try {
        await sendSnapshot(context, ws, subscription, fetchCache);
      } catch (error) {
        handleSnapshotFailure(context, ws, { type: 'market_publish' }, undefined, error);
      }
    }
  } finally {
    context.publisherInFlight = false;
  }
};

export const ensurePublisher = <WS extends MarketSocket>(
  context: MarketSubscriptionContext<WS>,
): void => {
  if (context.publisherTimer) return;
  context.publisherTimer = setInterval(() => {
    void publishSnapshots(context);
  }, RPC_MARKET_PUBLISH_MS);
};
