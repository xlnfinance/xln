import type { AccountFrame, AccountInput, AccountOutput, AccountReplica } from '../../../types/account';
import type { HankoString } from '../../../types/hanko';
import type { AccountConsensusContext } from '../context';
import type { AccountInputSecurityContext } from '../dispute/deadline-policy';
import type { ValidatedCounterpartyDisputeHanko } from '../dispute/hanko';
import type { AccountCommittedFrame, AccountFailedHtlcLock, AccountWithdrawal } from '../types';

/**
 * One Account input of the peer on its way through consensus. The lists collect what it has already changed: that
 * stands, whatever becomes of the rest of the input. A phase that refuses the input throws
 * `AccountInputEvidenceError`, and `applyAccountInput` turns it into the typed rejection.
 */
export type AccountInputSession = {
  readonly context: AccountConsensusContext;
  readonly account: AccountReplica;
  readonly input: AccountInput;
  readonly securityContext: AccountInputSecurityContext;
  readonly events: string[];
  readonly timedOutHashlocks: AccountFailedHtlcLock[];
  readonly committedFrames: AccountCommittedFrame[];
  readonly candidateEffects: AccountOutput[];
  /** Our frame that the peer's ACK refused, before the peer's own frame is judged. */
  withdrawal?: AccountWithdrawal;
};

/** The frame that the peer proposes with this input. */
export type IncomingAccountFrame = Readonly<{
  frame: AccountFrame;
  frameHanko: HankoString | undefined;
  proposerIsLeft: boolean;
  /** The peer's dispute proof of the state after this frame, its Hanko already verified. */
  dispute: ValidatedCounterpartyDisputeHanko | undefined;
}>;
