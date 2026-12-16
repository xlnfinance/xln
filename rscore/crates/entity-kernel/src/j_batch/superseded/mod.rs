//! A signed batch that leaves the lane without a chain confirmation, and what happens when the chain mines it
//! after all. Twin of `supersedeSentBatch` and `restoreMinedBatch` in core/jurisdiction/machine/batch/index.ts.

use std::collections::BTreeMap;

use super::encode::batch_token;
use super::{JBatch, JBatchState, JBatchStatus, JSubmitError, batch_is_empty};
use crate::local_control::has_queued_batch_work;

/// Invalidated work stays apart from the draft: both together may exceed the contract limits.
fn prepend_recovery_batch(state: &mut JBatchState, batch: JBatch) {
    if !batch_is_empty(&batch) {
        state.recovery_batches.insert(0, batch);
    }
}

/// The only exit from `sent_batch` without a chain confirmation; `requeued` is what must be signed again.
pub(crate) fn supersede_sent_batch(state: &mut JBatchState, requeued: JBatch) {
    if let Some(sent) = state.sent_batch.take() {
        let known = &mut state.superseded_batches;
        // The same content signs to the same hash; its first entry keeps the time it was first signed.
        if sent.entity_nonce > state.entity_nonce.unwrap_or(0)
            && known
                .iter()
                .all(|batch| batch.batch_hash != sent.batch_hash)
        {
            known.push(sent);
        }
    }
    prepend_recovery_batch(state, requeued);
    state.status = if has_queued_batch_work(state) {
        JBatchStatus::Accumulating
    } else {
        JBatchStatus::Empty
    };
}

/// The chain mined a replaced batch, so it is the batch in flight after all and its replacement can never run.
/// Its operations leave the queues; without this a transfer would be paid again with the next nonce.
pub(crate) fn restore_mined_batch(
    state: &mut JBatchState,
    batch_hash: [u8; 32],
    nonce: u64,
) -> Result<(), JSubmitError> {
    let in_flight = state.sent_batch.as_ref().map(|sent| sent.batch_hash);
    let mut superseded = state.superseded_batches.iter();
    let mined =
        superseded.find(|batch| batch.entity_nonce == nonce && batch.batch_hash == batch_hash);
    let Some(mined) = mined.filter(|_| in_flight != Some(batch_hash)).cloned() else {
        return Ok(());
    };
    if let Some(replacement) = state.sent_batch.take() {
        prepend_recovery_batch(state, replacement.batch);
    }
    let waiting = state.recovery_batches.iter_mut();
    remove_executed_ops(waiting.chain([&mut state.batch]).collect(), &mined.batch)?;
    super::prune_empty_recovery_batches(state);
    state.sent_batch = Some(mined);
    state.status = JBatchStatus::Sent;
    state.auto_broadcast_draft |= has_queued_batch_work(state);
    Ok(())
}

/// Remove one copy of every operation of `executed` from the batches that wait, first match first.
fn remove_executed_ops(
    mut waiting: Vec<&mut JBatch>,
    executed: &JBatch,
) -> Result<(), JSubmitError> {
    macro_rules! family {
        ($($field:ident),+) => {$(
            remove_executed(
                waiting.iter_mut().map(|batch| &mut batch.$field),
                &executed.$field,
                |op| JBatch { $field: vec![op.clone()], ..JBatch::default() },
            )?;
        )+};
    }
    family!(
        reserve_to_reserve,
        reserve_to_collateral,
        collateral_to_reserve,
        settlements,
        dispute_starts,
        counter_disputes,
        dispute_finalizations,
        external_token_to_reserve,
        reserve_to_external_token,
        reveal_secrets,
        hash_ladder_registrations
    );
    Ok(())
}

/// The contract encoding decides equality: it leaves out the fields that only this Entity reads.
fn remove_executed<'a, T: 'a>(
    waiting: impl Iterator<Item = &'a mut Vec<T>>,
    executed: &[T],
    alone: impl Fn(&T) -> JBatch,
) -> Result<(), JSubmitError> {
    let identity = |op: &T| Ok(ethabi::encode(&[batch_token(&alone(op))?]));
    let mut copies = BTreeMap::<Vec<u8>, usize>::new();
    for op in executed {
        *copies.entry(identity(op)?).or_default() += 1;
    }
    for ops in waiting {
        let mut kept = Vec::with_capacity(ops.len());
        for op in ops.drain(..) {
            match copies.get_mut(&identity(&op)?) {
                Some(left) if *left > 0 => *left -= 1,
                _ => kept.push(op),
            }
        }
        *ops = kept;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
