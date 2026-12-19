import { logError } from '../../../support/logger';
import type { EntityCandidate, EntityFrame, EntityState } from '../../types';
import { getBoardHandoverFrameConfig, withBoardAuthority } from '../authority/board-handover';
import { copyProposableAccounts } from '../account/touched-accounts';
import { entityLog } from '../entity-log';
import {
  createEntityFrameHashFromStateRoot,
  entityFrameEventsEqual,
} from '../frame';
import { getPrevFrameHash } from '../frame/lineage';
import { buildEntityHashesToSign } from '../input/hanko-witness';
import {
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import { getEntityLeaderState } from '../leader';
import { expectedCommittedLeaderState } from '../leader/certificates';
import {
  buildEntityFrameAuthority,
  computeCanonicalEntityConsensusStateHash,
  computeEntityAccountDigests,
  computeEntityAccountFieldDigests,
  computeEntityConsensusSectionDigestsCold,
  computeEntityFrameAuthorityRoot,
} from '../state-root';
import type { applyEntityFrame } from '../frame/application';

export type AppliedEntityFrameOutput = Awaited<ReturnType<typeof applyEntityFrame>>;

export type ReplayedFrameVerifyCodes = {
  readonly logEventPrefix: 'proposal' | 'commit';
  readonly eventsMismatchCode: string;
  readonly stateRootMismatchCode: string;
  readonly authorityRootMismatchCode: string;
  readonly frameHashMismatchCode?: string;
  readonly logRootDiagnostics?: boolean;
};

export const resolveReplayLeaderBaseState = (
  env: ApplyEntityInputContext['env'],
  baseState: EntityState,
  frame: EntityFrame,
): {
  replayBaseState: EntityState;
  frameLeader: ReturnType<typeof expectedCommittedLeaderState>;
  handoverFrameLeader?: ReturnType<typeof expectedCommittedLeaderState> | undefined;
} => {
  const committedLeader = getEntityLeaderState(baseState);
  const handoverConfig = getBoardHandoverFrameConfig(env, baseState, frame.txs);
  const authorityBase = handoverConfig
    ? withBoardAuthority(baseState, handoverConfig, frame.height)
    : baseState;
  const frameLeader = expectedCommittedLeaderState(authorityBase, frame);
  const replayBaseState = handoverConfig
    ? baseState
    : frameLeader.view > committedLeader.view ||
        frameLeader.activeValidatorId.toLowerCase() !== committedLeader.activeValidatorId.toLowerCase()
      ? { ...baseState, leaderState: frameLeader }
      : baseState;
  return { replayBaseState, frameLeader, handoverFrameLeader: handoverConfig ? frameLeader : undefined };
};

const rejectReplayedFrame = async (
  context: ApplyEntityInputContext,
  code?: string,
): Promise<{ accepted: false; result: ApplyEntityInputResult }> => {
  await context.env.accountAuthorityEntityStage?.discardFinishedAttempt?.();
  return { accepted: false, result: rejectEntityConsensusInput(context, code) };
};

const verifyReplayedCommitments = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  state: EntityState,
  codes: ReplayedFrameVerifyCodes,
): Promise<string | { accepted: false; result: ApplyEntityInputResult }> => {
  const { workingReplica } = context;
  const stateRoot = computeCanonicalEntityConsensusStateHash(state);
  if (stateRoot !== frame.stateRoot) {
    if (codes.logRootDiagnostics) {
      entityLog.error(`${codes.logEventPrefix}.state_root_rejected`, {
        expected: stateRoot,
        received: frame.stateRoot,
        sections: computeEntityConsensusSectionDigestsCold(state),
        accounts: computeEntityAccountDigests(state),
        accountFields: computeEntityAccountFieldDigests(state),
      });
    }
    return rejectReplayedFrame(context, codes.stateRootMismatchCode);
  }
  const authorityRoot = computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(state));
  if (authorityRoot !== frame.authorityRoot) {
    if (codes.logRootDiagnostics) {
      entityLog.error(`${codes.logEventPrefix}.authority_root_rejected`, {
        expected: authorityRoot,
        received: frame.authorityRoot,
      });
    }
    return rejectReplayedFrame(context, codes.authorityRootMismatchCode);
  }
  const replayedHash = createEntityFrameHashFromStateRoot(
    getPrevFrameHash(workingReplica.state),
    frame.height,
    frame.timestamp,
    frame.txs,
    frame.events,
    state.entityId,
    stateRoot,
    authorityRoot,
    frame.entityContext,
    frame.jPrefixCertificate,
  );
  if (replayedHash !== frame.hash) {
    logError('FRAME_CONSENSUS', '❌ HASH MISMATCH: replayed frame hash rejected', {
      expected: replayedHash,
      received: frame.hash,
    });
    return rejectReplayedFrame(context, codes.frameHashMismatchCode);
  }
  return replayedHash;
};

export const verifyReplayedEntityFrame = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  applied: AppliedEntityFrameOutput,
  frameLeader: ReturnType<typeof expectedCommittedLeaderState>,
  codes: ReplayedFrameVerifyCodes,
): Promise<
  | { accepted: true; execution: EntityCandidate; replayedHash: string }
  | { accepted: false; result: ApplyEntityInputResult }
> => {
  const { workingReplica } = context;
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
    return rejectReplayedFrame(context, codes.eventsMismatchCode);
  }
  const state: EntityState = {
    ...newState,
    entityId: workingReplica.state.entityId,
    height: frame.height,
    timestamp: frame.timestamp,
    leaderState: frameLeader,
  };
  const verifiedHash = await verifyReplayedCommitments(context, frame, state, codes);
  if (typeof verifiedHash !== 'string') return verifiedHash;
  const hashesToSign = buildEntityHashesToSign(
    workingReplica.state.entityId,
    frame.height,
    verifiedHash,
    collectedHashes,
  );
  return {
    accepted: true,
    replayedHash: verifiedHash,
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
