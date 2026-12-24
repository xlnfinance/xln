import { afterEach, expect, spyOn, test } from 'bun:test';
import { serialize } from 'node:v8';

import { createEmptyEnv, startP2P } from '../../../runtime';
import { deriveSignerAddressSync } from '../../../account/crypto';
import { deriveEncryptionKeyPair, encryptPayload, pubKeyToHex } from '../../../protocol/crypto/p2p-crypto';
import { decodeRuntimeEntityInputsEnvelope } from '../../../node/network/p2p/auth/entity-input-envelope';
import { RuntimeWsClient } from '../../../node/network/p2p/ws-client';
import { deserializeWsMessage, directRuntimeWsAudience, serializeWsMessage } from '../../../node/network/p2p/ws-protocol';
import { reportRelayClientError } from '../../../node/network/p2p/p2p';
import {
  createHubDirectRuntimeRoute,
  type DirectInputDebugState,
} from '../../../node/orchestrator/hub/hub-runtime-transport';
import { ensureRuntimeInfrastructure } from '../../../runtime/envelope/replica-envelope';
import {
  clearRuntimeFrameEvents,
  flushPendingAuditEvents,
  readRuntimeFrameEvents,
  truncateRuntimeFrameEvents,
} from '../../../runtime/observability/env-events';
import { transitionRuntimeLifecycle } from '../../../runtime/replica/lifecycle';
import type { RuntimeReplica } from '../../../runtime/types';

const HUB_SEED = 'refused-message-record-hub';
const PEER_SEED = 'refused-message-record-peer';
const HUB_ID = deriveSignerAddressSync(HUB_SEED, '1').toLowerCase();
const PEER_ID = deriveSignerAddressSync(PEER_SEED, '1').toLowerCase();
const KiB = 1024;
const MiB = 1024 * KiB;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const captureConsole = (): { text: () => string; lines: () => number } => {
  const lines: string[] = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const spy = spyOn(console, level).mockImplementation((...parts: unknown[]) => {
      lines.push(parts.map(part => Bun.inspect(part, { depth: 20 })).join(' '));
    });
    cleanups.push(() => spy.mockRestore());
  }
  return { text: () => lines.join('\n'), lines: () => lines.length };
};

const retainedBytes = (env: RuntimeReplica): number =>
  serialize([env.infrastructure?.frameEvents, env.infrastructure?.pendingAuditEvents]).byteLength;

const waitFor = async (predicate: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 2_000 && !predicate(); attempt += 1) await Bun.sleep(5);
  expect(predicate()).toBe(true);
};

const connectHub = async () => {
  const env = createEmptyEnv(HUB_SEED, 1);
  transitionRuntimeLifecycle(ensureRuntimeInfrastructure(env), 'running');
  const p2p = startP2P(env, { relayUrls: [] });
  if (!p2p) throw new Error('TEST_REAL_P2P_NOT_STARTED');
  cleanups.push(() => p2p.closeAndWait());
  const debug: DirectInputDebugState = { lastSeen: null, lastError: null };
  const route = createHubDirectRuntimeRoute(env, HUB_SEED, () => true, debug);
  const server = Bun.serve<{ type: 'direct-runtime' }>({
    hostname: '127.0.0.1', port: 0,
    fetch(request, bunServer) {
      const decision = route.maybeUpgrade(request, bunServer);
      return decision.handled ? decision.response : new Response('websocket only', { status: 400 });
    },
    websocket: route.websocket,
  });
  cleanups.push(() => server.stop(true));
  const errors: string[] = [];
  const client = new RuntimeWsClient({
    url: `ws://127.0.0.1:${server.port}${route.path}`,
    runtimeId: PEER_ID,
    helloAudience: directRuntimeWsAudience(HUB_ID),
    signerId: '1', seed: PEER_SEED,
    encryptionKeyPair: deriveEncryptionKeyPair(PEER_SEED),
    getTargetEncryptionKey: () => deriveEncryptionKeyPair(HUB_SEED).publicKey,
    onError: error => { errors.push(error.message); },
  });
  cleanups.push(() => client.closeAndWait());
  await client.connect();
  await waitFor(() => client.canDeliver());
  return { env, p2p, debug, client, errors };
};

test('a refused envelope leaves its ids, size and hash, not its contents', async () => {
  const h = await connectHub();
  const output = captureConsole();
  const refusals = 8;
  const message = 'x'.repeat(250);
  const envelope = decodeRuntimeEntityInputsEnvelope({
    sourceRuntimeId: PEER_ID,
    sourceRuntimeHeight: 7,
    sourceRuntimeTimestamp: 123,
    entityInputs: [{
      entityId: `0x${'41'.repeat(32)}`,
      runtimeId: HUB_ID,
      signerId: HUB_ID,
      entityTxs: Array.from({ length: 3_500 }, () => ({ type: 'chat', data: { from: PEER_ID, message } })),
    }],
  });
  for (let sent = 0; sent < refusals; sent += 1) {
    expect(h.client.sendEntityInputsRaw(HUB_ID, envelope)).toBe(true);
  }
  await waitFor(() => h.errors.length === refusals);

  expect(output.text().includes(message)).toBe(false);
  expect(output.text().length / refusals).toBeLessThan(4 * KiB);
  expect(retainedBytes(h.env) / refusals).toBeLessThan(4 * KiB);
  expect(h.debug.lastError?.error?.length).toBeLessThan(4 * KiB);
  // Enough to find the envelope in the outbox of its sender.
  const refused = readRuntimeFrameEvents(h.env).find(event => event.message === 'DIRECT_INBOUND_REJECTED');
  expect(refused?.data).toMatchObject({
    peerRuntimeId: PEER_ID,
    error: expect.stringContaining('INBOUND_ENTITY_UNKNOWN_TARGET'),
    envelope: { sourceRuntimeHeight: 7, inputs: 1, txTypes: ['chat'], hash: expect.stringMatching(/^0x[0-9a-f]{64}$/) },
  });
  expect((refused?.data?.['envelope'] as { bytes: number }).bytes).toBeGreaterThan(900 * KiB);
}, 30_000);

/** The wire keeps an explicit `undefined`, and the envelope decoder accepts it. */
const envelopeWithUndefined = () => decodeRuntimeEntityInputsEnvelope({
  sourceRuntimeId: PEER_ID,
  sourceRuntimeHeight: 7,
  sourceRuntimeTimestamp: 123,
  entityInputs: [{
    entityId: `0x${'41'.repeat(32)}`,
    runtimeId: HUB_ID,
    signerId: HUB_ID,
    entityTxs: [{ type: 'chat', data: { from: PEER_ID, message: 'hi' } }],
    proposedFrame: undefined,
  }],
});

test('a refused envelope with an undefined field gets its refusal and keeps the direct session', async () => {
  const h = await connectHub();
  captureConsole();
  expect(h.client.sendEntityInputsRaw(HUB_ID, envelopeWithUndefined())).toBe(true);
  await waitFor(() => h.errors.length > 0);
  expect(h.errors).toEqual([expect.stringContaining('INBOUND_ENTITY_UNKNOWN_TARGET')]);
  expect(h.client.canDeliver()).toBe(true);
});

test('a stranger cannot close the relay session with a refused envelope that has an undefined field', async () => {
  captureConsole();
  const relay = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: (request, server) => server.upgrade(request) ? undefined : new Response('websocket only', { status: 400 }),
    websocket: {
      open: ws => { ws.send(serializeWsMessage({ type: 'hello_challenge', challenge: 'ab'.repeat(32), audience: 'relay' })); },
      message: (ws, raw) => {
        if (deserializeWsMessage(raw).type !== 'hello') return;
        ws.send(serializeWsMessage({ type: 'hello_ack', to: HUB_ID }));
        ws.send(serializeWsMessage({
          type: 'entity_inputs', id: 'relayed', from: PEER_ID, to: HUB_ID, timestamp: Date.now(), encrypted: true,
          fromEncryptionPubKey: pubKeyToHex(deriveEncryptionKeyPair(PEER_SEED).publicKey),
          payload: encryptPayload(envelopeWithUndefined(), deriveEncryptionKeyPair(HUB_SEED).publicKey),
        }));
      },
    },
  });
  cleanups.push(() => relay.stop(true));
  const env = createEmptyEnv(HUB_SEED, 1);
  const errors: Error[] = [];
  let closed = 0;
  const client = new RuntimeWsClient({
    url: `ws://127.0.0.1:${relay.port}/relay`, runtimeId: HUB_ID, helloAudience: 'relay', signerId: '1', seed: HUB_SEED,
    encryptionKeyPair: deriveEncryptionKeyPair(HUB_SEED),
    onEntityInputs: () => { throw new Error('INBOUND_ENTITY_UNKNOWN_TARGET'); },
    onError: error => {
      errors.push(error);
      reportRelayClientError(env, 'relay', error, () => { closed += 1; });
    },
  });
  cleanups.push(() => client.closeAndWait());
  await client.connect();
  await waitFor(() => errors.length > 0);
  expect(errors.map(error => error.message)).toEqual([expect.stringContaining('P2P_INBOUND_ENTITY_INPUT_REJECTED')]);
  expect(closed).toBe(0);
});

test('diagnostics without a commit stay under a fixed size and say how many are missing', () => {
  captureConsole();
  const env = createEmptyEnv('refused-message-record-budget', 1);
  const relayed: Array<Record<string, unknown>> = [];
  env.infrastructure!.p2p = {
    sendDebugEvent: (payload: unknown) => {
      relayed.push(...(payload as { events: Array<Record<string, unknown>> }).events);
      return true;
    },
  } as never;
  const attempts = 5_000;
  for (let index = 0; index < attempts; index += 1) env.warn('network', 'REFUSED', { index, text: 'y'.repeat(1_000) });
  env.error('network', 'REFUSED_LARGE', { text: 'z'.repeat(8 * MiB) });
  expect(retainedBytes(env)).toBeLessThan(4 * MiB);
  const kept = readRuntimeFrameEvents(env).length;
  expect(kept).toBeGreaterThan(100);

  // A committed fact is not a diagnostic: it is never dropped.
  for (let index = 0; index < 2_000; index += 1) env.emit('HtlcFinalized', { index });
  expect(readRuntimeFrameEvents(env).filter(event => event.message === 'HtlcFinalized')).toHaveLength(2_000);

  flushPendingAuditEvents(env);
  expect(relayed.at(-1)).toMatchObject({ message: 'DIAGNOSTICS_DROPPED', data: { dropped: attempts + 1 - kept } });

  // The commit opens a fresh allowance.
  clearRuntimeFrameEvents(env);
  env.warn('network', 'AFTER_COMMIT', {});
  expect(readRuntimeFrameEvents(env).map(event => event.message)).toEqual(['AFTER_COMMIT']);
});

test('events of a frame that did not advance give their allowance back', () => {
  captureConsole();
  const env = createEmptyEnv('refused-message-record-truncate', 1);
  const text = 'y'.repeat(10_000);
  env.warn('network', 'BEFORE', {});
  for (let round = 0; round < 50; round += 1) {
    for (let index = 0; index < 50; index += 1) env.warn('network', 'IN_FRAME', { round, index, text });
    expect(readRuntimeFrameEvents(env)).toHaveLength(51);
    truncateRuntimeFrameEvents(env, 1);
  }
  expect(readRuntimeFrameEvents(env).map(event => event.message)).toEqual(['BEFORE']);
});

test('one gossip frame with foreign profiles gives one line', async () => {
  const h = await connectHub();
  const output = captureConsole();
  const foreign = Array.from({ length: 1_000 }, (_, index) => ({ entityId: `0x${index}`, runtimeId: 'f'.repeat(1_000) }));
  await h.p2p.admitGossipAnnouncement(PEER_ID, { profiles: foreign, jurisdictions: [] });
  expect(output.lines()).toBe(1);
  expect(output.text().length).toBeLessThan(KiB);
  expect(readRuntimeFrameEvents(h.env).map(event => event.data?.['count'])).toEqual([1_000]);
});

test('one gossip frame with malformed own profiles gives one line', async () => {
  const h = await connectHub();
  const output = captureConsole();
  const malformed = Array.from({ length: 1_000 }, (_, index) => ({ entityId: `0x${index}`, runtimeId: PEER_ID }));
  await h.p2p.admitGossipAnnouncement(PEER_ID, { profiles: malformed, jurisdictions: [] });
  expect(output.lines()).toBe(1);
  expect(output.text()).toContain('1000');
});
