use ethabi::ethereum_types::U256;
use xln_rscore_protocol::hex_util::encode_hex_prefixed;

use super::recovery::{AccountViews, Latches, release_submitted};
use super::{HashLadderRegistration, JBatch, JBatchState, batch_is_empty, proof_body_hash};
use crate::local_control::fixed_hex;
use crate::{EntityFrameEvent, EntityKernelError, EntityStateSlice};

fn remove_matching<T>(rows: &mut Vec<T>, mut remove: impl FnMut(&T) -> bool) -> usize {
    let before = rows.len();
    rows.retain(|row| !remove(row));
    before - rows.len()
}

pub(crate) fn scrub_dispute_finalizations_for_counterparty(
    batch: &mut JBatch,
    counterparty: &[u8; 32],
) -> usize {
    remove_matching(&mut batch.dispute_finalizations, |row| {
        &row.counterentity == counterparty
    })
}

pub(crate) fn scrub_dispute_starts_for_counterparty(
    batch: &mut JBatch,
    counterparty: &[u8; 32],
) -> usize {
    remove_matching(&mut batch.dispute_starts, |row| {
        &row.counterentity == counterparty
    })
}

pub(crate) fn scrub_counter_disputes_for_active_start(
    batch: &mut JBatch,
    counterparty: &[u8; 32],
    initial_proof_body_hash: &[u8; 32],
) -> usize {
    remove_matching(&mut batch.counter_disputes, |row| {
        &row.counterentity == counterparty && &row.initial_proofbody_hash != initial_proof_body_hash
    })
}

pub(crate) fn scrub_counter_disputes_for_counterparty(
    batch: &mut JBatch,
    counterparty: &[u8; 32],
) -> usize {
    remove_matching(&mut batch.counter_disputes, |row| {
        &row.counterentity == counterparty
    })
}

/// A close must match the selected nonce and side. A counter may still
/// outrank that selection (nonce first, then LEFT at equal nonce). An exact
/// counter is kept only in a sealed batch that still owns its chain ACK.
pub(crate) fn scrub_counter_disputes_superseded_by_observed(
    batch: &mut JBatch,
    counterparty: &[u8; 32],
    observed_nonce: u64,
    observed_proposer_is_left: bool,
    observed_proof_body_hash: &[u8; 32],
    preserve_exact: bool,
) -> Result<usize, super::JBatchError> {
    let selected_nonce = ethabi::ethereum_types::U256::from(observed_nonce);
    let retired_closes = remove_matching(&mut batch.dispute_finalizations, |row| {
        &row.counterentity == counterparty
            && (row.final_nonce != selected_nonce
                || row.proposer_is_left != observed_proposer_is_left)
    });
    let mut error = None;
    let removed = remove_matching(&mut batch.counter_disputes, |row| {
        if &row.counterentity != counterparty {
            return false;
        }
        let nonce = if row.counter_nonce > ethabi::ethereum_types::U256::from(u64::MAX) {
            error = Some(super::JBatchError::Abi("counterNonce:width".into()));
            return false;
        } else {
            row.counter_nonce.low_u64()
        };
        if nonce != observed_nonce {
            return nonce < observed_nonce;
        }
        if row.proposer_is_left != observed_proposer_is_left {
            return !row.proposer_is_left && observed_proposer_is_left;
        }
        match proof_body_hash(&row.counter_proofbody) {
            Ok(hash) => !(preserve_exact && &hash == observed_proof_body_hash),
            Err(found) => {
                error = Some(found);
                false
            }
        }
    });
    error.map_or(Ok(retired_closes + removed), Err)
}

pub(crate) fn scrub_source_registrations_for_counterparty(
    batch: &mut JBatch,
    counterparty: &[u8; 32],
) -> usize {
    remove_matching(
        &mut batch.hash_ladder_registrations,
        |row: &HashLadderRegistration| !row.target_role && &row.counterparty_entity == counterparty,
    )
}

pub(crate) fn prune_empty_recovery_batches(state: &mut JBatchState) {
    state
        .recovery_batches
        .retain(|batch| !batch_is_empty(batch));
}

/// Take out of every waiting batch what the chain refuses by now (TS `dropRefusedOps`). One such operation
/// reverts all that travels with it, on every retry, and a peer can cause it at will: from T an answer is
/// late, an open dispute refuses deposits and settlements of its Account, and a settlement nonce counts once.
pub(crate) fn drop_refused_ops(
    state: &mut EntityStateSlice,
    accounts: &AccountViews,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<Latches, EntityKernelError> {
    let owner = fixed_hex::<32>(&state.entity_id, "j_broadcast", "entityId")?;
    let now_sec = state.timestamp / 1_000;
    let mut latches = Latches::new();
    let Some(lane) = state.j_batch_state.as_mut() else {
        return Ok(latches);
    };
    let view = |peer: &[u8; 32]| {
        let account = accounts.get(&encode_hex_prefixed(peer))?;
        account.dispute.as_ref()
    };
    let peer_of = |left: [u8; 32], right: [u8; 32]| match (left == owner, right == owner) {
        (true, _) => Some(right),
        (_, true) => Some(left),
        _ => None,
    };
    let in_dispute = |peer: &[u8; 32]| view(peer).is_some_and(|view| view.active_dispute.is_some());
    let settles = |peer: &[u8; 32], nonce: U256| {
        !in_dispute(peer) && nonce > U256::from(view(peer).map_or(0, |view| view.j_nonce))
    };
    let mut dropped = 0;
    for batch in std::iter::once(&mut lane.batch).chain(&mut lane.recovery_batches) {
        dropped += remove_matching(&mut batch.counter_disputes, |proof| {
            view(&proof.counterentity)
                .and_then(|view| view.active_dispute.as_ref())
                .and_then(|active| active.u64_field("disputeTimeout"))
                .is_none_or(|timeout| now_sec >= timeout)
        });
        dropped += remove_matching(&mut batch.collateral_to_reserve, |op| {
            !settles(&op.counterparty, op.nonce)
        });
        dropped += remove_matching(&mut batch.settlements, |op| {
            peer_of(op.left_entity, op.right_entity).is_some_and(|peer| !settles(&peer, op.nonce))
        });
        for deposit in &mut batch.reserve_to_collateral {
            let (receiver, token_id) = (deposit.receiving_entity, deposit.token_id.low_u32());
            dropped += remove_matching(&mut deposit.pairs, |pair| {
                let refused = peer_of(receiver, pair.entity).is_some_and(|peer| in_dispute(&peer));
                let account = encode_hex_prefixed(&pair.entity);
                // Out of the queue, so the Hub may serve this request again.
                if refused && state.known_accounts.contains(&account) {
                    latches.push(release_submitted(account, token_id));
                }
                refused
            });
        }
        batch
            .reserve_to_collateral
            .retain(|op| !op.pairs.is_empty());
    }
    prune_empty_recovery_batches(lane);
    if dropped > 0 {
        events.push(EntityFrameEvent::Status {
            message: format!(
                "❌ {dropped} queued on-chain operation(s) dropped: the chain refuses them now"
            ),
        });
    }
    Ok(latches)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::j_batch::{FinalDisputeProof, InitialDisputeProof, ProofBody};

    fn body() -> ProofBody {
        ProofBody {
            watch_seed: [0; 32],
            left_response_seconds: 1,
            right_response_seconds: 1,
            offdeltas: Vec::new(),
            token_ids: Vec::new(),
            transformers: Vec::new(),
        }
    }

    #[test]
    fn scrubs_only_named_account_and_preserves_public_target_registration() {
        let target = [0x11; 32];
        let other = [0x22; 32];
        let mut batch = JBatch {
            dispute_starts: [target, other]
                .into_iter()
                .map(|counterentity| InitialDisputeProof {
                    counterentity,
                    nonce: U256::one(),
                    proposer_is_left: true,
                    proofbody_hash: [1; 32],
                    initial_proofbody: body(),
                    watch_seed: [0; 32],
                    sig: Vec::new(),
                    starter_initial_arguments: Vec::new(),
                    starter_counter_arguments: Vec::new(),
                    starter_counter_proof_commitment: [0; 32],
                })
                .collect(),
            ..JBatch::default()
        };
        batch.dispute_finalizations.push(FinalDisputeProof {
            counterentity: target,
            initial_nonce: U256::one(),
            final_nonce: U256::one(),
            proposer_is_left: true,
            initial_proofbody_hash: [1; 32],
            final_proofbody: body(),
            starter_arguments: Vec::new(),
            other_arguments: Vec::new(),
            sig: Vec::new(),
            started_by_left: true,
            cooperative: false,
            submit_not_before_timestamp: None,
        });
        batch.hash_ladder_registrations.extend([
            HashLadderRegistration {
                counterparty_entity: target,
                target_role: false,
                full_hash: [0; 32],
                partial_root: [0; 32],
                witness: crate::j_batch::HashLadderWitness {
                    fill_ratio: 1,
                    full_secret: [0; 32],
                    reveals: [[0; 32]; 4],
                },
            },
            HashLadderRegistration {
                counterparty_entity: target,
                target_role: true,
                full_hash: [0; 32],
                partial_root: [0; 32],
                witness: crate::j_batch::HashLadderWitness {
                    fill_ratio: 1,
                    full_secret: [0; 32],
                    reveals: [[0; 32]; 4],
                },
            },
        ]);
        assert_eq!(
            scrub_dispute_starts_for_counterparty(&mut batch, &target),
            1
        );
        assert_eq!(
            scrub_dispute_finalizations_for_counterparty(&mut batch, &target),
            1
        );
        assert_eq!(
            scrub_source_registrations_for_counterparty(&mut batch, &target),
            1
        );
        assert_eq!(batch.dispute_starts[0].counterentity, other);
        assert!(batch.hash_ladder_registrations[0].target_role);
    }
}
