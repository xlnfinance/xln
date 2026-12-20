import {
  RPC_MARKET_DEFAULT_DEPTH,
  RPC_MARKET_MAX_DEPTH,
  RPC_MARKET_PUBLISH_MS,
} from './snapshot';
import { normalizeMarketEntityId, normalizeMarketPairId } from './identifiers';
import {
  sendError,
  cleanupSubscription,
  ensurePublisher,
  handleSnapshotFailure,
  sendNoMarketStatus,
  sendSnapshot,
} from './subscription-lifecycle';
import type {
  MarketSocket,
  MarketSubscription,
  MarketSubscriptionContext,
} from './subscription-types';
import { encodeMarketWireMessage, type MarketWireRequest } from './wire';
import { sendRelayPayload } from '../admission';

const valuesFor = (message: MarketWireRequest): unknown[] => {
  const plural = 'pairs' in message ? message.pairs : undefined;
  if (Array.isArray(plural)) return plural;
  const single = 'pairId' in message ? message.pairId : undefined;
  return single ? [single] : [];
};

const normalizedPairs = (message: MarketWireRequest): string[] => {
  return Array.from(new Set(
    valuesFor(message)
      .map(normalizeMarketPairId)
      .filter((value): value is string => value !== null),
  ));
};

const connectedHubIds = <WS extends MarketSocket>(context: MarketSubscriptionContext<WS>): string[] =>
  Array.from(new Set(
    context.options.getConnectedHubEntityIds()
      .map(normalizeMarketEntityId)
      .filter((value): value is string => value !== null),
  )).sort();

const requestedDepth = (depth: unknown): number => {
  const numericDepth = Number(depth);
  return Number.isFinite(numericDepth)
    ? Math.max(1, Math.min(Math.floor(numericDepth), RPC_MARKET_MAX_DEPTH))
    : RPC_MARKET_DEFAULT_DEPTH;
};

const buildSubscription = (
  existing: MarketSubscription | undefined,
  hubIds: string[],
  pairIds: string[],
  depth: number,
  replace: boolean,
  followsConnectedHubs: boolean,
): MarketSubscription => {
  const followAll = followsConnectedHubs;
  const leavesFollowAll = !followAll && existing?.followsConnectedHubs === true;
  const hubSet = replace || !existing || followAll || leavesFollowAll
    ? new Set<string>()
    : new Set(existing.hubIds);
  const pairSet = replace || !existing ? new Set<string>() : new Set(existing.pairIds);
  hubIds.forEach(hubId => hubSet.add(hubId));
  pairIds.forEach(pairId => pairSet.add(pairId));
  return {
    followsConnectedHubs: followAll,
    hubIds: hubSet,
    pairIds: pairSet,
    depth,
    seq: existing?.seq ?? 0,
  };
};

const sendSubscriptionAck = (
  ws: MarketSocket,
  id: string,
  subscription: MarketSubscription,
): void => {
  sendRelayPayload(ws, encodeMarketWireMessage({
    type: 'ack',
    inReplyTo: id,
    status: 'market_subscribed',
    data: {
      hubEntityIds: Array.from(subscription.hubIds),
      pairs: Array.from(subscription.pairIds),
      depth: subscription.depth,
      intervalMs: RPC_MARKET_PUBLISH_MS,
    },
  }));
};

const handleSubscribe = async <WS extends MarketSocket>(
  context: MarketSubscriptionContext<WS>,
  ws: WS,
  message: Extract<MarketWireRequest, { type: 'market_subscribe' }>,
): Promise<void> => {
  const { options, subscriptions, limiter } = context;
  if (options.isReady && !options.isReady()) {
    sendError(ws, message.id, options.readyError || 'Runtime not ready');
    return;
  }
  const availableHubIds = connectedHubIds(context);
  const requestedHubIds = message.hubEntityIds;
  const hubIds = requestedHubIds ?? availableHubIds;
  if (requestedHubIds?.some(hubId => !availableHubIds.includes(hubId))) {
    sendError(ws, message.id, 'market_subscribe contains a disconnected Hub', 'E_BAD_QUERY');
    return;
  }
  const pairIds = normalizedPairs(message);
  if (hubIds.length === 0 || pairIds.length === 0) {
    sendError(ws, message.id, 'market_subscribe requires connected Hubs and valid pair(s)');
    return;
  }

  const existing = subscriptions.get(ws);
  if (context.snapshotRequestsInFlight.has(ws)) {
    sendError(ws, message.id, 'Market snapshot request already in flight', 'E_RATE_LIMITED');
    return;
  }
  const admission = existing ? { ok: true as const } : limiter.canOpen(options.getClientIp(ws));
  if (!admission.ok) {
    sendError(ws, message.id, admission.error, admission.code);
    return;
  }

  const subscription = buildSubscription(
    existing,
    hubIds,
    pairIds,
    requestedDepth(message.depth),
    message.replace === true,
    requestedHubIds === undefined,
  );
  const cellCount = subscription.hubIds.size * subscription.pairIds.size;
  if (cellCount > options.maxCellsPerSubscription) {
    sendError(
      ws,
      message.id,
      `market subscription too broad: cells=${cellCount} max=${options.maxCellsPerSubscription}`,
      'E_BAD_QUERY',
    );
    return;
  }

  if (!existing) limiter.add(options.getClientIp(ws));
  subscriptions.set(ws, subscription);
  ws.data?.relaySlot?.activate();
  ensurePublisher(context);
  sendSubscriptionAck(ws, message.id, subscription);
  const token = Symbol('market-subscribe');
  context.snapshotRequestsInFlight.set(ws, token);
  try {
    const sentAny = await sendSnapshot(context, ws, subscription);
    if (context.subscriptions.get(ws) !== subscription) return;
    if (!sentAny) sendNoMarketStatus(ws, subscription, message.id);
  } catch (error) {
    if (context.subscriptions.get(ws) === subscription) {
      handleSnapshotFailure(context, ws, message, message.id, error);
    }
  } finally {
    if (context.snapshotRequestsInFlight.get(ws) === token) {
      context.snapshotRequestsInFlight.delete(ws);
    }
  }
};

const sendUnsubscribeAck = (ws: MarketSocket, id: string): void => {
  sendRelayPayload(ws, encodeMarketWireMessage({
    type: 'ack',
    inReplyTo: id,
    status: 'market_unsubscribed',
  }));
};

const handleUnsubscribe = <WS extends MarketSocket>(
  context: MarketSubscriptionContext<WS>,
  ws: WS,
  message: Extract<MarketWireRequest, { type: 'market_unsubscribe' }>,
): void => {
  const existing = context.subscriptions.get(ws);
  if (!existing) {
    sendUnsubscribeAck(ws, message.id);
    return;
  }
  const pairIds = normalizedPairs(message);
  if (pairIds.length === 0) {
    cleanupSubscription(context, ws);
    sendUnsubscribeAck(ws, message.id);
    return;
  }
  pairIds.forEach(pairId => existing.pairIds.delete(pairId));
  if (existing.hubIds.size === 0 || existing.pairIds.size === 0) {
    cleanupSubscription(context, ws);
  }
  sendUnsubscribeAck(ws, message.id);
};

const handleSnapshotRequest = async <WS extends MarketSocket>(
  context: MarketSubscriptionContext<WS>,
  ws: WS,
  message: Extract<MarketWireRequest, { type: 'market_snapshot_request' }>,
): Promise<void> => {
  const existing = context.subscriptions.get(ws);
  if (!existing) {
    sendError(ws, message.id, 'No active market subscription');
    return;
  }
  if (context.snapshotRequestsInFlight.has(ws)) {
    sendError(ws, message.id, 'Market snapshot request already in flight', 'E_RATE_LIMITED');
    return;
  }
  const token = Symbol('market-snapshot');
  context.snapshotRequestsInFlight.set(ws, token);
  try {
    const sentAny = await sendSnapshot(context, ws, existing);
    if (context.subscriptions.get(ws) !== existing) return;
    if (!sentAny) sendNoMarketStatus(ws, existing, message.id);
    sendRelayPayload(ws, encodeMarketWireMessage({
      type: 'ack',
      inReplyTo: message.id,
      status: 'market_snapshot_sent',
    }));
  } catch (error) {
    if (context.subscriptions.get(ws) === existing) {
      handleSnapshotFailure(context, ws, message, message.id, error);
    }
  } finally {
    if (context.snapshotRequestsInFlight.get(ws) === token) {
      context.snapshotRequestsInFlight.delete(ws);
    }
  }
};

export const handleMarketMessage = async <WS extends MarketSocket>(
  context: MarketSubscriptionContext<WS>,
  ws: WS,
  message: MarketWireRequest,
): Promise<void> => {
  if (message.type === 'market_subscribe') {
    await handleSubscribe(context, ws, message);
    return;
  }
  if (message.type === 'market_unsubscribe') {
    handleUnsubscribe(context, ws, message);
    return;
  }
  await handleSnapshotRequest(context, ws, message);
};
