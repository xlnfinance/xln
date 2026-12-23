import { describe, expect, test } from 'bun:test';
import { AbiCoder, ParamType, Wallet, ZeroHash, keccak256, solidityPacked, toUtf8Bytes } from 'ethers';
import {
  findFirstBlockAtOrAfterTimestamp,
  encodeTowerCounterDisputeRemedy,
  runWatchtowerSweep,
  type BlockAnchorCache,
} from '../../../node/watchtower/action';
import { runDisputeWatchSweep, type DisputeWatchStore } from '../../../node/watchtower/dispute-watch';
import { createWatchtowerStore, type StoredTowerActionReceipt, type WatchtowerStore } from '../../../node/watchtower/store';
import { buildBoardExpiryOwnerMessage } from '../../../node/watchtower/http';
import { startStandaloneWatchtowerServer } from '../../../node/watchtower/standalone-server';
import { encryptTowerPayloadForWatchSeed } from '../../../node/storage/recovery/bundle/crypto';
import { serializeTaggedJson } from '../../../protocol/serialization';
import { BATCH_ABI, PROOF_BODY_ABI } from '../../../protocol/dispute/proof-body';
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
const CLAUSE_EVALUATOR = '0x3333333333333333333333333333333333333333';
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
  simulateThrows?: Error;
  minedRevert?: boolean;
  /** The counter-proof is registered, T has passed and a payment can still be revealed for that many seconds after T. */
  paymentOpenAfterTimeout?: bigint;
  /** Gas limit of the latest block; null is a provider that does not report one. */
  blockGasLimit?: bigint | null;
}) => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-wt-harden-'));
  const store: WatchtowerStore = createWatchtowerStore({
    dbPath: join(dir, 'tower.level'),
    towerPrivateKey: opts.towerWallet.privateKey,
  });
  const initialBody = makeProofBody(WATCH_SEED);
  const initialBodyHash = encodeBodyHash(initialBody);
  const disputeStartTimestamp = 1_700_000_000n;
  const disputeTimeout = disputeStartTimestamp + 120n;
  const openPayment = opts.paymentOpenAfterTimeout === undefined ? [] : [{
    transformerAddress: CLAUSE_EVALUATOR,
    encodedBatch: abiCoder.encode([ParamType.from(BATCH_ABI)], [{
      payment: [{
        deltaIndex: 0n, amount: { negative: false, magnitude: 5n },
        revealedUntilTimestamp: disputeTimeout + opts.paymentOpenAfterTimeout, hash: ZeroHash,
      }],
      swap: [], pull: [], loans: [],
    }]),
    allowances: [],
  }];
  const finalBody = { ...makeProofBody(WATCH_SEED), transformers: openPayment };
  const finalBodyHash = encodeBodyHash(finalBody);
  const [counterNonce, counterHash] = openPayment.length > 0 ? [4n, finalBodyHash] : [0n, ZeroHash];
  // At T + 36 a payment ending at T + 5 has just become actionable: D + 1,
  // then 30 seconds for the owner alone. A deadline at T + 6 still needs one second.
  const nowOnChain = Number(disputeStartTimestamp) + (openPayment.length > 0 ? 156 : 100);
  const startedByLeft = WATCHED < COUNTER;
  const initialArgsCommit = keccak256(abiCoder.encode(['bytes', 'bool', 'uint256'], ['0x', startedByLeft, disputeStartTimestamp]));
  const counterArgsCommit = keccak256(abiCoder.encode(['bytes', 'bool', 'uint256'], ['0x', startedByLeft, disputeStartTimestamp]));
  const disputeHash = keccak256(
    solidityPacked(
      ['uint256', 'bool', 'bool', 'uint256', 'uint32', 'uint32', 'bytes32', 'uint256', 'bytes32', 'bytes32', 'bytes32', 'uint256', 'bytes32', 'bool'],
      [1n, startedByLeft, false, disputeTimeout, 60, 60, initialBodyHash, disputeStartTimestamp, initialArgsCommit, counterArgsCommit, ZeroHash, counterNonce, counterHash, false],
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
      paymentSecrets: [],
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
  const submittedOverrides: unknown[] = [];
  const simulatedOverrides: unknown[] = [];

  return {
    dir,
    store,
    lookupKey,
    getSubmitCalls: () => submitCalls,
    submittedOverrides,
    simulatedOverrides,
    providerFactory: () => ({
      getBlockNumber: async () => 50,
      getBlock: async (n: string | number) => ({
        timestamp: Number(n) === 50 ? nowOnChain : Number(disputeStartTimestamp) + Number(n),
        ...(opts.blockGasLimit === null ? {} : { gasLimit: opts.blockGasLimit ?? 60_000_000n }),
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
      clauseEvaluator: async () => CLAUSE_EVALUATOR,
      _accounts: async () => ({
        nonce: 1n,
        disputeHash,
        disputeTimeout,
        disputeStartTimestamp,
        leftResponseSeconds: 60n,
        rightResponseSeconds: 60n,
        disputeInitialProofbodyHash: initialBodyHash,
        disputeInitialProposerIsLeft: false,
        disputeCounterNonce: counterNonce,
        disputeCounterProofbodyHash: counterHash,
        disputeCounterProposerIsLeft: false,
        starterInitialArgumentsCommitment: initialArgsCommit,
        starterCounterArgumentsCommitment: counterArgsCommit,
        starterCounterProofCommitment: ZeroHash,
        disputeStartedByLeft: startedByLeft,
      }),
      watchtowerCounterDispute: Object.assign(async (...args: unknown[]) => {
        submitCalls += 1;
        submittedOverrides.push(args[5]);
        if (opts.submitThrows) throw opts.submitThrows;
        const hash = '0x' + '12'.repeat(32);
        return { hash, wait: async () => {
          if (opts.minedRevert) throw Object.assign(new Error('reverted'), { receipt: { hash, blockNumber: 51, status: 0 } });
          return { blockNumber: 51, status: 1 };
        } };
      }, {
        staticCall: async (...args: unknown[]) => {
          simulatedOverrides.push(args[5]);
          if (opts.simulateThrows) throw opts.simulateThrows;
          return true;
        },
      }),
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

  test.each([false, true])('pre-flight revocation prevents submission (send only %s)', async sendOnly => {
    const towerWallet = Wallet.createRandom();
    const fixture = await buildActiveDisputeSweepFixture({
      towerWallet,
      appointmentSequence: 4,
      minSequenceOnChain: 5n,
    });
    try {
      const { call, ...provider } = fixture.providerFactory();
      const { entityRegistry, ...contract } = await fixture.contractFactory();
      const send = async (method: string, params: unknown[]) => {
        if (method === 'eth_blockNumber') return '0x32';
        if (method === 'eth_getBlockByNumber') {
          const block = await provider.getBlock(Number(params[0]));
          return { timestamp: '0x' + block.timestamp.toString(16), gasLimit: block.gasLimit };
        }
        expect(method).toBe('eth_call');
        const tx = params[0] as { to: string; data: string };
        if (tx.to === DEPOSITORY) {
          expect(tx.data).toBe(DEPOSITORY_IFACE.encodeFunctionData('entityRegistry'));
          return abiCoder.encode(['address'], [await entityRegistry()]);
        }
        expect(tx.to).toBe(REGISTRY);
        return call(tx);
      };
      const result = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: (sendOnly ? () => ({ ...provider, send }) : fixture.providerFactory) as never,
        contractFactory: (sendOnly ? async () => contract : fixture.contractFactory) as never,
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

  test.each([[60n, 0], [6n, 0], [5n, 1]] as const)('the tower waits for the reveal and owner-only windows, deadline T + %d s', async (paymentOpenAfterTimeout, submitted) => {
    const towerWallet = Wallet.createRandom();
    const fixture = await buildActiveDisputeSweepFixture({ towerWallet, appointmentSequence: 4, paymentOpenAfterTimeout });
    try {
      const result = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: fixture.providerFactory as never,
        contractFactory: fixture.contractFactory as never,
        now: () => 1_700_000_200_000,
      });
      expect(result).toEqual({ scanned: 1, submitted, skipped: 1 - submitted, errors: 0 });
      expect(fixture.getSubmitCalls()).toBe(submitted);
    } finally {
      await fixture.store.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  // Counterexample: a chain with an 8M block. The dispute budget is 16,777,216, and a counter-dispute
  // asking for that much can never be included there. On a larger block the tower asks for the budget,
  // not for the whole block: the balance it must hold is gas limit times fee.
  test.each([
    [8_000_000n, 8_000_000n],
    [60_000_000n, 16_777_216n],
  ] as const)('a transformer counter-dispute on a %s gas block asks for %s gas', async (blockGasLimit, gasLimit) => {
    const towerWallet = Wallet.createRandom();
    const fixture = await buildActiveDisputeSweepFixture({
      towerWallet, appointmentSequence: 4, paymentOpenAfterTimeout: 5n, blockGasLimit,
    });
    try {
      const result = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: fixture.providerFactory as never,
        contractFactory: fixture.contractFactory as never,
        now: () => 1_700_000_200_000,
      });
      expect(result).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
      expect(fixture.submittedOverrides).toEqual([{ gasLimit }]);
      expect(fixture.simulatedOverrides).toEqual(fixture.submittedOverrides);
    } finally {
      await fixture.store.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test('a transformer counter-dispute is not sent when the provider cannot report the block gas limit', async () => {
    const towerWallet = Wallet.createRandom();
    const fixture = await buildActiveDisputeSweepFixture({
      towerWallet, appointmentSequence: 4, paymentOpenAfterTimeout: 5n, blockGasLimit: null,
    });
    try {
      const result = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: fixture.providerFactory as never,
        contractFactory: fixture.contractFactory as never,
        now: () => 1_700_000_200_000,
      });
      expect(result).toEqual({ scanned: 1, submitted: 0, skipped: 0, errors: 1 });
      expect(fixture.getSubmitCalls()).toBe(0);
      const [receipt] = await fixture.store.listActionReceipts(fixture.lookupKey);
      expect(receipt?.error).toContain('WATCHTOWER_PROVIDER_BLOCK_GAS_LIMIT_INVALID');
    } finally {
      await fixture.store.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test.each([false, true])('counter simulation rejects before send, mined failure settles in place (mined=%s)', async mined => {
    const towerWallet = Wallet.createRandom();
    const fixture = await buildActiveDisputeSweepFixture({
      towerWallet, appointmentSequence: 4, paymentOpenAfterTimeout: 5n,
      ...(mined ? { minedRevert: true } : { simulateThrows: new Error('simulation failed') }),
    });
    try {
      const sweep = (now: number) => runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: fixture.providerFactory,
        contractFactory: fixture.contractFactory,
        now: () => now,
      });
      await sweep(1_700_000_200_000);
      const receipts = await fixture.store.listActionReceipts(fixture.lookupKey);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.status).toBe('error');
      expect(receipts[0]?.error).toContain(mined ? 'WATCHTOWER_TX_REVERTED' : 'simulation failed');
      expect(fixture.simulatedOverrides).toHaveLength(1);
      await sweep(1_700_000_201_000);
      expect(fixture.getSubmitCalls()).toBe(mined ? 1 : 0);
    } finally {
      await fixture.store.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test('E5 (no active dispute) revert stays retryable instead of permanently latching skipped', async () => {
    const towerWallet = Wallet.createRandom();
    const callException = Object.assign(new Error('execution reverted: E5()'), { code: 'CALL_EXCEPTION' });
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
      expect(receipts[0]?.error).not.toContain('WATCHTOWER_TERMINAL_REVERT:');

      const second = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: fixture.providerFactory as never,
        contractFactory: fixture.contractFactory as never,
        now: () => 1_700_000_215_000,
      });
      expect(second).toEqual({ scanned: 1, submitted: 0, skipped: 0, errors: 1 });
      expect(fixture.getSubmitCalls()).toBe(2);
    } finally {
      await fixture.store.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test('receipt wait timeout keeps pending status so a dropped tx can retry on the next sweep', async () => {
    const towerWallet = Wallet.createRandom();
    const fixture = await buildActiveDisputeSweepFixture({
      towerWallet,
      appointmentSequence: 4,
      minSequenceOnChain: 1n,
    });
    let attempts = 0;
    const providerWithProbe = () => ({
      ...fixture.providerFactory(),
      send: async () => null,
    });
    const contractWithTimeout = async () => {
      const base = await fixture.contractFactory();
      return {
        ...base,
        watchtowerCounterDispute: async () => {
          attempts += 1;
          if (attempts === 1) {
            return { hash: `0x${'aa'.repeat(32)}`, wait: async () => null };
          }
          return { hash: `0x${'bb'.repeat(32)}`, wait: async () => ({ blockNumber: 52, status: 1 }) };
        },
      };
    };
    try {
      const first = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: providerWithProbe as never,
        contractFactory: contractWithTimeout as never,
        now: () => 1_700_000_200_000,
      });
      expect(first).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
      const afterTimeout = await fixture.store.listActionReceipts(fixture.lookupKey);
      expect(afterTimeout[0]?.status).toBe('pending');
      expect(afterTimeout[0]?.blockNumber).toBe(0);

      const second = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: providerWithProbe as never,
        contractFactory: contractWithTimeout as never,
        now: () => 1_700_000_215_000,
      });
      expect(second).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
      expect(attempts).toBe(2);
      const afterRetry = await fixture.store.listActionReceipts(fixture.lookupKey);
      expect(afterRetry[0]?.status).toBe('submitted');
      expect(afterRetry[0]?.blockNumber).toBe(52);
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
      _accounts: async () => ({ nonce: 0n, disputeHash: ZeroHash }),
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

      // Subsequent sweep with identical boardExpiryStarts skips duplicate submission via persisted receipt.
      const duplicate = await runWatchtowerSweep(store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: providerFactory as never,
        contractFactory: contractFactory as never,
        boardExpiryStarts,
      });
      expect(duplicate).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
      expect(sentCalls).toHaveLength(1);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Leg2-P1: E4 revert does not brick retries and refreshed authorization at same appointmentSequence submits', async () => {
    const towerWallet = Wallet.createRandom();
    const e4Revert = Object.assign(new Error('execution reverted: E4()'), { code: 'CALL_EXCEPTION' });
    const fixture = await buildActiveDisputeSweepFixture({
      towerWallet,
      appointmentSequence: 4,
      minSequenceOnChain: 1n,
      submitThrows: e4Revert,
    });
    const finalBody = makeProofBody(WATCH_SEED);
    const finalBodyHash = encodeBodyHash(finalBody);
    try {
      const first = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: fixture.providerFactory as never,
        contractFactory: fixture.contractFactory as never,
        now: () => 1_700_000_200_000,
      });
      expect(first).toEqual({ scanned: 1, submitted: 0, skipped: 0, errors: 1 });
      const firstReceipts = await fixture.store.listActionReceipts(fixture.lookupKey);
      expect(firstReceipts[0]?.error).not.toContain('WATCHTOWER_TERMINAL_REVERT:');

      // Owner rotates board and uploads refreshed ownerAuthorizationHanko at the SAME appointmentSequence=4.
      const refreshedRemedy = await encryptTowerPayloadForWatchSeed(
        encodeTowerCounterDisputeRemedy({
          version: 1,
          type: 'counter_dispute_remedy',
          rpcUrl: 'http://127.0.0.1:8545',
          chainId: 31337,
          depositoryAddress: DEPOSITORY,
          watchedEntityId: WATCHED,
          towerAddress: towerWallet.address.toLowerCase(),
          lastResortWindowSeconds: 30,
          appointmentSequence: 4,
          ownerAuthorizationHanko: '0xcafebabe',
          paymentSecrets: [],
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
      await fixture.store.upsertAppointment({
        type: 'tower_appointment',
        version: 1,
        towerMode: 'delayed_last_resort',
        lookupKey: fixture.lookupKey,
        slot: 1,
        bundle: {
          version: 1,
          runtimeId: RUNTIME_ID,
          lookupKey: fixture.lookupKey,
          height: 11,
          createdAt: 1_700_000_205_000,
          bundleHash: keccak256(toUtf8Bytes('bundle:harden:refreshed')),
          iv: '0x1234',
          ciphertext: '0xabcd',
        },
        lastResortPayload: {
          triggerHint: 'chain:31337:acct:harden',
          encryptedRemedy: refreshedRemedy,
          watch: {
            rpcUrl: 'http://127.0.0.1:8545',
            chainId: 31337,
            depositoryAddress: DEPOSITORY,
            watchedEntityId: WATCHED,
            counterentity: COUNTER,
          },
          actionKind: 'counter_dispute_only',
          appointmentSequence: 4,
          proofNonce: 4,
          proofBodyHash: finalBodyHash,
          responseMode: 'last_resort',
          lastResortWindowSeconds: 30,
        },
        ownerProof: {
          runtimeId: RUNTIME_ID,
          signedAt: 1_700_000_205_000,
          signature: '0xdead',
        },
      });

      const healthyContractFactory = async () => ({
        ...(await fixture.contractFactory()),
        watchtowerCounterDispute: async () => ({
          hash: `0x${'24'.repeat(32)}`,
          wait: async () => ({ blockNumber: 55 }),
        }),
      });
      const second = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: fixture.providerFactory as never,
        contractFactory: healthyContractFactory as never,
        now: () => 1_700_000_210_000,
      });
      expect(second).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
    } finally {
      await fixture.store.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test('Codex-P1: PUT /api/tower/board-expiry persists across requests, sweeps once, and pre-flights active dispute', async () => {
    const ownerWallet = Wallet.createRandom();
    const towerWallet = Wallet.createRandom();
    const dir = mkdtempSync(join(tmpdir(), 'xln-wt-board-http-'));
    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(dir, 'tower.level'),
      towerPrivateKey: towerWallet.privateKey,
      enableLastResortAgent: false,
      enableOperatorApi: true,
    });
    const lookupKey = `0x${'ab'.repeat(32)}`;
    const retiredBoardHash = `0x${'44'.repeat(32)}`;
    const proofBody = makeProofBody(WATCH_SEED);
    const proofbodyHash = encodeBodyHash(proofBody);
    const signedAt = Date.now();
    const initialProof = {
      counterentity: COUNTER,
      nonce: 3,
      proposerIsLeft: false,
      proofbodyHash,
      initialProofbody: proofBody,
      watchSeed: WATCH_SEED,
      sig: '0xcafe',
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
      starterCounterProofCommitment: ZeroHash,
    };
    const ownerAuthorizationHanko = '0xbeef';
    const message = buildBoardExpiryOwnerMessage({
      runtimeId: ownerWallet.address,
      lookupKey,
      chainId: 31337,
      depositoryAddress: DEPOSITORY,
      watchedEntityId: WATCHED,
      counterentity: COUNTER,
      retiredBoardHash,
      expiryWindowSeconds: 300,
      appointmentSequence: 2,
      ownerSignedAt: signedAt,
      ownerAuthorizationHanko,
      initialProof,
    });
    const signature = await ownerWallet.signMessage(message);

    try {
      const response = await fetch(`http://127.0.0.1:${server.server.port}/api/tower/board-expiry`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: serializeTaggedJson({
          type: 'tower_board_expiry',
          version: 1,
          lookupKey,
          ownerProof: { runtimeId: ownerWallet.address, signedAt, signature },
          rpcUrl: 'http://127.0.0.1:8545',
          chainId: 31337,
          depositoryAddress: DEPOSITORY,
          watchedEntityId: WATCHED,
          counterentity: COUNTER,
          retiredBoardHash,
          expiryWindowSeconds: 300,
          appointmentSequence: 2,
          ownerAuthorizationHanko,
          initialProof,
        }),
      });
      expect(response.status).toBe(200);
      const persisted = await server.store.listBoardExpiryStarts(lookupKey);
      expect(persisted).toHaveLength(1);
      expect(persisted[0]?.retiredBoardHash).toBe(retiredBoardHash);

      const sentTxs: string[] = [];
      let disputeHashOnChain = ZeroHash;
      const validUntil = 1_700_001_000n;
      const providerFactory = () => ({
        getBlockNumber: async () => 12,
        getBlock: async () => ({ timestamp: 1_700_000_850 }),
        call: async ({ data }: { to: string; data: string }) => {
          const validUntilSel = REGISTRY_IFACE.getFunction('retiredBoardValidUntil')!.selector;
          if (data.startsWith(validUntilSel)) return abiCoder.encode(['uint256'], [validUntil]);
          return abiCoder.encode(['uint256'], [0n]);
        },
      });
      const contractFactory = async () => ({
        entityRegistry: async () => REGISTRY,
        _accounts: async () => ({ nonce: 0n, disputeHash: disputeHashOnChain }),
        watchtowerCounterDispute: async () => { throw new Error('UNEXPECTED_COUNTER_DISPUTE'); },
        watchtowerStartDispute: async (entityId: string) => {
          sentTxs.push(entityId);
          return { hash: `0x${'88'.repeat(32)}`, wait: async () => ({ blockNumber: 13 }) };
        },
      });

      const firstSweep = await runWatchtowerSweep(server.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: providerFactory as never,
        contractFactory: contractFactory as never,
      });
      expect(firstSweep).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
      expect(sentTxs).toHaveLength(1);

      // Re-sweeping with same appointmentSequence skips via persisted submitted receipt.
      const dupSweep = await runWatchtowerSweep(server.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: providerFactory as never,
        contractFactory: contractFactory as never,
      });
      expect(dupSweep).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
      expect(sentTxs).toHaveLength(1);

      // Newer sequence (3) sees an active dispute via _accounts pre-flight and skips cleanly without sending.
      disputeHashOnChain = `0x${'dd'.repeat(32)}`;
      const msg3 = buildBoardExpiryOwnerMessage({
        runtimeId: ownerWallet.address,
        lookupKey,
        chainId: 31337,
        depositoryAddress: DEPOSITORY,
        watchedEntityId: WATCHED,
        counterentity: COUNTER,
        retiredBoardHash,
        expiryWindowSeconds: 300,
        appointmentSequence: 3,
        ownerSignedAt: signedAt + 1,
        ownerAuthorizationHanko,
        initialProof,
      });
      const res3 = await fetch(`http://127.0.0.1:${server.server.port}/api/tower/board-expiry`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: serializeTaggedJson({
          type: 'tower_board_expiry',
          version: 1,
          lookupKey,
          ownerProof: { runtimeId: ownerWallet.address, signedAt: signedAt + 1, signature: await ownerWallet.signMessage(msg3) },
          rpcUrl: 'http://127.0.0.1:8545',
          chainId: 31337,
          depositoryAddress: DEPOSITORY,
          watchedEntityId: WATCHED,
          counterentity: COUNTER,
          retiredBoardHash,
          expiryWindowSeconds: 300,
          appointmentSequence: 3,
          ownerAuthorizationHanko,
          initialProof,
        }),
      });
      expect(res3.status).toBe(200);
      const activeDisputeSkip = await runWatchtowerSweep(server.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: providerFactory as never,
        contractFactory: contractFactory as never,
      });
      expect(activeDisputeSkip).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
      expect(sentTxs).toHaveLength(1);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Wave1-P1: board-expiry enforces runtimeId ownership, uses retiredEntityId, and persists expired skip receipts', async () => {
    const ownerWallet = Wallet.createRandom();
    const attackerWallet = Wallet.createRandom();
    const towerWallet = Wallet.createRandom();
    const dir = mkdtempSync(join(tmpdir(), 'xln-wt-board-w1-'));
    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(dir, 'tower.level'),
      towerPrivateKey: towerWallet.privateKey,
      enableLastResortAgent: false,
      enableOperatorApi: true,
    });
    const lookupKey = `0x${'ef'.repeat(32)}`;
    const retiredEntityId = `0x${'cc'.repeat(32)}`;
    const retiredBoardHash = `0x${'55'.repeat(32)}`;
    const proofBody = makeProofBody(WATCH_SEED);
    const proofbodyHash = encodeBodyHash(proofBody);
    const signedAt = Date.now();
    const initialProof = {
      counterentity: COUNTER,
      nonce: 4,
      proposerIsLeft: true,
      proofbodyHash,
      initialProofbody: proofBody,
      watchSeed: WATCH_SEED,
      sig: '0xcafe',
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
      starterCounterProofCommitment: ZeroHash,
    };
    const ownerAuthorizationHanko = '0xbeef';

    const putBoardExpiry = async (signer: Wallet, seq: number, ts: number) => {
      const msg = buildBoardExpiryOwnerMessage({
        runtimeId: signer.address,
        lookupKey,
        chainId: 31337,
        depositoryAddress: DEPOSITORY,
        watchedEntityId: WATCHED,
        counterentity: COUNTER,
        retiredEntityId,
        retiredBoardHash,
        expiryWindowSeconds: 300,
        appointmentSequence: seq,
        ownerSignedAt: ts,
        ownerAuthorizationHanko,
        initialProof,
      });
      return fetch(`http://127.0.0.1:${server.server.port}/api/tower/board-expiry`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: serializeTaggedJson({
          type: 'tower_board_expiry',
          version: 1,
          lookupKey,
          ownerProof: { runtimeId: signer.address, signedAt: ts, signature: await signer.signMessage(msg) },
          rpcUrl: 'http://127.0.0.1:8545',
          chainId: 31337,
          depositoryAddress: DEPOSITORY,
          watchedEntityId: WATCHED,
          counterentity: COUNTER,
          retiredEntityId,
          retiredBoardHash,
          expiryWindowSeconds: 300,
          appointmentSequence: seq,
          ownerAuthorizationHanko,
          initialProof,
        }),
      });
    };

    try {
      const okRes = await putBoardExpiry(ownerWallet, 1, signedAt);
      expect(okRes.status).toBe(200);

      // (a) Victim runtimeId cannot be overwritten by a different runtimeId on the same lookupKey.
      const hijackRes = await putBoardExpiry(attackerWallet, 2, signedAt + 1);
      expect(hijackRes.ok).toBe(false);
      const hijackBody = await hijackRes.text();
      expect(hijackBody).toContain('TOWER_BOARD_EXPIRY_RUNTIME_ID_MISMATCH');

      // (b) & (c) Sweep queries retiredBoardValidUntil(retiredEntityId, retiredBoardHash) and persists expired window skip.
      const queriedEntities: string[] = [];
      let rpcCalls = 0;
      const validUntil = 1_700_001_000n;
      const providerFactory = () => ({
        getBlockNumber: async () => {
          rpcCalls += 1;
          return 20;
        },
        getBlock: async () => {
          rpcCalls += 1;
          return { timestamp: 1_700_001_050 };
        },
        call: async ({ data }: { to: string; data: string }) => {
          rpcCalls += 1;
          const validUntilSel = REGISTRY_IFACE.getFunction('retiredBoardValidUntil')!.selector;
          if (data.startsWith(validUntilSel)) {
            const [decodedEntity] = REGISTRY_IFACE.decodeFunctionData('retiredBoardValidUntil', data);
            queriedEntities.push(String(decodedEntity).toLowerCase());
            return abiCoder.encode(['uint256'], [validUntil]);
          }
          return abiCoder.encode(['uint256'], [0n]);
        },
      });
      const contractFactory = async () => ({
        entityRegistry: async () => REGISTRY,
        _accounts: async () => ({ nonce: 0n, disputeHash: ZeroHash }),
        watchtowerCounterDispute: async () => { throw new Error('UNEXPECTED_COUNTER_DISPUTE'); },
        watchtowerStartDispute: async () => { throw new Error('UNEXPECTED_START_DISPUTE'); },
      });

      const expiredSweep = await runWatchtowerSweep(server.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: providerFactory as never,
        contractFactory: contractFactory as never,
      });
      expect(expiredSweep).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
      expect(queriedEntities).toEqual([retiredEntityId.toLowerCase()]);

      const receipts = await server.store.listActionReceipts(lookupKey);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.status).toBe('skipped');
      expect(receipts[0]?.error).toBe('WATCHTOWER_BOARD_EXPIRY_WINDOW_PASSED');

      // Next sweep skips via persisted receipt without issuing RPC calls.
      const callsAfterFirst = rpcCalls;
      const cachedSkip = await runWatchtowerSweep(server.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: providerFactory as never,
        contractFactory: contractFactory as never,
      });
      expect(cachedSkip).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
      expect(rpcCalls).toBe(callsAfterFirst);

      // Same appointmentSequence with a corrected retiredEntityId (new payloadDigest) must NOT be skipped.
      const correctedRetiredEntity = `0x${'dd'.repeat(32)}`;
      let validUntilOverride = validUntil;
      let startDisputeCalls = 0;
      const correctedMsg = buildBoardExpiryOwnerMessage({
        runtimeId: ownerWallet.address,
        lookupKey,
        chainId: 31337,
        depositoryAddress: DEPOSITORY,
        watchedEntityId: WATCHED,
        counterentity: COUNTER,
        retiredEntityId: correctedRetiredEntity,
        retiredBoardHash,
        expiryWindowSeconds: 300,
        appointmentSequence: 1,
        ownerSignedAt: signedAt + 10,
        ownerAuthorizationHanko,
        initialProof,
      });
      const replaceRes = await fetch(`http://127.0.0.1:${server.server.port}/api/tower/board-expiry`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: serializeTaggedJson({
          type: 'tower_board_expiry',
          version: 1,
          lookupKey,
          ownerProof: { runtimeId: ownerWallet.address, signedAt: signedAt + 10, signature: await ownerWallet.signMessage(correctedMsg) },
          rpcUrl: 'http://127.0.0.1:8545',
          chainId: 31337,
          depositoryAddress: DEPOSITORY,
          watchedEntityId: WATCHED,
          counterentity: COUNTER,
          retiredEntityId: correctedRetiredEntity,
          retiredBoardHash,
          expiryWindowSeconds: 300,
          appointmentSequence: 1,
          ownerAuthorizationHanko,
          initialProof,
        }),
      });
      expect(replaceRes.status).toBe(200);
      validUntilOverride = 1_700_001_200n;
      const submitSweep = await runWatchtowerSweep(server.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: (() => ({
          getBlockNumber: async () => 20,
          getBlock: async () => ({ timestamp: 1_700_001_050 }),
          call: async ({ data }: { to: string; data: string }) => {
            const validUntilSel = REGISTRY_IFACE.getFunction('retiredBoardValidUntil')!.selector;
            if (data.startsWith(validUntilSel)) return abiCoder.encode(['uint256'], [validUntilOverride]);
            return abiCoder.encode(['uint256'], [0n]);
          },
        })) as never,
        contractFactory: (async () => ({
          entityRegistry: async () => REGISTRY,
          _accounts: async () => ({ nonce: 0n, disputeHash: ZeroHash }),
          watchtowerCounterDispute: async () => { throw new Error('UNEXPECTED_COUNTER_DISPUTE'); },
          watchtowerStartDispute: async () => {
            startDisputeCalls += 1;
            return { hash: `0x${'34'.repeat(32)}`, wait: async () => ({ blockNumber: 21 }) };
          },
        })) as never,
      });
      expect(submitSweep).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
      expect(startDisputeCalls).toBe(1);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('pruneExpired deletes expired board_expiry records and frees lookup quota for new uploads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-wt-prune-quota-'));
    let now = 1_700_000_000_000;
    const store = createWatchtowerStore({
      dbPath: join(dir, 'tower.level'),
      maxLookupKeys: 1,
      receiptTtlMs: 60_000,
      now: () => now,
    });
    const makeBoardExpiryRecord = (byte: string) => ({
      lookupKey: `0x${byte.repeat(32)}`,
      runtimeId: RUNTIME_ID,
      rpcUrl: 'http://127.0.0.1:8545',
      chainId: 31337,
      depositoryAddress: DEPOSITORY,
      watchedEntityId: WATCHED,
      counterentity: COUNTER,
      retiredEntityId: `0x${'cc'.repeat(32)}`,
      retiredBoardHash: `0x${'55'.repeat(32)}`,
      expiryWindowSeconds: 300,
      appointmentSequence: 1,
      ownerSignedAt: now,
      ownerAuthorizationHanko: '0xbeef',
      initialProof: {
        counterentity: COUNTER,
        nonce: 4,
        proposerIsLeft: true,
        proofbodyHash: `0x${'12'.repeat(32)}`,
        initialProofbody: makeProofBody(WATCH_SEED),
        watchSeed: WATCH_SEED,
        sig: '0xcafe',
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofCommitment: ZeroHash,
      },
      updatedAt: now,
    });
    try {
      await store.upsertBoardExpiryStart(makeBoardExpiryRecord('aa'));
      await expect(store.upsertBoardExpiryStart(makeBoardExpiryRecord('bb'))).rejects.toThrow();
      now += 61_000;
      const pruned = await store.pruneExpired();
      expect(pruned.deleted).toBe(1);
      await expect(store.upsertBoardExpiryStart(makeBoardExpiryRecord('bb'))).resolves.toMatchObject({
        lookupKey: `0x${'bb'.repeat(32)}`,
      });
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([149, 150])('H9 reveal-free rescue without registration respects the owner window at S+%s', async second => {
    const towerWallet = Wallet.createRandom();
    const fixture = await buildActiveDisputeSweepFixture({ towerWallet, appointmentSequence: 4 });
    const baseProvider = fixture.providerFactory();
    try {
      const result = await runWatchtowerSweep(fixture.store, {
        towerPrivateKey: towerWallet.privateKey,
        providerFactory: () => ({
          ...baseProvider,
          getBlock: async (n: string | number) => ({
            timestamp: Number(n) === 50 ? 1_700_000_000 + second : 1_700_000_000 + Number(n),
            gasLimit: 60_000_000n,
          }),
        }),
        contractFactory: fixture.contractFactory as never,
        now: () => 1_700_000_200_000,
      });
      const submitted = second === 150 ? 1 : 0;
      expect(result).toEqual({ scanned: 1, submitted, skipped: 1 - submitted, errors: 0 });
      expect(fixture.getSubmitCalls()).toBe(submitted);
    } finally {
      await fixture.store.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test('H10 readOnchainWatchtowerPairMinSequence parses ABI response and fails closed', async () => {
    const { readOnchainWatchtowerPairMinSequence } = await import('../../../node/watchtower/min-sequence');
    const okFetch: typeof fetch = Object.assign(
      async () =>
        new Response(serializeTaggedJson({ jsonrpc: '2.0', id: 1, result: `0x${(7n).toString(16).padStart(64, '0')}` }), {
          status: 200,
        }),
      fetch,
    );
    expect(await readOnchainWatchtowerPairMinSequence('http://127.0.0.1:8545', REGISTRY, WATCHED, COUNTER, okFetch)).toBe(7);
    const badFetch: typeof fetch = Object.assign(
      async () => new Response(serializeTaggedJson({ jsonrpc: '2.0', id: 1, result: '0x00' }), { status: 200 }),
      fetch,
    );
    await expect(
      readOnchainWatchtowerPairMinSequence('http://127.0.0.1:8545', REGISTRY, WATCHED, COUNTER, badFetch),
    ).rejects.toThrow('WATCHTOWER_PAIR_MIN_SEQUENCE_RESULT_INVALID');
  });

  test('H5 standalone watchtower rate-limits rapid PUT writes with HTTP 429', async () => {
    const { startStandaloneWatchtowerServer } = await import('../../../node/watchtower/standalone-server');
    const dir = mkdtempSync(join(tmpdir(), 'xln-wt-ratelimit-'));
    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-rate-limit',
      dbPath: join(dir, 'tower.level'),
      towerPrivateKey: Wallet.createRandom().privateKey,
      maxWritesPerMinute: 2,
      rateLimitLoopback: true,
    });
    try {
      const url = `http://127.0.0.1:${server.server.port}/api/tower/appointment`;
      const sendPut = () =>
        fetch(url, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
      expect((await sendPut()).status).not.toBe(429);
      expect((await sendPut()).status).not.toBe(429);
      const third = await sendPut();
      expect(third.status).toBe(429);
      expect(third.headers.get('access-control-allow-origin')).toBe('*');
      expect(third.headers.get('retry-after')).toBe('60');
      expect(await third.json()).toEqual({ ok: false, error: 'TOWER_RATE_LIMITED' });
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('H5b write rate limiter evicts least-recently-used IPs and gates push and complaint writes', async () => {
    const { createWriteRateLimiter, startStandaloneWatchtowerServer } = await import(
      '../../../node/watchtower/standalone-server'
    );
    const limiter = createWriteRateLimiter(2, true, 2);
    expect(limiter.allow('198.51.100.1')).toBe(true);
    expect(limiter.allow('198.51.100.2')).toBe(true);
    // Touch .1 again (reaches cap and refreshes its recency ahead of .2).
    expect(limiter.allow('198.51.100.1')).toBe(true);
    expect(limiter.allow('198.51.100.1')).toBe(false);
    // Adding .3 must evict .2 (LRU), NOT .1 (still actively hitting).
    expect(limiter.allow('198.51.100.3')).toBe(true);
    expect(limiter.allow('198.51.100.1')).toBe(false);

    const prevComplaints = process.env['XLN_WATCHTOWER_ACCEPT_COMPLAINTS'];
    process.env['XLN_WATCHTOWER_ACCEPT_COMPLAINTS'] = '1';
    const dir = mkdtempSync(join(tmpdir(), 'xln-wt-rl-push-'));
    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-rate-limit-all-writes',
      dbPath: join(dir, 'tower.level'),
      pushDbPath: join(dir, 'push.sqlite'),
      enablePushWake: true,
      towerPrivateKey: Wallet.createRandom().privateKey,
      maxWritesPerMinute: 1,
      rateLimitLoopback: true,
    });
    try {
      const base = `http://127.0.0.1:${server.server.port}`;
      const complaintFirst = await fetch(`${base}/api/recovery/complaint`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(complaintFirst.status).not.toBe(429);
      const complaintSecond = await fetch(`${base}/api/recovery/complaint`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(complaintSecond.status).toBe(429);
      expect(complaintSecond.headers.get('access-control-allow-origin')).toBe('*');

      const pushRegister = await fetch(`${base}/api/push/register`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(pushRegister.status).toBe(429);
      expect(pushRegister.headers.get('access-control-allow-origin')).toBe('*');

      const pushUnregister = await fetch(`${base}/api/push/unregister`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(pushUnregister.status).toBe(429);
      expect(pushUnregister.headers.get('access-control-allow-origin')).toBe('*');
    } finally {
      if (prevComplaints === undefined) delete process.env['XLN_WATCHTOWER_ACCEPT_COMPLAINTS'];
      else process.env['XLN_WATCHTOWER_ACCEPT_COMPLAINTS'] = prevComplaints;
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
