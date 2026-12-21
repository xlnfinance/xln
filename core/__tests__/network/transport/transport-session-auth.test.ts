import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { deriveSignerAddressSync, signDigest } from '../../../account/crypto';
import { deriveEncryptionKeyPair, pubKeyToHex } from '../../../protocol/crypto/p2p-crypto';
import { createDirectRuntimeWsRoute } from '../../../node/network/p2p/direct-runtime-bun';
import { createHelloChallengeRegistry } from '../../../node/network/p2p/auth/hello-challenge';
import { verifyHelloAuth } from '../../../node/network/p2p/auth/hello-auth';
import { RuntimeWsClient } from '../../../node/network/p2p/ws-client';
import {
  canonicalizeRuntimeWsAudience,
  deserializeWsMessage,
  directRuntimeWsAudience,
  hashHelloMessage,
  hashRuntimeWsFrame,
  serializeWsMessage,
  type RuntimeWsMessage,
} from '../../../node/network/p2p/ws-protocol';
import { relayRoute } from '../../../node/network/relay/router';
import { createRelayStore } from '../../../node/network/relay/store';

const SERVER_SEED = 'transport-session-auth-server';
const CLIENT_SEED = 'transport-session-auth-client';
const SERVER_RUNTIME_ID = deriveSignerAddressSync(SERVER_SEED, '1').toLowerCase();
const CLIENT_RUNTIME_ID = deriveSignerAddressSync(CLIENT_SEED, '1').toLowerCase();
const CLIENT_KEY = pubKeyToHex(deriveEncryptionKeyPair(CLIENT_SEED).publicKey);
let authClock = 0;
const nextAuthTimestamp = (): number => {
  authClock = Math.max(Date.now(), authClock + 1);
  return authClock;
};

type FakeSocket = ReturnType<typeof makeSocket>;
const makeSocket = () => {
  const sent: RuntimeWsMessage[] = [];
  const closed: Array<{ code?: number; reason?: string }> = [];
  const ws = {
    readyState: 1,
    send(raw: string | Uint8Array) {
      sent.push(deserializeWsMessage(raw));
      return 1;
    },
    close(code?: number, reason?: string) {
      closed.push({ code, reason });
      this.readyState = 3;
    },
  };
  return { ws, sent, closed };
};

const signHello = (challenge: string, audience: string): RuntimeWsMessage => {
  const timestamp = nextAuthTimestamp();
  return {
    type: 'hello',
    from: CLIENT_RUNTIME_ID,
    fromEncryptionPubKey: CLIENT_KEY,
    timestamp,
    audience,
    auth: {
      nonce: challenge,
      timestamp,
      signature: signDigest(
        CLIENT_SEED,
        '1',
        hashHelloMessage(CLIENT_RUNTIME_ID, CLIENT_KEY, timestamp, challenge, audience),
      ),
    },
  };
};

const signFrame = (
  message: RuntimeWsMessage,
  challenge: string,
  audience: string,
): RuntimeWsMessage => {
  const timestamp = nextAuthTimestamp();
  return {
    ...message,
    auth: {
      nonce: challenge,
      timestamp,
      signature: signDigest(
        CLIENT_SEED,
        '1',
        hashRuntimeWsFrame(message, audience, challenge, timestamp),
      ),
    },
  };
};

const openAuthenticatedDirect = async (
  onRecoveryBundleRequest: () => unknown,
): Promise<{
  route: ReturnType<typeof createDirectRuntimeWsRoute>;
  socket: FakeSocket;
  challenge: string;
  audience: string;
}> => {
  const route = createDirectRuntimeWsRoute({
    runtimeId: SERVER_RUNTIME_ID,
    runtimeSeed: SERVER_SEED,
    onEntityInputs: () => undefined,
    onRecoveryBundleRequest,
  });
  const socket = makeSocket();
  route.websocket.open(socket.ws);
  const challenge = socket.sent[0]?.challenge || '';
  const audience = socket.sent[0]?.audience || '';
  await route.websocket.message(socket.ws, serializeWsMessage(signHello(challenge, audience)));
  expect(socket.sent.find(message => message.type === 'hello_ack')?.type).toBe('hello_ack');
  return { route, socket, challenge, audience };
};

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const clients: RuntimeWsClient[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  for (const server of servers.splice(0)) server.stop(true);
});

describe('bound websocket session authority', () => {
  test('invalid authentication attempts cannot advance verifier time', () => {
    const fixedNow = Date.now() + 10_000;
    const nowSpy = spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        expect(verifyHelloAuth(
          CLIENT_RUNTIME_ID,
          CLIENT_KEY,
          { nonce: `invalid-${attempt}`, timestamp: fixedNow, signature: '0x00' },
          1,
          'relay:test',
        )).toContain('signature invalid');
      }
      const nonce = 'honest-after-invalid-burst';
      const audience = 'relay:test';
      const signature = signDigest(
        CLIENT_SEED,
        '1',
        hashHelloMessage(CLIENT_RUNTIME_ID, CLIENT_KEY, fixedNow, nonce, audience),
      );
      expect(verifyHelloAuth(
        CLIENT_RUNTIME_ID,
        CLIENT_KEY,
        { nonce, timestamp: fixedNow, signature },
        1,
        audience,
      )).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('hello admits exactly the signature forms the Rust engine admits', () => {
    const fixedNow = Date.now();
    const nowSpy = spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
      const nonce = 'rust-parity';
      const audience = 'relay:test';
      const signature = signDigest(
        CLIENT_SEED,
        '1',
        hashHelloMessage(CLIENT_RUNTIME_ID, CLIENT_KEY, fixedNow, nonce, audience),
      );
      const verify = (candidate: string) =>
        verifyHelloAuth(CLIENT_RUNTIME_ID, CLIENT_KEY, { nonce, timestamp: fixedNow, signature: candidate }, 1, audience);
      const v = Number.parseInt(signature.slice(130, 132), 16);
      expect(verify(signature)).toBeNull();
      expect(verify(signature.slice(2))).toBeNull();
      expect(verify(`${signature.slice(0, 130)}${(v + 27).toString(16)}`)).toBeNull();
      // Rust decodes exactly 65 bytes: trailing bytes, junk and other recovery bytes are refused.
      expect(verify(`${signature}00`)).toContain('signature invalid');
      expect(verify(`${signature}zz`)).toContain('signature invalid');
      expect(verify(`${signature.slice(0, 130)}02`)).toContain('signature invalid');
      expect(verify(`00x${signature.slice(2)}`)).toContain('signature invalid');
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('send validation failure reports once without recursive debug transport', () => {
    const errors: string[] = [];
    const socket = makeSocket();
    const client = new RuntimeWsClient({
      url: 'ws://unused.invalid',
      runtimeId: CLIENT_RUNTIME_ID,
      helloAudience: 'relay:test',
      encryptionKeyPair: deriveEncryptionKeyPair(CLIENT_SEED),
      onError: error => errors.push(error.message),
    });
    (client as unknown as { ws: FakeSocket['ws'] }).ws = socket.ws;

    expect(client.sendDebugEvent({ code: 'test' })).toBe(false);
    expect(errors).toEqual([]);
    expect(socket.sent).toHaveLength(0);
  });

  type ClientInternals = {
    helloAcknowledged: boolean;
    outstandingEntityInputs: Map<string, string>;
    handleHandshakeMessage(message: RuntimeWsMessage): boolean;
    handleApplicationMessage(message: RuntimeWsMessage): Promise<boolean>;
  };

  test('post-handshake correlated errors retain delivery identity', async () => {
    const errors: string[] = [];
    const rejectedSessions: string[] = [];
    const client = new RuntimeWsClient({
      url: 'ws://unused.invalid',
      runtimeId: CLIENT_RUNTIME_ID,
      helloAudience: directRuntimeWsAudience(SERVER_RUNTIME_ID),
      encryptionKeyPair: deriveEncryptionKeyPair(CLIENT_SEED),
      onError: error => errors.push(error.message),
      onPeerSessionRejected: error => rejectedSessions.push(error.message),
    });
    const internal = client as unknown as ClientInternals;
    internal.helloAcknowledged = true;
    internal.outstandingEntityInputs.set('account-output-7', SERVER_RUNTIME_ID);
    const rejection: RuntimeWsMessage = {
      type: 'error',
      inReplyTo: 'account-output-7',
      error: 'Direct delivery failed: Runtime rejected ACK H7',
    };

    expect(internal.handleHandshakeMessage(rejection)).toBe(false);
    expect(await internal.handleApplicationMessage(rejection)).toBe(true);
    expect(errors).toEqual([
      'P2P_REMOTE_REJECTED:id=account-output-7:to=:reason=Direct delivery failed: Runtime rejected ACK H7',
    ]);
    expect(rejectedSessions).toEqual([]);
    // One rejection per sent output: the id is consumed.
    expect(internal.outstandingEntityInputs.has('account-output-7')).toBe(false);
  });

  test('peer_error_frame_uncorrelated_is_rejected_not_halt (client side)', async () => {
    const errors: string[] = [];
    const rejectedSessions: string[] = [];
    const client = new RuntimeWsClient({
      url: 'ws://unused.invalid',
      runtimeId: CLIENT_RUNTIME_ID,
      helloAudience: directRuntimeWsAudience(SERVER_RUNTIME_ID),
      encryptionKeyPair: deriveEncryptionKeyPair(CLIENT_SEED),
      onError: error => errors.push(error.message),
      onPeerSessionRejected: error => rejectedSessions.push(error.message),
    });
    const internal = client as unknown as ClientInternals;
    internal.helloAcknowledged = true;
    const forged: RuntimeWsMessage = {
      type: 'error',
      inReplyTo: 'never-sent-output',
      error: 'P2P_INBOUND_ENTITY_INPUT_REJECTED:forged',
    };

    expect(internal.handleHandshakeMessage(forged)).toBe(false);
    expect(await internal.handleApplicationMessage(forged)).toBe(true);
    // Never a Runtime fault (`onError`): the session is rejected and closed.
    expect(errors).toEqual([]);
    expect(rejectedSessions).toEqual([expect.stringContaining('P2P_PEER_ERROR_UNCORRELATED:')]);
    expect(rejectedSessions[0]).toContain('never-sent-output');
    expect(internal.helloAcknowledged).toBe(false);
  });

  test('relay error frames are diagnostics, never a delivery rejection', async () => {
    const errors: string[] = [];
    const rejectedSessions: string[] = [];
    const client = new RuntimeWsClient({
      url: 'ws://unused.invalid/relay',
      runtimeId: CLIENT_RUNTIME_ID,
      helloAudience: 'relay:test',
      encryptionKeyPair: deriveEncryptionKeyPair(CLIENT_SEED),
      onError: error => errors.push(error.message),
      onPeerSessionRejected: error => rejectedSessions.push(error.message),
    });
    const internal = client as unknown as ClientInternals;
    internal.helloAcknowledged = true;
    const relayError: RuntimeWsMessage = {
      type: 'error',
      inReplyTo: 'gossip-request-1',
      error: 'GOSSIP_TARGET_NOT_CONNECTED',
    };

    expect(internal.handleHandshakeMessage(relayError)).toBe(false);
    expect(await internal.handleApplicationMessage(relayError)).toBe(true);
    expect(errors).toEqual([]);
    expect(rejectedSessions).toEqual([]);
    expect(internal.helloAcknowledged).toBe(true);
  });

  test('client refuses a challenge forwarded from another endpoint', async () => {
    const received: RuntimeWsMessage[] = [];
    const errors: string[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request, bunServer) {
        if (request.headers.get('upgrade') === 'websocket' && bunServer.upgrade(request)) return;
        return new Response('websocket only', { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(serializeWsMessage({
            type: 'hello_challenge',
            challenge: `0x${'12'.repeat(32)}`,
            audience: 'wss://honest-target.example/relay',
          }));
        },
        message(_ws, raw) {
          received.push(deserializeWsMessage(raw));
        },
      },
    });
    servers.push(server);
    const client = new RuntimeWsClient({
      url: `ws://127.0.0.1:${server.port}`,
      runtimeId: CLIENT_RUNTIME_ID,
      helloAudience: canonicalizeRuntimeWsAudience(`ws://127.0.0.1:${server.port}`),
      signerId: '1',
      seed: CLIENT_SEED,
      encryptionKeyPair: deriveEncryptionKeyPair(CLIENT_SEED),
      onError: error => errors.push(error.message),
    });
    clients.push(client);

    await client.connect();
    for (let attempt = 0; attempt < 100 && errors.length === 0; attempt += 1) await Bun.sleep(5);

    expect(errors.some(error => error.includes('WS_HELLO_AUDIENCE_MISMATCH'))).toBe(true);
    expect(received).toEqual([]);
  });

  test('target rejects a forwarded challenge whose audience was rewritten', async () => {
    const registry = createHelloChallengeRegistry();
    const socket = makeSocket();
    const targetAudience = 'wss://honest-target.example/relay';
    const attackerAudience = 'wss://attacker.example/relay';
    const binding = registry.issue(socket.ws, targetAudience);
    socket.sent.length = 0;

    await relayRoute({
      store: createRelayStore(SERVER_RUNTIME_ID),
      localRuntimeId: SERVER_RUNTIME_ID,
      send: (ws, raw) => ws.send(raw),
      consumeHelloChallenge: (ws, challenge) => registry.consume(ws, challenge),
    }, socket.ws, signHello(binding.challenge, attackerAudience));

    expect(socket.sent.at(-1)).toMatchObject({
      type: 'error',
      error: 'Hello challenge missing, expired, or already consumed',
    });
  });

  test('direct server accepts a signed frame but rejects unsigned injection and key rebinding', async () => {
    let acceptedRequests = 0;
    const accepted = await openAuthenticatedDirect(() => {
      acceptedRequests += 1;
      return { ok: true };
    });
    const request: RuntimeWsMessage = {
      type: 'recovery_bundle_request',
      id: 'signed-request',
      from: CLIENT_RUNTIME_ID,
      fromEncryptionPubKey: CLIENT_KEY,
      to: SERVER_RUNTIME_ID,
      timestamp: Date.now(),
      payload: { lookupKey: 'signed' },
    };
    await accepted.route.websocket.message(
      accepted.socket.ws,
      serializeWsMessage(signFrame(request, accepted.challenge, accepted.audience)),
    );
    expect(acceptedRequests).toBe(1);
    expect(accepted.socket.sent.at(-1)?.type).toBe('recovery_bundle_response');

    let injectedRequests = 0;
    const injected = await openAuthenticatedDirect(() => {
      injectedRequests += 1;
      return {};
    });
    await injected.route.websocket.message(injected.socket.ws, serializeWsMessage({
      ...request,
      id: 'unsigned-injection',
    }));
    expect(injectedRequests).toBe(0);
    expect(injected.socket.closed.at(-1)).toEqual({ code: 4003, reason: 'session-auth-invalid' });

    let reboundRequests = 0;
    const rebound = await openAuthenticatedDirect(() => {
      reboundRequests += 1;
      return {};
    });
    const reboundMessage = { ...request, id: 'key-rebind', fromEncryptionPubKey: `0x${'99'.repeat(32)}` };
    await rebound.route.websocket.message(
      rebound.socket.ws,
      serializeWsMessage(signFrame(reboundMessage, rebound.challenge, rebound.audience)),
    );
    expect(reboundRequests).toBe(0);
    expect(rebound.socket.sent.at(-1)?.error).toBe('Direct session encryption key mismatch');
  });

  test('direct and relay sessions reject an exact captured-frame replay', async () => {
    let directAccepted = 0;
    const direct = await openAuthenticatedDirect(() => {
      directAccepted += 1;
      return { ok: true };
    });
    const request = signFrame({
      type: 'recovery_bundle_request',
      id: 'captured-direct',
      from: CLIENT_RUNTIME_ID,
      fromEncryptionPubKey: CLIENT_KEY,
      to: SERVER_RUNTIME_ID,
      payload: { lookupKey: 'captured' },
    }, direct.challenge, direct.audience);
    const wire = serializeWsMessage(request);
    await direct.route.websocket.message(direct.socket.ws, wire);
    await direct.route.websocket.message(direct.socket.ws, wire);
    expect(directAccepted).toBe(1);
    expect(direct.socket.sent.at(-1)?.error).toBe('Session frame replay or reordering');

    const registry = createHelloChallengeRegistry();
    const relaySocket = makeSocket();
    const binding = registry.issue(relaySocket.ws, 'wss://relay.test/relay');
    relaySocket.sent.length = 0;
    const config = {
      store: createRelayStore(SERVER_RUNTIME_ID),
      localRuntimeId: SERVER_RUNTIME_ID,
      send: (ws: FakeSocket['ws'], raw: Uint8Array) => ws.send(raw),
      consumeHelloChallenge: (ws: object, claim: unknown) => registry.consume(ws, claim),
    };
    await relayRoute(config, relaySocket.ws, signHello(binding.challenge, binding.audience));
    const relayFrame = signFrame({
      type: 'gossip_request',
      id: 'captured-relay',
      from: CLIENT_RUNTIME_ID,
      fromEncryptionPubKey: CLIENT_KEY,
      to: SERVER_RUNTIME_ID,
      payload: { set: 'hubs', limit: 1, sinceSeq: 0 },
    }, binding.challenge, binding.audience);
    await relayRoute(config, relaySocket.ws, relayFrame);
    await relayRoute(config, relaySocket.ws, relayFrame);
    // The relay answered the captured frame once (a gossip page) and refused
    // its byte-exact replay on the same bound session.
    expect(relaySocket.sent.filter(frame => frame.type === 'gossip_response' && frame.inReplyTo === 'captured-relay')).toHaveLength(1);
    expect(relaySocket.sent.at(-1)?.error).toBe('Session frame replay or reordering');
  });

  test('direct client rejects an unsigned acknowledgement from the claimed target runtime', async () => {
    const errors: string[] = [];
    const audience = directRuntimeWsAudience(SERVER_RUNTIME_ID);
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request, bunServer) {
        if (request.headers.get('upgrade') === 'websocket' && bunServer.upgrade(request)) return;
        return new Response('websocket only', { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(serializeWsMessage({
            type: 'hello_challenge',
            challenge: `0x${'34'.repeat(32)}`,
            audience,
          }));
        },
        message(ws) {
          ws.send(serializeWsMessage({
            type: 'hello_ack',
            from: SERVER_RUNTIME_ID,
            fromEncryptionPubKey: pubKeyToHex(deriveEncryptionKeyPair(SERVER_SEED).publicKey),
            to: CLIENT_RUNTIME_ID,
          }));
        },
      },
    });
    servers.push(server);
    const client = new RuntimeWsClient({
      url: `ws://127.0.0.1:${server.port}`,
      runtimeId: CLIENT_RUNTIME_ID,
      helloAudience: audience,
      signerId: '1',
      seed: CLIENT_SEED,
      encryptionKeyPair: deriveEncryptionKeyPair(CLIENT_SEED),
      onError: error => errors.push(error.message),
    });
    clients.push(client);
    await client.connect();
    for (let attempt = 0; attempt < 100 && errors.length === 0; attempt += 1) await Bun.sleep(5);
    expect(errors.some(error => error.includes('WS_DIRECT_SERVER_AUTH_INVALID'))).toBe(true);
    expect(client.isOpen()).toBe(false);
  });
});
