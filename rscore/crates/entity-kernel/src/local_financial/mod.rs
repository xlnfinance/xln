mod decode;
#[path = "payments/direct_payment.rs"]
mod direct_payment;
mod dispute;
#[path = "dispute/dispute_arguments.rs"]
mod dispute_arguments;
mod lending;
pub(crate) use dispute::{
    ActiveDispute, assert_counter_identity, clause_evaluator, closes_at_once, committed_body,
    draft_prepared_dispute_start, outranking_counter, proof_digest, remove_resting_orders,
    select_final_proof, submit_at, unknown_body_submit_at,
};
pub(crate) use dispute_arguments::started_exit_swap_arguments;
#[path = "dispute/payment_reveals.rs"]
mod payment_reveals;
pub(crate) use payment_reveals::queue_known_payment_reveals;
#[path = "payments/credit_request.rs"]
mod credit_request;
mod extend_credit;
#[path = "payments/htlc_payment.rs"]
mod htlc_payment;
mod open_account;
#[path = "payments/quote_r2c.rs"]
mod quote_r2c;
mod request_collateral;
#[path = "payments/resolve_htlc.rs"]
mod resolve_htlc;
#[cfg(test)]
#[path = "semantic_parity/routing_semantic_parity.rs"]
mod routing_semantic_parity;
#[cfg(test)]
#[path = "semantic_parity/same_j_semantic_parity.rs"]
mod same_j_semantic_parity;
mod settlement;
pub(crate) use settlement::{
    ContinuationDisposition, check_continuation, continuation_txs, select_continuation,
};
#[cfg(test)]
#[path = "semantic_parity/dispute_fixtures.rs"]
pub(crate) mod dispute_fixtures;
#[cfg(test)]
#[path = "semantic_parity/settlement_semantic_parity.rs"]
mod settlement_semantic_parity;
mod swap_requests;
#[cfg(test)]
#[path = "semantic_parity/test_fixtures.rs"]
pub(crate) mod test_fixtures;
mod types;

use std::collections::BTreeMap;

use xln_rscore_engine::AccountTx;

use crate::paybook::PaybookChanges;
use crate::{
    DeterministicContext, EntityFrameEvent, EntityKernelError, EntityKernelOutput, EntityStateSlice,
};

pub use decode::decode_local_entity_financial_tx;
pub(crate) use direct_payment::{end_payments_dropped_by_freeze, payment_failed};
pub use htlc_payment::htlc_payment_description_valid;
pub use types::AccountEnvelopeMutation;
pub use types::LocalAccountFinancialView;
pub(crate) use types::PrepareDisputeEntityTx;
pub use types::{
    DirectPaymentEntityTx, ExtendCreditEntityTx, HtlcPaymentEntityTx, LocalEntityFinancialTx,
    PlaceSwapOfferEntityTx, ProposeCancelSwapEntityTx, RequestCollateralEntityTx,
    RequestCreditEntityTx,
};
#[cfg(test)]
pub(crate) use types::{OpenAccountEntityTx, ProcessHtlcTimeoutsEntityTx};

pub(crate) struct LocalFinancialResult {
    pub account_creates: Vec<xln_rscore_batch::AccountSeed>,
    pub account_txs: Vec<(String, AccountTx)>,
    pub outputs: Vec<EntityKernelOutput>,
    pub events: Vec<EntityFrameEvent>,
    pub wake_targets: Vec<String>,
    pub envelope_mutations: Vec<(String, AccountEnvelopeMutation)>,
    pub routed_entity_outputs: Vec<crate::LocalEntityOutput>,
    pub orderbook_deltas: Vec<crate::swapbook::SameJOutputDelta>,
}

#[cfg(test)]
#[expect(
    clippy::too_many_arguments,
    reason = "local financial transitions take explicit committed authority inputs"
)]
pub(crate) fn apply_local_entity_financial_txs(
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    txs: Vec<LocalEntityFinancialTx>,
    context: &DeterministicContext,
    account_views: &BTreeMap<String, LocalAccountFinancialView>,
    genesis_policy: Option<&xln_rscore_batch::EntityAccountGenesisPolicy>,
    usd_anchors: &crate::EntityTokenUsdAnchors,
    runtime_seed: Option<&str>,
) -> Result<LocalFinancialResult, EntityKernelError> {
    let atomic_command = txs.len() > 1;
    apply_local_entity_financial_txs_with_atomicity(
        state,
        paybook,
        txs,
        context,
        account_views,
        genesis_policy,
        usd_anchors,
        runtime_seed,
        atomic_command,
    )
}

#[expect(
    clippy::too_many_arguments,
    reason = "local financial transitions take explicit committed authority inputs"
)]
pub(crate) fn apply_local_entity_financial_txs_with_atomicity(
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    txs: Vec<LocalEntityFinancialTx>,
    context: &DeterministicContext,
    account_views: &BTreeMap<String, LocalAccountFinancialView>,
    genesis_policy: Option<&xln_rscore_batch::EntityAccountGenesisPolicy>,
    usd_anchors: &crate::EntityTokenUsdAnchors,
    runtime_seed: Option<&str>,
    atomic_command: bool,
) -> Result<LocalFinancialResult, EntityKernelError> {
    let mut account_creates = Vec::new();
    let mut account_txs = Vec::new();
    let mut outputs = Vec::new();
    let mut events = Vec::new();
    let mut wake_targets = Vec::new();
    let mut envelope_mutations = Vec::new();
    let mut routed_entity_outputs = Vec::new();
    let mut orderbook_deltas = Vec::new();
    for tx in txs {
        match tx {
            LocalEntityFinancialTx::LendingCommand(tx) => lending::apply(
                state,
                tx,
                account_views,
                &mut account_txs,
                &mut events,
                &mut wake_targets,
            )?,
            LocalEntityFinancialTx::CrossJurisdictionForceSiblingDispute(tx) => {
                let counterparty = crate::cross_j::force_sibling_dispute_counterparty(
                    state,
                    &tx.route_id,
                    &tx.observed_counterparty_entity_id,
                )?;
                dispute::apply_prepare(
                    state,
                    types::PrepareDisputeEntityTx {
                        counterparty_entity_id: counterparty,
                        description: Some(format!("sibling-dispute:{}", tx.route_id)),
                        min_cooldown_ms: 0,
                        cross_jurisdiction_route_id: Some(tx.route_id),
                        starter_initial_arguments: None,
                    },
                    account_views,
                    runtime_seed,
                    &mut envelope_mutations,
                    &mut routed_entity_outputs,
                    &mut events,
                    &mut orderbook_deltas,
                    &mut outputs,
                    paybook,
                    &mut account_txs,
                )?;
            }
            LocalEntityFinancialTx::DirectPayment(tx) => direct_payment::apply_direct_payment(
                state,
                paybook,
                tx,
                account_views,
                &mut outputs,
                &mut account_txs,
                &mut events,
                &mut wake_targets,
                atomic_command,
            )?,
            LocalEntityFinancialTx::DisputeFinalize(tx) => dispute::apply_finalize(
                state,
                tx,
                account_views,
                &mut envelope_mutations,
                &mut routed_entity_outputs,
                &mut events,
            )?,
            LocalEntityFinancialTx::DisputeStart(tx) => dispute::apply_start(
                state,
                tx,
                account_views,
                runtime_seed,
                &mut envelope_mutations,
                &mut routed_entity_outputs,
                &mut events,
            )?,
            LocalEntityFinancialTx::ExtendCredit(tx) => extend_credit::apply_extend_credit(
                state,
                tx,
                account_views,
                &mut account_txs,
                &mut events,
                &mut wake_targets,
            )?,
            LocalEntityFinancialTx::HtlcPayment(tx) => htlc_payment::apply_htlc_payment(
                state,
                paybook,
                tx,
                context,
                account_views,
                &mut account_txs,
                &mut outputs,
                &mut events,
            )?,
            LocalEntityFinancialTx::OpenAccount(mut tx) => {
                tx.pin_public &= open_account::may_advertise(account_views);
                open_account::apply(
                    state,
                    tx,
                    genesis_policy,
                    usd_anchors,
                    &mut account_creates,
                    &mut account_txs,
                    &mut events,
                )?;
            }
            LocalEntityFinancialTx::PlaceSwapOffer(tx) => {
                swap_requests::apply_place_swap_offer(
                    state,
                    tx,
                    &mut account_txs,
                    &mut wake_targets,
                )?;
            }
            LocalEntityFinancialTx::PrepareDispute(tx) => dispute::apply_prepare(
                state,
                tx,
                account_views,
                runtime_seed,
                &mut envelope_mutations,
                &mut routed_entity_outputs,
                &mut events,
                &mut orderbook_deltas,
                &mut outputs,
                paybook,
                &mut account_txs,
            )?,
            LocalEntityFinancialTx::ProcessHtlcTimeouts(tx) => {
                for (account_id, lock_id) in tx.expired_locks {
                    if let Some(route) = paybook.entry(state, &lock_id)? {
                        let outbound_lock_live = route
                            .outbound_entity
                            .as_ref()
                            .and_then(|peer| account_views.get(peer))
                            .is_some_and(|view| {
                                view.htlc_locks.contains_key(&lock_id)
                                    || view.pending_htlc_lock_ids.contains(&lock_id)
                            });
                        if crate::payment_timeout_held(route, &account_id, outbound_lock_live) {
                            continue;
                        }
                    }
                    account_txs.push((
                        account_id,
                        AccountTx::HtlcResolve(xln_rscore_engine::HtlcResolveTx {
                            lock_id,
                            outcome: xln_rscore_engine::HtlcResolveOutcome::Error {
                                reason: Some("timeout".into()),
                            },
                        }),
                    ));
                }
            }
            LocalEntityFinancialTx::ProposeCancelSwap(tx) => {
                swap_requests::apply_cancel_swap(state, tx, &mut account_txs, &mut wake_targets)?;
            }
            LocalEntityFinancialTx::RequestCollateral(tx) => {
                request_collateral::apply_request_collateral(
                    state,
                    tx,
                    &mut account_txs,
                    &mut wake_targets,
                );
            }
            LocalEntityFinancialTx::RequestCredit(tx) => credit_request::apply_request_credit(
                state,
                tx,
                &mut account_txs,
                &mut events,
                &mut wake_targets,
            )?,
            LocalEntityFinancialTx::ResolveHtlcLock(tx) => resolve_htlc::apply(
                state,
                paybook,
                tx,
                account_views,
                &mut account_txs,
                &mut events,
                &mut wake_targets,
            )?,
            LocalEntityFinancialTx::QuoteBackedR2c(tx) => quote_r2c::apply(
                state,
                tx,
                account_views,
                &mut events,
                &mut envelope_mutations,
            )?,
            LocalEntityFinancialTx::SetAccountCreditPolicy { counterparty, data } => {
                if !state.known_accounts.contains(&counterparty) {
                    return Err(EntityKernelError::rejected(
                        "setAccountCreditPolicy",
                        format!("ACCOUNT_CREDIT_POLICY_ACCOUNT_MISSING:{counterparty}"),
                    ));
                }
                let policy = state
                    .credit
                    .configure(&counterparty, &data, state.timestamp)
                    .map_err(|detail| {
                        EntityKernelError::rejected("setAccountCreditPolicy", detail)
                    })?;
                let usd_limit = policy
                    .usd_limit_minor
                    .map_or_else(|| "none".into(), |limit| limit.to_string());
                events.push(EntityFrameEvent::Status {
                    message: format!(
                        "Credit policy updated for {}: usdLimit={usd_limit}",
                        dispute::last4(&counterparty)
                    ),
                });
                recheck_auto_rebalance(
                    state,
                    &counterparty,
                    policy.max_rebalance_fee_bps,
                    account_views,
                    &envelope_mutations,
                    &mut account_txs,
                    &mut wake_targets,
                )?;
            }
            LocalEntityFinancialTx::SetRebalancePolicy(tx) => {
                if state.known_accounts.contains(&tx.counterparty_entity_id) {
                    let policy = xln_rscore_protocol::CanonicalValue::Object(vec![
                        (
                            "r2cRequestSoftLimit".into(),
                            xln_rscore_protocol::CanonicalValue::BigInt(tx.r2c_request_soft_limit),
                        ),
                        (
                            "hardLimit".into(),
                            xln_rscore_protocol::CanonicalValue::BigInt(tx.hard_limit),
                        ),
                        (
                            "maxAcceptableFee".into(),
                            xln_rscore_protocol::CanonicalValue::BigInt(tx.max_acceptable_fee),
                        ),
                    ]);
                    let peer = tx.counterparty_entity_id;
                    envelope_mutations.push((
                        peer.clone(),
                        AccountEnvelopeMutation::SetRebalancePolicy {
                            token_id: u32::from(tx.token_id.get()),
                            policy,
                        },
                    ));
                    let max_fee_bps = state
                        .credit
                        .max_rebalance_fee_bps(&peer)
                        .map_err(EntityKernelError::output)?;
                    recheck_auto_rebalance(
                        state,
                        &peer,
                        max_fee_bps,
                        account_views,
                        &envelope_mutations,
                        &mut account_txs,
                        &mut wake_targets,
                    )?;
                }
            }
            LocalEntityFinancialTx::SettleApprove(tx) => {
                settlement::apply_approve(state, tx, account_views, &mut events)?
            }
            LocalEntityFinancialTx::SettleExecute(tx) => {
                settlement::apply_execute(state, tx, account_views, &mut account_txs, &mut events)?
            }
            LocalEntityFinancialTx::SettlePropose(tx) => settlement::apply_propose(
                state,
                tx,
                account_views,
                &mut account_txs,
                &mut events,
                &mut outputs,
            )?,
            LocalEntityFinancialTx::SettleReject(tx) => {
                settlement::apply_reject(state, tx, account_views, &mut account_txs, &mut events)?
            }
            LocalEntityFinancialTx::SettleUpdate(tx) => {
                settlement::apply_update(state, tx, account_views, &mut account_txs, &mut events)?
            }
        }
    }
    // Output routing keeps exactly one trigger-only self-wake per target
    // before anything durable exists (TS merges identically before its
    // Runtime FIFO), so pre-merge multiplicity is unobservable. Collapse it
    // here instead of allocating and encoding one wake object per payment.
    let mut seen_wake_targets = std::collections::BTreeSet::new();
    wake_targets.retain(|target| seen_wake_targets.insert(target.clone()));
    Ok(LocalFinancialResult {
        account_creates,
        account_txs,
        outputs,
        events,
        wake_targets,
        envelope_mutations,
        routed_entity_outputs,
        orderbook_deltas,
    })
}

pub(crate) use settlement::apply_committed_settlement_followup;

fn recheck_auto_rebalance(
    state: &EntityStateSlice,
    peer: &str,
    max_fee_bps: u16,
    views: &BTreeMap<String, LocalAccountFinancialView>,
    mutations: &[(String, AccountEnvelopeMutation)],
    queued: &mut Vec<(String, AccountTx)>,
    wake_targets: &mut Vec<String>,
) -> Result<(), EntityKernelError> {
    if state.hub_rebalance_config.is_some() || max_fee_bps == 0 {
        return Ok(());
    }
    let Some(view) = views.get(peer) else {
        return Ok(());
    };
    for candidate in &view.auto_rebalance {
        let same_token = |tx: &AccountTx| matches!(tx, AccountTx::RequestCollateral { token_id, .. } if *token_id == candidate.token_id);
        if view.staged.iter().any(same_token)
            || queued
                .iter()
                .any(|(other, tx)| other == peer && same_token(tx))
        {
            continue;
        }
        let updated = mutations
            .iter()
            .rev()
            .find_map(|(other, mutation)| match mutation {
                AccountEnvelopeMutation::SetRebalancePolicy { token_id, policy }
                    if other == peer && *token_id == u32::from(candidate.token_id.get()) =>
                {
                    Some(policy)
                }
                _ => None,
            });
        if let Some(request) = candidate
            .request(max_fee_bps, updated)
            .map_err(|error| EntityKernelError::output(error.to_string()))?
        {
            queued.push((peer.to_owned(), request));
            wake_targets.push(state.entity_id.clone());
        }
    }
    Ok(())
}
