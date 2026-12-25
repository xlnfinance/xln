//! Rust replay of `rscore/fixtures/account-semantics/refusals.ts`: the exact
//! text of every refusal a peer can sign into the Account leaf, and who may
//! sign what while a settlement is released.

use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;
use xln_rscore_engine::{
    AccountDisputeConfig, AccountDomain, AccountExecutionContext, AccountIdentity, AccountReplica,
    AccountState, AccountVerdict, Delta, DepositoryAddress, EntityId, SequentialAccountEngine,
    SettlementExecutionContext, Side, SwapMarketPolicy, SwapToken, TokenId, WatchSeed,
    build_settlement_hanko_draft,
};
use xln_rscore_runtime::{decode_account_input_row, decode_account_tx_json};

const FIXTURE: &str = include_str!("../../../fixtures/account-semantics/refusals-v1.json");
const SETTLEMENT: SettlementExecutionContext = SettlementExecutionContext {
    next_proof_nonce: 0,
    current_dispute_proof_nonce: None,
    counterparty_dispute_proof_nonce: None,
    proposer_board_authority: None,
    replays_own_proposal: false,
};

#[derive(Deserialize)]
struct Fixture {
    decode: Vec<Decode>,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Decode {
    tx: Value,
    accepted: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Parties {
    left: String,
    right: String,
    chain_id: u64,
    depository: String,
    watch_seed: String,
    clause_evaluator: String,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    account: Parties,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Step {
    tx: Value,
    by_left: bool,
    timestamp: u64,
    refused: Option<String>,
    /// What the owner reads; recorded for collateral requests only.
    events: Option<Vec<String>>,
    account_state_root: String,
    next: Option<NextSignatures>,
}

#[derive(Deserialize)]
struct NextSignatures {
    left: Value,
    right: Value,
}

fn replica(parties: &Parties, side: Side) -> AccountReplica {
    let entity = |text: &str| EntityId::parse(text).expect("fixture Entity");
    let identity = AccountIdentity::new(
        AccountDomain::new(
            parties.chain_id,
            DepositoryAddress::parse(&parties.depository).expect("fixture depository"),
        )
        .expect("fixture domain"),
        entity(&parties.left),
        entity(&parties.right),
        WatchSeed::parse(&parties.watch_seed).expect("fixture watch seed"),
    )
    .expect("fixture identity");
    let zero = || 0.into();
    let delta = Delta::new(
        TokenId::new(1).expect("token"),
        1_000.into(),
        zero(),
        zero(),
        500.into(),
        500.into(),
        zero(),
        zero(),
        zero(),
        zero(),
    )
    .expect("fixture delta");
    let owner = match side {
        Side::Left => &parties.left,
        Side::Right => &parties.right,
    };
    let state = AccountState::new(
        identity,
        AccountDisputeConfig::new(10, 10).expect("fixture dispute config"),
        vec![delta],
    )
    .expect("fixture state");
    let mut replica = AccountReplica::new(entity(owner), state).expect("fixture replica");
    let clause_evaluator = hex::decode(parties.clause_evaluator.trim_start_matches("0x"));
    replica.set_clause_evaluator(
        clause_evaluator
            .expect("fixture clause evaluator")
            .try_into()
            .expect("20 bytes"),
    );
    replica
}

fn market() -> Arc<SwapMarketPolicy> {
    let token = |token_id, decimals, liquid| SwapToken {
        token_id,
        decimals,
        liquid,
    };
    let tokens = vec![token(1, 6, true), token(2, 18, false), token(3, 6, true)];
    Arc::new(SwapMarketPolicy::new(tokens, Vec::new()))
}

/// What this side would sign next, or why it may not.
fn next_signatures(replica: &AccountReplica) -> Value {
    match build_settlement_hanko_draft(replica, &SETTLEMENT) {
        Ok(draft) => [
            draft.settlement_hash.map(|_| "settlement"),
            draft.dispute_hash.map(|_| "dispute"),
        ]
        .into_iter()
        .flatten()
        .collect(),
        Err(reason) => Value::String(reason),
    }
}

#[test]
fn amounts_and_token_ids_die_at_the_same_boundary_as_in_typescript() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("shared fixture");
    assert!(fixture.decode.iter().any(|row| row.accepted));
    assert!(fixture.decode.iter().any(|row| !row.accepted));
    for Decode { tx, accepted } in &fixture.decode {
        assert_eq!(decode_account_tx_json(tx, 0).is_ok(), *accepted, "{tx}");
    }
}

#[test]
fn peer_refusals_and_settlement_release_order_match_typescript() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("shared fixture");
    for case in &fixture.cases {
        let mut sides = [Side::Left, Side::Right].map(|side| replica(&case.account, side));
        for (index, step) in case.steps.iter().enumerate() {
            let label = format!("{}#{index}", case.name);
            let tx = decode_account_tx_json(&step.tx, 0).expect(&label);
            let proposer = if step.by_left {
                Side::Left
            } else {
                Side::Right
            };
            let now = step.timestamp;
            let context = AccountExecutionContext::with_market(now, now, 10, 0, 10, market())
                .with_settlement(SETTLEMENT);
            for side in &mut sides {
                let applied =
                    SequentialAccountEngine::apply_with_context(side, proposer, &tx, &context)
                        .expect("a peer transaction is never an engine fault");
                let refused = match applied.verdict() {
                    AccountVerdict::Applied => None,
                    AccountVerdict::Rejected(rejection) => Some(rejection.message()),
                };
                assert_eq!(refused, step.refused, "{label}");
                if let Some(events) = &step.events {
                    assert_eq!(applied.events(), events, "{label}");
                }
                if let Some(committed) = applied.committed() {
                    *side = committed;
                }
                let root = side.state().payment_profile_account_state_root();
                assert_eq!(
                    format!("0x{}", hex::encode(root.expect("state root"))),
                    step.account_state_root,
                    "{label}"
                );
            }
            if let Some(next) = &step.next {
                assert_eq!(next_signatures(&sides[0]), next.left, "{label} left");
                assert_eq!(next_signatures(&sides[1]), next.right, "{label} right");
            }
        }
    }
}

#[derive(Deserialize)]
struct Door {
    samples: Vec<DoorSample>,
}

#[derive(Deserialize)]
struct DoorSample {
    name: String,
    input: Value,
    fields: Vec<DoorField>,
}

#[derive(Deserialize)]
struct DoorField {
    path: Vec<Value>,
    junk: Vec<Junk>,
}

#[derive(Deserialize)]
struct Junk {
    value: Option<Value>,
    accepted: bool,
}

fn with_junk(input: &Value, path: &[Value], junk: Option<&Value>) -> Value {
    let mut copy = input.clone();
    let (last, parents) = path.split_last().expect("a field");
    let index = |key: &Value| usize::try_from(key.as_u64().expect("index")).expect("index");
    let parent = parents
        .iter()
        .fold(&mut copy, |value, key| match key.as_str() {
            Some(key) => &mut value[key],
            None => &mut value[index(key)],
        });
    match (parent, junk) {
        (Value::Object(fields), Some(junk)) => {
            fields.insert(last.as_str().expect("name").into(), junk.clone());
        }
        (Value::Object(fields), None) => {
            fields.remove(last.as_str().expect("name"));
        }
        (Value::Array(rows), Some(junk)) => rows[index(last)] = junk.clone(),
        (Value::Array(rows), None) => {
            rows.remove(index(last));
        }
        _ => panic!("a field stands in an object or an array"),
    }
    copy
}

#[test]
fn every_field_of_a_peer_meets_the_same_door_as_in_typescript() {
    let door: Door = serde_json::from_str(include_str!(
        "../../../fixtures/account-semantics/door-v1.json"
    ))
    .expect("shared fixture");
    let mut different = Vec::new();
    for sample in &door.samples {
        let owner = sample.input["toEntityId"].as_str().expect("owner");
        let accepts = |input: &Value| decode_account_input_row(owner, 0, input).is_ok();
        assert!(accepts(&sample.input), "{}", sample.name);
        for DoorField { path, junk } in &sample.fields {
            for Junk { value, accepted } in junk {
                if accepts(&with_junk(&sample.input, path, value.as_ref())) != *accepted {
                    different.push(format!("{} {path:?} {value:?} TS={accepted}", sample.name));
                }
            }
        }
    }
    assert!(different.is_empty(), "{}", different.join("\n"));
}
