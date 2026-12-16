//! TS twin: core/__tests__/entity/tx/j-superseded-batch.test.ts.

use std::collections::{BTreeMap, BTreeSet};

use xln_rscore_engine::{EntityId, HankoBatchProcessedEvent, JEventMetadata, JurisdictionEvent};

use crate::j_batch::recovery::AccountViews;
use crate::j_batch::recovery::tests::{OWNER, authority};
use crate::j_batch::{
    JBatch, JBatchState, JBatchStatus, ReserveToReserve, SecretReveal, batch_op_count,
    canonical_j_batch_state, decode_canonical_j_batch_state,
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
    run(state, LocalEntityControlTx::JBroadcast { fee_overrides });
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
    crate::apply_finalized_j_event_batches(
        state,
        j_height,
        &[block],
        "runtime-seed",
        None,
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
    let mut state = open();
    broadcast(&mut state);
    abort(&mut state);
    broadcast(&mut state);
    mined(&mut state, [0x99; 32], 1);
    assert!(lane(&mut state).superseded_batches.is_empty());
    let sent = lane(&mut state).sent_batch.as_ref().expect("quarantined");
    let failure = sent.terminal_failure.as_ref().expect("failure");
    assert!(failure.message.contains("NONCE_CONSUMED"));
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
    super::supersede_sent_batch(lane, JBatch::default());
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
