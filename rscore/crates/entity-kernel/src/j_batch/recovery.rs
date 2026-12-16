//! Operator recovery releases dropped deposit latches. A queued exit and its
//! Account latch stay together until the dispute closes on-chain.
//!
//! Parity target: core/entity/tx/handlers/j-batch/{j-abort-sent-batch,j-clear-batch}.ts.

use std::collections::{BTreeMap, BTreeSet};

use ethabi::ethereum_types::U256;
use xln_rscore_protocol::hex_util::encode_hex_prefixed;

use crate::local_control::{LocalEntityControlResult, has_queued_batch_work};
use crate::{
    AccountEnvelopeMutation, EntityFrameEvent, EntityKernelError, EntityStateSlice, JBatch,
    JBatchStatus, LocalAccountFinancialView,
};

use super::{batch_op_count, supersede_sent_batch};

pub(crate) type AccountViews = BTreeMap<String, LocalAccountFinancialView>;
type Latches = Vec<(String, AccountEnvelopeMutation)>;

fn suffix(reason: Option<&str>) -> String {
    reason
        .filter(|reason| !reason.is_empty())
        .map_or_else(String::new, |reason| format!(" ({reason})"))
}

/// Accounts whose dispute view an abort or a clear of `batch` reads.
pub(crate) fn recovery_accounts(batch: &JBatch) -> BTreeSet<[u8; 32]> {
    let finalized = batch.dispute_finalizations.iter();
    let withdrawn = batch.collateral_to_reserve.iter();
    finalized
        .map(|op| op.counterentity)
        .chain(withdrawn.map(|op| op.counterparty))
        .collect()
}

/// Keep each open proof intact, in signed order, even on a deliberate drop.
fn retain_open_finalizations(batch: &mut JBatch, views: &AccountViews) {
    batch.dispute_finalizations.retain(|proof| {
        views
            .get(&encode_hex_prefixed(&proof.counterentity))
            .and_then(|view| view.dispute.as_ref())
            .is_some_and(|view| view.active_dispute.is_some())
    });
}

fn release_submitted(account: String, token_id: u32) -> (String, AccountEnvelopeMutation) {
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
    let known_accounts = &state.known_accounts;
    let sent = state.j_batch_state.as_mut().and_then(|batch| {
        let sent = batch.sent_batch.clone()?;
        Some((batch, sent))
    });
    let Some((batch_state, sent)) = sent else {
        events.push(EntityFrameEvent::Status {
            message: "⚠️ No sentBatch to abort".into(),
        });
        return Ok(result);
    };
    let op_count = batch_op_count(&sent.batch);
    let mut recovered = sent.batch;
    if requeue {
        recovered.collateral_to_reserve.retain(|op| {
            let dispute = views
                .get(&encode_hex_prefixed(&op.counterparty))
                .and_then(|view| view.dispute.as_ref());
            op.nonce > U256::from(dispute.map_or(0, |view| view.j_nonce))
        });
    } else {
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
        recovered = JBatch {
            dispute_finalizations: recovered.dispute_finalizations,
            ..JBatch::default()
        };
    }
    retain_open_finalizations(&mut recovered, views);
    // A deadline-bound reveal must not keep retrying with a reverting dispute.
    // Only move requeued work. The original signed payload stays intact.
    let reveals = std::mem::take(&mut recovered.reveal_secrets);
    let has_reveals = !reveals.is_empty();
    supersede_sent_batch(batch_state, recovered);
    for reveal in reveals {
        batch_state.add_secret_reveal(reveal.transformer, reveal.secret);
    }
    // The operator's ordinary draft waits for an explicit broadcast.
    if (has_reveals || !batch_state.recovery_batches.is_empty() || batch_state.auto_broadcast_draft)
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
    let Some(batch_state) = state.j_batch_state.as_mut() else {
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
    let dropped = std::mem::take(&mut batch_state.batch);
    let op_count = batch_op_count(&dropped);
    batch_state.batch.dispute_finalizations = dropped.dispute_finalizations;
    retain_open_finalizations(&mut batch_state.batch, views);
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
