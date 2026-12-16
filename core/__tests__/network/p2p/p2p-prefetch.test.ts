import { expect, test } from 'bun:test';

import type { RoutedEntityInput, RuntimeEntityInputsEnvelope } from '../../../runtime/types';
import { retryFailure } from '../../../protocol/errors/failure-taxonomy';
import { RuntimeP2P } from '../../../node/network/p2p/p2p';
import { createEmptyEnv } from '../../../runtime';
import { signRuntimeEntityInputsEnvelope } from '../../../runtime/admit/entity-input-envelope-auth.ts';

const TARGET_RUNTIME_ID = '0x1111111111111111111111111111111111111111';
const SOURCE_RUNTIME_ID = '0x3333333333333333333333333333333333333333';
const SOURCE_ENTITY_ID = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TARGET_ENTITY_ID = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

test('direct route preparation resolves verified Entity routes before any send', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  let open = false;
  let preparedRuntimeIds: string[] = [];
  p2p.verifiedProfileRoutes = new Map([
    [SOURCE_ENTITY_ID, { runtimeId: TARGET_RUNTIME_ID }],
    [TARGET_ENTITY_ID, { runtimeId: TARGET_RUNTIME_ID }],
  ]);
  p2p.prepareDirectRoutes = (runtimeIds: string[]) => {
    preparedRuntimeIds = runtimeIds;
  };
  p2p.getDirectPeerEndpoint = () => 'wss://hub.example/direct';
  p2p.directClients = new Map([[TARGET_RUNTIME_ID, { canDeliver: () => open }]]);

  expect(p2p.prepareEntityRoutes(['0xmissing'])).toBe(false);
  expect(p2p.prepareEntityRoutes([SOURCE_ENTITY_ID, TARGET_ENTITY_ID])).toBe(false);
  expect(preparedRuntimeIds).toEqual([TARGET_RUNTIME_ID]);
  open = true;
  expect(p2p.prepareEntityRoutes([SOURCE_ENTITY_ID, TARGET_ENTITY_ID])).toBe(true);
});

test('concurrent exact profile misses share one relay fetch cohort', async () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  let resolveFetch!: () => void;
  const fetchGate = new Promise<void>(resolve => {
    resolveFetch = resolve;
  });
  let fetches = 0;
  let available = false;
  p2p.profileFetches = new Map();
  p2p.env = { gossip: { getHubs: () => [{}], getProfiles: () => [] } };
  p2p.expandRequiredProfileIds = (ids: string[]) => ids;
  p2p.hasProfileForEntity = () => available;
  p2p.fetchProfilesWithRetry = async () => {
    fetches += 1;
    await fetchGate;
    available = true;
    return true;
  };

  const first = p2p.ensureProfiles([SOURCE_ENTITY_ID]);
  const second = p2p.ensureProfiles([SOURCE_ENTITY_ID.toUpperCase()]);
  expect(fetches).toBe(1);
  resolveFetch();
  expect(await Promise.all([first, second])).toEqual([true, true]);
  expect(p2p.profileFetches.size).toBe(0);
});

test('a quote asks for the known recipient by name, because the seed page lists hubs only', async () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  const requests: unknown[] = [];
  p2p.runtimeId = SOURCE_RUNTIME_ID;
  p2p.getActiveClient = () => ({ sendGossipRequest: (_to: string, request: unknown) => requests.push(request) });
  p2p.fetchProfilesWithRetry = async () => true;

  expect(await p2p.syncProfiles([TARGET_ENTITY_ID.toUpperCase().replace('0X', '0x')])).toBe(true);
  expect(requests).toEqual([{ ids: [TARGET_ENTITY_ID] }]);
});

const envelopeFor = (input: RoutedEntityInput): RuntimeEntityInputsEnvelope => ({
  sourceRuntimeId: SOURCE_RUNTIME_ID,
  sourceSignature: `0x${'11'.repeat(65)}`,
  sourceRuntimeHeight: 7,
  sourceRuntimeTimestamp: 7000,
  entityInputs: [{ ...input, runtimeId: TARGET_RUNTIME_ID }],
});

test('inbound forged envelope is rejected before profile prefetch', async () => {
  const source = createEmptyEnv('p2p-prefetch-auth-source');
  const target = createEmptyEnv('p2p-prefetch-auth-target');
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  let profileFetches = 0;
  let admitted = 0;
  p2p.env = target;
  p2p.closing = false;
  p2p.closed = false;
  p2p.scheduleProfilePrefetch = () => {
    profileFetches += 1;
  };
  p2p.onEntityInputs = () => {
    admitted += 1;
  };
  const envelope = signRuntimeEntityInputsEnvelope(source, target.runtimeId!, {
    sourceRuntimeId: source.runtimeId!,
    sourceRuntimeHeight: 1,
    sourceRuntimeTimestamp: 1,
    entityInputs: [
      {
        entityId: SOURCE_ENTITY_ID,
        signerId: source.runtimeId!,
        runtimeId: target.runtimeId!,
        entityTxs: [],
      },
    ],
  });

  await expect(
    (p2p as any).acceptInboundEntityInputs('direct', source.runtimeId, { ...envelope, sourceRuntimeTimestamp: 2 }, 2),
  ).rejects.toThrow('INBOUND_ENTITY_INPUTS_SOURCE_SIGNATURE_INVALID');
  expect(profileFetches).toBe(0);
  expect(admitted).toBe(0);
});

test('inbound entity batch coalesces missing profiles into one relay fetch', async () => {
  const source = createEmptyEnv('p2p-prefetch-cohort-source');
  const target = createEmptyEnv('p2p-prefetch-cohort-target');
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  const requiredBatches: string[][] = [];
  let admitted = 0;
  p2p.env = target;
  p2p.closing = false;
  p2p.closed = false;
  p2p.pendingProfilePrefetchIds = new Set();
  p2p.profilePrefetchTimer = null;
  p2p.hasProfileForEntity = () => false;
  p2p.ensureProfiles = async (entityIds: string[]) => {
    requiredBatches.push(entityIds);
    return true;
  };
  p2p.onEntityInputs = () => {
    admitted += 1;
  };
  const entityInput: RoutedEntityInput = {
    entityId: SOURCE_ENTITY_ID,
    signerId: source.runtimeId!,
    runtimeId: target.runtimeId!,
    entityTxs: [],
  };
  const envelope = signRuntimeEntityInputsEnvelope(source, target.runtimeId!, {
    sourceRuntimeId: source.runtimeId!,
    sourceRuntimeHeight: 1,
    sourceRuntimeTimestamp: 1,
    entityInputs: Array.from({ length: 256 }, () => ({ ...entityInput })),
  });

  await (p2p as any).acceptInboundEntityInputs('direct', source.runtimeId, envelope, 1);
  await Bun.sleep(25);

  expect(requiredBatches).toEqual([[SOURCE_ENTITY_ID]]);
  expect(admitted).toBe(1);
});

test('one Runtime tick of 1000 profile misses emits one bulk gossip fetch', async () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  const batches: string[][] = [];
  p2p.env = { warn: () => undefined };
  p2p.closing = false;
  p2p.closed = false;
  p2p.pendingProfilePrefetchIds = new Set();
  p2p.profilePrefetchTimer = null;
  p2p.hasProfileForEntity = () => false;
  p2p.ensureProfiles = async (entityIds: string[]) => {
    batches.push(entityIds);
    return true;
  };

  for (let index = 0; index < 1_000; index += 1) {
    (p2p as any).scheduleProfilePrefetch([`0x${index.toString(16).padStart(64, '0')}`]);
  }
  await Bun.sleep(25);

  expect(batches).toHaveLength(1);
  expect(batches[0]).toHaveLength(1_000);
});

test('enqueueEntityInputsDelivery starts profile prefetch before transport resolution', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, unknown>;

  let prefetched = false;
  let resolvedAfterPrefetch = false;

  p2p.env = {
    warn: () => undefined,
  };
  p2p.sendDebugEvent = () => false;
  p2p.prefetchProfilesForInput = () => {
    prefetched = true;
  };
  p2p.resolveTransportClient = () => {
    resolvedAfterPrefetch = prefetched;
    return { client: null, transport: 'relay' };
  };
  p2p.clients = [];
  p2p.directClients = new Map();
  p2p.directClientUrls = new Map();

  const input: RoutedEntityInput = {
    entityId: SOURCE_ENTITY_ID,
    signerId: '0x2222222222222222222222222222222222222222',
    entityTxs: [
      {
        type: 'openAccount',
        data: {
          targetEntityId: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        },
      },
    ],
  };

  expect(p2p.enqueueEntityInputsDelivery(TARGET_RUNTIME_ID, envelopeFor(input))).toMatchObject({
    outcome: 'deferred',
    code: 'P2P_RELAY_RECIPIENT_NOT_READY',
    retryable: true,
    fatal: false,
    terminal: false,
  });

  expect(prefetched).toBe(true);
  expect(resolvedAfterPrefetch).toBe(true);
});

test('enqueueEntityInputsDelivery reports typed delivery result when no transport is open', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  const debugEvents: unknown[] = [];

  p2p.env = {
    warn: () => undefined,
  };
  p2p.sendDebugEvent = (payload: unknown) => {
    debugEvents.push(payload);
    return true;
  };
  p2p.prefetchProfilesForInput = () => undefined;
  p2p.resolveTransportClient = () => ({ client: null, transport: 'relay' });
  p2p.clients = [];
  p2p.directClients = new Map();
  p2p.directClientUrls = new Map();
  p2p.directClientErrors = new Map();

  const input: RoutedEntityInput = {
    entityId: SOURCE_ENTITY_ID,
    signerId: '0x2222222222222222222222222222222222222222',
    entityTxs: [],
  };

  expect(p2p.enqueueEntityInputsDelivery(TARGET_RUNTIME_ID, envelopeFor(input))).toEqual({
    outcome: 'deferred',
    code: 'P2P_RELAY_RECIPIENT_NOT_READY',
    retryable: true,
    fatal: false,
    terminal: false,
    transport: 'relay',
  });
  expect(debugEvents).toEqual([]);
});

test('enqueueEntityInputsDelivery reports typed delivery result when transport send returns false', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  const debugEvents: unknown[] = [];
  const warnings: unknown[][] = [];
  const directClient = {
    isOpen: () => true,
    canDeliver: () => true,
    sendEntityInputsRaw: () => false,
  };

  p2p.env = {
    warn: (...args: unknown[]) => {
      warnings.push(args);
    },
  };
  p2p.sendDebugEvent = (payload: unknown) => {
    debugEvents.push(payload);
    return true;
  };
  p2p.prefetchProfilesForInput = () => undefined;
  p2p.resolveTransportClient = () => ({ client: directClient, transport: 'direct' });
  p2p.clients = [directClient];
  p2p.getDirectPeerEndpoint = () => 'wss://hub.example/direct';
  p2p.directClients = new Map([[TARGET_RUNTIME_ID, directClient]]);
  p2p.directClientUrls = new Map([[TARGET_RUNTIME_ID, 'wss://hub.example/direct']]);
  p2p.directClientErrors = new Map();

  const input: RoutedEntityInput = {
    entityId: SOURCE_ENTITY_ID,
    signerId: '0x2222222222222222222222222222222222222222',
    entityTxs: [],
  };

  expect(p2p.enqueueEntityInputsDelivery(TARGET_RUNTIME_ID, envelopeFor(input))).toMatchObject({
    outcome: 'failed',
    code: 'P2P_SEND_RETURNED_FALSE',
    retryable: true,
    fatal: false,
    terminal: false,
    transport: 'direct',
  });
  expect(warnings[0]?.[2]).toMatchObject({
    delivery: {
      outcome: 'failed',
      code: 'P2P_SEND_RETURNED_FALSE',
      retryable: true,
      fatal: false,
      terminal: false,
      transport: 'direct',
    },
  });
  expect(debugEvents.at(-1)).toMatchObject({
    code: 'P2P_ENTITY_INPUT_NOT_DELIVERED',
    delivery: {
      code: 'P2P_SEND_RETURNED_FALSE',
      retryable: true,
      fatal: false,
      terminal: false,
      transport: 'direct',
    },
  });
});

test('enqueueEntityInputsDelivery refreshes gossip from typed no-pubkey delivery code', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  const debugEvents: unknown[] = [];
  let refreshes = 0;
  const directClient = {
    isOpen: () => true,
    canDeliver: () => true,
    sendEntityInputsRaw: () => {
      throw retryFailure('P2P_NO_PUBKEY', 'missing gossip profile');
    },
  };

  p2p.env = {
    warn: () => undefined,
  };
  p2p.sendDebugEvent = (payload: unknown) => {
    debugEvents.push(payload);
    return true;
  };
  p2p.refreshGossip = () => {
    refreshes += 1;
  };
  p2p.prefetchProfilesForInput = () => undefined;
  p2p.resolveTransportClient = () => ({ client: directClient, transport: 'direct' });
  p2p.clients = [directClient];
  p2p.getDirectPeerEndpoint = () => 'wss://hub.example/direct';
  p2p.directClients = new Map([[TARGET_RUNTIME_ID, directClient]]);
  p2p.directClientUrls = new Map([[TARGET_RUNTIME_ID, 'wss://hub.example/direct']]);
  p2p.directClientErrors = new Map();

  const input: RoutedEntityInput = {
    entityId: SOURCE_ENTITY_ID,
    signerId: '0x2222222222222222222222222222222222222222',
    entityTxs: [],
  };

  expect(p2p.enqueueEntityInputsDelivery(TARGET_RUNTIME_ID, envelopeFor(input))).toMatchObject({
    outcome: 'deferred',
    code: 'P2P_NO_PUBKEY',
    retryable: true,
    fatal: false,
    terminal: false,
    transport: 'direct',
  });
  expect(refreshes).toBe(1);
  expect(debugEvents.at(-1)).toMatchObject({
    level: 'error',
    code: 'P2P_ENTITY_INPUT_NOT_DELIVERED',
    targetRuntimeId: TARGET_RUNTIME_ID,
    entityIds: [SOURCE_ENTITY_ID],
    transport: 'direct',
    delivery: {
      outcome: 'deferred',
      code: 'P2P_NO_PUBKEY',
      retryable: true,
      fatal: false,
      terminal: false,
    },
  });
});

test('enqueueEntityInputsDelivery defers while an advertised direct endpoint is not open', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  const sent: Array<{ to: string; input: RoutedEntityInput; timestamp?: number }> = [];
  const debugEvents: unknown[] = [];

  const relayClient = {
    isOpen: () => true,
    canDeliver: () => true,
    sendEntityInputsRaw: (to: string, input: RuntimeEntityInputsEnvelope, timestamp?: number) => {
      sent.push({ to, input, timestamp });
      return true;
    },
  };
  const directClient = {
    isOpen: () => false,
    canDeliver: () => false,
    isConnecting: () => true,
  };

  p2p.env = {
    warn: () => undefined,
  };
  p2p.sendDebugEvent = (payload: unknown) => {
    debugEvents.push(payload);
    return true;
  };
  p2p.prefetchProfilesForInput = () => undefined;
  p2p.getDirectPeerEndpoint = () => 'wss://hub.example/direct';
  p2p.ensureDirectClientForRuntime = () => undefined;
  p2p.directClients = new Map([[TARGET_RUNTIME_ID, directClient]]);
  p2p.directClientUrls = new Map([[TARGET_RUNTIME_ID, 'wss://hub.example/direct']]);
  p2p.directClientErrors = new Map();
  p2p.clients = [relayClient];

  const input: RoutedEntityInput = {
    entityId: SOURCE_ENTITY_ID,
    signerId: '0x2222222222222222222222222222222222222222',
    entityTxs: [
      {
        type: 'openAccount',
        data: {
          targetEntityId: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        },
      },
    ],
  };

  expect(p2p.enqueueEntityInputsDelivery(TARGET_RUNTIME_ID, envelopeFor(input), 1234)).toEqual({
    outcome: 'deferred',
    code: 'P2P_DIRECT_RECIPIENT_NOT_READY',
    retryable: true,
    fatal: false,
    terminal: false,
    transport: 'direct',
  });
  expect(sent).toHaveLength(0);
  expect(debugEvents).toEqual([]);
});

test('enqueueEntityInputsDelivery returns typed success with transport', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  const sent: Array<{ to: string; input: RoutedEntityInput; timestamp?: number }> = [];
  const directClient = {
    isOpen: () => true,
    canDeliver: () => true,
    sendEntityInputsRaw: (to: string, input: RuntimeEntityInputsEnvelope, timestamp?: number) => {
      sent.push({ to, input, timestamp });
      return true;
    },
  };

  p2p.env = {
    warn: () => undefined,
  };
  p2p.sendDebugEvent = () => true;
  p2p.prefetchProfilesForInput = () => undefined;
  p2p.resolveTransportClient = () => ({ client: directClient, transport: 'direct' });
  p2p.clients = [directClient];
  p2p.getDirectPeerEndpoint = () => 'wss://hub.example/direct';
  p2p.directClients = new Map([[TARGET_RUNTIME_ID, directClient]]);
  p2p.directClientUrls = new Map([[TARGET_RUNTIME_ID, 'wss://hub.example/direct']]);
  p2p.directClientErrors = new Map();

  const input: RoutedEntityInput = {
    entityId: SOURCE_ENTITY_ID,
    signerId: '0x2222222222222222222222222222222222222222',
    entityTxs: [],
  };

  expect(p2p.enqueueEntityInputsDelivery(TARGET_RUNTIME_ID, envelopeFor(input), 2345)).toMatchObject({
    outcome: 'delivered',
    code: 'P2P_ENTITY_INPUT_HANDED_TO_TRANSPORT',
    retryable: false,
    fatal: false,
    terminal: true,
    transport: 'direct',
  });
  expect(sent).toHaveLength(1);
  expect(sent[0]?.timestamp).toBe(2345);
});

test('enqueueEntityInputsDelivery rejects an empty envelope before transport', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  const sent: RuntimeEntityInputsEnvelope[] = [];
  const relayClient = {
    isOpen: () => true,
    canDeliver: () => true,
    sendEntityInputsRaw: (_to: string, envelope: RuntimeEntityInputsEnvelope) => {
      sent.push(envelope);
      return true;
    },
  };

  p2p.env = { warn: () => undefined };
  p2p.sendDebugEvent = () => true;
  p2p.resolveTransportClient = () => ({ client: relayClient, transport: 'relay' });
  p2p.clients = [relayClient];
  p2p.directClients = new Map();
  p2p.directClientUrls = new Map();
  p2p.directClientErrors = new Map();

  const envelope = {
    sourceRuntimeId: SOURCE_RUNTIME_ID,
    sourceRuntimeHeight: 8,
    sourceRuntimeTimestamp: 8000,
    entityInputs: [],
  } as unknown as RuntimeEntityInputsEnvelope;

  expect(() => p2p.enqueueEntityInputsDelivery(TARGET_RUNTIME_ID, envelope)).toThrow('entity_inputs envelope is empty');
  expect(sent).toEqual([]);
});

test('enqueueEntityInputsDelivery prefers open direct transport over relay', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  const relaySent: unknown[] = [];
  const directSent: Array<{ to: string; input: RoutedEntityInput; timestamp?: number }> = [];

  const relayClient = {
    isOpen: () => true,
    canDeliver: () => true,
    sendEntityInputsRaw: () => {
      relaySent.push(true);
      return true;
    },
  };
  const directClient = {
    isOpen: () => true,
    canDeliver: () => true,
    isConnecting: () => false,
    sendEntityInputsRaw: (to: string, input: RuntimeEntityInputsEnvelope, timestamp?: number) => {
      directSent.push({ to, input, timestamp });
      return true;
    },
  };

  p2p.env = {
    warn: () => undefined,
  };
  p2p.sendDebugEvent = () => true;
  p2p.prefetchProfilesForInput = () => undefined;
  p2p.getDirectPeerEndpoint = () => 'wss://hub.example/direct';
  p2p.ensureDirectClientForRuntime = () => undefined;
  p2p.directClients = new Map([[TARGET_RUNTIME_ID, directClient]]);
  p2p.directClientUrls = new Map([[TARGET_RUNTIME_ID, 'wss://hub.example/direct']]);
  p2p.directClientErrors = new Map();
  p2p.clients = [relayClient];

  const input: RoutedEntityInput = {
    entityId: SOURCE_ENTITY_ID,
    signerId: '0x2222222222222222222222222222222222222222',
    entityTxs: [],
  };

  expect(p2p.enqueueEntityInputsDelivery(TARGET_RUNTIME_ID, envelopeFor(input), 5678)).toMatchObject({
    outcome: 'delivered',
    code: 'P2P_ENTITY_INPUT_HANDED_TO_TRANSPORT',
    transport: 'direct',
  });
  expect(directSent).toHaveLength(1);
  expect(directSent[0]?.to).toBe(TARGET_RUNTIME_ID);
  expect(directSent[0]?.timestamp).toBe(5678);
  expect(relaySent).toHaveLength(0);
});

test('enqueueEntityInputsDelivery never reroutes after direct accepts zero bytes', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  let directAttempts = 0;
  let relayAttempts = 0;
  const directClient = {
    isOpen: () => true,
    canDeliver: () => true,
    sendEntityInputsRaw: () => {
      directAttempts += 1;
      return false;
    },
  };
  const relayClient = {
    isOpen: () => true,
    canDeliver: () => true,
    sendEntityInputsRaw: () => {
      relayAttempts += 1;
      return true;
    },
  };
  p2p.env = { warn: () => undefined };
  p2p.sendDebugEvent = () => true;
  p2p.prefetchProfilesForInput = () => undefined;
  p2p.resolveTransportClient = () => ({ client: directClient, transport: 'direct' });
  p2p.clients = [relayClient];
  p2p.getDirectPeerEndpoint = () => 'wss://hub.example/direct';
  p2p.directClients = new Map([[TARGET_RUNTIME_ID, directClient]]);
  p2p.directClientUrls = new Map([[TARGET_RUNTIME_ID, 'wss://hub.example/direct']]);
  p2p.directClientErrors = new Map();

  const input: RoutedEntityInput = {
    entityId: SOURCE_ENTITY_ID,
    signerId: '0x2222222222222222222222222222222222222222',
    entityTxs: [],
  };
  expect(p2p.enqueueEntityInputsDelivery(TARGET_RUNTIME_ID, envelopeFor(input))).toMatchObject({
    outcome: 'failed',
    code: 'P2P_SEND_RETURNED_FALSE',
    retryable: true,
    fatal: false,
    terminal: false,
    transport: 'direct',
  });
  expect({ directAttempts, relayAttempts }).toEqual({ directAttempts: 1, relayAttempts: 0 });
});

test('enqueueEntityInputsDelivery never reroutes after a direct pre-send encryption error', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  let relayAttempts = 0;
  const directClient = {
    isOpen: () => true,
    canDeliver: () => true,
    sendEntityInputsRaw: () => {
      throw retryFailure('P2P_NO_PUBKEY', 'direct profile is stale');
    },
  };
  const relayClient = {
    isOpen: () => true,
    canDeliver: () => true,
    sendEntityInputsRaw: () => {
      relayAttempts += 1;
      return true;
    },
  };
  p2p.env = { warn: () => undefined };
  p2p.sendDebugEvent = () => true;
  p2p.refreshGossip = () => undefined;
  p2p.prefetchProfilesForInput = () => undefined;
  p2p.resolveTransportClient = () => ({ client: directClient, transport: 'direct' });
  p2p.clients = [relayClient];
  p2p.getDirectPeerEndpoint = () => 'wss://hub.example/direct';
  p2p.directClients = new Map([[TARGET_RUNTIME_ID, directClient]]);
  p2p.directClientUrls = new Map([[TARGET_RUNTIME_ID, 'wss://hub.example/direct']]);
  p2p.directClientErrors = new Map();

  const input: RoutedEntityInput = {
    entityId: SOURCE_ENTITY_ID,
    signerId: '0x2222222222222222222222222222222222222222',
    entityTxs: [],
  };
  expect(p2p.enqueueEntityInputsDelivery(TARGET_RUNTIME_ID, envelopeFor(input))).toMatchObject({
    outcome: 'deferred',
    code: 'P2P_NO_PUBKEY',
    retryable: true,
    fatal: false,
    terminal: false,
    transport: 'direct',
  });
  expect(relayAttempts).toBe(0);
});

test('enqueueEntityInputsDelivery never substitutes relay while the known direct socket is unavailable', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  const relaySent: Array<{ to: string; input: RoutedEntityInput; timestamp?: number }> = [];
  const directSent: unknown[] = [];

  const relayClient = {
    isOpen: () => true,
    canDeliver: () => true,
    sendEntityInputsRaw: (to: string, input: RuntimeEntityInputsEnvelope, timestamp?: number) => {
      relaySent.push({ to, input, timestamp });
      return true;
    },
  };
  const directClient = {
    isOpen: () => false,
    canDeliver: () => false,
    isConnecting: () => true,
    sendEntityInputsRaw: () => {
      directSent.push(true);
      return true;
    },
  };

  p2p.env = {
    warn: () => undefined,
  };
  p2p.sendDebugEvent = () => true;
  p2p.prefetchProfilesForInput = () => undefined;
  p2p.getDirectPeerEndpoint = () => 'wss://hub.example/direct';
  p2p.ensureDirectClientForRuntime = () => undefined;
  p2p.directClients = new Map([[TARGET_RUNTIME_ID, directClient]]);
  p2p.directClientUrls = new Map([[TARGET_RUNTIME_ID, 'wss://hub.example/direct']]);
  p2p.directClientErrors = new Map();
  p2p.clients = [relayClient];

  const input: RoutedEntityInput = {
    entityId: SOURCE_ENTITY_ID,
    signerId: '0x2222222222222222222222222222222222222222',
    entityTxs: [
      {
        type: 'accountInput',
        data: {
          fromEntityId: SOURCE_ENTITY_ID,
          toEntityId: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        },
      },
    ],
  };

  expect(p2p.enqueueEntityInputsDelivery(TARGET_RUNTIME_ID, envelopeFor(input), 6789)).toEqual({
    outcome: 'deferred',
    code: 'P2P_DIRECT_RECIPIENT_NOT_READY',
    retryable: true,
    fatal: false,
    terminal: false,
    transport: 'direct',
  });
  expect(relaySent).toHaveLength(0);
  expect(directSent).toHaveLength(0);
});

test('getQueueState reports the runtime-owned durable outbox', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  p2p.env = {
    state: { timestamp: 1_500 },
    pendingNetworkOutputs: [
      {
        runtimeId: TARGET_RUNTIME_ID,
        entityId: SOURCE_ENTITY_ID,
        signerId: '0x2222222222222222222222222222222222222222',
        entityTxs: [],
        sourceRuntimeFrame: { height: 7, timestamp: 1_000 },
      },
    ],
  };

  expect(p2p.getQueueState()).toEqual({
    targetCount: 1,
    totalMessages: 1,
    oldestEntryAge: 500,
    perTarget: { [TARGET_RUNTIME_ID]: 1 },
  });
});

test('verified profile routes advance monotonically and never replay backward', () => {
  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
  p2p.env = { infrastructure: {}, state: { eReplicas: new Map() } };
  p2p.clients = [];
  p2p.directClients = new Map();
  p2p.readinessListeners = new Set();
  p2p.verifiedProfileRoutes = new Map();
  const profile = (runtimeId: string, lastUpdated: number) => ({
    entityId: SOURCE_ENTITY_ID,
    runtimeId,
    runtimeEncPubKey: `0x${'11'.repeat(32)}`,
    lastUpdated,
  });

  p2p.rememberVerifiedProfileRoute(profile(TARGET_RUNTIME_ID, 20), TARGET_RUNTIME_ID);
  p2p.rememberVerifiedProfileRoute(profile(SOURCE_RUNTIME_ID, 10), SOURCE_RUNTIME_ID);

  expect(p2p.getVerifiedRuntimeRoute(SOURCE_ENTITY_ID)).toEqual({
    runtimeId: TARGET_RUNTIME_ID,
    lastUpdated: 20,
  });
  expect(p2p.env.infrastructure.verifiedProfileRoutes).toBe(p2p.verifiedProfileRoutes);
});

test('a profile miss the requester retries is not warned; a final miss still is', async () => {
  const make = () => {
    const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, any>;
    const warnings: string[] = [];
    const debugEvents: unknown[] = [];
    p2p.profileFetches = new Map();
    p2p.closing = false;
    p2p.closed = false;
    p2p.runtimeId = SOURCE_RUNTIME_ID;
    p2p.env = {
      gossip: { getHubs: () => [{}], getProfiles: () => [] },
      warn: (_scope: string, code: string) => warnings.push(code),
    };
    p2p.getActiveClient = () => ({ sendGossipRequest: () => {} });
    p2p.requestSeedGossip = () => {};
    p2p.waitForActiveDelay = async () => true;
    p2p.expandRequiredProfileIds = (ids: string[]) => ids;
    p2p.hasProfileForEntity = () => false;
    p2p.sendDebugEvent = (event: unknown) => debugEvents.push(event);
    return { p2p, warnings, debugEvents };
  };
  const retried = make();
  expect(await retried.p2p.ensureProfiles([TARGET_ENTITY_ID], 1, { missIsRetried: true })).toBe(false);
  expect(retried.warnings).toEqual([]);
  expect(retried.debugEvents).toEqual([]);
  const final = make();
  expect(await final.p2p.ensureProfiles([TARGET_ENTITY_ID])).toBe(false);
  expect(final.warnings).toEqual(['GOSSIP_PROFILE_MISS']);
  expect(final.debugEvents).toHaveLength(1);
  // A busy relay answers after the first pass gave up: nothing is missing in the end.
  const late = make();
  let requests = 0;
  late.p2p.getActiveClient = () => ({ sendGossipRequest: () => { requests += 1; } });
  late.p2p.hasProfileForEntity = () => requests > 3;
  expect(await late.p2p.ensureProfiles([TARGET_ENTITY_ID])).toBe(true);
  expect(late.warnings).toEqual([]);
  // Before the relay session opens: the retried request is quiet, a final one warns.
  const noClientRetried = make();
  noClientRetried.p2p.getActiveClient = () => null;
  expect(await noClientRetried.p2p.ensureProfiles([TARGET_ENTITY_ID], 1, { missIsRetried: true })).toBe(false);
  expect(noClientRetried.warnings).toEqual([]);
  const noClientFinal = make();
  noClientFinal.p2p.getActiveClient = () => null;
  expect(await noClientFinal.p2p.ensureProfiles([TARGET_ENTITY_ID])).toBe(false);
  expect(noClientFinal.warnings).toContain('GOSSIP_PROFILE_FETCH_NO_CLIENT');
});
