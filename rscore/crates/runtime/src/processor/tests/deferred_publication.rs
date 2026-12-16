use super::*;
use crate::processor::tests::{live_socket_output_at, path};
use crate::storage::native::{
    CanonicalRuntimeFrameDraft, CanonicalStateCommitment, CheckpointGraph, EncodedRuntimeFrame,
    EntityContextPayloadRows, NativeStorageConfig, RuntimeMachineGraphRoot, RuntimeMachineLeafRow,
    build_runtime_frame_commit,
};
use crate::transport::{
    DirectRouteTable, DirectRuntimeIngress, DirectRuntimeIngressConfig, DirectSession,
    SessionConfig, encryption_identity,
};
use serde_json::json;
use std::path::Path;

const SOURCE: &str = "rrs-deferred-publication";
const USER: &str = "rrs-deferred-peer";
const SIGNER: &str = "1";
const CHECKPOINT_PERIOD: u64 = 3;

fn frame(height: u64, prev_frame_hash: [u8; 32], rows: usize) -> EncodedRuntimeFrame {
    let timestamp = height * 100;
    let output = live_socket_output_at(
        &derive_local_runtime_id(USER, SIGNER).unwrap(),
        &format!("0x{}", "ff".repeat(32)),
        &format!("0x{}", "66".repeat(20)),
        height,
        timestamp,
    );
    frame_with_outputs(height, prev_frame_hash, vec![output; rows])
}

// The low-level committer accepts already projected snapshots. Projection
// itself is exercised with a signed payment in tests/outbox_snapshot.rs.
fn extending(previous: &EncodedRuntimeFrame) -> EncodedRuntimeFrame {
    let height = previous.commit.height + 1;
    let mut outputs = previous.commit.outputs.clone();
    outputs.extend(frame(height, previous.frame_hash, 1).commit.outputs);
    frame_with_outputs(height, previous.frame_hash, outputs)
}

fn frame_with_outputs(
    height: u64,
    prev_frame_hash: [u8; 32],
    outputs: Vec<Vec<u8>>,
) -> EncodedRuntimeFrame {
    let timestamp = height * 100;
    let graph = (height == CHECKPOINT_PERIOD).then(|| {
        crate::processor::machine_snapshot::prepare_runtime_machine_graph(&json!({"height":height}))
            .unwrap()
    });
    let canonical_state = graph.as_ref().map(|g| CanonicalStateCommitment {
        state_hash: g.root_hash,
        entity_hashes: vec![],
    });
    let runtime_machine_root = graph.as_ref().map(|g| RuntimeMachineGraphRoot {
        root_hash: g.root_hash,
        leaf_count: g.leaf_count,
    });
    let checkpoint = graph.map(|g| CheckpointGraph {
        state_root: g.root_hash,
        full: true,
        node_changes: vec![],
        runtime_machine_leaves: g
            .leaves
            .into_iter()
            .map(|leaf| RuntimeMachineLeafRow {
                path_bytes: leaf.path_bytes,
                value_bytes: leaf.value_bytes,
            })
            .collect(),
    });
    build_runtime_frame_commit(
        CanonicalRuntimeFrameDraft {
            height,
            timestamp,
            prev_frame_hash,
            replica_meta_digest: [0x11; 32],
            runtime_component_digests: vec![],
            materialized_state: checkpoint.is_some(),
            canonical_state,
            runtime_input: json!({"runtimeTxs":[], "entityInputs":[]}),
            runtime_machine_root,
            account_authority_checkpoints: vec![],
            touched_entities: vec![],
            touched_accounts: vec![],
            touched_book_entities: vec![],
        },
        EntityContextPayloadRows::empty(),
        outputs,
        checkpoint,
    )
    .unwrap()
}

fn reopen(path: &Path) -> Committer {
    with_queue_bytes(path, None)
}

fn with_queue_bytes(path: &Path, byte_limit: Option<usize>) -> Committer {
    let mut config =
        DirectOutboxPublisherConfig::production(SOURCE, SIGNER, DirectRouteTable::new([]).unwrap());
    if let Some(limit) = byte_limit {
        config.max_queue_bytes = limit;
    }
    config.max_queue_rows = 2;
    config.max_envelope_rows = 2;
    let mut store = NativeRuntimeStore::open(
        path,
        NativeStorageConfig {
            checkpoint_period_frames: CHECKPOINT_PERIOD,
            ..Default::default()
        },
    )
    .unwrap();
    let mut publisher = DirectOutboxPublisher::new(config).unwrap();
    let recovered =
        Committer::recover_publications(&mut store, &mut publisher, PublicationTarget::WebSocket)
            .unwrap();
    Committer {
        store,
        publisher,
        recovered,
        publication_target: PublicationTarget::WebSocket,
        profile: false,
        failed: false,
    }
}

#[test]
fn restart_backpressure_retains_fsynced_fifo_and_drains_after_second_restart() {
    assert_restart_backpressure(true);
}

#[test]
fn restart_drains_to_ready_peer_before_local_catchup() {
    assert_restart_backpressure(false);
}

fn assert_restart_backpressure(local_ready: bool) {
    let path = path();
    let first = frame(1, [0; 32], 2);
    let second = extending(&first);
    let first_bytes: usize = first.commit.outputs.iter().map(Vec::len).sum();
    let second_bytes = second.commit.outputs.last().unwrap().len();
    {
        let mut writer = reopen(&path);
        writer.store.append_frame(first.commit).unwrap();
    }
    {
        let mut writer = reopen(&path);
        let report = writer.retry_publication().unwrap().unwrap();
        assert_eq!(report.durable_height, Some(1));
        assert_eq!(writer.publisher.backlog().rows, 2);
        let committed = writer
            .commit_one(second, vec![], None)
            .expect("aggregate capacity pressure cannot invalidate the new fsynced frame");
        assert_eq!(committed.height, 2);
        assert_eq!(committed.publication.outputs_published, 0);
        assert_eq!(writer.store.latest_height(), 2);
        let backlog = writer.publisher.backlog();
        assert!(writer.recovered.is_none());
        assert_eq!(
            (backlog.rows, backlog.targets, backlog.bytes),
            (3, 1, first_bytes + second_bytes)
        );
        assert!(writer.retry_publication().unwrap().is_none());
    }
    let mut writer = reopen(&path);
    assert_eq!(
        writer
            .store
            .read_durable_frame(2)
            .unwrap()
            .outputs
            .last()
            .unwrap()
            .len(),
        second_bytes
    );
    assert_drain(
        writer,
        &path,
        local_ready,
        first_bytes + second_bytes,
        &[2, 1],
    );
}

#[test]
fn checkpoint_preserves_unpublished_fifo_on_first_restart() {
    assert_checkpoint_crossing(false);
}

#[test]
fn checkpoint_preserves_unpublished_fifo_on_second_restart() {
    assert_checkpoint_crossing(true);
}

fn assert_checkpoint_crossing(restart_after_first: bool) {
    let path = path();
    let first = frame(1, [0; 32], 2);
    let second = extending(&first);
    let third = extending(&second);
    let expected = [
        first.commit.outputs.clone(),
        second.commit.outputs.clone(),
        third.commit.outputs.clone(),
    ];
    let bytes = expected[2].iter().map(Vec::len).sum::<usize>();
    let mut writer = reopen(&path);
    writer.commit_one(first, vec![], None).unwrap();
    if restart_after_first {
        drop(writer);
        writer = reopen(&path);
        writer.retry_publication().unwrap().expect("stage h1");
    }
    writer
        .commit_one(second, vec![], None)
        .expect("h2 held behind the full queue");
    assert!(writer.recovered.is_none());
    assert!(writer.store.checkpoint_due(3));
    writer
        .commit_one(third, vec![], None)
        .expect("checkpoint with offline peer");
    let before = writer.publisher.backlog();
    assert_eq!(
        (before.rows, before.bytes, before.total_rows_published),
        (4, bytes, 0)
    );
    drop(writer);

    let mut writer = reopen(&path);
    let recovery = writer.store.recover().expect("real checkpoint graph");
    assert_eq!(recovery.checkpoint.unwrap().height, 3);
    assert!(
        recovery.wal_frames.is_empty(),
        "no reducer input after checkpoint"
    );
    // The pre-checkpoint outbox rows are still physically present. A new
    // checkpoint must not be mistaken for proof of their socket delivery.
    for (index, outputs) in expected.into_iter().enumerate() {
        assert_eq!(
            writer
                .store
                .read_durable_frame(index as u64 + 1)
                .unwrap()
                .outputs,
            outputs
        );
    }
    let restored = writer.publisher.backlog();
    assert_eq!(
        (restored.rows, restored.bytes, restored.total_rows_published),
        (4, bytes, 0),
        "restart must include both the staged h1 and unstaged h2 before h3"
    );
    assert_drain(writer, &path, true, bytes, &[2, 1, 1]);
}

fn assert_drain(
    mut writer: Committer,
    path: &Path,
    local_ready: bool,
    bytes: usize,
    per_height: &[usize],
) {
    let rows = per_height.iter().sum::<usize>();
    let ingress = DirectRuntimeIngress::bind(DirectRuntimeIngressConfig::production(
        "127.0.0.1:0".parse().unwrap(),
        SOURCE,
        SIGNER,
    ))
    .unwrap();
    writer.publisher.attach_inbound_sessions(ingress.sessions());
    // Local readiness gates incoming financial messages. It must not prevent
    // an already caught-up peer from receiving durable pre-crash messages.
    ingress.set_delivery_ready(local_ready).unwrap();
    writer.publisher.set_delivery_ready(local_ready).unwrap();
    assert_eq!(
        writer.retry_publication().unwrap().unwrap().durable_height,
        Some(writer.store.latest_height())
    );
    let pending = writer.publisher.backlog();
    assert!(writer.recovered.is_none());
    assert_eq!(
        (pending.rows, pending.targets, pending.bytes),
        (rows, 1, bytes)
    );
    let mut peer = DirectSession::connect(SessionConfig {
        url: &format!("ws://{}/ws", ingress.local_address()),
        target_runtime_id: ingress.runtime_id(),
        source_runtime_id: &derive_local_runtime_id(USER, SIGNER).unwrap(),
        source_seed: USER,
        source_signer_id: SIGNER,
        identity: &encryption_identity(USER),
        io_timeout: Duration::from_secs(3),
        max_message_bytes: 32 * 1024 * 1024,
    })
    .unwrap();
    assert!(writer.retry_publication().unwrap().is_none());
    assert_eq!(writer.publisher.backlog().total_rows_published, 0);
    peer.set_delivery_ready(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut written = 0;
    while written < rows && Instant::now() < deadline {
        if let Some(report) = writer.retry_publication().unwrap() {
            written += report.outputs_published;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(written, rows);
    for (index, count) in per_height.iter().enumerate() {
        let envelope = peer.recv_envelope().unwrap();
        assert_eq!(envelope["sourceRuntimeHeight"], index + 1);
        assert_eq!(envelope["entityInputs"].as_array().unwrap().len(), *count);
    }
    assert!(writer.retry_publication().unwrap().is_none());
    assert!(writer.recovered.is_none());
    assert_eq!(
        writer.publisher.backlog(),
        PublicationBacklog {
            total_rows_published: rows,
            total_envelopes_published: per_height.len(),
            ..Default::default()
        }
    );
    peer.close();
    drop(ingress);
    drop(writer);
    std::fs::remove_dir_all(path).unwrap();
}

#[test]
fn single_unsendable_row_never_poisons_the_durable_head() {
    let path = path();
    let first = frame(1, [0; 32], 1);
    let limit = first.commit.outputs[0].len() - 1;
    let mut writer = with_queue_bytes(&path, Some(limit));
    assert!(matches!(
        writer.commit_one(first, vec![], None),
        Err(DurableRuntimeProcessorError::Transport(
            RuntimeTransportError::Queue { rows: 1, .. }
        ))
    ));
    assert_eq!(writer.store.latest_height(), 0);
    drop(writer);
    let mut reopened = with_queue_bytes(&path, Some(limit));
    assert!(reopened.retry_publication().unwrap().is_none());
    drop(reopened);
    std::fs::remove_dir_all(path).unwrap();
}

#[test]
fn oversized_snapshot_does_not_overflow_resident_queue_on_restart() {
    let path = path();
    let mut writer = reopen(&path);
    let snapshot = frame(1, [0; 32], 10_001);
    let bytes: usize = snapshot.commit.outputs.iter().map(Vec::len).sum();
    writer.commit_one(snapshot, vec![], None).unwrap();
    drop(writer);
    let mut writer = reopen(&path);
    writer.retry_publication().unwrap();
    let backlog = writer.publisher.backlog();
    assert_eq!(
        (backlog.rows, backlog.targets, backlog.bytes),
        (10_001, 1, bytes)
    );
    assert_eq!(writer.store.latest_height(), 1);
    drop(writer);
    std::fs::remove_dir_all(path).unwrap();
}

#[test]
fn two_individually_valid_frames_can_exhaust_bytes_before_rows() {
    let path = path();
    let first = frame(1, [0; 32], 1);
    let second = extending(&first);
    let bytes = first.commit.outputs[0].len() + second.commit.outputs.last().unwrap().len();
    let mut writer = with_queue_bytes(&path, Some(bytes - 1));
    writer
        .commit_one(first, vec![], None)
        .expect("stage frame one");
    writer
        .commit_one(second, vec![], None)
        .expect("retain frame two");
    for _ in 0..3 {
        assert!(writer.retry_publication().unwrap().is_none());
        assert!(writer.recovered.is_none());
        let backlog = writer.publisher.backlog();
        assert_eq!(
            (backlog.rows, backlog.targets, backlog.bytes),
            (2, 1, bytes)
        );
    }
    drop(writer);
    std::fs::remove_dir_all(path).unwrap();
}

#[test]
fn malformed_small_output_is_refused_before_fsync() {
    let path = path();
    let mut writer = reopen(&path);
    let row = crate::transport::msgpack::encode_framed(&json!({"entityTxs":[]})).unwrap();
    let bad = frame_with_outputs(1, [0; 32], vec![row]);
    assert!(matches!(
        writer.commit_one(bad, vec![], None),
        Err(DurableRuntimeProcessorError::Transport(
            RuntimeTransportError::Outbox(_)
        ))
    ));
    assert_eq!(writer.store.latest_height(), 0);
    assert_eq!(writer.publisher.backlog(), PublicationBacklog::default());
    drop(writer);
    std::fs::remove_dir_all(path).unwrap();
}

#[test]
fn a_cross_pair_survives_restart_and_leaves_in_one_write_only_when_complete() {
    let path = path();
    let mut writer = reopen(&path);
    let marker = json!({"phase":"proposal", "pairKey":"route-7:fill-9"});
    let leg = |height, entity: &str| {
        let raw = live_socket_output_at(
            &derive_local_runtime_id(USER, SIGNER).unwrap(),
            &format!("0x{}", entity.repeat(32)),
            &format!("0x{}", "66".repeat(20)),
            height,
            height * 100,
        );
        let mut row = crate::decode_storage_payload(&raw).unwrap();
        row["atomicCrossJurisdictionPair"] = marker.clone();
        crate::transport::msgpack::encode_framed(&row).unwrap()
    };
    let left = leg(1, "ab");
    let first = frame_with_outputs(1, [0; 32], vec![left.clone()]);
    let prev = first.frame_hash;
    writer.commit_one(first, vec![], None).unwrap();
    assert_eq!(writer.publisher.backlog().rows, 1);
    drop(writer);

    let mut writer = reopen(&path);
    let ingress = DirectRuntimeIngress::bind(DirectRuntimeIngressConfig::production(
        "127.0.0.1:0".parse().unwrap(),
        SOURCE,
        SIGNER,
    ))
    .unwrap();
    writer.publisher.attach_inbound_sessions(ingress.sessions());
    ingress.set_delivery_ready(true).unwrap();
    let mut peer = DirectSession::connect(SessionConfig {
        url: &format!("ws://{}/ws", ingress.local_address()),
        target_runtime_id: ingress.runtime_id(),
        source_runtime_id: &derive_local_runtime_id(USER, SIGNER).unwrap(),
        source_seed: USER,
        source_signer_id: SIGNER,
        identity: &encryption_identity(USER),
        io_timeout: Duration::from_secs(3),
        max_message_bytes: 32 * 1024 * 1024,
    })
    .unwrap();
    peer.set_delivery_ready(true).unwrap();
    for _ in 0..3 {
        writer.retry_publication().unwrap();
    }
    let (waiting, _) = writer.publisher.prior_outputs(&mut writer.store).unwrap();
    assert_eq!(waiting, [crate::decode_storage_payload(&left).unwrap()]);
    assert_eq!(writer.publisher.backlog().total_envelopes_published, 0);
    let second = frame_with_outputs(2, prev, vec![left, leg(2, "cd")]);
    writer.commit_one(second, vec![], None).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while writer.publisher.backlog().rows > 0 {
        assert!(Instant::now() < deadline, "pair never sent");
        writer.retry_publication().unwrap();
        std::thread::sleep(Duration::from_millis(1));
    }
    let envelope = peer.recv_envelope().unwrap();
    assert_eq!(envelope["sourceRuntimeHeight"], 2);
    assert_eq!(envelope["atomicCrossJurisdictionPair"], marker);
    assert_eq!(envelope["entityInputs"].as_array().unwrap().len(), 2);
    let backlog = writer.publisher.backlog();
    assert_eq!(
        (
            backlog.total_rows_published,
            backlog.total_envelopes_published
        ),
        (2, 1)
    );
    peer.close();
    drop(ingress);
    drop(writer);
    std::fs::remove_dir_all(path).unwrap();
}
