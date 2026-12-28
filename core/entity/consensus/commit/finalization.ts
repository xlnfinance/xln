import { buildQuorumHanko } from '../../../hanko/signing';
import { logError, shortHash, shortId } from '../../../support/logger';
import { normalizeEntityRef } from '../../../support/boundary-guards';
import { removeCommittedTxsFromMempool } from '../../../protocol/state/tx-multiset';
import type { EntityFrame, EntityCandidate, EntityReplica } from '../../types';
import type { HankoString } from '../../../types/hanko';
import type { AccountAuthorityCommittedHanko } from '../../runtime-context';
import { commitEntityFrameCandidateState } from '../../state-clone';
import {
  verifyHashPrecommitSignatures,
} from '../leader/certificates';
import { entityLog } from '../entity-log';
import { logCommittedEntitySize } from '../state-quota';
import {
  pruneReplicaFinalizedJHistory,
  advanceLocalJPrefixRoundAfterCommit,
  seedReplicaJHistoryFromCommittedAnchor,
} from '../j-prefix/prefix-round';
import { materializeSeatOutputs } from '../output/publication';
import {
  appendCertifiedEntityFrameLink,
  buildCertifiedEntityFrameLink,
} from '../frame/lineage';
import { requireCertifiedEntityFrameAfterQuorum } from '../frame/phase-views';
import {
  attachHankoWitnessToOutputs,
  isEntityHashManifestRejected,
  isWitnessHashType,
  pruneHankoWitnessToReachableState,
  attachHankoWitnessesToState,
} from '../input/hanko-witness';
import { touchedAccountIdsForHankoAttachment } from '../account/touched-accounts';
import { dropOpenRound } from '../authority/board-activation';
import { getOtherHolders, mayReceive } from '../authority/board-seats';
import { replayReceivedFrame } from '../frame/replay';
import {
  commitEntityConsensusInput,
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import { dropNonLeaderScheduledWakes, isEntityActiveLeader } from '../leader';
import { cloneEntityBftQC, effectiveProposalPrepareSigner } from '../leader/bft-votes';

/** One Hanko for each hash of the manifest, or null when the manifest or a signature is not that of this frame. */
const buildCommitHankos = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
  signaturesBySigner: Map<string, string[]>,
  localCommitHankos: readonly HankoString[] | undefined,
): Promise<readonly HankoString[] | null> => {
  const { env, workingReplica } = context;
  const hashes = execution.hashesToSign;
  // The single-signer proposer built every exact secondary Hanko once while
  // certification. Keep that full list on the local stack only: the certified frame
  // persists just its own Hanko after Account/output witnesses are attached.
  if (localCommitHankos) {
    if (
      localCommitHankos.length !== hashes.length ||
      localCommitHankos.some(hanko => typeof hanko !== 'string' || hanko.length === 0) ||
      frame.hankos?.length !== 1 ||
      frame.hankos[0] !== localCommitHankos[0]
    ) {
      throw new Error(
        `LOCAL_ENTITY_COMMIT_HANKO_MANIFEST_MISMATCH:${frame.height}:${frame.hash}:` +
        `${localCommitHankos.length}:${hashes.length}`,
      );
    }
    return localCommitHankos;
  }
  if (isEntityHashManifestRejected(hashes, frame, 'Commit secondary')) return null;
  for (const [signerId, signatures] of signaturesBySigner) {
    if (verifyHashPrecommitSignatures(env, signerId, hashes, signatures, 'COMMIT_REJECTED')) continue;
    logError(
      'FRAME_CONSENSUS',
      `❌ BYZANTINE: Invalid hash signature bundle from ${signerId}`,
      { frame: frame.hash },
    );
    return null;
  }
  const hankos: HankoString[] = [];
  for (let index = 0; index < hashes.length; index += 1) {
    const hashInfo = hashes[index];
    if (!hashInfo) continue;
    const signatures = [...signaturesBySigner].flatMap(
      ([signerId, signerSignatures]) => {
        const signature = signerSignatures[index];
        return signature ? [{ signerId, signature }] : [];
      },
    );
    hankos.push(
      await buildQuorumHanko(
        env,
        workingReplica.state.entityId,
        hashInfo.hash,
        signatures,
        execution.state.config,
        execution.state,
      ),
    );
  }
  entityLog.debug('commit.signatures_verified', {
    count: signaturesBySigner.size,
    frame: shortHash(frame.hash),
  });
  return hankos;
};

const attachCommitProofsAndOutputs = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
  hankos: readonly HankoString[],
): Promise<void> => {
  const { env, entityOutbox, jOutbox, workingReplica } = context;
  const hankoWitness = workingReplica.hankoWitness ?? new Map();
  workingReplica.hankoWitness = hankoWitness;
  execution.hashesToSign.forEach((hashInfo, index) => {
    const hanko = hankos[index];
    if (!hanko || !isWitnessHashType(hashInfo.type)) return;
    hankoWitness.set(hashInfo.hash, {
      hanko,
      type: hashInfo.type,
      entityHeight: frame.height,
      createdAt: env.state.timestamp,
    });
  });
  const touchedAccountIds = touchedAccountIdsForHankoAttachment(
    execution.state,
    execution.proposableAccounts,
    execution.storageChanges,
  );
  attachHankoWitnessesToState(
    execution.state,
    workingReplica.hankoWitness,
    frame.height,
    touchedAccountIds,
  );
  attachHankoWitnessToOutputs(
    execution.outputs,
    execution.jOutputs,
    workingReplica.hankoWitness,
    frame.height,
    execution.state,
  );
  const accountHankos = new Map<string, AccountAuthorityCommittedHanko>();
  for (const [hash, witness] of workingReplica.hankoWitness) {
    if (witness.type !== 'accountFrame' && witness.type !== 'dispute' && witness.type !== 'settlement') continue;
    accountHankos.set(hash, { ...witness, hash, type: witness.type });
  }
  await env.accountAuthorityEntityStage?.installCommittedAccountHankos({
    ownerEntityId: execution.state.entityId,
    entityState: execution.state,
    entityHeight: frame.height,
    touchedAccountIds,
    hankos: accountHankos,
  });
  pruneHankoWitnessToReachableState(
    execution.state,
    workingReplica.hankoWitness,
  );
  const emitterId = effectiveProposalPrepareSigner(frame);
  const isEmitter = emitterId === normalizeEntityRef(workingReplica.signerId);
  entityOutbox.push(...materializeSeatOutputs(execution.outputs, execution.state, workingReplica.signerId, emitterId));
  if (isEmitter) jOutbox.push(...execution.jOutputs);
};

const installCommittedState = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
  hankos: readonly HankoString[],
): void => {
  const { env, workingReplica, candidateEffects, storageChanges } = context;
  const previousState = workingReplica.state;
  if (context.promoteCandidateState) {
    commitEntityFrameCandidateState(execution.state);
  }
  execution.state.entityId = previousState.entityId;
  execution.state.height = frame.height;
  execution.state.prevFrameHash = frame.hash;
  // Keep the sealed overlay object. Do not spread-clone EntityState on commit.
  const committedState = execution.state;
  logCommittedEntitySize(env, previousState, committedState);
  workingReplica.state = committedState;
  storageChanges.push(
    ...execution.storageChanges,
    { family: 'entity', entityId: committedState.entityId },
  );
  const entityFrameHanko = hankos[0];
  if (!entityFrameHanko) {
    throw new Error(`ENTITY_FRAME_COMMIT_HANKO_MISSING:${frame.height}:${frame.hash}`);
  }
  // Secondary Hankos are already attached to their exact latest Account,
  // dispute, Entity-output or J payload. Retaining them again in lineage made
  // one 292 KB signature manifest occupy 8.84 MB without adding authority.
  frame.hankos = [entityFrameHanko];
  requireCertifiedEntityFrameAfterQuorum(frame);
  appendCertifiedEntityFrameLink(
    workingReplica,
    buildCertifiedEntityFrameLink(
      committedState.entityId,
      frame,
      committedState,
      execution.authority ? { stateRoot: frame.stateRoot, authority: execution.authority } : undefined,
    ),
    candidateEffects,
  );
  candidateEffects.push(...execution.candidateEffects);
  seedReplicaJHistoryFromCommittedAnchor(workingReplica, frame.txs);
  pruneReplicaFinalizedJHistory(workingReplica);
  if (frame.txs.length > 0) {
    workingReplica.mempool = removeCommittedTxsFromMempool(
      workingReplica.mempool,
      frame.txs,
    );
  }
  dropNonLeaderScheduledWakes(workingReplica, isEntityActiveLeader(workingReplica));
};

export const clearCommittedRoundEnvelope = (
  workingReplica: EntityReplica,
  frame: EntityFrame,
): void => {
  dropOpenRound(workingReplica);
  if (workingReplica.bftVotedViews && workingReplica.state.height >= workingReplica.bftVotedViews.height) {
    delete workingReplica.bftVotedViews;
  }
  if (frame.leader.relayCertificate?.preparedFrameHash === frame.hash) {
    workingReplica.pendingLeaderCertificate = structuredClone(
      frame.leader.relayCertificate,
    );
  } else {
    delete workingReplica.pendingLeaderCertificate;
  }
  workingReplica.leaderVotes = new Map();
  if (
    workingReplica.localLeaderTimeoutView &&
    workingReplica.state.height >= workingReplica.localLeaderTimeoutView.targetHeight
  ) {
    delete workingReplica.localLeaderTimeoutView;
  }
};

export const finalizeCommitNotification = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
  signaturesBySigner: Map<string, string[]>,
  options: {
    broadcastCommit?: boolean;
    /**
     * Full proof list of the frame that this replica built in this same input (single-signer board = own quorum).
     * Only the current call stack owns it.
     */
    localCommitHankos?: readonly HankoString[];
  } = {},
): Promise<ApplyEntityInputResult> => {
  const { env, entityOutbox, workingReplica } = context;
  const { localCommitHankos } = options;
  const hankos = await buildCommitHankos(context, frame, execution, signaturesBySigner, localCommitHankos);
  if (!hankos) return rejectEntityConsensusInput(context);
  let committedExecution = execution;
  const stage = env.accountAuthorityEntityStage;
  const expectedAccountsRoot = execution.state.accounts.rootHash();
  if (stage?.hasMatchingAccountsRoot && !(await stage.hasMatchingAccountsRoot(expectedAccountsRoot))) {
    const replayed = await replayReceivedFrame(context, frame, 'COMMIT');
    if ('result' in replayed) return replayed.result;
    const replayedAccountsRoot = replayed.candidate.state.accounts.rootHash();
    if (replayedAccountsRoot !== expectedAccountsRoot) {
      throw new Error(
        `ENTITY_COMMIT_WORKER_REPLAY_ROOT_MISMATCH:${expectedAccountsRoot}:${replayedAccountsRoot}`,
      );
    }
    committedExecution = replayed.candidate;
  }
  await attachCommitProofsAndOutputs(context, frame, committedExecution, hankos);
  installCommittedState(context, frame, committedExecution, hankos);
  // Runtime persists the exact proposer-observed context committed by this
  // frame. A validator must never reconstruct it from its own live gossip.
  // Our own frame's context is already exclusively ours; no clone.
  context.entityContext = localCommitHankos ? frame.entityContext : structuredClone(frame.entityContext);
  if (options.broadcastCommit) {
    if (workingReplica.commitQC && workingReplica.commitQC.frameHash.toLowerCase() === frame.hash.toLowerCase()) {
      frame.commitQC = cloneEntityBftQC(workingReplica.commitQC);
    }
    const precommitSigners = [...signaturesBySigner.keys()];
    // By the state after this frame: an observer that it removes does not get it any more.
    const recipients = getOtherHolders(env, workingReplica).filter(signerId => mayReceive(env, workingReplica, signerId));
    entityLog.debug('commit.notify_holders', {
      frame: shortHash(frame.hash),
      recipients: recipients.length,
      precommitSigners: precommitSigners.map(shortId),
    });
    for (const signerId of recipients) {
      entityOutbox.push({ entityId: workingReplica.entityId, signerId, proposedFrame: frame });
    }
  }

  clearCommittedRoundEnvelope(workingReplica, frame);
  workingReplica.lastConsensusProgressAt = env.state.timestamp;
  workingReplica.isProposer = isEntityActiveLeader(workingReplica);
  advanceLocalJPrefixRoundAfterCommit(env, workingReplica, entityOutbox);
  entityLog.debug('commit.applied', {
    height: workingReplica.state.height,
    frame: shortHash(frame.hash),
  });
  return commitEntityConsensusInput(context);
};
