/**
 * Seats of one board live on devices that come and go, and a relay loses what it cannot deliver. A seat asks another
 * seat for what it missed. The other seat sends its last certified frame, its own part of the open height, what the
 * asking seat itself signed there, and then one answer that closes the list. A seat that cannot replay the frames it
 * missed takes the books instead (board-books.ts). All of it leaves in one frame of the Runtime, so it arrives in one
 * envelope and is applied in this order: a vote that the seat lost is recorded again before the answer releases it.
 *
 * `memberSync` holds a seat back: it takes frames and books, and signs nothing. Its rules:
 * - A seat is held when its own replica may not know every frame of the company or every vote of its own: it joined by
 *   an invitation, its wallet came back from a backup, its watcher shows another board (board-activation.ts), or a
 *   frame above its own is proven to exist.
 * - Only a proof raises `signsFrom`, and nothing lowers it: the commit certificate of exactly that frame, or the
 *   signature of a one-seat board, by a board that the own watcher shows. A claim without a proof counts as silence.
 * - The seat asks every ten seconds. `askedAt` names this series of questions, and only answers to it count: an
 *   earlier one can be older than the loss of this device.
 * - The seat signs again once it holds the highest proven frame and every other seat has answered. Silent seats are
 *   waited for one minute: then those that answered are enough, if they can sign together with this one.
 * - Nobody could answer a Runtime that was closed, asleep or behind the catch-up fence. When its own wake comes too
 *   late, the series starts again and nothing ends. A browser tab in the background whose timers run once a minute
 *   therefore waits until it is in front again, or until everybody has answered.
 * So neither silence nor an unproven claim holds a seat for ever. A proven frame does, until somebody hands over its
 * books: when its only holder keeps them, this seat signs nothing, because it would contradict a real frame.
 *
 * A frame or a lost vote that only an unreachable or silent member knows cannot be known here. That is a limit of any
 * restored signer.
 */
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityBftMessage, EntityFrame, EntityOutput, EntityReplica } from '../../types';
import { normalizeEntityRef } from '../../../support/boundary-guards';
import { cloneIsolatedProposedEntityFrame } from '../../state/input-clone';
import { calculateQuorumPower } from '../config-validation';
import { clearCommittedRoundEnvelope } from '../commit/finalization';
import { entityLog } from '../entity-log';
import {
  commitEntityConsensusInput,
  noopEntityConsensusInput,
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import { pruneReplicaFinalizedJHistory, runLocalPostCommitHooks } from '../j-prefix/prefix-round';
import { isEntityActiveLeader } from '../leader';
import { activeRoundFor, effectiveProposalPrepareSigner, sendRoundProgress } from '../leader/bft-round';
import { getObservedBoards, isOnLatestBoard } from './board-activation';
import { getCertifyingBoard, openBoardBooks, packBoardBooks, type OpenedBooks } from './board-books';

type SyncMessage = Extract<EntityBftMessage, { kind: 'sync' }>;
type SyncRequest = Extract<SyncMessage, { height: number }>;
type SyncedMessage = Extract<EntityBftMessage, { kind: 'synced' }>;

/** One lost question or answer costs nothing: there are six of them in the minute that a silent seat has. */
const ASK_AGAIN_MS = 10_000;
const ANSWER_WAIT_MS = 6 * ASK_AGAIN_MS;
/** This Runtime did not run or was cut off: at least one of its wakes is missing. */
const SERIES_GAP_MS = 2 * ASK_AGAIN_MS;

/** Every other seat that may hold frames of this Entity: the board of its last frame and the boards after it. */
export const getOtherSeats = (env: EntityRuntimeContext, replica: EntityReplica): string[] => {
  const local = normalizeEntityRef(replica.signerId);
  const boards = [replica.state.config, ...getObservedBoards(env, replica)];
  return [...new Set(boards.flatMap(({ validators }) => validators.map(normalizeEntityRef)))].filter(seat => seat !== local);
};

const canSignTogether = (env: EntityRuntimeContext, replica: EntityReplica, others: ReadonlySet<string>): boolean => {
  const latest = getObservedBoards(env, replica)[0];
  const local = normalizeEntityRef(replica.signerId);
  return latest !== undefined && calculateQuorumPower(latest, latest.validators.filter(seat =>
    normalizeEntityRef(seat) === local || others.has(normalizeEntityRef(seat)))) >= latest.threshold;
};

/** A wallet that comes back from a backup may have forgotten frames and its own votes. Its caller stores the hold. */
export const holdRestoredSeats = (env: EntityRuntimeContext): void => {
  for (const replica of env.state.eReplicas.values()) {
    // Also a seat that is alone here: the chain may have added others since the backup.
    replica.memberSync = { signsFrom: Math.max(replica.state.height, replica.memberSync?.signsFrom ?? 0), answers: new Map() };
  }
};

/** When a held seat asks again. A seat that lost its place on the board signs nothing any more and does not ask. */
export const getMemberSyncDueAt = (env: EntityRuntimeContext, replica: EntityReplica): number | null => {
  const { memberSync: sync } = replica;
  if (!sync || !isOnLatestBoard(env, replica, replica.signerId)) return null;
  return sync.wokeAt === undefined ? 0 : sync.wokeAt + ASK_AGAIN_MS;
};

const sendTo = (
  { entityOutbox, workingReplica: { entityId } }: ApplyEntityInputContext,
  signerId: string,
  payload: Omit<EntityOutput, 'entityId' | 'signerId'>,
): void => {
  entityOutbox.push({ entityId, signerId, ...payload } as EntityOutput);
};

const sendCertifiedFrame = (context: ApplyEntityInputContext, seat: string): void => {
  const head = context.workingReplica.certifiedFrameHead;
  if (head) sendTo(context, seat, { proposedFrame: cloneIsolatedProposedEntityFrame(head.frame) });
};

/**
 * This seat's part of the open height, and the part of the asking seat, which may have lost it. Every message here
 * was signed before and is checked again by its receiver. Queued commands need nothing: admission forwards them to
 * the leader on every input.
 */
const sendOpenHeight = (context: ApplyEntityInputContext, seat: string): void => {
  const { workingReplica } = context;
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
  const { memberSync, signerId, state: { height } } = context.workingReplica;
  // Only a held seat counts the answers. The others take the frames and the votes that come with them.
  const askedAt = memberSync?.askedAt ?? 0;
  for (const seat of seats) sendTo(context, seat, { bftMessage: { kind: 'sync', signerId, height, askedAt } });
};

const answerSeat = async (
  context: ApplyEntityInputContext,
  seat: string,
  { height: askedHeight, askedAt }: SyncRequest,
): Promise<void> => {
  const { env, booksCodec, workingReplica } = context;
  const { certifiedFrameHead: head, signerId, state } = workingReplica;
  const missed = state.height - askedHeight;
  if (missed === 1) sendCertifiedFrame(context, seat);
  sendOpenHeight(context, seat);
  const books = head && booksCodec && missed > 1 && isOnLatestBoard(env, workingReplica, seat)
    ? await packBoardBooks(env, booksCodec, workingReplica, head)
    : null;
  sendTo(context, seat, {
    bftMessage: {
      kind: 'synced',
      signerId,
      height: state.height,
      askedAt,
      ...(head && missed > 0 ? { frame: cloneIsolatedProposedEntityFrame(head.frame) } : {}),
      ...(books ? { books } : {}),
    },
  });
};

/** A frame above this seat's own exists: whatever this seat signed at that height now would contradict it. */
const holdUntil = (replica: EntityReplica, height: number): void => {
  replica.memberSync = {
    ...(replica.memberSync ?? { answers: new Map() }),
    signsFrom: Math.max(height, replica.memberSync?.signsFrom ?? 0),
  };
};

/** This seat got a certified frame with a gap before it. True when the frame is proven and the seat now asks for the rest. */
export const holdForMissedFrames = (context: ApplyEntityInputContext, frame: EntityFrame): boolean => {
  const { env, workingReplica } = context;
  if ((workingReplica.memberSync?.signsFrom ?? 0) >= frame.height ||
    !isOnLatestBoard(env, workingReplica, workingReplica.signerId) ||
    !getCertifyingBoard(env, workingReplica.entityId, getObservedBoards(env, workingReplica), frame)) return false;
  holdUntil(workingReplica, frame.height);
  return true;
};

const installBooks = (
  context: ApplyEntityInputContext,
  { state, link, hankoWitness }: Extract<OpenedBooks, { kind: 'opened' }>,
): void => {
  const { env, storageChanges, workingReplica } = context;
  const { entityId } = state;
  workingReplica.state = state;
  workingReplica.certifiedFrameHead = link;
  workingReplica.hankoWitness = hankoWitness;
  clearCommittedRoundEnvelope(workingReplica, link.frame);
  delete workingReplica.pendingLeaderCertificate;
  delete workingReplica.jPrefixRound;
  pruneReplicaFinalizedJHistory(workingReplica);
  workingReplica.isProposer = isEntityActiveLeader(workingReplica);
  workingReplica.lastConsensusProgressAt = env.state.timestamp;
  storageChanges.push(
    { family: 'entity', entityId },
    ...[...state.accounts.keys()].map(counterpartyId => ({ family: 'account' as const, entityId, counterpartyId })),
    ...[...state.orderbookExt?.books.keys() ?? []].map(pairId => ({ family: 'book' as const, entityId, pairId })),
  );
  context.booksInstalled = true;
};

/** The seats that reported no frame above this seat's own. A higher claim that nothing proves is no answer. */
const getHeardSeats = ({ memberSync, state }: EntityReplica): Set<string> =>
  new Set([...memberSync?.answers ?? []].flatMap(([seat, height]) => height <= state.height ? [seat] : []));

/** Let the seat sign again when nothing it should know is missing. It then asks once more, for the open height. */
const endHold = async (context: ApplyEntityInputContext, waited: boolean): Promise<boolean> => {
  const { env, entityOutbox, workingReplica } = context;
  const { memberSync: sync, state } = workingReplica;
  if (!sync || state.height < sync.signsFrom) return false;
  const others = getOtherSeats(env, workingReplica);
  const heard = getHeardSeats(workingReplica);
  if (!others.every(seat => heard.has(seat)) && !(waited && canSignTogether(env, workingReplica, heard))) return false;
  delete workingReplica.memberSync;
  workingReplica.lastConsensusProgressAt = env.state.timestamp;
  askSeats(context, others);
  await runLocalPostCommitHooks(env, workingReplica, entityOutbox);
  entityLog.info('member_sync.done', { height: state.height, heard: heard.size, seats: others.length });
  return true;
};

/** The seat's own wake, every ten seconds while it is held. A seat that is not held yet starts its hold with it. */
const wakeHeldSeat = async (context: ApplyEntityInputContext): Promise<ApplyEntityInputResult> => {
  const { env, workingReplica } = context;
  const { memberSync: sync, state } = workingReplica;
  const now = env.state.timestamp;
  const missedWakes = sync?.wokeAt !== undefined && now - sync.wokeAt >= SERIES_GAP_MS;
  const waited = sync?.askedAt !== undefined && now - sync.askedAt >= ANSWER_WAIT_MS;
  if (!missedWakes && await endHold(context, waited)) return commitEntityConsensusInput(context);
  const others = getOtherSeats(env, workingReplica);
  if (sync?.askedAt !== undefined && !missedWakes) {
    workingReplica.memberSync = { ...sync, wokeAt: now };
    // A seat that is behind also asks those that answered: its own watcher may prove their books now.
    const heard = state.height < sync.signsFrom ? new Set<string>() : getHeardSeats(workingReplica);
    askSeats(context, others.filter(seat => !heard.has(seat)));
    return commitEntityConsensusInput(context);
  }
  // With nobody to ask, the question stays open. A restored Runtime runs no due wake before its watchers have read
  // the chain (isJCatchupFenced), so the next one knows every seat that the chain names.
  workingReplica.memberSync = {
    signsFrom: sync?.signsFrom ?? state.height,
    ...(others.length > 0 ? { askedAt: now, wokeAt: now } : {}),
    answers: new Map(),
  };
  askSeats(context, others);
  return commitEntityConsensusInput(context);
};

const askForMissedFrames = async (context: ApplyEntityInputContext, seat: string): Promise<ApplyEntityInputResult> => {
  const { env, workingReplica } = context;
  if (seat === normalizeEntityRef(workingReplica.signerId)) return wakeHeldSeat(context);
  const now = env.state.timestamp;
  const { memberSync: sync } = workingReplica;
  // A seat that has not asked yet asks every seat now. Later connections do not start its minute again.
  const isFirst = sync !== undefined && sync.askedAt === undefined;
  if (isFirst) workingReplica.memberSync = { signsFrom: sync.signsFrom, askedAt: now, wokeAt: now, answers: new Map() };
  sendCertifiedFrame(context, seat);
  sendOpenHeight(context, seat);
  askSeats(context, isFirst ? getOtherSeats(env, workingReplica) : [seat]);
  return commitEntityConsensusInput(context);
};

const takeAnswer = async (
  context: ApplyEntityInputContext,
  seat: string,
  { askedAt, height, frame, books }: SyncedMessage,
): Promise<ApplyEntityInputResult> => {
  const { booksCodec, env, workingReplica } = context;
  if (!isOnLatestBoard(env, workingReplica, workingReplica.signerId)) return noopEntityConsensusInput(context, 'BOARD_SYNC_SEAT_REPLACED');
  const held = workingReplica.memberSync !== undefined;
  if (frame && frame.height > workingReplica.state.height) {
    const board = getCertifyingBoard(env, workingReplica.entityId, getObservedBoards(env, workingReplica), frame);
    if (board) {
      let opened: OpenedBooks | undefined;
      try {
        if (books && booksCodec) opened = openBoardBooks(env, booksCodec, workingReplica, board, frame, books);
      } catch (error) {
        // Nothing of them stays, but the frame is proven: this seat needs the books of another member.
        entityLog.warn('member_sync.books_refused', { seat, error: error instanceof Error ? error.message : String(error) });
      }
      if (opened?.kind === 'opened') installBooks(context, opened);
      else holdUntil(workingReplica, frame.height);
    } else if (!held) {
      return rejectEntityConsensusInput(context, 'BOARD_SYNC_FRAME_UNPROVEN');
    }
  }
  const { memberSync: sync } = workingReplica;
  if (sync) {
    if (askedAt !== sync.askedAt) return commitEntityConsensusInput(context);
    workingReplica.memberSync = { ...sync, answers: new Map([...sync.answers, [seat, height]]) };
    await endHold(context, false);
  } else if (context.booksInstalled) {
    await runLocalPostCommitHooks(env, workingReplica, context.entityOutbox);
  } else {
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
  if (!ordersAll && !getOtherSeats(env, workingReplica).includes(seat)) {
    return noopEntityConsensusInput(context, 'BOARD_SYNC_SEAT_UNKNOWN');
  }
  if (message.kind === 'synced') return takeAnswer(context, seat, message);
  if ('ask' in message) return askForMissedFrames(context, seat);
  await answerSeat(context, seat, message);
  return commitEntityConsensusInput(context);
};

export const handleMemberSync = async (context: ApplyEntityInputContext): Promise<ApplyEntityInputResult | null> => {
  const message = context.entityInput.bftMessage;
  return message?.kind === 'sync' || message?.kind === 'synced' ? applySync(context, message) : null;
};
