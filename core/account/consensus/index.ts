/**
 * Bilateral account consensus: two entities agree on a frame chain for one
 * off-chain account, then bubble committed effects back to the entity runtime.
 */
import { reuseCertifiedDisputeHanko } from './dispute/proof-views';
import type {
  AccountReplica,
  AccountTxBatch,
  AccountFrame,
  AccountInput,
  AccountOutput,
  AccountTx,
} from '../../types/account';
import type { CrossJurisdictionOpeningRefusal } from '../../types/cross-jurisdiction';
import type { AccountConsensusContext } from './context';
import { cloneIsolatedAccountFrame } from '../../protocol/state/account-input-clone';
import {
  accountTransitionView,
  beginAccountTransition,
  commitAccountTransition,
  discardUncommittedTransition,
  publishAccountOverlay,
} from '../state/candidate-overlay';
import { HEAVY_LOGS } from '../../support/debug-flags';
import { applyAccountTx } from '../tx/apply';
import type { AccountDraftReplica } from '../state/account-state-draft';
import type { AccountTxRejection } from '../tx/apply-types';
import { accountTxFailureMessage, isLocallySentHtlcFailure } from '../tx/apply-result';
import { createStructuredLogger, shortId } from '../../support/logger';
import {
  assertNoUnilateralSettlementMutation,
  buildAccountProofBodyFromJurisdictions,
  captureSettlementVector,
} from './helpers';
import { applyAccountEnqueue } from '../input/local-tx-admission';
import { AccountInputEvidenceError } from '../input/input-rejection';
import { getAccountInputEnvelopeError } from '../input';
import type {
  AccountFailedHtlcLock,
  AccountWithdrawal,
  HandleAccountInputApplied,
  HandleAccountInputRejected,
  HandleAccountInputResult,
} from './types';
import { getMinimumSafeSettlementNonce } from '../../protocol/settlement/operations';
import { computeAccountStateSectionHashes } from '../commitment/state-root';
import {
  isCrossJOpeningAccountTx,
  isIncomingCreditGatedAccountTx,
  type AccountInputSecurityContext,
} from './dispute/deadline-policy';
import { accountInputProposal } from './flush';
import { type AccountAckInput, outboundEnvelope, retainOutboundAck } from './outbound-ack';
import { handleBoardHankoRefresh } from './incoming/board-hanko-refresh';
import { handleAccountAck } from './incoming/ack-commit';
import {
  beatsDisputeProof,
  draftDisputeHanko,
  getDisputeHankoRequirementError,
  ownDisputeProofRank,
  peerDisputeProofRank,
  replaceLocalDisputeDraft,
  storeCounterpartyDisputeHanko,
  type ValidatedCounterpartyDisputeHanko,
  validateCounterpartyDisputeHanko,
} from './dispute/hanko';
import {
  handleReplayOrObsoleteAccountInput,
  requireAccountInputHeight,
  requireDisputeHankoShape,
} from './incoming/replay';
import { restoreOwnProposalProofCursors, rewindLosingProposalProofCursors } from './frame/commit-transition';
import { applySameHeightIncomingFrameRollback } from './incoming/collision';
import { preflightIncomingAccountFrame } from './incoming/preflight';
import { handsOverSettlement, refusalNonce, refuseStaleFrame, withdrawRefusedFrame } from './incoming/refused-frame';
import type { AccountInputSession, IncomingAccountFrame } from './incoming/session';
import { endedOpenings, openingWithoutRoom } from './opening-refusal';
import {
  accountInputApplied,
  disputeIncomingFrame,
  accountInputTxRejected,
  accountInputValidationRejected,
  nonEmptyLists,
  rejectAccountInputEvidenceError,
  rejectAccountInput,
} from './result';
import { timePerfPhase } from '../../support/performance/profile';
import { installCertifiedAccountFrame, queueAutoRebalance } from './frame/committed-envelope';
import { countOp } from '../../support/performance/op-counters';

export { proposeAccountFrame } from './proposal/propose';
export type { AccountInputSecurityContext };
export { computeFrameHash } from './frame/hash';

const accountLog = createStructuredLogger('account');

// Counter-based replay protection was intentionally replaced by the frame chain
// (height + prevFrameHash). Nonces remain only for on-chain proof material.

/** What the replay of a peer frame on a draft leaves to publish once the frame commits. */
type IncomingFrameReplay = {
  processEvents: string[];
  revealedSecrets: Array<{ secret: string; hashlock: string }>;
  candidateEffects: AccountOutput[];
  timedOutHashlocks: AccountFailedHtlcLock[];
};

type IncomingFrameValidation = IncomingFrameReplay & {
  clonedMachine: AccountReplica;
  proofBodyHash: string;
};

const requiredSettlementNonce = (account: AccountReplica, frame: AccountFrame): number => {
  const view = { ...account, proofHeader: { ...account.proofHeader } };
  for (const tx of frame.accountTxs) rewindLosingProposalProofCursors(view, tx);
  return getMinimumSafeSettlementNonce(view);
};

const isRefreshableStaleIncomingSettlementHanko = (
  account: AccountReplica,
  frame: AccountFrame,
  rejection: AccountTxRejection | undefined,
): boolean => {
  if (
    rejection?.kind !== 'settlement_hanko_nonce_mismatch' ||
    rejection.basis !== 'account' ||
    rejection.suppliedNonce >= rejection.requiredNonce ||
    rejection.requiredNonce !== requiredSettlementNonce(account, frame)
  ) {
    return false;
  }

  const workspace = account.state.settlementWorkspace;
  if (!workspace || workspace.nonceAtSign !== undefined) return false;
  const matchingHankos = frame.accountTxs.filter(
    tx =>
      tx.type === 'settle_transition' &&
      tx.data.kind === 'hanko' &&
      tx.data.settlementNonce === rejection.suppliedNonce &&
      tx.data.revision === workspace.revision &&
      tx.data.workspaceHash.toLowerCase() === workspace.workspaceHash.toLowerCase(),
  );
  return matchingHankos.length === 1;
};

/** Checks one transaction of a peer frame on a draft. Our own cursors are the same after it. */
const applyIncomingFrameTx = async (
  { context, securityContext }: AccountInputSession,
  { frame, proposerIsLeft }: IncomingAccountFrame,
  draft: AccountDraftReplica,
  accountTx: AccountTx,
): ReturnType<typeof applyAccountTx> => {
  const savedProofCursors = rewindLosingProposalProofCursors(draft, accountTx);
  try {
    return await applyAccountTx(
      draft,
      accountTx,
      proposerIsLeft,
      frame.timestamp,
      frame.jHeight,
      {
        consensusContext: context,
        counterpartyCertifiedBoardHash: securityContext.counterpartyCertifiedBoard?.boardHash,
        htlcEnforcementClock: {
          timestamp: securityContext.entityTimestamp,
          jHeight: securityContext.finalizedJHeight,
        },
      },
    );
  } finally {
    restoreOwnProposalProofCursors(draft, savedProofCursors);
  }
};

const replayIncomingFrameOnClone = async (
  session: AccountInputSession,
  incoming: IncomingAccountFrame,
  clonedMachine: AccountDraftReplica,
): Promise<IncomingFrameReplay | HandleAccountInputRejected> => {
  const replay: IncomingFrameReplay = {
    processEvents: [],
    revealedSecrets: [],
    candidateEffects: [],
    timedOutHashlocks: [],
  };
  for (const accountTx of incoming.frame.accountTxs) {
    const beforeSettlement = captureSettlementVector(clonedMachine);
    const result = await applyIncomingFrameTx(session, incoming, clonedMachine, accountTx);
    if (!result.ok) {
      return accountInputTxRejected(
        result.rejection,
        session.events,
        `Frame application failed: ${accountTxFailureMessage(result)}`,
      );
    }
    assertNoUnilateralSettlementMutation(clonedMachine, beforeSettlement, accountTx, 'receiver/validate');
    if (HEAVY_LOGS) {
      accountLog.debug('receiver.tx.processed', { type: accountTx.type, success: true });
    }
    replay.processEvents.push(...result.events);
    replay.candidateEffects.push(...(result.candidateEffects ?? []));
    // Entity reads swap outcomes from the committed frame itself.
    if (result.outcome === 'htlc_secret') {
      replay.revealedSecrets.push({ secret: result.secret, hashlock: result.hashlock });
    } else if (result.outcome === 'htlc_error' && isLocallySentHtlcFailure(clonedMachine, result)) {
      replay.timedOutHashlocks.push({ hashlock: result.hashlock, reason: result.reason ?? 'unknown' });
    }
  }
  return replay;
};

const validateIncomingCommittedState = (
  account: AccountReplica,
  accountStateRoot: string,
  receivedFrame: AccountFrame,
  events: string[],
): HandleAccountInputRejected | undefined => {
  if (accountStateRoot === receivedFrame.accountStateRoot) return undefined;
  accountLog.warn('frame.state_root_mismatch', {
    height: receivedFrame.height,
    txs: receivedFrame.accountTxs.map(tx => tx.type),
    localAccountStateRoot: accountStateRoot,
    receivedAccountStateRoot: receivedFrame.accountStateRoot,
    localAccountStateSectionHashes: computeAccountStateSectionHashes(account.state),
    lastFinalizedJHeight: account.state.lastFinalizedJHeight,
    pendingJClaims: account.state.pendingJClaims,
  });
  return accountInputValidationRejected('Bilateral account state root mismatch', events);
};

const logAcceptedIncomingFrame = (input: AccountInput, frame: AccountFrame): void => {
  accountLog.debug('frame.accept', {
    height: frame.height,
    from: shortId(input.fromEntityId),
    txs: frame.accountTxs.map(tx => tx.type),
  });
};

const getIncomingFrameDisputeHankoError = (
  account: AccountReplica,
  localProofBodyHash: string,
  dispute: ValidatedCounterpartyDisputeHanko | undefined,
): string | undefined => {
  // The peer holds our Hanko on the pending frame that this one replaces, and on
  // every older state. Equal proof bodies are no excuse: LEFT could copy our
  // reveal with a proof no higher than the old state, then dispute with that state.
  if (account.pendingFrame && !(dispute && beatsDisputeProof(dispute, ownDisputeProofRank(account)))) {
    return `DISPUTE_HANKO_REQUIRED_TO_REPLACE_PENDING_FRAME: localNonce=${String(account.currentDisputeProofNonce)}`;
  }
  return getDisputeHankoRequirementError(account, localProofBodyHash, dispute);
};

/** Why our own limit on this peer's debt refuses the frame. A limit broken between two transactions counts too. */
const getLocalCreditorError = async (
  session: AccountInputSession,
  incoming: IncomingAccountFrame,
  validatedMachine: AccountReplica,
): Promise<string | undefined> => {
  const { context, account } = session;
  const { accountTxs } = incoming.frame;
  const validateCreditor = context.validateLocalCreditorRisk;
  if (!validateCreditor || !accountTxs.some(isIncomingCreditGatedAccountTx)) return undefined;
  let stepBase = account;
  for (const accountTx of accountTxs.length > 1 ? accountTxs : []) {
    const stepTransition = beginAccountTransition(stepBase);
    try {
      const result = await applyIncomingFrameTx(session, incoming, accountTransitionView(stepTransition), accountTx);
      if (!result.ok) break;
      const nextStep = commitAccountTransition(stepTransition, 'incomingCreditorStep').account;
      const stepError = isIncomingCreditGatedAccountTx(accountTx) ? validateCreditor(stepBase, nextStep) : undefined;
      if (stepError) return stepError;
      stepBase = nextStep;
    } finally {
      discardUncommittedTransition(stepTransition);
    }
  }
  return validateCreditor(account, validatedMachine);
};

/** Whether our signed refusal may answer a frame above our limit. Otherwise it is only turned away. */
const canRefuseCreditFrame = (account: AccountReplica, incoming: IncomingAccountFrame): boolean => {
  const { frame, dispute } = incoming;
  if (
    !dispute
    || account.currentHeight === 0
    || handsOverSettlement(account)
    || frame.accountTxs.some(tx => tx.type === 'settle_transition' && tx.data.kind === 'hanko')
    || frame.accountTxs.some(isCrossJOpeningAccountTx)
  ) return false;
  // Never sign a higher-nonce refusal proof over our own winning pending frame
  // when a colliding proposal lacks a strictly higher dispute proof.
  const own = ownDisputeProofRank(account);
  if (!account.pendingFrame || beatsDisputeProof(dispute, own)) return true;
  // RIGHT keeps its pending frame beside a refusal, so it can meet the refused frame again. Either
  // the refusal is our last proof and LEFT outranks the frame that we signed before it, or we have
  // signed our frame above the refusal: then the same refusal goes out again below that frame.
  const ownFrame = account.pendingAccountInput?.proposal.disputeHanko;
  if (!ownFrame) return false;
  const answer = refusalNonce(account, incoming, dispute.nonce);
  return ownFrame.proofNonce > answer || (
    own.nonce === answer
    && own.proposerIsLeft === dispute.proposerIsLeft
    && beatsDisputeProof(dispute, { nonce: ownFrame.proofNonce, proposerIsLeft: ownFrame.proposerIsLeft })
  );
};

async function validateIncomingFrameOnDraft(
  session: AccountInputSession,
  incoming: IncomingAccountFrame,
): Promise<IncomingFrameValidation | HandleAccountInputApplied | HandleAccountInputRejected> {
  const { context, account, events } = session;
  const { frame: receivedFrame, dispute } = incoming;
  // Frame body hash was already verified against the signed stateHash in preflight.
  const transition = timePerfPhase(
    'account.receive.beginOverlay',
    () => beginAccountTransition(account),
  );
  const clonedMachine = accountTransitionView(transition);
  try {
    accountLog.debug('frame.receiver_validate', {
      height: receivedFrame.height,
      txs: receivedFrame.accountTxs.map(tx => tx.type),
    });
    const replay = await timePerfPhase(
      'account.receive.replayTxs',
      () => replayIncomingFrameOnClone(session, incoming, clonedMachine),
    );
    if ('ok' in replay) return replay;
    // Preparing consumes only the ephemeral owner; it does not publish into the
    // Entity Account index. Hash the prepared persistent roots, never a draft
    // view whose collections intentionally expose no commitment authority.
    const committed = timePerfPhase(
      'account.receive.prepareOverlay',
      () => commitAccountTransition(transition, 'incomingValidation'),
    );
    const validatedMachine = committed.account;
    const stateMismatch = validateIncomingCommittedState(
      validatedMachine,
      committed.accountStateRoot,
      receivedFrame,
      events,
    );
    if (stateMismatch) return stateMismatch;
    const { proofBodyHash } = timePerfPhase(
      'account.receive.proofBody',
      () => buildAccountProofBodyFromJurisdictions(context, validatedMachine),
    );
    const creditorError = await getLocalCreditorError(session, incoming, validatedMachine);
    if (creditorError && canRefuseCreditFrame(account, incoming)) {
      // Check counterparty proof binding without requiring it to supersede our own
      // earlier refusal draft, so exact redeliveries repeat the refusal idempotently.
      const peerProofError = getDisputeHankoRequirementError(account, proofBodyHash, dispute, false);
      return peerProofError
        ? accountInputValidationRejected(peerProofError, events)
        : refuseStaleFrame(session, incoming, creditorError);
    }
    const frameHankoError = getIncomingFrameDisputeHankoError(validatedMachine, proofBodyHash, dispute);
    if (frameHankoError) return accountInputValidationRejected(frameHankoError, events);
    if (creditorError) return rejectAccountInput('ACCOUNT_INPUT_LOCAL_CREDIT_POLICY_REJECTED', creditorError, events);
    logAcceptedIncomingFrame(session.input, receivedFrame);
    return { ...replay, clonedMachine: validatedMachine, proofBodyHash };
  } finally {
    discardUncommittedTransition(transition);
  }
}

async function commitIncomingFrameOnRealState(
  session: AccountInputSession,
  { frame: receivedFrame, frameHanko, proposerIsLeft, dispute }: IncomingAccountFrame,
  validation: IncomingFrameValidation,
): Promise<void> {
  const { account, input, events } = session;
  // The prepared overlay owns financial state and commit effects; coordination
  // fields stay on the live envelope. RIGHT collision rollback therefore may
  // restore its losing proposal to the live mempool first and then publish the
  // already-validated winning transition without executing its AccountTxs a
  // second time.
  publishAccountOverlay(account, validation.clonedMachine);
  if (account.state !== validation.clonedMachine.state) {
    throw new Error('ACCOUNT_OVERLAY_PUBLISH_STATE_IDENTITY_MISMATCH');
  }
  session.timedOutHashlocks.push(...validation.timedOutHashlocks);
  session.candidateEffects.push(...validation.candidateEffects);

  accountLog.debug('frame.commit.complete', {
    side: 'receiver',
    counterparty: shortId(input.fromEntityId),
    height: receivedFrame.height,
    tokens: account.state.deltas.size,
  });
  if (!frameHanko) throw new Error('ACCEPTED_ACCOUNT_FRAME_HANKO_MISSING');
  installCertifiedAccountFrame(session, receivedFrame, {
    proposerIsLeft,
    committedViaNewFrame: true,
    counterpartyHanko: frameHanko,
    usedPreviousBoard: false,
    dispute,
  });
  events.push(...validation.processEvents);
  events.push(`🤝 Accepted frame ${receivedFrame.height} from Entity ${input.fromEntityId.slice(-4)}`);
  queueAutoRebalance(session, 'frame');
}

/**
 * Signs the committed peer frame, and the dispute proof of its state unless our certified one still
 * stands. Entity consensus owns the only Account-output flush point. Do not propose here: later
 * AccountInputs, matching, HTLC hooks, and cross-j hooks in the same Entity frame may enqueue more
 * work for this account. The final proposableAccounts pass emits either ACK+proposal or the
 * mandatory ACK.
 */
const acknowledgeIncomingFrame = (
  { account, input, events }: AccountInputSession,
  { frame: receivedFrame, proposerIsLeft }: IncomingAccountFrame,
  { proofBodyHash, revealedSecrets }: IncomingFrameValidation,
): HandleAccountInputApplied => {
  const jNonce = Number(account.state.jNonce ?? 0);
  const local = ownDisputeProofRank(account);
  const peer = peerDisputeProofRank(account);
  // Our certified proof of this state goes out again: the frame brought no newer one, or we signed a
  // stronger one ourselves when we refused an earlier frame.
  const certified = local.nonce < peer.nonce
    ? undefined
    : reuseCertifiedDisputeHanko(account, proofBodyHash, proposerIsLeft, jNonce);
  // INVARIANT: an ACK signs exactly the proof that it accepts: same nonce, same proposer side, same
  // ProofBody. A raised nonce would give the proposer a proof newer than the one we hold, and it could
  // answer our dispute start with it. Never two bodies at one rank: `getDisputeHankoRequirementError` has
  // already refused another body at a rank that either side signed. RIGHT may have signed its own losing
  // frame at this nonce, but as RIGHT, and the chain puts the proof of LEFT above that one.
  const acceptsPeerProof =
    proofBodyHash.toLowerCase() === account.counterpartyDisputeProofBodyHash?.toLowerCase() &&
    peer.proposerIsLeft === proposerIsLeft &&
    peer.nonce > jNonce &&
    !beatsDisputeProof(local, peer);
  const disputeHanko = certified ?? draftDisputeHanko(
    account.state, proofBodyHash, acceptsPeerProof ? peer.nonce : getMinimumSafeSettlementNonce(account), proposerIsLeft,
  );
  if (!certified) {
    replaceLocalDisputeDraft(account, disputeHanko);
    // Our own frame that lost to this one may have used a higher nonce already.
    account.proofHeader.nextProofNonce = Math.max(account.proofHeader.nextProofNonce, disputeHanko.proofNonce + 1);
  }
  const { height, stateHash } = receivedFrame;
  const response: AccountAckInput = {
    kind: 'ack',
    ...outboundEnvelope(account, input.fromEntityId),
    ack: { height, frameHash: stateHash, disputeHanko },
  };
  // Install the reusable ACK before the final Entity flush. The flush may
  // combine it with a successor proposal, while retries retain these exact
  // ACK bytes independently of that successor.
  retainOutboundAck(account, input.fromEntityId, response);
  const peerTag = `account:${input.fromEntityId.slice(-8)}`;
  return accountInputApplied({
    response,
    events,
    revealedSecrets,
    hashesToSign: [
      { hash: stateHash, type: 'accountFrame', context: `${peerTag}:ack:${height}` },
      ...(certified ? [] : [{ hash: disputeHanko.hash, type: 'dispute' as const, context: `${peerTag}:ack-dispute` }]),
    ],
  });
};

/** Why an opening that the replay did not accept is refused, or undefined for a frame without one. */
const openingRefusalAfterReplay = (
  receivedFrame: AccountFrame,
  { rejection }: HandleAccountInputRejected,
): CrossJurisdictionOpeningRefusal | undefined => {
  const lock = receivedFrame.accountTxs.find(isCrossJOpeningAccountTx);
  if (!lock) return undefined;
  if (rejection.kind === 'tx' && rejection.tx.kind === 'exposure_capacity') return openingWithoutRoom(lock.data.leg);
  return rejection.kind === 'input' && rejection.code === 'ACCOUNT_INPUT_LOCAL_CREDIT_POLICY_REJECTED'
    ? 'above-limit' : 'invalid';
};

/** The answer to a signed frame that does not replay here: a refusal, a retry, or a dispute. */
const answerFailedReplay = (
  session: AccountInputSession,
  incoming: IncomingAccountFrame,
  result: HandleAccountInputRejected,
): HandleAccountInputResult => {
  const { account } = session;
  const { frame } = incoming;
  const { rejection } = result;
  const refusal = openingRefusalAfterReplay(frame, result);
  if (refusal) {
    return refuseStaleFrame(session, incoming, refusal, endedOpenings(frame.accountTxs, refusal), rejection.message);
  }
  if (rejection.kind === 'input') return result;
  const txRejection = rejection.kind === 'tx' ? rejection.tx : undefined;
  if (isRefreshableStaleIncomingSettlementHanko(account, frame, txRejection)) {
    accountLog.warn('frame.stale_settlement_hanko_rejected', { height: frame.height, error: rejection.message });
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_FRAME_STALE_SETTLEMENT_HANKO',
      rejection.message || 'Stale settlement Hanko rejected',
    );
  }
  // The settlement already moved the chain nonce, so a dispute with our stored
  // proof would revert the whole batch. Dropping the frame costs nothing: the
  // peer only withholds a claim that its next honest frame can still carry.
  if (txRejection?.kind === 'settlement_signed_account_frozen' && txRejection.txType === 'j_event_claim') {
    throw new AccountInputEvidenceError('ACCOUNT_INPUT_FRAME_J_CLAIM_SKIPS_SETTLEMENT', rejection.message);
  }
  return disputeIncomingFrame(
    session, incoming, rejection.message || 'Signed account frame failed deterministic replay',
  );
};

/** The answer to the peer's frame, or undefined when the input carries none, or none that needs an answer. */
async function handleIncomingAccountFrame(
  session: AccountInputSession,
): Promise<HandleAccountInputResult | undefined> {
  const { account, input, securityContext } = session;
  const proposal = accountInputProposal(input);
  if (!proposal) return undefined;
  const incoming: IncomingAccountFrame = {
    frame: proposal.frame,
    frameHanko: proposal.frameHanko,
    proposerIsLeft: input.fromEntityId.toLowerCase() === account.state.leftEntity.toLowerCase(),
    dispute: await validateCounterpartyDisputeHanko(
      account, input, proposal.disputeHanko, 'ACCOUNT_PROPOSAL', securityContext, false,
    ),
  };
  const preflight = await preflightIncomingAccountFrame(session, incoming);
  switch (preflight.kind) {
    case 'ignore': return undefined;
    case 'dispute': return preflight.result;
    case 'stale': return refuseStaleFrame(session, incoming, preflight.reason);
    case 'refuse_opening':
      return refuseStaleFrame(
        session, incoming, preflight.reason, endedOpenings(proposal.frame.accountTxs, preflight.reason),
      );
    case 'continue': break;
  }
  const validation = await validateIncomingFrameOnDraft(session, incoming);
  if ('ok' in validation) return validation.ok ? validation : answerFailedReplay(session, incoming, validation);
  if (preflight.rollbackPendingFrame) {
    applySameHeightIncomingFrameRollback(session, incoming);
    countOp('account.collision.validatedOverlayReused');
  }
  await commitIncomingFrameOnRealState(session, incoming, validation);
  return acknowledgeIncomingFrame(session, incoming, validation);
}

/** The end of our refused frame stands, whatever becomes of the peer's own frame. That one may end openings too. */
const withdrawnBefore = (withdrawal: AccountWithdrawal | undefined, result: HandleAccountInputResult): AccountWithdrawal =>
  withdrawal ? {
    ...withdrawal,
    ...nonEmptyLists({
      endedOpenings: [...withdrawal.endedOpenings ?? [], ...result.endedOpenings ?? []],
      failedLendingDisbursements: [...withdrawal.failedLendingDisbursements ?? [], ...result.failedLendingDisbursements ?? []],
      refusedTransactions: [...withdrawal.refusedTransactions ?? [], ...result.refusedTransactions ?? []],
    }),
  } : {};

const finishAccountInput = (
  session: AccountInputSession,
  result: HandleAccountInputResult,
): HandleAccountInputResult => {
  if (!result.ok && result.disposition === 'dispute') {
    // The Account leaf hashes this evidence, so the stage that owns the Account
    // writes it. A later Entity write was lost on a worker Hub: its root then
    // differed from the same frame replayed without workers.
    const { reason, signedFrame } = result.disputeRequired;
    if (signedFrame) {
      session.account.shadow.rejectedFrameEvidence = {
        reason,
        frame: cloneIsolatedAccountFrame(signedFrame.frame),
        frameHanko: signedFrame.frameHanko,
      };
    }
  }
  return {
    ...result,
    // A certified ACK commits before its bundled successor is replayed. A
    // disputable successor cannot erase that prefix's history or money effects.
    ...nonEmptyLists({
      committedFrames: session.committedFrames,
      timedOutHashlocks: session.timedOutHashlocks,
      candidateEffects: session.candidateEffects,
    }),
    ...withdrawnBefore(session.withdrawal, result),
  };
};

const handleStandaloneDispute = async (
  session: AccountInputSession,
  input: Extract<AccountInput, { kind: 'dispute' }>,
): Promise<HandleAccountInputApplied> => {
  const { context, account, securityContext, events } = session;
  const dispute = await validateCounterpartyDisputeHanko(
    account, input, input.disputeHanko, 'ACCOUNT_DISPUTE', securityContext, false,
  );
  // The transport may repeat or reorder an honest refusal. A proof we hold, one
  // below it, or one not above our pending frame changes nothing and is no fault.
  if (dispute && (
    !beatsDisputeProof(dispute, peerDisputeProofRank(account))
    || (account.pendingFrame && dispute.nonce <= ownDisputeProofRank(account).nonce)
  )) return accountInputApplied({ events });
  const withdrawal = dispute && withdrawRefusedFrame(session, dispute, false);
  if (withdrawal) return accountInputApplied({ events, ...withdrawal });
  // Our pending frame and a signed settlement both hold nonces chosen above the
  // peer proof stored at that moment. Counterexample: we propose a settlement
  // Hanko at N+1, the peer replaces its proof N with N+2 here, then sends a
  // valid ACK. The frame no longer replays, so it could never commit, and the
  // signed settlement nonce is already behind the peer's exit proof.
  //
  // Otherwise the proof is held against the committed state, not our last proof: that one may belong to
  // a frame the peer refused, and its proof of a dropped state must not become our exit.
  const hankoError = account.pendingFrame || account.state.settlementWorkspace?.nonceAtSign !== undefined
    ? 'ACCOUNT_DISPUTE:DISPUTE_HANKO_WHILE_NONCE_RESERVED'
    : getDisputeHankoRequirementError(
      account, buildAccountProofBodyFromJurisdictions(context, account).proofBodyHash, dispute,
    );
  if (hankoError) throw new AccountInputEvidenceError('ACCOUNT_INPUT_DISPUTE_HANKO_INVALID', hankoError);
  storeCounterpartyDisputeHanko(account, dispute);
  return accountInputApplied({ events });
};

/**
 * Bilateral Account input composition root. Protocol-specific validation and
 * mutation remain in the phase handlers above.
 */
const resolveAccountInputSecurityContext = (
  context: AccountConsensusContext,
  account: AccountReplica,
  provided: AccountInputSecurityContext | undefined,
): AccountInputSecurityContext =>
  ({
    ...(provided ?? {
      entityTimestamp: context.runtimeTimestamp,
      owningEntityIsHub: false,
      // Account never reaches upward into Entity replicas. Normal Entity
      // routing supplies the current certified height explicitly.
      finalizedJHeight: account.state.lastFinalizedJHeight ?? 0,
    }),
    verifyHanko: context.verifyHanko,
  });

export async function applyAccountInput(
  context: AccountConsensusContext,
  account: AccountReplica,
  input: AccountInput | AccountTxBatch,
  providedSecurityContext?: AccountInputSecurityContext,
): Promise<HandleAccountInputResult> {
  const authorityScope = context.accountAuthorityExecutionScope;
  if (authorityScope !== undefined) {
    // Prepared worker results already install their post-state on the replica;
    // consuming one must not execute its transition again below.
    return authorityScope.executeAccountInput({
      account,
      input,
      entityTimestamp: providedSecurityContext?.entityTimestamp
        ?? context.entityClock?.timestamp
        ?? context.runtimeTimestamp,
      finalizedJHeight: providedSecurityContext?.finalizedJHeight
        ?? context.entityClock?.finalizedJHeight
        ?? account.state.lastFinalizedJHeight ?? 0,
    });
  }
  if (input.kind === 'enqueue') {
    return applyAccountEnqueue(account, input);
  }
  const envelopeError = getAccountInputEnvelopeError(account.state, input);
  if (envelopeError) {
    return rejectAccountInput(envelopeError.code, envelopeError.reason, []);
  }
  return applyAccountConsensusInput(context, account, input, providedSecurityContext);
}

const runAccountInputPhases = async (session: AccountInputSession): Promise<HandleAccountInputResult> => {
  const { account, input, securityContext, events } = session;
  // A standalone dispute witness is sequenced by its signed proof nonce, not
  // by an Account frame height. Route it before frame-height normalization so
  // adversarial Account input evidence can only be accepted or rejected, never turn a
  // valid heightless protocol lane into a local-bug Runtime halt.
  if (input.kind !== 'dispute') requireAccountInputHeight(input);
  requireDisputeHankoShape(input);
  if (input.kind === 'dispute') return handleStandaloneDispute(session, input);
  const answered = await handleBoardHankoRefresh(account, input, securityContext)
    ?? await handleReplayOrObsoleteAccountInput(session);
  if (answered) return answered;
  await timePerfPhase('account.input.ackPhase', () => handleAccountAck(session));
  const answer = await timePerfPhase('account.input.proposalPhase', () => handleIncomingAccountFrame(session));
  if (answer) return answer;
  if (HEAVY_LOGS) accountLog.debug('return.no_response');
  return accountInputApplied({ events });
};

const applyAccountConsensusInput = async (
  context: AccountConsensusContext,
  account: AccountReplica,
  input: AccountInput,
  providedSecurityContext: AccountInputSecurityContext | undefined,
): Promise<HandleAccountInputResult> => {
  const session: AccountInputSession = {
    context,
    account,
    input,
    securityContext: resolveAccountInputSecurityContext(context, account, providedSecurityContext),
    events: [],
    timedOutHashlocks: [],
    committedFrames: [],
    candidateEffects: [],
  };
  let result: HandleAccountInputResult;
  try {
    result = await runAccountInputPhases(session);
  } catch (error) {
    result = rejectAccountInputEvidenceError(error, session.events);
  }
  return finishAccountInput(session, result);
};
