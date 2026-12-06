import { MarketSubscriptionLimiter } from './subscription-limiter';
import {
  cleanupSubscription,
  clearSubscriptions,
} from './subscription-lifecycle';
import { handleMarketMessage } from './subscription-handlers';
import type {
  MarketSocket,
  MarketSubscriptionContext,
  MarketSubscriptionStack,
  MarketSubscriptionStackOptions,
} from './subscription-types';

export type {
  MarketSubscriptionStack,
  MarketSubscriptionStackOptions,
} from './subscription-types';

export const createMarketSubscriptionStack = <WS extends MarketSocket>(
  options: MarketSubscriptionStackOptions<WS>,
): MarketSubscriptionStack<WS> => {
  const context: MarketSubscriptionContext<WS> = {
    options,
    subscriptions: new Map(),
    limiter: new MarketSubscriptionLimiter(
      options.maxSubscriptions,
      options.maxSubscriptionsPerIp,
      options.maxCellsPerSubscription,
    ),
    publisherTimer: null,
    publisherInFlight: false,
    tradeObservations: new Map(),
    inFlightFetches: new Map(),
    snapshotRequestsInFlight: new Map(),
  };
  return {
    cleanup: ws => cleanupSubscription(context, ws),
    clear: () => clearSubscriptions(context),
    handleMessage: (ws, message) => handleMarketMessage(context, ws, message),
    snapshot: () => context.limiter.snapshot(),
  };
};
