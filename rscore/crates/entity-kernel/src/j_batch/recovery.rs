//! Operator recovery releases dropped deposit latches. The queued steps of an
//! open dispute and their Account latch stay until the dispute closes on-chain.
//!
//! Parity target: core/entity/tx/handlers/j-batch/{j-abort-sent-batch,j-clear-batch}.ts.

use std::collections::{BTreeMap, BTreeSet};

use sha3::{Digest, Keccak256};
use xln_rscore_protocol::hex_util::encode_hex_prefixed;

use crate::local_control::{LocalEntityControlResult, has_queued_batch_work};
use crate::paybook::paybook_entry;
use crate::{
    AccountEnvelopeMutation, EntityFrameEvent, EntityKernelError, EntityStateSlice, JBatch,
    JBatchStatus, LocalAccountFinancialView,
};

use super::{batch_op_count, supersede_sent_batch};

pub(crate) type AccountViews = BTreeMap<String, LocalAccountFinancialView>;
pub(crate) type Latches = Vec<(String, AccountEnvelopeMutation)>;

fn suffix(reason: Option<&str>) -> String {
    reason
        .filter(|reason| !reason.is_empty())
        .map_or_else(String::new, |reason| format!(" ({reason})"))
}

/// Accounts whose dispute view an abort, a clear or a broadcast of `batch` reads.
pub(crate) fn recovery_accounts(batch: &JBatch) -> BTreeSet<[u8; 32]> {
    let exits = batch
        .dispute_finalizations
        .iter()
        .map(|op| op.counterentity);
    let starts = batch.dispute_starts.iter().map(|op| op.counterentity);
    let answers = batch.counter_disputes.iter().map(|op| op.counterentity);
    let withdrawn = batch.collateral_to_reserve.iter().map(|op| op.counterparty);
    let settled = batch.settlements.iter();
    let deposits = batch.reserve_to_collateral.iter();
    exits
        .chain(starts)
        .chain(answers)
        .chain(withdrawn)
        .chain(settled.flat_map(|op| [op.left_entity, op.right_entity]))
        .chain(deposits.flat_map(|op| {
            let pairs = op.pairs.iter().map(|pair| pair.entity);
            pairs.chain([op.receiving_entity])
        }))
        .collect()
}

/// What no operator command drops: the queued steps of open disputes, in signed order. The Account already counts them
/// as done and nobody drafts them a second time, so a dropped one leaves the Account frozen or loses the answer, the
/// secret or the claim. A secret goes with its committed payment: what this frame does to payments counts from the next
/// frame on, in both engines. A claim is queued only for an open dispute, whose finality removes it.
/// Twin of TS `openDisputeWork`.
fn open_dispute_work(
    state: &EntityStateSlice,
    views: &AccountViews,
    batch: &JBatch,
) -> Result<JBatch, EntityKernelError> {
    let is_open = |peer: &[u8; 32]| {
        views
            .get(&encode_hex_prefixed(peer))
            .and_then(|view| view.dispute.as_ref())
            .is_some_and(|view| view.active_dispute.is_some())
    };
    let mut kept = JBatch {
        dispute_starts: batch.dispute_starts.clone(),
        counter_disputes: batch.counter_disputes.clone(),
        dispute_finalizations: batch.dispute_finalizations.clone(),
        hash_ladder_registrations: batch.hash_ladder_registrations.clone(),
        ..JBatch::default()
    };
    kept.dispute_starts.retain(|op| is_open(&op.counterentity));
    kept.counter_disputes
        .retain(|op| is_open(&op.counterentity));
    kept.dispute_finalizations
        .retain(|op| is_open(&op.counterentity));
    for reveal in &batch.reveal_secrets {
        let hashlock = encode_hex_prefixed(&Keccak256::digest(reveal.secret));
        if paybook_entry(state, &hashlock)?.is_some() {
            kept.reveal_secrets.push(reveal.clone());
        }
    }
    Ok(kept)
}

pub(crate) fn release_submitted(
    account: String,
    token_id: u32,
) -> (String, AccountEnvelopeMutation) {
    let release = AccountEnvelopeMutation::SetRebalanceSubmittedAt {
        token_id,
        submitted_at: None,
    };
    (account, release)
}

pub(crate) fn abort_sent_batch(
    state: &mut EntityStateSlice,
    views: &AccountViews,
    requeue: bool,
    reason: Option<&str>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<LocalEntityControlResult, EntityKernelError> {
    let mut result = LocalEntityControlResult::default();
    let dispute_work = state
        .j_batch_state
        .as_ref()
        .and_then(|lane| lane.sent_batch.as_ref())
        .map(|sent| open_dispute_work(state, views, &sent.batch))
        .transpose()?;
    let known_accounts = &state.known_accounts;
    let sent = state.j_batch_state.as_mut().and_then(|batch| {
        let sent = batch.sent_batch.clone()?;
        Some((batch, sent, dispute_work?))
    });
    let Some((batch_state, sent, dispute_work)) = sent else {
        events.push(EntityFrameEvent::Status {
            message: "⚠️ No sentBatch to abort".into(),
        });
        return Ok(result);
    };
    let op_count = batch_op_count(&sent.batch);
    let mut recovered = sent.batch;
    if !requeue {
        for deposit in &recovered.reserve_to_collateral {
            for pair in &deposit.pairs {
                let account = encode_hex_prefixed(&pair.entity);
                if known_accounts.contains(&account) {
                    result
                        .envelope_mutations
                        .push(release_submitted(account, deposit.token_id.low_u32()));
                }
            }
        }
        recovered = dispute_work;
    } else {
        recovered.dispute_finalizations = dispute_work.dispute_finalizations;
    }
    let retained = batch_op_count(&recovered) > 0;
    supersede_sent_batch(batch_state, recovered)
        .map_err(|error| EntityKernelError::local("j_abort_sent_batch", error.to_string()))?;
    // Nobody else may be left to send what waits. A draft the operator still collects stays one.
    if (retained || !batch_state.recovery_batches.is_empty() || batch_state.auto_broadcast_draft)
        && has_queued_batch_work(batch_state)
    {
        let broadcast = crate::CanonicalEntityTx::from_frame_projection(
            crate::EntityTxKind::JBroadcast,
            xln_rscore_protocol::CanonicalValue::Object(Vec::new()),
        )
        .map_err(|error| EntityKernelError::local("j_broadcast", error.to_string()))?;
        result.self_broadcast = Some(broadcast);
    }
    let fate = if requeue {
        "requeued to current"
    } else {
        "dropped"
    };
    events.push(EntityFrameEvent::Status {
        message: format!(
            "🛑 Aborted sentBatch nonce={} ops={op_count} ({fate}){}",
            sent.entity_nonce,
            suffix(reason)
        ),
    });
    Ok(result)
}

pub(crate) fn clear_draft_batch(
    state: &mut EntityStateSlice,
    views: &AccountViews,
    reason: Option<&str>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<Latches, EntityKernelError> {
    let dispute_work = state
        .j_batch_state
        .as_ref()
        .map(|lane| open_dispute_work(state, views, &lane.batch))
        .transpose()?;
    let Some((batch_state, dispute_work)) = state.j_batch_state.as_mut().zip(dispute_work) else {
        events.push(EntityFrameEvent::Status {
            message: "⚠️ No jBatchState to clear".into(),
        });
        return Ok(Latches::new());
    };
    // A sent batch may still execute on-chain; preserve its reconciliation evidence.
    if batch_state.sent_batch.is_some() || !batch_state.recovery_batches.is_empty() {
        return Err(EntityKernelError::rejected(
            "j_clear_batch",
            "J_CLEAR_BATCH_PENDING:Cannot clear a sent or recovery batch awaiting reconciliation",
        ));
    }
    let op_count = batch_op_count(&batch_state.batch);
    batch_state.batch = dispute_work;
    batch_state.status = if has_queued_batch_work(batch_state) {
        JBatchStatus::Accumulating
    } else {
        JBatchStatus::Empty
    };
    let latches = views
        .iter()
        .flat_map(|(account, view)| {
            let tokens = view.submitted_rebalance_tokens.iter();
            tokens.map(|token| release_submitted(account.clone(), *token))
        })
        .collect::<Latches>();
    let released = match latches.len() {
        0 => String::new(),
        count => format!("; reset {count} submitted rebalance marker(s)"),
    };
    events.push(EntityFrameEvent::Status {
        message: format!(
            "🗑️ Cleared jBatch current={op_count}{}{released}",
            suffix(reason)
        ),
    });
    Ok(latches)
}

#[cfg(test)]
pub(crate) mod tests;
