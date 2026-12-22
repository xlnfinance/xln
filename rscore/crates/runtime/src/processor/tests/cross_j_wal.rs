//! Restart each participant from its own native store after each refusal.
//! The peer relay transfers every emitted account input between steps.
use super::super::projection::{
    DurableProjection, ProjectedRuntimeFrame, ProjectionMode, certified_entities,
    project_durable_frame,
};
use super::*;
use crate::machine::tests::{
    cross_j_lifecycle_fixture::route_table,
    cross_j_pairs::{credit_fixture, target_repayment_case},
};
use crate::restore::{
    ConcreteCheckpointConfiguration, decode_concrete_runtime_checkpoint,
    decode_concrete_runtime_wal_frame, load_native_restore_sources,
    reconcile_runtime_input_with_resident_queue, restore_decoded_runtime_checkpoint,
};

fn project(
    result: crate::RuntimeApplyResult,
    routes: &EntityRouteTable,
    replay: bool,
) -> ProjectedRuntimeFrame {
    // This short trace has only the initial checkpoint. Every refusal must
    // survive as an actual WAL row above it.
    let first = result.replica.state.height == 1;
    let prior = first.then(BTreeMap::new);
    let mode = ProjectionMode {
        materialize_runtime: first,
        capture_replay_diagnostics: true,
        exact_replay: replay,
    };
    match project_durable_frame(result, routes, prior.as_ref(), mode, Default::default()).unwrap() {
        DurableProjection::Frame(frame) => *frame,
        DurableProjection::Idle(_) => panic!("expected a committed runtime frame"),
    }
}

fn restart(
    directory: &std::path::Path,
    fixture: &Value,
    role: &str,
    routes: &EntityRouteTable,
    height: u64,
    expected_inputs: &[Value],
) -> RuntimeReplica {
    let mut reopened = NativeRuntimeStore::open(directory, NativeStorageConfig::default()).unwrap();
    let sources = load_native_restore_sources(&mut reopened).unwrap();
    assert_eq!(sources.checkpoint.height, 1);
    let last = sources.wal.last().expect("refusal must be in the WAL");
    assert_eq!(last.height(), height);
    if role == "user" {
        assert_eq!(
            last.entity_contexts().len(),
            2,
            "the dropped source context is required for replay"
        );
        assert_eq!(last.outputs().len(), 1);
        let answer = crate::decode_storage_payload(&last.outputs()[0]).unwrap();
        assert!(answer.get("atomicCrossJurisdictionPair").is_none());
        assert_eq!(answer["entityTxs"][0]["data"]["kind"], "dispute");
    }
    let checkpoint = decode_concrete_runtime_checkpoint(
        sources.checkpoint,
        ConcreteCheckpointConfiguration {
            runtime_seed: fixture["setup"]["seed"].as_str().unwrap().into(),
            signer_derivation_labels: vec![format!("source-{role}"), format!("target-{role}")],
            custody_import_keys: BTreeMap::new(),
            worker_count: 1,
            limits: RuntimeLimits::hlt(),
            swap_market: Arc::new(crate::canonical_swap_market_policy()),
            expected_protocol_fingerprint: [0; 32],
            board_delays: BoardDelays::default(),
        },
    )
    .unwrap();
    let mut replica = restore_decoded_runtime_checkpoint(checkpoint)
        .unwrap()
        .replica;
    for source in sources.wal {
        let frame = decode_concrete_runtime_wal_frame(&source).unwrap();
        assert_eq!(frame.height, replica.state.height + 1);
        reconcile_runtime_input_with_resident_queue(&frame.input, &mut replica.mempool);
        let applied = crate::apply_runtime(replica, frame.input).unwrap();
        if frame.height == height {
            // The second refusal also commits a repayment acknowledgement.
            let replayed = &applied.applied_frame.as_ref().unwrap().entity_inputs;
            assert_eq!(replayed, expected_inputs, "{role} WAL inputs at {height}");
        }
        let replay = project(applied, routes, true);
        let commit = &replay.encoded.commit;
        assert_eq!(
            commit.frame_bytes.as_slice(),
            source.frame_bytes(),
            "{role} WAL frame {}",
            frame.height
        );
        assert_eq!(
            commit.outputs.as_slice(),
            source.outputs(),
            "{role} outbox {}",
            frame.height
        );
        replica = replay.replica;
        replica
            .durable
            .advance_frame_hash(
                frame.expected_previous_frame_hash,
                frame.expected_frame_hash,
            )
            .unwrap();
    }
    replica
}

fn journal<'a>(
    directory: &'a std::path::Path,
    fixture: &'a Value,
    role: &'static str,
) -> impl FnMut(crate::RuntimeApplyResult, bool) -> RuntimeReplica + 'a {
    let routes = route_table(fixture);
    move |result, reopen| {
        let mut store =
            NativeRuntimeStore::open(directory, NativeStorageConfig::default()).unwrap();
        if result.applied_frame.is_none() {
            assert!(!reopen);
            assert_eq!(store.latest_height(), result.replica.state.height);
            return result.replica;
        }
        let inputs = result.applied_frame.as_ref().unwrap().entity_inputs.clone();
        let mut live = project(result, &routes, false);
        let height = live.replica.state.height;
        let hash = live.encoded.frame_hash;
        store.append_encoded_frame(live.encoded, false).unwrap();
        live.replica
            .durable
            .advance_frame_hash(live.expected_previous_hash, hash)
            .unwrap();
        if !reopen {
            return live.replica;
        }
        // An untouched genesis entity still has unprojected sections in memory.
        // Compare the actual checkpoint commitment, plus each Account forest.
        let expected = certified_entities(&live.replica).unwrap();
        let accounts = live
            .replica
            .state
            .e_replicas
            .iter()
            .map(|(key, state)| (key.clone(), state.accounts_root))
            .collect::<BTreeMap<_, _>>();
        drop(live.replica);
        drop(store);
        let restored = restart(directory, fixture, role, &routes, height, &inputs);
        assert_eq!(certified_entities(&restored).unwrap(), expected);
        for (key, root) in accounts {
            assert_eq!(restored.state.e_replicas[&key].accounts_root, root);
        }
        assert_eq!(restored.durable.prev_frame_hash(), hash);
        restored
    }
}

#[test]
fn credit_refused_target_restarts_both_sides_from_native_wal_before_each_repayment() {
    let fixture = credit_fixture();
    let user = path();
    let hub = path();
    target_repayment_case(
        &fixture,
        journal(&user, &fixture, "user"),
        journal(&hub, &fixture, "hub"),
    );
    std::fs::remove_dir_all(user).unwrap();
    std::fs::remove_dir_all(hub).unwrap();
}
