//! Exercise snapshot replacement across actual fsyncs and authenticated socket writes.
//! Hold a reactor result until the next HEAD is installed to control completion order.

use super::*;
use crate::storage::native::{
    CanonicalRuntimeFrameDraft, EntityContextPayloadRows, NativeStorageConfig,
    build_runtime_frame_commit, reset_runtime_frame_validation_count,
    runtime_frame_validation_count,
};
use crate::transport::{DirectRuntimeIngress, DirectRuntimeIngressConfig, msgpack::encode_framed};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};

const HUB: &str = "snapshot-hub";
const A: &str = "snapshot-peer-a";
const B: &str = "snapshot-peer-b";
const TIMEOUT: Duration = Duration::from_secs(5);
const WIRE_LIMIT: usize = 8 * 1024;

fn row(peer: &str, height: u64, message: &str) -> Value {
    json!({
        "runtimeId": derive_local_runtime_id(peer, "1").unwrap(),
        "entityId": format!("0x{}", "ff".repeat(32)),
        "signerId": format!("0x{}", "66".repeat(20)),
        "entityTxs": [{"type":"chat","data":{"from":"1","message":message}}],
        "sourceRuntimeFrame": {"height":height,"timestamp":height * 100},
    })
}

fn bytes(rows: &[Value]) -> usize {
    rows.iter().map(|r| encode_framed(r).unwrap().len()).sum()
}

struct Scratch(std::path::PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Hub {
    publisher: DirectOutboxPublisher,
    ingress: DirectRuntimeIngress,
    store: NativeRuntimeStore,
    previous: [u8; 32],
    scratch: Scratch,
}

impl Hub {
    fn new(max_rows: usize, max_bytes: usize) -> Self {
        static SERIAL: AtomicU64 = AtomicU64::new(0);
        let scratch = Scratch(std::env::temp_dir().join(format!(
            "xln-snapshot-{}-{}",
            std::process::id(),
            SERIAL.fetch_add(1, Ordering::Relaxed)
        )));
        std::fs::create_dir(&scratch.0).unwrap();
        let store = NativeRuntimeStore::open(scratch.0.join("wal"), NativeStorageConfig::default())
            .unwrap();
        let mut config =
            DirectRuntimeIngressConfig::production("127.0.0.1:0".parse().unwrap(), HUB, "1");
        config.max_message_bytes = WIRE_LIMIT;
        let ingress = DirectRuntimeIngress::bind(config).unwrap();
        let mut config =
            DirectOutboxPublisherConfig::production(HUB, "1", DirectRouteTable::default());
        config.max_queue_rows = max_rows;
        config.max_envelope_rows = 1;
        config.max_queue_bytes = max_bytes;
        let mut publisher = DirectOutboxPublisher::new(config).unwrap();
        publisher.attach_inbound_sessions(ingress.sessions());
        ingress.set_delivery_ready(true).unwrap();
        Self {
            publisher,
            ingress,
            store,
            previous: [0; 32],
            scratch,
        }
    }

    fn connect(&self, seed: &str) -> DirectSession {
        let id = derive_local_runtime_id(seed, "1").unwrap();
        let mut peer = DirectSession::connect(SessionConfig {
            url: &format!("ws://{}/ws", self.ingress.local_address()),
            target_runtime_id: self.ingress.runtime_id(),
            source_runtime_id: &id,
            source_seed: seed,
            source_signer_id: "1",
            identity: &encryption_identity(seed),
            io_timeout: TIMEOUT,
            max_message_bytes: WIRE_LIMIT,
        })
        .unwrap();
        peer.set_delivery_ready(true).unwrap();
        let deadline = Instant::now() + TIMEOUT;
        while !self.ingress.sessions().can_deliver(&id).unwrap() {
            assert!(Instant::now() < deadline, "peer {seed} never became ready");
            std::thread::sleep(Duration::from_millis(1));
        }
        peer
    }

    fn install(&mut self, rows: &[Value], dispatch: bool) {
        self.previous = append(&mut self.store, self.previous, rows);
        let head = self.store.durable_outbox_for_resend().unwrap().unwrap();
        self.publisher
            .install_snapshot(&mut self.store, &head, dispatch)
            .unwrap();
    }

    fn hold(&self, seed: &str) -> OutboundCompletion {
        let completed = self
            .publisher
            .inbound_completion_rx
            .recv_timeout(TIMEOUT)
            .unwrap();
        assert_eq!(
            completed.envelope.target_runtime_id,
            derive_local_runtime_id(seed, "1").unwrap()
        );
        completed
    }

    fn release(&self, completed: OutboundCompletion) {
        self.publisher
            .inbound_completion_tx
            .try_send(completed)
            .unwrap();
    }

    fn assert_retained(&mut self, rows: &[Value]) {
        let (retained, _) = self.publisher.prior_outputs(&mut self.store).unwrap();
        assert_eq!(retained, rows);
        let backlog = self.publisher.backlog();
        assert_eq!((backlog.rows, backlog.bytes), (rows.len(), bytes(rows)));
    }

    fn drain(&mut self, expected: usize) {
        let deadline = Instant::now() + TIMEOUT;
        while self.publisher.backlog().rows != 0 {
            assert!(Instant::now() < deadline, "{:?}", self.publisher.backlog());
            self.publisher.retry_snapshot(&mut self.store).unwrap();
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(
            self.publisher.backlog(),
            PublicationBacklog {
                total_rows_published: expected,
                total_envelopes_published: expected,
                ..Default::default()
            }
        );
    }
}

fn append(store: &mut NativeRuntimeStore, previous: [u8; 32], rows: &[Value]) -> [u8; 32] {
    let height = store.latest_height() + 1;
    let frame = build_runtime_frame_commit(
        CanonicalRuntimeFrameDraft {
            height,
            timestamp: height * 100,
            prev_frame_hash: previous,
            replica_meta_digest: [0x11; 32],
            runtime_component_digests: vec![],
            materialized_state: false,
            canonical_state: None,
            runtime_input: json!({"runtimeTxs":[], "entityInputs":[]}),
            runtime_machine_root: None,
            account_authority_checkpoints: vec![],
            touched_entities: vec![],
            touched_accounts: vec![],
            touched_book_entities: vec![],
        },
        EntityContextPayloadRows::empty(),
        rows.iter().map(|row| encode_framed(row).unwrap()).collect(),
        None,
    )
    .unwrap();
    store.append_frame(frame.commit).unwrap();
    frame.frame_hash
}

fn receive(peer: &mut DirectSession, height: u64, message: &str) {
    let envelope = peer.recv_envelope().unwrap();
    assert_eq!(envelope["sourceRuntimeHeight"], height);
    assert_eq!(envelope["sourceRuntimeTimestamp"], height * 100);
    assert_eq!(
        envelope["entityInputs"][0]["entityTxs"][0]["data"]["message"],
        message
    );
}

#[test]
fn busy_b_cannot_block_a_or_let_b2_overtake_b1() {
    let mut hub = Hub::new(2, 1 << 20);
    let mut b = hub.connect(B);
    let mut a = hub.connect(A);
    let head = [row(B, 1, "B1"), row(B, 2, "B2"), row(A, 2, "A1")];
    hub.install(&head[..1], true);
    let first = hub.hold(B);
    assert!(first.result.is_ok());
    receive(&mut b, 1, "B1");

    hub.install(&head, true);
    let online = hub.hold(A);
    assert!(online.result.is_ok());
    receive(&mut a, 2, "A1");
    hub.assert_retained(&head);
    hub.release(online);
    hub.assert_retained(&head[..2]);
    hub.release(first);
    hub.drain(3);
    receive(&mut b, 2, "B2");
}

#[test]
fn blocked_retries_skip_head_validation_until_rows_and_bytes_fit() {
    let head = [row(B, 1, "B1"), row(A, 2, "A1")];
    for (rows, budget) in [(1, bytes(&head)), (2, bytes(&head) - 1)] {
        let mut hub = Hub::new(rows, budget);
        let mut b = hub.connect(B);
        let mut a = hub.connect(A);
        hub.install(&head[..1], true);
        let first = hub.hold(B);
        assert!(first.result.is_ok());
        receive(&mut b, 1, "B1");
        hub.install(&head, true);
        reset_runtime_frame_validation_count();
        for _ in 0..4 {
            hub.publisher.retry_snapshot(&mut hub.store).unwrap();
        }
        assert_eq!(
            runtime_frame_validation_count(),
            0,
            "rows={rows}, bytes={budget}"
        );
        hub.release(first);
        hub.drain(2);
        receive(&mut a, 2, "A1");
    }
}

#[test]
fn retry_identity_error_keeps_the_original_rows_and_their_order() {
    let mut hub = Hub::new(1, 1 << 20);
    let head = [row(B, 1, "B1"), row(A, 1, "A1")];
    hub.install(&head, false);
    let mut a = hub.connect(A);
    // Both stores have a valid, fsynced h1. Only the original matches the parked work.
    let mut other =
        NativeRuntimeStore::open(hub.scratch.0.join("other"), NativeStorageConfig::default())
            .unwrap();
    append(&mut other, [0; 32], &[head[0].clone(), row(A, 1, "A2")]);
    assert!(matches!(
        hub.publisher.retry_snapshot(&mut other),
        Err(RuntimeTransportError::Config("deferred-outbox-identity"))
    ));
    hub.assert_retained(&head);
    assert_eq!(hub.publisher.backlog().targets, 2);
    let mut b = hub.connect(B);
    hub.drain(2);
    receive(&mut a, 1, "A1");
    receive(&mut b, 1, "B1");
}

#[test]
fn late_write_failure_rebinds_only_matching_durable_bytes() {
    for replace in [false, true] {
        let mut hub = Hub::new(2, 1 << 20);
        let _peer = hub.connect(B);
        // A real reactor error: the WAL row fits, its encrypted frame exceeds the socket limit.
        let original = row(B, 1, &"x".repeat(2 * WIRE_LIMIT));
        hub.install(std::slice::from_ref(&original), true);
        let failed = hub.hold(B);
        assert!(matches!(
            &failed.result,
            Err(RuntimeTransportError::Inbound(reason)) if reason.contains("RRS_TRANSPORT_MESSAGE_BYTES")
        ));
        let mut head = [row(A, 2, "A1"), original];
        if replace {
            // Routing projects only height and timestamp. The wire envelope stays identical.
            head[1]["sourceRuntimeFrame"]["frameHash"] = json!(format!("0x{}", "11".repeat(32)));
            assert_ne!(bytes(&head[1..]), failed.envelope.durable_bytes);
        }
        hub.install(&head, false);
        hub.release(failed);
        hub.assert_retained(&head);
        let backlog = hub.publisher.backlog();
        assert_eq!(backlog.total_rows_published, 0);
        assert_eq!(
            backlog
                .failures
                .contains_key(&derive_local_runtime_id(B, "1").unwrap()),
            !replace
        );
    }
}

#[test]
fn completing_one_write_releases_its_following_resident_envelope() {
    let mut hub = Hub::new(2, 1 << 20);
    let mut b = hub.connect(B);
    let head = [row(B, 1, "B1"), row(B, 2, "B2")];
    hub.install(&head[..1], true);
    let first = hub.hold(B);
    assert!(first.result.is_ok());
    receive(&mut b, 1, "B1");
    hub.install(&head, true);
    hub.release(first);
    hub.drain(2);
    receive(&mut b, 2, "B2");
}

#[test]
fn ready_peer_passes_a_connected_peer_in_backoff() {
    let mut hub = Hub::new(1, 1 << 20);
    let _b = hub.connect(B);
    let mut a = hub.connect(A);
    let head = [row(B, 1, &"x".repeat(2 * WIRE_LIMIT)), row(A, 1, "A1")];
    hub.install(&head, true);
    let first = hub.hold(B);
    assert!(first.result.is_err());
    hub.release(first);
    hub.publisher.retry_snapshot(&mut hub.store).unwrap();
    let next = hub.hold(A);
    assert!(next.result.is_ok());
    receive(&mut a, 1, "A1");
    hub.release(next);
    hub.assert_retained(&head[..1]);
}

#[test]
fn same_size_replacement_cannot_be_retired_by_an_older_completion() {
    let mut hub = Hub::new(2, 1 << 20);
    let mut b = hub.connect(B);
    let mut old = row(B, 1, "first");
    old["sourceRuntimeFrame"]["frameHash"] = json!(format!("0x{}", "11".repeat(32)));
    let mut new = old.clone();
    new["sourceRuntimeFrame"]["frameHash"] = json!(format!("0x{}", "22".repeat(32)));
    assert_eq!(
        bytes(std::slice::from_ref(&old)),
        bytes(std::slice::from_ref(&new))
    );
    hub.install(&[old], true);
    let first = hub.hold(B);
    assert!(first.result.is_ok());
    receive(&mut b, 1, "first");
    hub.install(std::slice::from_ref(&new), false);
    hub.release(first);
    hub.assert_retained(&[new]);
}

#[test]
fn a_held_leg_must_still_fit_in_a_future_pair() {
    let mut half = row(B, 1, "left");
    half["atomicCrossJurisdictionPair"] = json!({"phase":"proposal","pairKey":"order:1"});
    let rows = [encode_framed(&half).unwrap()];
    let size = rows[0].len();
    for (budget_rows, budget_bytes) in [(1, 2 * size), (2, size - 1)] {
        let mut hub = Hub::new(budget_rows, budget_bytes);
        hub.publisher.config.max_envelope_rows = budget_rows;
        assert!(hub.publisher.prepare_rows(&rows, None).is_err());
    }
}
