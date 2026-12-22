use super::*;
use crate::j_submit::{
    GovernanceResultData, GovernanceResultOutcome, JSubmitConfig, JSubmitError, JSubmitOutcome,
    JSubmitter, apply_governance_result, decode_pending_governance_attempts,
    register_governance_attempt,
};
use crate::{
    JWatcherError, JsonRpc, RuntimeLimits, RuntimeReplica, canonical_value_from_tagged_json,
};
use sha3::{Digest, Keccak256};
use std::cell::RefCell;
use std::collections::VecDeque;
use xln_rscore_entity_kernel::EntityCanonicalCollection;

const RATIO: u16 = 0x1000;
const DEADLINE: u64 = 1_233;
const SENT_AT: u64 = 1_173_000;

/// The one Entity of the replica is the Target user on chain 2.
fn target_user() -> (RuntimeReplica, DurableGovernanceAttempt, Value) {
    let mut replica = crate::machine::tests::replica(RuntimeLimits::default()).unwrap();
    let key = replica.state.e_replicas.keys().next().unwrap().clone();
    let config = json!({"name":"Target", "chainId":2, "depositoryAddress":hex(&[0x11;20])});
    let live = replica.e_replicas.get_mut(&key).unwrap();
    live.entity_consensus.state.authority.config.jurisdiction =
        Some(canonical_value_from_tagged_json(&config).unwrap());
    let registration = HashLadderRegistration {
        full_hash: [0x22; 32],
        partial_root: [0; 32],
        deadline: DEADLINE,
        witness: HashLadderWitness {
            fill_ratio: RATIO,
            full_secret: [0; 32],
            reveals: [[0x44; 32]; 4],
        },
    };
    let route = json!({"status":"resting",
        "target":{"jurisdiction":format!("stack:2:{}",hex(&[0x11;20])),
            "entityId":hex(&[0x33; 32]),"counterpartyEntityId":hex(&key.entity_id)},
        "targetPull":{"fullHash":hex(&registration.full_hash),"deadline":registration.deadline,
            "partialRoot":hex(&registration.partial_root)}});
    let attempt = prepare_target_reveal(
        "Target".into(),
        key.entity_id,
        registration,
        key.signer_id.clone(),
        SENT_AT,
    )
    .unwrap();
    (replica, attempt, route)
}

fn store(replica: &mut RuntimeReplica, route: &Value) {
    let mut routes = EntityCanonicalCollection::empty();
    let route = canonical_value_from_tagged_json(route).unwrap();
    routes.insert("route".into(), route).unwrap();
    let state = replica.state.e_replicas.values_mut().next().unwrap();
    state.entity.cross_jurisdiction_swaps = Some(routes);
}

fn with(route: &Value, path: &str, name: &str, value: Value) -> Value {
    let mut route = route.clone();
    route.pointer_mut(path).unwrap()[name] = value;
    route
}

#[test]
fn only_the_slot_of_its_own_target_leg_retires_a_publication() {
    let (mut replica, attempt, route) = target_user();
    let retired =
        |replica: &RuntimeReplica| is_target_reveal_retired(replica, &attempt, SENT_AT).unwrap();
    assert!(!retired(&replica));
    let paid = with(&route, "", "targetRegistryFillRatio", json!(RATIO));
    let other_name = DurableGovernanceAttempt {
        jurisdiction_name: "Another".into(),
        ..attempt.clone()
    };
    for (case, stored, expected) in [
        ("nothing registered", route.clone(), false),
        ("the ratio it carries", paid.clone(), true),
        (
            "a higher one, whoever wrote it",
            with(&route, "", "targetRegistryFillRatio", json!(65_535)),
            true,
        ),
        (
            "a lower one",
            with(&route, "", "targetRegistryFillRatio", json!(RATIO - 1)),
            false,
        ),
        (
            "the other leg",
            with(&route, "", "sourceRegistryFillRatio", json!(65_535)),
            false,
        ),
        (
            "another chain",
            with(&paid, "/target", "jurisdiction", json!("stack:3:wrong")),
            false,
        ),
        (
            "another ladder",
            with(&paid, "/targetPull", "fullHash", json!(hex(&[0x88; 32]))),
            false,
        ),
        (
            "the second before",
            with(&paid, "/targetPull", "deadline", json!(DEADLINE - 1)),
            false,
        ),
        (
            "the second after",
            with(&paid, "/targetPull", "deadline", json!(DEADLINE + 1)),
            false,
        ),
        (
            "a settled route",
            with(&route, "", "status", json!("settled")),
            true,
        ),
        (
            "a cancelled route",
            with(&route, "", "status", json!("cancelled")),
            true,
        ),
        (
            "an expired route",
            with(&route, "", "status", json!("expired")),
            true,
        ),
    ] {
        store(&mut replica, &stored);
        assert_eq!(retired(&replica), expected, "{case}");
        assert!(!is_target_reveal_retired(&replica, &other_name, SENT_AT).unwrap());
    }
}

#[test]
fn a_publication_lives_through_its_deadline_second_and_no_longer() {
    let (mut replica, attempt, route) = target_user();
    store(&mut replica, &route);
    for (now, retired) in [
        (DEADLINE * 1_000 + 999, false),
        ((DEADLINE + 1) * 1_000, true),
    ] {
        assert_eq!(
            is_target_reveal_retired(&replica, &attempt, now).unwrap(),
            retired
        );
    }
}

/// A Hub that raises its reveal step by step costs the user no transaction per step.
#[test]
fn a_scheduled_publication_gives_way_to_a_higher_one_at_once() {
    let (mut replica, attempt, route) = target_user();
    register_governance_attempt(&mut replica, &attempt).unwrap();
    let before = SENT_AT - 1;
    replica.state.timestamp = before;
    let due = |replica: &RuntimeReplica, now: u64| {
        due_target_reveals(replica, now, &VecDeque::new()).unwrap()
    };
    let latched = |ratio: u16| with(&route, "", "targetReveal", json!({"fillRatio":ratio}));
    store(&mut replica, &latched(RATIO));
    assert!(due(&replica, before).is_empty());
    assert_eq!(due(&replica, SENT_AT), std::slice::from_ref(&attempt));
    store(&mut replica, &latched(RATIO + 1));
    // It waits for no send time: the result takes it out of the outbox without a transaction.
    assert_eq!(due(&replica, before), std::slice::from_ref(&attempt));
    // One that was already sent may still need a resend.
    assert!(!is_target_reveal_retired(&replica, &attempt, SENT_AT).unwrap());

    let result = GovernanceResultData {
        jurisdiction_name: attempt.jurisdiction_name.clone(),
        entity_id: hex(&attempt.shareholder_entity_id),
        signer_id: hex(&attempt.signer_id),
        proposal_hash: hex(&attempt.proposal_hash),
        payload_hash: hex(&attempt.payload_hash),
        attempt_id: attempt.attempt_id.clone(),
        attempt_number: 1,
        attempted_at: attempt.attempted_at,
        outcome: GovernanceResultOutcome::Reconciled,
        message: None,
        adapter_failure: None,
        transaction_hash: None,
    };
    apply_governance_result(&mut replica, &result, before).unwrap();
    let pending = decode_pending_governance_attempts(replica.durable.infrastructure()).unwrap();
    assert!(pending.is_empty());
}

/// The slot can be filled before the publication is final, by anyone. Its gas is then not paid.
#[test]
fn a_slot_that_pays_enough_is_only_read() {
    /// Answers the reads and refuses to estimate the transaction.
    struct Chain {
        written: u16,
        asked: RefCell<Vec<(String, Value)>>,
    }
    impl JsonRpc for Chain {
        fn call(&self, method: &str, params: Value) -> Result<Value, JWatcherError> {
            let request = (method.to_string(), params[0].clone());
            self.asked.borrow_mut().push(request);
            match method {
                "eth_call" => Ok(json!(format!("{:#066x}", self.written))),
                "eth_getBalance" => Ok(json!("0x1")),
                _ => Err(JWatcherError::Rpc("refused".into())),
            }
        }
    }
    let (_, attempt, _) = target_user();
    let PublicationPayload::TargetReveal { registration } = &attempt.payload else {
        panic!("a reveal");
    };
    let key = [0x21; 32];
    let config = JSubmitConfig {
        chain_id: 2,
        depository_address: [0x11; 20],
        operator_private_key: key,
        max_fee_per_gas: 1.into(),
        gas_headroom_bps: 12_000,
    };
    // Both calls as the contract ABI encodes them in TypeScript.
    let slot_read = concat!(
        "0x85a77d233ce992a2ff7a827e1758bb768873236a5a08de2ac7550ad6d6e12be43dde299e",
        "00000000000000000000000000000000000000000000000000000000000004d1"
    );
    let write_hash = "0xaa866e8610027930e94b6cd97bc795283f8f7467af95f537a45bbedc97c85132";
    for (written, sends) in [
        (0, true),
        (RATIO - 1, true),
        (RATIO, false),
        (65_535, false),
    ] {
        let chain = Chain {
            written,
            asked: RefCell::default(),
        };
        let outcome = JSubmitter::new(&chain, config.clone())
            .unwrap()
            .submit_target_reveal(registration, &key);
        let asked = chain.asked.into_inner();
        let depository = json!(hex(&[0x11; 20]));
        assert_eq!(asked[0].0, "eth_call");
        assert_eq!(asked[0].1, json!({"to":depository,"data":slot_read}));
        if sends {
            assert!(matches!(outcome, Err(JSubmitError::Rpc(_))));
            let (method, transaction) = asked.last().unwrap();
            assert_eq!(method, "eth_estimateGas");
            assert_eq!(transaction["to"], depository);
            let data = transaction["data"].as_str().unwrap();
            let data = hex::decode(data.trim_start_matches("0x")).unwrap();
            assert_eq!(hex(&Keccak256::digest(data)), write_hash);
        } else {
            assert_eq!(outcome, Ok(JSubmitOutcome::AwaitingAuthenticatedEvidence));
            assert_eq!(asked.len(), 1);
        }
    }
}
