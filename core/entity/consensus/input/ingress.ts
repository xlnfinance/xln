import { shortId } from '../../../support/logger';
import { cloneIsolatedEntityInput } from '../../state/input-clone';
import { forkEntityReplicaForInput } from '../../replica/replica-clone';
import type { EntityInput, EntityReplica } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import { HEAVY_LOGS } from '../../../support/debug-flags';
import { copyLocalEntityLeaderTimeoutVoteAuthorization } from '../leader';
import {
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from './types';
import {
  getEntityMempoolAdmissionError,
  isSingleSignerEntity,
  isEntityInputWellFormed,
} from '../replica-validation';
import { entityLog } from '../entity-log';
import { getNextAuthority } from '../authority/board-activation';
import { isObserver } from '../authority/board-seats';

export type EntityInputIngress =
  | { accepted: false; result: ApplyEntityInputResult }
  | {
      accepted: true;
      context: ApplyEntityInputContext;
      entityDisplay: string;
      quietRuntimeLogs: boolean;
    };

const rejectIngress = (
  code: string,
  replica: EntityReplica,
): EntityInputIngress => ({
  accepted: false,
  result: {
    outcome: { kind: 'rejected', code },
    newState: replica.state,
    outputs: [],
    jOutputs: [],
    workingReplica: replica,
    candidateEffects: [],
    storageChanges: [],
  },
});

const logEntityInput = (
  env: EntityRuntimeContext,
  input: EntityInput,
  replica: EntityReplica,
  entityDisplay: string,
  frameHash: string,
): void => {
  if (env.quietRuntimeLogs !== true) {
    const hasActivity = Boolean(
      (input.entityTxs?.length ?? 0) > 0 ||
      input.proposedFrame ||
      input.hashPrecommits?.size ||
      input.jPrefixAttestations?.size,
    );
    const write = hasActivity ? entityLog.info : entityLog.debug;
    write('input.received', {
      entity: entityDisplay,
      signer: shortId(replica.signerId),
      ts: env.state.timestamp,
      txs: input.entityTxs?.map(tx => tx.type) ?? [],
      mempool: replica.mempool.length,
      proposer: replica.isProposer,
      proposal: replica.proposal?.hash?.slice(0, 10) || 'none',
      frame: frameHash,
      precommits: input.hashPrecommits?.size || 0,
      jPrefixAttestations: input.jPrefixAttestations?.size || 0,
    });
  }
  if (input.hashPrecommits?.size && HEAVY_LOGS) {
    entityLog.debug('input.precommits', {
      signers: [...input.hashPrecommits.keys()].map(shortId),
    });
  }
};

const controlsNextFrame = (env: EntityRuntimeContext, replica: EntityReplica): boolean => {
  const { activationHeight, stalled } = getNextAuthority(env, replica);
  return !stalled && activationHeight === null;
};

export const prepareEntityInputIngress = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  ingressInput: EntityInput,
  trustedLocalRuntimeProtocol: 'cross-j' | 'account-work' | undefined,
  promoteCandidateState: boolean,
  atomicAccountInput: boolean,
): EntityInputIngress => {
  const trustedLocalCrossJurisdiction = trustedLocalRuntimeProtocol === 'cross-j';
  // The board can change between two sibling commands. The seat that lost it refuses them, as a
  // remote sibling would: a chain event must not stop the Runtime of a replaced signer.
  if (
    (trustedLocalCrossJurisdiction && !isSingleSignerEntity(replica.state)) ||
    ((trustedLocalCrossJurisdiction || atomicAccountInput) && !controlsNextFrame(env, replica))
  ) {
    return rejectIngress('ENTITY_BOARD_REPLACED', replica);
  }
  // Commands go to a board. An observer queues none and passes none on.
  if (ingressInput.entityTxs?.length && isObserver(env, replica)) {
    return rejectIngress('ENTITY_SIGNER_NOT_ON_BOARD', replica);
  }
  const admissionError = getEntityMempoolAdmissionError(
    replica,
    ingressInput,
    trustedLocalCrossJurisdiction,
  );
  if (admissionError) {
    entityLog.warn('input.mempool_admission_rejected', { entityId: ingressInput.entityId, reason: admissionError });
    return rejectIngress('ENTITY_MEMPOOL_ADMISSION_REJECTED', replica);
  }

  // Validate the exact wire bytes before canonical clone normalization can
  // discard forbidden fields or coerce malformed signature containers.
  if (!isEntityInputWellFormed(ingressInput)) {
    return rejectIngress('ENTITY_INPUT_INVALID', replica);
  }
  const accountInputOnly = Boolean(
    ingressInput.entityTxs?.length &&
    ingressInput.entityTxs.every(tx => tx.type === 'accountInput') &&
    !ingressInput.proposedFrame &&
    !ingressInput.bftMessage &&
    !ingressInput.hashPrecommits &&
    !ingressInput.jPrefixAttestations &&
    !ingressInput.leaderTimeoutVote,
  );
  const workingReplica = forkEntityReplicaForInput(replica, accountInputOnly);
  const input = cloneIsolatedEntityInput(ingressInput);
  if (ingressInput.leaderTimeoutVote && input.leaderTimeoutVote) {
    copyLocalEntityLeaderTimeoutVoteAuthorization(
      ingressInput.leaderTimeoutVote,
      input.leaderTimeoutVote,
    );
  }
  const entityDisplay = input.entityId;
  const frameHash = input.proposedFrame?.hash?.slice(0, 10) || 'none';
  logEntityInput(env, input, workingReplica, entityDisplay, frameHash);

  return {
    accepted: true,
    context: {
      env,
      entityInput: input,
      workingReplica,
      entityOutbox: [],
      jOutbox: [],
      candidateEffects: [],
      storageChanges: [],
      frameHash,
      promoteCandidateState,
      // The WAL journals one context per committed proposer frame, keyed by
      // replica and height, for external inputs and for Runtime-derived
      // account-work / immediate cross-J frames alike. Replay consumes the
      // exact height-bound context of each frame and never re-materializes.
      usePersistedReplayContext: true,
    },
    entityDisplay,
    quietRuntimeLogs: env.quietRuntimeLogs === true,
  };
};
