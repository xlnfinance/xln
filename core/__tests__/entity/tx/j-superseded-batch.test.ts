import { createEntityFrameCandidateState } from '../../../entity/state-clone';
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
import { requirePersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { installJurisdictions, makeAccount, openWritableEntityAccounts } from '../../helpers/cross-j';
import vectors from '../../rscore/admission-domain-vectors.json';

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
  (await handleJBroadcast(createEntityFrameCandidateState(state), { type: 'j_broadcast', data: {} }, env)).newState;
const abort = async (env: EntityRuntimeContext, state: EntityState): Promise<EntityState> =>
  (await handleJAbortSentBatch(createEntityFrameCandidateState(state), { type: 'j_abort_sent_batch', data: { requeueToCurrent: true } }, env)).newState;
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

test('a broadcast signs only fees that a restart can read back, as Rust does', async () => {
  const broadcastWith = async (feeOverrides: object) => {
    const { env, state } = open(pay(5n));
    return handleJBroadcast(createEntityFrameCandidateState(state), { type: 'j_broadcast', data: { feeOverrides } }, env);
  };
  const feeOverrides = { gasBumpBps: 50_000, maxFeePerGasWei: '2' };
  const { newState, jOutputs } = await broadcastWith(feeOverrides);
  expect(newState.jBatchState!.sentBatch!.feeOverrides).toEqual(feeOverrides);
  expect(jOutputs![0]!.jTxs[0]!.data).toMatchObject({ feeOverrides });
  await broadcastWith({ gasBumpBps: vectors.gasBumpBps.accepted });
  for (const wrong of [{ gasPrice: '1' }, { maxFeePerGasWei: '' }, { gasBumpBps: -1 }, { gasBumpBps: '5' },
    { gasBumpBps: Number(vectors.gasBumpBps.refused) }]) {
    await expect(broadcastWith(wrong)).rejects.toThrow('J_BROADCAST_FEES');
  }
});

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
  // Withdrawn dispute work waits in the draft. An exit that may not leave before T is no work that the chain holds up.
  const waitingIn = (draft: Partial<JBatch>): void => {
    delete current.jBatchState!.recoveryBatches;
    current.jBatchState!.batch = { ...createEmptyBatch(), ...draft };
  };
  waitingIn({ disputeStarts: starts() });
  expect(stuckAt(1_600_001)).toEqual([entityId]);
  waitingIn({ disputeFinalizations: exits().map(exit => ({ ...exit, submitNotBeforeTimestamp: 9_000 })) });
  expect(stuckAt(1_600_001)).toEqual([]);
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

test('a deposit that lost one Account to a dispute is not paid again to the others when its batch is mined', async () => {
  const [disputed, healthy] = peers as [string, string];
  const { env, state } = open({
    ...createEmptyBatch(),
    reserveToCollateral: [{ tokenId: 1, receivingEntity: entityId, pairs: [disputed, healthy].map(entity => ({ entity, amount: 5n })) }],
  });
  for (const peer of peers) state.accounts = state.accounts.updated(peer, makeAccount(entityId, peer, jurisdiction));
  const sent = await broadcast(env, state);
  const batchHash = sent.jBatchState!.sentBatch!.batchHash;
  const aborted = await abort(env, sent);
  openWritableEntityAccounts(aborted).getForWrite(disputed)!.activeDispute = {
    startedByLeft: true, initialNonce: 1, initialProposerIsLeft: true, initialProofbodyHash: zero, disputeTimeout: 0,
    jNonce: 0, observedOnChain: false, starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: zero,
  };
  const again = await broadcast(env, aborted);
  expect(again.jBatchState!.sentBatch!.batch.reserveToCollateral[0]!.pairs).toEqual([{ entity: healthy, amount: 5n }]);
  await mined(again, batchHash, 1);
  expect(waiting(again)).toBe(0);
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

test('a quarantined batch leaves only when a person signs its work again or removes it', async () => {
  for (const requeueToCurrent of [true, false]) {
    const { env, state } = open(pay(5n));
    const stuck = await broadcast(env, state);
    await mined(stuck, `0x${'99'.repeat(32)}`, 1);
    const decided = await handleJAbortSentBatch(createEntityFrameCandidateState(stuck), { type: 'j_abort_sent_batch', data: { requeueToCurrent } }, env);
    expect(decided.newState.jBatchState!.sentBatch).toBeUndefined();
    expect(waiting(decided.newState)).toBe(requeueToCurrent ? 1 : 0);
    expect(decided.outputs.flatMap(({ entityTxs }) => entityTxs ?? []).map(({ type }) => type))
      .toEqual(requeueToCurrent ? ['j_broadcast'] : []);
    if (!requeueToCurrent) continue;
    // The number that the other batch took is spent, so the new signature carries the next one.
    const again = (await broadcast(env, decided.newState)).jBatchState!.sentBatch!;
    expect(again.entityNonce).toBe(2);
    expect(again.terminalFailure).toBeUndefined();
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

const zero = `0x${'00'.repeat(32)}`;
const body = { watchSeed: zero, leftResponseSeconds: 10, rightResponseSeconds: 10, offdeltas: [], tokenIds: [], transformers: [] };
const peers = [receivingEntity, `0x${'f6'.repeat(32)}`];
const starts = (): JBatch['disputeStarts'] => peers.map(counterentity => ({
  counterentity, nonce: 1, proposerIsLeft: true, proofbodyHash: zero, watchSeed: zero, sig: '0x',
  initialProofbody: body, starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: zero,
}));
const exits = (): JBatch['disputeFinalizations'] => peers.map(counterentity => ({
  counterentity, initialNonce: 1, finalNonce: 1, proposerIsLeft: true, initialProofbodyHash: zero, finalProofbody: body,
  starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: true, cooperative: false,
}));
const families = (state: EntityState): string[] => Object.entries(state.jBatchState!.sentBatch!.batch)
  .filter(([, operations]) => operations.length > 0).map(([family]) => family);

// One peer that starts or closes first reverts the whole batch. Beside it, a secret would wait until the batch is
// withdrawn, and the deadline of its payment passes in that time.
test('what a peer can make revert never carries evidence, and holds nothing else for ever', async () => {
  const { env, state } = open({ ...reveal(), ...pay(5n), revealSecrets: reveal().revealSecrets, disputeStarts: starts(), disputeFinalizations: exits() });
  let current = await broadcast(env, state);
  expect(families(current)).toEqual(['revealSecrets']);
  await mined(current, current.jBatchState!.sentBatch!.batchHash, 1);
  const sent: string[][] = [];
  const closing: string[] = [];
  // From here the chain refuses every batch, and each is withdrawn and signed again. New evidence before every turn
  // delays the two others, but decides nothing about which of them is next.
  for (let turn = 0; turn < 4; turn += 1) {
    current.jBatchState!.batch.revealSecrets = reveal().revealSecrets;
    current = await broadcast(env, current);
    expect(families(current)).toEqual(['revealSecrets']);
    await mined(current, current.jBatchState!.sentBatch!.batchHash, turn + 2);
    current = await broadcast(env, current);
    sent.push(families(current));
    closing.push(...current.jBatchState!.sentBatch!.batch.disputeFinalizations.map(({ counterentity }) => counterentity));
    current = await abort(env, current);
  }
  expect(sent).toEqual([
    ['disputeStarts', 'disputeFinalizations'], ['reserveToReserve'],
    ['disputeStarts', 'disputeFinalizations'], ['reserveToReserve'],
  ]);
  expect(closing).toEqual(peers);
});

test('an answer past its deadline and operations on a disputed Account leave the queue and free the others', async () => {
  const [disputed, healthy] = peers as [string, string];
  const deposit = (entity: string) => ({ entity, amount: 7n });
  const settlement = (peer: string, nonce: number) => ({
    leftEntity: entityId, rightEntity: peer, diffs: [], forgiveDebts: [], sig: '0x12', nonce,
  }) as unknown as JBatch['settlements'][number];
  const answer = (counterentity: string) => ({
    counterentity, initialNonce: 1, initialProofbodyHash: zero, counterNonce: 2, proposerIsLeft: true, counterProofbody: body, sig: '0x',
  });
  const { env, state } = open({
    ...createEmptyBatch(),
    counterDisputes: [answer(disputed)],
    reserveToCollateral: [{ tokenId: 1, receivingEntity: entityId, pairs: [deposit(disputed), deposit(healthy)] }],
    collateralToReserve: [{ counterparty: disputed, tokenId: 1, amount: 3n, nonce: 9, sig: '0x12' }],
    settlements: [settlement(disputed, 9), settlement(healthy, 4), settlement(healthy, 5)],
  });
  for (const peer of peers) state.accounts = state.accounts.updated(peer, makeAccount(entityId, peer, jurisdiction));
  const open_ = openWritableEntityAccounts(state);
  const frozen = open_.getForWrite(disputed)!;
  frozen.status = 'disputed';
  frozen.activeDispute = {
    startedByLeft: false, initialNonce: 1, initialProposerIsLeft: true, initialProofbodyHash: zero, disputeTimeout: 1_000,
    jNonce: 0, observedOnChain: true, starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: zero,
  };
  frozen.shadow.rebalance.submittedAtByToken = requirePersistentAccountStateMap(
    frozen.shadow.rebalance.submittedAtByToken, 'rebalanceShadowSubmitted').updated(1, 900);
  open_.getForWrite(healthy)!.state.jNonce = 4;
  // T = 1 000 s is now: the chain takes no answer any more.
  const current = await broadcast(env, state);
  expect(current.jBatchState!.sentBatch!.batch).toEqual({
    ...createEmptyBatch(),
    reserveToCollateral: [{ tokenId: 1, receivingEntity: entityId, pairs: [deposit(healthy)] }],
    settlements: [settlement(healthy, 5)],
  });
  expect(batchOpCount(current.jBatchState!.batch)).toBe(0);
  expect(current.accounts.get(disputed)!.shadow.rebalance.submittedAtByToken.size).toBe(0);
  // One second earlier the answer still counts, and it leaves before everything else.
  state.timestamp = 999_000;
  expect(families(await broadcast(env, state))).toEqual(['counterDisputes']);
});
