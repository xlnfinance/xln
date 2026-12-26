import type { AccountFrame, AccountInput, AccountOutput, AccountTx } from '../../types/account';
import type { HankoString } from '../../types/hanko';
import type { AccountTxRejection } from '../tx/apply-types';
import type { AccountInputRejectionCode } from '../input/input-rejection';
import type { CrossJurisdictionOpeningRefusal } from '../../types/cross-jurisdiction';

export type AccountConsensusHashToSign = {
  hash: string;
  type: 'accountFrame' | 'dispute';
  context: string;
};

export type AccountSwapOfferCreated = {
  offerId: string;
  makerIsLeft: boolean;
  fromEntity: string;
  toEntity: string;
  accountId?: string;
  giveTokenId: number;
  giveAmount: bigint;
  wantTokenId: number;
  wantAmount: bigint;
  maxFee: bigint;
  minNetReceive: bigint;
  priceTicks?: bigint | undefined;
  timeInForce?: 0 | 1 | 2 | undefined;
};

export type AccountCommittedFrame = {
  frame: AccountFrame;
  proposerIsLeft: boolean;
  committedViaNewFrame: boolean;
};

export type AccountFailedLendingDisbursement = Readonly<Extract<AccountTx, { type: 'lending_disburse' }>['data']>;

export type AccountFailedDirectPayment = { data: Extract<AccountTx, { type: 'direct_payment' }>['data']; reason: string };

/** An own transaction that left the queue for good and has no failure event of its own kind. */
export type AccountRefusedTransaction = { tx: AccountTx; reason: string };

export type AccountFailedHtlcLock = {
  hashlock: string;
  reason: string;
};

/** A lock that left this Account for good before it opened its order. The parent Entity ends the order. */
export type AccountEndedOpening = Readonly<{ orderId: string; reason: CrossJurisdictionOpeningRefusal }>;

export type AccountInputDisputeRequired = Readonly<{
  reason: string;
  evidenceSecrets: Array<{ hashlock: string; secret: string }>;
  signedFrame?: {
    frame: AccountFrame;
    frameHanko: HankoString;
  };
}>;

export type HandleAccountInputRejection =
  | Readonly<{ kind: 'input'; code: AccountInputRejectionCode; message: string }>
  | Readonly<{ kind: 'tx'; tx: AccountTxRejection; message: string }>
  | Readonly<{ kind: 'validation'; message: string }>;

/**
 * FX-3 (proofs/fixes.md D4): one enqueue row rejected at admission, reported
 * as typed data on an otherwise applied input. A conflicting j-claim must not
 * halt the account, so the input stays ok and only the offending row is
 * excluded — the enqueue counterpart of the proposal path's
 * `ProposalDroppedTransaction`.
 */
export type AccountAdmissionRejection = Readonly<{
  index: number;
  code: string;
  message: string;
}>;

type AccountConsensusOkEffects = {
  events: string[];
  hashesToSign?: AccountConsensusHashToSign[];
  candidateEffects?: AccountOutput[];
};

export type HandleAccountInputApplied = Readonly<AccountConsensusOkEffects & {
  ok: true;
  revealedSecrets?: Array<{ secret: string; hashlock: string }>;
  swapOffersCreated?: AccountSwapOfferCreated[];
  swapCancelRequests?: Array<{ offerId: string; accountId: string }>;
  swapOffersCancelled?: Array<{ offerId: string; accountId: string }>;
  admittedAccountTxCount?: number;
  admissionRejections?: readonly AccountAdmissionRejection[];
  response?: AccountInput;
  /** Locks this Entity sent and the peer released, each with the reason written in its resolve. */
  timedOutHashlocks?: AccountFailedHtlcLock[];
  committedFrames?: AccountCommittedFrame[];
  /** The peer refused our pending frame, so this input removed it. */
  pendingFrameWithdrawn?: true;
  /** Evicted local intents from a peer credit-policy refusal (never re-queued). */
  failedDirectPayments?: AccountFailedDirectPayment[];
  failedHtlcLocks?: AccountFailedHtlcLock[];
  failedLendingDisbursements?: AccountFailedLendingDisbursement[];
  refusedTransactions?: AccountRefusedTransaction[];
  /** Openings that this input refused, or that the peer refused with it. */
  endedOpenings?: AccountEndedOpening[];
}>;

/** What the end of our refused frame leaves for the parent Entity. */
export type AccountWithdrawal = Pick<
  HandleAccountInputApplied,
  | 'pendingFrameWithdrawn'
  | 'failedDirectPayments'
  | 'failedHtlcLocks'
  | 'failedLendingDisbursements'
  | 'refusedTransactions'
  | 'endedOpenings'
>;

export type HandleAccountInputRejected = Readonly<
  Pick<
    HandleAccountInputApplied,
    'committedFrames' | 'candidateEffects' | 'timedOutHashlocks' | keyof AccountWithdrawal
  > & {
    ok: false;
    disposition: 'rejected';
    rejection: HandleAccountInputRejection;
    events: string[];
  }
>;

export type HandleAccountInputDispute = Readonly<
  Pick<
    HandleAccountInputApplied,
    'committedFrames' | 'candidateEffects' | 'timedOutHashlocks' | keyof AccountWithdrawal
  > & {
    ok: false;
    disposition: 'dispute';
    disputeRequired: AccountInputDisputeRequired;
    events: string[];
  }
>;

export type HandleAccountInputResult =
  | HandleAccountInputApplied
  | HandleAccountInputRejected
  | HandleAccountInputDispute;

export type ProposalDroppedTransaction = Readonly<{
  index: number;
  txDigest: string;
  code: string;
  message: string;
  disposition: 'deferred' | 'removed';
}>;

type ProposalTrace = Readonly<{
  /** Exact rejected proposal-window rows, in original mempool order. */
  proposalDroppedTransactions: readonly ProposalDroppedTransaction[];
}>;

export type ProposeAccountFrameProposed = Readonly<
  AccountConsensusOkEffects &
    ProposalTrace & {
      ok: true;
      outcome: 'proposed';
      accountChanged: true;
      accountInput: AccountInput;
      failedHtlcLocks?: AccountFailedHtlcLock[];
      failedDirectPayments?: AccountFailedDirectPayment[];
      refusedTransactions?: AccountRefusedTransaction[];
    failedLendingDisbursements?: AccountFailedLendingDisbursement[];
      endedOpenings?: AccountEndedOpening[];
    }
>;

export type ProposeAccountFrameIdle = Readonly<
  ProposalTrace & {
    ok: true;
    outcome: 'idle';
    message: string;
    events: string[];
    accountChanged?: true;
    failedHtlcLocks?: AccountFailedHtlcLock[];
    failedDirectPayments?: AccountFailedDirectPayment[];
    refusedTransactions?: AccountRefusedTransaction[];
    failedLendingDisbursements?: AccountFailedLendingDisbursement[];
    endedOpenings?: AccountEndedOpening[];
  }
>;

export type ProposeAccountFrameRejected = Readonly<ProposalTrace & {
  ok: false;
  rejection: Readonly<{ message: string }>;
  events: string[];
}>;

export type ProposeAccountFrameResult =
  | ProposeAccountFrameProposed
  | ProposeAccountFrameIdle
  | ProposeAccountFrameRejected;
