import { errorMessage } from '../../../support/boundary-guards';
import type { createHelloChallengeRegistry } from '../p2p/auth/hello-challenge';
import {
  deserializeWsMessage,
  serializeWsMessage,
  toRuntimeWsBytes,
  type RuntimeWsMessage,
} from '../p2p/ws-protocol';
import type { MarketSocket, MarketSubscriptionStack } from './market/subscription-types';
import { decodeMarketWireRequest, encodeMarketWireMessage, type MarketWireRequest } from './market/wire';
import { sendRelayPayload } from './admission';
import {
  forgetRelaySocketRuntimeId,
  isRelaySocketAuthenticated,
  relayRoute,
  relaySocketSession,
  type RelayRouterConfig,
} from './router';
import { pushDebugEvent, type RelaySocketLike, type RelayStore } from './store';
import { settleSessionProbe } from '../session-probe';

type RelaySocketFrame =
  | Readonly<{ kind: 'peer'; message: RuntimeWsMessage }>
  | Readonly<{ kind: 'market'; message: MarketWireRequest }>;

/**
 * A relay socket carries peer frames and text market requests. A binary frame
 * that is not a peer message is invalid as is: decoding it to text let one
 * unauthenticated 256 MiB frame cost about 1.5 GB of transient memory.
 */
export const decodeRelaySocketFrame = (
  message: string | Uint8Array | ArrayBuffer,
  authenticated: boolean,
): RelaySocketFrame => {
  try {
    return { kind: 'peer', message: deserializeWsMessage(message, { authenticated }) };
  } catch (peerError) {
    if (typeof message !== 'string') throw peerError;
    try {
      return { kind: 'market', message: decodeMarketWireRequest(message) };
    } catch {
      throw peerError;
    }
  }
};

export type SharedRelayWsOptions<WS extends RelaySocketLike & MarketSocket> = Readonly<{
  store: RelayStore;
  helloChallenges: ReturnType<typeof createHelloChallengeRegistry>;
  getRouterConfig: () => RelayRouterConfig | null;
  /** Absent on a relay that serves no market data; its text frames are then invalid. */
  marketStack?: MarketSubscriptionStack<WS>;
  onHandlerError?: (kind: 'peer' | 'market' | 'parse', details: Record<string, unknown>) => void;
  sendNotReadyError?: string;
}>;

const trySendSocket = (ws: RelaySocketLike, payload: string | Uint8Array): void => {
  try {
    sendRelayPayload(ws, payload);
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
  const slot = ws.data?.relaySlot;
  const size = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.byteLength;
  const release = slot?.take(size, authenticated, typeof raw === 'string');
  if (release === null) {
    ws.close?.(1013, 'relay-busy');
    return;
  }
  void routeFrame(options, ws, raw, authenticated).finally(release);
};

const routeFrame = async <WS extends RelaySocketLike & MarketSocket>(
  options: SharedRelayWsOptions<WS>,
  ws: WS,
  raw: string | Uint8Array | ArrayBuffer,
  authenticated: boolean,
): Promise<void> => {
  let frame: RelaySocketFrame;
  try {
    frame = options.marketStack
      ? decodeRelaySocketFrame(raw, authenticated)
      : { kind: 'peer', message: deserializeWsMessage(raw, { authenticated }) };
  } catch (error) {
    const errText = errorMessage(error);
    const session = relaySocketSession(ws);
    const persistIncident = authenticated && !session.parseIncidentPersisted;
    if (persistIncident) session.parseIncidentPersisted = true;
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
    const marketMsg = frame.message;
    return options.marketStack?.handleMessage(ws, marketMsg).catch(error => {
      const reason = errorMessage(error);
      const session = relaySocketSession(ws);
      const persistIncident = authenticated && !session.marketIncidentPersisted;
      if (persistIncident) session.marketIncidentPersisted = true;
      pushDebugEvent(
        options.store,
        { event: 'error', reason: 'MARKET_HANDLER_EXCEPTION', details: { error: reason, msgType: marketMsg.type } },
        { persistIncident },
      );
      options.onHandlerError?.('market', { reason, type: marketMsg.type });
      trySendSocket(ws, encodeMarketWireMessage({ type: 'error', error: 'Market handler exception' }));
    });
  }

  const routerConfig = options.getRouterConfig();
  if (!routerConfig) {
    trySendSocket(ws, serializeWsMessage({ type: 'error', error: options.sendNotReadyError ?? 'Runtime transport not ready' }));
    return;
  }
  const peerMsg = frame.message;
  return relayRoute(routerConfig, ws, peerMsg, toRuntimeWsBytes(raw)).catch(error => {
    const reason = errorMessage(error);
    const session = relaySocketSession(ws);
    const auth = isRelaySocketAuthenticated(ws);
    const persistIncident = auth && !session.peerIncidentPersisted;
    if (persistIncident) session.peerIncidentPersisted = true;
    pushDebugEvent(
      options.store,
      {
        event: 'error',
        reason: 'RELAY_HANDLER_EXCEPTION',
        details: { error: reason, msgType: peerMsg.type, from: peerMsg.from, to: peerMsg.to },
      },
      { persistIncident },
    );
    options.onHandlerError?.('peer', { reason, type: peerMsg.type });
    trySendSocket(ws, serializeWsMessage({ type: 'error', error: 'Relay handler exception' }));
  });
};

/** Every relay server passes its pongs here, or a live first session would end after a refusal. */
export const handleSharedRelayPong = (ws: RelaySocketLike): void => settleSessionProbe(relaySocketSession(ws));

export const cleanupSharedRelaySocket = <WS extends RelaySocketLike & MarketSocket>(
  options: Pick<SharedRelayWsOptions<WS>, 'store' | 'helloChallenges' | 'marketStack'>,
  ws: WS,
): string | null => {
  try {
    options.helloChallenges.forget(ws);
    options.marketStack?.cleanup(ws);
    return forgetRelaySocketRuntimeId(options.store, ws);
  } finally {
    ws.data?.relaySlot?.release();
  }
};
