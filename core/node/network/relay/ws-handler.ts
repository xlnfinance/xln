import { errorMessage } from '../../../support/boundary-guards';
import type { createHelloChallengeRegistry } from '../p2p/auth/hello-challenge';
import {
  deserializeWsMessage,
  serializeWsMessage,
  toRuntimeWsBytes,
  type RuntimeWsMessage,
} from '../p2p/ws-protocol';
import type { MarketSocket, MarketSubscriptionStack } from './market/subscription-types';
import type { MarketWireRequest } from './market/wire';
import {
  forgetRelaySocketRuntimeId,
  isRelaySocketAuthenticated,
  relayRoute,
  type RelayRouterConfig,
} from './router';
import { pushDebugEvent, removeClient, type RelaySocketLike, type RelayStore } from './store';

type SharedRelayFrame =
  | Readonly<{ kind: 'peer'; message: RuntimeWsMessage }>
  | Readonly<{ kind: 'market'; message: MarketWireRequest }>;

export type SharedRelayWsOptions<WS extends RelaySocketLike & MarketSocket> = Readonly<{
  store: RelayStore;
  helloChallenges: ReturnType<typeof createHelloChallengeRegistry>;
  getRouterConfig: () => RelayRouterConfig | null;
  market?: {
    stack: MarketSubscriptionStack<WS>;
    decodeFrame: (raw: string | Uint8Array | ArrayBuffer, authenticated: boolean) => SharedRelayFrame;
    encodeError: (message: string) => string;
  };
  onHandlerError?: (kind: 'peer' | 'market' | 'parse', details: Record<string, unknown>) => void;
  sendNotReadyError?: string;
}>;

const MAX_TRACKED_PARSE_INCIDENT_SOCKETS = 4096;
const persistedParseIncidentSockets = new Set<RelaySocketLike>();

const trySendSocket = (ws: RelaySocketLike, payload: string | Uint8Array): void => {
  try {
    ws.send(payload);
  } catch {
    // Peer socket already closing/dropped; caller already logged if needed.
  }
};

export const handleSharedRelayMessage = <WS extends RelaySocketLike & MarketSocket>(
  options: SharedRelayWsOptions<WS>,
  ws: WS,
  raw: string | Uint8Array | ArrayBuffer,
): void => {
  const authenticated = isRelaySocketAuthenticated(ws);
  let frame: SharedRelayFrame;
  try {
    frame = options.market
      ? options.market.decodeFrame(raw, authenticated)
      : { kind: 'peer', message: deserializeWsMessage(raw, { authenticated }) };
  } catch (error) {
    const errText = errorMessage(error);
    const persistIncident = authenticated && !persistedParseIncidentSockets.has(ws);
    if (persistIncident) {
      if (persistedParseIncidentSockets.size >= MAX_TRACKED_PARSE_INCIDENT_SOCKETS) {
        const oldest = persistedParseIncidentSockets.values().next();
        if (!oldest.done) persistedParseIncidentSockets.delete(oldest.value);
      }
      persistedParseIncidentSockets.add(ws);
    }
    pushDebugEvent(
      options.store,
      { event: 'error', reason: 'INVALID_RELAY_MESSAGE', details: { error: errText } },
      { persistIncident },
    );
    options.onHandlerError?.('parse', { error: errText });
    trySendSocket(ws, serializeWsMessage({ type: 'error', error: 'Invalid relay message' }));
    if (authenticated) ws.close?.(1008, 'invalid-relay-message');
    return;
  }

  if (frame.kind === 'market') {
    const market = options.market;
    if (!market) return;
    const marketMsg = frame.message;
    Promise.resolve(market.stack.handleMessage(ws, marketMsg)).catch(error => {
      const reason = errorMessage(error);
      pushDebugEvent(
        options.store,
        { event: 'error', reason: 'MARKET_HANDLER_EXCEPTION', details: { error: reason, msgType: marketMsg.type } },
        { persistIncident: authenticated },
      );
      options.onHandlerError?.('market', { reason, type: marketMsg.type });
      trySendSocket(ws, market.encodeError('Market handler exception'));
    });
    return;
  }

  const routerConfig = options.getRouterConfig();
  if (!routerConfig) {
    trySendSocket(ws, serializeWsMessage({ type: 'error', error: options.sendNotReadyError ?? 'Runtime transport not ready' }));
    return;
  }
  const peerMsg = frame.message;
  const rawBytes = typeof raw === 'string' ? undefined : toRuntimeWsBytes(raw);
  Promise.resolve(relayRoute(routerConfig, ws, peerMsg, rawBytes)).catch(error => {
    const reason = errorMessage(error);
    pushDebugEvent(
      options.store,
      {
        event: 'error',
        reason: 'RELAY_HANDLER_EXCEPTION',
        details: { error: reason, msgType: peerMsg.type, from: peerMsg.from, to: peerMsg.to },
      },
      { persistIncident: isRelaySocketAuthenticated(ws) },
    );
    options.onHandlerError?.('peer', { reason, type: peerMsg.type });
    trySendSocket(ws, serializeWsMessage({ type: 'error', error: 'Relay handler exception' }));
  });
};

export const cleanupSharedRelaySocket = <WS extends RelaySocketLike & MarketSocket>(
  options: Pick<SharedRelayWsOptions<WS>, 'store' | 'helloChallenges' | 'market'>,
  ws: WS,
): string | null => {
  options.helloChallenges.forget(ws);
  persistedParseIncidentSockets.delete(ws);
  options.market?.stack.cleanup(ws);
  forgetRelaySocketRuntimeId(ws);
  return removeClient(options.store, ws);
};
