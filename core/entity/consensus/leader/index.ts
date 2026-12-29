import {
  encodeCanonicalConsensusBytes,
} from '../../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../../protocol/crypto/keccak-text';

import type { ConsensusConfig, EntityBftQC, EntityLeaderState, EntityLeaderCertificate, EntityLeaderTimeoutVote, EntityLeaderTimeoutVoteBody, EntityReplica, EntityState, EntityFrame } from '../../types';
import { isFrozenBaseJPrefixRollAuthorized } from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { compareStableText, serializeTaggedJson } from '../../../protocol/serialization';
import { cloneIsolatedProposedEntityFrame } from '../../state/input-clone';
import { getQueuedAccountIds, hasProposableAccount, hasQueuedOrPendingAccountWork } from '../account/work-index';
import type { EntityRuntimeContext } from '../../runtime-context';
import { hasActionableSettlementContinuation } from '../account/settlement-continuation';
import { cloneEntityBftQC } from './bft-votes';
import { normalizeEntityRef } from '../../../support/boundary-guards';

const ENTITY_LEADER_TIMEOUT_BASE_MS = 10_000;
const ENTITY_LEADER_TIMEOUT_MAX_MS = 60_000;
export const ENTITY_J_SUBMIT_RETRY_MS = 60_000;
/** A certificate may carry a prepared frame whose leader has a certificate of its own, this many times. */
export const MAX_LEADER_CERT_DEPTH = 8;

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

/** The first seat leads once; after it the lead goes round the others. `steps` is at least one. */
const getLeaderAfter = (order: readonly string[], currentLeaderId: string, steps: number): string => {
  if (order.length < 2) return order[0] ?? '';
  const activeIndex = Math.max(0, order.indexOf(normalizeEntityRef(currentLeaderId)));
  return order[1 + ((activeIndex - 1 + steps) % (order.length - 1))] ?? '';
};

const getLeaderIdForView = (state: EntityLeaderStateView, targetView: number): string => {
  const committed = getEntityLeaderState(state);
  if (!Number.isSafeInteger(targetView) || targetView < committed.view) {
    throw new Error(`ENTITY_LEADER_VIEW_INVALID:${targetView}:committed=${committed.view}`);
  }
  return targetView === committed.view
    ? committed.activeValidatorId
    : getLeaderAfter(getEntityLeaderOrder(state.config), committed.activeValidatorId, targetView - committed.view);
};

export const getNextEntityFailoverLeader = (state: EntityLeaderStateView): string =>
  getLeaderAfter(getEntityLeaderOrder(state.config), getEntityLeaderState(state).activeValidatorId, 1);

export const isEntityActiveLeader = (replica: EntityReplica): boolean =>
  getEntityLeaderState(replica.state).activeValidatorId === normalizeEntityRef(replica.signerId);

const isLeaderOnlyTx = ({ type }: EntityReplica['mempool'][number]): boolean =>
  type === 'scheduledWake' || type === 'proposeAccountsNow';

/**
 * Remove stale wakes and resend markers from a non-leader's mempool so they are
 * never forwarded across the wire or allowed to suppress leader-timeout votes.
 * Only the leader's own Runtime may author either; every other one refuses them.
 */
export const dropNonLeaderScheduledWakes = (replica: EntityReplica, isLeader: boolean): void => {
  if (isLeader) return;
  if (!replica.mempool.some(isLeaderOnlyTx)) return;
  replica.mempool = replica.mempool.filter(tx => !isLeaderOnlyTx(tx));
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
  const activeValidatorId = normalizeEntityRef(currentLeader.activeValidatorId);
  return {
    entityId: normalizeEntityRef(state.entityId),
    targetHeight: state.height + 1,
    previousFrameHash: state.height === 0 ? 'genesis' : String(state.prevFrameHash || ''),
    fromView: currentLeader.view,
    toView: currentLeader.view + 1,
    previousLeaderId: activeValidatorId,
    nextLeaderId: getLeaderAfter(getEntityLeaderOrder(state.config), activeValidatorId, 1),
  };
};

export const buildReplicaLeaderVoteBody = (replica: EntityReplica): EntityLeaderTimeoutVoteBody =>
  buildEntityLeaderVoteBody(replica.state, getReplicaProposalLeader(replica));

export const leaderVoteFields = (vote: EntityLeaderTimeoutVoteBody): EntityLeaderTimeoutVoteBody => ({
  entityId: normalizeEntityRef(vote.entityId),
  targetHeight: vote.targetHeight,
  previousFrameHash: vote.previousFrameHash,
  fromView: vote.fromView,
  toView: vote.toView,
  previousLeaderId: normalizeEntityRef(vote.previousLeaderId),
  nextLeaderId: normalizeEntityRef(vote.nextLeaderId),
});

export function buildPreparedFrameEvidence(frame: EntityFrame): EntityFrame;
export function buildPreparedFrameEvidence(frame: EntityFrame | undefined): EntityFrame | undefined;
export function buildPreparedFrameEvidence(frame: EntityFrame | undefined): EntityFrame | undefined {
  if (!frame) return undefined;
  const evidence = cloneIsolatedProposedEntityFrame(frame);
  // Relay certificates, Hankos, and commit QCs do not participate in the
  // locked frame hash and must not recursively nest in view-change votes.
  delete evidence.leader.relayCertificate;
  delete evidence.collectedSigs;
  delete evidence.hankos;
  delete evidence.commitQC;
  return evidence;
}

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
  const leaderAt = (view: number): EntityLeaderState => view > committed.view
    ? { activeValidatorId: getLeaderIdForView(state, view), view, changedAtHeight: state.height + 1 }
    : committed;
  if (
    Number.isSafeInteger(vote.fromView) &&
    Number.isSafeInteger(vote.toView) &&
    vote.toView === vote.fromView + 1 &&
    vote.fromView >= Math.max(committed.view, minFromView) &&
    leaderVoteCollectionKey(vote) === leaderVoteCollectionKey(buildEntityLeaderVoteBody(state, leaderAt(vote.fromView)))
  ) return;
  const expected = buildEntityLeaderVoteBody(state, leaderAt(minFromView));
  throw new Error(`ENTITY_LEADER_VOTE_STALE_OR_INVALID: expected=${serializeTaggedJson(expected)}`);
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

/** Admission and timeout scheduling must agree when the first work after an idle period arrives. */
export const hasEntityLeaderWork = (replica: EntityReplica, env?: EntityRuntimeContext): boolean => {
  const certifiedJPrefixAhead = Boolean(
    replica.jPrefixRound?.certificate &&
    replica.jPrefixRound.certificate.selected.scannedThroughHeight > replica.state.lastFinalizedJHeight,
  );
  if (
    replica.mempool.length > 0 ||
    replica.proposal ||
    replica.lockedFrame ||
    replica.lockedQC ||
    replica.commitQC ||
    replica.pendingLeaderCertificate ||
    certifiedJPrefixAhead ||
    isFrozenBaseJPrefixRollAuthorized(replica, replica.jPrefixRound?.certificate)
  ) return true;
  const { state, leaderVotes } = replica;
  const { leaderState } = state;
  const accountWork = hasQueuedOrPendingAccountWork(state) || Boolean(state.deferredAccountProposals?.size);
  if (accountWork) {
    // A peer that owes an ACK or a settlement signature costs the board one change in all.
    if (!leaderState?.view) return true;
    if (env ? hasProposableAccount(env, state) : getQueuedAccountIds(state).size > 0) return true;
  }
  // A later frame can leave a signed settlement ready. The change itself retries it once.
  // If a dependent move still cannot run, do not rotate again at the same height.
  const continuation = Boolean(state.settlementContinuations?.size) && hasActionableSettlementContinuation(state);
  if (continuation && (!leaderState?.view || leaderState.changedAtHeight < state.height)) return true;
  if (!leaderVotes?.size || (!accountWork && !continuation)) return false;
  // A seat that has already abandoned this view may need our vote to finish the change.
  const key = leaderVoteCollectionKey(buildReplicaLeaderVoteBody(replica));
  return [...leaderVotes].some(([id, vote]) =>
    id !== replica.signerId.toLowerCase() && leaderVoteCollectionKey(vote) === key);
};
