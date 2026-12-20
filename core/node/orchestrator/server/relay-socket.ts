import { createStructuredLogger } from '../../../support/logger';
import { pushDebugEvent, type RelayStore } from '../../network/relay/store';
import { type RelayRouterConfig } from '../../network/relay/router';
import { resolveRuntimeWsMaxMessageBytes } from '../../network/p2p/ws-protocol';
import type { createHelloChallengeRegistry } from '../../network/p2p/auth/hello-challenge';
import type { MarketSubscriptionStack } from '../../network/relay/market/subscription-types';
import { encodeMarketWireMessage } from '../../network/relay/market/wire';
import { cleanupSharedRelaySocket, handleSharedRelayMessage } from '../../network/relay/ws-handler';
import { decodeRelaySocketFrame } from '../../api/server/network/relay-frame';
import type { OrchestratorWebSocket } from '../orchestrator-types';

type RelaySocketDeps = Readonly<{
  relayStore: RelayStore;
  relayHelloChallenges: ReturnType<typeof createHelloChallengeRegistry>;
  marketSubscriptionStack: MarketSubscriptionStack<OrchestratorWebSocket>;
  routerConfig: RelayRouterConfig;
}>;

const meshLog = createStructuredLogger('mesh.orchestrator');

export const createOrchestratorRelaySocketHandlers = (
  deps: RelaySocketDeps,
): Bun.WebSocketHandler<OrchestratorWebSocket['data']> => {
  const { relayStore, relayHelloChallenges, marketSubscriptionStack, routerConfig } = deps;
  const sharedOptions = {
    store: relayStore,
    helloChallenges: relayHelloChallenges,
    getRouterConfig: () => routerConfig,
    market: {
      stack: marketSubscriptionStack,
      decodeFrame: (raw: string | Uint8Array | ArrayBuffer, authenticated: boolean) =>
        decodeRelaySocketFrame(raw, authenticated),
      encodeError: (message: string) => encodeMarketWireMessage({ type: 'error', error: message }),
    },
    onHandlerError: (kind: 'peer' | 'market' | 'parse', details: Record<string, unknown>) => {
      if (kind !== 'parse') meshLog.error(`relay.${kind}_handler_exception`, details);
    },
  };
  return {
    maxPayloadLength: resolveRuntimeWsMaxMessageBytes(),
    open(ws) {
      ws.data.relaySlot.open(ws);
      if (ws.data.type === 'relay') relayHelloChallenges.issue(ws, ws.data.audience);
      pushDebugEvent(relayStore, {
        event: 'ws_open',
        details: { wsType: ws.data.type },
      }, { persistIncident: false });
    },
    message: (ws, raw) => handleSharedRelayMessage(sharedOptions, ws, raw),
    drain: ws => ws.data.relaySlot.drain(ws.getBufferedAmount()),
    close: ws => {
      cleanupSharedRelaySocket(sharedOptions, ws);
    },
  };
};
