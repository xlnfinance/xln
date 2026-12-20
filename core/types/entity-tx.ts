import type { JurisdictionEventData } from './jurisdiction-events';
import type { JHistoryAnchorClaimData } from '../jurisdiction/machine/j-event-range-validation';
import type { JHistoryAnchorValues } from '../jurisdiction/machine/state-anchor/proven-values-root';
import type { AccountInput, AccountState, AccountStateDomain, SettlementOp } from './account';
import type { CrossJurisdictionCloseProof, CrossJurisdictionSwapRoute } from './cross-jurisdiction';
import type { LendingTermId } from './finance/lending';
import type { ProposalAction } from '../entity/types';
import type { PaymentDeliveryMode } from './finance/payment';
import type { ProfileEntityKind, ProfileEntitySector } from '../entity/profile';
import type { ObservedMarketQuoteBookRecord } from '../account/credit-policy/types';

type ProfileUpdateTx = {
  name?: string;
  entityKind?: ProfileEntityKind | null;
  sectors?: ProfileEntitySector[];
  avatar?: string;
  bio?: string;
  website?: string;
};

export type SignedEntityCommandV1 = Readonly<{
  version: 1;
  entityId: string;
  /** Trusted jurisdiction-stack commitment, recomputed from EntityState. */
  stackKey: string;
  /** Exact current board encoded as on-chain validator EOAs + weights. */
  boardHash: string;
  /** Trusted activation epoch from the local certified board registry; lazy entities stay at zero. */
  boardEpoch: number;
  /** Consensus board identity. Numeric aliases stay aliases. */
  authorSignerId: string;
  /** EOA bound to authorSignerId by the certified manifest/current board. */
  authorSigner: string;
  /** Strictly sequential inside the exact current boardHash + boardEpoch namespace. */
  nonce: bigint;
  txsHash: string;
  txs: EntityTx[];
  signature: string;
}>;

export type EntityCommandNonceState = {
  version: 1;
  boardHash: string;
  boardEpoch: number;
  /** One bounded retry/equivocation fence per current board alias. */
  bySigner: Map<string, {
    nonce: bigint;
    commandHash: string;
  }>;
};

/**
 * Bounded Entity-owned work that follows one exact bilateral settlement.
 *
 * Account consensus never interprets these actions. The proposing Entity
 * commits the plan, binds it to the resulting workspace hash, and materializes
 * it only after both Account replicas have committed `ready_to_submit`.
 */
type SettlementContinuationAction =
  | {
      type: 'r2r';
      toEntityId: string;
      tokenId: number;
      amount: bigint;
    }
  | {
      type: 'r2e';
      receivingEntity: string;
      tokenId: number;
      amount: bigint;
    }
  | {
      type: 'r2c';
      counterpartyId: string;
      receivingEntityId?: string;
      tokenId: number;
      amount: bigint;
    };

type SettlementContinuationPlan = {
  actions: SettlementContinuationAction[];
  broadcast: boolean;
};

export type PendingSettlementContinuation = SettlementContinuationPlan & {
  workspaceHash: string;
};

type EntityTxPayload =
  | {
      /** Independently authored board-member command; validators replay and verify it. */
      type: 'entityCommand';
      data: SignedEntityCommandV1;
    }
  | {
      /**
       * Cross-j effect emitted by a committed source Entity frame. Runtime
       * applies a local sibling immediately or publishes the same wrapper in
       * its authenticated, committed flat outbox for a remote Runtime.
       */
      type: 'runtimeOutput';
      data: {
        protocol: 'cross-j';
        sourceEntityId: string;
        sourceSignerId: string;
        targetEntityId: string;
        entityTxs: EntityTx[];
      };
    }
  | {
      /**
       * Consensus-visible scheduler marker. The local runtime may create it
       * only for its proposer replica; validators replay the same crontab work
       * from this exact payload when checking the proposed entity frame.
       */
      type: 'scheduledWake';
      data: {
        version: 1;
        proposerSignerId: string;
        dueAt: number;
        jobs: Array<{
          kind: 'hook' | 'task';
          id: string;
          dueAt: number;
        }>;
      };
    }
  | {
      /**
       * Consensus-visible re-emission marker for retained Account proposals.
       *
       * Outbox delivery is best effort and nothing is ever resent silently, so
       * a peer that was offline at dispatch time leaves this Entity holding an
       * unanswered `pendingFrame` plus the exact `pendingAccountInput` bytes it
       * already signed. When that peer becomes deliverable again, the local
       * runtime may create this marker only for its proposer replica; every
       * validator replays the same list from committed EntityState and re-emits
       * the same retained bytes. It never rebuilds, replaces or drops a frame.
       */
      type: 'proposeAccountsNow';
      data: {
        version: 1;
        proposerSignerId: string;
        /** Lowercase counterparty entity ids, strictly ascending and unique. */
        counterparties: string[];
      };
    }
  | {
      type: 'chat';
      data: { from: string; message: string };
    }
  | {
      type: 'chatMessage';
      data: {
        message: string;
        timestamp: number;
        metadata?: {
          type: string;
          counterpartyId?: string;
          height?: number;
          frameAge?: number;
          tokenId?: number;
          rebalanceAmount?: string;
          [key: string]: unknown; // Allow additional rebalance metadata
        };
      };
    }
  | {
      type: 'propose';
      data: { action: ProposalAction; proposer: string };
    }
  | {
      type: 'vote';
      data: { proposalId: string; voter: string; choice: 'yes' | 'no' | 'abstain'; comment?: string };
    }
  | {
      type: 'profile-update';
      data: {
        profile: ProfileUpdateTx & {
          entityId: string;
        };
        /** This Hub explicitly advertises an existing committed Account in its own signed Profile. */
        pinPublicAccount?: string;
      };
    }
  | {
      type: 'j_event';
      data: JurisdictionEventData;
    }
  | {
      /** Signed anchor start in place of the genesis fold; only valid before any J finality. */
      type: 'j_anchor';
      data: JHistoryAnchorClaimData & { values: JHistoryAnchorValues };
    }
  | {
      type: 'accountInput';
      /** Exact child Account input committed by the parent Entity frame. */
      data: AccountInput;
    }
  | {
      type: 'openAccount';
      data: {
        targetEntityId: string;
        /** Bilaterally agreed seconds clock, ordered by canonical left/right entity id. */
        disputeConfig: AccountState['disputeConfig'];
        accountDomain?: AccountStateDomain; // Materialized from committed Entity jurisdiction before signing
        watchSeed?: string;    // Generated at runtime ingress; fixed for this bilateral account
        creditAmount?: bigint;  // Optional: extend credit in same frame as add_delta
        tokenId?: number;       // Token for credit (default: 1 = USDC)
        /**
         * Advertise this counterparty in our public routing Profile.
         *
         * Accounts are opened toward a routable Hub, so the opener pins by
         * default. An inbound opener is never automatically pinned. A receiving
         * Hub can independently consent via profile-update after the first ACK.
         */
        pinPublic?: boolean;
        rebalancePolicy?: {
          r2cRequestSoftLimit: bigint;
          hardLimit: bigint;
          maxAcceptableFee: bigint;
        };
      };
    }
  | {
      type: 'directPayment';
      data: {
        targetEntityId: string;
        tokenId: number;
        amount: bigint;
        route: string[]; // Full path from source to target
        description?: string;
        deliveryMode: Extract<PaymentDeliveryMode, 'direct' | 'trusted'>;
        trustedGatewayEntityId?: string;
      };
    }
  | {
      type: 'htlcPayment';
      data: {
        targetEntityId: string;
        tokenId: number;
        amount: bigint;
        /** Caller-authorized maximum gross first-hop lock, including all route fees. */
        maxSenderDebit: bigint;
        route: string[]; // Full path from source to target
        description?: string;
        deliveryMode: Extract<PaymentDeliveryMode, 'instant' | 'async'>;
        startedAtMs?: number;
        /** Optional local caller commitment; the preimage never enters consensus. */
        hashlock?: string;
      };
    }
  | {
      // Resolve a direct/account HTLC when the preimage is known.
      type: 'resolveHtlcLock';
      data: {
        counterpartyEntityId: string;
        lockId: string;
        secret: string;
        crossJurisdictionRouteId?: string;
        description?: string;
      };
    }
  | {
      type: 'crossPullClose';
      data: {
        counterpartyEntityId: string;
        pullId: string;
        binary: string;
        proof: CrossJurisdictionCloseProof;
        route?: CrossJurisdictionSwapRoute;
        description?: string;
      };
    }
  | {
      // Request hub collateralization on a bilateral account (prepaid fee model)
      type: 'requestCollateral';
      data: {
        counterpartyEntityId: string;
        tokenId: number;
        amount: bigint;
        feeTokenId?: number;
        feeAmount: bigint;
        policyVersion: number;
      };
    }
  | {
      type: 'prepareDispute';
      data: {
        counterpartyEntityId: string;
        description?: string;
        minCooldownMs?: number;
        /** Internal cross-j recovery binding retained until remote book cleanup ACKs. */
        crossJurisdictionRouteId?: string;
        /** Dynamic evidence; a malformed wrapper becomes empty and the signed transformer decides. */
        starterInitialArguments?: string;
      };
    }
  | {
      type: 'disputeStart';
      data: {
        counterpartyEntityId: string;
        /** Exact committed route authorizing a target user to force its source-side dispute. */
        crossJurisdictionRouteId?: string;
        starterInitialArguments?: string;
        starterCounterArguments?: string;
        description?: string;
      };
    }
  | {
      type: 'registerCrossJurisdictionSwap';
      data: {
        route: CrossJurisdictionSwapRoute;
      };
    }
  | {
      type: 'prepareCrossJurisdictionSwap';
      data: {
        route: CrossJurisdictionSwapRoute;
      };
    }
  | {
      /** Source-hub default proposer publishes public ladder commitments; its seed stays local. */
      type: 'materializeCrossJurisdictionSwap';
      data: {
        proposerSignerId: string;
        route: CrossJurisdictionSwapRoute;
      };
    }
  | {
      /** Source-hub default proposer reveals only the committed fill; validators verify the public proof. */
      type: 'materializeCrossJurisdictionClear';
      data: {
        proposerSignerId: string;
        orderId: string;
        binary: string;
        proof: CrossJurisdictionCloseProof;
      };
    }
  | {
      type: 'crossJurisdictionFillNotice';
      data: {
        orderId: string;
        routeHash?: string;
        fillSeq: number;
        cumulativeFillRatio: number; // Coarse 0-65535 ratio; this is the on-chain uint16 dispute form.
        cumulativeExecutionSourceAmount: bigint;
        cumulativeExecutionTargetAmount: bigint;
        cancelRemainder?: boolean;
      };
    }
  | {
      type: 'requestCrossJurisdictionClear';
      data: {
        orderId: string;
        cancelRemainder?: boolean;
        route?: CrossJurisdictionSwapRoute;
      };
    }
	  | {
	      type: 'crossJurisdictionSalvage';
	      data: {
	        routeId: string;
        binary: string;
        fillRatio: number;
        sourceEntityId: string;
        sourceCounterpartyEntityId: string;
	        observedAt?: number;
	      };
	    }
  | {
      /**
       * Sibling fanout: any dispute observed on one cross-j leg instructs the
       * other sibling to prepareDispute on its leg so both clocks start and
       * reveals/ports can land before either T expires. Wall-clock T may
       * differ across chains; equal delay *config* is the prepare-time rule.
       */
      type: 'crossJurisdictionForceSiblingDispute';
      data: {
        routeId: string;
        observedCounterpartyEntityId: string;
        observedAt?: number;
      };
    }
  | {
      type: 'orderbookSweepCrossJurisdiction';
      data: {
        reason?: string;
      };
    }
  | {
      type: 'admitCrossJurisdictionBookOrder';
      data: {
        route: CrossJurisdictionSwapRoute;
        reason?: string;
      };
    }
  | {
      type: 'removeCrossJurisdictionBookOrder';
      data: {
        orderId: string;
        sourceEntityId: string;
        /** Present only when the source Account requires a committed book-removal ACK. */
        sourceAccountId?: string;
        route?: CrossJurisdictionSwapRoute;
        reason?: string;
      };
    }
  | {
      /** Committed canonical-book ACK; never emitted before removal commits. */
      type: 'crossJurisdictionBookOrderRemoved';
      data: {
        orderId: string;
        sourceEntityId: string;
        sourceAccountId: string;
        route: CrossJurisdictionSwapRoute;
        removedAt: number;
        reason?: string;
      };
    }
  | {
      type: 'disputeFinalize';
      data: {
        counterpartyEntityId: string;
        description?: string;
      };
    }
  | {
      // External-token-to-reserve: queue ERC20 deposit into entity jBatch.
      // On broadcast, the batch must be submitted by the entity signer EOA.
      type: 'e2r';
      data: {
        contractAddress: string;
        targetEntityId?: string;
        tokenType?: number;
        externalTokenId?: bigint;
        internalTokenId?: number;
        amount: bigint;
      };
    }
  | {
      type: 'r2c';
      data: {
        counterpartyId: string; // Which account to add collateral to
        receivingEntityId?: string; // Optional target entity for remote reserve->account funding
        tokenId: number;
        amount: bigint;
        // Optional: rebalance fee collection (atomic with deposit)
        rebalanceQuoteId?: number;      // References accepted quote
        rebalanceFeeTokenId?: number;   // Fee token (1 = USDT)
        rebalanceFeeAmount?: bigint;    // Must match accepted quote
      };
    }
  | {
      type: 'r2r';
      data: {
        toEntityId: string; // Recipient entity
        tokenId: number;
        amount: bigint;
      };
    }
  | {
      // r2e: Entity withdraws reserve balance to an external EOA address encoded as bytes32.
      // Declarative at entity layer; J-batch execution handles the actual token transfer.
      type: 'r2e';
      data: {
        receivingEntity: string; // bytes32-encoded external EOA destination
        tokenId: number;
        amount: bigint;
      };
    }
  | {
      // J-Broadcast: Entity broadcasts accumulated jBatch to J-machine
      type: 'j_broadcast';
      data: {
        hankoSignature?: string; // Optional hanko seal for the batch
        feeOverrides?: {
          gasBumpBps?: number;
          maxFeePerGasWei?: string;
          maxPriorityFeePerGasWei?: string;
        };
      };
    }
  | {
      /** Collective-only transfer from this numbered Entity's ERC1155 balance. */
      type: 'entityRegistryTransfer';
      data: {
        to: string;
        tokenId: bigint;
        amount: bigint;
      };
    }
  | {
      /** Collective-only release to an explicit quorum-selected custodian. */
      type: 'entityRegistryReleaseControlShares';
      data: {
        recipientAddress: string;
        controlAmount: bigint;
        dividendAmount: bigint;
        purpose: string;
      };
    }
  | {
      /** Collective-only cancellation of the exact current EntityRegistry action. */
      type: 'entityRegistryCancelAction';
      data: {
        actionHash: string;
      };
    }
  | {
      /** Current shareholder Entity quorum (or own board when authority='board') proposes a board update. */
      type: 'entityRegistryProposeControlBoard';
      data: {
        targetEntityId: string;
        newBoardHash: string;
        actionNonce: bigint;
        supporterVotes?: Array<{ entityId: string; hankoSignature: string }>;
        authority?: 'board' | 'control';
      };
    }
  | {
      /** Permissionless liveness call after the proposal delay has elapsed. */
      type: 'entityRegistryActivateBoard';
      data: { targetEntityId: string };
    }
  | {
      /**
       * Exact post-activation Entity authority preimage. The preceding
       * certified BoardActivated J range is the authority; these bytes only
       * let validators deterministically materialize that on-chain decision.
       */
      type: 'boardHandover';
      data: {
        board: Pick<
          import('../entity/types').ConsensusConfig,
          'mode' | 'threshold' | 'validators' | 'shares'
        >;
      };
    }
  | {
      // J-Rebroadcast: resend current sentBatch with same nonce/hash and optional fee bump.
      type: 'j_rebroadcast';
      data: {
        gasBumpBps?: number; // Optional EIP-1559 bump in basis points (e.g. 1250 = +12.5%)
      };
    }
  | {
      // J-Abort-Sent-Batch: clear or requeue in-flight sentBatch.
      type: 'j_abort_sent_batch';
      data: {
        reason?: string;
        requeueToCurrent?: boolean; // true => move sentBatch ops back into current batch
      };
    }
  | {
      // J-Clear-Batch: Manually clear pending jBatch (abort stuck batch)
      // Use when: batch rejected by J-machine, want to build fresh batch
      type: 'j_clear_batch';
      data: {
        reason?: string; // Optional reason for clearing (audit trail)
      };
    }
  | {
      // Extend credit to a counterparty in bilateral account
      type: 'extendCredit';
      data: {
        counterpartyEntityId: string;
        tokenId: number;
        amount: bigint;
      };
    }
  | {
      // Ask the counterparty (a hub) to extend credit to this entity, inside
      // bilateral Account consensus (`credit_request`, id `credit-<16 hex>`).
      type: 'requestCredit';
      data: {
        counterpartyEntityId: string;
        tokenId: number;
        amount: bigint;
        requestId: string;
      };
    }
  | {
      type: 'lendingOffer';
      data: {
        positionId: string;
        hubEntityId: string;
        tokenId: number;
        amount: bigint;
        termId: LendingTermId;
        interestBps: number;
      };
    }
  | {
      type: 'lendingSetTerms';
      data: {
        chainId: number;
        depositoryAddress: string;
        tokenId: number;
        termId: LendingTermId;
        savingsInterestBps: number;
        loanInterestBps: number;
        loanLateMs: number;
        expiresAt: number;
      };
    }
  | {
      type: 'lendingApprove';
      data: {
        borrowerEntityId: string;
        tokenId: number;
        termId: LendingTermId;
        maxPrincipal: bigint;
        expiresAt: number;
        expectedJNonce?: number;
      };
    }
  | {
      type: 'lendingBorrow';
      data: {
        requestId: string;
        hubEntityId: string;
        tokenId: number;
        amount: bigint;
        termId: LendingTermId;
        maxInterestBps: number;
        maxLateMs: number;
        expiresAt: number;
      };
    }
  | {
      type: 'lendingRepay';
      data: {
        hubEntityId: string;
        loanId: string;
        tokenId: number;
        /** Maximum debit, bounded by the signed loan; no quote-time overpayment. */
        amount: bigint;
      };
    }
  | {
      type: 'lendingClosePosition';
      data: {
        hubEntityId: string;
        positionId: string;
      };
    }
  | {
      // Declare entity as hub: sets rebalance config + routing fees, announces to gossip
      type: 'setHubConfig';
      data: {
        termNoticePeriodSeconds?: number;
        hubName?: string;                   // Stable mesh hub identity; display profile name can change
        matchingStrategy?: 'amount' | 'time' | 'fee'; // Default: 'amount'
        policyVersion?: number;             // Fee-policy version (auto-counter if omitted)
        routingFeePPM?: number;             // Default: 1 (0.0001%)
        baseFee?: bigint;                   // Default: 0n
        swapTakerFeeBps?: number;           // Default: 0 (testnet hubs may set 1)
        disputeAutoFinalizeMode?: 'auto' | 'ignore';
        minCollateralThreshold?: bigint;    // Reserved for future policy gates
        c2rWithdrawSoftLimit?: bigint;              // Hub-owned collateral keep-buffer before C→R pullback
        rebalanceBaseFee?: bigint;          // Fixed rebalance fee component
        rebalanceLiquidityFeeBps?: bigint;  // Rebalance liquidity fee in bps (volume-based)
        rebalanceGasFee?: bigint;           // Flat gas recovery component
        rebalanceTimeoutMs?: number;        // Auto-refund timeout for unfulfilled prepaid requests
      };
    }
  | {
      // Entity-local bilateral creditor USD credit ceiling and optional per-token hard caps.
      type: 'setAccountCreditPolicy';
      data: {
        counterpartyEntityId: string;
        usdCreditLimitMinor: bigint | null;
        tokenHardLimits?: Record<number, bigint>;
        maxQuoteAgeMs?: number;
        maxRebalanceFeeBps?: number;
        observedQuotes?: Record<string, ObservedMarketQuoteBookRecord>;
        expectedPolicyFingerprint?: string;
      };
    }
  | {
      // User sets entity-private rebalance automation policy.
      type: 'setRebalancePolicy';
      data: {
        counterpartyEntityId: string;
        tokenId: number;
        r2cRequestSoftLimit: bigint;
        hardLimit: bigint;
        maxAcceptableFee: bigint;
      };
    }
  | {
      // Place swap offer in bilateral account (user → hub)
      type: 'placeSwapOffer';
      data: {
        counterpartyEntityId: string; // Hub
        offerId: string;
        giveTokenId: number;
        giveTokenDecimals: number;
        giveAmount: bigint;
        wantTokenId: number;
        wantTokenDecimals: number;
        wantAmount: bigint;
        maxFee: bigint;
        minNetReceive: bigint;
        // Explicit limit price in ORDERBOOK_PRICE_SCALE ticks (quote per 1 base).
        // Sent together with give/want for deterministic cross-checking.
        priceTicks?: bigint;
        timeInForce?: 0 | 1 | 2; // 0 = GTC, 1 = IOC, 2 = FOK
      };
    }
  | {
      // Request hub/counterparty to cancel maker's open swap offer (no direct self-cancel)
      type: 'proposeCancelSwap';
      data: {
        counterpartyEntityId: string;
        offerId: string;
      };
    }
  | {
      // Initialize orderbook extension (hub only)
      type: 'initOrderbookExt';
      data: {
        name: string;
        spreadDistribution: {
          makerBps: number;
          takerBps: number;
          hubBps: number;
          makerReferrerBps: number;
          takerReferrerBps: number;
        };
        referenceTokenId: number;
        usdQuoteAuthorityEntityId: string;
        minTradeSize: bigint;
        supportedPairs: string[];
      };
    }
  | {
      // Mint reserves (admin/test only - creates reserves via J-layer)
      type: 'mintReserves';
      data: {
        tokenId: number;
        amount: bigint;
      };
    }
  // ═══════════════════════════════════════════════════════════════
  // SETTLEMENT WORKSPACE OPERATIONS
  // ═══════════════════════════════════════════════════════════════
  | {
      // Propose new settlement (creates workspace)
      type: 'settle_propose';
      data: {
        counterpartyEntityId: string;
        ops: SettlementOp[];
        executorIsLeft?: boolean;
        memo?: string;
        continuation?: SettlementContinuationPlan;
      };
    }
  | {
      // Update existing settlement workspace (replaces ops)
      type: 'settle_update';
      data: {
        counterpartyEntityId: string;
        ops: SettlementOp[];
        executorIsLeft?: boolean;
        memo?: string;
      };
    }
  | {
      // Approve settlement (sign + bump coopNonce)
      type: 'settle_approve';
      data: {
        counterpartyEntityId: string;
        workspaceHash: string;
      };
    }
  | {
      // Execute approved settlement (adds to jBatch)
      type: 'settle_execute';
      data: {
        counterpartyEntityId: string;
        disableC2RShortcut?: boolean;
      };
    }
  | {
      // Reject/cancel settlement workspace
      type: 'settle_reject';
      data: {
        counterpartyEntityId: string;
        reason?: string;
      };
    }
  // ═══════════════════════════════════════════════════════════════
  // DEBUG/TEST OPERATIONS
  // ═══════════════════════════════════════════════════════════════
  | {
      // Process expired HTLC locks (timeout test)
      type: 'processHtlcTimeouts';
      data: {
        expiredLocks?: Array<{ accountId: string; lockId: string }>;
      };
    }
  // ═══════════════════════════════════════════════════════════════
  // RESERVE OPERATIONS
  // ═══════════════════════════════════════════════════════════════
  ;

export type EntityTx = EntityTxPayload;
