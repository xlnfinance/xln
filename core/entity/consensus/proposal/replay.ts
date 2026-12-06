import { logError, shortHash } from '../../../support/logger';
import type { EntityState, EntityFrame, EntityCandidate } from '../../types';
import { applyEntityFrame } from '../frame/application';
import { copyProposableAccounts } from '../account/touched-accounts';
import { createEntityFrameHashFromStateRoot, entityFrameEventsEqual } from '../frame';
import {
  buildEntityHashesToSign,
  getEntityHashManifestMismatch,
} from '../input/hanko-witness';
import {
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import {
  buildEntityFrameAuthority,
  computeEntityAccountDigests,
  computeEntityAccountFieldDigests,
  computeCanonicalEntityConsensusStateHash,
  computeEntityConsensusSectionDigestsCold,
  computeEntityFrameAuthorityRoot,
} from '../state-root';
import {
  expectedCommittedLeaderState,
} from '../leader/certificates';
import { getEntityLeaderState } from '../leader';
import { entityLog } from '../entity-log';
import { getPrevFrameHash } from '../frame/lineage';
import { FailureDispositionError, StorageFailureError } from '../../../protocol/errors/failure-taxonomy';
import { MalformedEntityFrameInputError } from '../../tx/processing/invariant-errors';
import { assertHtlcPreparedInfraContext } from '../../../books/pay/materialize-context';
import { requireEntityEncryptionPrivateKey } from '../../auth/crypto';
import { assertEntityInfraContextAuthority } from '../frame/infra-context-validation';
import { getBoardHandoverLeaderState } from '../authority/board-handover';

export type ProposalReplayResult =
  | { accepted: true; execution: EntityCandidate }
  | { accepted: false; result: ApplyEntityInputResult };

const rejectProposal = (
  context: ApplyEntityInputContext,
  reason?: string,
): ProposalReplayResult => ({ accepted: false, result: rejectEntityConsensusInput(context, reason) });

const verifyProposalRoots = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  state: EntityState,
): ProposalReplayResult | null => {
  const stateRoot = computeCanonicalEntityConsensusStateHash(state);
  if (stateRoot !== frame.stateRoot) {
    entityLog.error('proposal.state_root_rejected', {
      expected: stateRoot,
      received: frame.stateRoot,
      sections: computeEntityConsensusSectionDigestsCold(state),
      accounts: computeEntityAccountDigests(state),
      accountFields: computeEntityAccountFieldDigests(state),
    });
    return rejectProposal(context, 'PROPOSAL_STATE_ROOT_MISMATCH');
  }
  const authorityRoot = computeEntityFrameAuthorityRoot(
    buildEntityFrameAuthority(state),
  );
  if (authorityRoot !== frame.authorityRoot) {
    entityLog.error('proposal.authority_root_rejected', {
      expected: authorityRoot,
      received: frame.authorityRoot,
    });
    return rejectProposal(context, 'PROPOSAL_AUTHORITY_ROOT_MISMATCH');
  }
  return null;
};

const verifyProposalFrameHash = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  state: EntityState,
): ProposalReplayResult | null => {
  const frameHash = createEntityFrameHashFromStateRoot(
    getPrevFrameHash(context.workingReplica.state),
    frame.height,
    frame.timestamp,
    frame.txs,
    frame.events,
    state.entityId,
    frame.stateRoot,
    frame.authorityRoot,
    frame.entityContext,
    frame.jPrefixCertificate,
  );
  if (frameHash === frame.hash) return null;
  logError('FRAME_CONSENSUS', '❌ HASH MISMATCH: invalid proposal frame hash', {
    expected: frameHash,
    received: frame.hash,
  });
  return rejectProposal(context, 'PROPOSAL_FRAME_HASH_MISMATCH');
};

const buildVerifiedProposalHashes = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  collectedHashes: NonNullable<EntityCandidate['hashesToSign']>,
): NonNullable<EntityCandidate['hashesToSign']> | ProposalReplayResult => {
  const hashesToSign = buildEntityHashesToSign(
    context.workingReplica.state.entityId,
    frame.height,
    frame.hash,
    collectedHashes,
  );
  const mismatch = getEntityHashManifestMismatch(hashesToSign, frame.hashesToSign);
  if (!mismatch) return hashesToSign;
  logError(
    'FRAME_CONSENSUS',
    `❌ BYZANTINE: Secondary hash manifest mismatch: ${mismatch}`,
    {
      frame: frame.hash,
      expected: hashesToSign,
      received: frame.hashesToSign ?? null,
    },
  );
  return rejectProposal(context);
};

const resolveProposalReplayLeaderState = (
  env: ApplyEntityInputContext['env'],
  baseState: EntityState,
  frame: EntityFrame,
) =>
  getBoardHandoverLeaderState(env, baseState, frame.txs) ?? expectedCommittedLeaderState(baseState, frame);

const executeProposedEntityFrame = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
): Promise<Awaited<ReturnType<typeof applyEntityFrame>> | ProposalReplayResult> => {
  try {
    await assertEntityInfraContextAuthority(
      context.env,
      frame.entityContext,
      context.workingReplica.state,
      frame.txs,
    );
    await assertHtlcPreparedInfraContext({
      state: { ...context.workingReplica.state, timestamp: frame.timestamp },
      proposalTxs: frame.txs,
      context: frame.entityContext,
      entityEncryptionPrivateKey: requireEntityEncryptionPrivateKey(
        context.env,
        context.workingReplica.state.entityId,
      ),
    });
    const committedLeader = getEntityLeaderState(context.workingReplica.state);
    const frameLeader = resolveProposalReplayLeaderState(context.env, context.workingReplica.state, frame);
    const replayBaseState =
      frameLeader.view > committedLeader.view ||
      frameLeader.activeValidatorId.toLowerCase() !== committedLeader.activeValidatorId.toLowerCase()
        ? { ...context.workingReplica.state, leaderState: frameLeader }
        : context.workingReplica.state;
    return await applyEntityFrame(
      context.env,
      replayBaseState,
      frame.entityContext,
      frame.txs,
      frame.timestamp,
    );
  } catch (error) {
    if (error instanceof MalformedEntityFrameInputError) {
      entityLog.info('proposal.execution_rejected', {
        txType: error.txType,
        rejection: error.rejection,
      });
      return rejectProposal(
        context,
        error.txType === 'entityCommand'
          ? 'PROPOSAL_ENTITY_COMMAND_REJECTED'
          : 'PROPOSAL_FRAME_INPUT_REJECTED',
      );
    }
    if (error instanceof FailureDispositionError && !(error instanceof StorageFailureError)) {
      entityLog.warn('proposal.execution_invariant_rejected', {
        code: error.code,
        disposition: error.disposition,
        error: error.message,
      });
      return rejectProposal(context, 'PROPOSAL_FRAME_INPUT_REJECTED');
    }
    throw error;
  }
};

export const replayProposedEntityFrame = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
): Promise<ProposalReplayResult> => {
  const applied = await executeProposedEntityFrame(context, frame);
  if ('accepted' in applied) return applied;
  const {
    newState,
    collectedHashes = [],
    outputs,
    jOutputs,
    candidateEffects,
    events,
    storageChanges,
    proposableAccounts,
    accountJClaimNodeChanges,
  } = applied;
  if (!entityFrameEventsEqual(events, frame.events)) {
    await context.env.accountAuthorityEntityStage?.discardFinishedAttempt?.();
    return rejectProposal(context, 'PROPOSAL_FRAME_EVENTS_MISMATCH');
  }
  const state = {
    ...newState,
    entityId: context.workingReplica.state.entityId,
    height: frame.height,
    timestamp: frame.timestamp,
    leaderState: resolveProposalReplayLeaderState(context.env, context.workingReplica.state, frame),
  };
  const rootFailure = verifyProposalRoots(context, frame, state);
  if (rootFailure) {
    await context.env.accountAuthorityEntityStage?.discardFinishedAttempt?.();
    return rootFailure;
  }
  const hashFailure = verifyProposalFrameHash(context, frame, state);
  if (hashFailure) {
    await context.env.accountAuthorityEntityStage?.discardFinishedAttempt?.();
    return hashFailure;
  }
  const hashesToSign = buildVerifiedProposalHashes(
    context,
    frame,
    collectedHashes,
  );
  if (!Array.isArray(hashesToSign)) {
    await context.env.accountAuthorityEntityStage?.discardFinishedAttempt?.();
    return hashesToSign;
  }

  entityLog.debug('proposal.hash_verified', { frame: shortHash(frame.hash) });
  return {
    accepted: true,
    execution: {
      frameHash: frame.hash,
      height: frame.height,
      state,
      outputs,
      jOutputs,
      hashesToSign,
      candidateEffects,
      storageChanges,
      proposableAccounts: copyProposableAccounts(proposableAccounts),
      ...(accountJClaimNodeChanges ? { accountJClaimNodeChanges } : {}),
    },
  };
};
