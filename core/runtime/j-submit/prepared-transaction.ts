import { authorizedEvmFeeLimits, signedEvmFeeLimits, withinEvmFeeLimits } from './evm/evm-fee-authorization';
import { validateEvmReplacement } from './evm/evm-fees';
import {
  type SignedTransaction,
  validateDecodedTransaction,
  validateTronReplacement,
} from '../../protocol/wire/tron-transaction';
import { decodePreparedJTransaction } from '../decode/prepared-j-wire';
import { completedJSubmitAttempt } from './j-submit-state';
import { toEntityId } from '../../protocol/identity';
import { ethers } from 'ethers';
import { Depository__factory } from '../../../jurisdictions/typechain-types';
import { compactHankoForChain } from '../../hanko/short';
import { assertSealedJBatchBinding } from '../../jurisdiction/machine/batch/sealed-batch';
import type { RuntimeReplica, RuntimeTx } from '../types';
import type { JInput } from '../../jurisdiction/machine/input';
import type { JTx } from '../../types/jurisdiction-runtime';

type Batch = Extract<JTx, { type: 'batch' }>;
const contract = Depository__factory.createInterface();

export const validatePreparedJBatch = (
  env: RuntimeReplica, jurisdictionName: string, batch: Batch, raw: string,
): SignedTransaction => {
  const jurisdiction = env.state.jReplicas.get(jurisdictionName);
  const address = jurisdiction?.contracts?.depository;
  if (!jurisdiction?.chainId || !address) throw new Error('J_PREPARED_JURISDICTION_MISSING');
  assertSealedJBatchBinding(batch, { chainId: jurisdiction.chainId, depositoryAddress: address });
  const nativeTron = jurisdiction.watcherReceiptCommitment === 'tron-rpc-attested';
  const decoded = decodePreparedJTransaction(raw, nativeTron);
  // The trusted local preparation callback checked the configured gas payer.
  // Replay checks the recovered signature and exact certified financial call;
  // operator keys and RPC nonce allocation are not consensus state.
  validateDecodedTransaction(decoded, { nativeTron, from: decoded.from, to: address, value: 0n,
    nonce: decoded.nonce, chainId: BigInt(jurisdiction.chainId), data: contract.encodeFunctionData('processBatch', [
      toEntityId(batch.entityId), batch.data.encodedBatch, compactHankoForChain(batch.data.hankoSignature, batch.data.batchHash), BigInt(batch.data.entityNonce),
    ]) });
  return decoded;
};

export const applyRecordJPreparedTransaction = (
  env: RuntimeReplica,
  tx: Extract<RuntimeTx, { type: 'recordJPreparedTransaction' | 'replaceJPreparedTransaction' }>,
): JInput[] => {
  const inputs = env.infrastructure?.pendingCommittedJOutbox ?? [];
  for (const input of inputs) {
    if (input.jurisdictionName !== tx.data.jurisdictionName) continue;
    for (const batch of input.jTxs) {
      if (batch.type !== 'batch' || batch.data.runtimeSubmitAttempt?.attemptId !== tx.data.attemptId) continue;
      const decoded = validatePreparedJBatch(env, input.jurisdictionName, batch, tx.data.rawTransaction);
      const attempt = batch.data.runtimeSubmitAttempt;
      const evm = decoded instanceof ethers.Transaction ? decoded : null;
      if (tx.type === 'replaceJPreparedTransaction') {
        const { evidence, previousTransactionHash, rawTransaction } = tx.data;
        if (!attempt.rawTransaction) throw new Error('J_PREPARED_REPLACEMENT_PREVIOUS_MISSING');
        const repeated = attempt.rawTransaction === rawTransaction;
        if (!repeated && completedJSubmitAttempt(env, batch)) {
          throw new Error('J_PREPARED_REPLACEMENT_COMPLETED_ATTEMPT');
        }
        if ('kind' in evidence) {
          if (!evm) throw new Error('J_PREPARED_REPLACEMENT_CHAIN_MISMATCH');
          const fees = signedEvmFeeLimits(evm);
          if (!attempt.evmFeeLimits || !withinEvmFeeLimits({
            maxFeePerGas: BigInt(fees.maxFeePerGasWei),
            maxPriorityFeePerGas: BigInt(fees.maxPriorityFeePerGasWei),
          }, attempt.evmFeeLimits)) throw new Error('EVM_REPLACEMENT_FEE_LIMIT_EXCEEDED');
          const previous = repeated
            ? attempt.competingTransactions?.find(raw => ethers.keccak256(raw) === previousTransactionHash)
            : attempt.rawTransaction;
          if (!previous) throw new Error('EVM_REPLACEMENT_PREVIOUS_MISSING');
          validateEvmReplacement(previous, evm, previousTransactionHash, evidence.minimumBumpBps);
          if (repeated) return [];
          attempt.competingTransactions = [...(attempt.competingTransactions ?? []), previous];
          attempt.feeBumpedAt = env.state.timestamp;
          attempt.requestedGasBumpBps = batch.data.feeOverrides?.gasBumpBps ?? 0;
        } else {
          if (evm) throw new Error('J_PREPARED_REPLACEMENT_CHAIN_MISMATCH');
          validateTronReplacement(attempt.rawTransaction, rawTransaction, previousTransactionHash, evidence);
          if (repeated) return [];
        }
        attempt.rawTransaction = rawTransaction;
        return [{ jurisdictionName: input.jurisdictionName, jTxs: [batch] }];
      }
      const { feeAuthorization, rawTransaction } = tx.data;
      if (!evm && feeAuthorization) throw new Error('EVM_FEE_AUTHORIZATION_CHAIN');
      if (attempt.rawTransaction !== undefined && attempt.rawTransaction !== rawTransaction) {
        // A queued authorization may lose to a same-nonce replacement. Verify
        // that exact sibling without changing the current payer limits.
        if (!evm || !feeAuthorization || !attempt.competingTransactions?.includes(rawTransaction)) {
          throw new Error('J_PREPARED_TRANSACTION_CONFLICT');
        }
        authorizedEvmFeeLimits(input.jurisdictionName, attempt.attemptId, evm, feeAuthorization);
        return [];
      }
      if (evm && (attempt.rawTransaction === undefined || feeAuthorization)) {
        attempt.evmFeeLimits = authorizedEvmFeeLimits(input.jurisdictionName, attempt.attemptId, evm, feeAuthorization);
      }
      if (attempt.rawTransaction !== undefined) return [];
      attempt.rawTransaction = tx.data.rawTransaction;
      return [{ jurisdictionName: input.jurisdictionName, jTxs: [batch] }];
    }
  }
  // Authenticated watcher ingress may retire the attempt before preparation arrives.
  return [];
};
