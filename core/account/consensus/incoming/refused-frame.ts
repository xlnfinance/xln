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
 * the other direction: LEFT signs H above both, and Q drops G.
 */
import type { AccountDisputeHanko, AccountFrame, AccountInput, AccountReplica } from '../../../types/account';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { copyAccountDisputeConfig, copyAccountStateDomain } from '../../../protocol/state/account-input-clone';
import { getMinimumSafeSettlementNonce, isExecutableAccountNonce } from '../../../protocol/settlement/operations';
import { MAX_REFUSED_PROOF_NONCE_STEP, REFUSED_FRAME_MIN_AGE_MS } from '../constants';
import { accountInputProposal } from '../flush';
import { isClockRefusableAccountTx } from '../dispute/deadline-policy';
import {
  beatsDisputeProof,
  replaceLocalDisputeDraft,
  storeCounterpartyDisputeHanko,
  type ValidatedCounterpartyDisputeHanko,
} from '../dispute/hanko';
import { buildAccountProofBodyFromJurisdictions, getAccountStateDomain, type AccountJurisdictionView } from '../helpers';
import { accountInputApplied, rejectAccountInput } from '../result';
import type { HandleAccountInputResult } from '../types';
import { rollbackPendingFrame } from './collision';

/**
 * A settlement Hanko in a frame or in the workspace reserves its nonce: with H
 * signed above it the peer would settle and then dispute with the old balances.
 */
const hasSignedSettlement = (account: AccountReplica): boolean =>
  account.state.settlementWorkspace?.nonceAtSign !== undefined
  || Boolean(account.pendingFrame?.accountTxs.some(tx => tx.type === 'settle_transition' && tx.data.kind === 'hanko'));

/** RIGHT signed this frame and then refused a frame of LEFT with a stronger proof. */
export const isBelowOwnRefusal = (
  account: AccountReplica,
  frameProof: AccountDisputeHanko | undefined,
  proposerIsLeft: boolean,
): boolean => !proposerIsLeft && frameProof !== undefined && beatsDisputeProof({
  nonce: Number(account.counterpartyDisputeProofNonce ?? 0),
  proposerIsLeft: account.counterpartyDisputeProofProposerIsLeft === true,
}, { nonce: frameProof.proofNonce, proposerIsLeft });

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
  const reject = () => rejectAccountInput('ACCOUNT_INPUT_FRAME_DEADLINE_INVALID', reason, events);
  // No signed state exists before H=1. F was never replayed, so its nonce is
  // only a claim: without the limit a peer could spend every nonce of the
  // Account with one frame.
  if (
    account.currentHeight === 0
    || hasSignedSettlement(account)
    || !frameProof
    || frameProof.nonce > getMinimumSafeSettlementNonce(account) + MAX_REFUSED_PROOF_NONCE_STEP
  ) return reject();

  // Above every proof of P: F itself, and a refusal that P signed after F.
  const nonce = 1 + Math.max(frameProof.nonce, Number(account.counterpartyDisputeProofNonce ?? 0));
  if (!isExecutableAccountNonce(nonce + 1)) return reject();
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

const isWithdrawable = (frame: AccountFrame): boolean =>
  frame.accountTxs.length > 0 && frame.accountTxs.every(isClockRefusableAccountTx);

/** Undefined when this proof does not refuse our pending frame. */
export const withdrawRefusedFrame = (
  jurisdictions: AccountJurisdictionView,
  account: AccountReplica,
  proof: ValidatedCounterpartyDisputeHanko,
  entityTimestamp: number,
  events: string[],
): HandleAccountInputResult | undefined => {
  const pending = account.pendingFrame;
  const belowOwnProof = isPendingBelowOwnProof(account);
  if (
    !pending
    || !(belowOwnProof || isWithdrawable(pending))
    || hasSignedSettlement(account)
    || proof.nonce !== Number(account.currentDisputeProofNonce ?? 0) + 1
    || proof.proofBodyHash.toLowerCase()
      !== buildAccountProofBodyFromJurisdictions(jurisdictions, account).proofBodyHash.toLowerCase()
  ) return undefined;
  if (!belowOwnProof && entityTimestamp - pending.timestamp < REFUSED_FRAME_MIN_AGE_MS) {
    events.push(`⏳ Frame ${pending.height} refused while fresh: the clocks disagree, waiting for the next resend`);
    return accountInputApplied({ events });
  }
  storeCounterpartyDisputeHanko(account, proof);
  rollbackPendingFrame(account, events);
  return accountInputApplied({ events, pendingFrameWithdrawn: true });
};
