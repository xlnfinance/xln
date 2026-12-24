//! Mirrors `core/account/tx`. This file itself carries the `AccountTx` model,
//! whose TypeScript twin lives in `core/types/account.ts`.

pub(crate) mod apply;
pub(crate) mod apply_result;
pub(crate) mod apply_types;
pub(crate) mod dispute_gas_budget;
pub(crate) mod handlers;
pub(crate) mod lending_risk;
pub(crate) mod offdelta;

use num_bigint::BigInt;

use crate::{CanonicalValue, HtlcLockTx, HtlcResolveTx, JEventClaimTx, TokenId};

pub const ACCOUNT_TX_TYPES: [&str; 23] = [
    "direct_payment",
    "lending_fund",
    "lending_rate",
    "lending_borrow_request",
    "lending_repay",
    "lending_disburse",
    "lending_close_request",
    "lending_close_payout",
    "add_delta",
    "set_credit_limit",
    "credit_request",
    "request_collateral",
    "rebalance_refund",
    "rebalance_policy",
    "htlc_lock",
    "htlc_resolve",
    "cross_pull_lock",
    "cross_pull_close",
    "swap_offer",
    "swap_cancel_request",
    "swap_resolve",
    "settle_transition",
    "j_event_claim",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeliveryMode {
    Direct,
    Trusted,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LendingTermId {
    OneHour,
    OneDay,
    OneMonth,
    Demand,
}

impl LendingTermId {
    pub const fn wire_name(self) -> &'static str {
        match self {
            Self::OneHour => "1h",
            Self::OneDay => "1d",
            Self::OneMonth => "1m",
            Self::Demand => "demand",
        }
    }

    pub const fn wire_tag(self) -> u8 {
        match self {
            Self::OneHour => 0,
            Self::OneDay => 1,
            Self::OneMonth => 2,
            Self::Demand => 3,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RebalanceRefundReason {
    PolicyMismatch,
    Timeout,
    FeeTooLow,
    Manual,
}

impl RebalanceRefundReason {
    pub const fn wire_name(self) -> &'static str {
        match self {
            Self::PolicyMismatch => "policy_mismatch",
            Self::Timeout => "timeout",
            Self::FeeTooLow => "fee_too_low",
            Self::Manual => "manual",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AccountTx {
    JEventClaim(JEventClaimTx),
    AddDelta {
        token_id: TokenId,
    },
    SetCreditLimit {
        token_id: TokenId,
        amount: BigInt,
    },
    RebalancePolicy {
        notice_period_seconds: Option<u64>,
        token_id: u32,
        /// TypeScript admits any positive safe integer, so this is u64 and the
        /// wire keeps the whole domain instead of disabling the mirror.
        policy_version: u64,
        base_fee: BigInt,
        liquidity_fee_bps: BigInt,
        gas_fee: BigInt,
    },
    SwapOffer {
        offer_id: String,
        give_token_id: u32,
        give_token_decimals: u32,
        give_amount: BigInt,
        want_token_id: u32,
        want_token_decimals: u32,
        want_amount: BigInt,
        max_fee: BigInt,
        min_net_receive: BigInt,
        time_in_force: Option<u8>,
        price_ticks: Option<BigInt>,
    },
    /// One fill in the maker's direction, or a cancellation with both amounts zero.
    /// Parity target: `swap_resolve` (core/types/account.ts).
    SwapResolve {
        offer_id: String,
        give_token_id: u32,
        want_token_id: u32,
        /// The remainder this fill was computed for; any other remainder refuses it.
        expected_resting_give_amount: BigInt,
        give_amount: BigInt,
        want_amount: BigInt,
        /// Taken from the received amount, in the want token.
        fee_amount: BigInt,
        cancel_remainder: bool,
        comment: Option<String>,
    },
    SwapCancelRequest {
        offer_id: String,
    },
    DirectPayment {
        token_id: TokenId,
        amount: BigInt,
        /// What the hub owes the receiver of a Trusted payment; it keeps the rest. Only the
        /// payer's leg names it.
        forward_amount: Option<BigInt>,
        route: Vec<String>,
        description: Option<String>,
        from_entity_id: String,
        to_entity_id: String,
        delivery_mode: DeliveryMode,
        trusted_gateway_entity_id: Option<String>,
    },
    LendingFund {
        position_id: String,
        hub_entity_id: String,
        lender_entity_id: String,
        token_id: TokenId,
        amount: BigInt,
        term_id: LendingTermId,
        interest_bps: i64,
    },
    LendingRate {
        position_id: String,
        hub_entity_id: String,
        lender_entity_id: String,
        token_id: TokenId,
        claim_hash: String,
        interest_bps: i64,
    },
    LendingBorrowRequest {
        request_id: String,
        hub_entity_id: String,
        borrower_entity_id: String,
        token_id: TokenId,
        amount: BigInt,
        term_id: LendingTermId,
        max_interest_bps: i64,
        expires_at: u64,
        max_late_ms: u64,
    },
    LendingRepay {
        loan_id: String,
        hub_entity_id: String,
        borrower_entity_id: String,
        token_id: TokenId,
        amount: BigInt,
        claim_hash: String,
    },
    LendingDisburse {
        loan_id: String,
        hub_entity_id: String,
        borrower_entity_id: String,
        token_id: TokenId,
        amount: BigInt,
        term_id: LendingTermId,
        interest_bps: i64,
        request_id: String,
        max_interest_bps: i64,
        expires_at: u64,
        max_late_ms: u64,
        late_ms: u64,
    },
    LendingCloseRequest {
        position_id: String,
        hub_entity_id: String,
        lender_entity_id: String,
    },
    LendingClosePayout {
        position_id: String,
        hub_entity_id: String,
        lender_entity_id: String,
        token_id: TokenId,
        amount: BigInt,
    },
    /// The proposer asks its counterparty to extend credit to it. Committing
    /// records only the `credit:<requestId>` intent; a hub answers after commit
    /// with its own `SetCreditLimit` (entity-kernel `credit_request`).
    CreditRequest {
        request_id: String,
        requester_entity_id: String,
        token_id: TokenId,
        amount: BigInt,
    },
    RequestCollateral {
        token_id: TokenId,
        amount: BigInt,
        fee_token_id: Option<TokenId>,
        fee_amount: BigInt,
        policy_version: u64,
    },
    RebalanceRefund {
        request_id: String,
        request_token_id: TokenId,
        amount: BigInt,
        reason: RebalanceRefundReason,
    },
    /// The five cross-j/settlement transactions retain their exact canonical
    /// TypeScript data object. Their nested route, close-proof and Hanko
    /// records are already consensus values; representing them a second time
    /// as a parallel Rust object graph would create a second codec and invite
    /// omitted-field parity bugs. Handlers project only the fields they own.
    CrossPullLock {
        data: CanonicalValue,
    },
    CrossPullClose {
        data: CanonicalValue,
    },
    SettleTransition {
        data: CanonicalValue,
    },
    HtlcLock(HtlcLockTx),
    HtlcResolve(HtlcResolveTx),
}

impl AccountTx {
    /// `Some(true)` for the hub's leg of a Trusted payment, `Some(false)` for the payer's.
    fn trusted_leg_of_gateway(&self) -> Option<bool> {
        match self {
            Self::DirectPayment {
                delivery_mode: DeliveryMode::Trusted,
                trusted_gateway_entity_id,
                from_entity_id,
                ..
            } => Some(
                trusted_gateway_entity_id
                    .as_ref()
                    .is_some_and(|gateway| gateway.eq_ignore_ascii_case(from_entity_id)),
            ),
            _ => None,
        }
    }

    /// The hub's leg of a Trusted payment. The payer's leg is final, so the hub owes this money
    /// and the leg never leaves the queue before it commits.
    /// Parity target: `isHeldTrustedForward` (core/account/consensus/held-forward.ts).
    pub fn is_held_trusted_forward(&self) -> bool {
        self.trusted_leg_of_gateway() == Some(true)
    }

    /// The payer's leg travels alone in its frame: a refusal withdraws the whole frame.
    /// Parity target: `isTrustedPayerLeg` (same file).
    pub fn is_trusted_payer_leg(&self) -> bool {
        self.trusted_leg_of_gateway() == Some(false)
    }

    /// The order this work opens or closes. The names of same-chain orders come along: ids are unique.
    pub fn cross_j_order_id(&self) -> Option<&str> {
        use crate::cross_j_route::{field, text};
        match self {
            Self::CrossPullLock { data } => text(field(data, "route")?, "orderId"),
            Self::CrossPullClose { data } => text(field(data, "crossJurisdiction")?, "orderId"),
            Self::SwapCancelRequest { offer_id } => Some(offer_id),
            _ => None,
        }
    }

    /// The leg of its order that a lock opens.
    pub fn cross_j_leg(&self) -> Option<&str> {
        match self {
            Self::CrossPullLock { data } => crate::cross_j_route::text(data, "leg"),
            _ => None,
        }
    }

    pub const fn wire_name(&self) -> &'static str {
        match self {
            Self::DirectPayment { .. } => "direct_payment",
            Self::LendingFund { .. } => "lending_fund",
            Self::LendingRate { .. } => "lending_rate",
            Self::LendingBorrowRequest { .. } => "lending_borrow_request",
            Self::LendingRepay { .. } => "lending_repay",
            Self::LendingDisburse { .. } => "lending_disburse",
            Self::LendingCloseRequest { .. } => "lending_close_request",
            Self::LendingClosePayout { .. } => "lending_close_payout",
            Self::AddDelta { .. } => "add_delta",
            Self::SetCreditLimit { .. } => "set_credit_limit",
            Self::CreditRequest { .. } => "credit_request",
            Self::RequestCollateral { .. } => "request_collateral",
            Self::RebalanceRefund { .. } => "rebalance_refund",
            Self::RebalancePolicy { .. } => "rebalance_policy",
            Self::HtlcLock(_) => "htlc_lock",
            Self::HtlcResolve(_) => "htlc_resolve",
            Self::CrossPullLock { .. } => "cross_pull_lock",
            Self::CrossPullClose { .. } => "cross_pull_close",
            Self::SwapOffer { .. } => "swap_offer",
            Self::SwapCancelRequest { .. } => "swap_cancel_request",
            Self::SwapResolve { .. } => "swap_resolve",
            Self::SettleTransition { .. } => "settle_transition",
            Self::JEventClaim(_) => "j_event_claim",
        }
    }
}
