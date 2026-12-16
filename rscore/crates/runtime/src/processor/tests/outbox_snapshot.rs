//! An offline peer is independent of checkpoint cadence. The outbox at the
//! durable head alone must suffice, even after a second cold restart.

use super::*;
use crate::storage::native::{CheckpointGraph, PathNodeChange, PathNodeKey, RuntimeFrameCommit};
use std::path::Path;

const PEER_SEED: &str = "rrs-cold-outbox-peer";
const PERIOD: u64 = 2;

fn open(directory: &Path) -> NativeRuntimeStore {
    NativeRuntimeStore::open(
        directory,
        NativeStorageConfig {
            checkpoint_period_frames: PERIOD,
            ..NativeStorageConfig::default()
        },
    )
    .unwrap()
}

fn start(
    mut replica: RuntimeReplica,
    store: NativeRuntimeStore,
    routes: EntityRouteTable,
) -> (DurableRuntimeProcessor, DirectRuntimeIngress) {
    replica.limits.checkpoint_period_frames = PERIOD;
    let mut processor = DurableRuntimeProcessor::new(
        replica,
        store,
        routes,
        SOURCE_SEED,
        RuntimeSignerLabel::new(SOURCE_SIGNER).unwrap(),
    )
    .unwrap();
    let ingress = attached_test_ingress(&mut processor, SOURCE_SEED, SOURCE_SIGNER);
    (processor, ingress)
}

fn restart(directory: &Path, height: u64) -> (DurableRuntimeProcessor, DirectRuntimeIngress) {
    let mut store = open(directory);
    let sources = crate::restore::load_native_restore_sources(&mut store).unwrap();
    assert_eq!(sources.checkpoint.height, height);
    assert!(sources.wal.is_empty(), "the last commit was a checkpoint");
    let replica = restore_checkpoint(sources.checkpoint, SOURCE_SEED, ENTITY_SEED);
    let (mut processor, ingress) = start(replica, store, EntityRouteTable::new([]).unwrap());
    processor
        .retry_publication()
        .expect("startup while peer is offline");
    let backlog = processor.publication_backlog();
    assert_eq!((backlog.rows, backlog.total_rows_published), (1, 0));
    (processor, ingress)
}

fn advance_offline(processor: &mut DurableRuntimeProcessor, height: u64, original: &[Vec<u8>]) {
    processor.process(idle_input(100 + height * 100)).unwrap();
    let frame = processor.read_durable_frame(height).unwrap();
    let carried = processor.pending_publication_rows().unwrap();
    assert_eq!(carried, processor.pending_publication_rows().unwrap());
    assert_eq!(
        carried,
        [crate::decode_storage_payload(&original[0]).unwrap()]
    );
    assert_eq!(
        frame.outputs, original,
        "exact unsent output at height {height}"
    );
    let backlog = processor.publication_backlog();
    assert_eq!((backlog.rows, backlog.total_rows_published), (1, 0));
}

fn offline_payment(directory: &Path) -> Vec<Vec<u8>> {
    let replica = processor_replica();
    let payment = direct_payment_input(&replica);
    let routes = EntityRouteTable::new([EntityRoute {
        target_entity_id: hex(&[0xff; 32]),
        target_runtime_id: derive_local_runtime_id(PEER_SEED, SOURCE_SIGNER).unwrap(),
        target_signer_id: hex(&[0x66; 20]),
        websocket_url: None,
    }])
    .unwrap();
    let (mut processor, mut ingress) = start(replica, open(directory), routes);
    processor.process(payment).unwrap();
    let original = processor.read_durable_frame(1).unwrap().outputs;
    assert_payment_proposal(&original);
    advance_offline(&mut processor, 2, &original);
    advance_offline(&mut processor, 3, &original);
    ingress.shutdown().unwrap();
    original
}

fn deliver_and_retire(directory: &Path, height: u64, original: &[Vec<u8>]) {
    let (mut processor, mut ingress) = restart(directory, height);
    let mut peer = DirectSession::connect(SessionConfig {
        url: &format!("ws://{}/ws", ingress.local_address()),
        target_runtime_id: ingress.runtime_id(),
        source_runtime_id: &derive_local_runtime_id(PEER_SEED, SOURCE_SIGNER).unwrap(),
        source_seed: PEER_SEED,
        source_signer_id: SOURCE_SIGNER,
        identity: &encryption_identity(PEER_SEED),
        io_timeout: std::time::Duration::from_secs(3),
        max_message_bytes: 32 * 1024 * 1024,
    })
    .unwrap();
    peer.set_delivery_ready(true).unwrap();
    let mut report = crate::processor::RuntimeProcessReport::default();
    wait_for_processor_publication(&mut processor, &mut report, 1);
    assert!(processor.pending_publication_rows().unwrap().is_empty());
    let envelope = peer.recv_envelope().unwrap();
    assert_eq!(envelope["sourceRuntimeHeight"], 1);
    assert_eq!(envelope["sourceRuntimeTimestamp"], 200);
    let mut input = crate::decode_storage_payload(&original[0]).unwrap();
    let origin = input
        .as_object_mut()
        .unwrap()
        .remove("sourceRuntimeFrame")
        .unwrap();
    assert_eq!(origin, json!({"height": 1, "timestamp": 200}));
    assert_eq!(envelope["entityInputs"], json!([input]));

    // A new frame retires the completed write. The peer sent no Account ACK.
    processor
        .process(idle_input(100 + (height + 1) * 100))
        .unwrap();
    let next = processor.read_durable_frame(height + 1).unwrap();
    assert!(next.outputs.is_empty());
    let backlog = processor.publication_backlog();
    assert_eq!((backlog.rows, backlog.total_rows_published), (0, 1));
    peer.close();
    ingress.shutdown().unwrap();
    drop(processor);
    let recovered = open(directory).recover().unwrap();
    assert_eq!(recovered.pending_outbox.len(), 1);
    assert_eq!(recovered.pending_outbox[0].height, height + 1);
    assert!(recovered.pending_outbox[0].outputs.is_empty());
}

#[test]
fn unsent_payment_crosses_two_checkpoints_and_two_cold_restarts() {
    let directory = path();
    let original = offline_payment(&directory);
    {
        let (mut processor, mut ingress) = restart(&directory, 3);
        advance_offline(&mut processor, 4, &original);
        advance_offline(&mut processor, 5, &original);
        ingress.shutdown().unwrap();
    }
    deliver_and_retire(&directory, 5, &original);
    std::fs::remove_dir_all(directory).unwrap();
}

#[test]
fn imported_checkpoint_republishes_without_prior_wal() {
    let source = path();
    let original = offline_payment(&source);
    let directory = path();
    let mut store = open(&source);
    let checkpoint = store.recover().unwrap().checkpoint.unwrap();
    assert_eq!(checkpoint.height, 3);
    let frame = store.read_durable_frame(checkpoint.height).unwrap();
    drop(store);
    std::fs::remove_dir_all(source).unwrap();

    // Only the materialized graph and its own signed outbox enter this DB.
    // Neither the original payment frame nor a delivery cursor is available.
    let node_changes = checkpoint
        .path_nodes
        .into_iter()
        .map(|(key, value)| PathNodeChange {
            key: PathNodeKey::new(key).unwrap(),
            value: Some(value),
        })
        .collect();
    open(&directory)
        .import_checkpoint(RuntimeFrameCommit {
            height: frame.height,
            frame_bytes: frame.frame_bytes,
            entity_contexts: frame.entity_contexts,
            outputs: frame.outputs,
            checkpoint: Some(CheckpointGraph {
                state_root: checkpoint.state_root,
                full: true,
                node_changes,
                runtime_machine_leaves: checkpoint.runtime_machine_leaves,
            }),
        })
        .unwrap();
    deliver_and_retire(&directory, 3, &original);
    std::fs::remove_dir_all(directory).unwrap();
}

// Two local names for the same key suffice to exercise the ownership
// invariant without introducing a second board for the same lazy Entity.
// Only the original slot owns the Account. Constructor admission must not
// depend on whether the empty sibling sorts before or after that slot.
fn add_empty_local_sibling(replica: &mut RuntimeReplica, alias: &str) {
    let owner = entity_state(replica).entity.entity_id.clone();
    let authority = EntityFrameAuthority {
        config: EntityConsensusConfig {
            mode: ConsensusMode::ProposerBased,
            threshold: 1,
            validators: vec![alias.into()],
            shares: BTreeMap::from([(alias.into(), 1)]),
            jurisdiction: None,
        },
        leader_state: EntityLeaderState {
            active_validator_id: alias.into(),
            view: 0,
            changed_at_height: 0,
        },
    };
    let (key, state, live) = crate::create_entity_genesis_slot(
        EntityStateSlice::empty(owner, replica.state.timestamp),
        authority,
        derive_signer_key(ENTITY_SEED, ENTITY_KEY_LABEL).expect("fixture signer"),
        alias.into(),
        1,
        [0x44; 32],
        replica.state.height,
    )
    .expect("sibling slot");
    replica
        .install_entity_slot(key, state, live)
        .expect("second slot");
}

#[test]
fn native_live_and_replay_reject_ambiguous_local_signers_before_outbox_projection() {
    for replay in [false, true] {
        for alias in ["0-first", "z-last"] {
            let mut replica = processor_replica();
            let owner = entity_state(&replica).entity.entity_id.clone();
            add_empty_local_sibling(&mut replica, alias);
            let dir = path();
            let store = NativeRuntimeStore::open(&dir, NativeStorageConfig::default()).unwrap();
            let routes = EntityRouteTable::new([]).unwrap();
            let signer = RuntimeSignerLabel::new(SOURCE_SIGNER).unwrap();
            let opened = if replay {
                DurableRuntimeProcessor::new_replay_validate_only(
                    replica,
                    store,
                    routes,
                    SOURCE_SEED,
                    signer,
                )
            } else {
                DurableRuntimeProcessor::new(replica, store, routes, SOURCE_SEED, signer)
            };
            assert!(matches!(
                opened,
                Err(DurableRuntimeProcessorError::Transport(
                    crate::transport::RuntimeTransportError::Route(reason)
                )) if reason == format!("duplicate-local:{owner}")
            ));
            std::fs::remove_dir_all(dir).expect("remove empty store");
        }
    }
}
