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
  isNonEvictableCrossJCreditAccountTx,
  isolatedTargetPull,
  isLateOpeningAccountTx,
} from '../dispute/deadline-policy';
import {
  beatsDisputeProof,
  replaceLocalDisputeDraft,
  storeCounterpartyDisputeHanko,
  type ValidatedCounterpartyDisputeHanko,
} from '../dispute/hanko';
import { buildAccountProofBodyFromJurisdictions, getAccountStateDomain, type AccountJurisdictionView } from '../helpers';
import { accountInputApplied, rejectAccountInput } from '../result';
import type { HandleAccountInputResult } from '../types';
import { evictRefusedPendingFrame, rollbackPendingFrame } from './collision';

/**
 * A settlement Hanko in a frame or in the workspace reserves its nonce: with H
 * signed above it the peer would settle and then dispute with the old balances.
 */
export const hasSignedSettlement = (account: AccountReplica): boolean =>
  account.state.settlementWorkspace?.nonceAtSign !== undefined
  || Boolean(account.pendingFrame?.accountTxs.some(tx => tx.type === 'settle_transition' && tx.data.kind === 'hanko'));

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
  const signed = account.pendingAccountInput && accountInputProposal(account.pendingAccountInput)?.disputeHanko;
  return signed !== undefined && beatsDisputeProof(
    { nonce: Number(account.currentDisputeProofNonce ?? 0), proposerIsLeft: account.currentDisputeProofProposerIsLeft === true },
    { nonce: signed.proofNonce, proposerIsLeft: signed.proposerIsLeft },
  );
};

export const refuseStaleFrame = (
  jurisdictions: AccountJurisdictionView,
  account: AccountReplica,
  input: AccountInput,
  proposerIsLeft: boolean,
  frameProof: ValidatedCounterpartyDisputeHanko | undefined,
  reason: string,
  events: string[],
): HandleAccountInputResult => {
  // No signed state exists before H=1.
  if (account.currentHeight === 0 || hasSignedSettlement(account) || !frameProof) {
    return rejectAccountInput('ACCOUNT_INPUT_FRAME_DEADLINE_INVALID', reason, events);
  }

  // Above F. A RIGHT frame may be older than RIGHT's own refusal: then above that
  // one too. A late copy of a LEFT frame must not raise the nonce: LEFT may have
  // signed its next frame already.
  const nonce = 1 + Math.max(frameProof.nonce, proposerIsLeft ? 0 : Number(account.counterpartyDisputeProofNonce ?? 0));
  const { proofBodyHash } = buildAccountProofBodyFromJurisdictions(jurisdictions, account);
  const hash = createDisputeProofHashWithNonce(
    account.state, proofBodyHash, getAccountStateDomain(account.state), nonce, proposerIsLeft,
  );
  const draft = { hash, nonce, proofBodyHash, proposerIsLeft };
  const own = {
    nonce: Number(account.currentDisputeProofNonce ?? 0),
    proposerIsLeft: account.currentDisputeProofProposerIsLeft,
  };
  // A resent F meets our answer, or a frame we signed above it: the same answer
  // goes out once more and nothing changes.
  if (beatsDisputeProof(draft, own)) {
    replaceLocalDisputeDraft(account, draft);
    account.proofHeader.nextProofNonce = Math.max(account.proofHeader.nextProofNonce, nonce + 1);
  }
  events.push(`⏳ Refused a late frame, signed the committed state again: ${reason}`);
  return accountInputApplied({
    events,
    response: {
      kind: 'dispute',
      fromEntityId: account.proofHeader.fromEntity,
      toEntityId: input.fromEntityId,
      domain: copyAccountStateDomain(account.state.domain),
      disputeConfig: copyAccountDisputeConfig(account.state.disputeConfig),
      watchSeed: account.state.watchSeed,
      disputeHanko: { hash, proofBodyHash, proofNonce: nonce, proposerIsLeft },
    },
    hashesToSign: [{ hash, type: 'dispute', context: `account:${input.fromEntityId.slice(-8)}:refusal` }],
  });
};

/** Our pending frame opens a pair that may open no more. An honest peer never signs it. */
export const isPendingOpeningLate = (account: AccountReplica, entityTimestamp: number): boolean =>
  Boolean(account.pendingFrame?.accountTxs.some(tx => isLateOpeningAccountTx(tx, entityTimestamp)));

const wasRetriedAfterRefusal = (account: AccountReplica): boolean =>
  Boolean(account.lastRollbackFrameHash)
  && account.lastRollbackFrameHash?.toLowerCase() === account.counterpartyDisputeHash?.toLowerCase()
  && Number(account.counterpartyDisputeProofNonce ?? 0) + 1 === Number(account.currentDisputeProofNonce ?? 0);

/** Undefined when this proof does not refuse our pending frame. */
export const withdrawRefusedFrame = (
  jurisdictions: AccountJurisdictionView,
  account: AccountReplica,
  proof: ValidatedCounterpartyDisputeHanko,
  entityTimestamp: number,
  events: string[],
): HandleAccountInputResult | undefined => {
  const pending = account.pendingFrame;
  if (!pending) return undefined;
  const clockRefusable = pending.accountTxs.length > 0 && pending.accountTxs.every(isClockRefusableAccountTx);
  const creditRefusable =
    pending.accountTxs.some(isCreditRefusableAccountTx)
    && !pending.accountTxs.some(isNonEvictableCrossJCreditAccountTx);
  const belowOwn = isPendingBelowOwnProof(account);
  const retriedAfterRefusal = wasRetriedAfterRefusal(account);
  // Rolled back like any frame. The late lock then goes without its sibling, fails its own check at the next proposal
  // and is dropped there.
  const lateOpening = isPendingOpeningLate(account, entityTimestamp);
  const pendingNonce = account.pendingAccountInput
    ? accountInputProposal(account.pendingAccountInput)?.disputeHanko?.proofNonce
    : undefined;
  // RIGHT may lose any frame to LEFT at any time, so it can drop any. An honest
  // RIGHT refuses only clock-priced or local credit-policy frames of LEFT.
  const localIsLeft = account.proofHeader.fromEntity.toLowerCase() === account.state.leftEntity.toLowerCase();
  const targetRefusal = localIsLeft && !belowOwn && !lateOpening && account.currentHeight > 0
    && proof.proposerIsLeft && pendingNonce === account.currentDisputeProofNonce
    && pendingNonce !== undefined && isolatedTargetPull(pending) !== undefined;
  if (
    (localIsLeft && !belowOwn && !clockRefusable && !creditRefusable && !targetRefusal && !lateOpening)
    || hasSignedSettlement(account)
    || proof.nonce !== Number(account.currentDisputeProofNonce ?? 0) + 1
    || proof.proofBodyHash.toLowerCase()
      !== buildAccountProofBodyFromJurisdictions(jurisdictions, account).proofBodyHash.toLowerCase()
  ) return undefined;
  if (targetRefusal) {
    // Keep the original signed proposal and its sibling. Only a later,
    // fully validated repayment can supersede this opening at its height.
    storeCounterpartyDisputeHanko(account, proof);
    return accountInputApplied({ events });
  }
  // Nothing resends a frame while both sides stay online, so a refused deposit does not wait. It is signed again once
  // and the second refusal drops it, so it cannot loop.
  if (clockRefusable && !holdsDeposit(pending) && !belowOwn && entityTimestamp - pending.timestamp < REFUSED_FRAME_MIN_AGE_MS) {
    events.push(`⏳ Frame ${pending.height} refused while fresh: the clocks disagree, waiting for the next resend`);
    return accountInputApplied({ events });
  }
  storeCounterpartyDisputeHanko(account, proof);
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
    if (localIsLeft || retriedAfterRefusal) {
      const { failedDirectPayments, failedHtlcLocks } = evictRefusedPendingFrame(
        account,
        events,
        'ACCOUNT_CREDIT_POLICY_PEER_REFUSED',
      );
      return accountInputApplied({
        events,
        pendingFrameWithdrawn: true,
        ...(failedDirectPayments.length > 0 ? { failedDirectPayments } : {}),
        ...(failedHtlcLocks.length > 0 ? { failedHtlcLocks } : {}),
      });
    }
    // RIGHT can hit isBelowRefusal once when an older copy bumped LEFT's nonce.
    // Roll back once to re-sign at proof.nonce + 1; a second refusal evicts.
    account.lastRollbackFrameHash = proof.hash;
  } else if (
    clockRefusable
    && !belowOwn
    && pending.accountTxs.some(isClockCreditRefusableAccountTx)
    && (pendingNonce === undefined || proof.nonce > pendingNonce)
  ) {
    if (retriedAfterRefusal) {
      const { failedDirectPayments, failedHtlcLocks } = evictRefusedPendingFrame(
        account,
        events,
        'ACCOUNT_CREDIT_POLICY_PEER_REFUSED',
      );
      return accountInputApplied({
        events,
        pendingFrameWithdrawn: true,
        ...(failedDirectPayments.length > 0 ? { failedDirectPayments } : {}),
        ...(failedHtlcLocks.length > 0 ? { failedHtlcLocks } : {}),
      });
    }
    // First refusal may be clock skew; persist the proof hash so a second
    // refusal after re-signing evicts request_collateral instead of looping.
    account.lastRollbackFrameHash = proof.hash;
  }
  rollbackPendingFrame(account, events);
  return accountInputApplied({ events, pendingFrameWithdrawn: true });
};
