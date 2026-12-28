/**
 * The devices of one company come and go, and a relay loses what it cannot deliver. A seat asks another seat for what
 * it missed. The other seat sends its last certified frame, its own part of the open height, what the asking seat
 * itself signed there, and then one answer that closes the list. A seat that cannot replay the frames it missed takes
 * the full state instead (full-state.ts). All of it leaves in one frame of the Runtime, so it arrives in one envelope
 * and is applied in this order: a vote that the seat lost is recorded again before the answer releases it.
 * An observer asks and answers like a seat (board-seats.ts), but takes no part in the open height.
 *
 * `memberSync` holds a seat back: it takes frames and the full state, and signs nothing. Its rules:
 * - A seat is held when its own replica may not know every frame of the company or every vote of its own: it joined by
 *   an invitation, its wallet came back from a backup, its watcher shows another board (board-activation.ts), or a
 *   frame above its own is proven to exist.
 * - Only a proof raises `signsFrom`, and nothing lowers it: the commit certificate of exactly that frame, or the
 *   signature of a one-seat board, by a board that the own watcher shows. A claim without a proof counts as silence.
 * - The seat asks every ten seconds. Only answers to its present series of questions count: an earlier one can be
 *   older than the loss of this device.
 * - The seat signs again once it holds the highest proven frame and every other seat has answered. When six questions
 *   in a row had their ten seconds, those that answered are enough, if they can sign together with this one.
 * - The first frame of a new board needs more, because the replaced board may have certified frames that nobody here
 *   knows. See `mayStartNewBoard`.
 * - Silence is counted in questions, not in time. A Runtime that is closed, asleep or behind the catch-up fence asks
 *   nothing, so nobody is taken for silent then. A browser tab in the background that wakes once a minute needs six
 *   minutes. Only the own wake ends a hold by silence: an answer that waited while the device slept may be old.
 * So neither silence nor an unproven claim holds a seat for ever. A proven frame does, until somebody hands over the
 * state after it: when its only holder keeps that, this seat signs nothing, because it would contradict a real frame.
 *
 * A frame or a lost vote that only an unreachable or silent member knows cannot be known here. That is a limit of any
 * restored signer.
 */
import type { EntityRuntimeContext } from '../../runtime-context';
import type { ConsensusConfig, EntityBftMessage, EntityFrame, EntityOutput, EntityReplica } from '../../types';
import { normalizeEntityRef } from '../../../support/boundary-guards';
import { cloneIsolatedProposedEntityFrame } from '../../state/input-clone';
import { calculateQuorumPower } from '../config-validation';
import { clearCommittedRoundEnvelope } from '../commit/finalization';
import { entityLog } from '../entity-log';
import { getPrevFrameHash } from '../frame/lineage';
import { isFollowedFrame } from '../frame/phase-views';
import { pruneExecutedCommands } from '../../command';
import { signWaitingCommands } from '../input/admission';
import {
  commitEntityConsensusInput,
  noopEntityConsensusInput,
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import { pruneReplicaFinalizedJHistory, advanceLocalJPrefixRoundAfterCommit } from '../j-prefix/prefix-round';
import { dropNonLeaderScheduledWakes, isReplicaProposalLeader } from '../leader';
import { activeRoundFor, sendRoundProgress } from '../leader/bft-round';
import { computeBoardConsensusBounds, effectiveProposalPrepareSigner } from '../leader/bft-votes';
import { getLastOpenActivation, getNextAuthority, getObservedBoards, getWatchedTo, isOnLatestBoard } from './board-activation';
import { getCertifyingBoard, openFullState, packFullState, type OpenedFullState } from './full-state';
import { getOtherHolders, getOtherSeats, mayReceive, waitsForFirstState } from './board-seats';

type MemberSync = NonNullable<EntityReplica['memberSync']>;
type SyncMessage = Extract<EntityBftMessage, { kind: 'sync' }>;
type SyncRequest = Extract<SyncMessage, { height: number }>;
type SyncedMessage = Extract<EntityBftMessage, { kind: 'synced' }>;

const ASK_AGAIN_MS = 10_000;
/** A lost question or a lost answer costs one of these. */
const QUESTIONS_BEFORE_SILENCE = 6;

/**
 * The seats, this one included, that reported no frame above this seat's own. A higher claim that nothing proves is no
 * answer. With `activatedAt`, only those that also promised to sign nothing more for a board replaced up to there.
 */
const getHeardSeats = (replica: EntityReplica, activatedAt = 0): Set<string> => {
  const { memberSync, signerId, state } = replica;
  const reports = new Map(memberSync?.answers)
    .set(normalizeEntityRef(signerId), { height: state.height, watchedTo: getWatchedTo(replica) });
  return new Set([...reports].flatMap(([seat, { height, watchedTo }]) =>
    height <= state.height && watchedTo >= activatedAt ? [seat] : []));
};

const getPower = (board: ConsensusConfig, seats: ReadonlySet<string>): bigint =>
  calculateQuorumPower(board, board.validators.filter(seat => seats.has(normalizeEntityRef(seat))));

const canSignTogether = (env: EntityRuntimeContext, replica: EntityReplica, seats: ReadonlySet<string>): boolean => {
  const latest = getObservedBoards(env, replica)[0];
  return latest !== undefined && getPower(latest, seats) >= latest.threshold;
};

/** A wallet that comes back from a backup may have forgotten frames and its own votes. */
const holdRestoredSeat = (replica: EntityReplica): MemberSync => {
  const hold: MemberSync = {
    signsFrom: Math.max(replica.state.height, replica.memberSync?.signsFrom ?? 0),
    answers: new Map(),
  };
  replica.memberSync = hold;
  return hold;
};

/** The caller stores the hold. */
export const holdRestoredSeats = (env: EntityRuntimeContext): void => {
  // Also a seat that is alone here: the chain may have added others since the backup.
  for (const replica of env.state.eReplicas.values()) holdRestoredSeat(replica);
};

/** When a held seat asks again. A replaced seat signs nothing and may receive nothing any more, so it does not ask. */
export const getMemberSyncDueAt = (env: EntityRuntimeContext, replica: EntityReplica): number | null => {
  const { memberSync: sync, signerId } = replica;
  if (!sync || !(waitsForFirstState(replica) || mayReceive(env, replica, signerId))) return null;
  return sync.asked ? sync.asked.last + ASK_AGAIN_MS : 0;
};

const sendTo = (
  { entityOutbox, workingReplica: { entityId } }: ApplyEntityInputContext,
  signerId: string,
  payload: Omit<EntityOutput, 'entityId' | 'signerId'>,
): void => {
  entityOutbox.push({ entityId, signerId, ...payload } as EntityOutput);
};

const sendCertifiedFrame = (context: ApplyEntityInputContext, seat: string): void => {
  const frame = context.workingReplica.certifiedFrameHead?.frame;
  if (frame && isFollowedFrame(frame)) sendTo(context, seat, { proposedFrame: cloneIsolatedProposedEntityFrame(frame) });
};

/**
 * This seat's part of the open height, and the part of the asking seat, which may have lost it. Every message here
 * was signed before and is checked again by its receiver. Queued commands need nothing: admission forwards them to
 * the leader on every input. An observer votes on nothing, so it gets nothing of this.
 */
const sendOpenHeight = (context: ApplyEntityInputContext, seat: string): void => {
  const { env, workingReplica } = context;
  if (!getOtherSeats(env, workingReplica).includes(seat)) return;
  const { proposal, state, jPrefixRound, leaderVotes } = workingReplica;
  const signers = [normalizeEntityRef(workingReplica.signerId), seat];
  for (const signer of signers) {
    const attestation = jPrefixRound?.targetEntityHeight === state.height + 1
      ? jPrefixRound.attestations.get(signer)
      : undefined;
    if (attestation) sendTo(context, seat, { jPrefixAttestations: new Map([[signer, attestation]]) });
    const timeoutVote = leaderVotes?.get(signer);
    if (timeoutVote?.targetHeight === state.height + 1) sendTo(context, seat, { leaderTimeoutVote: timeoutVote });
  }
  if (!proposal) return;
  if (signers.includes(effectiveProposalPrepareSigner(proposal))) {
    const opened = cloneIsolatedProposedEntityFrame(proposal);
    delete opened.hankos;
    delete opened.commitQC;
    opened.collectedSigs = new Map();
    sendTo(context, seat, { proposedFrame: opened });
  }
  const round = activeRoundFor(workingReplica, proposal);
  if (round) sendRoundProgress(context, proposal, round, signers, [seat]);
};

const askSeats = (context: ApplyEntityInputContext, seats: readonly string[]): void => {
  const { env, workingReplica: { memberSync, signerId, state } } = context;
  const question: SyncRequest = {
    kind: 'sync',
    signerId,
    height: state.height,
    frameHash: getPrevFrameHash(state),
    // Only a held seat counts the answers. A free one learns from them which observer has the full state, and since when.
    askedAt: memberSync?.asked?.since ?? env.state.timestamp,
  };
  for (const seat of seats) sendTo(context, seat, { bftMessage: { ...question } });
};

const answerSeat = async (
  context: ApplyEntityInputContext,
  seat: string,
  { height: askedHeight, frameHash, askedAt }: SyncRequest,
): Promise<void> => {
  const { env, fullStateCodec, workingReplica } = context;
  const { signerId, state } = workingReplica;
  const missed = state.height - askedHeight;
  const head = missed > 0 && mayReceive(env, workingReplica, seat) ? workingReplica.certifiedFrameHead : undefined;
  const replayable = missed === 1 && head !== undefined && isFollowedFrame(head.frame);
  if (replayable) sendCertifiedFrame(context, seat);
  sendOpenHeight(context, seat);
  const fullState = head && fullStateCodec && !replayable ? await packFullState(env, fullStateCodec, workingReplica, head) : null;
  sendTo(context, seat, {
    bftMessage: {
      kind: 'synced',
      signerId,
      height: state.height,
      askedAt,
      watchedTo: getWatchedTo(workingReplica),
      ...(missed === 0 && frameHash === getPrevFrameHash(state) ? { sameFrame: true as const } : {}),
      ...(head ? { frame: cloneIsolatedProposedEntityFrame(head.frame) } : {}),
      ...(fullState ? { fullState } : {}),
    },
  });
  // The observer holds the full state after this envelope. Its answer tells the board so.
  if (head && state.observers?.includes(seat)) askSeats(context, [seat]);
};

/** A frame above this seat's own exists: whatever this seat signed at that height now would contradict it. */
const holdUntil = (replica: EntityReplica, height: number): void => {
  const sync: MemberSync = replica.memberSync ?? { signsFrom: 0, knowsOwnVotes: true, answers: new Map() };
  replica.memberSync = { ...sync, signsFrom: Math.max(height, sync.signsFrom) };
};

/** This seat got a certified frame with a gap before it. True when the frame is proven and the seat now asks for the rest. */
export const holdForMissedFrames = (context: ApplyEntityInputContext, frame: EntityFrame): boolean => {
  const { env, workingReplica } = context;
  if ((workingReplica.memberSync?.signsFrom ?? 0) >= frame.height ||
    !getCertifyingBoard(env, workingReplica.entityId, getObservedBoards(env, workingReplica), frame)) return false;
  holdUntil(workingReplica, frame.height);
  return true;
};

const installFullState = (
  context: ApplyEntityInputContext,
  { state, link, hankoWitness }: Extract<OpenedFullState, { kind: 'opened' }>,
): void => {
  const { env, storageChanges, workingReplica } = context;
  const { entityId } = state;
  workingReplica.state = state;
  pruneExecutedCommands(state, workingReplica);
  workingReplica.certifiedFrameHead = link;
  workingReplica.hankoWitness = hankoWitness;
  clearCommittedRoundEnvelope(workingReplica, link.frame);
  delete workingReplica.pendingLeaderCertificate;
  delete workingReplica.jPrefixRound;
  pruneReplicaFinalizedJHistory(workingReplica);
  workingReplica.isProposer = isReplicaProposalLeader(getNextAuthority(env, workingReplica).replica);
  dropNonLeaderScheduledWakes(workingReplica, workingReplica.isProposer);
  workingReplica.lastConsensusProgressAt = env.state.timestamp;
  storageChanges.push(
    { family: 'entity', entityId },
    ...[...state.accounts.keys()].map(counterpartyId => ({ family: 'account' as const, entityId, counterpartyId })),
    ...[...state.orderbookExt?.books.keys() ?? []].map(pairId => ({ family: 'book' as const, entityId, pairId })),
  );
  context.fullStateInstalled = true;
};

/**
 * May this seat sign the first frame of a new board? A replaced board may have certified frames that nobody of the new
 * one knows, and `silence` proves nothing here. Counterexample: two observers hold frame 1000, the old board is at 1400
 * and offline. Both are elected, answer each other "1000" and sign a second frame 1001.
 *
 * Every board since the last frame here counts, not only the one before: B0 is at 1400, then B1 and B2 replaced it in a
 * row, and B1 never signed. One of two conditions is enough:
 * - Of every replaced board, so many seats promised to sign nothing more for it that none of its quorums can do
 *   without them. When they hold no higher frame and have no vote to commit open, there is none.
 * - One day has passed since the last activation, and six questions asked after that stayed without a higher frame. A
 *   company whose old devices are destroyed must go on. A frame that only they knew is lost.
 * A device that may have forgotten its own votes also follows the rule for a restored seat (`ordinary`).
 */
const mayStartNewBoard = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  { asked, knowsOwnVotes }: MemberSync,
  { height, dayEndsAt }: { height: number; dayEndsAt: number },
  silence: boolean,
  ordinary: boolean,
): boolean => {
  if (ordinary && silence && asked && asked.since >= dayEndsAt) return true;
  const promised = getHeardSeats(replica, height);
  return (knowsOwnVotes === true || ordinary) && getObservedBoards(env, replica).slice(1)
    .every(board => getPower(board, promised) > computeBoardConsensusBounds(board).crashTolerance);
};

/** Has this seat heard enough? `silence`: six questions in a row had their ten seconds. */
const hasHeardEnough = (env: EntityRuntimeContext, replica: EntityReplica, sync: MemberSync, silence: boolean): boolean => {
  const heard = getHeardSeats(replica);
  const everybody = getOtherSeats(env, replica).every(seat => heard.has(seat));
  // An observer signs nothing, so a frame that it does not know cannot be contradicted by it.
  if (!isOnLatestBoard(env, replica, replica.signerId)) return everybody || silence;
  const ordinary = everybody || (silence && canSignTogether(env, replica, heard));
  const activation = getLastOpenActivation(env, replica);
  return activation ? mayStartNewBoard(env, replica, sync, activation, silence, ordinary) : ordinary;
};

/** Let the seat sign again when nothing it should know is missing. It then asks once more, for the open height. */
const endHold = async (context: ApplyEntityInputContext, silence: boolean): Promise<boolean> => {
  const { env, entityOutbox, workingReplica } = context;
  const { memberSync: sync, state } = workingReplica;
  if (!sync || state.height < sync.signsFrom || !hasHeardEnough(env, workingReplica, sync, silence)) return false;
  delete workingReplica.memberSync;
  dropNonLeaderScheduledWakes(workingReplica, isReplicaProposalLeader(getNextAuthority(env, workingReplica).replica));
  if (!sync.knowsOwnVotes) {
    // Counterexample: the lost device voted for frame 1 of a new board, and this watcher shows that board only later.
    // The next frame settles every vote below it.
    const { bftVotedViews: voted } = workingReplica;
    const height = state.height + 1;
    workingReplica.bftVotedViews = {
      ...(voted?.height === height ? voted : { height, prepare: new Map(), commit: new Map() }),
      incomplete: true,
    };
    signWaitingCommands(context);
  }
  workingReplica.lastConsensusProgressAt = env.state.timestamp;
  askSeats(context, getOtherSeats(env, workingReplica));
  advanceLocalJPrefixRoundAfterCommit(env, workingReplica, entityOutbox);
  entityLog.info('member_sync.done', { height: state.height, answers: sync.answers.size, silence });
  return true;
};

/** Ask everybody the first question of a new series. Nothing that was heard before counts. */
const startSeries = (context: ApplyEntityInputContext, { signsFrom, knowsOwnVotes }: MemberSync): ApplyEntityInputResult => {
  const { env, workingReplica } = context;
  const now = env.state.timestamp;
  const others = getOtherHolders(env, workingReplica);
  // With nobody to ask, the question stays open. A restored Runtime runs no due wake before its watchers have read
  // the chain (isJCatchupFenced), so the next one knows every seat that the chain names.
  workingReplica.memberSync = {
    signsFrom,
    ...(knowsOwnVotes ? { knowsOwnVotes } : {}),
    ...(others.length > 0 ? { asked: { since: now, last: now, times: 1 } } : {}),
    answers: new Map(),
  };
  askSeats(context, others);
  return commitEntityConsensusInput(context);
};

/** The own wake of a held seat, ten seconds after its last question. */
const wakeHeldSeat = async (context: ApplyEntityInputContext): Promise<ApplyEntityInputResult> => {
  const { env, workingReplica } = context;
  const { memberSync: sync, state } = workingReplica;
  if (!sync) return noopEntityConsensusInput(context, 'BOARD_SYNC_NOT_HELD');
  const { asked } = sync;
  const now = env.state.timestamp;
  // A connection may have started the series after this wake was queued. Every question gets its whole ten seconds.
  if (asked && now < asked.last + ASK_AGAIN_MS) return noopEntityConsensusInput(context, 'BOARD_SYNC_NOT_DUE');
  if (await endHold(context, asked !== undefined && asked.times >= QUESTIONS_BEFORE_SILENCE)) {
    return commitEntityConsensusInput(context);
  }
  const activation = getLastOpenActivation(env, workingReplica);
  // When the day after an activation ends, everybody is asked afresh. Counterexample: X answered "1000" in the
  // morning, got frame 1001 from the old board at noon, and this seat still counts the answer of the morning.
  if (!asked || (activation && asked.since < activation.dayEndsAt && activation.dayEndsAt <= now)) return startSeries(context, sync);
  workingReplica.memberSync = { ...sync, asked: { ...asked, last: now, times: asked.times + 1 } };
  // A seat that is behind also asks those that answered: its own watcher may prove their state now.
  const heard = state.height < sync.signsFrom ? new Set<string>() : getHeardSeats(workingReplica, activation?.height);
  askSeats(context, getOtherHolders(env, workingReplica).filter(seat => !heard.has(seat)));
  return commitEntityConsensusInput(context);
};

/** Another seat is reachable now. It gets what this seat holds and is asked for the same in return. */
const askForMissedFrames = (context: ApplyEntityInputContext, seat: string): ApplyEntityInputResult => {
  const { env, workingReplica } = context;
  const { memberSync: sync } = workingReplica;
  if (mayReceive(env, workingReplica, seat)) sendCertifiedFrame(context, seat);
  sendOpenHeight(context, seat);
  // A seat that has not asked yet asks every seat now. A later connection is no question of the series.
  if (sync && !sync.asked) return startSeries(context, sync);
  askSeats(context, [seat]);
  return commitEntityConsensusInput(context);
};

const takeAnswer = async (
  context: ApplyEntityInputContext,
  seat: string,
  { askedAt, height, watchedTo, sameFrame, frame, fullState }: SyncedMessage,
): Promise<ApplyEntityInputResult> => {
  const { env, fullStateCodec, workingReplica } = context;
  const held = workingReplica.memberSync !== undefined;
  if (frame && frame.height > workingReplica.state.height) {
    const board = getCertifyingBoard(env, workingReplica.entityId, getObservedBoards(env, workingReplica), frame);
    if (board) {
      let opened: OpenedFullState | undefined;
      try {
        if (fullState && fullStateCodec) opened = openFullState(env, fullStateCodec, workingReplica, board, frame, fullState);
      } catch (error) {
        // Nothing of it stays, but the frame is proven: this seat needs the full state from another member.
        entityLog.warn('member_sync.full_state_refused', { seat, error: error instanceof Error ? error.message : String(error) });
      }
      if (opened?.kind === 'opened') installFullState(context, opened);
      else holdUntil(workingReplica, frame.height);
    } else if (!held) {
      return rejectEntityConsensusInput(context, 'BOARD_SYNC_FRAME_UNPROVEN');
    }
  }
  const confirms = sameFrame === true && workingReplica.state.observers?.includes(seat);
  if (confirms) {
    const confirmedAt = Math.min(askedAt, env.state.timestamp);
    workingReplica.confirmedObservers = new Map(workingReplica.confirmedObservers).set(seat, confirmedAt);
  }
  const { memberSync: sync } = workingReplica;
  if (sync) {
    if (askedAt !== sync.asked?.since) return commitEntityConsensusInput(context);
    workingReplica.memberSync = { ...sync, answers: new Map(sync.answers).set(seat, { height, watchedTo }) };
    await endHold(context, false);
  } else if (context.fullStateInstalled) {
    advanceLocalJPrefixRoundAfterCommit(env, workingReplica, context.entityOutbox);
  } else if (!confirms) {
    return noopEntityConsensusInput(context, 'BOARD_SYNC_UP_TO_DATE');
  }
  return commitEntityConsensusInput(context);
};

const applySync = async (
  context: ApplyEntityInputContext,
  message: SyncMessage | SyncedMessage,
): Promise<ApplyEntityInputResult> => {
  const { env, workingReplica } = context;
  const seat = normalizeEntityRef(message.signerId);
  const ordersAll = 'ask' in message && seat === normalizeEntityRef(workingReplica.signerId);
  if (!ordersAll && !getOtherHolders(env, workingReplica).includes(seat)) {
    return noopEntityConsensusInput(context, 'BOARD_SYNC_SEAT_UNKNOWN');
  }
  if (message.kind === 'synced') return takeAnswer(context, seat, message);
  if ('ask' in message) {
    if (!ordersAll) return askForMissedFrames(context, seat);
    if (message.ask === 'again') return wakeHeldSeat(context);
    return startSeries(context, holdRestoredSeat(workingReplica));
  }
  await answerSeat(context, seat, message);
  return commitEntityConsensusInput(context);
};

export const handleMemberSync = async (context: ApplyEntityInputContext): Promise<ApplyEntityInputResult | null> => {
  const message = context.entityInput.bftMessage;
  return message?.kind === 'sync' || message?.kind === 'synced' ? applySync(context, message) : null;
};
