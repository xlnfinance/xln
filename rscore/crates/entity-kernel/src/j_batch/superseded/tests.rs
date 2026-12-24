//! TS twin: core/__tests__/entity/tx/j-superseded-batch.test.ts.

use std::collections::{BTreeMap, BTreeSet};

use xln_rscore_engine::{EntityId, HankoBatchProcessedEvent, JEventMetadata, JurisdictionEvent};

use crate::j_batch::recovery::AccountViews;
use crate::j_batch::recovery::tests::{OWNER, authority};
use crate::j_batch::{
    EntityAmount, JBatch, JBatchState, JBatchStatus, ReserveToCollateral, ReserveToReserve,
    SecretReveal, batch_op_count, canonical_j_batch_state, decode_canonical_j_batch_state,
};
use crate::{EntityStateSlice, LocalEntityControlTx, LocalEntityOutput};

fn pay(amount: u64) -> JBatch {
    JBatch {
        reserve_to_reserve: vec![ReserveToReserve {
            receiving_entity: [0xf5; 32],
            token_id: 1.into(),
            amount: amount.into(),
        }],
        ..JBatch::default()
    }
}

fn reveal() -> JBatch {
    JBatch {
        reveal_secrets: vec![SecretReveal {
            transformer: [0x33; 20],
            secret: [0x44; 32],
        }],
        ..JBatch::default()
    }
}

fn run(state: &mut EntityStateSlice, command: LocalEntityControlTx) {
    let views = AccountViews::new();
    crate::apply_local_entity_control_tx(state, command, &mut Vec::new(), &authority(), 0, &views)
        .expect("batch command");
}

fn broadcast(state: &mut EntityStateSlice) -> [u8; 32] {
    let fee_overrides = None;
    run(
        state,
        LocalEntityControlTx::JBroadcast {
            fee_overrides,
            automatic: false,
        },
    );
    lane(state).sent_batch.as_ref().expect("sent").batch_hash
}

fn abort(state: &mut EntityStateSlice) {
    let (reason, requeue_to_current) = (None, true);
    run(
        state,
        LocalEntityControlTx::JAbortSentBatch {
            reason,
            requeue_to_current,
        },
    );
}

fn lane(state: &mut EntityStateSlice) -> &mut JBatchState {
    state.j_batch_state.as_mut().expect("batch state")
}

fn open() -> EntityStateSlice {
    let mut state = EntityStateSlice::empty(OWNER, 1_000_000);
    state.j_batch_state = Some(JBatchState {
        batch: pay(5),
        ..JBatchState::default()
    });
    state
}

/// One finalized block in which the chain took `batch_hash` with `nonce`.
fn mined(state: &mut EntityStateSlice, batch_hash: [u8; 32], nonce: u64) -> Vec<LocalEntityOutput> {
    let j_height = state.last_finalized_j_height + 1;
    let event = JurisdictionEvent::HankoBatchProcessed(HankoBatchProcessedEvent {
        metadata: JEventMetadata {
            block_number: Some(j_height),
            block_hash: Some([0x77; 32]),
            transaction_hash: Some([0x78; 32]),
            log_index: Some(0),
            ..JEventMetadata::default()
        },
        entity_id: EntityId::parse(OWNER).expect("owner"),
        batch_hash,
        nonce,
    });
    let owner = EntityId::parse(OWNER).expect("owner");
    let block = crate::project_finalized_j_event_batch(
        &owner,
        j_height,
        [0x77; 32],
        vec![event],
        Vec::new(),
    )
    .expect("block");
    let mut board = authority();
    board.config.validators.push("next".into());
    board.config.shares.insert("next".into(), 1);
    board.leader_state.active_validator_id = "next".into();
    board.leader_state.view = 1;
    crate::apply_finalized_j_event_batches(
        state,
        j_height,
        &[block],
        "runtime-seed",
        Some(&board),
        &BTreeSet::new(),
        &BTreeMap::new(),
    )
    .expect("mined block")
    .routed_entity_outputs
}

fn waiting(state: &mut EntityStateSlice) -> usize {
    let lane = lane(state);
    let sent = lane.sent_batch.as_ref().map(|sent| &sent.batch);
    let batches = lane.recovery_batches.iter().chain([&lane.batch]);
    batches.chain(sent).map(batch_op_count).sum()
}

#[test]
fn a_secret_never_shares_a_batch_with_a_start_that_may_revert() {
    let mut state = open();
    let mut mixed = reveal();
    mixed
        .dispute_starts
        .push(crate::j_batch::InitialDisputeProof {
            counterentity: [0xf5; 32],
            nonce: 1.into(),
            proposer_is_left: true,
            proofbody_hash: [0; 32],
            watch_seed: [0; 32],
            initial_proofbody: crate::j_batch::ProofBody {
                watch_seed: [0; 32],
                left_response_seconds: 10,
                right_response_seconds: 10,
                offdeltas: Vec::new(),
                token_ids: Vec::new(),
                transformers: Vec::new(),
            },
            sig: Vec::new(),
            starter_initial_arguments: Vec::new(),
            starter_counter_arguments: Vec::new(),
            starter_counter_proof_commitment: [0; 32],
        });
    lane(&mut state).batch = mixed.clone();
    let evidence = broadcast(&mut state);
    assert_eq!(
        lane(&mut state).sent_batch.as_ref().unwrap().batch,
        reveal()
    );
    mixed.reveal_secrets.clear();
    assert_eq!(lane(&mut state).batch, mixed);
    assert_eq!(mined(&mut state, evidence, 1).len(), 1);
    let refused = broadcast(&mut state);
    assert_eq!(lane(&mut state).sent_batch.as_ref().unwrap().batch, mixed);
    // The chain never takes the start. A secret learned now must not wait for it.
    abort(&mut state);
    assert_eq!(lane(&mut state).batch, mixed);
    lane(&mut state).batch.reveal_secrets = reveal().reveal_secrets;
    assert_ne!(broadcast(&mut state), refused);
    assert_eq!(
        lane(&mut state).sent_batch.as_ref().unwrap().batch,
        reveal()
    );
    // If the start was mined after all, nobody owes it a second time, and the secret goes out next.
    assert_eq!(mined(&mut state, refused, 2).len(), 1);
    assert_eq!(lane(&mut state).batch, reveal());
}

#[test]
fn a_reveal_only_abort_requests_its_own_broadcast_unless_dropped() {
    for requeue_to_current in [false, true] {
        let mut state = open();
        lane(&mut state).batch = reveal();
        broadcast(&mut state);
        let result = crate::apply_local_entity_control_tx(
            &mut state,
            LocalEntityControlTx::JAbortSentBatch {
                reason: None,
                requeue_to_current,
            },
            &mut Vec::new(),
            &authority(),
            0,
            &AccountViews::new(),
        )
        .expect("abort");
        let current = lane(&mut state);
        assert_eq!(result.self_broadcast.is_some(), requeue_to_current);
        assert!(current.recovery_batches.is_empty());
        assert!(!current.auto_broadcast_draft);
        if requeue_to_current {
            assert_eq!(current.batch, reveal());
            assert_eq!(current.status, JBatchStatus::Accumulating);
        } else {
            assert_eq!(current.batch, JBatch::default());
            assert_eq!(current.status, JBatchStatus::Empty);
        }
    }
}

#[test]
fn a_batch_mined_after_its_abort_is_not_paid_a_second_time() {
    let mut state = open();
    let first = broadcast(&mut state);
    abort(&mut state);
    assert_eq!(waiting(&mut state), 1);
    assert!(mined(&mut state, first, 1).is_empty());
    assert_eq!(waiting(&mut state), 0);
    assert_eq!(lane(&mut state).status, JBatchStatus::Empty);
    assert!(lane(&mut state).superseded_batches.is_empty());
}

#[test]
fn an_aborted_batch_mined_ahead_of_an_urgent_one_releases_the_urgent_one_for_the_next_nonce() {
    let mut state = open();
    let first = broadcast(&mut state);
    abort(&mut state);
    lane(&mut state).batch = reveal();
    assert_ne!(broadcast(&mut state), first);
    let outputs = mined(&mut state, first, 1);
    assert_eq!(outputs.len(), 1, "the urgent batch goes out by itself");
    assert_eq!(outputs[0].target_signer_id.as_deref(), Some("validator"));
    assert!(lane(&mut state).sent_batch.is_none());
    assert_eq!(waiting(&mut state), 1);
    broadcast(&mut state);
    let sent = lane(&mut state).sent_batch.as_ref().expect("sent");
    assert_eq!((sent.entity_nonce, &sent.batch), (2, &reveal()));
}

#[test]
fn only_one_of_two_equal_transfers_leaves_the_queue_when_the_batch_with_the_first_is_mined() {
    let mut state = open();
    let first = broadcast(&mut state);
    abort(&mut state);
    lane(&mut state).batch = pay(5);
    mined(&mut state, first, 1);
    assert!(lane(&mut state).recovery_batches.is_empty());
    assert_eq!(lane(&mut state).batch, pay(5));
}

#[test]
fn a_hash_this_entity_never_signed_is_still_quarantined_after_an_abort() {
    let mut signed_again = open();
    broadcast(&mut signed_again);
    abort(&mut signed_again);
    broadcast(&mut signed_again);
    // The same while ours waits to be signed again: the foreign batch may have paid the same transfer already.
    let mut waits = signed_again.clone();
    abort(&mut waits);
    for mut state in [signed_again, waits] {
        mined(&mut state, [0x99; 32], 1);
        assert!(lane(&mut state).superseded_batches.is_empty());
        assert_eq!(waiting(&mut state), 1);
        let sent = lane(&mut state).sent_batch.as_ref().expect("quarantined");
        let failure = sent.terminal_failure.as_ref().expect("failure");
        assert!(failure.message.contains("NONCE_CONSUMED"));
    }
}

#[test]
fn a_deposit_that_lost_one_account_is_not_paid_again_to_the_others_when_its_batch_is_mined() {
    let pair = |byte: u8| EntityAmount {
        entity: [byte; 32],
        amount: 5.into(),
    };
    let deposit = |pairs: Vec<EntityAmount>| JBatch {
        reserve_to_collateral: vec![ReserveToCollateral {
            token_id: 1.into(),
            receiving_entity: [0x11; 32],
            pairs,
        }],
        ..JBatch::default()
    };
    let mut state = open();
    lane(&mut state).batch = deposit(vec![pair(0xf5), pair(0xf6)]);
    let first = broadcast(&mut state);
    abort(&mut state);
    // A dispute with the first Account took its pair out of the queue (`drop_refused_ops`).
    assert_eq!(lane(&mut state).recovery_batches.len(), 1);
    lane(&mut state).recovery_batches = vec![deposit(vec![pair(0xf6)])];
    assert_ne!(broadcast(&mut state), first);
    mined(&mut state, first, 1);
    assert_eq!(waiting(&mut state), 0);
}

#[test]
fn a_replaced_batch_is_remembered_once_untouched_and_only_while_its_nonce_is_free() {
    let mut state = open();
    broadcast(&mut state);
    let signed = lane(&mut state).sent_batch.clone().expect("sent");
    abort(&mut state);
    assert_eq!(
        lane(&mut state).superseded_batches.as_slice(),
        std::slice::from_ref(&signed)
    );
    state.timestamp += 300_001;
    assert_eq!(broadcast(&mut state), signed.batch_hash);
    abort(&mut state);
    assert_eq!(lane(&mut state).superseded_batches, [signed]);

    broadcast(&mut state);
    let lane = lane(&mut state);
    lane.superseded_batches.clear();
    lane.entity_nonce = Some(1);
    super::supersede_sent_batch(lane, JBatch::default()).expect("superseded");
    assert!(lane.superseded_batches.is_empty());
}

#[test]
fn the_remembered_batches_are_entity_state() {
    let mut state = open();
    broadcast(&mut state);
    let before = canonical_j_batch_state(lane(&mut state)).expect("state");
    abort(&mut state);
    let remembered = lane(&mut state).clone();
    let canonical = canonical_j_batch_state(&remembered).expect("state");
    assert_ne!(canonical, before);
    let decoded = decode_canonical_j_batch_state(&canonical).expect("round trip");
    assert_eq!(decoded, remembered);
}
