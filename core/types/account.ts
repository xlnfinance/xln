import type { CrossJurisdictionCloseProof, CrossJurisdictionPullBinding, CrossJurisdictionSwapRoute } from './cross-jurisdiction';
import type { HankoString } from './hanko';
import type { JurisdictionEvent } from './jurisdiction-events';
import type { PaymentDeliveryMode } from './finance/payment';
import type { LendingTermId } from './finance/lending';
import type {
  AccountRebalanceShadowState,
  BilateralRebalanceFeePolicy,
  RebalanceRequestFeeState,
} from './finance/rebalance';
import type { AccountJClaimAccumulatorState, AccountJClaimProof } from './finance/account-j-claims';
import type { AccountStateCollection } from '../account/state/persistent-state-map';

// ═══════════════════════════════════════════════════════════════
// HTLC (Hash Time-Locked Contracts)
// ═══════════════════════════════════════════════════════════════

/**
 * HTLC Lock - Conditional payment held until secret reveal or timeout
 * Reference: 2024 StoredSubcontract (ChannelState.ts:4-11)
 */
export interface HtlcLock {
  lockId: string;              // Wire name only; canonical value equals hashlock.
  hashlock: string;            // keccak256(abi.encode(secret)) - 32 bytes hex
  timelock: bigint;            // Expiry timestamp (unix-ms)
  revealBeforeHeight: number;  // J-block height deadline (enforced on-chain)
  amount: bigint;              // Locked amount
  tokenId: number;             // Token being locked
  senderIsLeft: boolean;       // Who initiated (canonical direction)
  createdHeight: number;       // AccountFrame height when created
  createdTimestamp: number;    // When lock was added (for logging)

  /**
   * Integrity binding for the encrypted onion carried by the signed AccountTx.
   * The full ciphertext is transient frame input and must not inflate durable
   * Account state.
   */
  envelopeHash?: string;

}

export interface PullCommitment {
  pullId: string;
  tokenId: number;
  amount: bigint;
  claimedRatio?: number;
  claimedAmount?: bigint;
  deadline: number; // Signed absolute Unix-second reveal deadline.
  fullHash: string;
  partialRoot: string;
  crossJurisdiction: CrossJurisdictionPullBinding;
  createdHeight: number;
  createdTimestamp: number;
}

// Swap offer (limit order) committed into bilateral Account state.
//
// Every field below is written by the single canonical producer
// (`commitSwapOffer`) and rewritten together on requantization. There is no
// committed offer that legitimately lacks a price or quantized amounts, so
// consumers must never reconstruct them from a candidate.
export interface SwapOffer {
  offerId: string;              // UUID for this offer
  giveTokenId: number;          // Token maker is giving
  giveTokenDecimals: number;    // Signed unit scale used by deterministic orderbook math
  giveAmount: bigint;           // Original amount (partial fills reduce this)
  wantTokenId: number;          // Token maker wants in return
  wantTokenDecimals: number;    // Signed unit scale used by deterministic orderbook math
  wantAmount: bigint;           // Corresponding want amount (maintains ratio)
  maxFee: bigint;               // Maximum total fee authorized for this remaining offer
  minNetReceive: bigint;        // Minimum net receive authorized for this remaining offer
  priceTicks: bigint;           // Canonical limit price used for requantization after partial fills
  timeInForce?: 0 | 1 | 2;      // 0 = GTC, 1 = IOC, 2 = FOK
  makerIsLeft: boolean;         // Who created this offer (canonical direction)
  createdHeight: number;        // AccountFrame height when created
  // Quantized amounts for orderbook consistency.
  // These ensure fill ratios computed from lots match settlement amounts exactly
  quantizedGive: bigint;        // giveAmount rounded to LOT_SCALE multiple
  quantizedWant: bigint;        // wantAmount scaled proportionally
  crossJurisdiction?: CrossJurisdictionSwapRoute;
}

/** End-to-end payment notes stored locally by the canonical HTLC hashlock. */

type AccountStatus = 'active' | 'dispute_preparing' | 'disputed';

interface AccountRejectedFrameEvidence {
  reason: string;
  frame: AccountFrame;
  frameHanko: HankoString;
}


export interface AccountExternalSubcontract {
  transformerAddress: string;
  encodedBatch: string;
  allowances: Array<{
    deltaIndex: number;
    rightAllowance: bigint;
    leftAllowance: bigint;
  }>;
  // Runtime arguments are late adversarial evidence. Only optional commitments
  // belong to mutually signed account state; raw secrets stay outside it.
  leftArgumentsHash?: string;
  rightArgumentsHash?: string;
}

/** Bilaterally signed term obligation. The existing subcontract tree owns the
 * outstanding claim; the bank portfolio is its servicing view.
 * Principal was already transferred at funding. Closing pays it once and removes
 * this program in the same Account transition. */
export interface AccountLendingCovenant {
  kind: 'savings' | 'demand' | 'loan';
  tokenId: number;
  creditorIsLeft: boolean;
  principal: bigint;
  interestBps: number;
  openedAt: number;
  /** Last settled accrual checkpoint, never later than the signed accrual end. */
  accruedAt: number;
  accruedInterest: bigint;
  /** Fractional interest numerator; denominator is 10,000 * termMs. */
  interestRemainder: bigint;
  termMs: number;
  /** Signed simple-interest extension after maturity; zero for fixed savings. */
  lateMs: number;
}

export type AccountSubcontract = AccountExternalSubcontract | AccountLendingCovenant;

export type AccountLendingIntentKind =
  | 'fund'
  | 'borrow'
  | 'repay'
  | 'disburse'
  | 'close-request'
  | 'close-early'
  | 'close-mature'
  | 'close-payout'
  | 'dispute-close'
  | 'credit-request';

/** Immutable jurisdiction-stack identity shared by both Account replicas. */
export type AccountStateDomain = {
  chainId: number;
  depositoryAddress: string;
};

/**
 * Bilateral state authenticated by `AccountFrame.accountStateRoot`.
 *
 * This is deliberately a standalone type, not a projection from
 * `AccountReplica`. The dependency direction matters: the frame commits State;
 * the local replica adds consensus coordination around that State. Adding a
 * field here is therefore a protocol change and must also update
 * `accountStateRootEntries`.
 */
export interface AccountState {
  leftEntity: string;
  rightEntity: string;
  domain: AccountStateDomain;
  watchSeed: string;
  deltas: AccountStateCollection<number, Delta>;
  locks: AccountStateCollection<string, HtlcLock>;
  swapOffers: AccountStateCollection<string, SwapOffer>;
  pulls?: AccountStateCollection<string, PullCommitment>;
  subcontracts?: AccountStateCollection<string, AccountSubcontract>;
  lendingIntents?: AccountStateCollection<string, AccountLendingIntentKind>;
  leftPendingJClaims: AccountJClaimAccumulatorState;
  rightPendingJClaims: AccountJClaimAccumulatorState;
  lastFinalizedJHeight: number;
  disputeConfig: {
    leftResponseSeconds: number;
    rightResponseSeconds: number;
  };
  jNonce: number;
  settlementWorkspace?: SettlementWorkspace;
  requestedRebalance: AccountStateCollection<number, bigint>;
  requestedRebalanceFeeState: AccountStateCollection<number, RebalanceRequestFeeState>;
  rebalanceFeePolicies?: AccountStateCollection<number, BilateralRebalanceFeePolicy>;
}

/**
 * Complete deterministic replica owned by one Entity.
 *
 * The inherited State is the bilateral commitment shared by both peers. The
 * fields declared here coordinate proposal, acknowledgement and
 * Entity-owned automation. The parent Entity may commit this wider envelope,
 * but Account-root helpers must accept `AccountState`, never the envelope.
 */
export interface CrossJurisdictionDisputeRecovery {
  /** Snapshot-positioned pull IDs whose reveal port must resolve before finalize. */
  requiredPullIds: string[];
  /** Missing = pending; otherwise the decimal fillRatio confirmed registered on this chain. */
  resultsByPullId: Record<string, string>;
  // Settle-or-0 for missing ports: abandon after the Source beneficiary's
  // signed deadline. Target may still register until the signed sum timeout.
}

export interface AccountReplica {
  /** Bilateral state authenticated by AccountFrame.accountStateRoot. */
  state: AccountState;
  status: AccountStatus; // Manual lifecycle gate for dispute freeze/reopen

  mempool: AccountTx[]; // Unprocessed account transactions
  currentFrame: AccountFrame; // Latest finalized bilateral frame; older frames live in the Runtime WAL and history views.

  // Frame-based consensus (like old_src Channel, consistent with entity frames)
  currentHeight: number; // Renamed from currentFrameId for S/E/A consistency
  pendingFrame?: AccountFrame;
  /** Exact signed proposal evidence awaiting the counterparty ACK. */
  pendingAccountInput?: Extract<AccountInput, { kind: 'ack_frame' }>;
  lastOutboundAckFrame?: {
    height: number;
    counterpartyEntityId: string;
    response: Extract<AccountInput, { kind: 'ack' }>;
  };

  /**
   * Advertise this counterparty in the owning Entity's public routing Profile.
   *
   * The Profile carries one row per pinned Account, so an unpinned Account is
   * invisible to routing and costs nothing to gossip. Only the side that opened
   * the Account pins it, which keeps the advertised graph hub-to-hub: users pin
   * their Hubs, Hubs pin the peer Hubs they opened toward, and a Hub never
   * advertises the thousands of users that opened toward it.
   */
  publicPinned?: boolean;
  // Rollback support for bilateral disagreements
  rollbackCount: number;
  lastRollbackFrameHash?: string; // Track last rollback to prevent duplicate increments

  // Removed isProposer - use isLeftEntity() function like old_src Channel.ts instead

  // Proof structures for dispute resolution
  proofHeader: {
    fromEntity: string; // Our entity ID
    toEntity: string; // Counterparty entity ID
    nextProofNonce: number; // Next nonce reserved for a fresh dispute proof.
  };
  // ProofBody is never cached. It is a deterministic projection of the frozen
  // AccountState and is rebuilt at the signing/submission boundary.
  // HANKO SYSTEM: Frame consensus + Dispute proofs
  currentFrameHanko?: HankoString;           // My hanko on current frame (bilateral consensus)
  counterpartyFrameHanko?: HankoString;      // Their hanko on current frame (bilateral consensus)
  /** One bounded, consensus-visible reminder that this Account still needs the active board Hanko. */
  boardHankoRefreshMigration?: AccountBoardHankoRefreshMigration;
  counterpartyBoardHankoRefresh?: {
    boardEpoch: number;
    frameHeight: number;
    frameHash: string;
  };

  currentDisputeProofHanko?: HankoString;              // My hanko on dispute proof (for J-machine enforcement)
  currentDisputeProofNonce?: number;                    // Nonce used in currentDisputeProofHanko
  currentDisputeProofProposerIsLeft?: boolean;
  currentDisputeProofBodyHash?: string;                // ProofBodyHash used in currentDisputeProofHanko
  currentDisputeHash?: string;                         // Exact dispute hash signed in currentDisputeProofHanko
  counterpartyDisputeProofHanko?: HankoString;         // Their hanko on dispute proof (ready for disputes)
  counterpartyDisputeProofNonce?: number;               // Nonce used in counterpartyDisputeProofHanko
  counterpartyDisputeProofProposerIsLeft?: boolean;
  counterpartyDisputeProofBodyHash?: string;           // ProofBodyHash that counterparty signed (MUST match dispute)
  counterpartyDisputeHash?: string;                    // Exact dispute hash signed in counterpartyDisputeProofHanko
  counterpartySettlementHanko?: HankoString;           // Their hanko on settlement operations
  // Do not add ProofBody/nonce/argument caches here. A dispute freezes this
  // Account before submission, so its exact proof is deterministically rebuilt
  // from the one live AccountState and checked against the two stored Hankos.
  // Caching historical positions creates a second authority and can finalize a
  // body that no longer corresponds to the live bilateral state.
  disputePrepare?: {
    // Local-only cooldown before an on-chain dispute is queued.
    //
    // The jurisdiction never sees this object. It exists to stop normal account
    // traffic, clear orderbook exposure, and wait until dispute transformer
    // arguments are stable. Counterexample: if we immediately start/counter a
    // dispute while an HTLC secret ACK or swap fill frame is still pending, the
    // calldata for the signed proof body can change after we already committed
    // the disputeStart hash.
    startedAt: number;
    readyAfter: number;
    reason: string;
    /** Cross-Entity book rows that must confirm removal before disputeStart. */
    pendingOrderbookRemovalIds?: string[];
    /** Exact start request retained until every asynchronous cleanup ACK commits. */
    startIntent?: {
      crossJurisdictionRouteId?: string;
      starterInitialArguments?: string;
      description?: string;
    };
    /** Retained across prepare → DisputeStarted so j-finality can latch it. */
    crossJurisdictionRecovery?: CrossJurisdictionDisputeRecovery;
  };

  // Active dispute state (set after disputeStart, needed for disputeFinalize)
  activeDispute?: {
    startedByLeft: boolean;           // Who initiated dispute (from on-chain)
    initialProofbodyHash: string;     // Hash committed in disputeStart
    initialNonce: number;             // Unified nonce committed by DisputeStarted
    initialProposerIsLeft: boolean;   // Signed branch author; LEFT wins equal-nonce collisions
    disputeTimeout: number;           // Absolute unix end of challenge window (seconds)
    disputeStartTimestamp?: number;   // Unix start; role deadlines derive from signed Account config
    jNonce: number;             // On-chain nonce at dispute start (replaces initialCooperativeNonce + onChainCooperativeNonce)
    starterInitialArguments: string;  // Starter-side args for initial proof
    starterCounterArguments: string;  // Starter-side args for the one known newer proof, or 0x
    starterCounterProofCommitment: string; // H(nonce, proposer role, ProofBody hash) for that exact newer proof
    observedOnChain?: boolean;        // false for local placeholder, true after DisputeStarted J-event
    observedBlockNumber?: number;     // J block where DisputeStarted was observed (watcher metadata only)
    batchNonce?: number;              // Hanko batch nonce observed with DisputeStarted when available
    selectedCounterNonce?: number;    // Highest counter-proof locked on-chain before T
    selectedCounterProofbodyHash?: string;
    selectedCounterProposerIsLeft?: boolean;
    finalizeQueued?: boolean;         // Finalize op already queued locally (single-source lifecycle guard)
    /** Target-user (nonstarter) recovery after a target-hub initiated dispute. */
    crossJurisdictionRecovery?: CrossJurisdictionDisputeRecovery;
  };

  // Withdrawal tracking (Phase 2: C→R)
  pendingWithdrawals: AccountStateCollection<string, {
    requestId: string;
    tokenId: number;
    amount: bigint;
    requestedAt: number; // Timestamp
    direction: 'outgoing' | 'incoming'; // Did we request, or did they?
    status: 'pending' | 'approved' | 'rejected' | 'timed_out';
    signature?: string; // If approved
  }>;

  // Entity-private automation state. It is persisted and committed by the
  // owning Entity machine, but excluded from the bilateral Account root and
  // never sent to the counterparty.
  shadow: {
    rebalance: AccountRebalanceShadowState;
    rejectedFrameEvidence?: AccountRejectedFrameEvidence;
  };
}

export type AccountBoardHankoRefreshMigration = {
  /** EntityRegistry.boardEpochs value of the activated local board. */
  boardEpoch: number;
  /** Latest Account frame for which a durable board Hanko refresh output was issued. */
  issuedFrameHeight?: number;
  issuedFrameHash?: string;
  reason:
    | 'pending'
    | 'issued'
    | 'account-identity-invalid'
    | 'bilateral-frame-uncertified'
    | 'certified-frame-invalid'
    | 'bilateral-dispute-uncertified'
    | 'certified-dispute-invalid'
    | 'output-route-unavailable';
};

// Account frame structure for bilateral consensus (renamed from AccountBlock)
export interface AccountFrame {
  height: number; // Renamed from frameId for S/E/A consistency
  timestamp: number;
  jHeight: number; // J-machine height agreed for HTLC deadline checks
  accountTxs: AccountTx[]; // Renamed from transitions
  prevFrameHash: string; // Hash of previous frame (creates chain linkage, not state linkage)
  accountStateRoot: string; // Canonical RLP/radix-Merkle root of bilateral Account state
  /** Derived digest cache certified by the adjacent Hanko; never Account DB authority. */
  stateHash: string;
}

export type RuntimeOverlayRecord =
  | { family: 'entity'; entityId: string }
  | { family: 'account'; entityId: string; counterpartyId: string }
  | { family: 'book'; entityId: string; pairId: string; deleted?: boolean };

type AccountInputEnvelope = {
  fromEntityId: string;
  toEntityId: string;
  domain: AccountStateDomain;
  /** Exact bilateral seconds clock; required on every routed Account input. */
  disputeConfig: AccountState['disputeConfig'];
  watchSeed?: string;
};

export type AccountDisputeHanko = {
  /**
   * Absent only while the Account output is an internal Entity-consensus draft.
   * Any routed AccountInput must have its Hanko attached before it leaves the committing
   * Entity replica; inbound validation rejects an absent Hanko.
   */
  hanko?: HankoString;
  hash: string;
  proofBodyHash: string;
  proofNonce: number;
  proposerIsLeft: boolean;
};

export type AccountAckFrame = {
  height: number;
  /** Exact Account frame committed by this acknowledgement. */
  frameHash: string;
  /** Internal Entity-consensus draft until the secondary hash reaches quorum. */
  frameHanko?: HankoString;
  disputeHanko?: AccountDisputeHanko;
};

/**
 * Board rotation changes only who may authorize an already-committed Account
 * state. It must never manufacture a new Account frame or consume a dispute
 * nonce, so the exact certified hashes travel in a separate control input.
 */
export type AccountBoardHankoRefresh = AccountAckFrame & {
  /** Exact EntityRegistry.boardEpochs value of the activated sender board. */
  boardEpoch: number;
};

export type AccountFrameProposal = {
  frame: AccountFrame;
  /** Internal Entity-consensus draft until the secondary hash reaches quorum. */
  frameHanko?: HankoString;
  disputeHanko?: AccountDisputeHanko;
};

// Channel.ts flush semantics: one delivery may acknowledge the previous frame
// and propose the next frame. Each state epoch carries its own frame Hanko and
// optional dispute Hanko. Sharing one Hanko across ACK + proposal is invalid
// because the two parts commit different account states.
export type AccountTxBatch = {
  /** Local Entity command. It never crosses an Entity or transport boundary. */
  kind: 'enqueue';
  txs: AccountTx[];
};

/**
 * Finalized jurisdiction consensus routed by the owning Entity machine.
 *
 * This command is derived from an authenticated J event already committed by
 * the parent Entity frame. It applies immediately: requiring a bilateral ACK
 * would let either counterparty veto a final on-chain result.
 */
export type AccountFinality = AccountInputEnvelope & {
  kind: 'external_finality';
  finality:
    | {
        kind: 'dispute_started';
        starterEntityId: string;
        initialProofbodyHash: string;
        initialNonce: number;
        initialProposerIsLeft: boolean;
        disputeTimeout: number;
        disputeStartTimestamp: number;
        leftResponseSeconds: number;
        rightResponseSeconds: number;
        jNonce: number;
        starterInitialArguments: string;
        starterCounterArguments: string;
        starterCounterProofCommitment: string;
        observedBlockNumber: number;
        batchNonce?: number;
      }
    | {
        kind: 'dispute_finalized';
        finalizedJNonce: number;
        finalizedTokenIds: number[];
      };
};

/** Exact child input carried by Entity and applied by the Account replica. */
export type AccountInput =
  | (AccountInputEnvelope & {
      kind: 'ack';
      ack: AccountAckFrame;
    })
  | (AccountInputEnvelope & {
      kind: 'ack_frame';
      ack?: AccountAckFrame;
      proposal: AccountFrameProposal;
    })
  | (AccountInputEnvelope & {
      kind: 'dispute';
      disputeHanko: AccountDisputeHanko;
    })
  | (AccountInputEnvelope & {
      kind: 'board_hanko_refresh';
      boardHankoRefresh: AccountBoardHankoRefresh;
    });

/**
 * Complete same-jurisdiction resting-offer projection returned to Entity.
 *
 * Account state is the sole authority for these values. Entity/orderbook must
 * never reconstruct a partial-fill remainder from the signed transaction or a
 * stale book row, because that would create a second financial formula.
 */
export type AccountSwapOfferSnapshot = Readonly<{
  offerId: string;
  leftEntity: string;
  rightEntity: string;
  giveTokenId: number;
  giveTokenDecimals: number;
  giveAmount: bigint;
  wantTokenId: number;
  wantTokenDecimals: number;
  wantAmount: bigint;
  maxFee: bigint;
  minNetReceive: bigint;
  priceTicks: bigint;
  timeInForce?: 0 | 1 | 2;
  makerIsLeft: boolean;
  createdHeight: number;
  quantizedGive: bigint;
  quantizedWant: bigint;
  crossJurisdiction?: CrossJurisdictionSwapRoute;
  /** Internal proof that this row came from the authoritative child engine. */
  accountOutputVerified?: true;
}>;

/**
 * Deterministic messages emitted by the Account machine to its parent Entity.
 *
 * Account never publishes these directly. Entity collects them in its
 * candidate; Runtime interprets them only after the enclosing Entity frame and
 * Runtime WAL commit.
 */
export type AccountOutput =
  | Readonly<{
      /**
       * Ordered follow-up emitted only when a trusted payment commits at its
       * gateway. Byte-identical values are distinct signed payment intents and
       * must never be deduplicated by Account, Entity, or Runtime batching.
       */
      kind: 'directPaymentForward';
      tokenId: number;
      amount: bigint;
      route: readonly string[];
      description?: string;
      deliveryMode: 'trusted';
      trustedGatewayEntityId: string;
    }>
  | Readonly<{
      /** Full same-j resting row after offer creation or partial resolution. */
      kind: 'swapOfferUpsert';
      offer: AccountSwapOfferSnapshot;
    }>
  | Readonly<{
      /** Same-j resting row removed by a committed full/cancel remainder resolution. */
      kind: 'swapOfferRemove';
      offerId: string;
    }>
  | Readonly<{
      /** Maker's committed same-j request for the orderbook owner to resolve. */
      kind: 'swapCancelRequest';
      offerId: string;
    }>
  | Readonly<{
      kind: 'runtimeEvent';
      eventName: string;
      data: Record<string, unknown>;
    }>
  | Readonly<{
      kind: 'debug';
      payload: Record<string, unknown>;
    }>;

// Delta structure for per-token account state (based on old_src)
export interface Delta {
  tokenId: number;
  collateral: bigint;
  ondelta: bigint; // On-chain delta
  offdelta: bigint; // Off-chain delta
  leftCreditLimit: bigint;
  rightCreditLimit: bigint;
  leftAllowance: bigint;
  rightAllowance: bigint;

  // Unified per-side holds across all transformers (HTLC/swap/settlement).
  // These fields are mandatory even when zero. Treating an absent hold as zero
  // creates two encodings for one financial state and can silently restore
  // spendable capacity to an incomplete payload.
  leftHold: bigint;
  rightHold: bigint;
}

// ═══════════════════════════════════════════════════════════════
// SETTLEMENT WORKSPACE (Bilateral Negotiation Area)
// ═══════════════════════════════════════════════════════════════

/**
 * Settlement diff - single token operation in a settlement
 * CONSERVATION LAW: leftDiff + rightDiff + collateralDiff = 0
 */
export interface SettlementDiff {
  tokenId: number;
  leftDiff: bigint;       // Change to left's reserve (+ = credit, - = debit)
  rightDiff: bigint;      // Change to right's reserve
  collateralDiff: bigint; // Change to account collateral
  ondeltaDiff: bigint;    // Change to ondelta (tracks left's share)
}

/**
 * Typed settlement operation (V1 — 4 ops)
 * Compiled to SettlementDiff[] at approve time via compileOps()
 *
 * All ops are from the PROPOSER's perspective:
 * - r2c: proposer's reserve → collateral
 * - c2r: collateral → proposer's reserve
 * - r2r: proposer's reserve → counterparty's reserve
 * - forgive: forgive debt in this token
 */
export interface DebtForgiveness {
  leftIsDebtor: boolean;
  tokenId: number;
  debtIndex: number;
  createdSeq: bigint;
}

export type SettlementOp =
  | { type: 'r2c';     tokenId: number; amount: bigint }  // Proposer reserve → collateral
  | { type: 'c2r';     tokenId: number; amount: bigint }  // Collateral → proposer reserve
  | { type: 'r2r';     tokenId: number; amount: bigint }  // Proposer reserve → counterparty reserve
  | { type: 'forgive'; leftIsDebtor: boolean; tokenId: number; debtIndex: number; createdSeq: bigint } // Forgive exact queued debt slot
  | { type: 'rawDiff'; tokenId: number; leftDiff: bigint; rightDiff: bigint; collateralDiff: bigint; ondeltaDiff: bigint };  // V1 escape hatch for complex settlements

/**
 * Settlement workspace - shared editing area per bilateral account
 *
 * Flow:
 * 1. An Account settle_transition atomically creates/updates workspace + holds.
 * 2. Each side authorizes the post-proof; only the non-executor authorizes settlementHash.
 * 3. Executor submit is an exact hash/revision Account transition.
 * 4. Submit releases workspace holds; AccountSettled finality clears the body.
 */
export interface SettlementWorkspace {
  /** Canonical bilateral identity of the exact editable workspace body. */
  workspaceHash: string;
  ops: SettlementOp[];                        // Typed operations (compiled to diffs at approve)
  compiledDiffs?: SettlementDiff[];           // Cached at approve time
  compiledForgiveDebts?: DebtForgiveness[];   // Cached at approve time

  // Hanko signatures
  leftHanko?: HankoString;                    // Left's signature on settlement
  rightHanko?: HankoString;                   // Right's signature on settlement
  settlementHash?: string;                    // Exact digest authorized by the Entity quorum

  // Metadata
  lastModifiedByLeft: boolean;                // Who last proposed/updated
  /**
   * `draft` is reserved for a future local editing phase. The current canonical
   * producer starts at `awaiting_counterparty`; retain the explicit phase so a
   * future editor does not overload that bilateral state or add a parallel type.
   */
  status: 'draft' | 'awaiting_counterparty' | 'ready_to_submit' | 'submitted';
  memo?: string;                              // Human-readable description
  revision: number;                           // Increments on each update
  createdAt: number;                          // Timestamp when created
  lastUpdatedAt: number;                      // Timestamp of last update

  // Executor: who submits batch (locked after any hanko)
  executorIsLeft: boolean;

  // Nonce tracking (for invalidating old dispute proofs)
  nonceAtSign?: number;                       // nonce when signing

  // Post-settlement dispute proofs (nonce+1)
  // Settlement increments on-chain nonce. Old dispute proofs become invalid.
  // These pre-signed proofs at nonce+1 become active after settlement passes.
  // proofBodyHash is unchanged by settlement (settlement modifies ondelta/collateral,
  // not offdelta — and proofBody only hashes offdelta).
  postSettlementDisputeProof?: {
    leftHanko?: HankoString;                  // Left's dispute hanko at nonce+1
    rightHanko?: HankoString;                 // Right's dispute hanko at nonce+1
    disputeHash: string;                      // Exact hash signed by both post-settlement hankos
    proofBodyHash: string;                    // Same as pre-settlement (offdelta unchanged)
    nonce: number;                            // = nonceAtSign + 1 (replaces cooperativeNonce)
    proposerIsLeft: boolean;                  // Signed branch author for equal-nonce ordering
  };
}

// Derived account balance information per token
export interface DerivedDelta {
  delta: bigint;
  collateral: bigint;
  inCollateral: bigint;
  outCollateral: bigint;
  inOwnCredit: bigint;
  outPeerCredit: bigint;
  inAllowance: bigint;
  outAllowance: bigint;
  totalCapacity: bigint;
  ownCreditLimit: bigint;
  peerCreditLimit: bigint;
  inCapacity: bigint;
  outCapacity: bigint;
  outOwnCredit: bigint;
  inPeerCredit: bigint;
  peerCreditUsed: bigint;  // Credit peer lent that we're using
  ownCreditUsed: bigint;   // Credit we lent that peer is using
  outTotalHold: bigint;    // Unified hold deducted from out capacity
  inTotalHold: bigint;     // Unified hold deducted from in capacity
  ascii: string; // ASCII visualization from deriveDelta (like old_src)
}

// Account transaction types
export type AccountTx =
  | { type: 'direct_payment'; data: { tokenId: number; amount: bigint; route: string[]; description?: string; fromEntityId: string; toEntityId: string; deliveryMode: Extract<PaymentDeliveryMode, 'direct' | 'trusted'>; trustedGatewayEntityId?: string } }
  | {
      type: 'lending_fund';
      data: {
        positionId: string;
        hubEntityId: string;
        lenderEntityId: string;
        tokenId: number;
        amount: bigint;
        termId: LendingTermId;
        interestBps: number;
      };
    }
  | {
      type: 'lending_rate';
      data: {
        positionId: string;
        hubEntityId: string;
        lenderEntityId: string;
        tokenId: number;
        claimHash: string;
        interestBps: number;
      };
    }
  | {
      type: 'lending_borrow_request';
      data: {
        requestId: string;
        hubEntityId: string;
        borrowerEntityId: string;
        tokenId: number;
        amount: bigint;
        termId: LendingTermId;
        maxInterestBps: number;
        maxLateMs: number;
        expiresAt: number;
      };
    }
  | {
      type: 'lending_repay';
      data: {
        loanId: string;
        hubEntityId: string;
        borrowerEntityId: string;
        tokenId: number;
        /** Maximum authorized debit; the Account settles its exact committed-time quote. */
        amount: bigint;
        /** Bind a partial debit to one signed claim state; stale retries reject. */
        claimHash: string;
      };
    }
  | {
      type: 'lending_disburse';
      data: {
        loanId: string;
        requestId: string;
        maxInterestBps: number;
        maxLateMs: number;
        lateMs: number;
        expiresAt: number;
        hubEntityId: string;
        borrowerEntityId: string;
        tokenId: number;
        amount: bigint;
        termId: LendingTermId;
        interestBps: number;
      };
    }
  | {
      type: 'lending_close_request';
      data: {
        positionId: string;
        hubEntityId: string;
        lenderEntityId: string;
      };
    }
  | {
      type: 'lending_close_payout';
      data: {
        positionId: string;
        hubEntityId: string;
        lenderEntityId: string;
        tokenId: number;
        amount: bigint;
      };
    }
  | { type: 'add_delta'; data: { tokenId: number } }
  | { type: 'set_credit_limit'; data: { tokenId: number; amount: bigint } }
  | {
      // The proposer (requester) asks its counterparty to extend credit to it.
      // Committing records only the replay intent `credit:<requestId>`; a hub
      // counterparty answers with its own `set_credit_limit` after commit.
      type: 'credit_request';
      data: { requestId: string; requesterEntityId: string; tokenId: number; amount: bigint };
    }
  | {
      type: 'request_collateral';
      data: {
        tokenId: number;
        amount: bigint;       // Requested collateral deposit amount (R→C)
        feeTokenId?: number;  // Optional fee token (defaults to tokenId)
        feeAmount: bigint;    // Prepaid fee debited immediately in the request_collateral frame
        policyVersion: number; // Hub fee-policy version used to compute feeAmount
      };
    }
  | {
      type: 'rebalance_refund';
      data: {
        requestId: string;
        requestTokenId: number;
        amount: bigint;
        reason: 'policy_mismatch' | 'timeout' | 'fee_too_low' | 'manual';
      };
    }
  | {
      type: 'rebalance_policy';
      data: {
        noticePeriodSeconds?: number;
        tokenId: number;
        policyVersion: number;
        baseFee: bigint;
        liquidityFeeBps: bigint;
        gasFee: bigint;
      };
    }
  // === HTLC TRANSACTION TYPES ===
  | {
      type: 'htlc_lock';
      data: {
        lockId: string;
        hashlock: string;
        timelock: bigint;
        revealBeforeHeight: number;
        amount: bigint;
        tokenId: number;
        deliveryMode?: Extract<PaymentDeliveryMode, 'instant' | 'async'>;
        envelope?: import('../protocol/htlc/multi-recipient').OpaqueHtlcCiphertext;
      };
    }
  | {
      type: 'htlc_resolve';
      data:
        | {
            lockId: string;
            outcome: 'secret';
            secret: string;
          }
        | {
            lockId: string;
            outcome: 'error';
            reason?: string;
          };
    }
  | {
      type: 'cross_pull_lock';
      data: {
        pullId: string;
        tokenId: number;
        amount: bigint;
        fullHash: string;
        partialRoot: string;
        deadline: number;
        crossJurisdiction: CrossJurisdictionPullBinding;
        crossJurisdictionRoute: CrossJurisdictionSwapRoute;
      };
    }
  | {
      type: 'cross_pull_close';
      data: {
        pullId: string;
        binary: string;
        proof: CrossJurisdictionCloseProof;
        /** Cooperative source-leg spend; dispute still uses the signed proof ratio. */
        executionAmount?: bigint;
      };
    }
  // === SWAP TRANSACTION TYPES ===
  | {
      type: 'swap_offer';
      data: {
        offerId: string;          // UUID, not array index
        giveTokenId: number;
        giveTokenDecimals: number;
        giveAmount: bigint;
        wantTokenId: number;
        wantTokenDecimals: number;
        wantAmount: bigint;       // at this ratio
        maxFee: bigint;           // Maximum fee across the full offered amount
        minNetReceive: bigint;    // Minimum net receive across the full offered amount
        // Explicit limit price in ORDERBOOK_PRICE_SCALE ticks (quote per 1 base).
        // Optional because an order may express only give/want amounts; the
        // Account transition then derives the canonical tick before committing.
        priceTicks?: bigint;
        timeInForce?: 0 | 1 | 2;  // 0 = GTC, 1 = IOC, 2 = FOK
        crossJurisdiction?: CrossJurisdictionSwapRoute;
      };
    }
  | {
      // Maker proposes cancellation; counterparty/hub resolves via swap_resolve.
      type: 'swap_cancel_request';
      data: {
        offerId: string;
      };
    }
  | {
      type: 'swap_resolve';
      data: {
        offerId: string;
        fillRatio: number;        // Coarse 0-65535 ratio; this is the on-chain uint16 dispute form.
        fillNumerator?: bigint;   // Exact fill ratio numerator.
        fillDenominator?: bigint; // Exact fill ratio denominator.
        cancelRemainder: boolean; // true = fill + cancel, false = fill + keep open
        comment?: string;
        feeTokenId?: number;
        feeAmount?: bigint;
        // Optional exact execution amounts from orderbook fills.
        // Settlement uses these amounts directly.
        executionGiveAmount?: bigint;
        executionWantAmount?: bigint;
        // Canonical resting offer state from the matcher/book.
        // Used to keep partial-fill remainder math identical to the book view.
        // These fields let the disk-backed lifecycle reader render an exact
        // historical price without inventing a second orderbook formula.
        restingGiveTokenId?: number;
        restingWantTokenId?: number;
        restingPriceTicks?: bigint;
        restingGiveAmount?: bigint;
        restingWantAmount?: bigint;
        restingQuantizedGive?: bigint;
        restingQuantizedWant?: bigint;
      };
    }
  // === ATOMIC SETTLEMENT WORKSPACE TRANSITION ===
  | {
      type: 'settle_transition';
      data:
        | {
            kind: 'upsert';
            revision: number;
            previousWorkspaceHash?: string;
            ops: SettlementOp[];
            executorIsLeft: boolean;
            memo?: string;
          }
        | {
            kind: 'submit' | 'clear';
            revision: number;
            workspaceHash: string;
          }
        | {
            /**
             * One side's exact authorization, ordered by bilateral Account
             * consensus: the post-settlement dispute proof, and settlementHash
             * only when this step also hands the settlement to its executor.
             */
            kind: 'hanko';
            revision: number;
            workspaceHash: string;
            settlementNonce: number;
            settlementHash?: string;
            settlementHanko?: HankoString;
            postProof: {
              nonce: number;
              proposerIsLeft: boolean;
              proofBodyHash: string;
              disputeHash: string;
              hanko?: HankoString;
            };
          };
    }
  | {
      type: 'j_event_claim';
      data: {
        jHeight: number;
        jBlockHash: string;
        events: JurisdictionEvent[];
        /** Deterministic Patricia witnesses added by the Account proposer. */
        leftProof?: AccountJClaimProof;
        rightProof?: AccountJClaimProof;
      };
    };

// ═══════════════════════════════════════════════════════════════════════════
// J-BLOCK CONSENSUS (Multi-signer agreement on J-machine state)
// ═══════════════════════════════════════════════════════════════════════════
//
