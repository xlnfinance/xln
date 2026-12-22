import { describe, expect, test } from 'bun:test';
import { applyAccountInput, proposeAccountFrame } from '../../../account/consensus';
import { isProposedAccountFrame } from '../../../account/consensus/result';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { generateLazyEntityId } from '../../../entity/factory';
import { signEntityHashes } from '../../../hanko/signing';
import { safeStringify } from '../../../protocol/serialization';
import { aggregateWorkerPhaseResults } from '../../../runtime/workers/account/coordinator/result';
import { TsAccountCanonicalRoot } from '../../../runtime/workers/account/sharding';
import { TsAccountWorkerCoordinator } from '../../../runtime/workers/account/coordinator';
import type {
  TsAccountWorkerEffect,
  TsAccountWorkerPhaseResult,
} from '../../../runtime/workers/account/protocol';
import type { AccountInput, AccountTx } from '../../../types/account';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import { createEmptyEnv } from '../../../runtime';
import { installJurisdictions, makeAccount, makeJurisdiction } from '../../helpers/cross-j';

const accountId = (index: number): string => `0x${index.toString(16).padStart(64, '0')}`;

const effect = (order: number, owner: string): TsAccountWorkerEffect => {
  return {
    phase: 'inbound',
    order,
    accountId: owner,
    result: {
      ok: true,
      events: [`applied ${order}`],
    },
  };
};

const response = (
  workerIndex: number,
  effects: readonly TsAccountWorkerEffect[],
) => ({
  workerIndex,
  response: {
    value: {
      workerIndex,
      effects,
      skippedProposals: [],
      subroots: [],
      operations: effects.length,
      shardRows: [[workerIndex, effects.length]],
      operationsProfile: {},
      elapsedUs: 1,
      heapUsedBytes: 0,
      timings: { transitionUs: 1, proposalUs: 0, rootUs: 0, materializeUs: 0 },
      threadCpuUserUs: 0,
      threadCpuSystemUs: 0,
    } satisfies TsAccountWorkerPhaseResult,
    requestBytes: 0,
    responseBytes: 0,
    encodeMs: 0,
    decodeMs: 0,
    roundTripMs: 0,
    workerEncodeMs: 0,
  },
});

const aggregate = (
  workerIndexes: readonly number[],
  responses: readonly ReturnType<typeof response>[],
) => aggregateWorkerPhaseResults({
  responses,
  logicalShardToWorker: Array.from({ length: 4096 }, () => 0),
  includePostAccounts: false,
  expectedEffects: workerIndexes.map((workerIndex, order) => ({
    workerIndex,
    phase: 'inbound',
    accountId: accountId(order + 1),
  })),
  needShardRoot: false,
  rootTree: new TsAccountCanonicalRoot(),
  dispatchMs: 0,
  joinMs: 0,
});

const realWorkerClaim = async (workers: number) => {
  const seed = 'ts-worker-real-jclaim';
  const env = createEmptyEnv(seed);
  env.quietRuntimeLogs = true;
  const jurisdiction = makeJurisdiction('ts-worker-jclaim', 31_337, 'dd', 'ee');
  installJurisdictions(env, jurisdiction);
  env.state.jReplicas.set(jurisdiction.name, {
    name: jurisdiction.name,
    blockNumber: 0n,
    stateRoot: null,
    mempool: [],
    blockDelayMs: 0,
    blockTimeMs: jurisdiction.blockTimeMs,
    lastBlockTimestamp: 0,
    position: { x: 0, y: 0, z: 0 },
    chainId: jurisdiction.chainId,
    rpcs: [jurisdiction.address],
    tokenRegistry: [],
    contracts: {
      depository: jurisdiction.depositoryAddress,
      entityRegistry: jurisdiction.entityRegistryAddress,
      account: `0x${'98'.repeat(20)}`,
      clauseEvaluator: `0x${'99'.repeat(20)}`,
    },
  } satisfies JReplica);
  const signer = deriveSignerAddressSync(seed, 'peer').toLowerCase();
  registerSignerKey(env, signer, deriveSignerKeySync(seed, 'peer'));
  const peer = generateLazyEntityId([signer], 1n).toLowerCase();
  const owner = accountId(9_999);
  const domain = { chainId: 31_337, depositoryAddress: `0x${'dd'.repeat(20)}` };
  const proposer = makeAccount(peer, owner, domain);
  const receiver = makeAccount(owner, peer, domain);
  const blockHash = `0x${'77'.repeat(32)}`;
  const tx: Extract<AccountTx, { type: 'j_event_claim' }> = {
    type: 'j_event_claim',
    data: {
      jHeight: 7,
      jBlockHash: blockHash,
      events: [{
        type: 'AccountSettled',
        data: {
          leftEntity: proposer.state.leftEntity,
          rightEntity: proposer.state.rightEntity,
          tokenId: 1,
          leftReserve: '0',
          rightReserve: '0',
          collateral: '107',
          ondelta: '3',
          nonce: 7,
        },
        blockNumber: 7,
        blockHash,
        transactionHash: `0x${'78'.repeat(32)}`,
        logIndex: 0,
      }],
    },
  };
  const context = createAccountConsensusContext(env);
  const admitted = await applyAccountInput(context, proposer, { kind: 'enqueue', txs: [tx] });
  if (!admitted.ok || admitted.admittedAccountTxCount !== 1) {
    throw new Error('TS_ACCOUNT_WORKER_REAL_JCLAIM_ADMISSION');
  }
  const proposed = await proposeAccountFrame(context, proposer, 1_000, 0);
  if (!isProposedAccountFrame(proposed)) throw new Error('TS_ACCOUNT_WORKER_REAL_JCLAIM_PROPOSAL');
  const hashes = proposed.hashesToSign ?? [];
  const hankos = await signEntityHashes(env, peer, signer, hashes.map(row => row.hash));
  const witness = new Map(hashes.map((row, index) => [row.hash.toLowerCase(), hankos[index]!]));
  const input = structuredClone(proposed.accountInput) as AccountInput;
  if (input.kind !== 'ack_frame') throw new Error(`TS_ACCOUNT_WORKER_REAL_JCLAIM_INPUT:${input.kind}`);
  input.proposal.frameHanko = witness.get(input.proposal.frame.stateHash.toLowerCase());
  if (!input.proposal.frameHanko) throw new Error('TS_ACCOUNT_WORKER_REAL_JCLAIM_HANKO');
  if (input.proposal.disputeHanko) {
    input.proposal.disputeHanko.hanko = witness.get(input.proposal.disputeHanko.hash.toLowerCase());
    if (!input.proposal.disputeHanko.hanko) throw new Error('TS_ACCOUNT_WORKER_REAL_JCLAIM_DISPUTE_HANKO');
  }

  const coordinator = await TsAccountWorkerCoordinator.create({
    ownerEntityId: owner,
    workerCount: workers,
    logicalShardToWorker: Array.from({ length: 4096 }, (_, shardId) => shardId % workers),
    accounts: new Map([[peer, receiver]]),
    jReplicas: env.state.jReplicas,
  });
  const emptyRoot = coordinator.accountsRoot;
  const result = await coordinator.applyAccountInputs({
    frameId: `real-jclaim-${workers}`,
    expectedAccountsRoot: coordinator.accountsRoot,
    entityTimestamp: 1_000,
    finalizedJHeight: 0,
    owningEntityIsHub: false,
    inputs: [{ accountId: peer, input }],
  });
  await coordinator.proposeAccountFrames({
    frameId: `real-jclaim-${workers}`,
    timestamp: 1_000,
    jHeight: 0,
    envelopeUpdates: [],
    txs: [],
    proposals: [],
  });
  const applied = result.effects[0]?.result;
  if (!applied || !('ok' in applied) || !applied.ok) {
    throw new Error(`TS_ACCOUNT_WORKER_REAL_JCLAIM_REJECTED:${safeStringify(applied)}`);
  }
  return { emptyRoot, root: coordinator.accountsRoot };
};

describe('TS worker jClaim positional fold', () => {
  test('W1 and reversed-completion W4 restore identical dense effects', () => {
    const effects = Array.from({ length: 4 }, (_, order) => effect(order, accountId(order + 1)));
    const w1 = aggregate(
      [0, 0, 0, 0],
      [response(0, effects)],
    );
    const w4 = aggregate(
      [0, 1, 2, 3],
      [
        response(3, [effects[3]!]),
        response(2, [effects[2]!]),
        response(1, [effects[1]!]),
        response(0, [effects[0]!]),
      ],
    );
    expect(w4.effects).toEqual(w1.effects);
    expect(w4.effects.map(row => row.order)).toEqual([0, 1, 2, 3]);
  });

  test('real W1 and W4 workers commit the same pending claim', async () => {
    const w1 = await realWorkerClaim(1);
    expect(w1.root).not.toBe(w1.emptyRoot);
    expect(await realWorkerClaim(4)).toEqual(w1);
  });

  test('duplicate, missing, out-of-range, and wrong-owner positions fail loud', () => {
    const first = effect(0, accountId(1));
    const duplicate = effect(0, accountId(2));
    expect(() => aggregate([0, 0], [response(0, [first, duplicate])]))
      .toThrow('TS_ACCOUNT_WORKER_EFFECT_ORDER_DUPLICATE');
    expect(() => aggregate([0, 0], [response(0, [first])]))
      .toThrow('TS_ACCOUNT_WORKER_EFFECT_ORDER_MISSING');
    expect(() => aggregate([0], [response(0, [effect(1, accountId(1))])]))
      .toThrow('TS_ACCOUNT_WORKER_EFFECT_ORDER_RANGE');
    expect(() => aggregate([1], [response(0, [first])]))
      .toThrow('TS_ACCOUNT_WORKER_EFFECT_BINDING');
  });
});
