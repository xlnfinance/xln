import {
  encodeCanonicalConsensusBytes,
} from '../../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../../protocol/crypto/keccak-text';

import type { ConsensusConfig, EntityBftQC, EntityLeaderState, EntityLeaderCertificate, EntityLeaderTimeoutVote, EntityLeaderTimeoutVoteBody, EntityReplica, EntityState, EntityFrame } from '../../types';
import { isFrozenBaseJPrefixRollAuthorized } from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { compareStableText, serializeTaggedJson } from '../../../protocol/serialization';
import { cloneIsolatedProposedEntityFrame } from '../../state/input-clone';
import { hasQueuedOrPendingAccountWork } from '../account/work-index';
import { hasActionableSettlementContinuation } from '../account/settlement-continuation';
import { cloneEntityBftQC } from './bft-votes';
import { normalizeEntityRef } from '../../../support/boundary-guards';

const ENTITY_LEADER_TIMEOUT_BASE_MS = 10_000;
const ENTITY_LEADER_TIMEOUT_MAX_MS = 60_000;
export const ENTITY_J_SUBMIT_RETRY_MS = 60_000;

/**
 * Exact pre-frame authority projection used by both live consensus and durable
 * certificate verification. Keeping this projection explicit prevents storage
 * restore from fabricating an otherwise complete historical EntityState.
 */
export type EntityLeaderStateView = Pick<
  EntityState,
  'entityId' | 'height' | 'prevFrameHash' | 'config' | 'leaderState'
>;

const validatorShares = (config: ConsensusConfig, normalizedId: string): bigint => {
  return Object.entries(config.shares).find(([signerId]) => normalizeEntityRef(signerId) === normalizedId)?.[1] ?? 0n;
};

export const getEntityLeaderOrder = (config: ConsensusConfig): string[] => {
  const validators = config.validators.map(normalizeEntityRef);
  const ceo = validators[0];
  if (!ceo) return [];
  const successors = validators.slice(1).sort((left, right) => {
    const leftShares = validatorShares(config, left);
    const rightShares = validatorShares(config, right);
    if (leftShares !== rightShares) return leftShares > rightShares ? -1 : 1;
    return validators.indexOf(left) - validators.indexOf(right) || compareStableText(left, right);
  });
  return [ceo, ...successors];
};

export const getEntityLeaderState = (state: EntityLeaderStateView): EntityLeaderState => {
  const order = getEntityLeaderOrder(state.config);
  const ceo = order[0];
  if (!ceo) throw new Error(`ENTITY_LEADER_MISSING: entity=${state.entityId}`);
  const active = normalizeEntityRef(state.leaderState?.activeValidatorId ?? ceo);
  if (!order.includes(active)) {
    throw new Error(`ENTITY_LEADER_NOT_VALIDATOR: entity=${state.entityId} leader=${active}`);
  }
  return {
    activeValidatorId: active,
    view: state.leaderState?.view ?? 0,
    changedAtHeight: state.leaderState?.changedAtHeight ?? 0,
  };
};

const getNextLeaderId = (order: readonly string[], currentLeaderId: string): string => {
  if (order.length < 2) return order[0] ?? '';
  const activeIndex = order.indexOf(normalizeEntityRef(currentLeaderId));
  const nextIndex = activeIndex <= 0 ? 1 : 1 + (activeIndex % (order.length - 1));
  return order[nextIndex] ?? '';
};

const getLeaderIdForView = (state: EntityLeaderStateView, targetView: number): string => {
  const order = getEntityLeaderOrder(state.config);
  const committed = getEntityLeaderState(state);
  if (!Number.isSafeInteger(targetView) || targetView < committed.view) {
    throw new Error(`ENTITY_LEADER_VIEW_INVALID:${targetView}:committed=${committed.view}`);
  }
  if (order.length < 2 || targetView === committed.view) return committed.activeValidatorId;
  const activeIndex = order.indexOf(committed.activeValidatorId);
  const steps = targetView - committed.view;
  const successorCount = order.length - 1;
  const offset = activeIndex <= 0 ? steps - 1 : activeIndex - 1 + steps;
  const next = order[1 + (offset % successorCount)];
  if (!next) throw new Error(`ENTITY_LEADER_MISSING:${targetView}`);
  return next;
};

export const getNextEntityFailoverLeader = (state: EntityLeaderStateView): string =>
  getNextLeaderId(getEntityLeaderOrder(state.config), getEntityLeaderState(state).activeValidatorId);

export const isEntityActiveLeader = (replica: EntityReplica): boolean =>
  getEntityLeaderState(replica.state).activeValidatorId === normalizeEntityRef(replica.signerId);

/**
 * Remove stale `scheduledWake` entries from a non-leader's mempool so they are
 * never forwarded across the wire or allowed to suppress leader-timeout votes.
 */
export const dropNonLeaderScheduledWakes = (replica: EntityReplica, isLeader: boolean): void => {
  if (isLeader) return;
  if (!replica.mempool.some(tx => tx.type === 'scheduledWake')) return;
  replica.mempool = replica.mempool.filter(tx => tx.type !== 'scheduledWake');
};

export const getReplicaProposalLeader = (replica: EntityReplica): EntityLeaderState => {
  const certificate = replica.pendingLeaderCertificate;
  if (!certificate || certificate.targetHeight !== replica.state.height + 1) {
    return getEntityLeaderState(replica.state);
  }
  return {
    activeValidatorId: certificate.nextLeaderId,
    view: certificate.toView,
    changedAtHeight: certificate.targetHeight,
  };
};

export const isReplicaProposalLeader = (replica: EntityReplica): boolean =>
  getReplicaProposalLeader(replica).activeValidatorId === normalizeEntityRef(replica.signerId);

export const getEntityLeaderTimeoutMs = (nextView: number): number =>
  Math.min(ENTITY_LEADER_TIMEOUT_MAX_MS, ENTITY_LEADER_TIMEOUT_BASE_MS * Math.max(1, Math.floor(nextView)));

export const buildEntityLeaderVoteBody = (
  state: EntityLeaderStateView,
  currentLeader: EntityLeaderState = getEntityLeaderState(state),
): EntityLeaderTimeoutVoteBody => {
  const order = getEntityLeaderOrder(state.config);
  const activeValidatorId = normalizeEntityRef(currentLeader.activeValidatorId);
  return {
    entityId: normalizeEntityRef(state.entityId),
    targetHeight: state.height + 1,
    previousFrameHash: state.height === 0 ? 'genesis' : String(state.prevFrameHash || ''),
    fromView: currentLeader.view,
    toView: currentLeader.view + 1,
    previousLeaderId: activeValidatorId,
    nextLeaderId: getNextLeaderId(order, activeValidatorId),
  };
};

export const buildReplicaLeaderVoteBody = (replica: EntityReplica): EntityLeaderTimeoutVoteBody =>
  buildEntityLeaderVoteBody(replica.state, getReplicaProposalLeader(replica));

const leaderVoteFields = (vote: EntityLeaderTimeoutVoteBody): EntityLeaderTimeoutVoteBody => ({
  entityId: normalizeEntityRef(vote.entityId),
  targetHeight: vote.targetHeight,
  previousFrameHash: vote.previousFrameHash,
  fromView: vote.fromView,
  toView: vote.toView,
  previousLeaderId: normalizeEntityRef(vote.previousLeaderId),
  nextLeaderId: normalizeEntityRef(vote.nextLeaderId),
});

export const buildPreparedFrameEvidence = (frame: EntityFrame | undefined): EntityFrame | undefined => {
  if (!frame) return undefined;
  const evidence = cloneIsolatedProposedEntityFrame(frame);
  // Relay certificates, Hankos, and commit QCs do not participate in the
  // locked frame hash and must not recursively nest in view-change votes.
  delete evidence.leader.relayCertificate;
  delete evidence.collectedSigs;
  delete evidence.hankos;
  delete evidence.commitQC;
  return evidence;
};

const canonicalHighQCForHash = (qc: EntityBftQC | undefined) =>
  qc
    ? {
        phase: qc.phase,
        entityId: qc.entityId,
        boardHash: qc.boardHash,
        parentFrameHash: qc.parentFrameHash,
        height: qc.height,
        view: qc.view,
        frameHash: qc.frameHash,
        votes: new Map(qc.votes),
      }
    : null;

export const hashEntityLeaderVoteBody = (
  body: EntityLeaderTimeoutVoteBody & { preparedFrame?: EntityFrame; highQC?: EntityBftQC },
): string =>
  keccakBytesHash(encodeCanonicalConsensusBytes({
    domain: 'xln.entity.leader-timeout.v1',
    ...leaderVoteFields(body),
    preparedFrame: buildPreparedFrameEvidence(body.preparedFrame) ?? null,
    highQC: canonicalHighQCForHash(body.highQC),
  }));

export const assertEntityLeaderVoteMatchesState = (
  state: EntityLeaderStateView,
  vote: EntityLeaderTimeoutVoteBody,
  minFromView = 0,
): void => {
  const committed = getEntityLeaderState(state);
  const expectedPrefix = {
    entityId: normalizeEntityRef(state.entityId),
    targetHeight: state.height + 1,
    previousFrameHash: state.height === 0 ? 'genesis' : String(state.prevFrameHash || ''),
  };
  const validView =
    Number.isSafeInteger(vote.fromView) &&
    Number.isSafeInteger(vote.toView) &&
    vote.toView === vote.fromView + 1 &&
    vote.fromView >= Math.max(committed.view, minFromView);
  if (
    !validView ||
    normalizeEntityRef(vote.entityId) !== expectedPrefix.entityId ||
    vote.targetHeight !== expectedPrefix.targetHeight ||
    vote.previousFrameHash !== expectedPrefix.previousFrameHash ||
    normalizeEntityRef(vote.previousLeaderId) !== getLeaderIdForView(state, vote.fromView) ||
    normalizeEntityRef(vote.nextLeaderId) !== getLeaderIdForView(state, vote.toView)
  ) {
    const floorLeader =
      minFromView > committed.view
        ? {
            activeValidatorId: getLeaderIdForView(state, minFromView),
            view: minFromView,
            changedAtHeight: expectedPrefix.targetHeight,
          }
        : committed;
    const expected = buildEntityLeaderVoteBody(state, floorLeader);
    throw new Error(`ENTITY_LEADER_VOTE_STALE_OR_INVALID: expected=${serializeTaggedJson(expected)}`);
  }
};

export const leaderVoteCollectionKey = (vote: EntityLeaderTimeoutVoteBody): string =>
  hashEntityLeaderVoteBody(leaderVoteFields(vote));

const LOCAL_LEADER_TIMEOUT_VOTE = Symbol.for('xln.entity.leader-timeout.local');

export const markLocalEntityLeaderTimeoutVote = (vote: EntityLeaderTimeoutVote): void => {
  Object.defineProperty(vote, LOCAL_LEADER_TIMEOUT_VOTE, { value: true, enumerable: false });
};

export const isLocalEntityLeaderTimeoutVote = (vote: EntityLeaderTimeoutVote): boolean =>
  (vote as EntityLeaderTimeoutVote & { [LOCAL_LEADER_TIMEOUT_VOTE]?: boolean })[LOCAL_LEADER_TIMEOUT_VOTE] === true;

export const copyLocalEntityLeaderTimeoutVoteAuthorization = (
  source: EntityLeaderTimeoutVote,
  target: EntityLeaderTimeoutVote,
): void => {
  if (isLocalEntityLeaderTimeoutVote(source)) markLocalEntityLeaderTimeoutVote(target);
};

export const buildEntityLeaderCertificate = (
  body: EntityLeaderTimeoutVoteBody,
  votes: Map<string, EntityLeaderTimeoutVote>,
): EntityLeaderCertificate => {
  const canonicalVotes = Array.from(votes.entries())
    .map(([signerId, vote]) => [normalizeEntityRef(signerId), vote] as const)
    .sort(([left], [right]) => compareStableText(left, right));
  const preparedVotes = canonicalVotes.some(([, vote]) => vote.preparedFrame || vote.highQC)
    ? new Map<string, EntityLeaderTimeoutVote>(
        canonicalVotes.map(([signerId, vote]) => {
          const preparedFrame = buildPreparedFrameEvidence(vote.preparedFrame);
          return [
            signerId,
            {
              ...leaderVoteFields(vote),
              voterId: normalizeEntityRef(vote.voterId),
              signature: vote.signature,
              ...(preparedFrame ? { preparedFrame } : {}),
              ...(vote.highQC ? { highQC: cloneEntityBftQC(vote.highQC) } : {}),
            },
          ];
        }),
      )
    : undefined;
  return {
    ...leaderVoteFields(body),
    votes: new Map(canonicalVotes.map(([signerId, vote]) => [signerId, vote.signature])),
    ...(preparedVotes ? { preparedVotes } : {}),
  };
};

export const getEntityQuorumSafetyWarning = (config: ConsensusConfig): string | null => {
  const totalShares = Object.values(config.shares).reduce((total, shares) => total + shares, 0n);
  if (totalShares <= 0n) return 'ENTITY_BOARD_TOTAL_SHARES_ZERO';
  if (config.threshold * 3n <= totalShares * 2n) {
    return `ENTITY_BOARD_LOW_QUORUM_SAFETY: threshold=${config.threshold} totalShares=${totalShares}`;
  }
  return null;
};

/** Work that a healthy leader finishes alone, so a leader that leaves it undone is gone. */
export const hasActiveEntityLeaderWork = (replica: EntityReplica): boolean => {
  const certifiedJPrefixAhead = Boolean(
    replica.jPrefixRound?.certificate &&
    replica.jPrefixRound.certificate.selected.scannedThroughHeight > replica.state.lastFinalizedJHeight,
  );
  const frozenBaseJPrefixRoll = isFrozenBaseJPrefixRollAuthorized(replica, replica.jPrefixRound?.certificate);
  return Boolean(
    replica.mempool.length > 0 ||
    replica.proposal ||
    replica.lockedFrame ||
    replica.lockedQC ||
    replica.commitQC ||
    replica.pendingLeaderCertificate ||
    certifiedJPrefixAhead ||
    frozenBaseJPrefixRoll,
  );
};

export const hasEntityLeaderWork = (replica: EntityReplica): boolean => {
  if (hasActiveEntityLeaderWork(replica)) return true;
  // Passive: every committed frame already tried these. What is left waits for a peer or for the chain.
  return hasQueuedOrPendingAccountWork(replica.state) ||
    (replica.state.deferredAccountProposals?.size ?? 0) > 0 ||
    hasActionableSettlementContinuation(replica.state);
};
