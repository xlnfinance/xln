import { keccak256 } from 'ethers';
import type { JTx } from '../../../types/jurisdiction-runtime';
import { requestRuntimeLoopWake } from '../../mempool/input-queue';
import { readHostedRefundOperation } from './hosted-wallet-batch';
import type { RuntimeReplica } from '../../types';
import {
  buildJSubmitAttemptId,
  completedJSubmitAttempt,
  findJSubmitReplica,
  getMatchingJSubmitState,
  isHostedEvmBatch,
} from '../j-submit-state';

type Batch = Extract<JTx, { type: 'batch' }>;

/** Call once after replay, before publishing the server session or starting its loop.
 * A signed WAL wire survives restart. Permission to publish it does not. */
export const holdRestoredHostedWires = (env: RuntimeReplica, journey: boolean): void => {
  const infra = env.infrastructure;
  if (!infra?.hostedWalletSignerId || infra.heldHostedWires) throw new Error('HOSTED_WIRE_STARTUP_INVALID');
  infra.heldHostedWires = new Map();
  for (const { jurisdictionName, jTxs } of infra.pendingCommittedJOutbox ?? []) {
    for (const tx of jTxs) {
      if (
        tx.type !== 'batch' ||
        (!(journey && tx.data.batch.externalTokenToReserve.length) &&
          !readHostedRefundOperation(tx.data.batch, tx.entityId, infra.hostedWalletSignerId)) ||
        !isHostedEvmBatch(env, jurisdictionName, tx)
      )
        continue;
      const { batchHash, runtimeSubmitAttempt: attempt } = tx.data;
      if (!attempt?.rawTransaction) continue;
      if (!batchHash || infra.heldHostedWires.has(batchHash)) throw new Error('HOSTED_WIRE_RESTORED_BATCH_CONFLICT');
      infra.heldHostedWires.set(batchHash, {
        attemptId: attempt.attemptId,
        wireHash: keccak256(attempt.rawTransaction),
      });
    }
  }
};

/** Called under the committed-read lease after checking the fresh grant. Two
 * concurrent readers can authorize the same wire, but only one can wake it. */
export const releaseHeldHostedWire = (
  env: RuntimeReplica,
  jurisdictionName: string,
  tx: Batch,
  hash: string,
): boolean => {
  const { batchHash, runtimeSubmitAttempt: attempt, signerId } = tx.data;
  const holds = env.infrastructure?.heldHostedWires;
  if (!batchHash || !signerId || !holds || !attempt?.rawTransaction || attempt.competingTransactions?.length)
    return false;
  const held = holds.get(batchHash);
  if (
    !held ||
    held.wireHash !== hash ||
    held.attemptId !== attempt.attemptId ||
    keccak256(attempt.rawTransaction) !== hash
  )
    return false;
  if (
    !env.infrastructure?.pendingCommittedJOutbox?.some(
      input => input.jurisdictionName === jurisdictionName && input.jTxs.includes(tx),
    )
  )
    return false;
  const replica = findJSubmitReplica(env, tx.entityId, signerId);
  if (!replica || replica.state.jBatchState?.sentBatch?.terminalFailure) return false;
  const active = getMatchingJSubmitState(replica);
  if (
    !active ||
    active.terminalFailure ||
    active.jurisdictionName !== jurisdictionName ||
    active.batchHash !== batchHash ||
    active.entityNonce !== tx.data.entityNonce ||
    active.batchGeneration !== tx.data.batchGeneration ||
    completedJSubmitAttempt(env, tx) ||
    buildJSubmitAttemptId({ ...active, signerId, entityId: tx.entityId, attemptNumber: active.submitAttempts }) !==
      held.attemptId
  )
    return false;
  holds.delete(batchHash);
  requestRuntimeLoopWake(env);
  return true;
};
