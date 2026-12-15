/**
 * Withdraw a signed frame that its receiver can never accept.
 *
 * P signed F at H+1 with dispute proof nonce n. F reached Q too late for a term
 * priced by the clock, and Q's clock only grows, so Q never ACKs F. Q signs the
 * unchanged committed state H once more at nonce n+1. That Hanko is P's only
 * authority to drop F: if Q starts a dispute with F (n), P answers with H (n+1).
 * P never withdraws by its own clock, because Q may have accepted F already.
 */
import type { AccountFrame, AccountInput, AccountReplica } from '../../../types/account';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { copyAccountDisputeConfig, copyAccountStateDomain } from '../../../protocol/state/account-input-clone';
import { getMinimumSafeSettlementNonce } from '../../../protocol/settlement/operations';
import { MAX_REFUSED_PROOF_NONCE_STEP, REFUSED_FRAME_MIN_AGE_MS } from '../constants';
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

export const refuseStaleFrame = (
  jurisdictions: AccountJurisdictionView,
  account: AccountReplica,
  input: AccountInput,
  proposerIsLeft: boolean,
  frameProof: ValidatedCounterpartyDisputeHanko | undefined,
  reason: string,
  events: string[],
): HandleAccountInputResult => {
  // No signed state exists before H=1, and a settlement Hanko already took the
  // next nonce. F was never replayed, so its nonce is only a claim: without the
  // limit a peer could spend every nonce of the Account with one frame.
  if (
    account.currentHeight === 0
    || account.state.settlementWorkspace?.nonceAtSign !== undefined
    || !frameProof
    || frameProof.nonce > getMinimumSafeSettlementNonce(account) + MAX_REFUSED_PROOF_NONCE_STEP
  ) return rejectAccountInput('ACCOUNT_INPUT_FRAME_DEADLINE_INVALID', reason, events);

  const nonce = frameProof.nonce + 1;
  const { proofBodyHash } = buildAccountProofBodyFromJurisdictions(jurisdictions, account);
  const hash = createDisputeProofHashWithNonce(
    account.state, proofBodyHash, getAccountStateDomain(account.state), nonce, proposerIsLeft,
  );
  const draft = { hash, nonce, proofBodyHash, proposerIsLeft };
  const own = {
    nonce: Number(account.currentDisputeProofNonce ?? 0),
    proposerIsLeft: account.currentDisputeProofProposerIsLeft,
  };
  // Only RIGHT gets here with its own frame pending. One signed before this
  // refusal loses to F and must be signed again. One signed after it (a resent
  // F, n+2) already stands above both, so the same answer goes out once more.
  if (beatsDisputeProof(draft, own)) {
    rollbackPendingFrame(account, events);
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
  if (
    !pending
    || !isWithdrawable(pending)
    || proof.nonce !== Number(account.currentDisputeProofNonce ?? 0) + 1
    || proof.proofBodyHash.toLowerCase()
      !== buildAccountProofBodyFromJurisdictions(jurisdictions, account).proofBodyHash.toLowerCase()
  ) return undefined;
  if (entityTimestamp - pending.timestamp < REFUSED_FRAME_MIN_AGE_MS) {
    events.push(`⏳ Frame ${pending.height} refused while fresh: the clocks disagree, waiting for the next resend`);
    return accountInputApplied({ events });
  }
  storeCounterpartyDisputeHanko(account, proof);
  rollbackPendingFrame(account, events);
  return accountInputApplied({ events });
};
