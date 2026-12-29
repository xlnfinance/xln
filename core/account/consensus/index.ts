/**
 * Bilateral account consensus: two entities agree on a frame chain for one
 * off-chain account, then bubble committed effects back to the entity runtime.
 */
import { reuseCertifiedDisputeHanko } from './dispute/proof-views';
import type {
  AccountReplica,
  AccountDisputeHanko,
  AccountTxBatch,
  AccountFrame,
  AccountInput,
  AccountOutput,
  AccountTx,
} from '../../types/account';
import type { CrossJurisdictionOpeningRefusal } from '../../types/cross-jurisdiction';
import type { AccountConsensusContext } from './context';
import {
  cloneIsolatedAccountFrame,
  cloneIsolatedAccountInput,
  copyAccountDisputeConfig,
  copyAccountStateDomain,
} from '../../protocol/state/account-input-clone';
import {
  accountTransitionView,
  beginAccountTransition,
  commitAccountTransition,
  discardAccountTransition,
  publishAccountOverlay,
} from '../state/candidate-overlay';
import { getAccountPerspective } from '../state/perspective';
import { HEAVY_LOGS } from '../../support/debug-flags';
import { applyAccountTx } from '../tx/apply';
import type { AccountDraftReplica } from '../state/account-state-draft';
import type { AccountTxRejection, ApplyAccountTxOk } from '../tx/apply-types';
import {
  accountTxFailureMessage,
  assertNever,
  isLocallySentHtlcFailure,
} from '../tx/apply-result';
import { createStructuredLogger, shortId } from '../../support/logger';
import {
  assertNoUnilateralSettlementMutation,
  buildAccountProofBodyFromJurisdictions,
  captureSettlementVector,
  getAccountStateDomain,
  runPostFrameAutoRebalanceCheck,
} from './helpers';
import { appendAccountMempoolTxs } from '../input/mempool';
import { applyAccountEnqueue } from '../input/local-tx-admission';
import { getAccountInputEnvelopeError } from '../input';
import type {
  AccountCommittedFrame,
  AccountConsensusHashToSign,
  AccountEndedOpening,
  AccountFailedHtlcLock,
  AccountSwapOfferCreated,
  AccountWithdrawal,
  HandleAccountInputResult,
} from './types';
import { createDisputeProofHashWithNonce } from '../../protocol/dispute/proof-builder';
import { getMinimumSafeSettlementNonce } from '../../protocol/settlement/operations';
import { computeAccountStateSectionHashes } from '../commitment/state-root';
import {
  isCrossJOpeningAccountTx,
  isIncomingCreditGatedAccountTx,
  type AccountInputSecurityContext,
} from './dispute/deadline-policy';
import { accountInputAck, accountInputProposal, accountInputReferenceHeight } from './flush';
import { handleBoardHankoRefresh } from './incoming/board-hanko-refresh';
import { handleImmediatePredecessorAck, handlePendingAckFrame } from './incoming/ack-commit';
import {
  advanceCounterpartyBoardHankoRefresh,
  beatsDisputeProof,
  getDisputeHankoRequirementError,
  replaceLocalDisputeDraft,
  storeCounterpartyDisputeHanko,
  type ValidatedCounterpartyDisputeHanko,
  validateCounterpartyDisputeHanko,
} from './dispute/hanko';
import {
  classifyAccountInputReplay,
  getDisputeHankoShapeError,
  handleReplayOrObsoleteAccountInput,
  normalizeAccountInputHeight,
} from './incoming/replay';
import { restoreOwnProposalProofCursors, rewindLosingProposalProofCursors } from './frame/commit-transition';
import { applySameHeightIncomingFrameRollback, refuseUnmatchedAck } from './incoming/collision';
import { preflightIncomingAccountFrame } from './incoming/preflight';
import { handsOverSettlement, refusalNonce, refuseStaleFrame, withdrawRefusedFrame } from './incoming/refused-frame';
import { endedOpenings, openingWithoutRoom } from './opening-refusal';
import {
  accountInputApplied,
  disputeIncomingFrame,
  accountInputFailureMessage,
  accountInputTxRejected,
  accountInputValidationRejected,
  rejectAccountInputEvidenceError,
  rejectAccountInput,
} from './result';
import { timePerfPhase } from '../../support/performance/profile';
import { installCommittedAccountFrameHead } from './frame/committed-envelope';
import { countOp } from '../../support/performance/op-counters';

export { proposeAccountFrame } from './proposal/propose';
export type { AccountInputSecurityContext };
export { computeFrameHash } from './frame/hash';

const accountLog = createStructuredLogger('account');

// Counter-based replay protection was intentionally replaced by the frame chain
// (height + prevFrameHash). Nonces remain only for on-chain proof material.

type AccountRevealedSecret = { secret: string; hashlock: string };
type AccountSwapCancelRequest = { offerId: string; accountId: string };

type IncomingFrameValidation = {
  clonedMachine: AccountReplica;
  proofResult: ReturnType<typeof buildAccountProofBodyFromJurisdictions>;
  candidateEffects: AccountOutput[];
  processEvents: string[];
  revealedSecrets: AccountRevealedSecret[];
  swapOffersCreated: AccountSwapOfferCreated[];
  swapCancelRequests: AccountSwapCancelRequest[];
  swapOffersCancelled: AccountSwapCancelRequest[];
  timedOutHashlocks: AccountFailedHtlcLock[];
};

type IncomingFrameValidationResult =
  { kind: 'continue'; validation: IncomingFrameValidation } | { kind: 'return'; result: HandleAccountInputResult };

type IncomingFrameResult = { kind: 'not_applicable' } | { kind: 'return'; result: HandleAccountInputResult };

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

type IncomingFrameReplay = Omit<
  IncomingFrameValidation,
  'clonedMachine' | 'proofResult'
>;
type IncomingFrameReplayResult =
  { kind: 'continue'; replay: IncomingFrameReplay } | { kind: 'return'; result: HandleAccountInputResult };

const collectIncomingOkOutcome = (
  result: ApplyAccountTxOk,
  replay: IncomingFrameReplay,
  fromEntityId: string,
  account: AccountDraftReplica,
): void => {
  switch (result.outcome) {
    case 'applied':
      return;
    case 'htlc_secret':
      replay.revealedSecrets.push({ secret: result.secret, hashlock: result.hashlock });
      return;
    case 'htlc_error':
      if (isLocallySentHtlcFailure(account, result)) {
        replay.timedOutHashlocks.push({ hashlock: result.hashlock, reason: result.reason ?? 'unknown' });
      }
      return;
    case 'swap_offer_created':
      replay.swapOffersCreated.push(result.swapOfferCreated);
      return;
    case 'swap_cancel_requested':
      replay.swapCancelRequests.push({
        ...result.swapOfferCancelRequested,
        accountId: fromEntityId,
      });
      return;
    case 'swap_cancelled':
      replay.swapOffersCancelled.push(result.swapOfferCancelled);
      return;
    default:
      assertNever(result);
  }
};

/** Checks one transaction of a peer frame on a draft. Our own cursors are the same after it. */
const applyIncomingFrameTx = async (
  context: AccountConsensusContext,
  draft: AccountDraftReplica,
  accountTx: AccountTx,
  receivedFrame: AccountFrame,
  proposerIsLeft: boolean,
  frameJHeight: number,
  securityContext: AccountInputSecurityContext,
): ReturnType<typeof applyAccountTx> => {
  const savedProofCursors = rewindLosingProposalProofCursors(draft, accountTx);
  try {
    return await applyAccountTx(
      draft,
      accountTx,
      proposerIsLeft,
      receivedFrame.timestamp,
      frameJHeight,
      true,
      context,
      securityContext.counterpartyCertifiedBoard?.boardHash,
      {
        timestamp: securityContext.entityTimestamp,
        jHeight: securityContext.finalizedJHeight,
      },
    );
  } finally {
    restoreOwnProposalProofCursors(draft, savedProofCursors);
  }
};

const replayIncomingFrameOnClone = async (
  context: AccountConsensusContext,
  clonedMachine: AccountDraftReplica,
  input: AccountInput,
  receivedFrame: AccountFrame,
  proposerIsLeft: boolean,
  frameJHeight: number,
  events: string[],
  securityContext: AccountInputSecurityContext,
): Promise<IncomingFrameReplayResult> => {
  const replay: IncomingFrameReplay = {
    processEvents: [],
    revealedSecrets: [],
    swapOffersCreated: [],
    swapCancelRequests: [],
    swapOffersCancelled: [],
    candidateEffects: [],
    timedOutHashlocks: [],
  };
  for (const accountTx of receivedFrame.accountTxs) {
    const beforeSettlement = captureSettlementVector(clonedMachine);
    const result = await applyIncomingFrameTx(
      context, clonedMachine, accountTx, receivedFrame, proposerIsLeft, frameJHeight, securityContext,
    );
    if (!result.ok) {
      return {
        kind: 'return',
        result: accountInputTxRejected(
          result.rejection,
          events,
          `Frame application failed: ${accountTxFailureMessage(result)}`,
        ),
      };
    }
    assertNoUnilateralSettlementMutation(clonedMachine, beforeSettlement, accountTx, 'receiver/validate');
    if (HEAVY_LOGS) {
      accountLog.debug('receiver.tx.processed', { type: accountTx.type, success: true });
    }
    replay.processEvents.push(...result.events);
    replay.candidateEffects.push(...(result.candidateEffects ?? []));
    collectIncomingOkOutcome(result, replay, input.fromEntityId, clonedMachine);
  }
  return { kind: 'continue', replay };
};

const validateIncomingCommittedState = (
  account: AccountReplica,
  accountStateRoot: string,
  receivedFrame: AccountFrame,
  events: string[],
): HandleAccountInputResult | undefined => {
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
  validated: ValidatedCounterpartyDisputeHanko | undefined,
): string | undefined => {
  const own = {
    proofBodyHash: account.currentDisputeProofBodyHash,
    nonce: account.currentDisputeProofNonce,
    proposerIsLeft: account.currentDisputeProofProposerIsLeft,
  };
  // The peer holds our Hanko on the pending frame that this one replaces, and on
  // every older state. Equal proof bodies are no excuse: LEFT could copy our
  // reveal with a proof no higher than the old state, then dispute with that state.
  if (account.pendingFrame && !(validated && beatsDisputeProof(validated, { ...own, nonce: Number(own.nonce ?? 0) }))) {
    return `DISPUTE_HANKO_REQUIRED_TO_REPLACE_PENDING_FRAME: localNonce=${String(own.nonce)}`;
  }
  return getDisputeHankoRequirementError(
    localProofBodyHash,
    account.counterpartyDisputeProofBodyHash,
    account.counterpartyDisputeProofNonce,
    Number(account.state.jNonce ?? 0),
    validated,
    own,
    account.counterpartyDisputeProofProposerIsLeft,
  );
};

const evaluateIncomingPerTxCreditorRisk = async (
  context: AccountConsensusContext,
  account: AccountReplica,
  receivedFrame: AccountFrame,
  proposerIsLeft: boolean,
  frameJHeight: number,
  securityContext: AccountInputSecurityContext,
): Promise<string | undefined> => {
  const validateCreditor = context.validateLocalCreditorRisk;
  if (
    !validateCreditor
    || receivedFrame.accountTxs.length <= 1
    || !receivedFrame.accountTxs.some(isIncomingCreditGatedAccountTx)
  ) {
    return undefined;
  }
  let stepBase = account;
  for (const accountTx of receivedFrame.accountTxs) {
    const stepTransition = beginAccountTransition(stepBase);
    const stepDraft = accountTransitionView(stepTransition);
    let committed = false;
    try {
      const result = await applyIncomingFrameTx(
        context, stepDraft, accountTx, receivedFrame, proposerIsLeft, frameJHeight, securityContext,
      );
      if (!result.ok) {
        discardAccountTransition(stepTransition);
        return undefined;
      }
      const nextStep = commitAccountTransition(stepTransition, 'incomingCreditorStep').account;
      committed = true;
      if (isIncomingCreditGatedAccountTx(accountTx)) {
        const stepError = validateCreditor(stepBase, nextStep);
        if (stepError) return stepError;
      }
      stepBase = nextStep;
    } catch (error) {
      if (!committed) discardAccountTransition(stepTransition);
      throw error;
    }
  }
  return undefined;
};

type CreditorPolicyDecision =
  | { kind: 'refuse'; result: HandleAccountInputResult }
  | { kind: 'reject'; reason: string };

const evaluateIncomingLocalCreditorPolicy = (
  context: AccountConsensusContext,
  account: AccountReplica,
  validatedMachine: AccountReplica,
  input: AccountInput,
  receivedFrame: AccountFrame,
  proposerIsLeft: boolean,
  localProofBodyHash: string,
  validatedCounterpartyDisputeHanko: ValidatedCounterpartyDisputeHanko | undefined,
  events: string[],
  perTxCreditorError?: string,
): CreditorPolicyDecision | undefined => {
  if (!receivedFrame.accountTxs.some(isIncomingCreditGatedAccountTx)) return undefined;
  const creditorError = perTxCreditorError ?? context.validateLocalCreditorRisk?.(account, validatedMachine);
  if (!creditorError) return undefined;
  // Never sign a higher-nonce refusal proof over our own winning pending frame
  // when a colliding proposal lacks a strictly higher dispute proof.
  const unprovenCollision =
    Boolean(account.pendingFrame)
    && !(validatedCounterpartyDisputeHanko && beatsDisputeProof(validatedCounterpartyDisputeHanko, {
      nonce: Number(account.currentDisputeProofNonce ?? 0),
      proposerIsLeft: account.currentDisputeProofProposerIsLeft,
    }));
  // RIGHT keeps its pending frame beside a refusal, so it can meet the refused frame again. Either
  // the refusal is our last proof and LEFT outranks the frame that we signed before it, or we have
  // signed our frame above the refusal: then the same refusal goes out again below that frame.
  const ownProof = account.pendingAccountInput && accountInputProposal(account.pendingAccountInput)?.disputeHanko;
  const answer = validatedCounterpartyDisputeHanko
    && refusalNonce(account, receivedFrame, validatedCounterpartyDisputeHanko.nonce, proposerIsLeft);
  const repeatsRefusal = unprovenCollision
    && ownProof !== undefined
    && validatedCounterpartyDisputeHanko !== undefined
    && answer !== undefined
    && (ownProof.proofNonce > answer || (
      account.currentDisputeProofNonce === answer
      && account.currentDisputeProofProposerIsLeft === validatedCounterpartyDisputeHanko.proposerIsLeft
      && beatsDisputeProof(validatedCounterpartyDisputeHanko, { nonce: ownProof.proofNonce, proposerIsLeft: ownProof.proposerIsLeft })
    ));
  const canRefuseCreditFrame =
    (!unprovenCollision || repeatsRefusal)
    && account.currentHeight > 0
    && !handsOverSettlement(account)
    && validatedCounterpartyDisputeHanko !== undefined
    && !receivedFrame.accountTxs.some(tx => tx.type === 'settle_transition' && tx.data.kind === 'hanko')
    && !receivedFrame.accountTxs.some(isCrossJOpeningAccountTx);
  if (canRefuseCreditFrame) {
    // Check counterparty proof binding without requiring it to supersede our own
    // earlier refusal draft, so exact redeliveries repeat the refusal idempotently.
    const cpHankoError = getDisputeHankoRequirementError(
      localProofBodyHash,
      account.counterpartyDisputeProofBodyHash,
      account.counterpartyDisputeProofNonce,
      Number(account.state.jNonce ?? 0),
      validatedCounterpartyDisputeHanko,
      undefined,
      account.counterpartyDisputeProofProposerIsLeft,
    );
    if (cpHankoError) return { kind: 'refuse', result: accountInputValidationRejected(cpHankoError, events) };
    return {
      kind: 'refuse',
      result: refuseStaleFrame(
        context, account, input, proposerIsLeft, validatedCounterpartyDisputeHanko, creditorError, events,
      ),
    };
  }
  return { kind: 'reject', reason: creditorError };
};

const evaluateIncomingCreditorPolicyOutcome = async (
  context: AccountConsensusContext,
  account: AccountReplica,
  validatedMachine: AccountReplica,
  input: AccountInput,
  receivedFrame: AccountFrame,
  proposerIsLeft: boolean,
  frameJHeight: number,
  localProofBodyHash: string,
  validatedCounterpartyDisputeHanko: ValidatedCounterpartyDisputeHanko | undefined,
  securityContext: AccountInputSecurityContext,
  events: string[],
): Promise<CreditorPolicyDecision | undefined> => {
  const perTxCreditorError = await evaluateIncomingPerTxCreditorRisk(
    context, account, receivedFrame, proposerIsLeft, frameJHeight, securityContext,
  );
  return evaluateIncomingLocalCreditorPolicy(
    context, account, validatedMachine, input, receivedFrame,
    proposerIsLeft, localProofBodyHash, validatedCounterpartyDisputeHanko, events, perTxCreditorError,
  );
};

async function validateIncomingFrameOnDraft(
  context: AccountConsensusContext, account: AccountReplica, input: AccountInput,
  receivedFrame: AccountFrame, proposerIsLeft: boolean, frameJHeight: number,
  events: string[], validatedCounterpartyDisputeHanko: ValidatedCounterpartyDisputeHanko | undefined,
  securityContext: AccountInputSecurityContext,
): Promise<IncomingFrameValidationResult> {
  // Frame body hash was already verified against the signed stateHash in preflight.
  const transition = timePerfPhase(
    'account.receive.beginOverlay',
    () => beginAccountTransition(account),
  );
  const clonedMachine = accountTransitionView(transition);
  let sealed = false;
  try {
    accountLog.debug('frame.receiver_validate', {
      height: receivedFrame.height,
      txs: receivedFrame.accountTxs.map(tx => tx.type),
    });
    const replayResult = await timePerfPhase(
      'account.receive.replayTxs',
      () => replayIncomingFrameOnClone(
        context, clonedMachine, input, receivedFrame, proposerIsLeft, frameJHeight,
        events, securityContext,
      ),
    );
    if (replayResult.kind === 'return') {
      discardAccountTransition(transition);
      return replayResult;
    }
    // Preparing consumes only the ephemeral owner; it does not publish into the
    // Entity Account index. Hash the prepared persistent roots, never a draft
    // view whose collections intentionally expose no commitment authority.
    const committed = timePerfPhase(
      'account.receive.prepareOverlay',
      () => commitAccountTransition(transition, 'incomingValidation'),
    );
    sealed = true;
    const validatedMachine = committed.account;
    const stateMismatch = validateIncomingCommittedState(
      validatedMachine,
      committed.accountStateRoot,
      receivedFrame,
      events,
    );
    if (stateMismatch) return { kind: 'return', result: stateMismatch };
    const proofResult = timePerfPhase(
      'account.receive.proofBody',
      () => buildAccountProofBodyFromJurisdictions(context, validatedMachine),
    );
    const localProofBodyHash = proofResult.proofBodyHash;
    const creditorPolicy = await evaluateIncomingCreditorPolicyOutcome(
      context, account, validatedMachine, input, receivedFrame, proposerIsLeft, frameJHeight,
      localProofBodyHash, validatedCounterpartyDisputeHanko, securityContext, events,
    );
    if (creditorPolicy?.kind === 'refuse') return { kind: 'return', result: creditorPolicy.result };
    const frameHankoError = getIncomingFrameDisputeHankoError(
      validatedMachine,
      localProofBodyHash,
      validatedCounterpartyDisputeHanko,
    );
    if (frameHankoError) return { kind: 'return', result: accountInputValidationRejected(frameHankoError, events) };
    if (creditorPolicy?.kind === 'reject') {
      return { kind: 'return', result: rejectAccountInput('ACCOUNT_INPUT_LOCAL_CREDIT_POLICY_REJECTED', creditorPolicy.reason, events) };
    }
    logAcceptedIncomingFrame(input, receivedFrame);
    return {
      kind: 'continue',
      validation: {
        clonedMachine: committed.account,
        proofResult,
        ...replayResult.replay,
      },
    };
  } catch (error) {
    if (!sealed) discardAccountTransition(transition);
    throw error;
  }
}

async function commitIncomingFrameOnRealState(
  context: AccountConsensusContext,
  account: AccountReplica,
  input: AccountInput,
  receivedFrame: AccountFrame,
  proposerIsLeft: boolean,
  validation: IncomingFrameValidation,
  ourEntityId: string,
  validatedCounterpartyDisputeHanko: ValidatedCounterpartyDisputeHanko | undefined,
  events: string[],
  committedFrames: AccountCommittedFrame[],
  securityContext: AccountInputSecurityContext,
  timedOutHashlocks: AccountFailedHtlcLock[],
  candidateEffects: AccountOutput[],
): Promise<void> {
  const { counterparty: cpForCommitLog } = getAccountPerspective(account.state, ourEntityId);
  if (HEAVY_LOGS) {
    accountLog.debug('receiver.commit.install', {
      txs: receivedFrame.accountTxs.length,
      counterparty: shortId(cpForCommitLog),
      source: 'validated-transition',
    });
  }

  // The prepared overlay owns financial state and commit effects; coordination
  // fields stay on the live envelope. RIGHT collision rollback therefore may
  // restore its losing proposal to the live mempool first and then publish the
  // already-validated winning transition without executing its AccountTxs a
  // second time.
  publishAccountOverlay(account, validation.clonedMachine);
  if (account.state !== validation.clonedMachine.state) {
    throw new Error('ACCOUNT_OVERLAY_PUBLISH_STATE_IDENTITY_MISMATCH');
  }
  timedOutHashlocks.push(...validation.timedOutHashlocks);
  candidateEffects.push(...validation.candidateEffects);

  accountLog.debug('frame.commit.complete', {
    side: 'receiver',
    counterparty: shortId(cpForCommitLog),
    height: receivedFrame.height,
    tokens: account.state.deltas.size,
  });
  installCommittedAccountFrameHead(account, receivedFrame);
  const acceptedFrameHanko = accountInputProposal(input)?.frameHanko;
  if (!acceptedFrameHanko) throw new Error('ACCEPTED_ACCOUNT_FRAME_HANKO_MISSING');
  account.counterpartyFrameHanko = acceptedFrameHanko;
  if (accountInputProposal(input)?.disputeHanko) {
    storeCounterpartyDisputeHanko(account, validatedCounterpartyDisputeHanko);
    accountLog.debug('hanko.dispute_frame_stored', { height: receivedFrame.height, from: shortId(input.fromEntityId) });
  }
  advanceCounterpartyBoardHankoRefresh(
    account,
    securityContext.counterpartyCertifiedBoard,
    receivedFrame.height,
    receivedFrame.stateHash,
    false,
    validatedCounterpartyDisputeHanko,
  );

  // The committed Account graph is frozen at Entity commit, so history may
  // share the live head's frame object; only genesis handlers write
  // accountStateRoot in place, and never on this path.
  committedFrames.push({
    frame: account.currentFrame,
    proposerIsLeft,
    committedViaNewFrame: true,
  });
  accountLog.debug('frame.indexed', { source: 'counterpartyCommit', height: receivedFrame.height });

  events.push(...validation.processEvents);
  events.push(`🤝 Accepted frame ${receivedFrame.height} from Entity ${input.fromEntityId.slice(-4)}`);

  const postCommitAutoRebalanceTxs = runPostFrameAutoRebalanceCheck(
    account,
    ourEntityId,
    input.fromEntityId,
    receivedFrame.height,
    Math.max(receivedFrame.timestamp, securityContext.entityTimestamp),
    securityContext.owningEntityIsHub,
    candidateEffects,
    context.resolveMaxRebalanceFeeBps?.(input.fromEntityId),
  );
  if (postCommitAutoRebalanceTxs.length > 0) {
    appendAccountMempoolTxs(account, postCommitAutoRebalanceTxs, 'accountConsensus:postCommitAutoRebalance');
    events.push(`🔄 Auto-rebalance queued ${postCommitAutoRebalanceTxs.length} tx(s) after frame commit`);
  }
}

type IncomingAckFrameMaterial = {
  response: Extract<AccountInput, { kind: 'ack' }>;
  outboundAck: {
    height: number;
    counterpartyEntityId: string;
    response: Extract<AccountInput, { kind: 'ack' }>;
  };
  ackDisputeHash?: string;
  ackProofBodyHash: string;
  ackSignedNonce: number;
  ackProposerIsLeft: boolean;
  proofChanged: boolean;
};

const selectAckDisputeHanko = (
  account: AccountReplica,
  proofBodyHash: string,
  signedNonce: number,
  proofChanged: boolean,
  disputeHash: string | undefined,
  proposerIsLeft: boolean,
): AccountDisputeHanko | undefined => {
  if (proofChanged && disputeHash) {
    return {
      hash: disputeHash,
      proofBodyHash,
      proofNonce: signedNonce,
      proposerIsLeft,
    };
  }
  return reuseCertifiedDisputeHanko(account, proofBodyHash, proposerIsLeft, Number(account.state.jNonce ?? 0));
};

function buildIncomingAckFrameMaterial(
  account: AccountReplica,
  input: AccountInput,
  receivedFrame: AccountFrame,
  proposerIsLeft: boolean,
  ackProofResult: ReturnType<typeof buildAccountProofBodyFromJurisdictions>,
): IncomingAckFrameMaterial {
  const ackEntityId = account.proofHeader.fromEntity;
  accountLog.debug('hanko.ack.defer_to_entity_consensus', {
    entity: shortId(ackEntityId),
    height: receivedFrame.height,
  });

  const ackHankoDomain = getAccountStateDomain(account.state);
  const jNonce = Number(account.state.jNonce ?? 0);
  const local = {
    nonce: Number(account.currentDisputeProofNonce ?? 0),
    proposerIsLeft: account.currentDisputeProofProposerIsLeft === true,
  };
  const peer = {
    nonce: Number(account.counterpartyDisputeProofNonce ?? 0),
    proposerIsLeft: account.counterpartyDisputeProofProposerIsLeft === true,
  };
  const acceptedBody = ackProofResult.proofBodyHash.toLowerCase();
  // Our certified proof of this state goes out again: the frame brought no newer one, or we signed a
  // stronger one ourselves when we refused an earlier frame.
  const proofChanged =
    !account.currentDisputeProofHanko ||
    acceptedBody !== account.currentDisputeProofBodyHash?.toLowerCase() ||
    account.currentDisputeProofProposerIsLeft !== proposerIsLeft ||
    local.nonce <= jNonce ||
    local.nonce < peer.nonce;
  // INVARIANT: an ACK signs exactly the proof that it accepts: same nonce, same proposer side, same
  // ProofBody. A raised nonce would give the proposer a proof newer than the one we hold, and it could
  // answer our dispute start with it. Never two bodies at one rank: `getDisputeHankoRequirementError` has
  // already refused another body at a rank that either side signed. RIGHT may have signed its own losing
  // frame at this nonce, but as RIGHT, and the chain puts the proof of LEFT above that one.
  const acceptsPeerProof =
    acceptedBody === account.counterpartyDisputeProofBodyHash?.toLowerCase() &&
    account.counterpartyDisputeProofProposerIsLeft === proposerIsLeft &&
    peer.nonce > jNonce &&
    !beatsDisputeProof(local, peer);
  const ackSignedNonce = !proofChanged
    ? local.nonce
    : acceptsPeerProof ? peer.nonce : getMinimumSafeSettlementNonce(account);
  const ackDisputeHash = proofChanged
    ? createDisputeProofHashWithNonce(
        account.state,
        ackProofResult.proofBodyHash,
        ackHankoDomain,
        ackSignedNonce,
        proposerIsLeft,
      )
    : undefined;

  const ackDisputeHanko = selectAckDisputeHanko(
    account,
    ackProofResult.proofBodyHash,
    ackSignedNonce,
    proofChanged,
    ackDisputeHash,
    proposerIsLeft,
  );

  const response: Extract<AccountInput, { kind: 'ack' }> = {
    kind: 'ack',
    fromEntityId: account.proofHeader.fromEntity,
    toEntityId: input.fromEntityId,
    domain: copyAccountStateDomain(account.state.domain),
    disputeConfig: copyAccountDisputeConfig(account.state.disputeConfig),
    watchSeed: account.state.watchSeed,
    ack: {
      height: receivedFrame.height,
      frameHash: receivedFrame.stateHash,
      ...(ackDisputeHanko ? { disputeHanko: ackDisputeHanko } : {}),
    },
  };

  return {
    response,
    outboundAck: {
      height: receivedFrame.height,
      counterpartyEntityId: input.fromEntityId,
      response: cloneIsolatedAccountInput(response),
    },
    ...(ackDisputeHash ? { ackDisputeHash } : {}),
    ackProofBodyHash: ackProofResult.proofBodyHash,
    ackSignedNonce,
    ackProposerIsLeft: proposerIsLeft,
    proofChanged,
  };
}

function storeAckDisputeState(account: AccountReplica, material: IncomingAckFrameMaterial): void {
  if (material.proofChanged && material.ackDisputeHash) {
    replaceLocalDisputeDraft(account, {
      hash: material.ackDisputeHash,
      nonce: material.ackSignedNonce,
      proofBodyHash: material.ackProofBodyHash,
      proposerIsLeft: material.ackProposerIsLeft,
    });
  }
}

function buildIncomingFrameReturnPayload(
  input: AccountInput,
  receivedFrame: AccountFrame,
  response: Extract<AccountInput, { kind: 'ack' }>,
  validation: IncomingFrameValidation,
  ackDisputeHash: string | undefined,
  events: string[],
  timedOutHashlocks: AccountFailedHtlcLock[],
  committedFrames: AccountCommittedFrame[],
): HandleAccountInputResult {
  const hashesToSign: AccountConsensusHashToSign[] = [
    {
      hash: receivedFrame.stateHash,
      type: 'accountFrame',
      context: `account:${input.fromEntityId.slice(-8)}:ack:${receivedFrame.height}`,
    },
    ...(ackDisputeHash
      ? [
          {
            hash: ackDisputeHash,
            type: 'dispute' as const,
            context: `account:${input.fromEntityId.slice(-8)}:ack-dispute`,
          },
        ]
      : []),
  ];

  if (HEAVY_LOGS) {
    accountLog.debug('return.response', {
      height: accountInputReferenceHeight(response),
      prevHanko: Boolean(accountInputAck(response)?.frameHanko),
      newFrame: Boolean(accountInputProposal(response)),
    });
  }
  return accountInputApplied({
    response,
    events,
    revealedSecrets: [...validation.revealedSecrets],
    swapOffersCreated: [...validation.swapOffersCreated],
    swapCancelRequests: [...validation.swapCancelRequests],
    swapOffersCancelled: [...validation.swapOffersCancelled],
    timedOutHashlocks,
    ...(committedFrames.length > 0 && { committedFrames }),
    ...(hashesToSign.length > 0 && { hashesToSign }),
  });
}

async function buildAckResponseForIncomingFrame(
  account: AccountReplica,
  input: AccountInput,
  receivedFrame: AccountFrame,
  proposerIsLeft: boolean,
  validation: IncomingFrameValidation,
  events: string[],
  timedOutHashlocks: AccountFailedHtlcLock[],
  committedFrames: AccountCommittedFrame[],
): Promise<HandleAccountInputResult> {
  const material = buildIncomingAckFrameMaterial(
    account,
    input,
    receivedFrame,
    proposerIsLeft,
    validation.proofResult,
  );
  storeAckDisputeState(account, material);
  if (material.proofChanged) {
    // Our own frame that lost to this one may have used a higher nonce already.
    account.proofHeader.nextProofNonce = Math.max(account.proofHeader.nextProofNonce, material.ackSignedNonce + 1);
  }
  // Install the reusable ACK before the final Entity flush. The flush may
  // combine it with a successor proposal, while retries retain these exact
  // ACK bytes independently of that successor.
  account.lastOutboundAckFrame = material.outboundAck;
  // Entity consensus owns the only Account-output flush point. Do not propose
  // here: later AccountInputs, matching, HTLC hooks, and cross-j hooks in the
  // same Entity frame may enqueue more work for this account. The final
  // proposableAccounts pass emits either ACK+proposal or the mandatory ACK.
  return buildIncomingFrameReturnPayload(
    input,
    receivedFrame,
    material.response,
    validation,
    material.ackDisputeHash,
    events,
    timedOutHashlocks,
    committedFrames,
  );
}

const classifyIncomingValidationFailure = (
  account: AccountReplica,
  input: AccountInput,
  receivedFrame: AccountFrame,
  result: HandleAccountInputResult,
): IncomingFrameResult => {
  if (result.ok) return { kind: 'return', result };
  if (result.disposition === 'rejected' && result.rejection.kind === 'input') {
    return { kind: 'return', result };
  }
  const txRejection = result.disposition === 'rejected' && result.rejection.kind === 'tx'
    ? result.rejection.tx
    : undefined;
  const failureMessage = accountInputFailureMessage(result);
  if (isRefreshableStaleIncomingSettlementHanko(account, receivedFrame, txRejection)) {
    accountLog.warn('frame.stale_settlement_hanko_rejected', {
      height: receivedFrame.height,
      error: failureMessage,
    });
    return {
      kind: 'return',
      result: rejectAccountInput(
        'ACCOUNT_INPUT_FRAME_STALE_SETTLEMENT_HANKO',
        failureMessage || 'Stale settlement Hanko rejected',
        result.events,
      ),
    };
  }
  // The settlement already moved the chain nonce, so a dispute with our stored
  // proof would revert the whole batch. Dropping the frame costs nothing: the
  // peer only withholds a claim that its next honest frame can still carry.
  if (txRejection?.kind === 'settlement_signed_account_frozen' && txRejection.txType === 'j_event_claim') {
    return {
      kind: 'return',
      result: rejectAccountInput('ACCOUNT_INPUT_FRAME_J_CLAIM_SKIPS_SETTLEMENT', failureMessage, result.events),
    };
  }
  const reason = failureMessage || 'Signed account frame failed deterministic replay';
  return { kind: 'return', result: disputeIncomingFrame(account, input, receivedFrame, reason, [], result.events) };
};

/** Why an opening that the replay did not accept is refused, or undefined for a frame without one. */
const openingRefusalAfterReplay = (
  receivedFrame: AccountFrame,
  result: HandleAccountInputResult,
): CrossJurisdictionOpeningRefusal | undefined => {
  const lock = receivedFrame.accountTxs.find(isCrossJOpeningAccountTx);
  if (!lock) return undefined;
  if (result.ok || result.disposition !== 'rejected') return 'invalid';
  if (result.rejection.kind === 'tx') {
    return result.rejection.tx.kind === 'exposure_capacity' ? openingWithoutRoom(lock.data.leg) : 'invalid';
  }
  return result.rejection.kind === 'input' && result.rejection.code === 'ACCOUNT_INPUT_LOCAL_CREDIT_POLICY_REJECTED'
    ? 'above-limit' : 'invalid';
};

async function handleIncomingAccountFrame(
  context: AccountConsensusContext,
  account: AccountReplica,
  input: AccountInput,
  normalizedInputHeight: number | undefined,
  validatedCounterpartyDisputeHanko: ValidatedCounterpartyDisputeHanko | undefined,
  events: string[],
  timedOutHashlocks: AccountFailedHtlcLock[],
  committedFrames: AccountCommittedFrame[],
  securityContext: AccountInputSecurityContext,
  candidateEffects: AccountOutput[],
): Promise<IncomingFrameResult> {
  if (!accountInputProposal(input)) {
    return { kind: 'not_applicable' };
  }

  const preflight = await preflightIncomingAccountFrame(
    account,
    input,
    normalizedInputHeight,
    events,
    committedFrames,
    securityContext,
  );
  if (preflight.kind === 'return') {
    return { kind: 'return', result: preflight.result };
  }
  const refuse = (reason: string, ended?: AccountEndedOpening[], fault?: string): IncomingFrameResult => ({
    kind: 'return',
    result: refuseStaleFrame(
      context, account, input, preflight.proposerIsLeft, validatedCounterpartyDisputeHanko, reason, events, ended, fault,
    ),
  });
  if (preflight.kind === 'stale') return refuse(preflight.reason);
  const refuseOpening = (reason: CrossJurisdictionOpeningRefusal, fault?: string): IncomingFrameResult =>
    refuse(reason, endedOpenings(preflight.receivedFrame.accountTxs, reason), fault);
  if (preflight.kind === 'refuse_opening') return refuseOpening(preflight.reason);

  const validationResult = await validateIncomingFrameOnDraft(
    context,
    account,
    input,
    preflight.receivedFrame,
    preflight.proposerIsLeft,
    preflight.frameJHeight,
    events,
    validatedCounterpartyDisputeHanko,
    securityContext,
  );
  if (validationResult.kind === 'return') {
    const reason = openingRefusalAfterReplay(preflight.receivedFrame, validationResult.result);
    return reason
      ? refuseOpening(reason, accountInputFailureMessage(validationResult.result))
      : classifyIncomingValidationFailure(account, input, preflight.receivedFrame, validationResult.result);
  }

  if (preflight.rollbackPendingFrame) {
    applySameHeightIncomingFrameRollback(
      account,
      preflight.receivedFrame,
      preflight.receivedFrame.stateHash,
      events,
    );
    countOp('account.collision.validatedOverlayReused');
  }

  await commitIncomingFrameOnRealState(
    context,
    account,
    input,
    preflight.receivedFrame,
    preflight.proposerIsLeft,
    validationResult.validation,
    preflight.ourEntityId,
    validatedCounterpartyDisputeHanko,
    events,
    committedFrames,
    securityContext,
    timedOutHashlocks,
    candidateEffects,
  );

  return {
    kind: 'return',
    result: await buildAckResponseForIncomingFrame(
      account,
      input,
      preflight.receivedFrame,
      preflight.proposerIsLeft,
      validationResult.validation,
      events,
      timedOutHashlocks,
      committedFrames,
    ),
  };
}

type AccountInputSession = {
  context: AccountConsensusContext;
  account: AccountReplica;
  input: AccountInput;
  securityContext: AccountInputSecurityContext;
  normalizedInputHeight: number;
  replay: ReturnType<typeof classifyAccountInputReplay>;
  events: string[];
  timedOutHashlocks: AccountFailedHtlcLock[];
  committedFrames: AccountCommittedFrame[];
  candidateEffects: AccountOutput[];
  /** Our frame that the peer's ACK refused, before the peer's own frame is judged. */
  withdrawal?: AccountWithdrawal;
};

const createAccountInputSession = (
  context: AccountConsensusContext,
  account: AccountReplica,
  input: AccountInput,
  securityContext: AccountInputSecurityContext,
  normalizedInputHeight: number,
  replay: ReturnType<typeof classifyAccountInputReplay>,
  events: string[],
): AccountInputSession => ({
  context,
  account,
  input,
  securityContext,
  normalizedInputHeight,
  replay,
  events,
  timedOutHashlocks: [],
  committedFrames: [],
  candidateEffects: [],
});

/** The end of our refused frame stands, whatever becomes of the peer's own frame. That one may end openings too. */
const withdrawnBefore = (withdrawal: AccountWithdrawal | undefined, result: HandleAccountInputResult): AccountWithdrawal => {
  if (!withdrawal) return {};
  const ended = [...withdrawal.endedOpenings ?? [], ...('endedOpenings' in result ? result.endedOpenings : undefined) ?? []];
  const failedDraws = [
    ...withdrawal.failedLendingDisbursements ?? [],
    ...('failedLendingDisbursements' in result ? result.failedLendingDisbursements : undefined) ?? [],
  ];
  const refused = [
    ...withdrawal.refusedTransactions ?? [],
    ...('refusedTransactions' in result ? result.refusedTransactions : undefined) ?? [],
  ];
  return {
    ...withdrawal,
    ...(ended.length > 0 ? { endedOpenings: ended } : {}),
    ...(failedDraws.length > 0 ? { failedLendingDisbursements: failedDraws } : {}),
    ...(refused.length > 0 ? { refusedTransactions: refused } : {}),
  };
};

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
    ...(session.committedFrames.length > 0 ? { committedFrames: session.committedFrames } : {}),
    ...(session.timedOutHashlocks.length > 0 ? { timedOutHashlocks: session.timedOutHashlocks } : {}),
    ...(session.candidateEffects.length > 0 ? { candidateEffects: session.candidateEffects } : {}),
    ...withdrawnBefore(session.withdrawal, result),
  };
};

const handleAccountAckPhase = async (
  session: AccountInputSession,
): Promise<{ kind: 'continue' } | { kind: 'return'; result: HandleAccountInputResult }> => {
  const {
    context,
    account,
    input,
    normalizedInputHeight,
    securityContext,
    events,
    timedOutHashlocks,
    committedFrames,
    candidateEffects,
  } = session;
  let disputeHanko: ValidatedCounterpartyDisputeHanko | undefined;
  try {
    disputeHanko = await validateCounterpartyDisputeHanko(
      account,
      input,
      accountInputAck(input)?.disputeHanko,
      'ACCOUNT_ACK',
      securityContext,
    );
  } catch (error) {
    return {
      kind: 'return',
      result: rejectAccountInputEvidenceError(error, events),
    };
  }
  const predecessor = await handleImmediatePredecessorAck(
    account,
    input,
    securityContext,
    events,
  );
  if (predecessor) return { kind: 'return', result: predecessor };
  const pending = await handlePendingAckFrame(
    context,
    account,
    input,
    normalizedInputHeight,
    disputeHanko,
    events,
    timedOutHashlocks,
    committedFrames,
    securityContext,
    candidateEffects,
  );
  if (pending.kind === 'return') return pending;
  if (pending.kind === 'fallthrough' && pending.withdrawal) session.withdrawal = pending.withdrawal;
  if (accountInputAck(input) && pending.kind !== 'fallthrough') {
    return { kind: 'return', result: refuseUnmatchedAck(account, input, events) };
  }
  return { kind: 'continue' };
};

const handleStandaloneDispute = async (
  context: AccountConsensusContext,
  account: AccountReplica,
  input: Extract<AccountInput, { kind: 'dispute' }>,
  securityContext: AccountInputSecurityContext,
  events: string[],
): Promise<HandleAccountInputResult> => {
  try {
    const disputeHanko = await validateCounterpartyDisputeHanko(
      account,
      input,
      input.disputeHanko,
      'ACCOUNT_DISPUTE',
      securityContext,
      false,
    );
    // The transport may repeat or reorder an honest refusal. A proof we hold, one
    // below it, or one not above our pending frame changes nothing and is no fault.
    if (disputeHanko && (
      !beatsDisputeProof(disputeHanko, {
        nonce: Number(account.counterpartyDisputeProofNonce ?? 0),
        proposerIsLeft: account.counterpartyDisputeProofProposerIsLeft,
      })
      || (account.pendingFrame && disputeHanko.nonce <= Number(account.currentDisputeProofNonce ?? 0))
    )) return accountInputApplied({ events });
    const withdrawn = disputeHanko && withdrawRefusedFrame(
      context, account, disputeHanko, securityContext.entityTimestamp, events, false,
    );
    if (withdrawn) return withdrawn;
    // Our pending frame and a signed settlement both hold nonces chosen above the
    // peer proof stored at that moment. Counterexample: we propose a settlement
    // Hanko at N+1, the peer replaces its proof N with N+2 here, then sends a
    // valid ACK. The frame no longer replays, so it could never commit, and the
    // signed settlement nonce is already behind the peer's exit proof.
    if (account.pendingFrame || account.state.settlementWorkspace?.nonceAtSign !== undefined) {
      return rejectAccountInput(
        'ACCOUNT_INPUT_DISPUTE_HANKO_INVALID',
        'ACCOUNT_DISPUTE:DISPUTE_HANKO_WHILE_NONCE_RESERVED',
        events,
      );
    }
    // The committed state, not our last proof: that one may belong to a frame the
    // peer refused, and its proof of a dropped state must not become our exit.
    const hankoError = getDisputeHankoRequirementError(
      buildAccountProofBodyFromJurisdictions(context, account).proofBodyHash,
      account.counterpartyDisputeProofBodyHash,
      account.counterpartyDisputeProofNonce,
      Number(account.state.jNonce ?? 0),
      disputeHanko,
      {
        proofBodyHash: account.currentDisputeProofBodyHash,
        nonce: account.currentDisputeProofNonce,
        proposerIsLeft: account.currentDisputeProofProposerIsLeft,
      },
      account.counterpartyDisputeProofProposerIsLeft,
    );
    if (hankoError) {
      return rejectAccountInput(
        'ACCOUNT_INPUT_DISPUTE_HANKO_INVALID',
        hankoError,
        events,
      );
    }
    storeCounterpartyDisputeHanko(account, disputeHanko);
    return accountInputApplied({ events });
  } catch (error) {
    return rejectAccountInputEvidenceError(error, events);
  }
};

const handleAccountProposalPhase = async (
  session: AccountInputSession,
): Promise<HandleAccountInputResult | null> => {
  const {
    context,
    account,
    input,
    normalizedInputHeight,
    securityContext,
    events,
    timedOutHashlocks,
    committedFrames,
    candidateEffects,
  } = session;
  let disputeHanko: ValidatedCounterpartyDisputeHanko | undefined;
  try {
    disputeHanko = await validateCounterpartyDisputeHanko(
      account,
      input,
      accountInputProposal(input)?.disputeHanko,
      'ACCOUNT_PROPOSAL',
      securityContext,
      false,
    );
  } catch (error) {
    return rejectAccountInputEvidenceError(error, events);
  }
  const incoming = await handleIncomingAccountFrame(
    context,
    account,
    input,
    normalizedInputHeight,
    disputeHanko,
    events,
    timedOutHashlocks,
    committedFrames,
    securityContext,
    candidateEffects,
  );
  if (incoming.kind === 'return') return incoming.result;
  return null;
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
    const delegated = await authorityScope.executeAccountInput({
      account,
      input,
      entityTimestamp: providedSecurityContext?.entityTimestamp
        ?? context.entityClock?.timestamp
        ?? context.runtimeTimestamp,
      finalizedJHeight: providedSecurityContext?.finalizedJHeight
        ?? context.entityClock?.finalizedJHeight
        ?? account.state.lastFinalizedJHeight ?? 0,
    });
    if (delegated !== null) return delegated;
    await authorityScope.beforeTypeScriptAccountExecution(
      'applyAccountInput',
      account.proofHeader.toEntity,
    );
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

const rejectMalformedAccountHanko = (
  input: AccountInput,
  events: string[],
): HandleAccountInputResult | undefined => {
  const shapeError = getDisputeHankoShapeError(input);
  return shapeError
    ? rejectAccountInput('ACCOUNT_INPUT_HANKO_SHAPE_INVALID', shapeError, events)
    : undefined;
};

const applyAccountConsensusInput = async (
  context: AccountConsensusContext,
  account: AccountReplica,
  input: AccountInput,
  providedSecurityContext: AccountInputSecurityContext | undefined,
): Promise<HandleAccountInputResult> => {
  const securityContext = resolveAccountInputSecurityContext(context, account, providedSecurityContext);
  if (input.kind === 'dispute') {
    const events: string[] = [];
    const shapeRejection = rejectMalformedAccountHanko(input, events);
    if (shapeRejection) return shapeRejection;
    // A standalone dispute witness is sequenced by its signed proof nonce, not
    // by an Account frame height. Route it before frame-height normalization so
    // adversarial Account input evidence can only be accepted or rejected, never turn a
    // valid heightless protocol lane into a local-bug Runtime halt.
    return handleStandaloneDispute(context, account, input, securityContext, events);
  }
  const heightNormalization = normalizeAccountInputHeight(input);
  if (!heightNormalization.ok) {
    return rejectAccountInput(
      'ACCOUNT_INPUT_HEIGHT_INVALID',
      heightNormalization.message,
      [],
    );
  }
  const { normalizedInputHeight } = heightNormalization;
  if (normalizedInputHeight === undefined) {
    return rejectAccountInput(
      'ACCOUNT_INPUT_HEIGHT_INVALID',
      'Missing account input height',
      [],
    );
  }
  const events: string[] = [];
  const shapeRejection = rejectMalformedAccountHanko(input, events);
  if (shapeRejection) return shapeRejection;
  const boardHankoRefresh = await handleBoardHankoRefresh(account, input, securityContext);
  if (boardHankoRefresh) return boardHankoRefresh;
  const replay = classifyAccountInputReplay(account, input);
  const replayGateResult = await handleReplayOrObsoleteAccountInput(
    account,
    input,
    replay,
    events,
    securityContext,
  );
  if (replayGateResult) return replayGateResult;
  const session = createAccountInputSession(
    context,
    account,
    input,
    securityContext,
    normalizedInputHeight,
    replay,
    events,
  );
  const ack = await timePerfPhase(
    'account.input.ackPhase',
    () => handleAccountAckPhase(session),
  );
  if (ack.kind === 'return') return finishAccountInput(session, ack.result);
  const proposalResult = await timePerfPhase(
    'account.input.proposalPhase',
    () => handleAccountProposalPhase(session),
  );
  if (proposalResult) return finishAccountInput(session, proposalResult);
  if (HEAVY_LOGS) accountLog.debug('return.no_response');
  return finishAccountInput(session, accountInputApplied({
    events,
    swapOffersCreated: [],
    swapCancelRequests: [],
    swapOffersCancelled: [],
    timedOutHashlocks: session.timedOutHashlocks,
    ...(session.committedFrames.length > 0 && {
      committedFrames: session.committedFrames,
    }),
  }));
};
