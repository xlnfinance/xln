use ethabi::Token;
use num_bigint::BigInt;
use sha3::{Digest, Keccak256};
use xln_rscore_engine::{
    AccountTx, EntityId, HtlcResolveOutcome, HtlcResolveTx, JEventMetadata, TokenId,
};

use super::*;
use crate::j_batch::SecretReveal;
use crate::local_financial::dispute_fixtures::{
    TRANSFORMER, clause, draft, known_payment, messages, signed_amount,
};
use crate::local_financial::test_fixtures::dispute_view as base_view;
use crate::paybook::PaybookChanges;
use crate::{AccountProposalWork, LocalEntityOutput};

pub(in crate::j_events) fn entity(byte: u8) -> EntityId {
    EntityId::parse(&prefixed_hex(&[byte; 32])).expect("entity")
}

/// One range of events for OWNER (left) and its one peer.
pub(in crate::j_events) struct Range {
    pub(in crate::j_events) state: EntityStateSlice,
    pub(in crate::j_events) views: BTreeMap<String, ResidentAccountDisputeView>,
    paybook: PaybookChanges,
    payers: Vec<String>,
    account_work: Vec<Option<AccountProposalWork>>,
    mutations: Vec<(String, AccountEnvelopeMutation)>,
    outputs: Vec<LocalEntityOutput>,
    failed_payments: Vec<crate::EntityKernelOutput>,
    events: Vec<EntityFrameEvent>,
}

impl Range {
    pub(in crate::j_events) fn new(timestamp: u64) -> Self {
        let mut state = EntityStateSlice::empty(owner(), timestamp);
        state.known_accounts.insert(peer());
        let mut view = base_view();
        view.clause_evaluator = Some(TRANSFORMER);
        view.j_nonce = 2;
        view.proof_body = Ok(engine_body(7, Vec::new()));
        Self {
            state,
            views: BTreeMap::from([(peer(), view)]),
            paybook: PaybookChanges::default(),
            payers: Vec::new(),
            account_work: Vec::new(),
            mutations: Vec::new(),
            outputs: Vec::new(),
            failed_payments: Vec::new(),
            events: Vec::new(),
        }
    }

    pub(in crate::j_events) fn view(&mut self) -> &mut ResidentAccountDisputeView {
        self.views.get_mut(&peer()).expect("peer view")
    }

    /// Apply one event. Outputs, changes and frame events are those of this event.
    pub(in crate::j_events) fn apply(
        &mut self,
        event: impl FnOnce(
            &mut EntityStateSlice,
            &mut JEventContext<'_>,
        ) -> Result<(), EntityKernelError>,
    ) -> Result<(), EntityKernelError> {
        let payers = self.payers.clone();
        let mut inbound_locks = |_: &str| Ok(payers.clone());
        let mut context = JEventContext {
            runtime_seed: "runtime-seed",
            views: std::mem::take(&mut self.views),
            paybook: &mut self.paybook,
            inbound_locks: &mut inbound_locks,
            account_work: std::mem::take(&mut self.account_work),
            mutations: Vec::new(),
            outputs: Vec::new(),
            events: Vec::new(),
            orderbook_deltas: Vec::new(),
            failed_payments: Vec::new(),
        };
        let result = event(&mut self.state, &mut context);
        self.views = context.views;
        self.account_work = context.account_work;
        self.mutations = context.mutations;
        self.outputs = context.outputs;
        self.failed_payments = context.failed_payments;
        self.events = context.events;
        result
    }

    fn started(&mut self, event: &DisputeStartedEvent) -> Result<(), EntityKernelError> {
        self.apply(|state, context| apply_dispute_started(state, context, event))
    }

    fn batch(&self) -> JBatch {
        draft(&self.state)
    }

    pub(in crate::j_events) fn messages(&self) -> Vec<&str> {
        messages(&self.events)
    }
}

fn owner() -> String {
    entity(0x11).as_hex()
}

fn peer() -> String {
    entity(0x22).as_hex()
}

fn engine_body(
    offdelta: i64,
    transformers: Vec<xln_rscore_engine::DisputeTransformerClause>,
) -> xln_rscore_engine::DisputeProofBody {
    xln_rscore_engine::DisputeProofBody {
        watch_seed: [0x33; 32],
        left_response_seconds: 10,
        right_response_seconds: 20,
        offdeltas: vec![BigInt::from(offdelta)],
        token_ids: vec![1],
        transformers,
    }
}

fn payment_clause(secret: [u8; 32]) -> xln_rscore_engine::DisputeTransformerClause {
    let payment = Token::Tuple(vec![
        Token::Uint(0.into()),
        signed_amount(10),
        Token::Uint(1_000.into()),
        Token::FixedBytes(Keccak256::digest(secret).to_vec()),
    ]);
    clause(vec![payment], Vec::new())
}

fn reveal(secret: [u8; 32]) -> SecretReveal {
    SecretReveal {
        transformer: TRANSFORMER,
        secret,
    }
}

fn payment(secret: [u8; 32], known: bool) -> crate::PaybookEntry {
    let entry = known_payment(peer(), secret);
    crate::PaybookEntry {
        secret: entry.secret.filter(|_| known),
        ..entry
    }
}

fn event_body(body: &xln_rscore_engine::DisputeProofBody) -> xln_rscore_engine::ProofBody {
    xln_rscore_engine::ProofBody {
        watch_seed: prefixed_hex(&body.watch_seed),
        left_response_seconds: u64::from(body.left_response_seconds),
        right_response_seconds: u64::from(body.right_response_seconds),
        offdeltas: body.offdeltas.clone(),
        token_ids: body.token_ids.iter().map(|id| BigInt::from(*id)).collect(),
        transformers: body
            .transformers
            .iter()
            .map(|clause| xln_rscore_engine::ProofTransformerClause {
                transformer_address: prefixed_hex(&clause.transformer_address),
                encoded_batch: prefixed_hex(&clause.encoded_batch),
                allowances: Vec::new(),
            })
            .collect(),
    }
}

fn body_hash(body: &xln_rscore_engine::DisputeProofBody) -> [u8; 32] {
    proof_body_hash(&crate::proof_body_from_engine(body.clone()).expect("body")).expect("hash")
}

fn metadata(block_number: u64) -> JEventMetadata {
    JEventMetadata {
        block_number: Some(block_number),
        ..Default::default()
    }
}

fn started(
    sender: String,
    nonce: u64,
    proposer_is_left: bool,
    body: &xln_rscore_engine::DisputeProofBody,
) -> DisputeStartedEvent {
    DisputeStartedEvent {
        metadata: metadata(9),
        counterentity: if sender == owner() { peer() } else { owner() },
        sender,
        nonce: BigInt::from(nonce),
        proposer_is_left,
        proofbody_hash: prefixed_hex(&body_hash(body)),
        watch_seed: body.watch_seed,
        starter_initial_arguments: Vec::new(),
        starter_counter_arguments: Vec::new(),
        starter_counter_proofbody_hash: [0; 32],
        initial_proofbody: event_body(body),
        dispute_timeout: 130,
        dispute_start_timestamp: 100,
        left_response_seconds: 10,
        right_response_seconds: 20,
        batch_nonce: None,
    }
}

/// The digest both sides sign for this proof of the Account.
fn digest(range: &mut Range, rank: (u64, bool), hash: [u8; 32]) -> [u8; 32] {
    let view = range.view().clone();
    proof_digest(&range.state, &view, &peer(), rank, &hash, &[0x33; 32]).expect("digest")
}

fn start_proof(hash: [u8; 32]) -> crate::j_batch::InitialDisputeProof {
    crate::j_batch::InitialDisputeProof {
        counterentity: [0x22; 32],
        nonce: 1.into(),
        proposer_is_left: false,
        proofbody_hash: hash,
        watch_seed: [0x33; 32],
        initial_proofbody: crate::proof_body_from_engine(engine_body(7, Vec::new())).unwrap(),
        sig: vec![1],
        starter_initial_arguments: Vec::new(),
        starter_counter_arguments: Vec::new(),
        starter_counter_proofbody_hash: [0; 32],
    }
}

const LADDER_SECRET: [u8; 32] = [0x55; 32];
const SOURCE_CHAIN: u64 = 31_337;
const TARGET_CHAIN: u64 = 31_338;

/// One ladder that pays two Accounts: the Source user's on one chain, the Target Hub's on another.
fn ladder_route(
    order_id: &str,
    source: [&EntityId; 2],
    target: [&EntityId; 2],
    ladder_root: u8,
) -> CanonicalValue {
    let text = |value: &str| CanonicalValue::String(value.into());
    let full_hash: [u8; 32] = Keccak256::digest(LADDER_SECRET).into();
    let pull = |leg: &str| {
        CanonicalValue::Object(vec![
            ("pullId".into(), text(&format!("{order_id}:{leg}"))),
            ("signedAmount".into(), CanonicalValue::BigInt(100.into())),
            ("fullHash".into(), text(&prefixed_hex(&full_hash))),
            (
                "partialRoot".into(),
                text(&prefixed_hex(&[ladder_root; 32])),
            ),
        ])
    };
    let leg = |chain: u64, [entity, counterparty]: [&EntityId; 2]| {
        let stack = format!("stack:{chain}:{}", prefixed_hex(&[0xa1; 20]));
        CanonicalValue::Object(vec![
            ("jurisdiction".into(), text(&stack)),
            ("entityId".into(), text(&entity.as_hex())),
            ("counterpartyEntityId".into(), text(&counterparty.as_hex())),
            ("amount".into(), CanonicalValue::BigInt(100.into())),
        ])
    };
    CanonicalValue::Object(vec![
        ("orderId".into(), text(order_id)),
        ("status".into(), text("resting")),
        ("sourceSignerId".into(), text("source-user-signer")),
        ("sourceHubSignerId".into(), text("source-hub-signer")),
        ("targetHubSignerId".into(), text("target-hub-signer")),
        ("targetSignerId".into(), text("target-user-signer")),
        ("source".into(), leg(SOURCE_CHAIN, source)),
        ("target".into(), leg(TARGET_CHAIN, target)),
        ("sourcePull".into(), pull("source")),
        ("targetPull".into(), pull("target")),
    ])
}

fn store_routes(range: &mut Range, routes: impl IntoIterator<Item = CanonicalValue>) {
    let rows = routes.into_iter().map(|route| {
        let order_id = route.text_field("orderId").expect("order").to_string();
        (order_id, route)
    });
    let routes = crate::EntityCanonicalCollection::from_entries(rows).expect("routes");
    range.state.cross_jurisdiction_swaps = Some(routes);
}

fn stored_route<'range>(range: &'range Range, order_id: &str) -> &'range CanonicalValue {
    let routes = range.state.cross_jurisdiction_swaps.as_ref();
    routes
        .and_then(|routes| routes.get(order_id))
        .expect("route")
}

fn board_on(chain_id: u64) -> crate::EntityFrameAuthority {
    let mut authority = crate::j_batch::recovery::tests::authority();
    let jurisdiction = authority.config.jurisdiction.as_mut().expect("chain");
    set_object_field(
        jurisdiction,
        "chainId",
        number(chain_id, "CHAIN").expect("chain id"),
    )
    .expect("chain");
    authority
}

/// TS `external finality removes only the Source reveals of that Account and preserves the others`.
#[test]
fn finality_retires_only_the_source_reveals_of_that_account() {
    use crate::j_batch::{HashLadderRegistration, HashLadderWitness};

    let (hub, user) = (entity(0x11), entity(0x22));
    let elsewhere = [&entity(0x65), &entity(0x66)];
    let body = engine_body(7, Vec::new());
    let mut range = Range::new(1_000);
    store_routes(
        &mut range,
        [
            ladder_route("closed", [&user, &hub], elsewhere, 1),
            ladder_route("other-user", [&entity(0x63), &hub], elsewhere, 2),
        ],
    );
    range
        .started(&started(peer(), 3, false, &body))
        .expect("started");
    // This Account's reveal, another user's, and one no route here knows.
    let registrations = [1, 2, 3].map(|root| HashLadderRegistration {
        full_hash: Keccak256::digest(LADDER_SECRET).into(),
        partial_root: [root; 32],
        witness: HashLadderWitness {
            fill_ratio: u16::MAX,
            full_secret: LADDER_SECRET,
            reveals: [[0; 32]; 4],
        },
    });
    range.state.j_batch_state = Some(JBatchState {
        batch: JBatch {
            hash_ladder_registrations: registrations.to_vec(),
            ..close_for([0x22; 32], 3, false)
        },
        ..Default::default()
    });
    let event = DisputeFinalizedEvent {
        sender: peer(),
        counterentity: owner(),
        ..finalized(&body)
    };
    let board = board_on(SOURCE_CHAIN);
    range
        .apply(|state, context| {
            let evidence = [evidence_of(&event)];
            apply_dispute_finalized(state, context, Some(&board), &event, &evidence)
        })
        .expect("finality");
    let batch = range.batch();
    assert!(batch.dispute_finalizations.is_empty());
    let kept = batch.hash_ladder_registrations.iter();
    assert_eq!(
        kept.map(|item| item.partial_root[0]).collect::<Vec<_>>(),
        [2, 3]
    );
    // The final body has no clause at all: a valid proof older than the route pays it nothing.
    let status = |order_id| stored_route(&range, order_id).text_field("status");
    assert_eq!(status("closed"), Some("cancelled"));
    assert_eq!(status("other-user"), Some("resting"));
}

#[test]
fn dispute_started_is_one_account_mutation() {
    let mut range = Range::new(1_000);
    range.state.crontab = Some(crate::CrontabState::default());
    let event = started(owner(), 3, false, &engine_body(7, Vec::new()));
    range.started(&event).expect("started");
    let [
        (
            account,
            AccountEnvelopeMutation::ApplyDisputeStarted(AccountDisputeStartedFinality {
                active_dispute,
                j_nonce: 3,
            }),
        ),
    ] = range.mutations.as_slice()
    else {
        panic!("one typed dispute mutation expected")
    };
    assert_eq!(account, &peer());
    assert_eq!(active_dispute.bool_field("startedByLeft"), Some(true));
    assert_eq!(active_dispute.u64_field("observedBlockNumber"), Some(9));
    assert_eq!(active_dispute.u64_field("disputeTimeout"), Some(130));
    let hooks = &range.state.crontab.as_ref().expect("crontab").hooks;
    let id = format!("dispute-deadline:{}", peer());
    let (_, hook) = hooks.iter().find(|(key, _)| **key == id).expect("deadline");
    assert_eq!(hook.trigger_at, 1_001);
    assert!(range.outputs.is_empty());
    assert_eq!(
        range.messages(),
        ["⚔️ DISPUTE STARTED with 2222, timeout: unix 130"]
    );

    let mut foreign = event;
    foreign.initial_proofbody.offdeltas[0] = BigInt::from(8);
    let mut range = Range::new(1_000);
    let error = range.started(&foreign).expect_err("unbound body");
    assert!(error.to_string().contains("EVENT_PROOFBODY_HASH_MISMATCH"));
    assert!(range.mutations.is_empty());
}

/// The peer started with our own proposal N8, which it never ACKed.
fn started_with_our_proposal(
    body: &xln_rscore_engine::DisputeProofBody,
) -> (Range, DisputeStartedEvent) {
    let mut range = Range::new(120_000);
    // Committed N7 is different; only the certified event supplies N8 bytes.
    range.view().proof_body = Ok(engine_body(8, Vec::new()));
    let hash = digest(&mut range, (8, true), body_hash(body));
    range.view().pending_dispute = Some(xln_rscore_engine::DisputeDraft {
        hanko: None,
        hash,
        proof_body_hash: body_hash(body),
        nonce: 8,
        proposer_is_left: true,
    });
    let event = started(peer(), 8, true, body);
    (range, event)
}

#[test]
fn an_unacked_proposal_on_chain_gets_its_exit_and_reveals_every_known_preimage() {
    let secret = [0x61; 32];
    let body = engine_body(7, vec![payment_clause(secret)]);
    let (mut range, event) = started_with_our_proposal(&body);
    range.state.paybook =
        crate::PaybookState::from_entries([payment(secret, true)], BigInt::from(0)).unwrap();
    range.started(&event).expect("certified start");
    let batch = range.batch();
    let queued = &batch.dispute_finalizations[0];
    assert!(queued.other_arguments.is_empty() && queued.starter_arguments.is_empty());
    assert_eq!(batch.reveal_secrets, [reveal(secret)]);
    assert_eq!(range.outputs.len(), 1, "one broadcast request");
    assert_eq!(
        queued.final_proofbody,
        crate::proof_body_from_engine(body).unwrap()
    );
}

#[test]
fn an_unacked_proposal_exit_uses_the_exact_certified_body() {
    let body = engine_body(7, Vec::new());
    let (mut range, event) = started_with_our_proposal(&body);
    let before = range.views.clone();
    range.started(&event).expect("certified start");
    let encoded = crate::encode_j_batch(&range.batch()).unwrap();
    // Same exact ABI vector as dispute-pending-exit.test.ts.
    assert_eq!(
        prefixed_hex(&Keccak256::digest(&encoded)),
        "0xcfc1ff3f5dcbf3cdcb576ef1de18e32e18122c5e7cb19d997482dfc4b2b32fa1"
    );
    assert!(matches!(
        range.mutations.as_slice(),
        [(_, AccountEnvelopeMutation::ApplyDisputeStarted(_))]
    ));
    for mismatch in ["nonce", "role", "body", "hash"] {
        let mut other = Range::new(120_000);
        other.views = before.clone();
        let pending = other.view().pending_dispute.as_mut().unwrap();
        match mismatch {
            "nonce" => pending.nonce = 9,
            "role" => pending.proposer_is_left = false,
            "body" => pending.proof_body_hash = [0; 32],
            _ => pending.hash = [0; 32],
        }
        other.started(&event).expect("a different pending proposal");
        // Unknown to our state: the same exit, but after T and the 10 s of our side.
        let batch = other.batch();
        assert_eq!(crate::encode_j_batch(&batch).unwrap(), encoded);
        let times = batch
            .dispute_finalizations
            .iter()
            .map(|exit| exit.submit_not_before_timestamp);
        assert_eq!(times.collect::<Vec<_>>(), [Some(140)], "{mismatch}");
    }
}

/// TS "a forwarder learns the secret from a stranger's registry reveal and is paid upstream".
#[test]
fn a_registry_reveal_by_anyone_pays_the_forwarder_upstream() {
    let secret = [0x77; 32];
    let mut entry = payment(secret, false);
    entry.pending_fee = Some(BigInt::from(13));
    let hashlock = entry.hashlock.clone();
    // The upstream Account needs no more than this event, also while it is in a dispute.
    for status in ["active", "disputed"] {
        let mut range = Range::new(1_000);
        range.view().status = status.into();
        range.state.paybook =
            crate::PaybookState::from_entries([entry.clone()], BigInt::from(0)).unwrap();
        range
            .apply(|state, context| {
                context.apply_known_secret(state, &hashlock, &prefixed_hex(&secret), 9)
            })
            .expect("registry reveal");
        range
            .paybook
            .commit_sequential(&mut range.state)
            .expect("commit");
        let route = range.state.paybook.entry(&hashlock).unwrap();
        let route = route.expect("route");
        assert_eq!(
            route.secret.as_deref(),
            Some(prefixed_hex(&secret).as_str())
        );
        assert!(route.revealed_on_chain && route.secret_ack_pending);
        assert_eq!(route.secret_ack_started_at, Some(1_000));
        assert_eq!(range.state.paybook.fees_earned, BigInt::from(13));
        let resolve = HtlcResolveTx {
            lock_id: hashlock.clone(),
            outcome: HtlcResolveOutcome::Secret {
                secret: prefixed_hex(&secret),
            },
        };
        let work = AccountProposalWork {
            account_id: peer(),
            txs: vec![AccountTx::HtlcResolve(resolve)],
        };
        assert_eq!(range.account_work, [Some(work)]);
    }
}

/// TS `endWorkDroppedByFreeze`, whose own test runs the same queue.
#[test]
fn a_dispute_that_starts_on_chain_ends_the_payments_of_the_queue() {
    use crate::EntityKernelOutput;
    let token_id = TokenId::new(1).expect("token");
    let lock = |entry: &crate::PaybookEntry| {
        AccountTx::HtlcLock(xln_rscore_engine::HtlcLockTx {
            lock_id: entry.hashlock.clone(),
            hashlock: xln_rscore_engine::HtlcHashlock::parse(&entry.hashlock).expect("hashlock"),
            timelock: 2_000.into(),
            reveal_before_height: 50,
            amount: 10.into(),
            token_id,
            delivery_mode: None,
            envelope: None,
        })
    };
    let payer = entity(0x44).as_hex();
    let forwarded = crate::PaybookEntry {
        inbound_entity: Some(payer.clone()),
        ..payment([0x66; 32], false)
    };
    let own = crate::PaybookEntry {
        inbound_entity: None,
        originated: true,
        ..payment([0x77; 32], false)
    };
    let body = engine_body(7, Vec::new());
    let mut range = Range::new(1_000);
    range.view().queued_payments = vec![
        AccountTx::DirectPayment {
            token_id,
            amount: 5.into(),
            forward_amount: None,
            route: vec![peer()],
            description: None,
            from_entity_id: owner(),
            to_entity_id: peer(),
            delivery_mode: xln_rscore_engine::DeliveryMode::Direct,
            trusted_gateway_entity_id: None,
        },
        lock(&own),
        lock(&forwarded),
    ];
    for entry in [&own, &forwarded] {
        range.paybook.put(entry.clone()).expect("entry");
    }
    range
        .started(&started(peer(), 1, false, &body))
        .expect("started");
    assert_eq!(
        range.failed_payments,
        [
            EntityKernelOutput::PaymentFailed {
                entity_id: owner(),
                target_entity_id: peer(),
                token_id: 1,
                amount: 5.into(),
                reason: "account_in_dispute".into(),
            },
            EntityKernelOutput::HtlcFailed {
                entity_id: owner(),
                lock_id: Some(own.hashlock.clone()),
                hashlock: own.hashlock.clone(),
                reason: "account_in_dispute".into(),
                description: None,
            },
        ]
    );
    let resolve = HtlcResolveTx {
        lock_id: forwarded.hashlock.clone(),
        outcome: HtlcResolveOutcome::Error {
            reason: Some("forward_failed:account_in_dispute".into()),
        },
    };
    let back = AccountProposalWork {
        account_id: payer,
        txs: vec![AccountTx::HtlcResolve(resolve)],
    };
    assert_eq!(range.account_work, [Some(back)]);
    for entry in [&own, &forwarded] {
        let left = range.paybook.entry(&range.state, &entry.hashlock);
        assert!(left.expect("paybook").is_none());
    }
}

#[test]
fn a_public_preimage_collects_a_lock_without_a_paybook_entry() {
    let secret = prefixed_hex(&[0x77; 32]);
    let hashlock = prefixed_hex(&Keccak256::digest([0x77; 32]));
    let reveal = |range: &mut Range| {
        range
            .apply(|state, context| context.apply_known_secret(state, &hashlock, &secret, 9))
            .expect("reveal");
    };
    let mut range = Range::new(1_000);
    reveal(&mut range);
    assert!(range.account_work.is_empty() && range.events.is_empty());
    range.payers = vec![peer()];
    reveal(&mut range);
    assert_eq!(range.account_work.len(), 1);
    assert_eq!(range.events.len(), 1);
}

fn counter_range_at(timestamp: u64, newer: &xln_rscore_engine::DisputeProofBody) -> Range {
    let mut range = Range::new(timestamp);
    range.view().proof_body = Ok(newer.clone());
    let hash = digest(&mut range, (4, true), body_hash(newer));
    range.view().counterparty_dispute = Some(xln_rscore_engine::CounterpartyDispute {
        hanko: Some(vec![0x99; 65]),
        hash,
        proof_body_hash: body_hash(newer),
        nonce: 4,
        proposer_is_left: true,
    });
    range
}

#[test]
fn a_newer_state_with_open_reveals_is_locked_before_the_deadline() {
    let pull = Token::Tuple(vec![
        Token::Uint(U256::zero()),
        signed_amount(100),
        Token::Uint(U256::from(17_u8)),
        Token::Uint(U256::from(120_u64)),
        Token::FixedBytes(vec![0x55; 32]),
        Token::FixedBytes(vec![0x66; 32]),
        Token::Bool(false),
    ]);
    let payment = Token::Tuple(vec![
        Token::Uint(U256::zero()),
        signed_amount(100),
        Token::Uint(U256::from(120_u64)),
        Token::FixedBytes(vec![0x55; 32]),
    ]);
    let with_pull = engine_body(7, vec![clause(Vec::new(), vec![pull])]);
    let with_payment = engine_body(7, vec![clause(vec![payment], Vec::new())]);
    let older = engine_body(7, Vec::new());
    let event = started(peer(), 3, false, &older);
    for newer in [with_payment, with_pull.clone()] {
        let mut range = counter_range_at(101_000, &newer);
        range.started(&event).expect("counter proof");
        let batch = range.batch();
        let [queued] = batch.counter_disputes.as_slice() else {
            panic!("one counter proof")
        };
        assert_eq!(queued.counter_nonce, U256::from(4_u8));
        assert_eq!(queued.initial_proofbody_hash, body_hash(&older));
        assert_eq!(
            queued.counter_proofbody,
            crate::proof_body_from_engine(newer).unwrap()
        );
        let [exit] = batch.dispute_finalizations.as_slice() else {
            panic!("the started body stays the last exit")
        };
        assert_eq!(exit.final_nonce, U256::from(3_u8));
        assert_eq!(exit.submit_not_before_timestamp, Some(130));
        assert_eq!(range.outputs.len(), 1);
    }

    let mut late = counter_range_at(130_000, &with_pull);
    late.started(&event)
        .expect("a missed period is no reason to refuse the event");
    assert!(late.batch().counter_disputes.is_empty());
    assert_eq!(late.messages()[0], "❌ Counter-proof 4 missed T=130");
    assert_eq!(late.batch().dispute_finalizations.len(), 1);

    let mut corrupt = counter_range_at(101_000, &with_pull);
    corrupt.view().counterparty_dispute.as_mut().unwrap().hash = [0x88; 32];
    let error = corrupt.started(&event).expect_err("corrupt digest");
    assert!(
        error
            .to_string()
            .contains("DISPUTE_COUNTER_FINALIZE_HASH_MISMATCH")
    );
}

/// The started body has no payment. Only the newer proof does, and it pays from the registry.
#[test]
fn a_counter_proof_carries_the_reveals_that_its_body_needs() {
    let secret = [0x77; 32];
    let older = engine_body(7, Vec::new());
    let newer = engine_body(7, vec![payment_clause(secret)]);
    let known = || crate::PaybookState::from_entries([payment(secret, true)], BigInt::from(0));
    // TS "the answer to a stale start carries the reveal of a payment that only the newer proof holds".
    let mut range = counter_range_at(101_000, &newer);
    range.state.paybook = known().unwrap();
    range
        .started(&started(peer(), 3, false, &older))
        .expect("counter proof");
    assert_eq!(range.batch().counter_disputes.len(), 1);
    assert_eq!(range.batch().reveal_secrets, [reveal(secret)]);
    assert_eq!(range.outputs.len(), 1);

    // TS "a counter-proof after a start by $starter queues the reveal of its payment, and the exit ...". Our state
    // does not know the answer, and the side that registered it may never come back. We keep the exit: after the
    // last reveal window and the time of the side that did not start.
    for (starter, sender, counterentity, peer_time) in [
        (owner(), peer(), owner(), 20),
        (peer(), owner(), peer(), 10),
    ] {
        let mut range = Range::new(101_000);
        range.state.paybook = known().unwrap();
        range
            .started(&started(starter, 3, false, &older))
            .expect("stale start");
        assert!(range.batch().reveal_secrets.is_empty());
        let counter = CounterDisputeRegisteredEvent {
            metadata: metadata(10),
            sender,
            counterentity,
            nonce: 4,
            proposer_is_left: true,
            proofbody_hash: body_hash(&newer),
            counter_proofbody: event_body(&newer),
        };
        range
            .apply(|state, context| apply_counter_dispute_registered(state, context, &counter))
            .expect("counter");
        assert_eq!(range.batch().reveal_secrets, [reveal(secret)]);
        assert_eq!(range.outputs.len(), 1);
        let [exit] = range
            .batch()
            .dispute_finalizations
            .try_into()
            .expect("one exit");
        assert_eq!((exit.initial_nonce, exit.final_nonce), (3.into(), 4.into()));
        assert!(exit.proposer_is_left && exit.sig.is_empty());
        assert_eq!(
            proof_body_hash(&exit.final_proofbody).unwrap(),
            body_hash(&newer)
        );
        assert_eq!(exit.submit_not_before_timestamp, Some(1_001 + peer_time));
    }
}

/// An end on its way when the window of the first chain closes would keep the copy of the fill behind its nonce.
#[test]
fn an_end_that_reads_a_target_pull_enters_no_batch_before_its_day() {
    use crate::local_control::next_broadcast;
    let shared: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/dispute-end-awaits-reveal-v1.json"
    ))
    .unwrap();
    let shared = |name: &str| {
        let row = &shared["queuedEnd"];
        row.pointer(name)
            .and_then(serde_json::Value::as_u64)
            .unwrap()
    };
    let carry_after = xln_rscore_engine::cross_j_route::carry_after(shared("/start"));
    assert_eq!(carry_after, shared("/carryAfter"));
    let pull = Token::Tuple(vec![
        Token::Uint(U256::zero()),
        signed_amount(100),
        Token::Bool(false),
        Token::FixedBytes(vec![0x55; 32]),
        Token::FixedBytes(vec![0x66; 32]),
    ]);
    let body = engine_body(7, vec![clause(Vec::new(), vec![pull])]);
    for (sender, at) in [
        (peer(), "/startedByHub/exit"),
        (owner(), "/startedByUser/exit"),
    ] {
        let submit_at = shared(at);
        assert!(carry_after < submit_at);
        let mut range = Range::new(100_000);
        // Our state is behind this body, so its exit is in the draft from the first day on.
        let event = started(sender, 3, true, &body);
        assert_eq!(
            (event.dispute_start_timestamp, event.dispute_timeout),
            (shared("/start"), shared("/timeout"))
        );
        range.started(&event).expect("certified start");
        let exits = range.batch().dispute_finalizations;
        assert_eq!(exits.len(), 1);
        assert_eq!(exits[0].submit_not_before_timestamp, Some(submit_at));
        // A signature takes everything but that end.
        let sent = |now: u64| {
            let state = range.state.j_batch_state.as_ref().unwrap();
            let next = next_broadcast(state, now, false).unwrap();
            next.map_or(0, |next| next.selected.dispute_finalizations.len())
        };
        let times = [carry_after, carry_after + 1, submit_at - 1, submit_at];
        assert_eq!(times.map(sent), [0, 0, 0, 1], "{at}");
    }
}

#[test]
fn broadcast_drops_only_the_expired_answer_and_keeps_the_reveal_and_started_exit() {
    use crate::j_batch::{HashLadderRegistration, HashLadderWitness};
    use crate::{AdmittedLocalEntityTx, LocalEntityControlTx, LocalEntityTx};

    let full_secret = [0x77; 32];
    let reveal = HashLadderRegistration {
        full_hash: Keccak256::digest(full_secret).into(),
        partial_root: [0x66; 32],
        witness: HashLadderWitness {
            fill_ratio: u16::MAX,
            full_secret,
            reveals: [[0; 32]; 4],
        },
    };
    let pull = Token::Tuple(vec![
        Token::Uint(U256::zero()),
        signed_amount(100),
        Token::Bool(true),
        Token::FixedBytes(reveal.full_hash.to_vec()),
        Token::FixedBytes(reveal.partial_root.to_vec()),
    ]);
    let older = engine_body(7, Vec::new());
    let newer = engine_body(7, vec![clause(Vec::new(), vec![pull])]);
    let mut range = counter_range_at(101_000, &newer);
    range
        .started(&started(peer(), 3, false, &older))
        .expect("timely answer");
    let mut account = crate::local_financial::test_fixtures::account_view();
    account.active = false;
    account.dispute = range.views.remove(&peer());
    let accounts = BTreeMap::from([(peer(), account)]);
    let board = crate::j_batch::recovery::tests::authority();
    let broadcast = AdmittedLocalEntityTx {
        signer_id: board.leader_state.active_validator_id.clone(),
        board_epoch: 0,
        tx: LocalEntityTx::Control(LocalEntityControlTx::JBroadcast {
            fee_overrides: None,
            automatic: false,
        }),
    };
    let mut queued = range.batch();
    queued.hash_ladder_registrations.push(reveal);
    assert_eq!(queued.counter_disputes.len(), 1);
    assert_eq!(queued.counter_disputes[0].counter_nonce, U256::from(4_u8));
    assert_eq!(queued.dispute_finalizations.len(), 1);
    let exit = &queued.dispute_finalizations[0];
    assert_eq!(exit.submit_not_before_timestamp, Some(130));
    assert_eq!(exit.final_nonce, U256::from(3_u8));
    assert_eq!(
        exit.final_proofbody,
        crate::proof_body_from_engine(older).unwrap()
    );
    assert!(exit.sig.is_empty());

    // The same timely answer can sit behind another batch until exactly T.
    for (now, expired) in [(129_999, false), (130_000, true)] {
        let mut state = range.state.clone();
        state.timestamp = now;
        let lane = state.j_batch_state.as_mut().unwrap();
        lane.batch = queued.clone();
        let result = crate::kernel::apply_entity_transitions(
            state,
            Default::default(),
            Vec::new(),
            &Default::default(),
            vec![broadcast.clone()],
            &accounts,
            &Default::default(),
            None,
            Some(&board),
            None,
            &crate::DeterministicContext::hlt_default(),
        )
        .expect("broadcast");
        let lane = result.state.j_batch_state.unwrap();
        let sent = lane.sent_batch.unwrap();
        let mut expected = queued.clone();
        let waiting = JBatch {
            dispute_finalizations: std::mem::take(&mut expected.dispute_finalizations),
            ..Default::default()
        };
        if expired {
            expected.counter_disputes.clear();
        }
        assert_eq!(sent.batch, expected);
        assert_eq!(
            sent.encoded_batch,
            crate::encode_j_batch(&expected).unwrap()
        );
        assert!(matches!(result.j_outputs.as_slice(),
                [crate::EntityJOutput::BatchIntent { batch_hash, .. }] if *batch_hash == sent.batch_hash));
        assert_eq!(result.local_hashes_to_sign.len(), 1);
        assert_eq!(lane.batch, waiting);
        let dropped = "❌ 1 queued on-chain operation(s) dropped: the chain refuses them now";
        assert_eq!(messages(&result.local_events).contains(&dropped), expired);
    }
}

fn finalized(body: &xln_rscore_engine::DisputeProofBody) -> DisputeFinalizedEvent {
    DisputeFinalizedEvent {
        metadata: metadata(11),
        sender: owner(),
        counterentity: peer(),
        initial_nonce: BigInt::from(3),
        initial_proofbody_hash: prefixed_hex(&body_hash(body)),
        final_proofbody_hash: prefixed_hex(&body_hash(body)),
        finalization_evidence_hash: prefixed_hex(&[0x77; 32]),
        final_proofbody: event_body(body),
        batch_nonce: Some(1),
    }
}

fn evidence_of(event: &DisputeFinalizedEvent) -> DisputeFinalizationEvidence {
    DisputeFinalizationEvidence {
        sender: event.sender.clone(),
        counterentity: event.counterentity.clone(),
        initial_nonce: "3".into(),
        final_nonce: "3".into(),
        initial_proofbody_hash: event.initial_proofbody_hash.clone(),
        final_proofbody_hash: event.final_proofbody_hash.clone(),
        proposer_is_left: true,
        left_arguments: "0x".into(),
        right_arguments: "0x".into(),
        started_by_left: true,
        sig: "0x12".into(),
    }
}

/// Every later event of a range sees what the earlier ones left.
#[test]
fn start_counter_and_finality_of_one_range_build_on_each_other() {
    let body = engine_body(7, Vec::new());
    let mut range = Range::new(1_000);
    range.state.j_batch_state = Some(JBatchState {
        entity_nonce: Some(0),
        ..Default::default()
    });
    range
        .started(&started(owner(), 3, false, &body))
        .expect("started");
    let counter = CounterDisputeRegisteredEvent {
        metadata: metadata(10),
        sender: peer(),
        counterentity: owner(),
        nonce: 3,
        proposer_is_left: true,
        proofbody_hash: body_hash(&body),
        counter_proofbody: event_body(&body),
    };
    range
        .apply(|state, context| apply_counter_dispute_registered(state, context, &counter))
        .expect("counter");
    let selected = range.view().active_dispute.clone().expect("active");
    assert_eq!(selected.u64_field("selectedCounterNonce"), Some(3));
    assert_eq!(
        selected.bool_field("selectedCounterProposerIsLeft"),
        Some(true)
    );

    let finality = finalized(&body);
    let evidence = evidence_of(&finality);
    for (evidence, expected) in [
        (Vec::new(), "EVIDENCE_MISSING"),
        (
            vec![evidence.clone(), evidence.clone()],
            "EVIDENCE_AMBIGUOUS",
        ),
    ] {
        let error = range
            .apply(|state, context| {
                apply_dispute_finalized(state, context, None, &finality, &evidence)
            })
            .expect_err("one sidecar per event");
        assert!(error.to_string().contains(expected));
    }
    range.view().queued_settlement = true;
    range
        .apply(|state, context| {
            apply_dispute_finalized(state, context, None, &finality, &[evidence])
        })
        .expect("finality");
    assert!(matches!(
        range.mutations.as_slice(),
        [(
            account,
            AccountEnvelopeMutation::ApplyDisputeFinality(AccountDisputeFinality {
                finalized_j_nonce: 1_099_511_627_776,
                finalized_token_ids,
            })
        )] if account == &peer() && finalized_token_ids == &[TokenId::new(1).expect("token")]
    ));
    assert_eq!(
        range.messages(),
        [
            "↻ Synced J batch nonce from event (0 → 1)",
            "🧹 Invalidated stale settlement intent after dispute finality with 2222",
            "✅ DISPUTE FINALIZED with 2222 (nonce 3)",
        ]
    );
}

#[test]
fn a_start_on_chain_retires_our_overtaken_start() {
    let body = engine_body(7, Vec::new());
    let event = started(peer(), 3, false, &body);
    let holding = || JBatch {
        dispute_starts: vec![start_proof([1; 32])],
        ..Default::default()
    };
    // A draft that never left only loses the row: no new broadcast, same status.
    let mut range = Range::new(1_000);
    range.state.j_batch_state = Some(JBatchState {
        batch: holding(),
        status: crate::JBatchStatus::Failed,
        ..Default::default()
    });
    range.started(&event).expect("started");
    assert!(range.batch().dispute_starts.is_empty() && range.outputs.is_empty());
    let j_state = range.state.j_batch_state.as_ref().unwrap();
    assert_eq!(j_state.status, crate::JBatchStatus::Failed);
    assert_eq!(
        range.messages()[0],
        "🧹 Removed 1 stale dispute-start op(s) for 2222"
    );

    // A sealed batch can only revert: its valid rest is queued again.
    let mut range = Range::new(1_000);
    let mut batch = holding();
    batch
        .reserve_to_reserve
        .push(crate::j_batch::ReserveToReserve {
            receiving_entity: [0x55; 32],
            token_id: 1.into(),
            amount: 1.into(),
        });
    range.state.j_batch_state = Some(sent_batch(batch));
    range.started(&event).expect("started");
    let j_state = range.state.j_batch_state.as_ref().unwrap();
    assert!(j_state.sent_batch.is_none());
    assert_eq!(j_state.status, crate::JBatchStatus::Accumulating);
    assert_eq!(j_state.recovery_batches.len(), 1);
    assert_eq!(j_state.recovery_batches[0].reserve_to_reserve.len(), 1);
    assert_eq!(range.outputs.len(), 1);
}

fn sent_batch(batch: JBatch) -> JBatchState {
    JBatchState {
        sent_batch: Some(crate::SentJBatch {
            batch_hash: [0x44; 32],
            encoded_batch: Vec::new(),
            batch,
            entity_nonce: 3,
            first_submitted_at: 1,
            last_submitted_at: 2,
            submit_attempts: 1,
            fee_overrides: None,
            transaction_hash: None,
            last_failure: None,
            terminal_failure: None,
        }),
        status: crate::JBatchStatus::Sent,
        ..Default::default()
    }
}

fn close_for(counterentity: [u8; 32], nonce: u64, proposer_is_left: bool) -> JBatch {
    let body = engine_body(7, Vec::new());
    JBatch {
        dispute_finalizations: vec![FinalDisputeProof {
            counterentity,
            initial_nonce: 3.into(),
            final_nonce: nonce.into(),
            proposer_is_left,
            initial_proofbody_hash: body_hash(&body),
            final_proofbody: crate::proof_body_from_engine(body).expect("body"),
            starter_arguments: Vec::new(),
            other_arguments: Vec::new(),
            sig: Vec::new(),
            started_by_left: true,
            cooperative: false,
            submit_not_before_timestamp: None,
        }],
        ..Default::default()
    }
}

fn observe_counter_after_deadline(batch: JBatchState) -> Range {
    let body = engine_body(7, Vec::new());
    let mut range = Range::new(1_000);
    range
        .started(&started(owner(), 3, false, &body))
        .expect("started");
    // The first deadline already fired. No hook remains to redraft this close.
    range.state.timestamp = 130_000;
    range.state.crontab = Some(crate::CrontabState::default());
    range.state.j_batch_state = Some(batch);
    set_object_field(
        range.view().active_dispute.as_mut().expect("active"),
        "finalizeQueued",
        CanonicalValue::Bool(true),
    )
    .expect("queued");
    let event = CounterDisputeRegisteredEvent {
        metadata: metadata(10),
        sender: peer(),
        counterentity: owner(),
        nonce: 4,
        proposer_is_left: true,
        proofbody_hash: body_hash(&body),
        counter_proofbody: event_body(&body),
    };
    range
        .apply(|state, context| apply_counter_dispute_registered(state, context, &event))
        .expect("counter");
    range
}

#[test]
fn observed_counter_rearms_the_deadline_for_every_retired_close() {
    let stale = close_for([0x22; 32], 3, false);
    for queued in [
        sent_batch(stale.clone()),
        sent_batch(close_for([0x22; 32], 3, true)),
        JBatchState {
            batch: stale,
            ..Default::default()
        },
        JBatchState {
            batch: close_for([0x22; 32], 4, false),
            ..Default::default()
        },
    ] {
        let range = observe_counter_after_deadline(queued);
        let batch = range.state.j_batch_state.as_ref().expect("batch");
        assert!(batch.sent_batch.is_none());
        assert!(batch.batch.dispute_finalizations.is_empty());
        assert!(batch.recovery_batches.is_empty());
        let hooks = &range.state.crontab.as_ref().expect("crontab").hooks;
        assert_eq!(hooks.due(130_000).count(), 0);
        assert_eq!(hooks.len(), 1);
        let wake = hooks.due(130_001).next().expect("replacement deadline");
        assert_eq!(wake.id, format!("dispute-deadline:{}", peer()));
        assert_eq!(
            wake.kind,
            ScheduledHookKind::DisputeDeadline { account_id: peer() }
        );
    }
}

#[test]
fn observed_counter_preserves_matching_and_unrelated_closes_without_a_wake() {
    for batch in [
        close_for([0x22; 32], 4, true),
        close_for([0x44; 32], 3, false),
    ] {
        let range = observe_counter_after_deadline(sent_batch(batch.clone()));
        let queued = range.state.j_batch_state.as_ref().expect("batch");
        assert_eq!(queued.sent_batch.as_ref().expect("sent").batch, batch);
        assert!(
            range
                .state
                .crontab
                .as_ref()
                .expect("crontab")
                .hooks
                .is_empty()
        );
    }
}

/// We (left) hold N4 of the peer. The chain shows a dispute from N3, whose body our state does not have.
fn started_behind_our_proof(sender: String, counter: (Vec<u8>, [u8; 32])) -> Range {
    // An open payment: without one the wallet closes with N4 at once and queues no answer.
    let mut range = counter_range_at(101_000, &engine_body(9, vec![payment_clause([0x61; 32])]));
    let mut event = started(sender, 3, false, &engine_body(7, Vec::new()));
    (
        event.starter_counter_arguments,
        event.starter_counter_proofbody_hash,
    ) = counter;
    range.started(&event).expect("certified start");
    range
}

/// The peer starts with an old state, so our answer and the exit with the old body are queued. Another device of
/// ours answers first with a state that this wallet does not know, and then everybody else disappears.
#[test]
fn an_unknown_answer_replaces_the_queued_answer_and_the_exit_with_the_started_body() {
    let zero = || Token::Uint(U256::zero());
    let swap = Token::Tuple(vec![
        zero(),
        zero(),
        Token::Uint(100.into()),
        zero(),
        Token::Uint(200.into()),
    ]);
    let mut swaps = clause(Vec::new(), Vec::new());
    swaps.encoded_batch = ethabi::encode(&[Token::Tuple(vec![
        Token::Array(Vec::new()),
        Token::Array(vec![swap]),
        Token::Array(Vec::new()),
        Token::Array(Vec::new()),
    ])]);
    let answer = engine_body(8, vec![swaps]);
    let mut range = started_behind_our_proof(peer(), (vec![0x12, 0x34], body_hash(&answer)));
    let batch = range.batch();
    assert_eq!(batch.counter_disputes[0].counter_nonce, U256::from(4_u8));
    assert_eq!(batch.dispute_finalizations[0].final_nonce, 3.into());
    let event = CounterDisputeRegisteredEvent {
        metadata: metadata(10),
        sender: owner(),
        counterentity: peer(),
        nonce: 5,
        proposer_is_left: true,
        proofbody_hash: body_hash(&answer),
        counter_proofbody: event_body(&answer),
    };
    range
        .apply(|state, context| apply_counter_dispute_registered(state, context, &event))
        .expect("answer");
    let batch = range.batch();
    let times = batch
        .dispute_finalizations
        .iter()
        .map(|exit| exit.submit_not_before_timestamp);
    assert_eq!(times.collect::<Vec<_>>(), [Some(140)]);
    // Same exact ABI vector as dispute-pending-exit.test.ts.
    assert_eq!(
        prefixed_hex(&Keccak256::digest(crate::encode_j_batch(&batch).unwrap())),
        "0x4201b48bc49b26e0d6554228684f24102b9b79b00850afbd4fff859e84a23d94"
    );
    let hooks = &range.state.crontab.as_ref().expect("crontab").hooks;
    assert_eq!(hooks.due(101_001).count(), 1);
}

/// A batch of ours that was dropped can leave the mark `finalizeQueued` behind, with nothing queued and no wake.
#[test]
fn the_exit_after_an_unknown_answer_asks_for_its_own_wake() {
    let mut range = started_behind_our_proof(peer(), (Vec::new(), [0; 32]));
    range.state.j_batch_state = Some(JBatchState::default());
    range.state.crontab = Some(crate::CrontabState::default());
    set_object_field(
        range.view().active_dispute.as_mut().expect("active"),
        "finalizeQueued",
        CanonicalValue::Bool(true),
    )
    .expect("queued");
    let answer = engine_body(8, Vec::new());
    let event = CounterDisputeRegisteredEvent {
        metadata: metadata(10),
        sender: owner(),
        counterentity: peer(),
        nonce: 5,
        proposer_is_left: true,
        proofbody_hash: body_hash(&answer),
        counter_proofbody: event_body(&answer),
    };
    range
        .apply(|state, context| apply_counter_dispute_registered(state, context, &event))
        .expect("answer");
    assert_eq!(range.batch().dispute_finalizations.len(), 1);
    let hooks = &range.state.crontab.as_ref().expect("crontab").hooks;
    assert_eq!(hooks.due(101_001).count(), 1);
}

/// Only the side that did not start may answer, so a stronger proof of the peer is no way out of our own dispute.
#[test]
fn a_restored_starter_closes_its_unknown_start_although_it_holds_a_stronger_proof_of_the_peer() {
    let batch = started_behind_our_proof(owner(), (Vec::new(), [0; 32])).batch();
    assert!(batch.counter_disputes.is_empty());
    let [exit] = batch.dispute_finalizations.as_slice() else {
        panic!("one exit");
    };
    assert_eq!(exit.final_nonce, 3.into());
    assert_eq!(exit.submit_not_before_timestamp, Some(150));
}
