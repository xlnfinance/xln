import type { EntityTx } from '../../../types/entity-tx';
import type { JurisdictionEvent, JurisdictionEventBlock } from '../../../types/jurisdiction-events';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { ConsensusConfig, EntityReplica, EntityState } from '../../types';
import { LIMITS } from '../../../config/constants';
import { decodeBoard, encodeBoard, hashBoard } from '../../factory';
import { getJRangeClaimsProposableBudgetError } from '../../../jurisdiction/machine/range-budget';
import {
  buildUnsignedJEventRangeAtHeight,
  getValidatorJContiguousThroughHeight,
} from '../../../jurisdiction/machine/local-history';
import { rejectFailure } from '../../../protocol/errors/failure-taxonomy';
import { verifyEntityLeaderCertificate } from '../leader/certificates';

type BoardActivatedEvent = Extract<JurisdictionEvent, { type: 'BoardActivated' }>;
type BoardState = Pick<EntityState, 'entityId' | 'height' | 'config'>;
export type FrameLeaderState = NonNullable<EntityState['leaderState']>;
export type ActivatedBoard = Readonly<{ config: ConsensusConfig; leaderState: FrameLeaderState }>;

const configHash = (env: EntityRuntimeContext, config: ConsensusConfig): string =>
  hashBoard(encodeBoard(config, env)).toLowerCase();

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
  let expectedPrevious = configHash(env, state.config);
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
  if (!target || target.data.newBoardHash.toLowerCase() === configHash(env, state.config)) return null;
  if (txs.length !== 1) {
    throw rejectFailure('BOARD_ACTIVATION_FRAME_SHAPE_INVALID', txs.map(tx => tx.type).join(','));
  }
  const board = resolveActivatedBoard(env, state, activations);
  if (typeof board === 'string') throw rejectFailure(board, `${board}:${state.entityId}`);
  return board;
};

/** J height at which this range last replaces the current board, or null when it leaves that board in charge. */
export const getActivationHeight = (
  env: EntityRuntimeContext,
  state: BoardState,
  blocks: readonly JurisdictionEventBlock[],
): number | null => {
  const last = [...blocks].reverse().find(block => ownActivations(state.entityId, block.events).length > 0);
  const target = last && ownActivations(state.entityId, last.events).at(-1);
  return last && target?.data.newBoardHash.toLowerCase() !== configHash(env, state.config) ? last.blockNumber : null;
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
  /** The chain activated a board that this Runtime cannot represent: no frame may follow. */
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

/**
 * The incoming board takes over as soon as this validator's own watcher shows
 * its activation, before any frame finalizes it: the replaced board may no
 * longer exist. Every incoming seat attests exactly through the activation
 * height, so seats whose watchers stopped at different heights still agree.
 */
export const getNextAuthority = (env: EntityRuntimeContext, replica: EntityReplica): NextAuthority => {
  const current: NextAuthority = { replica, activationHeight: null, stalled: false };
  const { jHistory: history, state } = replica;
  if (!history || history.eventBlocks.size === 0) return current;
  const observed = [...history.eventBlocks.values()]
    .filter(block => block.jHeight > state.lastFinalizedJHeight)
    .sort((left, right) => left.jHeight - right.jHeight)
    .flatMap(block => ownActivations(state.entityId, block.events).map(event => ({ event, height: block.jHeight })));
  if (observed.length === 0) return current;
  const contiguousHeight = getValidatorJContiguousThroughHeight(state, history);
  const reachable = observed.filter(({ height }) => height <= contiguousHeight);
  // This seat voted to commit a frame of an earlier board: that frame may exist, so it comes first.
  const locked = replica.commitQC ?? replica.lockedQC;
  if (locked?.height === state.height + 1) {
    while (reachable.length > 0 &&
      reachable.at(-1)?.event.data.newBoardHash.toLowerCase() !== locked.boardHash.toLowerCase()) reachable.pop();
  }
  const currentHash = configHash(env, state.config);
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

/**
 * Votes and proposals of the replaced board end with it. The seat signs afresh
 * for the incoming board, whose hash every one of its votes carries.
 */
export const recordReplicaJHistory = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  history: EntityReplica['jHistory'],
): void => {
  const before = getNextAuthority(env, replica);
  if (history) replica.jHistory = history;
  else delete replica.jHistory;
  const after = getNextAuthority(env, replica);
  if (before.activationHeight === after.activationHeight && before.stalled === after.stalled) return;
  delete replica.proposal;
  delete replica.candidate;
  delete replica.lockedFrame;
  delete replica.lockedQC;
  delete replica.pendingPrepareQC;
  delete replica.commitQC;
  delete replica.bftRound;
  delete replica.bftVotedViews;
  delete replica.leaderVotes;
  delete replica.pendingLeaderCertificate;
  delete replica.localLeaderTimeoutView;
  delete replica.jPrefixRound;
  replica.lastConsensusProgressAt = env.state.timestamp;
};
