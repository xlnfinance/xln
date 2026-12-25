use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use num_bigint::BigInt;
use xln_rscore_engine::{AccountOutput, AccountTx, HtlcResolveOutcome, TokenId};
use xln_rscore_protocol::CanonicalValue;
use xln_rscore_protocol::hex_util::encode_hex_prefixed;

use crate::commitment::compute_commitments;
use crate::j_batch::broadcast::{self, Request};
use crate::j_events::apply_committed_j_event_claim;
use crate::local_financial::{
    LocalAccountFinancialView, apply_local_entity_financial_txs_with_atomicity,
};
use crate::paybook::{
    PaybookChanges, PaybookEffects, committed_htlc_lock, committed_htlc_resolve,
    direct_payment_forward, revealed_secret_followup, timed_out_followup,
};
use crate::swapbook::{
    OrderbookPairJob, OrderbookPairResult, PreparedOrderbookStage, SameJOffer, SameJOutputDelta,
    install_orderbook_outputs, prepare_orderbook_outputs, validate_orderbook_outputs,
};
use crate::types::{AccountProposalWork, TargetedAccountTx};
use crate::{
    DeterministicContext, EntityFrameEvent, EntityKernelError, EntityKernelOutput,
    EntityKernelResult, EntityStateSlice, OrderedAccountCommit, SchedulerCommand,
};
use crate::{
    LocalEntityOutput, LocalEntityTx, apply_cross_jurisdiction_entity_txs, authorize_runtime_output,
};

fn profile_entity() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var("XLN_RSCORE_PROFILE_ENTITY").as_deref() == Ok("1"))
}

fn hub_config_field<'a>(
    config: &'a CanonicalValue,
    field: &'static str,
) -> Result<&'a CanonicalValue, EntityKernelError> {
    let CanonicalValue::Object(entries) = config else {
        return Err(EntityKernelError::HubRebalanceConfigInvalid {
            detail: "OBJECT".to_string(),
        });
    };
    entries
        .iter()
        .find_map(|(key, value)| (key == field).then_some(value))
        .ok_or(EntityKernelError::HubRebalanceConfigInvalid {
            detail: field.to_string(),
        })
}

pub(crate) fn build_hub_rebalance_policy_tx(
    config: &CanonicalValue,
    anchor: xln_rscore_protocol::TokenUsdAnchor,
) -> Result<AccountTx, EntityKernelError> {
    let CanonicalValue::Number(version) = hub_config_field(config, "policyVersion")? else {
        return Err(EntityKernelError::HubRebalanceConfigInvalid {
            detail: "policyVersion".to_string(),
        });
    };
    let policy_version = version.as_str().parse::<u64>().map_err(|_| {
        EntityKernelError::HubRebalanceConfigInvalid {
            detail: "policyVersion".to_string(),
        }
    })?;
    if policy_version == 0 {
        return Err(EntityKernelError::HubRebalanceConfigInvalid {
            detail: "policyVersion".to_string(),
        });
    }
    let CanonicalValue::BigInt(liquidity_fee_bps) =
        hub_config_field(config, "rebalanceLiquidityFeeBps")?
    else {
        return Err(EntityKernelError::HubRebalanceConfigInvalid {
            detail: "rebalanceLiquidityFeeBps".to_string(),
        });
    };
    if liquidity_fee_bps < &BigInt::from(0) {
        return Err(EntityKernelError::HubRebalanceConfigInvalid {
            detail: "rebalanceLiquidityFeeBps".to_string(),
        });
    }
    let notice_period_seconds = match match config {
        CanonicalValue::Object(fields) => fields
            .iter()
            .find_map(|(key, value)| (key == "termNoticePeriodSeconds").then_some(value)),
        _ => None,
    } {
        Some(CanonicalValue::Number(value)) => Some(
            value
                .as_str()
                .parse::<u64>()
                .map_err(|_| EntityKernelError::output("HUB_TERM_NOTICE_INVALID"))?,
        ),
        None => Some(2_592_000),
        _ => return Err(EntityKernelError::output("HUB_TERM_NOTICE_INVALID")),
    };
    let base_fee = xln_rscore_protocol::rebalance_base_fee_for_anchor(anchor)
        .map_err(|error| EntityKernelError::output(format!("HUB_POLICY_BASE_FEE:{error}")))?;
    Ok(AccountTx::RebalancePolicy {
        notice_period_seconds,
        token_id: anchor.token_id,
        policy_version,
        base_fee,
        liquidity_fee_bps: liquidity_fee_bps.clone(),
        gas_fee: BigInt::from(0),
    })
}

fn append_set_hub_config_policy_targets(
    state: &EntityStateSlice,
    local_account_views: &BTreeMap<String, LocalAccountFinancialView>,
    usd_anchors: &crate::EntityTokenUsdAnchors,
    local_account_txs: &mut Vec<(String, AccountTx)>,
    local_wake_targets: &mut Vec<String>,
) -> Result<(), EntityKernelError> {
    let Some(config) = state.hub_rebalance_config.as_ref() else {
        return Err(EntityKernelError::HubRebalanceConfigInvalid {
            detail: "hubRebalanceConfig".to_string(),
        });
    };
    let mut account_ids: Vec<&String> = state.known_accounts.iter().collect();
    account_ids.sort_by(|left, right| crate::consensus::compare_utf16(left, right));
    let mut emitted = false;
    for account_id in account_ids {
        let Some(view) = local_account_views.get(account_id) else {
            continue;
        };
        let mut token_ids: Vec<u32> = view
            .delta_token_ids
            .iter()
            .map(|token_id| u32::from(token_id.get()))
            .collect();
        token_ids.sort_unstable();
        token_ids.dedup();
        for token_id in token_ids {
            let Some(anchor) = usd_anchors.get(token_id) else {
                continue;
            };
            local_account_txs.push((
                account_id.clone(),
                build_hub_rebalance_policy_tx(config, anchor)?,
            ));
            emitted = true;
        }
    }
    if emitted {
        local_wake_targets.push(state.entity_id.clone());
    }
    Ok(())
}

fn initial_hub_policy_txs(
    state: &EntityStateSlice,
    commit: &OrderedAccountCommit,
    created_accounts: &BTreeSet<String>,
    usd_anchors: &crate::EntityTokenUsdAnchors,
) -> Result<Vec<AccountTx>, EntityKernelError> {
    if !created_accounts.contains(&commit.account_id)
        || !commit.committed_via_new_frame
        || commit.frame_height != 1
    {
        return Ok(Vec::new());
    }
    let Some(config) = state.hub_rebalance_config.as_ref() else {
        return Ok(Vec::new());
    };
    // The opener picks genesis token ids (any u16). A hub has a default policy
    // only for anchored tokens; any other id gets none instead of
    // TOKEN_USD_RATE_UNAVAILABLE halting the hub after the frame committed
    // (TS buildInitialHubPolicyTargets).
    commit
        .transitions
        .iter()
        .filter_map(|transition| match transition.tx {
            AccountTx::AddDelta { token_id } => Some(u32::from(token_id.get())),
            _ => None,
        })
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter_map(|token_id| usd_anchors.get(token_id))
        .map(|anchor| build_hub_rebalance_policy_tx(config, anchor))
        .collect()
}

fn require_one_output<'a>(
    outputs: &'a [AccountOutput],
    expected: &'static str,
) -> Result<&'a AccountOutput, EntityKernelError> {
    if outputs.len() != 1 {
        return Err(EntityKernelError::output(format!(
            "{expected}:COUNT:{}",
            outputs.len()
        )));
    }
    Ok(&outputs[0])
}

fn validate_direct_outputs(outputs: &[AccountOutput]) -> Result<(), EntityKernelError> {
    if outputs.len() > 1
        || outputs
            .iter()
            .any(|output| !matches!(output, AccountOutput::DirectPaymentForward { .. }))
    {
        return Err(EntityKernelError::output("DIRECT_PAYMENT_OUTPUTS"));
    }
    Ok(())
}

fn swap_offer_delta(
    account_id: &str,
    offer_id: &str,
    outputs: Vec<AccountOutput>,
) -> Result<Option<SameJOutputDelta>, EntityKernelError> {
    let [AccountOutput::SwapOfferUpsert { offer }] = outputs.as_slice() else {
        if outputs.len() != 1 {
            return Err(EntityKernelError::output(format!(
                "SWAP_OFFER:COUNT:{}",
                outputs.len()
            )));
        }
        return Err(EntityKernelError::output("SWAP_OFFER_KIND"));
    };
    if offer.offer_id != offer_id {
        return Err(EntityKernelError::output("SWAP_OFFER_ID"));
    }
    let AccountOutput::SwapOfferUpsert { offer } = outputs
        .into_iter()
        .next()
        .ok_or_else(|| EntityKernelError::output("SWAP_OFFER:COUNT:0"))?
    else {
        unreachable!("validated swap offer output")
    };
    Ok(Some(SameJOutputDelta::Upsert {
        account_id: account_id.to_string(),
        offer: Box::new(SameJOffer::from(*offer)),
    }))
}

fn swap_resolve_delta(
    account_id: &str,
    offer_id: &str,
    outputs: Vec<AccountOutput>,
) -> Result<SameJOutputDelta, EntityKernelError> {
    if outputs.len() != 1 {
        return Err(EntityKernelError::output(format!(
            "SWAP_RESOLVE:COUNT:{}",
            outputs.len()
        )));
    }
    match outputs
        .into_iter()
        .next()
        .ok_or_else(|| EntityKernelError::output("SWAP_RESOLVE:COUNT:0"))?
    {
        AccountOutput::SwapOfferUpsert { offer } if offer.offer_id == offer_id => {
            Ok(SameJOutputDelta::Upsert {
                account_id: account_id.to_string(),
                offer: Box::new(SameJOffer::from(*offer)),
            })
        }
        AccountOutput::SwapOfferRemove {
            offer_id: output_id,
            maker_is_left: _,
        } if output_id == offer_id => Ok(SameJOutputDelta::Remove {
            account_id: account_id.to_string(),
            offer_id: output_id,
        }),
        _ => Err(EntityKernelError::output("SWAP_RESOLVE_KIND_OR_ID")),
    }
}

fn swap_cancel_delta(
    account_id: &str,
    offer_id: &str,
    outputs: &[AccountOutput],
) -> Result<SameJOutputDelta, EntityKernelError> {
    let output = require_one_output(outputs, "SWAP_CANCEL")?;
    let AccountOutput::SwapCancelRequest {
        offer_id: output_id,
    } = output
    else {
        return Err(EntityKernelError::output("SWAP_CANCEL_KIND"));
    };
    if output_id != offer_id {
        return Err(EntityKernelError::output("SWAP_CANCEL_ID"));
    }
    Ok(SameJOutputDelta::CancelRequest {
        account_id: account_id.to_string(),
        offer_id: offer_id.to_string(),
    })
}

fn htlc_output<'a>(
    tx: &xln_rscore_engine::HtlcResolveTx,
    outputs: &'a [AccountOutput],
) -> Result<&'a AccountOutput, EntityKernelError> {
    let output = require_one_output(outputs, "HTLC_RESOLVE")?;
    let valid = match (&tx.outcome, output) {
        (
            HtlcResolveOutcome::Secret { secret: tx_secret },
            AccountOutput::HtlcSecret {
                lock_id, secret, ..
            },
        ) => lock_id == &tx.lock_id && secret == tx_secret,
        (HtlcResolveOutcome::Error { .. }, AccountOutput::HtlcError { lock_id, .. }) => {
            lock_id == &tx.lock_id
        }
        _ => false,
    };
    valid
        .then_some(output)
        .ok_or_else(|| EntityKernelError::output("HTLC_RESOLVE_KIND_OR_ID"))
}

fn preapply_resolves(
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    commit: &mut OrderedAccountCommit,
    jurisdiction_id: Option<&str>,
    outputs: &mut Vec<EntityKernelOutput>,
    account_txs: &mut Vec<TargetedAccountTx>,
) -> Result<(Vec<AccountOutput>, Vec<AccountOutput>), EntityKernelError> {
    let mut effects = PaybookEffects {
        account_txs,
        outputs,
    };
    let local_side = if state.entity_id.as_str() < commit.account_id.as_str() {
        xln_rscore_engine::Side::Left
    } else {
        xln_rscore_engine::Side::Right
    };
    let mut retained = Vec::with_capacity(commit.transitions.len());
    let mut timed_out = Vec::new();
    let mut revealed = Vec::new();
    for transition in std::mem::take(&mut commit.transitions) {
        let AccountTx::HtlcResolve(tx) = &transition.tx else {
            retained.push(transition);
            continue;
        };
        let output = htlc_output(tx, &transition.outputs)?;
        committed_htlc_resolve(
            state,
            paybook,
            &commit.account_id,
            output,
            jurisdiction_id,
            &mut effects,
        )?;
        let output = transition
            .outputs
            .into_iter()
            .next()
            .ok_or_else(|| EntityKernelError::output("HTLC_RESOLVE_OUTPUT_MISSING"))?;
        match output {
            AccountOutput::HtlcSecret { .. } => revealed.push(output),
            // Only a released lock this Entity sent may unwind a route; our own
            // rejection of a colliding inbound lock must never reach it.
            AccountOutput::HtlcError { sender, .. } => {
                if sender == local_side {
                    timed_out.push(output);
                }
            }
            _ => return Err(EntityKernelError::output("HTLC_RESOLVE_KIND_OR_ID")),
        }
    }
    commit.transitions = retained;
    Ok((timed_out, revealed))
}

fn project_request_collateral_output(
    state: &EntityStateSlice,
    commit: &OrderedAccountCommit,
    token_id: TokenId,
    account_outputs: &[AccountOutput],
    outputs: &mut Vec<EntityKernelOutput>,
) -> Result<(), EntityKernelError> {
    let [output] = account_outputs else {
        if account_outputs.is_empty() {
            return Ok(());
        }
        return Err(EntityKernelError::output("REQUEST_COLLATERAL_OUTPUT_COUNT"));
    };
    let AccountOutput::RequestCollateralCommitted {
        entity_id,
        account_id,
        token_id: output_token_id,
        requested_amount,
        prepaid_fee,
        requested_at,
    } = output
    else {
        return Err(EntityKernelError::output(
            "REQUEST_COLLATERAL_COMMITTED_OUTPUT",
        ));
    };
    if entity_id != &state.entity_id
        || account_id != &commit.account_id
        || output_token_id != &token_id
        || requested_amount <= &BigInt::from(0_u8)
        || prepaid_fee <= &BigInt::from(0_u8)
        || *requested_at != commit.frame_timestamp
    {
        return Err(EntityKernelError::output(
            "REQUEST_COLLATERAL_COMMITTED_BINDING",
        ));
    }
    outputs.push(EntityKernelOutput::RequestCollateralCommitted {
        entity_id: entity_id.clone(),
        account_id: account_id.clone(),
        token_id: output_token_id.get(),
        requested_amount: requested_amount.clone(),
        prepaid_fee: prepaid_fee.clone(),
        requested_at: *requested_at,
    });
    Ok(())
}

fn preproject_account_runtime_outputs(
    state: &EntityStateSlice,
    commit: &OrderedAccountCommit,
    outputs: &mut Vec<EntityKernelOutput>,
) -> Result<(), EntityKernelError> {
    for transition in &commit.transitions {
        match &transition.tx {
            AccountTx::JEventClaim(claim) => apply_committed_j_event_claim(
                &state.entity_id,
                &commit.account_id,
                claim,
                &transition.outputs,
                outputs,
            )?,
            AccountTx::RequestCollateral { token_id, .. } => project_request_collateral_output(
                state,
                commit,
                *token_id,
                &transition.outputs,
                outputs,
            )?,
            _ => {}
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn apply_commit_transitions(
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    commit: &mut OrderedAccountCommit,
    context: &DeterministicContext,
    consumed_htlcs: &mut BTreeSet<(String, String)>,
    deltas: &mut Vec<SameJOutputDelta>,
    account_txs: &mut Vec<TargetedAccountTx>,
    outputs: &mut Vec<EntityKernelOutput>,
    routed_entity_outputs: &mut Vec<LocalEntityOutput>,
    entity_events: &mut Vec<EntityFrameEvent>,
    created_accounts: &BTreeSet<String>,
    timed_out: Vec<AccountOutput>,
    revealed: Vec<AccountOutput>,
    local_account_views: &BTreeMap<String, LocalAccountFinancialView>,
    usd_anchors: &crate::EntityTokenUsdAnchors,
    staged_before: usize,
) -> Result<(), EntityKernelError> {
    let mut direct_forwards = Vec::new();
    let initial_policy_txs = initial_hub_policy_txs(state, commit, created_accounts, usd_anchors)?;
    let transitions = std::mem::take(&mut commit.transitions);
    let last_settlement_transition = transitions
        .iter()
        .rposition(|transition| matches!(transition.tx, AccountTx::SettleTransition { .. }));
    let local_is_left = state.entity_id.as_str() < commit.account_id.as_str();
    let proposer_is_left = if commit.committed_via_new_frame {
        !local_is_left
    } else {
        local_is_left
    };
    // TS applyOrderbookMatching and local cancellation do no book work on
    // a trader without orderbookExt. Its offer/cancel commits via ACK, its
    // resolve via the peer frame. Still validate every Account output below
    // and require the extension for a counterparty's offer at the matcher.
    let project_offer = state.orderbook.is_some() || commit.committed_via_new_frame;
    let project_resolve = state.orderbook.is_some() || !commit.committed_via_new_frame;
    for (transition_index, mut transition) in transitions.into_iter().enumerate() {
        if crate::local_financial::apply_committed_settlement_followup(
            state,
            &commit.account_id,
            &transition.tx,
            last_settlement_transition == Some(transition_index),
            proposer_is_left,
            local_account_views.get(&commit.account_id),
        )? {
            if !transition.outputs.is_empty() {
                return Err(EntityKernelError::output(format!(
                    "SETTLEMENT_COMMITTED_OUTPUTS:{}",
                    transition.outputs.len()
                )));
            }
            continue;
        }
        if crate::lendbook::apply_committed_lending_followup(
            state,
            commit,
            &transition,
            local_account_views.get(&commit.account_id),
            account_txs,
            entity_events,
        )? {
            continue;
        }
        if crate::credit_request::apply_committed_credit_request_followup(
            state,
            commit,
            &transition,
            local_account_views.get(&commit.account_id),
            usd_anchors,
            account_txs,
        )? {
            continue;
        }
        if let Some(applied) = crate::cross_j::apply_committed_account_tx_followup(
            state,
            &commit.account_id,
            commit.frame_timestamp,
            &transition.tx,
        )? {
            if !transition.outputs.is_empty() {
                return Err(EntityKernelError::output(format!(
                    "CROSS_J_COMMITTED_OUTPUTS:{}:{}",
                    transition.tx.wire_name(),
                    transition.outputs.len(),
                )));
            }
            deltas.extend(applied.orderbook_deltas);
            for work in applied.proposal_work {
                account_txs.extend(work.txs.into_iter().map(|tx| (work.account_id.clone(), tx)));
            }
            routed_entity_outputs.extend(applied.outputs);
            entity_events.extend(applied.events);
            continue;
        }
        let mut effects = PaybookEffects {
            account_txs,
            outputs,
        };
        match &transition.tx {
            AccountTx::DirectPayment { .. } => {
                validate_direct_outputs(&transition.outputs)?;
                direct_forwards.extend(std::mem::take(&mut transition.outputs));
            }
            AccountTx::HtlcLock(tx) => {
                if !transition.outputs.is_empty() {
                    return Err(EntityKernelError::output("HTLC_LOCK_OUTPUTS"));
                }
                committed_htlc_lock(
                    state,
                    paybook,
                    commit,
                    tx,
                    context,
                    consumed_htlcs,
                    local_account_views,
                    staged_before,
                    &mut effects,
                )?;
            }
            AccountTx::HtlcResolve(_) => unreachable!("resolve transitions were pre-applied"),
            AccountTx::SwapOffer { offer_id, .. } => {
                if let Some(delta) = swap_offer_delta(
                    &commit.account_id,
                    offer_id,
                    std::mem::take(&mut transition.outputs),
                )? && project_offer
                {
                    deltas.push(delta);
                }
            }
            AccountTx::SwapResolve { offer_id, .. } => {
                let delta = swap_resolve_delta(
                    &commit.account_id,
                    offer_id,
                    std::mem::take(&mut transition.outputs),
                )?;
                if project_resolve {
                    deltas.push(delta);
                }
            }
            AccountTx::SwapCancelRequest { offer_id } => {
                // The live thing decides: a user may give a same-chain offer the id of a waiting order.
                let view = local_account_views.get(&commit.account_id);
                if let Some(route) =
                    crate::cross_j::live_source_order_route(state, view, offer_id)?.cloned()
                {
                    // Cross-j cancellation stays in the route/book lifecycle;
                    // it must never delete a coincident same-J order key.
                    if transition.outputs.len() != 1 {
                        return Err(EntityKernelError::output(format!(
                            "CROSS_J_SWAP_CANCEL:COUNT:{}",
                            transition.outputs.len()
                        )));
                    }
                    let applied =
                        crate::cross_j::apply_cross_jurisdiction_cancel_request(state, &route)?;
                    deltas.extend(applied.orderbook_deltas);
                    routed_entity_outputs.extend(applied.outputs);
                    entity_events.extend(applied.events);
                    for work in applied.proposal_work {
                        account_txs
                            .extend(work.txs.into_iter().map(|tx| (work.account_id.clone(), tx)));
                    }
                } else {
                    let delta =
                        swap_cancel_delta(&commit.account_id, offer_id, &transition.outputs)?;
                    if project_offer {
                        deltas.push(delta);
                    }
                }
            }
            AccountTx::JEventClaim(_) | AccountTx::RequestCollateral { .. } => {}
            AccountTx::AddDelta { .. }
            | AccountTx::SetCreditLimit { .. }
            | AccountTx::RebalanceRefund { .. }
            | AccountTx::RebalancePolicy { .. } => {
                if !transition.outputs.is_empty() {
                    return Err(EntityKernelError::output("STATE_ONLY_TX_OUTPUTS"));
                }
            }
            AccountTx::LendingFund { .. }
            | AccountTx::LendingRate { .. }
            | AccountTx::LendingBorrowRequest { .. }
            | AccountTx::LendingRepay { .. }
            | AccountTx::LendingDisburse { .. }
            | AccountTx::LendingCloseRequest { .. }
            | AccountTx::LendingClosePayout { .. } => {
                return Err(EntityKernelError::lending(format!(
                    "COMMITTED_FOLLOWUP_NOT_HANDLED:{}",
                    transition.tx.wire_name()
                )));
            }
            AccountTx::CreditRequest { .. } => {
                return Err(EntityKernelError::output(
                    "CREDIT_REQUEST_COMMITTED_FOLLOWUP_NOT_HANDLED",
                ));
            }
            AccountTx::CrossPullLock { .. } | AccountTx::CrossPullClose { .. } => {
                return Err(EntityKernelError::output(format!(
                    "CROSS_J_COMMITTED_FOLLOWUP_NOT_HANDLED:{}",
                    transition.tx.wire_name()
                )));
            }
            AccountTx::SettleTransition { .. } => {
                return Err(EntityKernelError::output(
                    "SETTLEMENT_COMMITTED_FOLLOWUP_NOT_HANDLED",
                ));
            }
        }
    }
    account_txs.extend(
        initial_policy_txs
            .into_iter()
            .map(|tx| (commit.account_id.clone(), tx)),
    );
    let mut effects = PaybookEffects {
        account_txs,
        outputs,
    };
    // Canonical TS first consumes frame-owned HTLC locks/swaps, then applies
    // parent follow-ups in direct -> timeout -> secret order. This ordering is
    // observable when one target Account receives multiple outbound txs.
    for output in &direct_forwards {
        direct_payment_forward(state, output, &mut effects)?;
    }
    for output in &timed_out {
        timed_out_followup(state, paybook, &commit.account_id, output, &mut effects)?;
    }
    for output in &revealed {
        revealed_secret_followup(
            state,
            paybook,
            output,
            context.jurisdiction_id.as_deref(),
            &mut effects,
        )?;
    }
    Ok(())
}

fn validate_commit(
    state: &EntityStateSlice,
    commit: &OrderedAccountCommit,
) -> Result<(), EntityKernelError> {
    if !state.known_accounts.contains(&commit.account_id) {
        return Err(EntityKernelError::AccountMissing {
            account_id: commit.account_id.clone(),
        });
    }
    Ok(())
}

fn group_proposal_work(account_txs: Vec<TargetedAccountTx>) -> Vec<AccountProposalWork> {
    // The map is lookup-only; canonical proposal order lives in `grouped`, so
    // randomized hash iteration can never affect committed bytes.
    let mut positions = HashMap::<String, usize>::new();
    let mut grouped = Vec::<AccountProposalWork>::new();
    for (account_id, tx) in account_txs {
        if let Some(index) = positions.get(&account_id).copied() {
            grouped[index].txs.push(tx);
            continue;
        }
        positions.insert(account_id.clone(), grouped.len());
        grouped.push(AccountProposalWork {
            account_id,
            txs: vec![tx],
        });
    }
    grouped
}

/// Nested collective Account admissions already precede this wake-owned
/// lending work, matching TypeScript applyRegularEntityTx ordering.
fn append_scheduled_account_txs(
    state: &mut EntityStateSlice,
    commands: &[SchedulerCommand],
    account_txs: &mut Vec<TargetedAccountTx>,
) -> Result<(), EntityKernelError> {
    for command in commands {
        match command {
            SchedulerCommand::SettleOverdueLending { loans } => {
                crate::lendbook::settle_overdue_lending_loans(state, loans, account_txs)?;
            }
            SchedulerCommand::ProcessHtlcTimeouts { .. }
            | SchedulerCommand::PrepareDisputes { .. }
            | SchedulerCommand::DeferSecretAck { .. }
            | SchedulerCommand::AutoFinalizeDispute { .. }
            | SchedulerCommand::BroadcastQueuedDisputeFinalization
            | SchedulerCommand::CrossJOrderbookSweep { .. }
            | SchedulerCommand::HubRebalance => {}
        }
    }
    Ok(())
}

/// Owner canon (AGENTS.md REJECT POLICY): a user can never take the hub down.
/// The handler rejected before any mutation. Log the audit line and return the
/// typed reject unchanged: the resident round maps it to
/// `ResidentEntityError::LocalCommandRejected { operation_index }` and the
/// Runtime loop evicts exactly that one command (frame tx) and retries the
/// round with the rest of the signer's queue, the same atomic per-frame-tx
/// eviction as TS `buildEntityProposalEvictingRejected`. Nothing here reads
/// process env, and no other queued tx is dropped for this one.
fn log_local_reject(
    entity_id: &str,
    signer_id: &str,
    error: EntityKernelError,
) -> EntityKernelError {
    if let EntityKernelError::RejectedEntityTx { kind, detail } = &error {
        eprintln!(
            "[ERROR][reject] entity tx rejected and dropped: entity={entity_id} signer={signer_id} kind={kind} detail={detail}"
        );
    }
    error
}

pub(crate) struct EntityTransitionResult {
    pub(crate) state: EntityStateSlice,
    pub(crate) account_creates: Vec<xln_rscore_batch::AccountSeed>,
    pub(crate) proposal_work: Vec<AccountProposalWork>,
    /// First inbound position that targeted each proposal-work Account, in
    /// discovery order: the TS first-touch anchor for Accounts an inbound
    /// commit reached through local effects instead of its own input.
    pub(crate) proposal_origins: Vec<(String, usize)>,
    /// Every proposal-work AccountTx with the inbound position of the commit
    /// that produced it. TS sees these txs in the Account mempool while it
    /// applies later inputs of the same frame; Rust applies inbound first.
    pub(crate) proposal_tx_origins: Vec<(String, usize)>,
    pub(crate) outputs: Vec<EntityKernelOutput>,
    pub(crate) local_events: Vec<crate::EntityFrameEvent>,
    pub(crate) non_mutating_wake_targets: Vec<String>,
    pub(crate) routed_entity_outputs: Vec<LocalEntityOutput>,
    pub(crate) j_outputs: Vec<crate::EntityJOutput>,
    pub(crate) local_hashes_to_sign: Vec<crate::HashToSign>,
    pub(crate) account_envelope_mutations: Vec<(String, crate::AccountEnvelopeMutation)>,
    pub(crate) paybook_changes: PaybookChanges,
    pub(crate) orderbook_deltas: Vec<SameJOutputDelta>,
    /// Accounts whose frame on its way goes out once more, each with the number of Accounts that got
    /// work before it.
    pub(crate) resends: Vec<(usize, String)>,
}

impl EntityTransitionResult {
    pub(crate) const fn unchanged(
        state: EntityStateSlice,
        paybook_changes: PaybookChanges,
    ) -> Self {
        Self {
            state,
            account_creates: Vec::new(),
            proposal_work: Vec::new(),
            proposal_origins: Vec::new(),
            proposal_tx_origins: Vec::new(),
            outputs: Vec::new(),
            local_events: Vec::new(),
            non_mutating_wake_targets: Vec::new(),
            routed_entity_outputs: Vec::new(),
            j_outputs: Vec::new(),
            local_hashes_to_sign: Vec::new(),
            account_envelope_mutations: Vec::new(),
            paybook_changes,
            orderbook_deltas: Vec::new(),
            resends: Vec::new(),
        }
    }
}

/// Account views as the earlier transactions of this command left them. One
/// transaction needs no copy of the rows.
struct FrameAccountViews<'a> {
    accounts: Cow<'a, BTreeMap<String, LocalAccountFinancialView>>,
    projected: usize,
    staged: usize,
}

impl<'a> FrameAccountViews<'a> {
    const fn new(accounts: &'a BTreeMap<String, LocalAccountFinancialView>) -> Self {
        Self {
            accounts: Cow::Borrowed(accounts),
            projected: 0,
            staged: 0,
        }
    }

    fn catch_up(
        &mut self,
        mutations: &[(String, crate::AccountEnvelopeMutation)],
        staged: &[TargetedAccountTx],
    ) {
        for (account, mutation) in &mutations[self.projected..] {
            if let Some(view) = self.known(account) {
                mutation.project(view);
            }
        }
        for (account, tx) in &staged[self.staged..] {
            if let Some(view) = self.known(account) {
                view.stage(tx);
            }
        }
        self.projected = mutations.len();
        self.staged = staged.len();
    }

    /// The next transactions of the command read the Account that this one opened.
    fn open(&mut self, seed: &xln_rscore_batch::AccountSeed) -> Result<(), EntityKernelError> {
        let view = LocalAccountFinancialView::of_opened(seed)
            .map_err(|error| EntityKernelError::output(error.to_string()))?;
        self.accounts
            .to_mut()
            .insert(encode_hex_prefixed(seed.account_id.as_bytes()), view);
        Ok(())
    }

    fn known(&mut self, account: &str) -> Option<&mut LocalAccountFinancialView> {
        self.accounts
            .contains_key(account)
            .then(|| self.accounts.to_mut().get_mut(account))
            .flatten()
    }
}

/// The Accounts whose dispute closed the proposal lane, as the frame has them now.
#[derive(Clone, Default)]
pub(crate) struct FrozenAccounts(BTreeSet<String>);

impl FrozenAccounts {
    pub(crate) fn new(accounts: impl IntoIterator<Item = String>) -> Self {
        Self(accounts.into_iter().collect())
    }

    pub(crate) fn observe(&mut self, mutations: &[(String, crate::AccountEnvelopeMutation)]) {
        for (account, mutation) in mutations {
            match mutation.active() {
                Some(true) => drop(self.0.remove(account)),
                Some(false) => drop(self.0.insert(account.clone())),
                None => {}
            }
        }
    }

    /// Parity target: `applyLocalAccountEffects`. What a transaction returns is judged after its own
    /// status write. Work queued in a closed lane would go out if the preparation ends without a dispute.
    pub(crate) fn drop_work<T>(
        &self,
        work: &mut Vec<T>,
        first: usize,
        account: impl Fn(&T) -> &String,
    ) {
        if !self.0.is_empty() {
            work.extract_if(first.., |row| self.0.contains(account(row)))
                .for_each(drop);
        }
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "the canonical pure Entity transition keeps all input branches explicit"
)]
pub(crate) fn apply_entity_transitions(
    mut state: EntityStateSlice,
    mut paybook_changes: PaybookChanges,
    commits: Vec<OrderedAccountCommit>,
    created_accounts: &BTreeSet<String>,
    local_txs: Vec<crate::AdmittedLocalEntityTx>,
    local_account_views: &BTreeMap<String, LocalAccountFinancialView>,
    frozen: &FrozenAccounts,
    local_account_genesis_policy: Option<&xln_rscore_batch::EntityAccountGenesisPolicy>,
    entity_authority: Option<&crate::EntityFrameAuthority>,
    runtime_seed: Option<&str>,
    context: &DeterministicContext,
) -> Result<EntityTransitionResult, EntityKernelError> {
    let total_started = Instant::now();
    let profile = profile_entity();
    let usd_anchors = crate::EntityTokenUsdAnchors::from_authority(entity_authority)
        .map_err(|error| EntityKernelError::output(error.to_string()))?;
    let paybook_rows_before = state.paybook.entries.len();
    // This cardinality exists only for the opt-in profiler. Keeping the scan
    // outside the guard made ordinary production walk every committed Account
    // transition once before the real Entity transition began.
    let (
        transition_count,
        resolve_transition_count,
        resolve_commit_count,
        lock_transition_count,
        lock_new_frame_count,
        lock_envelope_count,
    ) = if profile {
        commits.iter().fold(
            (0_usize, 0_usize, 0_usize, 0_usize, 0_usize, 0_usize),
            |(transitions, resolves, resolve_commits, locks, new_locks, enveloped_locks),
             commit| {
                let commit_resolves = commit
                    .transitions
                    .iter()
                    .filter(|transition| matches!(transition.tx, AccountTx::HtlcResolve(_)))
                    .count();
                let (commit_locks, commit_enveloped_locks) = commit.transitions.iter().fold(
                    (0_usize, 0_usize),
                    |(locks, enveloped), transition| match &transition.tx {
                        AccountTx::HtlcLock(tx) => (
                            locks.saturating_add(1),
                            enveloped.saturating_add(usize::from(tx.envelope.is_some())),
                        ),
                        _ => (locks, enveloped),
                    },
                );
                (
                    transitions.saturating_add(commit.transitions.len()),
                    resolves.saturating_add(commit_resolves),
                    resolve_commits.saturating_add(usize::from(commit_resolves > 0)),
                    locks.saturating_add(commit_locks),
                    new_locks.saturating_add(if commit.committed_via_new_frame {
                        commit_locks
                    } else {
                        0
                    }),
                    enveloped_locks.saturating_add(commit_enveloped_locks),
                )
            },
        )
    } else {
        (0, 0, 0, 0, 0, 0)
    };
    let mut deltas = Vec::new();
    let mut account_txs = Vec::new();
    let mut outputs = Vec::new();
    let mut routed_entity_outputs = Vec::new();
    let mut committed_events = Vec::new();
    let mut consumed_htlcs = BTreeSet::new();
    let mut preapply_elapsed = Duration::ZERO;
    let mut apply_elapsed = Duration::ZERO;
    let commit_count = commits.len();
    let mut proposal_origins = Vec::<(String, usize)>::new();
    let mut proposal_tx_origins = Vec::<(String, usize)>::new();
    let mut origin_seen = BTreeSet::<String>::new();
    for mut commit in commits {
        validate_commit(&state, &commit)?;
        let account_txs_before = account_txs.len();
        preproject_account_runtime_outputs(&state, &commit, &mut outputs)?;
        let started = profile.then(Instant::now);
        let (timed_out, revealed) = preapply_resolves(
            &mut state,
            &mut paybook_changes,
            &mut commit,
            context.jurisdiction_id.as_deref(),
            &mut outputs,
            &mut account_txs,
        )?;
        if let Some(started) = started {
            preapply_elapsed = preapply_elapsed.saturating_add(started.elapsed());
        }
        let started = profile.then(Instant::now);
        apply_commit_transitions(
            &mut state,
            &mut paybook_changes,
            &mut commit,
            context,
            &mut consumed_htlcs,
            &mut deltas,
            &mut account_txs,
            &mut outputs,
            &mut routed_entity_outputs,
            &mut committed_events,
            created_accounts,
            timed_out,
            revealed,
            local_account_views,
            &usd_anchors,
            account_txs_before,
        )
        .map_err(|error| match error {
            EntityKernelError::RejectedEntityTx { kind, detail }
                if commit.committed_via_new_frame =>
            {
                EntityKernelError::RejectedInboundFrame {
                    position: commit.inbound_position,
                    detail: format!("{kind}:{detail}"),
                }
            }
            error => error,
        })?;
        if let Some(started) = started {
            apply_elapsed = apply_elapsed.saturating_add(started.elapsed());
        }
        // A committed Account frame never opens or closes a lane: only Entity transactions write that status.
        frozen.drop_work(&mut account_txs, account_txs_before, |(account, _)| account);
        for (account_id, _) in &account_txs[account_txs_before..] {
            proposal_tx_origins.push((account_id.clone(), commit.inbound_position));
            if origin_seen.insert(account_id.clone()) {
                proposal_origins.push((account_id.clone(), commit.inbound_position));
            }
        }
    }
    let local_started = Instant::now();
    let mut local_account_txs = Vec::new();
    let mut resends = Vec::new();
    let mut local_outputs = Vec::new();
    let mut local_events = committed_events;
    let mut local_wake_targets = Vec::new();
    let mut j_outputs = Vec::new();
    let mut local_hashes_to_sign = Vec::new();
    let mut account_envelope_mutations = Vec::new();
    let mut account_creates = Vec::new();
    let manual =
        broadcast::validate_order(local_txs.iter().map(|row| broadcast::is_manual(&row.tx)))?;
    // Each signed `EntityCommand` / `LocalBatch` enters as one
    // `ResidentEntityOperation::Local(local_txs)`. Mirror TS `applyAtomicCommandTxs`
    // (`command.txs.length > 1` -> `atomicCommand = true`) so multi-leg commands
    // reject and roll back atomically on capacity shortfall while a standalone
    // 1-leg `directPayment` preserves `PaymentFailed`.
    let initial_atomic = local_txs.len() > 1;
    let mut local_txs = local_txs
        .into_iter()
        .map(|row| (row, manual, initial_atomic))
        .collect::<std::collections::VecDeque<_>>();
    let mut views = FrameAccountViews::new(local_account_views);
    let mut frozen = frozen.clone();
    while let Some((admitted, owns_broadcast, atomic_command)) = local_txs.pop_front() {
        let output_start = routed_entity_outputs.len();
        let signer_id = admitted.signer_id;
        let board_epoch = admitted.board_epoch;
        views.catch_up(&account_envelope_mutations, &local_account_txs);
        let (first_work, first_write) = (local_account_txs.len(), account_envelope_mutations.len());
        match admitted.tx {
            LocalEntityTx::Financial(tx) => {
                let finalize = matches!(&tx, crate::LocalEntityFinancialTx::DisputeFinalize(_));
                let applied = apply_local_entity_financial_txs_with_atomicity(
                    &mut state,
                    &mut paybook_changes,
                    vec![tx],
                    context,
                    &views.accounts,
                    local_account_genesis_policy,
                    &usd_anchors,
                    runtime_seed,
                    atomic_command,
                )
                .map_err(|error| {
                    log_local_reject(&state.entity_id, &signer_id, error.into_user_reject())
                })?;
                for seed in &applied.account_creates {
                    views.open(seed)?;
                }
                account_creates.extend(applied.account_creates);
                local_account_txs.extend(applied.account_txs);
                local_outputs.extend(applied.outputs);
                local_events.extend(applied.events);
                local_wake_targets.extend(applied.wake_targets);
                account_envelope_mutations.extend(applied.envelope_mutations);
                if finalize {
                    broadcast::append(
                        &mut state,
                        entity_authority,
                        Request::DeferredFinalize,
                        applied.routed_entity_outputs,
                        &mut routed_entity_outputs,
                    )?;
                } else {
                    routed_entity_outputs.extend(applied.routed_entity_outputs);
                }
                deltas.extend(applied.orderbook_deltas);
            }
            LocalEntityTx::Control(tx) => {
                let authority = entity_authority.ok_or_else(|| {
                    EntityKernelError::local("proposal", "ENTITY_GOVERNANCE_AUTHORITY_REQUIRED")
                })?;
                let applied = crate::local_control::apply_local_entity_control_tx(
                    &mut state,
                    tx,
                    &mut local_events,
                    authority,
                    board_epoch,
                    &views.accounts,
                )
                .map_err(|error| {
                    log_local_reject(&state.entity_id, &signer_id, error.into_user_reject())
                })?;
                if let Some(broadcast) = applied.self_broadcast {
                    let output = LocalEntityOutput {
                        entity_id: state.entity_id.clone(),
                        target_signer_id: None,
                        entity_txs: vec![crate::LocalEntityOutputTx::Projected(broadcast)],
                    };
                    broadcast::append(
                        &mut state,
                        Some(authority),
                        Request::Batch,
                        [output],
                        &mut routed_entity_outputs,
                    )?;
                }
                account_envelope_mutations.extend(applied.envelope_mutations);
                j_outputs.extend(applied.j_outputs);
                local_hashes_to_sign.extend(applied.hashes_to_sign);
                if applied.hub_policy_updated {
                    append_set_hub_config_policy_targets(
                        &state,
                        &views.accounts,
                        &usd_anchors,
                        &mut local_account_txs,
                        &mut local_wake_targets,
                    )?;
                }
                let approved_manual = broadcast::validate_order(
                    applied.approved_entity_txs.iter().map(broadcast::is_manual),
                )?;
                let approved_atomic = atomic_command || applied.approved_entity_txs.len() > 1;
                for approved in applied.approved_entity_txs.into_iter().rev() {
                    local_txs.push_front((
                        crate::AdmittedLocalEntityTx {
                            signer_id: signer_id.clone(),
                            board_epoch,
                            tx: approved,
                        },
                        approved_manual,
                        approved_atomic,
                    ));
                }
            }
            LocalEntityTx::CrossJurisdiction(tx) => {
                let authority = entity_authority.ok_or_else(|| {
                    EntityKernelError::local("crossJurisdiction", "ENTITY_AUTHORITY_REQUIRED")
                })?;
                let applied = apply_cross_jurisdiction_entity_txs(
                    &mut state,
                    &views.accounts,
                    &[tx],
                    Some(&signer_id),
                    authority,
                )
                .map_err(|error| log_local_reject(&state.entity_id, &signer_id, error))?;
                deltas.extend(applied.orderbook_deltas);
                for work in applied.proposal_work {
                    for tx in work.txs {
                        local_account_txs.push((work.account_id.clone(), tx));
                    }
                }
                let confirmed = applied
                    .account_envelope_mutations
                    .iter()
                    .filter(|(_, mutation)| {
                        matches!(
                            mutation,
                            crate::AccountEnvelopeMutation::ConfirmDisputeBookRemoval { .. }
                        )
                    })
                    .map(|(account, _)| account.clone())
                    .collect::<Vec<_>>();
                account_envelope_mutations.extend(applied.account_envelope_mutations);
                routed_entity_outputs.extend(applied.outputs);
                local_events.extend(applied.events);
                frozen.observe(&account_envelope_mutations[first_write..]);
                frozen.drop_work(&mut local_account_txs, first_work, |(account, _)| account);
                for account in applied.resends {
                    let earlier = local_account_txs.iter().map(|(account, _)| account);
                    resends.push((earlier.collect::<BTreeSet<_>>().len(), account));
                }
                // TS drafts disputeStart in the same frame once a removal ACK
                // released the last pending orderbook removal.
                for account in confirmed {
                    views.catch_up(&account_envelope_mutations, &local_account_txs);
                    crate::local_financial::draft_prepared_dispute_start(
                        &mut state,
                        &account,
                        &views.accounts,
                        runtime_seed,
                        &mut account_envelope_mutations,
                        &mut routed_entity_outputs,
                        &mut local_events,
                    )?;
                }
            }
            LocalEntityTx::RuntimeOutput(output) => {
                // Authorization observes the pre-output state, exactly like TS
                // applyRuntimeOutput. Only after the entire wrapper is proven
                // do its nested transactions execute in their original order.
                let authority = entity_authority.ok_or_else(|| {
                    EntityKernelError::local("runtimeOutput", "ENTITY_AUTHORITY_REQUIRED")
                })?;
                authorize_runtime_output(&mut state, &output, authority)?;
                // Re-enter the one canonical Entity dispatcher. In particular,
                // nested disputeStart is the same financial transition as a
                // locally admitted disputeStart; sending the whole wrapper to
                // cross_j used to strand it behind a second, incomplete path.
                let nested_manual = broadcast::validate_order(
                    output
                        .entity_txs
                        .iter()
                        .map(|tx| tx.kind == crate::EntityTxKind::JBroadcast),
                )?;
                let nested_atomic = atomic_command || output.entity_txs.len() > 1;
                for nested in output.entity_txs.into_iter().rev() {
                    let decoded = crate::decode_local_entity_tx(&nested)?.ok_or_else(|| {
                        EntityKernelError::local(
                            "runtimeOutput",
                            format!("NESTED_TX_UNSUPPORTED:{}", nested.kind.as_str()),
                        )
                    })?;
                    if matches!(decoded, LocalEntityTx::RuntimeOutput(_)) {
                        return Err(EntityKernelError::local(
                            "runtimeOutput",
                            "NESTED_RUNTIME_OUTPUT_FORBIDDEN",
                        ));
                    }
                    local_txs.push_front((
                        crate::AdmittedLocalEntityTx {
                            signer_id: signer_id.clone(),
                            board_epoch,
                            tx: decoded,
                        },
                        nested_manual,
                        nested_atomic,
                    ));
                }
            }
        }
        frozen.observe(&account_envelope_mutations[first_write..]);
        frozen.drop_work(&mut local_account_txs, first_work, |(account, _)| account);
        // A final manual broadcast owns only this list's requests. Do not
        // drop a later, independent command after a no-op broadcast.
        if owns_broadcast && routed_entity_outputs.len() > output_start {
            routed_entity_outputs
                .extract_if(output_start.., |output| {
                    broadcast::is_self_broadcast(output, &state.entity_id)
                })
                .for_each(drop);
        }
    }
    if routed_entity_outputs.len() > 1 {
        broadcast::retain_first(&mut routed_entity_outputs, &state.entity_id, false);
    }
    let mut seen_wake_targets = BTreeSet::new();
    local_wake_targets.retain(|target| seen_wake_targets.insert(target.clone()));
    let local_elapsed = local_started.elapsed();
    account_txs.extend(local_account_txs);
    outputs.extend(local_outputs);
    let orderbook_elapsed = Duration::ZERO;
    let group_started = Instant::now();
    let account_tx_count = account_txs.len();
    let proposal_work = group_proposal_work(account_txs);
    let group_elapsed = group_started.elapsed();
    if profile {
        eprintln!(
            "RSCORE_ENTITY_TRANSITION_PHASE preapply={} apply={} orderbook={} local={} group={} total={} commits={} transitions={} resolveTransitions={} resolveCommits={} lockTransitions={} lockNewFrames={} lockEnvelopes={} deltas={} accountTxs={} proposals={} paybookBefore={} paybookMutations={}",
            preapply_elapsed.as_micros(),
            apply_elapsed.as_micros(),
            orderbook_elapsed.as_micros(),
            local_elapsed.as_micros(),
            group_elapsed.as_micros(),
            total_started.elapsed().as_micros(),
            commit_count,
            transition_count,
            resolve_transition_count,
            resolve_commit_count,
            lock_transition_count,
            lock_new_frame_count,
            lock_envelope_count,
            deltas.len(),
            account_tx_count,
            proposal_work.len(),
            paybook_rows_before,
            paybook_changes.mutation_count(),
        );
    }
    Ok(EntityTransitionResult {
        state,
        account_creates,
        proposal_work,
        proposal_origins,
        proposal_tx_origins,
        outputs,
        local_events,
        non_mutating_wake_targets: local_wake_targets,
        routed_entity_outputs,
        j_outputs,
        local_hashes_to_sign,
        account_envelope_mutations,
        paybook_changes,
        orderbook_deltas: deltas,
        resends,
    })
}

pub(crate) struct PreparedEntityBookStage {
    orderbook: Option<PreparedOrderbookStage>,
}

impl PreparedEntityBookStage {
    pub(crate) fn take_orderbook_jobs(&mut self) -> Vec<OrderbookPairJob> {
        self.orderbook
            .as_mut()
            .map(PreparedOrderbookStage::take_jobs)
            .unwrap_or_default()
    }
}

pub(crate) fn prepare_orderbook_stage(
    result: &mut EntityTransitionResult,
    context: &DeterministicContext,
    entity_authority: Option<&crate::EntityFrameAuthority>,
    capacity: &crate::OrderbookCapacity,
    debits: &crate::swapbook::OrderbookDebits,
) -> Result<PreparedEntityBookStage, EntityKernelError> {
    // Both endpoints see a bilateral offer; only the one that owns a book matches it.
    let orderbook = if let Some(orderbook) = &mut result.state.orderbook {
        let anchored_tokens = entity_authority
            .map(|authority| {
                authority
                    .usd_token_anchors()
                    .map(|anchors| anchors.catalog_slot_token_ids().clone())
                    .map_err(|error| EntityKernelError::output(error.to_string()))
            })
            .transpose()?;
        Some(prepare_orderbook_outputs(
            orderbook,
            &result.orderbook_deltas,
            context,
            &result.state.entity_id,
            result
                .state
                .orderbook_metadata
                .as_ref()
                .map(|metadata| &metadata.hub_profile),
            anchored_tokens.as_ref(),
            capacity,
            debits,
        )?)
    } else {
        None
    };
    Ok(PreparedEntityBookStage { orderbook })
}

pub(crate) fn finish_orderbook_stage(
    result: &mut EntityTransitionResult,
    prepared: PreparedEntityBookStage,
    pair_results: Vec<OrderbookPairResult>,
    scheduled_commands: &[SchedulerCommand],
) -> Result<(), EntityKernelError> {
    let mut account_txs = Vec::new();
    if let Some(prepared) = prepared.orderbook {
        let validated = validate_orderbook_outputs(prepared, pair_results)?;
        let orderbook = result
            .state
            .orderbook
            .as_mut()
            .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_EXTENSION_REQUIRED"))?;
        let effects = install_orderbook_outputs(orderbook, validated);
        account_txs.extend(effects.account_txs);
        result
            .routed_entity_outputs
            .extend(effects.routed_entity_outputs);
        for fill in effects.cross_jurisdiction_fills {
            let applied =
                crate::cross_j::commit_cross_jurisdiction_book_fill(&mut result.state, &fill)?;
            for work in applied.proposal_work {
                account_txs.extend(work.txs.into_iter().map(|tx| (work.account_id.clone(), tx)));
            }
            result.routed_entity_outputs.extend(applied.outputs);
            result.local_events.extend(applied.events);
            let orderbook = result
                .state
                .orderbook
                .as_mut()
                .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_EXTENSION_REQUIRED"))?;
            crate::swapbook::apply_cross_jurisdiction_fill_deltas(
                orderbook,
                &applied.orderbook_deltas,
            )?;
        }
        if effects.matched_swaps > 0 {
            result.outputs.push(EntityKernelOutput::SwapMatched {
                entity_id: result.state.entity_id.clone(),
                count: effects.matched_swaps,
            });
        }
    }
    append_scheduled_account_txs(&mut result.state, scheduled_commands, &mut account_txs)?;
    let appended_work = group_proposal_work(account_txs);
    if !appended_work.is_empty() {
        let mut by_account: std::collections::HashMap<String, usize> = result
            .proposal_work
            .iter()
            .enumerate()
            .map(|(index, work)| (work.account_id.clone(), index))
            .collect();
        for appended in appended_work {
            if let Some(&index) = by_account.get(&appended.account_id) {
                result.proposal_work[index].txs.extend(appended.txs);
            } else {
                by_account.insert(appended.account_id.clone(), result.proposal_work.len());
                result.proposal_work.push(appended);
            }
        }
    }
    result.orderbook_deltas.clear();
    Ok(())
}

/// Authority-free leaf unit-test wrapper. Production and replay execute
/// through `resident.rs`, which passes `request.entity_authority.as_ref()`.
pub fn apply_entity_kernel(
    state: EntityStateSlice,
    commits: &[OrderedAccountCommit],
    context: &DeterministicContext,
    capacity: &crate::OrderbookCapacity,
) -> Result<EntityKernelResult, EntityKernelError> {
    let mut result = apply_entity_transitions(
        state,
        PaybookChanges::default(),
        commits.to_vec(),
        &BTreeSet::new(),
        Vec::new(),
        &BTreeMap::new(),
        &FrozenAccounts::default(),
        None,
        None,
        None,
        context,
    )?;
    let mut prepared =
        prepare_orderbook_stage(&mut result, context, None, capacity, &Default::default())?;
    let pair_results = prepared
        .take_orderbook_jobs()
        .into_iter()
        .map(|job| job.apply(context))
        .collect();
    finish_orderbook_stage(&mut result, prepared, pair_results, &[])?;
    std::mem::take(&mut result.paybook_changes).commit_sequential(&mut result.state)?;
    result
        .state
        .record_emitted_self_continuations(&result.routed_entity_outputs)?;
    let commitments = compute_commitments(&result.state, &result.proposal_work, &result.outputs)?;
    Ok(EntityKernelResult {
        state: result.state,
        proposal_work: result.proposal_work,
        outputs: result.outputs,
        commitments,
    })
}

#[cfg(test)]
mod htlc_timeout_tests {
    use xln_rscore_engine::{AccountDomain, DepositoryAddress, HtlcResolveTx, Side};

    use super::*;
    use crate::types::CommittedAccountTransition;
    use crate::{PaybookEntry, PaybookState};

    const HUB: &str = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const INBOUND: &str = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const OUTBOUND: &str = "0x3333333333333333333333333333333333333333333333333333333333333333";
    const ATTACKER: &str = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const HASHLOCK: &str = "0x4545454545454545454545454545454545454545454545454545454545454545";

    fn forwarding_hub() -> EntityStateSlice {
        let mut state = EntityStateSlice::empty(HUB, 1_700_000_000_000);
        let entry = PaybookEntry {
            hashlock: HASHLOCK.to_string(),
            description: None,
            token_id: Some(1),
            amount: Some(BigInt::from(10)),
            sender_lock_amount: None,
            started_at_ms: None,
            originated: false,
            inbound_entity: Some(INBOUND.to_string()),
            outbound_entity: Some(OUTBOUND.to_string()),
            inbound_settled: false,
            outbound_settled: false,
            secret: None,
            secret_ack_pending: false,
            secret_ack_started_at: None,
            secret_ack_deadline_at: None,
            revealed_on_chain: false,
            pending_fee: Some(BigInt::from(1)),
            created_timestamp: 1_700_000_000_000,
        };
        state.paybook = PaybookState::from_entries([entry], BigInt::from(0)).unwrap();
        state
    }

    fn error_commit(account_id: &str, sender: Side, reason: &str) -> OrderedAccountCommit {
        OrderedAccountCommit {
            account_id: account_id.to_string(),
            domain: AccountDomain::new(
                31_337,
                DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).expect("depository"),
            )
            .expect("domain"),
            committed_via_new_frame: false,
            frame_state_hash: format!("0x{}", "55".repeat(32)),
            frame_height: 2,
            frame_timestamp: 2_000,
            inbound_position: 0,
            transitions: vec![CommittedAccountTransition {
                tx: AccountTx::HtlcResolve(HtlcResolveTx {
                    lock_id: HASHLOCK.into(),
                    outcome: HtlcResolveOutcome::Error {
                        reason: Some(reason.to_string()),
                    },
                }),
                outputs: vec![AccountOutput::HtlcError {
                    lock_id: HASHLOCK.into(),
                    hashlock: HASHLOCK.into(),
                    token_id: TokenId::new(1).unwrap(),
                    amount: BigInt::from(10),
                    reason: Some(reason.to_string()),
                    sender,
                }],
            }],
        }
    }

    fn run(
        state: &mut EntityStateSlice,
        mut commit: OrderedAccountCommit,
    ) -> (
        Vec<AccountOutput>,
        Vec<TargetedAccountTx>,
        Vec<EntityKernelOutput>,
    ) {
        let mut changes = PaybookChanges::default();
        let mut outputs = Vec::new();
        let mut account_txs = Vec::new();
        let (timed_out, _) = preapply_resolves(
            state,
            &mut changes,
            &mut commit,
            None,
            &mut outputs,
            &mut account_txs,
        )
        .unwrap();
        let mut effects = PaybookEffects {
            account_txs: &mut account_txs,
            outputs: &mut outputs,
        };
        for output in &timed_out {
            timed_out_followup(
                state,
                &mut changes,
                &commit.account_id,
                output,
                &mut effects,
            )
            .unwrap();
        }
        changes.commit_sequential(state).unwrap();
        (timed_out, account_txs, outputs)
    }

    fn route_live(state: &EntityStateSlice) -> bool {
        state.paybook.entry(HASHLOCK).unwrap().is_some()
    }

    #[test]
    fn committed_collision_rejection_from_a_third_peer_never_unwinds_the_route() {
        let mut state = forwarding_hub();
        // ATTACKER (right of HUB) sent the colliding lock; HUB's own
        // hashlock_already_active rejection released it.
        let (timed_out, account_txs, outputs) = run(
            &mut state,
            error_commit(ATTACKER, Side::Right, "hashlock_already_active"),
        );
        assert!(timed_out.is_empty());
        assert!(
            account_txs.is_empty(),
            "honest upstream lock stays claimable"
        );
        assert!(outputs.is_empty());
        assert!(route_live(&state));
    }

    #[test]
    fn committed_collision_rejection_from_the_inbound_peer_never_unwinds_the_route() {
        let mut state = forwarding_hub();
        // INBOUND is left of HUB and sent the colliding lock.
        let (timed_out, account_txs, _) = run(
            &mut state,
            error_commit(INBOUND, Side::Left, "hashlock_already_active"),
        );
        assert!(timed_out.is_empty());
        assert!(account_txs.is_empty());
        assert!(route_live(&state));
    }

    #[test]
    fn downstream_failure_of_the_hub_lock_still_unwinds_upstream() {
        for (written, upstream, payer) in [
            ("next_hop_offline", "next_hop_offline", "next_hop_offline"),
            // The upstream lock lives longer and would refuse this word.
            ("timeout", "downstream_error", "timeout"),
            ("no_capacity", "downstream_error", "downstream_error"),
        ] {
            let mut state = forwarding_hub();
            let mut payment = state.paybook.entry(HASHLOCK).unwrap().unwrap().clone();
            // HUB is left of OUTBOUND and sent the routed lock.
            let (timed_out, account_txs, outputs) =
                run(&mut state, error_commit(OUTBOUND, Side::Left, written));
            assert_eq!(timed_out.len(), 1);
            assert_eq!(account_txs.len(), 1);
            assert_eq!(account_txs[0].0, INBOUND);
            assert!(matches!(
                &account_txs[0].1,
                AccountTx::HtlcResolve(HtlcResolveTx {
                    outcome: HtlcResolveOutcome::Error { reason: Some(reason) },
                    ..
                }) if reason == upstream
            ));
            assert!(outputs.is_empty());
            assert!(!route_live(&state));

            payment.originated = true;
            payment.inbound_entity = None;
            payment.pending_fee = None;
            state.paybook = PaybookState::from_entries([payment], BigInt::from(0)).unwrap();
            let (_, account_txs, outputs) =
                run(&mut state, error_commit(OUTBOUND, Side::Left, written));
            assert!(account_txs.is_empty());
            assert!(matches!(
                &outputs[..],
                [EntityKernelOutput::HtlcFailed { reason, .. }] if reason == payer
            ));
            assert!(!route_live(&state));
        }
    }

    #[test]
    fn a_downstream_result_queues_nothing_in_a_frozen_upstream_account() {
        for frozen in [false, true] {
            let mut hub = forwarding_hub();
            for account in [INBOUND, OUTBOUND] {
                hub.known_accounts.insert(account.to_string());
            }
            let applied = apply_entity_transitions(
                hub,
                PaybookChanges::default(),
                vec![error_commit(OUTBOUND, Side::Left, "no_capacity")],
                &BTreeSet::new(),
                Vec::new(),
                &BTreeMap::new(),
                &FrozenAccounts::new(frozen.then(|| INBOUND.to_string())),
                None,
                None,
                None,
                &DeterministicContext::hlt_default(),
            )
            .expect("downstream result");
            assert_eq!(applied.proposal_work.len(), usize::from(!frozen));
            assert_eq!(applied.proposal_origins.len(), usize::from(!frozen));
        }
    }

    /// TS/Rust parity for the hub policy fan-out on a stack with a late-listed
    /// token: the shared vector pins USDT at id 1, the Account also holds id 2
    /// (the catalog slot of WETH, no reference row), and TypeScript offers a
    /// policy for id 1 only.
    #[test]
    fn set_hub_config_offers_policies_only_for_committed_reference_rows() {
        let vector: serde_json::Value = serde_json::from_str(include_str!(
            "../../../fixtures/entity-kernel/usd-reference-anchor-v1.json"
        ))
        .expect("vector json");
        let case = &vector["setHubConfig"];
        let ids = |name: &str| -> Vec<u32> {
            case[name]
                .as_array()
                .expect("token ids")
                .iter()
                .map(|id| u32::try_from(id.as_u64().expect("token id")).expect("u32"))
                .collect()
        };
        let rows: Vec<CanonicalValue> = case["usdReferenceTokens"]
            .as_array()
            .expect("usdReferenceTokens")
            .iter()
            .map(|row| {
                CanonicalValue::Object(vec![
                    (
                        "asset".into(),
                        CanonicalValue::String(row["asset"].as_str().expect("asset").into()),
                    ),
                    (
                        "tokenId".into(),
                        CanonicalValue::Number(
                            xln_rscore_protocol::CanonicalNumber::try_from_u64(
                                row["tokenId"].as_u64().expect("tokenId"),
                            )
                            .expect("safe"),
                        ),
                    ),
                    (
                        "address".into(),
                        CanonicalValue::String(row["address"].as_str().expect("address").into()),
                    ),
                ])
            })
            .collect();
        let jurisdiction = CanonicalValue::Object(vec![(
            "usdReferenceTokens".into(),
            CanonicalValue::Array(rows),
        )]);
        let usd_anchors =
            crate::usd_token_anchors_from_jurisdiction(Some(&jurisdiction)).expect("anchors");
        let mut state = EntityStateSlice::empty(HUB, 1_000);
        state.known_accounts.insert(INBOUND.to_string());
        state.hub_rebalance_config = Some(CanonicalValue::Object(vec![
            (
                "policyVersion".into(),
                CanonicalValue::Number(xln_rscore_protocol::CanonicalNumber::from_u32(
                    u32::try_from(case["input"]["policyVersion"].as_u64().expect("version"))
                        .expect("u32"),
                )),
            ),
            (
                "rebalanceLiquidityFeeBps".into(),
                CanonicalValue::BigInt(
                    case["input"]["rebalanceLiquidityFeeBps"]["value"]
                        .as_str()
                        .expect("bps")
                        .parse()
                        .expect("bigint"),
                ),
            ),
        ]));
        let mut view = crate::lendbook::tests::view();
        view.delta_token_ids = ids("deltaTokenIds")
            .into_iter()
            .map(|id| xln_rscore_engine::TokenId::new(id).expect("token"))
            .collect();
        let views = BTreeMap::from([(INBOUND.to_string(), view)]);
        let mut account_txs = Vec::new();
        let mut wake_targets = Vec::new();
        append_set_hub_config_policy_targets(
            &state,
            &views,
            &usd_anchors,
            &mut account_txs,
            &mut wake_targets,
        )
        .expect("policy fan-out");
        let offered: Vec<u32> = account_txs
            .iter()
            .map(|(_, tx)| match tx {
                AccountTx::RebalancePolicy { token_id, .. } => *token_id,
                other => panic!("unexpected account tx {other:?}"),
            })
            .collect();
        assert_eq!(offered, ids("policyTokenIds"));
        let digests: Vec<String> = account_txs
            .iter()
            .map(|(_, tx)| {
                let digest = xln_rscore_engine::canonical_tx_digest(tx).expect("tx digest");
                format!(
                    "0x{}",
                    digest
                        .iter()
                        .map(|byte| format!("{byte:02x}"))
                        .collect::<String>()
                )
            })
            .collect();
        let expected: Vec<String> = case["accountTxDigests"]
            .as_array()
            .expect("digests")
            .iter()
            .map(|digest| digest.as_str().expect("digest").to_string())
            .collect();
        assert_eq!(digests, expected);
    }
}
