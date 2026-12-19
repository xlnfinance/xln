import { buildQuorumHanko } from '../../../hanko/signing';
import { logError, shortHash, shortId } from '../../../support/logger';
import { removeCommittedTxsFromMempool } from '../../../protocol/state/tx-multiset';
import type { EntityFrame, EntityCandidate, EntityReplica } from '../../types';
import type { HankoString } from '../../../types/hanko';
import type { AccountAuthorityCommittedHanko } from '../../runtime-context';
import { commitEntityFrameCandidateState } from '../../state-clone';
import {
  verifyHashPrecommitSignatures,
} from '../leader/certificates';
import { entityLog } from '../entity-log';
import {
  emitCommittedEntitySizeLog,
  prepareCommittedEntitySizeLog,
} from '../state-quota';
import {
  pruneReplicaFinalizedJHistory,
  runLocalPostCommitHooks,
  seedReplicaJHistoryFromCommittedAnchor,
} from '../j-prefix/prefix-round';
import { materializeCommittedEntityOutputs } from '../output/publication';
import {
  appendCertifiedEntityFrameLink,
  buildCertifiedEntityFrameLink,
} from '../frame/lineage';
import { requireCertifiedEntityFrameAfterQuorum } from '../frame/phase-views';
import {
  attachHankoWitnessToOutputs,
  getEntityHashManifestMismatch,
  isWitnessHashType,
  pruneHankoWitnessToReachableState,
  attachHankoWitnessesToState,
} from '../input/hanko-witness';
import { touchedAccountIdsForHankoAttachment } from '../account/touched-accounts';
import { replayCommitFrame } from './catch-up';
import {
  commitEntityConsensusInput,
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import { isEntityActiveLeader } from '../leader';
import { cloneEntityBftQC } from '../leader/bft-votes';

type HankoBuildResult =
  | { accepted: true; hankos: HankoString[] }
  | { accepted: false; result: ApplyEntityInputResult };

const buildCommitHankos = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
  signaturesBySigner: Map<string, string[]>,
  localProposal: boolean,
  localCommitHankos?: readonly HankoString[],
): Promise<HankoBuildResult> => {
  const { env, workingReplica } = context;
  const hashes = execution.hashesToSign;
  // The single-signer proposer built every exact secondary Hanko once while
  // certification. Keep that full list on the local stack only: the certified frame
  // persists just its own Hanko after Account/output witnesses are attached.
  if (localProposal) {
    if (
      !localCommitHankos ||
      localCommitHankos.length !== hashes.length ||
      localCommitHankos.some(hanko => typeof hanko !== 'string' || hanko.length === 0) ||
      frame.hankos?.length !== 1 ||
      frame.hankos[0] !== localCommitHankos[0]
    ) {
      throw new Error(
        `LOCAL_ENTITY_COMMIT_HANKO_MANIFEST_MISMATCH:${frame.height}:${frame.hash}:` +
        `${localCommitHankos?.length ?? 0}:${hashes.length}`,
      );
    }
    return { accepted: true, hankos: [...localCommitHankos] };
  }
  const manifestMismatch = getEntityHashManifestMismatch(
    hashes,
    frame.hashesToSign,
  );
  if (manifestMismatch) {
    logError(
      'FRAME_CONSENSUS',
      `❌ BYZANTINE: Commit secondary hash manifest mismatch: ${manifestMismatch}`,
      {
        frame: frame.hash,
        expected: hashes,
        received: frame.hashesToSign ?? null,
      },
    );
    return { accepted: false, result: rejectEntityConsensusInput(context) };
  }
  for (const [signerId, signatures] of signaturesBySigner) {
    if (
      verifyHashPrecommitSignatures(
        env,
        signerId,
        hashes,
        signatures,
        'COMMIT_REJECTED',
      )
    ) {
      continue;
    }
    logError(
      'FRAME_CONSENSUS',
      `❌ BYZANTINE: Invalid hash signature bundle from ${signerId}`,
      { frame: frame.hash },
    );
    return { accepted: false, result: rejectEntityConsensusInput(context) };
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
  return { accepted: true, hankos };
};

const attachCommitProofsAndOutputs = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
  hankos: HankoString[],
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
    accountHankos.set(hash, {
      hash,
      hanko: witness.hanko,
      type: witness.type,
      entityHeight: witness.entityHeight,
      createdAt: witness.createdAt,
    });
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
  const emitterId =
    frame.leader.relayCertificate?.preparedFrameHash === frame.hash
      ? frame.leader.relayCertificate.nextLeaderId
      : frame.leader.proposerSignerId;
  const isEmitter =
    emitterId.toLowerCase() === workingReplica.signerId.toLowerCase();
  entityOutbox.push(
    ...materializeCommittedEntityOutputs(
      execution.outputs,
      execution.state.entityId,
      workingReplica.signerId,
      isEmitter,
    ),
  );
  if (isEmitter) jOutbox.push(...execution.jOutputs);
};

const installCommittedState = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
  hankos: HankoString[],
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
  const entitySizeLog = prepareCommittedEntitySizeLog(
    env,
    previousState,
    committedState,
  );
  context.accountJClaimNodeChanges = execution.accountJClaimNodeChanges;
  workingReplica.state = committedState;
  storageChanges.push(
    ...execution.storageChanges,
    { family: 'entity', entityId: committedState.entityId },
  );
  emitCommittedEntitySizeLog(entitySizeLog);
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
};

const clearCommittedRoundEnvelope = (
  workingReplica: EntityReplica,
  frame: EntityFrame,
): void => {
  delete workingReplica.proposal;
  delete workingReplica.lockedFrame;
  delete workingReplica.bftRound;
  delete workingReplica.lockedQC;
  delete workingReplica.pendingPrepareQC;
  delete workingReplica.commitQC;
  if (workingReplica.bftVotedViews && workingReplica.state.height >= workingReplica.bftVotedViews.height) {
    delete workingReplica.bftVotedViews;
  }
  delete workingReplica.candidate;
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
    /** Board to notify (defaults to the committed board); a handover notifies the retired one. */
    broadcastValidators?: readonly string[];
    /** Frame built by this replica in this same input (single-signer board = own quorum). */
    localProposal?: boolean;
    /** Full single-signer proof list owned only by the current call stack. */
    localCommitHankos?: readonly HankoString[];
  } = {},
): Promise<ApplyEntityInputResult> => {
  const { env, entityOutbox, workingReplica } = context;
  const proof = await buildCommitHankos(
    context,
    frame,
    execution,
    signaturesBySigner,
    options.localProposal === true,
    options.localCommitHankos,
  );
  if (!proof.accepted) return proof.result;
  let committedExecution = execution;
  const stage = env.accountAuthorityEntityStage;
  const expectedAccountsRoot = execution.state.accounts.rootHash();
  if (stage?.hasMatchingAccountsRoot && !(await stage.hasMatchingAccountsRoot(expectedAccountsRoot))) {
    const resolved = await replayCommitFrame(context, frame, { skipJRangeCheck: true });
    if (resolved.kind === 'result') return resolved.result;
    const replayedAccountsRoot = resolved.execution.state.accounts.rootHash();
    if (replayedAccountsRoot !== expectedAccountsRoot) {
      throw new Error(
        `ENTITY_COMMIT_WORKER_REPLAY_ROOT_MISMATCH:${expectedAccountsRoot}:${replayedAccountsRoot}`,
      );
    }
    committedExecution = resolved.execution;
  }
  await attachCommitProofsAndOutputs(context, frame, committedExecution, proof.hankos);
  installCommittedState(context, frame, committedExecution, proof.hankos);
  // Runtime persists the exact proposer-observed context committed by this
  // frame. A validator must never reconstruct it from its own live gossip.
  // Our own frame's context is already exclusively ours; no clone.
  context.entityContext = options.localProposal ? frame.entityContext : structuredClone(frame.entityContext);
  if (options.broadcastCommit) {
    if (workingReplica.commitQC && workingReplica.commitQC.frameHash.toLowerCase() === frame.hash.toLowerCase()) {
      frame.commitQC = cloneEntityBftQC(workingReplica.commitQC);
    }
    const precommitSigners = [...signaturesBySigner.keys()];
    const validators = options.broadcastValidators ?? workingReplica.state.config.validators;
    entityLog.debug('commit.notify_validators', {
      frame: shortHash(frame.hash),
      validators: validators.length - 1,
      precommitSigners: precommitSigners.map(shortId),
    });
    for (const validatorId of validators) {
      if (validatorId.toLowerCase() === workingReplica.signerId.toLowerCase()) {
        continue;
      }
      entityOutbox.push({
        entityId: workingReplica.entityId,
        signerId: validatorId,
        proposedFrame: frame,
      });
    }
  }

  clearCommittedRoundEnvelope(workingReplica, frame);
  workingReplica.lastConsensusProgressAt = env.state.timestamp;
  workingReplica.isProposer = isEntityActiveLeader(workingReplica);
  await runLocalPostCommitHooks(env, workingReplica, entityOutbox);
  entityLog.debug('commit.applied', {
    height: workingReplica.state.height,
    frame: shortHash(frame.hash),
  });
  return commitEntityConsensusInput(context);
};
