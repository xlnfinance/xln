import type { AccountDisputeHanko, AccountFrameProposal, AccountInput, AccountReplica } from '../../../types/account';
import type { HankoString } from '../../../types/hanko';
import { createStructuredLogger, shortId } from '../../../support/logger';
import { cloneIsolatedAccountInput } from '../../../protocol/state/account-input-clone';
import {
  accountInputAck,
  accountInputDisputeHanko,
  accountInputProposal,
  accountInputReferenceHeight,
} from '../flush';
import { reuseCertifiedDisputeHanko } from '../dispute/proof-views';
import type { HandleAccountInputApplied, HandleAccountInputResult } from '../types';
import { accountInputApplied, rejectAccountInputEvidenceError } from '../result';
import { AccountInputEvidenceError } from '../../input/input-rejection';
import { computeFrameHash } from '../frame/hash';
import { type AccountAckInput, outboundEnvelope, retainOutboundAck } from '../outbound-ack';
import { requireImmediatePredecessorAck } from './ack-commit';
import { validateCounterpartyDisputeHanko } from '../dispute/hanko';
import type { AccountInputSession } from './session';

const replayLog = createStructuredLogger('account.replay');

export const requireAccountInputHeight = (input: AccountInput): void => {
  const height = accountInputReferenceHeight(input);
  const invalid = (reason: string): AccountInputEvidenceError =>
    new AccountInputEvidenceError('ACCOUNT_INPUT_HEIGHT_INVALID', reason);
  if (height === undefined || height === null) throw invalid('Missing account input height');
  if (!Number.isSafeInteger(Number(height)) || Number(height) < 0) {
    throw invalid(`Invalid account input height: ${String(height)}`);
  }
};

export const requireDisputeHankoShape = (input: AccountInput): void => {
  const invalid = (reason: string): AccountInputEvidenceError =>
    new AccountInputEvidenceError('ACCOUNT_INPUT_HANKO_SHAPE_INVALID', reason);
  for (const disputeHanko of [
    accountInputAck(input)?.disputeHanko,
    accountInputProposal(input)?.disputeHanko,
    accountInputDisputeHanko(input),
  ]) {
    if (!disputeHanko) continue;
    if (typeof disputeHanko.hanko !== 'string') throw invalid('Invalid dispute hanko type');
    const digits = disputeHanko.hanko.replace(/^0x/i, '');
    if (digits.length === 0) throw invalid('Invalid dispute hanko (empty)');
    if (digits.length % 2 !== 0) throw invalid('Invalid dispute hanko (odd length)');
  }
};

export const describeAccountState = (
  account: AccountReplica,
): Record<string, unknown> => ({
  currentHeight: Number(account.currentHeight ?? 0),
  currentHash: account.currentFrame?.stateHash ?? null,
  currentPrev: account.currentFrame?.prevFrameHash ?? null,
  currentTimestamp: Number(account.currentFrame?.timestamp ?? 0),
  pendingHeight: Number(account.pendingFrame?.height ?? 0),
  pendingHash: account.pendingFrame?.stateHash ?? null,
  pendingPrev: account.pendingFrame?.prevFrameHash ?? null,
  pendingTimestamp: Number(account.pendingFrame?.timestamp ?? 0),
});

const sameText = (left: string | undefined, right: string | undefined): boolean =>
  typeof left === 'string'
  && typeof right === 'string'
  && left.toLowerCase() === right.toLowerCase();

/** What the repeat of the committed peer frame arrives with, and where its answer is recorded. */
type RepeatedFrameSession = Pick<AccountInputSession, 'account' | 'input' | 'securityContext' | 'events'>;

/** The hash that an ACK of ours signs, and the Hanko once the Entity frame that made it is committed. */
type AckWitness = Readonly<{ frameHash: string; frameHanko?: HankoString | undefined }>;

const requireExactFrameRetry = (
  { counterpartyFrameHanko: stored }: AccountReplica,
  { frame, frameHanko: received }: AccountFrameProposal,
): void => {
  const invalid = (
    code: 'ACCOUNT_INPUT_FRAME_HASH_INVALID' | 'ACCOUNT_INPUT_FRAME_HANKO_INVALID',
    reason: string,
  ): AccountInputEvidenceError => new AccountInputEvidenceError(code, `${reason}:height=${frame.height}`);
  // Matching a copied stateHash field is insufficient: the retry must carry
  // the exact frame bytes committed by that hash, not altered fields plus the
  // old hash. Otherwise the duplicate fast path would bypass frame validation.
  if (!sameText(computeFrameHash(frame), frame.stateHash)) {
    throw invalid('ACCOUNT_INPUT_FRAME_HASH_INVALID', 'DUPLICATE_FRAME_BYTES_CONFLICT');
  }
  if (!stored) throw invalid('ACCOUNT_INPUT_FRAME_HANKO_INVALID', 'DUPLICATE_FRAME_COUNTERPARTY_HANKO_MISSING');
  if (!received) throw invalid('ACCOUNT_INPUT_FRAME_HANKO_INVALID', 'DUPLICATE_FRAME_RETRY_HANKO_MISSING');
  // A committed-frame retry is not fresh authority. It is admissible only
  // when it repeats the peer certificate already stored for these exact bytes.
  if (received !== stored) {
    throw invalid('ACCOUNT_INPUT_FRAME_HANKO_INVALID', 'DUPLICATE_FRAME_COUNTERPARTY_HANKO_CONFLICT');
  }
};

/** Our Hanko on the committed head, checked before it goes out once more. */
const requireVerifiedAckHanko = async (
  { account, securityContext }: RepeatedFrameSession,
  { frameHash, frameHanko: hanko }: AckWitness,
  source: 'CACHED' | 'CURRENT_FRAME',
): Promise<HankoString> => {
  const { currentHeight: height, currentFrame: { stateHash }, proofHeader: { fromEntity: ownEntityId } } = account;
  if (!sameText(frameHash, stateHash)) {
    throw new Error(
      `DUPLICATE_ACK_${source}_FRAME_HASH_MISMATCH:height=${height}:cached=${String(frameHash)}:current=${stateHash}`,
    );
  }
  if (!hanko) throw new Error(`DUPLICATE_ACK_${source}_HANKO_MISSING:height=${height}`);
  if (!ownEntityId) throw new Error(`DUPLICATE_ACK_LOCAL_ENTITY_MISSING:height=${height}`);
  // Both sources are persisted evidence for an already-committed frame. They
  // may legitimately have been signed by the immediately previous board when
  // the original ACK crossed a board rotation. The verifier still binds the
  // bytes to this exact frame hash and enforces the exclusive grace deadline;
  // this mode is never used for a fresh proposal.
  const verified = await securityContext.verifyHanko(hanko, stateHash, ownEntityId, { allowPreviousBoard: true });
  if (!verified.valid || !sameText(verified.entityId ?? undefined, ownEntityId)) {
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_FRAME_HANKO_INVALID',
      `DUPLICATE_ACK_${source}_HANKO_INVALID:height=${height}`,
    );
  }
  return hanko;
};

/** Our certified proof of the state that the peer signed in that frame: its body and its side. Parity: Rust `certified_dispute`. */
const reusableCertifiedAckHanko = (account: AccountReplica): AccountDisputeHanko | undefined => {
  const { counterpartyDisputeProofBodyHash: body, counterpartyDisputeProofProposerIsLeft: proposerIsLeft } = account;
  if (!body || proposerIsLeft === undefined) return undefined;
  if (Number(account.currentDisputeProofNonce ?? 0) < Number(account.counterpartyDisputeProofNonce ?? 0)) return undefined;
  return reuseCertifiedDisputeHanko(account, body, proposerIsLeft, Number(account.state.jNonce ?? 0));
};

/** The ACK was made in this same open Entity frame. Our Hanko is attached only when that frame commits. */
const awaitsEntityCommit = (
  { currentHeight, currentFrame }: AccountReplica,
  { frameHash, frameHanko }: AckWitness,
  startHeight: number | undefined,
): boolean =>
  startHeight !== undefined
  && currentHeight > startHeight
  && !frameHanko
  && sameText(frameHash, currentFrame.stateHash);

const repeatedFrameLog = ({ account, input }: RepeatedFrameSession): Record<string, unknown> => ({
  height: account.currentHeight,
  from: shortId(input.fromEntityId),
  currentHeight: account.currentHeight,
});

/** The ACK that travels inside our pending successor, sent once more on its own. */
const resendPendingAck = async (
  session: RepeatedFrameSession,
  retained: AccountAckInput | undefined,
): Promise<HandleAccountInputApplied | undefined> => {
  const { account, input, securityContext, events } = session;
  const { currentHeight: height, pendingAccountInput: pending } = account;
  const ack = pending?.ack;
  if (!pending || !ack || Number(ack.height) !== height || !sameText(pending.toEntityId, input.fromEntityId)) {
    return undefined;
  }
  if (awaitsEntityCommit(account, ack, securityContext.entityFrameStartAccountHeight)) return accountInputApplied({ events });
  await requireVerifiedAckHanko(session, ack, 'CACHED');
  if (retained && !retained.ack.frameHanko) {
    throw new Error(`DUPLICATE_ACK_CACHED_HANKO_MISSING:height=${height}`);
  }
  if (retained && (!sameText(retained.ack.frameHash, ack.frameHash) || retained.ack.frameHanko !== ack.frameHanko)) {
    throw new Error(`DUPLICATE_ACK_CACHED_HANKO_CONFLICT:height=${height}`);
  }
  // Channel.ts invariant: one pending proposal is emitted once. A duplicate
  // committed peer proposal may recover its lost ACK, but it cannot trigger a
  // second publication of our already-pending successor. Re-emitting H+1 here
  // creates duplicate ACK cascades and destroys FIFO convergence.
  const { fromEntityId, toEntityId, domain, disputeConfig, watchSeed } = pending;
  const response = cloneIsolatedAccountInput<AccountAckInput>({
    kind: 'ack', fromEntityId, toEntityId, domain, disputeConfig, ...(watchSeed === undefined ? {} : { watchSeed }), ack,
  });
  retainOutboundAck(account, input.fromEntityId, response);
  events.push(`↩️ Re-sent ACK for duplicate committed frame ${height}`);
  replayLog.debug('input.duplicate_ack_cached_pending', repeatedFrameLog(session));
  return accountInputApplied({ response, events });
};

const resendRetainedAck = async (
  session: RepeatedFrameSession,
  retained: AccountAckInput,
): Promise<HandleAccountInputApplied> => {
  const { account, securityContext, events } = session;
  // A second wire form of the same frame, or a refusal-minted ACK for the current height,
  // arrived in the same open Entity frame.
  if (awaitsEntityCommit(account, retained.ack, securityContext.entityFrameStartLastAckHeight)) {
    return accountInputApplied({ events });
  }
  await requireVerifiedAckHanko(session, retained.ack, 'CACHED');
  events.push(`↩️ Re-sent ACK for duplicate committed frame ${account.currentHeight}`);
  replayLog.debug('input.duplicate_ack_cached', { ...repeatedFrameLog(session), hasHanko: true });
  return accountInputApplied({ response: cloneIsolatedAccountInput(retained), events });
};

const rebuildAck = async (session: RepeatedFrameSession): Promise<HandleAccountInputApplied> => {
  const { account, input, securityContext, events } = session;
  const { currentHeight: height, currentFrame: { stateHash: frameHash } } = account;
  // With a successor pending, currentFrameHanko signs that successor, not this
  // head. A peer holds our committed head and its own ACK Hanko for it, so it can
  // always send this input; it is a sender-caused reject, never local corruption.
  // The peer still receives the ACK for this head inside our pending ack_frame.
  if (account.pendingFrame) {
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_FRAME_HANKO_INVALID', `DUPLICATE_ACK_SUCCESSOR_PENDING:height=${height}`,
    );
  }
  const witness: AckWitness = { frameHash, frameHanko: account.currentFrameHanko };
  if (awaitsEntityCommit(account, witness, securityContext.entityFrameStartAccountHeight)) {
    return accountInputApplied({ events });
  }
  const frameHanko = await requireVerifiedAckHanko(session, witness, 'CURRENT_FRAME');
  const disputeHanko = reusableCertifiedAckHanko(account);
  const response: AccountAckInput = {
    kind: 'ack',
    ...outboundEnvelope(account, input.fromEntityId),
    ack: { height, frameHash, frameHanko, ...(disputeHanko ? { disputeHanko } : {}) },
  };
  retainOutboundAck(account, input.fromEntityId, response);
  events.push(`↩️ Rebuilt ACK for duplicate committed frame ${height}`);
  replayLog.warn('input.duplicate_ack_rebuilt', repeatedFrameLog(session));
  return accountInputApplied({ response, events });
};

/** The ACK for a peer frame that we have already committed, or undefined when this is another frame. */
export const buildDuplicateCommittedAckFrame = async (
  session: RepeatedFrameSession,
): Promise<HandleAccountInputResult | undefined> => {
  const { account, input, securityContext, events } = session;
  const { currentHeight: height, currentFrame, lastOutboundAckFrame: retained } = account;
  const proposal = accountInputProposal(input);
  if (!proposal || Number(proposal.frame.height ?? 0) !== height) return undefined;
  if (!sameText(proposal.frame.stateHash, currentFrame?.stateHash)) {
    replayLog.warn('input.duplicate_height_hash_mismatch', {
      height,
      receivedHash: proposal.frame.stateHash ?? null,
      currentHash: currentFrame?.stateHash ?? null,
      from: shortId(input.fromEntityId),
    });
    return undefined;
  }
  try {
    requireExactFrameRetry(account, proposal);
    await validateCounterpartyDisputeHanko(
      account, input, proposal.disputeHanko, 'ACCOUNT_PROPOSAL_REPLAY', securityContext,
    );
    const bundledAck = accountInputAck(input);
    if (bundledAck) {
      if (height <= 1 || Number(bundledAck.height) !== height - 1) {
        throw new AccountInputEvidenceError(
          'ACCOUNT_INPUT_ACK_CERTIFICATE_INVALID', 'Duplicate frame bundled ACK is not the immediate predecessor',
        );
      }
      await validateCounterpartyDisputeHanko(
        account, input, bundledAck.disputeHanko, 'ACCOUNT_ACK_REPLAY', securityContext,
      );
      await requireImmediatePredecessorAck(session, bundledAck);
    }
    const ownAck = retained && Number(retained.height) === height
      && sameText(retained.counterpartyEntityId, input.fromEntityId) ? retained.response : undefined;
    return await resendPendingAck(session, ownAck)
      ?? await (ownAck ? resendRetainedAck(session, ownAck) : rebuildAck(session));
  } catch (error) {
    return rejectAccountInputEvidenceError(error, events);
  }
};

export const handleReplayOrObsoleteAccountInput = async (
  session: AccountInputSession,
): Promise<HandleAccountInputResult | undefined> => {
  const { account, input, events } = session;
  // At-least-once delivery may retry an exact committed frame after ACK loss.
  const duplicateAck = await buildDuplicateCommittedAckFrame(session);
  if (duplicateAck) return duplicateAck;
  const frame = accountInputProposal(input)?.frame;
  // Equal height is a duplicate of the committed frame, not a stale ancestor.
  // Hash mismatch at this height must reach preflight/collision, not silent ignore.
  if (!frame || accountInputAck(input) || Number(frame.height) >= account.currentHeight) return undefined;
  replayLog.debug('input.stale_frame_ignored', {
    currentHeight: account.currentHeight,
    newFrameHeight: Number(frame.height),
    currentHash: account.currentFrame?.stateHash ?? null,
    receivedHash: frame.stateHash ?? null,
    from: shortId(input.fromEntityId),
  });
  return accountInputApplied({ events });
};
