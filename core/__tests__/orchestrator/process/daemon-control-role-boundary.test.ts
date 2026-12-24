import { afterEach, describe, expect, test } from 'bun:test';

import { DaemonControlClient, deriveManagedEntityIdentity, enableRouting } from '../../../node/orchestrator/daemon-control';
import { getTokenInfo } from '../../../account/utils';
import { deserializeTaggedJson, safeStringify } from '../../../protocol/serialization';
import type { RuntimeInput } from '../../../runtime/types';

const originalFetch = globalThis.fetch;
const ENTITY = `0x${'11'.repeat(32)}`;
const SIGNER = `0x${'22'.repeat(20)}`;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const responseWith = (entity: Record<string, unknown>): Response => new Response(safeStringify({
  ok: true,
  runtimeId: null,
  entities: [entity],
}), { status: 200, headers: { 'content-type': 'application/json' } });

const validEntity = (): Record<string, unknown> => ({
  entityId: ENTITY,
  signerId: SIGNER,
  name: 'Custody',
  isRoutingEnabled: false,
  isHub: false,
  runtimeId: null,
  accountCount: 0,
  publicAccountCount: 0,
  accountEntityIds: [],
});

describe('daemon control committed role boundary', () => {
  test('a hub started by hand trades from 10 whole units of the reference token', async () => {
    const config = {
      name: 'Hub', seed: 'manual hub test seed', signerLabel: '1', usdQuoteAuthorityEntityId: ENTITY,
    };
    const { entityId, signerId } = deriveManagedEntityIdentity(config);
    const sent: RuntimeInput[] = [];
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('signer')) return new Response(safeStringify({ ok: true, signerId }));
      const body = init?.body ? deserializeTaggedJson<RuntimeInput>(String(init.body)) : null;
      if (!body?.entityInputs) return responseWith({ ...validEntity(), entityId, signerId });
      sent.push(body);
      return new Response(null, { status: 503 }); // The book is already on the wire.
    };
    await expect(enableRouting(new DaemonControlClient({ baseUrl: 'http://control.test' }), config)).rejects.toThrow('503');
    const book = sent[0]?.entityInputs[0]?.entityTxs?.find(tx => tx.type === 'initOrderbookExt');
    if (book?.type !== 'initOrderbookExt') throw new Error('BOOK_MISSING');
    expect(book.data.minTradeSize).toBe(10n * 10n ** BigInt(getTokenInfo(book.data.referenceTokenId).decimals));
  });

  test('a non-JSON error body keeps the HTTP status', async () => {
    globalThis.fetch = async () => new Response('<html>502 Bad Gateway</html>', {
      status: 502,
      statusText: 'Bad Gateway',
      headers: { 'content-type': 'text/html' },
    });
    await expect(new DaemonControlClient({ baseUrl: 'http://control.test' }).listEntities())
      .rejects.toThrow('502 Bad Gateway');

    globalThis.fetch = async () => new Response(safeStringify({ error: 'CONTROL_DENIED' }), { status: 403 });
    await expect(new DaemonControlClient({ baseUrl: 'http://control.test' }).listEntities())
      .rejects.toThrow('CONTROL_DENIED');
  });

  test('accepts only the exact P2P control response contract', async () => {
    globalThis.fetch = async () => new Response(safeStringify({
      ok: true,
      config: {
        relayUrls: ['wss://relay.example'],
        advertiseEntityIds: [ENTITY],
        directEntityIds: null,
        directRoutesOpen: null,
        gossipPollMs: 1_000,
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    await expect(new DaemonControlClient({ baseUrl: 'http://control.test' }).configureP2P({
      relayUrls: ['wss://relay.example'],
      advertiseEntityIds: [ENTITY],
      gossipPollMs: 1_000,
    })).resolves.toBeUndefined();

    globalThis.fetch = async () => new Response(safeStringify({
      ok: true,
      config: {
        relayUrls: null,
        advertiseEntityIds: null,
        directEntityIds: [ENTITY],
        directRoutesOpen: true,
        gossipPollMs: null,
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    await expect(new DaemonControlClient({ baseUrl: 'http://control.test' }).prepareEntityRoutes([ENTITY]))
      .resolves.toBe(true);

    globalThis.fetch = async () => new Response(safeStringify({
      ok: true,
      config: {
        relayUrls: null,
        advertiseEntityIds: null,
        directEntityIds: null,
        directRoutesOpen: null,
        gossipPollMs: null,
        unexpected: true,
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    await expect(new DaemonControlClient({ baseUrl: 'http://control.test' }).configureP2P({}))
      .rejects.toThrow('CONTROL_P2P_RESPONSE_CONFIG_FIELDS_INVALID');
  });

  test('validates the complete gossip profile response before trusting found', async () => {
    globalThis.fetch = async () => new Response(safeStringify({
      ok: true,
      entityId: ENTITY,
      found: false,
      profile: null,
      peers: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    await expect(new DaemonControlClient({ baseUrl: 'http://control.test' }).hasGossipProfile(ENTITY))
      .resolves.toBe(false);

    globalThis.fetch = async () => new Response(safeStringify({
      ok: true,
      entityId: ENTITY,
      found: false,
      profile: null,
      peers: [{ entityId: ENTITY }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    await expect(new DaemonControlClient({ baseUrl: 'http://control.test' }).hasGossipProfile(ENTITY))
      .rejects.toThrow();
  });

  test('preserves an explicit committed false role', async () => {
    globalThis.fetch = async () => responseWith(validEntity());
    const entities = await new DaemonControlClient({ baseUrl: 'http://control.test' }).listEntities();
    expect(entities[0]?.isHub).toBe(false);
  });

  test('rejects missing or malformed role instead of applying operator policy', async () => {
    const missing = validEntity();
    delete missing['isHub'];
    globalThis.fetch = async () => responseWith(missing);
    await expect(
      new DaemonControlClient({ baseUrl: 'http://control.test' }).listEntities(),
    ).rejects.toThrow('CONTROL_ENTITY_SUMMARY_FIELDS_INVALID');

    globalThis.fetch = async () => responseWith({ ...validEntity(), isHub: 'false' });
    await expect(
      new DaemonControlClient({ baseUrl: 'http://control.test' }).listEntities(),
    ).rejects.toThrow('CONTROL_ENTITY_SUMMARY_ROLE_INVALID');
  });

  test('binds every committed role row to the authenticated Runtime response', async () => {
    globalThis.fetch = async () => new Response(safeStringify({
      ok: true,
      runtimeId: `0x${'33'.repeat(20)}`,
      entities: [{ ...validEntity(), runtimeId: `0x${'44'.repeat(20)}` }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    await expect(
      new DaemonControlClient({ baseUrl: 'http://control.test' }).listEntities(),
    ).rejects.toThrow('CONTROL_ENTITIES_RESPONSE_RUNTIME_ID_MISMATCH');
  });

  test('rejects a trailing field on the authenticated Runtime response', async () => {
    globalThis.fetch = async () => new Response(safeStringify({
      ok: true,
      runtimeId: null,
      entities: [validEntity()],
      unexpected: true,
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    await expect(
      new DaemonControlClient({ baseUrl: 'http://control.test' }).listEntities(),
    ).rejects.toThrow('CONTROL_ENTITIES_RESPONSE_FIELDS_INVALID');
  });
});
