/** Certified J-anchor corruption is typed halt_runtime at its source; never a peer reject. */
const isRuntimeHalt = (error: unknown): boolean =>
  error instanceof FailureDispositionError && error.disposition === 'halt_runtime';

export const getReplicaJRangeValidationError = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  txs: EntityTx[],
  expectedProposerId?: string,
): string | null => {
  try {
    const budgetError = getEntityFrameJRangeBudgetError(txs);
    if (budgetError) return budgetError;
    const handoverConfig = getBoardHandoverFrameConfig(env, replica.state, txs);
    const authorityState = handoverConfig
      ? withBoardAuthority(replica.state, handoverConfig)
      : replica.state;
    const activeProposerId =
      expectedProposerId?.trim().toLowerCase() ||
      getReplicaProposalLeader(handoverConfig ? { ...replica, state: authorityState } : replica).activeValidatorId;
    for (const tx of txs) {
      if (tx.type !== 'j_event') continue;
      const error = getJEventRangeValidationError(
        authorityState,
        replica.jHistory,
        tx.data,
        activeProposerId,
        (signerId, digest, signature) => verifyAccountSignature(env, signerId, digest, signature),
      );
      if (error) return error;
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
  expectedProposerId?: string,
): void => {
  const error = getReplicaJRangeValidationError(env, replica, txs, expectedProposerId);
  if (error) throw new Error(`ENTITY_PROPOSER_J_RANGE_INVALID:${error}`);
};

export type JPrefixValidationFailure = Readonly<{
  disposition: 'reject' | 'retry';
  code: string;
  message: string;
}>;

export const getFrameJPrefixValidationError = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  frame: EntityFrame,
): JPrefixValidationFailure | null => {
  try {
    const handoverConfig = getBoardHandoverFrameConfig(env, replica.state, frame.txs);
    let authorityReplica = replica;
    if (handoverConfig) {
      const { jPrefixRound: _retiredRound, ...replicaWithoutRound } = replica;
      authorityReplica = {
        ...replicaWithoutRound,
        state: withBoardAuthority(replica.state, handoverConfig, frame.height),
      };
    }
    assertFrameJPrefix(env, authorityReplica, frame);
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
  if (pruned) replica.jHistory = pruned;
  else delete replica.jHistory;
};

const clearCommittedJPrefixRound = (replica: EntityReplica): void => {
  if (replica.jPrefixRound && replica.jPrefixRound.targetEntityHeight <= replica.state.height) {
    delete replica.jPrefixRound;
  }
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

export const projectJPrefixRoundForAuthority = (
  priorRound: EntityReplica['jPrefixRound'],
  authorityState: EntityReplica['state'],
  authorityChanged: boolean,
): EntityReplica['jPrefixRound'] => {
  if (!authorityChanged || !priorRound) return priorRound;
  const authoritySigners = new Set(
    authorityState.config.validators.map(v => v.trim().toLowerCase()),
  );
  return {
    targetEntityHeight: priorRound.targetEntityHeight,
    parentFrameHash: priorRound.parentFrameHash,
    jurisdictionRef: priorRound.jurisdictionRef,
    baseHeight: priorRound.baseHeight,
    attestations: new Map(
      [...priorRound.attestations.entries()].filter(([signer]) =>
        authoritySigners.has(signer.trim().toLowerCase()),
      ),
    ),
  };
};

export const ensureLocalJPrefixAttestation = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  entityOutbox: EntityOutput[],
  force: boolean,
): boolean => {
  const pendingConfig = getPendingBoardHandoverConfig(replica.state, replica.mempool);
  if (!pendingConfig && hasCurrentRoundJPrefixAttestation(replica)) return false;
  if (replica.proposal || replica.lockedFrame) return false;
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
  const authorityReplica = pendingConfig
    ? { ...replica, state: withBoardAuthority(replica.state, pendingConfig) }
    : replica;
  const attestation = buildLocalJPrefixAttestation(env, authorityReplica, history);
  if (!attestation) {
    throw new Error(`J_PREFIX_LOCAL_ATTESTATION_MISSING:${replica.entityId}:${history.scannedThroughHeight}`);
  }
  const sourceValidatorId = replica.signerId.trim().toLowerCase();
  const existing = projectJPrefixRoundForAuthority(
    replica.jPrefixRound,
    authorityReplica.state,
    Boolean(pendingConfig),
  );
  const authorityWithExisting = existing
    ? { ...authorityReplica, jPrefixRound: existing }
    : authorityReplica;
  const localValid = hasCurrentRoundJPrefixAttestation(authorityWithExisting);
  const existingLocal =
    localValid && existing &&
    existing.targetEntityHeight === replica.state.height + 1 &&
    existing.baseHeight === replica.state.lastFinalizedJHeight
      ? existing.attestations.get(sourceValidatorId)
      : undefined;
  if (existingLocal && existing) {
    if (!pendingConfig) return false;
    replica.jPrefixRound = existing;
    let broadcasted = false;
    for (const validatorId of authorityReplica.state.config.validators) {
      const targetId = validatorId.trim().toLowerCase();
      if (targetId === sourceValidatorId) continue;
      entityOutbox.push({
        entityId: replica.entityId,
        signerId: validatorId,
        jPrefixAttestations: new Map([[sourceValidatorId, structuredClone(existingLocal)]]),
      });
      broadcasted = true;
    }
    return broadcasted;
  }
  const mergeBase =
    existing && !localValid
      ? {
          ...existing,
          attestations: new Map(
            [...existing.attestations.entries()].filter(([signer]) => signer !== sourceValidatorId),
          ),
        }
      : existing;
  replica.jPrefixRound = mergeJPrefixAttestations(
    env,
    authorityReplica.state,
    mergeBase,
    new Map([[sourceValidatorId, attestation]]),
  );
  replica.lastConsensusProgressAt = env.state.timestamp;
  for (const validatorId of authorityReplica.state.config.validators) {
    if (validatorId.trim().toLowerCase() === sourceValidatorId) continue;
    entityOutbox.push({
      entityId: replica.entityId,
      signerId: validatorId,
      jPrefixAttestations: new Map([[sourceValidatorId, structuredClone(attestation)]]),
    });
  }
  return true;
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
const advanceLocalJPrefixRoundAfterCommit = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  entityOutbox: EntityOutput[],
): void => {
  clearCommittedJPrefixRound(replica);
  if (!hasDueLocalJPrefixAdvance(replica.state, replica.jHistory)) return;
  if (!ensureLocalJPrefixAttestation(env, replica, entityOutbox, false)) return;
  const round = replica.jPrefixRound;
  if (!round) return;
  if (
    isEntityActiveLeader(replica) &&
    round.certificate &&
    round.certificate.selected.scannedThroughHeight > replica.state.lastFinalizedJHeight
  ) {
    // Empty addressed inputs are the canonical immediate consensus wake. The
    // signed head itself is already in the same durable replica projection.
    entityOutbox.push({ entityId: replica.entityId, signerId: replica.signerId, entityTxs: [] });
  }
};

export const runLocalPostCommitHooks = async (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  entityOutbox: EntityOutput[],
): Promise<void> => {
  advanceLocalJPrefixRoundAfterCommit(env, replica, entityOutbox);
};
import { verifyAccountSignature } from '../../../account/crypto';
import { shortId } from '../../../support/logger';
import {
  assertFrameJPrefix,
  buildJPrefixCertificate,
  buildLocalJPrefixAttestation,
  entityRequiresJPrefixCertificate,
  getLocalJPrefixAttestableHeight,
  hasCurrentRoundJPrefixAttestation,
  hasDueLocalJPrefixAdvance,
  hasPendingLocalJEvent,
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
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityOutput, EntityReplica, EntityFrame } from '../../types';
import { getReplicaProposalLeader, isEntityActiveLeader } from '../leader';
import { entityLog } from '../entity-log';
import { FailureDispositionError, retryFailure } from '../../../protocol/errors/failure-taxonomy';
import {
  getBoardHandoverFrameConfig,
  getPendingBoardHandoverConfig,
  withBoardAuthority,
} from '../authority/board-handover';
