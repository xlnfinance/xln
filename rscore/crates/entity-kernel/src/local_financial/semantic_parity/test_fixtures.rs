use std::collections::BTreeMap;

use super::LocalAccountFinancialView;

pub(crate) fn account_view() -> LocalAccountFinancialView {
    LocalAccountFinancialView {
        lending: Default::default(),
        dispute_config: xln_rscore_engine::AccountDisputeConfig::new(10, 10).unwrap(),
        active: true,
        owner_side: xln_rscore_engine::Side::Left,
        owner_out_capacity: BTreeMap::new(),
        owner_peer_credit_limit: BTreeMap::new(),
        signed_peer_credit_limit: BTreeMap::new(),
        public_pinned: false,
        settlement_workspace: None,
        settlement_transition_pending: false,
        settlement_sent: false,
        settlement_auto_approvable: None,
        queued_debits: Default::default(),
        settlement_execution: Err("no settlement".into()),
        auto_rebalance: Vec::new(),
        rebalance_active_quote: None,
        submitted_rebalance_tokens: Vec::new(),
        htlc_locks: BTreeMap::new(),
        stage1_settled_outbound_lock_ids: Default::default(),
        pending_htlc_lock_ids: Default::default(),
        pulls: BTreeMap::new(),
        pending_cross_pull_close_ids: Default::default(),
        queued_order_ids: Default::default(),
        outstanding_txs: 0,
        staged: Vec::new(),
        pull_preflights: Vec::new(),
        delta_token_ids: Vec::new(),
        dispute: None,
    }
}

#[allow(dead_code)]
pub(crate) fn dispute_view() -> xln_rscore_batch::ResidentAccountDisputeView {
    xln_rscore_batch::ResidentAccountDisputeView {
        status: "active".into(),
        dispute_prepare: None,
        active_dispute: None,
        pending_dispute: None,
        counterparty_dispute: None,
        post_settlement_dispute: None,
        current_height: 1,
        counterparty_refresh_epoch: 0,
        proof_body: Err("unused".into()),
        j_nonce: 0,
        owner_is_left: true,
        clause_evaluator: None,
        pull_ids: Vec::new(),
        pull_count: 0,
        source_orders: Vec::new(),
        lending_claims: Vec::new(),
        swap_offers: Vec::new(),
        pending_swap_fills: BTreeMap::new(),
        post_pending: None,
        domain: xln_rscore_engine::AccountDomain::new(
            31_337,
            xln_rscore_engine::DepositoryAddress::parse(&format!("0x{}", "44".repeat(20))).unwrap(),
        )
        .unwrap(),
        settlement_workspace: false,
        queued_payments: Vec::new(),
        queued_settlement: false,
    }
}
