import { describe, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Wallet, ZeroAddress, zeroPadValue } from 'ethers';
import { Level } from 'level';
import {
  buildPushRegistrationMessage,
  buildPushUnregisterMessage,
  hashPushToken,
  verifyPushRegistration,
} from '../../../node/watchtower/push/registration';
import { createPushStore } from '../../../node/watchtower/push/store';
import { handlePushRegister, handlePushUnregister } from '../../../node/watchtower/http';
import {
  buildDisputeWakeNotification,
  disputeWakeCollapseKey,
  selectWakeTargets,
} from '../../../node/watchtower/push/dispute-wake';
import { runDisputeWatchSweep, type DisputeWatchStore } from '../../../node/watchtower/dispute-watch';
import { ConsolePushSender, WebhookPushSender } from '../../../node/watchtower/push/sender';
import { parsePushBackfillOverflow, startStandaloneWatchtowerServer } from '../../../node/watchtower/standalone-server';
import type { PushNotificationV1, PushSender, StoredPushRegistration } from '../../../node/watchtower/push/types';
import { serializeTaggedJson } from '../../../protocol/serialization';

const DEPOSITORY = '0x000000000000000000000000000000000000dead';
const CHAIN_ID = 31337;

const entityId = (n: number): string => zeroPadValue(`0x${n.toString(16).padStart(2, '0')}`, 32).toLowerCase();

test('console push transport never claims delivery', async () => {
  const result = await new ConsolePushSender().send({
    version: 1,
    platform: 'web',
    token: 'not-delivered',
    title: 'Dispute started',
    body: 'Open the wallet',
    collapseKey: 'dispute:test',
    data: { kind: 'dispute_wake', url: 'xln://wallet' },
  });
  expect(result).toEqual({ ok: false, error: 'PUSH_DELIVERY_NOT_CONFIGURED' });
});

test('webhook push transport aborts a hung delivery', async () => {
  const sender = new WebhookPushSender(
    'https://push.invalid/send',
    undefined,
    (() => new Promise<Response>(() => {})) as typeof fetch,
    5,
  );
  const result = await sender.send({
    platform: 'web',
    token: 'never-delivered',
    title: 'Dispute started',
    body: 'Open the wallet',
    collapseKey: 'dispute:test',
    data: { kind: 'dispute_wake', url: 'xln://wallet' },
  });
  expect(result).toEqual({ ok: false, error: 'PUSH_WEBHOOK_TIMEOUT:5' });
});

test('webhook push transport rejects public plaintext and bearer-over-http endpoints', () => {
  expect(() => new WebhookPushSender('http://push.example.test/send'))
    .toThrow('PUSH_WEBHOOK_ENDPOINT_INVALID');
  expect(() => new WebhookPushSender('http://127.0.0.1:8080/send', 'secret'))
    .toThrow('PUSH_WEBHOOK_AUTH_REQUIRES_HTTPS');
  expect(() => new WebhookPushSender('http://127.0.0.1:8080/send')).not.toThrow();
});

const makeRegistration = (over: Partial<StoredPushRegistration> = {}): StoredPushRegistration => ({
  runtimeId: ZeroAddress.toLowerCase(),
  entityId: entityId(1),
  tokenHash: hashPushToken('tok-1'),
  token: 'tok-1',
  platform: 'ios',
  chainId: CHAIN_ID,
  depositoryAddress: DEPOSITORY,
  rpcUrl: 'http://127.0.0.1:8545/',
  signedAt: 1_000,
  updatedAt: 1_000,
  ...over,
});

describe('selectWakeTargets', () => {
  test('wakes the victim (counterentity), never the starter', () => {
    const victim = makeRegistration({ entityId: entityId(2), token: 'victim', tokenHash: hashPushToken('victim') });
    const starter = makeRegistration({ entityId: entityId(1), token: 'starter', tokenHash: hashPushToken('starter') });
    const event = {
      chainId: CHAIN_ID,
      depositoryAddress: DEPOSITORY,
      sender: entityId(1),
      counterentity: entityId(2),
      nonce: 5,
      blockNumber: 100,
    };
    const targets = selectWakeTargets(event, [victim, starter]);
    expect(targets.length).toBe(1);
    expect(targets[0]!.registration.token).toBe('victim');
  });

  test('ignores wrong chain / depository / self-started disputes', () => {
    const reg = makeRegistration({ entityId: entityId(2) });
    const base = { chainId: CHAIN_ID, depositoryAddress: DEPOSITORY, sender: entityId(1), counterentity: entityId(2), nonce: 1, blockNumber: 1 };
    expect(selectWakeTargets({ ...base, chainId: 999 }, [reg]).length).toBe(0);
    expect(selectWakeTargets({ ...base, depositoryAddress: ZeroAddress }, [reg]).length).toBe(0);
    expect(selectWakeTargets({ ...base, sender: entityId(2) }, [reg]).length).toBe(0); // victim == starter
  });

  test('does not collapse two starters that dispute the same victim and nonce', () => {
    const base = {
      chainId: CHAIN_ID,
      depositoryAddress: DEPOSITORY,
      counterentity: entityId(3),
      nonce: 7,
      blockNumber: 100,
    };
    expect(disputeWakeCollapseKey({ ...base, sender: entityId(1) }))
      .not.toBe(disputeWakeCollapseKey({ ...base, sender: entityId(2) }));
  });
});

describe('push registration signature', () => {
  test('round trips and rejects tampering', async () => {
    const wallet = Wallet.createRandom();
    const runtimeId = wallet.address.toLowerCase();
    const token = 'device-token-abc';
    const tokenHash = hashPushToken(token);
    const signedAt = Date.now();
    const message = buildPushRegistrationMessage(
      runtimeId,
      entityId(7),
      tokenHash,
      'android',
      CHAIN_ID,
      DEPOSITORY,
      'http://127.0.0.1:8545/',
      signedAt,
    );
    const ownerSignature = await wallet.signMessage(message);

    const request = {
      type: 'push_registration' as const,
      version: 1 as const,
      runtimeId,
      entityId: entityId(7),
      token,
      platform: 'android' as const,
      chainId: CHAIN_ID,
      depositoryAddress: DEPOSITORY,
      rpcUrl: 'http://127.0.0.1:8545/',
      signedAt,
      ownerSignature,
    };

    const verified = verifyPushRegistration(request, { now: signedAt });
    expect(verified.runtimeId).toBe(runtimeId);
    expect(verified.tokenHash).toBe(tokenHash);

    expect(() => verifyPushRegistration({ ...request, entityId: entityId(8) })).toThrow(/SIGNATURE_INVALID/);
    expect(() => verifyPushRegistration({ ...request, rpcUrl: 'https://attacker.invalid/' })).toThrow(/SIGNATURE_INVALID/);
    expect(() => verifyPushRegistration({ ...request, untrusted: true })).toThrow(/FIELDS_INVALID/);
    expect(() => verifyPushRegistration(request, { now: signedAt + 48 * 60 * 60 * 1000 })).toThrow(/STALE/);
  });

  test('accepts exact equal-time retry but rejects altered equal-time registration', async () => {
    const dbPath = join(await mkdtemp(join(tmpdir(), 'xln-push-retry-')), 'push.level');
    const store = createPushStore({ dbPath, now: () => 2_000 });
    const registration = makeRegistration();
    try {
      await store.registerToken(registration);
      await expect(store.registerToken({ ...registration })).resolves.toMatchObject({ rpcUrl: registration.rpcUrl });
      await expect(store.registerToken({ ...registration, rpcUrl: 'https://attacker.invalid/' }))
        .rejects.toThrow('PUSH_REGISTRATION_REPLAY_MISMATCH');
    } finally {
      await store.close();
    }
  });

  test('unregister removes only the signed runtime token registration', async () => {
    const dbPath = join(await mkdtemp(join(tmpdir(), 'xln-push-store-')), 'push.level');
    const token = 'shared-device-token';
    const tokenHash = hashPushToken(token);
    const store = createPushStore({ dbPath, now: () => 2_000 });
    const firstRuntime = Wallet.createRandom().address.toLowerCase();
    const secondRuntime = Wallet.createRandom().address.toLowerCase();
    try {
      await store.registerToken(makeRegistration({ runtimeId: firstRuntime, token, tokenHash, entityId: entityId(2) }));
      await store.registerToken(makeRegistration({ runtimeId: secondRuntime, token, tokenHash, entityId: entityId(3) }));

      const removed = await store.removeToken(firstRuntime, tokenHash);
      expect(removed).toBe(1);

      const remaining = await store.listRegistrationsForTarget(CHAIN_ID, DEPOSITORY);
      expect(remaining.map(registration => registration.runtimeId).sort()).toEqual([secondRuntime]);
    } finally {
      await store.close();
    }
  });

  test('rejects a corrupt persisted registration with its exact storage key', async () => {
    const dbPath = join(await mkdtemp(join(tmpdir(), 'xln-push-corrupt-')), 'push.level');
    const storageKey = `reg:${CHAIN_ID}:${DEPOSITORY}:${entityId(1)}:${hashPushToken('corrupt')}`;
    const rawDb = new Level<string, string>(dbPath, { valueEncoding: 'utf8' });
    await rawDb.open();
    await rawDb.put(storageKey, JSON.stringify({ runtimeId: ZeroAddress }));
    await rawDb.close();

    const store = createPushStore({ dbPath });
    try {
      await expect(store.listRegistrationsForTarget(CHAIN_ID, DEPOSITORY))
        .rejects.toThrow(`PUSH_STORED_REGISTRATION_INVALID:key=${storageKey}`);
    } finally {
      await store.close();
    }
  });

  test('refuses a chain id the stored registration reader would refuse', async () => {
    const wallet = Wallet.createRandom();
    const runtimeId = wallet.address.toLowerCase();
    const signedAt = Date.now();
    const chainId = 1e300;
    const ownerSignature = await wallet.signMessage(buildPushRegistrationMessage(
      runtimeId, entityId(7), hashPushToken('poison'), 'web', chainId, DEPOSITORY, 'http://127.0.0.1:8545/', signedAt,
    ));
    expect(() => verifyPushRegistration({
      type: 'push_registration', version: 1, runtimeId, entityId: entityId(7), token: 'poison', platform: 'web',
      chainId, depositoryAddress: DEPOSITORY, rpcUrl: 'http://127.0.0.1:8545/', signedAt, ownerSignature,
    }, { now: signedAt })).toThrow('PUSH_CHAIN_ID_INVALID');
  });

  test('one undecodable registration does not stop registry scans for everyone', async () => {
    const dbPath = join(await mkdtemp(join(tmpdir(), 'xln-push-isolate-')), 'push.level');
    const corruptKey = `reg:${CHAIN_ID}:${DEPOSITORY}:${entityId(1)}:${hashPushToken('corrupt')}`;
    const rawDb = new Level<string, string>(dbPath, { valueEncoding: 'utf8' });
    await rawDb.open();
    await rawDb.put(corruptKey, serializeTaggedJson({ ...makeRegistration(), chainId: 1e300 }));
    await rawDb.close();

    const store = createPushStore({ dbPath, now: () => 2_000 });
    const other = { chainId: 1, depositoryAddress: `0x${'ab'.repeat(20)}` };
    try {
      await store.registerToken(makeRegistration({ ...other, entityId: entityId(5) }));
      expect(await store.listWatchTargets()).toEqual([{ ...other, rpcUrls: ['http://127.0.0.1:8545/'] }]);
      expect(await store.getStats()).toEqual({ registrationCount: 2, invalidRegistrationCount: 1, watchTargetCount: 1 });
      expect(await store.pruneExpired()).toEqual({ deleted: 0 });
      expect(await store.removeToken(ZeroAddress, hashPushToken('tok-1'))).toBe(1);
    } finally {
      await store.close();
    }
  });

  test('caps registrations per runtime and in total with a typed 413', async () => {
    const dbPath = join(await mkdtemp(join(tmpdir(), 'xln-push-caps-')), 'push.level');
    const store = createPushStore({ dbPath, now: () => Date.now(), maxRegistrations: 3, maxRegistrationsPerRuntime: 2 });
    const wallet = Wallet.createRandom();
    const runtimeId = wallet.address.toLowerCase();
    const signedRegistration = async (entity: number, token: string, signer = wallet) => {
      const signedAt = Date.now();
      const owner = signer.address.toLowerCase();
      return {
        type: 'push_registration', version: 1, runtimeId: owner, entityId: entityId(entity), token, platform: 'web',
        chainId: CHAIN_ID, depositoryAddress: DEPOSITORY, rpcUrl: 'http://127.0.0.1:8545/', signedAt,
        ownerSignature: await signer.signMessage(buildPushRegistrationMessage(
          owner, entityId(entity), hashPushToken(token), 'web', CHAIN_ID, DEPOSITORY, 'http://127.0.0.1:8545/', signedAt,
        )),
      };
    };
    const register = async (body: unknown) => {
      const response = await handlePushRegister(new Request('http://tower.local/api/push/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: serializeTaggedJson(body),
      }), store);
      return { status: response.status, body: await response.json() as { ok: boolean; error?: string } };
    };
    try {
      expect((await register(await signedRegistration(1, 'device-a'))).status).toBe(200);
      expect((await register(await signedRegistration(2, 'device-a'))).status).toBe(200);
      const overRuntime = await register(await signedRegistration(3, 'device-a'));
      expect(overRuntime.status).toBe(413);
      expect(overRuntime.body.error).toContain(`PUSH_REGISTRATION_QUOTA_EXCEEDED:runtime=${runtimeId}`);
      // Refreshing an existing row is not a new registration.
      expect((await register(await signedRegistration(1, 'device-a'))).status).toBe(200);

      expect((await register(await signedRegistration(4, 'device-b', Wallet.createRandom()))).status).toBe(200);
      const overTotal = await register(await signedRegistration(5, 'device-c', Wallet.createRandom()));
      expect(overTotal.status).toBe(413);
      expect(overTotal.body.error).toContain('PUSH_REGISTRATION_QUOTA_EXCEEDED:registrations=3:max=3');

      // Unregistering frees the slot.
      expect(await store.removeToken(runtimeId, hashPushToken('device-a'))).toBe(2);
      expect((await register(await signedRegistration(5, 'device-c', Wallet.createRandom()))).status).toBe(200);
    } finally {
      await store.close();
    }
  });

  test('http register and unregister handlers require signed runtime ownership', async () => {
    const dbPath = join(await mkdtemp(join(tmpdir(), 'xln-push-http-')), 'push.level');
    const store = createPushStore({ dbPath, now: () => Date.now() });
    const wallet = Wallet.createRandom();
    const runtimeId = wallet.address.toLowerCase();
    const token = 'device-token-http';
    const tokenHash = hashPushToken(token);
    const signedAt = Date.now();
    const registerMessage = buildPushRegistrationMessage(
      runtimeId,
      entityId(9),
      tokenHash,
      'web',
      CHAIN_ID,
      DEPOSITORY,
      'http://127.0.0.1:8545/',
      signedAt,
    );
    const ownerSignature = await wallet.signMessage(registerMessage);
    try {
      const registerResponse = await handlePushRegister(new Request('http://tower.local/api/push/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'push_registration',
          version: 1,
          runtimeId,
          entityId: entityId(9),
          token,
          platform: 'web',
          chainId: CHAIN_ID,
          depositoryAddress: DEPOSITORY,
          rpcUrl: 'http://127.0.0.1:8545/',
          signedAt,
          ownerSignature,
        }),
      }), store);
      expect(registerResponse.status).toBe(200);
      expect((await registerResponse.json() as { ok?: boolean }).ok).toBe(true);
      expect(await store.listRegistrationsForTarget(CHAIN_ID, DEPOSITORY)).toHaveLength(1);

      const unregisterMessage = buildPushUnregisterMessage(runtimeId, tokenHash, signedAt);
      const unregisterResponse = await handlePushUnregister(new Request('http://tower.local/api/push/unregister', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'push_unregister',
          version: 1,
          runtimeId,
          token,
          signedAt,
          ownerSignature: await wallet.signMessage(unregisterMessage),
        }),
      }), store);
      expect(unregisterResponse.status).toBe(200);
      expect(await unregisterResponse.json()).toMatchObject({ ok: true, removed: 1 });
      expect(await store.listRegistrationsForTarget(CHAIN_ID, DEPOSITORY)).toHaveLength(0);
    } finally {
      await store.close();
    }
  });

  test('http unregister accepts signed token hash without retaining raw token client-side', async () => {
    const dbPath = join(await mkdtemp(join(tmpdir(), 'xln-push-hash-unregister-')), 'push.level');
    const store = createPushStore({ dbPath, now: () => Date.now() });
    const wallet = Wallet.createRandom();
    const runtimeId = wallet.address.toLowerCase();
    const token = 'device-token-hash-only-revoke';
    const tokenHash = hashPushToken(token);
    const signedAt = Date.now();
    try {
      await store.registerToken(makeRegistration({ runtimeId, token, tokenHash, entityId: entityId(4) }));

      const unregisterMessage = buildPushUnregisterMessage(runtimeId, tokenHash, signedAt);
      const unregisterResponse = await handlePushUnregister(new Request('http://tower.local/api/push/unregister', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'push_unregister',
          version: 1,
          runtimeId,
          tokenHash,
          signedAt,
          ownerSignature: await wallet.signMessage(unregisterMessage),
        }),
      }), store);

      expect(unregisterResponse.status).toBe(200);
      expect(await unregisterResponse.json()).toMatchObject({ ok: true, removed: 1 });
      expect(await store.listRegistrationsForTarget(CHAIN_ID, DEPOSITORY)).toHaveLength(0);
    } finally {
      await store.close();
    }
  });
});

describe('runDisputeWatchSweep', () => {
  const buildFakeStore = (): { store: DisputeWatchStore; woken: Set<string>; cursors: Map<string, number> } => {
    const woken = new Set<string>();
    const cursors = new Map<string, number>();
    const reg = makeRegistration({ entityId: entityId(2), token: 'victim', tokenHash: hashPushToken('victim') });
    const store: DisputeWatchStore = {
      listWatchTargets: async () => [{ chainId: CHAIN_ID, depositoryAddress: DEPOSITORY, rpcUrls: ['http://127.0.0.1:8545/'] }],
      listRegistrationsForTarget: async () => [reg],
      getCursor: async (c, d) => cursors.get(`${c}:${d}`) ?? null,
      setCursor: async (c, d, b) => { cursors.set(`${c}:${d}`, b); },
      wasRecentlyWoken: async (k) => woken.has(k),
      markWoken: async (k) => { woken.add(k); },
      listPendingWakes: async () => [],
      savePendingWake: async () => { throw new Error('UNEXPECTED_PENDING_WAKE'); },
      deletePendingWake: async () => undefined,
    };
    return { store, woken, cursors };
  };

  // DisputeStarted(sender indexed, counterentity indexed, nonce indexed, ...)
  const TOPIC0 = '0x' + '0'.repeat(64); // placeholder; replaced by real topic via interface in engine
  const chainIdHex = `0x${CHAIN_ID.toString(16)}`;
  const makeProvider = (logs: Array<{ topics: string[]; data: string; blockNumber: number }>) => () => ({
    send: async () => chainIdHex,
    getBlockNumber: async () => 200,
    getLogs: async () => logs,
  });

  test('sends a wake to the victim and dedups on re-run', async () => {
    // Build a real DisputeStarted log via the same interface the engine uses.
    const { Interface, id } = await import('ethers');
    const iface = new Interface([
      'event DisputeStarted(bytes32 indexed sender, bytes32 indexed counterentity, uint256 indexed nonce, bool proposerIsLeft, bytes32 proofbodyHash, bytes32 watchSeed, bytes starterInitialArguments, bytes starterCounterArguments, bytes32 starterCounterProofbodyHash, uint256 disputeTimeout, uint256 disputeStartTimestamp, uint32 leftResponseSeconds, uint32 rightResponseSeconds, bytes proofbody)',
    ]);
    const topicHash = iface.getEvent('DisputeStarted')!.topicHash;
    const encoded = iface.encodeEventLog('DisputeStarted', [
      entityId(1), // sender / starter
      entityId(2), // counterentity / victim
      5,
      true,
      id('proof'),
      id('seed'),
      '0x',
      '0x',
      `0x${'00'.repeat(32)}`,
      5_910,
      5_000,
      600,
      310,
      '0x',
    ]);
    const log = { topics: [...encoded.topics] as string[], data: encoded.data, blockNumber: 150 };

    const sent: PushNotificationV1[] = [];
    const sender: PushSender = {
      kind: 'capture',
      send: async (n) => { sent.push(n); return { ok: true }; },
    };

    const { store } = buildFakeStore();
    const providerFactory = makeProvider([log]);

    const first = await runDisputeWatchSweep(store, sender, { providerFactory: () => providerFactory(), maxBlockRange: 1000, confirmations: 0 });
    expect(first.notificationsSent).toBe(1);
    expect(sent[0]!.token).toBe('victim');
    expect(sent[0]!.collapseKey).toBe(disputeWakeCollapseKey({
      chainId: CHAIN_ID, depositoryAddress: DEPOSITORY, sender: entityId(1), counterentity: entityId(2), nonce: 5, blockNumber: 150,
    }));

    const second = await runDisputeWatchSweep(store, sender, { providerFactory: () => providerFactory(), maxBlockRange: 1000, confirmations: 0 });
    expect(second.notificationsSent + second.notificationsSkipped).toBeGreaterThanOrEqual(0);
    expect(sent.length).toBe(1); // deduped — no second wake

    expect(topicHash).not.toBe(TOPIC0);
  });

  const disputeLog = async (victim: number, nonce: number, blockNumber: number) => {
    const { Interface, id } = await import('ethers');
    const iface = new Interface([
      'event DisputeStarted(bytes32 indexed sender, bytes32 indexed counterentity, uint256 indexed nonce, bool proposerIsLeft, bytes32 proofbodyHash, bytes32 watchSeed, bytes starterInitialArguments, bytes starterCounterArguments, bytes32 starterCounterProofbodyHash, uint256 disputeTimeout, uint256 disputeStartTimestamp, uint32 leftResponseSeconds, uint32 rightResponseSeconds, bytes proofbody)',
    ]);
    const encoded = iface.encodeEventLog('DisputeStarted', [
      entityId(1), entityId(victim), nonce, false, id(`proof-${nonce}`), id(`seed-${nonce}`), '0x', '0x',
      `0x${'00'.repeat(32)}`, 5_910, 5_000, 600, 310, '0x',
    ]);
    return { topics: [...encoded.topics] as string[], data: encoded.data, blockNumber };
  };

  /** A chain whose head the test moves, serving only the logs inside each queried range. */
  const movingChain = (logs: Array<{ topics: string[]; data: string; blockNumber: number }>) => {
    const chain = { head: 200 };
    const providerFactory = () => ({
      send: async () => chainIdHex,
      getBlockNumber: async () => chain.head,
      getLogs: async (filter: { fromBlock: number; toBlock: number }) =>
        logs.filter(log => log.blockNumber >= filter.fromBlock && log.blockNumber <= filter.toBlock),
    });
    return { chain, providerFactory };
  };

  test('a failed wake is retried from a pending item and delivered by a later sweep', async () => {
    const store = createPushStore({ dbPath: join(await mkdtemp(join(tmpdir(), 'xln-push-retry-wake-')), 'push.level') });
    await store.registerToken(makeRegistration({ entityId: entityId(2), token: 'victim', tokenHash: hashPushToken('victim') }));
    let fail = true;
    const sent: string[] = [];
    const sender: PushSender = {
      kind: 'retry-once',
      send: async notification => {
        if (fail) return { ok: false, error: 'offline' };
        sent.push(notification.token);
        return { ok: true };
      },
    };
    const { providerFactory } = movingChain([await disputeLog(2, 6, 151)]);
    const options = { providerFactory, maxBlockRange: 1000, confirmations: 0 };
    try {
      const first = await runDisputeWatchSweep(store, sender, options);
      expect(first).toMatchObject({ errors: 0, notificationsFailed: 1, notificationsSent: 0 });
      expect(await store.listPendingWakes(CHAIN_ID, DEPOSITORY)).toHaveLength(1);

      fail = false;
      const second = await runDisputeWatchSweep(store, sender, options);
      expect(second).toMatchObject({ errors: 0, notificationsSent: 1 });
      expect(sent).toEqual(['victim']);
      expect(await store.listPendingWakes(CHAIN_ID, DEPOSITORY)).toHaveLength(0);
      expect(await store.getCursor(CHAIN_ID, DEPOSITORY)).toBe(200);
    } finally {
      await store.close();
    }
  });

  test('BoardActivated pending wakes persist kind and entityRegistryAddress across retry sweeps', async () => {
    const store = createPushStore({ dbPath: join(await mkdtemp(join(tmpdir(), 'xln-push-board-wake-')), 'push.level') });
    const registry = '0x000000000000000000000000000000000000beef';
    await store.registerToken(makeRegistration({ entityId: entityId(3), token: 'board-tok', tokenHash: hashPushToken('board-tok') }));
    const sent: string[] = [];
    const { providerFactory } = movingChain([]);
    try {
      await store.savePendingWake({
        dedupKey: `board:${entityId(2)}:1`,
        tokenHash: hashPushToken('board-tok'),
        event: {
          kind: 'board_activated',
          chainId: CHAIN_ID,
          depositoryAddress: DEPOSITORY,
          entityRegistryAddress: registry,
          sender: entityId(2),
          counterentity: '*',
          nonce: 1,
          blockNumber: 150,
          txHash: `0x${'44'.repeat(32)}`,
        },
        attempts: 1,
        firstFailedAt: 1_000,
      });

      const wakes = await store.listPendingWakes(CHAIN_ID, DEPOSITORY);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.event.kind).toBe('board_activated');
      expect(wakes[0]?.event.entityRegistryAddress).toBe(registry);

      const sweep = await runDisputeWatchSweep(
        store,
        {
          kind: 'retry-board',
          send: async notification => {
            sent.push(notification.token);
            return { ok: true };
          },
        },
        { providerFactory, maxBlockRange: 1000, confirmations: 0 },
      );
      expect(sweep).toMatchObject({ errors: 0, notificationsSent: 1 });
      expect(sent).toEqual(['board-tok']);
      expect(await store.listPendingWakes(CHAIN_ID, DEPOSITORY)).toHaveLength(0);
    } finally {
      await store.close();
    }
  });

  test('a token that always fails neither stops later disputes nor retries forever', async () => {
    const store = createPushStore({ dbPath: join(await mkdtemp(join(tmpdir(), 'xln-push-wedge-')), 'push.level') });
    await store.registerToken(makeRegistration({ entityId: entityId(2), token: 'rejected', tokenHash: hashPushToken('rejected') }));
    await store.registerToken(makeRegistration({ entityId: entityId(3), token: 'later', tokenHash: hashPushToken('later') }));
    await store.setCursor(CHAIN_ID, DEPOSITORY, 99);
    const sent: string[] = [];
    let rejectedAttempts = 0;
    const sender: PushSender = {
      kind: 'webhook-4xx',
      send: async notification => {
        if (notification.token === 'rejected') {
          rejectedAttempts += 1;
          return { ok: false, error: 'PUSH_WEBHOOK_HTTP_400' };
        }
        sent.push(notification.token);
        return { ok: true };
      },
    };
    const { chain, providerFactory } = movingChain([await disputeLog(2, 7, 150), await disputeLog(3, 8, 350)]);
    const options = { providerFactory, maxBlockRange: 100, confirmations: 0 };
    try {
      await runDisputeWatchSweep(store, sender, options);
      chain.head = 400;
      const second = await runDisputeWatchSweep(store, sender, options);
      // The always-failing token used to hold the cursor at its chunk forever.
      expect(sent).toEqual(['later']);
      expect(second).toMatchObject({ errors: 0, notificationsSent: 1, notificationsFailed: 1 });
      expect(await store.getCursor(CHAIN_ID, DEPOSITORY)).toBe(400);

      let dropped = 0;
      for (let sweep = 0; sweep < 25; sweep += 1) {
        dropped += (await runDisputeWatchSweep(store, sender, options)).notificationsDropped;
      }
      expect(dropped).toBe(1);
      expect(rejectedAttempts).toBe(20);
      expect(await store.listPendingWakes(CHAIN_ID, DEPOSITORY)).toHaveLength(0);
    } finally {
      await store.close();
    }
  });

  test('fails loud instead of skipping an expired backfill range', async () => {
    const { store, cursors } = buildFakeStore();
    cursors.set(`${CHAIN_ID}:${DEPOSITORY}`, 1);
    let reads = 0;
    const result = await runDisputeWatchSweep(store, {
      kind: 'unused',
      send: async () => ({ ok: true }),
    }, {
      maxBlockRange: 100,
      maxBackfillBlocks: 100,
      providerFactory: () => ({
        send: async () => chainIdHex,
        getBlockNumber: async () => 200,
        getLogs: async () => { reads += 1; return []; },
      }),
    });
    expect(result.errors).toBe(1);
    expect(reads).toBe(0);
    expect(cursors.get(`${CHAIN_ID}:${DEPOSITORY}`)).toBe(1);
  });

  test('fails loud on a malformed matching event and does not advance its cursor', async () => {
    const { Interface } = await import('ethers');
    const iface = new Interface([
      'event DisputeStarted(bytes32 indexed sender, bytes32 indexed counterentity, uint256 indexed nonce, bool proposerIsLeft, bytes32 proofbodyHash, bytes32 watchSeed, bytes starterInitialArguments, bytes starterCounterArguments, bytes32 starterCounterProofbodyHash, uint256 disputeTimeout, uint256 disputeStartTimestamp, uint32 leftResponseSeconds, uint32 rightResponseSeconds, bytes proofbody)',
    ]);
    const { store, cursors } = buildFakeStore();
    const result = await runDisputeWatchSweep(store, {
      kind: 'unused',
      send: async () => ({ ok: true }),
    }, {
      confirmations: 0,
      providerFactory: () => ({
        send: async () => chainIdHex,
        getBlockNumber: async () => 200,
        getLogs: async () => [{
          topics: [iface.getEvent('DisputeStarted')!.topicHash],
          data: '0x1234',
          blockNumber: 150,
        }],
      }),
    });
    expect(result.errors).toBe(1);
    expect(cursors.size).toBe(0);
  });

  test('times out a log RPC read and leaves the cursor unchanged', async () => {
    const { store, cursors } = buildFakeStore();
    const result = await runDisputeWatchSweep(store, {
      kind: 'unused',
      send: async () => ({ ok: true }),
    }, {
      rpcTimeoutMs: 5,
      confirmations: 0,
      providerFactory: () => ({
        send: async () => chainIdHex,
        getBlockNumber: async () => 200,
        getLogs: () => new Promise<never>(() => {}),
      }),
    });
    expect(result.errors).toBe(1);
    expect(cursors.size).toBe(0);
  });

  test('a newer registration cannot point the jurisdiction scan at another chain', async () => {
    const { Interface, id } = await import('ethers');
    const iface = new Interface([
      'event DisputeStarted(bytes32 indexed sender, bytes32 indexed counterentity, uint256 indexed nonce, bool proposerIsLeft, bytes32 proofbodyHash, bytes32 watchSeed, bytes starterInitialArguments, bytes starterCounterArguments, bytes32 starterCounterProofbodyHash, uint256 disputeTimeout, uint256 disputeStartTimestamp, uint32 leftResponseSeconds, uint32 rightResponseSeconds, bytes proofbody)',
    ]);
    const encoded = iface.encodeEventLog('DisputeStarted', [
      entityId(1), entityId(2), 8, false, id('proof-chain'), id('seed-chain'), '0x', '0x',
      `0x${'00'.repeat(32)}`, 5_910, 5_000, 600, 310, '0x',
    ]);
    const honestRpc = 'http://b-honest.test/';
    // Sorts first and was registered last: both orders the old pick could use.
    const otherChainRpc = 'http://a-other-chain.test/';
    let now = 2_000;
    const store = createPushStore({
      dbPath: join(await mkdtemp(join(tmpdir(), 'xln-push-chain-')), 'push.level'),
      now: () => now,
    });
    const otherChainLogReads: number[] = [];
    try {
      await store.registerToken(makeRegistration({ entityId: entityId(2), token: 'victim', tokenHash: hashPushToken('victim'), rpcUrl: honestRpc }));
      now += 1_000;
      await store.registerToken(makeRegistration({ entityId: entityId(9), token: 'attacker', tokenHash: hashPushToken('attacker'), rpcUrl: otherChainRpc }));

      const sent: PushNotificationV1[] = [];
      const result = await runDisputeWatchSweep(store, {
        kind: 'capture',
        send: async notification => { sent.push(notification); return { ok: true }; },
      }, {
        confirmations: 0,
        maxBlockRange: 1_000,
        providerFactory: rpcUrl => rpcUrl === honestRpc
          ? {
              send: async () => chainIdHex,
              getBlockNumber: async () => 200,
              getLogs: async () => [{ topics: [...encoded.topics], data: encoded.data, blockNumber: 150 }],
            }
          : {
              send: async () => '0x1',
              getBlockNumber: async () => 9_000_000,
              getLogs: async filter => { otherChainLogReads.push(filter.toBlock); return []; },
            },
      });
      expect(result.errors).toBe(0);
      expect(sent.map(notification => notification.token)).toEqual(['victim']);
      expect(otherChainLogReads).toEqual([]);
      expect(await store.getCursor(CHAIN_ID, DEPOSITORY)).toBe(200);
    } finally {
      await store.close();
    }
  });

  test('a tower with push wake refuses a registration whose RPC it may not use', async () => {
    const root = await mkdtemp(join(tmpdir(), 'xln-push-ingress-'));
    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(root, 'tower.level'),
      enablePushWake: true,
      pushDbPath: join(root, 'push.level'),
      allowedRpcUrls: ['http://127.0.0.1:8545/'],
    });
    const wallet = Wallet.createRandom();
    const runtimeId = wallet.address.toLowerCase();
    const register = async (rpcUrl: string) => {
      const signedAt = Date.now();
      const response = await fetch(`http://127.0.0.1:${server.server.port}/api/push/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: serializeTaggedJson({
          type: 'push_registration', version: 1, runtimeId, entityId: entityId(3), token: `device-${rpcUrl}`,
          platform: 'web', chainId: CHAIN_ID, depositoryAddress: DEPOSITORY, rpcUrl, signedAt,
          ownerSignature: await wallet.signMessage(buildPushRegistrationMessage(
            runtimeId, entityId(3), hashPushToken(`device-${rpcUrl}`), 'web', CHAIN_ID, DEPOSITORY, rpcUrl, signedAt,
          )),
        }),
      });
      return { status: response.status, body: await response.json() as { ok: boolean; error?: string } };
    };
    try {
      expect((await register('http://127.0.0.1:8545/')).status).toBe(200);
      const refused = await register('https://attacker.invalid/');
      expect(refused.status).toBe(400);
      expect(refused.body.error).toContain('WATCHTOWER_RPC_URL_NOT_ALLOWED');
    } finally {
      await server.close();
    }
  });

  test('a device that registers for a long idle target is watched from the head and woken', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'xln-push-idle-')), 'push.level');
    const store = createPushStore({ dbPath: path, now: () => 5_000 });
    const victim = makeRegistration({ entityId: entityId(2), token: 'victim', tokenHash: hashPushToken('victim') });
    let head = 1_000;
    const log = await disputeLog(2, 6, 60_990);
    const sent: string[] = [];
    const sender: PushSender = { kind: 'ok', send: async wake => { sent.push(wake.token); return { ok: true }; } };
    const options = {
      confirmations: 0,
      providerFactory: () => ({
        send: async () => chainIdHex,
        getBlockNumber: async () => head,
        getLogs: async (range: { fromBlock: number; toBlock: number }) =>
          range.fromBlock <= 60_990 && range.toBlock >= 60_990 ? [log] : [],
      }),
    };
    try {
      await store.registerToken(victim);
      expect(await runDisputeWatchSweep(store, sender, options)).toMatchObject({ errors: 0 });
      // A second device does not move the cursor of a target that is being watched.
      await store.registerToken({ ...victim, token: 'second', tokenHash: hashPushToken('second') });
      expect(await store.getCursor(CHAIN_ID, DEPOSITORY)).toBe(1_000);
      await store.removeToken(victim.runtimeId, victim.tokenHash);
      await store.removeToken(victim.runtimeId, hashPushToken('second'));
      head = 61_000;
      await store.registerToken({ ...victim, signedAt: 2_000 });
      expect(await runDisputeWatchSweep(store, sender, options)).toMatchObject({ errors: 0, notificationsSent: 1 });
      expect(sent).toEqual(['victim']);
      expect(await store.getCursor(CHAIN_ID, DEPOSITORY)).toBe(61_000);
    } finally {
      await store.close();
    }
  });

  test('the operator picks what a sweep does behind the backfill limit; the default still stops', () => {
    expect(parsePushBackfillOverflow(undefined)).toBe('fail');
    expect(parsePushBackfillOverflow('')).toBe('fail');
    expect(parsePushBackfillOverflow('advance-to-retained')).toBe('advance-to-retained');
    expect(() => parsePushBackfillOverflow('skip')).toThrow('XLN_PUSH_BACKFILL_OVERFLOW_INVALID:skip');
  });

  test('scans and persists only through the confirmation-safe head', async () => {
    const { store, cursors } = buildFakeStore();
    const ranges: Array<{ fromBlock: number; toBlock: number }> = [];
    const result = await runDisputeWatchSweep(store, {
      kind: 'unused',
      send: async () => ({ ok: true }),
    }, {
      confirmations: 12,
      maxBlockRange: 1000,
      providerFactory: () => ({
        send: async () => chainIdHex,
        getBlockNumber: async () => 200,
        getLogs: async filter => {
          ranges.push({ fromBlock: filter.fromBlock, toBlock: filter.toBlock });
          return [];
        },
      }),
    });
    expect(result.errors).toBe(0);
    expect(ranges.at(-1)?.toBlock).toBe(188);
    expect(cursors.get(`${CHAIN_ID}:${DEPOSITORY}`)).toBe(188);
  });

  test('fails closed by default on >maxBackfillBlocks gap and recovers cursor when advance-to-retained is set', async () => {
    const { store, cursors } = buildFakeStore();
    cursors.set(`${CHAIN_ID}:${DEPOSITORY}`, 1_000);
    const scanned: Array<{ fromBlock: number; toBlock: number }> = [];
    const providerFactory = () => ({
      send: async () => chainIdHex,
      getBlockNumber: async () => 100_000,
      getLogs: async filter => {
        scanned.push({ fromBlock: filter.fromBlock, toBlock: filter.toBlock });
        return [];
      },
    });
    const sender = { kind: 'unused', send: async () => ({ ok: true }) };
    const failed = await runDisputeWatchSweep(store, sender, {
      confirmations: 0,
      maxBlockRange: 1000,
      maxBackfillBlocks: 50_000,
      providerFactory,
    });
    expect(failed.errors).toBe(1);
    expect(cursors.get(`${CHAIN_ID}:${DEPOSITORY}`)).toBe(1_000);

    const recovered = await runDisputeWatchSweep(store, sender, {
      confirmations: 0,
      maxBlockRange: 1000,
      maxBackfillBlocks: 50_000,
      backfillOverflowPolicy: 'advance-to-retained',
      providerFactory,
    });
    expect(recovered.errors).toBe(0);
    expect(recovered.backfillGapsSkipped).toBe(1);
    expect(scanned[0]?.fromBlock).toBe(50_000);
    expect(cursors.get(`${CHAIN_ID}:${DEPOSITORY}`)).toBe(100_000);
  });
});

describe('buildDisputeWakeNotification', () => {
  test('produces a tappable wake payload', () => {
    const target = {
      registration: makeRegistration({ entityId: entityId(2), token: 'victim', tokenHash: hashPushToken('victim') }),
      event: { chainId: CHAIN_ID, depositoryAddress: DEPOSITORY, sender: entityId(1), counterentity: entityId(2), nonce: 9, blockNumber: 1 },
    };
    const notification = buildDisputeWakeNotification(target);
    expect(notification.token).toBe('victim');
    expect(notification.data.kind).toBe('dispute_wake');
    expect(notification.data.url).toBe('xln://wallet');
    expect(notification.collapseKey).toContain('dispute:');
  });
});

test('corrupt persisted push cursors cannot restart a sweep at a guessed height', async () => {
  const dbPath = await mkdtemp(join(tmpdir(), 'xln-invalid-push-cursor-'));
  for (const cursor of ['', 'broken', '-1', '1.5']) {
    const db = new Level<string, string>(dbPath, { valueEncoding: 'utf8' });
    await db.put(`cursor:${CHAIN_ID}:${DEPOSITORY}`, cursor);
    await db.close();
    const store = createPushStore({ dbPath });
    try { await expect(store.getCursor(CHAIN_ID, DEPOSITORY)).rejects.toThrow('PUSH_CURSOR_INVALID'); }
    finally { await store.close(); }
  }
  const { rm } = await import('node:fs/promises');
  await rm(dbPath, { recursive: true });
});
