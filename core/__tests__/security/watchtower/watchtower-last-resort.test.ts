import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AbiCoder, Interface, ParamType, Wallet, keccak256, solidityPacked, toUtf8Bytes } from 'ethers';
import { Depository__factory } from '../../../../jurisdictions/typechain-types/index.ts';
import { BATCH_ABI } from '../../../protocol/dispute/proof-body';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { createWatchtowerStore } from '../../../node/watchtower/store';
import {
  assertWatchtowerRpcUrlAllowed,
  decodeTowerCounterDisputeRemedy,
  encodeTowerCounterDisputeRemedy,
  runWatchtowerSweep,
  watchtowerCounterWindowOpen,
} from '../../../node/watchtower/action';
import { encryptTowerPayloadForWatchSeed } from '../../../node/storage/recovery/bundle/crypto';
import type { TowerAppointmentV1 } from '../../../node/storage/recovery/bundle/types';

const makeLookupKey = (label: string): string => keccak256(toUtf8Bytes(label));
const disputeStartedInterface = new Interface([
  'event DisputeStarted(bytes32 indexed sender, bytes32 indexed counterentity, uint256 indexed nonce, bool proposerIsLeft, bytes32 proofbodyHash, bytes32 watchSeed, bytes starterInitialArguments, bytes starterCounterArguments, bytes32 starterCounterProofCommitment, uint256 disputeTimeout, uint256 disputeStartTimestamp, uint32 leftResponseSeconds, uint32 rightResponseSeconds, bytes proofbody)',
]);
const abiCoder = AbiCoder.defaultAbiCoder();
const emptyCounterProofCommitment = `0x${'00'.repeat(32)}`;
const proofBodyParam = ParamType.from(
  'tuple(bytes32 watchSeed,uint32 leftResponseSeconds,uint32 rightResponseSeconds,tuple(int256 high,uint256 low)[] offdeltas,uint256[] tokenIds,tuple(address transformerAddress,bytes encodedBatch,tuple(uint256 deltaIndex,uint256 rightAllowance,uint256 leftAllowance)[] allowances)[] transformers)',
);
const makeProofBody = (watchSeed: string, offdeltas: bigint[] = [-1n]): Record<string, unknown> => ({
  watchSeed,
  leftResponseSeconds: 4n,
  rightResponseSeconds: 6n,
  offdeltas,
  tokenIds: [1n],
  transformers: [],
});
const proofBodyHashOf = (proofBody: Record<string, unknown>): string =>
  keccak256(abiCoder.encode([proofBodyParam], [{
    ...proofBody,
    // Independent two's-complement projection of Types.sol's Int512 limbs.
    offdeltas: (proofBody['offdeltas'] as bigint[]).map(value => ({
      high: value >> 256n,
      low: value & ((1n << 256n) - 1n),
    })),
  }]));

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (!root) continue;
    await rm(root, { recursive: true, force: true });
  }
});

const encodeDisputeHash = (
  initialNonce: number,
  startedByLeft: boolean,
  initialProposerIsLeft: boolean,
  disputeTimeout: bigint,
  leftResponseSeconds: bigint,
  rightResponseSeconds: bigint,
  initialProofbodyHash: string,
  disputeStartTimestamp: bigint,
  starterInitialArguments: string,
  starterCounterArguments: string,
  starterCounterProofCommitment = emptyCounterProofCommitment,
  counterNonce = 0n,
  counterProofbodyHash = `0x${'00'.repeat(32)}`,
  counterProposerIsLeft = false,
): string => keccak256(
  solidityPacked(
    ['uint256', 'bool', 'bool', 'uint256', 'uint32', 'uint32', 'bytes32', 'uint256', 'bytes32', 'bytes32', 'bytes32', 'uint256', 'bytes32', 'bool'],
    [
      BigInt(initialNonce),
      startedByLeft,
      initialProposerIsLeft,
      disputeTimeout,
      leftResponseSeconds,
      rightResponseSeconds,
      initialProofbodyHash,
      disputeStartTimestamp,
      keccak256(abiCoder.encode(['bytes', 'bool', 'uint256'], [starterInitialArguments, startedByLeft, disputeStartTimestamp])),
      keccak256(abiCoder.encode(['bytes', 'bool', 'uint256'], [starterCounterArguments, startedByLeft, disputeStartTimestamp])),
      starterCounterProofCommitment,
      counterNonce,
      counterProofbodyHash,
      counterProposerIsLeft,
    ],
  ),
);

const sequenceAppointment = async (lookupKey: string, runtimeId: string) => {
  const encryptedRemedy = await encryptTowerPayloadForWatchSeed(
    encodeTowerCounterDisputeRemedy({
      version: 1,
      type: 'counter_dispute_remedy',
      rpcUrl: 'http://127.0.0.1:8545',
      chainId: 31337,
      depositoryAddress: '0x1111111111111111111111111111111111111111',
      watchedEntityId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      towerAddress: Wallet.createRandom().address.toLowerCase(),
      lastResortWindowSeconds: 8,
      appointmentSequence: 4,
      ownerAuthorizationHanko: '0xbeef',
      paymentSecrets: [],
      latestProof: {
        counterentity: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        finalNonce: 4,
        proposerIsLeft: false,
        finalProofbody: makeProofBody(`0x${'ee'.repeat(32)}`),
        leftArguments: '0x',
        rightArguments: '0x',
        sig: '0xcafe',
      },
    }),
    `0x${'ee'.repeat(32)}`,
  );

  return {
    type: 'tower_appointment' as const,
    version: 1 as const,
    towerMode: 'delayed_last_resort' as const,
    lookupKey,
    slot: 0,
    bundle: {
      version: 1 as const,
      runtimeId: runtimeId,
      lookupKey,
      height: 10,
      createdAt: 1_717_171_721_000,
      bundleHash: keccak256(toUtf8Bytes('bundle:sequence:base')),
      iv: '0x1234',
      ciphertext: '0xabcd',
    },
    lastResortPayload: {
      triggerHint: 'chain:31337:acct:sequence',
      encryptedRemedy,
      watch: {
        rpcUrl: 'http://127.0.0.1:8545',
        chainId: 31337,
        depositoryAddress: '0x1111111111111111111111111111111111111111',
        watchedEntityId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        counterentity: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      },
      actionKind: 'counter_dispute_only' as const,
      appointmentSequence: 4,
      proofNonce: 4,
      proofBodyHash: '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
      responseMode: 'last_resort' as const,
      lastResortWindowSeconds: 8,
    },
    ownerProof: {
      runtimeId: runtimeId,
      signedAt: Date.now(),
      signature: '0xdead',
    },
  };
};

describe('watchtower delayed last-resort sweep', () => {
  test('rejects malformed signed remedy authority instead of repairing it', async () => {
    const remedy = {
      version: 1 as const,
      type: 'counter_dispute_remedy' as const,
      rpcUrl: 'http://127.0.0.1:8545',
      chainId: 31337,
      depositoryAddress: `0x${'11'.repeat(20)}`,
      watchedEntityId: `0x${'22'.repeat(32)}`,
      towerAddress: `0x${'33'.repeat(20)}`,
      lastResortWindowSeconds: 8,
      appointmentSequence: 1,
      ownerAuthorizationHanko: '0xbeef',
      paymentSecrets: [],
      latestProof: {
        counterentity: `0x${'44'.repeat(32)}`,
        finalNonce: 2,
        proposerIsLeft: false,
        finalProofbody: makeProofBody(`0x${'55'.repeat(32)}`),
        leftArguments: '0x',
        rightArguments: '0x',
        sig: '0xcafe',
      },
    };

    await expect(decodeTowerCounterDisputeRemedy(encodeTowerCounterDisputeRemedy({
      ...remedy,
      appointmentSequence: 1.5,
    }))).rejects.toThrow('WATCHTOWER_REMEDY_APPOINTMENT_SEQUENCE_INVALID');
    await expect(decodeTowerCounterDisputeRemedy(encodeTowerCounterDisputeRemedy({
      ...remedy,
      ownerAuthorizationHanko: '0xnot-hex',
    }))).rejects.toThrow('WATCHTOWER_REMEDY_OWNER_AUTHORIZATION_HANKO_INVALID');
    await expect(decodeTowerCounterDisputeRemedy(encodeTowerCounterDisputeRemedy({
      ...remedy,
      latestProof: { ...remedy.latestProof, sig: '' },
    }))).rejects.toThrow('WATCHTOWER_REMEDY_SIGNATURE_INVALID');
    await expect(decodeTowerCounterDisputeRemedy(encodeTowerCounterDisputeRemedy({
      ...remedy,
      paymentSecrets: ['0x1234'],
    }))).rejects.toThrow('WATCHTOWER_REMEDY_PAYMENT_SECRET_INVALID');
    await expect(decodeTowerCounterDisputeRemedy(encodeTowerCounterDisputeRemedy({
      ...remedy,
      paymentSecrets: Array.from({ length: 33 }, () => `0x${'66'.repeat(32)}`),
    }))).rejects.toThrow('WATCHTOWER_REMEDY_PAYMENT_SECRETS_INVALID');
  });

  test('allows configured public RPC slots by default', () => {
    expect(assertWatchtowerRpcUrlAllowed('https://xln.finance/rpc2')).toBe('https://xln.finance/rpc2');
    expect(assertWatchtowerRpcUrlAllowed('https://xln.finance/rpc8')).toBe('https://xln.finance/rpc8');
  });

  test('rejects plaintext last-resort remedies before storage', async () => {
    const runtimeWallet = Wallet.createRandom();
    const towerWallet = Wallet.createRandom();
    const lookupKey = makeLookupKey('tower:last-resort:plaintext-store-reject');
    const tempRoot = join(process.cwd(), '.tmp-tests', `tower-last-resort-plaintext-${Date.now()}`);
    tempRoots.push(tempRoot);
    await mkdir(tempRoot, { recursive: true });

    const store = createWatchtowerStore({
      towerId: 'tower-last-resort-plaintext',
      dbPath: join(tempRoot, 'tower.level'),
      towerPrivateKey: towerWallet.privateKey,
    });

    await expect(store.upsertAppointment({
      type: 'tower_appointment',
      version: 1,
      towerMode: 'delayed_last_resort',
      lookupKey,
      slot: 0,
      bundle: {
        version: 1,
        runtimeId: runtimeWallet.address.toLowerCase(),
        lookupKey,
        height: 1,
        createdAt: 1_717_171_716_000,
        bundleHash: keccak256(toUtf8Bytes('bundle:plaintext-reject')),
        iv: '0x1234',
        ciphertext: '0xabcd',
      },
      lastResortPayload: {
        triggerHint: 'chain:31337:acct:plaintext',
        encryptedRemedy: encodeTowerCounterDisputeRemedy({
          version: 1,
          type: 'counter_dispute_remedy',
          rpcUrl: 'http://127.0.0.1:8545',
          chainId: 31337,
          depositoryAddress: '0x1111111111111111111111111111111111111111',
          watchedEntityId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          towerAddress: towerWallet.address.toLowerCase(),
          lastResortWindowSeconds: 8,
          appointmentSequence: 1,
          ownerAuthorizationHanko: '0xbeef',
          paymentSecrets: [],
          latestProof: {
            counterentity: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            finalNonce: 2,
            proposerIsLeft: false,
            finalProofbody: makeProofBody(`0x${'ee'.repeat(32)}`),
            leftArguments: '0x',
            rightArguments: '0x',
            sig: '0xcafe',
          },
        }),
        watch: {
          rpcUrl: 'http://127.0.0.1:8545',
          chainId: 31337,
          depositoryAddress: '0x1111111111111111111111111111111111111111',
          watchedEntityId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          counterentity: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        },
        actionKind: 'counter_dispute_only',
        appointmentSequence: 1,
        proofNonce: 2,
        proofBodyHash: '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        responseMode: 'last_resort',
        lastResortWindowSeconds: 8,
      },
      ownerProof: {
        runtimeId: runtimeWallet.address.toLowerCase(),
        signedAt: Date.now(),
        signature: '0xdead',
      },
    })).rejects.toThrow('TOWER_LAST_RESORT_PAYLOAD_REMEDY_NOT_ENCRYPTED');
  });

  test.each([
    ['another body takes the arguments bound to it', false],
    ['the started body under a newer nonce takes the initial arguments', true],
  ])('submits a delayed counter-dispute and records an action receipt: %s', async (_name, sameBody) => {
    const runtimeWallet = Wallet.createRandom();
    const towerWallet = Wallet.createRandom();
    const lookupKey = makeLookupKey('tower:last-resort:submit');
    const watchedEntityId = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const counterentity = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const starterInitialArguments = '0x1234';
    const starterCounterArguments = '0xabcd';
    const finalizerRightArguments = '0xbeef';
    const watchSeed = `0x${'ee'.repeat(32)}`;
    const finalProofbody = makeProofBody(watchSeed);
    const finalProofbodyHash = proofBodyHashOf(finalProofbody);
    const initialProofbodyHash = sameBody ? finalProofbodyHash : `0x${'cc'.repeat(32)}`;
    const starterCounterProofCommitment = keccak256(abiCoder.encode(
      ['uint256', 'bool', 'bytes32'],
      [2n, false, finalProofbodyHash],
    ));
    const disputeStartTimestamp = 90n;
    const initialArgumentsCommitment = keccak256(abiCoder.encode(
      ['bytes', 'bool', 'uint256'],
      [starterInitialArguments, true, disputeStartTimestamp],
    ));
    const counterArgumentsCommitment = keccak256(abiCoder.encode(
      ['bytes', 'bool', 'uint256'],
      [starterCounterArguments, true, disputeStartTimestamp],
    ));
    const disputeHash = encodeDisputeHash(
      1,
      true,
      true,
      100n,
      4n,
      6n,
      initialProofbodyHash,
      disputeStartTimestamp,
      starterInitialArguments,
      starterCounterArguments,
      starterCounterProofCommitment,
    );
    const queriedFromBlocks: number[] = [];
    const queriedToBlocks: number[] = [];
    const successfulLogRanges: Array<[number, number]> = [];
    let submittedFinalization: Record<string, unknown> | null = null;
    const tempRoot = join(process.cwd(), '.tmp-tests', `tower-last-resort-${Date.now()}`);
    tempRoots.push(tempRoot);
    await mkdir(tempRoot, { recursive: true });

    const store = createWatchtowerStore({
      towerId: 'tower-last-resort',
      dbPath: join(tempRoot, 'tower.level'),
      towerPrivateKey: towerWallet.privateKey,
    });

    const encryptedRemedy = await encryptTowerPayloadForWatchSeed(
      encodeTowerCounterDisputeRemedy({
        version: 1,
        type: 'counter_dispute_remedy',
        rpcUrl: 'http://127.0.0.1:8545',
        chainId: 31337,
        depositoryAddress: '0x1111111111111111111111111111111111111111',
        watchedEntityId,
        towerAddress: towerWallet.address.toLowerCase(),
        lastResortWindowSeconds: 8,
        appointmentSequence: 5,
        ownerAuthorizationHanko: '0xbeef',
        paymentSecrets: [],
	        latestProof: {
	          counterentity,
	          finalNonce: 2,
	          proposerIsLeft: false,
	          finalProofbody,
	          leftArguments: '0x',
	          rightArguments: finalizerRightArguments,
	          sig: '0xcafe',
	        },
      }),
      watchSeed,
    );

    const appointment: TowerAppointmentV1 = {
      type: 'tower_appointment',
      version: 1,
      towerMode: 'delayed_last_resort',
      lookupKey,
      slot: 0,
      bundle: {
        version: 1,
        runtimeId: runtimeWallet.address.toLowerCase(),
        lookupKey,
        height: 42,
        createdAt: 1_717_171_717_000,
        bundleHash: keccak256(toUtf8Bytes('bundle:last-resort')),
        iv: '0x1234',
        ciphertext: '0xabcd',
      },
      lastResortPayload: {
        triggerHint: 'chain:31337:acct:test',
        encryptedRemedy,
        watch: {
          rpcUrl: 'http://127.0.0.1:8545',
          chainId: 31337,
          depositoryAddress: '0x1111111111111111111111111111111111111111',
          watchedEntityId,
          counterentity,
        },
        actionKind: 'counter_dispute_only',
        appointmentSequence: 5,
        proofNonce: 2,
        proofBodyHash: finalProofbodyHash,
        responseMode: 'last_resort',
        lastResortWindowSeconds: 8,
      },
      ownerProof: {
        runtimeId: runtimeWallet.address.toLowerCase(),
        signedAt: Date.now(),
        signature: '0xdead',
      },
    };
    await store.upsertAppointment(appointment);

    let onChainCounter: { nonce: bigint; proposerIsLeft: boolean } | null = null;
    const onChainCounterBodyHash = finalProofbodyHash;
    let chainTimestamp = 95;
    let submissions = 0;
    const sweepOptions: Parameters<typeof runWatchtowerSweep>[1] = {
      towerPrivateKey: towerWallet.privateKey,
      providerFactory: () => ({
        // The active start is 49,900 blocks old. A fixed recent-log window
        // would lose the signed dynamic arguments even though the 365-day
        // Account clock still makes the dispute actionable.
        getBlockNumber: async () => 50_000,
        getBlock: async (blockTag) => ({ timestamp: Number(blockTag) < 100 ? 89 : chainTimestamp }),
        call: async () => `0x${'00'.repeat(32)}`,
        getLogs: async (filter) => {
          const fromBlock = Number(filter['fromBlock']);
          const toBlock = Number(filter['toBlock']);
          queriedFromBlocks.push(fromBlock);
          queriedToBlocks.push(toBlock);
          if (toBlock - fromBlock + 1 > 5_000) {
            throw new Error('provider block range limit exceeded');
          }
          successfulLogRanges.push([fromBlock, toBlock]);
          if (fromBlock > 100 || toBlock < 100) return [];
          const event = disputeStartedInterface.encodeEventLog(
            disputeStartedInterface.getEvent('DisputeStarted'),
            [
              watchedEntityId,
              counterentity,
              1n,
              true,
              initialProofbodyHash,
              watchSeed,
              starterInitialArguments,
              starterCounterArguments,
              starterCounterProofCommitment,
              100n,
              disputeStartTimestamp,
              4,
              6,
              '0x',
            ],
          );
          return [{ topics: event.topics, data: event.data }];
        },
      }),
      contractFactory: () => ({
        entityRegistry: async () => `0x${'73'.repeat(20)}`,
        accountKey: async () => '0xacc1',
        _accounts: async () => ({
          nonce: 1n,
          // The contract rewrites disputeHash when it records a counter.
          disputeHash: onChainCounter
            ? encodeDisputeHash(
                1, true, true, 100n, 4n, 6n, initialProofbodyHash, disputeStartTimestamp,
                starterInitialArguments, starterCounterArguments, starterCounterProofCommitment,
                onChainCounter.nonce, onChainCounterBodyHash, onChainCounter.proposerIsLeft,
              )
            : disputeHash,
          disputeTimeout: 100n,
          disputeStartTimestamp,
          leftResponseSeconds: 4n,
          rightResponseSeconds: 6n,
          disputeInitialProofbodyHash: initialProofbodyHash,
          disputeInitialProposerIsLeft: true,
          disputeCounterNonce: onChainCounter?.nonce ?? 0n,
          disputeCounterProofbodyHash: onChainCounter ? onChainCounterBodyHash : `0x${'00'.repeat(32)}`,
          disputeCounterProposerIsLeft: onChainCounter?.proposerIsLeft ?? false,
          starterInitialArgumentsCommitment: initialArgumentsCommitment,
          starterCounterArgumentsCommitment: counterArgumentsCommitment,
          starterCounterProofCommitment,
          disputeStartedByLeft: true,
        }),
        watchtowerCounterDispute: async (_entityId, finalization) => {
          submittedFinalization = finalization as unknown as Record<string, unknown>;
          submissions += 1;
          onChainCounter = {
            nonce: BigInt(submittedFinalization['finalNonce'] as bigint),
            proposerIsLeft: Boolean(submittedFinalization['proposerIsLeft']),
          };
          return {
            hash: '0xtxhash',
            wait: async () => ({ blockNumber: 96 }),
          };
        },
      }),
    };
    const result = await runWatchtowerSweep(store, sweepOptions);

    expect(result).toEqual({
      scanned: 1,
      submitted: 1,
      skipped: 0,
      errors: 0,
    });
    // The chain now holds this counter. Re-sending it was an on-chain no-op
    // the tower paid gas for on every 30 s sweep until the deadline.
    expect(await runWatchtowerSweep(store, sweepOptions)).toEqual({
      scanned: 1,
      submitted: 0,
      skipped: 1,
      errors: 0,
    });
    expect(submissions).toBe(1);

    const receipts = await store.listActionReceipts(lookupKey);
    expect(receipts.map(receipt => receipt.status)).toEqual(['skipped', 'submitted']);
    expect(receipts[1]?.txHash).toBe('0xtxhash');
    expect(queriedFromBlocks.length).toBeGreaterThan(successfulLogRanges.length);
    expect(Math.max(...successfulLogRanges.map(([from, to]) => to - from + 1))).toBeLessThanOrEqual(5_000);
    expect(successfulLogRanges.some(([from, to]) => from <= 100 && to >= 100)).toBe(true);
    expect(submittedFinalization?.['starterArguments']).toBe(sameBody ? starterInitialArguments : starterCounterArguments);
    expect(submittedFinalization?.['otherArguments']).toBe(finalizerRightArguments);

    // Registration cannot be reused to execute during the owner's three seconds.
    for (chainTimestamp of [100, 102]) {
      expect(await runWatchtowerSweep(store, sweepOptions)).toEqual({
        scanned: 1, submitted: 0, skipped: 1, errors: 0,
      });
    }
    expect(submissions).toBe(1);
    chainTimestamp = 103;
    expect(await runWatchtowerSweep(store, sweepOptions)).toEqual({
      scanned: 1, submitted: 1, skipped: 0, errors: 0,
    });
    expect(submissions).toBe(2);
  });

  test('skips when the dispute is inactive', async () => {
    const runtimeWallet = Wallet.createRandom();
    const towerWallet = Wallet.createRandom();
    const lookupKey = makeLookupKey('tower:last-resort:skip');
    const tempRoot = join(process.cwd(), '.tmp-tests', `tower-last-resort-skip-${Date.now()}`);
    tempRoots.push(tempRoot);
    await mkdir(tempRoot, { recursive: true });

    const store = createWatchtowerStore({
      towerId: 'tower-last-resort-skip',
      dbPath: join(tempRoot, 'tower.level'),
      towerPrivateKey: towerWallet.privateKey,
    });
    const watchSeed = `0x${'ee'.repeat(32)}`;
    const encryptedRemedy = await encryptTowerPayloadForWatchSeed(
      encodeTowerCounterDisputeRemedy({
        version: 1,
        type: 'counter_dispute_remedy',
        rpcUrl: 'http://127.0.0.1:8545',
        chainId: 31337,
        depositoryAddress: '0x1111111111111111111111111111111111111111',
        watchedEntityId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        towerAddress: towerWallet.address.toLowerCase(),
        lastResortWindowSeconds: 8,
        appointmentSequence: 9,
        ownerAuthorizationHanko: '0xbeef',
        paymentSecrets: [],
        latestProof: {
          counterentity: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          finalNonce: 2,
          proposerIsLeft: false,
          finalProofbody: makeProofBody(watchSeed),
          leftArguments: '0x',
          rightArguments: '0x',
          sig: '0xcafe',
        },
      }),
      watchSeed,
    );

    await store.upsertAppointment({
      type: 'tower_appointment',
      version: 1,
      towerMode: 'delayed_last_resort',
      lookupKey,
      slot: 0,
      bundle: {
        version: 1,
        runtimeId: runtimeWallet.address.toLowerCase(),
        lookupKey,
        height: 7,
        createdAt: 1_717_171_718_000,
        bundleHash: keccak256(toUtf8Bytes('bundle:skip')),
        iv: '0x1234',
        ciphertext: '0xabcd',
      },
      lastResortPayload: {
        triggerHint: 'chain:31337:acct:skip',
        encryptedRemedy,
        watch: {
          rpcUrl: 'http://127.0.0.1:8545',
          chainId: 31337,
          depositoryAddress: '0x1111111111111111111111111111111111111111',
          watchedEntityId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          counterentity: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        },
        actionKind: 'counter_dispute_only',
        appointmentSequence: 9,
        proofNonce: 2,
        proofBodyHash: '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        responseMode: 'last_resort',
        lastResortWindowSeconds: 8,
      },
      ownerProof: {
        runtimeId: runtimeWallet.address.toLowerCase(),
        signedAt: Date.now(),
        signature: '0xdead',
      },
    });

    const sweepOptions: Parameters<typeof runWatchtowerSweep>[1] = {
      towerPrivateKey: towerWallet.privateKey,
      providerFactory: () => ({
        getBlockNumber: async () => 10,
        getBlock: async () => ({ timestamp: 10 }),
        getLogs: async () => [],
      }),
      contractFactory: () => ({
        accountKey: async () => '0xacc2',
        _accounts: async () => ({
          nonce: 1n,
          disputeHash: `0x${'00'.repeat(32)}`,
          disputeTimeout: 100n,
          disputeStartTimestamp: 1n,
          leftResponseSeconds: 4n,
          rightResponseSeconds: 6n,
          disputeInitialProofbodyHash: `0x${'88'.repeat(32)}`,
          disputeInitialProposerIsLeft: true,
          disputeCounterNonce: 0n,
          disputeCounterProofbodyHash: `0x${'00'.repeat(32)}`,
          disputeCounterProposerIsLeft: false,
          starterInitialArgumentsCommitment: `0x${'77'.repeat(32)}`,
          starterCounterArgumentsCommitment: `0x${'66'.repeat(32)}`,
          starterCounterProofCommitment: emptyCounterProofCommitment,
          disputeStartedByLeft: true,
        }),
        watchtowerCounterDispute: async () => {
          throw new Error('should not be called');
        },
      }),
    };
    const result = await runWatchtowerSweep(store, sweepOptions);

    expect(result).toEqual({
      scanned: 1,
      submitted: 0,
      skipped: 1,
      errors: 0,
    });
    // Sweeps run every 30 s; an unchanged skip used to append a receipt each
    // time and keep it 365 days.
    await runWatchtowerSweep(store, sweepOptions);

    const receipts = await store.listActionReceipts(lookupKey);
    expect(receipts.length).toBe(1);
    expect(receipts[0]?.status).toBe('skipped');
  });

  test('rejects appointment RPC URLs outside the tower allowlist during sweep', async () => {
    const runtimeWallet = Wallet.createRandom();
    const towerWallet = Wallet.createRandom();
    const lookupKey = makeLookupKey('tower:last-resort:ssrf');
    const tempRoot = join(process.cwd(), '.tmp-tests', `tower-last-resort-ssrf-${Date.now()}`);
    tempRoots.push(tempRoot);
    await mkdir(tempRoot, { recursive: true });

    const store = createWatchtowerStore({
      towerId: 'tower-last-resort-ssrf',
      dbPath: join(tempRoot, 'tower.level'),
      towerPrivateKey: towerWallet.privateKey,
    });
    const watchSeed = `0x${'ee'.repeat(32)}`;
    const encryptedRemedy = await encryptTowerPayloadForWatchSeed(
      encodeTowerCounterDisputeRemedy({
        version: 1,
        type: 'counter_dispute_remedy',
        rpcUrl: 'http://169.254.169.254/latest/meta-data',
        chainId: 31337,
        depositoryAddress: '0x1111111111111111111111111111111111111111',
        watchedEntityId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        towerAddress: towerWallet.address.toLowerCase(),
        lastResortWindowSeconds: 8,
        appointmentSequence: 10,
        ownerAuthorizationHanko: '0xbeef',
        paymentSecrets: [],
        latestProof: {
          counterentity: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          finalNonce: 2,
          proposerIsLeft: false,
          finalProofbody: makeProofBody(watchSeed),
          leftArguments: '0x',
          rightArguments: '0x',
          sig: '0xcafe',
        },
      }),
      watchSeed,
    );

    await store.upsertAppointment({
      type: 'tower_appointment',
      version: 1,
      towerMode: 'delayed_last_resort',
      lookupKey,
      slot: 0,
      bundle: {
        version: 1,
        runtimeId: runtimeWallet.address.toLowerCase(),
        lookupKey,
        height: 8,
        createdAt: 1_717_171_719_000,
        bundleHash: keccak256(toUtf8Bytes('bundle:ssrf')),
        iv: '0x1234',
        ciphertext: '0xabcd',
      },
      lastResortPayload: {
        triggerHint: 'chain:31337:acct:ssrf',
        encryptedRemedy,
        watch: {
          rpcUrl: 'http://169.254.169.254/latest/meta-data',
          chainId: 31337,
          depositoryAddress: '0x1111111111111111111111111111111111111111',
          watchedEntityId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          counterentity: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        },
        actionKind: 'counter_dispute_only',
        appointmentSequence: 10,
        proofNonce: 2,
        proofBodyHash: '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        responseMode: 'last_resort',
        lastResortWindowSeconds: 8,
      },
      ownerProof: {
        runtimeId: runtimeWallet.address.toLowerCase(),
        signedAt: Date.now(),
        signature: '0xdead',
      },
    });

    const result = await runWatchtowerSweep(store, {
      towerPrivateKey: towerWallet.privateKey,
      allowedRpcUrls: ['http://127.0.0.1:8545/'],
    });

    expect(result).toEqual({
      scanned: 1,
      submitted: 0,
      skipped: 0,
      errors: 1,
    });
    const receipts = await store.listActionReceipts(lookupKey);
    expect(receipts[0]?.status).toBe('error');
    expect(receipts[0]?.error).toContain('WATCHTOWER_RPC_URL_NOT_ALLOWED');
  });

  test('rejects stale last-resort appointment metadata after breach reveal before tx', async () => {
    const runtimeWallet = Wallet.createRandom();
    const towerWallet = Wallet.createRandom();
    const lookupKey = makeLookupKey('tower:last-resort:mismatch');
    const tempRoot = join(process.cwd(), '.tmp-tests', `tower-last-resort-mismatch-${Date.now()}`);
    tempRoots.push(tempRoot);
    await mkdir(tempRoot, { recursive: true });

    const store = createWatchtowerStore({
      towerId: 'tower-last-resort-mismatch',
      dbPath: join(tempRoot, 'tower.level'),
      towerPrivateKey: towerWallet.privateKey,
    });

    const watchSeed = `0x${'ef'.repeat(32)}`;
    const remedyProofbody = makeProofBody(watchSeed);
    const encryptedRemedy = await encryptTowerPayloadForWatchSeed(
      encodeTowerCounterDisputeRemedy({
        version: 1,
        type: 'counter_dispute_remedy',
        rpcUrl: 'http://127.0.0.1:8545',
        chainId: 31337,
        depositoryAddress: '0x1111111111111111111111111111111111111111',
        watchedEntityId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        towerAddress: towerWallet.address.toLowerCase(),
        lastResortWindowSeconds: 8,
        appointmentSequence: 12,
        ownerAuthorizationHanko: '0xbeef',
        paymentSecrets: [],
        latestProof: {
          counterentity: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          finalNonce: 6,
          proposerIsLeft: false,
          finalProofbody: remedyProofbody,
          leftArguments: '0x',
          rightArguments: '0x',
          sig: '0xcafe',
        },
      }),
      watchSeed,
    );
    const initialProofbodyHash = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
    const disputeStartTimestamp = 90n;
    const emptyArgumentsCommitment = keccak256(abiCoder.encode(
      ['bytes', 'bool', 'uint256'],
      ['0x', true, disputeStartTimestamp],
    ));
    const disputeHash = encodeDisputeHash(
      1,
      true,
      true,
      100n,
      4n,
      6n,
      initialProofbodyHash,
      disputeStartTimestamp,
      '0x',
      '0x',
    );

    await store.upsertAppointment({
      type: 'tower_appointment',
      version: 1,
      towerMode: 'delayed_last_resort',
      lookupKey,
      slot: 0,
      bundle: {
        version: 1,
        runtimeId: runtimeWallet.address.toLowerCase(),
        lookupKey,
        height: 9,
        createdAt: 1_717_171_720_000,
        bundleHash: keccak256(toUtf8Bytes('bundle:mismatch')),
        iv: '0x1234',
        ciphertext: '0xabcd',
      },
      lastResortPayload: {
        triggerHint: 'chain:31337:acct:mismatch',
        encryptedRemedy,
        watch: {
          rpcUrl: 'http://127.0.0.1:8545',
          chainId: 31337,
          depositoryAddress: '0x1111111111111111111111111111111111111111',
          watchedEntityId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          counterentity: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        },
        actionKind: 'counter_dispute_only',
        appointmentSequence: 11,
        proofNonce: 6,
        proofBodyHash: '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        responseMode: 'last_resort',
        lastResortWindowSeconds: 8,
      },
      ownerProof: {
        runtimeId: runtimeWallet.address.toLowerCase(),
        signedAt: Date.now(),
        signature: '0xdead',
      },
    });

    const result = await runWatchtowerSweep(store, {
      towerPrivateKey: towerWallet.privateKey,
      providerFactory: () => ({
        getBlockNumber: async () => 95,
        getBlock: async () => ({ timestamp: 95 }),
        getLogs: async () => {
          const event = disputeStartedInterface.encodeEventLog(
            disputeStartedInterface.getEvent('DisputeStarted'),
            [
              '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              1n,
              true,
              initialProofbodyHash,
              watchSeed,
              '0x',
              '0x',
              emptyCounterProofCommitment,
              100n,
              disputeStartTimestamp,
              4,
              6,
              '0x',
            ],
          );
          return [{ topics: event.topics, data: event.data }];
        },
      }),
      contractFactory: () => ({
        accountKey: async () => '0xacc3',
        _accounts: async () => ({
          nonce: 1n,
          disputeHash,
          disputeTimeout: 100n,
          disputeStartTimestamp,
          leftResponseSeconds: 4n,
          rightResponseSeconds: 6n,
          disputeInitialProofbodyHash: initialProofbodyHash,
          disputeInitialProposerIsLeft: true,
          disputeCounterNonce: 0n,
          disputeCounterProofbodyHash: `0x${'00'.repeat(32)}`,
          disputeCounterProposerIsLeft: false,
          starterInitialArgumentsCommitment: emptyArgumentsCommitment,
          starterCounterArgumentsCommitment: emptyArgumentsCommitment,
          starterCounterProofCommitment: emptyCounterProofCommitment,
          disputeStartedByLeft: true,
        }),
        watchtowerCounterDispute: async () => {
          throw new Error('tx must not be submitted');
        },
      }),
    });

    expect(result).toEqual({
      scanned: 1,
      submitted: 0,
      skipped: 0,
      errors: 1,
    });
    const receipts = await store.listActionReceipts(lookupKey);
    expect(receipts[0]?.status).toBe('error');
    expect(receipts[0]?.error).toContain('WATCHTOWER_APPOINTMENT_SEQUENCE_MISMATCH');
  });

  test('selects latest last-resort appointment by appointment sequence before bundle height', async () => {
    const runtimeWallet = Wallet.createRandom();
    const lookupKey = makeLookupKey('tower:last-resort:sequence-order');
    const tempRoot = join(process.cwd(), '.tmp-tests', `tower-last-resort-sequence-${Date.now()}`);
    tempRoots.push(tempRoot);
    await mkdir(tempRoot, { recursive: true });

    const store = createWatchtowerStore({
      towerId: 'tower-last-resort-sequence',
      dbPath: join(tempRoot, 'tower.level'),
    });
    const baseAppointment = await sequenceAppointment(lookupKey, runtimeWallet.address.toLowerCase());

    await store.upsertAppointment({
      ...baseAppointment,
      bundle: {
        ...baseAppointment.bundle,
        height: 999,
        bundleHash: keccak256(toUtf8Bytes('bundle:sequence:old-high-height')),
      },
      lastResortPayload: {
        ...baseAppointment.lastResortPayload,
        appointmentSequence: 3,
        proofNonce: 3,
      },
    });
    await store.upsertAppointment({
      ...baseAppointment,
      // Keep both candidates: same-slot replacement would not test selection.
      slot: 1,
      bundle: {
        ...baseAppointment.bundle,
        height: 11,
        bundleHash: keccak256(toUtf8Bytes('bundle:sequence:new-sequence')),
      },
      lastResortPayload: {
        ...baseAppointment.lastResortPayload,
        appointmentSequence: 5,
        proofNonce: 5,
      },
    });

    const [latest] = await store.listLatestLastResortAppointments();
    expect(latest?.lastResortPayload.appointmentSequence).toBe(5);
    expect(latest?.bundle.height).toBe(11);
  });

  test('refuses a record the stored reader rejects, so one request cannot stop every counter-dispute', async () => {
    const runtimeWallet = Wallet.createRandom();
    const lookupKey = makeLookupKey('tower:last-resort:poison-record');
    const tempRoot = join(process.cwd(), '.tmp-tests', `tower-last-resort-poison-${Date.now()}`);
    tempRoots.push(tempRoot);
    await mkdir(tempRoot, { recursive: true });
    const store = createWatchtowerStore({
      towerId: 'tower-last-resort-poison',
      dbPath: join(tempRoot, 'tower.level'),
    });
    const appointment = await sequenceAppointment(lookupKey, runtimeWallet.address.toLowerCase());
    await store.upsertAppointment(appointment);

    // The appointment checks let these through; the stored reader refused them
    // later, inside the sweep listing, before any counter-dispute was sent.
    await expect(store.upsertAppointment({
      ...appointment,
      slot: 1,
      bundle: { ...appointment.bundle, kind: 'x' } as unknown as TowerAppointmentV1['bundle'],
    })).rejects.toThrow('TOWER_STORED_BUNDLE_KIND_INVALID');
    await expect(store.upsertAppointment({
      ...appointment,
      slot: 1,
      bundle: { ...appointment.bundle, height: 1e300 },
    })).rejects.toThrow(/TOWER_STORED_\w+_HEIGHT_INVALID/);

    const [latest] = await store.listLatestLastResortAppointments();
    expect(latest?.lastResortPayload.appointmentSequence).toBe(4);
  });
});

/** One live dispute the tower must answer: every chain read succeeds unless told to hang. */
const activeDisputeScenario = async (towerWallet: { address: string }, lookupKey: string, runtimeId: string) => {
  const watchedEntityId = `0x${'aa'.repeat(32)}`;
  const counterentity = `0x${'bb'.repeat(32)}`;
  const initialProofbodyHash = `0x${'cc'.repeat(32)}`;
  const watchSeed = `0x${'ee'.repeat(32)}`;
  const finalProofbody = makeProofBody(watchSeed);
  const disputeStartTimestamp = 90n;
  const emptyArguments = keccak256(abiCoder.encode(['bytes', 'bool', 'uint256'], ['0x', true, disputeStartTimestamp]));
  const encryptedRemedy = await encryptTowerPayloadForWatchSeed(encodeTowerCounterDisputeRemedy({
    version: 1,
    type: 'counter_dispute_remedy',
    rpcUrl: 'http://127.0.0.1:8545',
    chainId: 31337,
    depositoryAddress: `0x${'11'.repeat(20)}`,
    watchedEntityId,
    towerAddress: towerWallet.address.toLowerCase(),
    lastResortWindowSeconds: 8,
    appointmentSequence: 5,
    ownerAuthorizationHanko: '0xbeef',
    paymentSecrets: [],
    latestProof: {
      counterentity, finalNonce: 2, proposerIsLeft: false, finalProofbody,
      leftArguments: '0x', rightArguments: '0x', sig: '0xcafe',
    },
  }), watchSeed);
  const appointment: TowerAppointmentV1 = {
    type: 'tower_appointment',
    version: 1,
    towerMode: 'delayed_last_resort',
    lookupKey,
    slot: 0,
    bundle: {
      version: 1, runtimeId, lookupKey, height: 1, createdAt: 1_717_171_722_000,
      bundleHash: keccak256(toUtf8Bytes('bundle:timeouts')), iv: '0x1234', ciphertext: '0xabcd',
    },
    lastResortPayload: {
      triggerHint: 'chain:31337:acct:timeouts',
      encryptedRemedy,
      watch: {
        rpcUrl: 'http://127.0.0.1:8545',
        chainId: 31337,
        depositoryAddress: `0x${'11'.repeat(20)}`,
        watchedEntityId,
        counterentity,
      },
      actionKind: 'counter_dispute_only',
      appointmentSequence: 5,
      proofNonce: 2,
      proofBodyHash: proofBodyHashOf(finalProofbody),
      responseMode: 'last_resort',
      lastResortWindowSeconds: 8,
    },
    ownerProof: { runtimeId, signedAt: Date.now(), signature: '0xdead' },
  };
  const account = {
    nonce: 1n,
    disputeHash: encodeDisputeHash(1, true, true, 100n, 4n, 6n, initialProofbodyHash, disputeStartTimestamp, '0x', '0x'),
    disputeTimeout: 100n,
    disputeStartTimestamp,
    leftResponseSeconds: 4n,
    rightResponseSeconds: 6n,
    disputeInitialProofbodyHash: initialProofbodyHash,
    disputeInitialProposerIsLeft: true,
    disputeCounterNonce: 0n,
    disputeCounterProofbodyHash: `0x${'00'.repeat(32)}`,
    disputeCounterProposerIsLeft: false,
    starterInitialArgumentsCommitment: emptyArguments,
    starterCounterArgumentsCommitment: emptyArguments,
    starterCounterProofCommitment: emptyCounterProofCommitment,
    disputeStartedByLeft: true,
  };
  const disputeLog = disputeStartedInterface.encodeEventLog(disputeStartedInterface.getEvent('DisputeStarted'), [
    watchedEntityId, counterentity, 1n, true, initialProofbodyHash, watchSeed, '0x', '0x',
    emptyCounterProofCommitment, 100n, disputeStartTimestamp, 4, 6, '0x',
  ]);
  return { appointment, account, disputeLog };
};

test('tower time begins in the second half of each phase, subject to the signed delegation', () => {
  const account = {
    disputeStartTimestamp: 91n, disputeTimeout: 100n, disputeStartedByLeft: true,
    leftResponseSeconds: 4n, rightResponseSeconds: 5n,
  };
  const open = (now: bigint, delegated = 9n, reveal = 0n) =>
    watchtowerCounterWindowOpen(account, now, delegated, reveal);
  expect(open(95n)).toBe(false);
  expect(open(96n)).toBe(true);
  expect(open(98n, 1n)).toBe(false);
  expect(open(99n, 1n)).toBe(true);
  expect(open(100n)).toBe(false);
  expect(open(102n)).toBe(false);
  expect(open(103n)).toBe(true);
  expect(open(103n, 1n)).toBe(false);
  expect(open(104n, 1n)).toBe(true);
  expect(open(103n, 9n, 99n)).toBe(false);
  expect(open(104n, 9n, 99n)).toBe(true);
  expect(open(113n, 9n, 110n)).toBe(false);
  expect(open(114n, 9n, 110n)).toBe(true);
  expect(open(120n, 10n)).toBe(false);
  expect(open(120n, 0n)).toBe(false);
  const rightStarter = { ...account, disputeStartedByLeft: false };
  expect(watchtowerCounterWindowOpen(rightStarter, 101n, 9n)).toBe(false);
  expect(watchtowerCounterWindowOpen(rightStarter, 102n, 9n)).toBe(true);
  const oneSecond = { ...account, rightResponseSeconds: 1n, leftResponseSeconds: 8n };
  expect(watchtowerCounterWindowOpen(oneSecond, 100n, 9n)).toBe(false);
  expect(watchtowerCounterWindowOpen(oneSecond, 101n, 9n)).toBe(true);
  const noResponse = { ...account, rightResponseSeconds: 0n, leftResponseSeconds: 9n };
  expect(watchtowerCounterWindowOpen(noResponse, 100n, 9n)).toBe(true);
});

test('a chain call that never answers fails its appointment instead of stalling the sweep', async () => {
  const towerWallet = Wallet.createRandom();
  const lookupKey = makeLookupKey('tower:last-resort:rpc-timeouts');
  const tempRoot = join(process.cwd(), '.tmp-tests', `tower-last-resort-timeouts-${Date.now()}`);
  tempRoots.push(tempRoot);
  await mkdir(tempRoot, { recursive: true });
  const store = createWatchtowerStore({ dbPath: join(tempRoot, 'tower.level'), towerPrivateKey: towerWallet.privateKey });
  const scenario = await activeDisputeScenario(towerWallet, lookupKey, Wallet.createRandom().address.toLowerCase());
  await store.upsertAppointment(scenario.appointment);
  const latestBlock = 95;
  const never = (): Promise<never> => new Promise<never>(() => {});

  const sweepWithHang = (hang: string) => runWatchtowerSweep(store, {
    towerPrivateKey: towerWallet.privateKey,
    rpcTimeoutMs: 20,
    providerFactory: () => ({
      getBlockNumber: () => hang === 'block-number' ? never() : Promise.resolve(latestBlock),
      getBlock: (blockTag: string | number) => {
        const isLatest = Number(blockTag) === latestBlock;
        if ((hang === 'block-timestamp' && isLatest) || (hang === 'block-search' && !isLatest)) return never();
        return Promise.resolve({ timestamp: 95 });
      },
      getLogs: async () => [{ topics: scenario.disputeLog.topics, data: scenario.disputeLog.data }],
      call: () => hang === 'revocation' ? never() : Promise.resolve(`0x${'00'.repeat(32)}`),
    }),
    contractFactory: () => ({
      entityRegistry: async () => `0x${'73'.repeat(20)}`,
      _accounts: () => hang === 'account' ? never() : Promise.resolve(scenario.account),
      watchtowerCounterDispute: () => hang === 'send' ? never() : Promise.resolve({ hash: '0xsent' }),
    }),
  });

  for (const [hang, label] of [
    ['account', 'WATCHTOWER_ACCOUNT_READ_TIMEOUT:20'],
    ['block-number', 'WATCHTOWER_BLOCK_NUMBER_TIMEOUT:20'],
    ['block-timestamp', 'WATCHTOWER_BLOCK_TIMESTAMP_TIMEOUT:20'],
    ['block-search', 'WATCHTOWER_BLOCK_SEARCH:'],
    // An unread revocation is no permission: the appointment may be void, and a published secret cannot be taken back.
    ['revocation', 'WATCHTOWER_MIN_SEQUENCE_READ_TIMEOUT:20'],
    ['send', 'WATCHTOWER_COUNTER_DISPUTE_SEND_TIMEOUT:20'],
  ] as const) {
    expect(await sweepWithHang(hang)).toEqual({ scanned: 1, submitted: 0, skipped: 0, errors: 1 });
    const [latest] = await store.listActionReceipts(lookupKey);
    expect(latest?.status).toBe('error');
    expect(latest?.error).toContain(label);
  }
  // The same fixture without a hang reaches the chain write.
  expect(await sweepWithHang('none')).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
  await store.close();
}, 5_000);

const runRevealPair = async (
  mode: 'contiguous' | 'foreign' | 'timeout' | 'shared' | 'foreign-shared' | 'foreign-direct' | 'foreign-gap'
    | 'opaque' | 'backlog',
) => {
  const towerWallet = Wallet.createRandom();
  const tempRoot = join(process.cwd(), '.tmp-tests', `tower-last-resort-batch-nonce-${Date.now()}`);
  tempRoots.push(tempRoot);
  await mkdir(tempRoot, { recursive: true });
  const store = createWatchtowerStore({ dbPath: join(tempRoot, 'tower.level'), towerPrivateKey: towerWallet.privateKey });

  const evaluatorAddress = `0x${'55'.repeat(20)}`;
  const depositoryAddress = `0x${'11'.repeat(20)}`;
  const registryAddress = `0x${'73'.repeat(20)}`;
  const watchedEntityId = `0x${'aa'.repeat(32)}`;
  const watchSeed = `0x${'ee'.repeat(32)}`;
  const disputeStartTimestamp = 100n;
  const deadline = mode === 'backlog' ? 107n : 500n;
  const deltaBatchParam = ParamType.from(BATCH_ABI);
  const depositoryInterface = Depository__factory.createInterface();

  const makeRevealAppointment = async (label: string, counterentity: string, secretBytes: [string, string]) => {
    const lookupKey = makeLookupKey(label);
    const hashlocks = [hashHtlcSecret(secretBytes[0]), hashHtlcSecret(secretBytes[1])];
    const encodedBatch = abiCoder.encode([deltaBatchParam], [{
      payment: hashlocks.map(hash => ({
        deltaIndex: 0n,
        amount: { negative: false, magnitude: 10n },
        revealedUntilTimestamp: deadline,
        hash,
      })),
      swap: [],
      pull: [],
      loans: [],
    }]);
    const finalProofbody: Record<string, unknown> = {
      watchSeed,
      leftResponseSeconds: 4n,
      rightResponseSeconds: 6n,
      offdeltas: [-1n],
      tokenIds: [1n],
      transformers: [{
        transformerAddress: evaluatorAddress,
        encodedBatch,
        allowances: [{ deltaIndex: 0n, rightAllowance: 20n, leftAllowance: 20n }],
      }],
    };
    const encryptedRemedy = await encryptTowerPayloadForWatchSeed(
      encodeTowerCounterDisputeRemedy({
        version: 1,
        type: 'counter_dispute_remedy',
        rpcUrl: 'http://127.0.0.1:8545',
        chainId: 31337,
        depositoryAddress,
        watchedEntityId,
        towerAddress: towerWallet.address.toLowerCase(),
        lastResortWindowSeconds: 8,
        appointmentSequence: 1,
        ownerAuthorizationHanko: '0xbeef',
        paymentSecrets: secretBytes,
        latestProof: {
          counterentity,
          finalNonce: 2,
          proposerIsLeft: false,
          finalProofbody,
          leftArguments: '0x',
          rightArguments: '0x',
          sig: '0xcafe',
        },
      }),
      watchSeed,
    );
    const initialProofbody = makeProofBody(watchSeed, [0n]);
    const initialProofbodyHash = proofBodyHashOf(initialProofbody);
    const emptyArguments = keccak256(abiCoder.encode(['bytes', 'bool', 'uint256'], ['0x', true, disputeStartTimestamp]));
    const appointment: TowerAppointmentV1 = {
      type: 'tower_appointment',
      version: 1,
      towerMode: 'delayed_last_resort',
      lookupKey,
      slot: 0,
      runtimeId: Wallet.createRandom().address.toLowerCase(),
      bundle: {
        version: 1,
        runtimeId: Wallet.createRandom().address.toLowerCase(),
        lookupKey,
        height: 1,
        createdAt: 1_717_171_730_000,
        bundleHash: keccak256(toUtf8Bytes(`bundle:${label}`)),
        iv: '0x1234',
        ciphertext: '0xabcd',
      },
      lastResortPayload: {
        triggerHint: `chain:31337:acct:${label}`,
        encryptedRemedy,
        watch: {
          rpcUrl: 'http://127.0.0.1:8545',
          chainId: 31337,
          depositoryAddress,
          watchedEntityId,
          counterentity,
        },
        actionKind: 'counter_dispute_only',
        appointmentSequence: 1,
        proofNonce: 2,
        proofBodyHash: proofBodyHashOf(finalProofbody),
        responseMode: 'last_resort',
        lastResortWindowSeconds: 8,
      },
      ownerProof: { runtimeId: Wallet.createRandom().address.toLowerCase(), signedAt: Date.now(), signature: '0xdead' },
    };
    const account = {
      nonce: 1n,
      disputeHash: encodeDisputeHash(1, true, true, 100n, 4n, 6n, initialProofbodyHash, disputeStartTimestamp, '0x', '0x'),
      disputeTimeout: 100n,
      disputeStartTimestamp,
      leftResponseSeconds: 4n,
      rightResponseSeconds: 6n,
      disputeInitialProofbodyHash: initialProofbodyHash,
      disputeInitialProposerIsLeft: true,
      disputeCounterNonce: 0n,
      disputeCounterProofbodyHash: `0x${'00'.repeat(32)}`,
      disputeCounterProposerIsLeft: false,
      starterInitialArgumentsCommitment: emptyArguments,
      starterCounterArgumentsCommitment: emptyArguments,
      starterCounterProofCommitment: emptyCounterProofCommitment,
      disputeStartedByLeft: true,
    };
    const disputeLog = disputeStartedInterface.encodeEventLog(disputeStartedInterface.getEvent('DisputeStarted'), [
      watchedEntityId, counterentity, 1n, true, initialProofbodyHash, watchSeed, '0x', '0x',
      emptyCounterProofCommitment, 100n, disputeStartTimestamp, 4, 6, '0x',
    ]);
    return { appointment, account, disputeLog };
  };

  const scenarioA = await makeRevealAppointment('appt-a', `0x${'bb'.repeat(32)}`, [`0x${'01'.repeat(32)}`, `0x${'02'.repeat(32)}`]);
  const shared = `0x${'01'.repeat(32)}`;
  const scenarioB = await makeRevealAppointment('appt-b', `0x${'cc'.repeat(32)}`, [
    (mode === 'shared' || mode.startsWith('foreign-')) ? shared : `0x${'03'.repeat(32)}`, `0x${'04'.repeat(32)}`,
  ]);
  await store.upsertAppointment(scenarioA.appointment);
  await store.upsertAppointment(scenarioB.appointment);

  let probes = 0;
  if (mode === 'backlog') {
    const { lookupKey, bundle, lastResortPayload } = scenarioA.appointment;
    for (let i = 0; i < 33; i++) {
      await store.appendActionReceipt({
        id: `old-${i}`, lookupKey, runtimeId: bundle.runtimeId, towerMode: 'delayed_last_resort',
        actionKind: 'payment_reveal', triggerHint: lastResortPayload!.triggerHint, appointmentSequence: 1,
        txHash: `0x${(1000 + i).toString(16).padStart(64, '0')}`, status: 'pending', createdAt: 100,
        payloadDigest: [5, 6].map(n => `0x${String(n).padStart(64, '0')}`).join(','),
      });
    }
  }
  const submittedNonces: bigint[] = [];
  const directSecrets: string[] = [];
  const pendingTxs = new Map<string, { input: string }>();
  let nextTxIdx = 1;
  const accountByKey = new Map<string, unknown>([
    [solidityPacked(['bytes32', 'bytes32'], [watchedEntityId, `0x${'bb'.repeat(32)}`]).toLowerCase(), scenarioA],
    [solidityPacked(['bytes32', 'bytes32'], [watchedEntityId, `0x${'cc'.repeat(32)}`]).toLowerCase(), scenarioB],
  ]);

  const sweepResult = await runWatchtowerSweep(store, {
    towerPrivateKey: towerWallet.privateKey,
    ...(mode === 'backlog' ? { lookupKey: scenarioB.appointment.lookupKey } : {}),
    rpcTimeoutMs: mode === 'backlog' ? 2_000 : 500,
    txWaitTimeoutMs: 50,
    providerFactory: () => ({
      getBlockNumber: async () => 95,
      getBlock: async () => ({ timestamp: 105 }),
      getLogs: async (filter: { topics?: Array<string | null> }) => {
        const counterTopic = String(filter.topics?.[2] ?? '').toLowerCase();
        const scenario = counterTopic === `0x${'bb'.repeat(32)}` ? scenarioA : scenarioB;
        return [{ topics: scenario.disputeLog.topics, data: scenario.disputeLog.data }];
      },
      call: async () => `0x${'00'.repeat(32)}`,
      send: async (method: string, params: unknown[]) => {
        if (method === 'eth_getTransactionReceipt') {
          if (mode === 'backlog') {
            probes++;
            if (probes <= 16) return { blockNumber: '0x5e', status: probes === 1 ? '0x0' : '0x1' };
            return new Promise<never>(() => {});
          }
          if (mode === 'timeout' && pendingTxs.has(String(params[0]))) return new Promise<never>(() => {});
          return null;
        }
        if (method === 'eth_getTransactionByHash') {
          if (mode === 'opaque' && pendingTxs.has(String(params[0]))) return { hash: params[0] };
          return pendingTxs.get(String(params[0]).toLowerCase()) ?? null;
        }
        return null;
      },
    }),
    contractFactory: () => ({
      entityRegistry: async () => registryAddress,
      clauseEvaluator: async () => evaluatorAddress,
      secretReveals: async (hash: string) => {
        const single = mode === 'shared' || (mode === 'foreign-direct' && pendingTxs.size > 0);
        return single && hash !== hashHtlcSecret(shared) ? 99n : 0n;
      },
      revealSecret: async (secret: string) => {
        directSecrets.push(secret);
        const hash = `0x${(0xb0 + nextTxIdx++).toString(16).padStart(64, '0')}`;
        pendingTxs.set(hash, { input: depositoryInterface.encodeFunctionData('revealSecret', [secret]) });
        return { hash, wait: async () => null };
      },
      entityNonces: async (entity: string) => mode === 'foreign-gap' && entity === watchedEntityId ? 3n : 5n,
      _accounts: async (key: string) => (accountByKey.get(key.toLowerCase()) as { account: unknown }).account,
      watchtowerCounterDispute: async () => ({ hash: `0x${(0xd0 + nextTxIdx++).toString(16).padStart(64, '0')}`, wait: async () => null }),
      processBatch: async (towerEntity: string, encodedBatch: string, hankoData: string, nextNonce: bigint) => {
        submittedNonces.push(nextNonce);
        const txHash = `0x${(0xa0 + nextTxIdx++).toString(16).padStart(64, '0')}`;
        // A previous tower's pending batch on the same Depository owns a different nonce sequence.
        const sender = mode === 'opaque' || mode.startsWith('foreign') ? watchedEntityId : towerEntity;
        const input = depositoryInterface.encodeFunctionData('processBatch', [sender, encodedBatch, hankoData, nextNonce]);
        pendingTxs.set(txHash.toLowerCase(), { input });
        return { hash: txHash, wait: async () => null };
      },
    }),
  });

  const prior = await store.listActionReceipts(scenarioA.appointment.lookupKey);
  await store.close();
  expect(sweepResult.errors).toBe(0);
  expect(sweepResult.scanned).toBe(mode === 'backlog' ? 1 : 2);
  return { sweepResult, submittedNonces, directSecrets, shared, probes, prior };
};

test('an opaque pending batch cannot advance the active nonce', async () => {
  const { submittedNonces, directSecrets } = await runRevealPair('opaque');
  expect(submittedNonces).toEqual([6n]);
  expect(new Set(directSecrets).size).toBe(2);
}, 5_000);

test('a reveal deadline bounds peer probes and mined receipts replace pending rows', async () => {
  const { submittedNonces, directSecrets, probes, prior } = await runRevealPair('backlog');
  expect(submittedNonces).toEqual([]);
  expect(new Set(directSecrets).size).toBe(2);
  expect(probes).toBeLessThan(33);
  expect(prior).toHaveLength(33);
  expect(prior.filter(row => row.status === 'submitted' && row.blockNumber === 94)).toHaveLength(15);
  expect(prior.filter(row => row.status === 'error' && row.error === 'WATCHTOWER_TX_REVERTED')).toHaveLength(1);
  expect(prior.filter(row => row.status === 'pending')).toHaveLength(17);
}, 5_000);

test('unmined processBatch payment reveals coordinate nonces across appointments on the same depository', async () => {
  const { sweepResult, submittedNonces } = await runRevealPair('contiguous');
  expect(sweepResult).toEqual({ scanned: 2, submitted: 2, skipped: 0, errors: 0 });
  expect(submittedNonces).toEqual([6n, 7n]);
}, 5_000);

test('a pending batch from another Entity cannot advance the active tower nonce', async () => {
  const { submittedNonces } = await runRevealPair('foreign');
  expect(submittedNonces).toEqual([6n, 6n]);
}, 5_000);

test('a foreign batch covers the shared payment while the other payment goes directly', async () => {
  const { submittedNonces, directSecrets, shared } = await runRevealPair('foreign-shared');
  expect(submittedNonces).toEqual([6n]);
  expect(directSecrets).toHaveLength(1);
  expect(directSecrets).not.toContain(shared);
}, 5_000);

test('a single direct payment already covered by a foreign batch needs no second send', async () => {
  const { submittedNonces, directSecrets } = await runRevealPair('foreign-direct');
  expect(submittedNonces).toEqual([6n]);
  expect(directSecrets).toEqual([]);
}, 5_000);

test('a nonce gap on the foreign Entity leaves the shared payment uncovered', async () => {
  const { submittedNonces, directSecrets } = await runRevealPair('foreign-gap');
  expect(submittedNonces).toEqual([6n, 6n]);
  expect(directSecrets).toEqual([]);
}, 5_000);

test('a peer receipt timeout falls back to direct reveals without guessing a batch nonce', async () => {
  const { submittedNonces, directSecrets } = await runRevealPair('timeout');
  expect(submittedNonces).toEqual([6n]);
  expect(new Set(directSecrets).size).toBe(2);
}, 5_000);

test('a shared payment hashlock needs only one pending direct reveal across appointments', async () => {
  const { submittedNonces, directSecrets, shared } = await runRevealPair('shared');
  expect(submittedNonces).toEqual([]);
  expect(directSecrets).toEqual([shared]);
}, 5_000);

test('RC11: payment reveal recovers from a nonce gap by re-broadcasting at contiguous nextNonce', async () => {
  const towerWallet = Wallet.createRandom();
  const tempRoot = join(process.cwd(), '.tmp-tests', `tower-last-resort-nonce-gap-${Date.now()}`);
  tempRoots.push(tempRoot);
  await mkdir(tempRoot, { recursive: true });
  const store = createWatchtowerStore({ dbPath: join(tempRoot, 'tower.level'), towerPrivateKey: towerWallet.privateKey });

  const evaluatorAddress = `0x${'55'.repeat(20)}`;
  const depositoryAddress = `0x${'11'.repeat(20)}`;
  const registryAddress = `0x${'73'.repeat(20)}`;
  const watchedEntityId = `0x${'aa'.repeat(32)}`;
  const counterentity = `0x${'bb'.repeat(32)}`;
  const watchSeed = `0x${'ee'.repeat(32)}`;
  const disputeStartTimestamp = 100n;
  const deadline = 500n;
  const secretBytes: [string, string] = [`0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`];
  const hashlocks = [hashHtlcSecret(secretBytes[0]), hashHtlcSecret(secretBytes[1])];
  const deltaBatchParam = ParamType.from(BATCH_ABI);
  const depositoryInterface = Depository__factory.createInterface();
  const lookupKey = makeLookupKey('appt-nonce-gap');
  const encodedBatch = abiCoder.encode([deltaBatchParam], [{
    payment: hashlocks.map(hash => ({
      deltaIndex: 0n,
      amount: { negative: false, magnitude: 10n },
      revealedUntilTimestamp: deadline,
      hash,
    })),
    swap: [],
    pull: [],
    loans: [],
  }]);
  const finalProofbody: Record<string, unknown> = {
    watchSeed,
    leftResponseSeconds: 4n,
    rightResponseSeconds: 6n,
    offdeltas: [-1n],
    tokenIds: [1n],
    transformers: [{
      transformerAddress: evaluatorAddress,
      encodedBatch,
      allowances: [{ deltaIndex: 0n, rightAllowance: 20n, leftAllowance: 20n }],
    }],
  };
  // A secret whose hash the signed body does not hold is never published.
  const paymentSecrets = [`0x${'33'.repeat(32)}`, ...secretBytes];
  const encryptedRemedy = await encryptTowerPayloadForWatchSeed(
    encodeTowerCounterDisputeRemedy({
      version: 1,
      type: 'counter_dispute_remedy',
      rpcUrl: 'http://127.0.0.1:8545',
      chainId: 31337,
      depositoryAddress,
      watchedEntityId,
      towerAddress: towerWallet.address.toLowerCase(),
      lastResortWindowSeconds: 8,
      appointmentSequence: 1,
      ownerAuthorizationHanko: '0xbeef',
      paymentSecrets,
      latestProof: {
        counterentity,
        finalNonce: 2,
        proposerIsLeft: false,
        finalProofbody,
        leftArguments: '0x',
        rightArguments: '0x',
        sig: '0xcafe',
      },
    }),
    watchSeed,
  );
  const initialProofbody = makeProofBody(watchSeed, [0n]);
  const initialProofbodyHash = proofBodyHashOf(initialProofbody);
  const emptyArguments = keccak256(abiCoder.encode(['bytes', 'bool', 'uint256'], ['0x', true, disputeStartTimestamp]));
  const appointment: TowerAppointmentV1 = {
    type: 'tower_appointment',
    version: 1,
    towerMode: 'delayed_last_resort',
    lookupKey,
    slot: 0,
    runtimeId: Wallet.createRandom().address.toLowerCase(),
    bundle: {
      version: 1,
      runtimeId: Wallet.createRandom().address.toLowerCase(),
      lookupKey,
      height: 1,
      createdAt: 1_717_171_730_000,
      bundleHash: keccak256(toUtf8Bytes('bundle:nonce-gap')),
      iv: '0x1234',
      ciphertext: '0xabcd',
    },
    lastResortPayload: {
      triggerHint: 'chain:31337:acct:nonce-gap',
      encryptedRemedy,
      watch: {
        rpcUrl: 'http://127.0.0.1:8545',
        chainId: 31337,
        depositoryAddress,
        watchedEntityId,
        counterentity,
      },
      actionKind: 'counter_dispute_only',
      appointmentSequence: 1,
      proofNonce: 2,
      proofBodyHash: proofBodyHashOf(finalProofbody),
      responseMode: 'last_resort',
      lastResortWindowSeconds: 8,
    },
    ownerProof: { runtimeId: Wallet.createRandom().address.toLowerCase(), signedAt: Date.now(), signature: '0xdead' },
  };
  await store.upsertAppointment(appointment);

  const { generateLazyEntityId } = await import('../../../entity/factory');
  const towerEntity = generateLazyEntityId([towerWallet.address], 1n);
  const stuckTxHash = `0x${'09'.repeat(32)}`;
  const stuckInput = depositoryInterface.encodeFunctionData('processBatch', [towerEntity, '0x', '0x', 9n]);
  await store.appendActionReceipt({
    id: `${lookupKey}:1:100:payment_reveal:pending`,
    lookupKey,
    runtimeId: appointment.bundle.runtimeId,
    towerMode: 'delayed_last_resort',
    actionKind: 'payment_reveal',
    triggerHint: appointment.lastResortPayload.triggerHint,
    appointmentSequence: 1,
    payloadDigest: hashlocks.map(h => h.toLowerCase()).sort().join(','),
    txHash: stuckTxHash,
    blockNumber: 0,
    status: 'pending',
    createdAt: 100,
  });

  const account = {
    nonce: 1n,
    disputeHash: encodeDisputeHash(1, true, true, 100n, 4n, 6n, initialProofbodyHash, disputeStartTimestamp, '0x', '0x'),
    disputeTimeout: 100n,
    disputeStartTimestamp,
    leftResponseSeconds: 4n,
    rightResponseSeconds: 6n,
    disputeInitialProofbodyHash: initialProofbodyHash,
    disputeInitialProposerIsLeft: true,
    disputeCounterNonce: 0n,
    disputeCounterProofbodyHash: `0x${'00'.repeat(32)}`,
    disputeCounterProposerIsLeft: false,
    starterInitialArgumentsCommitment: emptyArguments,
    starterCounterArgumentsCommitment: emptyArguments,
    starterCounterProofCommitment: emptyCounterProofCommitment,
    disputeStartedByLeft: true,
  };
  const disputeLog = disputeStartedInterface.encodeEventLog(disputeStartedInterface.getEvent('DisputeStarted'), [
    watchedEntityId, counterentity, 1n, true, initialProofbodyHash, watchSeed, '0x', '0x',
    emptyCounterProofCommitment, 100n, disputeStartTimestamp, 4, 6, '0x',
  ]);
  const submittedNonces: bigint[] = [];
  const sweepResult = await runWatchtowerSweep(store, {
    towerPrivateKey: towerWallet.privateKey,
    rpcTimeoutMs: 500,
    txWaitTimeoutMs: 50,
    providerFactory: () => ({
      getBlockNumber: async () => 95,
      getBlock: async () => ({ timestamp: 105 }),
      getLogs: async () => [{ topics: disputeLog.topics, data: disputeLog.data }],
      call: async () => `0x${'00'.repeat(32)}`,
      send: async (method: string, params: unknown[]) => {
        if (method === 'eth_getTransactionReceipt') return null;
        if (method === 'eth_getTransactionByHash' && String(params[0]).toLowerCase() === stuckTxHash.toLowerCase()) {
          return { input: stuckInput };
        }
        return null;
      },
    }),
    contractFactory: () => ({
      entityRegistry: async () => registryAddress,
      clauseEvaluator: async () => evaluatorAddress,
      secretReveals: async () => 0n,
      entityNonces: async () => 7n,
      _accounts: async () => account,
      watchtowerCounterDispute: async () => ({ hash: `0x${'d1'.repeat(32)}`, wait: async () => null }),
      processBatch: async (_towerEntity: string, _encodedBatch: string, _hankoData: string, nextNonce: bigint) => {
        submittedNonces.push(nextNonce);
        return { hash: `0x${'08'.repeat(32)}`, wait: async () => null };
      },
    }),
  });

  expect(sweepResult).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
  expect(submittedNonces).toEqual([8n]);
  await store.close();
}, 5_000);
