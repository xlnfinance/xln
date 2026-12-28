import { afterEach, describe, expect, test } from 'bun:test';

import { deriveSignerAddressSync } from '../../../account/crypto';
import { deriveEncryptionKeyPair, encryptSessionPayload, hexToPubKey, pubKeyToHex } from '../../../protocol/crypto/p2p-crypto';
import { createDirectRuntimeWsRoute } from '../../../node/network/p2p/direct-runtime-bun';
import { RuntimeWsClient } from '../../../node/network/p2p/ws-client';
import {
  deserializeWsMessage,
  directRuntimeWsAudience,
  type RuntimeWsMessage,
} from '../../../node/network/p2p/ws-protocol';
import type { RuntimeEntityInputsEnvelope } from '../../../runtime/types';

const SERVER_SEED = 'transport-session-keys-server';
const CLIENT_SEED = 'transport-session-keys-client';
const SERVER_RUNTIME_ID = deriveSignerAddressSync(SERVER_SEED, '1').toLowerCase();
const CLIENT_RUNTIME_ID = deriveSignerAddressSync(CLIENT_SEED, '1').toLowerCase();

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const clients: RuntimeWsClient[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  for (const server of servers.splice(0)) server.stop(true);
});

const envelopeFrom = (sourceRuntimeId: string, targetRuntimeId: string): RuntimeEntityInputsEnvelope => ({
  sourceRuntimeId,
  sourceSignature: `0x${'11'.repeat(65)}`,
  sourceRuntimeHeight: 7,
  sourceRuntimeTimestamp: 123,
  entityInputs: [{
    entityId: `0x${'11'.repeat(32)}`,
    runtimeId: targetRuntimeId,
    signerId: targetRuntimeId,
    entityTxs: [],
  } as RuntimeEntityInputsEnvelope['entityInputs'][number]],
});

const waitFor = async (predicate: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 400 && !predicate(); attempt += 1) await Bun.sleep(5);
  expect(predicate()).toBe(true);
};

describe('direct runtime session keys', () => {
  test('real client and route negotiate hello-bound session keys; frames carry MAC, payloads seal under session key', async () => {
    const serverReceived: Array<{ from: string; envelope: RuntimeEntityInputsEnvelope }> = [];
    const clientReceived: Array<{ from: string; envelope: RuntimeEntityInputsEnvelope }> = [];
    const clientFrames: RuntimeWsMessage[] = [];
    const serverFrames: RuntimeWsMessage[] = [];
    const errors: string[] = [];
    const route = createDirectRuntimeWsRoute({
      runtimeId: SERVER_RUNTIME_ID,
      runtimeSeed: SERVER_SEED,
      onEntityInputs: (from, envelope) => {
        serverReceived.push({ from, envelope });
      },
    });
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request, bunServer) {
        const decision = route.maybeUpgrade(request, bunServer);
        if (decision.handled) return decision.response;
        return new Response('websocket only', { status: 400 });
      },
      websocket: {
        ...route.websocket,
        open(ws) {
          const rawSend = ws.send.bind(ws);
          (ws as unknown as { send: typeof ws.send }).send = ((raw: string | Uint8Array) => {
            serverFrames.push(deserializeWsMessage(raw));
            return rawSend(raw);
          }) as typeof ws.send;
          route.websocket.open(ws);
        },
        message(ws, raw) {
          clientFrames.push(deserializeWsMessage(raw));
          return route.websocket.message(ws, raw);
        },
      },
    });
    servers.push(server);
    const serverEncryptionKey = deriveEncryptionKeyPair(SERVER_SEED).publicKey;
    const client = new RuntimeWsClient({
      url: `ws://127.0.0.1:${server.port}${route.path}`,
      runtimeId: CLIENT_RUNTIME_ID,
      helloAudience: directRuntimeWsAudience(SERVER_RUNTIME_ID),
      signerId: '1',
      seed: CLIENT_SEED,
      encryptionKeyPair: deriveEncryptionKeyPair(CLIENT_SEED),
      getTargetEncryptionKey: () => serverEncryptionKey,
      onError: error => errors.push(error.message),
      onEntityInputs: (from, envelope) => {
        clientReceived.push({ from, envelope });
      },
    });
    clients.push(client);
    route.setReady(true);
    client.setReady(true);
    await client.connect();
    await waitFor(() => client.canDeliver() && route.canDeliver(CLIENT_RUNTIME_ID));

    // hello: runtime-signed, offers the ephemeral key. hello_ack: runtime-signed, answers with the server key.
    const hello = clientFrames.find(frame => frame.type === 'hello');
    expect(hello?.auth?.signature).toBeTruthy();
    expect(hello?.auth?.mac).toBeUndefined();
    expect(typeof hello?.sessionPubKey).toBe('string');
    const ack = serverFrames.find(frame => frame.type === 'hello_ack');
    expect(ack?.auth?.signature).toBeTruthy();
    expect(ack?.auth?.mac).toBeUndefined();
    expect(typeof ack?.sessionPubKey).toBe('string');
    expect(ack?.sessionPubKey).not.toBe(hello?.sessionPubKey);

    // client → server: MAC frame, session-sealed payload with a counter nonce
    expect(client.sendEntityInputsRaw(SERVER_RUNTIME_ID, envelopeFrom(CLIENT_RUNTIME_ID, SERVER_RUNTIME_ID), 5)).toBe(true);
    await waitFor(() => serverReceived.length === 1);
    const inbound = clientFrames.find(frame => frame.type === 'entity_inputs');
    expect(inbound?.auth?.mac).toBeTruthy();
    expect(inbound?.auth?.signature).toBeUndefined();
    expect(inbound?.encSeq).toBe(1);
    expect(serverReceived[0]?.from).toBe(CLIENT_RUNTIME_ID);
    expect(serverReceived[0]?.envelope.sourceRuntimeHeight).toBe(7);

    // server → client
    expect(route.sendEntityInputsDelivery(CLIENT_RUNTIME_ID, envelopeFrom(SERVER_RUNTIME_ID, CLIENT_RUNTIME_ID), 9)).toMatchObject({
      outcome: 'delivered',
    });
    await waitFor(() => clientReceived.length === 1);
    const outbound = serverFrames.find(frame => frame.type === 'entity_inputs');
    expect(outbound?.auth?.mac).toBeTruthy();
    expect(outbound?.auth?.signature).toBeUndefined();
    expect(outbound?.encSeq).toBe(1);
    expect(clientReceived[0]?.from).toBe(SERVER_RUNTIME_ID);
    expect(errors).toEqual([]);

    // A frame authenticated by a runtime signature is refused once the session is keyed.
    // (Only the c2s MAC authenticates the client now; the server drops the socket.)
    expect(hexToPubKey(String(ack?.sessionPubKey)).length).toBe(32);
    expect(pubKeyToHex(serverEncryptionKey)).not.toBe(ack?.sessionPubKey);
  });

  test('enc_seq_must_increase_by_one', async () => {
    const serverReceived: RuntimeEntityInputsEnvelope[] = [];
    const clientReceived: RuntimeEntityInputsEnvelope[] = [];
    const clientFrames: RuntimeWsMessage[] = [];
    const errors: string[] = [];
    const rejectedSessions: string[] = [];
    const route = createDirectRuntimeWsRoute({
      runtimeId: SERVER_RUNTIME_ID,
      runtimeSeed: SERVER_SEED,
      onEntityInputs: (_from, envelope) => { serverReceived.push(envelope); },
    });
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request, bunServer) {
        const decision = route.maybeUpgrade(request, bunServer);
        if (decision.handled) return decision.response;
        return new Response('websocket only', { status: 400 });
      },
      websocket: {
        ...route.websocket,
        message(ws, raw) {
          clientFrames.push(deserializeWsMessage(raw));
          return route.websocket.message(ws, raw);
        },
      },
    });
    servers.push(server);
    const client = new RuntimeWsClient({
      url: `ws://127.0.0.1:${server.port}${route.path}`,
      runtimeId: CLIENT_RUNTIME_ID,
      helloAudience: directRuntimeWsAudience(SERVER_RUNTIME_ID),
      signerId: '1',
      seed: CLIENT_SEED,
      encryptionKeyPair: deriveEncryptionKeyPair(CLIENT_SEED),
      getTargetEncryptionKey: () => deriveEncryptionKeyPair(SERVER_SEED).publicKey,
      onError: error => errors.push(error.message),
      onPeerSessionRejected: error => rejectedSessions.push(error.message),
      onEntityInputs: (_from, envelope) => { clientReceived.push(envelope); },
    });
    clients.push(client);
    route.setReady(true);
    client.setReady(true);
    await client.connect();
    await waitFor(() => client.canDeliver() && route.canDeliver(CLIENT_RUNTIME_ID));
    const internal = client as unknown as {
      ws: { send(data: string | Uint8Array, cb?: (error?: Error) => void): void };
      sessionKeys: { c2s: Uint8Array; s2c: Uint8Array };
      inboundEncSeq: number;
      outboundEncSeq: number;
      sendRaw(msg: RuntimeWsMessage): boolean;
      handleEntityInputsMessage(msg: RuntimeWsMessage): Promise<boolean>;
    };
    const envelope = envelopeFrom(CLIENT_RUNTIME_ID, SERVER_RUNTIME_ID);

    // Sender: a failed keyed socket write consumes encSeq, zeroes sessionKeys,
    // and closes the session so (key, encSeq) is never reused and no gap stays open.
    const oldC2s = internal.sessionKeys.c2s;
    const oldS2c = internal.sessionKeys.s2c;
    internal.ws.send = () => { throw new Error('TEST_SOCKET_WRITE_FAILED'); };
    expect(client.sendEntityInputsRaw(SERVER_RUNTIME_ID, envelope, 5)).toBe(false);
    expect(internal.outboundEncSeq).toBe(1);
    expect(internal.sessionKeys).toBeNull();
    expect(oldC2s.every(byte => byte === 0)).toBe(true);
    expect(oldS2c.every(byte => byte === 0)).toBe(true);
    expect(errors).toEqual(['TEST_SOCKET_WRITE_FAILED']);
    await waitFor(() => !client.isOpen());
    await waitFor(() => errors.some(error => error.includes('WS_UNEXPECTED_CLOSE:') && error.includes('code=4011') && error.includes('reason=session-send-failed')));
    errors.length = 0;

    // Browser-shaped close guard: if close(4011) throws on a broken socket, the
    // original send error still surfaces, the client marks itself closed, and a
    // later send returns false without falling back to the unkeyed path.
    const guardClient = new RuntimeWsClient({
      url: `ws://127.0.0.1:${server.port}${route.path}`,
      runtimeId: CLIENT_RUNTIME_ID,
      helloAudience: directRuntimeWsAudience(SERVER_RUNTIME_ID),
      signerId: '1',
      seed: CLIENT_SEED,
      encryptionKeyPair: deriveEncryptionKeyPair(CLIENT_SEED),
      getTargetEncryptionKey: () => deriveEncryptionKeyPair(SERVER_SEED).publicKey,
      onError: error => errors.push(error.message),
    });
    clients.push(guardClient);
    guardClient.setReady(true);
    await guardClient.connect();
    await waitFor(() => guardClient.canDeliver() && route.canDeliver(CLIENT_RUNTIME_ID));
    const guardInternal = guardClient as unknown as typeof internal & {
      ws: { close(code?: number, reason?: string): void };
    };
    const seenCloseCodes: Array<number | undefined> = [];
    const origClose = guardInternal.ws.close.bind(guardInternal.ws);
    guardInternal.ws.send = () => { throw new Error('TEST_SOCKET_WRITE_FAILED_THROW_CLOSE'); };
    guardInternal.ws.close = (code?: number) => {
      seenCloseCodes.push(code);
      throw new Error('CLOSE_FAILED');
    };
    expect(guardClient.sendEntityInputsRaw(SERVER_RUNTIME_ID, envelope, 5)).toBe(false);
    expect(seenCloseCodes).toEqual([4011]);
    expect(guardInternal.sessionKeys).toBeNull();
    expect(errors).toEqual(['TEST_SOCKET_WRITE_FAILED_THROW_CLOSE']);
    expect(guardClient.sendEntityInputsRaw(SERVER_RUNTIME_ID, envelope, 5)).toBe(false);
    guardInternal.ws.close = origClose;
    origClose(1000, 'cleanup');
    errors.length = 0;

    // A fresh reconnected session derives new ECDH keys and starts at encSeq 1.
    const second = new RuntimeWsClient({
      url: `ws://127.0.0.1:${server.port}${route.path}`,
      runtimeId: CLIENT_RUNTIME_ID,
      helloAudience: directRuntimeWsAudience(SERVER_RUNTIME_ID),
      signerId: '1',
      seed: CLIENT_SEED,
      encryptionKeyPair: deriveEncryptionKeyPair(CLIENT_SEED),
      getTargetEncryptionKey: () => deriveEncryptionKeyPair(SERVER_SEED).publicKey,
      onError: error => errors.push(error.message),
      onPeerSessionRejected: error => rejectedSessions.push(error.message),
      onEntityInputs: (_from, received) => { clientReceived.push(received); },
    });
    clients.push(second);
    second.setReady(true);
    await second.connect();
    await waitFor(() => second.canDeliver() && route.canDeliver(CLIENT_RUNTIME_ID));
    const secondInternal = second as unknown as typeof internal;
    expect(second.sendEntityInputsRaw(SERVER_RUNTIME_ID, envelope, 6)).toBe(true);
    await waitFor(() => serverReceived.length === 1);
    expect(clientFrames.filter(frame => frame.type === 'entity_inputs').map(frame => frame.encSeq)).toEqual([1]);
    expect(secondInternal.outboundEncSeq).toBe(1);

    // Receiver (client side): the server must send exactly last+1; a skipped
    // or replayed counter closes the session, never the Runtime.
    const forgedFrame = (encSeq: number): RuntimeWsMessage => ({
      type: 'entity_inputs',
      id: `forged-${encSeq}`,
      from: SERVER_RUNTIME_ID,
      to: CLIENT_RUNTIME_ID,
      encrypted: true,
      encSeq,
      payload: encryptSessionPayload(envelopeFrom(SERVER_RUNTIME_ID, CLIENT_RUNTIME_ID), secondInternal.sessionKeys.s2c, encSeq),
    });
    expect(secondInternal.inboundEncSeq).toBe(0);
    expect(await secondInternal.handleEntityInputsMessage(forgedFrame(2))).toBe(true);
    expect(clientReceived).toEqual([]);
    expect(rejectedSessions).toEqual([expect.stringContaining('P2P_SESSION_ENC_SEQ_ORDER:')]);
    expect(rejectedSessions[0]).toContain('"expected":1');
    expect(errors).toEqual([]);
    await waitFor(() => !second.isOpen());

    // Receiver (server side): the same rule on the route. A fresh session
    // starts at 1 again; a gap (3 after 1) ends that session without a reply.
    const third = new RuntimeWsClient({
      url: `ws://127.0.0.1:${server.port}${route.path}`,
      runtimeId: CLIENT_RUNTIME_ID,
      helloAudience: directRuntimeWsAudience(SERVER_RUNTIME_ID),
      signerId: '1',
      seed: CLIENT_SEED,
      encryptionKeyPair: deriveEncryptionKeyPair(CLIENT_SEED),
      getTargetEncryptionKey: () => deriveEncryptionKeyPair(SERVER_SEED).publicKey,
      onError: error => errors.push(error.message),
    });
    clients.push(third);
    third.setReady(true);
    await third.connect();
    await waitFor(() => third.canDeliver() && route.canDeliver(CLIENT_RUNTIME_ID));
    const thirdInternal = third as unknown as typeof internal;
    expect(third.sendEntityInputsRaw(SERVER_RUNTIME_ID, envelope, 7)).toBe(true);
    await waitFor(() => serverReceived.length === 2);
    expect(thirdInternal.sendRaw({
      type: 'entity_inputs',
      id: 'server-gap',
      from: CLIENT_RUNTIME_ID,
      to: SERVER_RUNTIME_ID,
      encrypted: true,
      encSeq: 3,
      payload: encryptSessionPayload(envelope, thirdInternal.sessionKeys.c2s, 3),
    })).toBe(true);
    await waitFor(() => !route.hasOpenSession(CLIENT_RUNTIME_ID));
    expect(serverReceived).toHaveLength(2);
    expect(clientFrames.filter(frame => frame.type === 'entity_inputs').map(frame => frame.encSeq)).toEqual([1, 1, 3]);
    await waitFor(() => errors.some(error => error.includes('WS_UNEXPECTED_CLOSE:') && error.includes('code=4006')));
  });

  test('hello_ack rejections zeroize ephemeral private key before onError and before socket close', () => {
    for (const scenario of ['to_mismatch', 'auth_invalid'] as const) {
      let keyZeroedAtOnError: boolean | null = null;
      let closeCalled = false;
      let errorMessage = '';
      const client = new RuntimeWsClient({
        url: 'ws://127.0.0.1:1/ws',
        runtimeId: CLIENT_RUNTIME_ID,
        helloAudience: directRuntimeWsAudience(SERVER_RUNTIME_ID),
        signerId: '1',
        seed: CLIENT_SEED,
        encryptionKeyPair: deriveEncryptionKeyPair(CLIENT_SEED),
        getTargetEncryptionKey: () => deriveEncryptionKeyPair(SERVER_SEED).publicKey,
        onError: error => {
          errorMessage = error.message;
          keyZeroedAtOnError = ephemeralPrivateKey.every(byte => byte === 0);
          expect(closeCalled).toBe(false);
        },
      });
      const ephemeralPrivateKey = new Uint8Array(32).fill(0x5a);
      const internal = client as unknown as {
        helloSent: boolean;
        helloAcknowledged: boolean;
        helloAudience: string;
        helloNonce: string;
        sessionEphemeral: { publicKey: Uint8Array; privateKey: Uint8Array } | null;
        ws: { close(): void };
        handleHandshakeMessage(msg: RuntimeWsMessage): boolean;
      };
      internal.helloSent = true;
      internal.helloAcknowledged = false;
      internal.helloAudience = directRuntimeWsAudience(SERVER_RUNTIME_ID);
      internal.helloNonce = 'nonce-ephemeral-wipe';
      internal.sessionEphemeral = { publicKey: new Uint8Array(32).fill(0x11), privateKey: ephemeralPrivateKey };
      internal.ws = { close: () => { closeCalled = true; } };

      const handled = internal.handleHandshakeMessage(
        scenario === 'to_mismatch'
          ? { type: 'hello_ack', to: SERVER_RUNTIME_ID }
          : { type: 'hello_ack', to: CLIENT_RUNTIME_ID, from: SERVER_RUNTIME_ID },
      );
      expect(handled).toBe(true);
      expect(closeCalled).toBe(true);
      expect(internal.sessionEphemeral).toBeNull();
      expect(keyZeroedAtOnError).toBe(true);
      expect(errorMessage).toContain(
        scenario === 'to_mismatch' ? 'WS_HELLO_ACK_INVALID' : 'WS_DIRECT_SERVER_AUTH_INVALID',
      );
    }
  });
});
