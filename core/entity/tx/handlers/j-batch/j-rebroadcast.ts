import type { EntityReplica } from '../../../types';
import { requireUsableContractAddress } from '../../../../jurisdiction/machine/contract-address';
import { addMessage } from '../../../frame-events';
import { computeBatchHankoHash, encodeJBatch, isBatchEmpty } from '../../../../jurisdiction/machine/batch';
import { submitSentBatch } from './j-broadcast';
import { readConfiguredJurisdiction } from './configured-jurisdiction';
import type { EntityTxHandler } from '../../apply';
import { getEntityLeaderState } from '../../../consensus/leader';
import { normalizeEntityRef } from '../../../../support/boundary-guards';
import { refuse } from '../../processing/failures';

const MAX_GAS_BUMP_BPS = 20_000; // +200%

/**
 * Reject a terminal local retry at proposer ingress, before it enters Entity
 * consensus. Validator-local receipts cannot be read by deterministic frame
 * replay: doing so would make replicas apply the same frame differently.
 */
export const assertLocalJRebroadcastAllowed = (replica: EntityReplica): void => {
  const sent = replica.state.jBatchState?.sentBatch;
  if (sent?.terminalFailure) {
    throw new Error(
      `❌ Cannot rebroadcast quarantined J-submit nonce=${sent.entityNonce}: ${sent.terminalFailure.message}. ` +
      'Abort it explicitly after reviewing the finalized conflicting batch.',
    );
  }
  const local = replica.jSubmitState;
  if (
    !sent ||
    !local?.terminalFailure ||
    normalizeEntityRef(local.batchHash) !== normalizeEntityRef(sent.batchHash) ||
    local.entityNonce !== sent.entityNonce ||
    local.batchGeneration !== replica.state.jBatchState?.broadcastCount
  ) return;
  throw new Error(
    `❌ Cannot rebroadcast terminal J-submit nonce=${sent.entityNonce}: ${local.terminalFailure.message}. ` +
    'Abort or rebuild the sent batch before submitting again.',
  );
};

const normalizeGasBumpBps = (value: number | undefined): number | undefined =>
  value === undefined || !Number.isFinite(value)
    ? undefined
    : Math.min(Math.max(Math.floor(value), 0), MAX_GAS_BUMP_BPS);

const assertExpectedBatchHash = (
  expectedBatchHash: string | undefined,
  actualBatchHash: string,
  label: 'actual' | 'computed',
): string | undefined => {
  if (expectedBatchHash === undefined) return undefined;
  const normalizedExpected = expectedBatchHash.trim().toLowerCase();
  const normalizedActual = actualBatchHash.trim().toLowerCase();
  if (!normalizedExpected || normalizedActual !== normalizedExpected) {
    throw refuse('J_REBROADCAST_BATCH_HASH_MISMATCH', `expected=${normalizedExpected || '<empty>'}:${label}=${normalizedActual}`);
  }
  return normalizedExpected;
};

export const handleJRebroadcast: EntityTxHandler<'j_rebroadcast'> = (newState, { data }, env) => {
  const { jBatchState, entityId } = newState;
  const sent = jBatchState?.sentBatch;
  if (!sent) {
    addMessage(newState, '⚠️ j_rebroadcast skipped: no sentBatch');
    return { newState, outputs: [] };
  }
  const { entityNonce } = sent;
  const normalizedExpected = assertExpectedBatchHash(data.expectedBatchHash, sent.batchHash, 'actual');
  if (sent.terminalFailure) {
    throw new Error(`❌ Cannot rebroadcast quarantined jBatch nonce=${entityNonce}: ${sent.terminalFailure.message}`);
  }
  const signerId = getEntityLeaderState(newState).activeValidatorId;
  if (!signerId) throw new Error('❌ No signerId available for j_rebroadcast');

  const jurisdiction = readConfiguredJurisdiction(env, newState, {
    missing: 'No jurisdiction configured for j_rebroadcast',
    unavailable: 'Jurisdiction unavailable for j_rebroadcast',
  }, ({ name, chainId, depositoryAddress }) => {
    const id = BigInt(chainId ?? 0);
    if (!id) {
      addMessage(newState, '❌ Missing chainId for j_rebroadcast');
      return undefined;
    }
    return {
      name,
      chainId: id,
      depositoryAddress: requireUsableContractAddress('depository', depositoryAddress),
    };
  });
  if (!jurisdiction) return { newState, outputs: [] };
  // j_rebroadcast must stay dumb on purpose:
  // resend the current sentBatch exactly as stored, without revalidation, filtering,
  // or any state-dependent mutation. Stale cleanup belongs to the transition paths
  // that move ops into or out of sentBatch, not to rebroadcast.
  if (isBatchEmpty(sent.batch)) {
    delete jBatchState.sentBatch;
    jBatchState.status = isBatchEmpty(jBatchState.batch) ? 'empty' : 'accumulating';
    addMessage(newState, `🧹 j_rebroadcast cleared empty stale sentBatch nonce=${entityNonce}`);
    return { newState, outputs: [] };
  }
  const encodedBatch = encodeJBatch(sent.batch);
  const batchHash = computeBatchHankoHash(
    jurisdiction.chainId,
    jurisdiction.depositoryAddress,
    entityId,
    encodedBatch,
    BigInt(entityNonce),
  );
  assertExpectedBatchHash(normalizedExpected, batchHash, 'computed');
  // Without a new approval the price that the person signed stays. An earlier raise is not repeated.
  const gasBumpBps = normalizeGasBumpBps(data.gasBumpBps);
  const approved = sent.feeOverrides?.maxFeePerGasWei ? sent.feeOverrides : undefined;
  const feeOverrides = gasBumpBps === undefined ? approved : { gasBumpBps };
  sent.batchHash = batchHash;
  sent.encodedBatch = encodedBatch;
  // Attempt counters are validator-local and are advanced only by the
  // replayable retryJSubmit RuntimeTx before external I/O.
  if (gasBumpBps !== undefined) sent.feeOverrides = { gasBumpBps };
  jBatchState.lastBroadcast = newState.timestamp;
  jBatchState.broadcastCount += 1;
  jBatchState.status = 'sent';

  addMessage(
    newState,
    `📤 Rebroadcast intent queued nonce=${entityNonce}` +
      (gasBumpBps !== undefined ? ` bump=${gasBumpBps}bps` : ''),
  );
  return {
    newState,
    outputs: [],
    ...submitSentBatch(
      newState, sent, jBatchState.broadcastCount, feeOverrides,
      { jurisdictionName: jurisdiction.name, signerId }, ':rebroadcast',
    ),
  };
};
