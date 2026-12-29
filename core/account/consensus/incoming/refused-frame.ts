/**
 * Withdraw a signed frame that its receiver will never accept.
 *
 * P signed F at H+1 with dispute proof nonce n. F reached Q too late for a term
 * priced by the clock, and Q's clock only grows, so Q never ACKs F. Q signs the
 * unchanged committed state H once more at nonce n+1 and sends that Hanko.
 *
 * One rule protects both sides: a signed frame is dropped only by its signer,
 * and only with a peer Hanko that beats it on chain. If Q starts a dispute with
 * F (n), P answers with H (n+1). P never drops F by its own clock, because Q may
 * have accepted F already.
 *
 * Q may have its own frame G at H+1 in flight; then Q is RIGHT. Counterexample:
 * G forwards a lock. Q refuses F and drops G, the lock dies, Q refunds the
 * payer. P kept G, reveals the secret on chain and takes the lock, and Q has no
 * newer Hanko of P. So Q keeps G and sends it again behind the refusal. G is now
 * below the refusal that Q signed and can never commit. The same rule applies in
 * the other direction: LEFT signs H above both, Q drops G and signs it again.
 */
import type { AccountDisputeHanko, AccountFrame, AccountInput, AccountReplica } from '../../../types/account';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { copyAccountDisputeConfig, copyAccountStateDomain } from '../../../protocol/state/account-input-clone';
import { REFUSED_FRAME_MIN_AGE_MS } from '../constants';
import { accountInputProposal } from '../flush';
import {
  isClockCreditRefusableAccountTx,
  isClockRefusableAccountTx,
  isCreditRefusableAccountTx,
  isCrossJOpeningAccountTx,
} from '../dispute/deadline-policy';
import {
  beatsDisputeProof,
  replaceLocalDisputeDraft,
  storeCounterpartyDisputeHanko,
  type ValidatedCounterpartyDisputeHanko,
} from '../dispute/hanko';
import { buildAccountProofBodyFromJurisdictions, getAccountStateDomain, type AccountJurisdictionView } from '../helpers';
import { accountInputApplied, rejectAccountInput } from '../result';
import type { AccountConsensusHashToSign, AccountEndedOpening, HandleAccountInputResult } from '../types';
import { evictRefusedPendingFrame, rollbackPendingFrame } from './collision';

const settlementSteps = (frame: AccountFrame) => frame.accountTxs.flatMap(tx =>
  tx.type === 'settle_transition' && tx.data.kind === 'hanko' ? [tx.data] : []);

/** The Account is busy with a settlement: its Hanko is in our frame, or pinned in the workspace. */
export const hasSignedSettlement = (account: AccountReplica): boolean =>
  account.state.settlementWorkspace?.nonceAtSign !== undefined
  || account.pendingFrame !== undefined && settlementSteps(account.pendingFrame).length > 0;

/**
 * Once a side can hand over the settlement itself, H signed above it would let the peer settle and
 * then dispute with the old balances. The first step is not that: it holds only the dispute proof
 * for the time after, and nobody can settle with it. It never forbids a refusal.
 */
export const handsOverSettlement = (account: AccountReplica): boolean =>
  account.state.settlementWorkspace?.nonceAtSign !== undefined
  || account.pendingFrame !== undefined
    && settlementSteps(account.pendingFrame).some(step => step.settlementHash !== undefined);

/**
 * The highest nonce that the proposer signed with this frame. The dispute proof in a settlement step
 * is exactly one above the frame. It is counted, not read: nobody has checked a refused frame's content.
 */
const highestSignedNonce = (frame: AccountFrame, proofNonce: number): number =>
  proofNonce + (settlementSteps(frame).length > 0 ? 1 : 0);

const pendingProof = (account: AccountReplica): AccountDisputeHanko | undefined =>
  account.pendingAccountInput && accountInputProposal(account.pendingAccountInput)?.disputeHanko;

/**
 * The nonce that refuses F. It depends on nothing that a repeat of F changes, so every repeat gets
 * the same Hanko and repeats alone never raise a number.
 *
 * Above F. A RIGHT frame may be older than RIGHT's own refusal: then above that one too. A late copy
 * of a LEFT frame must not raise the nonce: LEFT may have signed its next frame already. A first
 * settlement step that we signed before F came also has a dispute proof above F: then above that one.
 * A step above F we signed after refusing F, and the peer still needs that first refusal below it.
 */
export const refusalNonce = (
  account: AccountReplica,
  frame: AccountFrame,
  frameProofNonce: number,
  proposerIsLeft: boolean,
): number => {
  const own = pendingProof(account)?.proofNonce;
  const ownFrame = own !== undefined && own <= frameProofNonce && account.pendingFrame
    ? highestSignedNonce(account.pendingFrame, own)
    : 0;
  return 1 + Math.max(
    highestSignedNonce(frame, frameProofNonce),
    proposerIsLeft ? 0 : Number(account.counterpartyDisputeProofNonce ?? 0),
    ownFrame,
  );
};

/** A bank refuses a savings deposit for its terms, not for its clock. */
const holdsDeposit = (frame: AccountFrame): boolean => frame.accountTxs.some(tx => tx.type === 'lending_fund');

/**
 * RIGHT signed this frame below a refusal: below its own later refusal of a LEFT
 * frame, or before it saw our latest one. We never ACK it, whatever it carries.
 * While LEFT has a frame of its own pending, it ignores RIGHT's anyway.
 *
 * A late frame of LEFT stays late, so its clock refuses every copy. Bank terms may
 * change back, but our Hanko above the deposit stays: a copy of it is refused again.
 */
export const isBelowRefusal = (
  account: AccountReplica,
  receivedFrame: AccountFrame,
  frameProof: AccountDisputeHanko | undefined,
  proposerIsLeft: boolean,
): boolean => {
  if (!frameProof) return false;
  if (proposerIsLeft) {
    return holdsDeposit(receivedFrame) && Number(account.currentDisputeProofNonce ?? 0) > frameProof.proofNonce;
  }
  const frame = { nonce: frameProof.proofNonce, proposerIsLeft };
  return beatsDisputeProof({
    nonce: Number(account.counterpartyDisputeProofNonce ?? 0),
    proposerIsLeft: account.counterpartyDisputeProofProposerIsLeft === true,
  }, frame) || !account.pendingFrame && !beatsDisputeProof(frame, {
    nonce: Number(account.currentDisputeProofNonce ?? 0),
    proposerIsLeft: account.currentDisputeProofProposerIsLeft,
  });
};

/**
 * We signed H above our own pending frame G, and the peer may hold both Hankos.
 * So G can no longer commit: its state would lose on chain to H. And only a peer
 * Hanko above H may end G: without one the peer still enforces G on chain.
 */
export const isPendingBelowOwnProof = (account: AccountReplica): boolean => {
  const signed = pendingProof(account);
  return signed !== undefined && beatsDisputeProof(
    { nonce: Number(account.currentDisputeProofNonce ?? 0), proposerIsLeft: account.currentDisputeProofProposerIsLeft === true },
    { nonce: signed.proofNonce, proposerIsLeft: signed.proposerIsLeft },
  );
};

/**
 * This answer may be lost, and our next frame counts from its nonce. So that frame carries it, in the
 * ACK of H. When we proposed H ourselves there is no ACK yet, and our Hanko of H may be gone behind a
 * dropped frame: then we sign H once more. With a frame of ours on its way there is no next one.
 * Never sign H beside a stored ACK: H and a refused H+1 may share one Entity frame, and Rust stops with
 * `ManifestWitnessDuplicate` on one hash signed twice there.
 */
const carryRefusalInAck = (
  account: AccountReplica,
  base: Omit<Extract<AccountInput, { kind: 'ack' }>, 'kind' | 'ack'>,
  disputeHanko: AccountDisputeHanko,
): AccountConsensusHashToSign[] => {
  const height = account.currentHeight;
  const retained = account.lastOutboundAckFrame;
  if (retained && Number(retained.height) === height) {
    account.lastOutboundAckFrame = { ...retained, response: { ...retained.response, ack: { ...retained.response.ack, disputeHanko } } };
    return [];
  }
  const frameHash = account.currentFrame.stateHash;
  account.lastOutboundAckFrame = {
    height, counterpartyEntityId: base.toEntityId, response: { kind: 'ack', ...base, ack: { height, frameHash, disputeHanko } },
  };
  return [{ hash: frameHash, type: 'accountFrame', context: `account:${base.toEntityId.slice(-8)}:ack:${height}` }];
};

export const refuseStaleFrame = (
  jurisdictions: AccountJurisdictionView,
  account: AccountReplica,
  input: AccountInput,
  proposerIsLeft: boolean,
  frameProof: ValidatedCounterpartyDisputeHanko | undefined,
  reason: string,
  events: string[],
  endedOpenings: AccountEndedOpening[] = [],
  /** The fault in full, for the log of a frame that gets no signed answer. */
  fault = reason,
): HandleAccountInputResult => {
  // No signed state exists before H=1.
  const frame = accountInputProposal(input)?.frame;
  if (account.currentHeight === 0 || handsOverSettlement(account) || !frameProof || !frame) {
    return rejectAccountInput('ACCOUNT_INPUT_FRAME_DEADLINE_INVALID', fault, events);
  }

  const nonce = refusalNonce(account, frame, frameProof.nonce, proposerIsLeft);
  const { proofBodyHash } = buildAccountProofBodyFromJurisdictions(jurisdictions, account);
  const hash = createDisputeProofHashWithNonce(
    account.state, proofBodyHash, getAccountStateDomain(account.state), nonce, proposerIsLeft,
  );
  // LEFT signed a later proof than this one, so it waits for no answer. Only the one we still hold goes out
  // again: a new Hanko at this old number could sign a second state there.
  if (proposerIsLeft && frameProof.nonce < Number(account.counterpartyDisputeProofNonce ?? 0) && hash !== account.currentDisputeHash) {
    return rejectAccountInput('ACCOUNT_INPUT_FRAME_DEADLINE_INVALID', fault, events);
  }
  const draft = { hash, nonce, proofBodyHash, proposerIsLeft };
  const own = {
    nonce: Number(account.currentDisputeProofNonce ?? 0),
    proposerIsLeft: account.currentDisputeProofProposerIsLeft,
  };
  const base = {
    fromEntityId: account.proofHeader.fromEntity,
    toEntityId: input.fromEntityId,
    domain: copyAccountStateDomain(account.state.domain),
    disputeConfig: copyAccountDisputeConfig(account.state.disputeConfig),
    watchSeed: account.state.watchSeed,
  };
  const disputeHanko = { hash, proofBodyHash, proofNonce: nonce, proposerIsLeft };
  const signHead: AccountConsensusHashToSign[] = [];
  // A resent F meets our answer, or a frame we signed above it: the same answer
  // goes out once more and nothing changes.
  if (beatsDisputeProof(draft, own)) {
    replaceLocalDisputeDraft(account, draft);
    account.proofHeader.nextProofNonce = Math.max(account.proofHeader.nextProofNonce, nonce + 1);
    if (!account.pendingFrame) signHead.push(...carryRefusalInAck(account, base, { ...disputeHanko }));
  }
  events.push(`⏳ Refused a frame, signed the committed state again: ${reason}`);
  return accountInputApplied({
    events,
    ...(endedOpenings.length > 0 ? { endedOpenings } : {}),
    response: { kind: 'dispute', ...base, disputeHanko },
    hashesToSign: [{ hash, type: 'dispute', context: `account:${input.fromEntityId.slice(-8)}:refusal` }, ...signHead],
  });
};

/** The peer will not sign these intents, so they leave the queue for good and the parent Entity learns which. */
const wasRetriedAfterRefusal = (account: AccountReplica): boolean =>
  Boolean(account.lastRollbackFrameHash)
  && account.lastRollbackFrameHash?.toLowerCase() === account.counterpartyDisputeHash?.toLowerCase()
  && Number(account.counterpartyDisputeProofNonce ?? 0) + 1 === Number(account.currentDisputeProofNonce ?? 0);

/** The peer refuses for good what this frame carries. The frame goes, and each part is handed on with the reason. */
const evictPeerRefusedFrame = (account: AccountReplica, events: string[]): HandleAccountInputResult => {
  const {
    failedDirectPayments,
    failedHtlcLocks,
    failedLendingDisbursements,
    refusedTransactions,
    endedOpenings,
  } = evictRefusedPendingFrame(
    account,
    events,
    'ACCOUNT_CREDIT_POLICY_PEER_REFUSED',
  );
  return accountInputApplied({
    events,
    pendingFrameWithdrawn: true,
    ...(failedDirectPayments.length > 0 ? { failedDirectPayments } : {}),
    ...(failedHtlcLocks.length > 0 ? { failedHtlcLocks } : {}),
    ...(failedLendingDisbursements.length > 0 ? { failedLendingDisbursements } : {}),
    ...(refusedTransactions.length > 0 ? { refusedTransactions } : {}),
    ...(endedOpenings.length > 0 ? { endedOpenings } : {}),
  });
};

/** Undefined when this proof does not refuse our pending frame. */
export const withdrawRefusedFrame = (
  jurisdictions: AccountJurisdictionView,
  account: AccountReplica,
  proof: ValidatedCounterpartyDisputeHanko,
  entityTimestamp: number,
  events: string[],
  /** The next frame of the peer counts from this proof, so it cannot wait. */
  carriedByFrame: boolean,
): HandleAccountInputResult | undefined => {
  const pending = account.pendingFrame;
  if (!pending) return undefined;
  const clockRefusable = pending.accountTxs.length > 0 && pending.accountTxs.every(isClockRefusableAccountTx);
  const opensOrder = pending.accountTxs.some(isCrossJOpeningAccountTx);
  const creditRefusable = !opensOrder && pending.accountTxs.some(isCreditRefusableAccountTx);
  const belowOwn = isPendingBelowOwnProof(account);
  const retriedAfterRefusal = wasRetriedAfterRefusal(account);
  const pendingNonce = pendingProof(account)?.proofNonce;
  // An honest refusal is the next nonce after all that we signed, or one more when the peer had
  // signed the first step of a settlement before our frame came.
  const refusalStep = proof.nonce - Math.max(
    Number(account.currentDisputeProofNonce ?? 0),
    highestSignedNonce(pending, pendingNonce ?? 0),
  );
  // RIGHT may lose any frame to LEFT at any time, so it can drop any. An honest
  // RIGHT refuses only openings, clock-priced and local credit-policy frames of LEFT.
  const localIsLeft = account.proofHeader.fromEntity.toLowerCase() === account.state.leftEntity.toLowerCase();
  if (
    (localIsLeft && !belowOwn && !clockRefusable && !creditRefusable && !opensOrder)
    || handsOverSettlement(account)
    || refusalStep < 1
    || refusalStep > 2
    || proof.proofBodyHash.toLowerCase()
      !== buildAccountProofBodyFromJurisdictions(jurisdictions, account).proofBodyHash.toLowerCase()
  ) return undefined;
  // Nothing resends a frame while both sides stay online, so a refused deposit does not wait. It is signed again once
  // and the second refusal drops it, so it cannot loop.
  // A confirmed second refusal of a credit-refusable tx or lending_disburse after retry is terminal and must evict
  // immediately instead of waiting REFUSED_FRAME_MIN_AGE_MS for another resend.
  const terminalRetryRefusal =
    retriedAfterRefusal
    && pending.accountTxs.some(tx => isClockCreditRefusableAccountTx(tx) || tx.type === 'lending_disburse' || tx.type === 'lending_rate')
    && (pendingNonce === undefined || proof.nonce > pendingNonce);
  if (
    !carriedByFrame
    && clockRefusable
    && !holdsDeposit(pending)
    && !belowOwn
    && !terminalRetryRefusal
    && entityTimestamp - pending.timestamp < REFUSED_FRAME_MIN_AGE_MS
  ) {
    events.push(`⏳ Frame ${pending.height} refused while fresh: the clocks disagree, waiting for the next resend`);
    return accountInputApplied({ events });
  }
  storeCounterpartyDisputeHanko(account, proof);
  // The wallet gives one answer for an order, so a refused opening is never proposed again: it could open an order
  // whose permission is gone.
  if (opensOrder) return evictPeerRefusedFrame(account, events);
  // Deadline 'stale' refusals exist exclusively on isolated isClockRefusableAccountTx
  // frames (deadline-policy.ts), and on LEFT isBelowRefusal fires only for such a
  // frame too. So any non-clock, non-belowOwn refusal matching a pending credit-refusable
  // tx is a local creditor-policy refusal whose proof supersedes pendingNonce.
  if (
    !clockRefusable
    && !belowOwn
    && creditRefusable
    && (pendingNonce === undefined || proof.nonce > pendingNonce)
  ) {
    if (localIsLeft || retriedAfterRefusal) return evictPeerRefusedFrame(account, events);
    // RIGHT can hit isBelowRefusal once when an older copy bumped LEFT's nonce.
    // Roll back once to re-sign at proof.nonce + 1; a second refusal evicts.
    account.lastRollbackFrameHash = proof.hash;
  } else if (
    clockRefusable
    && !belowOwn
    && pending.accountTxs.some(tx => isClockCreditRefusableAccountTx(tx) || tx.type === 'lending_disburse' || tx.type === 'lending_rate')
    && (pendingNonce === undefined || proof.nonce > pendingNonce)
  ) {
    if (retriedAfterRefusal) return evictPeerRefusedFrame(account, events);
    // First refusal may be clock skew; persist the proof hash so a second
    // refusal after re-signing evicts request_collateral / lending_fund /
    // lending_disburse instead of looping (W1-23 LEND-1).
    account.lastRollbackFrameHash = proof.hash;
  }
  rollbackPendingFrame(account, events);
  return accountInputApplied({ events, pendingFrameWithdrawn: true });
};
