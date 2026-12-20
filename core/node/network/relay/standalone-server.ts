/**
 * Standalone relay process backed by the same relay router as core/node/api/server/index.ts.
 */

import { createRelayStore, type RelayStore } from './store';
import { type RelayRouterConfig } from './router';
import {
  canonicalizeRuntimeWsAudience,
  resolveRuntimeWsMaxMessageBytes,
} from '../p2p/ws-protocol';
import { cleanupSharedRelaySocket, handleSharedRelayMessage } from './ws-handler';
import { normalizeRuntimeId } from '../p2p/auth/runtime-id';
import { createStructuredLogger } from '../../../support/logger';
import { createHelloChallengeRegistry } from '../p2p/auth/hello-challenge';
import { reserveRelayUpgrade, sendRelayPayload, type RelaySlot } from './admission';

type StandaloneRelayOptions = {
  host?: string;
  port: number;
  serverId: string;
  audience?: string;
  serverRuntimeId?: string;
};

export type StandaloneRelayServer = {
  server: Bun.Server<{ relaySlot: RelaySlot }>;
  store: RelayStore;
  close: () => void;
};

const relayStandaloneLog = createStructuredLogger('relay.standalone');

export const startStandaloneRelayServer = (options: StandaloneRelayOptions): StandaloneRelayServer => {
  const store = createRelayStore(options.serverId);
  const localRuntimeId = normalizeRuntimeId(options.serverRuntimeId || options.serverId) || options.serverId;
  const helloChallenges = createHelloChallengeRegistry();
  let relayAudience = '';

  const routerConfig: RelayRouterConfig = {
    store,
    localRuntimeId,
    send: sendRelayPayload,
    consumeHelloChallenge: (ws, challenge) => helloChallenges.consume(ws, challenge),
  };
  const sharedOptions = {
    store,
    helloChallenges,
    getRouterConfig: () => routerConfig,
  };

  const server = Bun.serve<{ relaySlot: RelaySlot }>({
    hostname: options.host || '0.0.0.0',
    port: options.port,
    maxRequestBodySize: 1024 * 1024,
    fetch(request, serverRef) {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('XLN relay websocket endpoint', { status: 200 });
      }
      const slot = reserveRelayUpgrade(store, request, serverRef.requestIP(request)?.address ?? null);
      if (slot instanceof Response) return slot;
      let upgraded = false;
      try {
        upgraded = serverRef.upgrade(request, { data: { relaySlot: slot } });
        return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 });
      } finally {
        if (!upgraded) slot.release();
      }
    },
    websocket: {
      maxPayloadLength: resolveRuntimeWsMaxMessageBytes(),
      open(ws) {
        ws.data.relaySlot.open(ws);
        store.wsCounter += 1;
        helloChallenges.issue(ws, relayAudience);
      },
      message: (ws, message) => handleSharedRelayMessage(sharedOptions, ws, message),
      drain: ws => ws.data.relaySlot.drain(ws.getBufferedAmount()),
      close: ws => {
        cleanupSharedRelaySocket(sharedOptions, ws);
      },
    },
  });

  const audienceHost = !options.host || options.host === '0.0.0.0' || options.host === '::'
    ? '127.0.0.1'
    : options.host;
  relayAudience = canonicalizeRuntimeWsAudience(
    options.audience || `ws://${audienceHost}:${server.port}/`,
  );
  relayStandaloneLog.info('service.listen', {
    serverId: options.serverId,
    host: options.host || '0.0.0.0',
    port: server.port,
  });

  return {
    server,
    store,
    close: () => server.stop(true),
  };
};

if (import.meta.main) {
  const args = process.argv;
  const portArgIdx = args.indexOf('--port');
  const hostArgIdx = args.indexOf('--host');
  const port = portArgIdx !== -1 && args[portArgIdx + 1]
    ? Number(args[portArgIdx + 1])
    : Number(process.env['WS_PORT'] || 8787);
  const host = hostArgIdx !== -1 && args[hostArgIdx + 1]
    ? String(args[hostArgIdx + 1])
    : process.env['WS_HOST'] || '0.0.0.0';
  const serverId = process.env['WS_SERVER_ID'] || 'relay';
  startStandaloneRelayServer({
    host,
    port,
    serverId,
    ...(process.env['RELAY_URL'] ? { audience: process.env['RELAY_URL'] } : {}),
  });
}
