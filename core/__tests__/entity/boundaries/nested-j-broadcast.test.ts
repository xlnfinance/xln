import assert from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { hashSelfContinuationTx } from '../../../entity/auth/authorization';
import { prepareLocallyAuthoredEntityTxs } from '../../../entity/command';
import { computeCanonicalEntityConsensusStateHash } from '../../../entity/consensus/state-root';
import { generateLazyEntityId } from '../../../entity/factory';
import { automaticBroadcast } from '../../../entity/tx/handlers/j-batch/automatic-broadcast';
import { handleJBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { signEntityHashes } from '../../../hanko/signing';
import { initJBatch } from '../../../jurisdiction/machine/batch';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { createEmptyEnv } from '../../../runtime';
import type { EntityTx } from '../../../types/entity-tx';
import {
  addr,
  entity,
  installJurisdictions,
  makeAccount,
  makeJurisdiction,
  makeState,
  openWritableEntityAccounts,
  putTestAccountPull,
} from '../../helpers/cross-j';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../helpers/entity-frame';

const twoPullStarts = async () => {
  const seed = 'two-pull-starts';
  const env = createEmptyEnv(seed);
  env.quietRuntimeLogs = true;
  env.state.timestamp = 120_000;
  const jurisdiction = makeJurisdiction('source', 31337, 'dd', 'ee');
  installJurisdictions(env, jurisdiction);
  const identity = (slot: string) => {
    const signer = deriveSignerAddressSync(seed, slot).toLowerCase();
    registerSignerKey(env, signer, deriveSignerKeySync(seed, slot));
    return { signer, id: generateLazyEntityId([signer], 1n).toLowerCase() };
  };
  const owner = identity('owner');
  const state = makeState(owner.id, owner.signer, jurisdiction);
  state.timestamp = env.state.timestamp;
  const peers = [identity('first'), identity('second')];
  let commands: EntityTx[] = [];
  for (const [i, peer] of peers.entries()) {
    const account = makeAccount(owner.id, peer.id);
    const pullId = `pull-${i}`;
    putTestAccountPull(account, pullId, {
      pullId, tokenId: 1, amount: 1n, createdHeight: 1, createdTimestamp: 1_000,
      fullHash: entity(i ? '41' : '51'), partialRoot: entity(i ? '42' : '52'),
      crossJurisdiction: { orderId: `order-${i}`, routeHash: entity(i ? '43' : '53'), leg: 'target' },
    });
    const proof = buildAccountProofBodyFromJurisdictions(env.state, account);
    const proposerIsLeft = peer.id === account.state.leftEntity;
    const hash = createDisputeProofHashWithNonce(account.state, proof.proofBodyHash, {
      chainId: 31337, depositoryAddress: addr('dd'),
    }, 8, proposerIsLeft);
    const [signature] = await signEntityHashes(env, peer.id, peer.signer, [hash]);
    assert(signature);
    account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
    account.counterpartyDisputeProofNonce = 8;
    account.counterpartyDisputeProofProposerIsLeft = proposerIsLeft;
    account.counterpartyDisputeHash = hash;
    account.counterpartyDisputeProofHanko = signature;
    account.status = 'dispute_preparing';
    account.disputePrepare = { startedAt: 1_000, readyAfter: 1_000, reason: 'test' };
    openWritableEntityAccounts(state).set(peer.id, account);
    // Sign each command independently, as if it arrived behind a signed command already in the queue.
    commands = prepareLocallyAuthoredEntityTxs(env, state, owner.signer, [
      ...commands, { type: 'disputeStart', data: { counterpartyEntityId: peer.id } },
    ]);
  }
  expect(commands.map(tx => tx.type)).toEqual(['entityCommand', 'entityCommand']);
  return { env, state, commands, peers, owner };
};

test('two signed Pull dispute starts share one broadcast continuation across nested commands', async () => {
  const { env, state, commands, peers } = await twoPullStarts();
  const apply = () => applyEntityFrameWithMaterializedTestInfraContext(env, state, commands);
  const { newState, outputs } = await apply();
  expect(newState.jBatchState?.batch.disputeStarts.map(start => start.counterentity)).toEqual(peers.map(peer => peer.id));
  expect(outputs).toEqual([{
    entityId: state.entityId, signerId: state.config.validators[0], entityTxs: [automaticBroadcast()],
  }]);
  expect(newState.pendingSelfContinuations?.get(hashSelfContinuationTx(automaticBroadcast()))).toBe(1);
  const replayed = await apply();
  expect(replayed.outputs).toEqual(outputs);
  expect(computeCanonicalEntityConsensusStateHash(replayed.newState)).toBe(computeCanonicalEntityConsensusStateHash(newState));
});

test('a later signed broadcast takes both starts and leaves no self continuation', async () => {
  const { env, state, commands, owner, peers } = await twoPullStarts();
  const batch = prepareLocallyAuthoredEntityTxs(env, state, owner.signer, [
    ...commands, { type: 'j_broadcast', data: {} },
  ]);
  const { newState, outputs } = await applyEntityFrameWithMaterializedTestInfraContext(env, state, batch);
  const sent = newState.jBatchState?.sentBatch;
  expect(sent?.batch.disputeStarts.map(start => start.counterentity)).toEqual(peers.map(peer => peer.id));
  expect(outputs).toEqual([]);
  expect(newState.pendingSelfContinuations?.size ?? 0).toBe(0);
});

test('starts behind a sent batch wait for its receipt without another self continuation', async () => {
  const { env, state, commands, peers } = await twoPullStarts();
  state.jBatchState = initJBatch();
  state.jBatchState.batch.reserveToReserve.push({ receivingEntity: entity('33'), tokenId: 1, amount: 1n });
  const { newState: pending } = await handleJBroadcast(state, { type: 'j_broadcast', data: {} }, env);
  const sent = pending.jBatchState?.sentBatch;
  assert(sent);
  const { newState, outputs } = await applyEntityFrameWithMaterializedTestInfraContext(env, pending, commands);
  expect(newState.jBatchState?.sentBatch).toEqual(sent);
  expect(newState.jBatchState?.batch.disputeStarts.map(start => start.counterentity)).toEqual(peers.map(peer => peer.id));
  expect(newState.jBatchState?.autoBroadcastDraft).toBe(true);
  expect(outputs).toEqual([]);
  expect(newState.pendingSelfContinuations?.size ?? 0).toBe(0);
});
