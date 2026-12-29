import { removeFromEntityQueue } from '../../command';
import { signAccountFrame, signDigestsBatch } from '../../../account/crypto';
import {
  assertEntityConfigBoardAuthority,
  encodeSingleSignerEntityHankos,
} from '../../../hanko/signing';
import { shortHash, shortId } from '../../../support/logger';
import { normalizeEntityRef } from '../../../support/boundary-guards';
import { assertFrameJPrefix } from '../../../jurisdiction/machine/history/j-prefix-consensus';
import {
  cloneIsolatedEntityLeaderCertificate,
  cloneIsolatedProposedEntityFrame,
} from '../../state/input-clone';
import type { EntityReplica, EntityState, EntityFrame, EntityCandidate } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityTx } from '../../../types/entity-tx';
import type { HankoString } from '../../../types/hanko';
import {
  createEntityFrameHashFromStateRoot,
  entityFrameEventsEqual,
} from '../frame';
import { applyEntityFrame, getEntityFrameShapeError } from '../frame/application';
import { findCounterpartyBoardActivationConflict } from './policy';
import { FailureDispositionError, rejectFailure } from '../../../protocol/errors/failure-taxonomy';
import { copyProposableAccounts } from '../account/touched-accounts';
import {
  buildEntityHashesToSign,
  getEntityHashManifestMismatch,
} from '../input/hanko-witness';
import type { ApplyEntityInputContext, ApplyEntityInputResult } from '../input/types';
import { getEntityLeaderState, getReplicaProposalLeader } from '../leader';
import {
  shouldKeepPreparedEntityFrame,
  type EntityProposalSelection,
} from './selection';
import {
  expectedCommittedLeaderState,
  selectPreparedFrameFromCertificate,
} from '../leader/certificates';
import {
  buildEntityBftVoteBody,
  cloneEntityBftVote,
  computeAuthorityBoardHash,
  signEntityBftVote,
} from '../leader/bft-votes';
import {
  advanceBftRound,
  computeSafeAuthorityBoardHash,
  initBftRoundForProposal,
  recordLocalBftVote,
} from '../leader/bft-round';
import { entityLog } from '../entity-log';
import {
  assertProposerJRangesMatchLocalHistory,
  validateFrameJRange,
} from '../j-prefix/prefix-round';
import {
  getPrevFrameHash,
} from '../frame/lineage';
import {
  buildEntityFrameAuthority,
  computeCanonicalEntityConsensusStateHash,
  computeEntityFrameAuthorityRoot,
} from '../state-root';
import { fitEntityProposalToWireBudget } from './wire-budget';
import { resolveEntityProposalTimestamp } from './clock';
import { primeProposalHankos } from './hanko/prime-hankos';
import { countOp, OP_COUNTERS_ENABLED } from '../../../support/performance/op-counters';
import { assertEstimatedCertifiedEntityFrameWire } from '../frame/validation';
import { cumulativeMarksToPhases, snapshotPerfPhases } from '../../../support/performance/profile';
import {
  assertHtlcPreparedInfraContext,
  expandEffectiveHtlcFrameTxsWithOwners,
  startInboundLayerPriming,
} from '../../../books/pay/materialize-context';
import { requireEntityEncryptionPrivateKey } from '../../auth/crypto';
import { assertEntityInfraContextAuthority } from '../frame/infra-context-validation';
import { proposalNeedsHtlcInfra, recordFailedEntityProposal, refusedTxIndexes, repeatFailedEntityProposal } from './infra-context';
import { collectBoardHashes } from '../authority/account-envelopes';
import { getActivatedFrameConfig, getFrameAuthorityState, getNextAuthority } from '../authority/board-activation';
import { finalizeCommitNotification } from '../commit/finalization';
import { MalformedEntityFrameInputError } from '../../tx/processing/invariant-errors';
import { commandRefusedEvents } from '../../tx/processing/command-refusal';
import { entityFrameProfileEnabled, entityFrameSlowMs } from '../frame/profile';
import { getPerfMs } from '../../../support/time';

type ProposalProfile = {
  startedAt: number;
  checkpoints: Record<string, number>;
  checkpoint: (label: string) => void;
};


const markProposalPhase = (env: EntityRuntimeContext, phase: string): void => {
  if (env.infrastructure) env.infrastructure.runtimeFramePhase = phase;
};

const withFrameLeaderState = (
  state: EntityState,
  leader: ReturnType<typeof getEntityLeaderState>,
): EntityState => {
  const committed = getEntityLeaderState(state);
  return leader.view > committed.view || leader.activeValidatorId.toLowerCase() !== committed.activeValidatorId.toLowerCase()
    ? { ...state, leaderState: leader }
    : state;
};

const verifyReplayedPreparedFrame = (
  replica: EntityReplica,
  frame: EntityFrame,
  expectedParent: string,
  frameLeader: ReturnType<typeof getEntityLeaderState>,
  applied: Awaited<ReturnType<typeof applyEntityFrame>>,
): EntityCandidate => {
  if (!entityFrameEventsEqual(applied.events, frame.events)) {
    throw rejectFailure('ENTITY_PREPARED_EVENTS_MISMATCH');
  }
  const state = {
    ...applied.newState,
    entityId: replica.state.entityId,
    height: frame.height,
    timestamp: frame.timestamp,
    leaderState: frameLeader,
  };
  const stateRoot = computeCanonicalEntityConsensusStateHash(state);
  if (stateRoot !== frame.stateRoot) {
    throw rejectFailure('ENTITY_PREPARED_STATE_ROOT_MISMATCH', `ENTITY_PREPARED_STATE_ROOT_MISMATCH:expected=${stateRoot}:received=${frame.stateRoot}`);
  }
  const authorityRoot = computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(state));
  if (authorityRoot !== frame.authorityRoot) {
    throw rejectFailure('ENTITY_PREPARED_AUTHORITY_ROOT_MISMATCH', `ENTITY_PREPARED_AUTHORITY_ROOT_MISMATCH:expected=${authorityRoot}:received=${frame.authorityRoot}`);
  }
  const replayedHash = createEntityFrameHashFromStateRoot(
    expectedParent, frame.height, frame.timestamp, frame.txs, frame.events,
    state.entityId, stateRoot, authorityRoot, frame.entityContext, frame.jPrefixCertificate,
  );
  if (replayedHash !== frame.hash) {
    throw rejectFailure('ENTITY_PREPARED_FRAME_HASH_MISMATCH', `ENTITY_PREPARED_FRAME_HASH_MISMATCH:expected=${replayedHash}:received=${frame.hash}`);
  }
  const hashesToSign = buildEntityHashesToSign(
    replica.entityId, frame.height, replayedHash, collectBoardHashes(state, replayedHash, applied.collectedHashes),
  );
  const mismatch = getEntityHashManifestMismatch(hashesToSign, frame.hashesToSign);
  if (mismatch) throw rejectFailure('ENTITY_PREPARED_MANIFEST_MISMATCH', `ENTITY_PREPARED_MANIFEST_MISMATCH:${mismatch}`);
  return {
    frameHash: frame.hash,
    height: frame.height,
    state,
    outputs: applied.outputs,
    jOutputs: applied.jOutputs,
    hashesToSign,
    candidateEffects: applied.candidateEffects,
    storageChanges: applied.storageChanges,
    proposableAccounts: copyProposableAccounts(applied.proposableAccounts),
  };
};

const replayPreparedFrameForRelay = async (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  frame: EntityFrame,
): Promise<EntityCandidate> => {
  await assertEntityConfigBoardAuthority(env, replica.state.entityId, replica.state.config, replica.state);
  const expectedParent = getPrevFrameHash(replica.state);
  if (frame.parentFrameHash !== expectedParent) {
    throw rejectFailure(
      'ENTITY_PREPARED_PARENT_MISMATCH',
      `ENTITY_PREPARED_PARENT_MISMATCH:expected=${expectedParent}:received=${frame.parentFrameHash}:height=${frame.height}`,
    );
  }
  if (findCounterpartyBoardActivationConflict(replica.state.entityId, frame.txs)) {
    throw rejectFailure('ENTITY_PREPARED_COUNTERPARTY_BOARD_ACTIVATION_MIXED');
  }
  const shapeError = getEntityFrameShapeError(replica.state, frame.entityContext, frame.txs);
  if (shapeError) {
    throw rejectFailure('ENTITY_PREPARED_FRAME_SHAPE_INVALID', `ENTITY_PREPARED_FRAME_SHAPE_INVALID:${shapeError}`);
  }
  const authorityBase = getFrameAuthorityState(env, replica.state, frame.txs, frame.height);
  const activatesBoard = authorityBase !== replica.state;
  const frameLeader = expectedCommittedLeaderState(authorityBase, frame);
  await assertEntityInfraContextAuthority(env, frame.entityContext, replica.state, frame.txs);
  await assertHtlcPreparedInfraContext({
    state: { ...replica.state, timestamp: frame.timestamp },
    proposalTxs: frame.txs,
    context: frame.entityContext,
    entityEncryptionPrivateKey: requireEntityEncryptionPrivateKey(env, replica.entityId),
  });
  const frameInputState = activatesBoard ? replica.state : withFrameLeaderState(replica.state, frameLeader);
  // Keep halt policy: local bugs or untyped invariants during certified relay replay fail-stop.
  const applied = await applyEntityFrame(
    env, frameInputState, frame.entityContext, frame.txs, frame.timestamp,
    false, 'halt', activatesBoard ? frameLeader : undefined,
  );
  return verifyReplayedPreparedFrame(replica, frame, expectedParent, frameLeader, applied);
};

const tryReplayPreparedFrameForRelay = async (
  env: EntityRuntimeContext,
  workingReplica: EntityReplica,
  preparedFrame: EntityFrame,
): Promise<EntityCandidate | null> => {
  try {
    return await replayPreparedFrameForRelay(env, workingReplica, preparedFrame);
  } catch (error) {
    const isTypedPreparedReject =
      error instanceof MalformedEntityFrameInputError
      || (error instanceof FailureDispositionError && error.disposition === 'reject');
    if (!isTypedPreparedReject) throw error;
    await env.accountAuthorityEntityStage?.discardFinishedAttempt?.();
    entityLog.warn('leader.prepared_frame_relay_rejected', {
      entity: shortId(workingReplica.state.entityId),
      frame: shortHash(preparedFrame.hash),
      error: error instanceof Error ? error.message : String(error),
    });
    // Preserve pendingLeaderCertificate, lockedFrame, and lockedQC so a local
    // relay rejection can never unlock a certified hash or drop highQC evidence.
    return null;
  }
};

const resolvePreparedFrameForRelay = (
  env: EntityRuntimeContext,
  workingReplica: EntityReplica,
  certificate: NonNullable<EntityReplica['pendingLeaderCertificate']>,
): EntityFrame | null => {
  const locked = workingReplica.lockedFrame;
  if (locked && locked.hash === certificate.preparedFrameHash) {
    if (
      workingReplica.lockedQC
      && locked.hash.toLowerCase() !== workingReplica.lockedQC.frameHash.toLowerCase()
    ) {
      entityLog.warn('leader.prepared_frame_relay_qc_conflict', {
        entity: shortId(workingReplica.state.entityId),
        recovered: shortHash(locked.hash),
        locked: shortHash(workingReplica.lockedQC.frameHash),
      });
      return null;
    }
    return locked;
  }
  const { replica: relayAuthorityReplica } = getNextAuthority(env, workingReplica);
  try {
    const recovered = selectPreparedFrameFromCertificate(env, relayAuthorityReplica.state, certificate)?.frame;
    if (recovered && recovered.hash === certificate.preparedFrameHash) {
      if (
        workingReplica.lockedQC
        && recovered.hash.toLowerCase() !== workingReplica.lockedQC.frameHash.toLowerCase()
      ) {
        entityLog.warn('leader.prepared_frame_relay_qc_conflict', {
          entity: shortId(workingReplica.state.entityId),
          recovered: shortHash(recovered.hash),
          locked: shortHash(workingReplica.lockedQC.frameHash),
        });
        return null;
      }
      workingReplica.lockedFrame = recovered;
      return recovered;
    }
  } catch (error) {
    if (!(error instanceof FailureDispositionError && error.disposition === 'reject')) {
      throw error;
    }
    entityLog.warn('leader.prepared_frame_relay_select_failed', {
      entity: shortId(workingReplica.state.entityId),
      expected: shortHash(certificate.preparedFrameHash ?? ''),
      error: error.message,
    });
  }
  entityLog.warn('leader.prepared_frame_relay_missing', {
    entity: shortId(workingReplica.state.entityId),
    expected: shortHash(certificate.preparedFrameHash ?? ''),
    actual: locked ? shortHash(locked.hash) : 'none',
  });
  return null;
};

export const relayPreparedFrameIfReady = async (
  context: ApplyEntityInputContext,
  localCanPropose: boolean,
  isSingleSigner: boolean,
): Promise<void> => {
  const { env, entityInput, entityOutbox, workingReplica } = context;
  const certificate = workingReplica.pendingLeaderCertificate;
  if (
    isSingleSigner ||
    !localCanPropose ||
    workingReplica.proposal ||
    certificate?.targetHeight !== workingReplica.state.height + 1 ||
    !certificate.preparedFrameHash
  ) return;

  const preparedFrame = resolvePreparedFrameForRelay(env, workingReplica, certificate);
  if (!preparedFrame) return;
  // The certificate stays pending: this leader relays once its watcher agrees,
  // or the next view picks another leader. A lagging watcher is not corruption.
  const relayBaseState = getFrameAuthorityState(env, workingReplica.state, preparedFrame.txs, preparedFrame.height);
  const proposerId = expectedCommittedLeaderState(relayBaseState, preparedFrame).activeValidatorId;
  if (validateFrameJRange(context, preparedFrame, proposerId, 'RELAY')) return;
  const candidate = await tryReplayPreparedFrameForRelay(env, workingReplica, preparedFrame);
  if (!candidate) return;
  workingReplica.candidate = candidate;
  const relayed = cloneIsolatedProposedEntityFrame(preparedFrame);
  delete relayed.hankos;
  delete relayed.commitQC;
  relayed.collectedSigs = new Map();
  relayed.leader.relayCertificate = cloneIsolatedEntityLeaderCertificate(certificate);
  const boardHash = computeAuthorityBoardHash(env, candidate.state.config);
  const prepareVote = await signEntityBftVote(
    env,
    workingReplica.signerId,
    buildEntityBftVoteBody(
      'prepare',
      workingReplica.state.entityId,
      boardHash,
      relayed.parentFrameHash,
      relayed.height,
      certificate.toView,
      relayed.hash,
    ),
  );
  relayed.leader.prepareSignature = prepareVote.signature;
  if (!recordLocalBftVote(workingReplica, 'prepare', relayed.height, certificate.toView, relayed.hash)) {
    throw new Error(`ENTITY_BFT_RELAY_PREPARE_EQUIVOCATION:${relayed.height}:${certificate.toView}`);
  }
  workingReplica.proposal = relayed;
  initBftRoundForProposal(env, workingReplica, relayed, candidate.state.config, boardHash, [
    cloneEntityBftVote(prepareVote),
  ]);
  for (const validatorId of workingReplica.candidate.state.config.validators) {
    if (validatorId.toLowerCase() === workingReplica.signerId.toLowerCase()) continue;
    entityOutbox.push({
      entityId: entityInput.entityId,
      signerId: validatorId,
      proposedFrame: cloneIsolatedProposedEntityFrame(relayed),
    });
  }
  entityLog.warn('leader.prepared_frame_relayed', {
    frame: shortHash(preparedFrame.hash),
    relayer: shortId(workingReplica.signerId),
    view: certificate.toView,
  });
  await advanceBftRound(context, relayed, candidate, candidate.state.config, boardHash);
};

const shouldStartProposal = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  selection: EntityProposalSelection,
  localCanPropose: boolean,
): boolean => {
  const nextHeight = replica.state.height + 1;
  const certifiedLeaderTransition = Boolean(
    replica.pendingLeaderCertificate &&
    replica.pendingLeaderCertificate.targetHeight === nextHeight &&
    !replica.pendingLeaderCertificate.preparedFrameHash,
  );
  // This seat led this view before it lost its replica, and another seat returned the vote. That seat also returns
  // the frame: a second frame in the same view would be equivocation.
  const voted = replica.bftVotedViews;
  const nextAuthority = getNextAuthority(env, replica);
  const view = getReplicaProposalLeader(nextAuthority.replica).view;
  if (voted?.height === nextHeight && voted.prepare.has(view)) return false;
  return (
    localCanPropose &&
    (selection.proposalTxs.length > 0 ||
      selection.shouldRollFrozenBaseJPrefixRound ||
      (selection.proposalSelection.currentAuthorityReady &&
        (selection.hasProposableAccountMempool || certifiedLeaderTransition))) &&
    !replica.proposal &&
    !replica.lockedFrame &&
    !replica.lockedQC &&
    replica.commitQC?.height !== nextHeight &&
    !(
      replica.pendingPrepareQC?.height === nextHeight &&
      (() => {
        const nextBoardHash = computeSafeAuthorityBoardHash(env, nextAuthority.replica.state.config);
        return !nextBoardHash || normalizeEntityRef(replica.pendingPrepareQC.boardHash) === nextBoardHash;
      })()
    )
  );
};

const buildProposalState = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  appliedState: EntityState,
  txs: readonly EntityTx[],
  height: number,
  timestamp: number,
  view: number,
): EntityState => {
  const activatesBoard = getActivatedFrameConfig(env, replica.state, txs) !== null;
  return {
    ...appliedState,
    entityId: replica.state.entityId,
    height,
    timestamp,
    leaderState: {
      activeValidatorId: replica.signerId.toLowerCase(),
      view,
      changedAtHeight: activatesBoard || replica.pendingLeaderCertificate?.targetHeight === height
        ? height
        : (replica.state.leaderState?.changedAtHeight ?? 0),
    },
  };
};

/**
 * Account digests (frame/ack/dispute Hankos) are final once the frame is applied,
 * before the Entity state root, frame hash and output hashes exist. Start
 * that batch on the pool first so secp256k1 overlaps the Patricia root walk;
 * the remainder is signed after the frame hash. Bytes and order are exactly
 * those of one batch over the manifest.
 */
type EarlyManifestSignatures = Readonly<{
  hashes: readonly string[];
  signatures: Promise<string[] | null>;
}>;

const startEarlyManifestSignatures = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  collectedHashes: ReadonlyArray<{ hash: string }> | undefined,
): EarlyManifestSignatures | null => {
  if (!collectedHashes || collectedHashes.length === 0) return null;
  const hashes = collectedHashes.map(entry => entry.hash);
  const signatures = signDigestsBatch(env, replica.signerId, hashes);
  // The rejection (if any) surfaces at the await in signProposalManifest.
  signatures.catch(() => undefined);
  return { hashes, signatures };
};

const signProposalManifest = async (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  state: EntityState,
  hashesToSign: ReturnType<typeof buildEntityHashesToSign>,
  early: EarlyManifestSignatures | null,
): Promise<string[]> => {
  const authorityAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
  await assertEntityConfigBoardAuthority(
    env,
    replica.state.entityId,
    state.config,
    state,
  );
  countOp('entity.proposal.boardAuthority', 0, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - authorityAt) * 1_000) : 0);
  const earlySigned = early ? await early.signatures : null;
  if (early && earlySigned) {
    const byHash = new Map<string, string>();
    early.hashes.forEach((hash, index) => {
      const signature = earlySigned[index];
      if (signature === undefined) throw new Error(`ENTITY_EARLY_MANIFEST_SIGNATURE_MISSING:${hash}`);
      byHash.set(hash, signature);
    });
    const remaining = hashesToSign.filter(entry => !byHash.has(entry.hash)).map(entry => entry.hash);
    const lateSigned = remaining.length === 0
      ? []
      : (await signDigestsBatch(env, replica.signerId, remaining))
        ?? remaining.map(hash => signAccountFrame(env, replica.signerId, hash));
    remaining.forEach((hash, index) => {
      const signature = lateSigned[index];
      if (signature === undefined) throw new Error(`ENTITY_LATE_MANIFEST_SIGNATURE_MISSING:${hash}`);
      byHash.set(hash, signature);
    });
    return hashesToSign.map(entry => {
      const signature = byHash.get(entry.hash);
      if (signature === undefined) throw new Error(`ENTITY_MANIFEST_SIGNATURE_MISSING:${entry.hash}`);
      return signature;
    });
  }
  // Same deterministic secp256k1 bytes either way; the pool takes the batch
  // off the main thread on a Hub, a single-runtime host signs inline.
  const pooled = await signDigestsBatch(env, replica.signerId, hashesToSign.map(hash => hash.hash));
  if (pooled) return pooled;
  return hashesToSign.map(hash => signAccountFrame(env, replica.signerId, hash.hash));
};

const assertProposalPrefix = (
  env: EntityRuntimeContext,
  committedReplica: EntityReplica,
  authorityReplica: EntityReplica,
  selection: EntityProposalSelection,
  view: number,
  leaderId: string,
): void => {
  const { proposalJPrefixCertificate, proposalTxs } = selection;
  // The activation chain starts at the committed board. The resulting prefix
  // certificate and leader are authenticated by the board installed by that
  // same frame; using it for both checks would apply the board change twice.
  assertProposerJRangesMatchLocalHistory(env, committedReplica, proposalTxs, leaderId);
  assertFrameJPrefix(env, authorityReplica, {
    height: committedReplica.state.height + 1,
    parentFrameHash: getPrevFrameHash(committedReplica.state),
    leader: { proposerSignerId: authorityReplica.signerId.toLowerCase(), view },
    txs: proposalTxs,
    ...(proposalJPrefixCertificate ? { jPrefixCertificate: proposalJPrefixCertificate } : {}),
  });
};

const storeCandidate = (
  replica: EntityReplica,
  applied: Awaited<ReturnType<typeof applyEntityFrame>>,
  state: EntityState,
  frameHash: string,
  hashesToSign: ReturnType<typeof buildEntityHashesToSign>,
  authority: ReturnType<typeof buildEntityFrameAuthority>,
): EntityCandidate => {
  replica.candidate = {
    frameHash,
    height: state.height,
    state,
    outputs: applied.outputs,
    jOutputs: applied.jOutputs,
    hashesToSign,
    candidateEffects: applied.candidateEffects,
    storageChanges: applied.storageChanges,
    proposableAccounts: copyProposableAccounts(applied.proposableAccounts),
    authority,
  };
  return replica.candidate;
};

type PreparedEntityProposal = Readonly<{
  txs: EntityTx[];
  entityContext: EntityFrame['entityContext'];
  applied: Awaited<ReturnType<typeof applyEntityFrame>>;
  leader: ReturnType<typeof getReplicaProposalLeader>;
  jPrefixCertificate: EntityFrame['jPrefixCertificate'] | undefined;
}>;

type CertifiedEntityProposal = Readonly<{
  frame: EntityFrame;
  /** Full secondary proof material lives only across this local commit call. */
  localCommitHankos?: readonly HankoString[];
}>;

const fitAndApplyEntityProposal = async (
  context: ApplyEntityInputContext,
  selection: EntityProposalSelection,
  profile: ProposalProfile,
): Promise<PreparedEntityProposal | null> => {
  const { env, workingReplica } = context;
  const { proposalJPrefixCertificate, proposalTxs } = selection;
  const { replica: authorityReplica, activationHeight } = getNextAuthority(env, workingReplica);
  const leader = getReplicaProposalLeader(authorityReplica);
  assertProposalPrefix(env, workingReplica, authorityReplica, selection, leader.view, leader.activeValidatorId);
  markProposalPhase(env, 'apply.entity.proposal.wire-fit');
  const fitted = await fitEntityProposalToWireBudget({
    env,
    replica: workingReplica,
    proposalTxs,
    jPrefixCertificate: proposalJPrefixCertificate ?? undefined,
    usePersistedReplayContext: context.usePersistedReplayContext,
    ...(selection.proposalSelection.wirePrefixMeter
      ? { wirePrefixMeter: selection.proposalSelection.wirePrefixMeter }
      : {}),
    ...(selection.requiredTxPrefixCount !== undefined
      ? { requiredPrefixCount: selection.requiredTxPrefixCount }
      : {}),
    ...(selection.standingVotes ? { standingVotes: selection.standingVotes } : {}),
  });
  if (fitted.txs.length !== selection.proposalTxs.length) selection.proposalTxs = fitted.txs;
  profile.checkpoint('wireFit');
  // Hanko recovery for the candidate set started at proposal start; the
  // synchronous verifiers below hit the memo once it lands.
  markProposalPhase(env, 'apply.entity.proposal.hanko-prime');
  await (context.hankoPriming ??
    primeProposalHankos(selection.proposalTxs, env.accountAuthorityEntityStage ? 'frame' : 'frame-and-dispute'));
  markProposalPhase(env, 'apply.entity.proposal.frame-apply');
  const activatesBoard = activationHeight !== null;
  const frameInputState = activatesBoard
    ? workingReplica.state
    : withFrameLeaderState(workingReplica.state, leader);
  const applied = await applyEntityFrame(
    env,
    frameInputState,
    fitted.entityContext,
    selection.proposalTxs,
    resolveEntityProposalTimestamp(env, workingReplica.state),
    !fitted.replayed,
    'reject',
    activatesBoard ? leader : undefined,
  );
  profile.checkpoint('frameApply');
  if (!shouldKeepPreparedEntityFrame(selection, applied.accountsToProposeFramesCount)) {
    await env.accountAuthorityEntityStage?.discardFinishedAttempt?.();
    return null;
  }
  return {
    txs: selection.proposalTxs,
    entityContext: fitted.entityContext,
    applied,
    leader,
    jPrefixCertificate: proposalJPrefixCertificate ?? undefined,
  };
};

const signMultiSignerProposalPrepare = async (
  context: ApplyEntityInputContext,
  state: EntityState,
  leaderBody: EntityFrame['leader'],
  frameBase: Omit<EntityFrame, 'collectedSigs' | 'hankos'>,
): Promise<void> => {
  const { env, workingReplica } = context;
  await assertEntityConfigBoardAuthority(
    env,
    workingReplica.state.entityId,
    state.config,
    state,
  );
  markProposalPhase(env, 'apply.entity.proposal.bft-prepare');
  const boardHash = computeAuthorityBoardHash(env, state.config);
  const prepareVote = await signEntityBftVote(
    env,
    workingReplica.signerId,
    buildEntityBftVoteBody(
      'prepare',
      workingReplica.state.entityId,
      boardHash,
      frameBase.parentFrameHash,
      frameBase.height,
      leaderBody.view,
      frameBase.hash,
    ),
  );
  leaderBody.prepareSignature = prepareVote.signature;
  if (!recordLocalBftVote(workingReplica, 'prepare', frameBase.height, leaderBody.view, frameBase.hash)) {
    throw new Error(`ENTITY_BFT_PREPARE_EQUIVOCATION:${frameBase.height}:${leaderBody.view}`);
  }
  initBftRoundForProposal(env, workingReplica, frameBase, state.config, boardHash, [
    cloneEntityBftVote(prepareVote),
  ]);
};

const certifySingleSignerProofs = async (
  context: ApplyEntityInputContext,
  state: EntityState,
  height: number,
  frameHash: string,
  hashesToSign: ReturnType<typeof buildEntityHashesToSign>,
  earlySignatures: EarlyManifestSignatures | null,
  profile: ProposalProfile,
): Promise<{
  collectedSigs: Map<string, string[]>;
  localCommitHankos: readonly HankoString[];
  entityFrameHanko: HankoString;
}> => {
  const { env, workingReplica } = context;
  markProposalPhase(env, 'apply.entity.proposal.manifest-sign');
  const selfSigs = await signProposalManifest(env, workingReplica, state, hashesToSign, earlySignatures);
  profile.checkpoint('manifestSignatures');
  const localCommitHankos = encodeSingleSignerEntityHankos(
    env,
    workingReplica.state.entityId,
    workingReplica.signerId,
    selfSigs,
    state,
  );
  const entityFrameHanko = localCommitHankos[0];
  if (!entityFrameHanko) {
    throw new Error(`LOCAL_ENTITY_FRAME_HANKO_MISSING:${height}:${frameHash}`);
  }
  profile.checkpoint('hankoEncoding');
  return {
    collectedSigs: new Map([[workingReplica.signerId.toLowerCase(), selfSigs]]),
    localCommitHankos,
    entityFrameHanko,
  };
};

const recordProposalWireMetrics = (txCount: number, estimatedWireBytes: number): void => {
  countOp('entity.frame.certified', estimatedWireBytes);
  countOp(`entity.frame.txs.${
    txCount === 0 ? '0' : txCount === 1 ? '1' : txCount < 8 ? '2-7'
      : txCount < 32 ? '8-31' : txCount < 128 ? '32-127' : '128+'
  }`);
};

const certifyEntityProposal = async (
  context: ApplyEntityInputContext,
  selection: EntityProposalSelection,
  prepared: PreparedEntityProposal,
  profile: ProposalProfile,
): Promise<CertifiedEntityProposal> => {
  const { env, workingReplica } = context;
  const { txs, entityContext, applied, leader, jPrefixCertificate } = prepared;
  const height = workingReplica.state.height + 1;
  const timestamp = resolveEntityProposalTimestamp(env, workingReplica.state);
  markProposalPhase(env, 'apply.entity.proposal.state');
  const state = buildProposalState(env, workingReplica, applied.newState, txs, height, timestamp, leader.view);
  const parentFrameHash = getPrevFrameHash(workingReplica.state);
  profile.checkpoint('proposalState');
  const earlySignatures = selection.isSingleSigner
    ? startEarlyManifestSignatures(env, workingReplica, applied.collectedHashes)
    : null;
  markProposalPhase(env, 'apply.entity.proposal.state-root');
  const stateRoot = computeCanonicalEntityConsensusStateHash(state);
  profile.checkpoint('stateRoot');
  const authority = buildEntityFrameAuthority(state);
  const authorityRoot = computeEntityFrameAuthorityRoot(authority);
  profile.checkpoint('authorityRoot');
  const frameHash = createEntityFrameHashFromStateRoot(
    parentFrameHash, height, timestamp, txs, applied.events, state.entityId,
    stateRoot, authorityRoot, entityContext, jPrefixCertificate,
  );
  profile.checkpoint('frameHash');
  const hashesToSign = buildEntityHashesToSign(
    workingReplica.state.entityId,
    height,
    frameHash,
    collectBoardHashes(state, frameHash, applied.collectedHashes),
  );
  profile.checkpoint('hashManifest');
  const leaderBody: EntityFrame['leader'] = {
    proposerSignerId: workingReplica.signerId.toLowerCase(),
    view: leader.view,
    // Only the certificate for this height (getReplicaProposalLeader). A relay
    // certificate kept after its frame committed is stale: every validator
    // would fail it and wait for a view change.
    ...(workingReplica.pendingLeaderCertificate?.targetHeight === height
      ? { certificate: workingReplica.pendingLeaderCertificate }
      : {}),
  };
  const frameBase = {
    height,
    parentFrameHash,
    stateRoot,
    authorityRoot,
    timestamp,
    entityContext,
    txs: [...txs],
    events: applied.events,
    hash: frameHash,
    leader: leaderBody,
    hashesToSign,
  };
  const certifiedContext = selection.isSingleSigner ? 'SingleSignerEntityFrame' : 'MultiSignerEntityFrame';
  const estimatedWireBytes = assertEstimatedCertifiedEntityFrameWire(
    jPrefixCertificate ? { ...frameBase, jPrefixCertificate } : frameBase,
    workingReplica.signerId,
    selection.isSingleSigner,
    certifiedContext,
  );
  recordProposalWireMetrics(txs.length, estimatedWireBytes);
  profile.checkpoint('wireEstimate');
  let collectedSigs = new Map<string, string[]>();
  let localCommitHankos: readonly HankoString[] | undefined;
  let entityFrameHanko: HankoString | undefined;
  if (selection.isSingleSigner) {
    const signed = await certifySingleSignerProofs(
      context, state, height, frameHash, hashesToSign, earlySignatures, profile,
    );
    collectedSigs = signed.collectedSigs;
    localCommitHankos = signed.localCommitHankos;
    entityFrameHanko = signed.entityFrameHanko;
  } else {
    await signMultiSignerProposalPrepare(context, state, leaderBody, frameBase);
    profile.checkpoint('manifestSignatures');
  }
  const frame: EntityFrame = {
    ...frameBase,
    ...(jPrefixCertificate ? { jPrefixCertificate: structuredClone(jPrefixCertificate) } : {}),
    collectedSigs,
    ...(entityFrameHanko ? { hankos: [entityFrameHanko] } : {}),
  };
  // This is the owning constructor, not an untrusted wire boundary. The body
  // was already canonically encoded and bounded by createEntityFrameHash*, and
  // the conservative certified-size template above includes every fixed-size
  // signature and a larger-than-canonical single-signer Hanko. Re-decoding the
  // object here encoded the multi-megabyte frame twice more per proposal.
  // Remote/recovered frames still use validateProposedEntityFrame at ingress.
  storeCandidate(workingReplica, applied, state, frameHash, hashesToSign, authority);
  return {
    frame,
    ...(localCommitHankos ? { localCommitHankos } : {}),
  };
};

/**
 * Build the next Entity frame from the selected mempool txs: fit to wire,
 * apply, hash, sign own manifest. Same for every board size; a single-signer
 * board additionally creates its own quorum Hankos here since no precommit
 * round follows.
 */
const buildEntityProposal = async (
  context: ApplyEntityInputContext,
  selection: EntityProposalSelection,
  profile: ProposalProfile,
): Promise<CertifiedEntityProposal | null> => {
  const { env, workingReplica } = context;
  // Asked before the wire budget cuts the attempt, so live and replay pair the same attempts with the same records.
  const readsOutsideState = proposalNeedsHtlcInfra(workingReplica.state, selection.proposalTxs);
  let prepared: PreparedEntityProposal | null;
  try {
    if (readsOutsideState) repeatFailedEntityProposal(env, workingReplica, selection);
    prepared = await fitAndApplyEntityProposal(context, selection, profile);
  } catch (error) {
    if (readsOutsideState) recordFailedEntityProposal(env, workingReplica, selection.proposalTxs, error);
    throw error;
  }
  return prepared ? certifyEntityProposal(context, selection, prepared, profile) : null;
};

/**
 * A vote that approves a draft stands also when the draft cannot be prepared, for example a payment that has no route
 * any more. The next attempt keeps the vote, and the reducer closes the proposal as refused. The journal needs nothing
 * new for it: it already names the transaction that an attempt refused, and the rest follows from State.
 * A vote that fails once more is refused itself.
 */
const keepVoteOfFailedDraft = (state: EntityState, selection: EntityProposalSelection, refused: EntityTx): boolean => {
  if (selection.standingVotes?.has(refused)) return false;
  const releasesDraft = expandEffectiveHtlcFrameTxsWithOwners(state, selection.proposalTxs)
    .some(({ owner, draftId }) => owner === refused && draftId !== undefined);
  if (releasesDraft) selection.standingVotes = new Set([...selection.standingVotes ?? [], refused]);
  return releasesDraft;
};

/** Take the refused transactions out of the attempt; the next one is built from the others. */
const removeRefusedTxs = (selection: EntityProposalSelection, refused: ReadonlySet<EntityTx>): void => {
  const required = selection.requiredTxPrefixCount;
  if (required !== undefined) {
    selection.requiredTxPrefixCount = selection.proposalTxs.slice(0, required).filter(tx => !refused.has(tx)).length;
  }
  selection.proposalTxs = selection.proposalTxs.filter(tx => !refused.has(tx));
  // The byte meter indexes prefixes of the list it was built for.
  const { wirePrefixMeter: _staleMeter, ...remainingSelection } = selection.proposalSelection;
  selection.proposalSelection = remainingSelection;
};

/**
 * Proposing straight from the mempool: a rejected tx (a peer's invalid
 * certified output, a stale command) must not poison every other tx batched
 * into the same frame. One attempt takes out all the Account inputs it refused,
 * so a peer's burst costs one rebuild and the honest Accounts go on in the same
 * flush. A refused input never changed its Account, so the frame has the bytes
 * it would have without them. Invariant failures keep propagating; only
 * `reject`-disposition frame rejections are evicted.
 * The frame prefix is cut before apply (LIMITS.MAX_ENTITY_FRAME_TXS and the
 * canonical byte budget); a frame that still outgrows a byte bound after apply
 * halts, so live and replay derive the same frame from the same FIFO.
 */
const buildEntityProposalEvictingRejected = async (
  context: ApplyEntityInputContext,
  selection: EntityProposalSelection,
  profile: ProposalProfile,
): Promise<CertifiedEntityProposal | null> => {
  // Each round evicts at least one tx or lets one vote stand, and the last one is
  // rethrown, so twice the initial length bounds the loop. Re-reading the shrinking
  // length here stopped after floor(n/2)+1 evictions and halted with honest txs untried.
  const maxRounds = selection.proposalTxs.length * 2;
  const refusedInputs = new Set<unknown>();
  // The queue outside of this attempt holds each command as it was before it moved up.
  const queuedAs = new Map<EntityTx, EntityTx>();
  for (let round = 0; round <= maxRounds; round += 1) {
    try {
      return await buildEntityProposal(context, selection, profile);
    } catch (error) {
      if (!(error instanceof MalformedEntityFrameInputError) || error.frameTx === undefined) throw error;
      const refused = refusedTxIndexes(selection.proposalTxs, error).flatMap(index => selection.proposalTxs[index] ?? []);
      const last = refused.at(-1);
      const queue = new Set(context.workingReplica.mempool);
      if (!last || refused.some(tx => !queue.has(tx))) throw error;
      if (refused.length === 1 && keepVoteOfFailedDraft(context.workingReplica.state, selection, last)) {
        entityLog.warn('proposal.draft_unprepared', {
          entity: shortId(context.workingReplica.entityId),
          rejection: error.rejection,
        });
        continue;
      }
      // The Runtime-required atomic cross-J input is rejected by its pair's
      // atomic path, never dropped from under it here.
      const required = selection.proposalTxs[(selection.requiredTxPrefixCount ?? 0) - 1];
      if (required && refused.includes(required)) {
        error.frameTx = required;
        throw error;
      }
      for (const tx of refused) if (tx.type === 'accountInput') refusedInputs.add(tx.data);
      if (refused.length === selection.proposalTxs.length) {
        // The flush leaves no frame. What the peers sent leaves the queue at once: a retry would refuse it again.
        error.frameTx = queuedAs.get(last) ?? last;
        error.refusedInputs = refusedInputs;
        throw error;
      }
      entityLog.warn('proposal.tx_evicted', {
        entity: shortId(context.workingReplica.entityId),
        txType: error.txType,
        rejection: error.rejection,
        evicted: refused.length,
        remaining: selection.proposalTxs.length - refused.length,
      });
      const evicted = new Set(refused);
      const became = removeFromEntityQueue(context.env, context.workingReplica, tx => evicted.has(tx));
      if (last.type === 'entityCommand') {
        context.candidateEffects.push(
          ...commandRefusedEvents(context.workingReplica.entityId, last, error.rejection),
        );
      }
      removeRefusedTxs(selection, evicted);
      for (const [before, after] of became) queuedAs.set(after, queuedAs.get(before) ?? before);
      selection.proposalTxs = selection.proposalTxs.map(tx => became.get(tx) ?? tx);
    }
  }
  throw new Error('ENTITY_PROPOSAL_EVICTION_LOOP_EXHAUSTED');
};

// The perf snapshot sorts every phase's sample window for percentiles; doing
// that on each of ~900 frames per minute was ~9% of Hub CPU under profiling.
// Slow frames always carry it; fast frames at most every few seconds.
const PERF_SNAPSHOT_MIN_INTERVAL_MS = 5_000;
let lastPerfSnapshotAtMs = -Infinity;

const logProposalProfile = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  profile: ProposalProfile,
): void => {
  const now = getPerfMs();
  const elapsedMs = Math.round(now - profile.startedAt);
  const slow = elapsedMs >= entityFrameSlowMs();
  if (!entityFrameProfileEnabled() && !slow) return;
  const withPerf = slow || now - lastPerfSnapshotAtMs >= PERF_SNAPSHOT_MIN_INTERVAL_MS;
  if (withPerf) lastPerfSnapshotAtMs = now;
  entityLog.info('single_signer.profile', {
    entity: String(context.workingReplica.entityId || '').slice(-8),
    elapsedMs,
    txs: frame.txs.length,
    outputs: context.entityOutbox.length,
    jOutputs: context.jOutbox.length,
    phases: cumulativeMarksToPhases(profile.checkpoints, elapsedMs),
    ...(withPerf ? { perf: snapshotPerfPhases() } : {}),
  });
};

/**
 * Build the next frame when this replica may propose. A single-signer board is
 * its own quorum, so the frame commits immediately (state, overlay, outputs
 * land in this same input); a larger board stores the frame as the open
 * proposal and sends it to the validators for precommits.
 */
export const startEntityProposalIfReady = async (
  context: ApplyEntityInputContext,
  selection: EntityProposalSelection,
  localCanPropose: boolean,
  profile: ProposalProfile,
): Promise<ApplyEntityInputResult | null> => {
  const { workingReplica } = context;
  if (!shouldStartProposal(context.env, workingReplica, selection, localCanPropose)) return null;
  entityLog.debug('proposal.auto_start', {
    mempool: selection.proposalTxs.length,
    txs: selection.proposalTxs.map(tx => tx.type),
  });
  // Pool work for the whole candidate set starts now and overlaps selection,
  // fitting and context materialization on the main thread.
  markProposalPhase(
    context.env,
    `apply.entity.proposal.prime:${selection.proposalTxs.map(tx => tx.type).join('+') || 'empty'}`,
  );
  startInboundLayerPriming({
    state: workingReplica.state,
    proposalTxs: selection.proposalTxs,
    entityEncryptionPublicKey: workingReplica.state.entityEncryptionPublicKey,
    entityEncryptionPrivateKey: requireEntityEncryptionPrivateKey(context.env, workingReplica.entityId),
  });
  context.hankoPriming = primeProposalHankos(
    selection.proposalTxs,
    context.env.accountAuthorityEntityStage ? 'frame' : 'frame-and-dispute',
  );
  markProposalPhase(context.env, 'apply.entity.proposal.build');
  const certified = await buildEntityProposalEvictingRejected(context, selection, profile);
  if (!certified) return null;
  const { frame } = certified;
  const candidate = workingReplica.candidate;
  if (!candidate) throw new Error('ENTITY_PROPOSAL_CANDIDATE_MISSING');
  if (selection.isSingleSigner) {
    markProposalPhase(context.env, 'apply.entity.proposal.finalize');
    const result = await finalizeCommitNotification(context, frame, candidate, frame.collectedSigs ?? new Map(), {
      localProposal: true,
      broadcastCommit: true,
      ...(certified.localCommitHankos ? { localCommitHankos: certified.localCommitHankos } : {}),
    });
    profile.checkpoint('commit');
    logProposalProfile(context, frame, profile);
    return result;
  }
  workingReplica.proposal = frame;
  // Recovery rebuilds live proposals from Runtime WAL inputs rather than
  // persisting the proposal envelope. Journal the exact public infra context
  // at creation time; waiting for a later quorum commit is too late for replay.
  context.entityContext = frame.entityContext;
  entityLog.debug('proposal.created', {
    frame: shortHash(frame.hash),
    txs: frame.txs.length,
    hashes: frame.hashesToSign?.length ?? 0,
  });
  for (const validatorId of candidate.state.config.validators) {
    if (validatorId === workingReplica.signerId) continue;
    context.entityOutbox.push({
      entityId: context.entityInput.entityId,
      signerId: validatorId,
      proposedFrame: cloneIsolatedProposedEntityFrame(frame),
    });
  }
  const boardHash = computeAuthorityBoardHash(context.env, candidate.state.config);
  return advanceBftRound(context, frame, candidate, candidate.state.config, boardHash);
};
