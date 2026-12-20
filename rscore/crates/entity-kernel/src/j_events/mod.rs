mod anchor;
mod board;
mod disputes;
mod followups;
mod history;
mod ingress;
mod types;

use xln_rscore_engine::AccountTx;

pub use anchor::{apply_j_history_anchor, apply_j_history_anchor_with_account_conditions};
pub(crate) use followups::apply_committed_j_event_claim;
pub use history::{
    CanonicalJEventBlock, EMPTY_J_HISTORY_ROOT, JHistoryStorageAnchor, canonical_j_event_blocks,
    canonical_j_event_range_hash, fold_j_history_root, j_event_range_digest,
    j_history_anchor_claim_digest, j_history_anchor_root,
};
pub use ingress::{apply_finalized_j_event_batches, project_finalized_j_event_batch};
pub(crate) use ingress::{apply_finalized_j_event_batches_in_frame, queue_j_broadcast};
pub use types::{
    EntityJEventIngress, FinalizedJEventBatch, JClaimIngress, JEventClaimQueued, JReserveUpdate,
};

pub(crate) fn account_tx_kind(tx: &AccountTx) -> &'static str {
    match tx {
        AccountTx::AddDelta { .. } => "add_delta",
        AccountTx::SetCreditLimit { .. } => "set_credit_limit",
        AccountTx::CreditRequest { .. } => "credit_request",
        AccountTx::RebalancePolicy { .. } => "rebalance_policy",
        AccountTx::LendingFund { .. } => "lending_fund",
        AccountTx::LendingRate { .. } => "lending_rate",
        AccountTx::LendingBorrowRequest { .. } => "lending_borrow_request",
        AccountTx::LendingRepay { .. } => "lending_repay",
        AccountTx::LendingDisburse { .. } => "lending_disburse",
        AccountTx::LendingCloseRequest { .. } => "lending_close_request",
        AccountTx::LendingClosePayout { .. } => "lending_close_payout",
        AccountTx::RequestCollateral { .. } => "request_collateral",
        AccountTx::RebalanceRefund { .. } => "rebalance_refund",
        AccountTx::CrossPullLock { .. } => "cross_pull_lock",
        AccountTx::CrossPullClose { .. } => "cross_pull_close",
        AccountTx::SettleTransition { .. } => "settle_transition",
        AccountTx::SwapOffer { .. } => "swap_offer",
        AccountTx::SwapResolve { .. } => "swap_resolve",
        AccountTx::SwapCancelRequest { .. } => "swap_cancel_request",
        AccountTx::DirectPayment { .. } => "direct_payment",
        AccountTx::HtlcLock(_) => "htlc_lock",
        AccountTx::HtlcResolve(_) => "htlc_resolve",
        AccountTx::JEventClaim(_) => "j_event_claim",
    }
}
