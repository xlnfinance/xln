use num_bigint::BigInt;
use std::collections::BTreeMap;

use xln_rscore_engine::{
    AccountDisputeConfig, AccountDomain, AccountTx, DeliveryMode, TokenId, WatchSeed,
};

use crate::types::OriginatedHtlcDeliveryMode;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DirectPaymentEntityTx {
    pub target_entity_id: String,
    pub token_id: TokenId,
    /// What the receiver gets.
    pub amount: BigInt,
    /// What the payer pays, with the fee of the hub. Trusted payments only.
    pub sender_amount: Option<BigInt>,
    pub route: Vec<String>,
    pub description: Option<String>,
    pub delivery_mode: DeliveryMode,
    pub trusted_gateway_entity_id: Option<String>,
}

impl DirectPaymentEntityTx {
    /// What leaves the Account of the payer. Only a Trusted payment passes a hub, so only it
    /// carries a fee. `None` when the command names it wrongly (TS `directPaymentDebit`).
    pub fn debit(&self) -> Option<&BigInt> {
        match (self.delivery_mode, &self.sender_amount) {
            (DeliveryMode::Direct, None) => Some(&self.amount),
            (DeliveryMode::Trusted, Some(sender))
                if sender >= &self.amount && sender.bits() <= 256 =>
            {
                Some(sender)
            }
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenAccountEntityTx {
    pub target_entity_id: String,
    pub dispute_config: AccountDisputeConfig,
    pub account_domain: AccountDomain,
    pub watch_seed: WatchSeed,
    pub credit_amount: Option<BigInt>,
    pub token_id: TokenId,
    pub pin_public: bool,
    pub rebalance_policy: Option<CanonicalRebalancePolicy>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CanonicalRebalancePolicy {
    pub r2c_request_soft_limit: BigInt,
    pub hard_limit: BigInt,
    pub max_acceptable_fee: BigInt,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HtlcPaymentEntityTx {
    pub target_entity_id: String,
    pub token_id: TokenId,
    pub amount: BigInt,
    pub max_sender_debit: BigInt,
    pub route: Vec<String>,
    pub description: Option<String>,
    pub delivery_mode: OriginatedHtlcDeliveryMode,
    pub started_at_ms: Option<u64>,
    pub hashlock: Option<String>,
    pub tx_hash: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlaceSwapOfferEntityTx {
    pub counterparty_entity_id: String,
    pub offer_id: String,
    pub give_token_id: u32,
    pub give_token_decimals: u32,
    pub give_amount: BigInt,
    pub want_token_id: u32,
    pub want_token_decimals: u32,
    pub want_amount: BigInt,
    pub max_fee: BigInt,
    pub min_net_receive: BigInt,
    pub price_ticks: Option<BigInt>,
    pub time_in_force: Option<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProposeCancelSwapEntityTx {
    pub counterparty_entity_id: String,
    pub offer_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExtendCreditEntityTx {
    pub counterparty_entity_id: String,
    pub token_id: TokenId,
    pub amount: BigInt,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestCreditEntityTx {
    pub counterparty_entity_id: String,
    pub token_id: TokenId,
    pub amount: BigInt,
    pub request_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestCollateralEntityTx {
    pub counterparty_entity_id: String,
    pub token_id: TokenId,
    pub amount: BigInt,
    pub fee_token_id: Option<TokenId>,
    pub fee_amount: BigInt,
    pub policy_version: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcessHtlcTimeoutsEntityTx {
    pub expired_locks: Vec<(String, String)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SetRebalancePolicyEntityTx {
    pub counterparty_entity_id: String,
    pub token_id: TokenId,
    pub r2c_request_soft_limit: BigInt,
    pub hard_limit: BigInt,
    pub max_acceptable_fee: BigInt,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QuoteBackedR2cEntityTx {
    pub counterparty: [u8; 32],
    pub receiving_entity: Option<[u8; 32]>,
    pub token_id: TokenId,
    pub amount: ethabi::ethereum_types::U256,
    pub rebalance_quote_id: u64,
    pub rebalance_fee_token_id: Option<TokenId>,
    pub rebalance_fee_amount: Option<BigInt>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettleProposeEntityTx {
    pub counterparty_entity_id: String,
    pub ops: Vec<xln_rscore_protocol::CanonicalValue>,
    pub executor_is_left: Option<bool>,
    pub memo: Option<String>,
    pub continuation: Option<xln_rscore_protocol::CanonicalValue>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettleUpdateEntityTx {
    pub counterparty_entity_id: String,
    pub ops: Vec<xln_rscore_protocol::CanonicalValue>,
    pub executor_is_left: Option<bool>,
    pub memo: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettleApproveEntityTx {
    pub counterparty_entity_id: String,
    pub workspace_hash: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettleExecuteEntityTx {
    pub counterparty_entity_id: String,
    pub disable_c2r_shortcut: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettleRejectEntityTx {
    pub counterparty_entity_id: String,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrepareDisputeEntityTx {
    pub counterparty_entity_id: String,
    pub description: Option<String>,
    pub min_cooldown_ms: u64,
    pub cross_jurisdiction_route_id: Option<String>,
    pub starter_initial_arguments: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DisputeStartEntityTx {
    pub counterparty_entity_id: String,
    pub description: Option<String>,
    pub cross_jurisdiction_route_id: Option<String>,
    pub starter_initial_arguments: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DisputeFinalizeEntityTx {
    pub counterparty_entity_id: String,
    pub description: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolveHtlcLockEntityTx {
    pub counterparty_entity_id: String,
    pub lock_id: String,
    pub secret: String,
    pub description: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ForceSiblingDisputeEntityTx {
    pub route_id: String,
    pub observed_counterparty_entity_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AccountEnvelopeMutation {
    PinPublicAccount,
    ClearRebalanceActiveQuote,
    SetRejectedFrameEvidence {
        reason: String,
        frame_hash: [u8; 32],
        frame_hanko: Vec<u8>,
    },
    SetRebalancePolicy {
        token_id: u32,
        policy: xln_rscore_protocol::CanonicalValue,
    },
    SetRebalanceSubmittedAt {
        token_id: u32,
        submitted_at: Option<u64>,
    },
    AdoptPostSettlementDispute,
    ReplaceDisputeLifecycle {
        status: String,
        dispute_prepare: Option<xln_rscore_protocol::CanonicalValue>,
        active_dispute: Option<xln_rscore_protocol::CanonicalValue>,
    },
    ApplyDisputeStarted(xln_rscore_engine::AccountDisputeStartedFinality),
    ApplyDisputeFinality(xln_rscore_engine::AccountDisputeFinality),
    ConfirmDisputeBookRemoval {
        order_id: String,
    },
}

impl AccountEnvelopeMutation {
    /// Whether the Account trades after this write, if the write decides it.
    pub(crate) fn active(&self) -> Option<bool> {
        match self {
            Self::ReplaceDisputeLifecycle { status, .. } => Some(status == "active"),
            Self::ApplyDisputeStarted(_) | Self::ApplyDisputeFinality(_) => Some(false),
            Self::PinPublicAccount
            | Self::ClearRebalanceActiveQuote
            | Self::SetRejectedFrameEvidence { .. }
            | Self::SetRebalancePolicy { .. }
            | Self::SetRebalanceSubmittedAt { .. }
            | Self::AdoptPostSettlementDispute
            | Self::ConfirmDisputeBookRemoval { .. } => None,
        }
    }

    /// A started dispute takes the frame that was sent and the queue.
    pub(crate) fn starts_dispute(&self) -> bool {
        match self {
            Self::ReplaceDisputeLifecycle { status, .. } => status == "disputed",
            Self::ApplyDisputeStarted(_) | Self::ApplyDisputeFinality(_) => true,
            _ => false,
        }
    }

    /// Show this write to later work of the same frame, which still reads the
    /// Account through `view`.
    pub(crate) fn project(&self, view: &mut LocalAccountFinancialView) {
        if let Some(active) = self.active() {
            view.active = active;
        }
        if let Self::SetRebalancePolicy { token_id, policy } = self
            && let Some(candidate) = view
                .auto_rebalance
                .iter_mut()
                .find(|row| u32::from(row.token_id.get()) == *token_id)
        {
            candidate.shadow = Some(policy.clone());
        }
        if matches!(self, Self::ClearRebalanceActiveQuote) {
            view.rebalance_active_quote = None;
        }
        if matches!(self, Self::PinPublicAccount) {
            view.public_pinned = true;
        }
        // The preparation empties the queue and keeps the sent frame. The start takes the frame too.
        // An Account holds one settlement step at a time.
        if self.starts_dispute() {
            view.settlement_transition_pending = false;
        } else if matches!(self, Self::ReplaceDisputeLifecycle { .. }) {
            view.settlement_transition_pending &= view.settlement_sent;
        }
        if let Some(dispute) = view.dispute.as_mut() {
            self.project_dispute(dispute);
        }
    }

    pub(crate) fn project_dispute(&self, view: &mut xln_rscore_batch::ResidentAccountDisputeView) {
        match self {
            Self::AdoptPostSettlementDispute => {
                if let Some(proof) = view.post_settlement_dispute.take() {
                    view.counterparty_dispute = Some(proof);
                }
            }
            Self::ReplaceDisputeLifecycle {
                status,
                dispute_prepare,
                active_dispute,
            } => {
                view.status.clone_from(status);
                view.queued_payments.clear();
                view.dispute_prepare.clone_from(dispute_prepare);
                view.active_dispute.clone_from(active_dispute);
            }
            Self::ApplyDisputeStarted(started) => {
                view.status = "disputed".into();
                view.queued_payments.clear();
                view.dispute_prepare = None;
                view.active_dispute = Some(started.active_dispute.clone());
                view.j_nonce = view.j_nonce.max(started.j_nonce);
                view.pending_dispute = None;
                view.queued_settlement = false;
            }
            Self::ApplyDisputeFinality(finality) => {
                view.status = "disputed".into();
                view.queued_payments.clear();
                view.dispute_prepare = None;
                view.active_dispute = None;
                view.j_nonce = finality.finalized_j_nonce;
                view.pending_dispute = None;
                view.counterparty_dispute = None;
                view.post_settlement_dispute = None;
                view.settlement_workspace = false;
                view.queued_settlement = false;
                view.lending_claims.clear();
                view.pull_ids.clear();
                view.pull_count = 0;
                view.swap_offers.clear();
                view.source_orders.clear();
                view.pending_swap_fills.clear();
            }
            Self::ConfirmDisputeBookRemoval { order_id } => {
                if let Some(xln_rscore_protocol::CanonicalValue::Object(fields)) =
                    view.dispute_prepare.as_mut()
                    && let Some((_, xln_rscore_protocol::CanonicalValue::Array(pending))) = fields
                        .iter_mut()
                        .find(|(name, _)| name == "pendingOrderbookRemovalIds")
                {
                    pending.retain(|id| {
                        *id != xln_rscore_protocol::CanonicalValue::String(order_id.clone())
                    });
                }
            }
            _ => {}
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LocalEntityFinancialTx {
    /// Preserve signed bytes through admission; Entity application decides the
    /// sender rejection so Runtime can evict only this outer command.
    LendingCommand(crate::CanonicalEntityTx),
    CrossJurisdictionForceSiblingDispute(ForceSiblingDisputeEntityTx),
    DirectPayment(DirectPaymentEntityTx),
    DisputeFinalize(DisputeFinalizeEntityTx),
    DisputeStart(DisputeStartEntityTx),
    ExtendCredit(ExtendCreditEntityTx),
    HtlcPayment(HtlcPaymentEntityTx),
    OpenAccount(OpenAccountEntityTx),
    PlaceSwapOffer(PlaceSwapOfferEntityTx),
    PrepareDispute(PrepareDisputeEntityTx),
    ProcessHtlcTimeouts(ProcessHtlcTimeoutsEntityTx),
    ProposeCancelSwap(ProposeCancelSwapEntityTx),
    RequestCollateral(RequestCollateralEntityTx),
    RequestCredit(RequestCreditEntityTx),
    ResolveHtlcLock(ResolveHtlcLockEntityTx),
    QuoteBackedR2c(QuoteBackedR2cEntityTx),
    SetAccountCreditPolicy {
        counterparty: String,
        data: xln_rscore_protocol::CanonicalValue,
    },
    SetRebalancePolicy(SetRebalancePolicyEntityTx),
    SettleApprove(SettleApproveEntityTx),
    SettleExecute(SettleExecuteEntityTx),
    SettlePropose(SettleProposeEntityTx),
    SettleReject(SettleRejectEntityTx),
    SettleUpdate(SettleUpdateEntityTx),
}

/// Compact post-inbound Account projection used by Entity-local financial
/// admission. No replica, radix node, mempool or consensus envelope crosses
/// the permanent Account-worker boundary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalAccountFinancialView {
    pub lending: xln_rscore_engine::lending::LendingAccountView,
    pub active: bool,
    pub public_pinned: bool,
    pub dispute_config: xln_rscore_engine::AccountDisputeConfig,
    pub owner_side: xln_rscore_engine::Side,
    pub owner_out_capacity: BTreeMap<TokenId, BigInt>,
    pub queued_debits: BTreeMap<TokenId, BigInt>,
    pub owner_peer_credit_limit: BTreeMap<TokenId, BigInt>,
    pub signed_peer_credit_limit: BTreeMap<TokenId, BigInt>,
    pub settlement_workspace: Option<xln_rscore_protocol::CanonicalValue>,
    pub settlement_transition_pending: bool,
    /// That step is in the frame that was sent, not in the queue.
    pub settlement_sent: bool,
    pub settlement_auto_approvable: Option<Result<bool, String>>,
    pub settlement_execution: Result<
        xln_rscore_engine::PreparedSettlementExecution,
        xln_rscore_engine::SettlementExecutionError,
    >,
    pub auto_rebalance: Vec<xln_rscore_engine::credit_policy::RebalanceCandidate>,
    pub rebalance_active_quote: Option<xln_rscore_protocol::CanonicalValue>,
    pub submitted_rebalance_tokens: Vec<u32>,
    pub htlc_locks: BTreeMap<String, xln_rscore_engine::HtlcLock>,
    pub stage1_settled_outbound_lock_ids: std::collections::BTreeSet<String>,
    pub pending_htlc_lock_ids: std::collections::BTreeSet<String>,
    pub pulls: BTreeMap<String, xln_rscore_protocol::CanonicalValue>,
    pub pending_cross_pull_close_ids: std::collections::BTreeSet<String>,
    pub queued_order_ids: BTreeMap<String, bool>,
    pub pull_preflights: Vec<(
        xln_rscore_protocol::CanonicalValue,
        Result<xln_rscore_engine::PullLockPreflight, String>,
    )>,
    pub outstanding_txs: usize,
    pub delta_token_ids: Vec<TokenId>,
    pub dispute: Option<xln_rscore_batch::ResidentAccountDisputeView>,
    /// Account work that earlier transactions of this Entity frame queued. TS
    /// counts it against capacity and queue limits only; an Account still looks
    /// idle and settlement-free until the frame ends.
    pub staged: Vec<AccountTx>,
}

impl LocalAccountFinancialView {
    /// An Account that this frame opened. It is small, so the view holds all of it.
    pub(crate) fn of_opened(
        seed: &xln_rscore_batch::AccountSeed,
    ) -> Result<Self, xln_rscore_batch::BatchError> {
        xln_rscore_batch::ResidentConsensusEngine::opened_account_financial_view(
            seed,
            xln_rscore_batch::ResidentAccountFinancialViewRequest {
                token_ids: seed
                    .replica
                    .state()
                    .deltas()
                    .map(|row| row.token_id())
                    .collect(),
                all_delta_token_ids: true,
                dispute: true,
                ..Default::default()
            },
        )
        .map(Self::from)
    }

    pub(crate) fn stage(&mut self, tx: &AccountTx) {
        self.outstanding_txs += 1;
        self.staged.push(tx.clone());
    }
}

impl From<xln_rscore_batch::ResidentAccountFinancialView> for LocalAccountFinancialView {
    fn from(view: xln_rscore_batch::ResidentAccountFinancialView) -> Self {
        Self {
            lending: view.lending,
            active: view.active,
            public_pinned: view.public_pinned,
            dispute_config: view.dispute_config,
            owner_side: view.owner_side,
            owner_out_capacity: view.owner_out_capacity,
            queued_debits: {
                let mut combined = view.queued_debits;
                for (token_id, amount) in view.pending_debits {
                    *combined.entry(token_id).or_default() += amount;
                }
                combined
            },
            owner_peer_credit_limit: view.owner_peer_credit_limit,
            signed_peer_credit_limit: view.signed_peer_credit_limit,
            settlement_workspace: view.settlement_workspace,
            settlement_transition_pending: view.settlement_transition_pending,
            settlement_sent: view.settlement_sent,
            settlement_auto_approvable: view.settlement_auto_approvable,
            settlement_execution: view.settlement_execution,
            auto_rebalance: view.auto_rebalance,
            rebalance_active_quote: view.rebalance_active_quote,
            submitted_rebalance_tokens: view.submitted_rebalance_tokens,
            htlc_locks: view.htlc_locks,
            stage1_settled_outbound_lock_ids: std::collections::BTreeSet::new(),
            pending_htlc_lock_ids: view.pending_htlc_lock_ids,
            pulls: view.pulls,
            pending_cross_pull_close_ids: view.pending_cross_pull_close_ids,
            queued_order_ids: view.queued_order_ids,
            pull_preflights: view.pull_preflights,
            outstanding_txs: view.outstanding_txs,
            delta_token_ids: view.delta_token_ids,
            dispute: view.dispute,
            staged: Vec::new(),
        }
    }
}
