import { expect, test } from 'bun:test';
import { keccak256, Wallet } from 'ethers';
import { Depository__factory } from '../../../../jurisdictions/typechain-types';
import { lazySingleSignerEntityId } from '../../../hanko/short';
import { buildExternalTokenToReserveBatch } from '../../../jurisdiction/adapter/events/contract-codec';
import { computeBatchHankoHash, encodeJBatch, initJBatch } from '../../../jurisdiction/machine/batch';
import { createEmptyEnv } from '../../../runtime';
import { holdRestoredHostedWires, releaseHeldHostedWire } from '../../../runtime/j-submit/evm/hosted-e2r-recovery';
import { submitRuntimeJOutbox } from '../../../runtime/j-submit/j-submit';
import {
  awaitsHostedEvmWire,
  hasReadyCommittedJOutbox,
  registerPendingCommittedJOutbox,
} from '../../../runtime/j-submit/j-submit-state';
import { enqueueRuntimeContinuation } from '../../../runtime/loop/loop-envelope';
import { applyRuntimeTx } from '../../../runtime/tx/tx-handlers';
import { makeState } from '../../helpers/cross-j';
import { createTestJReplica } from '../../helpers/j-replica';

const wallet = Wallet.createRandom();
const signerId = wallet.address.toLowerCase();
const entityId = lazySingleSignerEntityId(signerId);
const jurisdictionName = 'Source';
const chainId = 31_337;
const to = `0x${'33'.repeat(20)}`;
const provider = `0x${'55'.repeat(20)}`;
const batch = buildExternalTokenToReserveBatch({
  entityId,
  tokenAddress: `0x${'44'.repeat(20)}`,
  amount: 1_000_000n,
  internalTokenId: 1,
});
const encodedBatch = encodeJBatch(entityId, batch);
const batchHash = computeBatchHankoHash(chainId, to, encodedBatch, 1n);
const hanko = wallet.signingKey.sign(batchHash).serialized;

const setup = () => {
  const env = createEmptyEnv(null);
  env.infrastructure = { ...env.infrastructure, hostedWalletSignerId: signerId };
  env.state.jReplicas.set(
    jurisdictionName,
    createTestJReplica({
      name: jurisdictionName,
      chainId,
      contracts: { depository: to, entityProvider: provider },
    }),
  );
  const state = makeState(entityId, signerId, {
    name: jurisdictionName,
    address: 'rpc://source',
    chainId,
    depositoryAddress: to,
    entityProviderAddress: provider,
  });
  state.jBatchState = {
    ...initJBatch(),
    broadcastCount: 1,
    status: 'sent',
    sentBatch: {
      batch,
      batchHash,
      encodedBatch,
      entityNonce: 1,
      firstSubmittedAt: 1,
      lastSubmittedAt: 0,
      submitAttempts: 0,
    },
  };
  env.state.eReplicas.set(`${entityId}:${signerId}`, {
    entityId,
    signerId,
    isProposer: true,
    state,
    mempool: [],
    hankoWitness: new Map([[batchHash, { hanko, type: 'jBatch', createdAt: 1, entityHeight: 1 }]]),
  });
  return env;
};

const commitDeposit = async (env: ReturnType<typeof setup>) => {
  const outbox = await applyRuntimeTx(
    env,
    {
      type: 'retryJSubmit',
      data: { jurisdictionName, signerId, entityId, batchHash, entityNonce: 1, batchGeneration: 1 },
    },
    { isReplay: true },
  );
  registerPendingCommittedJOutbox(env, outbox);
  const tx = outbox[0]?.jTxs[0];
  if (tx?.type !== 'batch' || !tx.data.runtimeSubmitAttempt) throw new Error('E2R_ATTEMPT_MISSING');
  const data = Depository__factory.createInterface().encodeFunctionData('processBatch', [encodedBatch, hanko, 1n]);
  const rawTransaction = await wallet.signTransaction({
    type: 2,
    to,
    data,
    nonce: 1,
    chainId,
    gasLimit: 120_000n,
    maxFeePerGas: 100n,
    maxPriorityFeePerGas: 1n,
  });
  const { attemptId } = tx.data.runtimeSubmitAttempt;
  await applyRuntimeTx(
    env,
    {
      type: 'recordJPreparedTransaction',
      data: { jurisdictionName, attemptId, rawTransaction },
    },
    { isReplay: true },
  );
  return { tx, outbox, hash: keccak256(rawTransaction) };
};

test('a restored E2R cannot wake or enter post-commit submission before fresh approval', async () => {
  const env = setup();
  const { tx, outbox } = await commitDeposit(env);
  expect(hasReadyCommittedJOutbox(env)).toBe(true);
  holdRestoredHostedWires(env, true);
  expect(awaitsHostedEvmWire(env, jurisdictionName, tx)).toBe(true);
  expect(hasReadyCommittedJOutbox(env)).toBe(false);
  await submitRuntimeJOutbox(env, outbox, { enqueueRuntimeInputs: enqueueRuntimeContinuation });
  expect(env.runtimeMempool.runtimeTxs).toEqual([]);
  expect(env.infrastructure?.pendingCommittedJOutbox).toEqual(outbox);
});

test('the restored E2R release consumes exactly one matching attempt and wakes the loop once', async () => {
  const env = setup();
  const { tx, hash } = await commitDeposit(env);
  holdRestoredHostedWires(env, true);
  const infra = env.infrastructure!;
  infra.wakeRequested = false;
  expect(releaseHeldHostedWire(env, 'Target', tx, hash)).toBe(false);
  expect(releaseHeldHostedWire(env, jurisdictionName, tx, keccak256('0x'))).toBe(false);
  expect(hasReadyCommittedJOutbox(env)).toBe(false);
  expect(infra.wakeRequested).toBe(false);
  expect(releaseHeldHostedWire(env, jurisdictionName, tx, hash)).toBe(true);
  expect(hasReadyCommittedJOutbox(env)).toBe(true);
  expect(infra.wakeRequested).toBe(true);
  infra.wakeRequested = false;
  expect(releaseHeldHostedWire(env, jurisdictionName, tx, hash)).toBe(false);
  expect(infra.wakeRequested).toBe(false);
});

test('a fresh E2R signed after startup remains ready for normal publication', async () => {
  const env = setup();
  holdRestoredHostedWires(env, true);
  await commitDeposit(env);
  expect(hasReadyCommittedJOutbox(env)).toBe(true);
});
