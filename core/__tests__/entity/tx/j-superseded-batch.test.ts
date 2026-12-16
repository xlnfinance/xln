import { expect, test } from 'bun:test';

import { adoptMinedBatch, applyHankoBatchProcessedEvent } from '../../../entity/tx/j-events-batch';
import { handleJAbortSentBatch } from '../../../entity/tx/handlers/j-batch/j-abort-sent-batch';
import { handleJBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { batchOpCount, createEmptyBatch, initJBatch, supersedeSentBatch, type JBatch } from '../../../jurisdiction/machine/batch';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { createEmptyEnv } from '../../../runtime';
import type { EntityInput, EntityReplica, EntityState, JurisdictionConfig } from '../../../entity/types';
import type { EntityRuntimeContext } from '../../../entity/runtime-context';
import { readStuckChainWork } from '../../../node/orchestrator/mesh/mesh-common';
import { installJurisdictions } from '../../helpers/cross-j';

const entityId = `0x${'c5'.repeat(32)}`;
const receivingEntity = `0x${'f5'.repeat(32)}`;
const signerId = `0x${'da'.repeat(20)}`;
const jurisdiction: JurisdictionConfig = {
  name: 'Testnet',
  address: 'http://localhost:8545',
  chainId: 31337,
  depositoryAddress: `0x${'11'.repeat(20)}`,
  entityRegistryAddress: `0x${'22'.repeat(20)}`,
};

const pay = (amount: bigint): JBatch => ({
  ...createEmptyBatch(), reserveToReserve: [{ receivingEntity, tokenId: 1, amount }],
});
const reveal = (): JBatch => ({
  ...createEmptyBatch(),
  revealSecrets: [{ transformer: `0x${'33'.repeat(20)}`, secret: `0x${'44'.repeat(32)}` }],
});

const open = (draft: JBatch): { env: EntityRuntimeContext; state: EntityState } => {
  const env = createEmptyEnv('superseded-batch');
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  installJurisdictions(env, jurisdiction);
  return { env: env as unknown as EntityRuntimeContext, state: {
    entityId, height: 0, timestamp: 1_000_000, nonces: new Map(), proposals: new Map(),
    config: { mode: 'proposer-based', validators: [signerId], shares: { [signerId]: 1n }, threshold: 1n, jurisdiction },
    reserves: new Map(), accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash), deferredAccountProposals: new Map(), lastFinalizedJHeight: 0,
    profile: { name: 'W', isHub: false, avatar: '', bio: '', website: '' },
    paybook: { entries: new Map(), feesEarned: 0n }, swapTradingPairs: [],
    jBatchState: { ...initJBatch(), batch: draft },
  } as unknown as EntityState };
};

const broadcast = async (env: EntityRuntimeContext, state: EntityState): Promise<EntityState> =>
  (await handleJBroadcast(state, { type: 'j_broadcast', data: {} }, env)).newState;
const abort = async (env: EntityRuntimeContext, state: EntityState): Promise<EntityState> =>
  (await handleJAbortSentBatch(state, { type: 'j_abort_sent_batch', data: { requeueToCurrent: true } }, env)).newState;
const mined = async (state: EntityState, batchHash: string, nonce: number): Promise<EntityInput[]> => {
  const event = { type: 'HankoBatchProcessed', data: { entityId, batchHash, nonce } } as const;
  const outputs: EntityInput[] = [];
  adoptMinedBatch(state, event);
  await applyHankoBatchProcessedEvent({ newState: state, event, blockNumber: 100, outputs });
  return outputs;
};
const waiting = (state: EntityState): number => [
  state.jBatchState!.batch, state.jBatchState!.sentBatch?.batch, ...(state.jBatchState!.recoveryBatches ?? []),
].reduce((sum, batch) => sum + (batch ? batchOpCount(batch) : 0), 0);

test('a batch mined after its abort is not paid a second time', async () => {
  const { env, state } = open(pay(5n));
  const sent = await broadcast(env, state);
  const batchHash = sent.jBatchState!.sentBatch!.batchHash;
  const aborted = await abort(env, sent);
  await mined(aborted, batchHash, 1);
  expect(waiting(aborted)).toBe(0);
});

test('an aborted batch mined ahead of an urgent one releases the urgent one for the next nonce', async () => {
  const { env, state } = open(pay(5n));
  const sent = await broadcast(env, state);
  const batchHash = sent.jBatchState!.sentBatch!.batchHash;
  const aborted = await abort(env, sent);
  aborted.jBatchState!.batch = reveal();
  const urgent = await broadcast(env, aborted);
  expect(urgent.jBatchState!.sentBatch!.batch.revealSecrets).toHaveLength(1);
  await mined(urgent, batchHash, 1);
  expect(urgent.jBatchState!.sentBatch).toBeUndefined();
  expect(waiting(urgent)).toBe(1);
  const next = await broadcast(env, urgent);
  expect(next.jBatchState!.sentBatch!.entityNonce).toBe(2);
  expect(next.jBatchState!.sentBatch!.batch.revealSecrets).toHaveLength(1);
});

test('a Hub that signs the same batch again and again still reports how long the chain is silent', async () => {
  const { env, state } = open(pay(5n));
  let current = await broadcast(env, state);
  const stuckAt = (at: number): string[] => {
    const runtime = createEmptyEnv('stuck-chain-work');
    runtime.state.eReplicas = new Map([['hub', { state: current } as unknown as EntityReplica]]);
    return readStuckChainWork(runtime, at);
  };
  for (let minute = 5; minute <= 10; minute += 5) {
    current.timestamp = 1_000_000 + minute * 60_000;
    current = await broadcast(env, await abort(env, current));
  }
  expect(stuckAt(1_600_000)).toEqual([]);
  expect(stuckAt(1_600_001)).toEqual([entityId]);
  const waitingForTurn = await abort(env, current);
  current = waitingForTurn;
  expect(stuckAt(1_600_001)).toEqual([entityId]);
  await mined(current, current.jBatchState!.supersededBatches![0]!.batchHash, 1);
  expect(stuckAt(9_000_000)).toEqual([]);
});

test('only one of two equal transfers leaves the queue when the batch with the first is mined', async () => {
  const { env, state } = open(pay(5n));
  const sent = await broadcast(env, state);
  const batchHash = sent.jBatchState!.sentBatch!.batchHash;
  const aborted = await abort(env, sent);
  aborted.jBatchState!.batch = pay(5n);
  await mined(aborted, batchHash, 1);
  expect(waiting(aborted)).toBe(1);
});

test('a hash this Entity never signed is still quarantined after an abort', async () => {
  const { env, state } = open(pay(5n));
  const again = await broadcast(env, await abort(env, await broadcast(env, state)));
  // The same while ours waits to be signed again: the foreign batch may have paid the same transfer already.
  for (const current of [again, await abort(env, again)]) {
    await mined(current, `0x${'99'.repeat(32)}`, 1);
    expect(current.jBatchState!.sentBatch!.terminalFailure?.message).toContain('NONCE_CONSUMED');
    expect(current.jBatchState!.supersededBatches).toBeUndefined();
    expect(waiting(current)).toBe(1);
  }
});

test('a foreign hash is quarantined also when an earlier event of its block withdrew our batch again', async () => {
  const { env, state } = open(pay(5n));
  const current = await abort(env, await broadcast(env, state));
  const event = { type: 'HankoBatchProcessed', data: { entityId, batchHash: `0x${'99'.repeat(32)}`, nonce: 1 } } as const;
  adoptMinedBatch(current, event);
  supersedeSentBatch(current.jBatchState!, current.jBatchState!.sentBatch!.batch);
  await applyHankoBatchProcessedEvent({ newState: current, event, blockNumber: 100, outputs: [] });
  expect(current.jBatchState!.sentBatch!.terminalFailure?.message).toContain('NONCE_CONSUMED');
  expect(waiting(current)).toBe(1);
});

test('a secret leaves an aborted batch that may keep reverting and is sent alone, once', async () => {
  const zero = `0x${'00'.repeat(32)}`;
  const { env, state } = open({ ...reveal(), disputeStarts: [{
    counterentity: receivingEntity, nonce: 1, proposerIsLeft: true, proofbodyHash: zero, watchSeed: zero, sig: '0x',
    initialProofbody: { watchSeed: zero, leftResponseSeconds: 10, rightResponseSeconds: 10, offdeltas: [], tokenIds: [], transformers: [] },
    starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofCommitment: zero,
  }] });
  const first = await broadcast(env, state);
  expect(first.jBatchState!.sentBatch!.batch).toMatchObject({ disputeStarts: [{ nonce: 1 }], revealSecrets: reveal().revealSecrets });
  const second = await broadcast(env, await abort(env, first));
  expect(second.jBatchState!.sentBatch!.batch).toEqual(reveal());
  expect(second.jBatchState!.recoveryBatches).toMatchObject([{ disputeStarts: [{ nonce: 1 }], revealSecrets: [] }]);
});
