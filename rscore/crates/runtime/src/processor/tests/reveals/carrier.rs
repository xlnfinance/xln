//! The Runtime of a user copies the final Source ratio of a disputed swap to the Target chain.
//! TS: `cross-jurisdiction-reveal-carrier`.
use super::*;
use crate::canonical_value_from_tagged_json as canonical;
use crate::j_submit::{
    Eip1559Transaction, FinalDisputeProof, HashLadderRegistration, HashLadderWitness,
    JPreparedTransactionData, ProofBody, TransformerClause, apply_j_prepared_transaction,
    unsigned_prepared_attempt,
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
    directory: PathBuf,
    chains: [&FakeRpcServer; 3],
    routes: &[Value],
    disputed_at: Option<u64>,
    depth: Option<u64>,
    edit: Edit,
    now: u64,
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
    replica.state.timestamp = replica.state.timestamp.max(now * 1_000);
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
        let mut row = json!({"chainId":chain_id, "rpcs":[chain.endpoint], "name":name,
            "blockDelayMs":1, "lastBlockTimestamp":0, "mempool":[], "stateRoot":null,
            "position":{"x":0,"y":0,"z":0}, "entityRegistryDeploymentBlock":1,
            "contracts":{"depository":depository, "entityRegistry":entity_registry},
            "blockNumber":{"__xlnType":"BigInt", "value":"0"}});
        if let Some(depth) = depth {
            row["watcherConfirmationDepth"] = json!(depth);
        }
        json!([name, row])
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
        // A route that names its payee is seen from the side that pays.
        if route["target"]["counterpartyEntityId"].is_null() {
            route["target"]["counterpartyEntityId"] = json!(user);
        }
        let order_id = route["orderId"].as_str().unwrap().to_string();
        stored.insert(order_id, canonical(&route).unwrap()).unwrap();
    }
    let state = replica.state.e_replicas.get_mut(&key).unwrap();
    state.entity.cross_jurisdiction_swaps = Some(stored);
    edit(state, replica.e_replicas.get_mut(&key).unwrap());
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
    depth: Option<u64>,
    edit: Edit,
    /// The time of the last committed frame.
    now: u64,
    source: FakeRpcServer,
    slow: FakeRpcServer,
    target: FakeRpcServer,
    service: ResidentRuntimeService,
}

fn swap(name: &str, source_chain: u64) -> RevealCarry {
    RevealCarry {
        full_hash: Keccak256::digest(Keccak256::digest(name)).into(),
        partial_root: Keccak256::digest([hashed(DIGIT, 15); 4].concat()).into(),
        source: stack(source_chain),
        target: stack(HOME_CHAIN),
    }
}

/// The secret below each digit of a ratio. The orders differ by the secret of the whole amount.
const DIGIT: [u8; 32] = [0x5d; 32];

fn hashed(secret: [u8; 32], times: u16) -> [u8; 32] {
    (0..times).fold(secret, |node, _| Keccak256::digest(node).into())
}

/// What the Source Hub registers to take this part of the order.
fn reveal(order: &RevealCarry, fill_ratio: u16) -> HashLadderRegistration {
    let is_whole = fill_ratio == u16::MAX;
    let digit = |shift: u16| hashed(DIGIT, 15 - (fill_ratio >> shift & 15));
    HashLadderRegistration {
        full_hash: order.full_hash,
        partial_root: order.partial_root,
        witness: HashLadderWitness {
            fill_ratio,
            full_secret: match is_whole {
                true => Keccak256::digest("swap").into(),
                false => [0; 32],
            },
            reveals: match is_whole {
                true => [[0; 32]; 4],
                false => [12, 8, 4, 0].map(digit),
            },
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
        let service = start(frame(
            directory(&format!("{name}-{frames}")),
            chains,
            &routes,
            disputed_at,
            Some(0),
            edit,
            0,
        ));
        Self {
            name,
            routes,
            frames,
            disputed_at,
            depth: Some(0),
            edit,
            now: 0,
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
            directory(&format!("{}-{}", self.name, self.frames)),
            chains,
            &self.routes,
            self.disputed_at,
            self.depth,
            self.edit,
            self.now,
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

/// Somebody else was faster, so the own transaction that still waits for a block holds nothing.
#[test]
fn a_final_copy_of_somebody_else_counts_while_the_own_one_is_pending() {
    let mut user = User::new("foreign");
    let order = swap("swap", AWAY_CHAIN);
    user.source.register(&[reveal(&order, 0x4321)]);
    user.store(&[(&order, json!({}))]);
    user.target.hold_blocks();
    user.carry(FINAL + 1);
    assert_eq!(user.target.transactions(), 1);
    user.target.register(&[reveal(&order, 0x4321)]);
    user.carry(FINAL + 60);
    assert!(
        !user
            .service
            .reveal_carrier
            .awaits_fill(&order, STARTED, FINAL + 60)
    );
    user.close();
}

/// What the carrier wants to copy after one look, and whether the end may go.
fn look_on_tron(
    carrier: &mut RevealCarrier,
    order: &RevealCarry,
    [source, target]: [&FakeRpcServer; 2],
    now: u64,
) -> (Option<u16>, bool) {
    carrier.scan([order.clone()].into(), now, |stack| {
        let is_target = stack == order.target;
        let chain = if is_target { target } else { source };
        Ok(RevealRegistry {
            rpc: HttpJsonRpc::on_tron(&chain.endpoint),
            depository: [0x88; 20],
            confirmation_depth: 0,
        })
    });
    let mut found = None;
    while !carrier.is_idle() {
        found = found.or(carrier.next_finding());
        std::thread::sleep(Duration::from_millis(1));
    }
    let ratio = found.map(|(_, registration)| registration.witness.fill_ratio);
    (ratio, !carrier.awaits_fill(order, STARTED, FINAL + 1))
}

#[test]
fn a_look_at_tron_takes_the_time_and_the_ratio_from_the_solidity_node() {
    let shared: Value = serde_json::from_str(SHARED).unwrap();
    for row in shared["tron"].as_array().unwrap() {
        let chains = [AWAY_CHAIN, HOME_CHAIN].map(FakeRpcServer::on_tron);
        let order = swap("swap", AWAY_CHAIN);
        for (chain, side) in chains.iter().zip(["source", "target"]) {
            chain.register(&[]);
            let ratio = u16::try_from(row[side].as_u64().unwrap()).unwrap();
            if ratio > 0 {
                chain.register(&[reveal(&order, ratio)]);
            }
        }
        if row["sourceUnsolid"] == true {
            chains[0].set_unsolid(1);
            chains[0].set_time(Some(FINAL));
        }
        if row["sourceBalanced"] == true {
            chains[0].answer_calls_from_an_older_node();
            chains[0].set_time(Some(FINAL));
        }
        if row["targetSplit"] == true {
            chains[1].split_calls();
        }
        if row["targetMoves"] == true {
            chains[1].move_between_calls();
        }
        let [source, target] = &chains;
        let mut carrier = RevealCarrier::new();
        let (copied, may_go) = look_on_tron(&mut carrier, &order, [source, target], 60_000);
        assert_eq!(
            (copied, json!(!may_go)),
            (None, row["waits"].clone()),
            "{}",
            row["name"]
        );
    }
}

/// A pending reveal can expire, and whoever shows it pays nothing. So it neither replaces our copy nor hides a block.
#[test]
fn a_reveal_that_tron_only_holds_as_pending_changes_nothing() {
    let (source, target) = (
        FakeRpcServer::on_tron(AWAY_CHAIN),
        FakeRpcServer::on_tron(HOME_CHAIN),
    );
    let order = swap("swap", AWAY_CHAIN);
    let ladder = order.ladder_hash();
    let mut carrier = RevealCarrier::new();
    let mut now = 0;
    let mut look = |carrier: &mut RevealCarrier| {
        now += 60_000;
        look_on_tron(carrier, &order, [&source, &target], now)
    };
    source.register(&[reveal(&order, 0x2222)]);
    target.show_pending(ladder, 0x2222);
    source.show_pending(ladder, 0x3333);
    assert_eq!(look(&mut carrier), (Some(0x2222), false));
    // The own copy is in a block that is not solid yet, so it is not paid for again.
    target.register(&[reveal(&order, 0x2222)]);
    let sent = target.set_unsolid(1);
    carrier.finish(&order, Ok::<_, String>(sent));
    assert_eq!(look(&mut carrier), (None, false));
    target.set_unsolid(0);
    target.show_pending(ladder, 0x3333);
    assert_eq!(look(&mut carrier), (None, true));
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

/// What the Runtime answers when it is told to send the end of the dispute with the hub `counterentity`.
fn end_dispute(user: &mut User, counterentity: [u8; 32], has_clauses: bool) -> String {
    end_dispute_at(user, FINAL + 1, counterentity, has_clauses)
}

fn end_dispute_at(user: &mut User, now: u64, counterentity: [u8; 32], has_clauses: bool) -> String {
    user.now = now;
    user.service.processor = user.next_frame();
    let (_, mut attempt, ..) = unsigned_prepared_attempt();
    let replica = user.service.processor.replica().unwrap();
    attempt.sealed.entity_id = replica.state.e_replicas.keys().next().unwrap().entity_id;
    let clause = TransformerClause {
        transformer_address: [0x77; 20],
        encoded_batch: Vec::new(),
        allowances: Vec::new(),
    };
    attempt
        .sealed
        .batch
        .dispute_finalizations
        .push(FinalDisputeProof {
            counterentity,
            initial_nonce: 1.into(),
            final_nonce: 1.into(),
            proposer_is_left: true,
            initial_proofbody_hash: [0; 32],
            final_proofbody: ProofBody {
                watch_seed: [0; 32],
                left_response_seconds: 0,
                right_response_seconds: 0,
                offdeltas: Vec::new(),
                token_ids: Vec::new(),
                transformers: has_clauses.then_some(clause).into_iter().collect(),
            },
            starter_arguments: Vec::new(),
            other_arguments: Vec::new(),
            sig: Vec::new(),
            started_by_left: true,
            cooperative: false,
            submit_not_before_timestamp: None,
        });
    let attempts = vec![attempt.into()];
    user.service.execute_committed_j_attempts(attempts).unwrap();
    match user.service.pending_runtime_txs.pop_back() {
        Some(RuntimeTx::RecordJSubmitResult(result)) => {
            format!(
                "{:?}:{}",
                result.outcome,
                result.message.unwrap_or_default()
            )
        }
        other => panic!("one answer: {other:?}"),
    }
}

/// What TypeScript runs too.
const SHARED: &str = include_str!("../../../../../../fixtures/dispute-end-awaits-reveal-v1.json");

#[test]
fn the_end_of_a_target_dispute_never_overtakes_the_fill_that_pays_this_user() {
    let shared: Value = serde_json::from_str(SHARED).unwrap();
    for row in shared["rows"].as_array().unwrap() {
        let mut user = User::new("end");
        let depth = shared["depth"].as_u64().unwrap();
        user.depth = Some(depth);
        let is_silent = row["sourceSilent"] == true;
        let order = swap("swap", if is_silent { SLOW_CHAIN } else { AWAY_CHAIN });
        let ratio = |chain: &str| {
            row[chain]
                .as_u64()
                .and_then(|ratio| u16::try_from(ratio).ok())
        };
        let payer = json!({"target":{"jurisdiction":order.target, "entityId":repeat(0xaa, 32),
            "counterpartyEntityId":repeat(0xff, 32)}});
        let is_payer = row["side"] == "payer";
        let is_earlier = row["earlierDispute"] == true;
        let fields = if is_payer { payer } else { json!({}) };
        if is_earlier {
            user.source.register(&[]);
            user.source.set_time(Some(FINAL - 50));
            user.disputed_at = Some(STARTED - 100);
            user.store(&[(&order, fields.clone())]);
            user.carry(FINAL - 50);
            user.disputed_at = Some(STARTED);
        }
        if let Some(ratio) = ratio("source").filter(|ratio| *ratio > 0) {
            let mut proof = reveal(&order, ratio);
            if row["proofBroken"] == true || row["broken"] == ratio {
                proof.witness.reveals[0] = [0; 32];
            }
            user.source.register(std::slice::from_ref(&proof));
            user.slow.register(&[proof]);
        }
        if let Some(ratio) = ratio("target").filter(|ratio| *ratio > 0) {
            user.target.register(&[reveal(&order, ratio)]);
        }
        for _ in 0..row["confirmations"].as_u64().unwrap_or(0) {
            user.target.register(&[]);
        }
        // The first chain is long enough to have a final block.
        for _ in 0..depth {
            user.source.register(&[]);
        }
        if let Some(ratio) = ratio("then") {
            let mut proof = reveal(&order, ratio);
            if row["broken"] == ratio {
                proof.witness.reveals[0] = [0; 32];
            }
            user.source.register(&[proof]);
        }
        if let Some(read) = row["stale"].as_str() {
            user.source.answer_from_before_the_last_raise(read);
        }
        user.store(&[(&order, fields)]);
        user.slow.silence(is_silent);
        user.target.silence(row["targetSilent"] == true);
        if row["sourceBalanced"] == true {
            user.source.answer_calls_from_an_older_node();
        }
        if row["sourcePatchy"] == true {
            user.source.miss_every_second_header();
        }
        user.source
            .set_time((row["sourceBehind"] == true).then_some(FINAL));
        if is_silent {
            user.turn(FINAL + 1);
        } else if row["looked"] != false && !is_earlier {
            user.carry(FINAL + 1);
        }
        user.target.silence(false);
        if let Some(copies) = row["copies"].as_u64() {
            assert_eq!(user.target.transactions() as u64, copies, "{}", row["name"]);
        }
        let at = FINAL + u64::from(row["early"] != true);
        let answer = end_dispute_at(&mut user, at, [0xff; 32], row["clauses"] != false);
        let waits = "TransientFailure:RSCORE_J_RPC:DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL:";
        assert_eq!(
            json!(answer.starts_with(waits)),
            row["waits"],
            "{}: {answer}",
            row["name"]
        );
        user.slow.silence(false);
        user.close();
    }
}

#[test]
fn a_request_ends_what_it_names_however_it_is_wrapped() {
    let shared: Value = serde_json::from_str(SHARED).unwrap();
    for ask in shared["asks"].as_array().unwrap() {
        let is_end = asked_ends(&ask["tx"]) == ["$hub"];
        assert_eq!(json!(is_end), ask["refused"], "{}", ask["name"]);
    }
}

/// An Entity has one batch in flight, and an answer in another dispute has a deadline of its own. So the end is not even
/// asked for before its fill stands, neither by the clock of the Entity nor by the person.
#[test]
fn the_end_is_not_asked_for_before_its_fill_stands() {
    let mut user = User::new("end-held");
    let order = swap("swap", AWAY_CHAIN);
    user.source.register(&[reveal(&order, 0x2222)]);
    user.store(&[(&order, json!({}))]);
    let hook = format!("dispute-deadline:{}", repeat(0xff, 32));
    let ask = |user: &mut User, now: u64| {
        user.service.hold_ends(now * 1_000).unwrap();
        let replica = user.service.processor.replica().unwrap();
        let (key, entity) = replica.e_replicas.iter().next().unwrap();
        let held = entity.held_ends.contains(&hook);
        let end =
            json!({"type":"disputeFinalize", "data":{"counterpartyEntityId":repeat(0xff, 32)}});
        let input = crate::RuntimeEntityInput::decode(json!({"entityId":hex_text(&key.entity_id),
            "signerId":key.signer_id, "entityTxs":[end]}));
        let answer = user.service.admit_local_entity_inputs(&[input.unwrap()]);
        assert_eq!(answer.is_err(), held, "{answer:?}");
        assert!(
            answer
                .err()
                .is_none_or(|text| text.starts_with(AWAITS_OWN_REVEAL))
        );
        held
    };
    // Until the Source window is over a state without swaps may still close at once.
    assert!(!ask(&mut user, FINAL));
    assert!(ask(&mut user, FINAL + 10));
    user.carry(FINAL + 10);
    user.carry(FINAL + 60);
    assert!(!ask(&mut user, FINAL + 60));
    user.restart();
    assert!(ask(&mut user, FINAL + 61));
    user.close();
}

/// What cannot be read holds the end of its own dispute. The frames, the carrier and the round of batches go on.
#[test]
fn an_entity_that_cannot_be_read_holds_only_its_own_ends() {
    let mut user = User::new("end-unreadable");
    let order = swap("swap", AWAY_CHAIN);
    let broken = json!({"source":{"counterpartyEntityId":repeat(0xf1, 32)}});
    user.store(&[(&order, broken)]);
    user.service.hold_ends((FINAL + 10) * 1_000).unwrap();
    user.carry(FINAL + 10);
    let answer = end_dispute(&mut user, [0xff; 32], true);
    assert!(answer.contains(AWAITS_OWN_REVEAL), "{answer}");
    assert!(answer.contains("CROSS_J_LEG_FIELD_MISSING"), "{answer}");
    // A dispute with another side has no open swap here.
    let answer = end_dispute(&mut user, [0xee; 32], true);
    assert!(!answer.contains(AWAITS_OWN_REVEAL), "{answer}");
    let held = |user: &User| {
        let replica = user.service.processor.replica().unwrap();
        replica
            .e_replicas
            .values()
            .next()
            .unwrap()
            .held_ends
            .clone()
    };
    let hook = format!("dispute-deadline:{}", repeat(0xff, 32));
    user.service.hold_ends((FINAL + 60) * 1_000).unwrap();
    assert_eq!(held(&user), [hook].into());
    user.close();
}

/// Without the depth of the watcher no block is known to stay.
#[test]
fn a_chain_without_a_known_finality_settles_nothing() {
    let mut user = User::new("end-depth");
    let order = swap("swap", AWAY_CHAIN);
    user.store(&[(&order, json!({}))]);
    let replica = user.service.processor.replica().unwrap();
    assert!(reveal_stack(replica, &order.target, OPERATOR_KEY).is_ok());
    let (mut replica, ..) = unsigned_prepared_attempt();
    let row = &mut replica.durable.j_replicas_mut()[0][1];
    let stack = format!(
        "stack:{}:{}",
        row["chainId"],
        row["contracts"]["depository"].as_str().unwrap()
    );
    row.as_object_mut()
        .unwrap()
        .remove("watcherConfirmationDepth");
    let answer = reveal_stack(&replica, &stack, OPERATOR_KEY).map(|_| ());
    assert!(
        format!("{answer:?}").contains("reveal-chain-finality-unknown"),
        "{answer:?}"
    );
    user.close();
}

/// The whole way of a user who returns late: every fill of the dispute has to stand, and a restart looks again.
#[test]
fn the_end_leaves_after_the_last_fill_of_its_dispute_stands() {
    let mut user = User::new("end-late");
    let orders = ["one", "two"].map(|name| swap(name, AWAY_CHAIN));
    user.source.register(&[reveal(&orders[0], 0x2222)]);
    user.store(&[&orders[0], &orders[1]].map(|order| (order, json!({}))));
    let waits = |user: &mut User| {
        end_dispute(user, [0xff; 32], true).contains("DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL")
    };
    assert!(waits(&mut user));
    // The copy leaves, and the node only holds it as pending. It is no evidence yet.
    user.target.hold_blocks();
    user.carry(FINAL + 1);
    user.carry(FINAL + 60);
    assert!(waits(&mut user));
    user.target.release_blocks();
    assert!(waits(&mut user));
    user.carry(FINAL + 120);
    assert!(!waits(&mut user));
    user.restart();
    assert!(waits(&mut user));
    user.carry(FINAL + 121);
    assert!(!waits(&mut user));
    user.close();
}
