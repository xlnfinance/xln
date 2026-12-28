/**
 * Authenticate and structurally validate an incoming Account frame before
 * replaying any transaction. This phase never mutates live Account state.
 */

import type { AccountFrame } from '../../../types/account';
import type { CrossJurisdictionOpeningRefusal } from '../../../types/cross-jurisdiction';
import { AccountInputEvidenceError } from '../../input/input-rejection';
import { createStructuredLogger, shortHash, shortId } from '../../../support/logger';
import { HEAVY_LOGS } from '../../../support/debug-flags';
import { assertAccountFrameHash, getAccountFrameStructuralError } from '../frame/hash';
import {
  accountTxAdmissionError,
  accountTxAdmissionInputCode,
} from '../../tx/admission-policy';
import { accountInputOpeningRefusal, accountInputReferenceHeight } from '../flush';
import {
  getIncomingAccountDeadlineViolation,
  isClockRefusableAccountTx,
  isCrossJOpeningAccountTx,
  isLateOpeningAccountTx,
} from '../dispute/deadline-policy';
import { resolveSameHeightIncomingFrame } from './collision';
import { isBelowRefusal } from './refused-frame';
import { describeAccountState } from './replay';
import type { HandleAccountInputDispute } from '../types';
import { disputeIncomingFrame } from '../result';
import { timePerfPhase } from '../../../support/performance/profile';
import { verifyCounterpartyHanko } from '../dispute/hanko';
import type { AccountInputSession, IncomingAccountFrame } from './session';

const preflightLog = createStructuredLogger('account.preflight');
const STALE_ACCOUNT_FRAME_WARNING_MS = 5 * 60_000;

/** What the frame gets before anyone replays it. A frame that is wrong in itself is refused by a throw. */
export type IncomingFramePreflightResult =
  | { kind: 'continue'; rollbackPendingFrame: boolean }
  | { kind: 'ignore' }
  | { kind: 'stale'; reason: string }
  | { kind: 'refuse_opening'; reason: CrossJurisdictionOpeningRefusal }
  | { kind: 'dispute'; result: HandleAccountInputDispute };

const verifyIncomingFrameHanko = async (
  { input, securityContext }: AccountInputSession,
  { frame, frameHanko }: IncomingAccountFrame,
): Promise<void> => {
  if (!frameHanko) {
    throw new AccountInputEvidenceError('ACCOUNT_INPUT_FRAME_HANKO_INVALID', 'SECURITY: Frame must have hanko signature');
  }
  const { valid } = await timePerfPhase(
    'account.verify.frameHanko',
    () => verifyCounterpartyHanko(securityContext, frameHanko, frame.stateHash, input.fromEntityId, false),
  );
  if (!valid) {
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_FRAME_HANKO_INVALID',
      `Invalid hanko signature from ${input.fromEntityId.slice(-4)}`,
    );
  }
  preflightLog.debug('hanko.frame.verified', { height: frame.height, from: shortId(input.fromEntityId) });
};

const ignoreStaleIncomingFrame = ({ account, input, events }: AccountInputSession, frame: AccountFrame): void => {
  preflightLog.debug('frame.stale_ignored', {
    receivedHeight: frame.height,
    currentHeight: account.currentHeight ?? 0,
    receivedHash: frame.stateHash,
    currentHash: account.currentFrame.stateHash,
    from: shortId(input.fromEntityId),
  });
  events.push(`ℹ️ Ignored stale frame ${String(frame.height)} (current=${String(account.currentHeight ?? 0)})`);
};

const validateIncomingFrameProposer = (
  { account, input }: AccountInputSession,
  { proposerIsLeft, dispute }: IncomingAccountFrame,
): void => {
  if (!proposerIsLeft && input.fromEntityId.toLowerCase() !== account.state.rightEntity.toLowerCase()) {
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_FRAME_PROPOSER_INVALID',
      `Frame proposer is not an account party: ${input.fromEntityId.slice(-8)}`,
    );
  }
  // At an equal nonce the role decides on chain. LEFT naming RIGHT would replace
  // its proof in our hands with a weaker one for the same state.
  if (dispute && dispute.proposerIsLeft !== proposerIsLeft) {
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_FRAME_PROPOSER_INVALID',
      `DISPUTE_HANKO_PROPOSER_ROLE_MISMATCH: expected=${String(proposerIsLeft)} received=${String(dispute.proposerIsLeft)}`,
    );
  }
};

const validateIncomingFrameChain = (
  { account, input, securityContext }: AccountInputSession,
  receivedFrame: AccountFrame,
): void => {
  const structureError = getAccountFrameStructuralError(receivedFrame, securityContext.entityTimestamp);
  if (structureError) {
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_FRAME_STRUCTURE_INVALID',
      `Invalid frame structure: ${structureError}`,
    );
  }

  const previousTimestamp = account.currentFrame?.timestamp;
  if (previousTimestamp !== undefined && receivedFrame.timestamp < previousTimestamp) {
    preflightLog.warn('frame.timestamp_regressed_accepted', {
      accountHeight: account.currentHeight,
      entityId: input.toEntityId,
      counterpartyEntityId: input.fromEntityId,
      previousTimestamp,
      proposedTimestamp: receivedFrame.timestamp,
      regressionMs: previousTimestamp - receivedFrame.timestamp,
      entityTimestamp: securityContext.entityTimestamp,
    });
  }

  const expectedPrevHash = account.currentHeight === 0 ? 'genesis' : account.currentFrame.stateHash;
  if (receivedFrame.prevFrameHash !== expectedPrevHash) {
    preflightLog.warn('frame.prev_hash_mismatch', {
      inputFromEntityId: input.fromEntityId,
      inputToEntityId: input.toEntityId,
      inputHeight: accountInputReferenceHeight(input) ?? null,
      receivedHeight: Number(receivedFrame.height ?? 0),
      receivedFrameHash: receivedFrame.stateHash,
      receivedPrevFrameHash: receivedFrame.prevFrameHash ?? null,
      receivedTxTypes: receivedFrame.accountTxs.map(tx => tx.type),
      expectedPrevFrameHash: expectedPrevHash,
      account: describeAccountState(account),
    });
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_FRAME_CHAIN_INVALID',
      `Frame chain broken: prevFrameHash mismatch ` +
        `(expected ${expectedPrevHash.slice(0, 16)}..., ` +
        `got ${String(receivedFrame.prevFrameHash).slice(0, 16)}..., ` +
        `current=${account.currentHeight}, ` +
        `pending=${Number(account.pendingFrame?.height ?? 0)})`,
    );
  }

  const expectedHeight = account.currentHeight + 1;
  if (HEAVY_LOGS) {
    preflightLog.debug('frame.sequence_check', {
      receivedHeight: receivedFrame.height,
      currentHeight: account.currentHeight,
      expectedHeight,
    });
  }
  if (receivedFrame.height === expectedHeight) return;
  preflightLog.warn('frame.sequence_mismatch', {
    expectedHeight,
    receivedHeight: receivedFrame.height,
  });
  throw new AccountInputEvidenceError(
    'ACCOUNT_INPUT_FRAME_CHAIN_INVALID',
    `Frame sequence mismatch: expected ${expectedHeight}, got ${receivedFrame.height}`,
  );
};

const validateIncomingFrameTxAdmission = (receivedFrame: AccountFrame): void => {
  // FX-1/FX-2 incoming direction: an out-of-profile kind or an out-of-range
  // policyVersion can never become a valid frame regardless of who signed it,
  // so it is rejected as deterministic Account input evidence before any signature
  // work, replay, or state mutation. The message names the offending kind or
  // version; Rust reaches the same verdict when `AccountFrame::hash` refuses
  // the transaction its canonical form cannot express.
  for (const tx of receivedFrame.accountTxs) {
    const error = accountTxAdmissionError(tx);
    if (error) throw new AccountInputEvidenceError(accountTxAdmissionInputCode(error), error.message);
  }
  const refusable = receivedFrame.accountTxs.filter(isClockRefusableAccountTx).length;
  if (refusable > 0 && refusable < receivedFrame.accountTxs.length) {
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_FRAME_STRUCTURE_INVALID',
      `CLOCK_REFUSABLE_TX_NOT_ISOLATED: ${receivedFrame.accountTxs.map(tx => tx.type).join(',')}`,
    );
  }
};

const incomingDeadlineViolation = (
  { account, securityContext }: AccountInputSession,
  { frame, proposerIsLeft }: IncomingAccountFrame,
) => getIncomingAccountDeadlineViolation(
  account.state, frame, proposerIsLeft, securityContext, account.currentFrame?.timestamp,
);

const validateIncomingFrameDeadline = (
  session: AccountInputSession,
  incoming: IncomingAccountFrame,
): Extract<IncomingFramePreflightResult, { kind: 'stale' | 'dispute' }> | undefined => {
  const { frame: receivedFrame } = incoming;
  if (isBelowRefusal(session.account, incoming)) {
    return { kind: 'stale', reason: `ACCOUNT_FRAME_BELOW_REFUSAL: height=${receivedFrame.height}` };
  }
  const staleByMs = session.securityContext.entityTimestamp - receivedFrame.timestamp;
  const collateralPriorityRisk = staleByMs > 0 && receivedFrame.accountTxs.some(tx => tx.type === 'request_collateral');
  if (staleByMs > STALE_ACCOUNT_FRAME_WARNING_MS || collateralPriorityRisk) {
    preflightLog.warn('frame.stale_accepted', {
      height: receivedFrame.height,
      staleByMs,
      txs: receivedFrame.accountTxs.map(tx => tx.type),
      collateralPriorityRisk,
    });
  }

  const violation = incomingDeadlineViolation(session, incoming);
  if (!violation) return undefined;
  if (violation.disposition === 'stale') return { kind: 'stale', reason: violation.reason };
  if (violation.disposition === 'reject') {
    throw new AccountInputEvidenceError('ACCOUNT_INPUT_FRAME_DEADLINE_INVALID', violation.reason);
  }
  return {
    kind: 'dispute',
    result: disputeIncomingFrame(session, incoming, violation.reason, violation.evidenceSecrets),
  };
};

/** Why this opening is refused before anyone looks at its money. Once the order is over, the contents decide nothing. */
const openingRefusalBeforeReplay = (
  session: AccountInputSession,
  incoming: IncomingAccountFrame,
): CrossJurisdictionOpeningRefusal | undefined => {
  const { account, input, securityContext } = session;
  const ended = accountInputOpeningRefusal(input);
  if (ended) return ended;
  if (incoming.frame.accountTxs.some(tx => isLateOpeningAccountTx(tx, securityContext.entityTimestamp))) return 'too-late';
  return isBelowRefusal(account, incoming) || incomingDeadlineViolation(session, incoming) ? 'invalid' : undefined;
};

/** The answer to an opening before anyone looks at its money, or undefined when the money decides. */
const answerOpeningBeforeReplay = (
  session: AccountInputSession,
  incoming: IncomingAccountFrame,
): IncomingFramePreflightResult | undefined => {
  // The settlement holds the next nonces, so nobody signs on this state until it ends. The Hub keeps the opening.
  if (session.account.state.settlementWorkspace?.nonceAtSign !== undefined) return { kind: 'ignore' };
  const reason = openingRefusalBeforeReplay(session, incoming);
  return reason && { kind: 'refuse_opening', reason };
};

export const preflightIncomingAccountFrame = async (
  session: AccountInputSession,
  incoming: IncomingAccountFrame,
): Promise<IncomingFramePreflightResult> => {
  const { frame } = incoming;
  if (frame.height < Number(session.account.currentHeight ?? 0)) {
    ignoreStaleIncomingFrame(session, frame);
    return { kind: 'ignore' };
  }
  validateIncomingFrameProposer(session, incoming);
  validateIncomingFrameChain(session, frame);
  validateIncomingFrameTxAdmission(frame);
  await verifyIncomingFrameHanko(session, incoming);

  // Bind the frame body to its signed stateHash BEFORE deadline or collision
  // decisions so a mismatched body can never enter dispute evidence.
  try {
    timePerfPhase('account.receive.frameHash', () =>
      assertAccountFrameHash(frame, 'ACCOUNT_INPUT_FRAME_HASH_INVALID'),
    );
  } catch {
    preflightLog.warn('frame.hash_mismatch', { claimed: shortHash(frame.stateHash) });
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_FRAME_HASH_INVALID',
      'Frame hash verification failed - claimed stateHash is not the merkle of this body',
    );
  }

  // An opening has its own answer below: a refusal, never an error or a dispute.
  const opensOrder = frame.accountTxs.some(isCrossJOpeningAccountTx);
  const deadline = opensOrder ? undefined : validateIncomingFrameDeadline(session, incoming);
  if (deadline?.kind === 'dispute') return deadline;

  /*
   * Resolve collisions only after authenticating the peer frame. RIGHT's live
   * rollback remains deferred until deterministic clone replay also succeeds.
   */
  const winner = resolveSameHeightIncomingFrame(session, incoming);
  if (winner === 'ours') return { kind: 'ignore' };
  const early = opensOrder ? answerOpeningBeforeReplay(session, incoming) : deadline;
  return early ?? { kind: 'continue', rollbackPendingFrame: winner === 'theirs' };
};
