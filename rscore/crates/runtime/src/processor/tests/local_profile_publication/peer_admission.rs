//! Real signed hello, private Account, recovered WAL destination and route changes.
use super::*;
use crate::signed_profile::{ProfileTransportIdentity, signed_entity_profile};
use crate::transport::RuntimeTransportError;
use std::time::{Duration, Instant};

const RETURNING: &str = "ingress-returning";
const MOVED: &str = "ingress-moved";
const OTHER: &str = "ingress-route-only";

fn runtime(seed: &str) -> String {
    derive_local_runtime_id(seed, SOURCE_SIGNER).unwrap()
}

fn dial(
    ingress: &DirectRuntimeIngress,
    seed: &str,
) -> Result<DirectSession, RuntimeTransportError> {
    DirectSession::connect(SessionConfig {
        url: &format!("ws://{}/ws", ingress.local_address()),
        target_runtime_id: ingress.runtime_id(),
        source_runtime_id: &runtime(seed),
        source_seed: seed,
        source_signer_id: SOURCE_SIGNER,
        identity: &encryption_identity(seed),
        io_timeout: Duration::from_secs(3),
        max_message_bytes: 32 * 1024 * 1024,
    })
}

fn busy(ingress: &DirectRuntimeIngress, seed: &str) {
    assert!(
        matches!(dial(ingress, seed), Err(RuntimeTransportError::Handshake(message))
        if message.contains("hub-busy"))
    );
}

fn until(done: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while !done() {
        assert!(Instant::now() < deadline, "ingress deadline");
        std::thread::yield_now();
    }
}

#[test]
fn pressure_requires_both_current_route_and_local_account_after_cold_restart() {
    let directory = path();
    let peer_seed = hex(&[0x7b; 32]);
    let peer_id = signing_entity_id(&peer_seed);
    let open = || NativeRuntimeStore::open(&directory, NativeStorageConfig::default()).unwrap();
    let signer = || RuntimeSignerLabel::new(SOURCE_SIGNER).unwrap();
    {
        let replica = processor_replica_with_peer(ENTITY_SEED, SOURCE_SEED, peer_id.clone());
        let payment = direct_payment_input(&replica);
        let routes = EntityRouteTable::new([EntityRoute {
            target_entity_id: peer_id.as_hex(),
            target_runtime_id: runtime(RETURNING),
            target_signer_id: hex(&derive_signer_address(&peer_seed, ENTITY_KEY_LABEL).unwrap()),
            websocket_url: None,
        }])
        .unwrap();
        let mut processor =
            DurableRuntimeProcessor::new(replica, open(), routes, SOURCE_SEED, signer()).unwrap();
        let mut transport = attached_test_ingress(&mut processor, SOURCE_SEED, SOURCE_SIGNER);
        processor.process(payment).unwrap();
        assert_eq!(processor.read_durable_frame(1).unwrap().outputs.len(), 1);
        transport.shutdown().unwrap();
    }
    let mut store = open();
    let sources = crate::restore::load_native_restore_sources(&mut store).unwrap();
    let replica = restore_checkpoint(sources.checkpoint, SOURCE_SEED, ENTITY_SEED);
    let key = entity_key(&replica);
    let owner = hex(&key.entity_id);
    // Only the unrelated route is pinned on restart. The returning peer has
    // no public Account or signed announcement to rebuild the binding from.
    let routes = EntityRouteTable::new([EntityRoute {
        target_entity_id: hex(&[0xdd; 32]),
        target_runtime_id: runtime(OTHER),
        target_signer_id: hex(&[0x66; 20]),
        websocket_url: None,
    }])
    .unwrap();
    let mut processor =
        DurableRuntimeProcessor::new(replica, store, routes, SOURCE_SEED, signer()).unwrap();
    let mut config = DirectRuntimeIngressConfig::production(
        "127.0.0.1:0".parse().unwrap(),
        SOURCE_SEED,
        SOURCE_SIGNER,
    );
    config.queue_capacity = 1;
    let mut ingress = DirectRuntimeIngress::bind(config).unwrap();
    ingress.set_delivery_ready(true).unwrap();
    let mut sender = dial(&ingress, "ingress-sender").unwrap();
    let sender_id = runtime("ingress-sender");
    assert!(sender.send_envelope(&OutboundEnvelope {
        target_runtime_id: ingress.runtime_id().into(),
        source_height: 1, source_timestamp: 123, entity_id: Some(owner.clone()), transaction_count: 1,
        value: json!({
            "sourceRuntimeId": sender_id, "sourceRuntimeHeight": 1, "sourceRuntimeTimestamp": 123,
            "entityInputs": [{"runtimeId": ingress.runtime_id(), "entityId": owner,
                "signerId": key.signer_id, "entityTxs": refused_ack(&owner)}],
        }),
        row_positions: vec![0], durable_digest: [0;32], row_count: 1, durable_bytes: 1,
    }).unwrap());
    until(|| ingress.metrics().pending_batches == 1);
    processor
        .configure_local_profiles(
            ProfileTransportIdentity {
                runtime_id: ingress.runtime_id().into(),
                runtime_encryption_public_key: ingress.encryption_public_key(),
                ws_url: format!("ws://{}/ws", ingress.local_address()),
            },
            BTreeMap::new(),
            ingress.sessions(),
        )
        .unwrap();
    busy(&ingress, OTHER);
    busy(&ingress, MOVED);
    dial(&ingress, RETURNING)
        .expect("private Account and recovered route")
        .close();
    until(|| !ingress.has_open_session(&runtime(RETURNING)).unwrap());

    let mut peer = processor_replica_with_peer(&peer_seed, MOVED, signing_entity_id(ENTITY_SEED));
    let peer_key = entity_key(&peer);
    peer.state
        .e_replicas
        .get_mut(&peer_key)
        .unwrap()
        .entity
        .profile
        .name = "Returning peer".into();
    let announce = |seed: &str, clock| {
        signed_entity_profile(
            entity_state(&peer),
            &peer.e_replicas[&peer_key],
            clock,
            &ProfileTransportIdentity {
                runtime_id: runtime(seed),
                runtime_encryption_public_key: hex(&[0x44; 32]),
                ws_url: "ws://127.0.0.1:8080/ws".into(),
            },
            1,
            &BigInt::from(0),
            vec![],
        )
        .unwrap()
    };
    processor
        .admit_authenticated_profile(&runtime(MOVED), &announce(MOVED, 200))
        .unwrap();
    processor
        .admit_authenticated_profile(&runtime(RETURNING), &announce(RETURNING, 199))
        .unwrap();
    busy(&ingress, RETURNING);
    dial(&ingress, MOVED)
        .expect("new route wins over stale profile")
        .close();
    until(|| !ingress.has_open_session(&runtime(MOVED)).unwrap());

    // Replace the owner's membership root with a real forest containing a
    // different peer. Even the verified route no longer qualifies.
    let changed = processor_replica();
    assert_eq!(entity_key(&changed), key);
    ingress
        .sessions()
        .update_account_roots(vec![(
            key,
            entity_state(&changed).entity.known_accounts.clone(),
        )])
        .unwrap();
    busy(&ingress, MOVED);
    assert_eq!(
        ingress
            .recv_timeout(Duration::from_secs(1))
            .unwrap()
            .unwrap()
            .peer_runtime_id,
        sender_id
    );
    dial(&ingress, OTHER)
        .expect("new connections resume after drain")
        .close();
    assert_eq!(ingress.metrics().queue_rejections, 0);
    assert_eq!(processor.replica().unwrap().state.height, 1);
    sender.close();
    ingress.shutdown().unwrap();
    drop(processor);
    std::fs::remove_dir_all(directory).unwrap();
}
