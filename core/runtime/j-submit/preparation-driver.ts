import { ethers } from 'ethers';
import { initialFeeCeilingWei, authorizeEvmFeeLimits, initialEvmFeeLimits } from './evm/evm-fee-authorization';
import { evmPayerSigner } from './evm/evm-replacement';
import {
  decodeSignedTronTransaction,
  type TronExpiryEvidence,
} from '../../protocol/wire/tron-transaction';
import type { RuntimeReplica, RuntimeTx } from '../types';
import type { JAdapter, JPreparedTransactionAcceptance, JSubmitResult } from '../../jurisdiction/adapter/types';
import type { JTx } from '../../types/jurisdiction-runtime';
import { registerRuntimeFrameCommitCallback } from '../replica/environment';
import { haltRuntimeRequiresOperator } from '../replica/lifecycle';
import { normalizeSubmitId } from '../command/submit-identity';
import { markLocalJSubmitRuntimeTx } from './j-submit-state';
import { validatePreparedJBatch } from './prepared-transaction';

type Batch = Extract<JTx, { type: 'batch' }>;
type PreparationTaskOwner = { jurisdictionName: string; adapter: JAdapter };

const preparationTaskOwners = new Map<
  Map<string, Promise<void>>,
  Map<string, PreparationTaskOwner>
>();

const taskOwnersFor = (tasks: Map<string, Promise<void>>): Map<string, PreparationTaskOwner> => {
  let owners = preparationTaskOwners.get(tasks);
  if (!owners) {
    owners = new Map();
    preparationTaskOwners.set(tasks, owners);
  }
  return owners;
};

/**
 * Count in-flight preparations that may hold this jurisdiction/adapter EOA lock.
 * Entries inserted directly into `jPreparationTasks` without owner metadata are
 * counted conservatively so callers never deadlock on an unknown lock owner.
 */
export const countInFlightJPreparationsForAdapter = (
  env: RuntimeReplica,
  jurisdictionName: string,
  adapter: JAdapter,
): number => {
  const tasks = env.infrastructure?.jPreparationTasks;
  if (!tasks || tasks.size === 0) return 0;
  const owners = preparationTaskOwners.get(tasks);
  if (!owners) return tasks.size;
  const normalized = normalizeSubmitId(jurisdictionName);
  let count = 0;
  for (const attemptId of tasks.keys()) {
    const owner = owners.get(attemptId);
    if (!owner || owner.jurisdictionName === normalized || owner.adapter === adapter) {
      count += 1;
    }
  }
  return count;
};

/** The caller waits only for queued preparation, never for the next frame it must drive. */
export const beginJPreparation = async (
  env: RuntimeReplica, adapter: JAdapter, jurisdictionName: string, batch: Batch,
  options: Parameters<JAdapter['submitTx']>[1],
  enqueue: (tx: RuntimeTx) => void,
  result: (result: JSubmitResult) => Promise<void>,
  replacement?: TronExpiryEvidence,
): Promise<void> => {
  const attempt = batch.data.runtimeSubmitAttempt;
  if (!attempt) throw new Error('J_PREPARATION_ATTEMPT_MISSING');
  env.infrastructure ??= {};
  const tasks = env.infrastructure.jPreparationTasks ??= new Map();
  if (tasks.has(attempt.attemptId)) return;
  const owners = taskOwnersFor(tasks);
  // Another preparation may hold this EOA queue until the next frame commits.
  // Waiting for that second task here would prevent precisely that frame.
  const waitForPreparation = tasks.size === 0;
  let queued = false;
  let cancelled = false;
  let ready!: () => void;
  let fail!: (error: unknown) => void;
  const started = new Promise<void>((resolve, reject) => { ready = resolve; fail = reject; });
  const task = adapter.submitTx(batch, { ...options, prepareOnly: async prepared => {
    const decoded = validatePreparedJBatch(env, jurisdictionName, batch, prepared.rawTransaction);
    if (
      (adapter.mode === 'tron') !== !('chainId' in decoded) ||
      decoded.hash !== prepared.transactionHash.toLowerCase() ||
      decoded.nonce !== prepared.transactionNonce
    ) {
      throw new Error('J_PREPARATION_IDENTITY_MISMATCH');
    }
    const record = decoded instanceof ethers.Transaction
      ? await authorizeEvmFeeLimits(await evmPayerSigner(env, adapter, batch, decoded),
        jurisdictionName, attempt.attemptId, decoded, initialEvmFeeLimits(decoded, initialFeeCeilingWei(batch.data, adapter)))
      : markLocalJSubmitRuntimeTx({ type: 'recordJPreparedTransaction',
        data: { jurisdictionName, attemptId: attempt.attemptId, rawTransaction: prepared.rawTransaction } });
    const committed = new Promise<JPreparedTransactionAcceptance>((resolve, reject) => {
      const unsubscribe = registerRuntimeFrameCommitCallback(env, ({ runtimeInput }) => {
        if (!runtimeInput.runtimeTxs.some(tx => (tx.type === 'recordJPreparedTransaction' || tx.type === 'replaceJPreparedTransaction')
          && tx.data.attemptId === attempt.attemptId)) return;
        clearTimeout(timeout);
        unsubscribe();
        const pending = env.infrastructure?.pendingCommittedJOutbox?.flatMap(input => input.jTxs)
          .find(tx => tx.type === 'batch' && tx.data.runtimeSubmitAttempt?.attemptId === attempt.attemptId);
        cancelled = !pending;
        resolve(cancelled ? 'rejected' : 'accepted');
      });
      const timeout = setTimeout(() => { unsubscribe(); reject(new Error('J_PREPARATION_WAL_TIMEOUT')); }, 900_000);
      const data = { jurisdictionName, attemptId: attempt.attemptId, rawTransaction: prepared.rawTransaction };
      if (replacement) {
        if (!attempt.rawTransaction) throw new Error('J_REPLACEMENT_PREVIOUS_WIRE_MISSING');
        enqueue(markLocalJSubmitRuntimeTx({ type: 'replaceJPreparedTransaction', data: { ...data,
          previousTransactionHash: decodeSignedTronTransaction(attempt.rawTransaction).hash, evidence: replacement } }));
      } else enqueue(record);
    });
    queued = true;
    ready();
    return committed;
  } }).then(async submission => {
    if (!queued) await result(submission);
    else if (!submission.success && !cancelled) throw new Error(`J_PREPARATION_ACCEPTANCE_FAILED:${submission.error}`);
    ready();
  }).catch(error => {
    if (waitForPreparation) fail(error);
    haltRuntimeRequiresOperator(env, error);
  }).finally(() => {
    tasks.delete(attempt.attemptId);
    owners.delete(attempt.attemptId);
    if (owners.size === 0) preparationTaskOwners.delete(tasks);
  });
  tasks.set(attempt.attemptId, task);
  owners.set(attempt.attemptId, { jurisdictionName: normalizeSubmitId(jurisdictionName), adapter });
  if (waitForPreparation) await started;
};
