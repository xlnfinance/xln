import { verifyAccountSignature } from '../../../account/crypto';
import { shortHash, shortId } from '../../../support/logger';
import {
  assertFrameJPrefix,
  buildJPrefixCertificate,
  buildLocalJPrefixAttestation,
  entityRequiresJPrefixCertificate,
  getLocalJPrefixAttestableHeight,
  hasCurrentRoundJPrefixAttestation,
  hasDueLocalJPrefixAdvance,
  hasPendingLocalJEvent,
  hasSignedCurrentRoundJPrefixAttestation,
  isCurrentJPrefixRound,
  mergeJPrefixAttestations,
} from '../../../jurisdiction/machine/history/j-prefix-consensus';
import {
  getJEventRangeValidationError,
  getValidatorJContiguousThroughHeight,
  pruneFinalizedValidatorJHistory,
  recordValidatorJHistory,
} from '../../../jurisdiction/machine/local-history';
import { getEntityFrameJRangeBudgetError } from '../../../jurisdiction/machine/range-budget';
import type { EntityTx } from '../../../types/entity-tx';
import type { JPrefixAttestation, JPrefixCertificate } from '../../../types/jurisdiction-events';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityOutput, EntityReplica, EntityFrame } from '../../types';
import { isEntityActiveLeader } from '../leader';
import { expectedCommittedLeaderState } from '../leader/certificates';
import { isSingleSignerEntity } from '../replica-validation';
import {
  deferEntityConsensusInput,
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import { entityLog } from '../entity-log';
import { normalizeEntityRef } from '../../../support/boundary-guards';
import { FailureDispositionError, retryFailure } from '../../../protocol/errors/failure-taxonomy';
import { getFrameAuthorityState, getNextAuthority, isFrameOfOtherBoard } from '../authority/board-activation';

/** Certified J-anchor corruption is typed halt_runtime at its source; never a peer reject. */
const isRuntimeHalt = (error: unknown): boolean =>
  error instanceof FailureDispositionError && error.disposition === 'halt_runtime';

const getReplicaJRangeValidationError = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  txs: EntityTx[],
  expectedProposerId: string,
): string | null => {
  try {
    const budgetError = getEntityFrameJRangeBudgetError(txs);
    if (budgetError) return budgetError;
    const authorityState = getFrameAuthorityState(env, replica.state, txs);
    for (const tx of txs) {
      if (tx.type !== 'j_event') continue;
      const error = getJEventRangeValidationError(
        authorityState,
        replica.jHistory,
        tx.data,
        normalizeEntityRef(expectedProposerId),
        (signerId, digest, signature) => verifyAccountSignature(env, signerId, digest, signature),
      );
      // Both callers immediately verify the entire frame certificate, which
      // must certify this exact boundary when our local page skipped it.
      if (error && error !== 'J_RANGE_LOCAL_TIP_UNKNOWN') return error;
    }
  } catch (error) {
    if (isRuntimeHalt(error)) throw error;
    return error instanceof Error ? error.message : String(error);
  }
  return null;
};

export const assertProposerJRangesMatchLocalHistory = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  txs: EntityTx[],
  expectedProposerId: string,
): void => {
  const error = getReplicaJRangeValidationError(env, replica, txs, expectedProposerId);
  if (error) throw new Error(`ENTITY_PROPOSER_J_RANGE_INVALID:${error}`);
};

type JPrefixValidationFailure = Readonly<{
  disposition: 'reject' | 'retry';
  code: string;
  message: string;
}>;

const getFrameJPrefixValidationError = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  frame: EntityFrame,
): JPrefixValidationFailure | null => {
  try {
    const state = getFrameAuthorityState(env, replica.state, frame.txs, frame.height);
    // The local round may belong to another board than the one that certifies this frame.
    const { jPrefixRound, ...replicaWithoutRound } = replica;
    const sameBoard = state === replica.state && getNextAuthority(env, replica).activationHeight === null;
    assertFrameJPrefix(env, {
      ...replicaWithoutRound,
      state,
      ...(sameBoard && jPrefixRound ? { jPrefixRound } : {}),
    }, frame);
    return null;
  } catch (error) {
    if (isRuntimeHalt(error)) throw error;
    return {
      disposition: error instanceof FailureDispositionError && error.disposition === 'retry'
        ? 'retry'
        : 'reject',
      code: error instanceof FailureDispositionError ? error.code : 'J_PREFIX_INVALID',
      message: error instanceof Error ? error.message : String(error),
    };
  }
};

/**
 * Judge a frame's J evidence against this validator's own watcher.
 *
 * A quorum-backed frame (a relay of its PrepareQC, or a commit) was already
 * checked by its signers. A watcher that has since seen a newer event must still
 * carry it: one deposit arriving during a leader failure would otherwise leave
 * the locked frame neither committable nor replaceable, and the Entity frozen.
 * A watcher that is behind waits for its own history.
 */
export const validateFrameJRange = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  stage: 'PROPOSAL' | 'RELAY' | 'COMMIT',
): ApplyEntityInputResult | null => {
  const { env, workingReplica } = context;
  const authorityBase = getFrameAuthorityState(env, workingReplica.state, frame.txs, frame.height);
  const expectedProposerId = expectedCommittedLeaderState(authorityBase, frame).activeValidatorId;
  const blocks = frame.txs.flatMap(tx => tx.type === 'j_event' ? tx.data.blocks : []);
  if (stage !== 'COMMIT' && isFrameOfOtherBoard(env, workingReplica, blocks)) {
    return rejectEntityConsensusInput(context, `${stage}_OTHER_BOARD`);
  }
  const rangeError = getReplicaJRangeValidationError(env, workingReplica, frame.txs, expectedProposerId);
  const prefixError = rangeError ? null : getFrameJPrefixValidationError(env, workingReplica, frame);
  if (!rangeError && !prefixError) return null;
  if (
    rangeError === 'J_RANGE_LOCAL_HISTORY_BEHIND' ||
    (stage === 'COMMIT' && rangeError === 'J_RANGE_LOCAL_HISTORY_MISSING' && !workingReplica.jHistory) ||
    prefixError?.code === 'J_PREFIX_LOCAL_HISTORY_BEHIND'
  ) {
    return deferEntityConsensusInput(context, `${stage}_J_PREFIX_HISTORY_WAIT`);
  }
  const localAhead = prefixError?.disposition === 'retry';
  entityLog[localAhead ? 'info' : 'error'](localAhead ? 'frame.j_prefix_local_ahead' : 'frame.j_range_rejected', {
    stage,
    error: rangeError ?? prefixError?.message,
    frame: shortHash(frame.hash),
    frameHeight: frame.height,
    localFinalizedJHeight: workingReplica.state.lastFinalizedJHeight,
    localScannedThroughHeight: workingReplica.jHistory?.scannedThroughHeight ?? null,
  });
  const quorumBacked = stage !== 'PROPOSAL' || frame.leader.relayCertificate?.preparedFrameHash === frame.hash;
  return localAhead && quorumBacked ? null : rejectEntityConsensusInput(context, `${stage}_J_RANGE_MISMATCH`);
};

/**
 * The quorum certified a prefix that this validator's own watcher has not
 * scanned yet. Watchers run at their own pace, so a leader one block behind is
 * ordinary: it cannot sign that range, and must wait for its history instead of
 * failing its Runtime frame or proposing without the certified events.
 */
export const isCertifiedPrefixBeyondLocalHistory = (
  replica: EntityReplica,
  certificate: JPrefixCertificate | null | undefined,
): boolean => {
  const certified = certificate?.selected.scannedThroughHeight ?? 0;
  return certified > replica.state.lastFinalizedJHeight && (!replica.jHistory ||
    certified > getValidatorJContiguousThroughHeight(replica.state, replica.jHistory));
};

/**
 * A committed 'j_anchor' certifies finality with no scanned range behind it.
 * The validator-local history it implies is exactly what a scan through the
 * anchor leaves after pruning: no events, the certified tip hash. Without it
 * no J-prefix vote can be built and every later frame waits for a watcher page.
 */
export const seedReplicaJHistoryFromCommittedAnchor = (replica: EntityReplica, txs: readonly EntityTx[]): void => {
  if (replica.jHistory || !txs.some(tx => tx.type === 'j_anchor')) return;
  const finality = replica.state.jHistoryFinality;
  if (!finality) throw new Error(`J_ANCHOR_COMMITTED_WITHOUT_FINALITY:${replica.entityId}`);
  replica.jHistory = recordValidatorJHistory(undefined, {
    jurisdictionRef: finality.jurisdictionRef,
    scannedThroughHeight: finality.finalizedThroughHeight,
    tipBlockHash: finality.tipBlockHash,
    blocks: [],
  }, replica.state);
};

export const pruneReplicaFinalizedJHistory = (replica: EntityReplica): void => {
  const pruned = pruneFinalizedValidatorJHistory(replica.jHistory, replica.state.lastFinalizedJHeight);
  if (pruned) {
    const finality = replica.state.jHistoryFinality;
    if (finality && !pruned.blockHashes.has(finality.finalizedThroughHeight)) {
      pruned.blockHashes.set(finality.finalizedThroughHeight, finality.tipBlockHash);
    }
    replica.jHistory = pruned;
  }
  else delete replica.jHistory;
};

export const projectCommittedJPrefixRound = (
  round: EntityReplica['jPrefixRound'],
  state: EntityReplica['state'],
): EntityReplica['jPrefixRound'] => {
  if (!round) return undefined;
  const validators = new Set(state.config.validators.map(v => v.trim().toLowerCase()));
  const attestations = new Map(
    [...round.attestations.entries()].filter(([signer]) => validators.has(signer.trim().toLowerCase())),
  );
  if (attestations.size === 0) return undefined;
  const certificate = buildJPrefixCertificate(state, attestations);
  return {
    targetEntityHeight: round.targetEntityHeight,
    parentFrameHash: round.parentFrameHash,
    jurisdictionRef: round.jurisdictionRef,
    baseHeight: round.baseHeight,
    attestations,
    ...(certificate ? { certificate } : {}),
  };
};

/** Send this seat's own vote to every other seat of the board that counts it. */
export const broadcastLocalJPrefixAttestation = (
  replica: EntityReplica,
  { config }: EntityReplica['state'],
  attestation: JPrefixAttestation,
  entityOutbox: EntityOutput[],
): void => {
  const localId = normalizeEntityRef(replica.signerId);
  for (const signerId of config.validators) {
    if (normalizeEntityRef(signerId) === localId) continue;
    entityOutbox.push({
      entityId: replica.entityId,
      signerId,
      jPrefixAttestations: new Map([[localId, structuredClone(attestation)]]),
    });
  }
};

/** Has this seat voted in the open round? The vote of a single signer needs no signature. */
export const hasLocalJPrefixVote = (replica: EntityReplica): boolean =>
  isSingleSignerEntity(replica.state)
    ? hasCurrentRoundJPrefixAttestation(replica)
    : hasSignedCurrentRoundJPrefixAttestation(replica);

const castLocalJPrefixVote = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  authorityState: EntityReplica['state'],
  round: EntityReplica['jPrefixRound'],
  attestation: JPrefixAttestation,
  entityOutbox: EntityOutput[],
): true => {
  const vote = new Map([[normalizeEntityRef(replica.signerId), attestation]]);
  replica.jPrefixRound = mergeJPrefixAttestations(env, authorityState, round, vote);
  replica.lastConsensusProgressAt = env.state.timestamp;
  broadcastLocalJPrefixAttestation(replica, authorityState, attestation, entityOutbox);
  return true;
};

/** One vote of an incoming seat, exactly through the activation of its board. */
const attestActivation = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  authorityReplica: EntityReplica,
  activationHeight: number,
  entityOutbox: EntityOutput[],
): boolean => {
  if (replica.proposal || replica.lockedFrame || hasSignedCurrentRoundJPrefixAttestation(authorityReplica)) return false;
  const attestation = buildLocalJPrefixAttestation(env, authorityReplica, replica.jHistory, activationHeight);
  if (!attestation) return false;
  return castLocalJPrefixVote(env, replica, authorityReplica.state, replica.jPrefixRound, attestation, entityOutbox);
};

export const ensureLocalJPrefixAttestation = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  entityOutbox: EntityOutput[],
  force: boolean,
): boolean => {
  const { replica: authorityReplica, activationHeight, stalled } = getNextAuthority(env, replica);
  if (stalled) return false;
  if (activationHeight !== null) {
    return attestActivation(env, replica, authorityReplica, activationHeight, entityOutbox);
  }
  if (hasLocalJPrefixVote(replica) || replica.proposal || replica.lockedFrame) return false;
  if (
    !force &&
    !entityRequiresJPrefixCertificate(replica.state) &&
    !hasPendingLocalJEvent(replica.state, replica.jHistory)
  ) {
    return false;
  }
  const history = replica.jHistory;
  if (!history) return false;
  if (history.scannedThroughHeight < replica.state.lastFinalizedJHeight) {
    throw retryFailure('J_PREFIX_LOCAL_HISTORY_BEHIND',
      `J_PREFIX_LOCAL_HISTORY_BEHIND:${history.scannedThroughHeight}:` + `${replica.state.lastFinalizedJHeight}`,
    );
  }
  if (getLocalJPrefixAttestableHeight(replica.state, history) === null) {
    entityLog.debug('j_prefix.local_attestation_deferred', {
      entity: shortId(replica.entityId),
      baseHeight: replica.state.lastFinalizedJHeight,
      scannedThroughHeight: history.scannedThroughHeight,
      contiguousThroughHeight: getValidatorJContiguousThroughHeight(replica.state, history),
      reason: 'authenticated_headers_incomplete',
    });
    return false;
  }
  const attestation = buildLocalJPrefixAttestation(env, replica, history);
  if (!attestation) {
    throw new Error(`J_PREFIX_LOCAL_ATTESTATION_MISSING:${replica.entityId}:${history.scannedThroughHeight}`);
  }
  // A signed vote of a multi-signer board is immutable for its round, and returned above. Only a
  // single signer replaces its own vote, when its local history changed below the voted height.
  const existing = isCurrentJPrefixRound(replica) ? replica.jPrefixRound : undefined;
  const mergeBase = existing && {
    ...existing,
    attestations: new Map([...existing.attestations].filter(([signer]) => signer !== normalizeEntityRef(replica.signerId))),
  };
  return castLocalJPrefixVote(env, replica, replica.state, mergeBase, attestation, entityOutbox);
};

/**
 * Carry due J work observed after this validator cast its previous-round vote
 * into the next Entity round immediately after commit.
 *
 * A signed prefix is immutable for its Entity height. The watcher therefore
 * keeps a later scan in durable validator-local history. A semantic event
 * must not wait for unrelated Entity traffic,
 * so deriving that due vote here is a deterministic consequence of the commit.
 * An empty suffix remains local and is certified by the next real Entity frame
 * instead of creating one itself.
 */
export const advanceLocalJPrefixRoundAfterCommit = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  entityOutbox: EntityOutput[],
): void => {
  if (replica.jPrefixRound && replica.jPrefixRound.targetEntityHeight <= replica.state.height) delete replica.jPrefixRound;
  const { replica: authorityReplica, activationHeight } = getNextAuthority(env, replica);
  if (activationHeight === null && !hasDueLocalJPrefixAdvance(replica.state, replica.jHistory)) return;
  if (!ensureLocalJPrefixAttestation(env, replica, entityOutbox, false)) return;
  const round = replica.jPrefixRound;
  if (!round) return;
  if (
    isEntityActiveLeader(authorityReplica) &&
    round.certificate &&
    round.certificate.selected.scannedThroughHeight > replica.state.lastFinalizedJHeight
  ) {
    // Empty addressed inputs are the canonical immediate consensus wake. The
    // signed head itself is already in the same durable replica projection.
    entityOutbox.push({ entityId: replica.entityId, signerId: replica.signerId, entityTxs: [] });
  }
};
