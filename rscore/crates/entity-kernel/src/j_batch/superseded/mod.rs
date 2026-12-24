//! A signed batch that leaves the lane without a chain confirmation, and what happens when the chain mines it
//! after all. Twin of `supersedeSentBatch` and `restoreMinedBatch` in core/jurisdiction/machine/batch/index.ts.

use std::collections::BTreeMap;

use super::encode::batch_token;
use super::{
    EntityAmount, JBatch, JBatchState, JBatchStatus, JSubmitError, ReserveToCollateral,
    batch_is_empty,
};
use crate::local_control::{has_automatic_work, has_queued_batch_work};

/// Sign it again. Dispute work joins the draft, so the next batch is built from all that waits and from nothing that
/// the chain refuses by then. An exit goes behind the others: its evidence may make it fail every time.
/// Ordinary work of a batch that nobody priced stays the batch it was and is sent again. A person who approved a price
/// approved no other one, so those moves are unsigned again and wait in the draft; `next_broadcast` sends what fits.
fn requeue_batch(
    state: &mut JBatchState,
    mut recovered: JBatch,
    approved_price: bool,
) -> Result<(), JSubmitError> {
    let mut dispute = JBatch {
        dispute_starts: std::mem::take(&mut recovered.dispute_starts),
        counter_disputes: std::mem::take(&mut recovered.counter_disputes),
        dispute_finalizations: std::mem::take(&mut recovered.dispute_finalizations),
        reveal_secrets: std::mem::take(&mut recovered.reveal_secrets),
        hash_ladder_registrations: std::mem::take(&mut recovered.hash_ladder_registrations),
        ..JBatch::default()
    };
    let draft = &mut state.batch;
    remove_ops(vec![&mut dispute], draft)?;
    draft.dispute_starts.splice(0..0, dispute.dispute_starts);
    draft
        .counter_disputes
        .splice(0..0, dispute.counter_disputes);
    draft
        .dispute_finalizations
        .extend(dispute.dispute_finalizations);
    draft.reveal_secrets.splice(0..0, dispute.reveal_secrets);
    draft
        .hash_ladder_registrations
        .splice(0..0, dispute.hash_ladder_registrations);
    if approved_price {
        macro_rules! unsign {
            ($($field:ident),+) => {$(
                draft.$field.splice(0..0, recovered.$field);
            )+};
        }
        unsign!(
            external_token_to_reserve,
            reserve_to_reserve,
            reserve_to_collateral,
            collateral_to_reserve,
            settlements,
            reserve_to_external_token
        );
    } else if !batch_is_empty(&recovered) {
        state.recovery_batches.insert(0, recovered);
    }
    Ok(())
}

/// The only exit from `sent_batch` without a chain confirmation; `requeued` is what must be signed again.
pub(crate) fn supersede_sent_batch(
    state: &mut JBatchState,
    requeued: JBatch,
) -> Result<(), JSubmitError> {
    let sent = state.sent_batch.take();
    let sent = sent.ok_or(JSubmitError::Batch("SUPERSEDE_WITHOUT_SENT_BATCH"))?;
    let approved_price = sent.fee_overrides.is_some();
    let known = &mut state.superseded_batches;
    // The same content signs to the same hash; its first entry keeps the time it was first signed.
    if sent.entity_nonce > state.entity_nonce.unwrap_or(0)
        && known
            .iter()
            .all(|batch| batch.batch_hash != sent.batch_hash)
    {
        known.push(sent);
    }
    requeue_batch(state, requeued, approved_price)?;
    state.status = if has_queued_batch_work(state) {
        JBatchStatus::Accumulating
    } else {
        JBatchStatus::Empty
    };
    Ok(())
}

/// The chain mined a replaced batch, so it is the batch in flight after all and its replacement can never run.
/// Its operations leave the queues; without this a transfer would be paid again with the next nonce.
/// An equal one queued after the operator dropped the batch counts as its second attempt: to ask again costs less than
/// to pay twice.
/// A hash we never signed is judged against a batch in flight too, also when ours waits to be signed again.
pub(crate) fn restore_mined_batch(
    state: &mut JBatchState,
    batch_hash: [u8; 32],
    nonce: u64,
) -> Result<(), JSubmitError> {
    let in_flight = state.sent_batch.as_ref().map(|sent| sent.batch_hash);
    let signed = state.superseded_batches.iter();
    let mut signed = signed.filter(|batch| batch.entity_nonce == nonce);
    let mined = signed
        .clone()
        .find(|batch| batch.batch_hash == batch_hash)
        .or_else(|| signed.next_back().filter(|_| in_flight.is_none()));
    let Some(mined) = mined.filter(|_| in_flight != Some(batch_hash)).cloned() else {
        return Ok(());
    };
    if let Some(replacement) = state.sent_batch.take() {
        requeue_batch(
            state,
            replacement.batch,
            replacement.fee_overrides.is_some(),
        )?;
    }
    let waiting = state.recovery_batches.iter_mut();
    remove_ops(waiting.chain([&mut state.batch]).collect(), &mined.batch)?;
    super::prune_empty_recovery_batches(state);
    state.sent_batch = Some(mined);
    state.status = JBatchStatus::Sent;
    state.auto_broadcast_draft |= has_automatic_work(state);
    Ok(())
}

/// Remove one copy of every operation of `known` from the batches that wait, first match first.
fn remove_ops(mut waiting: Vec<&mut JBatch>, known: &JBatch) -> Result<(), JSubmitError> {
    macro_rules! family {
        ($($field:ident),+) => {$(
            remove_family(
                waiting.iter_mut().map(|batch| &mut batch.$field),
                &known.$field,
                |op| JBatch { $field: vec![op.clone()], ..JBatch::default() },
            )?;
        )+};
    }
    remove_deposits(&mut waiting, &known.reserve_to_collateral)?;
    family!(
        reserve_to_reserve,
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

/// How often each operation may still be removed. The contract encoding decides equality: it leaves out the fields
/// that only this Entity reads.
#[derive(Default)]
struct Copies(BTreeMap<Vec<u8>, usize>);

impl Copies {
    fn identity(alone: &JBatch) -> Result<Vec<u8>, JSubmitError> {
        Ok(ethabi::encode(&[batch_token(alone)?]))
    }

    fn add(&mut self, alone: &JBatch) -> Result<(), JSubmitError> {
        *self.0.entry(Self::identity(alone)?).or_default() += 1;
        Ok(())
    }

    /// Uses up one copy, if there is one.
    fn take(&mut self, alone: &JBatch) -> Result<bool, JSubmitError> {
        let left = self.0.get_mut(&Self::identity(alone)?);
        let Some(left) = left.filter(|left| **left > 0) else {
            return Ok(false);
        };
        *left -= 1;
        Ok(true)
    }
}

fn remove_family<'a, T: 'a>(
    waiting: impl Iterator<Item = &'a mut Vec<T>>,
    known: &[T],
    alone: impl Fn(&T) -> JBatch,
) -> Result<(), JSubmitError> {
    let mut copies = Copies::default();
    for op in known {
        copies.add(&alone(op))?;
    }
    for ops in waiting {
        for op in std::mem::take(ops) {
            if !copies.take(&alone(&op))? {
                ops.push(op);
            }
        }
    }
    Ok(())
}

/// Pairs of a signed deposit can have left the queue since, so each pair counts alone.
fn remove_deposits(
    waiting: &mut [&mut JBatch],
    known: &[ReserveToCollateral],
) -> Result<(), JSubmitError> {
    let alone = |deposit: &ReserveToCollateral, pair: &EntityAmount| JBatch {
        reserve_to_collateral: vec![ReserveToCollateral {
            pairs: vec![pair.clone()],
            ..deposit.clone()
        }],
        ..JBatch::default()
    };
    let mut copies = Copies::default();
    for deposit in known {
        for pair in &deposit.pairs {
            copies.add(&alone(deposit, pair))?;
        }
    }
    for batch in waiting {
        for deposit in &mut batch.reserve_to_collateral {
            for pair in std::mem::take(&mut deposit.pairs) {
                if !copies.take(&alone(deposit, &pair))? {
                    deposit.pairs.push(pair);
                }
            }
        }
        batch
            .reserve_to_collateral
            .retain(|deposit| !deposit.pairs.is_empty());
    }
    Ok(())
}

#[cfg(test)]
mod tests;
