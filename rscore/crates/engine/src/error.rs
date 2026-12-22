use num_bigint::BigInt;
use thiserror::Error;

use crate::{HtlcBoundaryError, HtlcRejection, Side, TokenId};

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum StateError {
    #[error("ACCOUNT_ENVELOPE:{0}")]
    Envelope(String),
    #[error("ACCOUNT_DISPUTE_PROOF:{0}")]
    DisputeProof(String),
    #[error("SETTLEMENT_WORKSPACE_CORRUPTION:{0}")]
    SettlementWorkspaceCorrupt(String),
    #[error("ACCOUNT_ENTITY_ID_INVALID:{0}")]
    InvalidEntityId(String),
    #[error("ACCOUNT_DEPOSITORY_ADDRESS_INVALID:{0}")]
    InvalidDepositoryAddress(String),
    #[error("ACCOUNT_WATCH_SEED_INVALID:{0}")]
    InvalidWatchSeed(String),
    #[error("ACCOUNT_CHAIN_ID_INVALID:{0}")]
    InvalidChainId(u64),
    #[error("ACCOUNT_PARTIES_NON_CANONICAL:left={left}:right={right}")]
    NonCanonicalAccountParties { left: String, right: String },
    #[error("ACCOUNT_REPLICA_OWNER_INVALID:{0}")]
    InvalidReplicaOwner(String),
    #[error("ACCOUNT_DELTA_DUPLICATE_TOKEN:{0}")]
    DuplicateToken(TokenId),
    #[error("ACCOUNT_DELTA_ROW_LIMIT_EXCEEDED:{context}:{attempted}:{maximum}")]
    DeltaRowLimitExceeded {
        context: &'static str,
        attempted: usize,
        maximum: usize,
    },
    #[error("ACCOUNT_DELTA_FIELD_OUT_OF_RANGE:{field}:{value}")]
    DeltaFieldOutOfRange { field: &'static str, value: BigInt },
    #[error("ACCOUNT_STATE_PERSISTENT_MAP:{0}")]
    PersistentMap(String),
    #[error("ACCOUNT_CHECKPOINT_RESTORE:{0}")]
    CheckpointRestore(String),
    #[error("ACCOUNT_CRITICAL_PROPOSAL_FAILED:{kind}:{reason}")]
    CriticalProposalFailure { kind: &'static str, reason: String },
    /// The peer spent the nonce range. The proposer leaves its queue unchanged.
    #[error("SETTLEMENT_NONCE_EXHAUSTED:{0}")]
    NonceExhausted(u64),
    #[error("ACCOUNT_PROPOSAL_SELECTION_EMPTY")]
    EmptyProposalSelection,
    #[error("ACCOUNT_PROPOSAL_SELECTION_LIMIT_EXCEEDED:{actual}:{maximum}")]
    ProposalSelectionLimitExceeded { actual: usize, maximum: usize },
    #[error("ACCOUNT_PROPOSAL_SELECTION_NOT_IN_MEMPOOL:{index}")]
    ProposalSelectionNotInMempool { index: usize },
    #[error("ACCOUNT_STATE_LEAF_TOO_LARGE:{actual}:{maximum}")]
    AccountStateLeafTooLarge { actual: usize, maximum: usize },
    #[error("{0}")]
    JClaim(String),
    #[error("ACCOUNT_DISPUTE_{side}_RESPONSE_SECONDS_INVALID:{value}")]
    InvalidDisputeResponseSeconds { side: &'static str, value: u64 },
    #[error("ACCOUNT_DISPUTE_RESPONSE_TOTAL_EXCEEDED:{0}")]
    DisputeResponseTotalExceeded(u64),
    #[error("ACCOUNT_HTLC_RESTORE_INVALID:{field}:{value}")]
    InvalidHtlcRestore { field: &'static str, value: String },
    #[error("ACCOUNT_HTLC_RESTORE_DUPLICATE:{0}")]
    DuplicateHtlcLock(String),
    #[error("ACCOUNT_HTLC_RESTORE_LIMIT_EXCEEDED:{actual}:{maximum}")]
    HtlcRestoreLimitExceeded { actual: usize, maximum: usize },
    #[error("ACCOUNT_STATE_ROOT:{0}")]
    AccountStateRoot(String),
    #[error("ACCOUNT_TRANSITION_FAILED:{0}")]
    TransitionFailed(String),
    #[error("ACCOUNT_SIGNING:{0}")]
    Signing(String),
    #[error("ACCOUNT_INPUT_FRAME_HANKO_INVALID:{0}")]
    FrameHankoInvalid(String),
    #[error("ACCOUNT_INPUT_DISPUTE_HANKO_INVALID:{0}")]
    DisputeHankoInvalid(String),
    #[error("ACCOUNT_BOARD_AUTHORITY_UNAVAILABLE")]
    BoardAuthorityUnavailable,
    #[error("ACCOUNT_BOARD_AUTHORITY_PEER_MISMATCH:expected={expected}:resolved={resolved}")]
    BoardAuthorityCounterpartyMismatch { expected: String, resolved: String },
    #[error("ACCOUNT_FRAME_TX_UNSUPPORTED:{0}")]
    UnsupportedFrameTx(&'static str),
    /// FX-1 (proofs/fixes.md D2): `RebalancePolicy.policyVersion` outside the
    /// protocol range `0..=MAX_POLICY_VERSION`. Distinct from
    /// `UnsupportedFrameTx`, which names an unmodelled kind, not a field range.
    #[error("ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE:{version}:{maximum}")]
    PolicyVersionOutOfRange { version: u64, maximum: u64 },
    /// Incoming intent capacity failure; the caller evicts exactly this index
    /// and rebuilds the owning Entity candidate. Existing corrupt queues remain fatal.
    #[error("ACCOUNT_MEMPOOL_ADMISSION_REJECTED:{index}:{maximum}")]
    MempoolAdmissionRejected { index: usize, maximum: usize },
    #[error("ACCOUNT_MEMPOOL_LIMIT_EXCEEDED:{context}:{outstanding}:{maximum}")]
    MempoolLimitExceeded {
        context: &'static str,
        outstanding: usize,
        maximum: usize,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ValidationRejection {
    AccountTx {
        message: String,
    },
    CreditLimitNegative {
        amount: BigInt,
    },
    CreditLimitAboveMaximum {
        amount: BigInt,
        maximum: BigInt,
    },
    PaymentAmount {
        amount: BigInt,
        minimum: BigInt,
        maximum: BigInt,
    },
    RouteLength {
        length: usize,
        maximum: usize,
    },
    DirectGatewayForbidden,
    TrustedGatewayRequired,
    PaymentDirection,
    DirectRoute,
    TrustedRoute,
    InsufficientCapacity {
        payer_suffix: String,
        required: BigInt,
        available: BigInt,
    },
    RebalancePolicyTokenId {
        token_id: u32,
    },
    RebalancePolicyVersion {
        version: u64,
    },
    RebalancePolicyTimestamp,
    RebalancePolicyFeeTerms {
        token_id: u32,
    },
    RebalancePolicyMissingDelta {
        token_id: u32,
    },
    RebalancePolicyEquivocation {
        side: Side,
        token_id: u32,
        version: u64,
    },
    SwapOfferId,
    SwapOfferExists {
        offer_id: String,
    },
    SwapOfferLimit {
        maximum: usize,
    },
    SwapOfferMarketLimit {
        market: String,
        maximum: usize,
    },
    SwapOfferDecimals,
    SwapOfferAmount,
    SwapOfferSameToken {
        token_id: u32,
    },
    SwapOfferTimeInForce,
    SwapOfferPriceTicks,
    SwapOfferLotSize {
        lot: num_bigint::BigInt,
    },
    SwapOfferQuantization {
        offer_id: String,
    },
    SwapOfferNotFound {
        offer_id: String,
    },
    SwapCancelNotMaker,
    /// One of the swap_resolve checks; the code names the TypeScript check.
    SwapResolve {
        code: &'static str,
    },
    SwapNetAuthorization {
        code: &'static str,
    },
    JEventClaimConflict {
        side: Side,
        j_height: u64,
    },
    /// Events out of canonical order: the signed frame would carry a second spelling.
    JEventClaimNotCanonical {
        j_height: u64,
    },
    /// An earlier queued claim at the same height saw another block or events.
    JEventClaimQueuedConflict {
        j_height: u64,
    },
    Htlc(HtlcRejection),
}

impl ValidationRejection {
    pub fn message(&self) -> String {
        match self {
            Self::AccountTx { message } => message.clone(),
            Self::CreditLimitNegative { amount } => {
                format!("Credit limit cannot be negative: {amount}")
            }
            Self::CreditLimitAboveMaximum { amount, maximum } => {
                format!("Credit limit exceeds maximum: {amount} > {maximum}")
            }
            Self::PaymentAmount {
                amount,
                minimum,
                maximum,
            } => {
                format!("Invalid payment amount: {amount} (min {minimum}, max {maximum})")
            }
            Self::RouteLength { length, maximum } => {
                format!("Route too long: {length} hops (max {maximum})")
            }
            Self::DirectGatewayForbidden => "Direct payment forbids a trusted gateway".into(),
            Self::TrustedGatewayRequired => "Trusted payment requires one declared gateway".into(),
            Self::PaymentDirection => {
                "FATAL: Payment direction must match the frame proposer".into()
            }
            Self::DirectRoute => {
                "Direct payment route must contain only the bilateral recipient".into()
            }
            Self::TrustedRoute => {
                "Trusted payment must be source → declared gateway → recipient".into()
            }
            Self::InsufficientCapacity {
                payer_suffix,
                required,
                available,
            } => format!(
                "Insufficient capacity for sender {payer_suffix}: need {required}, available {available}"
            ),
            Self::RebalancePolicyTokenId { token_id } => {
                format!("rebalance_policy: invalid tokenId {token_id}")
            }
            Self::RebalancePolicyVersion { version } => {
                format!("rebalance_policy: invalid policyVersion {version}")
            }
            Self::RebalancePolicyTimestamp => {
                "rebalance_policy: invalid committed timestamp".into()
            }
            Self::RebalancePolicyFeeTerms { token_id } => {
                format!("rebalance_policy: invalid fee terms for token {token_id}")
            }
            Self::RebalancePolicyMissingDelta { token_id } => {
                format!("rebalance_policy: no delta for token {token_id}")
            }
            Self::RebalancePolicyEquivocation {
                side,
                token_id,
                version,
            } => {
                let side = if *side == Side::Left { "left" } else { "right" };
                format!(
                    "REBALANCE_POLICY_EQUIVOCATION: side={side} token={token_id} version={version}"
                )
            }
            Self::SwapOfferId => format!(
                "Invalid offerId: expected 1-{} characters of [A-Za-z0-9._-]",
                crate::swap::MAX_SWAP_OFFER_ID_BYTES
            ),
            Self::SwapOfferExists { offer_id } => format!("Offer {offer_id} already exists"),
            Self::SwapOfferLimit { maximum } => {
                format!("Too many open swap offers: max {maximum}")
            }
            Self::SwapOfferMarketLimit { market, maximum } => {
                format!("Too many open swap offers for {market}: max {maximum}")
            }
            Self::SwapOfferDecimals => "Invalid token decimals".into(),
            Self::SwapOfferAmount => "Invalid swap amount".into(),
            Self::SwapOfferSameToken { token_id } => format!("Cannot swap same token: {token_id}"),
            Self::SwapOfferTimeInForce => "Invalid timeInForce".into(),
            Self::SwapOfferPriceTicks => "Invalid explicit priceTicks".into(),
            Self::SwapOfferLotSize { lot } => {
                format!("Order too small for lot size ({lot} base units)")
            }
            Self::SwapOfferQuantization { offer_id } => format!(
                "Invalid price ratio or order too small after canonical quantization: {offer_id}"
            ),
            Self::SwapOfferNotFound { offer_id } => format!("Offer {offer_id} not found"),
            Self::SwapCancelNotMaker => "Only maker can cancel swap offer".into(),
            Self::SwapResolve { code } => (*code).to_owned(),
            Self::SwapNetAuthorization { code } => (*code).to_owned(),
            Self::JEventClaimConflict { side, j_height } => {
                let side = if *side == Side::Left { "left" } else { "right" };
                format!(
                    "ACCOUNT_J_CLAIM_{}_CONFLICT:{side}:{j_height}",
                    side.to_ascii_uppercase()
                )
            }
            Self::JEventClaimNotCanonical { j_height } => {
                format!("ACCOUNT_J_CLAIM_NOT_CANONICAL:{j_height}")
            }
            Self::JEventClaimQueuedConflict { j_height } => {
                format!("ACCOUNT_J_CLAIM_QUEUED_CONFLICT:{j_height}")
            }
            Self::Htlc(reason) => reason.message(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AccountRejection {
    CreditPolicyDeferred {
        message: String,
    },
    Validation(ValidationRejection),
    ClosedForDispute {
        status: String,
        tx_type: &'static str,
    },
    /// Parity target: `settlementFrozenRejection`
    /// (core/account/tx/apply-result.ts). A signed settlement workspace freezes
    /// every financial AccountTx until the Depository result is observed.
    SettlementSignedAccountFrozen {
        tx_type: &'static str,
    },
    DeltaRowLimitExceeded {
        attempted: usize,
        maximum: usize,
    },
    HtlcLockCapacity {
        maximum: usize,
    },
    /// The payer's current capacity or lending exposure cannot carry this debit.
    ExposureCapacity {
        message: String,
    },
    CrossJSourceCloseExpired,
    /// A claim that carries the signed settlement's nonce but misses one of its
    /// tokens. Finalizing it would prune the older claim of that token forever.
    JClaimSkipsSettlement {
        j_height: u64,
        token_id: TokenId,
    },
    /// `account_basis`: the Account's own proof frontier moved past an unsigned
    /// workspace, so a fresh Hanko can replace this one. A nonce pinned by the
    /// workspace itself cannot be refreshed.
    SettlementHankoNonce {
        message: String,
        supplied: u64,
        required: u64,
        account_basis: bool,
    },
}

/// A handler that refuses a transaction in plain text.
impl From<String> for AccountRejection {
    fn from(message: String) -> Self {
        Self::Validation(ValidationRejection::AccountTx { message })
    }
}

impl From<&str> for AccountRejection {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

impl From<ValidationRejection> for AccountRejection {
    fn from(reason: ValidationRejection) -> Self {
        Self::Validation(reason)
    }
}

impl AccountRejection {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Validation(_) => "ACCOUNT_TX_VALIDATION",
            Self::CreditPolicyDeferred { .. } => "ACCOUNT_CREDIT_POLICY_DEFERRED",
            Self::ClosedForDispute { .. } => "ACCOUNT_CLOSED_FOR_DISPUTE",
            Self::SettlementSignedAccountFrozen { .. } | Self::JClaimSkipsSettlement { .. } => {
                "SETTLEMENT_SIGNED_ACCOUNT_FROZEN"
            }
            Self::SettlementHankoNonce { .. } => "SETTLEMENT_HANKO_NONCE_MISMATCH",
            Self::DeltaRowLimitExceeded { .. } => "ACCOUNT_DELTA_ROW_LIMIT_EXCEEDED",
            Self::HtlcLockCapacity { .. } => "ACCOUNT_HTLC_LOCK_CAPACITY",
            Self::ExposureCapacity { .. } => "ACCOUNT_EXPOSURE_CAPACITY",
            Self::CrossJSourceCloseExpired => "CROSS_J_SOURCE_CLOSE_EXPIRED",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::Validation(reason) => reason.message(),
            Self::ClosedForDispute { status, tx_type } => {
                format!("ACCOUNT_CLOSED_FOR_DISPUTE:status={status};tx={tx_type}")
            }
            Self::SettlementSignedAccountFrozen { tx_type } => {
                format!("SETTLEMENT_SIGNED_ACCOUNT_FROZEN:{tx_type}")
            }
            Self::DeltaRowLimitExceeded { attempted, maximum } => {
                format!("ACCOUNT_DELTA_ROW_LIMIT_EXCEEDED:insert:{attempted}:{maximum}")
            }
            Self::HtlcLockCapacity { maximum } => {
                format!("Too many active HTLC locks: max {maximum}")
            }
            Self::CreditPolicyDeferred { message }
            | Self::ExposureCapacity { message }
            | Self::SettlementHankoNonce { message, .. } => message.clone(),
            Self::JClaimSkipsSettlement { j_height, token_id } => {
                format!("J_CLAIM_SKIPS_SETTLEMENT:jHeight={j_height}:token={token_id}")
            }
            Self::CrossJSourceCloseExpired => "Cross-j source close deadline exceeded".into(),
        }
    }
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum TransitionError {
    #[error(transparent)]
    InvalidState(#[from] StateError),
    #[error(transparent)]
    HtlcBoundary(#[from] HtlcBoundaryError),
    #[error("SWAP_MARKET_POLICY_MISSING")]
    SwapMarketPolicyMissing,
    #[error("TRUSTED_PAYMENT_FORWARD_CONTEXT_MISSING")]
    TrustedPaymentForwardContextMissing,
    #[error("TRUSTED_PAYMENT_FORWARD_GATEWAY_MISMATCH")]
    TrustedPaymentForwardGatewayMismatch,
    #[error("TRUSTED_PAYMENT_FORWARD_LOOP")]
    TrustedPaymentForwardLoop,
    #[error("LENDING_{role}_INVALID:{claimed}")]
    LendingRoleInvalid { role: &'static str, claimed: String },
    #[error("LENDING_{role}_NOT_PROPOSER: claimed={claimed} proposer={proposer}")]
    LendingRoleNotProposer {
        role: &'static str,
        claimed: String,
        proposer: String,
    },
    #[error("LENDING_COUNTERPARTY_INVALID: expected={expected} got={actual}")]
    LendingCounterpartyInvalid { expected: String, actual: String },
    #[error("LENDING_INTENT_ID_INVALID:{0}")]
    LendingIntentIdInvalid(String),
    #[error("LENDING_INTENT_REPLAY:{0}")]
    LendingIntentReplay(String),
    #[error("LENDING_TOKEN_INVALID:{0}")]
    LendingTokenInvalid(u64),
    #[error("{context}_AMOUNT_MUST_BE_POSITIVE")]
    LendingAmountNotPositive { context: &'static str },
    #[error("LENDING_INVALID_INTEREST_BPS: {0}")]
    LendingInterestBpsInvalid(i64),
    #[error("LENDING_CREDIT_LIMIT_NEGATIVE:{0}")]
    LendingDisburseLimitNegative(BigInt),
    #[error("ACCOUNT_TX_ROUTE_MISMATCH:lending")]
    LendingRouteMismatch,
    #[error("CREDIT_REQUEST_ID_INVALID:{0}")]
    CreditRequestIdInvalid(String),
    #[error("CREDIT_REQUEST_REQUESTER_NOT_PROPOSER: claimed={claimed} proposer={proposer}")]
    CreditRequestRequesterNotProposer { claimed: String, proposer: String },
    #[error("CREDIT_REQUEST_TOKEN_NOT_ENABLED:{0}")]
    CreditRequestTokenNotEnabled(TokenId),
    #[error("ACCOUNT_EXECUTION_CONTEXT_REQUIRED:{0}")]
    ExecutionContextRequired(&'static str),
    #[error("ACCOUNT_EXECUTION_CONTEXT_OUT_OF_RANGE:{field}:{value}")]
    ExecutionContextOutOfRange { field: &'static str, value: u64 },
}
