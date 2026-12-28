import { automaticBroadcast } from '../j-batch/automatic-broadcast';
import type { AccountReplica } from '../../../../types/account';
import type { EntityCandidateEffect, EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { getEntityLeaderState } from '../../../consensus/leader';
import { addMessage } from '../../../frame-events';
import { shortHash, shortId } from '../../../../support/logger';
import { halt } from '../../processing/failures';
import { FailureDispositionError, haltRuntimeFailure } from '../../../../protocol/errors/failure-taxonomy';
import { isDisputeStartedByLeft } from '../../../../account/consensus/dispute/policy';
import { applyEntityAccountEnvelopeUpdate } from '../../../account-envelope-update';
import type { JBatchState } from '../../../../jurisdiction/machine/batch';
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
import type { EntityTxHandler, EntityTxOf } from '../../apply';

export type DisputeStartResult = {
  newState: EntityState;
  outputs: EntityInput[];
  candidateEffects?: EntityCandidateEffect[];
};

const applyStartEvidenceBoundary = async <T>(operation: () => T | Promise<T>): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof FailureDispositionError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw haltRuntimeFailure('DISPUTE_START_EVIDENCE_INVALID', message, error);
  }
};

const requireJBatchState = (state: EntityState): JBatchState => {
  if (!state.jBatchState) {
    throw halt('DISPUTE_START_JBATCH_STATE_MISSING');
  }
  return state.jBatchState;
};

// A latch only resumes after a sent receipt. An idle dirty draft needs a
// signed self-output now, or its retry hook waits forever on the same draft.
const requestDisputeDraftBroadcast = (state: EntityState): EntityInput[] => {
  const jBatchState = requireJBatchState(state);
  jBatchState.autoBroadcastDraft = true;
  if (jBatchState.sentBatch) return [];
  if (!state.config.validators[0]) throw halt('DISPUTE_START_CROSS_J_BROADCAST_SIGNER_MISSING');
  return [{
    entityId: state.entityId,
    signerId: getEntityLeaderState(state).activeValidatorId,
    entityTxs: [automaticBroadcast()],
  }];
};

const queueDisputeStart = (
  env: EntityRuntimeContext,
  state: EntityState,
  account: AccountReplica,
  counterentity: string,
  evidence: StartEvidence,
): EntityInput[] => {
  const clauseEvaluator = requireAccountClauseEvaluatorAddress(env.state, account.state);
  const {
    signedNonce, proposerIsLeft, proofBodyHash, initialProofbody, jNonce,
    starterInitialArguments, starterCounterArguments, starterCounterProofbodyHash,
  } = evidence;
  const { batch } = requireJBatchState(state);
  batch.disputeStarts.push({
    counterentity,
    nonce: signedNonce,
    proposerIsLeft,
    proofbodyHash: proofBodyHash,
    initialProofbody,
    watchSeed: String(initialProofbody.watchSeed),
    sig: evidence.counterpartyHanko,
    starterInitialArguments,
    starterCounterArguments,
    starterCounterProofbodyHash,
  });
  applyEntityAccountEnvelopeUpdate(env, counterentity, account, {
    type: 'replaceDisputeLifecycle',
    status: 'disputed',
    activeDispute: account.activeDispute ?? {
      startedByLeft: isDisputeStartedByLeft(state.entityId, account.state.leftEntity, account.state.rightEntity),
      initialProofbodyHash: proofBodyHash,
      initialNonce: signedNonce,
      initialProposerIsLeft: proposerIsLeft,
      // Depository chooses the authoritative timeout at inclusion height.
      disputeTimeout: 0,
      jNonce,
      starterInitialArguments,
      starterCounterArguments,
      starterCounterProofbodyHash,
      observedOnChain: false,
      finalizeQueued: false,
    },
  });
  // A payment settles only from the registry, so its secret leaves in the deadline batch ahead of the start too.
  const payments = queueKnownProofBodyPaymentReveals(state, counterentity, initialProofbody, clauseEvaluator);
  const hasPulls = proofBodyHasPulls(initialProofbody, clauseEvaluator);
  // A verified Target witness may have arrived while order removal was still
  // preparing this dispute. Its registration counts from the moment it is mined,
  // also before the start, so it leaves in the deadline batch ahead of it.
  // Pull semantics come from the signed ProofBody, never an optional UI route
  // hint: a generic dispute over an Account with Pulls publishes the same way.
  const sourceClaims = hasPulls ? queueSourceHubClaimRegistrationsForAccount(
    state, counterentity, env.runtimeSeed, initialProofbody, clauseEvaluator,
  ) : [];
  for (const { routeId, result } of sourceClaims) {
    if (result === 'queued') {
      addMessage(state, `🌉 Cross-j claim ${routeId}: source reveal leaves before the dispute start`);
    } else if (result === 'source-window-expired') {
      addMessage(state, `❌ Cross-j claim ${routeId}: source reveal missed its deadline`);
    }
  }
  return hasPulls || payments > 0 ? requestDisputeDraftBroadcast(state) : [];
};

/** Put the peer's newest signed proof into the batch that opens the dispute on chain. The Account is frozen from now on. */
export const startDispute = async (
  newState: EntityState,
  data: EntityTxOf<'disputeStart'>['data'],
  env: EntityRuntimeContext,
): Promise<DisputeStartResult> => {
  const { counterpartyEntityId: counterpartyId, crossJurisdictionRouteId, description } = data;
  const notStarted = { newState, outputs: [] };
  validateCrossJurisdictionDisputeRoute(newState, counterpartyId, crossJurisdictionRouteId);
  const account = admitDisputeStart(newState, counterpartyId);
  if (!account) return notStarted;
  const usable = resolveUsableCounterpartyDisputeProof(newState, account, counterpartyId, env);
  if (usable.usable && usable.source === 'postSettlement') {
    applyEntityAccountEnvelopeUpdate(env, counterpartyId, account, { type: 'adoptPostSettlementProof' });
  }
  const evidence = await applyStartEvidenceBoundary(async (): Promise<StartEvidence | null> => {
    const proof = loadStartProof(newState, account, counterpartyId, env.state);
    if (!proof) return null;
    if (crossJurisdictionRouteId) {
      assertCrossJurisdictionDisputeProofHasPulls(
        proof.initialProofbody,
        crossJurisdictionRouteId,
        requireAccountClauseEvaluatorAddress(env.state, account.state),
      );
    }
    const nonce = resolveStartNonce(newState, account, counterpartyId, proof.proofBodyHash);
    if (!nonce) return null;
    const signed = { ...proof, ...nonce };
    const pair = await buildStarterArguments(newState, account, counterpartyId, signed, data.starterInitialArguments, env);
    return { ...signed, ...pair };
  });
  if (!evidence || !verifyStartHanko(newState, account, counterpartyId, evidence, env)) return notStarted;
  const candidateEffects = paymentsInDoubt(newState.entityId, counterpartyId, account);
  const outputs = queueDisputeStart(env, newState, account, counterpartyId, evidence);
  disputeLog.debug('start.jbatch_queued', {
    entity: shortId(newState.entityId),
    counterparty: shortId(counterpartyId),
    proofBodyHash: shortHash(evidence.proofBodyHash),
    hankoLen: evidence.counterpartyHanko.length,
    signedNonce: evidence.signedNonce,
  });
  addMessage(
    newState,
    `⚔️ Dispute started vs ${counterpartyId.slice(-4)} ${description ? `(${description})` : ''} - account frozen, use jBroadcast to commit`,
  );
  return { newState, outputs, candidateEffects };
};

export const handleDisputeStart: EntityTxHandler<'disputeStart'> = (newState, { data }, env) =>
  startDispute(newState, data, env);
