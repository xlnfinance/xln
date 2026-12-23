use super::tests::{apply, fixture, replica, signed_commands, unpaired};
use super::{RuntimeEntityInput, merge_positions};
use crate::{RuntimeLimits, RuntimeMempool, RuntimeTx};
use std::collections::BTreeMap;

fn raw(inputs: &[RuntimeEntityInput]) -> Vec<serde_json::Value> {
    inputs
        .iter()
        .map(|input| input.canonical().clone())
        .collect()
}

#[test]
fn raw_siblings_do_not_share_a_nonce_cursor_or_a_rejection() {
    let command = signed_commands();
    let first = command("aa", &[1]);
    let second = command("aa", &[2]);
    let result = apply(replica(), vec![first.clone(), second.clone()], 201);
    assert_eq!(
        result.applied_frame.expect("first committed").entity_inputs,
        raw(&[first])
    );
    assert_eq!(result.applied_input.expect("receipt").entity_inputs, 1);
    assert!(result.replica.mempool.is_empty());
    let next = apply(result.replica, vec![second.clone()], 202);
    assert_eq!(
        next.applied_frame.expect("next committed").entity_inputs,
        raw(&[second])
    );
}

#[test]
fn invalid_ingress_does_not_consume_an_input_cap_or_defer_healthy_work() {
    let command = signed_commands();
    let valid = command("dd", &[1]);
    let bad = command("bb", &[3]);
    for (first, count) in [(command("aa", &[3]), 1), (command("aa", &[1]), 2)] {
        let mut state = replica();
        state.limits.max_entity_inputs_per_frame = 2;
        let inputs = vec![first, bad.clone(), valid.clone()];
        let mut expected = raw(&inputs);
        expected.remove(1);
        if count == 1 {
            expected.remove(0);
        }
        let result = apply(state, inputs, 201);
        assert_eq!(
            result.applied_frame.expect("no idle tick").entity_inputs,
            expected
        );
        assert_eq!(result.applied_input.expect("receipt").entity_inputs, count);
        assert!(result.replica.mempool.is_empty());
    }
}

#[test]
fn oversized_invalid_command_cannot_block_a_fitting_remote_input() {
    let command = signed_commands();
    let invalid = command("aa", &[1, 3]);
    let healthy = command("bb", &[1]);
    let mut runtime = replica();
    runtime.limits.max_entity_wire_bytes_per_frame = healthy.canonical_wire_bytes();
    assert!(invalid.canonical_wire_bytes() > runtime.limits.max_entity_wire_bytes_per_frame);
    let result = apply(runtime, vec![invalid, healthy.clone()], 201);
    assert_eq!(
        result.applied_frame.expect("healthy WAL").entity_inputs,
        raw(&[healthy])
    );
}

#[test]
fn failed_frame_selection_retains_runtime_txs_height_tail_and_queue_clock() {
    use xln_rscore_entity_kernel::{CanonicalEntityTx, EntityTxKind};
    use xln_rscore_protocol::CanonicalValue;
    let key = replica()
        .state
        .e_replicas
        .keys()
        .next()
        .expect("owner")
        .clone();
    let wake = |hook: &str| {
        RuntimeEntityInput::fixture_with_entity_txs(
            serde_json::json!({"hook": hook, "from":format!("0x{}", "aa".repeat(20))}),
            vec![
                CanonicalEntityTx::from_frame_projection(
                    EntityTxKind::ScheduledWake,
                    CanonicalValue::String(hook.into()),
                )
                .expect("scheduled wake"),
            ],
        )
    };
    let oversized = signed_commands()("aa", &[1]);
    let inputs = vec![oversized, wake("first"), wake("second")];
    let before = raw(&inputs);
    let marker = RuntimeTx::RecordRuntimeAdapterCommand(crate::RuntimeAdapterCommandMarker {
        lane_id: "lane".into(),
        sequence: 1,
        command_id: "cmd".into(),
        input_hash: format!("0x{}", "33".repeat(32)),
        expires_at_ms: None,
    });
    let mut submitted = crate::machine::tests::frame_for_test(201, inputs);
    submitted.runtime_txs.push(marker.clone());
    let mut queue = RuntimeMempool::empty();
    crate::enqueue_runtime_input(&mut queue, &mut submitted, RuntimeLimits::hlt())
        .expect("enqueue");
    let limits = RuntimeLimits {
        max_entity_wire_bytes_per_frame: 10,
        ..RuntimeLimits::hlt()
    };
    for (heights, limit) in [
        (BTreeMap::new(), RuntimeLimits::hlt()),
        (
            BTreeMap::from([(key.clone(), u64::MAX)]),
            RuntimeLimits::hlt(),
        ),
        (BTreeMap::from([(key.clone(), 0)]), limits),
    ] {
        assert!(
            crate::select_runtime_frame(&mut queue, limit, &heights, submitted.frame.clone(), true)
                .is_err()
        );
        assert_eq!(queue.runtime_txs.front(), Some(&marker));
        assert_eq!(queue.queued_at(), Some(201));
        assert_eq!(
            queue.pending_entity_inputs().cloned().collect::<Vec<_>>(),
            before
        );
    }
}

#[test]
fn atomic_pair_keeps_ordinary_origin_identity_across_both_legs() {
    let fixture = fixture();
    let frames = &fixture["frames"];
    let a =
        RuntimeEntityInput::decode(unpaired(&frames[2]["canonicalEntityInputs"][0])).expect("ack");
    let target =
        RuntimeEntityInput::decode(frames[1]["canonicalEntityInputs"][0].clone()).expect("target");
    let source =
        RuntimeEntityInput::decode(frames[1]["canonicalEntityInputs"][1].clone()).expect("source");
    for pair in [[target.clone(), source.clone()], [source, target]] {
        let rows = [a.clone(), pair[0].clone(), pair[1].clone(), a.clone()];
        let positions = merge_positions(&rows);
        assert_eq!(positions[0], positions[3]);
        let mut order = [0, 1, 2, 3];
        order.sort_by_key(|index| positions[*index]);
        assert_eq!(order[..2], [0, 3]);
        assert!(!super::has_source_pull(&rows[order[2]]));
        assert!(super::has_source_pull(&rows[order[3]]));
    }
}
