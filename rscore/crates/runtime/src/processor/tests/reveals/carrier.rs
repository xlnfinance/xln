//! The Runtime of a user copies the final Source ratio of a disputed swap to the Target chain.
//! TS: `cross-jurisdiction-reveal-carrier`.
use super::*;
use crate::canonical_value_from_tagged_json as canonical;
use crate::j_submit::{
    Eip1559Transaction, HashLadderRegistration, HashLadderWitness, JPreparedTransactionData,
    apply_j_prepared_transaction, unsigned_prepared_attempt,
};
use crate::j_watcher::tests::FakeRpcServer;
use crate::processor::{EntityRouteTable, RuntimeDurableEnvelope, RuntimeSignerLabel};
use crate::storage::native::{NativeRuntimeStore, NativeStorageConfig};
use crate::transport::{DirectRuntimeIngressConfig, derive_local_runtime_id};
use serde_json::json;
use sha3::{Digest, Keccak256};
use std::path::PathBuf;
use xln_rscore_engine::AccountEnvelope;
use xln_rscore_engine::cross_j_route::carry_after;
use xln_rscore_entity_kernel::{EntityCanonicalCollection, RevealCarry};

#[path = "watching.rs"]
mod watching;

const SEED: &str = "reveal-carrier";
const LABEL: &str = "runtime";
const HOME_CHAIN: u64 = 31_337;
const AWAY_CHAIN: u64 = 31_338;
const SLOW_CHAIN: u64 = 31_339;
const OPERATOR_KEY: [u8; 32] = [0x21; 32];
/// When the Target dispute started.
const STARTED: u64 = 1_900_000_000;
/// The last second in which the Source ratio may still change. After it the carrier copies.
const FINAL: u64 = carry_after(STARTED);

fn repeat(byte: u8, length: usize) -> String {
    hex_text(&vec![byte; length])
}

fn hex_text(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}

fn stack(chain_id: u64) -> String {
    format!("stack:{chain_id}:{}", repeat(0x88, 20))
}

fn directory(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!("xln-{SEED}-{name}-{}", std::process::id()))
}

/// What else a test puts into the committed Entity.
type Edit = fn(&mut crate::RuntimeEntityState, &mut crate::RuntimeEntityReplica);

/// One Entity on the home chain, a Runtime that knows three chains, and the routes that this frame
/// left. The Entity is the user of both of their legs, and its Account with the Hub is in dispute.
fn frame(
    name: &str,
    frame: usize,
    chains: [&FakeRpcServer; 3],
    routes: &[Value],
    disputed_at: Option<u64>,
    edit: Edit,
) -> DurableRuntimeProcessor {
    let depository = repeat(0x88, 20);
    let entity_registry = repeat(0x12, 20);
    let limits = crate::RuntimeLimits::hlt();
    let mut replica =
        crate::machine::tests::replica_with_account_setup(limits, Vec::new(), |mut seed| {
            let dispute = disputed_at.map(|start| {
                let dispute = canonical(&json!({"disputeStartTimestamp":start})).unwrap();
                ("activeDispute".to_string(), dispute)
            });
            let envelope = AccountEnvelope::new(dispute.into_iter().collect(), Vec::new());
            seed.replica.set_envelope(envelope.unwrap());
            seed
        })
        .unwrap();
    let key = replica.state.e_replicas.keys().next().unwrap().clone();
    let live = replica.e_replicas.get_mut(&key).unwrap();
    live.entity_consensus.state.authority.config.jurisdiction = Some(
        canonical(
            &json!({"name":"test", "chainId":HOME_CHAIN, "depositoryAddress":depository,
            "entityRegistryAddress":entity_registry}),
        )
        .unwrap(),
    );
    let ids = [HOME_CHAIN, AWAY_CHAIN, SLOW_CHAIN];
    let rows = ids.iter().zip(chains).map(|(chain_id, chain)| {
        let name = format!("chain-{chain_id}");
        json!([name, {"chainId":chain_id, "rpcs":[chain.endpoint], "name":name,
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
    let user = hex_text(&key.entity_id);
    for route in routes {
        let mut route = route.clone();
        route["source"]["entityId"] = json!(user);
        route["target"]["counterpartyEntityId"] = json!(user);
        let order_id = route["orderId"].as_str().unwrap().to_string();
        stored.insert(order_id, canonical(&route).unwrap()).unwrap();
    }
    let state = replica.state.e_replicas.get_mut(&key).unwrap();
    state.entity.cross_jurisdiction_swaps = Some(stored);
    edit(state, replica.e_replicas.get_mut(&key).unwrap());
    let directory = directory(&format!("{name}-{frame}"));
    DurableRuntimeProcessor::new(
        replica,
        NativeRuntimeStore::open(directory, NativeStorageConfig::default()).unwrap(),
        EntityRouteTable::new([]).unwrap(),
        SEED,
        RuntimeSignerLabel::new(LABEL).unwrap(),
    )
    .unwrap()
}

fn ingress() -> DirectRuntimeIngress {
    let address = "127.0.0.1:0".parse().unwrap();
    let config = DirectRuntimeIngressConfig::production(address, SEED, LABEL);
    DirectRuntimeIngress::bind(config).unwrap()
}

/// The ratio that this Runtime committed for a slot of the route.
fn committed_ratio(service: &ResidentRuntimeService, order_id: &str, slot: &str) -> Option<u64> {
    let replica = service.processor.replica().unwrap();
    let state = replica.state.e_replicas.values().next().unwrap();
    let routes = state.entity.cross_jurisdiction_swaps.as_ref().unwrap();
    canonical_u64(canonical_field(routes.get(order_id).unwrap(), slot))
}

/// The user of both legs of every swap here, at home on the Target chain.
struct User {
    name: &'static str,
    /// What the last committed frame left, and how many there were.
    routes: Vec<Value>,
    frames: usize,
    disputed_at: Option<u64>,
    edit: Edit,
    source: FakeRpcServer,
    slow: FakeRpcServer,
    target: FakeRpcServer,
    service: ResidentRuntimeService,
}

fn swap(name: &str, source_chain: u64) -> RevealCarry {
    RevealCarry {
        full_hash: Keccak256::digest(name).into(),
        partial_root: Keccak256::digest(format!("{name}-root")).into(),
        source: stack(source_chain),
        target: stack(HOME_CHAIN),
    }
}

/// What the Source Hub registers to take this part of the order.
fn reveal(order: &RevealCarry, fill_ratio: u16) -> HashLadderRegistration {
    let digit = |digit: u8| Keccak256::digest([&[digit], &fill_ratio.to_be_bytes()[..]].concat());
    HashLadderRegistration {
        full_hash: order.full_hash,
        partial_root: order.partial_root,
        witness: HashLadderWitness {
            fill_ratio,
            full_secret: [0; 32],
            reveals: [0, 1, 2, 3].map(|index| digit(index).into()),
        },
    }
}

fn order_id(order: &RevealCarry) -> String {
    hex_text(&order.full_hash)
}

fn route(order: &RevealCarry, fields: Value) -> Value {
    let pull = json!({"fullHash":hex_text(&order.full_hash),
        "partialRoot":hex_text(&order.partial_root)});
    let mut route = json!({"orderId":order_id(order), "status":"resting",
        "source":{"jurisdiction":order.source, "counterpartyEntityId":repeat(0xf1, 32)},
        "target":{"jurisdiction":order.target, "entityId":repeat(0xff, 32)},
        "sourcePull":pull, "targetPull":pull});
    for (name, value) in fields.as_object().unwrap() {
        route[name] = value.clone();
    }
    route
}

fn wire(chain_id: u64, nonce: u64, key: &[u8; 32]) -> RuntimeTx {
    let transaction = Eip1559Transaction {
        chain_id,
        nonce,
        max_priority_fee_per_gas: 1.into(),
        max_fee_per_gas: 10.into(),
        gas_limit: 100_000.into(),
        to: [0x88; 20],
        value: 0.into(),
        data: Vec::new(),
    };
    RuntimeTx::RecordJPreparedTransaction(JPreparedTransactionData {
        jurisdiction_name: "another name of the chain".into(),
        attempt_id: "batch".into(),
        raw_transaction: hex_text(&transaction.sign(key).unwrap().raw),
        fee_authorization: None,
    })
}

impl User {
    fn new(name: &'static str) -> Self {
        let source = FakeRpcServer::on_chain(AWAY_CHAIN);
        let slow = FakeRpcServer::on_chain(SLOW_CHAIN);
        let target = FakeRpcServer::on_chain(HOME_CHAIN);
        let (routes, frames, disputed_at) = (Vec::new(), 0, Some(STARTED));
        let chains = [&target, &source, &slow];
        let edit: Edit = |_, _| {};
        let service = start(frame(name, frames, chains, &routes, disputed_at, edit));
        Self {
            name,
            routes,
            frames,
            disputed_at,
            edit,
            source,
            slow,
            target,
            service,
        }
    }

    fn next_frame(&mut self) -> DurableRuntimeProcessor {
        self.frames += 1;
        let chains = [&self.target, &self.source, &self.slow];
        frame(
            self.name,
            self.frames,
            chains,
            &self.routes,
            self.disputed_at,
            self.edit,
        )
    }

    /// The next committed frame leaves these routes.
    fn store(&mut self, routes: &[(&RevealCarry, Value)]) {
        let routes = routes
            .iter()
            .map(|(order, fields)| route(order, fields.clone()));
        self.routes = routes.collect();
        self.service.processor = self.next_frame();
    }

    /// Another process with the same committed state and nothing else.
    fn restart(&mut self) {
        self.service = start(self.next_frame());
    }

    /// One pass of the carrier with everything it finds.
    fn carry(&mut self, now_seconds: u64) {
        self.turn(now_seconds);
        while !self.service.reveal_carrier.is_idle() {
            self.turn(now_seconds);
        }
    }

    fn turn(&mut self, now_seconds: u64) {
        self.service.carry_reveals(now_seconds * 1_000).unwrap();
        std::thread::sleep(Duration::from_millis(1));
    }

    /// The ratio that the second chain pays this swap by, proven by the witness of that ratio.
    fn paid(&self, order: &RevealCarry) -> Option<u16> {
        let witness = self.target.highest_reveal(order.ladder_hash())?;
        assert_eq!(witness, reveal(order, witness.fill_ratio).witness);
        Some(witness.fill_ratio)
    }

    fn requests(&self) -> usize {
        self.source.requests() + self.slow.requests() + self.target.requests()
    }

    fn close(mut self) {
        self.service.shutdown().unwrap();
        drop(self.service);
        for frame in 0..=self.frames {
            std::fs::remove_dir_all(directory(&format!("{}-{frame}", self.name))).unwrap();
        }
    }
}

fn start(processor: DurableRuntimeProcessor) -> ResidentRuntimeService {
    let materializer = Box::new(crate::CanonicalEntityInfraMaterializer::new());
    ResidentRuntimeService::new_with_j_submit_key(processor, ingress(), materializer, OPERATOR_KEY)
        .unwrap()
}

#[test]
fn the_final_ratio_is_copied_once_and_nothing_is_paid_before_it() {
    let mut user = User::new("final");
    let order = swap("swap", AWAY_CHAIN);
    user.source.register(&[reveal(&order, 1)]);
    user.store(&[(&order, json!({}))]);
    let looked = user.requests();
    for ratio in 0x1000..0x1000 + 300 {
        user.source.register(&[reveal(&order, ratio)]);
    }
    // The Hub may still raise its ratio, and the next look is due after the last of these times.
    for now in [FINAL, FINAL + 4] {
        user.carry(now);
        assert_eq!(user.requests(), looked);
    }
    user.carry(FINAL + 5);
    assert_eq!(user.paid(&order), Some(0x1000 + 299));
    assert_eq!(user.target.transactions(), 1);
    // A swap that was tried rests for half a minute, whatever came of it.
    let looked = user.requests();
    user.carry(FINAL + 34);
    assert_eq!(user.requests(), looked);
    user.carry(FINAL + 39);
    assert!(user.requests() > looked);
    assert_eq!(user.target.transactions(), 1);
    user.close();
}

#[test]
fn a_low_reveal_that_the_hub_carries_first_does_not_delay_the_real_one() {
    let mut user = User::new("stranger");
    let order = swap("swap", AWAY_CHAIN);
    user.target.register(&[reveal(&order, 1)]);
    // Both steps of the hub are in one block.
    user.source
        .register(&[reveal(&order, 0x8000), reveal(&order, 0x8421)]);
    user.store(&[(&order, json!({"targetRegistryFillRatio":1}))]);
    user.carry(FINAL + 1);
    assert_eq!(user.paid(&order), Some(0x8421));
    user.close();
}

#[test]
fn nothing_has_to_be_remembered_after_a_restart_or_a_reorganization() {
    let mut user = User::new("restart");
    let order = swap("swap", AWAY_CHAIN);
    user.source.register(&[reveal(&order, 0x4321)]);
    user.store(&[(&order, json!({}))]);
    user.carry(FINAL + 1);
    assert_eq!(user.paid(&order), Some(0x4321));
    user.restart();
    user.carry(FINAL + 1);
    assert_eq!(user.target.transactions(), 1);
    for minutes in 1..=2 {
        user.target.reorganize();
        assert_eq!(user.paid(&order), None);
        user.carry(FINAL + 1 + minutes * 60);
        assert_eq!(user.paid(&order), Some(0x4321));
        assert_eq!(user.target.transactions(), 1);
        user.restart();
    }
    user.close();
}

#[test]
fn a_chain_that_is_silent_or_unknown_holds_up_only_its_own_orders() {
    let mut user = User::new("silent");
    let [stuck, quick] = [("stuck", SLOW_CHAIN), ("quick", AWAY_CHAIN)]
        .map(|(name, source_chain)| swap(name, source_chain));
    let unknown = swap("unknown", 4_040);
    user.slow.register(&[reveal(&stuck, 0x7000)]);
    user.source.register(&[reveal(&quick, 0x7000)]);
    user.store(&[&stuck, &unknown, &quick].map(|order| (order, json!({}))));
    user.slow.silence(true);
    let started = Instant::now();
    while user.paid(&quick).is_none() {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "the quick order waits"
        );
        user.turn(FINAL + 1);
    }
    assert!(!user.service.reveal_carrier.is_idle());
    assert_eq!(user.paid(&stuck), None);
    user.slow.silence(false);
    user.carry(FINAL + 60);
    assert_eq!(user.paid(&stuck), Some(0x7000));
    assert_eq!(user.target.transactions(), 2);
    user.close();
}

#[test]
fn a_node_that_never_answers_holds_its_caller_only_for_the_timeout() {
    let node = FakeRpcServer::on_chain(SLOW_CHAIN);
    node.silence(true);
    let endpoint = node.endpoint.as_str();
    let rpc = HttpJsonRpc::with_timeout(endpoint, Duration::from_millis(50)).unwrap();
    let started = Instant::now();
    assert!(rpc.call("eth_chainId", json!([])).is_err());
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn two_routes_on_one_slot_are_one_order() {
    let mut user = User::new("twins");
    let order = swap("swap", AWAY_CHAIN);
    user.source.register(&[reveal(&order, 0x0fff)]);
    user.store(&[(&order, json!({})), (&order, json!({"orderId":"twin"}))]);
    user.carry(FINAL + 1);
    assert_eq!(user.paid(&order), Some(0x0fff));
    assert_eq!(user.target.transactions(), 1);
    user.close();
}

#[test]
fn a_swap_that_is_over_or_not_disputed_is_not_even_looked_up() {
    let mut user = User::new("over");
    let order = swap("swap", AWAY_CHAIN);
    user.source.register(&[reveal(&order, u16::MAX)]);
    let looked = user.requests();
    for (status, minutes) in [("settled", 1), ("cancelled", 2)] {
        user.store(&[(&order, json!({"status":status}))]);
        user.carry(FINAL + minutes * 60);
    }
    // Without a dispute the two Pulls close with one signature each, and no chain is involved.
    user.disputed_at = None;
    user.store(&[(&order, json!({}))]);
    user.carry(FINAL + 180);
    user.disputed_at = Some(STARTED);
    user.store(&[(&order, json!({}))]);
    // Nor does anything happen without a key that could pay.
    user.service.j_submit_operator_key = None;
    user.carry(FINAL + 240);
    assert_eq!(user.requests(), looked);
    user.service.j_submit_operator_key = Some(OPERATOR_KEY);
    user.carry(FINAL + 300);
    assert_eq!(user.paid(&order), Some(u16::MAX));
    user.close();
}

#[test]
fn a_transaction_that_waits_for_a_block_is_not_paid_for_again() {
    let mut user = User::new("pending");
    let order = swap("swap", AWAY_CHAIN);
    user.source.register(&[reveal(&order, 0x4321)]);
    user.store(&[(&order, json!({}))]);
    user.target.hold_blocks();
    for minutes in 0..3 {
        user.carry(FINAL + 1 + minutes * 60);
        assert_eq!((user.paid(&order), user.target.transactions()), (None, 1));
    }
    user.target.release_blocks();
    user.carry(FINAL + 200);
    assert_eq!(
        (user.paid(&order), user.target.transactions()),
        (Some(0x4321), 1)
    );
    user.close();
}

#[test]
fn a_signed_batch_goes_before_a_reveal() {
    let mut user = User::new("nonce");
    let order = swap("swap", AWAY_CHAIN);
    user.source.register(&[reveal(&order, 0x4321)]);
    user.store(&[(&order, json!({}))]);
    // It is signed, and the frame that records it did not come yet.
    user.service
        .pending_runtime_txs
        .push_back(wire(HOME_CHAIN, 0, &OPERATOR_KEY));
    user.carry(FINAL + 1);
    assert_eq!(user.target.transactions(), 0);

    let batch = user.service.pending_runtime_txs.front();
    let Some(RuntimeTx::RecordJPreparedTransaction(batch)) = batch else {
        panic!("the batch is still queued");
    };
    let rpc = HttpJsonRpc::new(user.target.endpoint.as_str()).unwrap();
    rpc.call("eth_sendRawTransaction", json!([batch.raw_transaction]))
        .unwrap();
    user.carry(FINAL + 100);
    assert_eq!(
        (user.paid(&order), user.target.transactions()),
        (Some(0x4321), 2)
    );
    user.close();
}

#[test]
fn a_payer_owns_the_nonces_of_its_queued_and_recorded_batches_on_one_chain() {
    let (mut replica, attempt, _, recorded, key) = unsigned_prepared_attempt();
    let row = &mut replica.durable.j_replicas_mut()[0][1];
    row["rpcs"] = json!(["http://127.0.0.1:1"]);
    row["contracts"]["entityRegistry"] = json!(repeat(0x23, 20));
    let (rpc, config, _) = live_submit_context(&replica, "SimNet", key).unwrap();
    let raw = hex_text(&recorded.sign(&key).unwrap().raw);
    let submitter = JSubmitter::new(&rpc, config).unwrap();
    let recorded = submitter
        .prepared_record("SimNet", &attempt.attempt_id, raw, None)
        .unwrap();
    apply_j_prepared_transaction(&mut replica, &recorded).unwrap();

    let queue = [
        wire(HOME_CHAIN, 9, &key),
        wire(AWAY_CHAIN, 11, &key),
        wire(HOME_CHAIN, 13, &OPERATOR_KEY),
    ];
    let owned = |chain_id, key| signed_nonces(&replica, &queue, chain_id, key).unwrap();
    assert_eq!(owned(HOME_CHAIN, &key), [7, 9].into());
    assert_eq!(owned(AWAY_CHAIN, &key), [11].into());
    assert_eq!(owned(HOME_CHAIN, &OPERATOR_KEY), [13].into());
}

#[test]
fn a_running_runtime_carries_without_being_asked() {
    let mut user = User::new("running");
    let order = swap("swap", AWAY_CHAIN);
    let window = carry_after(0);
    user.disputed_at = Some(wall_clock_ms().unwrap() / 1_000 - window - 60);
    user.source.register(&[reveal(&order, 0x0abc)]);
    user.store(&[(&order, json!({}))]);
    let started = Instant::now();
    let slot = "targetRegistryFillRatio";
    while committed_ratio(&user.service, &order_id(&order), slot) != Some(0x0abc) {
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "nobody carried the reveal"
        );
        user.service.process_next(Duration::from_millis(5)).unwrap();
    }
    assert_eq!(
        (user.paid(&order), user.target.transactions()),
        (Some(0x0abc), 1)
    );
    user.close();
}
