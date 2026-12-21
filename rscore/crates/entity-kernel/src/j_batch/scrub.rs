use ethabi::ethereum_types::U256;
use xln_rscore_protocol::hex_util::encode_hex_prefixed;

use super::recovery::{AccountViews, Latches, release_submitted};
use super::{
    HashLadderRegistration, JBatch, JBatchState, batch_is_empty, proof_body_hash,
    supersede_sent_batch,
};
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

fn peer_of(owner: [u8; 32], left: [u8; 32], right: [u8; 32]) -> Option<[u8; 32]> {
    match (left == owner, right == owner) {
        (true, _) => Some(right),
        (_, true) => Some(left),
        _ => None,
    }
}

fn scrub_expired_counter_disputes(
    batch: &mut JBatch,
    now_sec: u64,
    accounts: &AccountViews,
    require_observed_on_chain: bool,
) -> usize {
    remove_matching(&mut batch.counter_disputes, |proof| {
        let Some(dispute_view) = accounts
            .get(&encode_hex_prefixed(&proof.counterentity))
            .and_then(|view| view.dispute.as_ref())
        else {
            return !require_observed_on_chain;
        };
        let Some(active) = dispute_view.active_dispute.as_ref() else {
            return true;
        };
        if require_observed_on_chain {
            if active.bool_field("observedOnChain") != Some(true) {
                return false;
            }
            let Some(timeout) = active.u64_field("disputeTimeout").filter(|&t| t > 0) else {
                return false;
            };
            return now_sec >= timeout;
        }
        active
            .u64_field("disputeTimeout")
            .is_none_or(|timeout| now_sec >= timeout)
    })
}

/// Scrub `collateral_to_reserve`, `settlements`, and (when `include_deposits` is
/// true) `reserve_to_collateral` targeting `counterparty`. When `max_nonce` is
/// set, only nonce-bound withdrawals/settlements with `nonce <= max_nonce` drop.
pub(crate) fn scrub_settlement_ops_for_counterparty(
    batch: &mut JBatch,
    owner: [u8; 32],
    counterparty: [u8; 32],
    max_nonce: Option<u64>,
    include_deposits: bool,
    mut on_deposit_removed: impl FnMut([u8; 32], u32),
) -> usize {
    let matches_nonce = |nonce: U256| max_nonce.is_none_or(|limit| nonce <= U256::from(limit));
    let mut removed = remove_matching(&mut batch.collateral_to_reserve, |op| {
        op.counterparty == counterparty && matches_nonce(op.nonce)
    });
    removed += remove_matching(&mut batch.settlements, |op| {
        peer_of(owner, op.left_entity, op.right_entity) == Some(counterparty)
            && matches_nonce(op.nonce)
    });
    if include_deposits {
        for deposit in &mut batch.reserve_to_collateral {
            let (receiver, token_id) = (deposit.receiving_entity, deposit.token_id.low_u32());
            removed += remove_matching(&mut deposit.pairs, |pair| {
                let refused = peer_of(owner, receiver, pair.entity) == Some(counterparty);
                if refused {
                    on_deposit_removed(pair.entity, token_id);
                }
                refused
            });
        }
        batch
            .reserve_to_collateral
            .retain(|op| !op.pairs.is_empty());
    }
    removed
}

pub(crate) fn prune_empty_recovery_batches(state: &mut JBatchState) {
    state
        .recovery_batches
        .retain(|batch| !batch_is_empty(batch));
}

fn dispute_view<'a>(
    accounts: &'a AccountViews,
    peer: &[u8; 32],
) -> Option<&'a xln_rscore_batch::ResidentAccountDisputeView> {
    accounts.get(&encode_hex_prefixed(peer))?.dispute.as_ref()
}

fn in_dispute(accounts: &AccountViews, peer: &[u8; 32]) -> bool {
    dispute_view(accounts, peer).is_some_and(|view| view.active_dispute.is_some())
}

fn settles(accounts: &AccountViews, peer: &[u8; 32], nonce: U256) -> bool {
    let spent = dispute_view(accounts, peer).map_or(0, |view| view.j_nonce);
    !in_dispute(accounts, peer) && nonce > U256::from(spent)
}

/// Whether the chain refuses by now this settlement, or the deposit (receiver, counterparty) that
/// goes with it. Such work waits: a broadcast would take a part out and send the rest alone.
/// TS `chainRefusesSettlement`.
pub(crate) fn chain_refuses_settlement(
    owner: [u8; 32],
    accounts: &AccountViews,
    counterparty: &[u8; 32],
    nonce: u64,
    deposit: Option<([u8; 32], [u8; 32])>,
) -> bool {
    !settles(accounts, counterparty, nonce.into())
        || deposit
            .and_then(|(receiver, entity)| peer_of(owner, receiver, entity))
            .is_some_and(|peer| in_dispute(accounts, &peer))
}

/// Take out of every waiting batch what the chain refuses by now (TS `dropRefusedOps`). One such operation
/// reverts all that travels with it, on every retry, and a peer can cause it at will: from T an answer is
/// late, an open dispute refuses deposits and settlements of its Account, and a settlement nonce counts once.
fn drop_refused_ops_from_batch(
    batch: &mut JBatch,
    owner: [u8; 32],
    now_sec: u64,
    accounts: &AccountViews,
    known_accounts: &crate::KnownAccounts,
    latches: &mut Latches,
    preserve_unconfirmed_counters: bool,
) -> usize {
    let mut dropped =
        scrub_expired_counter_disputes(batch, now_sec, accounts, preserve_unconfirmed_counters);
    dropped += remove_matching(&mut batch.collateral_to_reserve, |op| {
        !settles(accounts, &op.counterparty, op.nonce)
    });
    dropped += remove_matching(&mut batch.settlements, |op| {
        peer_of(owner, op.left_entity, op.right_entity)
            .is_some_and(|peer| !settles(accounts, &peer, op.nonce))
    });
    for deposit in &mut batch.reserve_to_collateral {
        let (receiver, token_id) = (deposit.receiving_entity, deposit.token_id.low_u32());
        dropped += remove_matching(&mut deposit.pairs, |pair| {
            let refused = peer_of(owner, receiver, pair.entity)
                .is_some_and(|peer| in_dispute(accounts, &peer));
            let account = encode_hex_prefixed(&pair.entity);
            if refused && known_accounts.contains(&account) {
                latches.push(release_submitted(account, token_id));
            }
            refused
        });
    }
    batch
        .reserve_to_collateral
        .retain(|op| !op.pairs.is_empty());
    dropped
}

fn has_refused_sent_batch_ops_with<'a>(
    owner: [u8; 32],
    now_sec: u64,
    j_batch_state: Option<&JBatchState>,
    view: impl Fn(&[u8; 32]) -> Option<&'a xln_rscore_batch::ResidentAccountDisputeView>,
) -> bool {
    let Some(sent) = j_batch_state.and_then(|lane| lane.sent_batch.as_ref()) else {
        return false;
    };
    if sent.terminal_failure.is_some() {
        return false;
    }
    // An in-flight sentBatch may still be mined before a local DisputeStarted
    // placeholder lands on chain, so require observedOnChain == true.
    let in_dispute = |v: Option<&xln_rscore_batch::ResidentAccountDisputeView>| {
        v.and_then(|view| view.active_dispute.as_ref())
            .is_some_and(|active| active.bool_field("observedOnChain") == Some(true))
    };
    let settles = |v: Option<&xln_rscore_batch::ResidentAccountDisputeView>, nonce: U256| {
        !in_dispute(v) && nonce > U256::from(v.map_or(0, |view| view.j_nonce))
    };
    let expired_counter = sent.batch.counter_disputes.iter().any(|op| {
        let Some(dispute_view) = view(&op.counterentity) else {
            return false;
        };
        let Some(active) = dispute_view.active_dispute.as_ref() else {
            return true;
        };
        active.bool_field("observedOnChain") == Some(true)
            && active
                .u64_field("disputeTimeout")
                .is_some_and(|timeout| timeout > 0 && now_sec >= timeout)
    });
    if expired_counter {
        return true;
    }
    if sent
        .batch
        .collateral_to_reserve
        .iter()
        .any(|op| !settles(view(&op.counterparty), op.nonce))
    {
        return true;
    }
    if sent.batch.settlements.iter().any(|op| {
        peer_of(owner, op.left_entity, op.right_entity)
            .is_some_and(|peer| !settles(view(&peer), op.nonce))
    }) {
        return true;
    }
    sent.batch.reserve_to_collateral.iter().any(|deposit| {
        deposit.pairs.iter().any(|pair| {
            peer_of(owner, deposit.receiving_entity, pair.entity)
                .is_some_and(|peer| in_dispute(view(&peer)))
        })
    })
}

/// Pure check: true when a non-quarantined sentBatch holds any op the chain now refuses.
pub(crate) fn has_refused_sent_batch_ops(
    owner: [u8; 32],
    now_sec: u64,
    j_batch_state: Option<&JBatchState>,
    dispute_views: &std::collections::BTreeMap<
        String,
        xln_rscore_batch::ResidentAccountDisputeView,
    >,
) -> bool {
    has_refused_sent_batch_ops_with(owner, now_sec, j_batch_state, |peer| {
        dispute_views.get(&encode_hex_prefixed(peer))
    })
}

/// Pure check against `AccountViews`: true when a non-quarantined `sentBatch`
/// holds any op the chain now refuses (`observedOnChain == true`).
pub(crate) fn has_refused_sent_batch(
    state: &EntityStateSlice,
    accounts: &AccountViews,
) -> Result<bool, EntityKernelError> {
    if state
        .j_batch_state
        .as_ref()
        .and_then(|lane| lane.sent_batch.as_ref())
        .is_none()
    {
        return Ok(false);
    }
    let owner = fixed_hex::<32>(&state.entity_id, "j_broadcast", "entityId")?;
    let now_sec = state.timestamp / 1_000;
    Ok(has_refused_sent_batch_ops_with(
        owner,
        now_sec,
        state.j_batch_state.as_ref(),
        |peer| {
            accounts
                .get(&encode_hex_prefixed(peer))
                .and_then(|view| view.dispute.as_ref())
        },
    ))
}

/// Supersede an in-flight sentBatch when it contains any operation now refused by the chain.
pub(crate) fn scrub_refused_sent_batch(
    state: &mut EntityStateSlice,
    accounts: &AccountViews,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<Latches, EntityKernelError> {
    // Only a chain refusal can supersede a sent batch. Its replacement must
    // respect local disputes too, while preserving unconfirmed counters.
    if !has_refused_sent_batch(state, accounts)? {
        return Ok(Latches::new());
    }
    let owner = fixed_hex::<32>(&state.entity_id, "j_broadcast", "entityId")?;
    let now_sec = state.timestamp / 1_000;
    let mut latches = Latches::new();
    let Some(lane) = state.j_batch_state.as_mut() else {
        return Ok(latches);
    };
    let Some(sent) = lane.sent_batch.as_ref() else {
        return Ok(latches);
    };
    let mut remainder = sent.batch.clone();
    let dropped = drop_refused_ops_from_batch(
        &mut remainder,
        owner,
        now_sec,
        accounts,
        &state.known_accounts,
        &mut latches,
        true,
    );
    if dropped == 0 {
        return Ok(latches);
    }
    supersede_sent_batch(lane, remainder)
        .map_err(|error| EntityKernelError::local("j_broadcast", error.to_string()))?;
    prune_empty_recovery_batches(lane);
    events.push(EntityFrameEvent::Status {
        message: format!(
            "❌ {dropped} queued on-chain operation(s) dropped: the chain refuses them now"
        ),
    });
    Ok(latches)
}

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
    let mut dropped = 0;
    for batch in std::iter::once(&mut lane.batch).chain(&mut lane.recovery_batches) {
        dropped += drop_refused_ops_from_batch(
            batch,
            owner,
            now_sec,
            accounts,
            &state.known_accounts,
            &mut latches,
            false,
        );
    }
    prune_empty_recovery_batches(lane);
    if dropped > 0 {
        events.push(EntityFrameEvent::Status {
            message: format!(
                "❌ {dropped} queued on-chain operation(s) dropped: the chain refuses them now"
            ),
        });
    }
    let sent_latches = scrub_refused_sent_batch(state, accounts, events)?;
    latches.extend(sent_latches);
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

    fn dispute_accounts(peer: [u8; 32], observed: bool, timeout: u64) -> AccountViews {
        let mut views = AccountViews::new();
        let mut view = crate::local_financial::test_fixtures::account_view();
        view.dispute = Some(xln_rscore_batch::ResidentAccountDisputeView {
            active_dispute: Some(xln_rscore_protocol::CanonicalValue::Object(vec![
                (
                    "observedOnChain".into(),
                    xln_rscore_protocol::CanonicalValue::Bool(observed),
                ),
                (
                    "disputeTimeout".into(),
                    xln_rscore_protocol::CanonicalValue::Number(
                        xln_rscore_protocol::CanonicalNumber::try_from_u64(timeout).unwrap(),
                    ),
                ),
            ])),
            ..crate::local_financial::test_fixtures::dispute_view()
        });
        views.insert(encode_hex_prefixed(&peer), view);
        views
    }

    #[test]
    fn drop_refused_ops_supersedes_expired_counter_dispute_in_sent_batch() {
        let owner = [0x10; 32];
        let peer = [0x22; 32];
        let mut state = EntityStateSlice::empty(encode_hex_prefixed(&owner), 1);
        state.timestamp = 9_999;
        let sent_batch = JBatch {
            counter_disputes: vec![crate::j_batch::CounterDisputeProof {
                counterentity: peer,
                initial_nonce: U256::one(),
                initial_proofbody_hash: [1; 32],
                counter_nonce: U256::from(2),
                proposer_is_left: true,
                counter_proofbody: body(),
                sig: Vec::new(),
            }],
            reveal_secrets: vec![crate::j_batch::SecretReveal {
                transformer: [0x33; 20],
                secret: [0x44; 32],
            }],
            ..JBatch::default()
        };
        state.j_batch_state = Some(JBatchState {
            sent_batch: Some(crate::j_batch::SentJBatch {
                batch: sent_batch,
                batch_hash: [0x55; 32],
                encoded_batch: Vec::new(),
                entity_nonce: 1,
                first_submitted_at: 1_000,
                last_submitted_at: 1_000,
                submit_attempts: 1,
                fee_overrides: None,
                transaction_hash: None,
                last_failure: None,
                terminal_failure: None,
            }),
            status: crate::j_batch::JBatchStatus::Sent,
            ..Default::default()
        });
        let mut events = Vec::new();
        let views = dispute_accounts(peer, true, 10);
        assert!(
            drop_refused_ops(&mut state, &views, &mut events)
                .unwrap()
                .is_empty()
        );
        assert!(state.j_batch_state.as_ref().unwrap().sent_batch.is_some());
        state.timestamp = 10_000;
        let latches = drop_refused_ops(&mut state, &views, &mut events).unwrap();
        assert!(latches.is_empty());
        let lane = state.j_batch_state.as_ref().unwrap();
        assert!(lane.sent_batch.is_none());
        assert!(lane.batch.counter_disputes.is_empty());
        assert_eq!(lane.batch.reveal_secrets.len(), 1);
        assert!(lane.recovery_batches.is_empty());
    }

    #[test]
    fn sent_batch_scrub_respects_local_disputes_only_after_chain_refusal() {
        let owner = [0x10; 32];
        let peer = [0x22; 32];
        let mut state = EntityStateSlice::empty(encode_hex_prefixed(&owner), 1);
        state.timestamp = 50_000;
        let sent_batch = JBatch {
            reserve_to_collateral: vec![crate::j_batch::ReserveToCollateral {
                token_id: U256::one(),
                receiving_entity: owner,
                pairs: vec![crate::j_batch::EntityAmount {
                    entity: peer,
                    amount: U256::from(5),
                }],
            }],
            ..JBatch::default()
        };
        state.j_batch_state = Some(JBatchState {
            sent_batch: Some(crate::j_batch::SentJBatch {
                batch: sent_batch,
                batch_hash: [0x55; 32],
                encoded_batch: Vec::new(),
                entity_nonce: 1,
                first_submitted_at: 1_000,
                last_submitted_at: 1_000,
                submit_attempts: 1,
                fee_overrides: None,
                transaction_hash: None,
                last_failure: None,
                terminal_failure: None,
            }),
            status: crate::j_batch::JBatchStatus::Sent,
            ..Default::default()
        });
        let peer_id = encode_hex_prefixed(&peer);
        state.known_accounts.insert(peer_id.clone());
        let mut views = dispute_accounts(peer, false, 0);
        let mut events = Vec::new();
        let latches = scrub_refused_sent_batch(&mut state, &views, &mut events).unwrap();
        assert!(latches.is_empty());
        assert!(state.j_batch_state.as_ref().unwrap().sent_batch.is_some());

        // An observed dispute on another peer forces replacement. Drop the
        // locally frozen deposit too, but keep the counter with a missing view.
        let refused = [0x33; 32];
        let missing = [0x44; 32];
        views.extend(dispute_accounts(refused, true, 100));
        let lane = state.j_batch_state.as_mut().unwrap();
        let batch = &mut lane.sent_batch.as_mut().unwrap().batch;
        batch.reserve_to_collateral[0]
            .pairs
            .push(crate::j_batch::EntityAmount {
                entity: refused,
                amount: U256::from(2),
            });
        batch
            .counter_disputes
            .push(crate::j_batch::CounterDisputeProof {
                counterentity: missing,
                initial_nonce: U256::one(),
                initial_proofbody_hash: [1; 32],
                counter_nonce: U256::from(2),
                proposer_is_left: true,
                counter_proofbody: body(),
                sig: Vec::new(),
            });
        let latches = drop_refused_ops(&mut state, &views, &mut events).unwrap();
        assert_eq!(latches, vec![release_submitted(peer_id, 1)]);
        let lane = state.j_batch_state.as_ref().unwrap();
        assert!(lane.sent_batch.is_none());
        assert!(lane.recovery_batches.is_empty());
        assert!(lane.batch.reserve_to_collateral.is_empty());
        assert_eq!(lane.batch.counter_disputes[0].counterentity, missing);
        assert_eq!(
            lane.superseded_batches[0].batch.reserve_to_collateral[0]
                .pairs
                .len(),
            2
        );
    }

    #[test]
    fn sent_batch_scrub_preserves_counter_dispute_when_view_missing_and_drops_when_finalized() {
        let owner = [0x10; 32];
        let peer = [0x22; 32];
        let make_state = || {
            let mut state = EntityStateSlice::empty(encode_hex_prefixed(&owner), 1);
            state.timestamp = 50_000;
            state.j_batch_state = Some(JBatchState {
                sent_batch: Some(crate::j_batch::SentJBatch {
                    batch: JBatch {
                        counter_disputes: vec![crate::j_batch::CounterDisputeProof {
                            counterentity: peer,
                            initial_nonce: U256::one(),
                            initial_proofbody_hash: [1; 32],
                            counter_nonce: U256::from(2),
                            proposer_is_left: true,
                            counter_proofbody: body(),
                            sig: Vec::new(),
                        }],
                        ..JBatch::default()
                    },
                    batch_hash: [0x55; 32],
                    encoded_batch: Vec::new(),
                    entity_nonce: 1,
                    first_submitted_at: 1_000,
                    last_submitted_at: 1_000,
                    submit_attempts: 1,
                    fee_overrides: None,
                    transaction_hash: None,
                    last_failure: None,
                    terminal_failure: None,
                }),
                status: crate::j_batch::JBatchStatus::Sent,
                ..Default::default()
            });
            state
        };

        // Missing view must preserve in-flight counter-dispute.
        let mut missing_view_state = make_state();
        let mut events = Vec::new();
        let latches =
            scrub_refused_sent_batch(&mut missing_view_state, &AccountViews::new(), &mut events)
                .unwrap();
        assert!(latches.is_empty());
        assert!(
            missing_view_state
                .j_batch_state
                .as_ref()
                .unwrap()
                .sent_batch
                .is_some()
        );
        assert!(!has_refused_sent_batch_ops(
            owner,
            50,
            missing_view_state.j_batch_state.as_ref(),
            &std::collections::BTreeMap::new(),
        ));

        // Present account view with active_dispute = None means finalized: both must report/drop.
        let mut finalized_state = make_state();
        let mut views = AccountViews::new();
        let mut view = crate::local_financial::test_fixtures::account_view();
        let dispute = crate::local_financial::test_fixtures::dispute_view();
        let mut dispute_views = std::collections::BTreeMap::new();
        dispute_views.insert(encode_hex_prefixed(&peer), dispute.clone());
        view.dispute = Some(dispute);
        views.insert(encode_hex_prefixed(&peer), view);
        assert!(has_refused_sent_batch_ops(
            owner,
            50,
            finalized_state.j_batch_state.as_ref(),
            &dispute_views,
        ));
        let latches = scrub_refused_sent_batch(&mut finalized_state, &views, &mut events).unwrap();
        assert!(latches.is_empty());
        assert!(
            finalized_state
                .j_batch_state
                .as_ref()
                .unwrap()
                .sent_batch
                .is_none()
        );
    }

    #[test]
    fn has_refused_sent_batch_ops_ignores_third_party_settlement_and_r2c() {
        use std::collections::BTreeMap;
        let owner = [0x10; 32];
        let a = [0x21; 32];
        let b = [0x22; 32];
        let sent_batch = JBatch {
            settlements: vec![crate::j_batch::Settlement {
                left_entity: a,
                right_entity: b,
                diffs: Vec::new(),
                forgive_debts: Vec::new(),
                sig: Vec::new(),
                nonce: U256::from(1),
            }],
            reserve_to_collateral: vec![crate::j_batch::ReserveToCollateral {
                receiving_entity: a,
                token_id: U256::from(1),
                pairs: vec![crate::j_batch::EntityAmount {
                    entity: b,
                    amount: U256::from(10),
                }],
            }],
            ..Default::default()
        };
        let mut state = EntityStateSlice::empty(encode_hex_prefixed(&owner), 1);
        state.j_batch_state = Some(JBatchState {
            sent_batch: Some(crate::j_batch::SentJBatch {
                batch: sent_batch,
                batch_hash: [0x33; 32],
                encoded_batch: vec![],
                entity_nonce: 1,
                first_submitted_at: 1,
                last_submitted_at: 1,
                submit_attempts: 1,
                fee_overrides: None,
                transaction_hash: None,
                last_failure: None,
                terminal_failure: None,
            }),
            status: crate::j_batch::JBatchStatus::Sent,
            ..Default::default()
        });
        let dispute_views = BTreeMap::from([(
            encode_hex_prefixed(&a),
            xln_rscore_batch::ResidentAccountDisputeView {
                j_nonce: 5,
                active_dispute: Some(xln_rscore_protocol::CanonicalValue::Object(vec![(
                    "observedOnChain".into(),
                    xln_rscore_protocol::CanonicalValue::Bool(true),
                )])),
                ..crate::local_financial::test_fixtures::dispute_view()
            },
        )]);
        assert!(!has_refused_sent_batch_ops(
            owner,
            50,
            state.j_batch_state.as_ref(),
            &dispute_views,
        ));
    }
}
