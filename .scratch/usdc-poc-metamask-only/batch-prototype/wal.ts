import { strict as assert } from 'node:assert';
import { getBytes, Transaction, type HDNodeWallet, type JsonRpcProvider } from 'ethers';
import { getSignerPrivateKeyIfAvailable, registerSignerKey } from '../../../core/account/crypto';
import { createTestJReplica } from '../../../core/__tests__/helpers/j-replica';
import { validatePreparedTransaction } from '../../../core/jurisdiction/adapter/rpc/write/prepared/durable-transaction';
import type { JAdapter, JTokenInfo } from '../../../core/jurisdiction/adapter';
import { createTestEntityImportRuntimeTx } from '../../../core/qa/entity-creation-fixture';
import {
  closeInfraDb, closeRuntimeDb, createEmptyEnv, enqueueRuntimeInput, processRuntime, readPersistedFrameJournal,
} from '../../../core/runtime';
import { createCheckpointBarrierRuntimeTx } from '../../../core/runtime/checkpoint/barrier';
import { setRuntimeDeliveryReady } from '../../../core/runtime/envelope/p2p-lifecycle';
import { signedEvmFeeLimits, withinEvmFeeLimits } from '../../../core/runtime/j-submit/evm/evm-fee-authorization';
import { completedJSubmitAttempt, markLocalJSubmitRuntimeTx } from '../../../core/runtime/j-submit/j-submit-state';
import { attachLiveJAdapter, detachLiveJAdapter } from '../../../core/runtime/j-submit/live-jadapters';
import { validatePreparedJBatch } from '../../../core/runtime/j-submit/prepared-transaction';
import type { RuntimeReplica } from '../../../core/runtime/types';
import { entityOf } from '../signature-prototype/vectors';
import { depositAmount } from './chain';
import type { ExpectedCall } from './browser';

export const jurisdictionName = 'MetaMask local Anvil';

async function importFixture(env: RuntimeReplica, adapter: JAdapter, payer: HDNodeWallet, rpc: string) {
  const signerId = payer.address.toLowerCase();
  const entityId = entityOf(signerId);
  const jurisdiction = { name: jurisdictionName, address: rpc, chainId: adapter.chainId,
    depositoryAddress: adapter.addresses.depository, entityProviderAddress: adapter.addresses.entityProvider,
    accountDisputeFloorSeconds: 10 };
  env.state.jReplicas.set(jurisdictionName, createTestJReplica({ name: jurisdictionName, rpcs: [rpc],
    chainId: adapter.chainId, contracts: adapter.addresses,
    entityProviderDeploymentBlock: adapter.entityProviderDeploymentBlock }));
  registerSignerKey(env, signerId, getBytes(payer.privateKey));
  attachLiveJAdapter(env, jurisdictionName, adapter);
  enqueueRuntimeInput(env, { runtimeTxs: [createTestEntityImportRuntimeTx(env, { entityId, signerId, data: {
    isProposer: true, config: { mode: 'proposer-based', threshold: 1n, validators: [signerId],
      shares: { [signerId]: 1n }, jurisdiction },
  } })], entityInputs: [] });
  await processRuntime(env);
  assert(env.state.eReplicas.has(`${entityId}:${signerId}`));
  return { entityId, signerId };
}

const pendingBatch = (env: RuntimeReplica) => {
  const [input, other] = env.infrastructure?.pendingCommittedJOutbox ?? [];
  assert(input?.jurisdictionName === jurisdictionName && !other);
  const [batch, sibling] = input.jTxs;
  assert(batch?.type === 'batch' && batch.data.runtimeSubmitAttempt && !sibling);
  return { batch, attempt: batch.data.runtimeSubmitAttempt };
};

export async function closeE2RRuntime(env: RuntimeReplica) {
  try { await closeRuntimeDb(env); }
  finally { await closeInfraDb(env); }
}

export async function sealE2RAttempt(adapter: JAdapter, payer: HDNodeWallet, rpc: string, usdc: JTokenInfo) {
  const env = createEmptyEnv(payer.mnemonic!.phrase);
  env.runtimeId = payer.address.toLowerCase();
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.state.timestamp = 1_000;
  env.runtimeConfig.storage = { ...env.runtimeConfig.storage, enabled: true,
    snapshotPeriodFrames: 100, materializePeriodFrames: 100 };
  try {
    const owner = await importFixture(env, adapter, payer, rpc);
    // The local harness holds the existing startup fence while the wallet
    // prepares the EVM envelope for this one committed batch.
    setRuntimeDeliveryReady(env, false);
    await processRuntime(env, [{ ...owner, entityTxs: [{ type: 'e2r', data: {
      contractAddress: usdc.address, tokenType: usdc.tokenType, externalTokenId: usdc.externalTokenId,
      internalTokenId: usdc.tokenId, amount: depositAmount,
    } }, { type: 'j_broadcast', data: {} }] }]);
    await processRuntime(env);
    enqueueRuntimeInput(env, { runtimeTxs: [createCheckpointBarrierRuntimeTx()], entityInputs: [] });
    await processRuntime(env);
    const { attempt } = pendingBatch(env);
    assert.equal(attempt.rawTransaction, undefined);
    return { height: env.state.height, attemptId: attempt.attemptId };
  } finally {
    detachLiveJAdapter(env, jurisdictionName, adapter);
    await closeE2RRuntime(env);
  }
}

export type WalletGrant = { payer: string; nonce: number; chainId: number; call: ExpectedCall;
  attemptId: string; checkpoint: number };
// Test-only approval for the local 0.1 ETH account. The prepared attempt
// derives its durable fee limits from the exact signed wire.
const feeLimit = { maxFeePerGasWei: '20000000000', maxPriorityFeePerGasWei: '20000000000' };

function authorizeWire(env: RuntimeReplica, grant: WalletGrant, raw: string) {
  const { batch, attempt } = pendingBatch(env);
  const { attemptId } = grant;
  assert.equal(attempt.attemptId, attemptId, 'The wallet request no longer owns this J attempt');
  assert(!completedJSubmitAttempt(env, batch));
  assert.equal(attempt.rawTransaction, undefined);
  const hash = validatePreparedTransaction(raw, { nativeTron: false, from: grant.payer, nonce: grant.nonce,
    chainId: BigInt(grant.chainId), to: grant.call.to, data: grant.call.data, value: 0n });
  const wire = Transaction.from(raw);
  const signedFees = signedEvmFeeLimits(raw);
  assert(wire.serialized === raw && wire.gasLimit > 0n && wire.gasLimit <= BigInt(grant.call.gas) && !wire.accessList?.length);
  assert(withinEvmFeeLimits({ maxFeePerGas: BigInt(signedFees.maxFeePerGasWei),
    maxPriorityFeePerGas: BigInt(signedFees.maxPriorityFeePerGasWei) }, feeLimit));
  validatePreparedJBatch(env, jurisdictionName, batch, raw);
  const record = markLocalJSubmitRuntimeTx({ type: 'recordJPreparedTransaction',
    data: { jurisdictionName, attemptId, rawTransaction: raw } });
  return { record, hash, signedFees };
}

export async function commitPreparedWire(env: RuntimeReplica, provider: JsonRpcProvider, grant: WalletGrant, raw: string) {
  const { record, hash, signedFees } = authorizeWire(env, grant, raw);
  assert.equal(await provider.getTransactionCount(grant.payer, 'pending'), grant.nonce);
  enqueueRuntimeInput(env, { runtimeTxs: [record], entityInputs: [] });
  await processRuntime(env);
  const committed = await readPreparedE2R(env, grant.payer);
  assert.equal(committed.raw, raw);
  assert.equal(committed.evidence.hash, hash);
  assert.deepEqual(committed.evidence.signedFees, signedFees);
  assert.equal(await provider.getTransaction(hash), null);
  assert.equal(await provider.getTransactionCount(grant.payer, 'pending'), grant.nonce);
  return committed.evidence;
}

export async function readPreparedE2R(env: RuntimeReplica, payer: string) {
  assert(!getSignerPrivateKeyIfAvailable(env, payer));
  const { batch, attempt } = pendingBatch(env);
  assert(attempt.rawTransaction && attempt.evmFeeLimits);
  const raw = attempt.rawTransaction;
  const frame = await readPersistedFrameJournal(env, env.state.height);
  assert(frame && !frame.materializedState);
  const [record, other] = frame.runtimeInput.runtimeTxs;
  assert(record?.type === 'recordJPreparedTransaction' && !other);
  assert.deepEqual(record.data, { jurisdictionName, attemptId: attempt.attemptId, rawTransaction: raw });
  validatePreparedJBatch(env, jurisdictionName, batch, raw);
  const signedFees = signedEvmFeeLimits(raw);
  assert.deepEqual(attempt.evmFeeLimits, signedFees);
  const wire = Transaction.from(raw);
  assert(wire.hash && wire.from?.toLowerCase() === payer.toLowerCase());
  return { raw, nonce: wire.nonce, evidence: { height: frame.height, hash: wire.hash, bytes: getBytes(raw).length,
    attemptId: attempt.attemptId, signedFees, postStateHash: frame.postStateHash,
    outboxDigest: frame.runtimeOutputsDigest, payerKeyAvailable: false } };
}
