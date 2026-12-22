use std::collections::{BTreeMap, BTreeSet};

use num_bigint::BigInt;
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest as _, Sha256};
use xln_rscore_engine::{Side, SwapOfferSnapshot, canonical_tx_digest};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

use super::*;
use crate::local_financial::LocalAccountFinancialView;

mod refusals;

const FIXTURE: &str = include_str!("../../../../fixtures/cross-j-entity-kinds/group-d-v1.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    version: u64,
    canonical_source: String,
    seed: String,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    name: String,
    signer_id: String,
    authority_jurisdiction: Value,
    before: StateProjection,
    tx: Value,
    after: StateProjection,
    events: Vec<EventProjection>,
    effects: EffectsProjection,
    outbox: OutboxProjection,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StateProjection {
    entity_id: String,
    timestamp: u64,
    known_accounts: Vec<String>,
    accounts: Vec<AccountProjection>,
    cross_jurisdiction_swaps: CollectionProjection,
    cross_jurisdiction_authorizations: CollectionProjection,
    cross_jurisdiction_book_admissions: CollectionProjection,
    cross_jurisdiction_wakes: Vec<(String, u64)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountProjection {
    account_id: String,
    account_state_root: String,
    entity_leaf: String,
    status: String,
    dispute_prepare: Value,
    active_dispute: Value,
}

#[derive(Deserialize)]
struct CollectionProjection {
    entries: Vec<(String, Value)>,
    root: Option<String>,
}

#[derive(Deserialize)]
struct EventProjection {
    #[serde(rename = "type")]
    kind: String,
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EffectsProjection {
    storage_changes: Vec<Value>,
    candidate_effects: Vec<Value>,
    swap_offers_created: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutboxProjection {
    hashes_to_sign: Vec<Value>,
    target_reveals: Vec<Value>,
    outputs: Vec<Value>,
    account_txs: Vec<AccountTxProjection>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountTxProjection {
    account_id: String,
    tx_digest: String,
}

fn canonical(value: &Value) -> CanonicalValue {
    match value {
        Value::Null => CanonicalValue::Null,
        Value::Bool(value) => CanonicalValue::Bool(*value),
        Value::Number(value) => {
            let value = if let Some(value) = value.as_u64() {
                CanonicalNumber::try_from_u64(value).expect("safe fixture integer")
            } else {
                CanonicalNumber::try_from_i64(value.as_i64().expect("fixture integer"))
                    .expect("safe fixture integer")
            };
            CanonicalValue::Number(value)
        }
        Value::String(value) => CanonicalValue::String(value.clone()),
        Value::Array(values) => CanonicalValue::Array(values.iter().map(canonical).collect()),
        Value::Object(fields)
            if fields.get("__xlnType").and_then(Value::as_str) == Some("BigInt") =>
        {
            CanonicalValue::BigInt(
                fields["value"]
                    .as_str()
                    .expect("BigInt fixture value")
                    .parse()
                    .expect("BigInt fixture decimal"),
            )
        }
        Value::Object(fields) => CanonicalValue::Object(
            fields
                .iter()
                .map(|(key, value)| (key.clone(), canonical(value)))
                .collect(),
        ),
    }
}

fn collection(projection: &CollectionProjection) -> Option<EntityCanonicalCollection> {
    projection.root.as_ref()?;
    let mut collection = EntityCanonicalCollection::empty();
    for (key, value) in &projection.entries {
        collection
            .insert(key.clone(), canonical(value))
            .expect("fixture collection value");
    }
    Some(collection)
}

fn state(projection: &StateProjection) -> EntityStateSlice {
    let mut state = EntityStateSlice::empty(&projection.entity_id, projection.timestamp);
    for account_id in &projection.known_accounts {
        state.known_accounts.insert(account_id.clone());
    }
    state.cross_jurisdiction_swaps = collection(&projection.cross_jurisdiction_swaps);
    state.cross_jurisdiction_authorizations =
        collection(&projection.cross_jurisdiction_authorizations);
    state.cross_jurisdiction_book_admissions =
        collection(&projection.cross_jurisdiction_book_admissions);
    state
}

fn authority(signer_id: &str, jurisdiction: &Value) -> EntityFrameAuthority {
    EntityFrameAuthority {
        config: crate::EntityConsensusConfig {
            mode: crate::ConsensusMode::ProposerBased,
            threshold: 1,
            validators: vec![signer_id.to_string()],
            shares: BTreeMap::from([(signer_id.to_string(), 1)]),
            jurisdiction: Some(canonical(jurisdiction)),
        },
        leader_state: crate::EntityLeaderState {
            active_validator_id: signer_id.to_string(),
            view: 0,
            changed_at_height: 0,
        },
    }
}

fn tx(value: &Value) -> CanonicalEntityTx {
    let kind = EntityTxKind::parse(value["type"].as_str().expect("fixture tx type"))
        .expect("known fixture tx type");
    CanonicalEntityTx::from_frame_projection(kind, canonical(&value["data"]))
        .expect("canonical fixture tx")
}

fn route_from(state: &EntityStateSlice, tx: &CanonicalEntityTx) -> Option<CanonicalValue> {
    state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|routes| routes.text_entries().ok())
        .and_then(|entries| entries.into_iter().next().map(|(_, route)| route))
        .or_else(|| {
            tx.frame_data()
                .and_then(|data| field(data, "route"))
                .cloned()
        })
}

fn empty_account_view(owner_is_left: bool) -> LocalAccountFinancialView {
    LocalAccountFinancialView {
        stage1_settled_outbound_lock_ids: Default::default(),
        dispute_config: xln_rscore_engine::AccountDisputeConfig::new(10, 10).unwrap(),
        lending: Default::default(),
        active: true,
        owner_side: if owner_is_left {
            Side::Left
        } else {
            Side::Right
        },
        owner_out_capacity: BTreeMap::new(),
        owner_peer_credit_limit: BTreeMap::new(),
        settlement_workspace: None,
        settlement_transition_pending: false,
        settlement_auto_approvable: None,
        queued_debits: Default::default(),
        settlement_execution: Err("group-d fixture has no settlement".into()),
        auto_rebalance: Vec::new(),
        rebalance_active_quote: None,
        submitted_rebalance_tokens: Vec::new(),
        htlc_locks: BTreeMap::new(),
        pending_htlc_lock_ids: Default::default(),
        pulls: BTreeMap::new(),
        swap_offers: BTreeMap::new(),
        pending_cross_pull_close_ids: BTreeSet::new(),
        queued_order_ids: Default::default(),
        outstanding_txs: 0,
        staged: Vec::new(),
        pull_preflights: Vec::new(),
        delta_token_ids: Vec::new(),
        dispute: None,
    }
}

fn held_account_views(
    case_name: &str,
    state: &EntityStateSlice,
    transaction: &CanonicalEntityTx,
) -> BTreeMap<String, LocalAccountFinancialView> {
    let Some(route) = route_from(state, transaction) else {
        return state
            .known_accounts
            .iter()
            .map(|account_id| {
                (
                    account_id.clone(),
                    empty_account_view(state.entity_id < *account_id),
                )
            })
            .collect();
    };
    let local = normalized(&state.entity_id);
    let source_user = nested_text(&route, "source", "entityId").map(normalized);
    let source_hub = nested_text(&route, "source", "counterpartyEntityId").map(normalized);
    let target_hub = nested_text(&route, "target", "entityId").map(normalized);
    let target_user = nested_text(&route, "target", "counterpartyEntityId").map(normalized);
    let mut views = BTreeMap::new();
    for account_id in state.known_accounts.iter() {
        let mut view = empty_account_view(local < normalized(account_id));
        if transaction.kind == EntityTxKind::PrepareCrossJurisdictionSwap {
            let (left, right) = xln_rscore_engine::cross_j_route::canonical_dispute_config(
                &route,
                "sourceDisputeConfig",
            )
            .unwrap_or((10, 10));
            view.dispute_config =
                xln_rscore_engine::AccountDisputeConfig::new(u64::from(left), u64::from(right))
                    .unwrap();
        }
        if case_name == "crossJurisdictionForceSiblingDispute" {
            view.dispute = Some(xln_rscore_batch::ResidentAccountDisputeView {
                owner_is_left: view.owner_side == Side::Left,
                pull_ids: field(&route, "sourcePull")
                    .and_then(|pull| text(pull, "pullId"))
                    .map(|pull_id| vec![pull_id.to_string()])
                    .unwrap_or_default(),
                pull_count: usize::from(field(&route, "sourcePull").is_some()),
                ..crate::local_financial::test_fixtures::dispute_view()
            });
        }
        if source_hub.as_deref() == Some(&local) && source_user.as_deref() == Some(account_id) {
            if let Some(pull) = field(&route, "sourcePull")
                && let Some(pull_id) = text(pull, "pullId")
            {
                view.pulls.insert(pull_id.to_string(), CanonicalValue::Null);
            }
            if matches!(
                case_name,
                "crossJurisdictionBookOrderRemoved" | "orderbookSweepCrossJurisdiction"
            ) {
                let offer_id = text(&route, "orderId").unwrap_or_default().to_string();
                view.swap_offers.insert(
                    offer_id.clone(),
                    SwapOfferSnapshot {
                        offer_id,
                        left_entity: source_user.clone().unwrap_or_default(),
                        right_entity: source_hub.clone().unwrap_or_default(),
                        give_token_id: 1,
                        give_token_decimals: 6,
                        give_amount: BigInt::from(1_000),
                        want_token_id: 1,
                        want_token_decimals: 6,
                        want_amount: BigInt::from(900),
                        max_fee: BigInt::from(0),
                        min_net_receive: BigInt::from(900),
                        price_ticks: BigInt::from(900),
                        time_in_force: Some(0),
                        maker_is_left: true,
                        created_height: 0,
                        cross_jurisdiction: Some(route.clone()),
                    },
                );
            }
        }
        if target_hub.as_deref() == Some(&local)
            && target_user.as_deref() == Some(account_id)
            && let Some(pull) = field(&route, "targetPull")
            && let Some(pull_id) = text(pull, "pullId")
        {
            view.pulls.insert(pull_id.to_string(), CanonicalValue::Null);
        }
        views.insert(account_id.clone(), view);
    }
    views
}

/// What the resident round supplies: only the Accounts and offers planning asked for.
fn account_views(
    case_name: &str,
    state: &EntityStateSlice,
    transaction: &CanonicalEntityTx,
) -> BTreeMap<String, LocalAccountFinancialView> {
    let mut held = held_account_views(case_name, state, transaction);
    if transaction.kind == EntityTxKind::CrossJurisdictionForceSiblingDispute {
        return held; // planned with the disputes
    }
    cross_jurisdiction_account_view_requests(state, std::slice::from_ref(transaction))
        .unwrap_or_else(|error| panic!("{case_name}: planning judged the command: {error:?}"))
        .into_iter()
        .map(|request| {
            let mut view = held
                .remove(&request.account_id)
                .unwrap_or_else(|| panic!("{case_name}: no Account {}", request.account_id));
            view.swap_offers
                .retain(|id, _| request.swap_offer_ids.contains(id));
            (request.account_id, view)
        })
        .collect()
}

fn root(collection: &Option<EntityCanonicalCollection>) -> Option<String> {
    collection
        .as_ref()
        .map(|collection| format!("0x{}", hex::encode(collection.root_hash())))
}

fn assert_state(case_name: &str, actual: &EntityStateSlice, expected: &StateProjection) {
    assert_eq!(actual.entity_id, expected.entity_id, "{case_name} entity");
    assert_eq!(
        actual.timestamp, expected.timestamp,
        "{case_name} timestamp"
    );
    assert_eq!(
        root(&actual.cross_jurisdiction_swaps),
        expected.cross_jurisdiction_swaps.root,
        "{case_name} swaps root"
    );
    assert_eq!(
        root(&actual.cross_jurisdiction_authorizations),
        expected.cross_jurisdiction_authorizations.root,
        "{case_name} authorizations root"
    );
    assert_eq!(
        root(&actual.cross_jurisdiction_book_admissions),
        expected.cross_jurisdiction_book_admissions.root,
        "{case_name} admissions root"
    );
    assert_eq!(
        wakes(actual),
        expected.cross_jurisdiction_wakes,
        "{case_name} wakes"
    );
}

fn wakes(state: &EntityStateSlice) -> Vec<(String, u64)> {
    let hooks = &state.crontab.as_ref().expect("fixture").hooks;
    hooks
        .iter()
        .filter_map(|(_, hook)| match &hook.kind {
            crate::ScheduledHookKind::CrossJOrderbookSweep { order_id } => {
                Some((order_id.clone(), hook.trigger_at))
            }
            _ => None,
        })
        .collect()
}

fn assert_events(case: &Case, actual: &[EntityFrameEvent]) {
    assert_eq!(actual.len(), case.events.len(), "{} event count", case.name);
    for (actual, expected) in actual.iter().zip(&case.events) {
        let EntityFrameEvent::Status { message } = actual else {
            panic!("{} expected status event", case.name);
        };
        assert_eq!(expected.kind, "status", "{} event kind", case.name);
        assert_eq!(message, &expected.message, "{} event message", case.name);
    }
}

fn assert_outbox(case: &Case, actual: &CrossJurisdictionApplyResult) {
    let hashes = actual
        .hashes_to_sign
        .iter()
        .map(|h| serde_json::json!({"hash":h.hash,"type":h.kind.as_str(),"context":h.context}))
        .collect::<Vec<_>>();
    assert_eq!(
        hashes, case.outbox.hashes_to_sign,
        "{} signed publication hashes",
        case.name
    );
    let reveals = actual.j_outputs.iter().map(|output| {
        let crate::EntityJOutput::TargetReveal { jurisdiction_name, entity_id, registration: r, reveal_hash, signer_id, timestamp } = output
            else { panic!("unexpected J output") };
        let hex = |bytes: &[u8]| format!("0x{}", hex::encode(bytes));
        serde_json::json!({"jurisdictionName":jurisdiction_name,"type":"hashLadderReveal","entityId":hex(entity_id),
            "timestamp":timestamp,"data":{"revealHash":hex(reveal_hash),"signerId":signer_id,"registration":{
                "counterpartyEntity":hex(&r.counterparty_entity),"targetRole":r.target_role,"fullHash":hex(&r.full_hash),
                "partialRoot":hex(&r.partial_root),"witness":{"fillRatio":r.witness.fill_ratio,"fullSecret":hex(&r.witness.full_secret),
                "reveals":r.witness.reveals.iter().map(|v| hex(v)).collect::<Vec<_>>()}}}})
    }).collect::<Vec<_>>();
    assert_eq!(
        reveals, case.outbox.target_reveals,
        "{} standalone J output",
        case.name
    );

    assert_eq!(
        actual.outputs.len(),
        case.outbox.outputs.len(),
        "{} Entity output count",
        case.name
    );
    for (actual, expected) in actual.outputs.iter().zip(&case.outbox.outputs) {
        assert_eq!(
            actual.entity_id, expected["entityId"],
            "{} output target",
            case.name
        );
        let bound_signer = actual.target_signer_id.as_deref().or_else(|| {
            (actual.entity_id == case.before.entity_id).then_some(case.signer_id.as_str())
        });
        assert_eq!(
            bound_signer,
            expected["signerId"].as_str(),
            "{} output signer",
            case.name
        );
        let expected_txs = expected["entityTxs"].as_array().expect("output Entity txs");
        assert_eq!(
            actual.entity_txs.len(),
            expected_txs.len(),
            "{} output tx count",
            case.name
        );
        for (actual_tx, expected_tx) in actual.entity_txs.iter().zip(expected_txs) {
            let LocalEntityOutputTx::Projected(actual_tx) = actual_tx else {
                panic!("{} unexpected AccountInput output", case.name);
            };
            crate::require_entity_tx_schema(actual_tx).expect("the receiver admits our command");
            assert_eq!(
                format!(
                    "0x{}",
                    hex::encode(Sha256::digest(actual_tx.frame_payload()))
                ),
                expected_tx["txDigest"],
                "{} projected Entity tx digest",
                case.name,
            );
        }
    }
    let actual_account_txs = actual
        .proposal_work
        .iter()
        .flat_map(|work| work.txs.iter().map(|tx| (&work.account_id, tx)))
        .collect::<Vec<_>>();
    assert_eq!(
        actual_account_txs.len(),
        case.outbox.account_txs.len(),
        "{} Account outbox count",
        case.name
    );
    for ((account_id, transaction), expected) in
        actual_account_txs.iter().zip(&case.outbox.account_txs)
    {
        assert_eq!(
            *account_id, &expected.account_id,
            "{} Account target",
            case.name
        );
        assert_eq!(
            format!(
                "0x{}",
                hex::encode(canonical_tx_digest(transaction).expect("Account tx digest"))
            ),
            expected.tx_digest,
            "{} Account tx digest",
            case.name,
        );
    }
}

fn assert_force_sibling_dispute(case: &Case) {
    let transaction = tx(&case.tx);
    let mut actual_state = state(&case.before);
    let views = account_views(&case.name, &actual_state, &transaction);
    let decoded = crate::local_financial::decode_local_entity_financial_tx(&transaction)
        .expect("force sibling decode")
        .expect("force sibling financial tx");
    let mut paybook = crate::paybook::PaybookChanges::default();
    let actual = crate::local_financial::apply_local_entity_financial_txs(
        &mut actual_state,
        &mut paybook,
        vec![decoded],
        &crate::DeterministicContext::hlt_default(),
        &views,
        None,
        &crate::EntityTokenUsdAnchors::empty(),
        Some("cross-j-entity-kinds-group-d-v1"),
    )
    .unwrap_or_else(|error| panic!("{} Rust transition: {error}", case.name));
    assert_state(&case.name, &actual_state, &case.after);
    assert_events(case, &actual.events);
    assert!(
        actual.account_txs.is_empty(),
        "{} Account outbox",
        case.name
    );
    assert!(actual.outputs.is_empty(), "{} Runtime effects", case.name);
    assert!(
        actual.routed_entity_outputs.is_empty(),
        "{} Entity outbox",
        case.name
    );
    let expected = case
        .after
        .accounts
        .first()
        .expect("force sibling Account projection");
    assert!(
        !expected.account_state_root.is_empty(),
        "Account root evidence"
    );
    assert!(
        !expected.entity_leaf.is_empty(),
        "Entity Account leaf evidence"
    );
    let [
        (
            account_id,
            crate::AccountEnvelopeMutation::ReplaceDisputeLifecycle {
                status,
                dispute_prepare: Some(dispute_prepare),
                active_dispute,
            },
        ),
    ] = actual.envelope_mutations.as_slice()
    else {
        panic!("{} exact Account dispute mutation", case.name);
    };
    assert_eq!(
        account_id, &expected.account_id,
        "{} dispute Account",
        case.name
    );
    assert_eq!(status, &expected.status, "{} dispute status", case.name);
    assert_eq!(
        encode_canonical_consensus_bytes(dispute_prepare).expect("actual dispute preparation"),
        encode_canonical_consensus_bytes(&canonical(&expected.dispute_prepare))
            .expect("expected dispute preparation"),
        "{} dispute preparation",
        case.name,
    );
    assert_eq!(
        active_dispute
            .as_ref()
            .map(|value| encode_canonical_consensus_bytes(value).unwrap()),
        (!expected.active_dispute.is_null())
            .then(
                || encode_canonical_consensus_bytes(&canonical(&expected.active_dispute)).unwrap()
            ),
        "{} active dispute",
        case.name,
    );
}

#[test]
fn clear_without_a_source_account_matches_the_typescript_status_only() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).unwrap();
    for (name, filled) in [
        ("orderbookSweepCrossJurisdiction", false),
        ("requestCrossJurisdictionClear", true),
    ] {
        let case = fixture.cases.iter().find(|case| case.name == name).unwrap();
        let [(id, route)] = case.before.cross_jurisdiction_swaps.entries.as_slice() else {
            panic!("expected one route");
        };
        let user = route["source"]["entityId"].as_str().unwrap();
        let mut before = state(&case.before);
        assert!(before.known_accounts.contains(user));
        before.known_accounts = Default::default();
        for cancel in [false, true] {
            let command = projected(
                EntityTxKind::RequestCrossJurisdictionClear,
                canonical(&serde_json::json!({"orderId": id, "cancelRemainder": cancel})),
            )
            .unwrap();
            let mut state = before.clone();
            let result = apply_cross_jurisdiction_entity_txs(
                &mut state,
                &BTreeMap::new(),
                &[command],
                Some(&case.signer_id),
                &authority(&case.signer_id, &case.authority_jurisdiction),
            )
            .unwrap();
            let message = match (filled, cancel) {
                (false, false) => format!("🌉 Cross-j clear {id} ignored: no pending fill"),
                (false, true) => format!("🌉 Cross-j clear {id} waiting for source close proof"),
                (true, _) => {
                    format!("❌ Cross-j clear {id} blocked: no source account with {user}")
                }
            };
            assert_eq!(result.events, [EntityFrameEvent::Status { message }]);
            assert_eq!(state, before);
            assert!(result.outputs.is_empty());
            assert!(result.proposal_work.is_empty());
            assert!(result.j_outputs.is_empty());
            assert!(result.hashes_to_sign.is_empty());
            assert!(result.orderbook_deltas.is_empty());
            assert!(result.account_envelope_mutations.is_empty());
        }
    }
}

#[test]
fn after_the_source_deadline_only_an_unfilled_order_queues_both_closes() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).unwrap();
    for name in [
        "orderbookSweepCrossJurisdiction",
        "requestCrossJurisdictionClear",
    ] {
        let case = fixture.cases.iter().find(|case| case.name == name).unwrap();
        let transaction = tx(&case.tx);
        let mut state = state(&case.before);
        let [(id, route)] = case.before.cross_jurisdiction_swaps.entries.as_slice() else {
            panic!("expected one route");
        };
        let deadline = route["sourcePull"]["deadline"].as_u64().unwrap();
        state.timestamp = (deadline + 1) * 1_000;
        let views = account_views(name, &state, &transaction);
        let actual = apply_cross_jurisdiction_entity_txs(
            &mut state,
            &views,
            &[transaction],
            Some(&case.signer_id),
            &authority(&case.signer_id, &case.authority_jurisdiction),
        )
        .unwrap();
        let after = state
            .cross_jurisdiction_swaps
            .as_ref()
            .unwrap()
            .get(id)
            .unwrap();
        if name == "requestCrossJurisdictionClear" {
            assert_eq!(text(after, "status"), Some("partially_filled"));
            assert!(actual.proposal_work.is_empty());
            assert!(actual.outputs.is_empty());
            continue;
        }
        assert_eq!(text(after, "status"), Some("clearing"));
        let [source] = actual.proposal_work.as_slice() else {
            panic!("expected one source proposal");
        };
        let [AccountTx::CrossPullClose { data }] = source.txs.as_slice() else {
            panic!("expected one source close");
        };
        let proof = field(data, "proof").unwrap();
        assert_eq!(unsigned(proof, "fillRatio"), Some(0));
        assert_eq!(text(proof, "closeMode"), Some("pure_cancel"));
        let mut commands = actual.outputs.iter().flat_map(|output| &output.entity_txs);
        let Some(LocalEntityOutputTx::Projected(target)) = commands.next() else {
            panic!("expected the paired target close");
        };
        assert_eq!(target.kind, EntityTxKind::CrossPullClose);
        assert_eq!(field(target.frame_data().unwrap(), "proof"), Some(proof));
        assert!(commands.next().is_none());
    }
}

#[test]
fn a_filled_clear_and_its_proposer_stop_at_the_same_source_claim_tick() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).unwrap();
    let case = |name: &str| fixture.cases.iter().find(|case| case.name == name).unwrap();
    let request = case("requestCrossJurisdictionClear");
    let command = tx(&request.tx);
    let signer = &request.signer_id;
    let authority = authority(signer, &request.authority_jurisdiction);
    let mut pending = state(&request.before);
    let views = account_views(&request.name, &pending, &command);
    let [(id, route)] = request.before.cross_jurisdiction_swaps.entries.as_slice() else {
        panic!("expected one route");
    };
    let user = route["source"]["entityId"].as_str().unwrap();
    let deadline = route["sourcePull"]["deadline"].as_u64().unwrap();
    let at = (deadline - 1_800) * 1_000;
    let apply = |state: &mut EntityStateSlice, views| {
        apply_cross_jurisdiction_entity_txs(
            state,
            views,
            std::slice::from_ref(&command),
            Some(signer),
            &authority,
        )
        .unwrap()
    };

    pending.timestamp = at - 1;
    assert_events(request, &apply(&mut pending, &views).events);
    let live = xln_rscore_batch::ResidentCrossJMaterializationView {
        pull_ids: views[user].pulls.keys().cloned().collect(),
        swap_offer_ids: Default::default(),
        pending_cross_pull_close_ids: Default::default(),
        active: true,
        disputed_with_active: false,
    };
    let accounts = BTreeMap::from([(user.to_owned(), live)]);
    let propose = |now| {
        build_proposer_materializations(
            &pending,
            &fixture.seed,
            now,
            signer,
            &authority,
            &accounts,
            &Default::default(),
            &BTreeSet::new(),
            false,
        )
        .unwrap()
    };
    let expected = tx(&case("materializeCrossJurisdictionClear").tx);
    let early = propose(at - 1);
    assert_eq!(early.len(), 1);
    assert!(early[0].frame_payload() == expected.frame_payload());

    // The proposer uses the new Runtime time even when the last Entity frame is older.
    let absent = BTreeMap::new();
    for now in [at, at + 1, (deadline + 1) * 1_000] {
        assert!(propose(now).is_empty());
        for accounts in [&views, &absent] {
            let mut current = state(&request.before);
            current.timestamp = now;
            let before = current.clone();
            let result = apply(&mut current, accounts);
            let message =
                format!("🌉 Cross-j clear {id} ignored: the fill is claimed on the source chain");
            assert_eq!(result.events, [EntityFrameEvent::Status { message }]);
            assert_eq!(current, before);
            assert!(result.outputs.is_empty());
            assert!(result.proposal_work.is_empty());
            assert!(result.j_outputs.is_empty());
            assert!(result.hashes_to_sign.is_empty());
        }
    }
}

#[test]
fn late_clear_removes_the_live_remainder_before_reporting_the_source_claim() {
    use crate::swapbook::{
        OrderbookState, SameJOutputDelta, install_orderbook_outputs, prepare_orderbook_outputs,
        validate_orderbook_outputs,
    };

    let fixture: Fixture = serde_json::from_str(FIXTURE).unwrap();
    let request = fixture
        .cases
        .iter()
        .find(|case| case.name == "requestCrossJurisdictionClear")
        .unwrap();
    let [(id, raw)] = request.before.cross_jurisdiction_swaps.entries.as_slice() else {
        panic!("expected one partially filled route");
    };
    let deadline = raw["sourcePull"]["deadline"].as_u64().unwrap();
    let at = xln_rscore_engine::cross_j_route::source_claim_at_ms(deadline);
    let route = canonical(raw);
    let (account_id, offer) = cross_jurisdiction_working_offer(&route).unwrap();
    assert_eq!(offer.give_amount, BigInt::from(500));
    assert_eq!(offer.want_amount, BigInt::from(450));
    let key = format!("{account_id}:{id}");
    let offer_key = (account_id.clone(), id.clone());
    let context = crate::DeterministicContext::hlt_default();
    let apply_book = |book: &mut OrderbookState, deltas: &[SameJOutputDelta]| {
        let mut prepared = prepare_orderbook_outputs(
            book,
            deltas,
            &context,
            &request.before.entity_id,
            None,
            None,
            &Default::default(),
            &Default::default(),
            0,
        )
        .unwrap();
        let results = prepared
            .take_jobs()
            .into_iter()
            .map(|job| job.apply(&context))
            .collect();
        let validated = validate_orderbook_outputs(prepared, results).unwrap();
        let effects = install_orderbook_outputs(book, validated);
        assert!(effects.account_txs.is_empty());
        assert!(effects.cross_jurisdiction_fills.is_empty());
        assert!(effects.routed_entity_outputs.is_empty());
    };

    let mut live = OrderbookState::empty(20_000);
    apply_book(
        &mut live,
        &[SameJOutputDelta::Upsert {
            account_id: account_id.clone(),
            offer: Box::new(offer),
        }],
    );
    let pair = live.pair_by_order.get(&key).expect("resting cross order");
    assert!(live.books[pair].orders.contains_key(&key));
    assert!(live.offers.contains_key(&offer_key));

    let clear = tx(&request.tx);
    let sweep = projected(
        EntityTxKind::OrderbookSweepCrossJurisdiction,
        CanonicalValue::Object(vec![("orderId".into(), string(id))]),
    )
    .unwrap();
    let authority = authority(&request.signer_id, &request.authority_jurisdiction);
    for (now, name, command) in [
        (at, request.name.as_str(), &clear),
        (
            (deadline + 1) * 1_000,
            "orderbookSweepCrossJurisdiction",
            &sweep,
        ),
    ] {
        let mut current = state(&request.before);
        current.timestamp = now;
        current.orderbook = Some(live.clone());
        let views = account_views(name, &current, command);
        let pull_id = raw["sourcePull"]["pullId"].as_str().unwrap();
        assert!(views[&account_id].pulls.contains_key(pull_id));
        let apply = |state: &mut EntityStateSlice| {
            apply_cross_jurisdiction_entity_txs(
                state,
                &views,
                std::slice::from_ref(command),
                Some(&request.signer_id),
                &authority,
            )
            .unwrap()
        };
        let expected = [
            EntityFrameEvent::Status {
                message: format!("🌉 Cross-j clear {id} removed live book order"),
            },
            EntityFrameEvent::Status {
                message: format!(
                    "🌉 Cross-j clear {id} ignored: the fill is claimed on the source chain"
                ),
            },
        ];
        let mut before = current.clone();
        let result = apply(&mut current);
        assert_eq!(result.events, expected);
        if command.kind == EntityTxKind::OrderbookSweepCrossJurisdiction {
            // The wake only sets the next one.
            assert_eq!(wakes(&current).len(), 1);
            before.crontab.clone_from(&current.crontab);
        }
        assert_eq!(current, before);
        assert!(result.proposal_work.is_empty());
        assert!(result.outputs.is_empty());
        assert!(result.j_outputs.is_empty());
        assert!(result.hashes_to_sign.is_empty());
        assert_eq!(
            result.orderbook_deltas,
            [SameJOutputDelta::Remove {
                account_id: account_id.clone(),
                offer_id: id.clone(),
            }]
        );

        let book = current.orderbook.as_mut().unwrap();
        apply_book(book, &result.orderbook_deltas);
        assert!(!book.offers.contains_key(&offer_key));
        assert!(!book.resolving_offers.contains(&offer_key));
        assert!(!book.pair_by_order.contains_key(&key));
        assert!(book.books.values().all(|b| !b.orders.contains_key(&key)));

        let replay = apply(&mut current);
        assert!(replay.orderbook_deltas.is_empty());
        assert_eq!(replay.events, expected[1..]);
    }
}

#[test]
fn group_d_cross_j_entity_kinds_match_typescript() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("shared Group D fixture");
    assert_eq!(fixture.version, 1);
    assert_eq!(
        fixture.canonical_source,
        "TypeScript applyEntityTx cross-j Group D semantic transitions"
    );
    assert_eq!(fixture.cases.len(), 13, "all Group D cases");
    for case in fixture.cases {
        let transaction = tx(&case.tx);
        if transaction.kind == EntityTxKind::CrossJurisdictionForceSiblingDispute {
            assert_force_sibling_dispute(&case);
            continue;
        }
        let mut actual_state = state(&case.before);
        assert_state(&case.name, &actual_state, &case.before);
        let views = account_views(&case.name, &actual_state, &transaction);
        let actual = apply_cross_jurisdiction_entity_txs(
            &mut actual_state,
            &views,
            &[transaction],
            Some(&case.signer_id),
            &authority(&case.signer_id, &case.authority_jurisdiction),
        )
        .unwrap_or_else(|error| panic!("{} Rust transition: {error}", case.name));
        assert_state(&case.name, &actual_state, &case.after);
        assert_events(&case, &actual.events);
        assert!(
            case.effects.storage_changes.is_empty(),
            "{} unexpected TS storage effect",
            case.name
        );
        assert!(
            case.effects.candidate_effects.is_empty(),
            "{} unexpected TS candidate effect",
            case.name
        );
        if case.name == "admitCrossJurisdictionBookOrder" {
            // TS exposes `swapOffersCreated` as an input to its later F3 book
            // stage. This vector deliberately has no orderbookExt, so the
            // full stage produces no external effect and Rust correctly
            // discards the transient delta at the same boundary.
            assert_eq!(
                case.effects.swap_offers_created.len(),
                1,
                "TS transient book input"
            );
            assert!(
                actual.orderbook_deltas.is_empty(),
                "Rust absent-book stage effect"
            );
        } else {
            assert_eq!(
                actual
                    .orderbook_deltas
                    .iter()
                    .filter(|delta| matches!(delta, SameJOutputDelta::Upsert { .. }))
                    .count(),
                case.effects.swap_offers_created.len(),
                "{} orderbook upserts",
                case.name,
            );
        }
        assert!(
            actual.account_envelope_mutations.is_empty(),
            "{} cross-j envelope mutation",
            case.name
        );
        assert_outbox(&case, &actual);
    }
}

/// A fill or a close moves the admission while the Account still holds the offer
/// it opened with. A restart must take the admission, and only refuse another route.
fn assert_restart_follows_the_admission(
    accounts: &crate::OrderbookStateSnapshot,
    admissions: &crate::EntityCanonicalCollection,
    hub: &str,
) {
    let restart = |change: &dyn Fn(&mut CanonicalValue)| {
        let entries = admissions.text_entries().unwrap().into_iter();
        let moved = entries.map(|(key, mut admission)| {
            change(&mut admission);
            (key, admission)
        });
        let moved = crate::EntityCanonicalCollection::from_entries(moved).unwrap();
        let mut book = accounts.clone();
        crate::snapshot::hydrate_cross_jurisdiction_offers(&mut book, hub, Some(&moved))
            .map(|()| book.offers)
    };
    let with_route = |name: &'static str, value: CanonicalValue| {
        move |admission: &mut CanonicalValue| {
            let mut route = field(admission, "route").unwrap().clone();
            set(&mut route, name, value.clone()).unwrap();
            set(admission, "route", route).unwrap();
        }
    };
    let later = CanonicalValue::Number(CanonicalNumber::try_from_u64(1_900_000_000_000).unwrap());
    let offers = restart(&with_route("updatedAt", later.clone())).unwrap();
    assert!(!offers.is_empty() && offers.len() == accounts.offers.len());
    for offer in offers.values() {
        let route = offer.cross_jurisdiction.as_ref().unwrap();
        assert_eq!(field(route, "updatedAt"), Some(&later));
    }
    let other = string(format!("0x{}", "ee".repeat(32)));
    assert!(restart(&with_route("routeHash", other)).is_err());
    let close =
        |admission: &mut CanonicalValue| set(admission, "status", string("closed")).unwrap();
    assert!(restart(&close).unwrap().is_empty());
}

#[test]
fn cross_quote_outside_same_j_anchor_uses_cross_admission() {
    use crate::swapbook::{
        OrderbookState, SameJOutputDelta, install_orderbook_outputs, prepare_orderbook_outputs,
        validate_orderbook_outputs,
    };
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../fixtures/cross-j-entity-kinds/outside-band.json"
    ))
    .unwrap();
    let context = crate::DeterministicContext::hlt_default();
    let mut state = OrderbookState::empty(20_000);
    for (index, key) in ["baselineRoute", "route"].iter().enumerate() {
        let route = canonical(&fixture[*key]);
        let (account_id, offer) = cross_jurisdiction_working_offer(&route).unwrap();
        let hub = offer.right_entity.clone();
        let delta = SameJOutputDelta::Upsert {
            account_id,
            offer: Box::new(offer),
        };
        let mut prepared = prepare_orderbook_outputs(
            &mut state,
            &[delta],
            &context,
            &hub,
            None,
            None,
            &Default::default(),
            &Default::default(),
            0,
        )
        .unwrap();
        let results = prepared
            .take_jobs()
            .into_iter()
            .map(|job| job.apply(&context))
            .collect();
        let validated = validate_orderbook_outputs(prepared, results).unwrap();
        let effects = install_orderbook_outputs(&mut state, validated);
        assert!(
            effects.account_txs.is_empty(),
            "cross quote must never emit same-J SwapResolve: {:?}",
            effects.account_txs
        );
        assert!(effects.cross_jurisdiction_fills.is_empty());
        assert_eq!(state.books.len(), 1);
        assert_eq!(state.books.values().next().unwrap().orders.len(), index + 1);
        let mut snapshot = state.snapshot().unwrap();
        let expected = snapshot.offers.clone();
        let admissions = crate::EntityCanonicalCollection::from_entries(expected.iter().map(
            |((account, order), offer)| {
                (
                    format!("{account}:{order}"),
                    CanonicalValue::Object(vec![
                        ("orderId".into(), string(order)),
                        ("sourceEntityId".into(), string(account)),
                        ("bookOwnerEntityId".into(), string(&hub)),
                        ("status".into(), string("admitted")),
                        ("route".into(), offer.cross_jurisdiction.clone().unwrap()),
                    ]),
                )
            },
        ))
        .unwrap();
        snapshot.offers.clear();
        assert!(
            OrderbookState::restore(snapshot.clone()).is_err(),
            "remote maker is absent from local Account rows"
        );
        crate::snapshot::hydrate_cross_jurisdiction_offers(&mut snapshot, &hub, Some(&admissions))
            .unwrap();
        assert_eq!(snapshot.offers, expected);
        // Bilateral Account snapshots retain their actual creation height and
        // owner orientation; the matcher projection derives its own fields.
        for offer in snapshot.offers.values_mut() {
            offer.created_height = 42;
            offer.maker_is_left = false;
            if let Some(CanonicalValue::Object(fields)) = offer.cross_jurisdiction.as_mut() {
                fields.reverse();
            }
        }
        crate::snapshot::hydrate_cross_jurisdiction_offers(&mut snapshot, &hub, Some(&admissions))
            .unwrap();
        for (key, offer) in &mut snapshot.offers {
            offer.cross_jurisdiction = expected[key].cross_jurisdiction.clone();
        }
        assert_eq!(snapshot.offers, expected);
        assert_eq!(OrderbookState::restore(snapshot.clone()).unwrap(), state);
        assert_restart_follows_the_admission(&snapshot, &admissions, &hub);
        assert!(
            crate::snapshot::hydrate_cross_jurisdiction_offers(
                &mut snapshot,
                "wrong-owner",
                Some(&admissions)
            )
            .is_err()
        );
    }
}

/// The last trade may still be on its way from the book, so an order in the book of another Entity
/// closes only at the amounts its removal confirms.
#[test]
fn a_clear_waits_until_the_book_of_another_entity_confirms_the_removal() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("fixture");
    let request = fixture
        .cases
        .iter()
        .find(|case| case.name == "requestCrossJurisdictionClear")
        .expect("fixture");
    let mut current = state(&request.before);
    let [(id, raw)] = request.before.cross_jurisdiction_swaps.entries.as_slice() else {
        panic!("expected one partially filled route");
    };
    let mut route = canonical(raw);
    let book = nested_text(&route, "target", "entityId")
        .expect("fixture")
        .to_string();
    let source_user = nested_text(&route, "source", "entityId")
        .expect("fixture")
        .to_string();
    set(&mut route, "bookOwnerEntityId", string(&book)).expect("fixture");
    current.timestamp = unsigned(&route, "expiresAt").expect("fixture");
    current.cross_jurisdiction_swaps =
        Some(EntityCanonicalCollection::from_entries([(id.clone(), route)]).expect("fixture"));
    let sweep = projected(
        EntityTxKind::OrderbookSweepCrossJurisdiction,
        CanonicalValue::Object(vec![("orderId".into(), string(id))]),
    )
    .expect("fixture");
    let authority = authority(&request.signer_id, &request.authority_jurisdiction);
    for command in [tx(&request.tx), sweep] {
        let views = account_views("orderbookSweepCrossJurisdiction", &current, &command);
        let mut before = current.clone();
        let result = apply_cross_jurisdiction_entity_txs(
            &mut current,
            &views,
            std::slice::from_ref(&command),
            Some(&request.signer_id),
            &authority,
        )
        .expect("fixture");
        before.crontab.clone_from(&current.crontab);
        assert_eq!(current, before);
        assert!(result.proposal_work.is_empty());
        let [output] = result.outputs.as_slice() else {
            panic!("one removal request: {:?}", result.outputs);
        };
        assert_eq!(output.entity_id, book);
        let [LocalEntityOutputTx::Projected(removal)] = output.entity_txs.as_slice() else {
            panic!("one command");
        };
        assert_eq!(removal.kind, EntityTxKind::RemoveCrossJurisdictionBookOrder);
        assert_eq!(
            text(removal.frame_data().expect("fixture"), "sourceAccountId"),
            Some(source_user.as_str())
        );
    }
}
