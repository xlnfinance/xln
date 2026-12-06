import { describe, expect, test } from 'bun:test';
import { AbiCoder, ParamType, Wallet, ZeroHash, keccak256, solidityPacked, toUtf8Bytes } from 'ethers';
import {
  findFirstBlockAtOrAfterTimestamp,
  encodeTowerCounterDisputeRemedy,
  runWatchtowerSweep,
  type BlockAnchorCache,
} from '../../../node/watchtower/action';
import { runDisputeWatchSweep, type DisputeWatchStore } from '../../../node/watchtower/dispute-watch';
import {
  createWatchtowerStore,
  type StoredTowerActionReceipt,
  type WatchtowerStore,
} from '../../../node/watchtower/store';
import { encryptTowerPayloadForWatchSeed } from '../../../node/storage/recovery/bundle/crypto';
import { PROOF_BODY_ABI } from '../../../protocol/dispute/proof-body';
import { encodeInt512 } from '../../../protocol/crypto/abi-money';
import { Depository__factory, EntityRegistry__factory } from '../../../../jurisdictions/typechain-types/index.ts';
import type { PendingDisputeWake, PushNotificationV1, PushSender, StoredPushRegistration } from '../../../node/watchtower/push/types';
import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DEPOSITORY_IFACE = Depository__factory.createInterface();
const REGISTRY_IFACE = EntityRegistry__factory.createInterface();
const abiCoder = AbiCoder.defaultAbiCoder();
const PROOF_BODY_PARAM = ParamType.from(PROOF_BODY_ABI);

const WATCH_SEED = `0x${'ee'.repeat(32)}`;
const WATCHED = `0x${'aa'.repeat(32)}`;
const COUNTER = `0x${'bb'.repeat(32)}`;
const DEPOSITORY = '0x1111111111111111111111111111111111111111';
const REGISTRY = '0x2222222222222222222222222222222222222222';
const RUNTIME_ID = `0x${'99'.repeat(20)}`;

const makeProofBody = (watchSeed: string): Record<string, unknown> => ({
  watchSeed,
  leftResponseSeconds: 60n,
  rightResponseSeconds: 60n,
  offdeltas: [0n],
  tokenIds: [1n],
  transformers: [],
});

const encodeBodyHash = (body: Record<string, unknown>): string =>
  keccak256(abiCoder.encode([PROOF_BODY_PARAM], [{
    ...body,
    offdeltas: (body['offdeltas'] as bigint[]).map(encodeInt512),
  }]));

const buildActiveDisputeSweepFixture = async (opts: {
  towerWallet: Wallet;
  appointmentSequence: number;
  minSequenceOnChain?: bigint;
  pairMinSequenceOnChain?: bigint;
  submitThrows?: Error;
}) => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-wt-harden-'));
  const store: WatchtowerStore = createWatchtowerStore({
    dbPath: join(dir, 'tower.level'),
    towerPrivateKey: opts.towerWallet.privateKey,
  });
  const initialBody = makeProofBody(WATCH_SEED);
  const initialBodyHash = encodeBodyHash(initialBody);
  const finalBody = makeProofBody(WATCH_SEED);
  const finalBodyHash = encodeBodyHash(finalBody);
  const disputeStartTimestamp = 1_700_000_000n;
  const disputeTimeout = disputeStartTimestamp + 120n;
  const startedByLeft = WATCHED < COUNTER;
  const initialArgsCommit = keccak256(abiCoder.encode(['bytes', 'bool', 'uint256'], ['0x', startedByLeft, disputeStartTimestamp]));
  const counterArgsCommit = keccak256(abiCoder.encode(['bytes', 'bool', 'uint256'], ['0x', startedByLeft, disputeStartTimestamp]));
  const disputeHash = keccak256(
    solidityPacked(
      ['uint256', 'bool', 'bool', 'uint256', 'uint32', 'uint32', 'bytes32', 'uint256', 'bytes32', 'bytes32', 'bytes32', 'uint256', 'bytes32', 'bool'],
      [1n, startedByLeft, false, disputeTimeout, 60, 60, initialBodyHash, disputeStartTimestamp, initialArgsCommit, counterArgsCommit, ZeroHash, 0n, ZeroHash, false],
    ),
  );
  const lookupKey = `0x${'cc'.repeat(32)}`;
  const encryptedRemedy = await encryptTowerPayloadForWatchSeed(
    encodeTowerCounterDisputeRemedy({
      version: 1,
      type: 'counter_dispute_remedy',
      rpcUrl: 'http://127.0.0.1:8545',
      chainId: 31337,
      depositoryAddress: DEPOSITORY,
      watchedEntityId: WATCHED,
      towerAddress: opts.towerWallet.address.toLowerCase(),
      lastResortWindowSeconds: 30,
      appointmentSequence: opts.appointmentSequence,
      ownerAuthorizationHanko: '0xbeef',
      latestProof: {
        counterentity: COUNTER,
        finalNonce: 4,
        proposerIsLeft: false,
        finalProofbody: finalBody,
        leftArguments: '0x',
        rightArguments: '0x',
        sig: '0xcafe',
      },
    }),
    WATCH_SEED,
  );
  await store.upsertAppointment({
    type: 'tower_appointment',
    version: 1,
    towerMode: 'delayed_last_resort',
    lookupKey,
    slot: 0,
    bundle: {
      version: 1,
      runtimeId: RUNTIME_ID,
      lookupKey,
      height: 10,
      createdAt: 1_700_000_000_000,
      bundleHash: keccak256(toUtf8Bytes('bundle:harden')),
      iv: '0x1234',
      ciphertext: '0xabcd',
    },
    lastResortPayload: {
      triggerHint: 'chain:31337:acct:harden',
      encryptedRemedy,
      watch: {
        rpcUrl: 'http://127.0.0.1:8545',
        chainId: 31337,
        depositoryAddress: DEPOSITORY,
        watchedEntityId: WATCHED,
        counterentity: COUNTER,
      },
      actionKind: 'counter_dispute_only',
      appointmentSequence: opts.appointmentSequence,
      proofNonce: 4,
      proofBodyHash: finalBodyHash,
      responseMode: 'last_resort',
      lastResortWindowSeconds: 30,
    },
    ownerProof: {
      runtimeId: RUNTIME_ID,
      signedAt: 1_700_000_000_000,
      signature: '0xdead',
    },
  });

  const disputeStartedEvent = DEPOSITORY_IFACE.encodeEventLog(
    DEPOSITORY_IFACE.getEvent('DisputeStarted')!,
    [
      WATCHED,
      COUNTER,
      1n,
      false,
      initialBodyHash,
      WATCH_SEED,
      '0x',
      '0x',
      ZeroHash,
      disputeTimeout,
      disputeStartTimestamp,
      60n,
      60n,
      '0x',
    ],
  );
  let submitCalls = 0;

  return {
    dir,
    store,
    lookupKey,
    getSubmitCalls: () => submitCalls,
    providerFactory: () => ({
      getBlockNumber: async () => 50,
      getBlock: async (n: string | number) => ({
        timestamp: Number(disputeStartTimestamp) + (Number(n) === 50 ? 100 : Number(n)),
      }),
      getLogs: async () => [{ topics: disputeStartedEvent.topics, data: disputeStartedEvent.data }],
      call: async ({ data }: { to: string; data: string }) => {
        const pairSelector = REGISTRY_IFACE.getFunction('watchtowerPairMinSequence')!.selector;
        const val = data.startsWith(pairSelector)
          ? (opts.pairMinSequenceOnChain ?? 0n)
          : (opts.minSequenceOnChain ?? 0n);
        return abiCoder.encode(['uint256'], [val]);
      },
    }),
    contractFactory: async () => ({
      entityRegistry: async () => REGISTRY,
      _accounts: async () => ({
        nonce: 1n,
        disputeHash,
        disputeTimeout,
        disputeStartTimestamp,
        leftResponseSeconds: 60n,
        rightResponseSeconds: 60n,
        disputeInitialProofbodyHash: initialBodyHash,
        disputeInitialProposerIsLeft: false,
        disputeCounterNonce: 0n,
        disputeCounterProofbodyHash: ZeroHash,
        disputeCounterProposerIsLeft: false,
        starterInitialArgumentsCommitment: initialArgsCommit,
        starterCounterArgumentsCommitment: counterArgsCommit,
        starterCounterProofCommitment: ZeroHash,
        disputeStartedByLeft: startedByLeft,
      }),
      watchtowerCounterDispute: async () => {
        submitCalls += 1;
        if (opts.submitThrows) throw opts.submitThrows;
        return { hash: `0x${'12'.repeat(32)}`, wait: async () => ({ blockNumber: 51 }) };
      },
    }),
  };
};

describe('Watchtower hardening', () => {
  test('findFirstBlockAtOrAfterTimestamp skips pruned block 0 using minBlockHint and cached anchors', async () => {
    const anchorCache: BlockAnchorCache = new Map();
    const queriedBlocks: number[] = [];
    const provider = {
      getBlockNumber: async () => 100,
      getBlock: async (tag: string | number) => {
        const block = Number(tag);
        queriedBlocks.push(block);
        if (block === 0) throw new Error('PRUNED_GENESIS_BLOCK');
        return { timestamp: BigInt(1000 + block) };
      },
    };

    const hintResult = await findFirstBlockAtOrAfterTimestamp(provider, 100, 1080n, 5_000, 60, anchorCache, '31337:http://hint');
    expect(hintResult).toBe(80);
    expect(queriedBlocks).not.toContain(0);

    // Subsequent searches on the same cache key start from cached < target anchor instead of block 0.
    queriedBlocks.length = 0;
    const cachedResult = await findFirstBlockAtOrAfterTimestamp(provider, 100, 1082n, 5_000, 0, anchorCache, '31337:http://hint');
    expect(cachedResult).toBe(82);
    expect(queriedBlocks).not.toContain(0);
    expect(Math.min(...queriedBlocks)).toBeGreaterThanOrEqual(80);
  });

  test('pre-flight watchtowerMinSequence skips revoked appointments without sending a tx', async () => {
    const towerWallet = Wallet.createRandom();
    const fixture = await buildActiveDisputeSweepFixture({
      towerWallet,
      appointmentSequence: 4,
      minSequenceOnChain: 5n,
    });
    try {
      const result = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: fixture.providerFactory as never,
        contractFactory: fixture.contractFactory as never,
        now: () => 1_700_000_200_000,
      });
      expect(result).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
      expect(fixture.getSubmitCalls()).toBe(0);
      const receipts = await fixture.store.listActionReceipts(fixture.lookupKey);
      expect(receipts[0]?.error).toBe('WATCHTOWER_APPOINTMENT_REVOKED');
    } finally {
      await fixture.store.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test('terminal contract revert is recorded once and skipped on subsequent sweeps', async () => {
    const towerWallet = Wallet.createRandom();
    const callException = Object.assign(new Error('execution reverted: E4()'), { code: 'CALL_EXCEPTION' });
    const fixture = await buildActiveDisputeSweepFixture({
      towerWallet,
      appointmentSequence: 4,
      minSequenceOnChain: 1n,
      submitThrows: callException,
    });
    try {
      const first = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: fixture.providerFactory as never,
        contractFactory: fixture.contractFactory as never,
        now: () => 1_700_000_200_000,
      });
      expect(first).toEqual({ scanned: 1, submitted: 0, skipped: 0, errors: 1 });
      expect(fixture.getSubmitCalls()).toBe(1);
      const receipts: StoredTowerActionReceipt[] = await fixture.store.listActionReceipts(fixture.lookupKey);
      expect(receipts[0]?.error).toContain('WATCHTOWER_TERMINAL_REVERT:');

      const second = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: fixture.providerFactory as never,
        contractFactory: fixture.contractFactory as never,
        now: () => 1_700_000_215_000,
      });
      expect(second).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
      expect(fixture.getSubmitCalls()).toBe(1);
    } finally {
      await fixture.store.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test('runDisputeWatchSweep scans BoardActivated logs and wakes non-rotating devices once', async () => {
    const woken = new Set<string>();
    const pending = new Map<string, PendingDisputeWake>();
    const notifications: PushNotificationV1[] = [];
    const registrations: StoredPushRegistration[] = [
      {
        runtimeId: RUNTIME_ID,
        entityId: WATCHED,
        tokenHash: 'hash-watched',
        token: 'tok-watched',
        platform: 'ios',
        chainId: 31337,
        depositoryAddress: DEPOSITORY,
        rpcUrl: 'http://127.0.0.1:8545/',
        signedAt: 1,
        updatedAt: 1,
      },
      {
        runtimeId: RUNTIME_ID,
        entityId: COUNTER,
        tokenHash: 'hash-counter',
        token: 'tok-counter',
        platform: 'web',
        chainId: 31337,
        depositoryAddress: DEPOSITORY,
        rpcUrl: 'http://127.0.0.1:8545/',
        signedAt: 1,
        updatedAt: 1,
      },
    ];
    let cursor: number | null = 9;
    const store: DisputeWatchStore = {
      listWatchTargets: async () => [{
        chainId: 31337,
        depositoryAddress: DEPOSITORY,
        entityRegistryAddress: REGISTRY,
        rpcUrls: ['http://127.0.0.1:8545/'],
      }],
      listRegistrationsForTarget: async () => registrations,
      getCursor: async () => cursor,
      setCursor: async (_c, _d, b) => { cursor = b; },
      wasRecentlyWoken: async (k) => woken.has(k),
      markWoken: async (k) => { woken.add(k); },
      listPendingWakes: async () => [...pending.values()],
      savePendingWake: async (w) => { pending.set(w.dedupKey, w); },
      deletePendingWake: async (w) => { pending.delete(w.dedupKey); },
    };
    const sender: PushSender = {
      kind: 'test',
      send: async (n) => { notifications.push(n); return { ok: true }; },
    };
    const boardLog = REGISTRY_IFACE.encodeEventLog(
      REGISTRY_IFACE.getEvent('BoardActivated')!,
      [COUNTER, `0x${'01'.repeat(32)}`, `0x${'02'.repeat(32)}`, 1_700_600_000n, 3n],
    );
    const provider = {
      send: async (m: string) => (m === 'eth_chainId' ? '0x7a69' : null),
      getBlockNumber: async () => 12,
      getLogs: async (filter: { address: string }) => (
        filter.address.toLowerCase() === REGISTRY.toLowerCase()
          ? [{ topics: boardLog.topics, data: boardLog.data, blockNumber: 11, transactionHash: `0x${'55'.repeat(32)}` }]
          : []
      ),
    };

    const first = await runDisputeWatchSweep(store, sender, {
      providerFactory: () => provider,
      maxBlockRange: 1000,
      confirmations: 0,
    });
    expect(first).toEqual({
      targetsScanned: 1,
      eventsObserved: 1,
      notificationsSent: 1,
      notificationsSkipped: 0,
      notificationsFailed: 0,
      notificationsDropped: 0,
      errors: 0,
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.token).toBe('tok-watched');
    expect(notifications[0]?.data['kind']).toBe('board_activated_wake');
    expect(notifications[0]?.data['boardEpoch']).toBe('3');
  });

  test('pre-flight watchtowerPairMinSequence skips pair-revoked appointments without sending a tx', async () => {
    const towerWallet = Wallet.createRandom();
    const fixture = await buildActiveDisputeSweepFixture({
      towerWallet,
      appointmentSequence: 4,
      minSequenceOnChain: 1n,
      pairMinSequenceOnChain: 5n,
    });
    try {
      const result = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: fixture.providerFactory as never,
        contractFactory: fixture.contractFactory as never,
        now: () => 1_700_000_200_000,
      });
      expect(result).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
      expect(fixture.getSubmitCalls()).toBe(0);
      const receipts = await fixture.store.listActionReceipts(fixture.lookupKey);
      expect(receipts[0]?.error).toBe('WATCHTOWER_APPOINTMENT_REVOKED');
    } finally {
      await fixture.store.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test('boardExpiryStarts submits watchtowerStartDispute inside expiry window and skips outside window', async () => {
    const towerWallet = Wallet.createRandom();
    const dir = mkdtempSync(join(tmpdir(), 'xln-wt-expiry-'));
    const store: WatchtowerStore = createWatchtowerStore({
      dbPath: join(dir, 'tower.level'),
      towerPrivateKey: towerWallet.privateKey,
    });
    const retiredBoardHash = `0x${'33'.repeat(32)}`;
    const validUntil = 1_700_001_000n;
    const proofBody = makeProofBody(WATCH_SEED);
    const bodyHash = encodeBodyHash(proofBody);
    const sentCalls: Array<{ entityId: string; encodedInitialProof: string; retiredBoardHash: string; expiryWindowSeconds: number; appointmentSequence: number }> = [];
    let currentTimestamp = 1_700_000_200; // 800s left -> outside 300s expiryWindowSeconds

    const providerFactory = () => ({
      getBlockNumber: async () => 10,
      getBlock: async () => ({ timestamp: currentTimestamp }),
      call: async ({ data }: { to: string; data: string }) => {
        const validUntilSel = REGISTRY_IFACE.getFunction('retiredBoardValidUntil')!.selector;
        if (data.startsWith(validUntilSel)) return abiCoder.encode(['uint256'], [validUntil]);
        return abiCoder.encode(['uint256'], [0n]);
      },
    });
    const contractFactory = async () => ({
      entityRegistry: async () => REGISTRY,
      _accounts: async () => { throw new Error('UNEXPECTED_ACCOUNT_READ'); },
      watchtowerCounterDispute: async () => { throw new Error('UNEXPECTED_COUNTER_DISPUTE'); },
      watchtowerStartDispute: async (
        entityId: string,
        encodedInitialProof: string,
        retired: string,
        expiryWindowSeconds: number,
        appointmentSequence: number,
      ) => {
        sentCalls.push({ entityId, encodedInitialProof, retiredBoardHash: retired, expiryWindowSeconds, appointmentSequence });
        return { hash: `0x${'77'.repeat(32)}`, wait: async () => ({ blockNumber: 11 }) };
      },
    });

    const boardExpiryStarts = [{
      rpcUrl: 'http://127.0.0.1:8545',
      chainId: 31337,
      depositoryAddress: DEPOSITORY,
      watchedEntityId: WATCHED,
      counterentity: COUNTER,
      retiredBoardHash,
      expiryWindowSeconds: 300,
      appointmentSequence: 1,
      ownerAuthorizationHanko: '0xbeef',
      initialProof: {
        counterentity: COUNTER,
        nonce: 2,
        proposerIsLeft: false,
        proofbodyHash: bodyHash,
        initialProofbody: proofBody as never,
        watchSeed: WATCH_SEED,
        sig: '0xcafe',
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofCommitment: ZeroHash,
      },
    }];

    try {
      const early = await runWatchtowerSweep(store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: providerFactory as never,
        contractFactory: contractFactory as never,
        boardExpiryStarts,
      });
      expect(early).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
      expect(sentCalls).toHaveLength(0);

      currentTimestamp = 1_700_000_800; // 200s left -> inside 300s window
      const inWindow = await runWatchtowerSweep(store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: providerFactory as never,
        contractFactory: contractFactory as never,
        boardExpiryStarts,
      });
      expect(inWindow).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0]?.entityId).toBe(WATCHED);
      expect(sentCalls[0]?.retiredBoardHash).toBe(retiredBoardHash);
      expect(sentCalls[0]?.encodedInitialProof.startsWith('0x')).toBe(true);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
