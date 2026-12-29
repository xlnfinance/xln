import type { EntityTx } from '../../../types/entity-tx';
import type { JurisdictionEvent, JurisdictionEventBlock } from '../../../types/jurisdiction-events';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { ConsensusConfig, EntityBftQC, EntityReplica, EntityState } from '../../types';
import { LIMITS } from '../../../config/constants';
import { decodeBoard, hashBoard } from '../../factory';
import { getJRangeClaimsProposableBudgetError } from '../../../jurisdiction/machine/range-budget';
import {
  buildUnsignedJEventRangeAtHeight,
  getValidatorJContiguousThroughHeight,
} from '../../../jurisdiction/machine/local-history';
import { rejectFailure } from '../../../protocol/errors/failure-taxonomy';
import { normalizeEntityRef } from '../../../support/boundary-guards';
import { verifyEntityLeaderCertificate } from '../leader/certificates';
import { computeAuthorityBoardHash, verifyEntityBftQC } from '../leader/bft-votes';

type BoardActivatedEvent = Extract<JurisdictionEvent, { type: 'BoardActivated' }>;
type BoardState = Pick<EntityState, 'entityId' | 'height' | 'config'>;
export type FrameLeaderState = NonNullable<EntityState['leaderState']>;
export type ActivatedBoard = Readonly<{ config: ConsensusConfig; leaderState: FrameLeaderState }>;

const ownActivations = (entityId: string, events: readonly JurisdictionEvent[]): BoardActivatedEvent[] =>
  events.filter((event): event is BoardActivatedEvent =>
    event.type === 'BoardActivated' && event.data.entityId.toLowerCase() === entityId.toLowerCase());

/**
 * The board named by the last of these activations, or the reason this Runtime
 * cannot serve it. The contract accepts boards that this Entity machine cannot
 * represent, such as a member that is itself an Entity or a nonzero delay: that
 * is a stopped Entity, never a stopped Runtime.
 */
const resolveActivatedBoard = (
  env: EntityRuntimeContext,
  state: BoardState,
  activations: readonly BoardActivatedEvent[],
): ConsensusConfig | string => {
  let expectedPrevious = computeAuthorityBoardHash(env, state.config);
  for (const { data } of activations) {
    if (data.previousBoardHash.toLowerCase() !== expectedPrevious) return 'BOARD_ACTIVATION_CHAIN_INVALID';
    expectedPrevious = data.newBoardHash.toLowerCase();
  }
  const encodedBoard = activations.at(-1)?.data.encodedBoard ?? '0x';
  if (hashBoard(encodedBoard).toLowerCase() !== expectedPrevious) return 'BOARD_ACTIVATION_HASH_MISMATCH';
  const board = decodeBoard(encodedBoard);
  if (!board || board.validators.length > LIMITS.MAX_VALIDATORS) return 'BOARD_ACTIVATION_UNREPRESENTABLE';
  return {
    mode: state.config.mode,
    ...board,
    ...(state.config.jurisdiction ? { jurisdiction: state.config.jurisdiction } : {}),
  };
};

export const withBoardAuthority = (
  state: EntityState,
  config: ConsensusConfig,
  changedAtHeight = state.height + 1,
): EntityState => {
  const [activeValidatorId] = config.validators;
  if (!activeValidatorId) throw new Error('BOARD_ACTIVATION_VALIDATOR_MISSING');
  return { ...state, config, leaderState: { activeValidatorId, view: 0, changedAtHeight } };
};

/**
 * The board that certifies a frame when the frame itself finalizes a replacement
 * of the current one. Such a frame holds exactly the one certified J range. Null
 * means that the current board certifies it.
 */
export const getActivatedFrameConfig = (
  env: EntityRuntimeContext,
  state: BoardState,
  txs: readonly EntityTx[],
): ConsensusConfig | null => {
  const activations = ownActivations(state.entityId, txs.flatMap(tx =>
    tx.type === 'j_event' ? tx.data.blocks.flatMap(block => block.events) : []));
  const target = activations.at(-1);
  if (!target || target.data.newBoardHash.toLowerCase() === computeAuthorityBoardHash(env, state.config)) return null;
  if (txs.length !== 1) {
    throw rejectFailure('BOARD_ACTIVATION_FRAME_SHAPE_INVALID', txs.map(tx => tx.type).join(','));
  }
  const board = resolveActivatedBoard(env, state, activations);
  if (typeof board === 'string') throw rejectFailure(board, `${board}:${state.entityId}`);
  return board;
};

/**
 * J height of the last activation in this range, and whether it leaves the current board in charge: a board can
 * be replaced and then come back within one range.
 */
export const getLastActivation = (
  env: EntityRuntimeContext,
  state: BoardState,
  blocks: readonly JurisdictionEventBlock[],
): Readonly<{ height: number; keepsBoard: boolean }> => {
  const last = [...blocks].reverse().find(block => ownActivations(state.entityId, block.events).length > 0);
  const target = last && ownActivations(state.entityId, last.events).at(-1);
  if (!last || !target) return { height: 0, keepsBoard: true };
  return { height: last.blockNumber, keepsBoard: target.data.newBoardHash.toLowerCase() === computeAuthorityBoardHash(env, state.config) };
};

/** State whose board and first leader certify this frame. */
export const getFrameAuthorityState = (
  env: EntityRuntimeContext,
  state: EntityState,
  txs: readonly EntityTx[],
  height = state.height + 1,
): EntityState => {
  const config = getActivatedFrameConfig(env, state, txs);
  return config ? withBoardAuthority(state, config, height) : state;
};

export type NextAuthority = Readonly<{
  /** This replica as the board of the next Entity frame sees it. */
  replica: EntityReplica;
  /** J height of the activation which the next frame must finalize, when it replaces the board. */
  activationHeight: number | null;
  /**
   * This signer signs nothing: the next board does not name it, it still syncs, or the chain activated a board that
   * this Runtime cannot represent.
   */
  stalled: boolean;
}>;

export const isLeaderCertificateValid = (
  env: EntityRuntimeContext,
  authorityState: EntityState,
  certificate: NonNullable<EntityReplica['pendingLeaderCertificate']>,
): boolean =>
  verifyEntityLeaderCertificate(env, authorityState, {
    hash: certificate.preparedFrameHash ?? '',
    leader: {
      proposerSignerId: certificate.nextLeaderId,
      view: certificate.toView,
      certificate,
    },
  } as Parameters<typeof verifyEntityLeaderCertificate>[2]);

/** The frame of the next height that this seat voted to commit. */
const getHeldQC = (replica: EntityReplica): EntityBftQC | undefined =>
  [replica.commitQC, replica.lockedQC].find(qc => qc?.height === replica.state.height + 1);

/** Activations of this Entity that its watcher shows, no frame finalized, and no gap in the headers hides. */
const getOpenActivations = ({ jHistory: history, state }: EntityReplica): { event: BoardActivatedEvent; height: number }[] => {
  if (!history || history.eventBlocks.size === 0) return [];
  const observed = [...history.eventBlocks.values()]
    .filter(block => block.jHeight > state.lastFinalizedJHeight)
    .sort((left, right) => left.jHeight - right.jHeight)
    .flatMap(block => ownActivations(state.entityId, block.events).map(event => ({ event, height: block.jHeight })));
  if (observed.length === 0) return observed;
  const contiguousHeight = getValidatorJContiguousThroughHeight(state, history);
  return observed.filter(({ height }) => height <= contiguousHeight);
};

/** The open activations that came after the board of this replica's last frame. */
const getActivationsAfterFrame = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
): { event: BoardActivatedEvent; height: number }[] => {
  const observed = getOpenActivations(replica);
  const [first] = observed;
  if (!first) return observed;
  // An invited seat starts from a board that a later event of its own history activated.
  const current = computeAuthorityBoardHash(env, replica.state.config);
  return first.event.data.previousBoardHash.toLowerCase() === current
    ? observed
    : observed.slice(observed.findLastIndex(({ event }) => event.data.newBoardHash.toLowerCase() === current) + 1);
};

/**
 * Boards whose frames prove something to this seat, by its own watcher alone. The latest is first, and every board that
 * was replaced since the last frame here follows: B0 may have certified a frame that this seat missed before B1 and
 * then B2 replaced it. A board that no Runtime can represent certified nothing. When it is the latest, nobody signs
 * for this company, and there is no board here.
 */
export const getObservedBoards = (env: EntityRuntimeContext, replica: EntityReplica): ConsensusConfig[] => {
  const events = getActivationsAfterFrame(env, replica).map(({ event }) => event);
  const activated = events.map((_, index) => resolveActivatedBoard(env, replica.state, events.slice(0, index + 1)));
  if (typeof activated.at(-1) === 'string') return [];
  return [replica.state.config, ...activated.flatMap(board => typeof board === 'string' ? [] : [board])].reverse();
};

/** Count of open `BoardActivated` events strictly after this replica's last finalized frame (including unrepresentable boards). */
export const getUnfinalizedBoardActivationCount = (env: EntityRuntimeContext, replica: EntityReplica): number =>
  getActivationsAfterFrame(env, replica).length;

/** Is this seat on the board that the chain names last? Only that board signs. */
export const isOnLatestBoard = (env: EntityRuntimeContext, replica: EntityReplica, seat: string): boolean =>
  getObservedBoards(env, replica)[0]?.validators.some(validator => normalizeEntityRef(validator) === normalizeEntityRef(seat)) ?? false;

/**
 * The incoming board takes over as soon as this validator's own watcher shows
 * its activation, before any frame finalizes it: the replaced board may no
 * longer exist. Every incoming seat attests exactly through the activation
 * height, so seats whose watchers stopped at different heights still agree.
 */
const resolveNextAuthority = (env: EntityRuntimeContext, replica: EntityReplica): NextAuthority => {
  const { jHistory: history, state } = replica;
  const reachable = getOpenActivations(replica);
  const held = getHeldQC(replica);
  if (!history || (reachable.length === 0 && !held)) return { replica, activationHeight: null, stalled: false };
  const currentHash = computeAuthorityBoardHash(env, state.config);
  const heldHash = held?.boardHash.toLowerCase() ?? currentHash;
  // This seat voted to commit a frame of one board: that frame may exist, so it signs for no other board. While
  // the watcher reads again the activation of that board, the seat signs nothing.
  const current: NextAuthority = { replica, activationHeight: null, stalled: heldHash !== currentHash };
  while (held && reachable.length > 0 &&
    reachable.at(-1)?.event.data.newBoardHash.toLowerCase() !== heldHash) reachable.pop();
  while (true) {
    const target = reachable.at(-1);
    if (!target || target.event.data.newBoardHash.toLowerCase() === currentHash) return current;
    const board = resolveActivatedBoard(env, state, reachable.map(({ event }) => event));
    if (typeof board === 'string') return { ...current, stalled: true };
    const range = buildUnsignedJEventRangeAtHeight(state, history, target.height);
    if (!range || getJRangeClaimsProposableBudgetError([range], board.validators)) {
      // Too much history for one frame: an earlier board certifies the first part.
      reachable.pop();
      continue;
    }
    const authorityState = withBoardAuthority(state, board);
    const { pendingLeaderCertificate, ...rest } = replica;
    return {
      replica: {
        ...rest,
        state: authorityState,
        ...(pendingLeaderCertificate && isLeaderCertificateValid(env, authorityState, pendingLeaderCertificate)
          ? { pendingLeaderCertificate }
          : {}),
      },
      activationHeight: target.height,
      stalled: false,
    };
  }
};

/** A seat that still asks the others for their last frame signs nothing, whatever board is next. Nor does an observer. */
export const getNextAuthority = (env: EntityRuntimeContext, replica: EntityReplica): NextAuthority => {
  const next = resolveNextAuthority(env, replica);
  const signs = !replica.memberSync && next.replica.state.config.validators.some(validator =>
    normalizeEntityRef(validator) === normalizeEntityRef(replica.signerId));
  return signs ? next : { ...next, stalled: true };
};

/**
 * May this seat not vote for a frame of these J blocks, because another board certifies it? A frame of a board that
 * this watcher does not show yet is no such frame: it waits. But a seat that voted to commit a frame refuses every
 * other board, whatever view its frame has: views of two boards do not compare, so a later view releases nothing.
 */
export const isFrameOfOtherBoard = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  blocks: readonly JurisdictionEventBlock[],
): boolean => {
  const { lockedQC, memberSync, state } = replica;
  // A held seat still judges the frame that it voted to commit, when it knows its own votes. Its device lost the
  // executed frame in a restart, and the hold ends only after that frame: no seat may start the new board before it.
  const finishesOwnVote = memberSync?.knowsOwnVotes === true && lockedQC?.height === state.height + 1;
  const next = finishesOwnVote ? resolveNextAuthority(env, replica) : getNextAuthority(env, replica);
  if (next.stalled) return true;
  const { height, keepsBoard } = getLastActivation(env, state, blocks);
  if ((keepsBoard ? null : height) === next.activationHeight) return false;
  return getHeldQC(replica) !== undefined || height <= (getOpenActivations(replica).at(-1)?.height ?? 0);
};

/** The registry keeps the previous board valid for seven days: this many of them are left one day after an activation. */
const GRACE_LEFT_AFTER_ONE_DAY_MS = 6 * 24 * 60 * 60 * 1_000;

/** One day after this activation, by the time of the chain. */
const getDayEnd = ({ previousBoardValidUntil }: BoardActivatedEvent['data']): number =>
  Number(previousBoardValidUntil) * 1_000 - GRACE_LEFT_AFTER_ONE_DAY_MS;

/** The last activation that the watcher shows and no frame here finalized: its J height, and when its day ends. */
export const getLastOpenActivation = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
): Readonly<{ height: number; dayEndsAt: number }> | undefined => {
  const last = getActivationsAfterFrame(env, replica).at(-1);
  return last && { height: last.height, dayEndsAt: getDayEnd(last.event.data) };
};

/**
 * A vote to commit holds its seat to one board, but not for ever. The other seats of a replaced board may be gone
 * or hostile and never finish that frame, and an incoming board that needs this seat would then never sign again.
 * One day after its board was replaced is enough for every honest seat to send a frame that did commit.
 * Checked with each page that the watcher records.
 */
const hasHeldVoteEnded = (env: EntityRuntimeContext, replica: EntityReplica, held: EntityBftQC): boolean => {
  const heldHash = held.boardHash.toLowerCase();
  const activations = getOpenActivations(replica).map(({ event }) => event.data);
  const replacement = activations.findLast(({ previousBoardHash }) => previousBoardHash.toLowerCase() === heldHash);
  return replacement !== undefined && activations.at(-1)?.newBoardHash.toLowerCase() !== heldHash &&
    env.state.timestamp >= getDayEnd(replacement);
};

/** May this seat have voted to commit a frame above its last one? */
const mayHaveVotedToCommit = ({ bftVotedViews: voted, state }: EntityReplica): boolean =>
  voted?.height === state.height + 1 && (voted.commit.size > 0 || voted.incomplete === true);

/**
 * The J height through which this seat has seen every activation: it signs nothing more for a board that was replaced
 * up to there. Zero while it may have voted to commit a frame that it does not hold. Counterexample: a seat voted for
 * frame 1401 and answers only "my last frame is 1400". The new board counts it and signs another 1401, and then the
 * old board finishes the first one with that vote.
 */
export const getWatchedTo = (replica: EntityReplica): number => {
  const { jHistory, memberSync, state } = replica;
  if (getHeldQC(replica) || mayHaveVotedToCommit(replica) || (memberSync && !memberSync.knowsOwnVotes)) return 0;
  return jHistory ? getValidatorJContiguousThroughHeight(state, jHistory) : state.lastFinalizedJHeight;
};

/**
 * A lock that this seat stored must still verify after a restart. When the watcher does not show the board of the
 * lock yet, the lock is kept as it is: it only holds the seat back, and a frame checks it again before using it.
 */
export const isRestoredLockValid = (env: EntityRuntimeContext, replica: EntityReplica): boolean => {
  const { lockedQC: lock, state } = replica;
  if (!lock || lock.height <= state.height) return true;
  const { replica: { state: { config } }, stalled } = resolveNextAuthority(env, replica);
  return lock.phase === 'prepare' &&
    lock.entityId.toLowerCase() === state.entityId.toLowerCase() &&
    lock.height === state.height + 1 &&
    lock.parentFrameHash === (state.height === 0 ? 'genesis' : state.prevFrameHash) &&
    (stalled || verifyEntityBftQC(env, config, computeAuthorityBoardHash(env, config), lock, 'prepare'));
};

/** Forget the frame of the open height and every certificate for it. What this seat has voted for is not in it. */
export const dropOpenRound = (replica: EntityReplica): void => {
  delete replica.proposal;
  delete replica.candidate;
  delete replica.lockedFrame;
  delete replica.lockedQC;
  delete replica.pendingPrepareQC;
  delete replica.commitQC;
  delete replica.bftRound;
};

/** The activations that the watcher shows, as one text. A board that was replaced and came back is in it twice. */
const listOpenActivations = (replica: EntityReplica): string =>
  getOpenActivations(replica).map(({ event, height }) => `${height}:${event.data.boardEpoch}:${event.data.newBoardHash}`).join();

/**
 * Votes and proposals of the replaced board end with it. The seat signs afresh
 * for the incoming board, whose hash every one of its votes carries.
 *
 * Before that it asks the other seats (member-sync.ts), whatever board is the last one: a frame that they certified,
 * or that this seat voted to commit, may exist at the height that the new board would sign. A seat that was alone
 * asks too, because its wallet may come from a backup that is older than the frames of the others.
 */
export const recordReplicaJHistory = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  history: EntityReplica['jHistory'],
): void => {
  const before = listOpenActivations(replica);
  if (history) replica.jHistory = history;
  else delete replica.jHistory;
  const held = getHeldQC(replica);
  const voteEnded = held !== undefined && hasHeldVoteEnded(env, replica, held);
  if (!voteEnded && listOpenActivations(replica) === before) return;
  const keepsVote = held !== undefined && !voteEnded;
  // A replaced seat asks nobody, so a hold would never end. It can only finish the frame of its vote, and must: the
  // new board may need a member that is locked to that frame.
  if (keepsVote && !isOnLatestBoard(env, replica, replica.signerId)) return;
  const { memberSync: sync } = replica;
  // A vote that is forgotten below may still finish its frame, so this seat no longer knows its votes.
  const knowsOwnVotes = (!sync || sync.knowsOwnVotes === true) && (keepsVote || !mayHaveVotedToCommit(replica));
  replica.memberSync = {
    signsFrom: sync?.signsFrom ?? replica.state.height,
    ...(knowsOwnVotes ? { knowsOwnVotes } : {}),
    answers: new Map(),
  };
  if (keepsVote) return;
  dropOpenRound(replica);
  delete replica.bftVotedViews;
  delete replica.leaderVotes;
  delete replica.pendingLeaderCertificate;
  delete replica.localLeaderTimeoutView;
  delete replica.jPrefixRound;
  replica.lastConsensusProgressAt = env.state.timestamp;
};
