import { automaticBroadcast } from '../j-batch/automatic-broadcast';
import type { AccountTx, AccountReplica, RuntimeOverlayRecord } from '../../../../types/account';
import type { EntityCandidateEffect, EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import { prepareEntityTxState } from '../../../state-clone';
import { getEntityLeaderState } from '../../../consensus/leader';
import { addMessage } from '../../../frame-events';
import { shortHash, shortId } from '../../../../support/logger';
import {
  FailureDispositionError,
  haltRuntimeFailure,
} from '../../../../protocol/errors/failure-taxonomy';
import { isDisputeStartedByLeft } from '../../../../account/consensus/dispute/policy';
import { applyEntityAccountEnvelopeUpdate } from '../../../account-envelope-update';
import { disputeLog } from './shared';
import {
  admitDisputeStart,
  assertCrossJurisdictionDisputeProofHasPulls,
  proofBodyHasPulls,
  validateCrossJurisdictionDisputeRoute,
} from './start-admission';
import {
  buildStarterArguments,
  loadStartProof,
  resolveStartNonce,
  type StartEvidence,
} from './start-evidence';
import { resolveUsableCounterpartyDisputeProof, verifyStartHanko } from './start-hanko';
import { requireAccountClauseEvaluatorAddress } from '../../../../account/consensus/helpers';
import { queueKnownProofBodyPaymentReveals } from '../../../dispute-payment-reveals';
import { queueSourceHubClaimRegistrationsForAccount } from '../../j-events-htlc';
import { paymentsInDoubt } from '../../processing/committed-outcomes';

export type DisputeStartResult = { newState: EntityState; outputs: EntityInput[]; candidateEffects?: EntityCandidateEffect[]; accountTxs?: Array<{ accountId: string; tx: AccountTx }> };

type StartTx = Extract<EntityTx, { type: 'disputeStart' }>;

const applyStartEvidenceBoundary = async <T>(operation: () => T | Promise<T>): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof FailureDispositionError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw haltRuntimeFailure('DISPUTE_START_EVIDENCE_INVALID', message, error);
  }
};

const requireJBatchState = (state: EntityState): NonNullable<EntityState['jBatchState']> => {
  if (!state.jBatchState) {
    throw haltRuntimeFailure('DISPUTE_START_JBATCH_STATE_MISSING', 'DISPUTE_START_JBATCH_STATE_MISSING');
  }
  return state.jBatchState;
};

// A latch only resumes after a sent receipt. An idle dirty draft needs a
// signed self-output now, or its retry hook waits forever on the same draft.
const requestDisputeDraftBroadcast = (state: EntityState, outputs: EntityInput[]): void => {
  const jBatchState = requireJBatchState(state);
  jBatchState.autoBroadcastDraft = true;
  if (jBatchState.sentBatch) return;
  if (!state.config.validators[0]) throw haltRuntimeFailure("DISPUTE_START_CROSS_J_BROADCAST_SIGNER_MISSING", 'DISPUTE_START_CROSS_J_BROADCAST_SIGNER_MISSING');
  outputs.push({
    entityId: state.entityId,
    signerId: getEntityLeaderState(state).activeValidatorId,
    entityTxs: [automaticBroadcast()],
  });
};

const queuePullDisputeRegistrations = (
  state: EntityState,
  tx: StartTx,
  evidence: StartEvidence,
  runtimeSeed: string | undefined,
  canonicalClauseEvaluatorAddress: string,
): void => {
  const sourceClaims = queueSourceHubClaimRegistrationsForAccount(
    state,
    tx.data.counterpartyEntityId,
    runtimeSeed,
    evidence.initialProofbody,
    canonicalClauseEvaluatorAddress,
  );
  for (const { routeId, result } of sourceClaims) {
    if (result === 'queued') {
      addMessage(state, `🌉 Cross-j claim ${routeId}: source reveal leaves before the dispute start`);
    } else if (result === 'source-window-expired') {
      addMessage(state, `❌ Cross-j claim ${routeId}: source reveal missed its deadline`);
    }
  }
};

const queueDisputeStart = (
  env: EntityRuntimeContext,
  sourceState: EntityState,
  state: EntityState,
  account: AccountReplica,
  tx: StartTx,
  evidence: StartEvidence,
  outputs: EntityInput[],
  runtimeSeed: string | undefined,
  canonicalClauseEvaluatorAddress: string,
): void => {
  const batchState = requireJBatchState(state);
  const batch = batchState.batch;
  const hasPulls = proofBodyHasPulls(evidence.initialProofbody, canonicalClauseEvaluatorAddress);
  batch.disputeStarts.push({
    counterentity: tx.data.counterpartyEntityId,
    nonce: evidence.signedNonce,
    proposerIsLeft: evidence.proposerIsLeft,
    proofbodyHash: evidence.proofBodyHash,
    initialProofbody: evidence.initialProofbody,
    watchSeed: String(evidence.initialProofbody.watchSeed),
    sig: evidence.counterpartyHanko,
    starterInitialArguments: evidence.starterInitialArguments,
    starterCounterArguments: evidence.starterCounterArguments,
    starterCounterProofbodyHash: evidence.starterCounterProofbodyHash,
  });
  applyEntityAccountEnvelopeUpdate(env, tx.data.counterpartyEntityId, account, {
    type: 'replaceDisputeLifecycle',
    status: 'disputed',
    activeDispute: account.activeDispute ?? {
      startedByLeft: isDisputeStartedByLeft(
        sourceState.entityId,
        account.state.leftEntity,
        account.state.rightEntity,
      ),
      initialProofbodyHash: evidence.proofBodyHash,
      initialNonce: evidence.signedNonce,
      initialProposerIsLeft: evidence.proposerIsLeft,
      // Depository chooses the authoritative timeout at inclusion height.
      disputeTimeout: 0,
      jNonce: evidence.jNonce,
      starterInitialArguments: evidence.starterInitialArguments,
      starterCounterArguments: evidence.starterCounterArguments,
      starterCounterProofbodyHash: evidence.starterCounterProofbodyHash,
      observedOnChain: false,
      finalizeQueued: false,
    },
  });
  // A payment settles only from the registry, so its secret leaves in the deadline batch ahead of the start too.
  const payments = queueKnownProofBodyPaymentReveals(
    state, tx.data.counterpartyEntityId, evidence.initialProofbody, canonicalClauseEvaluatorAddress,
  );
  if (hasPulls) {
    // A verified Target witness may have arrived while order removal was still
    // preparing this dispute. Its registration counts from the moment it is mined,
    // also before the start, so it leaves in the deadline batch ahead of it.
    // Pull semantics come from the signed ProofBody, never an optional UI route
    // hint: a generic dispute over an Account with Pulls publishes the same way.
    queuePullDisputeRegistrations(
      state,
      tx,
      evidence,
      runtimeSeed,
      canonicalClauseEvaluatorAddress,
    );
  }
  if (hasPulls || payments > 0) requestDisputeDraftBroadcast(state, outputs);
};

export const handleDisputeStart = async (
  entityState: EntityState,
  entityTx: StartTx,
  env: EntityRuntimeContext,
  _storageChanges: RuntimeOverlayRecord[] = [],
  mutableFrameState = false,
): Promise<DisputeStartResult> => {
  validateCrossJurisdictionDisputeRoute(
    entityState, entityTx.data.counterpartyEntityId, entityTx.data.crossJurisdictionRouteId,
  );
  const counterpartyId = entityTx.data.counterpartyEntityId;
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  disputeLog.debug('start.begin', {
    entity: shortId(entityState.entityId),
    counterparty: shortId(counterpartyId),
  });
  const account = admitDisputeStart(newState, counterpartyId);
  if (!account) return { newState, outputs };
  const usable = resolveUsableCounterpartyDisputeProof(entityState, account, counterpartyId, env);
  if (usable.usable && usable.source === 'postSettlement') {
    applyEntityAccountEnvelopeUpdate(env, counterpartyId, account, { type: 'adoptPostSettlementProof' });
  }
  const proof = await applyStartEvidenceBoundary(
    () => loadStartProof(entityState, newState, account, counterpartyId, env.state),
  );
  if (!proof) return { newState, outputs };
  if (entityTx.data.crossJurisdictionRouteId) {
    assertCrossJurisdictionDisputeProofHasPulls(
      proof.initialProofbody,
      entityTx.data.crossJurisdictionRouteId,
      requireAccountClauseEvaluatorAddress(env.state, account.state),
    );
  }
  const nonce = await applyStartEvidenceBoundary(
    () => resolveStartNonce(newState, account, counterpartyId, proof.proofBodyHash),
  );
  if (!nonce) return { newState, outputs };
  const argumentsPair = await applyStartEvidenceBoundary(() => buildStarterArguments(
      newState,
      account,
      counterpartyId,
      { ...proof, ...nonce },
      entityTx.data.starterInitialArguments,
      env,
    ),
  );
  const evidence: StartEvidence = { ...proof, ...nonce, ...argumentsPair };
  if (!(await verifyStartHanko(entityState, newState, account, counterpartyId, evidence, env))) {
    return { newState, outputs };
  }
  const candidateEffects = paymentsInDoubt(newState.entityId, counterpartyId, account);
  queueDisputeStart(
    env,
    entityState,
    newState,
    account,
    entityTx,
    evidence,
    outputs,
    env.runtimeSeed,
    requireAccountClauseEvaluatorAddress(env.state, account.state),
  );
  disputeLog.debug('start.jbatch_queued', {
    entity: shortId(entityState.entityId),
    counterparty: shortId(counterpartyId),
    proofBodyHash: shortHash(evidence.proofBodyHash),
    hankoLen: evidence.counterpartyHanko.length,
    signedNonce: evidence.signedNonce,
  });
  const description = entityTx.data.description;
  addMessage(
    newState,
    `⚔️ Dispute started vs ${counterpartyId.slice(-4)} ${description ? `(${description})` : ''} - account frozen, use jBroadcast to commit`,
  );
  return { newState, outputs, candidateEffects };
};
