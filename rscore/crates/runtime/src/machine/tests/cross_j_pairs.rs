//! Both legs of a cross-market cohort settle together, or neither does. The pair is the real signed
//! ACK pair of the shared opening fixture.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use xln_rscore_entity_kernel::{CrontabState, ScheduledHookMap};

use super::super::{
    RuntimeApplyResult, RuntimeEntityInput, RuntimeEntityKey, RuntimeInput, RuntimeLimits,
    RuntimeLiveInput, RuntimeMachineError, RuntimeReplica, apply_runtime, apply_runtime_live,
};
use super::cross_j_lifecycle_fixture::{FIXTURE, apply_fixture_frame, runtime_from_initial};
use super::{assert_replay_matches_live, due_hook};
use crate::CanonicalEntityInfraMaterializer;

const MARKER: &str = "atomicCrossJurisdictionPair";

/// The Hub has proposed both opening pulls; the user's two ACKs are on their way.
pub(super) fn opened() -> (RuntimeReplica, [Value; 2]) {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("opening fixture");
    let hub = runtime_from_initial(&fixture, "hub").expect("Hub");
    let opening = apply_fixture_frame(hub, &fixture["frames"][0]).expect("opening proposals");
    let acks = fixture["frames"][2]["canonicalEntityInputs"].as_array();
    let [target, source] = acks.expect("ACK pair").as_slice() else {
        panic!("two ACK legs");
    };
    (opening.replica, [target.clone(), source.clone()])
}

fn run(runtime: RuntimeReplica, inputs: &[Value]) -> RuntimeApplyResult {
    run_at(runtime, inputs, 10_000)
}

fn run_at(runtime: RuntimeReplica, inputs: &[Value], timestamp: u64) -> RuntimeApplyResult {
    apply_runtime_live(
        runtime,
        RuntimeLiveInput {
            runtime_txs: Vec::new(),
            entity_inputs: inputs
                .iter()
                .cloned()
                .map(|input| RuntimeEntityInput::decode(input).expect("input"))
                .collect(),
            timestamp,
        },
        &mut CanonicalEntityInfraMaterializer::new(),
    )
    .expect("a peer's pair never halts the Hub")
}

fn chat(leg: &Value, message: &str) -> Value {
    json!({"entityId": leg["entityId"], "signerId": leg["signerId"],
        "entityTxs": [{"type": "chat", "data": {"from": leg["signerId"], "message": message}}]})
}

fn without_marker(leg: &Value) -> Value {
    let mut leg = leg.clone();
    leg.as_object_mut().expect("leg").remove(MARKER);
    leg
}

/// Account height per leg: an opening settles as the second committed frame of neither or both.
fn settled(runtime: &mut RuntimeReplica, legs: &[Value; 2]) -> [bool; 2] {
    legs.each_ref().map(|leg| {
        let input = RuntimeEntityInput::decode(leg.clone()).expect("leg");
        let [super::super::types::EntityPendingWork::Account { row, .. }] = input.pending_work()
        else {
            panic!("one ACK");
        };
        let xln_rscore_batch::AccountInputKind::Ack(ack) = &row.input.kind else {
            panic!("ACK kind");
        };
        let key = RuntimeEntityKey::new(*input.entity_id(), input.signer_id()).expect("key");
        let live = runtime.e_replicas.get_mut(&key).expect("Hub Entity");
        let names = vec![(row.account_id, vec![(ack.height, ack.frame_hash)])];
        let held = live.accounts.cross_j_frames(names).expect("Account frames");
        held[&row.account_id][0]
            .as_ref()
            .expect("named frame")
            .committed
    })
}

fn entity_roots(runtime: &RuntimeReplica) -> Vec<[u8; 32]> {
    let states = runtime.state.e_replicas.values();
    states.map(|state| state.accounts_root).collect()
}

#[test]
fn a_leg_without_its_exact_sibling_never_reaches_account_consensus() {
    let (_, [target, source]) = opened();
    let mut later = source.clone();
    later["sourceRuntimeFrame"]["height"] = json!(2);
    let mut unknown = source.clone();
    unknown["entityTxs"][0]["data"]["ack"]["height"] = json!(9);
    let mut crowded = source.clone();
    let repeated = crowded["entityTxs"][0].clone();
    crowded["entityTxs"].as_array_mut().unwrap().push(repeated);
    // The answer to a lock must not carry the ACK beside it past its sibling.
    let fixture: Value = serde_json::from_str(FIXTURE).expect("opening fixture");
    let offered = &fixture["frames"][1]["canonicalEntityInputs"][1]["entityTxs"][0]["data"];
    let mut beside_a_lock = source.clone();
    let data = &mut beside_a_lock["entityTxs"][0]["data"];
    data["kind"] = json!("ack_frame");
    data["proposal"] = offered["proposal"].clone();
    for inputs in [
        vec![target.clone()],
        vec![without_marker(&source)],
        vec![target.clone(), later],
        vec![target.clone(), unknown],
        vec![target.clone(), crowded],
        vec![beside_a_lock],
    ] {
        let (runtime, legs) = opened();
        let height = runtime.state.height;
        let mut result = run(runtime, &inputs);
        assert!(result.applied_frame.is_none());
        assert!(result.replica.mempool.is_empty());
        assert_eq!(settled(&mut result.replica, &legs), [false, false]);
        assert_eq!(result.replica.state.height, height);
    }
}

/// A user's next Account frame carries the ACK of the pair again, and an outbox can resend the pair itself.
#[test]
fn an_ack_repeated_behind_its_pair_is_answered_once() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("opening fixture");
    let (runtime, legs) = opened();
    let mut successor = without_marker(&legs[1]);
    let bundled = &mut successor["entityTxs"][0]["data"];
    bundled["kind"] = json!("ack_frame");
    bundled["proposal"] = fixture["frames"][1]["canonicalEntityInputs"][1]["entityTxs"][0]["data"]
        ["proposal"]
        .clone();
    let inputs = [
        &legs[0],
        &legs[1],
        &legs[1],
        &without_marker(&legs[0]),
        &successor,
    ]
    .map(Clone::clone);
    let mut result = run(runtime, &inputs);
    assert_eq!(settled(&mut result.replica, &legs), [true, true]);
    let journalled = &result.applied_frame.as_ref().expect("frame").entity_inputs;
    assert_eq!(*journalled, legs);
    assert_replay_matches_live(opened().0, &result).expect("same frames on replay");
    let waiting = result.replica.mempool.pending_entity_inputs();
    assert_eq!(waiting.count(), 3);
    let mut next = run(result.replica, &[]);
    assert_eq!(settled(&mut next.replica, &legs), [true, true]);
}

/// TS: 'a successor behind an ordinary input and a close ACK pair waits for the next Hub frame'.
/// The user's next Account frame builds on its answer to the pair, so it must not join an earlier input of the same
/// user and overtake that answer. Every Account input here is really signed.
#[test]
fn a_successor_behind_an_ordinary_input_and_a_pair_waits_for_the_next_frame() {
    let fixture = credit_fixture();
    let at_user = &fixture["frames"][1]["canonicalEntityInputs"];
    let at_hub = &fixture["frames"][2]["canonicalEntityInputs"];
    let payments = [0, 1].map(|i| payment(&at_user[i], &at_hub[i], 1));
    let hub = || runtime_from_initial(&fixture, "hub").unwrap();
    let funding = run(runtime_from_initial(&fixture, "user").unwrap(), &payments);
    let initial = relay_openings(&funding, &hub());
    let funded = run(hub(), &initial);
    let acks = relay_openings(&funded, &funding.replica);
    let credited = run(funding.replica, &acks);
    let open = || apply_fixture_frame(run(hub(), &initial).replica, &fixture["frames"][0]).unwrap();
    let opened = open();
    let pair = relay_openings(&opened, &credited.replica);
    let answered = run(credited.replica, &pair);
    let answers = relay_openings(&answered, &opened.replica);
    assert_eq!(answers.len(), 2);
    let credit = json!({"entityId": at_user[1]["entityId"], "signerId": at_user[1]["signerId"],
        "entityTxs": [{"type": "extendCredit", "data": {
            "counterpartyEntityId": at_hub[1]["entityId"], "tokenId": 1,
            "amount": {"__xlnType": "BigInt", "value": "1000001"}}}]});
    let next = run(answered.replica, &[credit]);
    let successor = relay_openings(&next, &opened.replica);
    assert_eq!(successor.len(), 1);
    // A repeat of the user's committed payment is the ordinary input in front of the pair.
    let ordinary = initial
        .iter()
        .find(|row| row["entityId"] == at_hub[1]["entityId"])
        .expect("payment to the source Hub Entity");

    let sent = |row: &Value, height: u64| {
        let mut row = row.clone();
        for field in ["from", "runtimeId"] {
            row[field] = at_hub[1][field].clone();
        }
        row["sourceRuntimeFrame"] = json!({"height": height, "timestamp": 10_000});
        row
    };
    let leg = |row: &Value| {
        let mut row = sent(row, 2);
        row[MARKER] = at_hub[1][MARKER].clone();
        row
    };
    let inputs = [
        sent(ordinary, 1),
        leg(&answers[0]),
        leg(&answers[1]),
        sent(&successor[0], 3),
    ];
    let heights = |result: &RuntimeApplyResult| {
        let commits = result.account_commits.iter().map(|row| row.frame_height);
        commits.filter(|height| *height > 1).collect::<Vec<_>>()
    };
    let first = run(opened.replica, &inputs);
    assert_eq!(heights(&first), [2, 2]);
    let journalled = &first.applied_frame.as_ref().expect("frame").entity_inputs;
    assert_eq!(*journalled, inputs[..3]);
    assert_replay_matches_live(open().replica, &first).expect("same frames on replay");
    let second = run(first.replica, &[]);
    assert_eq!(heights(&second), [3]);
    assert!(second.replica.mempool.is_empty());
}

/// TS: 'work for the Accounts of an answered cross-market pair waits for the next frame, in order'.
/// The next pair shares one Account with the answer. It waits whole, and so does the next frame of its other Account.
#[test]
fn a_frame_behind_the_free_leg_of_a_waiting_pair_waits_too() {
    let (_, legs) = opened();
    let other_user = json!(format!("0x{}", "c2".repeat(32)));
    let mut free = legs[0].clone();
    free["entityTxs"][0]["data"]["fromEntityId"] = other_user;
    let mut shared = legs[1].clone();
    for leg in [&mut free, &mut shared] {
        leg[MARKER]["pairKey"] = json!("next-pair");
    }
    let behind_free_leg = without_marker(&free);
    let inputs = [
        legs[0].clone(),
        legs[1].clone(),
        free,
        shared,
        behind_free_leg,
    ]
    .map(|input| RuntimeEntityInput::decode(input).expect("input"));
    let mut deferred = [false; 5];
    super::super::mempool::hold_work_behind_answers(&inputs.into(), &mut deferred);
    assert_eq!(deferred, [false, false, true, true, true]);

    // The same holds with no answer in front, when only the height barrier stops one leg.
    let mut free = legs[0].clone();
    free[MARKER]["phase"] = json!("proposal");
    let mut blocked = legs[1].clone();
    blocked[MARKER]["phase"] = json!("proposal");
    let behind = without_marker(&free);
    let inputs =
        [free, blocked, behind].map(|input| RuntimeEntityInput::decode(input).expect("input"));
    let mut deferred = [false, true, false];
    super::super::mempool::hold_work_behind_answers(&inputs.into(), &mut deferred);
    assert_eq!(deferred, [true, true, true]);
}

/// Admission marks an ACK pair that came without its marker, so the log holds a marked pair. Live selection saw no pair and
/// let the user's next frame in. Replay must not hold that row back.
#[test]
fn a_successor_behind_an_unmarked_pair_replays_in_its_recorded_frame() {
    let fixture = credit_fixture();
    let at_user = &fixture["frames"][1]["canonicalEntityInputs"];
    let at_hub = &fixture["frames"][2]["canonicalEntityInputs"];
    let user = runtime_from_initial(&fixture, "user").unwrap();
    let mut opened_hub = opened().0;
    let opening = [at_user[0].clone(), at_user[1].clone()];
    let answered = run(user, &opening);
    let answers = relay_openings(&answered, &opened_hub);
    assert_eq!(answers.len(), 2);
    let credit = json!({"entityId": at_user[1]["entityId"], "signerId": at_user[1]["signerId"],
        "entityTxs": [{"type": "extendCredit", "data": {
            "counterpartyEntityId": at_hub[1]["entityId"], "tokenId": 1,
            "amount": {"__xlnType": "BigInt", "value": "1000001"}}}]});
    let next = run(answered.replica, &[credit]);
    let mut successor = relay_openings(&next, &opened_hub);
    assert_eq!(successor.len(), 1);
    // The repeated ACK is optional. Without it this is no second leg of the pair.
    successor[0]["entityTxs"][0]["data"]
        .as_object_mut()
        .unwrap()
        .remove("ack");

    let sent = |row: &Value, height: u64| {
        let mut row = without_marker(row);
        for field in ["from", "runtimeId"] {
            row[field] = at_hub[1][field].clone();
        }
        row["sourceRuntimeFrame"] = json!({"height": height, "timestamp": 10_000});
        row
    };
    let inputs = [
        sent(&answers[0], 2),
        sent(&answers[1], 2),
        sent(&successor[0], 3),
    ];
    let legs = [at_hub[0].clone(), at_hub[1].clone()];
    assert_eq!(settled(&mut opened_hub, &legs), [false, false]);
    let live = run(opened_hub, &inputs);
    let mut heights: Vec<_> = live
        .account_commits
        .iter()
        .map(|row| row.frame_height)
        .collect();
    heights.sort_unstable();
    assert_eq!(
        heights,
        [1, 1, 2],
        "the successor settles in the frame of the pair"
    );
    let journalled = &live.applied_frame.as_ref().expect("frame").entity_inputs;
    assert_eq!(journalled.len(), 3);
    assert!(
        journalled[..2]
            .iter()
            .all(|leg| leg[MARKER]["phase"] == "ack")
    );
    let replayed = assert_replay_matches_live(opened().0, &live).expect("same frame on replay");
    assert!(replayed.mempool.is_empty());
}

/// Transport may lose the marker. Siblings of one envelope still settle as one pair.
#[test]
fn unmarked_siblings_settle_side_by_side() {
    let (runtime, legs) = opened();
    let between = chat(&legs[0], "between the legs");
    let inputs = [
        without_marker(&legs[0]),
        between.clone(),
        without_marker(&legs[1]),
    ];
    let mut result = run(runtime, &inputs);
    assert_eq!(settled(&mut result.replica, &legs), [true, true]);
    let journalled = &result.applied_frame.as_ref().expect("frame").entity_inputs;
    assert_eq!(*journalled, [legs[0].clone(), legs[1].clone(), between]);
    assert_replay_matches_live(opened().0, &result).expect("same frames on replay");
    // The same signed pair again moves nothing and needs no sibling check.
    let mut repeated = run(result.replica, &legs);
    assert_eq!(settled(&mut repeated.replica, &legs), [true, true]);
}

/// Admission cannot judge signatures. When one Account refuses its leg, the other leg's finished
/// Entity round is withdrawn, the frame ends, and later inputs open the next one.
#[test]
fn a_refused_leg_withdraws_the_settled_sibling_and_ends_the_frame() {
    let (_, legs) = opened();
    for refused in [0, 1] {
        let mut forged = legs.clone();
        forged[refused]["entityTxs"][0]["data"]["ack"]["frameHanko"] =
            legs[1 - refused]["entityTxs"][0]["data"]["ack"]["frameHanko"].clone();
        let (before, after) = (chat(&legs[1], "before"), chat(&legs[0], "after"));

        let (runtime, _) = opened();
        let untouched = entity_roots(&runtime);
        let height = runtime.state.height;
        let mut lone = run(runtime, &forged);
        assert!(
            lone.applied_frame.is_none(),
            "nothing was applied, so no frame"
        );
        assert_eq!(lone.replica.state.height, height);
        assert_eq!(entity_roots(&lone.replica), untouched);
        assert_eq!(settled(&mut lone.replica, &legs), [false, false]);
        assert!(lone.replica.mempool.is_empty());

        let inputs = [&before, &forged[0], &forged[1], &after].map(Clone::clone);
        let mut first = run(opened().0, &inputs);
        assert_eq!(settled(&mut first.replica, &legs), [false, false]);
        let journalled = &first.applied_frame.as_ref().expect("frame").entity_inputs;
        assert_eq!(journalled, std::slice::from_ref(&before));
        assert_eq!(
            first.applied_input.as_ref().expect("receipt").entity_inputs,
            1
        );
        assert_replay_matches_live(opened().0, &first).expect("replay of the shortened frame");
        let waiting = first.replica.mempool.pending_entity_inputs();
        assert_eq!(waiting.collect::<Vec<_>>(), [&after]);

        // The honest pair settles afterwards exactly as if the forgery had never arrived.
        let second = run(first.replica, &legs);
        let mut clean = run(
            run(opened().0, &[before]).replica,
            &[after, legs[0].clone(), legs[1].clone()],
        );
        assert_eq!(settled(&mut clean.replica, &legs), [true, true]);
        assert_eq!(entity_roots(&second.replica), entity_roots(&clean.replica));
        let hashes = |result: &RuntimeApplyResult| {
            let frames = result.outputs.entities.iter();
            frames
                .map(|frame| frame.entity_frame_hash.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(hashes(&second), hashes(&clean));

        let replay = apply_runtime(
            opened().0,
            RuntimeInput {
                runtime_txs: Vec::new(),
                entity_inputs: forged
                    .iter()
                    .cloned()
                    .map(|leg| RuntimeEntityInput::decode(leg).expect("leg"))
                    .collect(),
                frame: run(opened().0, &legs).applied_frame.expect("frame").frame,
            },
        );
        assert!(replay.is_err(), "a WAL never holds a refused pair");
    }
}

#[test]
fn a_frame_cap_never_splits_a_pair() {
    for (cap, frames) in [(1, vec![1, 2]), (2, vec![1, 2]), (3, vec![3])] {
        let (mut runtime, legs) = opened();
        runtime.limits.max_entity_inputs_per_frame = cap;
        let mut inputs = vec![chat(&legs[0], "first"), legs[0].clone(), legs[1].clone()];
        for expected in frames {
            let mut result = run(runtime, &std::mem::take(&mut inputs));
            let journalled = &result.applied_frame.as_ref().expect("frame").entity_inputs;
            assert_eq!(journalled.len(), expected);
            let [target, source] = settled(&mut result.replica, &legs);
            assert_eq!(target, source);
            runtime = result.replica;
        }
        assert_eq!(settled(&mut runtime, &legs), [true, true]);
    }
}

/// A pair flushes the deferred work in front of it. A live wake joins the group that replay will
/// merge it into, wherever the pair put the boundary.
#[test]
fn wakes_around_a_pair_replay_identically() -> Result<(), RuntimeMachineError> {
    let (_, [target, source]) = opened();
    let fixture: Value = serde_json::from_str(FIXTURE).expect("opening fixture");
    let mut output = without_marker(&target);
    output["entityTxs"] = json!([fixture["frames"][0]["entityFrames"][2]["txs"][0]]);
    let empty =
        json!({"entityId": source["entityId"], "signerId": source["signerId"], "entityTxs": []});
    let pair = [target.clone(), source.clone()];
    let before = |inputs: Vec<Value>| [inputs, pair.to_vec()].concat();
    let local = chat(&source, "local");
    for (due_hook_set, queued, inputs, journalled) in [
        (true, false, before(vec![local.clone()]), 4),
        (true, false, before(vec![local.clone(), output]), 5),
        (false, true, before(vec![empty.clone()]), 3),
        (false, true, [pair.to_vec(), vec![empty]].concat(), 3),
    ] {
        let setup = || -> Result<RuntimeReplica, RuntimeMachineError> {
            let mut runtime = opened().0;
            runtime.limits = RuntimeLimits {
                checkpoint_period_frames: 0,
                ..RuntimeLimits::hlt()
            };
            let key = RuntimeEntityKey::new(
                *RuntimeEntityInput::decode(source.clone())?.entity_id(),
                source["signerId"].as_str().expect("signer"),
            )?;
            if due_hook_set {
                let hook = due_hook("peer".into(), "due".into(), 9_000);
                runtime
                    .state
                    .e_replicas
                    .get_mut(&key)
                    .expect("state")
                    .entity
                    .crontab = Some(CrontabState {
                    tasks: BTreeMap::new(),
                    hooks: ScheduledHookMap::restore(BTreeMap::from([(hook.id.clone(), hook)]))
                        .expect("hooks"),
                });
            }
            if queued {
                let (_, work, _) =
                    RuntimeEntityInput::decode(chat(&source, "queued"))?.into_parts();
                let live = runtime.e_replicas.get_mut(&key).expect("live Entity");
                super::super::apply::append_entity_pending_work(&mut live.entity_mempool, work)?;
            }
            Ok(runtime)
        };
        let mut live = run(setup()?, &inputs);
        assert_eq!(settled(&mut live.replica, &pair), [true, true]);
        let frame = live.applied_frame.as_ref().expect("frame");
        assert_eq!(frame.entity_inputs.len(), journalled);
        assert_replay_matches_live(setup()?, &live)?;
    }
    Ok(())
}

/// Every signed Account input of a frame, addressed to the peer's signer.
fn relay_openings(sent: &RuntimeApplyResult, recipient: &RuntimeReplica) -> Vec<Value> {
    let mut rows = Vec::new();
    for entity in &sent.outputs.entities {
        let sender = format!("0x{}", hex::encode(entity.entity_id));
        for mut row in crate::processor::encode_local_entity_outputs(
            entity.local_entity_outputs.clone(),
            &sender,
            &entity.signer_id,
        )
        .unwrap()
        {
            if !row["entityTxs"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tx| tx["type"] == "accountInput")
            {
                continue;
            }
            let destination = recipient
                .state
                .e_replicas
                .keys()
                .find(|target| row["entityId"] == format!("0x{}", hex::encode(target.entity_id)))
                .unwrap();
            row["signerId"] = json!(destination.signer_id);
            rows.push(row);
        }
    }
    rows
}

fn payment(from: &Value, to: &Value, amount: u32) -> Value {
    json!({
        "entityId":from["entityId"],"signerId":from["signerId"],
        "entityTxs":[{"type":"directPayment","data":{"tokenId":1,
            "amount":{"__xlnType":"BigInt","value":amount.to_string()},
            "deliveryMode":"direct","targetEntityId":to["entityId"],"route":[from["entityId"],to["entityId"]]}}]
    })
}

/// The Hub hears both refusals in one step. The first one ends the order while the other half is still pending, so that half
/// goes out once more with the reason, and nothing else does.
fn half_sent_with_reason(
    heard: &RuntimeApplyResult,
    user: &RuntimeReplica,
    pair: &[Value],
    reason: &str,
) -> Vec<Value> {
    let told = relay_openings(heard, user);
    assert_eq!(told.len(), 1);
    assert!(told[0].get(MARKER).is_none(), "it travels alone");
    let half = pair
        .iter()
        .find(|half| half["entityId"] == told[0]["entityId"])
        .expect("half of the pair");
    let [data, first] = [&told[0], half].map(|row| &row["entityTxs"][0]["data"]);
    assert_eq!(data["openingRefusal"], reason);
    assert_eq!(data["proposal"], first["proposal"]);
    told
}

/// The wallet answers that half with the signature it gave before, and the Hub has nothing left to do.
fn assert_answer_repeated(
    user: RuntimeReplica,
    hub: RuntimeReplica,
    [told, answers]: [&[Value]; 2],
    now: u64,
) -> [RuntimeReplica; 2] {
    let again = run_at(user, told, now);
    let answer = relay_openings(&again, &hub);
    assert_eq!(answer.len(), 1);
    assert!(answers.contains(&answer[0]));
    let hub = run_at(hub, &answer, now);
    assert!(hub.account_commits.is_empty());
    assert!(relay_openings(&hub, &again.replica).is_empty());
    [again.replica, hub.replica]
}

fn assert_opening_drained(runtime: &mut RuntimeReplica, inputs: &[Value]) {
    assert_eq!(inputs.len(), 2);
    for leg in inputs {
        let input = RuntimeEntityInput::decode(leg.clone()).expect("leg");
        let [super::super::types::EntityPendingWork::Account { row, .. }] = input.pending_work()
        else {
            panic!("one Account per leg");
        };
        let (_, live) = runtime
            .entity_slot_mut(input.entity_id(), input.signer_id())
            .expect("Account owner");
        let account = live
            .accounts
            .account_status(row.account_id, Vec::new())
            .expect("Account status")
            .expect("Account");
        assert_eq!(account.current_height, 1);
        assert_eq!(account.pending_frame_height, None);
        assert_eq!(account.mempool_len, 0);
    }
}

/// Each Account has one committed frame, so a refusal has a state to sign again. The Hub's pair is on its way.
struct SentPair {
    user: RuntimeReplica,
    hub: RuntimeReplica,
    pair: Vec<Value>,
}

fn sent_pair() -> SentPair {
    let fixture = credit_fixture();
    let at_user = &fixture["frames"][1]["canonicalEntityInputs"];
    let at_hub = &fixture["frames"][2]["canonicalEntityInputs"];
    let payments = [0, 1].map(|i| payment(&at_user[i], &at_hub[i], 1));
    let hub = runtime_from_initial(&fixture, "hub").unwrap();
    let funding = run(runtime_from_initial(&fixture, "user").unwrap(), &payments);
    let initial = relay_openings(&funding, &hub);
    let funded = run(hub, &initial);
    let acks = relay_openings(&funded, &funding.replica);
    let credited = run(funding.replica, &acks);
    assert_eq!(credited.account_commits.len(), 2);
    let opened = apply_fixture_frame(funded.replica, &fixture["frames"][0]).unwrap();
    let pair = relay_openings(&opened, &credited.replica);
    assert_eq!(pair.len(), 2, "opening proposals: {pair:?}");
    let mut user = credited.replica;
    // The user's own clock ends the permission in the same moment. Here the Accounts have to answer.
    for state in user.state.e_replicas.values_mut() {
        let crontab = state.entity.crontab.as_mut().expect("crontab");
        crontab.hooks = ScheduledHookMap::restore(BTreeMap::new()).expect("no hooks");
    }
    SentPair {
        user,
        hub: opened.replica,
        pair,
    }
}

/// The reason that each Account input of the frame carries.
fn refusals(result: &RuntimeApplyResult) -> Vec<&str> {
    let frame = result.applied_frame.as_ref().expect("frame");
    let rows = frame.entity_inputs.iter();
    rows.map(|row| {
        assert!(row.get(MARKER).is_none(), "a refused half travels alone");
        let reason = row["entityTxs"][0]["data"]["openingRefusal"].as_str();
        reason.expect("a refused half names its reason")
    })
    .collect()
}

fn assert_refused(answers: &[Value]) {
    for answer in answers {
        assert_eq!(answer["entityTxs"][0]["data"]["kind"], "dispute");
        assert!(
            answer.get(MARKER).is_none(),
            "a refusal is no half of a pair"
        );
    }
}

/// TS: 'a pair opens for one day after its creation and is refused after it'. An old signed opening would let the Hub open
/// the order at a price the user gave long ago. Once open, the order rests for as long as the user wants.
#[test]
fn a_pair_opens_for_one_day_and_is_refused_after_it() {
    for late in [0, 1] {
        let SentPair { user, hub, pair } = sent_pair();
        let lock = &pair[0]["entityTxs"][0]["data"]["proposal"]["frame"]["accountTxs"][0]["data"];
        let created_at = lock["route"]["createdAt"].as_u64().expect("createdAt");
        let now = created_at + 24 * 60 * 60 * 1_000 - 1 + late;
        let mut answered = run_at(user, &pair, now);
        if late == 1 {
            // Neither half was signed, so nothing is written before both are refused together.
            assert!(answered.applied_frame.is_none());
            answered = run_at(answered.replica, &[], now);
            assert_eq!(refusals(&answered), ["too-late", "too-late"]);
        }
        assert_replay_matches_live(sent_pair().user, &answered).expect("replay");
        let answers = relay_openings(&answered, &hub);
        assert_eq!(answers.len(), 2);
        let mut hub = run_at(hub, &answers, now);
        if late == 0 {
            assert_eq!(answered.account_commits.len(), 2);
            assert_eq!(hub.account_commits.len(), 2);
            continue;
        }
        assert!(answered.account_commits.is_empty());
        assert_refused(&answers);
        // A lock stranded in either Account queue would also be silent.
        assert_opening_drained(&mut answered.replica, &pair);
        assert_opening_drained(&mut hub.replica, &answers);
        assert!(hub.account_commits.is_empty());
        let told = half_sent_with_reason(&hub, &answered.replica, &pair, "too-late");
        let next = run_at(hub.replica, &[], now + 60_000);
        assert!(relay_openings(&next, &answered.replica).is_empty());
        let [user, hub] = assert_answer_repeated(
            answered.replica,
            next.replica,
            [&told, &answers],
            now + 60_000,
        );
        // A late copy of the pair finds no permission any more. It gets the same signed answer, not a second one.
        let again = run_at(user, &pair, now + 60_000);
        assert_eq!(refusals(&again), ["no-permission", "no-permission"]);
        assert_eq!(relay_openings(&again, &hub), answers);
    }
}

/// The wallet refuses a lone half at once. The Hub takes it back and sends the other one alone, so that both Accounts
/// are free again.
#[test]
fn a_lone_half_ends_the_order_on_both_sides() {
    for lone in [0, 1] {
        let SentPair { user, hub, pair } = sent_pair();
        let first = run(user, &pair[lone..=lone]);
        assert_eq!(refusals(&first), ["alone"]);
        assert_replay_matches_live(sent_pair().user, &first).expect("replay");
        let answer = relay_openings(&first, &hub);
        assert_eq!(answer.len(), 1);
        assert_refused(&answer);
        let told = run(hub, &answer);
        let other = relay_openings(&told, &first.replica);
        assert_eq!(other.len(), 1);
        assert_eq!(other[0]["entityId"], pair[1 - lone]["entityId"]);
        let mut second = run(first.replica, &other);
        assert_eq!(refusals(&second), ["refused"]);
        let last = relay_openings(&second, &told.replica);
        assert_eq!(last.len(), 1);
        assert_refused(&last);
        let mut hub = run(told.replica, &last);
        assert_opening_drained(&mut second.replica, &pair);
        assert_opening_drained(&mut hub.replica, &[answer, last].concat());
        assert!(relay_openings(&hub, &second.replica).is_empty());
    }
}

/// The Hub sends a half twice, and the second copy is late. Meanwhile the wallet signed a payment at the same height above
/// its refusal, and the Hub took it. The copy gets the first answer again, and the payment commits once.
#[test]
fn a_late_copy_of_a_refused_half_leaves_the_payment_alone() {
    for lone in [0, 1] {
        let SentPair { user, hub, pair } = sent_pair();
        let half = &pair[lone..=lone];
        let first = run(user, half);
        let answer = relay_openings(&first, &hub);
        assert_eq!(answer.len(), 1);
        let paid = run(first.replica, &[payment(&half[0], &answer[0], 1)]);
        let sent = relay_openings(&paid, &hub);
        assert_eq!(sent.len(), 1);
        let taken_back = run(hub, &answer);
        let taken = run(taken_back.replica, &sent);
        assert_eq!(taken.account_commits.len(), 1);

        let again = run(paid.replica, half);
        assert_eq!(refusals(&again), ["no-permission"]);
        assert!(relay_openings(&again, &taken.replica).contains(&answer[0]));
        assert!(again.account_commits.is_empty());
        let ack = relay_openings(&taken, &again.replica);
        assert_eq!(run(again.replica, &ack).account_commits.len(), 1);
    }
}

/// The wallet cannot sign a half that does not follow its head. That is no refusal: the pair is dropped, and opens when it
/// comes again with the ACK that was missing.
#[test]
fn a_pair_above_the_head_waits_and_opens_later() {
    let fixture = credit_fixture();
    let at_user = &fixture["frames"][1]["canonicalEntityInputs"];
    let at_hub = &fixture["frames"][2]["canonicalEntityInputs"];
    let payments = [0, 1].map(|i| payment(&at_user[i], &at_hub[i], 1));
    let hub = runtime_from_initial(&fixture, "hub").unwrap();
    let funding = run(runtime_from_initial(&fixture, "user").unwrap(), &payments);
    let initial = relay_openings(&funding, &hub);
    let funded = run(hub, &initial);
    let opened = apply_fixture_frame(funded.replica, &fixture["frames"][0]).unwrap();
    let pair = relay_openings(&opened, &funding.replica);
    let without_ack = pair.iter().map(|half| {
        let mut half = half.clone();
        let data = half["entityTxs"][0]["data"].as_object_mut().unwrap();
        assert!(data.remove("ack").is_some());
        half
    });
    let roots = entity_roots(&funding.replica);
    let waiting = run(funding.replica, &without_ack.collect::<Vec<_>>());
    assert!(waiting.applied_frame.is_none());
    assert!(waiting.replica.mempool.is_empty());
    assert_eq!(entity_roots(&waiting.replica), roots);
    let answered = run(waiting.replica, &pair);
    let answers = relay_openings(&answered, &opened.replica);
    assert_eq!(answers.len(), 2);
    assert_eq!(run(opened.replica, &answers).account_commits.len(), 2);
}

/// Transport can deliver one envelope twice. Two copies of a pair are still that pair, and it opens once.
#[test]
fn two_copies_of_one_envelope_open_one_order() {
    let fixture = credit_fixture();
    let inputs = fixture["frames"][1]["canonicalEntityInputs"].as_array();
    let pair = inputs.expect("opening pair");
    let user = || runtime_from_initial(&fixture, "user").unwrap();
    let answered = run(user(), &[pair.clone(), pair.clone()].concat());
    assert_eq!(answered.account_commits.len(), 2);
    let journalled = &answered
        .applied_frame
        .as_ref()
        .expect("frame")
        .entity_inputs;
    assert_eq!(journalled, pair);
    assert_replay_matches_live(user(), &answered).expect("replay");
}

/// Both answers are lost, and the Hub sends the pair again. A committed half gets its ACK again, also without its partner:
/// it moves nothing any more, and refusing it would end an open order.
#[test]
fn a_committed_half_gets_its_ack_again() {
    let SentPair { user, hub, pair } = sent_pair();
    let signed = run(user, &pair);
    assert_eq!(signed.account_commits.len(), 2);
    let again = run(signed.replica, &pair);
    assert!(again.account_commits.is_empty());
    let acks = relay_openings(&again, &hub);
    let alone = run(again.replica, &pair[..1]);
    assert!(alone.account_commits.is_empty());
    let ack = relay_openings(&alone, &hub);
    assert_eq!(ack.len(), 1);
    assert!(acks.contains(&ack[0]));
    assert_eq!(run(hub, &acks).account_commits.len(), 2);
}

/// Only a wallet that broke the rule signs one half and refuses the other. The Hub commits what was signed and gives it
/// back in full. A wallet that holds the target lock never lets the source lock go alone.
#[test]
fn a_hub_commits_a_signed_half_of_an_ended_order_and_gives_it_back() {
    let SentPair { user, hub, pair } = sent_pair();
    let is_source = |half: &Value| {
        let frame = &half["entityTxs"][0]["data"]["proposal"]["frame"];
        frame["accountTxs"][0]["data"]["leg"] == "source"
    };
    let source = pair.iter().position(is_source).expect("source half");
    let refused = run(sent_pair().user, &pair[1 - source..=1 - source]);
    let refusal = relay_openings(&refused, &hub);
    let signed = run(user, &pair);
    let acks = relay_openings(&signed, &hub);
    let ack = acks
        .iter()
        .find(|ack| ack["entityTxs"][0]["data"]["fromEntityId"] == pair[source]["entityId"])
        .expect("signed source half");
    let ended = run(hub, &refusal);
    assert!(ended.account_commits.is_empty());
    let returned = run(ended.replica, &[without_marker(ack)]);
    assert_eq!(returned.account_commits.len(), 1);
    let closing = relay_openings(&returned, &signed.replica);
    assert_eq!(closing.len(), 1);
    assert!(closing[0].get(MARKER).is_none());
    let data = &closing[0]["entityTxs"][0]["data"];
    assert_eq!(data["openingRefusal"], "refused");
    let close = &data["proposal"]["frame"]["accountTxs"][0];
    assert_eq!(close["type"], "cross_pull_close");
    assert_eq!(close["data"]["binary"], "0x");
    let kept = run(signed.replica, &closing);
    assert!(
        kept.applied_frame.is_none(),
        "the target lock is still here"
    );
}

#[test]
fn a_target_half_above_the_own_limit_refuses_the_whole_pair() {
    refused_pair_case(
        &credit_fixture(),
        |result, _| result.replica,
        |result, _| result.replica,
    );
}

/// The own credit limit refuses the target half. The source half was fine, but nothing of a pair is signed alone, so both
/// are refused for that reason. Each side can resume from its own journal.
pub(crate) fn refused_pair_case(
    fixture: &Value,
    mut user_step: impl FnMut(RuntimeApplyResult, bool) -> RuntimeReplica,
    mut hub_step: impl FnMut(RuntimeApplyResult, bool) -> RuntimeReplica,
) {
    let at_user = &fixture["frames"][1]["canonicalEntityInputs"];
    let at_hub = &fixture["frames"][2]["canonicalEntityInputs"];
    let policy = json!({"entityId":at_user[0]["entityId"],"signerId":at_user[0]["signerId"],
    "entityTxs":[{"type":"setAccountCreditPolicy","data":{
        "counterpartyEntityId":at_hub[0]["entityId"],"usdCreditLimitMinor":null,
        "tokenHardLimits":{"1":{"__xlnType":"BigInt","value":"900"}}
    }}]});
    let start = || {
        let user = runtime_from_initial(fixture, "user").unwrap();
        run(user, &[policy.clone(), payment(&at_user[1], &at_hub[1], 1)])
    };
    let hub = runtime_from_initial(fixture, "hub").unwrap();
    let mut funding = vec![payment(&at_hub[0], &at_user[0], 900)];
    let paying = start();
    funding.extend(relay_openings(&paying, &hub));
    let funded = run(hub, &funding);
    let user = user_step(paying, false);
    let initial = relay_openings(&funded, &user);
    let credited = run(user, &initial);
    let hub = hub_step(funded, false);
    let acks = relay_openings(&credited, &hub);
    let funded = run(hub, &acks);
    let hub = hub_step(funded, false);
    let opened = apply_fixture_frame(hub, &fixture["frames"][0]).unwrap();
    let user = user_step(credited, false);
    let pair = relay_openings(&opened, &user);
    assert_eq!(pair.len(), 2);

    let roots = entity_roots(&user);
    let judged = run(user, &pair);
    assert!(judged.applied_frame.is_none());
    assert_eq!(entity_roots(&judged.replica), roots);
    let refused = run(user_step(judged, false), &[]);
    assert_eq!(refusals(&refused), ["above-limit", "above-limit"]);
    let halves = &refused.applied_frame.as_ref().expect("frame").entity_inputs;
    let first = &halves[0]["entityTxs"][0]["data"]["proposal"]["frame"]["accountTxs"][0]["data"];
    assert_eq!(first["leg"], "source");
    assert!(refused.account_commits.is_empty());
    let replay = run(start().replica, &initial).replica;
    assert_replay_matches_live(replay, &refused).expect("replay");

    let hub = hub_step(opened, false);
    let answers = relay_openings(&refused, &hub);
    assert_eq!(answers.len(), 2);
    assert_refused(&answers);
    let withdrawn = run(hub, &answers);
    assert!(withdrawn.account_commits.is_empty());
    let mut user = user_step(refused, true);
    assert_opening_drained(&mut user, &pair);
    let told = half_sent_with_reason(&withdrawn, &user, &pair, "refused");
    let mut hub = hub_step(withdrawn, true);
    assert_opening_drained(&mut hub, &answers);
    let next = run_at(hub, &[], 70_000);
    assert!(relay_openings(&next, &user).is_empty());
    assert_answer_repeated(user, next.replica, [&told, &answers], 70_000);
}

pub(crate) fn credit_fixture() -> Value {
    serde_json::from_str(FIXTURE).unwrap()
}
