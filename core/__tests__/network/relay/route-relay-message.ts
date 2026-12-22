import { deserializeWsMessage, serializeWsMessage, type RuntimeWsMessage } from '../../../node/network/p2p/ws-protocol';
import { relayRoute, type RelayRouterConfig } from '../../../node/network/relay/router';
import type { RelaySocketLike } from '../../../node/network/relay/store';

/** Route a message the way the socket does: from its exact wire bytes. */
export const routeRelayMessage = (
  config: RelayRouterConfig,
  ws: RelaySocketLike,
  message: RuntimeWsMessage,
): Promise<void> => {
  const bytes = serializeWsMessage(message);
  return relayRoute(config, ws, deserializeWsMessage(bytes), bytes);
};
