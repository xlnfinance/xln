//! Routes open and close while a watcher runs. It reads the reveals of the ones stored now.
use super::*;
use crate::canonical_value_from_tagged_json as canonical;
use crate::j_submit::{HashLadderRegistration, HashLadderWitness};
use crate::j_watcher::tests::FakeRpcServer;
use crate::processor::{EntityRouteTable, RuntimeDurableEnvelope, RuntimeSignerLabel};
use crate::storage::native::{NativeRuntimeStore, NativeStorageConfig};
use crate::transport::{DirectRuntimeIngressConfig, derive_local_runtime_id};
use serde_json::json;
use std::path::PathBuf;
use xln_rscore_entity_kernel::EntityCanonicalCollection;

const SEED: &str = "watched-routes";
const LABEL: &str = "runtime";
pub(super) const HOME_CHAIN: u64 = 31_337;

pub(super) fn repeat(byte: u8, length: usize) -> String {
    hex_text(&vec![byte; length])
}

pub(super) fn hex_text(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}

pub(super) fn stack(chain_id: u64) -> String {
    format!("stack:{chain_id}:{}", repeat(0x88, 20))
}

pub(super) fn directory(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!("xln-{SEED}-{name}-{}", std::process::id()))
}

/// One Entity on the home chain, a Runtime that knows these chains, and the routes of the Entity.
pub(super) fn processor(
    name: &str,
    chains: &[(u64, &str)],
    routes: impl FnOnce(&str) -> Vec<Value>,
) -> DurableRuntimeProcessor {
    let depository = repeat(0x88, 20);
    let entity_registry = repeat(0x12, 20);
    let mut replica = crate::machine::tests::replica(crate::RuntimeLimits::hlt()).unwrap();
    let key = replica.state.e_replicas.keys().next().unwrap().clone();
    let live = replica.e_replicas.get_mut(&key).unwrap();
    live.entity_consensus.state.authority.config.jurisdiction = Some(
        canonical(
            &json!({"name":"test", "chainId":HOME_CHAIN, "depositoryAddress":depository,
            "entityRegistryAddress":entity_registry}),
        )
        .unwrap(),
    );
    let rows = chains.iter().map(|(chain_id, endpoint)| {
        let name = format!("chain-{chain_id}");
        json!([name, {"chainId":chain_id, "rpcs":[endpoint], "name":name,
            "blockDelayMs":1, "lastBlockTimestamp":0, "mempool":[], "stateRoot":null,
            "position":{"x":0,"y":0,"z":0}, "entityRegistryDeploymentBlock":1,
            "contracts":{"depository":depository, "entityRegistry":entity_registry},
            "blockNumber":{"__xlnType":"BigInt", "value":"0"}, "watcherConfirmationDepth":0}])
    });
    let runtime_id = derive_local_runtime_id(SEED, LABEL).unwrap();
    replica.durable = RuntimeDurableEnvelope::decode(
        &json!({"runtimeId":runtime_id, "runtimeConfig":{"minFrameDelayMs":5}, "infrastructure":{},
            "jReplicas":rows.collect::<Vec<_>>()}),
        [0; 32],
    )
    .unwrap();
    let mut stored = EntityCanonicalCollection::empty();
    for route in routes(&hex_text(&key.entity_id)) {
        let order_id = route["orderId"].as_str().unwrap().to_string();
        stored.insert(order_id, canonical(&route).unwrap()).unwrap();
    }
    let state = replica.state.e_replicas.get_mut(&key).unwrap();
    state.entity.cross_jurisdiction_swaps = Some(stored);
    DurableRuntimeProcessor::new(
        replica,
        NativeRuntimeStore::open(directory(name), NativeStorageConfig::default()).unwrap(),
        EntityRouteTable::new([]).unwrap(),
        SEED,
        RuntimeSignerLabel::new(LABEL).unwrap(),
    )
    .unwrap()
}

pub(super) fn ingress() -> DirectRuntimeIngress {
    let address = "127.0.0.1:0".parse().unwrap();
    let config = DirectRuntimeIngressConfig::production(address, SEED, LABEL);
    DirectRuntimeIngress::bind(config).unwrap()
}

/// The ratio that this Runtime committed for a slot of the route.
pub(super) fn committed_ratio(
    service: &ResidentRuntimeService,
    order_id: &str,
    slot: &str,
) -> Option<u64> {
    let replica = service.processor.replica().unwrap();
    let state = replica.state.e_replicas.values().next().unwrap();
    let routes = state.entity.cross_jurisdiction_swaps.as_ref().unwrap();
    canonical_u64(canonical_field(routes.get(order_id).unwrap(), slot))
}

#[test]
fn a_running_watcher_reads_the_reveal_of_a_route_that_opened_after_it() {
    let server = FakeRpcServer::idle();
    let chains = [(HOME_CHAIN, server.endpoint.as_str())];
    let reveal = HashLadderRegistration {
        full_hash: [0x21; 32],
        partial_root: [0x22; 32],
        deadline: 7_261,
        witness: HashLadderWitness {
            fill_ratio: 0x1000,
            full_secret: [0; 32],
            reveals: [[1; 32], [2; 32], [3; 32], [4; 32]],
        },
    };
    let mut service = ResidentRuntimeService::new(
        processor("before", &chains, |_| Vec::new()),
        ingress(),
        Box::new(crate::CanonicalEntityInfraMaterializer::new()),
    )
    .unwrap();
    assert!(service.process_next(Duration::ZERO).unwrap().is_none());

    // A later frame committed the route. The watcher is the one that started without it.
    service.processor = processor("after", &chains, |hub| {
        vec![json!({"orderId":"order", "status":"resting",
            "source":{"jurisdiction":stack(HOME_CHAIN), "entityId":repeat(0xff, 32),
                "counterpartyEntityId":hub},
            "target":{"jurisdiction":stack(2), "entityId":repeat(0xf3, 32),
                "counterpartyEntityId":repeat(0xf4, 32)},
            "sourcePull":{"fullHash":repeat(0x21, 32), "partialRoot":repeat(0x22, 32),
                "deadline":reveal.deadline}})]
    });
    server.register(&[reveal]);
    let observed = (0..200).any(|_| {
        let report = service.process_next(Duration::from_millis(5));
        report.unwrap().is_some()
    });
    assert!(observed, "the watcher never read the reveal");
    let ratio = committed_ratio(&service, "order", "sourceRegistryFillRatio");
    assert_eq!(ratio, Some(0x1000));
    service.shutdown().unwrap();
    drop(service);
    for name in ["before", "after"] {
        std::fs::remove_dir_all(directory(name)).unwrap();
    }
}
